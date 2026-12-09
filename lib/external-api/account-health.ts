import { prisma } from "@/lib/db/client";
import { getWorkerHealth } from "@/lib/ops/worker-health";
import { getDMQueue } from "@/lib/queue/client";

export type ConnectionState = "HEALTHY" | "DEGRADED" | "DISCONNECTED";
export type TokenHealth = "OK" | "EXPIRING_SOON" | "EXPIRED" | "UNKNOWN";
export type DeliveryHealthStatus = "HEALTHY" | "DEGRADED" | "NO_EVIDENCE";
export type WebhookHealthStatus = "HEALTHY" | "DEGRADED";

export interface DeliveryHealthSummary {
  status: DeliveryHealthStatus;
  recentSuccessCount: number;
  recentFailureCount: number;
  lastSuccessfulDeliveryAt: string | null;
}

export interface WebhookHealthSummary {
  status: WebhookHealthStatus;
  recentFailureCount: number;
  lastProcessedAt: string | null;
}

export interface AccountHealthSummary {
  instagramAccountId: string;
  username: string;
  connectionState: ConnectionState;
  webhookSubscribed: boolean;
  tokenHealth: TokenHealth;
  tokenExpiresAt: string | null;
  workerHealthy: boolean;
  queueHealthy: boolean;
  // Section E5 (monitoring follow-up) — delivery evidence, not just connection/config state. An
  // automation can report isActive/ACTIVE while its underlying account has never actually
  // delivered a DM, or has only failed recently — this is the data that distinguishes those cases.
  deliveryHealth: DeliveryHealthSummary;
}

const TOKEN_EXPIRING_SOON_DAYS = 10;
// Section E5 (monitoring follow-up) — lookback window for "recent" delivery/webhook evidence.
// Long enough that a quiet-but-healthy account (few comments in a given day) isn't flagged, short
// enough that a real break surfaces same-day, not a week later.
const RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;
const DELIVERY_FAILURE_ALERT_THRESHOLD = 3;
const WEBHOOK_FAILURE_ALERT_THRESHOLD = 3;

export function computeTokenHealth(tokenExpiresAt: Date | null): TokenHealth {
  if (!tokenExpiresAt) return "UNKNOWN";
  const msRemaining = tokenExpiresAt.getTime() - Date.now();
  if (msRemaining <= 0) return "EXPIRED";
  if (msRemaining <= TOKEN_EXPIRING_SOON_DAYS * 24 * 60 * 60 * 1000) {
    return "EXPIRING_SOON";
  }
  return "OK";
}

/** Shared by listAuthorizedAccountsHealth (below) and getAutomationStatus (automation-service.ts)
 * so the two never compute connection state differently for the same account. */
export function computeConnectionState(tokenExpiresAt: Date | null, webhookSubscribed: boolean): ConnectionState {
  const tokenHealth = computeTokenHealth(tokenExpiresAt);
  return tokenHealth === "EXPIRED"
    ? "DISCONNECTED"
    : !webhookSubscribed || tokenHealth === "EXPIRING_SOON"
      ? "DEGRADED"
      : "HEALTHY";
}

function summarizeDeliveryHealth(recentSuccessCount: number, recentFailureCount: number, lastSuccessfulDeliveryAt: Date | null): DeliveryHealthSummary {
  const status: DeliveryHealthStatus =
    recentFailureCount >= DELIVERY_FAILURE_ALERT_THRESHOLD && recentSuccessCount === 0
      ? "DEGRADED"
      : recentSuccessCount === 0 && recentFailureCount === 0
        ? "NO_EVIDENCE"
        : "HEALTHY";

  return {
    status,
    recentSuccessCount,
    recentFailureCount,
    lastSuccessfulDeliveryAt: lastSuccessfulDeliveryAt?.toISOString() ?? null,
  };
}

/**
 * Section E5 (monitoring follow-up) — real DM-delivery evidence for one Instagram account,
 * aggregated across every automation under it (DmLog.instagramAccountId, not automation-scoped,
 * since the question here is "is this account's delivery pipeline working," not one specific
 * automation — see getAutomationDeliveryHealth below for the per-automation version). NO_EVIDENCE
 * (not DEGRADED) when nothing has been attempted recently — that's a quiet account, not a broken
 * one; only actual recent failures mark it DEGRADED.
 */
export async function getAccountDeliveryHealth(instagramAccountId: string): Promise<DeliveryHealthSummary> {
  const since = new Date(Date.now() - RECENT_WINDOW_MS);
  const [recentSuccessCount, recentFailureCount, lastSuccess] = await Promise.all([
    prisma.dmLog.count({ where: { instagramAccountId, status: "SENT", dmSentAt: { gte: since } } }),
    prisma.dmLog.count({ where: { instagramAccountId, status: "FAILED", updatedAt: { gte: since } } }),
    prisma.dmLog.findFirst({
      where: { instagramAccountId, status: "SENT" },
      orderBy: { dmSentAt: "desc" },
      select: { dmSentAt: true },
    }),
  ]);

  return summarizeDeliveryHealth(recentSuccessCount, recentFailureCount, lastSuccess?.dmSentAt ?? null);
}

