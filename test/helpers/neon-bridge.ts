/**
 * The production database driver, @neondatabase/serverless, answered by a
 * real PostgreSQL — for tests only.
 *
 * Neon's driver speaks HTTP: one POST per query, or one POST for a whole
 * non-interactive transaction. This replaces global `fetch` so those requests
 * are executed by PostgreSQL itself — PGlite (one in-process session) or a pool
 * of independent sessions on a local server — while the application's code
 * runs unmodified, driver included.
 *
 * Every other host goes to a provider stub the test registers, and a request to
 * a host nobody registered FAILS the test: nothing here can reach the internet.
 *
 * Failure injection, for proving what a failure leaves behind:
 *   failAt     — Postgres raises at the statement matching a pattern; the
 *                transaction rolls back and the driver gets a 400, as from Neon.
 *   loseReply  — "before": nothing runs and the request errors (a network drop).
 *                "after":  the transaction COMMITS and then the request errors —
 *                the case where a write landed but its reply never arrived.
 *   pauseAt    — holds an open transaction after a matching statement, with its
 *                locks, until released: lets a second session collide with it.
 */

export type Backend = {
  /** Runs one statement in its own transaction (autocommit). */
  one(text: string, params: unknown[]): Promise<NeonResult>;
  /** Runs statements as one transaction, with the hooks applied. */
  batch(queries: Array<{ query: string; params: unknown[] }>, hooks: Hooks): Promise<NeonResult[]>;
};

export type NeonResult = {
  command: string;
  rowCount: number;
  fields: Array<{ name: string; dataTypeID: number }>;
  rows: Array<Array<string | null>>;
};

type Hooks = {
  failAt?: RegExp;
  pauseAt?: { pattern: RegExp; until: Promise<void>; reached: () => void };
};

let active: Hooks = {};
let lose: { when: "before" | "after"; pattern: RegExp } | null = null;

export const neonHost = "api.bridge.test";
export const DATABASE_URL = "postgresql://bridge:bridge@db.bridge.test/airth";

export function failAt(pattern: RegExp) { active.failAt = pattern; }
export function loseReply(when: "before" | "after", pattern: RegExp) { lose = { when, pattern }; }
/** Holds the next transaction that runs a matching statement. Resolve `release` to let it commit. */
export function pauseAt(pattern: RegExp): { reached: Promise<void>; release: () => void } {
  let release!: () => void;
  let reached!: () => void;
  const until = new Promise<void>((resolve) => { release = resolve; });
  const hit = new Promise<void>((resolve) => { reached = resolve; });
  active.pauseAt = { pattern, until, reached };
  return { reached: hit, release };
}
export function clearHooks() { active = {}; lose = null; }

// ------------------------------------------------------------------ providers
export type Provider = (url: URL, init: RequestInit | undefined) => Promise<Response> | Response;
const providers = new Map<string, Provider>();
export const calls: string[] = [];
/** Every transaction the driver sent, as its statements' text, in order. */
export const batches: string[][] = [];
export function provide(host: string, handler: Provider) { providers.set(host, handler); }
export function resetProviders() { providers.clear(); calls.length = 0; batches.length = 0; }

class BridgeNetworkError extends Error {}

export function install(backend: Backend) {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    calls.push(`${init?.method ?? "GET"} ${url.host}${url.pathname}`);
    if (url.host === neonHost && url.pathname === "/sql") {
      const body = JSON.parse(String(init?.body)) as { query?: string; params?: unknown[]; queries?: Array<{ query: string; params: unknown[] }> };
      const texts = body.queries ? body.queries.map((q) => q.query) : [body.query ?? ""];
      if (body.queries) batches.push(texts);
      const losing = lose && texts.some((t) => lose!.pattern.test(t)) ? lose : null;
      if (losing?.when === "before") { lose = null; throw new BridgeNetworkError("fetch failed: socket hang up (bridge, before)"); }
      try {
        const answer = body.queries
          ? { results: await backend.batch(body.queries, active) }
          : await backend.one(body.query ?? "", body.params ?? []);
        if (losing?.when === "after") { lose = null; throw new BridgeNetworkError("fetch failed: socket hang up (bridge, after commit)"); }
        return Response.json(answer);
      } catch (error) {
        if (error instanceof BridgeNetworkError) throw error;
        const e = error as { message?: string; code?: string };
        return Response.json({ message: e.message, code: e.code }, { status: 400 });
      }
    }
    const provider = providers.get(url.host);
    if (!provider) throw new Error(`Unexpected external call in a test: ${url.href}`);
    return provider(url, init);
  }) as typeof fetch;
}

