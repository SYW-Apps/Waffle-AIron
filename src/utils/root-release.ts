/**
 * root_release — what a long-lived process serving many roots (the shared MCP
 * wairon) gives back once a closed session's grace period ran out: the roots
 * released, and the roots still held for other sessions, which nothing may
 * release. The spec tree's releaseSession builds it: every workspace looked up
 * inside a session's scope notes that session's id, and a workspace no other
 * noted session holds is released with the closed session. A cache keyed by
 * root drops its entries for each released root; a cache keyed by path drops
 * the paths under a released root, except paths under a kept root (a member
 * folder inside a released root that another session's family uses).
 */
export interface RootRelease {
  /**
   * The resolved roots released: every root whose workspace was looked up in
   * the closed session's scope that no other session noted.
   */
  roots: string[];
  /**
   * The resolved roots whose workspaces are still held: noted by another
   * session, or looked up outside any session's scope.
   */
  keep: string[];
  /** The closed session's id. */
  session: string;
}
