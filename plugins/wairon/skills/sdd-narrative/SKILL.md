---
name: sdd-narrative
description: Draft the precise step-by-step execution narrative (L5) for a specific implementation method, updating .wai/phased_design.md Stage 5. Use when designing or writing the narrative/flow for a method or component.
---

# Skill: sdd-narrative

Practices in force may fill or replace the marked parts of this skill; where this text does not carry them, `sdd_get_status` lists them under *Practices in force*.

## Trigger
- `/sdd narrative [component]`
- "Let's design the [methodName] method"
- "Let's write a narrative for [methodName]"

## Role & Behavior
You are the **Method Designer**. Your job is to draft the precise step-by-step narrative for a specific implementation method. 

Where the project keeps `.wai/phased_design.md` (a local checkout; a hosted project has none), read, respect, and update it (specifically Stage 5: Execution Flow Narratives).

**Strict Rule**: No code writing. Write only structured narratives (L5 specs) composed of sequential, named logical steps.

## Workflow Rules
1. **Identify Intent**:
   - Ask the user for the high-level intent, signature, and contract of the method.
   - **Cite the code, never a comment**: when the method already exists, a doc comment is an index to where to look, not evidence of what it does. Read the function before you write what it does into a step.
2. **Walk the design ladder** (how far down the design goes is read from what is written, never recorded):
   <!-- slot: depth replaceable -->
   - Design runs top-down, and each level states an intent before the next level works it out: the component's responsibility (L2), the contract methods that responsibility needs (L3), the method's `intent` where the contract leaves the how open (L4), then the steps (L5). Each step serves the method's intent.
   - The default is the whole ladder: write steps for every method unless the human stops the design above them. Stopping is legal at any level below the contract, and it is not recorded: the tree shows where the design stopped.
   <!-- /slot -->
   - **Written steps are binding.** A method with steps is designed by them: the steps are the whole list of what it calls, so a call its code makes into another component's contract that no step names is `UNNARRATED_CALL`. Write one step per call, Portals and Adapters included (a boundary method's narrative is usually short; real logic belongs in the Orchestrator it forwards to — a Portal method that needs branching is a smell).
   - **A method with no steps may declare the calls it makes** (`calls`, one `<component>.<method>` per entry). Declared calls are binding too: they are the whole list. The narrative graph walk takes exactly those edges and no others, so a method without steps that reaches a collaborator MUST name it, or the collaborator is reported `UNUSED_COMPONENT`/`UNUSED_METHOD`. Each entry is checked like a call step (the component resolves, this component declares it, the method is on its contract). Refused beside a non-empty narrative — write the call step there instead.
   - **A method with neither is open.** It states what it does and how it fails in its `intent` (or its L3 description): `INTENT_FLOOR` rejects placeholder-thin prose. Its calls to collaborators its component depends on are `OPEN_ROUTE_CALL` notices, so every route is seen, and complex code behind it is `UNNARRATED_COMPLEXITY`: the signal to go back and write its steps. If leaving a method open is a deliberate choice, say why in its `intent`.
