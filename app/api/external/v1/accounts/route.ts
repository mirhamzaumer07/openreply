import { NextRequest } from "next/server";
import { authenticateExternalRequest } from "@/lib/external-api/auth";
import { authFailureResponse, externalApiOk } from "@/lib/external-api/errors";
import { listAuthorizedAccountsHealth } from "@/lib/external-api/account-health";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const auth = authenticateExternalRequest(request);
  if (!auth.ok) return authFailureResponse(auth.reason);

  const { accounts, webhookHealth } = await listAuthorizedAccountsHealth(
    auth.context.workspaceId,
    auth.context.allowedInstagramAccountIds
  );

  return externalApiOk({ accounts, webhookHealth });
}
