// ---------------------------------------------------------------------------
// CommitFailure (commit_failure) — the failure a staged-tree commit raises,
// on its own so every import surface (the CLI, the hosted planes) can build,
// match and report it without reaching into the tree transfer's modules.
// ---------------------------------------------------------------------------

/**
 * The failure a staged-tree commit raises when a move fails: the original move
 * failure as its cause, and, as data, every path the best-effort undo could not
 * restore or remove (empty when the destination is as it was).
 */
export class CommitFailure extends Error {
  /** The original move failure, raised unchanged as the cause. */
  readonly cause: unknown;
  /** Absolute paths the undo left behind. */
  readonly leftovers: string[];

  constructor(cause: unknown, leftovers: string[]) {
    super(commitFailureMessage(cause, leftovers));
    this.name = 'CommitFailure';
    this.cause = cause;
    this.leftovers = leftovers;
  }
}

/** The message a CommitFailure carries: its cause, and each leftover path named. */
function commitFailureMessage(cause: unknown, leftovers: string[]): string {
  const reason = cause instanceof Error ? cause.message : String(cause);
  const head = `the import's commit failed and was undone: ${reason}`;
  if (leftovers.length === 0) return `${head} (the destination is as it was)`;
  return `${head}; not undone: ${leftovers.join(', ')}`;
}
