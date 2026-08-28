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

export function Health({ connectors = [] }: { connectors?: ConnectorHealthView[] }) {
  const down = connectors.filter((item) => !item.connected).length;

  return <div className="page-stack">
    <Panel
      title="Connections"
      subtitle={
        connectors.length === 0
          ? "Checking"
          : down === 0
            ? "All sources are connected"
            : `${down} of ${connectors.length} not connected`
      }
    >
      <div className="health-list">
        {connectors.map((item) => <div key={item.platform}>
          <i className={item.connected ? "ok" : "bad"} />
          <span><strong>{item.label}</strong></span>
          <b>{item.connected ? "Connected" : item.unconfigured ? "Not set up" : "Not connected"}</b>
        </div>)}
      </div>
      <p className="footnote">
        Keys are set in the Vercel dashboard under Settings → Environment Variables. Their names and values are
        deliberately not shown here or sent to the browser.
      </p>
    </Panel>
  </div>;
}
