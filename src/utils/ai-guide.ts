// ---------------------------------------------------------------------------
// AI Guide injection
//
// Injects a wairon usage guide into AI tool config files (CLAUDE.md,
// GEMINI.md) so the AI tool knows how to use wairon in this project.
//
// Injection is idempotent: the guide is wrapped in HTML comment markers and
// replaced if already present, so running it twice has no side-effects.
//
// Global scope:  ~/.claude/CLAUDE.md   or  ~/.gemini/GEMINI.md
// Local scope:   <project-root>/.claude/CLAUDE.md  or  <project-root>/.gemini/GEMINI.md
// ---------------------------------------------------------------------------

import { files } from '../io/index.js';
import * as os from 'os';
import * as path from 'path';
import { versionStamp } from '../core/stamp.js';
import { writeFile } from './fs.js';
import { projectConfigRepository } from '../config/project-config.js';
import { loadProjectExtensions } from '../core/extensions.js';
import { blockReaches } from '../models/pack-instructions.js';
import { practiceSections, resolvePractices } from '../models/practices.js';

export const GUIDE_MARKER_START = '<!-- wairon-guide-start -->';
export const GUIDE_MARKER_END = '<!-- wairon-guide-end -->';

// ---------------------------------------------------------------------------
// Guide content
// ---------------------------------------------------------------------------

/**
 * What the human runs: the CLI is never the assistant's to run, but the
 * assistant must be able to NAME the command that does what the human asks
 * (a Portal's OpenAPI document, an approval, a re-pin) instead of guessing it —
 * and to state the CI gate's verdict rule without asking for a run.
 */
const HUMAN_COMMANDS = `\
### What the human runs — recommend these, never run them
The \`wairon\` CLI is the human developer's tool: you never run it, but when the human asks for something only it does, tell them the exact command:
- \`wairon review approve\` — approve the design as it stands (the dev page's Approve button does the same); the agent then locks it with \`sdd_lock\`. \`wairon lock\` — lock it yourself (then commit \`.wai/lock.json\`); on a design an agent locked it ratifies the lock. \`wairon lock-check\` is the CI merge gate on that approval (\`--require-human\` also refuses an approval no human stands behind).
- \`wairon approval [--by human|agent] [--agent-review on|off] [--machine] [--reset]\` — who approves before an agent may lock, and whether an agent review comes first; per project, or for this machine.
- \`wairon validate --ci\` — the CI gate. It FAILS on any error and on any warning, except the draft-related ones (a \`DRAFT_*\` warning, or an \`UNUSED_COMPONENT\` on a draft or design component, in either case only while that spec has changed since the last approval, or before the first one); notices never fail it, nor do the advisory live-externals findings. Say so plainly — no run is needed to know it.
- \`wairon surface export --format openapi --portal <portal-id> --out <file>\` — a Portal's OpenAPI document (one per Portal); \`wairon surface diff\` — the public-surface changelog since the last approval; \`wairon export\` — the whole resolved design as one JSON document.
- \`wairon externals pin <alias>\` — re-pin an external once its uses are adapted; \`wairon externals status\` — the live compatibility gate (exit 1 incompatible, 2 not compared).
- \`wairon network declare\` — declare this project's network boundary (your tool for it is \`sdd_set_network\`).
- \`wairon member add | attach | detach | adopt | promote | demote | internalize | move | rename-alias | update\` — the human's twins of the member tools; their \`--report\` is your \`dryRun\`.
- \`wairon upgrade\` — move a project written by an older wairon major to this one (rewrites deprecated forms; \`--report\` shows the plan); \`wairon doctor --fix\` — finish unfinished transactions and repair signatures, type spellings and stale guides; \`wairon generate\` — refresh the generated guides, skills and context.
- \`wairon agent customize <id>\` — scaffold \`.wai/agents/<id>.md\`, guidance folded into every brief of that agent; \`wairon agent brief <id>\` — print a live brief.
- \`wairon status\` — readiness and approval; \`wairon diagram\` — architecture diagrams; \`wairon network flows\` — the allowed-flows matrix.
- \`wairon dev\` — a local web UI over this project: canvas, specs, findings. When the human asks for a visual or browsable view of the design, point them at it.`;

/** Groups: reasoned namespaces over subsystems, components and types; zero functional effect, but design. */
const TYPE_GROUP_FACT = `\
- **Groups**: subsystems, components and types may be organized in a tree of reasoned groups (\`sdd_add_group\` with what it holds, its intent and its responsibility; a spec's \`group\`; a group may name a \`parent\`, and the folders on disk mirror the parent chain). A group exists only when it can be reasoned: where no honest intent and responsibility can be written, the decomposition is reconsidered instead. A group has zero functional effect — ids stay bare and global, no reference resolves through it, and it publishes and hides nothing — but it is design, inside the approval, and a grouped spec's files live in its group's folder. Move a spec between groups by updating its \`group\` (its files follow); \`sdd_move_spec\`, \`sdd_rename_spec\` and \`sdd_delete_spec\` take \`kind: group\`.`;

/** Two facts an assistant got wrong in the trials: when injectedParams are set, and that plain JavaScript is checked. */
const LINKAGE_FACTS = `\
- **\`injectedParams\` are set when the code exists, by the implementer**: never declare them at design time. They name a parameter a framework imposes on written code (a request handle, a context) beside the contract's own; the implementer declares them with \`sdd_write_narrative\` (\`injectedParams\`) or \`sdd_update_spec\` once its code takes one, and removes a design-time guess its code does not take (\`UNUSED_INJECTED_PARAM\`) the same way — code linkage, no re-lock.
- **Plain JavaScript is checked too**: a JSDoc \`@typedef\` with \`@property\` lines declares a plain-JS shape, and in a binding module its field names are compared with the producer's type like a TypeScript interface's — add one rather than telling the human a \`.js\`/\`.cjs\` binding's fields cannot be checked.`;

