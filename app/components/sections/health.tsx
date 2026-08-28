/**
 * Data health.
 *
 * Answers "is anything broken, and which one thing do I go fix" without anyone
 * reading a log. Connector status comes from the sync history; credential status
 * comes from the key registry and reports presence and shape only — never a value.
 */

import type { CredentialStatusView, Payload, SyncRunView } from "@/lib/dashboard/types";
import { Panel } from "../ui";
import { BackfillPanel } from "./backfill-panel";

export function Health({
  sources = [],
  generatedAt,
  credentials,
  syncs = [],
  servedFrom,
}: {
  sources?: Payload["sourceStatus"];
  generatedAt?: string;
  credentials: CredentialStatusView[];
  syncs?: SyncRunView[];
  servedFrom?: string;
}) {
  return <div className="page-stack">
    <Panel title="Connector status" subtitle={`API generated ${generatedAt ? new Date(generatedAt).toLocaleString("en-IN") : "—"}${servedFrom ? ` · served from ${servedFrom}` : ""}`}><div className="health-list">{sources.map((source) => <div key={source.source}><i className={source.available ? "ok" : "bad"} /><span><strong>{source.source}</strong><small>{source.sheet || source.sheets?.join(", ") || "Connector"}</small></span><b>{source.available ? "Available" : "Unavailable"}</b></div>)}</div></Panel>
    <CredentialPanel credentials={credentials} />
    <ScheduledSyncs syncs={syncs} />
    <BackfillPanel />
    <Panel title="Source-of-truth policy"><div className="policy-grid"><span><b>Orders &amp; revenue</b>Shiprocket official; Shopify validation</span><span><b>Sessions &amp; behaviour</b>GA4</span><span><b>Ad delivery &amp; spend</b>Meta and Google platforms</span><span><b>Verified attribution</b>Commerce UTM reconciliation</span></div></Panel>
  </div>;
}

/**
 * Credential inventory.
 *
 * Grouped by platform so a broken integration reads as one row to fix rather
 * than a wall of variable names. Values are masked server-side before they reach
 * this component — it has no access to the real strings.
 */
function CredentialPanel({ credentials }: { credentials: CredentialStatusView[] }) {
  if (credentials.length === 0) return null;

  const platforms = [...new Set(credentials.map((item) => item.platform))];
  const broken = credentials.filter((item) => item.present && !item.valid).length;
  const missing = credentials.filter((item) => !item.present && item.required).length;

  const subtitle =
    broken || missing
      ? `${broken} malformed, ${missing} missing — fix these before debugging a connector`
      : "All configured keys are present and well-formed";

  return <Panel title="API keys and configuration" subtitle={subtitle}>
    {platforms.map((platform) => <div className="credential-group" key={platform}>
      <h3>{platform}</h3>
      <div className="health-list">{credentials.filter((item) => item.platform === platform).map((item) => <div key={item.key}><i className={item.present ? (item.valid ? "ok" : "bad") : item.required ? "bad" : ""} /><span><strong>{item.label}</strong><small>{item.key}{item.preview ? ` · ${item.preview}` : ""}</small></span><b>{item.present ? (item.valid ? "OK" : item.problem) : item.required ? "Missing" : "Not set"}</b></div>)}</div>
    </div>)}
    <p className="footnote">Secret values are masked here and never sent to the browser. Rotate keys in the Vercel dashboard under Settings → Environment Variables, then redeploy.</p>
  </Panel>;
}

/**
 * When each connector last actually ran.
 *
 * The scheduled job used to be invisible here — it wrote no record of itself,
 * so this screen showed whatever someone had last triggered by hand and looked
 * healthy while nothing was running. A schedule that stops silently is worse
 * than one that fails loudly, so staleness is stated in hours rather than left
 * to be worked out from a timestamp.
 */
function ScheduledSyncs({ syncs }: { syncs: SyncRunView[] }) {
  if (syncs.length === 0) {
    return <Panel title="Scheduled syncs" subtitle="Nothing has run yet">
      <p className="footnote">
        No sync has been recorded. If the dashboard has been deployed for more than a day, the schedule is not running —
        check Vercel → Settings → Cron Jobs.
      </p>
    </Panel>;
  }

  // The schedule is daily, so a day and a half without a run means it stopped.
  const OVERDUE_HOURS = 36;
  const rows = [...syncs].sort((a, b) => a.connector.localeCompare(b.connector));
  const stale = rows.filter((row) => (row.ageHours ?? 0) > OVERDUE_HOURS).length;
  const failing = rows.filter((row) => row.status === "failed").length;

  const subtitle = failing
    ? `${failing} failing — the error is shown below`
    : stale
      ? `${stale} have not run in over ${OVERDUE_HOURS} hours`
      : "All connectors ran within the last day";

  return <Panel title="Scheduled syncs" subtitle={subtitle}>
    <div className="health-list">
      {rows.map((row) => {
        const age = row.ageHours ?? 0;
        const bad = row.status === "failed" || age > OVERDUE_HOURS;
        const when = age < 1
          ? `${Math.max(1, Math.round(age * 60))} min ago`
          : age < 48
            ? `${Math.round(age)} hours ago`
            : `${Math.round(age / 24)} days ago`;
        return <div key={row.connector}>
          <i className={bad ? "bad" : "ok"} />
          <span>
            <strong>{row.connector}</strong>
            <small>
              {when} · {row.rowsWritten.toLocaleString("en-IN")} rows
              {row.durationMs === null ? "" : ` · ${(row.durationMs / 1000).toFixed(1)}s`}
              {row.error ? ` · ${row.error.slice(0, 80)}` : ""}
            </small>
          </span>
          <b>{row.status === "failed" ? "Failed" : age > OVERDUE_HOURS ? "Stale" : "OK"}</b>
        </div>;
      })}
    </div>
    <p className="footnote">
      The nightly job runs at 01:30 UTC, which is 07:00 IST. Rows written can legitimately be zero on a quiet day;
      what matters is that a run happened at all.
    </p>
  </Panel>;
}
