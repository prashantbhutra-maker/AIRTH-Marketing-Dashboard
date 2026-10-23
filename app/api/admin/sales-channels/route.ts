/**
 * The sales-channel allowlist, read and edited.
 *
 * Which channels count as online revenue used to be a constant in the code, so
 * changing it meant a commit, a deploy, and a re-sync of every affected date.
 * It is a row in sales_channels now, and this is how it gets edited — because a
 * setting that can only be changed with SQL against production is not really a
 * setting.
 *
 * The listing includes channels that are *not* in the table yet, found by
 * grouping the stored orders. That is the part worth having: an unrecognised
 * channel used to be invisible, discovered only after it had distorted a month.
 * Now it appears here the day it first takes an order, with its order count and
 * revenue beside it, and the decision is one toggle.
 */

import { NextRequest, NextResponse } from "next/server";
import { requireSession, failure } from "@/lib/api/guard";
import { getSql } from "@/lib/db/client";
import { normaliseChannel } from "@/lib/metrics/sales-channel";

export const dynamic = "force-dynamic";

/** Window for the order counts shown beside each channel. */
const SUMMARY_DAYS = 365;

export async function GET() {
  const denied = await requireSession();
  if (denied) return denied;

  const sql = getSql();
  if (!sql) return NextResponse.json({ ok: true, channels: [] });

  try {
    const [listed, seen] = await Promise.all([
      sql`SELECT channel, label, included, note FROM sales_channels`,
      // Every channel the stored orders actually came from. Possible only
      // because excluded orders are stored now rather than dropped at ingest —
      // before, this query could not have found a channel that did not count.
      sql`
        SELECT channel,
               SUM(orders)::int    AS orders,
               SUM(revenue)::float AS revenue
        FROM commerce_daily
        WHERE source = 'shopify'
          AND channel <> ''
          AND date >= CURRENT_DATE - ${SUMMARY_DAYS}::integer
        GROUP BY channel
      `,
    ]);

    const byChannel = new Map<
      string,
      {
        channel: string; label: string; included: boolean; note: string;
        listed: boolean; orders: number; revenue: number;
      }
    >();

    for (const row of listed) {
      const channel = String(row.channel ?? "");
      byChannel.set(channel, {
        channel,
        label: String(row.label ?? "") || channel,
        included: row.included === true,
        note: String(row.note ?? ""),
        listed: true,
        orders: 0,
        revenue: 0,
      });
    }

    for (const row of seen) {
      const channel = String(row.channel ?? "");
      const entry = byChannel.get(channel) ?? {
        channel,
        label: channel,
        included: false,
        // Said plainly, because this is the case that matters. A channel
        // missing from the table is excluded, and a reader needs to know that
        // is a default rather than a decision anyone made.
        note: "Not in the list, so not counted. Nobody has decided about this one yet.",
        listed: false,
        orders: 0,
        revenue: 0,
      };
      entry.orders = Number(row.orders) || 0;
      entry.revenue = Number(row.revenue) || 0;
      byChannel.set(channel, entry);
    }

    const channels = [...byChannel.values()].sort(
      (a, b) =>
        // Undecided first: it is the only row that asks the reader for anything.
        Number(a.listed) - Number(b.listed) ||
        Number(b.included) - Number(a.included) ||
        b.revenue - a.revenue ||
        a.channel.localeCompare(b.channel),
    );

    return NextResponse.json(
      { ok: true, channels, summaryDays: SUMMARY_DAYS },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    return failure(error);
  }
}

export async function POST(request: NextRequest) {
  const denied = await requireSession();
  if (denied) return denied;

  const sql = getSql();
  if (!sql) {
    return NextResponse.json({ ok: false, error: "No database is configured." }, { status: 503 });
  }

  try {
    const body = (await request.json()) as { channel?: string; included?: boolean; label?: string };

    // Normalised before storing, because the stored orders carry the normalised
    // form and the two are compared by equality. A row saved as "Fastrr
    // Checkout" would match nothing and silently fail to count anything.
    const channel = normaliseChannel(body.channel);
    if (!channel) {
      return NextResponse.json({ ok: false, error: "A channel name is required." }, { status: 400 });
    }
    if (typeof body.included !== "boolean") {
      return NextResponse.json({ ok: false, error: "included must be true or false." }, { status: 400 });
    }

    const label = String(body.label ?? "").trim() || channel;

    await sql`
      INSERT INTO sales_channels (channel, label, included, note, updated_at)
      VALUES (${channel}, ${label}, ${body.included}, 'Set from the dashboard', now())
      ON CONFLICT (channel) DO UPDATE
        SET included = EXCLUDED.included,
            label = EXCLUDED.label,
            note = EXCLUDED.note,
            updated_at = now()
    `;

    // No re-sync and no cache to clear. Every screen filters against this table
    // when it is read, so the next page load already reflects the change — which
    // is the whole reason the channel is stored on the row.
    return NextResponse.json({ ok: true, channel, included: body.included, label });
  } catch (error) {
    return failure(error);
  }
}
