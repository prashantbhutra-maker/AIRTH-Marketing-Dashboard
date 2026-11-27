"use client";

/**
 * Loads the detail datasets a section needs, and only when that section is open.
 *
 * Geography, campaigns and traffic are each large enough that fetching all three
 * on every page load would undo the point of splitting the endpoints. A screen
 * asks for its own data when you navigate to it, and the result is cached for
 * the life of the page so switching back and forth is free.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import type {
  CampaignSummary,
  ConnectorHealthView,
  ScheduleHealthView,
  ChannelDayView,
  ChannelTrendView,
  GeoSummary,
  NewsItem,
  SearchTermSummaryView,
  Section,
  SpikeExplanationView,
  TrafficSummary,
  ChannelShift,
} from "./types";
import type { Placement } from "@/lib/db/placement";

export type SectionData = {
  campaigns: CampaignSummary[];
  campaignsAvailable: boolean;
  cities: GeoSummary[];
  states: GeoSummary[];
  geoAvailable: boolean;
  traffic: TrafficSummary[];
  trafficShifts: ChannelShift[];
  trafficDays: ChannelDayView[];
  trafficChannels: string[];
  trafficTrend: ChannelTrendView[];
  trafficAvailable: boolean;
  news: NewsItem[];
  connectors: ConnectorHealthView[];
  /** The sales channels counted as revenue, as the database holds them. */
  countedChannels: string[];
  /** Where the code and the database run, and what the distance costs per query. */
  placement: Placement | null;
  /** The scheduled sync's own record; null until /api/health has answered. */
  schedule: ScheduleHealthView | null;
  searchTerms: SearchTermSummaryView[];
  wastedTerms: SearchTermSummaryView[];
  wastedTermSpend: number;
  spikes: SpikeExplanationView[];
  spikesChecked: boolean;
  /**
   * The air-quality evidence could not be computed for this answer.
   *
   * Distinct from "no zone had unusual air". A spike's factor list simply
   * would not contain an air factor either way, so without this the screen
   * reads a failed join as a settled finding.
   */
  aqiUnavailable: boolean;
};

/** How often open screens re-pull their detail data. */
const REFRESH_MS = 5 * 60 * 1000;

const EMPTY: SectionData = {
  campaigns: [],
  campaignsAvailable: false,
  cities: [],
  states: [],
  geoAvailable: false,
  traffic: [],
  trafficShifts: [],
  trafficDays: [],
  trafficChannels: [],
  trafficTrend: [],
  trafficAvailable: false,
  news: [],
  connectors: [],
  countedChannels: [],
  placement: null,
  schedule: null,
  searchTerms: [],
  wastedTerms: [],
  wastedTermSpend: 0,
  spikes: [],
  spikesChecked: false,
  aqiUnavailable: false,
};

/** Which endpoints each screen actually needs. */
const NEEDS: Record<Section, Array<keyof typeof LOADERS>> = {
  dashboard: [],
  spikes: ["spikes", "news"],
  meta: ["campaigns"],
  google: ["campaigns", "searchTerms"],
  traffic: ["traffic"],
  cvr: ["geo"],
  orderGeo: [],
  // Reads its own route, so it needs no slice of the shared payload.
  checkout: [],
  // Reads its own route, like the other self-contained screens.
  air: [],
  // Reads its own route, and ignores the date bar entirely.
  news: [],
  // Reads its own route; the forecast needs more history than the shared payload holds.
  outlook: [],
  shiprocket: [],
  ga4: ["traffic"],
  insights: ["campaigns", "geo", "traffic", "news", "spikes"],
  health: ["connectors"],
  // Reads its own route, and writes to it.
  salesChannels: [],
  // Fetches nothing: the screen performs work rather than reading data.
  maintenance: [],
};

const LOADERS = {
  campaigns: (range: string) => `/api/metrics/campaigns?${range}`,
  geo: (range: string) => `/api/metrics/geo?${range}`,
  traffic: (range: string) => `/api/metrics/traffic?${range}`,
  news: () => `/api/news?limit=20`,
  connectors: () => `/api/health`,
  searchTerms: (range: string) => `/api/metrics/search-terms?${range}`,
  // Spikes look across all history, not the selected range.
  spikes: () => `/api/insights/spikes?limit=3`,
};

export function useSectionData(section: Section, start: string, end: string): SectionData {
  const [data, setData] = useState<SectionData>(EMPTY);

  const rangeQuery = useMemo(
    () => (start && end ? new URLSearchParams({ start, end }).toString() : ""),
    [start, end],
  );

  // Keyed by dataset + range so a range change refetches but a section change
  // between two screens needing the same data does not. Bumping `generation`
  // clears it, which is how the refresh button re-pulls detail data too.
  const loaded = useRef(new Set<string>());
  const [generation, setGeneration] = useState(0);
  const needed = NEEDS[section];

  useEffect(() => {
    if (needed.length === 0) return;
    // Range-dependent datasets cannot be fetched before a range exists.
    if (!rangeQuery && needed.some((name) => name !== "news" && name !== "connectors" && name !== "spikes")) return;

    let cancelled = false;

    void (async () => {
      for (const name of needed) {
        const rangeless = name === "news" || name === "connectors" || name === "spikes";
        const key = `${name}:${rangeless ? "static" : rangeQuery}`;
        if (loaded.current.has(key)) continue;
        loaded.current.add(key);

        try {
          const response = await fetch(LOADERS[name](rangeQuery), { cache: "no-store" });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const body = await response.json();
          if (cancelled) return;

          setData((previous) => {
            switch (name) {
              case "campaigns":
                return { ...previous, campaigns: body.campaigns || [], campaignsAvailable: Boolean(body.available) };
              case "geo":
                return { ...previous, cities: body.cities || [], states: body.states || [], geoAvailable: Boolean(body.available) };
              case "traffic":
                return { ...previous, traffic: body.channels || [], trafficShifts: body.shifts || [], trafficDays: body.days || [], trafficChannels: body.channelNames || [], trafficTrend: body.trend || [], trafficAvailable: Boolean(body.available) };
              case "news":
                return { ...previous, news: body.items || [] };
              case "connectors":
                return {
                  ...previous,
                  connectors: body.connectors || [],
                  countedChannels: body.countedChannels || [],
                  placement: body.placement ?? null,
                  schedule: body.schedule ?? null,
                };
              case "spikes":
                return {
                  ...previous,
                  spikes: body.spikes || [],
                  spikesChecked: true,
                  // Present on the response only when true.
                  aqiUnavailable: Boolean(body.aqiUnavailable),
                };
              case "searchTerms":
                return {
                  ...previous,
                  searchTerms: body.terms || [],
                  wastedTerms: body.wasted || [],
                  wastedTermSpend: Number(body.wastedTotal) || 0,
                };
              default:
                return previous;
            }
          });
        } catch {
          // A detail dataset failing leaves its screen showing the "not yet
          // available" state, which is accurate — it must not break the shell.
          loaded.current.delete(key);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [section, rangeQuery, needed, generation]);

  // Live refresh. News, spikes and campaign data go stale while a dashboard is
  // left open all day, and previously only a page reload brought them back.
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      loaded.current.clear();
      setGeneration((value) => value + 1);
    }, REFRESH_MS);
    return () => clearInterval(timer);
  }, []);

  return data;
}
