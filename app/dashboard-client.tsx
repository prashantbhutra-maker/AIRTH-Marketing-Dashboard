"use client";

/**
 * Dashboard shell.
 *
 * Owns navigation, the selected date range, and the comparison window, then
 * hands a resolved slice of data to whichever section is open. All rendering
 * lives in app/components/sections — this file should stay small enough that
 * "which screen is broken" is answered by opening one file, not this one.
 */

import { useEffect, useMemo, useState } from "react";
import { aggregate } from "@/lib/dashboard/analytics";
import { availableFrom, resolveRange, rowsInRange } from "@/lib/dashboard/range";
import type { Day, Preset, Section } from "@/lib/dashboard/types";
import { useDashboardData } from "@/lib/dashboard/use-dashboard-data";
import { useSectionData } from "@/lib/dashboard/use-section-data";
import { buildRecommendations } from "@/lib/insights/engine";
import { Sidebar } from "./components/sidebar";
import { RangeBar } from "./components/range-bar";
import { Empty, Loading } from "./components/ui";
import { Overview } from "./components/sections/overview";
import { AdsCenter } from "./components/sections/ads-center";
import { Traffic } from "./components/sections/traffic";
import { Conversion } from "./components/sections/conversion";
import { Shiprocket } from "./components/sections/shiprocket";
import { OrderGeography } from "./components/sections/order-geography";
import { CheckoutFunnel } from "./components/sections/checkout-funnel";
import { AirQuality } from "./components/sections/air-quality";
import { News } from "./components/sections/news";
import { Outlook } from "./components/sections/outlook";
import { GA4 } from "./components/sections/ga4";
import { Insights } from "./components/sections/insights";
import { SpikesScreen } from "./components/sections/spikes-screen";
import { Health } from "./components/sections/health";
import { Maintenance } from "./components/sections/maintenance";
import { SalesChannels } from "./components/sections/sales-channels";

const TITLES: Record<Section, string> = {
  dashboard: "Executive dashboard",
  spikes: "Why did that day happen?",
  meta: "Meta Ads Center",
  google: "Google Ads Center",
  traffic: "Traffic Center",
  cvr: "Conversion Center",
  orderGeo: "Order Geography",
  checkout: "Checkout Funnel",
  air: "Air Quality",
  news: "News",
  outlook: "Outlook & Year on Year",
  shiprocket: "Shiprocket & checkout",
  ga4: "GA4 Intelligence",
  insights: "Insights & actions",
  health: "Data health",
  salesChannels: "What counts as revenue",
  maintenance: "Maintenance",
};