const GLOBAL_GUIDE_BODY = `\
## wairon — Spec-Driven Development (optional)

If \`.wai/specs/\` exists, the wairon SDD workflow is active; otherwise ignore it. wairon does not orchestrate sessions — it equips yours.

### In SDD Projects:
- **Source of Truth**: All architecture lives in the spec tree under \`.wai/specs/\` (L0 System → L1 Subsystem → L2 Component → L3 Interface → L4 Implementation → L5 Narrative). It is the design of record: a design or plan written anywhere else is not the project's design until it is in the specs, and the lock is its approval, whatever other workflow runs beside it. Agent files under \`.claude/agents/\` are an opt-in generated view (\`rules.materializeAgentFiles\`) — never edit them; agents are served as live briefs.
- **Validation**: Conformance checks (stereotype rules, cycle checks, reference integrity) are run via the \`sdd_validate_tree\` MCP tool.
- **Operating Rules**:
  1. **Skills**: Use \`sdd-architect\` to design (and \`sdd-implement\`, \`sdd-narrative\`, \`sdd-auditor\`). Refer to project's local guide file for detailed constraints.
  2. **MCP Tools Only**: Author/validate specs *only* via \`sdd_*\` tools (e.g. \`sdd_initialize_system\`, \`sdd_validate_tree\`).
  3. **No CLI Exec**: Do not run the \`wairon\` CLI (human tool). Use MCP tools \`sdd_validate_tree\` and \`sdd_get_status\` instead.
  4. **Delegation**: Delegate implementation via the \`sdd-delegate\` skill — live agent briefs (\`sdd_get_agent_brief\` MCP tool / \`wairon-agent://\` resource) are composed per call and always current; no session restart. Generated agent files are an optional materialized view of the same topology. User-owned per-agent guidance may live in \`.wai/agents/<agent-id>.md\` (folded into every brief; scaffold via \`wairon agent customize <id>\`).
  5. **Design First, then approval**: Complete the spec and pass \`sdd_validate_tree\`, then hand it to the human to approve (\`wairon review approve\` or the dev page's Approve) and lock it with \`sdd_lock\` before writing code. Approval is the lock record (\`.wai/lock.json\`), not a spec's \`status\` — the lock does not rewrite statuses; \`sdd_get_status\` reports the approval state. Code linkage (\`sourcePath\`, \`symbol\`, \`simPath\`, …) is not part of the approval: declare planned source paths at design time, they cost no re-lock.
  6. **Prose is design; linkage is not**: an L4/L5 prose change — an implementation's or a method's description, intent or narrative step text — IS a design change: it re-opens the approval, so a new approval and lock are owed before code is implemented against it (an implement step asked for in the same turn as a prose edit waits for them; sequence spec turn → approve and lock → code turn). Only code linkage is outside it. A member's \`description\` in project.yaml documents the family and is outside the approval too (no re-lock): change it with \`sdd_update_member\`, never by editing project.yaml.
  7. **Consistency**: Code must match L3 interfaces and L5 narratives exactly. If the spec is wrong, stop and update the spec.
  8. **Members & References**: A project may declare **members** in its \`.wai/project.yaml\` \`members\` (create one with \`sdd_add_member\`). A **part** (the default) stores some of this project's subsystems in another folder or repository: local ids, this project's lock. A **project** member is an independent boundary with its own spec tree and lock, designed from its own root. Reference what another project exports as \`alias::name\` (the alias is a member or a declared external, the name a public name of its L0 export table); an id without \`::\` is local. A leading \`::\`, \`super::\`, member paths and an L1 subsystem carrying \`projectPath\` are wairon 5 forms: they are read only while \`wairon upgrade\` rewrites a tree wairon 5 wrote, and refused anywhere else.
  9. **Reachability**: every Portal verb is reached by a modelled caller or declared an entry (\`invokedBy: { kind: entry }\`) for real callers outside the design — never an entry invented to silence a finding.

### Code linkage facts
${LINKAGE_FACTS}

### Groups
${TYPE_GROUP_FACT}

${HUMAN_COMMANDS}`;

