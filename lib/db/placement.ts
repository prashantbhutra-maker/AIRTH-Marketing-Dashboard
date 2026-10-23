/**
 * Where the database is, where the code is, and what the gap costs.
 *
 * On Neon's HTTP driver every query is its own HTTPS request, so the distance
 * between the function and the database is paid once per query rather than
 * once per request. Five queries across an ocean is a second of waiting that no
 * amount of index tuning will recover.
 *
 * None of this was visible anywhere. The dashboard was slow, the queries were
 * measured at 10–190ms against two years of rows, and the difference was
 * entirely geography — a fact that lived in a connection string nobody reads
 * and an environment variable nobody had looked at. So it goes on screen.
 *
 * Nothing secret is exposed. A region name is not a credential, the connection
 * string never leaves the server, and the parse below deliberately takes only
 * the region label out of the hostname.
 */

import { readCredential } from "@/lib/config/credentials";
import { getSql } from "./client";

/** Cloud region codes to somewhere a person can picture. */
const PLACES: Record<string, string> = {
  "us-east-1": "N. Virginia", "us-east-2": "Ohio", "us-west-2": "Oregon",
  "eu-central-1": "Frankfurt", "eu-west-1": "Ireland", "eu-west-2": "London",
  "ap-southeast-1": "Singapore", "ap-southeast-2": "Sydney", "ap-south-1": "Mumbai",
  "ap-northeast-1": "Tokyo", "il-central-1": "Tel Aviv",
  // Vercel's own codes, which are not the cloud provider's.
  iad1: "Washington DC", sfo1: "San Francisco", cle1: "Cleveland", pdx1: "Portland",
  bom1: "Mumbai", sin1: "Singapore", hnd1: "Tokyo", syd1: "Sydney", icn1: "Seoul",
  fra1: "Frankfurt", lhr1: "London", cdg1: "Paris", arn1: "Stockholm", dub1: "Dublin",
  gru1: "São Paulo", hkg1: "Hong Kong", kix1: "Osaka", cpt1: "Cape Town",
};

const place = (code: string | null) =>
  code ? `${code}${PLACES[code] ? ` (${PLACES[code]})` : ""}` : null;

/**
 * The region out of a Neon hostname.
 *
 * They look like ep-cool-name-a1b2c3d4.us-east-2.aws.neon.tech, sometimes with
 * `-pooler` on the endpoint. Matched by shape rather than by position, because
 * the number of labels varies between Neon's own domains and a custom one.
 */
export function databaseRegion(connectionString: string | null): string | null {
  if (!connectionString) return null;
  let host: string;
  try {
    host = new URL(connectionString).hostname;
  } catch {
    return null;
  }
  return host.split(".").find((label) => /^[a-z]{2}-[a-z]+-\d$/.test(label)) ?? null;
}

export type Placement = {
  /** Where the code runs, as Vercel names it. Null when running locally. */
  functionRegion: string | null;
  /** Where the database lives, read from the connection string's hostname. */
  databaseRegion: string | null;
  /** Round trip for a query that does no work — the floor under every read. */
  queryMs: number | null;
  /** Plain-language reading, or null when there is nothing to say. */
  verdict: string | null;
};

/** Anything above this is a different continent, and it is paid per query. */
const FAR_MS = 80;

export async function placement(): Promise<Placement> {
  const functionRegion = process.env.VERCEL_REGION ?? null;
  const database = databaseRegion(readCredential("DATABASE_URL"));

  let queryMs: number | null = null;
  const sql = getSql();
  if (sql) {
    try {
      // Twice, reporting the second: the first query from a cold function pays
      // for TLS setup, which is real but is not the per-query cost this is
      // measuring.
      await sql`SELECT 1`;
      const began = performance.now();
      await sql`SELECT 1`;
      queryMs = Math.round(performance.now() - began);
    } catch {
      queryMs = null;
    }
  }

  let verdict: string | null = null;
  if (queryMs !== null && queryMs > FAR_MS) {
    verdict =
      `Every query costs about ${queryMs}ms before it does any work, because the code and the ` +
      `database are not in the same place. Each screen runs several queries, so this is most ` +
      `of what you wait for. Moving the code to the database's region is a one-line change.`;
  } else if (queryMs !== null) {
    verdict = `Queries reach the database in about ${queryMs}ms, so the code and the database are close together.`;
  }

  return {
    functionRegion: place(functionRegion),
    databaseRegion: place(database),
    queryMs,
    verdict,
  };
}
