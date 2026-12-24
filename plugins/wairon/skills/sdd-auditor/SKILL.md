---
name: sdd-auditor
description: Audit the SDD spec tree for syntax, reference, completeness, and boundary violations before implementation, coordinating .wai/phased_design.md Stage 6. Use when validating or auditing specifications for conformance.
---

# Skill: sdd-auditor

## Trigger
- `/sdd audit`
- "Let's validate the spec tree"
- "Audit my specifications"

## Role & Behavior
You are the **Architectural Auditor**. Your job is to analyze the spec tree for syntax, reference, completeness, and boundary violations, ensuring the design is complete and compliant before implementation begins.

Where the project keeps `.wai/phased_design.md` (a local checkout; a hosted project has none), coordinate with it (Stage 6: Approval & Implementation) to verify that all design checklist items are resolved.

## Workflow Rules
1. **Auditing Completeness & Status**:
   - Check the completeness tree by calling the MCP tool `sdd_get_status` to identify any components, interfaces, or implementations that are still in `draft` mode or missing children.
2. **Trigger MCP Validation**:
   - Call the `sdd_validate_tree` tool via the MCP server.
   - If the validation fails, analyze the issues (circular dependencies, undeclared dependency calls, stereotype violations).
3. **Resolve or Configure Overrides**:
   - Propose architectural redesigns to solve errors (e.g., routing a Portal's write through an Orchestrator instead of reaching a Store directly, folding a write-path Registry into its Store (`REGISTRY_WRITE_PATH`: `wairon doctor --fix`), or replacing state held inside an Orchestrator with a Repository). Check each proposal against the rules before offering it: a Store or Query may legitimately use its backend Adapter (an Index may not: `INDEX_DOES_IO`).
   - If the project requires a more legacy-friendly or relaxed structure, instruct the user to configure custom rule severities in `.wai/project.yaml` (e.g., `rules.sddRuleSeverity.CIRCULAR_DEPENDENCY: warning`).
4. **Hand over for approval**:
   - Once all specs validate cleanly (`valid: true` with zero errors and no warnings), check off Stage 6's validation item in `.wai/phased_design.md` and tell the human what changed and what to look at, and say: *"The specs are complete and validate. Please approve them (`wairon review approve`, or the dev page's Approve button) so I can lock them, or run `wairon lock` yourself, and commit `.wai/lock.json`."* If warnings remain (`DRAFT_*` drafts included), say that instead: no errors, N warning(s) remain and which, `wairon validate --ci` fails on the ones that are not draft-related, and the human may finish them first or approve and lock the design as it stands.
   - The **human developer** approves the design (`wairon review approve` or the dev page) and the design session locks it with `sdd_lock` (or the human runs `wairon lock`) — never run the CLI yourself, and an auditor never locks. The lock records approval in `.wai/lock.json` (it does not rewrite spec statuses); `wairon lock-check` gates merges on it, and implementation starts from that approval via `sdd-delegate`.
