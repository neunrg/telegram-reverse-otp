import type { CodeType } from "./code.js";

export type TelegramStatus = "active" | "blocked" | "unknown";
export type SessionStatus = "pending" | "verified" | "failed" | "cancelled";

export interface Session {
  id: string;
  userId: string;
  /** SHA-256 of the deep-link token. The token itself is never stored. */
  tokenHash: string;
  /** Keyed HMAC of the code. The code itself is never stored. */
  codeHash: string;
  codeLength: number;
  codeType: CodeType;
  accountLabel: string | null;
  consent: boolean;
  status: SessionStatus;
  attempts: number;
  expiresAt: number;
  verifiedAt: number | null;
}

export interface Connection {
  userId: string;
  chatId: string;
  status: TelegramStatus;
  /** Whether the user currently wants notifications. */
  consent: boolean;
  verifiedAt: number;
}

/**
 * Persistence contract. All timestamps are epoch milliseconds.
 * `consumeAttempt` and `completeSession` MUST be atomic: they are what enforce
 * the attempt limit and single use when requests race.
 */
export interface Store {
  /** Create tables etc. Called once before first use. */
  init?(): Promise<void>;

  createSession(session: Session): Promise<void>;
  getSession(id: string): Promise<Session | null>;
  getSessionByTokenHash(tokenHash: string): Promise<Session | null>;
  /**
   * Atomically add one attempt if the session is pending, unexpired at `now` and
   * below `max` attempts. Returns the new attempt count, or null if not allowed.
   */
  consumeAttempt(id: string, max: number, now: number): Promise<number | null>;
  /** Atomically move pending -> verified. Returns false if it was not pending. */
  completeSession(id: string, now: number): Promise<boolean>;
  /** Mark a session failed, whatever its current status. */
  failSession(id: string): Promise<void>;
  /** Move all of a user's pending sessions to cancelled. */
  cancelSessions(userId: string): Promise<void>;
  /** Delete sessions and pending chats that expired before the given time. */
  deleteExpired(before: number): Promise<void>;

  /** Remember which session a chat is entering a code for (one per chat). */
  setPendingChat(chatId: string, sessionId: string, expiresAt: number): Promise<void>;
  getPendingChat(chatId: string): Promise<string | null>;
  deletePendingChat(chatId: string): Promise<void>;

  /** Insert or replace the connection for `connection.userId`. */
  saveConnection(connection: Connection): Promise<void>;
  getConnection(userId: string): Promise<Connection | null>;
  getConnectionsByChat(chatId: string): Promise<Connection[]>;
  /** Patch every connection matching the user or chat. */
  updateConnections(
    where: { userId: string } | { chatId: string },
    patch: { status?: TelegramStatus; consent?: boolean },
  ): Promise<void>;
  deleteConnection(userId: string): Promise<boolean>;
}

/** In-memory store for development and tests. Everything is lost on restart. */
export class MemoryStore implements Store {
  readonly #sessions = new Map<string, Session>();
  readonly #pending = new Map<string, { sessionId: string; expiresAt: number }>();
  readonly #connections = new Map<string, Connection>();

  async createSession(session: Session) {
    this.#sessions.set(session.id, { ...session });
  }
  async getSession(id: string) {
    const s = this.#sessions.get(id);
    return s ? { ...s } : null;
  }
  async getSessionByTokenHash(tokenHash: string) {
    for (const s of this.#sessions.values()) if (s.tokenHash === tokenHash) return { ...s };
    return null;
  }
  async consumeAttempt(id: string, max: number, now: number) {
    const s = this.#sessions.get(id);
    if (!s || s.status !== "pending" || s.expiresAt <= now || s.attempts >= max) return null;
    return ++s.attempts;
  }
  async completeSession(id: string, now: number) {
    const s = this.#sessions.get(id);
    if (!s || s.status !== "pending") return false;
    s.status = "verified";
    s.verifiedAt = now;
    return true;
  }
  async failSession(id: string) {
    const s = this.#sessions.get(id);
    if (s) s.status = "failed";
  }
  async cancelSessions(userId: string) {
    for (const s of this.#sessions.values()) {
      if (s.userId === userId && s.status === "pending") s.status = "cancelled";
    }
  }
  async deleteExpired(before: number) {
    for (const [k, s] of this.#sessions) if (s.expiresAt < before) this.#sessions.delete(k);
    for (const [k, p] of this.#pending) if (p.expiresAt < before) this.#pending.delete(k);
  }
  async setPendingChat(chatId: string, sessionId: string, expiresAt: number) {
    this.#pending.set(chatId, { sessionId, expiresAt });
  }
  async getPendingChat(chatId: string) {
    return this.#pending.get(chatId)?.sessionId ?? null;
  }
  async deletePendingChat(chatId: string) {
    this.#pending.delete(chatId);
  }
  async saveConnection(connection: Connection) {
    this.#connections.set(connection.userId, { ...connection });
  }
  async getConnection(userId: string) {
    const c = this.#connections.get(userId);
    return c ? { ...c } : null;
  }
  async getConnectionsByChat(chatId: string) {
    return [...this.#connections.values()].filter((c) => c.chatId === chatId).map((c) => ({ ...c }));
  }
  async updateConnections(
    where: { userId: string } | { chatId: string },
    patch: { status?: TelegramStatus; consent?: boolean },
  ) {
    for (const c of this.#connections.values()) {
      if ("userId" in where ? c.userId !== where.userId : c.chatId !== where.chatId) continue;
      if (patch.status !== undefined) c.status = patch.status;
      if (patch.consent !== undefined) c.consent = patch.consent;
    }
  }
  async deleteConnection(userId: string) {
    return this.#connections.delete(userId);
  }
}
