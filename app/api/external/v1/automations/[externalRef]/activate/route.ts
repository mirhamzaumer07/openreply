import { NextRequest } from "next/server";
import { authenticateExternalRequest } from "@/lib/external-api/auth";
import {
  authFailureResponse,
  automationServiceErrorResponse,
  externalApiError,
  externalApiOk,
} from "@/lib/external-api/errors";
import { activateAutomationRequestSchema } from "@/lib/external-api/validation";
import { extractInstagramShortcode } from "@/lib/external-api/shortcode";
import {
  AutomationServiceError,
  requestActivation,
} from "@/lib/external-api/automation-service";

export const dynamic = "force-dynamic";

type RouteProps = { params: Promise<{ externalRef: string }> };

export async function POST(request: NextRequest, { params }: RouteProps) {
  const auth = authenticateExternalRequest(request);
  if (!auth.ok) return authFailureResponse(auth.reason);

  const { externalRef } = await params;
  const body = await request.json().catch(() => null);
  const parsed = activateAutomationRequestSchema.safeParse(body);
  if (!parsed.success) {
    return externalApiError(
      400,
      "VALIDATION_FAILED",
      "Invalid request body",
      parsed.error.flatten()
    );
  }

  try {
    const { automation, enqueued } = await requestActivation(
      auth.context,
      externalRef,
      parsed.data,
      extractInstagramShortcode
    );
    return externalApiOk(
      {
        externalRef: automation.externalRef,
        status: automation.integrationStatus,
        enqueued,
      },
      enqueued ? 202 : 200
    );
  } catch (error) {
    if (error instanceof AutomationServiceError) {
      return automationServiceErrorResponse(error);
    }
    throw error;
  }
}
