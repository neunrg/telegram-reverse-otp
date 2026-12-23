import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { sleep, TelegramApi, TelegramApiError } from "./api.js";
import { assertCodeFormat, generateCode, hasCodeShape, normalizeCode, type CodeFormat, type CodeType } from "./code.js";
import { defaultMessages, type Messages } from "./messages.js";
import { qrSvg } from "./qr.js";
import { MemoryStore, type Connection, type Session, type Store } from "./store.js";

export interface TelegramReverseOtpOptions {
  /** Bot token from @BotFather. Keep it on the server. */
  botToken: string;
  /** Your product's name, shown to users by the bot. */
  appName: string;
  /** Where to keep data. Defaults to a `MemoryStore`, which is lost on restart. */
  store?: Store;
  /** Characters in a code, 3-12. Default 6. */
  codeLength?: number;
  /** Default "numeric". Letters are shown in upper case; users may type either case. */
  codeType?: CodeType;
  /** How long a code stays valid. Default 5 minutes, maximum 1 hour. */
  codeTtlMs?: number;
  /** Wrong codes allowed before a session is locked. Default 5, maximum 10. */
  maxAttempts?: number;
  /** Required to use webhooks: 16-256 characters from A-Z a-z 0-9 _ - */
  webhookSecret?: string;
  /** Override any of the bot's texts. */
  messages?: Partial<Messages>;
  /** Bot API server. Must be https, except on localhost. */
  apiRoot?: string;
}

export interface Verification {
  /** Use with `getVerification`. Keep it in the user's server-side session. */
  id: string;
  /** The code to display. Only available here; it is stored hashed. */
  code: string;
  /** Deep link into the bot, for users already on their phone. */
  url: string;
  /** The deep link as an SVG QR code. */
  qrSvg: string;
  /** The same QR code as a `data:` URL for an `<img src>`. */
  qrDataUrl: string;
  expiresAt: Date;
}

export interface VerificationState {
  id: string;
  userId: string;
  status: "pending" | "verified" | "failed" | "expired" | "cancelled";
  expiresAt: Date;
  verifiedAt: Date | null;
}

export interface TelegramUser {
  id: number;
  username?: string;
  firstName?: string;
}

export interface VerifiedEvent {
  verificationId: string;
  userId: string;
  chatId: string;
  telegramUser: TelegramUser;
}

export interface TelegramReverseOtpEvents {
  verified: [VerifiedEvent];
  /** A background failure (polling, replies, listeners). Logged if nobody listens. */
  error: [Error];
}

export interface NotifyOptions {
  /** Default is plain text. With "HTML", pass untrusted values through `escapeHtml`. */
  parseMode?: "HTML" | "MarkdownV2";
  /** Link buttons, one per row. */
  buttons?: { text: string; url: string }[];
  /** Deliver without sound. */
  silent?: boolean;
  /** Prevent forwarding and saving. */
  protectContent?: boolean;
}

export type NotifyResult =
  | { ok: true; messageId: number }
  | { ok: false; reason: "not_connected" | "no_consent" | "blocked" | "unreachable" }
  | { ok: false; reason: "failed"; error: Error };

export type BroadcastResult = NotifyResult & { userId: string };

/** The parts of a Telegram update that are used. */
export interface Update {
  update_id: number;
  message?: {
    text?: string;
    chat: { id: number; type: string };
    from?: { id: number; is_bot?: boolean; username?: string; first_name?: string };
  };
  my_chat_member?: {
    chat: { id: number; type: string };
    new_chat_member: { status: string };
  };
}

const POLL_SECONDS = 30;
const MAX_BODY_BYTES = 1024 * 1024;
/** Finished sessions stay readable this long after expiry. */
const SESSION_RETENTION_MS = 60 * 60 * 1000;
/** About 25 messages per second; Telegram allows about 30. */
const BROADCAST_GAP_MS = 40;

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const safeEqual = (a: string, b: string) =>
  timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
const toError = (err: unknown) => (err instanceof Error ? err : new Error(String(err)));