// ------------------------------------------------------------- the backends
function toText(value: unknown, typeId: number): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  if (typeof value === "boolean") return value ? "t" : "f";
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  if (value instanceof Date) {
    if (typeId === 1082) return value.toISOString().slice(0, 10);
    const iso = value.toISOString().replace("T", " ").replace("Z", "");
    return typeId === 1184 ? `${iso}+00` : iso;
  }
  if (value instanceof Uint8Array) return "\\x" + Buffer.from(value).toString("hex");
  if (Array.isArray(value)) return `{${value.map((v) => (v === null ? "NULL" : `"${String(v).replace(/"/g, '\\"')}"`)).join(",")}}`;
  return JSON.stringify(value);
}

type PgliteLike = {
  query(text: string, params?: unknown[], options?: { rowMode?: "array" }): Promise<{ rows: unknown[]; fields: Array<{ name: string; dataTypeID: number }>; affectedRows?: number }>;
  exec(text: string): Promise<unknown>;
};

/** One in-process session. Statements are serialised; good for semantics, not for concurrency. */
export function pgliteBackend(db: PgliteLike): Backend {
  const run = async (text: string, params: unknown[]): Promise<NeonResult> => {
    const result = await db.query(text, params, { rowMode: "array" });
    return {
      command: "", rowCount: result.affectedRows ?? result.rows.length,
      fields: result.fields.map((f) => ({ name: f.name, dataTypeID: f.dataTypeID })),
      rows: (result.rows as unknown[][]).map((row) => row.map((v, i) => toText(v, result.fields[i].dataTypeID))),
    };
  };
  let chain = Promise.resolve();
  const serial = <T>(work: () => Promise<T>) => {
    const next = chain.then(work, work);
    chain = next.then(() => undefined, () => undefined);
    return next;
  };
  return {
    one: (text, params) => serial(() => run(text, params)),
    batch: (queries, hooks) => serial(async () => {
      await db.exec("BEGIN");
      try {
        const out: NeonResult[] = [];
        for (const q of queries) {
          if (hooks.failAt?.test(q.query)) { hooks.failAt = undefined; throw Object.assign(new Error("injected failure"), { code: "XX000" }); }
          out.push(await run(q.query, q.params));
        }
        await db.exec("COMMIT");
        return out;
      } catch (error) {
        await db.exec("ROLLBACK");
        throw error;
      }
    }),
  };
}

type PgPool = {
  connect(): Promise<{
    query(config: { text: string; values?: unknown[]; rowMode?: "array"; types?: unknown }): Promise<{ rows: unknown[][]; fields: Array<{ name: string; dataTypeID: number }>; rowCount: number | null; command: string }>;
    release(): void;
  }>;
};

/** A pool of real, independent sessions: every request gets its own, as on Neon. */
export function pgBackend(pool: PgPool): Backend {
  const raw = { getTypeParser: () => (value: string) => value };
  const run = async (client: Awaited<ReturnType<PgPool["connect"]>>, text: string, params: unknown[]): Promise<NeonResult> => {
    const result = await client.query({ text, values: params, rowMode: "array", types: raw });
    return {
      command: result.command, rowCount: result.rowCount ?? 0,
      fields: result.fields.map((f) => ({ name: f.name, dataTypeID: f.dataTypeID })),
      rows: result.rows.map((row) => row.map((v) => (v === null ? null : String(v)))),
    };
  };
  return {
    one: async (text, params) => {
      const client = await pool.connect();
      try { return await run(client, text, params); } finally { client.release(); }
    },
    batch: async (queries, hooks) => {
      const client = await pool.connect();
      try {
        await client.query({ text: "BEGIN" });
        try {
          const out: NeonResult[] = [];
          for (const q of queries) {
            if (hooks.failAt?.test(q.query)) { hooks.failAt = undefined; throw Object.assign(new Error("injected failure"), { code: "XX000" }); }
            out.push(await run(client, q.query, q.params));
            const pause = hooks.pauseAt;
            if (pause && pause.pattern.test(q.query)) {
              hooks.pauseAt = undefined;
              pause.reached();
              await pause.until;
            }
          }
          await client.query({ text: "COMMIT" });
          return out;
        } catch (error) {
          await client.query({ text: "ROLLBACK" }).catch(() => undefined);
          throw error;
        }
      } finally {
        client.release();
      }
    },
  };
}

/** The project's schema, split exactly as scripts/migrate.mjs splits it. */
export async function schemaStatements(): Promise<string[]> {
  const { readFile } = await import("node:fs/promises");
  const schema = await readFile(new URL("../../lib/db/schema.sql", import.meta.url), "utf8");
  return schema.split(/;\s*$/m).map((s) => s.trim())
    .filter((s) => s.length > 0 && !s.split("\n").every((l) => l.trim().startsWith("--")));
}
