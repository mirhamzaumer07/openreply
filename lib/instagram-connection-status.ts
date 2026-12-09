// Shared, pure presentation logic for the Settings page's Instagram Connection section.
// Mirrors lib/external-api/account-health.ts's own state machine (ConnectionState/TokenHealth)
// so the human-facing Settings page and the Content Portal integration API never disagree about
// an account's health — see that file for why EXPIRED takes priority over a stale "webhook
// ready" flag. Kept separate from page.tsx (a "use client" component) so it can be unit tested
// directly, without rendering React.

export type ConnectionState = "HEALTHY" | "DEGRADED" | "DISCONNECTED";
export type TokenHealth = "OK" | "EXPIRING_SOON" | "EXPIRED" | "UNKNOWN";

export interface AccountHealthFields {
  tokenExpiresAt: string | null;
  webhookSubscribed: boolean;
  connectionState: ConnectionState;
  tokenHealth: TokenHealth;
}

export interface AccountHealthDescription {
  label: string;
  badgeClassName: string;
  needsReauth: boolean;
}

export function describeAccountHealth(account: AccountHealthFields): AccountHealthDescription {
  if (account.tokenHealth === "EXPIRED" || account.connectionState === "DISCONNECTED") {
    return {
      label: "Expired — reauthorize",
      badgeClassName: "bg-error/10 text-error",
      needsReauth: true,
    };
  }
  if (account.tokenHealth === "EXPIRING_SOON") {
    return {
      label: "Expires soon",
      badgeClassName: "bg-warning/10 text-warning",
      needsReauth: true,
    };
  }
  if (account.connectionState === "DEGRADED") {
    return {
      label: "Webhook pending",
      badgeClassName: "bg-warning/10 text-warning",
      needsReauth: false,
    };
  }
  if (account.tokenHealth === "UNKNOWN") {
    return {
      label: "Status unknown",
      badgeClassName: "bg-muted/10 text-muted",
      needsReauth: false,
    };
  }
  return { label: "Healthy", badgeClassName: "bg-success/10 text-success", needsReauth: false };
}

export interface OverallConnectionStatus {
  label: "Not connected" | "Action needed" | "Connected";
  badgeClassName: string;
  anyNeedsAttention: boolean;
}

/** Drives the top-of-section "Status" badge across no-account / mixed / all-healthy accounts. */
export function summarizeConnectionStatus(accounts: AccountHealthFields[]): OverallConnectionStatus {
  if (accounts.length === 0) {
    return { label: "Not connected", badgeClassName: "bg-warning/10 text-warning", anyNeedsAttention: false };
  }
  const anyNeedsAttention = accounts.some((account) => account.connectionState !== "HEALTHY");
  if (anyNeedsAttention) {
    return { label: "Action needed", badgeClassName: "bg-error/10 text-error", anyNeedsAttention: true };
  }
  return { label: "Connected", badgeClassName: "bg-success/10 text-success", anyNeedsAttention: false };
}
