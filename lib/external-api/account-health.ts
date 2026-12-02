import { prisma } from "@/lib/db/client";
import { getWorkerHealth } from "@/lib/ops/worker-health";
import { getDMQueue } from "@/lib/queue/client";

export type ConnectionState = "HEALTHY" | "DEGRADED" | "DISCONNECTED";
export type TokenHealth = "OK" | "EXPIRING_SOON" | "EXPIRED" | "UNKNOWN";

export interface AccountHealthSummary {
  instagramAccountId: string;
  username: string;
  connectionState: ConnectionState;
  webhookSubscribed: boolean;
  tokenHealth: TokenHealth;
  tokenExpiresAt: string | null;
  workerHealthy: boolean;
  queueHealthy: boolean;
}

const TOKEN_EXPIRING_SOON_DAYS = 10;

function computeTokenHealth(tokenExpiresAt: Date | null): TokenHealth {
  if (!tokenExpiresAt) return "UNKNOWN";
  const msRemaining = tokenExpiresAt.getTime() - Date.now();
  if (msRemaining <= 0) return "EXPIRED";
  if (msRemaining <= TOKEN_EXPIRING_SOON_DAYS * 24 * 60 * 60 * 1000) {
    return "EXPIRING_SOON";
  }
  return "OK";
}

/**
 * Non-sensitive connected-account health for the Content Portal integration
 * API — explicitly never includes accessToken or any other credential.
 * Distinguishes "connected" from "verified working": a HEALTHY account has a
 * valid token AND a confirmed webhook subscription; DEGRADED means the token
 * is fine but comments only arrive via the slower polling reconciler (see
 * E1 §4's "silent webhook subscription failure" finding); DISCONNECTED means
 * the token itself is expired or unusable.
 */
export async function listAuthorizedAccountsHealth(
  workspaceId: string,
  allowedInstagramAccountIds: string[]
): Promise<AccountHealthSummary[]> {
  const accounts = await prisma.instagramAccount.findMany({
    where: { workspaceId, id: { in: allowedInstagramAccountIds } },
    select: {
      id: true,
      username: true,
      webhookSubscribed: true,
      tokenExpiresAt: true,
    },
  });

  const [workerHealth, queueCounts] = await Promise.all([
    getWorkerHealth(),
    getDMQueue()
      .getJobCounts("waiting", "active", "delayed", "failed")
      .catch(() => null),
  ]);

  return accounts.map((account) => {
    const tokenHealth = computeTokenHealth(account.tokenExpiresAt);
    const connectionState: ConnectionState =
      tokenHealth === "EXPIRED"
        ? "DISCONNECTED"
        : !account.webhookSubscribed || tokenHealth === "EXPIRING_SOON"
          ? "DEGRADED"
          : "HEALTHY";

    return {
      instagramAccountId: account.id,
      username: account.username,
      connectionState,
      webhookSubscribed: account.webhookSubscribed,
      tokenHealth,
      tokenExpiresAt: account.tokenExpiresAt?.toISOString() ?? null,
      workerHealthy: workerHealth.healthy,
      queueHealthy: queueCounts !== null,
    };
  });
}
