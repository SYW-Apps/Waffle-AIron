# Measurement: the smallest design today's rules accept

Status: measurement, 2026-12-07, for decision 5 of [design-depth-ladder.md](design-depth-ladder.md).
Not a design: it says what the rules force today, so a small profile (or no profile) can be designed
from evidence.

## Method

Three sample projects were specified in throwaway folders outside the repository and validated with
the 7.0.0-dev.40 code. The build stamps itself 7.0.0-dev.39, but it was built from the merged code.
Each shape was tried smallest first, and twice: with methods left open (an `intent`, or declared
`calls`) and with full narrative steps. Each finding that forced a component, edge, field or
`lint.allow` the author would not choose is listed with its code. The verdicts are proposals for the
human to accept or overrule.

1. **A linear script.** `report <input.csv>` reads a CSV, summarizes it and stores the result. It has
   three variants:
   - (A) writes one file once;
   - (B) inserts one SQLite row once;
   - (C) heavy file I/O: a cache of earlier reports, looked up by date.
2. **A small HTTP service.** `POST /notes`, `GET /notes/{id}`, `GET /notes?tag=x` over one SQLite
   table.
3. **A small library.** `slugify`, `isValidSlug`, and `uniqueSlug`, which remembers the slugs it has
   handed out, in memory.

## Results

Every shape below validates with 0 errors and 0 warnings, so `--ci` passes. Only planning notices fire,
such as `SOURCE_FILE_PLANNED`.

| Sample | Smallest valid shape | Components | Spec files |
|---|---|---|---|
| Script A/B (one write) | Orchestrator only, `invokedBy: runtime` | 1 | 5 |
| Script A/B, with a CLI Portal | Portal → Orchestrator doing the I/O itself | 2 | 8 |
| Script C (heavy file I/O) | Portal → Orchestrator doing the I/O itself | 2 | 8 |
| Script C, with a seam chosen | Portal → Orchestrator → Adapter, or → Store | 3 | 11 |
| HTTP service | Portal → Orchestrator talking to the database itself | 2 | 9 |
| HTTP service, with a Store chosen | Portal → Orchestrator → standalone Store | 3 | 12 |
| Library | InProcess Portal → Orchestrator → standalone Store | 3 | 11 |

- **No rule forced a Repository, Index, Registry or Adapter in any sample.**
- A standalone Store needs no Repository and no `lint.allow`.
- Writing full narrative steps changed nothing: open and narrated shapes gave the same counts and
  results.

### What forced something

| Finding | Severity | When it fired | Cost |
|---|---|---|---|
| `EXTERNAL_ON_LOGIC_COMPONENT` | warning | An Orchestrator that *declares* `reaches` (SQLite) | Forces an Adapter, Store or reasoned `lint.allow` |
| `EXTERNAL_SYSTEM_UNKNOWN` | error | Any declared `reaches` | A hand-written catalogue file per system |
| `ENTRY_ON_NON_PORTAL` | error | `invokedBy: entry` on an Orchestrator | A Portal, or `kind: runtime` (see below) |
| `ARCHITECTURE_VIOLATION_PORTAL_FORBIDDEN_DEP` | error | Portal → Store | An Orchestrator (or a Repository facade) between them |
| `UNUSED_COMPONENT` | warning | An open method that names no callee | `calls: [component.method]` on the open method |
| `MISSING_DURABILITY` | warning | A Store with no `durability` | One word (`ram-projection`, `read-through`, …) |
| `MISSING_HYDRATION` | error | A Store marked `durable` with no lifecycle init | Choose `read-through` or `cache` instead |
| `MISSING_ENDPOINT` / `MISSING_PORTAL_TRANSPORT` | error | A Portal verb without its binding | One field |
| `FACADE_FORWARDING` | warning | A facade narrative written as call + return | Drop the `return` step |
| `INTENT_FLOOR`, `INVOKED_BY_UNDESCRIBED` | warning | Prose under 40 characters | Longer prose |

## Findings

### 1. The rules are not what makes a small project heavy

The smallest legal designs are one to three components. The complaint (a Repository, a Store and a
file Adapter for one write) is not something the validator demands. It comes from the guidance:
`sdd-architect` tells the agent to give state "a component of its own" "the moment any need involves
storing, persisting, caching, or tracking state", and recommends an Adapter for every outside system.
An agent reads a one-time write of an output file as "persisting" and builds the data layer.

**Implication:** the first fix is in the skills, not in a profile. A write of a result is not held
state. A seam is earned by a need: several places use the same outside system, lookups, a backend
worth hiding, or I/O heavy enough to test against. The human's framing matches this: the same small
project may need a Store and an Adapter when it does a lot of file writing, and not when it writes
once.

### 2. The one size-sensitive rule punishes disclosure

`EXTERNAL_ON_LOGIC_COMPONENT` fires only when a logic component *declares* `reaches`. The same
Orchestrator using SQLite without declaring it passes clean. Node built-ins such as `fs` have no
catalogue entry and are never asked about. So the honest design (declare the database) fails `--ci`
and the silent one passes. Declaring also costs a hand-written catalogue file
(`EXTERNAL_SYSTEM_UNKNOWN`).