/**
 * Section E5 (monitoring follow-up) — real DM-delivery evidence for ONE automation specifically
 * (DmLog.automationId), for the per-post status endpoint (getAutomationStatus) — the exact
 * granularity the original concern names: "an ACTIVE automation must not be presented as healthy
 * without real delivery evidence," about that automation, not its whole account.
 */
export async function getAutomationDeliveryHealth(automationId: string): Promise<DeliveryHealthSummary> {
  const since = new Date(Date.now() - RECENT_WINDOW_MS);
  const [recentSuccessCount, recentFailureCount, lastSuccess] = await Promise.all([
    prisma.dmLog.count({ where: { automationId, status: "SENT", dmSentAt: { gte: since } } }),
    prisma.dmLog.count({ where: { automationId, status: "FAILED", updatedAt: { gte: since } } }),
    prisma.dmLog.findFirst({
      where: { automationId, status: "SENT" },
      orderBy: { dmSentAt: "desc" },
      select: { dmSentAt: true },
    }),
  ]);

  return summarizeDeliveryHealth(recentSuccessCount, recentFailureCount, lastSuccess?.dmSentAt ?? null);
}

/**
 * Section E5 (monitoring follow-up) — webhook-processing health for a workspace. WebhookEvent has
 * no instagramAccountId/automationId (it's a workspace-wide stream, see schema.prisma's own
 * comment), so this is necessarily workspace-level, not per-account — attached identically to
 * every account row in listAuthorizedAccountsHealth below.
 */
export async function getWorkspaceWebhookHealth(workspaceId: string): Promise<WebhookHealthSummary> {
  const since = new Date(Date.now() - RECENT_WINDOW_MS);
  const [recentFailureCount, lastProcessed] = await Promise.all([
    prisma.webhookEvent.count({ where: { workspaceId, status: "FAILED", createdAt: { gte: since } } }),
    prisma.webhookEvent.findFirst({
      where: { workspaceId, status: "PROCESSED" },
      orderBy: { processedAt: "desc" },
      select: { processedAt: true },
    }),
  ]);

  return {
    status: recentFailureCount >= WEBHOOK_FAILURE_ALERT_THRESHOLD ? "DEGRADED" : "HEALTHY",
    recentFailureCount,
    lastProcessedAt: lastProcessed?.processedAt?.toISOString() ?? null,
  };
}

/**
 * Non-sensitive connected-account health for the Content Portal integration API — explicitly
 * never includes accessToken or any other credential. Distinguishes "connected" from "verified
 * working": a HEALTHY account has a valid token AND a confirmed webhook subscription; DEGRADED
 * means the token is fine but comments only arrive via the slower polling reconciler (see E1 §4's
 * "silent webhook subscription failure" finding); DISCONNECTED means the token itself is expired
 * or unusable. Section E5 (monitoring follow-up) added deliveryHealth per account and
 * workspace-level webhookHealth so an ACTIVE automation is never presented as healthy purely
 * because its config/connection looks fine — real delivery evidence is included too.
 */
export async function listAuthorizedAccountsHealth(
  workspaceId: string,
  allowedInstagramAccountIds: string[]
): Promise<{ accounts: AccountHealthSummary[]; webhookHealth: WebhookHealthSummary }> {
  const accounts = await prisma.instagramAccount.findMany({
    where: { workspaceId, id: { in: allowedInstagramAccountIds } },
    select: {
      id: true,
      username: true,
      webhookSubscribed: true,
      tokenExpiresAt: true,
    },
  });

  const [workerHealth, queueCounts, webhookHealth, deliveryHealths] = await Promise.all([
    getWorkerHealth(),
    getDMQueue()
      .getJobCounts("waiting", "active", "delayed", "failed")
      .catch(() => null),
    getWorkspaceWebhookHealth(workspaceId),
    Promise.all(accounts.map((a) => getAccountDeliveryHealth(a.id))),
  ]);

  return {
    accounts: accounts.map((account, i) => {
      const tokenHealth = computeTokenHealth(account.tokenExpiresAt);
      const connectionState = computeConnectionState(account.tokenExpiresAt, account.webhookSubscribed);

      return {
        instagramAccountId: account.id,
        username: account.username,
        connectionState,
        webhookSubscribed: account.webhookSubscribed,
        tokenHealth,
        tokenExpiresAt: account.tokenExpiresAt?.toISOString() ?? null,
        workerHealthy: workerHealth.healthy,
        queueHealthy: queueCounts !== null,
        deliveryHealth: deliveryHealths[i],
      };
    }),
    webhookHealth,
  };
}
