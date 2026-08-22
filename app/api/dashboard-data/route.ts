import { NextResponse } from "next/server";
import { isAuthenticated } from "@/lib/auth";
import { fetchAIRTHDashboardData } from "@/lib/connectors/airth-apps-script";

export const dynamic = "force-dynamic";

export async function GET() {
  if (!(await isAuthenticated())) {
    return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }

  try {
    return NextResponse.json(await fetchAIRTHDashboardData(180));
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not refresh dashboard data.";
    return NextResponse.json({ ok: false, error: message }, { status: 502 });
  }
}
