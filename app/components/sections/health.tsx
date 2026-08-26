/**
 * Data health.
 *
 * Answers "is anything broken, and which one thing do I go fix" without anyone
 * reading a log. Connector status comes from the sync history; credential status
 * comes from the key registry and reports presence and shape only — never a value.
 */

import type { CredentialStatusView, Payload } from "@/lib/dashboard/types";
import { Panel } from "../ui";

export function Health({
  sources = [],
  generatedAt,
  credentials,
  servedFrom,
}: {
  sources?: Payload["sourceStatus"];
  generatedAt?: string;
  credentials: CredentialStatusView[];
  servedFrom?: string;
}) {
  return <div className="page-stack">
    <Panel title="Connector status" subtitle={`API generated ${generatedAt ? new Date(generatedAt).toLocaleString("en-IN") : "—"}${servedFrom ? ` · served from ${servedFrom}` : ""}`}><div className="health-list">{sources.map((source) => <div key={source.source}><i className={source.available ? "ok" : "bad"} /><span><strong>{source.source}</strong><small>{source.sheet || source.sheets?.join(", ") || "Connector"}</small></span><b>{source.available ? "Available" : "Unavailable"}</b></div>)}</div></Panel>
    <CredentialPanel credentials={credentials} />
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