const LOCAL_GUIDE_BODY = `\
## Wairon — Spec-Driven Development (you are operating inside it)

This project uses **wairon**. System specs live under \`.wai/specs/\` (L0 System → L1 Subsystem → L2 Component → L3 Interface → L4 Implementation → Narrative); agent topology and code are derived from it.

**Do NOT search files or read agent configs to learn about wairon or SDD. Use the context here and the \`sdd-architect\` skill to start.**

**Your first move: call the \`sdd_get_status\` MCP tool** (or \`wairon/sdd_get_status\`) to see the spec tree. Do not parse files or run CLI commands manually. If no \`sdd_*\` tools are available, this folder is not the root of the project this guide came from — say so instead of guessing.

### What holds here, whatever else you use
- **The spec tree is the design of record.** A design, plan or decision written anywhere else — a conversation, a document, another tool's plan — is not this project's design until it is in the specs.
- **The lock is the approval.** Implement only an approved design; a design change waits for the human's approval and the lock before code follows it.
- **A design gap goes back to the specs.** When implementing finds something the design must decide — a responsibility, held state, a contract — stop, change the specs, and get the change approved before the code takes it. A detail the design leaves open is the implementer's to choose.

### How you operate
- **To design/modify specs**: Use **\`sdd-architect\`** skill (in \`.claude/skills/\` or \`.gemini/skills/\`).
- **Manage specs via MCP tools only** (namespaced if needed; do not edit specs manually): author with \`sdd_initialize_system\`, \`sdd_add_subsystem\`, \`sdd_add_component\`, \`sdd_define_interface\`, \`sdd_set_endpoints\`, \`sdd_write_narrative\`, \`sdd_add_type\`, \`sdd_add_group\`, \`sdd_set_public_interfaces\`, \`sdd_update_spec\` (a granular delta, with \`dryRun\`) and \`sdd_delete_spec\`; rename and move with traces with \`sdd_rename_component\`, \`sdd_rename_method\` (with \`dryRun\`: it names the consumers a renamed verb breaks), \`sdd_rename_param\`, \`sdd_rename_type\`, \`sdd_rename_field\`, \`sdd_rename_spec\` (a contract, an implementation or a type group on its own) and \`sdd_move_methods\`; derive structured params for methods that carry only a prose signature with \`sdd_derive_params\` (a dry run unless asked; adopting re-opens the approval); and move a component, a type or a type group to another subsystem with \`sdd_move_spec\` (every one with \`dryRun\`; \`sdd_delete_spec\` and a contract method removed through \`sdd_update_spec\` name the consumers they break, as the renames do; a producer rename's or removal's impact covers this family only: when asked who is affected, pass \`search: [<folder holding sibling checkouts>]\` to the dryRun or to \`sdd_list_consumers\`, never answer "no consumers" from a run without it, and say what was searched); read with \`sdd_get_status\`, \`sdd_get_spec\`, \`sdd_validate_tree\`, \`sdd_get_agent_brief\`, \`sdd_get_network_flows\` and \`sdd_explain_flow\` (the network), \`sdd_list_consumers\` and \`sdd_surface_diff\` (who uses this project's exports, method by method, and what its public surface changed since the last approval), \`sdd_search_specs\` (where is X designed, which spec holds this file or symbol), \`sdd_find_references\` (who uses X, what breaks if it changes), \`sdd_get_externals_status\`, \`sdd_pack_impact\` and \`sdd_origin_diff\` (in a clone: how it and its source moved since the clone); list and pick this session's practices with \`sdd_use_practices\` (briefs fetched afterwards carry them); the network with \`sdd_set_network\`; the project's configuration with \`sdd_update_rules\` (a rule set below its default severity needs a reason, and every run reports it), \`sdd_carry_findings\` (the conformance debt register) and \`sdd_configure_project\` (its own settings); externals with \`sdd_add_external\`, \`sdd_update_external\`, \`sdd_pin_externals\` and \`sdd_remove_external\`; the catalogue of external systems the design reaches (\`reaches\` on an L4) with \`sdd_set_external_system\` and \`sdd_remove_external_system\`; the family's shape with the member tools below. The legacy topology tools \`getAgent\`, \`getProjectConfig\`, \`listAgents\`, \`listDomains\` and \`validateTopology\` read the generated agent registry only.
- **Growing a system — subsystems → parts → projects**: boundaries are earned. Start with subsystems in one folder. A piece that needs its own folder or repository but stays the same system is a **part**: declared in \`.wai/project.yaml\` \`members\` by one location key (\`scheduler: services/scheduler\`, \`admin: ../admin\`, \`payments: git@host:acme/payments.git#<commit>\`; long form \`{ source, as, description }\`), its subsystems this project's own — local ids, this project's lock. \`sdd_add_member\` creates a part by default (\`as: project\` for a project) and \`sdd_externalize_subsystem\` moves a subsystem into one. A **project** is an independent boundary — its own id, exports, lock — reached as \`alias::name\`; make one only when it needs its own team, release, approval or public surface: \`sdd_promote_member\` (\`sdd_demote_member\` back). What a member is follows from its content (an id, an L0 or a lock make a project).
- **Members & cross-project references**: relocate a member with \`sdd_move_member\`. Set or clear its documenting description with \`sdd_update_member\` (outside the approval: no re-lock). Every other change of the family's shape is a **family migration**, each with \`dryRun\`: promote/demote, make an existing project a member with \`sdd_attach_member\`, take one out and back with \`sdd_detach_member\` / \`sdd_adopt_member\`, rename a project's id with \`sdd_rename_project\` or an alias with \`sdd_rename_member_alias\`, move a subsystem into a part with \`sdd_externalize_subsystem\` and fold a member back in with \`sdd_internalize_member\`. Run it with \`dryRun: true\` first and show the plan (the human's CLI calls the same plan \`--report\`); applied, it writes every project it touches or none, and never locks — it names the projects to re-lock. A project member is never a subsystem of its parent: it has its own \`.wai/\` tree and is designed from its own root — its specs, its L0 export table and its \`project.yaml\` are written by a session opened in that member's folder (its own guide and \`.mcp.json\`), and the tools here refuse such a write naming that folder.
  - **\`alias::name\`**: An id without \`::\` is local to the project that writes it. Anything another project provides is referenced as \`alias::name\` — the alias is one of your members or declared \`externals\`, the name a public name in that project's L0 export table. A reference to something it does not export is reported (\`EXTERNAL_NOT_EXPORTED\`). The gate checks that the component, method and types you name are exported; a step states no fields, so what a call sends stays yours to compare, except in a TypeScript or JavaScript binding module named in an implementation's \`bindings\`.
  - **An older wairon major**: a tree written by an older wairon major is moved by \`wairon upgrade\`; this release reads only its own major's forms.
- **Do not run the \`wairon\` CLI**: Use \`sdd_validate_tree\` and \`sdd_get_status\` instead of CLI commands — and name the human's command when they ask for what only it does (see *What the human runs* below).
- **Handoff to implementation**: Once design is complete and validates cleanly, present your summary to the human first — what changed, what to look at and how to approve — since nothing you write reaches them while a call runs; then wait with \`sdd_await_review\` (it returns when the lock may run, with the human's or the reviewing agent's answer, or after a bounded wait — 5 minutes by default, 30 at most — with what is still missing). A wait that ends unapproved is a normal outcome, not a failure: end your turn, and lock when the human says it is approved. The human approves the design as it stands with \`wairon review approve\` or the dev page's Approve button (the page lists the changed specs and has copy buttons that give a node, an edge, a method or a step as a reference to paste back to you); you then lock it with \`sdd_lock\`, which refuses while the design moved after the approval. With agent review on, a reviewer with fresh context reviews first and records its verdict with \`sdd_review\` (it counts whichever session recorded it; the review records its session, shown beside its findings): before waiting, start the reviewer yourself — the setting is the human's standing request for a review, so never ask them whether or how. Hand a subagent only the handoff (\`Use the sdd-review skill to review the design of project <id>. Intent of this change: <one or two sentences>.\`; a reviewer whose skill list lacks sdd-review reads \`wairon-skill://sdd-review\`); on \`changes\`, fix the findings and start a new reviewer, and bring a finding you dispute to the human. When the review series stops (it reached the round cap, or its last three rounds all had blocking findings and their count did not fall), start no other reviewer: bring the ledger to the human, who decides how to go on. A review records against the project its session's wairon connection is rooted at, so a member project is reviewed from a session opened at that member's root. Only where the AI tool has no subagents, show the handoff to the human to paste into a fresh session opened in this project (same wairon connection). Who approves and whether an agent review comes first are settings (\`wairon approval\`, per project or per machine); a lock taken under an agent's approval stays unratified until the human runs \`wairon lock\` on the same design (\`wairon lock-check --require-human\` is the CI gate for that). The human may also lock themselves: *"The specs are complete and validate. Please approve them (\`wairon review approve\` or the dev page's Approve) so I can lock them, or run \`wairon lock\` yourself, and commit \`.wai/lock.json\`."* The lock records the approval; it does not rewrite spec files or their \`status\`. In a family, each project that changed is locked at its own root, members first; a parent's approval never records a member's. No session restart is needed after the lock — delegate implementation right away via the \`sdd-delegate\` skill.
- **Stages — a locked design is released by promotion**: a project with stages (dev, then the ones above it) promotes a locked design upward; \`sdd_stage_versions\` reads every stage with the version it holds and its versions newest first, and \`sdd_promote_stage\` promotes a git-less project's stage (\`dryRun\` writes nothing; \`version\` puts back one the stage held before; \`reason\` promotes past consumers it breaks). It is refused unless dev's lock holds, and under approver human it answers its dry run only (a human runs \`wairon promote <stage>\`). With git a stage is a branch: promotion is a pull request gated by \`wairon stage check <stage>\`, which is the human's tool. Without git, dev's history is wairon's: \`sdd_checkpoint\` takes (\`take\`), lists and removes named copies of dev's design (a family root's members' too), and \`sdd_reset_dev\` resets dev to a checkpoint or a released version (\`<stage>@<n>\`), refused while dev holds changes no checkpoint holds unless \`discard\`; the lock record comes back with the design, and each project answers its approval — current, or stale or absent, when a new approval is owed (\`dryRun\` writes nothing). With git a checkpoint is a commit and a reset is a hotfix branch.
- **Approval, not status**: a design is ready to implement when it is APPROVED — \`sdd_get_status\` reports the approval state (approved, or which specs changed since), and \`wairon lock-check\` gives the same verdict in CI. A spec's \`status\` (draft/design/complete) is authoring readiness only; never wait for it to become \`complete\`. It is left out of the approval, so promoting a status never reopens an approved design.
- **Prose is design; linkage is not**: an L4/L5 prose change — an implementation's or a method's description, intent or narrative step text — IS a design change: it re-opens the approval, so a new approval and lock are owed before code is implemented against it (an implement step asked for in the same turn as a prose edit is refused until the design is approved and locked again; sequence spec turn → approve and lock → code turn). Only code linkage is outside it. A member's \`description\` in project.yaml documents the family and is outside the approval too (no re-lock): change it with \`sdd_update_member\`, never by editing project.yaml.
- **Code linkage is not approval**: the lock approves the DESIGN. Where it is realized — \`sourcePath\`, \`symbol\`, \`exportedVia\`, \`simPath\`, \`injectedParams\`, conformance tiers, timestamps — is outside the approved digests, so setting or changing it never asks for a re-lock. Declare each implementation's planned \`sourcePath\` at design time: a named file not written yet is \`SOURCE_FILE_PLANNED\` (a notice), at method level as at implementation level; once the component's realization begins (any file it names exists), a contract method naming no file is \`METHOD_SOURCE_PATH_MISSING\` (warning) and one its existing file does not hold is \`UNREALIZED_METHOD\`. \`rules.conformance.requireCode: true\` makes the planned and unlinked notices errors. Briefs fence planned files, marked \`(planned — create it)\`.
${LINKAGE_FACTS}
${TYPE_GROUP_FACT}
- **Externals — the pin gates, live drift is visible**: declare a project this one consumes with \`sdd_add_external\` (alias, and a source \`../sibling\`, \`hosted:<id>\`, \`<git url>\` or \`<git url>#<commit>\`) — never by hand-editing \`.wai/project.yaml\`; it is checked against the producer and pinned. Name the producer's stage to pin with \`stage\` (\`sdd_add_external\`, \`sdd_update_external\`: it is pinned from the version that stage holds). Change its \`use\` imports, or its location (\`source\`), with \`sdd_update_external\` and remove it (declaration and pin together) with \`sdd_remove_external\`. A name the producer exports to a narrower audience (\`project\` < \`department\` < \`instance\` < \`partner\` < \`external\`) than this project is read at is refused, naming both. The owner's gate judges every external against its pin. \`sdd_validate_tree\` and \`sdd_get_status\` also compare each external with its LIVE producer, offline, as ADVISORY findings (\`advisory: true\`): \`EXTERNAL_LIVE_INCOMPATIBLE\` (a used member changed, was renamed — the new name is given — or is gone), \`EXTERNAL_DRIFTED\`, \`EXTERNAL_LIVE_UNCOMPARED\`. They never make the tree invalid or fail \`--ci\`; the fix is to adapt the uses, then ask the human to re-pin (\`wairon externals pin <alias>\`). A git producer is compared live only by \`wairon externals status\` — the opt-in live CI gate (exit 1 incompatible, 2 not compared, 0 otherwise).
- **To implement code**: Delegate via the \`sdd-delegate\` skill: fetch the component's live brief with the \`sdd_get_agent_brief\` MCP tool (or the \`wairon-agent://\` resource) and spawn a subagent from it. Briefs are composed per call from the current spec tree, so they are always current — never wait for a restart. Implementations must match L3 interfaces and L5 narratives exactly. Generated agent files under \`.claude/agents/\` are an optional materialized view of the same topology — the live briefs are canonical.

${HUMAN_COMMANDS}

### Rules (enforced by \`sdd_validate_tree\`)
1. **Design before code**: Complete spec and pass validator before writing source code.
2. **Human-in-the-loop**: Ask user approval for each spec layer before proceeding.
3. **Spec consistency**: If a 1:1 narrative match is incorrect or conflicts with L0 requirements, escalate a spec revision first. Never ship mismatched code.
4. **No persistence shortcuts & strict layers**: A Portal must never depend directly on a Store, Registry, or Adapter. A Portal reading a Repository/Index facade directly is \`PORTAL_READ_SHORTCUT\` (a warning: allowed for a small system, with its reason as a \`lint.allow\`; the recommended shape is Portal → Orchestrator → data), and a Portal narrative call or dispatch-table binding that reaches a write-effect facade method is an error (\`PORTAL_WRITE_SHORTCUT\`) — writes always route through an Orchestrator. Held domain state always lives in a dedicated data component, never as fields inside an Orchestrator. YAGNI bounds unrequested scope (an endpoint, option, fallback or configuration nobody asked for), never requested generality (a separate concern, a seam, an extension point): a concern keeps its own component even with one consumer, and is never folded into its consumer. A Store is the default data component: read logic, workflows and Actors depend on it directly (a Portal still goes through an Orchestrator), and a standalone Store needs no lint.allow. Writes go to the Store directly: the invariants a write keeps are pure logic the Store calls, and the events it raises are the workflow's (or an Observer's). The Repository pattern (a facade owning the Store, optional in-memory Indexes that do no IO, Queries and a backend Adapter — never a Registry) earns its place when lookups or a backend are worth keeping private behind one facade. A Registry is no write path (\`REGISTRY_WRITE_PATH\`; \`wairon doctor --fix\` folds one into its Store): it is only a directory of live things a Supervisor keeps. Never combine their roles into one component, and never fold state into a consuming component because a link was refused.
5. **Every Portal verb is reached**: a modelled caller reaches it (a \`call\` step along \`dependsOn\`, \`alias::portal.verb\` across projects), or it is an **entry** — callers outside the design reach it: \`invokedBy: { kind: entry, caller }\` on the Portal (every verb inherits it) or on one verb. Declare an entry only for real outside callers (browsers, a CLI user, an AI tool over stdio, applications linking a library) — **never invent one to silence an \`UNUSED_*\` finding**: model the caller, or remove the verb. A caller that is planned but not built yet keeps its declaration with \`planned: true\` (still reached, with a notice until it exists). A hook the process's own runtime calls (a composition root, timer, framework callback) is \`invokedBy: { kind: runtime, caller }\`, on the method or on the component (every method inherits it). A Portal states one \`transport\` (\`HTTP\`, \`gRPC\`, \`GraphQL\`, \`MessageBus\`, \`CLI\`, \`IPC\`, \`NamedPipe\`, \`JSONRPC\` for stdio JSON-RPC, \`InProcess\` for a library, which binds no endpoint, or \`Custom\` for a network protocol the list does not name, which is read as a network transport). A project may declare a network (\`sdd_set_network\`; the human runs \`wairon network declare\` — never a hand edit of \`project.yaml\`): an entry's \`scope\` is then \`outside\` (default) or \`network\` (sibling services), and inside a network only a \`gateway\` Portal is entered from outside. Another project's \`InProcess\` library is called directly from any component — no client Adapter — within the purity (\`effect\`) and language-bridge (\`abi\`) checks.
6. **Method names are neutral**: methods keep the project's own method casing (\`rules.naming.methods\` when set, else the casing its contracts already use, camelCase for a new project; the target language never decides it); code spells each name in its language's convention (\`addParcel\` is \`add_parcel\` in Rust, \`AddParcel\` in C#) and the gate matches both the rendered and the stored spelling; a wire name that differs (an HTTP path, a CLI command, a JSON-RPC method) belongs on the method's \`endpoint\`, never in the method name.

### Component Vocabulary
* **Blocks**: Portal, Orchestrator, Supervisor, Actor, Store, Index, Query, Registry, Adapter, Observer.
* **Patterns**: Repository — the composable pattern that \`owns\` its member blocks: one Store with its Indexes and Queries, and optionally an Adapter. A Registry is never a member: it is a directory of live things a Supervisor keeps.
* **Abstractions**: a component marked \`abstract: true\` holds a contract several components implement; each implementer's contract lists it in \`implements\` (local abstract component ids, or \`alias::name\` extension points), and callers depend on the abstraction. Use it when several live implementations are used together (carriers, payment providers, exporters); one engine per deployment is several L4 implementations of ONE contract (\`reaches\`), a broadcast is events (\`emits\`/\`subscribesTo\`), the same code in many instances is one Actor with a Registry. An abstract Portal is a parity contract across transports and binds nothing; each implementer Portal binds its own and lists a verb it does not serve in \`omits\` with a reason. An abstraction may implement abstractions, each level restating every method; one implemented from another subsystem is published with role \`implement\`; a method or parameter renamed on the topmost abstraction follows onto its implementers. Base classes are never modelled.
* **Variants**: \`gateway\`, a Portal that authenticates, authorizes, validates or rate-limits before it dispatches. Logic is an Orchestrator, and \`dependencyClass: pure | read\` bounds what it may depend on (unset = a workflow). Specialist and Gateway are retired stereotypes.
* Use \`owns\` for private member containment (exactly one hop) and \`dependsOn\` for collaborators. Never use generic suffixes like "Manager", "Helper", or "Utils".`;

