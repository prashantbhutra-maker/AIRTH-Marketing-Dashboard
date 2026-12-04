/**
 * One place that says which connectors exist and how to run one for a window.
 *
 * Both the on-demand backfill and the historical rebuild dispatch by name, and
 * when they each kept their own map the two could disagree about what a
 * connector name means. That is the same shape of defect as the nine places
 * that each decided what "revenue" meant: harmless until one of them is
 * changed.
 *
 * Nothing here fetches. Every function listed reads an external platform
 * through `lib/http/client.ts`, where `assertReadOnly` refuses anything that is
 * not a permitted read, and writes only to AIRTH's own database.
 */

import { syncCommerce } from "./commerce";
import type { WriteFence } from "@/lib/db/upsert";
import { syncAnalytics } from "./analytics";
import { syncAds } from "./ads";
import { syncAirQuality } from "./air-quality";
import { syncZoneAirResponse } from "./zone-air-response";

export type ConnectorResult = {
  rowsWritten?: number;
  warnings?: string[];
  skipped?: boolean;
  officialFailed?: boolean;
};

/**
 * Options a connector may be given beyond its window.
 *
 * Only `commerce` honours the fence today, and that is the whole of what the
 * rebuild re-fetches. The others take it and ignore it rather than refusing
 * it, so adding a second verifiable connector is a change in one place.
 */
export type ConnectorOptions = { fence?: WriteFence };

export const CONNECTORS = {
  commerce: (start: string, end: string, options?: ConnectorOptions) =>
    syncCommerce(start, end, { fence: options?.fence }),
  // Two arguments only: these now accept repair options (strict, a backup
  // fence), and the rebuild's own fence must keep being ignored by them.
  analytics: (start: string, end: string) => syncAnalytics(start, end),
  ads: (start: string, end: string) => syncAds(start, end),
  // Two arguments, as before: a rebuild's options are ignored and the sync is
  // the scheduled run's lenient one. Strict repair is the manual backfill's alone.
  "air-quality": (start: string, end: string) => syncAirQuality(start, end),
  /**
   * The start date is deliberately ignored.
   *
   * Every other connector fetches a window. This one measures a relationship
   * over everything stored, so a window is meaningless to it — asking for
   * "October" would produce an October-only measurement that then overwrote
   * the two-year one. The end date is honoured, because it is what the stored
   * row records as the window it covers.
   */
  "zone-air-response": (_start: string, end: string) => syncZoneAirResponse(end),
} as const;

export type Connector = keyof typeof CONNECTORS;

export const CONNECTOR_NAMES = Object.keys(CONNECTORS) as Connector[];

export function isConnector(value: string): value is Connector {
  return Object.prototype.hasOwnProperty.call(CONNECTORS, value);
}

/**
 * The only connector whose months can be reconciled against Shopify.
 *
 * GA4 sessions and ad spend have no Shopify order count to be measured
 * against, and asking for one would spend a Shopify crawl to learn nothing.
 */
export const VERIFIABLE_CONNECTOR: Connector = "commerce";
