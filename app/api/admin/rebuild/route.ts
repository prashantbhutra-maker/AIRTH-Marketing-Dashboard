/**
 * Start, inspect and steer the historical rebuild.
 *
 * The rebuild itself runs at /api/admin/rebuild/tick. This route only manages
 * the plan: it creates the job, reports progress, and pauses, resumes,
 * cancels or reopens it. Separating the two is what lets the worker accept the
 * cron bearer while the plan stays behind a session — the platform may advance
 * a rebuild, but only a person can decide to start one.
 *
 * Nothing here touches Shopify.
 */

import { NextRequest, NextResponse } from "next/server";
import { requireSession, failure } from "@/lib/api/guard";
import {
  startRebuild, rebuildProgress, setJobStatus, retryFailedMonths, monthsBetween,
} from "@/lib/sync/rebuild";
import { isConnector, CONNECTOR_NAMES } from "@/lib/sync/registry";

export const dynamic = "force-dynamic";

/** 'YYYY-MM', and a year this project could plausibly hold data for. */
const MONTH = /^20\d{2}-(0[1-9]|1[0-2])$/;

/** The first month Shopify holds, so a job cannot be planned before the data. */
const HISTORY_START = "2023-11";

export async function GET() {
  const denied = await requireSession();
  if (denied) return denied;
  try {
    return NextResponse.json(
      { ok: true, ...(await rebuildProgress()) },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    return failure(error);
  }
}

export async function POST(request: NextRequest) {
  const denied = await requireSession();
  if (denied) return denied;

  try {
    const body = (await request.json()) as {
      action?: string;
      from?: string;
      to?: string;
      connector?: string;
      verify?: boolean;
      note?: string;
      jobId?: string;
    };
    const action = String(body.action ?? "start");

    if (action === "pause" || action === "resume" || action === "cancel") {
      const jobId = String(body.jobId ?? "");
      if (!jobId) return NextResponse.json({ ok: false, error: "jobId is required." }, { status: 400 });
      const status = action === "pause" ? "paused" : action === "resume" ? "queued" : "cancelled";
      const changed = await setJobStatus(jobId, status);
      return NextResponse.json({
        ok: changed, action, jobId, status,
        ...(changed ? {} : { error: "That job is already finished or cancelled." }),
      }, { status: changed ? 200 : 409 });
    }

    if (action === "retry-failed") {
      const jobId = String(body.jobId ?? "");
      if (!jobId) return NextResponse.json({ ok: false, error: "jobId is required." }, { status: 400 });
      const reopened = await retryFailedMonths(jobId);
      return NextResponse.json({ ok: true, action, jobId, reopened });
    }

    if (action !== "start") {
      return NextResponse.json(
        { ok: false, error: "action must be start, pause, resume, cancel or retry-failed." },
        { status: 400 },
      );
    }

    const from = String(body.from ?? "");
    const to = String(body.to ?? "");
    if (!MONTH.test(from) || !MONTH.test(to)) {
      return NextResponse.json({ ok: false, error: "from and to must be YYYY-MM months." }, { status: 400 });
    }
    if (from > to) {
      return NextResponse.json({ ok: false, error: "from must not be after to." }, { status: 400 });
    }
    if (from < HISTORY_START) {
      return NextResponse.json(
        {
          ok: false,
          error:
            `Shopify's history begins ${HISTORY_START}. Months before it hold nothing to fetch, ` +
            `and a job containing them would report failures that are not faults.`,
        },
        { status: 400 },
      );
    }
    const connector = String(body.connector ?? "commerce");
    if (!isConnector(connector)) {
      return NextResponse.json(
        { ok: false, error: `Unknown connector. Expected one of: ${CONNECTOR_NAMES.join(", ")}.` },
        { status: 400 },
      );
    }

    const result = await startRebuild({
      from, to, connector,
      verify: body.verify !== false,
      note: String(body.note ?? "").slice(0, 500),
    });

    // 409 rather than silently adopting the running job: a second operator
    // pressing start expects either a new job or an explanation, and being
    // handed somebody else's job as though it were theirs is neither.
    if (result.alreadyRunning) {
      return NextResponse.json(
        {
          ok: false,
          error:
            `A rebuild is already ${result.job.status} (${result.job.fromMonth} to ${result.job.toMonth}). ` +
            `Pause or cancel it before starting another.`,
          job: result.job,
        },
        { status: 409 },
      );
    }

    return NextResponse.json({
      ok: true,
      job: result.job,
      months: result.months,
      planned: monthsBetween(from, to),
      // Said here because it is the thing an operator most needs to know and
      // the least obvious: creating the job does not run it.
      next: "POST /api/admin/rebuild/tick to run it, or leave it for the cron.",
    });
  } catch (error) {
    return failure(error);
  }
}
