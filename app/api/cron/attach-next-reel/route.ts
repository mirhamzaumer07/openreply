import { NextRequest, NextResponse } from "next/server";
import { runTaskWithLock } from "@/lib/maintenance/scheduler";

/**
 * Binds "next reel" campaigns to a real post.
 *
 * Instagram sends no webhook when a new media is published, so we poll: for
 * every campaign awaiting the creator's next reel, find the earliest reel that
 * was posted after the campaign was created and attach the campaign to it.
 * Runs on a schedule (see vercel.json, or lib/maintenance/scheduler.ts under
 * Dokploy) — the campaign goes live within one interval of the reel posting.
 */
export async function GET(request: NextRequest) {
  const authHeader = request.headers.get("authorization");
  const cronSecret = process.env.CRON_SECRET || process.env.NEXTAUTH_SECRET;

  if (authHeader !== `Bearer ${cronSecret}`) {
    return NextResponse.json(
      { success: false, error: "Unauthorized" },
      { status: 401 }
    );
  }

  const outcome = await runTaskWithLock("attach-next-reel");
  if (!outcome.ran) {
    return NextResponse.json({ success: true, data: { skipped: true, reason: outcome.reason } });
  }
  if (!outcome.ok) {
    return NextResponse.json({ success: false, error: outcome.error }, { status: 500 });
  }
  return NextResponse.json({ success: true, data: outcome.data });
}
