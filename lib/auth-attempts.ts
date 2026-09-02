/**
 * Server-side counting of failed sign-in attempts.
 *
 * The limit used to live entirely in a signed cookie. The signature stopped
 * anyone forging a lower count, but deleting the cookie set it back to zero, so
 * ten attempts became unlimited attempts for anyone who cleared it between
 * tries — which is to say, the limit protected against nothing an attacker
 * would actually do.
 *
 * The count now lives in Postgres, keyed by a salted hash of the caller's
 * address. The cookie is kept as well and the two are combined by taking
 * whichever is higher, so that neither failure removes all protection: clearing
 * the cookie leaves the server's count, and a database outage leaves the
 * cookie's.
 *
 * A database outage is deliberately not a lockout. The dashboard is one
 * password for one team, and refusing every sign-in because Postgres blinked
 * would be a worse outcome than the brute-force window it closes — especially
 * as the cookie still applies.
 */

import { createHmac } from "node:crypto";
import { getSql } from "@/lib/db/client";

/**
 * Wrong passwords allowed within the window, per caller.
 *
 * Five is forgiving enough for a typo, caps lock, or an old password from
 * memory, and low enough that the ceiling is roughly 480 guesses a day rather
 * than 960. Neither number is what makes the dashboard safe — the password is —
 * but there is no reason to be generous about it.
 *
 * Declared here rather than in lib/auth, which imports Next's request context
 * and so cannot be loaded by a test. A constant mirrored into a test drifts
 * from the code the moment either changes.
 */
export const MAX_LOGIN_ATTEMPTS = 5;

/** Attempts are forgiven after this long without one. Matches the cookie. */
const WINDOW_MINUTES = 15;

/**
 * A stable, non-identifying key for the caller.
 *
 * Vercel puts the real client address at the head of x-forwarded-for; the rest
 * of the list is proxies and is attacker-controllable, so only the first entry
 * is read. Hashed with the session secret so the stored value cannot be
 * reversed into an address, and cannot be correlated with anything outside
 * this deployment.
 */
export function clientKey(headers: Headers): string {
  const forwarded = headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  const address = forwarded || headers.get("x-real-ip")?.trim() || "unknown";
  const secret = process.env.SESSION_SECRET || "airth-dev-secret";
  return createHmac("sha256", secret).update(address).digest("base64url").slice(0, 32);
}

/** Failed attempts recorded for this caller inside the window. */
export async function attemptsFor(client: string): Promise<number> {
  const sql = getSql();
  if (!sql) return 0;
  try {
    const rows = await sql`
      SELECT attempts FROM login_attempts
      WHERE client = ${client}
        AND last_at > now() - (${WINDOW_MINUTES}::int * interval '1 minute')`;
    return rows.length ? Number((rows[0] as { attempts: number }).attempts) || 0 : 0;
  } catch {
    // Fail open: see the note at the top of this file.
    return 0;
  }
}

/**
 * Records a failure and returns the new count.
 *
 * The window restarts rather than extends when it has already lapsed, so
 * someone who mistyped their password an hour ago is not still being counted.
 */
export async function recordFailure(client: string): Promise<number> {
  const sql = getSql();
  if (!sql) return 0;
  try {
    const rows = await sql`
      INSERT INTO login_attempts (client, attempts, first_at, last_at)
      VALUES (${client}, 1, now(), now())
      ON CONFLICT (client) DO UPDATE SET
        attempts = CASE
          WHEN login_attempts.last_at < now() - (${WINDOW_MINUTES}::int * interval '1 minute')
          THEN 1
          ELSE login_attempts.attempts + 1
        END,
        first_at = CASE
          WHEN login_attempts.last_at < now() - (${WINDOW_MINUTES}::int * interval '1 minute')
          THEN now()
          ELSE login_attempts.first_at
        END,
        last_at = now()
      RETURNING attempts`;
    return rows.length ? Number((rows[0] as { attempts: number }).attempts) || 0 : 0;
  } catch {
    return 0;
  }
}

/** Clears the record after a correct password, and prunes anything stale. */
export async function clearAttempts(client: string): Promise<void> {
  const sql = getSql();
  if (!sql) return;
  try {
    await sql`DELETE FROM login_attempts WHERE client = ${client}`;
    // Opportunistic housekeeping: the table would otherwise grow forever, and a
    // successful sign-in is a natural moment to spend a few milliseconds on it.
    await sql`DELETE FROM login_attempts WHERE last_at < now() - interval '1 day'`;
  } catch {
    // Nothing to do. A stale row expires by time anyway.
  }
}
