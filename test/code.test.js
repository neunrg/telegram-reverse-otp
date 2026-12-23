import assert from "node:assert/strict";
import { test } from "node:test";
import { generateCode, normalizeCode } from "../dist/code.js";
import { message, setup, startOf, wrong } from "./helpers.js";

const PATTERNS = { numeric: /^[0-9]+$/, alphabetic: /^[A-HJKMNP-Z]+$/, alphanumeric: /^[A-HJKMNP-Z2-9]+$/ };

test("every length and type verifies end to end", async (t) => {
  const { connect } = await setup(t);
  for (const [codeType, pattern] of Object.entries(PATTERNS)) {
    for (let codeLength = 3; codeLength <= 12; codeLength++) {
      const userId = `${codeType}-${codeLength}`;
      const v = await connect.createVerification({ userId, codeType, codeLength });
      assert.equal(v.code.length, codeLength);
      assert.match(v.code, pattern);
      await connect.handleUpdate(message(7, startOf(v)));
      await connect.handleUpdate(message(7, v.code));
      assert.equal((await connect.getVerification(v.id)).status, "verified", userId);
    }
  }
});

test("constructor sets the default, a verification can override it", async (t) => {
  const { connect } = await setup(t, { codeLength: 4, codeType: "alphabetic" });
  assert.match((await connect.createVerification({ userId: "a" })).code, /^[A-Z]{4}$/);
  assert.match((await connect.createVerification({ userId: "a", codeType: "numeric" })).code, /^\d{4}$/);
});

test("invalid formats are rejected in both places", async (t) => {
  const { connect } = await setup(t);
  for (const bad of [{ codeLength: 2 }, { codeLength: 13 }, { codeLength: 4.5 }, { codeLength: "6" }, { codeType: "emoji" }, { codeType: "toString" }]) {
    await assert.rejects(connect.createVerification({ userId: "a", ...bad }), /codeLength|codeType/);
    await assert.rejects(setup(t, bad), /codeLength|codeType/);
  }
});

test("all characters of the alphabet are used", () => {
  const seen = (codeType) =>
    new Set(Array.from({ length: 500 }, () => generateCode({ codeLength: 12, codeType })).join("")).size;
  assert.deepEqual([seen("numeric"), seen("alphabetic"), seen("alphanumeric")], [10, 23, 31]);
});

test("typing differences and world digits are normalized", () => {
  for (const text of ["583921", "583 921", "583-921", "583–921", "٥٨٣٩٢١", "۵۸۳۹۲۱", "५८३९२१", "৫৮৩৯২১", "๕๘๓๙๒๑", "５８３９２１", "\u200e583921\u200f"]) {
    assert.equal(normalizeCode(text), "583921", text);
  }
  assert.equal(normalizeCode("k7x-q4m"), "K7XQ4M");
});

test("text that is not code-shaped gets a hint and costs no attempt", async (t) => {
  const { tg, connect } = await setup(t, { maxAttempts: 1 });
  const v = await connect.createVerification({ userId: "u1" });
  await connect.handleUpdate(message(7, startOf(v)));
  for (const text of ["hello there", "12345", "1234567", "abcdef"]) {
    assert.equal(await connect.handleUpdate(message(7, text)), true);
  }
  assert.match(tg.sent().at(-1).text, /only the 6-digit code/);
  assert.equal(await connect.handleUpdate(message(7, "/other")), false);
  assert.equal((await connect.getVerification(v.id)).status, "pending");
  await connect.handleUpdate(message(7, wrong(v.code)));
  assert.equal((await connect.getVerification(v.id)).status, "failed");
  assert.equal(await connect.handleUpdate(message(7, "hello")), false);
});
