export class TelegramApiError extends Error {
  override name = "TelegramApiError";
  constructor(
    readonly method: string,
    /** Telegram error code, or 0 when no valid response was received. */
    readonly code: number,
    readonly description: string,
    readonly retryAfter?: number,
  ) {
    super(`Telegram ${method} failed (${code || "network"}): ${description}`);
  }
}

export interface CallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** Longest `retry_after` we are willing to sit out before giving up. */
const MAX_RETRY_AFTER_S = 30;

export const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done);
  });

export class TelegramApi {
  readonly #token: string;
  readonly #root: string;

  constructor(token: string, root: string) {
    this.#token = token;
    this.#root = root.replace(/\/+$/, "");
  }

  /** Call a Bot API method. Retries only on 429, where Telegram guarantees nothing was done. */
  async call<T>(method: string, params: object = {}, options: CallOptions = {}): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#request<T>(method, params, options);
      } catch (err) {
        const wait = err instanceof TelegramApiError ? err.retryAfter : undefined;
        if (wait === undefined || wait > MAX_RETRY_AFTER_S || attempt >= 2) throw err;
        await sleep(wait * 1000, options.signal);
        if (options.signal?.aborted) throw err;
      }
    }
  }

  async #request<T>(method: string, params: object, options: CallOptions): Promise<T> {
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 15_000);
    let status = 0;
    let body: {
      ok?: boolean;
      result?: T;
      error_code?: number;
      description?: string;
      parameters?: { retry_after?: number };
    };
    try {
      const res = await fetch(`${this.#root}/bot${this.#token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(params),
        redirect: "error", // the URL contains the bot token: never follow it elsewhere
        signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
      });
      status = res.status;
      body = (await res.json()) as typeof body;
    } catch (err) {
      // The original error is not attached: it may carry the URL, and so the token.
      const cause = err instanceof Error ? (err.cause as { code?: unknown } | undefined) : undefined;
      const detail = [err instanceof Error ? err.message : "request failed", cause?.code]
        .filter((part) => typeof part === "string")
        .join(": ")
        .replaceAll(this.#token, "<token>");
      throw new TelegramApiError(method, status, detail);
    }
    if (body?.ok !== true) {
      throw new TelegramApiError(
        method,
        body?.error_code ?? status,
        body?.description ?? "unexpected response",
        body?.parameters?.retry_after,
      );
    }
    return body.result as T;
  }
}
