import { NextRequest } from "next/server";
import { authenticateExternalRequest } from "@/lib/external-api/auth";
import {
  authFailureResponse,
  automationServiceErrorResponse,
  externalApiError,
  externalApiOk,
} from "@/lib/external-api/errors";
import { updateAutomationRequestSchema } from "@/lib/external-api/validation";
import {
  AutomationServiceError,
  deleteAutomation,
  getAutomationStatus,
  updateAutomation,
} from "@/lib/external-api/automation-service";

export const dynamic = "force-dynamic";

type RouteProps = { params: Promise<{ externalRef: string }> };

export async function GET(request: NextRequest, { params }: RouteProps) {
  const auth = authenticateExternalRequest(request);
  if (!auth.ok) return authFailureResponse(auth.reason);

  const { externalRef } = await params;
  try {
    const status = await getAutomationStatus(auth.context, externalRef);
    return externalApiOk(status);
  } catch (error) {
    if (error instanceof AutomationServiceError) {
      return automationServiceErrorResponse(error);
    }
    throw error;
  }
}

export async function PATCH(request: NextRequest, { params }: RouteProps) {
  const auth = authenticateExternalRequest(request);
  if (!auth.ok) return authFailureResponse(auth.reason);

  const { externalRef } = await params;
  const body = await request.json().catch(() => null);
  const parsed = updateAutomationRequestSchema.safeParse(body);
  if (!parsed.success) {
    return externalApiError(
      400,
      "VALIDATION_FAILED",
      "Invalid request body",
      parsed.error.flatten()
    );
  }

  try {
    const automation = await updateAutomation(
      auth.context,
      externalRef,
      parsed.data.config
    );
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

export async function DELETE(request: NextRequest, { params }: RouteProps) {
  const auth = authenticateExternalRequest(request);
  if (!auth.ok) return authFailureResponse(auth.reason);

  const { externalRef } = await params;
  try {
    await deleteAutomation(auth.context, externalRef);
    return externalApiOk({ deleted: true });
  } catch (error) {
    if (error instanceof AutomationServiceError) {
      return automationServiceErrorResponse(error);
    }
    throw error;
  }
}
