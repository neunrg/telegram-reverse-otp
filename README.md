# telegram-reverse-otp

Reverse OTP verification over Telegram, plus notifications.

With a normal OTP, you send a code to the user and they type it into your site. Here it is reversed:
your site **shows** the code, and the **user sends it** to your Telegram bot. No SMS cost, and once
verified you can message the user on Telegram.

- **Zero runtime dependencies.** Even the QR encoder is built in.
- PostgreSQL, SQLite and in-memory stores included, or bring your own.
- Long polling or webhooks. Works with Express, Next.js, Hono, plain `node:http`.
- TypeScript types. ES module, and `require()` works too.

Requires Node.js 22.13 or newer.

## Contents

- [How it works](#how-it-works)
- [Quick start](#quick-start)
- [Full example: Express](#full-example-express)
- [Usage guide](#usage-guide): [verify](#verify-a-user), [code format](#choose-the-code-format), [notifications](#send-notifications), [connections](#manage-connections), [errors](#handle-errors)
- [Receiving bot messages: polling or webhook](#receiving-bot-messages-polling-or-webhook)
- [Storage](#storage)
- [Customizing bot messages](#customizing-bot-messages)
- [Security](#security)
- [Troubleshooting](#troubleshooting)
- [API reference](#api-reference)

## How it works

1. Your page shows a QR code and a short code (you choose its length and characters).
2. The user scans the QR, which opens your bot, and presses **Start**.
3. The user sends the code to the bot.
4. Your page sees the status change to `verified`.
5. From then on, `notify(userId, text)` reaches them on Telegram.

## Quick start

Create a bot with [@BotFather](https://t.me/BotFather) and copy its token.

```sh
npm install telegram-reverse-otp
```

```js
import { DatabaseSync } from "node:sqlite";
import { TelegramReverseOtp, sqliteStore } from "telegram-reverse-otp";

const telegram = new TelegramReverseOtp({
  botToken: process.env.BOT_TOKEN,
  appName: "Acme",
  store: sqliteStore(new DatabaseSync("telegram.db")),
});

telegram.on("verified", ({ userId, chatId }) => console.log(userId, "linked to", chatId));
await telegram.start(); // receive bot messages by long polling

// In a route, for a user who is ALREADY LOGGED IN to your app:
const v = await telegram.createVerification({
  userId: user.id, // a string
  accountLabel: user.email, // the bot shows this, so users see what they are linking
});
req.session.verificationId = v.id;
// Send v.qrDataUrl (<img src>), v.code and v.url (link for mobile users) to the page.

// In a status route the page polls every couple of seconds:
const state = await telegram.getVerification(req.session.verificationId);
state?.status; // "pending" | "verified" | "failed" | "expired" | "cancelled"

// Any time later:
const result = await telegram.notify(user.id, "Your booking has been confirmed.");
if (!result.ok) console.log(result.reason);
```

[`examples/server.js`](examples/server.js) is a complete demo with a web page.

> Use this to link Telegram to an account that is already logged in, not as a login method. See [Security](#security).

## Full example: Express

**1. Create the bot.** In Telegram, open [@BotFather](https://t.me/BotFather), send `/newbot`, and copy the token.

**2. Install.**

```sh
npm install telegram-reverse-otp express express-session
```

**3. Server** (`server.js`, with `"type": "module"` in your package.json):

```js
import { DatabaseSync } from "node:sqlite";
import express from "express";
import session from "express-session";
import { TelegramReverseOtp, sqliteStore } from "telegram-reverse-otp";

const telegram = new TelegramReverseOtp({
  botToken: process.env.BOT_TOKEN,
  appName: "Acme",
  store: sqliteStore(new DatabaseSync("telegram.db")),
});
await telegram.start();

const app = express();
app.use(session({ secret: process.env.SESSION_SECRET, resave: false, saveUninitialized: false, cookie: { sameSite: "lax" } }));
app.use(express.static("public"));

// Replace with your real login.
app.post("/login", (req, res) => {
  req.session.userId = "user-1";
  res.sendStatus(204);
});

const requireLogin = (req, res, next) => (req.session.userId ? next() : res.sendStatus(401));

app.post("/telegram/connect", requireLogin, async (req, res) => {
  const v = await telegram.createVerification({ userId: req.session.userId });
  req.session.verificationId = v.id;
  res.json({ code: v.code, url: v.url, qrDataUrl: v.qrDataUrl });
});

app.get("/telegram/status", requireLogin, async (req, res) => {
  const state = await telegram.getVerification(req.session.verificationId);
  res.json({ status: state?.status ?? "expired" });
});

app.post("/book", requireLogin, async (req, res) => {
  const result = await telegram.notify(req.session.userId, "Your booking has been confirmed.");
  res.json({ notified: result.ok });
});

app.listen(3000);
```

**4. Page** (`public/index.html`):

```html
<!doctype html>
<meta charset="utf-8">
<button id="connect">Connect Telegram</button>
<div id="box" hidden>
  <p>1. Scan this and press Start, or <a id="link">open Telegram on this device</a></p>
  <img id="qr" width="240" alt="QR code">
  <p>2. Send this code to the bot: <b id="code"></b></p>
</div>
<p id="status"></p>
<script type="module">
  const $ = (id) => document.getElementById(id);
  await fetch("/login", { method: "POST" }); // demo only

  $("connect").onclick = async () => {
    $("connect").disabled = true;
    const v = await (await fetch("/telegram/connect", { method: "POST" })).json();
    $("qr").src = v.qrDataUrl;
    $("link").href = v.url;
    $("code").textContent = v.code;
    $("status").textContent = "Waiting for your code...";
    $("box").hidden = false;

    const timer = setInterval(async () => {
      const { status } = await (await fetch("/telegram/status")).json();
      if (status === "pending") return;
      clearInterval(timer);
      $("box").hidden = true;
      $("connect").disabled = false;
      $("status").textContent = status === "verified" ? "Verified!" : `${status}: please try again`;
    }, 2000);
  };
</script>
```

**5. Run** with `BOT_TOKEN` and `SESSION_SECRET` set, and open http://localhost:3000.

## Usage guide

The examples below use the `telegram` instance from the quick start.

### Verify a user

```js
const v = await telegram.createVerification({
  userId: "user-1",                  // required: your own user ID, as a string
  accountLabel: "jane@example.com",  // optional: shown by the bot
  notificationConsent: true,         // optional: start with notifications on (default)
});
```

| Field | Use |
| --- | --- |
| `v.id` | Pass to `getVerification`. Keep it in the server-side session |
| `v.code` | Show it to the user |
| `v.qrDataUrl` | Use as `<img src>` |
| `v.qrSvg` | The same QR code as SVG markup |
| `v.url` | Link for users who are already on their phone |
| `v.expiresAt` | A `Date`, for a countdown |

Then check the status until it is no longer `pending`:

| Status | Meaning | What to do |
| --- | --- | --- |
| `pending` | Waiting for the user | Keep polling |
| `verified` | Linked | Continue |
| `failed` | Too many wrong codes | Offer a new code |
| `expired` | The time ran out | Offer a new code |
| `cancelled` | A newer verification replaced this one | Offer a new code |

To react on the server, listen for the event:

```js
telegram.on("verified", ({ userId, chatId, telegramUser }) => {
  console.log(`${userId} linked @${telegramUser.username ?? telegramUser.id} (chat ${chatId})`);
});
```

### Choose the code format

Codes can be 3 to 12 characters long: digits, letters, or both.

```js
// Default for the whole app
new TelegramReverseOtp({ botToken, appName, codeLength: 8, codeType: "alphanumeric" });

// Or for a single verification
await telegram.createVerification({ userId, codeLength: 4, codeType: "numeric" });
```

| `codeType` | Example | Characters |
| --- | --- | --- |
| `"numeric"` (default) | `583921` | 0-9 |
| `"alphabetic"` | `KXQPDM` | A-Z without the look-alikes I, L, O |
| `"alphanumeric"` | `K7XQ4M` | The same letters, and 2-9 |

Users can type lower case letters, spaces and dashes. Digits typed on Arabic, Persian, Devanagari, Bengali,
Thai and other non-Latin keyboards are accepted too.
Text that does not look like a code gets a hint and does not use up an attempt.

Shorter codes are easier to guess. Someone who has the QR link but not the code gets `maxAttempts`
guesses: with 5 attempts that is a 1 in 200 chance for 3 digits and 1 in 200,000 for 6 digits.
Use 6 or more unless you have a reason not to.

### Send notifications

```js
import { escapeHtml } from "telegram-reverse-otp";

await telegram.notify(userId, `<b>Payment due</b>\n${escapeHtml(invoice.title)}`, {
  parseMode: "HTML", // default is plain text
  buttons: [{ text: "Pay now", url: "https://acme.example/pay" }],
  silent: false,
  protectContent: false,
});

await telegram.broadcast(userIds, "Maintenance tonight at 22:00"); // paced, returns a result per user
```

`notify` returns `{ ok: true, messageId }` or `{ ok: false, reason }`:

| `reason` | Meaning |
| --- | --- |
| `not_connected` | The user has not linked Telegram |
| `no_consent` | The user turned notifications off |
| `blocked` | The user blocked the bot. Clears when they unblock it |
| `unreachable` | Telegram does not know the chat |
| `failed` | Anything else; see `error`. After a timeout the message may still have arrived |

Users can send `/stop` and `/resume` to the bot to turn notifications off and on.

### Manage connections

```js
const connection = await telegram.getConnection("user-1");
// null, or { userId, chatId, status: "active" | "blocked" | "unknown", consent, verifiedAt }

await telegram.setNotificationConsent("user-1", false); // from your settings page
await telegram.disconnect("user-1");                    // unlink and delete the chat ID

// One Telegram account can be linked to several of your users. To find them:
const linked = await telegram.getConnectionsByChat(chatId);
```

### Handle errors

`notify` and `broadcast` return delivery problems. Other methods throw, for example when Telegram or
your database cannot be reached. Background failures are emitted as `error` events.

```js
import { TelegramApiError } from "telegram-reverse-otp";

telegram.on("error", (err) => logger.error(err));

try {
  await telegram.createVerification({ userId: "user-1" });
} catch (err) {
  if (err instanceof TelegramApiError) console.error(err.code, err.description);
  else throw err;
}
```

## Receiving bot messages: polling or webhook

Your server must receive the messages users send to the bot. Choose one of the two ways:

| | Long polling | Webhook |
| --- | --- | --- |
| How it works | Your server asks Telegram for new messages | Telegram calls your URL |
| Public HTTPS URL | Not needed | Required |
| Best for | Development, a single server process | Serverless, several instances |

### Long polling

```js
await telegram.start();
// On shutdown:
await telegram.stop();
```

Run it in exactly one process per bot.

### Webhook

Set `webhookSecret` when creating the instance (16-256 characters from `A-Z a-z 0-9 _ -`):

```js
const telegram = new TelegramReverseOtp({
  botToken: process.env.BOT_TOKEN,
  appName: "Acme",
  store: postgresStore(new pg.Pool()),
  webhookSecret: process.env.WEBHOOK_SECRET,
});
```

Express:

```js
app.post("/telegram/webhook", telegram.webhookHandler());
```

Next.js (`app/telegram/webhook/route.js`), and similarly any framework with web `Request` and `Response`:

```js
export const POST = (request) => telegram.handleWebhookRequest(request);
```

Then register the URL once per deployment:

```js
await telegram.setWebhook("https://acme.example/telegram/webhook");
```

### With an existing bot

If the bot already runs on grammY, Telegraf or similar, pass raw updates to `handleUpdate(update)`. It returns `false`
for updates that are not for this library. Include `my_chat_member` in your allowed updates to track blocking.

## Storage

```js
import { DatabaseSync } from "node:sqlite";
import pg from "pg"; // npm install pg
import { postgresStore, sqliteStore, MemoryStore } from "telegram-reverse-otp";

postgresStore(new pg.Pool());                    // production, multiple instances
sqliteStore(new DatabaseSync("telegram.db"));    // single server
new MemoryStore();                               // default; development only, lost on restart
```

Tables (`trotp_*`) are created automatically; `SQL_SCHEMA` has the statements if you run your own
migrations. For another database, implement the exported `Store` interface.

Changing the bot token invalidates codes that are pending at that moment. If you switch to a different
bot, users must link again, because a bot can only message users who started it.

## Customizing bot messages

Every text the bot sends can be replaced, for example to match your tone or to translate it into any
language. Texts you leave out keep their English default.

```js
new TelegramReverseOtp({
  botToken: process.env.BOT_TOKEN,
  appName: "Acme",
  messages: {
    askCode: (m) =>
      `Please send the ${m.codeLength}-character code shown on ${m.appName}. ` +
      `If someone else sent you this link, do not continue.`,
    verified: (m) => `Thank you. Your ${m.appName} account is now connected.`,
    wrongCode: (m) => `Incorrect code. Attempts left: ${m.attemptsLeft}.`,
  },
});
```

| Message | Sent when |
| --- | --- |
| `askCode` | The user opened the link. Keep the warning about links from other people |
| `verified` | The code was correct |
| `wrongCode` | The code was wrong and attempts remain |
| `invalidFormat` | The text does not look like a code |
| `tooManyAttempts` | The last attempt was wrong |
| `expired` | The link or code is no longer valid |
| `replaced` | Sent to the old chat when the user links a different Telegram account |
| `notificationsOff`, `notificationsOn` | After `/stop` and `/resume` |
| `help` | Any other message |

## Security

**Use this to link Telegram to an account that is already logged in. Do not use it as a login method.**
An attacker can open your page, then send *their* QR link and code to a victim. If that logged someone
in, the attacker would get the victim's session. When it only links an account, the worst case is that
the victim's chat gets linked to the attacker's account, and the bot's message warns about exactly that.

What the library does:

| Risk | Protection |
| --- | --- |
| Guessing the code | 5 attempts per session, counted atomically; needs the 256-bit QR token first |
| Reusing a code | Single use, enforced atomically; expires after 5 minutes |
| Database leak | QR tokens are stored hashed; codes are stored as HMACs keyed from the bot token |
| Forged webhooks | Secret header is required and compared in constant time |
| Bot token leaks | Removed from errors; not visible in `console.log` or JSON |
| Account takeover by relinking | The previously linked chat gets a warning |
| Group chats | Ignored; only private chats can verify |

What you must do:

- Authenticate the user before `createVerification`, and take `userId` from your session, never from the request body.
- Rate-limit the route that calls `createVerification`, and protect it against CSRF.
- Keep `v.id` in the server-side session, so users can only poll their own verification.
- Keep the bot token and webhook secret in environment variables.

A Telegram chat ID identifies a Telegram account. It does not reveal or verify a phone number.

## Troubleshooting

| Problem | Cause and fix |
| --- | --- |
| `botToken is missing or malformed` | `BOT_TOKEN` is not set in this process |
| `Telegram getMe failed (401)` | The token is wrong or was revoked. Get it again from @BotFather |
| `This bot has a webhook set` | Polling and webhooks cannot be combined. Run `await telegram.deleteWebhook()` once |
| `Telegram getUpdates failed (409)` | Another process is polling with the same token. Use separate bots for development and production |
| The bot does not answer | Neither `start()` nor a webhook is running |
| The webhook returns 401 | `webhookSecret` changed after `setWebhook`. Call `setWebhook` again |
| Links are lost after a restart | You are using the default `MemoryStore`. Use SQLite or PostgreSQL |
| `notify` returns `not_connected` | The `userId` differs from the one passed to `createVerification` |

## API reference

### `new TelegramReverseOtp(options)`

| Option | Default | |
| --- | --- | --- |
| `botToken`, `appName` | required | |
| `store` | `MemoryStore` | |
| `codeLength` | `6` | 3 to 12 |
| `codeType` | `"numeric"` | Or `"alphabetic"`, `"alphanumeric"` |
| `codeTtlMs` | `300000` | Up to 1 hour |
| `maxAttempts` | `5` | Up to 10 |
| `webhookSecret` | | Needed for webhooks; 16-256 of `A-Z a-z 0-9 _ -` |
| `messages` | English | See [Customizing bot messages](#customizing-bot-messages) |
| `apiRoot` | `https://api.telegram.org` | For a self-hosted Bot API server |

### Methods

| | |
| --- | --- |
| `createVerification({ userId, accountLabel?, notificationConsent?, codeLength?, codeType? })` | Start linking. Cancels the user's earlier pending one |
| `getVerification(id)` | State, or `null` |
| `getConnection(userId)` | Chat ID, status, consent, or `null` |
| `getConnectionsByChat(chatId)` | All users linked to one Telegram account |
| `disconnect(userId)` | Unlink and delete the chat ID |
| `notify`, `broadcast`, `setNotificationConsent` | See above |
| `start`, `stop`, `setWebhook`, `deleteWebhook`, `webhookHandler`, `handleWebhookRequest`, `handleUpdate` | See above |

### Events

- `verified`: `{ verificationId, userId, chatId, telegramUser }`
- `error`: background failures. Logged with `console.error` if you add no listener.

## License

MIT
