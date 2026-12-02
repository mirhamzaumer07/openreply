import { NextResponse } from "next/server";
import type { ExternalApiAuthFailure } from "./auth";
import { AutomationServiceError } from "./automation-service";

/**
 * Machine-readable error codes for the Content Portal integration API.
 * Content Portal's own retry/error-handling logic is expected to branch on
 * `error.code`, not on `error.message` (which is for humans reading logs).
 */
export type ExternalApiErrorCode =
  | "INTEGRATION_DISABLED"
  | "SERVER_MISCONFIGURED"
  | "UNAUTHORIZED"
  | "VALIDATION_FAILED"
  | "NOT_FOUND"
  | "EXTERNAL_REF_CONFLICT"
  | "ALREADY_CANCELLED"
  | "NOT_CANCELLABLE"
  | "NOT_DELETABLE"
  | "INVALID_PUBLICATION_URL"
  | "PUBLICATION_URL_MISMATCH"
  | "ENQUEUE_FAILED"
  | "ACCOUNT_NOT_AUTHORIZED"
  | "CONFLICT";

export function externalApiError(
  status: number,
  code: ExternalApiErrorCode,
  message: string,
  details?: unknown
) {
  return NextResponse.json(
    { success: false, error: { code, message, ...(details !== undefined ? { details } : {}) } },
    { status, headers: { "Cache-Control": "no-store" } }
  );
}

export function externalApiOk<T>(data: T, status = 200) {
  return NextResponse.json(
    { success: true, data },
    { status, headers: { "Cache-Control": "no-store" } }
  );
}

const AUTH_FAILURE_RESPONSES: Record<
  ExternalApiAuthFailure,
  { status: number; code: ExternalApiErrorCode; message: string }
> = {
  integration_disabled: {
    status: 503,
    code: "INTEGRATION_DISABLED",
    message: "The Content Portal integration is not enabled on this deployment",
  },
  server_misconfigured: {
    status: 503,
    code: "SERVER_MISCONFIGURED",
    message:
      "The Content Portal integration is enabled but not fully configured (missing API key, workspace, or account binding)",
  },
  missing_credentials: {
    status: 401,
    code: "UNAUTHORIZED",
    message: "Missing bearer credentials",
  },
  invalid_credentials: {
    status: 401,
    code: "UNAUTHORIZED",
    message: "Invalid bearer credentials",
  },
};

export function authFailureResponse(reason: ExternalApiAuthFailure) {
  const { status, code, message } = AUTH_FAILURE_RESPONSES[reason];
  return externalApiError(status, code, message);
}

const SERVICE_ERROR_STATUS: Record<
  AutomationServiceError["code"],
  number
> = {
  ACCOUNT_NOT_AUTHORIZED: 403,
  NOT_FOUND: 404,
  EXTERNAL_REF_CONFLICT: 409,
  ALREADY_CANCELLED: 409,
  NOT_CANCELLABLE: 409,
  NOT_DELETABLE: 409,
  INVALID_PUBLICATION_URL: 400,
  PUBLICATION_URL_MISMATCH: 409,
  ENQUEUE_FAILED: 503,
  CONFLICT: 409,
};

export function automationServiceErrorResponse(error: AutomationServiceError) {
  return externalApiError(
    SERVICE_ERROR_STATUS[error.code],
    error.code,
    error.message
  );
}
