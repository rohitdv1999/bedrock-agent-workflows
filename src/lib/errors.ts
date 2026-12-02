/** Errors whose `name` is the Step Functions error code the state machine matches on. */
export class NamedError extends Error {
  constructor(name: string, message: string) {
    super(message);
    this.name = name;
  }
}

export class ToolInputError extends NamedError {
  constructor(message: string) {
    super("ToolInputError", message);
  }
}

export class InsufficientStockError extends NamedError {
  constructor(message: string) {
    super("InsufficientStockError", message);
  }
}

export class ConfigurationError extends NamedError {
  constructor(message: string) {
    super("ConfigurationError", message);
  }
}

/** Bedrock error names worth retrying with backoff. */
export const RETRYABLE_MODEL_ERRORS = [
  "ThrottlingException",
  "ServiceUnavailableException",
  "ModelNotReadyException",
  "ModelTimeoutException",
] as const;

export function isRetryableModelError(err: unknown): boolean {
  return err instanceof Error && (RETRYABLE_MODEL_ERRORS as readonly string[]).includes(err.name);
}
