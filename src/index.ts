export { TelegramReverseOtp } from "./connect.js";
export type {
  BroadcastResult,
  NotifyOptions,
  NotifyResult,
  TelegramReverseOtpEvents,
  TelegramReverseOtpOptions,
  TelegramUser,
  Update,
  Verification,
  VerificationState,
  VerifiedEvent,
} from "./connect.js";
export { TelegramApiError } from "./api.js";
export type { CodeFormat, CodeType } from "./code.js";
export { defaultMessages } from "./messages.js";
export type { MessageContext, Messages } from "./messages.js";
export { qrSvg } from "./qr.js";
export { postgresStore, sqliteStore, SQL_SCHEMA } from "./sql.js";
export type { PostgresLike, SqliteLike } from "./sql.js";
export { MemoryStore } from "./store.js";
export type { Connection, Session, SessionStatus, Store, TelegramStatus } from "./store.js";

/** Escape untrusted text for use in a notification sent with `parseMode: "HTML"`. */
export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
