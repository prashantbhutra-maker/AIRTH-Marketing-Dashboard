/**
 * Connector health.
 *
 * Reports whether each data source is connected. Deliberately nothing else:
 * no key names, no partial previews, no validation messages, no sync errors,
 * no table or job names.
 *
 * The screen used to show all of that, which was useful for fixing a connector
 * and wrong for a page any signed-in person can open — and hiding a panel would
 * not have helped, because the response reaches the browser whether or not a
 * component renders it. Anything omitted here cannot be read out of the network
 * tab, which is the only version of "hidden" that means anything.
 */

import { NextResponse } from "next/server";
import { requireSession, failure } from "@/lib/api/guard";
import { connectorHealth } from "@/lib/config/credentials";
import { lastDeliveryByPlatform, scheduleHealth } from "@/lib/db/client";
import { salesChannels } from "@/lib/sources/postgres";
import { placement } from "@/lib/db/placement";
import { canonicalChannel } from "@/lib/metrics/sales-channel";

export const dynamic = "force-dynamic";

export async function GET() {
  const denied = await requireSession();
  if (denied) return denied;

  try {
    // A source is only reporting if its data is arriving. Configuration alone
    // said Shiprocket was Connected for the three weeks it was rejecting every
    // login, which is worse than saying nothing.
    const STALE_HOURS = 36;
    const [deliveryRows, channels, where, schedule] = await Promise.all([
      lastDeliveryByPlatform(),
      // Sent so the screen can state which channels count from the list the
      // queries actually filter on, rather than from a copy in the component.
      // A channel name is not a secret; it is the one thing on this screen a
      // reader needs in order to trust the revenue figure.
      salesChannels(),
      // Region names and a round-trip time. Not credentials: the connection
      // string stays on the server and only its region label is read.
      placement().catch(() => null),
      // The schedule's own record. Delivery ages above are kept fresh by the
      // dashboard's page-view refresh even when the scheduled run is failing,
      // which is how a dead schedule read as healthy for fifteen days.
      // Timestamps and a status word only — no error text.
      scheduleHealth().catch(() => null),
    ]);
    const delivery = new Map(deliveryRows.map((row) => [row.platform, row]));

    const connectors = connectorHealth().map((item) => {
      const seen = delivery.get(item.platform);
      const ageHours = seen?.ageHours ?? null;
      return {
        ...item,
        // Whether this source's delivery is measured at all. Fastrr is not:
        // it is webhook-driven, so silence means no checkouts, which on a quiet
        // evening is the truth. Reporting that as "never delivered" would turn
        // an ordinary night into an alarm.
        tracked: delivery.has(item.platform),
        ageHours,
        // Configured, credentials well-formed, and nothing arriving anyway.
        silent: item.connected && ageHours !== null && ageHours > STALE_HOURS,
      };
    });

    return NextResponse.json(
      {
        ok: true,
        connectors,
        // De-duplicated by the approved channel each spelling maps to, not by
        // the editable label: eight stored spellings are three channels, and
        // the screen is telling a person what counts, not what is indexed.
        // (Labels differ in case between a seeded database and an older one,
        // so de-duplicating by label showed the same channel twice.)
        countedChannels: [
          ...new Set(
            channels.filter((row) => row.included).map((row) => canonicalChannel(row.channel) ?? row.label),
          ),
        ],
        placement: where,
        schedule,
      },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    return failure(error);
  }
}
