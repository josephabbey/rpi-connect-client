/** Errors that should be shown to the user without a stack trace. */
export class PishError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "PishError";
  }
}

export class SessionExpiredError extends PishError {
  constructor(detail?: string, message?: string) {
    super(
      message ??
        "Your Raspberry Pi Connect session has expired or is no longer valid." +
          (detail ? ` (${detail})` : "") +
          '\nRun "pish signin" to sign in again.',
    );
    this.name = "SessionExpiredError";
  }
}

export class ReauthRequiredError extends SessionExpiredError {
  constructor(detail?: string) {
    super(
      detail,
      "Raspberry Pi Connect requires re-authentication with your Raspberry Pi ID to open a remote shell." +
        (detail ? ` (${detail})` : "") +
        '\nRun "pish signin" to sign in again.',
    );
    this.name = "ReauthRequiredError";
  }
}

export class CancelledError extends PishError {
  constructor(message = "Cancelled.") {
    super(message);
    this.name = "CancelledError";
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isAbortLike(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "AbortError" || error.name === "TimeoutError")
  );
}
