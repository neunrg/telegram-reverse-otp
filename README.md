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

## Choosing the code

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

Users can type lower case, spaces or dashes, and digits from other keyboards (`٥٨٣`, `५८३`, `５８３`).
Text that does not look like a code gets a hint and does not use up an attempt.

Shorter codes are easier to guess. Someone who has the QR link but not the code gets `maxAttempts`
guesses: with 5 attempts that is a 1 in 200 chance for 3 digits and 1 in 200,000 for 6 digits.
Use 6 or more unless you have a reason not to.

## Security: read this first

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

## Notifications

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

Users can send `/stop` and `/resume` to the bot. From your settings page, use
`setNotificationConsent(userId, boolean)`.

## Receiving updates

**Long polling**: `await telegram.start()` / `await telegram.stop()`. Simplest, needs no public URL.
Run it in exactly one process per bot.

**Webhook**: use this on serverless or with several instances.

```js
const telegram = new TelegramReverseOtp({ /* ... */ webhookSecret: process.env.WEBHOOK_SECRET });

app.post("/telegram", telegram.webhookHandler()); // Express or node:http
export const POST = (req) => telegram.handleWebhookRequest(req); // Next.js, Hono, Bun...

await telegram.setWebhook("https://acme.example/telegram"); // once per deployment
```

**Existing bot** (grammY, Telegraf...): pass raw updates to `handleUpdate(update)`. It returns `false`
for updates that are not for this library. Include `my_chat_member` in your allowed updates to track blocking.

## Stores

```js
import pg from "pg";
import { postgresStore, sqliteStore, MemoryStore } from "telegram-reverse-otp";

postgresStore(new pg.Pool());                    // production, multiple instances
sqliteStore(new DatabaseSync("telegram.db"));    // single server
new MemoryStore();                               // default; development only, lost on restart
```

Tables (`trotp_*`) are created automatically; `SQL_SCHEMA` has the statements if you run your own
migrations. For another database, implement the exported `Store` interface.

Changing the bot token invalidates codes that are pending at that moment. If you switch to a different
bot, users must link again, because a bot can only message users who started it.

## Translating the bot

Every text can be replaced. Anything you leave out stays in English.

```js
new TelegramReverseOtp({
  botToken,
  appName: "Acme",
  messages: {
    askCode: (m) => `${m.appName} के पेज पर दिखा ${m.codeLength} अक्षर का कोड भेजें। अगर यह लिंक किसी और ने भेजा है, तो आगे न बढ़ें।`,
    verified: () => "✅ वेरिफ़ाई हो गया।",
    wrongCode: (m) => `❌ गलत कोड। ${m.attemptsLeft} प्रयास बाकी।`,
  },
});
```

Also available: `invalidFormat`, `tooManyAttempts`, `expired`, `replaced`, `notificationsOff`,
`notificationsOn`, `help`. Keep the "someone else sent you this" warning in `askCode`.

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

## API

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
| `messages` | English | Override any bot text, e.g. to translate. See `defaultMessages` |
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