// ---------------------------------------------------------------------------
// Path resolution
// ---------------------------------------------------------------------------

export function globalGuideFilePath(targetType: string): string | null {
  // Respect custom config dirs (account aliases) — same as MCP install.
  if (targetType === 'claude') return path.join(process.env['CLAUDE_CONFIG_DIR'] || path.join(os.homedir(), '.claude'), 'CLAUDE.md');
  if (targetType === 'gemini') return path.join(process.env['GEMINI_CONFIG_DIR'] || path.join(os.homedir(), '.gemini'), 'GEMINI.md');
  return null;
}

export function localGuideFilePath(projectRoot: string, targetType: string): string | null {
  if (targetType === 'claude') return path.join(projectRoot, '.claude', 'CLAUDE.md');
  if (targetType === 'gemini' || targetType === 'agy') return path.join(projectRoot, '.gemini', 'GEMINI.md');
  return null;
}

// ---------------------------------------------------------------------------
// Detect / inject
// ---------------------------------------------------------------------------

/** guide_scope — which guide file a body is for: a user-level one (global) or a project's own (local). */
export type GuideScope = 'global' | 'local';

/** The guide body for a scope: the global body for a user-level guide file,
 *  the local body for a project's own, followed by the governing packs' blocks
 *  for the guide channel. The global body never carries pack guidance: it must
 *  stay inert in projects without a spec tree. */
