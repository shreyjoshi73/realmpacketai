import {
  AuthenticationError,
  ValidationError,
  isDomainError,
} from "@realm/domain";
import { NextResponse } from "next/server";
import { ZodError } from "zod";

export function extractApiKey(request: Request): string {
  const authHeader = request.headers.get("authorization");
  if (authHeader !== null) {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (match && match[1]) {
      return match[1].trim();
    }
  }
  const headerKey = request.headers.get("x-api-key");
  if (headerKey !== null && headerKey.trim().length > 0) {
    return headerKey.trim();
  }
  throw new AuthenticationError("Invalid or missing API key");
}

export async function readJsonBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new ValidationError("Request body must be valid JSON");
  }
}

export function jsonError(err: unknown): NextResponse {
  if (isDomainError(err)) {
    return NextResponse.json(
      {
        error: {
          code: err.code,
          message: err.message,
          ...(err.details !== undefined ? { details: err.details } : {}),
        },
      },
      { status: err.httpStatus },
    );
  }

  if (err instanceof ZodError) {
    return NextResponse.json(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid request payload",
          details: {
            issues: err.issues.map((issue) => ({
              path: issue.path.join("."),
              message: issue.message,
            })),
          },
        },
      },
      { status: 400 },
    );
  }

  return NextResponse.json(
    {
      error: {
        code: "INTERNAL_ERROR",
        message: "An unexpected server error occurred",
      },
    },
    { status: 500 },
  );
}
