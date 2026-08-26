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
  CredentialStatusView,
  GeoSummary,
  NewsItem,
  SearchTermSummaryView,
  Section,
  TrafficSummary,
} from "./types";

export type SectionData = {
  campaigns: CampaignSummary[];
  campaignsAvailable: boolean;
  cities: GeoSummary[];
  states: GeoSummary[];
  geoAvailable: boolean;
  traffic: TrafficSummary[];
  trafficAvailable: boolean;
  news: NewsItem[];
  credentials: CredentialStatusView[];
  searchTerms: SearchTermSummaryView[];
  wastedTerms: SearchTermSummaryView[];
  wastedTermSpend: number;
};

const EMPTY: SectionData = {
  campaigns: [],
  campaignsAvailable: false,
  cities: [],
  states: [],
  geoAvailable: false,
  traffic: [],
  trafficAvailable: false,
  news: [],
  credentials: [],
  searchTerms: [],
  wastedTerms: [],
  wastedTermSpend: 0,
};

/** Which endpoints each screen actually needs. */
const NEEDS: Record<Section, Array<keyof typeof LOADERS>> = {
  dashboard: [],
  meta: ["campaigns"],
  google: ["campaigns", "searchTerms"],
  traffic: ["traffic"],
  cvr: ["geo"],
  shiprocket: [],
  ga4: [],
  insights: ["campaigns", "geo", "traffic", "news"],
  health: ["credentials"],
};

const LOADERS = {
  campaigns: (range: string) => `/api/metrics/campaigns?${range}`,
  geo: (range: string) => `/api/metrics/geo?${range}`,
  traffic: (range: string) => `/api/metrics/traffic?${range}`,
  news: () => `/api/news?limit=20`,
  credentials: () => `/api/health`,
  searchTerms: (range: string) => `/api/metrics/search-terms?${range}`,
};

export function useSectionData(section: Section, start: string, end: string): SectionData {
  const [data, setData] = useState<SectionData>(EMPTY);

  const rangeQuery = useMemo(
    () => (start && end ? new URLSearchParams({ start, end }).toString() : ""),
    [start, end],
  );

  // Keyed by dataset + range so a range change refetches but a section change
  // between two screens needing the same data does not.
  const loaded = useRef(new Set<string>());
  const needed = NEEDS[section];

  useEffect(() => {
    if (needed.length === 0) return;
    // Range-dependent datasets cannot be fetched before a range exists.
    if (!rangeQuery && needed.some((name) => name !== "news" && name !== "credentials")) return;

    let cancelled = false;

    void (async () => {
      for (const name of needed) {
        const key = `${name}:${name === "news" || name === "credentials" ? "static" : rangeQuery}`;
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
                return { ...previous, traffic: body.channels || [], trafficAvailable: Boolean(body.available) };
              case "news":
                return { ...previous, news: body.items || [] };
              case "credentials":
                return { ...previous, credentials: body.credentials || [] };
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
  }, [section, rangeQuery, needed]);

  return data;
}
