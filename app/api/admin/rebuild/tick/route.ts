/**
 * The worker. Runs one slice of the historical rebuild and asks for the next.
 *
 * Three callers reach this, and they are interchangeable on purpose:
 *
 *   the dashboard   a session cookie, while somebody is watching
 *   the chain       this application's own continuation, bearer CRON_SECRET
 *   the cron        the scheduled recovery path, same bearer
 *
 * The slice runs to completion before the response is sent. Putting the work
 * in `after()` would have made every path best-effort, which is precisely the
 * thing not to do with the only part that writes.
 *
 * The CONTINUATION is in `after()`, where best-effort is acceptable: if it
 * never fires, the next cron advances the job instead. So the chain decides
 * how FAST an unattended rebuild finishes, never WHETHER it does.
 */

import { NextRequest, NextResponse, after } from "next/server";
import { requireSessionOrCron, failure } from "@/lib/api/guard";
import { runRebuildSlice, DEFAULT_BUDGET_MS } from "@/lib/sync/rebuild-worker";
import { continueRebuild } from "@/lib/api/self-call";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Left for the response and the continuation.
 *
 * The slice stops starting months at DEFAULT_BUDGET_MS, but the month already
 * running may overrun it — so the gap between that budget and the function's
 * 60-second limit is the only thing standing between a slow month and an
 * invocation killed before it could record what it did.
 */
const RESERVE_MS = 60_000 - DEFAULT_BUDGET_MS;

export async function POST(request: NextRequest) {
  const denied = await requireSessionOrCron(request);
  if (denied) return denied;

  try {
    const chained = request.headers.get("x-rebuild-continuation") === "1";
    const slice = await runRebuildSlice();

    // Only when there is more to do. Chaining on an empty queue would have
    // every finished job spawn one pointless invocation, and a bug in the
    // "finished" test would spawn them forever.
    let continuation: Awaited<ReturnType<typeof continueRebuild>> | { attempted: false; why: string } =
      { attempted: false, why: "nothing remains to do" };

    // Only after a budget stop, which is the one case where calling again
    // immediately does something. `nothing-ready` means a month is serving a
    // backoff or another worker holds it, and chaining on that would spin one
    // invocation after another against work that is waiting on purpose.
    if (slice.remaining > 0 && slice.stopped === "budget") {
      // Registered, not awaited: the response goes first, and the next
      // invocation does not need this one to wait for it.
      after(async () => {
        const outcome = await continueRebuild({ requestOrigin: request.nextUrl.origin });
        if (!outcome.attempted) {
          console.warn(`[rebuild] no continuation: ${outcome.why}. The cron will pick the job up.`);
        }
      });
      continuation = { attempted: true, ok: true, why: "requested after the response" };
    } else if (slice.remaining > 0) {
      continuation = {
        attempted: false,
        why: `${slice.remaining} month(s) remain but none is ready (${slice.stopped}); ` +
          `the cron will pick them up`,
      };
    }

    return NextResponse.json(
      {
        ok: true,
        chained,
        ...slice,
        continuation,
        reserveMs: RESERVE_MS,
        // Stated in the response because it is the fact most likely to be
        // misread: a successful tick is not a finished rebuild.
        note: slice.remaining > 0
          ? `${slice.remaining} month(s) still to do. A continuation was requested; the cron ` +
            `will advance the job in any case.`
          : "No months remain claimable.",
      },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    return failure(error);
  }
}