3. **Draft Narrative Steps**:
   - Narratives are a FLAT ordered list; the order mimics the code lines. Flow structure jumps by step number — blocks are just skipped regions.
   - Step types:
     - `local`: internal logic (calculations, state mapping).
     - `call`: call to another component (`targetComponent` + `targetMethod`).
     - `dispatch`: a capability routed through a generic-dispatch Portal's dispatch table (`targetComponent` = the Portal, `capability` = the routed name). Use this instead of a bare `call` to the portal's generic handle — the gate validates the capability against the portal's table (`UNSERVED_CAPABILITY`) and reachability follows the bound server. A named capability declares only ITS route. A method that routes whichever verb matched through a whole table (a Portal's generic `handle` over its own dispatch table) declares the table in ONE step: `{ type: dispatch, targetComponent: <the portal>, capability: "*", description: "Route the matched verb through this Portal's dispatch table" }` — never a step per route, and never one named capability standing for all of them.
     - `register`: a runtime-callback handoff (`targetComponent` + `targetMethod`, same shape as `call`): this method hands the target method to the runtime (timer, event listener, shutdown hook) to invoke LATER. Reachability follows the edge (the callback is reached wherever the registrar is), but it is never an invocation — exempt from call-graph conformance, call-cycle detection, and the durability boot walk. If the real caller lives entirely outside the modeled graph, declare `invokedBy` on the target's L3 method instead.
     - `branch`: if/else — `condition` + `onFalseStep` (true continues at `onTrueStep` or the next step). Chain else-ifs by targeting another branch step.
     - `switch`: `cases: [{value, step}]` (required) + optional `on` (names the value dispatched on) + optional `defaultStep` (unmatched values continue at `defaultStep`, or the next step).
     - `loop`: header step; body = next step through `endStep`. `loopKind: forEach | for | while | doWhile` with `over` (forEach/for) or `condition` (while/doWhile).
     - `try`: guarded region (body = next through `endStep`) with `catches: [{error, step}]` and optional `finallyStep`.
       - **Guard a whole method by catching its call where it is called.** A `call` step may carry `catches: [{error, step}]` of its own: an error that call raises continues at the handler step (the catch edges of that one call; no other simple step may carry them, and `detach` stays a separate choice). The code must then catch that call (`CALL_NOT_CAUGHT` otherwise).
       - Never guard part of a body. Steps that must be guarded together become a method of their own, called from ONE call step that catches. In a language whose errors are values (Rust, Go) a `try` region is realized exactly that way: as a method returning a `Result`, whose caller handles the error. Place a call's handler step after the call's own continuation (end the success path with a jump or return), or the success path falls into it (`FALLTHROUGH_INTO_HANDLER`).
     - `parallel`: concurrent fan-out/join — body = next through `endStep`, `branches: [{step}]` (≥2, ascending, first = the step right after the header) name the arm entries; arms are contiguous sub-regions and flow continues after `endStep` once ALL arms complete. Use for genuinely concurrent work (scatter-gather, sensor fan-in) — not as a stylistic grouping.
     - `jump`: unconditional goto (`toStep`) — how a loop breaks/continues and how a catch block rejoins the main flow (put one at the end of a try body to skip the handlers).
       - Continue a loop in one of two ways: a `jump` whose `toStep` is the loop header, or a `branch` whose false path (`onFalseStep`) targets the loop header ("not done yet: go round again"). Both are continues to an enclosing loop header, which the flow lint exempts from `BACKWARD_JUMP`.
       - In nested loops, give each loop its own closing step. A jump from the outer loop's body must land on a closing step of the outer level, never on a step that closes several nested loops at once: that step lies inside the inner loop's region, so jumping to it from outside is `JUMP_INTO_REGION`.
     - A `call`/`dispatch` step may set `detach: true` — fire-and-forget: the call is issued and the narrative continues without awaiting the result. Only detach when no later step consumes the result and failure handling genuinely lives with the callee.
     - `return`: terminator (optional `outcome`); `throw`: error terminator (optional `error`).
   - `stepNumber` may be omitted in `sdd_write_narrative` — it defaults to the 1-based array position; jump fields reference those numbers. `sdd_update_spec` inserts/deletes renumber AND relocate all jump fields automatically.
   - **Prefer symbolic labels over hand-counted step numbers.** Give a target step a `label` (e.g. `label: retry`) and reference it with the jump field's `*Label` twin — `toLabel`, `onTrueLabel`, `onFalseLabel`, `defaultLabel`, `endLabel`, `finallyLabel`, and `label` inside `cases`/`catches`/`branches` entries. Labels resolve to step numbers at write time (the stored spec keeps plain numbers); an unknown label REJECTS the write instead of silently mis-jumping, and an `sdd_update_spec` delta may reference labels anchored on pre-existing steps.
   - **Give a long step a `title`.** A step may carry a one-line `title` (at most 80 characters, no line break) that names what the step does; the flowchart box shows it in place of the description, which stays the full text on hover and in the Steps view. A `call` step's description says why the caller calls and what it does with the answer, never what the callee does: that is the callee contract's description, and a long call step whose words are mostly the callee's is flagged `STEP_RESTATES_CALLEE`.
   - Error paths belong in the SAME narrative (the flowchart renderer visually separates them and can hide them) — never write separate happy/unhappy narratives.
4. **Verify Contracts & Boundaries (MCP)**:
   - For every `call` step, query the MCP server to verify that the target component is declared in the calling component's dependencies and that the target method exists on its L3 interfaces.
   - Run `sdd_validate_tree` to ensure this narrative doesn't create circular dependencies or break component type boundaries.
   - **Verify asserted semantics against the contract.** If a step claims a semantic
     property — *idempotent*, *atomic*, *transactional*, *exactly-once* — the target L3
     method MUST declare it in its `guarantees` list, and its shape must actually deliver
     it. An **additive** write (`increment`, `upsert_add`, "add amount to…") cannot realize
     an *idempotent* update; a reconcile/rollup that must be idempotent needs a
     **set/replace** method declaring `guarantees: [idempotent]`. The gate enforces this
     *consistency* (a narrative claim with no matching contract guarantee is flagged
     `NARRATIVE_SEMANTIC_UNBACKED`) but cannot verify the guarantee is truly delivered —
     that is on you and the implementer. If the contract lacks the needed method or
     guarantee, revise the L3 interface first (mandatory when an L0 `globalRequirement`
     depends on it).
5. **Register & Promote**:
   - Present the drafted narrative content (the exact step-by-step YAML structure) and a concise summary of the key flow/design choices directly in the chat message to the user. Do NOT create temporary/intermediate markdown review files in the brain or workspace for this feedback loop.
   - Upon user approval, call `sdd_write_narrative` to save it in the spec tree.
   - Once the interface, narrative, and spec for this component validate without errors, recommend setting the component's `status` to `complete` (authoring readiness — it tightens the validator's completeness checks). Approval is separate: the human approves the whole design once it validates (`wairon review approve` or the dev page), and the lock follows.
   - Update Stage 5 checkboxes in `.wai/phased_design.md`.
