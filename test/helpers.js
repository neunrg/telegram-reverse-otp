import { createServer } from "node:http";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { PGlite } from "@electric-sql/pglite";
import { MemoryStore, postgresStore, sqliteStore, TelegramReverseOtp } from "../dist/index.js";

export const BOT_TOKEN = "123456:" + "A".repeat(35);
export const WEBHOOK_SECRET = "webhook-secret-0123456789";

export const stores = {
  memory: () => new MemoryStore(),
  sqlite: () => sqliteStore(new DatabaseSync(":memory:")),
  postgres: (t) => {
    const db = new PGlite();
    t.after(() => db.close());
    return postgresStore(db);
  },
};

/** A stand-in for api.telegram.org. */
export async function fakeTelegram() {
  const calls = [];
  const queue = [];
  const overrides = {};
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const [, bot, method] = req.url.split("/");
    const params = JSON.parse(raw);
    calls.push({ method, params });
    const send = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (bot !== `bot${BOT_TOKEN}`) return send(401, { ok: false, error_code: 401, description: "Unauthorized" });
    const custom = overrides[method]?.(params);
    if (custom) return send(custom.error_code ?? 200, custom);
    if (method === "getUpdates") {
      const updates = queue.filter((u) => u.update_id >= params.offset);
      if (updates.length === 0) await new Promise((r) => setTimeout(r, 20));
      return send(200, { ok: true, result: updates });
    }
    const results = {
      getMe: { username: "test_bot" },
      getWebhookInfo: { url: "" },
      sendMessage: { message_id: calls.length },
    };
    send(200, { ok: true, result: results[method] ?? true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    calls,
    queue,
    overrides,
    sent: () => calls.filter((c) => c.method === "sendMessage").map((c) => c.params),
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

let updateId = 1;
export const message = (chatId, text, type = "private") => ({
  update_id: updateId++,
  message: { text, chat: { id: chatId, type }, from: { id: chatId, username: `u${chatId}`, first_name: "Test" } },
});

export async function setup(t, { store = new MemoryStore(), ...options } = {}) {
  const tg = await fakeTelegram();
  t.after(tg.close);
  const connect = new TelegramReverseOtp({
    botToken: BOT_TOKEN,
    appName: "Acme",
    apiRoot: tg.url,
    webhookSecret: WEBHOOK_SECRET,
    store,
    ...options,
  });
  const link = async (userId, chatId) => {
    const v = await connect.createVerification({ userId });
    await connect.handleUpdate(message(chatId, startOf(v)));
    await connect.handleUpdate(message(chatId, v.code));
    return v;
  };
  return { tg, connect, store, link };
}

export const startOf = (v) => `/start ${new URL(v.url).searchParams.get("start")}`;
export const wrong = (code) => (code === "000000" ? "000001" : "000000");
