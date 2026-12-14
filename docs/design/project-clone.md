# Project clone: one design, several realizations

Status: agreed, 2026-12-12 (decisions at the end). The specs follow on feat/v7-doctrine-drift.

## Why

A team builds the same system in more than one stack, or moves it to a new one: .NET with Entity
Framework today, Rust later. The design above the code is meant to carry over. The contracts (L3),
the types, and the orchestration (an Orchestrator's L4 and its L5 steps) do not depend on the stack.
What does depend on it sits behind a contract: a Store realized on Entity Framework, a Portal bound
to ASP.NET. The contract is the swap point. A clone keeps the whole design, the realizations behind the
contract included, and lists the implementations that reach a library of the old stack, so the new
project starts with its design and a list of what to review when it is realized again. (A first
proposal dropped those realizations; measured on three trees it dropped mostly portable design, see
"Implementations bound to a stack".)

## What exists today

- **`.waitree` export and import** (`src/core/tree-transfer-orchestrator.ts`, hosted
  `sdd_host_export_tree` / `sdd_host_import_tree`, `wairon remote push/pull`) copy a whole `.wai/`
  tree.
  - The copy is verbatim: `project.yaml` keeps its `id`.
  - The lock is kept, except when `dropApprovals` is set (hosted: for a caller without
    `approval:decide`).
  - Nothing records where the tree came from.
- **Code linkage is one table.** `DESIGN_VIEW_FIELDS` (`src/models/specs.ts:2063`) lists, per schema,
  the fields outside the approval: `sourcePath`, `symbol`, `exportedVia`, `simPath`, `bindings`,
  `router`, `injectedParams`, `conformance`, timestamps, and a `lint.allow`'s `evidence`.
- **The design-depth ladder** (`rules.designDepth`, L1 `designDepth`:
  `components | interfaces | implementations`) already gates what a tree is expected to hold. A tree
  at `interfaces` is not asked for L4s.
- **`reaches` on an L4** names the catalogue systems it uses (`<id>` or `<id>@<version>`). A
  catalogue entry has a `kind`: `library | api | partner | tool | runtime`. A `library` may name the
  `packages` that realize it.
- **The language** is the L0 `targetLanguage`, which an L1 may override. It decides:
  - how a contract method is written in code (`methodCodeName`): add_parcel in Rust, AddParcel in
    C#, addParcel in TypeScript (the stored name's casing is the project's own, never the
    language's);
  - reserved words;
  - the narrative constructs a step may use;
  - the type mapping in briefs.

  The specs use a neutral type grammar, so types carry over unchanged.
- **Hosted** keeps one tree per project record. `sdd_host_initialize_project` creates an empty one
  through the execute-or-request flow (`project:create` over a unit).

## Proposal

### One core operation

`clone(source, destination, options)`, the same operation locally and hosted. It runs in five steps:

1. **Export.** Export the source as a `.waitree`, without derived outputs.
2. **Transform the staged copy:**
   - new id;
   - no lock;
   - depth applied;
   - language applied;
   - code linkage and allow evidence dropped;
   - `clonedFrom` recorded.
3. **Import.** Import into a destination that holds no authored specs.
4. **Validate.** The answer lists:
   - what was dropped;
   - what was renamed;
   - the findings that are now the to-do list.
5. **No lock.** The clone starts never approved. Its first approval is the human's, as for any new
   project.

`clonedFrom: { project: <source id>, stateId: <source stateId>, at: <time> }` goes in the new
`project.yaml`. It documents the family, like a member's `description`, so it sits outside the
approval.

### Origin diff

The clone keeps `.wai/origin.json`, written once at clone time and never approved (like
`lock.json`, it records rather than designs). It is written into the staged copy before the commit,
so it lands with the clone or not at all, and it replaces any origin record the source carried. It
holds:

- `source`: the source project's root folder, relative to the clone's root (absolute only when no
  relative form exists, as across drives).
- `specs`: every spec the source held at the cloned state, by its approval key (its file's path from
  the project root, a part's under `members/<alias>/`, the key a lock records), each with its kind,
  its id and two design digests:
  - `source`: the digest of the spec as the clone copied it, read from the staged copy once its
    configuration is the clone's (a copied-in part sits at `<alias>` and keeps its
    `members/<alias>/` key) and before any spec changes, so it cannot drift from what was copied.
  - `start`: the digest of the clone's spec as the clone wrote it, after depth, language and linkage
    were applied. Dropping linkage never moves a digest, since linkage is outside the design view,
    so `start` differs from `source` only where the depth, the language or an L1 rewrite changed the
    spec. A spec the depth dropped has no `start`.
- `toReview`: the implementations the clone kept for review, each with the libraries it reaches.

Dropped specs and the review list stay visible after the findings are fixed. A method whose code
name is a reserved word in the new language is reported, not dropped.

The origin diff answers per spec, in disjoint lists:

- **Diverged here:** the clone's current digest differs from `start`, and the source did not move
  the spec.
- **Moved at the source:** the source's current digest differs from `source`, and the clone did not
  move the spec. **Removed at the source** is the same with the spec gone from the source.
- **Both:** the spec moved on both sides since the clone, whichever side removed it, or both sides
  added it with different digests. These are the specs to reconcile by hand.
- **Added here / removed here / added at the source:** keys that moved on one side only. A spec both
  sides added alike, with equal digests, counts as unchanged.
- **Dropped by the depth, then written back:** a spec the depth dropped that the author writes back
  under its old key is unchanged when it equals the source's version now, both when the source moved
  it since the clone, and added here otherwise.
- **Dropped by the depth** and **to review:** carried from `origin.json`.

Specs are compared by approval key. A spec moved to another file (a regroup) on either side reads
as removed under its old key and added under its new one.

The source side needs the source in reach. The diff reads the folder `origin.json` names, or the
caller's `--source` override (the source was moved or is checked out elsewhere). When no folder is
there, it holds no project, or the recorded folder holds a project whose id is not the one
`clonedFrom` names, the diff says why and lists only what moved in the clone. A folder named with
`--source` is read whatever its project's id, so a source renamed since the clone stays readable;
the diff names the id it found. A hosted source is phase 5.

The field view (`--fields`) compares each moved spec's design view in the source now with the
clone's now, with the field diff the review cockpit uses. It needs both sides readable. What the
clone itself rewrote always shows: the L0's `targetLanguage` after a language change, and an L1's
`designDepth` or cleared `targetLanguage` override.

The diff never writes anything. Merging a change from the source is the author's work, done
through the usual tools. A project without `clonedFrom` is refused, and so is a clone made before
clones recorded their origin.

### Depth

`depth: interfaces | implementations` (default `implementations`):

| depth | keeps | sets `rules.designDepth` |
|---|---|---|
| `interfaces` | L0-L3 and the types; every L4 and its L5 are dropped | `interfaces` |
| `implementations` | everything | unchanged |

Under `interfaces`, the clone validates cleanly at once, because the ladder stops expecting L4s.
A subsystem's own `designDepth` takes precedence over the project's, so each L1 that states a
deeper effective depth has it set to `interfaces` in the clone. A source or subsystem already at
`components` keeps that depth.

`components` depth (L0-L2 only) is left out: no one has asked for it. The ladder makes it a
one-line addition if someone does.

### Implementations bound to a stack: kept, and listed for review

A clone keeps every implementation its depth keeps. Its plan lists each kept implementation that
reaches a catalogue system of kind `library`, with those libraries: the implementations whose
steps may name a mechanism of the old stack. The list is printed by `wairon clone` and
`--report`. It is left out when the clone keeps linkage, since that clone shares the source's code
and so its stack. An `api`, a `partner`, a `tool` or a `runtime` entry never puts an
implementation on the list: the first three are reached across a boundary any language crosses,
and a runtime entry is the language's everyday library, never a design seam. The `reaches` stay
as they were. Changing them is part of the rework, and while they stay the leakage rules keep
policing the library's tokens.

#### Measured: dropping stack-bound L4s (2026-12-13)

The first proposal was a third depth, `portable`, that dropped every L4 reaching a `library`.
Before it became design it was measured on three trees. Each L4 was classified by hand, blind to
the rule, as one of three classes:

- **portable**: the steps hold in any stack;
- **mixed**: portable, but a few steps name a library's mechanism;
- **stack-bound**: the steps must be rewritten for another stack.

| tree | L4s | stack-bound | mixed | rule drops | right drops | wrong drops | missed |
|---|---|---|---|---|---|---|---|
| wairon (TypeScript) | 366 | 1 | 11 | 4 | 1 | 3 | 0 |
| waffler_core (Rust) | 428 | 1 | 10 | 2 | 0 | 2 | 1 |
| .NET 9 + EF Core sample | 13 | 2 | 8 | 9 | 2 | 7 | 0 |

- **Wrong drops.** The rule's wrong drops were:
  - a zip reader and two YAML readers in wairon;
  - two libloading hosts in waffler;
  - in the .NET sample: a minimal-API Portal, the EF-backed Repository and Query, a Polly-retrying
    carrier Adapter, a QuestPDF label renderer, and a MassTransit publisher and consumer.

  In every case a library in `reaches` meant that one step used it. It did not mean the design
  depends on it.
- **The one miss.** It was waffler's Rust C-ABI guest. A language feature binds it, not a library,
  so no catalogue entry could flag it.
- **Even the truly stack-bound L4s held portable design.** The EF Store's unique index on
  (customer, reference) and its concurrency token are examples, and so is the TypeScript
  analyzer's list of the facts it reads. Dropping them throws away design that a rewrite needs.

The pass criterion was no wrong answers, or only ones a catalogue entry the author would add anyway
fixes. The rule failed it: its wrong answers come from the catalogue entries themselves.

The alternatives were weighed on the same trees:

- **A design-shaping tag on catalogue entries** (only `efcore` and `typescript-compiler` tagged).
  It still dropped the .NET sample's mostly portable Repository and Query.
- **A declared field on the L4.** It is right by construction. But it is a second fact that can
  drift from `reaches`, and it asks every author to judge every L4.
- **Keeping every L4 and listing the library-reaching ones.** It makes no wrong drops. Its list
  holds every stack-bound L4 that any rule could find. Authors declare nothing.

Keeping every L4 was chosen (2026-12-13). The inputs (the extraction and the hand classifications)
were kept with the measurement session, not in the repository. Two of the trees are not this
repository's.

### Language

`language: <name>`, optional. It is compared with the source's L0 `targetLanguage` trimmed and
case-folded (a source L0 naming no language is read as typescript, the language the validator
judges it in), so the same language changes nothing. A blank language is refused. When it differs:

- The clone's L0 `targetLanguage` is set to the new language. Every L1 override of
  `targetLanguage` naming another language is cleared, and the plan lists each one with the language
  it overrode, so an L1 that really is another stack (a web front end in a .NET project) can be set back by hand.
- **Code linkage is dropped on every spec**, because no file it names exists in the new project.
  A language change asked together with `keepLinkage` is refused: such a clone would share the
  source's code, and none of that code is in the new language. With the language unchanged,
  linkage is dropped as well when the destination is a different folder; with `keepLinkage` it is
  kept for a clone that is meant to share the code.
- **Method names are kept.** A contract's method names are neutral: the project keeps its own
  casing (`rules.naming.methods`, else the casing its methods already use), whatever language
  realizes it, and code is matched by the name rendered in each source file's language
  (`methodCodeName`: add_parcel in Rust, AddParcel in C#). So a language change renames nothing.
  A method, parameter or field name the new language reserves is reported by the clone's
  validation. A word the language cannot escape (Rust `self`, `crate`) is `RESERVED_IDENTIFIER`, an
  error in the to-do list, and the human picks the name. A word it can escape (Rust `match`, which
  the code spells `r#match`; C# `@class`) is the notice `RESERVED_IDENTIFIER_ESCAPED`, which the
  clone prints with its to-do list after a language change, so the author can choose to rename.
  `--report` lists neither: it validates nothing.
- Narrative steps that use a construct the new language lacks already raise their finding. The clone
  reports them and does not rewrite them.
- Briefs, the type mapping and the code names follow the new L0 language at once; nothing else is
  rewritten for it.

### What else travels

- **Parts** travel with the project: they are its own subsystems in other folders. Today's export
  skips contained parts (`inspectChainedRoots` lists only roots with project content), so
  `remote push`, `remote pull` and hosted import lose them. Phase 1 fixes the export to pack them.
  A part kept outside the project (a sibling folder, or a git part) is brought into the clone as a
  contained part at `<alias>/`:
  - it declares no `partOf`, because a contained part may not;
  - its linkage is dropped like the rest;
  - it never shares the source's folder.

  A git part that is not fetched locally is refused by name. The clone does no network fetch.
- **Project members** and **externals** keep pointing at the same producers.
  - A contained project member, with its own id and lock, is not copied. The clone points at the
    source member's folder instead, as a referenced member.
  - A relative location is kept only when it lands inside a `.wai` the copy carries. Any other is
    rewritten relative to the destination, pointing at the source's folder, or refused when it
    cannot be written relative.
  - Externals keep their pins.
- **The debt register** (`rules.conformance.carried`) is emptied when linkage is dropped, because it
  was measured against the source's code.
- **The catalogue** travels. A shared catalogue folder named in `project.yaml` keeps pointing at the
  same folder.
- **Rules, practices, packs and `context/`** travel.
- **`lint.allow` entries** travel with their specs and lose their `evidence`, which was measured
  against the old code. Without `--keep-linkage`, an allow of a code finding (a code whose rule
  judges code) is dropped too: it records a decision about code the clone does not carry, and kept,
  it would silence a finding about code written later. The first smoke clone of wairon itself kept
  them and showed 31 stale-allow warnings, so `validate --ci` failed on a fresh clone. Allows of
  design codes always travel. At depth interfaces 18 design allows still went stale: UNUSED_METHOD
  and UNUSED_COMPONENT are skipped below depth implementations, and REMOVABLE_FORWARDER and
  INCOHESIVE_METHODS are judged from narratives the clone left out. The validator now reports an
  allow whose code cannot be judged there (by the depth gate, or without narratives) as
  UNJUDGED_LINT_ALLOW, a notice to keep, for every project, so a design cut back to its contracts
  keeps its decisions for when it is taken deeper again.
- **Never copied:** the lock, derived outputs (`generated/`, `docs/`), and machine-local state
  (`.local/`: review records, the dev server record and approved views; write locks; transaction
  journals). No archive carries machine-local state: push, pull and hosted import leave it out too.
- **A specs folder outside `.wai`** (`paths.specsDir`) is refused by name, because the export packs
  only `.wai`.
- **A failed clone** leaves the destination as it was, and removes the folder when the clone created
  it. The commit is all-or-nothing within the process: a failed move puts back what already moved.
  A process killed mid-commit is not covered.
- **The destination's parent folder must exist.** The clone creates only the destination folder
  itself, and removes it again on failure.
- **Existing design is never deleted without a backup.** A clone refuses a destination where any
  root it would commit already holds authored design. A plain import decides the backup per root.
- **`--report`** writes nothing in the source or the destination. It derives the plan from the
  source. Reading the source, as every command does, may still fill the shared git cache with a
  pinned git part not fetched yet.

### Surfaces

- **Local:** `wairon clone <destination> --id <id> [--depth …] [--language …] [--keep-linkage]
  [--report]`. It is the human's command, run from the source project. `--report` prints the plan
  without writing anything. There is no MCP tool locally, because a session's tools are rooted at
  one project and a clone writes outside it.
- **Hosted:** `sdd_host_clone_project { sourceProjectId, id, ownerUnitId, depth?, language? }`.
  - The caller needs `project:read` over the source.
  - The new project goes through the same execute-or-request flow as `sdd_host_initialize_project`
    (`project:create` over the unit, pack policy).
  - On approval, the transformed tree is imported into the new record, and the lock is never
    carried over.
  - It is audited as `project.cloned`, naming the source.
- **Origin diff:**
  - `wairon origin diff [--source <path>] [--fields]` for the human;
  - `sdd_origin_diff` for the agent, read-only: locally in phase 4, on the hosted data plane in
    phase 5.
- **Web UI:**
  - The hosted project page gets a **Clone** action on `sdd_host_clone_project`'s call, with id, unit,
    depth and language.
  - The dev page and the hosted project page show an **Origin** panel with the origin diff when the
    project has `clonedFrom`.

## Decisions (2026-12-12)

All of this ships in the v7 stable release, delivered in phases. Each phase is designed, reviewed,
locked and implemented before the next one starts.

The first two choices below are the preferred starting points, not settled answers. Each is tested
in its phase. When the test shows a choice does not hold, the phase changes it, and the change is
recorded here.

1. ~~A stack-bound L4 is derived from `reaches` and dropped at a `portable` depth.~~ **Changed
   2026-12-13:** measured on three trees (see "Measured: dropping stack-bound L4s"), the rule made
   15 drops and 12 were wrong. A clone keeps every L4 and lists the ones that reach a library for
   review. There is no `portable` depth.
2. ~~A language change recases methods through the rename machinery.~~ **Changed 2026-12-13:**
   measured on the sibling trees, the Rust projects store about 1,750 snake_case method names, so
   any forced casing meant mass renames. Contract names are neutral instead: the project keeps its
   own casing, and code is matched by the name rendered per language. A language change renames
   nothing.
3. **Everything listed above is in v7.**

## Phases

1. **Core clone (local).**
   - Depth `interfaces | implementations`.
   - New id, no lock, code linkage and allow evidence dropped.
   - `clonedFrom` recorded.
   - The `wairon clone` command.
2. **Review list.** The clone's plan lists each implementation it keeps that reaches a catalogue
   system of kind `library`, with those libraries, unless the clone keeps linkage. `wairon clone`
   and `--report` print it. The measurement that replaced the portable depth is above.
3. **Language.** The `language` option and reserved-word reports; names are neutral (no recasing).
   It is tested on clones from TypeScript to Rust and to C#: the clone validates the same as the
   source, and its briefs render each method in the new language.
4. **Origin.** `.wai/origin.json`, and the origin diff through `wairon origin diff` and
   `sdd_origin_diff`.
5. **Hosted and web.** `sdd_host_clone_project`, `sdd_origin_diff` on the hosted data plane (a
   hosted source in reach), the hosted Clone action, and the Origin panel on
   the dev page and the hosted project page.

## Phase 5: hosted and web

### Where a source is

`origin.json`'s `source` is a location in the grammar members and externals already use:

- a path, relative to the clone (absolute only when no relative form exists), written by a local
  clone;
- `hosted:<record id>`, written by a hosted clone. A hosted project's folders are server-internal
  and isolated, so a hosted clone never records a path.

A hosted clone passes `copyInto` its hosted records: the source's record id and the record id of
each member project registered beneath it, by its path. With them the clone records no server path
anywhere:

- the origin record names the source `hosted:<source id>`;
- a contained project member the copy leaves out is declared `hosted:<its record id>`, where a
  local clone declares the path to the source's member folder; a member with no record refuses
  the clone;
- every other location a local clone rewrites as a path from the destination (a relative external,
  catalogue or legacy pack path outside the copy) refuses the clone instead.

Without hosted records a clone records relative paths, as in phase 4.

### The origin diff reads a location

- `hosted:<id>` is read through the request's hosted record lookup, the one a `source.hosted`
  external uses. The lookup answers only a record the caller's credential covers and may read
  (`project:read`), and answers unknown and unreadable alike, so the diff never says whether a
  record exists. Outside a hosted request there is no lookup, and the source is unreached with
  that reason.
- A path is read only outside a hosted request. Inside one (a hosted request, or the dev server's
  MCP endpoint, which runs under the same binding) a path is never read: the source is unreached,
  with the reason that a hosted project reaches another root only by a `hosted:` location. This
  holds for the record's path and for a caller-named `source` alike, so a caller can never point
  the diff at a server folder.
- The id check is unchanged: the record's location must hold the project `clonedFrom` names; a
  location the caller names is read whatever its id, and the id found is reported.
- The report names the source as the folder for a path read outside a hosted request, and
  otherwise as the location as written. Inside a hosted request a path is never resolved, so
  neither the report nor its reason ever names a server folder.
- A clone's `hosted:` member, like any `hosted:` reference, resolves only for a caller who may read
  that record. A token narrowed to the clone alone does not reach it; the member is reported
  unavailable, as for any record outside the token's reach.

`sdd_origin_diff` is then served on the hosted data plane as a read (`project:read` over the bound
clone; the source needs its own `project:read` through the lookup).

### `sdd_host_clone_project`

`{ sourceProjectId, id, ownerUnitId, depth?, language? }`, a project lifecycle tool beside
`sdd_host_initialize_project`, with the same execute-or-request flow:

1. The caller is authenticated; the id is in the grammar and unused; the owner unit is named.
2. The caller needs `project:read` over the source. An unknown and an unreadable source get the same
   refusal. The source's packs are then evaluated against the pack policy, as an init's request is:
   in `block` mode a non-compliant clone is refused before it runs or files a request, and in
   `warn` mode the findings go into a pending request's summary, so its decider sees them, as an
   init request carries its own. A required pack the source lacks
   is no violation: the clone installs it.
3. `project:create` over the unit decides: `yes` runs the clone now, `no` refuses, `approval` files
   a pending request of kind `project:clone`. Like a `project:init` request it carries no project,
   so only an instance admin decides it; the requester's read over the source was checked when it
   was filed, and the admin's approval is the authority the later run uses.
4. Running it (now, or when the request is approved):
   - The pack policy is evaluated again, since it may have changed while a request waited. In
     `block` mode a non-compliant clone is refused.
   - The new record is reserved first, with an empty folder, and placed in the owner unit, so its
     id is taken for the whole run, as an init takes it. No tree is bootstrapped in it.
   - The clone runs from the source's folder into that empty folder, with the hosted records,
     under a binding whose record lookup answers no record. A part the source reaches by a `../`
     or git location is therefore refused, never read from the server's disk.
   - When the clone fails, the record is released (its placement, its record and its folder) and
     the clone's failure is raised.
   - The policy's required packs the clone lacks are installed. One the instance cannot resolve is
     named in the answer (or, for an approved request, in its execution summary) and in the
     audit, never silently skipped. The default packs and the profile
     selection of a new project are not applied: the clone's packs and type are the source's.
   - The lock is never carried (the clone is never locked), and `project.cloned` is audited,
     naming the source, the depth and the language.
5. The answer names the new record, the plan applied and the packs installed. No server path is
   in it: the plan's paths are relative to the project, and its relocations are `hosted:`
   locations.

The local clone's `keepLinkage` and `dryRun` are not offered hosted: hosted projects hold no code,
and the plan is answered after the clone.

### Web

- **Hosted project page.** A **Clone** action in the page header opens a form with id, unit, depth
  and language, and calls `sdd_host_clone_project` through the page's MCP bridge. It shows a
  completed clone with a link to the new project, or the pending request.
- **Origin tab.** The hosted project page and the dev page get an **Origin** tab when the project
  has `clonedFrom`. The project's config view (hosted) and the dev status (dev) carry `clonedFrom`,
  so the tab is decided without computing a diff.
  - Hosted, the tab calls `sdd_origin_diff` with `fields` through the MCP bridge.
  - The dev page cannot use its MCP endpoint, which reads no path. It gets a route,
    `GET /web/dev/origin`, that runs the diff at the served project's root outside the hosted
    binding, so the recorded path is read as the CLI reads it.
  - The tab shows the source and its reach, the lists, the review list and, per moved spec, its
    field changes.

## Not proposed

- Translating narrative prose or code. A clone carries the design, and code is realized again from
  briefs.
- Keeping a clone in sync with its source. That is a family relation (an external, or a shared
  abstraction published with role `implement`), not a copy.
