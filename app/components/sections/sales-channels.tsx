/**
 * Which sales channels count as revenue, and a switch for each.
 *
 * This decision used to be a constant in the code. Getting it wrong twice cost
 * eight commits and four requests to re-run a backfill, because changing it
 * meant a deploy *and* a re-ingest of every affected date — and until the
 * re-ingest finished, two screens were wrong in the same direction and so
 * agreed with each other.
 *
 * The channel is stored on the row now and the filtering happens on read, so
 * flipping a switch here changes every screen on the next page load. Nothing to
 * re-sync, nothing to deploy.
 *
 * The part worth having is the bottom of the list: channels the orders came
 * from that nobody has decided about. An unrecognised channel used to be
 * invisible until it had distorted a month. It appears here the day it takes
 * its first order.
 */

"use client";

import { useCallback, useEffect, useState } from "react";
import { Panel } from "../ui";

type Channel = {
  channel: string;
  label: string;
  included: boolean;
  note: string;
  /** Whether a decision has been recorded, as opposed to defaulting to excluded. */
  listed: boolean;
  orders: number;
  revenue: number;
};

const money = (value: number) => {
  if (value >= 10_000_000) return `₹${(value / 10_000_000).toFixed(2)}Cr`;
  if (value >= 100_000) return `₹${(value / 100_000).toFixed(2)}L`;
  if (value >= 1_000) return `₹${(value / 1_000).toFixed(1)}K`;
  return `₹${Math.round(value).toLocaleString("en-IN")}`;
};

export function SalesChannels() {
  const [channels, setChannels] = useState<Channel[] | null>(null);
  const [days, setDays] = useState(365);
  const [saving, setSaving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Bumped to re-fetch after a save, so what is on screen is what the database
  // holds rather than what was intended.
  const [generation, setGeneration] = useState(0);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/admin/sales-channels", { cache: "no-store" })
      .then((response) => response.json())
      .then((body) => {
        if (cancelled) return;
        if (!body.ok) throw new Error(body.error ?? "The channel list could not be read.");
        setChannels(body.channels as Channel[]);
        setDays(Number(body.summaryDays) || 365);
        setError(null);
      })
      .catch((problem: unknown) => {
        if (cancelled) return;
        setError(problem instanceof Error ? problem.message : "Could not load the channel list.");
        setChannels([]);
      });
    return () => { cancelled = true; };
  }, [generation]);

  const toggle = useCallback(async (item: Channel) => {
    setSaving(item.channel);
    // Updated locally first so the switch responds, and reloaded after so what
    // is on screen is what the database holds rather than what was intended.
    setChannels((prev) =>
      (prev ?? []).map((row) =>
        row.channel === item.channel ? { ...row, included: !row.included, listed: true } : row,
      ),
    );
    try {
      const response = await fetch("/api/admin/sales-channels", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          channel: item.channel,
          included: !item.included,
          label: item.label,
        }),
      });
      const body = await response.json();
      if (!response.ok || !body.ok) throw new Error(body.error ?? String(response.status));
      setError(null);
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : "Could not save that change.");
    } finally {
      setSaving(null);
      setGeneration((value) => value + 1);
    }
  }, []);

  const undecided = (channels ?? []).filter((item) => !item.listed);
  const decided = (channels ?? []).filter((item) => item.listed);

  return <div className="page-stack">
    <Panel
      title="What counts as revenue"
      subtitle="Turn a sales channel on or off. Every screen follows on the next page load — no re-sync, no deploy."
    >
      {channels === null && <p className="footnote">Loading…</p>}
      {error && <p className="footnote"><strong>{error}</strong></p>}

      {undecided.length > 0 && <>
        <p className="footnote">
          <strong>These took orders and are not counted.</strong> They are not in the list, so they
          are excluded by default — which is the safe direction, but it is a default and not a
          decision. Each one is a channel somebody set up in Shopify. Turn on the ones that are
          genuine online sales.
        </p>
        <div className="health-list">
          {undecided.map((item) => <div key={item.channel}>
            <i className="warn" />
            <span>
              <strong>{item.label}</strong>
              <small>
                {item.orders.toLocaleString("en-IN")} order{item.orders === 1 ? "" : "s"},
                {" "}{money(item.revenue)} in the last {days} days — not counted
              </small>
            </span>
            <button
              className="ghost-button"
              disabled={saving === item.channel}
              onClick={() => void toggle(item)}
            >
              {saving === item.channel ? "Saving…" : "Count it"}
            </button>
          </div>)}
        </div>
      </>}

      <div className="health-list">
        {decided.map((item) => <div key={item.channel}>
          <i className={item.included ? "ok" : undefined} />
          <span>
            <strong>{item.label}</strong>
            <small>
              {item.channel}
              {item.orders > 0
                ? ` — ${item.orders.toLocaleString("en-IN")} order${item.orders === 1 ? "" : "s"}, ${money(item.revenue)} in the last ${days} days`
                : " — no orders in this window"}
            </small>
          </span>
          <button
            className="ghost-button"
            disabled={saving === item.channel}
            onClick={() => void toggle(item)}
          >
            {saving === item.channel ? "Saving…" : item.included ? "Stop counting" : "Count it"}
          </button>
        </div>)}
      </div>

      {channels !== null && channels.length === 0 && !error && <p className="footnote">
        No channels recorded yet. The list fills in after the next sync, which stores each order
        under the channel it came from.
      </p>}
    </Panel>

    <Panel title="What this changes" subtitle="And what it deliberately does not">
      <div className="health-list">
        <div>
          <i className="ok" />
          <span>
            <strong>Every screen, on the next page load</strong>
            <small>Overview, Orders and Geography, spikes, the outlook, year-on-year, sessions and
              channels — all of them filter on this list when they are read</small>
          </span>
          <b>Immediately</b>
        </div>
        <div>
          <i className="ok" />
          <span>
            <strong>No re-sync</strong>
            <small>Every order is already stored under the channel it came from, including the ones
              that do not count. Turning one on does not fetch anything</small>
          </span>
          <b>Nothing to run</b>
        </div>
        <div>
          <i className="warn" />
          <span>
            <strong>Ad attribution follows after the next sync</strong>
            <small>Verified revenue per platform is a stored daily figure rather than a filter over
              stored orders, so it is recalculated by the nightly job</small>
          </span>
          <b>Within a day</b>
        </div>
      </div>
      <p className="footnote">
        Totals here sit below Shopify&rsquo;s all-channel figure by design. Point of sale,
        marketplaces, the support inbox and the internal admin tool that writes offline sales in are
        real revenue — they are simply not online revenue, and counting them would distort average
        order value, conversion rate and ROAS, which are the numbers this dashboard exists to get
        right.
      </p>
    </Panel>
  </div>;
}