export default function DashboardClient() {
  const { payload, status, updated, refresh, ensureHistoryFrom, historyLoaded } = useDashboardData();
  const [section, setSection] = useState<Section>("dashboard");
  const [mobileMenu, setMobileMenu] = useState(false);
  const [preset, setPreset] = useState<Preset>("7d");
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const [compareStart, setCompareStart] = useState("");
  const [compareEnd, setCompareEnd] = useState("");

  const rows = useMemo(
    () => [...(payload.daily || [])].sort((a, b) => a.date.localeCompare(b.date)),
    [payload.daily],
  );

  // Every date decision goes through lib/dashboard/range, which is unit-tested.
  // Deriving ranges inline is how the comparison window ended up a different
  // length from the selection whenever the data had gaps.
  const available = useMemo(() => availableFrom(rows), [rows]);

  const resolved = useMemo(
    () =>
      resolveRange({
        preset,
        customStart: start,
        customEnd: end,
        compareStart,
        compareEnd,
        available,
      }),
    [preset, start, end, compareStart, compareEnd, available],
  );

  const range = useMemo(
    () => ({
      rows: rowsInRange(rows, resolved.start, resolved.end),
      priorRows: rowsInRange(rows, resolved.priorStart, resolved.priorEnd),
      start: resolved.start,
      end: resolved.end,
      priorStart: resolved.priorStart,
      priorEnd: resolved.priorEnd,
      comparison: resolved.comparison,
    }),
    [rows, resolved],
  );

  // A selection reaching further back than the loaded history widens it once,
  // rather than every screen paying for two years of rows it will never show.
  //
  // Driven by resolved.requiredStart, not by the custom date inputs. Those are
  // empty for every preset, so the widening only ever fired for custom ranges
  // — which meant "This Year" silently showed whatever happened to be loaded
  // and announced the clamp as though the data stopped there.
  // In an effect, not during render: ensureHistoryFrom sets state.
  /*
   * All Time asks for the stored extent, not the loaded window.
   *
   * This read payload.availableRange?.from, which is the earliest row of what
   * is currently loaded — so every widening moved it, re-fired this effect and
   * asked for seven days more than it had just received. Eight days per round
   * trip, 55 requests and still climbing after eleven seconds, with Vercel
   * invocations and Neon queries the whole way.
   *
   * storedRange is what the database holds and does not change as the loaded
   * window grows, so this settles in one widening.
   *
   * The fallback is resolved.requiredStart — the selected range's own start —
   * which is also stable. It matters that it is: a fallback derived from the
   * loaded data would reintroduce the loop whenever the extent could not be
   * read.
   */
  const earliestNeeded = preset === "all"
    ? (payload.storedRange?.from || resolved.requiredStart)
    : resolved.requiredStart;
  useEffect(() => {
    if (earliestNeeded) ensureHistoryFrom(earliestNeeded);
  }, [earliestNeeded, ensureHistoryFrom]);

  // True while a wider window has been asked for but has not arrived.
  //
  // The clamp notice is accurate at that instant and still wrong to show: the
  // data does not begin in June, it has not finished loading. Saying so sends
  // the reader looking for missing history that is on its way.
  //
  // Excludes the truncated case, where more history exists and is not coming.
  // Without that, a clamped All Time would show "the figures will fill in"
  // forever — correct about the gap and wrong about the remedy.
  const wideningHistory = Boolean(
    historyLoaded && available && earliestNeeded && earliestNeeded < available.first
    && !payload.historyTruncated,
  );

  // Say how old the numbers are once they are genuinely behind. Presenting
  // yesterday's figures as today's is the failure mode worth guarding against.
  const staleNotice = useMemo(() => {
    const minutes = payload.freshness?.minutesSinceSuccess;
    if (minutes === null || minutes === undefined) return null;
    if (minutes < 90) return null;
    if (minutes < 60 * 24) return `${Math.round(minutes / 60)} hours old`;
    return `${Math.round(minutes / (60 * 24))} days old`;
  }, [payload.freshness]);

  const detail = useSectionData(section, range.start, range.end);

  // Memoised so the recommendation engine below has stable inputs; recomputing
  // these on every render would defeat its memo entirely.
  const current = useMemo(() => aggregate(range.rows), [range.rows]);
  const previous = useMemo(() => aggregate(range.priorRows), [range.priorRows]);
  // With no earlier period — or one the data does not cover — every metric
  // reads against zero and reports +100%. Screens are told so and withhold the
  // change instead of inventing it.
  //
  // The second half of that test was missing. "90D" computes a prior window
  // ninety days before the selection whether or not anything is stored there,
  // and on a short history every tile read "100.0%" and "₹0 prior" for a
  // business that had been trading the whole time.
  const comparable = range.comparison !== "none" && resolved.comparisonComplete;
  // Calendar span, not row count — the two differ whenever a day is missing.
  const rangeDays = Math.max(1, resolved.days);

  // Only the Insights screen shows these, and the engine walks every campaign
  // and city, so it is not worth running for the other eight.
  const recommendations = useMemo(
    () =>
      section === "insights"
        ? buildRecommendations({
            current,
            previous,
            campaigns: detail.campaigns,
            traffic: detail.traffic,
            rangeDays,
          })
        : [],
    [section, current, previous, detail.campaigns, detail.traffic, rangeDays],
  );

  // The screens built from the daily series, as opposed to the two that
  // report on connections and therefore ignore the date range entirely.
  const dataSection = section !== "health" && section !== "maintenance" && section !== "news";

  return <div className="workspace-shell">
    <Sidebar active={section} onSelect={(next) => { setSection(next); setMobileMenu(false); }} open={mobileMenu} onClose={() => setMobileMenu(false)} />
    <main className="workspace-main">
      <header className="topbar">
        <button className="icon-button mobile-only" onClick={() => setMobileMenu(true)} aria-label="Open navigation">☰</button>
        <div><p className="eyebrow">AIRTH MARKETING INTELLIGENCE</p><h1>{TITLES[section]}</h1></div>
        <div className="topbar-actions">
          <span className={`live-pill ${status}`}><i />{status === "live" ? "Live" : status === "loading" ? "Connecting" : "Attention"}</span>
          <span className="updated">{updated ? updated.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "—"}</span>
          <button className="icon-button" onClick={refresh} aria-label="Refresh">↻</button>
          <form action="/api/logout" method="post"><button className="ghost-button">Log out</button></form>
        </div>
      </header>

      {/* Data health answers "is this connected right now", which no date range
          changes. Showing the selector there implies the answer depends on it. */}
      {dataSection && <RangeBar preset={preset} setPreset={setPreset} start={start} end={end} setStart={setStart} setEnd={setEnd} compareStart={compareStart} compareEnd={compareEnd} setCompareStart={setCompareStart} setCompareEnd={setCompareEnd} range={range} bounds={available} />}
      {staleNotice && <div className="notice warn"><strong>Data is {staleNotice}.</strong> {payload.freshness?.lastError ? `Last sync failed: ${payload.freshness.lastError}` : "A refresh runs automatically; press ↻ to force one now."}</div>}
      {wideningHistory
        ? <div className="notice"><strong>Loading more history.</strong> This range reaches further back than what is loaded; the figures will fill in.</div>
        : payload.historyTruncated
        /* Named explicitly, with both numbers, because the alternative is a
           screen labelled All Time that quietly is not. */
        ? <div className="notice warn"><strong>Showing the most recent {available ? `${available.first} onwards` : "three years"}.</strong>{" "}
            {payload.storedDaysAvailable
              ? `The database holds ${payload.storedDaysAvailable.toLocaleString("en-IN")} days, from ${payload.storedRange?.from}. `
              : ""}
            A single request is capped below that, so the figures above exclude the earliest history. The CSV exports cover the full range.</div>
        : resolved.notice && <div className="notice"><strong>Date range adjusted.</strong> {resolved.notice}</div>}
      {/* Said once, here, rather than left for each tile to imply with a
          confident percentage against a period that was never recorded. */}
      {!wideningHistory && dataSection && range.comparison !== "none" && !resolved.comparisonComplete
        && <div className="notice"><strong>No comparison shown.</strong> {resolved.priorStart
          ? `Nothing is stored for ${resolved.priorStart} to ${resolved.priorEnd}, so changes against it would be measured from zero.`
          : "There is no earlier period to measure against."}</div>}
      {status === "error" && <div className="notice error"><strong>Last refresh failed.</strong> {payload.error}</div>}
      {/* Three states, not two. "Still fetching" and "fetched, and there is
          nothing" look identical to the reader but mean opposite things. */}
      {dataSection && !historyLoaded
        ? <Loading />
        : dataSection && !range.rows.length
        ? <Empty />
        : <SectionView section={section} rows={range.rows} previousRows={range.priorRows} current={current} previous={previous} payload={payload} detail={detail} recommendations={recommendations} start={range.start} end={range.end} comparable={comparable} />}
    </main>
  </div>;
}