export function guideBody(scope: GuideScope): string {
  // Steps 1-2: the global body, unchanged.
  if (scope === 'global') return GLOBAL_GUIDE_BODY;
  // Steps 3-4: the governing profile and the packs' blocks. A configuration or
  // pack load that fails leaves the guide without pack guidance.
  let sections: string[] = [];
  try {
    const config = projectConfigRepository.load();
    const profile = config?.projectType ?? null;
    const extensions = loadProjectExtensions();
    sections = extensions.instructions
      .filter((block) => blockReaches(block, 'guide', profile))
      .map((block) => `## From pack "${block.pack}"\n\n${block.text.trim()}`);
    // The practices the project selects for itself.
    const practices = practiceSections(resolvePractices(config?.practices), extensions.practices ?? []);
    if (practices) sections.push(practices);
  } catch {
    sections = [];
  }
  // Step 5: the local body, then each block under its attributed heading.
  return [LOCAL_GUIDE_BODY, ...sections].join('\n\n');
}

/**
 * Inject (or update) the wairon guide section in the given file.
 * Creates the file and any parent directories if they don't exist.
 */
export function injectGuide(filePath: string, scope: GuideScope): void {
  // Use `wairon` literally in injected docs — never substitute a dev path. The
  // guide is documentation (the AI uses MCP tools; the human runs `wairon`).
  const body = guideBody(scope);
  const section = `\n\n${GUIDE_MARKER_START}\n${versionStamp()}\n${body}\n${GUIDE_MARKER_END}\n`;

  const existing = files.exists(filePath)
    ? files.readText(filePath)
    : '';

  const stripped = stripGuideSection(existing);
  const newContent = stripped.trimEnd() + section;

  files.ensureDir(path.dirname(filePath));
  writeFile(filePath, newContent); // keeps the file's line endings
}