**Proposal for the design step:** make the seam need-driven rather than stereotype-driven. One logic
component reaching one external system is a legal, declared shape; the seam is demanded when a second
component reaches the same system, which is when "one place to change it" starts to pay. Separately,
let `reaches` name a system with no catalogue entry as a notice, with the entry offered by a tool,
instead of as an error.

### 3. Doctrine that is stated but not enforced

- **Held state inside an Orchestrator:** the library's remembered slugs, kept as
  `const issued = new Set()` in the Orchestrator's file, passed with real code read at grade exact.
  `HIDDEN_STATE` exists, but it flags only module-scope `let`/`var`. Its description states that a
  mutated `const` container is beyond the check, and that is the most common way to write this state.
  The design-only shapes, with no code, have nothing to judge at all.
- **`reaches` is opt-in at design time.** A design with no code yet that uses a database without
  declaring it is never reported. Once code exists, `EXTERNAL_LEAKAGE_IN_CODE` reports a known
  package (the built-in table, a catalogue entry's `packages`, a pack's) imported where no
  implementation declares the system. This was verified after the measurement: the samples wrote no
  database code, so they never reached it. Platform I/O (`fs`) is never compared.

These matter more than the small profile. An agent can satisfy every gate while breaking the
doctrine, which is the opposite of the "measured, not guessed" promise.

### 4. Gaps in the vocabulary for a script

- A CLI script run by a person has two legal shapes:
  - a CLI Portal (honest, one extra component);
  - an Orchestrator with `invokedBy: runtime`, which the `ENTRY_ON_NON_PORTAL` message points to,
    although `runtime` is documented as "a hook the process's own runtime calls".

  The second labels the caller wrongly. Either the message should point at the Portal only, or the
  vocabulary should name the script's `main` honestly.
- A type-only library (pure functions as type methods) has no legal way to be reached:
  - `UNUSED_TYPE` fires;
  - exporting the type is refused (`EXPORT_INVALID`: the subsystem must publish it first, and
    `Slug` breaks the lowercase export-name rule).

### 5. Ceremony and documentation friction on a tiny tree

- **Spec layout:** the skill and the generated guide document the nested layout. The flat layout loads
  too, and nothing says both exist.
- **`status` on a type spec:** every spec level takes `status` except a type spec, which reports it as
  an unknown key.
- **`effect` values:** `pure` is rejected; only `none`, `read`, `write`, `lifecycle` and `io` are
  accepted, and a tiny tree learns that from a schema error.
- **`MISSING_HYDRATION` wording:** "no subsystem declares a lifecycle init entrypoint" does not say
  that choosing `read-through` or `cache` is the simpler fix.
- **`MISSING_DURABILITY`:** this is a `--ci` failure for a word that `ram-projection` could default to
  when nothing persists. That is unclear; stating it is cheap.
- **An almost empty design passes:** one subsystem and one component with no contract validated clean
  in the script sample. A "valid" design can mean "nothing written yet". To verify: whether this is
  the intended reading of an unset `designDepth`.

## Proposed verdicts per rule

| Rule | Verdict | Reason |
|---|---|---|
| `ARCHITECTURE_VIOLATION_PORTAL_FORBIDDEN_DEP` | sound for small too | One Orchestrator is the price; a Repository facade costs more |
| `ENTRY_ON_NON_PORTAL` | sound; fix the message | Point a script at a CLI Portal, not at `runtime` |
| `UNUSED_COMPONENT` + `calls` | sound | `calls` is the cheap edge for an open method |
| `MISSING_ENDPOINT`, `MISSING_PORTAL_TRANSPORT` | sound | One field each |
| `FACADE_FORWARDING` | sound | Only a narrative trap; the message could say "drop the return" |
| `INTENT_FLOOR`, `INVOKED_BY_UNDESCRIBED` | sound | Cheap |
| `MISSING_HYDRATION` | sound; improve the message | Name `read-through` and `cache` as the alternatives |
| `MISSING_DURABILITY` | unclear | Default `ram-projection`, or keep it explicit |
| `EXTERNAL_ON_LOGIC_COMPONENT` | redesign, not relax | Need-driven (a second reacher), and stop rewarding silence |
| `EXTERNAL_SYSTEM_UNKNOWN` | relax to a notice with a tool | The catalogue is the right home; hand-writing it is the ceremony |

## What this means for the small profile

A component-count profile is not needed: the rules already accept one to three components. What is
needed, in order:

1. **Skills:** teach that a seam is earned by a need, not by the presence of I/O. A one-time write of a
   result is not held state, and a file Adapter or a Store is for repeated or looked-up I/O. This is
   the fix for the complaint as reported.
2. **`EXTERNAL_ON_LOGIC_COMPONENT` redesigned** so declaring `reaches` never costs more than staying
   silent, and the catalogue entry is offered rather than demanded.
3. **The two enforcement gaps**, so the small designs stay honest:
   - `HIDDEN_STATE` should also catch a mutated `const` container;
   - `reaches` should be checked against the code's imports.
4. **The vocabulary and message fixes** (script entry, type-only library, the messages above).

A "practices only" mode (no tree) is a separate question and is not measured here.

The throwaway projects are kept under the session's temp folder for reference: `swa` (script), `tmp.lyjWjSBxjY` (HTTP) and `slugkit_shapes` (library).
