import { NextRequest } from "next/server";
import { authenticateExternalRequest } from "@/lib/external-api/auth";
import {
  authFailureResponse,
  automationServiceErrorResponse,
  externalApiOk,
} from "@/lib/external-api/errors";
import {
  AutomationServiceError,
  cancelAutomation,
} from "@/lib/external-api/automation-service";

export const dynamic = "force-dynamic";

type RouteProps = { params: Promise<{ externalRef: string }> };

export async function POST(request: NextRequest, { params }: RouteProps) {
  const auth = authenticateExternalRequest(request);
  if (!auth.ok) return authFailureResponse(auth.reason);

  const { externalRef } = await params;
  try {
    const automation = await cancelAutomation(auth.context, externalRef);
    return externalApiOk({
      externalRef: automation.externalRef,
      status: automation.integrationStatus,
    });
  } catch (error) {
    if (error instanceof AutomationServiceError) {
      return automationServiceErrorResponse(error);
    }
    throw error;
  }
}
