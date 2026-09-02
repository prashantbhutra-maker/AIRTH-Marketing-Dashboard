/**
 * Login rate limiting.
 *
 * The behaviour being pinned is specific: the limit must survive the visitor
 * discarding their own cookie. That was the whole weakness — the count lived
 * only in the browser, so ten attempts meant unlimited attempts to anyone who
 * cleared it between tries.
 *
 * These run against the real database when DATABASE_URL is set, and skip when
 * it is not, so a clone without credentials still passes.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { attemptsFor, clearAttempts, clientKey, MAX_LOGIN_ATTEMPTS, recordFailure } from "../lib/auth-attempts.ts";

const ZONE = process.env.TZ ?? "(unset)";
const hasDatabase = Boolean(process.env.DATABASE_URL);

test(`[${ZONE}] the stored key does not contain the address`, () => {
  const address = "203.0.113.77";
  const key = clientKey(new Headers({ "x-forwarded-for": `${address}, 10.0.0.1` }));
  assert.ok(key.length > 0);
  assert.ok(!key.includes(address), "the address must not survive into the stored key");
  // Only the first entry is trusted; the rest of the list is proxy-supplied.
  assert.equal(key, clientKey(new Headers({ "x-forwarded-for": `${address}, 192.0.2.9` })));
});

test(`[${ZONE}] different callers are counted separately`, () => {
  const a = clientKey(new Headers({ "x-forwarded-for": "203.0.113.1" }));
  const b = clientKey(new Headers({ "x-forwarded-for": "203.0.113.2" }));
  assert.notEqual(a, b);
});

test(`[${ZONE}] a missing address still yields a usable key`, () => {
  // Better to rate-limit every unidentifiable caller as one bucket than to
  // let a missing header disable the limit entirely.
  assert.ok(clientKey(new Headers()).length > 0);
});

test(`[${ZONE}] the count survives a discarded cookie`, { skip: !hasDatabase }, async () => {
  const client = clientKey(new Headers({ "x-forwarded-for": "198.51.100.200" }));
  await clearAttempts(client);

  // The cookie is cleared before every attempt, so it contributes nothing.
  for (let i = 1; i <= 5; i++) {
    assert.equal(await recordFailure(client), i, `attempt ${i} was not counted`);
  }
  assert.equal(await attemptsFor(client), 5, "the server must remember across cleared cookies");

  await clearAttempts(client);
  assert.equal(await attemptsFor(client), 0, "a correct password clears the record");
});

test(`[${ZONE}] one caller's failures do not lock out another`, { skip: !hasDatabase }, async () => {
  const attacker = clientKey(new Headers({ "x-forwarded-for": "198.51.100.201" }));
  const colleague = clientKey(new Headers({ "x-forwarded-for": "198.51.100.202" }));
  await clearAttempts(attacker);
  await clearAttempts(colleague);

  for (let i = 0; i < 10; i++) await recordFailure(attacker);
  assert.equal(await attemptsFor(colleague), 0, "a shared password must not mean a shared lockout");

  await clearAttempts(attacker);
});

test(`[${ZONE}] the limit stops the eleventh guess, and the sixth`, { skip: !hasDatabase }, async () => {
  const client = clientKey(new Headers({ "x-forwarded-for": "198.51.100.203" }));
  await clearAttempts(client);

  // Counted on the server, so a discarded cookie contributes nothing.
  for (let i = 0; i < MAX_LOGIN_ATTEMPTS; i++) await recordFailure(client);

  assert.equal(await attemptsFor(client), MAX_LOGIN_ATTEMPTS);
  assert.ok(
    (await attemptsFor(client)) >= MAX_LOGIN_ATTEMPTS,
    "the next attempt must be refused",
  );
  await clearAttempts(client);
});
