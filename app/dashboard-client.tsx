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
import { aggregate, iso, shift } from "@/lib/dashboard/analytics";
import type { Day, Preset, Section } from "@/lib/dashboard/types";
import { useDashboardData } from "@/lib/dashboard/use-dashboard-data";
import { useSectionData } from "@/lib/dashboard/use-section-data";
import { buildRecommendations } from "@/lib/insights/engine";
import { Sidebar } from "./components/sidebar";
import { PRESETS, RangeBar } from "./components/range-bar";
import { Empty } from "./components/ui";
import { Overview } from "./components/sections/overview";
import { AdsCenter } from "./components/sections/ads-center";
import { Traffic } from "./components/sections/traffic";
import { Conversion } from "./components/sections/conversion";
import { Shiprocket } from "./components/sections/shiprocket";
import { GA4 } from "./components/sections/ga4";
import { Insights } from "./components/sections/insights";
import { Health } from "./components/sections/health";

const TITLES: Record<Section, string> = {
  dashboard: "Executive dashboard",
  meta: "Meta Ads Center",
  google: "Google Ads Center",
  traffic: "Traffic Center",
  cvr: "Conversion Center",
  shiprocket: "Shiprocket & checkout",
  ga4: "GA4 Intelligence",
  insights: "Insights & actions",
  health: "Data health",
};

export default function DashboardClient() {
  const { payload, status, updated, refresh, ensureHistoryFrom } = useDashboardData();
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

  const range = useMemo(() => {
    if (!rows.length) return { rows: [] as Day[], priorRows: [] as Day[], start: "", end: "" };
    const latest = rows.at(-1)!.date;
    const days = preset === "custom" ? 1 : PRESETS.find((item) => item.id === preset)?.days || 7;
    const rangeEnd = preset === "custom" && end ? end : latest;
    const rangeStart =
      preset === "custom" && start ? start : iso(shift(new Date(`${rangeEnd}T00:00:00`), -(days - 1)));
    const inRange = rows.filter((row) => row.date >= rangeStart && row.date <= rangeEnd);
    const actualDays = Math.max(inRange.length, days);
    const priorEnd = compareEnd || iso(shift(new Date(`${rangeStart}T00:00:00`), -1));
    const priorStart = compareStart || iso(shift(new Date(`${priorEnd}T00:00:00`), -(actualDays - 1)));
    const prior = rows.filter((row) => row.date >= priorStart && row.date <= priorEnd);
    return { rows: inRange, priorRows: prior, start: rangeStart, end: rangeEnd, priorStart, priorEnd };
  }, [rows, preset, start, end, compareStart, compareEnd]);

  // A custom range reaching further back than the loaded history widens it once,
  // rather than every screen paying for two years of rows it will never show.
  // In an effect, not during render — ensureHistoryFrom sets state.
  const earliestNeeded = compareStart || start;
  useEffect(() => {
    if (earliestNeeded) ensureHistoryFrom(earliestNeeded);
  }, [earliestNeeded, ensureHistoryFrom]);

  const detail = useSectionData(section, range.start, range.end);

  // Memoised so the recommendation engine below has stable inputs; recomputing
  // these on every render would defeat its memo entirely.
  const current = useMemo(() => aggregate(range.rows), [range.rows]);
  const previous = useMemo(() => aggregate(range.priorRows), [range.priorRows]);
  const rangeDays = Math.max(1, range.rows.length);

  // Only the Insights screen shows these, and the engine walks every campaign
  // and city, so it is not worth running for the other eight.
  const recommendations = useMemo(
    () =>
      section === "insights"
        ? buildRecommendations({
            current,
            previous,
            campaigns: detail.campaigns,
            cities: detail.cities,
            traffic: detail.traffic,
            rangeDays,
          })
        : [],
    [section, current, previous, detail.campaigns, detail.cities, detail.traffic, rangeDays],
  );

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

      <RangeBar preset={preset} setPreset={setPreset} start={start} end={end} setStart={setStart} setEnd={setEnd} compareStart={compareStart} compareEnd={compareEnd} setCompareStart={setCompareStart} setCompareEnd={setCompareEnd} range={range} />
      {status === "error" && <div className="notice error"><strong>Last refresh failed.</strong> {payload.error}</div>}
      {!range.rows.length && status !== "loading"
        ? <Empty />
        : <SectionView section={section} rows={range.rows} previousRows={range.priorRows} current={current} previous={previous} payload={payload} detail={detail} recommendations={recommendations} />}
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
}: {
  section: Section;
  rows: Day[];
  previousRows: Day[];
  current: ReturnType<typeof aggregate>;
  previous: ReturnType<typeof aggregate>;
  payload: ReturnType<typeof useDashboardData>["payload"];
  detail: ReturnType<typeof useSectionData>;
  recommendations: ReturnType<typeof buildRecommendations>;
}) {
  if (section === "dashboard") return <Overview rows={rows} current={current} previous={previous} realtime={payload.realtime} />;
  if (section === "meta" || section === "google") return <AdsCenter type={section} rows={rows} previousRows={previousRows} campaigns={detail.campaigns.filter((campaign) => campaign.platform === section)} campaignsAvailable={detail.campaignsAvailable} searchTerms={detail.searchTerms} wastedTerms={detail.wastedTerms} wastedTermSpend={detail.wastedTermSpend} />;
  if (section === "traffic") return <Traffic rows={rows} previous={previous} channels={detail.traffic} channelsAvailable={detail.trafficAvailable} />;
  if (section === "cvr") return <Conversion rows={rows} current={current} previous={previous} cities={detail.cities} states={detail.states} geoAvailable={detail.geoAvailable} />;
  if (section === "shiprocket") return <Shiprocket rows={rows} current={current} previous={previous} realtime={payload.realtime} />;
  if (section === "ga4") return <GA4 realtime={payload.realtime?.ga4} rows={rows} />;
  if (section === "insights") return <Insights rows={rows} current={current} previous={previous} recommendations={recommendations} news={detail.news} />;
  return <Health sources={payload.sourceStatus || []} generatedAt={payload.generatedAt} credentials={detail.credentials} />;
}
