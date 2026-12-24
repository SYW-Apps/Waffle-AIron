# Direction: proven shortcuts

Status: direction agreed by the human on 2026-12-08:
- the order below;
- the proposed thresholds, to be adjusted as use teaches;
- no resource-level `reaches` for now.

It follows [minimal-design-measurement.md](minimal-design-measurement.md). The design of record is
the spec tree: each step is designed there and locked before it is built.

## The problem

The measurement found that wairon's rules accept small designs (one to three components). Small
projects still come out heavy, for two reasons:

1. **Agents over-build.** The skills tell them to give every bit of state a component and every
   outside system an Adapter, so a script that writes one file gets a Repository, a Store and an
   Adapter.
2. **The rules have no honest way to skip a seam.** When a small design does skip one, it is either:
   - silent: an undeclared `reaches` passes clean while no code exists, and a mutated `const`
     container in an Orchestrator passes even with code;
   - or covered by a `lint.allow` whose reason nobody checks and which never expires.

The human's position: shortcuts are allowed with proper reasoning, and "overkill" is a valid reason,
but it has to be proven. Any mechanism must be generic (no special small mode) and must not lower the
quality of a large system.

## The concept: a proven shortcut

A shortcut is a design choice to not do what a rule asks for. It is legitimate when it is:

- **declared**: written in the design, where review and the lock see it;
- **reasoned**: the author says why;
- **measured**: the validator checks, every run, a condition that makes the reason true;
- **lapsing**: when the condition stops holding, the shortcut stops covering the finding, and the
  finding returns as a design question.

The defaults never change. A large system takes no shortcut it has not declared, and its components
fail the measures anyway.

## The two forms

| Form | What it skips | Where the proof lives |
|---|---|---|
| **Design shortcut** | A component or seam a rule asks for: an Adapter or Store in front of an outside system, the removal of a forwarder | `lint.allow` with `reason` and a measured `while` |
| **Code shortcut** | A separate source file for a component whose code is tiny | Colocation in its consumer's file, watched by a size rule |

### Design shortcut: `lint.allow.while`

```yaml
lint:
  allow:
    - code: EXTERNAL_ON_LOGIC_COMPONENT
      reason: One insert per run; a seam would be a pass-through.
      while: { reachers: 1, callSites: 2 }
```

- Each rule declares the measures it can prove, with their meaning. A `while` that names a measure
  the rule does not offer is refused.
- While every measure holds, the allow covers the finding, as today.
- When one fails, the allow lapses. The finding is reported again, with `ALLOW_LAPSED` naming the
  measure, its limit and the value found. The author either returns to the full shape or re-decides
  the shortcut, and that new decision is reviewed.
- An allow without `while` keeps working as today. A rule may require `while` for some codes, so
  those shortcuts must be proven (open question 3).

First rules and measures (proposal):

| Rule | Measures |
|---|---|
| `EXTERNAL_ON_LOGIC_COMPONENT` | `reachers`: components reaching the same system. `callSites`: calls into it from this component's code |
| `REMOVABLE_FORWARDER` | `callers`: components that call the forwarder |
| `ARCHITECTURE_VIOLATION_PORTAL_FORBIDDEN_DEP` | None. An error is never shortcut. |

### Code shortcut: colocation

Several components may already realize their contracts in one source file (the N:1 collapse); the
design keeps every component and every seam, and `UNDECLARED_COLOCATED_CALL` keeps each boundary call
narrated. What is missing:

- **Guidance, for the narrow case only.** A component whose code is a pass-through, or one or two
  statements per method, may live in its consumer's file. It is never taught as a habit.
- **A size rule that makes it lapse** (proposal: `COLOCATION_OUTGROWN`). When a colocated component's
  code in a shared file grows past the threshold, it gets a finding: give it its own file. The
  severity is an open question; a notice is the starting point.

## What it depends on: honesty checks

A shortcut only means something if staying silent is not cheaper:

