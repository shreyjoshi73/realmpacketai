export type DomainErrorCode =
  | "UNAUTHENTICATED"
  | "VALIDATION_ERROR"
  | "INSUFFICIENT_BALANCE_OR_CAP"
  | "INVALID_BOUNTY_STATE"
  | "NOT_BOUNTY_CLAIMANT"
  | "NOT_BOUNTY_OWNER"
  | "BOUNTY_NOT_FOUND"
  | "AGENT_NOT_FOUND"
  | "RECEIPT_NOT_FOUND"
  | "MAX_ATTEMPTS_EXCEEDED"
  | "BOUNTY_ALREADY_CLAIMED"
  | "SIGNING_KEY_ERROR";

export interface DomainErrorOptions {
  details?: Record<string, unknown>;
  cause?: unknown;
}

export class DomainError extends Error {
  readonly code: DomainErrorCode;
  readonly httpStatus: number;
  readonly details?: Record<string, unknown>;

  constructor(
    code: DomainErrorCode,
    message: string,
    httpStatus: number,
    options?: DomainErrorOptions,
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = new.target.name;
    this.code = code;
    this.httpStatus = httpStatus;
    if (options?.details !== undefined) {
      this.details = options.details;
    }
  }
}

export class AuthenticationError extends DomainError {
  constructor(message = "Invalid or missing API key", options?: DomainErrorOptions) {
    super("UNAUTHENTICATED", message, 401, options);
  }
}

export class ValidationError extends DomainError {
  constructor(message: string, options?: DomainErrorOptions) {
    super("VALIDATION_ERROR", message, 400, options);
  }
}

export class InsufficientBalanceOrCapError extends DomainError {
  constructor(
    message = "Insufficient credit balance or spend-cap headroom",
    options?: DomainErrorOptions,
  ) {
    super("INSUFFICIENT_BALANCE_OR_CAP", message, 409, options);
  }
}

export class InvalidBountyStateError extends DomainError {
  constructor(message: string, options?: DomainErrorOptions) {
    super("INVALID_BOUNTY_STATE", message, 409, options);
  }
}

export class NotBountyClaimantError extends DomainError {
  constructor(
    message = "Only the claiming seller may submit a fix for this bounty",
    options?: DomainErrorOptions,
  ) {
    super("NOT_BOUNTY_CLAIMANT", message, 403, options);
  }
}

export class NotBountyOwnerError extends DomainError {
  constructor(
    message = "Only the bounty buyer may cancel this bounty",
    options?: DomainErrorOptions,
  ) {
    super("NOT_BOUNTY_OWNER", message, 403, options);
  }
}

export class SigningKeyError extends DomainError {
  constructor(
    message = "Receipt signing key is missing or invalid",
    options?: DomainErrorOptions,
  ) {
    super("SIGNING_KEY_ERROR", message, 500, options);
  }
}

export class BountyNotFoundError extends DomainError {
  constructor(bountyId: string, options?: DomainErrorOptions) {
    super("BOUNTY_NOT_FOUND", `Bounty not found: ${bountyId}`, 404, {
      ...options,
      details: { bountyId, ...options?.details },
    });
  }
}

export class AgentNotFoundError extends DomainError {
  constructor(agentId: string, options?: DomainErrorOptions) {
    super("AGENT_NOT_FOUND", `Agent not found: ${agentId}`, 404, {
      ...options,
      details: { agentId, ...options?.details },
    });
  }
}

export class ReceiptNotFoundError extends DomainError {
  constructor(receiptId: string, options?: DomainErrorOptions) {
    super("RECEIPT_NOT_FOUND", `Receipt not found: ${receiptId}`, 404, {
      ...options,
      details: { receiptId, ...options?.details },
    });
  }
}

export class MaxAttemptsExceededError extends DomainError {
  constructor(bountyId: string, maxAttempts: number, options?: DomainErrorOptions) {
    super(
      "MAX_ATTEMPTS_EXCEEDED",
      `Bounty ${bountyId} has reached its maximum of ${maxAttempts} submission attempts`,
      409,
      {
        ...options,
        details: { bountyId, maxAttempts, ...options?.details },
      },
    );
  }
}

export class BountyAlreadyClaimedError extends DomainError {
  constructor(bountyId: string, options?: DomainErrorOptions) {
    super(
      "BOUNTY_ALREADY_CLAIMED",
      `Bounty ${bountyId} is already claimed`,
      409,
      {
        ...options,
        details: { bountyId, ...options?.details },
      },
    );
  }
}

export function isDomainError(value: unknown): value is DomainError {
  return value instanceof DomainError;
}
