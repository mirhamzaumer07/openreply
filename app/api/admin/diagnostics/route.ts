import { NextResponse } from "next/server";
import { getCurrentWorkspaceId } from "@/lib/auth";
import { prisma } from "@/lib/db/client";
import { getDMQueue } from "@/lib/queue/client";
import { getWorkerAlerts, getWorkerHealth } from "@/lib/ops/worker-health";
import { listAuthorizedAccountsHealth } from "@/lib/external-api/account-health";

export const runtime = "nodejs";

// Section E5 — beyond this, an ACTIVATING row has outlived the activation
// worker's own full retry ladder ([60s,120s,300s,600s,900s,1800s], 6
// attempts, ~63 minutes end to end — see lib/queue/integration-worker.ts)
// with no terminal ACTIVE/FAILED resolution. That can only mean the worker
// itself isn't processing the job, not an ordinary in-progress retry.
const STUCK_ACTIVATING_THRESHOLD_MS = 90 * 60 * 1000;

export async function GET() {
  const workspaceId = await getCurrentWorkspaceId();
  if (!workspaceId) {
    return NextResponse.json(
      { success: false, error: "Unauthorized" },
      { status: 401 }
    );
  }

  // Section E5 (monitoring follow-up) — every account in this workspace, for the admin's own eyes
  // (unlike the external API's listAuthorizedAccountsHealth call, which is scoped to only the
  // accounts a given external caller is allowed to see).
  const workspaceAccountIds = (
    await prisma.instagramAccount.findMany({ where: { workspaceId }, select: { id: true } })
  ).map((a) => a.id);

  const [
    queueCounts,
    workerHealth,
    workerAlerts,
    webhookFailures,
    dmFailures,
    tokenRefreshFailures,
    operationalEvents,
    integrationFailures,
    stuckActivating,
    activatingCount,
    accountsHealth,
  ] = await Promise.all([
    getDMQueue().getJobCounts("waiting", "active", "delayed", "failed"),
    getWorkerHealth(),
    getWorkerAlerts(10),
    prisma.webhookEvent.findMany({
      where: { workspaceId, status: "FAILED" },
      orderBy: { createdAt: "desc" },
      take: 10,
      select: {
        id: true,
        object: true,
        errorMessage: true,
        createdAt: true,
        processedAt: true,
      },
    }),
    prisma.dmLog.findMany({
      where: {
        workspaceId,
        status: {
          in: [
            "FAILED",
            "SKIPPED_RATE_LIMIT",
            "SKIPPED_PLAN_LIMIT",
            "SKIPPED_NO_MATCH",
          ],
        },
      },
      orderBy: { updatedAt: "desc" },
      take: 10,
      select: {
        id: true,
        status: true,
        commentId: true,
        commentText: true,
        errorMessage: true,
        updatedAt: true,
        automation: { select: { name: true } },
      },
    }),
    prisma.operationalEvent.findMany({
      where: { workspaceId, source: "TOKEN_REFRESH", level: "ERROR" },
      orderBy: { createdAt: "desc" },
      take: 10,
      select: {
        id: true,
        message: true,
        createdAt: true,
        payload: true,
      },
    }),
    prisma.operationalEvent.findMany({
      where: {
        OR: [{ workspaceId }, { workspaceId: null }],
      },
      orderBy: { createdAt: "desc" },
      take: 20,
      select: {
        id: true,
        source: true,
        level: true,
        message: true,
        createdAt: true,
        resolvedAt: true,
      },
    }),
    // Section E5 — Content-Portal-originated automations only (integrationSource
    // CONTENT_PORTAL); a manually-created campaign has no externalRef/caller to
    // report a failure back to, so it is deliberately excluded from this section.
    prisma.automation.findMany({
      where: {
        workspaceId,
        integrationSource: "CONTENT_PORTAL",
        integrationStatus: "FAILED",
      },
      orderBy: { lastActivationAttemptAt: "desc" },
      take: 10,
      select: {
        id: true,
        externalRef: true,
        postId: true,
        name: true,
        activationError: true,
        activationAttempts: true,
        lastActivationAttemptAt: true,
      },
    }),
    prisma.automation.findMany({
      where: {
        workspaceId,
        integrationSource: "CONTENT_PORTAL",
        integrationStatus: "ACTIVATING",
        lastActivationAttemptAt: { lt: new Date(Date.now() - STUCK_ACTIVATING_THRESHOLD_MS) },
      },
      orderBy: { lastActivationAttemptAt: "asc" },
      take: 10,
      select: {
        id: true,
        externalRef: true,
        postId: true,
        name: true,
        activationAttempts: true,
        lastActivationAttemptAt: true,
      },
    }),
    prisma.automation.count({
      where: { workspaceId, integrationSource: "CONTENT_PORTAL", integrationStatus: "ACTIVATING" },
    }),
    listAuthorizedAccountsHealth(workspaceId, workspaceAccountIds),
  ]);

  return NextResponse.json({
    success: true,
    data: {
      queueCounts,
      workerHealth,
      workerAlerts,
      webhookFailures,
      dmFailures,
      tokenRefreshFailures,
      operationalEvents,
      // Section E5 — Content Portal's own diagnostics client (lib/openreply/client.ts)
      // reads this to distinguish "activation genuinely failed" / "stuck past the
      // worker's full retry ladder" from an ordinary in-progress retry.
      automationIntegrationHealth: {
        activatingCount,
        stuckActivatingThresholdMinutes: STUCK_ACTIVATING_THRESHOLD_MS / 60_000,
        recentFailures: integrationFailures,
        stuckActivating,
      },
      // Section E5 (monitoring follow-up) — Instagram account connection/token/webhook state plus
      // real DM-delivery evidence per account, and workspace-level webhook-processing health. The
      // same data Content Portal's external API exposes (app/api/external/v1/accounts), shown here
      // too so ops doesn't need direct database access to see it.
      accountsHealth: accountsHealth.accounts,
      webhookHealth: accountsHealth.webhookHealth,
    },
  });
}
