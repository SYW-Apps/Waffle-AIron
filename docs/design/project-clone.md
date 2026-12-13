# Project clone: one design, several realizations

Status: agreed, 2026-12-12 (decisions at the end). The specs follow on feat/v7-doctrine-drift.

## Why

A team builds the same system in more than one stack, or moves it to a new one: .NET with Entity
Framework today, Rust later. The design above the code is meant to carry over. The contracts (L3),
the types, and the orchestration (an Orchestrator's L4 and its L5 steps) do not depend on the stack.
What does depend on it sits behind a contract: a Store realized on Entity Framework, a Portal bound
to ASP.NET. The contract is the swap point. A clone should keep everything above it and leave the
stack-bound realizations behind, so the new project starts with its design and a list of what to
realize again.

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
`lock.json`, it records rather than designs). For every spec the clone kept, it holds two design
digests:

- `start`: the digest of the clone's spec as the clone wrote it, after depth and linkage were
  applied.
- `source`: the digest of the source spec at the cloned `stateId`.

It also lists the specs the clone dropped, each with its reason: depth, or stack-bound (with the
library it reaches). A method whose code name is a reserved word in the new language is reported,
not dropped.

The origin diff answers per spec:

- **Diverged here:** the clone's current digest differs from `start`. The clone changed it.
- **Moved at the source:** the source's current digest differs from `source`. This needs the source
  in reach: a local path, or a hosted project the caller may read. When the source is out of reach,
  the diff says so and lists only what moved in the clone.
- **Both:** the spec changed on both sides since the clone. These are the specs to reconcile by
  hand.
- **Dropped:** carried from `origin.json`, so the realization work stays visible after the
  findings are fixed.

A field-level view uses the same field diff the review cockpit uses, when both sides are readable.
The diff never writes anything. Merging a change from the source is the author's work, done
through the usual tools.

### Depth

`depth: interfaces | portable | implementations` (default `implementations`):

| depth | keeps | sets `rules.designDepth` |
|---|---|---|
| `interfaces` | L0-L3 and the types; every L4 and its L5 are dropped | `interfaces` |
| `portable` | as `implementations`, minus every stack-bound L4 (see below) | unchanged |
| `implementations` | everything | unchanged |

Under `interfaces`, the clone validates cleanly at once, because the ladder stops expecting L4s.
A subsystem's own `designDepth` takes precedence over the project's, so each L1 that states a
deeper effective depth has it set to `interfaces` in the clone. A source or subsystem already at
`components` keeps that depth.
Under `portable`, each component whose L4 was dropped is reported by the usual L4 expectations,
such as a missing implementation method. Those findings are the realization work left in the new
stack.

`components` depth (L0-L2 only) is left out: no one has asked for it. The ladder makes it a
one-line addition if someone does.

### Which L4 is stack-bound: derived from `reaches`

**Proposed rule:** an L4 is stack-bound when it reaches a catalogue system of kind `library`.
Everything else is portable.

- A library is code linked into the process, so it belongs to one language's ecosystem. Examples:
  Entity Framework, ASP.NET Core, serde, tokio.
- An `api`, a `partner` or a `tool` is reached over a boundary that any language can cross.

This means a stack-bound L4 says what binds it, which the leakage rules already ask for
(`EXTERNAL_LEAKAGE` and related findings). One fact stays in one place. The alternative is a
declared `platform:` field on the L4, which states a second fact that can drift from `reaches`: an
L4 marked portable that reaches Entity Framework.

What the rule asks of authors: a framework that shapes the code without being called through one
method (ASP.NET routing, an ORM's entity base classes) is reached all the same. It is listed as a
`library` in the catalogue and named in `reaches`. A Portal's framework handles are already code
linkage (`router`, `injectedParams`), and code linkage is dropped on a language change anyway.

An earlier conversation leaned towards declaring the binding. Deriving it is proposed instead
because the catalogue now exists (v7) and `reaches` is design inside the approval. A declared flag
would be the second spelling of one fact that the review checklist warns about.

### Language

`language: <name>`, optional. When it differs from the source language:

- The clone's L0 `targetLanguage` is set to the new language, and any L1 overrides are cleared.
- **Code linkage is dropped on every spec**, because no file it names exists in the new project.
  With the language unchanged, linkage is dropped as well when the destination is a different
  folder; with `keepLinkage` it is kept for a clone that is meant to share the code.
- **Method names are kept.** A contract's method names are neutral: the project keeps its own
  casing (`rules.naming.methods`, else the casing its methods already use), whatever language
  realizes it, and code is matched by the name rendered in each source file's language
  (`methodCodeName`: add_parcel in Rust, AddParcel in C#). So a language change renames nothing.
  A name whose rendered code name is a reserved word in the new language (`Match` becomes `match`
  in Rust) is reported, and the human picks the name.
- Narrative steps that use a construct the new language lacks already raise their finding. The clone
  reports them and does not rewrite them.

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
  - `wairon origin diff [--fields]` for the human;
  - `sdd_origin_diff` for the agent, locally and on the hosted data plane, read-only.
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

1. **A stack-bound L4 is derived from `reaches`**: it reaches a catalogue system of kind
   `library`. There is no declared field. Phase 2 tests this rule before it becomes design.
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
2. **Portable depth.** First, measure the derive rule: classify every L4 in at least three trees by
   hand as portable or stack-bound, then compare the rule's answers with that classification. The
   trees:
   - wairon's own tree;
   - a waffler tree;
   - a sample design of one service built on .NET with Entity Framework, with its persistence behind
     a contract.

   The rule holds when it has no wrong answers, or when every wrong answer is fixed by a catalogue
   entry the author would add anyway. Otherwise the alternatives are weighed on the same trees and
   the best one is designed:
   - a declared field on the L4;
   - a `stack` tag on catalogue entries;
   - a mix of both.
3. **Language.** The `language` option and reserved-word reports; names are neutral (no recasing).
   It is tested on clones from TypeScript to Rust and to C#: the clone validates the same as the
   source, and its briefs render each method in the new language.
4. **Origin.** `.wai/origin.json`, and the origin diff through `wairon origin diff` and
   `sdd_origin_diff`.
5. **Hosted and web.** `sdd_host_clone_project`, the hosted Clone action, and the Origin panel on
   the dev page and the hosted project page.

## Not proposed

- Translating narrative prose or code. A clone carries the design, and code is realized again from
  briefs.
- Keeping a clone in sync with its source. That is a family relation (an external, or a shared
  abstraction published with role `implement`), not a copy.