/** Remove the wairon guide section from a string (for clean replacement). */
export function stripGuideSection(content: string): string {
  const start = content.indexOf(GUIDE_MARKER_START);
  const end = content.indexOf(GUIDE_MARKER_END);
  if (start === -1 || end === -1) return content;
  return content.slice(0, start) + content.slice(end + GUIDE_MARKER_END.length);
}

// ---------------------------------------------------------------------------
// Root pointers
//
// The repository-root file a tool loads first (CLAUDE.md, GEMINI.md,
// .cursorrules, …) is usually the USER's own file: a repository that adopts
// wairon has one already, and a team keeps adding to it. wairon therefore owns
// only its block between the root markers, exactly as it owns only its guide
// section in .claude/CLAUDE.md: every byte outside the markers is kept, and no
// command ever deletes text a person wrote there. A root file that holds the
// unmarked pointer an earlier release wrote is recognised and migrated into
// the marked block, keeping whatever followed it.
// ---------------------------------------------------------------------------

export const ROOT_MARKER_START = '<!-- wairon-root-start -->';
export const ROOT_MARKER_END = '<!-- wairon-root-end -->';

/** The import line that loads the in-project guide into Claude's context. */
const CLAUDE_IMPORT = '@.claude/CLAUDE.md';

/** What the claude root pointer says below its import line. */
const CLAUDE_POINTER_TEXT = `# Wairon SDD Project

This project uses the Wairon Spec-Driven Development (SDD) framework. The imported
\`.claude/CLAUDE.md\` above is your complete operating guide — you already have the
full context, so don't search the project to learn how wairon or SDD works.

To design or modify the system, invoke the **\`sdd-architect\`** skill
(in \`.claude/skills/\`). Author and validate specs with the \`sdd_*\` MCP tools;
the \`wairon\` CLI is the human developer's tool, not yours.
`;