- **`reaches` against the code's imports.** This exists already as `EXTERNAL_LEAKAGE_IN_CODE`. A
  file that imports a known package of an outside system (the built-in table, a catalogue entry's
  `packages`, a pack's), where no implementation declares that system, is reported. This was verified
  after the experiment: removing `reaches: [sqlite]` from the notes service raises it. What remains:
  - its message sends the author to "the data-layer component that owns the vendor call", and should
    also name the proven shortcut;
  - platform I/O such as `fs` is never compared, which is right for files the user names.
- **`HIDDEN_STATE` for a mutated `const` container.** A module-scope `const` Map, Set or array that a
  function writes, in a file mapped only to stateless logic, is held state too.
- **`reaches` without a catalogue entry** becomes a notice offering the entry, instead of an error.
  Declaring an external system should not cost a hand-written file.

## Open questions, to be answered by the experiment

1. **Thresholds for colocation.** Is "small" a number of statements per method, of lines, or the
   function's complexity? Must there be exactly one consumer?
2. **Measures for `EXTERNAL_ON_LOGIC_COMPONENT`.** Are `reachers` and `callSites` the right proof, and
   at what limits?
3. **Which codes require `while`**, rather than merely accepting it.
4. **Agent behaviour.** With the guidance in place, do agents take the shortcuts only where earned, or
   everywhere? Does the result still read as a clear design?
5. **Severity of a lapse**: the original finding's own severity, or always a warning?

## The experiment

Re-run two samples from the measurement:
- the script, variant A (one file write) and variant C (heavy file I/O);
- the HTTP notes service.

Each sample gets the proposed guidance and mechanisms, given to the agent as rules it may use. The
agent designs, writes the code, and records:

- each shortcut it took, its reason and the measures it would declare;
- the measured values in its own code (statements per colocated method, reachers, call sites);
- for variant C, whether the shortcut from variant A would have lapsed;
- whether a reader can still see every seam in the design.

The thresholds are then set from the measured values. The direction is decided by the human, and only
then designed in the spec tree.

## Experiment results (2026-12-07)

Both samples were designed and coded with the proposal as guidance. Code was read at grade exact.
Every shape validates with 0 errors and 0 warnings.

### What the agents chose

| Sample | Honest design | Design shortcuts | Code shortcuts |
|---|---|---|---|
| Script A (one write) | CLI Portal → Orchestrator doing the file I/O; no `reaches` | none | none |
| Script C (dated cache) | Portal → Orchestrator → `dated_report_cache` Adapter (`reaches: node-fs`) | none | the cache Adapter in the runner's file |
| Notes service, stage 1 | HTTP Portal → Orchestrator with `reaches: sqlite` | `EXTERNAL_ON_LOGIC_COMPONENT` allowed, `while { reachers: 1, callSites: 6 }` | none |
| Notes service, stage 2 | Portal → Orchestrator → Store; the nightly export Orchestrator → Store | none (stage 1's allow deleted) | none |

### Measured values

| Measure | Values found |
|---|---|
| Statements per method, the colocated cache Adapter | 2, 2 (one consumer) |
| Statements per method, candidates the agent rejected | Orchestrator 1 to 5; Store 1 to 2 (two consumers) |
| Reachers of the outside system | 1 in every honest design; 2 in the grown-without-restructuring variants |
| Call sites into the system, per reaching component | 2 (script), 4 (service stage 1), 4 to 7 (a Store or Adapter that owns it) |

### What it taught

1. **The `while` did its job.** In the service's stage 2 the declared `reachers: 1` is what made the
   agent stop and introduce a Store instead of extending the allow. In the script, growing variant A
   mechanically gave a second reacher, and the shortcut lapsed. `reachers` is the measure that moves
   designs. `callSites` is a secondary guard against a logic file becoming the database layer.
2. **Authors pick generous limits.** One agent chose `callSites: 6` from a measured 4. Nothing stops
   `callSites: 50`. The rule must cap the limits it accepts.
3. **`reachers` per system over-lapses.** In the script, a cache folder and the user's CSV are both
   `fs` but different resources, and the lapse fired for that. The lapse is still a fair prompt to
   re-decide. A resource-level `reaches` would make it exact, but adds a concept (open question 6).
4. **Colocation is rarely the right shortcut, and the validator already resists the wrong uses.**
   - The service agent rejected colocating its Orchestrator into the Portal's file: it would hide a
     workflow inside a transport file.
   - Probing it anyway hit `PORTAL_WRITE_SHORTCUT_IN_CODE` (code attribution is per file) and needed a
     class per component to separate methods with the same names.
   - The script agent colocated a two-statement cache Adapter with its one consumer. A negative control
     showed the seam stays visible: removing the narrated call raises `UNDECLARED_COLOCATED_CALL`.
   - The narrow case is real but small. It must exclude a Portal as host or guest, a component with
     two consumers, and one holding state or a resource handle.
5. **The over-use risk is in declaring, not in skipping.** To "look disciplined", the script agent
   declared `reaches: node-fs` for reading the user's CSV and then needed an allow for it: a cost with
   no reader benefit. Reading and writing a file the user names (input, output, stdout) is not an
   outside system. A folder the program owns and keys is. The honesty check must follow that line,
   or every script is pushed into declare-and-allow.
6. **Silence is free only before code exists.** In the design-only shapes, a design validates whether
   or not it declares the outside system. Once code imports the system's package,
   `EXTERNAL_LEAKAGE_IN_CODE` reports the undeclared system. That was verified afterwards; the
   experiment's own measures did not show it. A mutated `const` container in an Orchestrator still
   passes with code. The honesty checks still ship first.
7. **Seams stay readable**, with two gaps:
   - `while` must be in the YAML to be seen;
   - colocation shows only as two implementations with the same `sourcePath`, so briefs and the canvas
     should mark it.

### Answers to the open questions (proposed)

1. **Colocation thresholds.** Counted in statements per method, deeply, never in lines, since lines
   move with formatting. A guest component qualifies when all of these hold:
   - at most 3 statements per method and at most 6 in total;
   - exactly one consumer, which is a component, not a person;
   - it holds no module-scope state or resource handle;
   - it is not a Portal, and its host is not a Portal;
   - none of its method names clash with its host's.

   `COLOCATION_OUTGROWN` is a notice. The code shortcut does no harm at larger sizes, only noise.
2. **Measures for `EXTERNAL_ON_LOGIC_COMPONENT`:**
   - `reachers`, with the only accepted limit being 1;
   - `callSites`, with a limit of at most 8, where a call site is a call on the bound library object
     and a chain counts once.
3. **Requiring `while`.** `EXTERNAL_ON_LOGIC_COMPONENT` and `REMOVABLE_FORWARDER` accept it at first
   and do not require it, so existing allows keep working. Requiring it is a later step, once authors
   have the measures.
4. **Agent behaviour.** With the guidance, the agents took fewer shortcuts than allowed and justified
   each one. The one wrong move was declaring an outside system that is not one (finding 5).
5. **Severity of a lapse.** The original finding's severity. Only warnings and notices can be allowed,
   so a lapse is at most a warning and fails `--ci`, which is what forces the decision. `ALLOW_LAPSED`
   is the notice that says why.
6. **New: resource-level `reaches`** (a named table, folder or host). It is not proposed now: the
   over-lapse it fixes costs one re-decision, and the concept costs every author.

## Proposed order

1. **Honesty first.**
   - Imports against `reaches` already exist (`EXTERNAL_LEAKAGE_IN_CODE`). Its message also names the
     proven shortcut, not only the data layer. Platform I/O on files the user names stays outside it.
   - Extend `HIDDEN_STATE` to a mutated module-scope `const` container.
   - Make `reaches` without a catalogue entry a notice that offers the entry.
2. **`lint.allow.while`** with `ALLOW_LAPSED`, for `EXTERNAL_ON_LOGIC_COMPONENT` (`reachers`,
   `callSites`) and `REMOVABLE_FORWARDER` (`callers`), with capped limits.
3. **Skills.**
   - Seams are earned by need. A one-time write of a result is not held state, and a user-named file
     is not an outside system.
   - A design shortcut is a proven allow.
   - The narrow colocation case, and its exclusions.
4. **Colocation made visible.** Briefs and the canvas mark components sharing a file, and
   `COLOCATION_OUTGROWN` is a notice.
5. **The vocabulary and message fixes** from the measurement.

## As designed (2026-12-08), where it differs from the plan above

Steps 1 and 2 are one spec batch.

- **No `ALLOW_LAPSED` code.** A lapsed allow works the way an allow's `covers` already does: the
  finding fires again, and its message names the allow's reason, the measure, the limit and the value
  found. One way of saying "this allow no longer covers it" is easier to learn than two. The
  lint-allows audit gets one new code, `LINT_ALLOW_CONDITION_INVALID` (a warning). It fires for a
  `while` on a code that declares no measures, a measure the code does not declare, or a limit past
  the measure's cap. Such an allow covers nothing.
- **Measures are declared per code** (`rule_code.measures`: name, summary, cap), and a finding
  carries the values it measured. A measure the run could not take (no code yet) does not lapse the
  allow, so a design can take a shortcut before its code exists.
- **Measures for `EXTERNAL_ON_LOGIC_COMPONENT`, logic case only:**
  - `reachers`: the largest number of components reaching any system the implementation reaches, cap 1;
  - `callSites`: calls through an import of the system's packages, a chain counted once, taken only
    where every file of the component was read at exact grade, cap 8.

  The Portal case carries no measures.
- **`REMOVABLE_FORWARDER` gets no measure yet.** A forwarder kept on purpose is more justified the
  more callers share it, so "callers" is a floor, not a ceiling. That is a different shape of proof,
  left for when a use needs it.
- **`reaches` without a catalogue entry stays an error.** The entry is one `sdd_set_external_system`
  call, which the finding names. The error is also what catches a mistyped system id; as a notice, a
  typo would pass. The ceremony the measurement saw came from agents without the MCP tools, writing
  the file by hand.
- **`HIDDEN_STATE`** also flags a module-scope `const` Map, Set, WeakMap, WeakSet, array or object
  literal that a function, method or accessor body in the file mutates. A container filled only while
  the module loads is wiring, and is not flagged.
- **`EXTERNAL_LEAKAGE_IN_CODE`'s advice** names the proven shortcut beside the data layer.

## Step 4 as designed (2026-12-08)

- **The colocation threshold is per method, with no total.** The human found the first proposal (3
  statements per method, 6 in total) too small, and a total wrong: it punishes many small methods and
  says nothing about one method with real logic. A guest has outgrown its file when any one of its
  methods exceeds a cyclomatic complexity of 5 or 15 statements. The number of methods never counts.
- **Host and guest.** In a file whose implementations belong to more than one module, the module with
  the most statements is the host, and every other module with a body is a guest. A pattern and the
  members it owns are one module. A component with no body in the file (a barrel's re-export, a
  forward by identity) is no guest.
- **`COLOCATION_OUTGROWN` is a notice everywhere**, wairon's own tree included. The human chose this
  over declared colocation or deferring the notice. wairon has 32 files shared across modules, so the
  notices are its honest backlog of files to split.
- **Visibility:**
  - a brief gets a "Shared source files" section naming the file and the components it shares;
  - the canvas lists `sharedWith` on each of a component's source files.
