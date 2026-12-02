import { NextRequest, NextResponse } from "next/server";
import { runTaskWithLock } from "@/lib/maintenance/scheduler";

export async function GET(request: NextRequest) {
  const authHeader = request.headers.get("authorization");
  const cronSecret = process.env.CRON_SECRET || process.env.NEXTAUTH_SECRET;

  if (authHeader !== `Bearer ${cronSecret}`) {
    return NextResponse.json(
      { success: false, error: "Unauthorized" },
      { status: 401 }
    );
  }

  // Routed through the same Redis-locked execution path the in-process
  // scheduler uses (lib/maintenance/scheduler.ts) — if both this HTTP route
  // and the scheduler are ever accidentally active together, they can no
  // longer run this task concurrently; whichever got there first wins the
  // lock and the other reports "skipped: locked" rather than double-running.
  const outcome = await runTaskWithLock("refresh-tokens");
  if (!outcome.ran) {
    return NextResponse.json({ success: true, data: { skipped: true, reason: outcome.reason } });
  }
  if (!outcome.ok) {
    return NextResponse.json({ success: false, error: outcome.error }, { status: 500 });
  }
  return NextResponse.json({ success: true, data: outcome.data });
}
