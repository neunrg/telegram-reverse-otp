// Runnable demo:  npm run build && BOT_TOKEN=123:abc node examples/server.js
// PowerShell:     npm run build; $env:BOT_TOKEN="123:abc"; node examples/server.js
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { sqliteStore, TelegramReverseOtp } from "telegram-reverse-otp";

const connect = new TelegramReverseOtp({
  botToken: process.env.BOT_TOKEN,
  appName: "Demo App",
  store: sqliteStore(new DatabaseSync("telegram.db")),
});
connect.on("verified", ({ userId, chatId }) => console.log("linked", userId, "->", chatId));
await connect.start();

// Stand-in for your real login: every browser gets a random user and session.
const sessions = new Map();
function getSession(req, res) {
  let sid = /(?:^|; )sid=([\w-]+)/.exec(req.headers.cookie ?? "")?.[1];
  if (!sessions.has(sid)) {
    sid = randomBytes(24).toString("base64url");
    sessions.set(sid, { userId: `demo-${randomBytes(4).toString("hex")}`, verificationId: null });
    res.setHeader("set-cookie", `sid=${sid}; HttpOnly; SameSite=Lax; Path=/`);
  }
  return sessions.get(sid);
}

const page = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Connect Telegram</title>
<style>body{font:16px system-ui;text-align:center;margin:3rem}img{width:260px}b{font-size:2rem;letter-spacing:.3rem}</style>
<h1>Connect Telegram</h1><div id="box"><button id="go">Connect</button></div>
<script>
const box = document.getElementById("box");
document.getElementById("go").onclick = async () => {
  const v = await (await fetch("/connect", { method: "POST" })).json();
  box.innerHTML = '<p>1. Scan and press Start</p><img alt="QR code"><p><a>Open Telegram on this device</a></p><p>2. Send this code to the bot</p><b></b>';
  box.querySelector("img").src = v.qrDataUrl;
  box.querySelector("a").href = v.url;
  box.querySelector("b").textContent = v.code;
  const timer = setInterval(async () => {
    const { status } = await (await fetch("/status")).json();
    if (status === "pending") return;
    clearInterval(timer);
    box.innerHTML = status === "verified"
      ? '<h2>Verified</h2><button>Send me a test notification</button>'
      : '<h2></h2><a href="/">Try again</a>';
    if (status === "verified") box.querySelector("button").onclick = () => fetch("/notify", { method: "POST" });
    else box.querySelector("h2").textContent = status;
  }, 2000);
};
</script>`;

createServer(async (req, res) => {
  const session = getSession(req, res);
  const json = (data) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(data));
  };
  try {
    switch (`${req.method} ${req.url}`) {
      case "GET /":
        res.setHeader("content-type", "text/html");
        return res.end(page);
      case "POST /connect": {
        const { id, code, url, qrDataUrl } = await connect.createVerification({
          userId: session.userId,
          accountLabel: session.userId,
        });
        session.verificationId = id;
        return json({ code, url, qrDataUrl });
      }
      case "GET /status": {
        const v = session.verificationId && (await connect.getVerification(session.verificationId));
        return json({ status: v ? v.status : "expired" });
      }
      case "POST /notify": {
        const result = await connect.notify(session.userId, "Your booking has been confirmed.\nBooking ID: #GB1024");
        return json({ ok: result.ok });
      }
      default:
        res.statusCode = 404;
        return res.end();
    }
  } catch (err) {
    console.error(err);
    res.statusCode = 500;
    res.end();
  }
}).listen(3000, "127.0.0.1", () => console.log("http://localhost:3000"));