function SectionView({
  section,
  rows,
  previousRows,
  current,
  previous,
  payload,
  detail,
  recommendations,
  start,
  end,
  comparable,
}: {
  section: Section;
  rows: Day[];
  previousRows: Day[];
  current: ReturnType<typeof aggregate>;
  previous: ReturnType<typeof aggregate>;
  payload: ReturnType<typeof useDashboardData>["payload"];
  detail: ReturnType<typeof useSectionData>;
  recommendations: ReturnType<typeof buildRecommendations>;
  start: string;
  end: string;
  comparable: boolean;
}) {
  if (section === "dashboard") return <Overview comparable={comparable} rows={rows} previousRows={previousRows} current={current} previous={previous} realtime={payload.realtime} />;
  if (section === "spikes") return <SpikesScreen comparable={comparable} rows={rows} current={current} previous={previous} spikes={detail.spikes} spikesChecked={detail.spikesChecked} aqiUnavailable={detail.aqiUnavailable} />;
  if (section === "meta" || section === "google") return <AdsCenter comparable={comparable} type={section} rows={rows} previousRows={previousRows} campaigns={detail.campaigns.filter((campaign) => campaign.platform === section)} campaignsAvailable={detail.campaignsAvailable} searchTerms={detail.searchTerms} wastedTerms={detail.wastedTerms} wastedTermSpend={detail.wastedTermSpend} />;
  if (section === "traffic") return <Traffic comparable={comparable} rows={rows} previous={previous} channels={detail.traffic} shifts={detail.trafficShifts} channelsAvailable={detail.trafficAvailable} />;
  if (section === "cvr") return <Conversion comparable={comparable} rows={rows} current={current} previous={previous} cities={detail.cities} states={detail.states} geoAvailable={detail.geoAvailable} />;
  if (section === "orderGeo") return <OrderGeography start={start} end={end} />;
  if (section === "checkout") return <CheckoutFunnel start={start} end={end} />;
  if (section === "air") return <AirQuality start={start} end={end} />;
  if (section === "news") return <News />;
  if (section === "outlook") return <Outlook start={start} end={end} />;
  if (section === "shiprocket") return <Shiprocket comparable={comparable} rows={rows} current={current} previous={previous} realtime={payload.realtime} />;
  if (section === "ga4") return <GA4 realtime={payload.realtime?.ga4} rows={rows} days={detail.trafficDays} channels={detail.trafficChannels} trend={detail.trafficTrend} />;
  if (section === "salesChannels") return <SalesChannels />;
  if (section === "maintenance") return <Maintenance />;
  if (section === "insights") return <Insights rows={rows} current={current} previous={previous} recommendations={recommendations} news={detail.news} />;
  return <Health connectors={detail.connectors} countedChannels={detail.countedChannels} placement={detail.placement} schedule={detail.schedule} />;
}
