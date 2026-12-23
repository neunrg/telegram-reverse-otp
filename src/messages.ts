import type { CodeFormat } from "./code.js";

export interface MessageContext extends CodeFormat {
  appName: string;
  /** Label passed to `createVerification`, if any. */
  accountLabel: string | null;
}

/** Texts the bot sends. All are sent as plain text, so no escaping is needed. */
export interface Messages {
  askCode(ctx: MessageContext): string;
  verified(ctx: MessageContext & { consent: boolean }): string;
  wrongCode(ctx: MessageContext & { attemptsLeft: number }): string;
  /** The text does not look like a code. This does not use up an attempt. */
  invalidFormat(ctx: MessageContext): string;
  tooManyAttempts(ctx: MessageContext): string;
  /** The link or code is unknown, expired, cancelled or already used. */
  expired(ctx: { appName: string }): string;
  /** Sent to the previous Telegram account when a user links a different one. */
  replaced(ctx: MessageContext): string;
  notificationsOff(ctx: { appName: string }): string;
  notificationsOn(ctx: { appName: string }): string;
  help(ctx: { appName: string }): string;
}

const account = (ctx: MessageContext) =>
  ctx.accountLabel ? `${ctx.appName} account "${ctx.accountLabel}"` : `${ctx.appName} account`;

const UNITS = { numeric: "digit", alphabetic: "letter", alphanumeric: "character" } as const;
const codeName = (ctx: MessageContext) => `${ctx.codeLength}-${UNITS[ctx.codeType]} code`;

export const defaultMessages: Messages = {
  askCode: (ctx) =>
    `You are linking this Telegram account to the ${account(ctx)}.\n\n` +
    `Send the ${codeName(ctx)} shown on the ${ctx.appName} page you opened yourself.\n\n` +
    `⚠️ If someone else sent you this link or a code, do not continue.`,
  verified: (ctx) =>
    `✅ Verified. This chat is now linked to your ${account(ctx)}.\n\n` +
    (ctx.consent
      ? `You will receive notifications here. Send /stop to turn them off.`
      : `Notifications are off. Send /resume to turn them on.`),
  wrongCode: (ctx) => `❌ That code is not correct. Attempts left: ${ctx.attemptsLeft}.`,
  invalidFormat: (ctx) => `Please send only the ${codeName(ctx)} shown on the ${ctx.appName} page.`,
  tooManyAttempts: (ctx) => `❌ Too many wrong codes. Start again from ${ctx.appName}.`,
  expired: (ctx) => `This link or code is no longer valid. Get a new one from ${ctx.appName}.`,
  replaced: (ctx) =>
    `⚠️ Your ${account(ctx)} was just linked to a different Telegram account, so this chat is no longer connected. ` +
    `If this was not you, secure your account now.`,
  notificationsOff: (ctx) => `🔕 ${ctx.appName} notifications are off. Send /resume to turn them on.`,
  notificationsOn: (ctx) => `🔔 ${ctx.appName} notifications are on. Send /stop to turn them off.`,
  help: (ctx) => `To link your account, open ${ctx.appName} and scan the QR code shown there.`,
};
