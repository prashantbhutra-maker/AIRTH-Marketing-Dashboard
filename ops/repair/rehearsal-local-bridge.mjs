/**
 * TEST ONLY — loaded by D-rehearse-deploy-migration.mjs --local-test, never in
 * production. Lets the unmodified scripts/migrate.mjs, whose Neon driver
 * speaks HTTP, run against a local PostgreSQL: each HTTP query becomes one
 * autocommit statement on a real local session, exactly as Neon would run it.
 * Refuses any target that is not localhost.
 */
import { createRequire } from "node:module";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const pg = createRequire(join(ROOT, "package.json"))("pg");
const target = process.env.REHEARSAL_LOCAL_BRIDGE_URL ?? "";
if (!/^postgres(ql)?:\/\/[^@/]*@(localhost|127\.0\.0\.1)(:\d+)?\//.test(target)) throw new Error("local bridge: localhost targets only");
if (process.env.DATABASE_URL !== target) throw new Error("local bridge: DATABASE_URL is not the rehearsal target");

const pool = new pg.Pool({ connectionString: target, max: 2, idleTimeoutMillis: 100, allowExitOnIdle: true });
const raw = { getTypeParser: () => (value) => value };
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input));
  if (url.pathname !== "/sql") throw new Error(`local bridge: unexpected request to ${url.host}`);
  const body = JSON.parse(String(init?.body));
  const client = await pool.connect();
  try {
    const result = await client.query({ text: body.query, values: body.params ?? [], rowMode: "array", types: raw });
    return Response.json({ command: result.command, rowCount: result.rowCount ?? 0, fields: (result.fields ?? []).map((f) => ({ name: f.name, dataTypeID: f.dataTypeID })), rows: result.rows ?? [] });
  } catch (error) {
    return Response.json({ message: error.message, code: error.code }, { status: 400 });
  } finally {
    client.release();
  }
};
