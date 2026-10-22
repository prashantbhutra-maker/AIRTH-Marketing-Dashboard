/**
 * Data health.
 *
 * One line per data source: connected, or not.
 *
 * This screen previously listed every credential by name with a partial preview,
 * the specific reason a key was malformed, sync job names, and raw error text
 * from failed runs. All of it reached the browser for anyone signed in. It has
 * been reduced to the one thing the screen is actually for — knowing whether a
 * source is reporting — and the endpoint behind it no longer sends the rest, so
 * there is nothing to recover from the network tab either.
 */

import type { ConnectorHealthView } from "@/lib/dashboard/types";
import { Panel } from "../ui";
import { excludedChannels } from "@/lib/metrics/sales-channel";

/** "3 days ago", "7 hours ago" — enough to judge, not a timestamp to decode. */
function lastSeen(ageHours: number | null): string {
  if (ageHours === null) return "never delivered";
  if (ageHours < 2) return "reporting";
  if (ageHours < 48) return `last data ${Math.round(ageHours)} hours ago`;
  return `last data ${Math.round(ageHours / 24)} days ago`;
}

export function Health({ connectors = [] }: { connectors?: ConnectorHealthView[] }) {
  const down = connectors.filter((item) => !item.connected).length;
  // Counted apart from `down`: a silent source looks configured and is not
  // working, which is the failure that hides.
  const silent = connectors.filter((item) => item.silent).length;

  return <div className="page-stack">
    <Panel
      title="Connections"
      subtitle={
        connectors.length === 0
          ? "Checking"
          : silent > 0
            ? `${silent} configured but not delivering data`
            : down === 0
              ? "All sources are connected and reporting"
              : `${down} of ${connectors.length} not connected`
      }
    >
      <div className="health-list">
        {connectors.map((item) => <div key={item.platform}>
          <i className={item.silent || !item.connected ? "bad" : "ok"} />
          <span>
            <strong>{item.label}</strong>
            {item.connected && item.tracked && <small>{lastSeen(item.ageHours)}</small>}
          </span>
          <b>{item.silent ? "Not reporting" : item.connected ? "Connected" : item.unconfigured ? "Not set up" : "Not connected"}</b>
        </div>)}
      </div>
      <p className="footnote">
        A source reads as connected only while its data is still arriving — credentials that are present and
        well-formed are not evidence that a connector works. Keys are set in the Vercel dashboard under
        Settings → Environment Variables; their names and values are deliberately not shown here or sent to the browser.
      </p>
      {/* Stated rather than left for somebody to discover. An unexplained gap
          between Shopify's own total and this one is how a dashboard loses
          the benefit of the doubt. */}
      <p className="footnote">
        <strong>Excluded from every revenue figure:</strong> orders whose sales channel is{" "}
        {excludedChannels().map((name) => name.replace(/\b\w/g, (c) => c.toUpperCase())).join(", ")}.
        These are offline sales written into Shopify by the internal admin tool — they never saw an ad,
        a session or a checkout, so counting them as online revenue would inflate the total and distort
        AOV, conversion rate and ROAS. Totals here will therefore sit below Shopify&rsquo;s own, by design.
      </p>
    </Panel>
  </div>;
}