function assertInteger(name: string, value: number, min: number, max: number): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function assertUserId(userId: string): void {
  if (typeof userId !== "string" || userId === "" || userId.length > 255) {
    throw new TypeError("userId must be a string of 1-255 characters");
  }
}

function assertApiRoot(root: string): string {
  const { protocol, hostname } = new URL(root);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
  if (protocol !== "https:" && !(protocol === "http:" && local)) {
    throw new TypeError("apiRoot must use https (http is allowed only on localhost)");
  }
  return root;
}

export class TelegramReverseOtp extends EventEmitter<TelegramReverseOtpEvents> {
  // Private fields keep the token and key out of console.log and JSON.stringify.
  readonly #api: TelegramApi;
  readonly #codeKey: Buffer;
  readonly #webhookSecret: string | undefined;
  readonly #store: Store;
  readonly #appName: string;
  readonly #codeFormat: CodeFormat;
  readonly #ttl: number;
  readonly #maxAttempts: number;
  readonly #messages: Messages;
  #ready: Promise<void> | undefined;
  #username: Promise<string> | undefined;
  #lastCleanup = 0;
  #polling: { abort: AbortController; done: Promise<void> } | undefined;

  constructor(options: TelegramReverseOtpOptions) {
    super({ captureRejections: true });
    if (!/^\d+:[\w-]{30,}$/.test(options.botToken ?? "")) {
      throw new TypeError("botToken is missing or malformed");
    }
    if (!options.appName) throw new TypeError("appName is required");
    if (options.webhookSecret !== undefined && !/^[\w-]{16,256}$/.test(options.webhookSecret)) {
      throw new TypeError("webhookSecret must be 16-256 characters from A-Z a-z 0-9 _ -");
    }
    this.#api = new TelegramApi(
      options.botToken,
      assertApiRoot(options.apiRoot ?? "https://api.telegram.org"),
    );
    // A bare hash of a short code can be reversed instantly from a database
    // leak, so codes are HMACed with a key that is never stored.
    this.#codeKey = createHmac("sha256", options.botToken).update("telegram-reverse-otp:code:v1").digest();
    this.#webhookSecret = options.webhookSecret;
    this.#store = options.store ?? new MemoryStore();
    this.#appName = options.appName;
    this.#codeFormat = {
      codeLength: options.codeLength ?? 6,
      codeType: options.codeType ?? "numeric",
    };
    assertCodeFormat(this.#codeFormat);
    this.#ttl = assertInteger("codeTtlMs", options.codeTtlMs ?? 300_000, 1_000, 3_600_000);
    this.#maxAttempts = assertInteger("maxAttempts", options.maxAttempts ?? 5, 1, 10);
    this.#messages = { ...defaultMessages, ...options.messages };
    // An "error" event without listeners would crash the process, so log instead.
    this.on("error", (err) => {
      if (this.listenerCount("error") === 1) console.error("[telegram-reverse-otp]", err);
    });
  }

  // ---------------------------------------------------------------- linking

  /**
   * Start linking a user. Only call this for a user your app has already
   * authenticated. Any earlier pending verification of theirs is cancelled.
   */
  async createVerification(input: {
    /** The user's ID in your application. */
    userId: string;
    /** Shown by the bot so the user can see which account is being linked. */
    accountLabel?: string;
    /** Whether notifications start enabled. Default true; users can send /stop. */
    notificationConsent?: boolean;
    /** Override the default code length for this verification. */
    codeLength?: number;
    /** Override the default code type for this verification. */
    codeType?: CodeType;
  }): Promise<Verification> {
    assertUserId(input.userId);
    const format: CodeFormat = {
      codeLength: input.codeLength ?? this.#codeFormat.codeLength,
      codeType: input.codeType ?? this.#codeFormat.codeType,
    };
    assertCodeFormat(format);
    await this.#init();
    const username = await this.#botUsername();
    const now = Date.now();
    if (now - this.#lastCleanup > 60_000) {
      this.#lastCleanup = now;
      await this.#store.deleteExpired(now - SESSION_RETENTION_MS);
    }
    await this.#store.cancelSessions(input.userId);

    const id = randomBytes(24).toString("base64url");
    const token = randomBytes(32).toString("base64url");
    const code = generateCode(format);
    const expiresAt = now + this.#ttl;
    const label = input.accountLabel?.replace(/[\p{C}\s]+/gu, " ").trim().slice(0, 64);
    await this.#store.createSession({
      id,
      userId: input.userId,
      tokenHash: sha256(token),
      codeHash: this.#hashCode(id, code),
      ...format,
      accountLabel: label || null,
      consent: input.notificationConsent ?? true,
      status: "pending",
      attempts: 0,
      expiresAt,
      verifiedAt: null,
    });

    const url = `https://t.me/${username}?start=${token}`;
    const svg = qrSvg(url);
    return {
      id,
      code,
      url,
      qrSvg: svg,
      qrDataUrl: `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`,
      expiresAt: new Date(expiresAt),
    };
  }

  /** Current state of a verification, or null if the ID is unknown. */
  async getVerification(id: string): Promise<VerificationState | null> {
    if (typeof id !== "string") return null;
    await this.#init();
    const s = await this.#store.getSession(id);
    if (!s) return null;
    return {
      id: s.id,
      userId: s.userId,
      status: s.status === "pending" && s.expiresAt <= Date.now() ? "expired" : s.status,
      expiresAt: new Date(s.expiresAt),
      verifiedAt: s.verifiedAt === null ? null : new Date(s.verifiedAt),
    };
  }

  /** The Telegram connection of a user, or null. */
  async getConnection(userId: string): Promise<Connection | null> {
    assertUserId(userId);
    await this.#init();
    return this.#store.getConnection(userId);
  }

  /** Every application user linked to a Telegram chat, e.g. to enforce one account per person. */
  async getConnectionsByChat(chatId: string): Promise<Connection[]> {
    await this.#init();
    return this.#store.getConnectionsByChat(chatId);
  }

  /** Unlink a user and forget their chat ID. Returns false if they were not linked. */
  async disconnect(userId: string): Promise<boolean> {
    assertUserId(userId);
    await this.#init();
    await this.#store.cancelSessions(userId);
    return this.#store.deleteConnection(userId);
  }

  /** Turn a user's notifications on or off, e.g. from your settings page. */
  async setNotificationConsent(userId: string, consent: boolean): Promise<void> {
    assertUserId(userId);
    await this.#init();
    await this.#store.updateConnections({ userId }, { consent });
  }

  // ---------------------------------------------------------- notifications

  /** Send a message to a linked user. Delivery problems are returned, not thrown. */
  async notify(userId: string, text: string, options: NotifyOptions = {}): Promise<NotifyResult> {
    assertUserId(userId);
    if (typeof text !== "string" || text.trim() === "") throw new TypeError("text must not be empty");
    try {
      await this.#init();
      const connection = await this.#store.getConnection(userId);
      if (!connection) return { ok: false, reason: "not_connected" };
      if (!connection.consent) return { ok: false, reason: "no_consent" };
      if (connection.status === "blocked") return { ok: false, reason: "blocked" };
      const { chatId } = connection;
      try {
        const sent = await this.#api.call<{ message_id: number }>("sendMessage", {
          chat_id: chatId,
          text,
          parse_mode: options.parseMode,
          disable_notification: options.silent,
          protect_content: options.protectContent,
          reply_markup: options.buttons?.length
            ? { inline_keyboard: options.buttons.map(({ text, url }) => [{ text, url }]) }
            : undefined,
        });
        if (connection.status !== "active") {
          await this.#store.updateConnections({ chatId }, { status: "active" });
        }
        return { ok: true, messageId: sent.message_id };
      } catch (err) {
        if (err instanceof TelegramApiError && err.code === 403) {
          await this.#store.updateConnections({ chatId }, { status: "blocked" });
          return { ok: false, reason: "blocked" };
        }
        if (err instanceof TelegramApiError && err.code === 400 && /chat not found/i.test(err.description)) {
          await this.#store.updateConnections({ chatId }, { status: "unknown" });
          return { ok: false, reason: "unreachable" };
        }
        throw err;
      }
    } catch (err) {
      return { ok: false, reason: "failed", error: toError(err) };
    }
  }

  /** Send one message to many users, paced to stay under Telegram's rate limit. */
  async broadcast(
    userIds: Iterable<string>,
    text: string,
    options: NotifyOptions = {},
  ): Promise<BroadcastResult[]> {
    const results: BroadcastResult[] = [];
    for (const userId of new Set(userIds)) {
      const result = await this.notify(userId, text, options);
      results.push({ userId, ...result });
      if (result.ok || result.reason === "failed") await sleep(BROADCAST_GAP_MS);
    }
    return results;
  }

  // ------------------------------------------------------ receiving updates

  /**
   * Receive updates by long polling. Needs no public URL. Run it in exactly one
   * process per bot; use a webhook if your app has several instances.
   */
  async start(): Promise<void> {
    if (this.#polling) return;
    const abort = new AbortController();
    let finish!: () => void;
    this.#polling = { abort, done: new Promise((resolve) => (finish = resolve)) };
    try {
      await this.#init();
      await this.#botUsername();
      const { url } = await this.#api.call<{ url: string }>("getWebhookInfo");
      if (url) {
        throw new Error("This bot has a webhook set. Call deleteWebhook() before start().");
      }
    } catch (err) {
      this.#polling = undefined;
      finish();
      throw err;
    }
    void this.#poll(abort.signal).finally(finish);
  }

  /** Stop long polling and wait for the current update to finish. */
  async stop(): Promise<void> {
    const polling = this.#polling;
    if (!polling) return;
    polling.abort.abort();
    await polling.done;
    if (this.#polling === polling) this.#polling = undefined;
  }

  async #poll(signal: AbortSignal): Promise<void> {
    let offset = 0;
    let failures = 0;
    while (!signal.aborted) {
      let updates: Update[];
      try {
        updates = await this.#api.call<Update[]>(
          "getUpdates",
          { offset, timeout: POLL_SECONDS, allowed_updates: ["message", "my_chat_member"] },
          { signal, timeoutMs: (POLL_SECONDS + 10) * 1000 },
        );
        failures = 0;
      } catch (err) {
        if (signal.aborted) return;
        this.emit("error", toError(err));
        await sleep(Math.min(1000 * 2 ** failures++, 30_000), signal);
        continue;
      }
      for (const update of updates) {
        if (signal.aborted) return;
        offset = update.update_id + 1;
        try {
          await this.#process(update);
        } catch (err) {
          this.emit("error", toError(err));
        }
      }
    }
  }

  /** Point Telegram at your webhook endpoint. Call once per deployment, not per request. */
  async setWebhook(url: string): Promise<void> {
    if (new URL(url).protocol !== "https:") throw new TypeError("The webhook URL must use https");
    await this.#api.call("setWebhook", {
      url,
      secret_token: this.#requireWebhookSecret(),
      allowed_updates: ["message", "my_chat_member"],
    });
  }

  async deleteWebhook(): Promise<void> {
    await this.#api.call("deleteWebhook");
  }

  /** Webhook endpoint for `node:http`, Express and similar. */
  webhookHandler(): (req: IncomingMessage & { body?: unknown }, res: ServerResponse) => Promise<void> {
    this.#requireWebhookSecret();
    return async (req, res) => {
      const reply = (status: number) => {
        res.statusCode = status;
        res.end();
      };
      try {
        if (req.method !== "POST") return reply(405);
        if (!this.#isFromTelegram(req.headers["x-telegram-bot-api-secret-token"])) return reply(401);
        let body = req.body; // already parsed by e.g. express.json()
        if (body === undefined) {
          const chunks: Buffer[] = [];
          let size = 0;
          for await (const chunk of req as AsyncIterable<Buffer>) {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) return reply(413);
            chunks.push(chunk);
          }
          body = Buffer.concat(chunks).toString("utf8");
        }
        reply(await this.#processWebhookBody(body));
      } catch (err) {
        this.emit("error", toError(err));
        if (!res.writableEnded) reply(500);
      }
    };
  }

  /** Webhook endpoint for frameworks using web `Request`/`Response` (Next.js, Hono...). */
  async handleWebhookRequest(request: Request): Promise<Response> {
    this.#requireWebhookSecret();
    if (request.method !== "POST") return new Response(null, { status: 405 });
    if (!this.#isFromTelegram(request.headers.get("x-telegram-bot-api-secret-token"))) {
      return new Response(null, { status: 401 });
    }
    return new Response(null, { status: await this.#processWebhookBody(await request.text()) });
  }

  /**
   * Feed in an update yourself, if the bot already runs on another framework.
   * Returns false if the update was not meant for this library.
   */
  async handleUpdate(update: Update): Promise<boolean> {
    await this.#init();

    const member = update.my_chat_member;
    if (member) {
      if (member.chat.type !== "private") return false;
      const status = member.new_chat_member.status === "kicked" ? "blocked" : "active";
      await this.#store.updateConnections({ chatId: String(member.chat.id) }, { status });
      return true;
    }

    // Private chats only: in a group, anyone could complete the verification
    // and everyone would read the notifications.
    const message = update.message;
    if (!message?.text || message.chat.type !== "private" || !message.from || message.from.is_bot) {
      return false;
    }
    const chatId = String(message.chat.id);
    const text = message.text.trim();

    const start = /^\/start(?:@\w+)? ([\w-]{43})$/.exec(text);
    if (start) {
      await this.#onStart(chatId, start[1]!);
      return true;
    }
    if (!text.startsWith("/")) return this.#onCode(chatId, normalizeCode(text), message.from);

    const command = /^\/(stop|resume)(?:@\w+)?$/.exec(text)?.[1];
    if (command) {
      if ((await this.#store.getConnectionsByChat(chatId)).length === 0) return false;
      const consent = command === "resume";
      await this.#store.updateConnections({ chatId }, { consent });
      const ctx = { appName: this.#appName };
      await this.#reply(
        chatId,
        consent ? this.#messages.notificationsOn(ctx) : this.#messages.notificationsOff(ctx),
      );
      return true;
    }
    return false;
  }

  // -------------------------------------------------------------- internals

  async #onStart(chatId: string, token: string): Promise<void> {
    const session = await this.#store.getSessionByTokenHash(sha256(token));
    if (!session || session.status !== "pending" || session.expiresAt <= Date.now()) {
      await this.#reply(chatId, this.#messages.expired({ appName: this.#appName }));
      return;
    }
    await this.#store.setPendingChat(chatId, session.id, session.expiresAt);
    await this.#reply(chatId, this.#messages.askCode(this.#context(session)));
  }

  async #onCode(
    chatId: string,
    code: string,
    from: { id: number; username?: string; first_name?: string },
  ): Promise<boolean> {
    const sessionId = await this.#store.getPendingChat(chatId);
    if (!sessionId) return false;
    const now = Date.now();
    const session = await this.#store.getSession(sessionId);
    if (session && !hasCodeShape(code, session)) {
      if (session.status !== "pending" || session.expiresAt <= now) return false;
      await this.#reply(chatId, this.#messages.invalidFormat(this.#context(session)));
      return true;
    }
    // The attempt is spent before comparing, so parallel guesses cannot exceed the limit.
    const attempts = session && (await this.#store.consumeAttempt(sessionId, this.#maxAttempts, now));
    if (!session || attempts === null) {
      await this.#store.deletePendingChat(chatId);
      await this.#reply(chatId, this.#messages.expired({ appName: this.#appName }));
      return true;
    }
    const ctx = this.#context(session);

    if (!safeEqual(this.#hashCode(session.id, code), session.codeHash)) {
      const attemptsLeft = this.#maxAttempts - attempts;
      if (attemptsLeft > 0) {
        await this.#reply(chatId, this.#messages.wrongCode({ ...ctx, attemptsLeft }));
      } else {
        await this.#store.failSession(session.id);
        await this.#store.deletePendingChat(chatId);
        await this.#reply(chatId, this.#messages.tooManyAttempts(ctx));
      }
      return true;
    }

    const previous = await this.#store.getConnection(session.userId);
    if (!(await this.#store.completeSession(session.id, now))) {
      await this.#store.deletePendingChat(chatId);
      await this.#reply(chatId, this.#messages.expired({ appName: this.#appName }));
      return true;
    }
    try {
      await this.#store.saveConnection({
        userId: session.userId,
        chatId,
        status: "active",
        consent: session.consent,
        verifiedAt: now,
      });
    } catch (err) {
      // Never report "verified" for a user who has no saved connection.
      await this.#store.failSession(session.id);
      throw err;
    }
    await this.#store.deletePendingChat(chatId);

    try {
      this.emit("verified", {
        verificationId: session.id,
        userId: session.userId,
        chatId,
        telegramUser: { id: from.id, username: from.username, firstName: from.first_name },
      });
    } catch (err) {
      this.emit("error", toError(err)); // a throwing listener must not undo the link
    }
    await this.#reply(chatId, this.#messages.verified({ ...ctx, consent: session.consent }));
    if (previous && previous.chatId !== chatId) {
      await this.#reply(previous.chatId, this.#messages.replaced(ctx));
    }
    return true;
  }

  /** `handleUpdate`, plus a help message for private messages nobody handled. */
  async #process(update: Update): Promise<void> {
    if (await this.handleUpdate(update)) return;
    const message = update.message;
    if (message?.chat.type === "private" && message.from && !message.from.is_bot) {
      await this.#reply(String(message.chat.id), this.#messages.help({ appName: this.#appName }));
    }
  }

  async #processWebhookBody(body: unknown): Promise<number> {
    let update: unknown = body;
    if (typeof body === "string") {
      try {
        update = JSON.parse(body);
      } catch {
        return 400;
      }
    }
    if (typeof update !== "object" || update === null || !("update_id" in update)) return 400;
    try {
      await this.#process(update as Update);
      return 200;
    } catch (err) {
      this.emit("error", toError(err));
      return 500; // Telegram will retry
    }
  }

  /** Bot replies are best effort: the user may have blocked the bot meanwhile. */
  async #reply(chatId: string, text: string): Promise<void> {
    try {
      await this.#api.call("sendMessage", { chat_id: chatId, text });
    } catch (err) {
      if (err instanceof TelegramApiError && err.code === 403) return;
      this.emit("error", toError(err));
    }
  }

  #context(session: Session) {
    const { accountLabel, codeLength, codeType } = session;
    return { appName: this.#appName, accountLabel, codeLength, codeType };
  }

  #hashCode(sessionId: string, code: string): string {
    return createHmac("sha256", this.#codeKey).update(`${sessionId}:${code}`).digest("hex");
  }

  #requireWebhookSecret(): string {
    if (!this.#webhookSecret) throw new Error("Set the webhookSecret option to use webhooks");
    return this.#webhookSecret;
  }

  #isFromTelegram(header: string | string[] | null | undefined): boolean {
    return typeof header === "string" && safeEqual(header, this.#requireWebhookSecret());
  }

  /** Initialise the store once; a failed attempt is retried on the next call. */
  #init(): Promise<void> {
    this.#ready ??= (async () => this.#store.init?.())().catch((err) => {
      this.#ready = undefined;
      throw err;
    });
    return this.#ready;
  }

  #botUsername(): Promise<string> {
    this.#username ??= this.#api
      .call<{ username: string }>("getMe")
      .then((me) => me.username)
      .catch((err) => {
        this.#username = undefined;
        throw err;
      });
    return this.#username;
  }
}
