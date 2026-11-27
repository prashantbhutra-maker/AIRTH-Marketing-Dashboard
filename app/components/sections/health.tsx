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

import type { ConnectorHealthView, ScheduleHealthView } from "@/lib/dashboard/types";
import { Panel } from "../ui";
import { includedChannels } from "@/lib/metrics/sales-channel";
import type { Placement } from "@/lib/db/placement";

/** "3 days ago", "7 hours ago" — enough to judge, not a timestamp to decode. */
function ago(hours: number): string {
  if (hours < 1.5) return "under an hour ago";
  if (hours < 48) return `${Math.round(hours)} hours ago`;
  return `${Math.round(hours / 24)} days ago`;
}

/** A clock time in the reporting zone, for a run that was stopped. */
function istTime(iso: string): string {
  return new Date(iso).toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit",
  }) + " IST";
}

/**
 * The scheduled sync's own line. It is the one thing on this screen that a
 * page view cannot make look healthy: every other age here is measured where
 * data lands, and the dashboard refreshes the last three days itself on every
 * visit. For fifteen days in November 2026 that kept every source "reporting"
 * while no scheduled run had completed and a week had no rows at all.
 */
function scheduleLine(schedule: ScheduleHealthView): string {
  const completed = schedule.hoursSinceCompleted === null
    ? "never recorded as completed"
    : `last completed ${ago(schedule.hoursSinceCompleted)}`;
  if (schedule.lastStatus === "terminated" && schedule.lastStartedAt) {
    return `${completed} · the last run started ${istTime(schedule.lastStartedAt)} and was stopped before it reported`;
  }
  if (schedule.lastStatus === "running") return `${completed} · a run is in progress`;
  if (schedule.lastStatus === "failed") return `${completed} · the last run reported a failure`;
  return completed;
}

function lastSeen(ageHours: number | null): string {
  if (ageHours === null) return "never delivered";
  if (ageHours < 2) return "reporting";
  if (ageHours < 48) return `last data ${Math.round(ageHours)} hours ago`;
  return `last data ${Math.round(ageHours / 24)} days ago`;
}

export function Health({
  connectors = [],
  countedChannels = [],
  placement = null,
  schedule = null,
}: {
  connectors?: ConnectorHealthView[];
  /**
   * The channels the queries themselves filter on.
   *
   * Empty before the list has loaded, or on a database that has not taken the
   * migration yet, in which case the code's own list is shown — which is also
   * what those queries fall back to.
   */
  countedChannels?: string[];
  /**
   * Where the code and the database actually run.
   *
   * On screen because it was invisible everywhere else, and it turned out to
   * be most of what a page load costs. The queries measure 10–190ms against
   * two years of rows; the distance between the two regions was costing more
   * than all of them together, once per query.
   */
  placement?: Placement | null;
  /** The scheduled sync's own record: when it last completed, and how its latest run ended. */
  schedule?: ScheduleHealthView | null;
}) {
  const down = connectors.filter((item) => !item.connected).length;
  // Counted apart from `down`: a silent source looks configured and is not
  // working, which is the failure that hides.
  const silent = connectors.filter((item) => item.silent).length;
  // Checked first: a schedule that is not completing is the failure every
  // other line on this screen can hide.
  const scheduleBroken = Boolean(schedule && (schedule.stale || schedule.lastStatus === "terminated"));

  return <div className="page-stack">
    <Panel
      title="Connections"
      subtitle={
        connectors.length === 0
          ? "Checking"
          : scheduleBroken
            ? (schedule!.lastStatus === "terminated"
              ? "The scheduled sync did not finish its last run"
              : "The scheduled sync has not completed in over a day")
            : silent > 0
              ? `${silent} configured but not delivering data`
              : down === 0
                ? "All sources are connected and reporting"
                : `${down} of ${connectors.length} not connected`
      }
    >
      <div className="health-list">
        {schedule && <div key="schedule">
          <i className={scheduleBroken ? "bad" : "ok"} />
          <span>
            <strong>Scheduled sync</strong>
            <small>{scheduleLine(schedule)}</small>
          </span>
          <b>{schedule.lastStatus === "terminated" ? "Did not finish" : schedule.stale ? "Overdue" : "Completing"}</b>
        </div>}
        {connectors.map((item) => <div key={item.platform}>
          <i className={item.silent || !item.connected ? "bad" : "ok"} />
          <span>
            <strong>{item.label}</strong>
            {item.connected && item.tracked && <small>{lastSeen(item.ageHours)}</small>}
          </span>
          <b>{item.silent ? "Not reporting" : item.connected ? "Connected" : item.unconfigured ? "Not set up" : "Not connected"}</b>
        </div>)}
      </div>
      {placement && (placement.queryMs !== null || placement.databaseRegion) && <>
        <div className="health-list">
          <div>
            <i className={placement.queryMs !== null && placement.queryMs > 80 ? "warn" : "ok"} />
            <span>
              <strong>Where this runs</strong>
              <small>
                Code in {placement.functionRegion ?? "an unknown region"} · database in{" "}
                {placement.databaseRegion ?? "an unknown region"}
              </small>
            </span>
            <b>{placement.queryMs === null ? "—" : `${placement.queryMs}ms a query`}</b>
          </div>
        </div>
        {placement.verdict && <p className="footnote">{placement.verdict}</p>}
      </>}

      <p className="footnote">
        A source reads as connected only while its data is still arriving — credentials that are present and
        well-formed are not evidence that a connector works. Keys are set in the Vercel dashboard under
        Settings → Environment Variables; their names and values are deliberately not shown here or sent to the browser.
      </p>
      <p className="footnote">
        <strong>Scheduled sync</strong> is the schedule&rsquo;s own record and the one line a page view cannot
        improve: opening the dashboard refreshes the last three days by itself, which keeps every source above
        &ldquo;reporting&rdquo; even while the scheduled run is failing. If this line says the run did not
        finish or is overdue, days are going unrecorded whatever the lines above say.
      </p>
      {/* Stated rather than left for somebody to discover. An unexplained gap
          between Shopify's own total and this one is how a dashboard loses
          the benefit of the doubt. */}
      <p className="footnote">
        <strong>Counted as revenue:</strong> orders from{" "}
        {includedChannels(countedChannels.length ? countedChannels : undefined).join(", ")} only.
        Every other Shopify channel — point of sale, marketplaces, the support inbox, and the internal
        admin tool that writes offline sales in — is excluded, because none of those saw an ad, a
        session or a checkout. Counting them would inflate revenue and distort AOV, conversion rate
        and ROAS. Totals here will therefore sit below Shopify&rsquo;s all-channel figure, by design.
      </p>
      {/* Where to change it, because the previous version of this required a
          code change and a re-sync, and nothing said so. */}
      <p className="footnote">
        That list is a setting, not a constant in the code: <strong>What counts</strong> in the sidebar
        has a switch for each channel, and it names any channel that took orders and is not yet
        counted. A change there reaches every screen on the next page load — no deploy, and no
        re-sync, because each order is stored under the channel it came from and the filtering
        happens when a page is read.
      </p>
    </Panel>
  </div>;
}
