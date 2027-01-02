// approval_portal.hostedRoutes — the hosted wording of the core's local ways to
// approve, rule, review and lock. The core's approval, review and status
// sentences name `wairon lock`, `wairon review …` and the dev page; a hosted
// project has none of them, but a review page (where an approver approves, rules
// on findings and sets the approval settings) and an approver's own lock
// (sdd_host_lock_project), which is their approval. One mapping serves every
// hosted surface that relays those sentences: sdd_get_status, the review page's
// readiness, sdd_await_review, the lock's refusal and the review page's Approve
// refusal while an agent finding blocks it (REVIEW_FINDINGS_OPEN).

/** Each local way, as the core writes it, with the hosted way that takes its place. */
const HOSTED_ROUTES: readonly (readonly [RegExp, string])[] = [
  [/not locked yet \(`wairon lock` approves and locks the design\)/g, "not locked yet (an approver approves it on the project's review page, or locks it themselves with sdd_host_lock_project)"],
  [/\(`wairon lock` re-approves\)/g, "(an approver re-approves it on the project's review page)"],
  [/`wairon lock` re-approves the unchanged design( under it)?\./g, "An approver re-approves the unchanged design$1 on the project's review page."],
  [/approve it with `wairon review approve`(?: or the Approve button of the dev page \([^)]*\)| or the dev page)\./g, "an approver approves it on the project's review page, or locks it themselves."],
  [/their `wairon lock` on this design ratifies it/g, "a human approver's lock of this design (sdd_host_lock_project) ratifies it"],
  [/`wairon lock` rewrites them/g, 'a lock rewrites them'],
  [/\(`wairon review ignore[^`]*`, or the review page\)/g, "(on the project's review page)"],
  [/\(sdd_get_status with detail: review, `wairon review` or the dev page\)/g, "(sdd_get_status with detail: review, or the project's review page)"],
  [/only the human turns it on \(`wairon approval --agent-review on` in this project or its family root, or the dev page\)\./g,
    "only a human turns it on: someone holding project:admin over the project, in its approval settings on the project's review page (or an instance administrator, for the instance default)."],
];

/**
 * The text with every local way to approve, rule, review or lock the core names
 * written in its hosted form; the rest of the text as it is. Pure.
 */
export function hostedRoutes(text: string): string {
  return HOSTED_ROUTES.reduce((out, [local, hosted]) => out.replace(local, hosted), text);
}
