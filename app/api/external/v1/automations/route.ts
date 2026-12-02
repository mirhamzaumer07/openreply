import { NextRequest } from "next/server";
import { authenticateExternalRequest } from "@/lib/external-api/auth";
import {
  authFailureResponse,
  automationServiceErrorResponse,
  externalApiError,
  externalApiOk,
} from "@/lib/external-api/errors";
import { prepareAutomationRequestSchema } from "@/lib/external-api/validation";
import {
  AutomationServiceError,
  prepareAutomation,
} from "@/lib/external-api/automation-service";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  const auth = authenticateExternalRequest(request);
  if (!auth.ok) return authFailureResponse(auth.reason);

  const body = await request.json().catch(() => null);
  const parsed = prepareAutomationRequestSchema.safeParse(body);
  if (!parsed.success) {
    return externalApiError(
      400,
      "VALIDATION_FAILED",
      "Invalid request body",
      parsed.error.flatten()
    );
  }

  try {
    const automation = await prepareAutomation(auth.context, parsed.data);
    return externalApiOk(
      { externalRef: automation.externalRef, status: automation.integrationStatus },
      201
    );
  } catch (error) {
    if (error instanceof AutomationServiceError) {
      return automationServiceErrorResponse(error);
    }
    throw error;
  }
}
