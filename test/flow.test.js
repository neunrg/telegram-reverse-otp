import assert from "node:assert/strict";
import { test } from "node:test";
import { message, setup, startOf } from "./helpers.js";

test("expired codes are refused", async (t) => {
  const { connect } = await setup(t, { codeTtlMs: 1000 });
  const v = await connect.createVerification({ userId: "u1" });
  await connect.handleUpdate(message(7, startOf(v)));
  t.mock.timers.enable({ apis: ["Date"], now: v.expiresAt.getTime() });
  await connect.handleUpdate(message(7, v.code));
  assert.equal((await connect.getVerification(v.id)).status, "expired");
  assert.equal(await connect.getConnection("u1"), null);
});

test("a new verification cancels the previous one", async (t) => {
  const { connect } = await setup(t);
  const first = await connect.createVerification({ userId: "u1" });
  await connect.createVerification({ userId: "u1" });
  assert.equal((await connect.getVerification(first.id)).status, "cancelled");
});

test("a code from another session or without the link does not work", async (t) => {
  const { connect } = await setup(t);
  const a = await connect.createVerification({ userId: "a" });
  const b = await connect.createVerification({ userId: "b" });
  assert.equal(await connect.handleUpdate(message(7, a.code)), false);
  if (a.code !== b.code) {
    await connect.handleUpdate(message(7, startOf(a)));
    await connect.handleUpdate(message(7, b.code));
  }
  assert.equal(await connect.getConnection("a"), null);
  assert.equal(await connect.getConnection("b"), null);
});

test("group chats cannot verify", async (t) => {
  const { connect } = await setup(t);
  const v = await connect.createVerification({ userId: "u1" });
  assert.equal(await connect.handleUpdate(message(-5, startOf(v), "group")), false);
  assert.equal(await connect.handleUpdate(message(-5, v.code, "group")), false);
  assert.equal(await connect.getConnection("u1"), null);
});

test("relinking to another Telegram account warns the old one", async (t) => {
  const { tg, connect, link } = await setup(t);
  await link("u1", 7);
  await link("u1", 8);
  assert.equal((await connect.getConnection("u1")).chatId, "8");
  assert.ok(tg.sent().some((m) => m.chat_id === "7" && /different Telegram account/.test(m.text)));
});

test("secrets are not stored in plain text", async (t) => {
  const { connect, store } = await setup(t);
  const v = await connect.createVerification({ userId: "u1" });
  const stored = JSON.stringify(await store.getSession(v.id));
  assert.ok(!stored.includes(`"${v.code}"`));
  assert.ok(!stored.includes(new URL(v.url).searchParams.get("start")));
});

test("a failing save is never reported as verified", async (t) => {
  const { connect, store } = await setup(t);
  store.saveConnection = async () => { throw new Error("db down"); };
  const v = await connect.createVerification({ userId: "u1" });
  await connect.handleUpdate(message(7, startOf(v)));
  await assert.rejects(connect.handleUpdate(message(7, v.code)), /db down/);
  assert.equal((await connect.getVerification(v.id)).status, "failed");
});

test("a throwing listener does not break verification", async (t) => {
  const { connect, link } = await setup(t);
  const errors = [];
  connect.on("error", (e) => errors.push(e.message));
  connect.once("verified", () => { throw new Error("sync"); });
  await link("u1", 7);
  connect.once("verified", async () => { throw new Error("async"); });
  await link("u2", 8);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(errors, ["sync", "async"]);
  assert.ok(await connect.getConnection("u1"));
});
