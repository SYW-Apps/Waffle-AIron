// Shared control-plane error classes. They live outside identity.ts so planes
// that identity itself imports from (e.g. policy's IdP-config storage) can use
// them without forming a module-level import cycle.

/** Raised when the presented credential authenticates to no principal (maps to 401). */
export class UnauthenticatedError extends Error {
  constructor() {
    super('Unauthenticated: a valid credential is required.');
    this.name = 'UnauthenticatedError';
  }
}

/** Raised when an authenticated caller is not authorized for the action (maps to 403). */
export class ForbiddenError extends Error {
  constructor(message: string) {
    super(`Forbidden: ${message}`);
    this.name = 'ForbiddenError';
  }
}

/**
 * Raised when a hosted lock is refused because the spec tree does not validate
 * as-complete (maps to 409, carrying each blocking finding).
 */
export class LockValidationError extends Error {
  constructor(public readonly errors: { code: string; message: string; specId?: string }[]) {
    // The message names the count and every error's code, so a refusal read without the list still says why.
    super(`Cannot lock: the spec tree does not validate as-complete (${errors.length} error(s): ${[...new Set(errors.map((e) => e.code))].join(', ')}).`);
    this.name = 'LockValidationError';
  }
}

/** Raised on the admin plane for a missing/insufficient admin credential (maps to 403). */
export class AdminAuthError extends Error {
  // A default message covers a missing/unauthenticated credential; the scoped
  // project-lifecycle methods pass a specific reason for a scope denial (an
  // authenticated caller lacking authority). Both map to 403 on the admin plane.
  constructor(message = 'Forbidden: a valid admin credential is required.') {
    super(message);
    this.name = 'AdminAuthError';
  }
}

/** The identity provider refused a refresh (invalid_grant / unauthorized_client): it no
 *  longer vouches for the user, which ends the session. Any other failure of a
 *  refresh is a transient WaironError and does not. */
export class ProviderGrantRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderGrantRefused';
  }
}

/**
 * The structured content of a staged-tree commit failure — { code:
 * COMMIT_FAILED, cause, leftovers } — or undefined for any other error.
 * Matched by name, as the web plane matches LockRefusedError, so a plane
 * takes no edge onto the core's tree transfer.
 */
export function commitFailureContent(err: unknown): Record<string, unknown> | undefined {
  if (!(err instanceof Error) || err.name !== 'CommitFailure') return undefined;
  const failure = err as Error & { cause?: unknown; leftovers?: unknown };
  const cause = failure.cause instanceof Error ? failure.cause.message : String(failure.cause ?? err.message);
  const leftovers = Array.isArray(failure.leftovers) ? failure.leftovers.map(String) : [];
  return { code: 'COMMIT_FAILED', cause, leftovers };
}

/**
 * Raised when a transfer link cannot be redeemed because no such link stands
 * (unknown, used or expired) or its project no longer binds (maps to 404). The
 * message never says which.
 */
export class TransferLinkNotFoundError extends Error {
  constructor() {
    super('no such transfer link');
    this.name = 'TransferLinkNotFoundError';
  }
}
