import { SddRule } from '../types.js';
import type { MemberDeclarationFault } from '../../../models/project.js';

// ---------------------------------------------------------------------------
// Member declarations: a project declares its members in project.yaml
// `members`. The rule does no I/O; it judges the project graph's problems at
// the bound root (kind mismatches, unavailable parts, refused declarations).
// ---------------------------------------------------------------------------

/**
 * The fix for one refused member declaration, picked from its fault (which
 * part of the declaration failed, read from its structure), never from the
 * detail's words. A problem with no fault is worded with the general fix.
 */
const DECLARATION_FIXES: Record<MemberDeclarationFault, string> = {
  use: 'write the `use` as a list of `*` or public names ([a-z0-9-_]+)',
  alias: 'rename the alias to fit the alias grammar ([a-z0-9-_]+)',
  as: 'write `as: part` or `as: project`, or drop the `as`: the content decides',
  source: 'give exactly one source in the location grammar (a git source as `<url>#<full commit>`, which `wairon member add` and `member update` write, a relative path)',
  'no-source': 'give the member exactly one source in the location grammar (a contained path, `../sibling`, `<git url>#<full commit>` or `hosted:<id>`)',
  'git-only-field': 'drop `ref` or `dir`, which only a git source carries',
  'long-form-path': 'run `wairon upgrade`, which rewrites the wairon-5 long-form `path` as `source`',
  externals: 'keep the alias in one of the two sections: one alias names one project',
  escape: 'leave the root only by a leading `../`',
  'hosted-part': 'drop the `as: part`: a hosted source is a project',
};
const GENERAL_FIX = 'give the member exactly one source in the location grammar (a contained path, `../sibling`, `<git url>#<full commit>` or `hosted:<id>`)';

function declarationFix(fault: MemberDeclarationFault | undefined): string {
  return fault ? DECLARATION_FIXES[fault] : GENERAL_FIX;
}

export const memberDeclarationsRule: SddRule = {
  name: 'member-declarations',
  judges: 'design',
  description:
    "A project declares its members in project.yaml `members`, each by one source in one grammar. It judges what each member of the bound project IS against what is declared or written about it, from the scan's problems at the bound root (a member's own members are that member's gate's): what a member is follows from its content — an id, an L0 or a lock make it a project, anything else a part — and every contradiction is ONE finding, MEMBER_KIND_MISMATCH (error), naming the alias and the contradiction: an asserted `as` the content contradicts (a hosted source asserted `as: part` included); a part whose configuration declares project fields (members, externals, rules, extensions, composition, targets) without the id that would make it a project (add the id, or move them to the parent); a non-contained part with no PartOf, or one naming another project (opened alone it could not say what it belongs to); a contained member declaring PartOf; a `use` on a member whose content is a part (its names are already this project's own). A part whose files could not be read — its directory absent, or its pinned git commit not cached and not fetchable (offline, refused, unknown) — is PART_UNAVAILABLE (error): the project's own subsystems are missing, so its verdict cannot be a pass; a declaration problem is never one. Every other problem of a member declaration itself, which no other ERROR finding covers (its member-refused problem's cause is declaration, recognised from the problem's structure, never its message text), is MEMBER_DECLARATION_INVALID (error), naming the alias and the declaration's own problem with its fix: a malformed `use`, an alias outside the alias grammar, an `as` that is neither part nor project, a git source without its pinned commit, a source missing, unparseable or naming both `path` and `source`, an absolute path, a deprecated long-form `path` (wairon 5: run `wairon upgrade`), an alias also declared under `externals` (whose external side is only the EXTERNAL_UNRESOLVED notice, while the member goes missing). Each such declaration is also recorded as a member-refused family problem, so validate fails, the lock (which refuses a tree with validation errors) refuses, and the promotion gate refuses the family as members unreadable. A declaration the loader refuses (cause loader: an inner `..` as PROJECTPATH_ESCAPE, a containment loop as CIRCULAR_SUBPROJECT_REFERENCE) is the loader issue's, and one routed to kind-mismatch (cause routed: only a hosted source asserted `as: part`) is MEMBER_KIND_MISMATCH's, never reported twice; an `as` the member's content contradicts is found on the followed member as MEMBER_KIND_MISMATCH and is never member-refused. The member findings name no spec: members live in configuration. It reads the project graph's nodes and the bound root's problems.",
  codes: [
    { code: 'MEMBER_KIND_MISMATCH', defaultSeverity: 'error', summary: "What a member's content makes it (an id, L0 or lock: a project; else a part) contradicts what is declared or written about it: an asserted `as`, project fields in a part, a missing or wrong PartOf, a `use` on a part." },
    { code: 'PART_UNAVAILABLE', defaultSeverity: 'error', summary: "A part's files could not be read (absent directory, or its pinned git commit not cached and not fetchable): the project's own subsystems are missing. A declaration problem (a git source without its commit) is never this finding but MEMBER_DECLARATION_INVALID." },
    { code: 'MEMBER_DECLARATION_INVALID', defaultSeverity: 'error', summary: 'A member declaration in project.yaml `members` is itself invalid in a way no other error finding covers (a malformed `use`, an alias outside the grammar, an unknown `as`, a git source without its commit, a missing, unparseable or doubled source, an absolute path, a deprecated long-form `path`, an alias also declared under `externals`): the member is not followed, so the family cannot be composed or promoted.' },
  ],
  check(ctx) {
    // Step 1: the graph.
    const family = ctx.projectFamily;
    // Steps 2-3: a candidate run carries none.
    if (!family) return;
    // Steps 4-5: each stage-8 member problem at the bound root — a member's own
    // members are that member's gate's. The findings name no spec: members
    // live in configuration.
    for (const problem of family.problems) {
      if (problem.projects[0] !== '') continue;
      if (problem.kind === 'kind-mismatch') {
        ctx.addIssue('error', 'MEMBER_KIND_MISMATCH', `Member "${problem.id}": ${problem.detail}.`);
      } else if (problem.kind === 'part-unavailable') {
        ctx.addIssue('error', 'PART_UNAVAILABLE', `Part "${problem.id}" could not be read — this project's own subsystems stored there are missing, so its verdict cannot be a pass: ${problem.detail}.`);
      }
    }
    // Steps 6-7: each refused declaration whose cause is the declaration itself
    // (cause loader is the loader issue's, cause routed the kind-mismatch above).
    for (const problem of family.problems) {
      if (problem.projects[0] !== '' || problem.kind !== 'member-refused' || problem.cause !== 'declaration') continue;
      ctx.addIssue('error', 'MEMBER_DECLARATION_INVALID',
        `The member "${problem.id}" declared in this project's .wai/project.yaml \`members\` cannot be used as written: ${problem.detail}. Fix: ${declarationFix(problem.fault)}. The member is not followed, so the family cannot be composed or promoted until it is.`);
    }
    // Step 8: judged.
  },
};
