import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { inspect } from "node:util";
import { test } from "node:test";
import { escapeHtml, TelegramReverseOtp } from "../dist/index.js";
import { BOT_TOKEN, message, setup, startOf, WEBHOOK_SECRET } from "./helpers.js";

const SECRET_HEADER = "x-telegram-bot-api-secret-token";
const until = async (check) => {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail("timed out");
};

test("long polling verifies a user, recovers from errors and stops", async (t) => {
  const { tg, connect } = await setup(t);
  const errors = [];
  connect.on("error", (e) => errors.push(e));
  let failed = false;
  tg.overrides.getUpdates = () => {
    if (failed) return;
    failed = true;
    return { ok: false, error_code: 502, description: "Bad Gateway" };
  };
  await connect.start();
  const v = await connect.createVerification({ userId: "u1" });
  tg.queue.push(message(7, "hello"), message(7, startOf(v)), message(7, v.code));
  await until(async () => (await connect.getVerification(v.id)).status === "verified");
  await connect.stop();
  assert.equal(errors.length, 1);
  assert.match(tg.sent()[0].text, /scan the QR code/);
  const count = tg.calls.length;
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(tg.calls.length, count);
});

test("start refuses to run while a webhook is set, and can be retried", async (t) => {
  const { tg, connect } = await setup(t);
  tg.overrides.getWebhookInfo = () => ({ ok: true, result: { url: "https://x.test" } });
  await assert.rejects(connect.start(), /webhook/);
  delete tg.overrides.getWebhookInfo;
  await connect.start();
  await connect.stop();
});

test("node webhook handler authenticates, limits and processes requests", async (t) => {
  const { tg, connect } = await setup(t);
  const server = createServer(connect.webhookHandler()).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}`;
  const post = async (body, secret = WEBHOOK_SECRET) =>
    (await fetch(url, { method: "POST", body, headers: secret ? { [SECRET_HEADER]: secret } : {} })).status;

  const v = await connect.createVerification({ userId: "u1" });
  const start = JSON.stringify(message(7, startOf(v)));
  assert.equal((await fetch(url)).status, 405);
  assert.equal(await post(start, null), 401);
  assert.equal(await post(start, "wrong"), 401);
  assert.equal(tg.sent().length, 0);
  assert.equal(await post("{nope"), 400);
  assert.equal(await post("null"), 400);
  assert.equal(await post(start), 200);
  assert.equal(await post(JSON.stringify(message(7, v.code))), 200);
  assert.equal((await connect.getVerification(v.id)).status, "verified");
  assert.equal(await post("x".repeat(1024 * 1024 + 1)).catch(() => 413), 413);
});

test("Request/Response webhook handler", async (t) => {
  const { connect } = await setup(t);
  const send = (secret) =>
    connect.handleWebhookRequest(new Request("https://x.test", {
      method: "POST", headers: { [SECRET_HEADER]: secret }, body: JSON.stringify(message(7, "hi")),
    }));
  assert.equal((await send("wrong")).status, 401);
  assert.equal((await send(WEBHOOK_SECRET)).status, 200);
});

test("setWebhook sends the secret and requires https", async (t) => {
  const { tg, connect } = await setup(t);
  await assert.rejects(connect.setWebhook("http://x.test"), /https/);
  await connect.setWebhook("https://x.test/tg");
  assert.equal(tg.calls.at(-1).params.secret_token, WEBHOOK_SECRET);
});

test("notify retries on 429, passes options and reports other failures", async (t) => {
  const { tg, connect, link } = await setup(t);
  await link("u1", 7);
  let limited = false;
  tg.overrides.sendMessage = () => {
    if (limited) return;
    limited = true;
    return { ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 0.01 } };
  };
  const result = await connect.notify("u1", "hi", {
    parseMode: "HTML", silent: true, buttons: [{ text: "Open", url: "https://x.test" }],
  });
  assert.equal(result.ok, true);
  const last = tg.sent().at(-1);
  assert.equal(last.parse_mode, "HTML");
  assert.deepEqual(last.reply_markup.inline_keyboard, [[{ text: "Open", url: "https://x.test" }]]);

  tg.overrides.sendMessage = () => ({ ok: false, error_code: 400, description: "Bad Request: chat not found" });
  assert.equal((await connect.notify("u1", "hi")).reason, "unreachable");
  tg.overrides.sendMessage = () => ({ ok: false, error_code: 400, description: "Bad Request: can't parse entities" });
  const bad = await connect.notify("u1", "hi");
  assert.equal(bad.reason, "failed");
  assert.equal(bad.error.code, 400);
});

test("broadcast reports per user and skips duplicates", async (t) => {
  const { connect, link } = await setup(t);
  await link("a", 1);
  const results = await connect.broadcast(["a", "b", "a"], "news");
  assert.deepEqual(results.map((r) => [r.userId, r.ok]), [["a", true], ["b", false]]);
});

test("the bot token never leaks through errors or inspection", async () => {
  const connect = new TelegramReverseOtp({ botToken: BOT_TOKEN, appName: "Acme", apiRoot: "http://127.0.0.1:1" });
  const err = await connect.createVerification({ userId: "u1" }).catch((e) => e);
  assert.equal(err.name, "TelegramApiError");
  for (const value of [err, connect]) {
    assert.ok(!inspect(value, { depth: 10, showHidden: true }).includes(BOT_TOKEN));
  }
  assert.ok(!JSON.stringify(connect).includes(BOT_TOKEN));
});

test("rejects unsafe or invalid configuration", () => {
  const make = (extra) => () => new TelegramReverseOtp({ botToken: BOT_TOKEN, appName: "Acme", ...extra });
  assert.throws(make({ botToken: "nope" }), /botToken/);
  assert.throws(make({ appName: "" }), /appName/);
  assert.throws(make({ apiRoot: "http://evil.test" }), /https/);
  assert.throws(make({ webhookSecret: "short" }), /webhookSecret/);
  assert.throws(make({ maxAttempts: 1000 }), /maxAttempts/);
  assert.throws(() => make({})().webhookHandler(), /webhookSecret/);
});

test("escapeHtml, and require() from CommonJS", () => {
  assert.equal(escapeHtml(`<a href="x">&`), "&lt;a href=&quot;x&quot;&gt;&amp;");
  assert.equal(createRequire(import.meta.url)("telegram-reverse-otp").TelegramReverseOtp, TelegramReverseOtp);
});
