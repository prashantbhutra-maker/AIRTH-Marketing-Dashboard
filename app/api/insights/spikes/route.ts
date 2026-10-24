/**
 * "Why did that day happen?"
 *
 * Finds days that genuinely stand out, then decomposes each one into the
 * factors that account for the movement — traffic versus conversion versus
 * basket size, which states moved, which campaigns moved — and attaches
 * coincident news as context.
 *
 * The baseline for each spike is a synthetic typical day for that weekday,
 * built from the median of recent same-weekday history. Comparing against
 * "yesterday" would mostly measure the weekly cycle.
 */

import { NextRequest, NextResponse } from "next/server";
import { requireSession, failure } from "@/lib/api/guard";
import { getDaily, getGeo, getCampaigns, getNews } from "@/lib/sources";
import { detectSpikes, explainSpike, type Spike } from "@/lib/insights/spikes";
import { summariseCampaigns } from "@/lib/metrics/campaigns";
import {
  aqiEffectByZone, aqiEvidenceForDates, strengthOf, type AqiEvidence,
} from "@/lib/insights/external-signals";
import { leadLagByZone, describeLead } from "@/lib/insights/aqi-lead-lag";
import { airQuality, checkoutFunnel, ordersByZone, zoneLeads } from "@/lib/sources/postgres";
import { AIR_ZONES } from "@/lib/metrics/air-zones";
import type { Day } from "@/lib/dashboard/types";

export const dynamic = "force-dynamic";

const median = (values: number[]): number => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

const weekdayOf = (isoDate: string): number => {
  const [y, m, d] = isoDate.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
};

/**
 * A typical day for this weekday, from the median of each metric.
 *
 * Median per metric rather than picking one past day: a single day carries its
 * own noise, and the point of the comparison is what normal looks like.
 */
function typicalDay(rows: Day[], spike: Spike): Day {
  const history = rows
    .filter((row) => row.date < spike.date && weekdayOf(row.date) === spike.weekday)
    .slice(-8);

  const pick = (get: (row: Day) => number) => median(history.map(get));

  return {
    date: history.at(-1)?.date ?? spike.date,
    revenue: pick((row) => Number(row.revenue) || 0),
    orders: pick((row) => Number(row.orders) || 0),
    sessions: pick((row) => Number(row.sessions) || 0),
    spend: pick((row) => Number(row.spend) || 0),
    meta: {
      spend: pick((row) => Number(row.meta?.spend) || 0),
      verifiedRevenue: pick((row) => Number(row.meta?.verifiedRevenue) || 0),
      verifiedOrders: pick((row) => Number(row.meta?.verifiedOrders) || 0),
    },
    google: {
      spend: pick((row) => Number(row.google?.spend) || 0),
      verifiedRevenue: pick((row) => Number(row.google?.verifiedRevenue) || 0),
      verifiedOrders: pick((row) => Number(row.google?.verifiedOrders) || 0),
    },
  };
}

