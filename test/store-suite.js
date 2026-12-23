import assert from "node:assert/strict";
import { test } from "node:test";
import { message, setup, startOf, stores, wrong } from "./helpers.js";

/** The full flow, run against one store. */
export function storeSuite(name) {
  const makeStore = stores[name];
  test(`${name}: links a user end to end`, async (t) => {
    const { tg, connect } = await setup(t, { store: makeStore(t) });
    const events = [];
    connect.on("verified", (e) => events.push(e));
    const v = await connect.createVerification({ userId: "u1", accountLabel: "a@b.c\nEvil  line" });
    assert.match(v.code, /^\d{6}$/);
    assert.match(v.url, /^https:\/\/t\.me\/test_bot\?start=[\w-]{43}$/);
    assert.equal((await connect.getVerification(v.id)).status, "pending");

    await connect.handleUpdate(message(7, startOf(v)));
    assert.match(tg.sent()[0].text, /"a@b\.c Evil line"/);
    await connect.handleUpdate(message(7, `${v.code.slice(0, 3)} ${v.code.slice(3)}`));

    const state = await connect.getVerification(v.id);
    assert.equal(state.status, "verified");
    assert.equal(state.userId, "u1");
    assert.ok(state.verifiedAt instanceof Date);
    assert.deepEqual(events, [
      { verificationId: v.id, userId: "u1", chatId: "7", telegramUser: { id: 7, username: "u7", firstName: "Test" } },
    ]);
    const c = await connect.getConnection("u1");
    assert.deepEqual([c.chatId, c.status, c.consent, typeof c.verifiedAt], ["7", "active", true, "number"]);
  });

  test(`${name}: code is single use`, async (t) => {
    const { connect, link } = await setup(t, { store: makeStore(t) });
    const v = await link("u1", 7);
    await connect.handleUpdate(message(8, startOf(v)));
    await connect.handleUpdate(message(8, v.code));
    assert.equal((await connect.getConnection("u1")).chatId, "7");
  });

  test(`${name}: locks after max attempts, even when guesses are parallel`, async (t) => {
    const { tg, connect } = await setup(t, { store: makeStore(t), maxAttempts: 3 });
    const v = await connect.createVerification({ userId: "u1" });
    await connect.handleUpdate(message(7, startOf(v)));
    await Promise.all(Array.from({ length: 20 }, () => connect.handleUpdate(message(7, wrong(v.code)))));
    assert.equal((await connect.getVerification(v.id)).status, "failed");
    assert.equal(tg.sent().filter((m) => /not correct/.test(m.text)).length, 2);
    await connect.handleUpdate(message(7, startOf(v)));
    await connect.handleUpdate(message(7, v.code));
    assert.equal(await connect.getConnection("u1"), null);
  });

  test(`${name}: two chats racing with the right code link only one`, async (t) => {
    const { connect } = await setup(t, { store: makeStore(t) });
    let verified = 0;
    connect.on("verified", () => verified++);
    const v = await connect.createVerification({ userId: "u1" });
    for (const chat of [7, 8]) await connect.handleUpdate(message(chat, startOf(v)));
    await Promise.all([7, 8].map((chat) => connect.handleUpdate(message(chat, v.code))));
    assert.equal(verified, 1);
  });

  test(`${name}: consent, blocking, disconnect`, async (t) => {
    const { tg, connect, link } = await setup(t, { store: makeStore(t) });
    assert.deepEqual(await connect.notify("u1", "hi"), { ok: false, reason: "not_connected" });
    await link("u1", 7);
    assert.equal((await connect.notify("u1", "hi")).ok, true);

    await connect.handleUpdate(message(7, "/stop"));
    assert.equal((await connect.notify("u1", "hi")).reason, "no_consent");
    await connect.handleUpdate(message(7, "/resume"));
    assert.equal((await connect.notify("u1", "hi")).ok, true);
    await connect.setNotificationConsent("u1", false);
    assert.equal((await connect.notify("u1", "hi")).reason, "no_consent");
    await connect.setNotificationConsent("u1", true);

    tg.overrides.sendMessage = () => ({ ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" });
    assert.equal((await connect.notify("u1", "hi")).reason, "blocked");
    assert.equal((await connect.getConnection("u1")).status, "blocked");
    delete tg.overrides.sendMessage;
    const member = (status) => ({ update_id: 1, my_chat_member: { chat: { id: 7, type: "private" }, new_chat_member: { status } } });
    await connect.handleUpdate(member("member"));
    assert.equal((await connect.notify("u1", "hi")).ok, true);
    await connect.handleUpdate(member("kicked"));
    assert.equal((await connect.getConnection("u1")).status, "blocked");

    assert.equal((await connect.getConnectionsByChat("7")).length, 1);
    assert.equal(await connect.disconnect("u1"), true);
    assert.equal(await connect.disconnect("u1"), false);
    assert.equal(await connect.getConnection("u1"), null);
  });

  test(`${name}: cleanup removes old sessions only`, async (t) => {
    const store = makeStore(t);
    const { connect } = await setup(t, { store });
    const v = await connect.createVerification({ userId: "u1" });
    await connect.handleUpdate(message(7, startOf(v)));
    await store.deleteExpired(Date.now());
    assert.ok(await connect.getVerification(v.id));
    assert.ok(await store.getPendingChat("7"));
    await store.deleteExpired(v.expiresAt.getTime() + 1);
    assert.equal(await connect.getVerification(v.id), null);
    assert.equal(await store.getPendingChat("7"), null);
  });

  test(`${name}: remembers the code format of each verification`, async (t) => {
    const { tg, connect } = await setup(t, { store: makeStore(t) });
    const v = await connect.createVerification({ userId: "u1", codeLength: 12, codeType: "alphanumeric" });
    await connect.handleUpdate(message(7, startOf(v)));
    assert.match(tg.sent()[0].text, /12-character code/);
    await connect.handleUpdate(message(7, v.code.toLowerCase()));
    assert.equal((await connect.getVerification(v.id)).status, "verified");
  });
}
