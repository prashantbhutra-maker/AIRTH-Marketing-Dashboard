"use client";

/**
 * Dashboard data loading.
 *
 * The history and the live counters have completely different refresh needs, so
 * they are fetched separately:
 *
 *   - history  : hundreds of KB, changes once per sync  -> fetched on mount
 *   - realtime : a couple of KB, changes constantly     -> polled every 10s
 *
 * The previous version polled both together every 10 seconds at 730 days, so
 * each tab pulled roughly 84MB an hour to keep one active-user counter current,
 * and exhausted the upstream quota doing it.
 *
 * History is extended on demand: picking a custom range that predates what is
 * loaded triggers one wider refetch rather than over-fetching up front.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import type { Day, Payload, Realtime, SourceStatus } from "./types";

/**
 * Paced against the server's snapshot gate, not against the clock.
 *
 * /api/metrics/realtime holds its snapshot for STALE_AFTER_MS, which is 45
 * seconds. Polling every 10 seconds asked four or five times per refresh and
 * got the same bytes back for three or four of them — the data cannot be
 * fresher than the gate, however often it is requested.
 *
 * The bytes were never the problem: ~2KB a poll. The cost is a serverless
 * invocation each time, 360 an hour per open tab, to deliver about 80 distinct
 * answers. At 30 seconds it is 120 an hour, still comfortably under the gate
 * so no refresh waits a full cycle to be noticed.
 *
 * The panel's copy used to say "every 10 seconds", which was true of the
 * request and not of the data. It now states the gate, because that is the
 * number a reader is actually asking about.
 */
const REALTIME_POLL_MS = 30_000;
/**
 * Days fetched on mount.
 *
 * 120, not 400. The payload is the daily_rollup view, which joins commerce,
 * platform and sessions on every read, and the default preset is 7D — so the
 * first paint was waiting on three and a half times more history than any
 * opening screen displays.
 *
 * Safe because widening is already handled: picking This Year or a custom
 * range that predates this triggers one wider refetch through
 * ensureHistoryFrom. 120 covers every preset up to 90D, and their comparison
 * periods, without a second request.
 */
const INITIAL_DAYS = 120;
const MAX_DAYS = 3650;

export type ConnectionStatus = "loading" | "live" | "error";

export type DashboardData = {
  payload: Payload;
  status: ConnectionStatus;
  updated: Date | undefined;
  /** Re-fetches both history and live counters. */
  refresh: () => void;
  /** Widens the loaded history if `date` predates it. Safe to call repeatedly. */
  ensureHistoryFrom: (date: string) => void;
  /**
   * Whether the history request has resolved at least once, either way.
   *
   * Separate from `status`, which the realtime poll also sets. Realtime
   * answers in about a second; history can take far longer, and callers need
   * to tell "no rows" from "not here yet".
   */
  historyLoaded: boolean;
};

const EMPTY: Payload = { ok: false, daily: [], sourceStatus: [] };

type HistoryResponse = {
  ok: boolean;
  freshness?: Payload["freshness"];
  daily?: Day[];
  sourceStatus?: SourceStatus[];
  generatedAt?: string;
  availableRange?: { from?: string; to?: string };
  storedRange?: { from?: string; to?: string };
  historyTruncated?: boolean;
  storedDaysAvailable?: number;
  error?: string;
};

type RealtimeResponse = {
  ok: boolean;
  realtime?: Realtime;
  /** When the commerce sync last succeeded; see `lastSyncSeen` below. */
  lastSyncAt?: string | null;
  error?: string;
};

/** Sends the browser to the login screen when the session has expired. */
function redirectIfSignedOut(response: Response): boolean {
  if (response.status === 401) {
    location.href = "/login";
    return true;
  }
  return false;
}