export async function GET(request: NextRequest) {
  const denied = await requireSession();
  if (denied) return denied;

  try {
    const params = request.nextUrl.searchParams;
    const limit = Math.min(10, Math.max(1, Number(params.get("limit") || 3)));
    const threshold = Math.max(1, Number(params.get("threshold") || 2));

    /**
     * Phase timings, as Server-Timing, the same way /api/metrics/daily does it.
     *
     * This endpoint measures ~670ms p50 and, unusually, the same at every date
     * range — 740ms over seven days and 671ms over a year. Range-independence
     * says the cost is fixed work rather than work that scales with what was
     * asked for, and the suspect is the getDaily(400) below: it reads 400 days
     * on every request and the route never looks at start or end at all.
     *
     * Suspect, not conclusion. Attributing 430ms of server time by reading the
     * code produced a confident wrong answer twice on this dashboard already —
     * once claiming this endpoint took 1,383ms, which turned out to be a cold
     * function, and once blaming /api/metrics/daily for a payload nobody
     * requests. A number per phase does not have opinions.
     */
    const timings: string[] = [];
    const timed = async <T,>(name: string, work: () => Promise<T>): Promise<T> => {
      const began = performance.now();
      try {
        return await work();
      } finally {
        timings.push(`${name};dur=${Math.round(performance.now() - began)}`);
      }
    };
    const serverTiming = () => ({ "Server-Timing": timings.join(", ") });

    const daily = await timed("history", () => getDaily(400));
    const rows = [...daily.value].sort((a, b) => a.date.localeCompare(b.date));

    const spikes = detectSpikes(rows, { threshold }).slice(0, limit);
    if (spikes.length === 0) {
      // Timed too: this path still paid for the 400-day read, so it is the
      // cleanest measurement of that phase on its own.
      return NextResponse.json({
        ok: true,
        spikes: [],
        // Distinguishes "nothing unusual happened" from "not enough history to tell".
        reason: rows.length < 30 ? "not-enough-history" : "no-unusual-days",
        daysAnalysed: rows.length,
      }, { headers: serverTiming() });
    }

    // Detail data is fetched once across the whole span the spikes cover.
    const dates = spikes.map((spike) => spike.date).sort();
    const spanStart = dates[0];
    const spanEnd = dates.at(-1)!;

    const [geo, campaignRows, news, aqiEffects] = await timed("detail", () => Promise.all([
      getGeo(spanStart, spanEnd).catch(() => []),
      getCampaigns(spanStart, spanEnd).catch(() => []),
      getNews(60).catch(() => []),
      // Measured once for the request, not per spike: the relationship is
      // drawn from two years and does not change between rows.
      aqiEffectByZone().catch(() => new Map()),
    ]));

    // The funnel for the whole analysed window, fetched once. Per-spike reads
    // would be one round trip each for a table of a few thousand rows.
    const earliest = rows[0]?.date ?? "";
    const latest = rows.at(-1)?.date ?? "";
    const funnelByDate = new Map(
      earliest && latest
        ? (await timed("funnel", () => checkoutFunnel(earliest, latest).catch(() => ({ rows: [] })))).rows.map(
            (row) => [row.date, row] as const,
          )
        : [],
    );

    // Each zone's characteristic lag between bad air and orders, measured over
    // everything stored rather than over the window being shown — a lead is a
    // property of the zone, not of the days currently on screen.
    //
    // Which is exactly why it is read and not measured here. The measurement
    // loads every air reading and every zone-day of orders and runs four tests
    // per zone; it used to do that in front of this page for every reader, to
    // arrive at the same answer each time. It now runs once a day in the sync.
    //
    // The fallback stays for a database whose sync has not run since the table
    // arrived. It is the old slow path, and it is better than telling the
    // reader no zone leads when the truth is that nobody has looked yet.
    // Timed separately because of what it can hide: zoneLeads() is a cheap
    // read of a stored table, but when that table is empty it falls through to
    // loading every air reading and every zone-day of orders since 2000. If
    // that fallback is firing in production, this phase says so instead of the
    // total quietly absorbing it.
    const leads = earliest && latest
      ? await timed("zone-leads", async () => {
          const stored = await zoneLeads().catch(() => new Map());
          if (stored.size) return stored;
          const [air, zoneOrders] = await Promise.all([
            airQuality("2000-01-01", latest).catch(() => ({ rows: [] })),
            ordersByZone("2000-01-01", latest, AIR_ZONES.map((z) => ({ zone: z.zone, cities: z.cities }))).catch(() => []),
          ]);
          return leadLagByZone(
            zoneOrders.map((row) => ({ date: row.date, zone: row.zone, orders: row.orders })),
            air.rows
              .filter((row) => row.pm25Mean !== null)
              .map((row) => ({ date: row.date, zone: row.zone, pm25: row.pm25Mean as number })),
          );
        }).catch(() => new Map())
      : new Map();

    // Air quality is attached only where a zone's own history shows orders
    // responding to it. Everywhere else an unusual reading is just weather,
    // and putting it beside a good day would invite a conclusion the data
    // does not support.
    // One query for every spike date, not one per date. The baselines are
    // seasonal medians over two full tables and depend only on the calendar
    // month, so asking three times recomputed the same answer twice.
    const aqiEvidence = await timed("aqi-evidence", () =>
      aqiEvidenceForDates(spikes.map((spike) => spike.date), aqiEffects).catch(() => null),
    );
    /*
     * Told apart on purpose.
     *
     * null means the evidence could not be computed; an empty map means it was
     * computed and no zone qualified. Collapsing the two made a failed query
     * look like a clean week of air, so a spike would be explained without its
     * strongest available factor and nothing would say why.
     */
    const aqiUnavailable = aqiEvidence === null;
    const aqiByDate = aqiEvidence ?? new Map<string, AqiEvidence[]>();

    const byDate = new Map(rows.map((row) => [row.date, row]));

    const explanations = spikes.map((spike) => {
      const day = byDate.get(spike.date)!;
      const baseline = typicalDay(rows, spike);

      const evidence = aqiByDate.get(spike.date) ?? [];
      const explained = explainSpike(spike, {
        day,
        baseline,
        geoOnDay: geo.filter((row) => row.date === spike.date),
        geoOnBaseline: geo.filter((row) => row.date === baseline.date),
        campaignsOnDay: summariseCampaigns(campaignRows.filter((row) => row.date === spike.date)),
        campaignsOnBaseline: summariseCampaigns(
          campaignRows.filter((row) => row.date === baseline.date),
        ),
        news,
        funnelOnDay: funnelByDate.get(spike.date),
        funnelOnBaseline: funnelByDate.get(baseline.date),
      });

      return {
        ...explained,
        factors: [
          ...explained.factors,
          ...evidence.slice(0, 3).map((item) => ({
            kind: "air-quality" as const,
            label: `Air in ${item.zone} was ${item.versusNormal.toFixed(1)}× worse than usual`,
            detail:
              `Pollution averaged ${Math.round(item.pm25)} µg/m³${item.category ? ` — officially ${item.category.toLowerCase()}` : ""}, ` +
              `against about ${Math.round(item.pm25 / item.versusNormal)} on a normal day this time of year. ` +
              `Looking back over ${item.effect?.observations ?? 0} days here, when the air is worse than usual ` +
              `${item.effect ? `orders are above average ${item.effect.gapPoints.toFixed(0)} times in every 100 more often` : "orders are no higher"} ` +
              `than when it is clean — ${strengthOf(item.effect)}. ` +
              "This is shown because it happened on the same day and because this area does respond to air quality. " +
              "It is not proof that the air caused the sales.",
            contribution: null,
            share: null,
            actionable: false,
          })),
          // A measured lead is the only forward-looking line on the card: the
          // air is already known for today, the orders are not. Attached only
          // for zones whose own history clears the corrected bar.
          ...evidence
            .map((item) => leads.get(item.zone))
            .filter((lead): lead is NonNullable<typeof lead> => Boolean(lead))
            .slice(0, 2)
            .map((lead) => ({
              kind: "air-quality" as const,
              label: lead.lag === 0
                ? `In ${lead.zone}, bad air shows up in orders the same day`
                : `In ${lead.zone}, orders tend to rise about ${lead.lag} day${lead.lag === 1 ? "" : "s"} after the air turns bad`,
              detail:
                `${describeLead(lead)} ` +
                `We tested a same-day response and one-, two- and three-day delays, and set a deliberately ` +
                `high bar so that testing several does not throw up a result by luck. This cleared it. ` +
                (lead.lag > 0
                  ? `So today's air reading for this area is worth watching: if orders follow, they should ` +
                    `arrive in about ${lead.lag} day${lead.lag === 1 ? "" : "s"} — which is time enough to put budget behind it.`
                  : `There is no early warning here — if it happens, it happens the same day.`),
              contribution: null,
              share: null,
              actionable: lead.lag > 0,
            })),
        ],
      };
    });

    return NextResponse.json(
      {
        ok: true, spikes: explanations, daysAnalysed: rows.length,
        // Present only when it is true, so a reader of this response cannot
        // mistake "no bad-air days" for "the air-quality join failed".
        ...(aqiUnavailable ? { aqiUnavailable: true } : {}),
      },
      {
        headers: {
          "Cache-Control": "private, max-age=120, stale-while-revalidate=600",
          ...serverTiming(),
        },
      },
    );
  } catch (error) {
    return failure(error);
  }
}
