import type { CodeType } from "./code.js";
import type { Connection, Session, SessionStatus, Store, TelegramStatus } from "./store.js";

type Param = string | number | null;
type Row = Record<string, unknown>;
type Query = (sql: string, params: Param[]) => Promise<Row[]>;

/** Schema used by the SQL stores, exported for people who manage their own migrations. */
export const SQL_SCHEMA: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS trotp_sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    code_hash TEXT NOT NULL,
    code_length INTEGER NOT NULL,
    code_type TEXT NOT NULL,
    account_label TEXT,
    consent INTEGER NOT NULL,
    status TEXT NOT NULL,
    attempts INTEGER NOT NULL,
    expires_at BIGINT NOT NULL,
    verified_at BIGINT
  )`,
  `CREATE INDEX IF NOT EXISTS trotp_sessions_user ON trotp_sessions (user_id)`,
  `CREATE INDEX IF NOT EXISTS trotp_sessions_expires ON trotp_sessions (expires_at)`,
  `CREATE TABLE IF NOT EXISTS trotp_pending_chats (
    chat_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    expires_at BIGINT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS trotp_connections (
    user_id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL,
    status TEXT NOT NULL,
    consent INTEGER NOT NULL,
    verified_at BIGINT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS trotp_connections_chat ON trotp_connections (chat_id)`,
];

const toSession = (r: Row): Session => ({
  id: r.id as string,
  userId: r.user_id as string,
  tokenHash: r.token_hash as string,
  codeHash: r.code_hash as string,
  codeLength: Number(r.code_length),
  codeType: r.code_type as CodeType,
  accountLabel: r.account_label as string | null,
  consent: Number(r.consent) === 1,
  status: r.status as SessionStatus,
  attempts: Number(r.attempts),
  expiresAt: Number(r.expires_at), // Postgres returns BIGINT as a string
  verifiedAt: r.verified_at === null ? null : Number(r.verified_at),
});

const toConnection = (r: Row): Connection => ({
  userId: r.user_id as string,
  chatId: r.chat_id as string,
  status: r.status as TelegramStatus,
  consent: Number(r.consent) === 1,
  verifiedAt: Number(r.verified_at),
});

class SqlStore implements Store {
  readonly #query: Query;
  constructor(query: Query) {
    this.#query = query;
  }

  async init() {
    for (const statement of SQL_SCHEMA) await this.#query(statement, []);
  }
  async createSession(s: Session) {
    await this.#query(
      `INSERT INTO trotp_sessions
        (id, user_id, token_hash, code_hash, account_label, consent, status, attempts, expires_at, verified_at, code_length, code_type)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [s.id, s.userId, s.tokenHash, s.codeHash, s.accountLabel, s.consent ? 1 : 0, s.status, s.attempts, s.expiresAt, s.verifiedAt, s.codeLength, s.codeType],
    );
  }
  async getSession(id: string) {
    const [row] = await this.#query(`SELECT * FROM trotp_sessions WHERE id = $1`, [id]);
    return row ? toSession(row) : null;
  }
  async getSessionByTokenHash(tokenHash: string) {
    const [row] = await this.#query(`SELECT * FROM trotp_sessions WHERE token_hash = $1`, [tokenHash]);
    return row ? toSession(row) : null;
  }
  async consumeAttempt(id: string, max: number, now: number) {
    const [row] = await this.#query(
      `UPDATE trotp_sessions SET attempts = attempts + 1
       WHERE id = $1 AND status = 'pending' AND attempts < $2 AND expires_at > $3
       RETURNING attempts`,
      [id, max, now],
    );
    return row ? Number(row.attempts) : null;
  }
  async completeSession(id: string, now: number) {
    const rows = await this.#query(
      `UPDATE trotp_sessions SET status = 'verified', verified_at = $1
       WHERE id = $2 AND status = 'pending' RETURNING id`,
      [now, id],
    );
    return rows.length === 1;
  }
  async failSession(id: string) {
    await this.#query(`UPDATE trotp_sessions SET status = 'failed' WHERE id = $1`, [id]);
  }
  async cancelSessions(userId: string) {
    await this.#query(
      `UPDATE trotp_sessions SET status = 'cancelled' WHERE user_id = $1 AND status = 'pending'`,
      [userId],
    );
  }
  async deleteExpired(before: number) {
    await this.#query(`DELETE FROM trotp_sessions WHERE expires_at < $1`, [before]);
    await this.#query(`DELETE FROM trotp_pending_chats WHERE expires_at < $1`, [before]);
  }
  async setPendingChat(chatId: string, sessionId: string, expiresAt: number) {
    await this.#query(
      `INSERT INTO trotp_pending_chats (chat_id, session_id, expires_at) VALUES ($1, $2, $3)
       ON CONFLICT (chat_id) DO UPDATE SET session_id = excluded.session_id, expires_at = excluded.expires_at`,
      [chatId, sessionId, expiresAt],
    );
  }
  async getPendingChat(chatId: string) {
    const [row] = await this.#query(`SELECT session_id FROM trotp_pending_chats WHERE chat_id = $1`, [chatId]);
    return row ? (row.session_id as string) : null;
  }
  async deletePendingChat(chatId: string) {
    await this.#query(`DELETE FROM trotp_pending_chats WHERE chat_id = $1`, [chatId]);
  }
  async saveConnection(c: Connection) {
    await this.#query(
      `INSERT INTO trotp_connections (user_id, chat_id, status, consent, verified_at) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (user_id) DO UPDATE SET chat_id = excluded.chat_id, status = excluded.status,
         consent = excluded.consent, verified_at = excluded.verified_at`,
      [c.userId, c.chatId, c.status, c.consent ? 1 : 0, c.verifiedAt],
    );
  }
  async getConnection(userId: string) {
    const [row] = await this.#query(`SELECT * FROM trotp_connections WHERE user_id = $1`, [userId]);
    return row ? toConnection(row) : null;
  }
  async getConnectionsByChat(chatId: string) {
    const rows = await this.#query(`SELECT * FROM trotp_connections WHERE chat_id = $1`, [chatId]);
    return rows.map(toConnection);
  }
  async updateConnections(
    where: { userId: string } | { chatId: string },
    patch: { status?: TelegramStatus; consent?: boolean },
  ) {
    const [column, value] =
      "userId" in where ? (["user_id", where.userId] as const) : (["chat_id", where.chatId] as const);
    await this.#query(
      `UPDATE trotp_connections SET status = COALESCE($1, status), consent = COALESCE($2, consent)
       WHERE ${column} = $3`,
      [patch.status ?? null, patch.consent === undefined ? null : patch.consent ? 1 : 0, value],
    );
  }
  async deleteConnection(userId: string) {
    const rows = await this.#query(`DELETE FROM trotp_connections WHERE user_id = $1 RETURNING user_id`, [userId]);
    return rows.length > 0;
  }
}

/** Anything with a `pg`-style `query(text, params)`: a `pg` Pool or Client, PGlite, etc. */
export interface PostgresLike {
  query(text: string, params?: any[]): Promise<{ rows: any[] }>;
}

/** Store backed by PostgreSQL. Safe to share between several app instances. */
export function postgresStore(pool: PostgresLike): Store {
  return new SqlStore(async (sql, params) => (await pool.query(sql, params)).rows);
}

/** The part of `DatabaseSync` from `node:sqlite` that is used. */
export interface SqliteLike {
  prepare(sql: string): { all(...params: any[]): unknown[] };
}

/** Store backed by SQLite: `sqliteStore(new DatabaseSync("telegram.db"))`. */
export function sqliteStore(db: SqliteLike): Store {
  return new SqlStore(async (sql, params) => {
    const ordered: Param[] = [];
    const text = sql.replace(/\$(\d+)/g, (_, n: string) => {
      ordered.push(params[Number(n) - 1]!);
      return "?";
    });
    return db.prepare(text).all(...ordered) as Row[];
  });
}