export function useDashboardData(): DashboardData {
  const [payload, setPayload] = useState<Payload>(EMPTY);
  const [status, setStatus] = useState<ConnectionStatus>("loading");
  const [historyLoaded, setHistoryLoaded] = useState(false);
  const [updated, setUpdated] = useState<Date>();
  const [days, setDays] = useState(INITIAL_DAYS);

  // Tracked in a ref so the polling effect never re-subscribes when history
  // arrives; re-creating the interval on every data change is how a 10s poll
  // quietly becomes a much faster one.
  const daysRef = useRef(days);
  daysRef.current = days;

  /**
   * The sync timestamp this page has already pulled history for.
   *
   * The history request used to wait up to three seconds to see whether a sync
   * would finish, which made the first load of every working day slow and
   * still gave no guarantee. It now starts the sync and answers immediately
   * from what is stored — so something has to notice when the sync lands, or
   * the page would show the figures it loaded with and never move.
   *
   * The ten-second poll already runs and now carries this timestamp. When it
   * changes, there are new figures and history is pulled once. A ref, not
   * state: it must not itself cause a render, and the poll effect must not
   * resubscribe when it changes.
   */
  const lastSyncSeen = useRef<string | null | undefined>(undefined);

  /**
   * Which history request is the current one.
   *
   * Two can be in flight at once — picking All Time starts a 1,095-day fetch,
   * and the realtime poll starts another the moment it notices a sync has
   * finished. Without a token the one that *resolves* last wins rather than
   * the one that was *asked* last, so a 120-day response landing after a
   * 1,095-day one would quietly narrow the loaded history and shrink every
   * chart on screen, with no error and nothing to click.
   *
   * Measured: the two requests are 258ms and 636ms, so the overlap is real
   * rather than theoretical.
   */
  const historySeq = useRef(0);

  const loadHistory = useCallback(async (requestedDays: number) => {
    const seq = ++historySeq.current;
    /** True while this is still the request the screen is waiting for. */
    const current = () => seq === historySeq.current;
    try {
      const response = await fetch(`/api/metrics/daily?days=${requestedDays}`, { cache: "no-store" });
      if (redirectIfSignedOut(response)) return;
      const body = (await response.json()) as HistoryResponse;
      if (!response.ok || !body.ok) throw new Error(body.error || "History request failed");

      // Superseded while this was in flight. Dropped rather than merged: the
      // newer request covers a different span and is the one that was asked
      // for.
      if (!current()) return;

      setPayload((previous) => ({
        ...previous,
        ok: true,
        daily: body.daily || [],
        sourceStatus: body.sourceStatus || [],
        generatedAt: body.generatedAt,
        availableRange: body.availableRange,
        storedRange: body.storedRange,
        historyTruncated: body.historyTruncated,
        storedDaysAvailable: body.storedDaysAvailable,
        freshness: body.freshness ?? null,
        error: undefined,
      }));
      // The baseline the poll compares against. Taken from the response that
      // actually produced these figures, so a sync that finished between this
      // request and the next poll is still noticed.
      if (body.freshness?.lastSuccessAt !== undefined) {
        lastSyncSeen.current = body.freshness?.lastSuccessAt ?? null;
      }
      setStatus("live");
      setUpdated(new Date());
    } catch (error) {
      // A superseded request's failure is not the screen's problem: the newer
      // one is the authority on whether history loaded.
      if (!current()) return;
      setStatus("error");
      setPayload((previous) => ({
        ...previous,
        error: error instanceof Error ? error.message : "Unable to load history",
      }));
    } finally {
      // Set on both paths: a failed history request is still an answer, and
      // leaving this false would spin forever instead of showing the error.
      // Only for the current request, or a stale one arriving first would
      // report the screen ready while the real answer is still coming.
      if (current()) setHistoryLoaded(true);
    }
  }, []);

  const loadRealtime = useCallback(async () => {
    try {
      const response = await fetch("/api/metrics/realtime", { cache: "no-store" });
      if (redirectIfSignedOut(response)) return;
      const body = (await response.json()) as RealtimeResponse;
      if (!response.ok || !body.ok) throw new Error(body.error || "Realtime request failed");

      setPayload((previous) => ({ ...previous, realtime: body.realtime, error: undefined }));
      setStatus("live");
      setUpdated(new Date());

      // A sync finished since this page last pulled history, so pull it again.
      //
      // The first poll only records where things stood; without that guard a
      // freshly opened page would always refetch once for nothing, which is
      // the large payload this split was built to avoid.
      const seen = lastSyncSeen.current;
      const now = body.lastSyncAt ?? null;
      lastSyncSeen.current = now;
      if (seen !== undefined && now !== null && now !== seen) {
        void loadHistory(daysRef.current);
      }
    } catch (error) {
      // A realtime blip must not blank the historical view already on screen,
      // so loaded data is kept — but the reason is recorded. Swallowing it
      // produced a bare "last refresh failed" with nothing to act on.
      const message = error instanceof Error ? error.message : "Live data unavailable";
      setStatus("error");
      setPayload((previous) => ({ ...previous, error: previous.error ?? message }));
    }
  }, [loadHistory]);

  const refresh = useCallback(() => {
    void loadHistory(daysRef.current);
    void loadRealtime();
  }, [loadHistory, loadRealtime]);

  useEffect(() => {
    void loadHistory(days);
  }, [loadHistory, days]);

  useEffect(() => {
    void loadRealtime();
    // Polling a hidden tab wastes battery and API budget for numbers nobody is
    // reading, so the tick is skipped while backgrounded and fires once on return.
    const tick = () => {
      if (document.visibilityState === "visible") void loadRealtime();
    };
    const timer = window.setInterval(tick, REALTIME_POLL_MS);
    const onVisibility = () => {
      if (document.visibilityState === "visible") void loadRealtime();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [loadRealtime]);

  const ensureHistoryFrom = useCallback((date: string) => {
    if (!date) return;
    const wanted = Math.ceil((Date.now() - Date.parse(`${date}T00:00:00Z`)) / 86_400_000) + 7;
    if (!Number.isFinite(wanted)) return;
    setDays((current) => (wanted > current ? Math.min(MAX_DAYS, wanted) : current));
  }, []);

  return { payload, status, updated, refresh, ensureHistoryFrom, historyLoaded };
}