/** The unmarked root pointers earlier releases wrote, by file: recognised at the start of a file and migrated. */
const LEGACY_POINTERS: Record<string, string[]> = {
  'CLAUDE.md': [
    `${CLAUDE_IMPORT}\n\n${CLAUDE_POINTER_TEXT}`,
    `${CLAUDE_IMPORT}\n@.claude/skills/sdd-architect.md\n@.claude/skills/sdd-narrative.md\n@.claude/skills/sdd-auditor.md\n@.claude/skills/sdd-implement.md\n\n# Wairon SDD Project\n\nThis project uses the Wairon Spec-Driven Development (SDD) framework.\nTo start designing or modifying the system, you must invoke the **\`/sdd-architect\`** sub-agent.\n\nRefer to [.claude/CLAUDE.md](.claude/CLAUDE.md) for full instructions and CLI references.\n`,
    `${CLAUDE_IMPORT}\n@.claude/sdd-architect.md\n@.claude/sdd-narrative.md\n@.claude/sdd-auditor.md\n@.claude/sdd-implement.md\n\n# Wairon SDD Project\n\nThis project uses the Wairon Spec-Driven Development (SDD) framework.\nTo start designing or modifying the system, you must invoke the **\`/sdd-architect\`** sub-agent.\n\nRefer to [.claude/CLAUDE.md](.claude/CLAUDE.md) for full instructions and CLI references.\n`,
  ],
  '.cursorrules': ['# Wairon SDD Project\n\nThis project uses the Wairon Spec-Driven Development (SDD) framework.\n\nRefer to the rules in [.cursor/rules/](.cursor/rules/) for full instructions.\n'],
  'copilot-instructions.md': ['# Wairon SDD Project\n\nThis project uses the Wairon Spec-Driven Development (SDD) framework.\n\nRefer to the prompts in [.github/prompts/](.github/prompts/) for instructions.\n'],
  '.codexrules': ['# Wairon SDD Project\n\nRefer to [.codex/agents/](.codex/agents/) for full instructions.\n'],
};

/** A target's root file and the body of wairon's block in it (the text between the markers), given the user's own text. */
function rootPointerOf(projectRoot: string, targetType: string): { file: string; body: (userText: string) => string } | null {
  switch (targetType) {
    case 'claude':
      return {
        file: path.join(projectRoot, 'CLAUDE.md'),
        // The user's own text may import the guide already: never load it twice.
        body: (userText) => (importsLine(userText, CLAUDE_IMPORT) ? CLAUDE_POINTER_TEXT : `${CLAUDE_IMPORT}\n\n${CLAUDE_POINTER_TEXT}`),
      };
    case 'gemini':
    case 'agy':
      // Gemini CLI / Antigravity auto-load the ROOT GEMINI.md but NOT .gemini/GEMINI.md,
      // and @-import expansion is not guaranteed — so the full guide is inlined here so the
      // agent actually has it (otherwise it's told "the guide is above" when it isn't).
      return {
        file: path.join(projectRoot, 'GEMINI.md'),
        body: () => `# Wairon SDD Project\n${GUIDE_MARKER_START}\n${versionStamp()}\n${guideBody('local')}\n${GUIDE_MARKER_END}\n`,
      };
    case 'cursor':
      return { file: path.join(projectRoot, '.cursorrules'), body: () => LEGACY_POINTERS['.cursorrules'][0] };
    case 'copilot':
      return { file: path.join(projectRoot, '.github', 'copilot-instructions.md'), body: () => LEGACY_POINTERS['copilot-instructions.md'][0] };
    case 'codex':
      return { file: path.join(projectRoot, '.codexrules'), body: () => LEGACY_POINTERS['.codexrules'][0] };
    default:
      return null;
  }
}

/** Whether a text holds `line` as one of its own lines (surrounding space aside). */
function importsLine(text: string, line: string): boolean {
  return text.split(/\r?\n/).some((l) => l.trim() === line);
}

/** The line ending a file's existing text uses: CRLF when it holds one, else LF. */
function eolOf(text: string): '\r\n' | '\n' {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

/** The text's lines, each with its own line ending kept. */
function linesOf(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

/**
 * How many characters at the start of `text` an earlier release's unmarked
 * pointer occupies — compared line by line with line endings and trailing
 * space aside, and taking the blank lines after it — or -1 when the text does
 * not open with one. A GEMINI.md opened by the `# Wairon SDD Project` heading
 * over a guide section is one too, whatever release wrote its guide.
 */
function legacyPointerLength(fileName: string, text: string): number {
  const lines = linesOf(text);
  const bare = (l: string): string => l.replace(/\r?\n$/, '').trimEnd();
  const withBlanks = (count: number): number => {
    let n = count;
    while (n < lines.length && bare(lines[n]) === '') n++;
    return lines.slice(0, n).join('').length;
  };
  if (fileName === 'GEMINI.md') {
    if (lines.length < 2 || bare(lines[0]) !== '# Wairon SDD Project' || bare(lines[1]) !== GUIDE_MARKER_START) return -1;
    const end = lines.findIndex((l, i) => i > 1 && bare(l) === GUIDE_MARKER_END);
    return end < 0 ? -1 : withBlanks(end + 1);
  }
  for (const legacy of LEGACY_POINTERS[fileName] ?? []) {
    const want = legacy.replace(/\n$/, '').split('\n').map((l) => l.trimEnd());
    if (lines.length < want.length) continue;
    if (want.every((l, i) => bare(lines[i]) === l)) return withBlanks(want.length);
  }
  return -1;
}

/**
 * The root file's new content with wairon's block written into `existing`:
 * the marked block replaced in place; an earlier release's unmarked pointer at
 * the start migrated into the block, the user's text after it kept; else the
 * block appended after the user's own text, separated by a blank line. Every
 * byte outside wairon's block is kept as it was — only the block takes the
 * file's line endings. Pure.
 */
export function withRootPointer(fileName: string, existing: string, body: (userText: string) => string): string {
  const eol = eolOf(existing);
  const block = (userText: string): string =>
    `${ROOT_MARKER_START}\n${body(userText)}${ROOT_MARKER_END}\n`.replace(/\n/g, eol);
  const start = existing.indexOf(ROOT_MARKER_START);
  const end = existing.indexOf(ROOT_MARKER_END, start);
  if (start >= 0 && end > start) {
    // The marked block, replaced in place: the text after its end marker keeps its own line ending.
    let after = end + ROOT_MARKER_END.length;
    if (existing.startsWith('\r\n', after)) after += 2;
    else if (existing.startsWith('\n', after)) after += 1;
    const userText = existing.slice(0, start) + existing.slice(after);
    return existing.slice(0, start) + block(userText) + existing.slice(after);
  }
  const legacy = legacyPointerLength(fileName, existing);
  if (legacy >= 0) {
    const rest = existing.slice(legacy);
    return block(rest) + (rest.length > 0 ? eol : '') + rest;
  }
  if (existing.length === 0) return block('');
  const separator = existing.endsWith('\n') ? eol : `${eol}${eol}`;
  return existing + separator + block(existing);
}

/**
 * The text of a root file with wairon's block (marked, or an earlier
 * release's unmarked pointer at its start) taken out — the user's own text,
 * byte for byte. What a demote leaves behind when it removes a session
 * scaffold. Pure.
 */
export function withoutRootPointer(fileName: string, text: string): string {
  const start = text.indexOf(ROOT_MARKER_START);
  const end = text.indexOf(ROOT_MARKER_END, start);
  if (start >= 0 && end > start) {
    let after = end + ROOT_MARKER_END.length;
    if (text.startsWith('\r\n', after)) after += 2;
    else if (text.startsWith('\n', after)) after += 1;
    return text.slice(0, start) + text.slice(after);
  }
  const legacy = legacyPointerLength(fileName, text);
  return legacy >= 0 ? text.slice(legacy) : text;
}

/**
 * ai_tool_guide.writeDelegator — write wairon's block of a target's
 * repository-root pointer file between the root markers, keeping every byte
 * of the user's own text, migrating an earlier release's unmarked pointer.
 * Written only when the content changed.
 */
export function writeRootGuideDelegator(projectRoot: string, targetType: string): void {
  // Step 1: the target's root file and its block; a target with none writes nothing.
  const pointer = rootPointerOf(projectRoot, targetType);
  if (!pointer) return;
  // Step 2: the file as it stands.
  const existing = files.exists(pointer.file) ? files.readText(pointer.file) : null;
  // Steps 3-9: the block written into it.
  const fileName = path.basename(pointer.file);
  if (existing === null) {
    // A new file takes the convention around it (writeFile's line endings).
    writeFile(pointer.file, withRootPointer(fileName, '', pointer.body));
    return;
  }
  const next = withRootPointer(fileName, existing, pointer.body);
  // Step 10: only when it changed, every byte outside the block as it was.
  if (next !== existing) files.writeText(pointer.file, next);
}

// Target types that carry a guide-bearing root delegator file.
const GUIDE_TARGETS = ['claude', 'gemini', 'agy', 'cursor', 'copilot', 'codex'];

/**
 * Re-inject the project-LOCAL wairon guide for each active target and refresh
 * its root delegator. This is what keeps `.claude/CLAUDE.md` / `.gemini/GEMINI.md`
 * current with the installed wairon — without it, `init` is the only thing that
 * ever writes the guide, so it silently goes stale. Global (home) guides are not
 * touched here; those remain opt-in via `wairon init`. Returns the guide file
 * paths that were (re)written.
 */
export function reinjectLocalGuides(projectRoot: string, targetTypes: string[]): string[] {
  const written: string[] = [];
  for (const type of targetTypes) {
    if (!GUIDE_TARGETS.includes(type)) continue;
    const guidePath = localGuideFilePath(projectRoot, type);
    if (guidePath) {
      injectGuide(guidePath, 'local');
      if (!written.includes(guidePath)) written.push(guidePath);
    }
    writeRootGuideDelegator(projectRoot, type);
  }
  return written;
}

/**
 * iai_tool_guide.registerServer — register the wairon MCP server in the
 * project's own portable Claude configuration (<projectRoot>/.mcp.json) when it
 * registers none: the `wairon mcp serve` entry, every other key kept. A file
 * that already registers wairon, or that cannot be parsed, is left exactly as
 * it is. Answers the path written, or null when nothing was written.
 */
export function registerProjectServer(projectRoot: string): string | null {
  const file = path.join(projectRoot, '.mcp.json');
  let settings: Record<string, unknown> = {};
  if (files.exists(file)) {
    try {
      settings = JSON.parse(files.readText(file)) as Record<string, unknown>;
    } catch {
      return null;
    }
  }
  const servers = (settings.mcpServers ?? {}) as Record<string, unknown>;
  if (servers.wairon !== undefined) return null;
  settings.mcpServers = { ...servers, wairon: { command: 'wairon', args: ['mcp', 'serve'] } };
  writeFile(file, JSON.stringify(settings, null, 2) + '\n');
  return file;
}
