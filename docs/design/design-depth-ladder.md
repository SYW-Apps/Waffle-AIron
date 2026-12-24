# Direction: the design depth ladder, and wairon for small projects

Status: direction, agreed by the human on 2026-12-07 (decisions 1-6 as recommended; decision 7
open). The design of record is the spec tree: each part below is designed there and approved by the
lock before it is built.

This follows [skill-slots-and-yagni.md](skill-slots-and-yagni.md). It answers two questions the human
raised on 2026-12-06:

1. Is the narrative `detail` field (`full`, `calls-only`, `intent`) worth keeping, when what a method's
   design says can be read from what is written?
2. How does wairon serve a small project that wants YAGNI and wairon's way of implementing, but finds
   the component catalogue overkill for a single script?

## Part 1: depth is what is written

### What `detail` does today

`detail` sits on an implementation and on each of its methods. Unset, it falls back to a stereotype
default: Portal, Observer and Adapter `calls-only`; Store, Index, Query and Registry `intent`;
everything else `full` (`defaultNarrativeDetail`, src/models/specs.ts). It drives:

| Use | Today |
|---|---|
| `MISSING_NARRATIVE` | A method at `full` with no narrative. An error when `full` is stated, a warning when it is only the default. |
| `INTENT_FLOOR` | A method below `full` with no narrative needs 40 characters of intent (its `intent`, else its L3 description). The same error/warning split. |
| `DETAIL_BELOW_STEREOTYPE` | An explicit dial-down on an Orchestrator, Supervisor or Actor. |
| `UNNARRATED_COMPLEXITY` | Complex code behind a method below `full` with no narrative. |
| Call conformance | A narrative with a STATED call-level detail, or declared `calls`, is the whole list of what the method calls: an unnamed call is `UNNARRATED_CALL`. An unstated narrative binds only the collaborators it names; other routes are `OPEN_ROUTE_CALL` notices. |
| Briefs, status, export | "binding" or "open" per method, the counts in `sdd_get_status`, and `detail`/`detailStated` in the design export. |
| Approval | `detail` is a design field: it is in the approval digest. |

In this repository, 196 of 363 implementation files set `detail` somewhere (about 600 entries).

### The problem

The same fact is said twice. A method whose L5 is written step by step has a full narrative; a
`detail` beside it can only agree or be wrong. An author can write twenty steps and leave
`detail: intent`, and the tree then says two things about one method. A reader can always see whether
the steps exist; nobody needs to be told.

The only thing a recorded depth buys is a check that the depth was reached: "this Orchestrator owes
steps and has none." That is a validation of a decision taken before the design was written. The human
does not design that way: the depth goes along with the design and ends where it ends. Where
implementation finds the design too thin, the question goes back to the design. That path exists
already and needs no recorded depth.

There is also a third state today that nobody chooses on purpose: a narrative that exists but is
"unstated", so it binds the collaborators it names and leaves the others open. A reader of a narrative
cannot see that state; it follows from a field that is absent.

### Proposal

**Remove `detail`** from the implementation and from each method. What a method's design says is
read from what is written:

- **Steps written:** the narrative is the method's design. Its steps are the whole list of what it
  calls: an unnamed call into another component is `UNNARRATED_CALL`. This is what a stated detail
  means today, and now every written narrative means it.
- **No steps, declared `calls`:** unchanged. The declared calls are the whole list.
- **No steps, no `calls`:** open. The implementation follows the intent above it (the method's
  `intent`, its L3 description, the component's responsibility). Calls to collaborators are
  `OPEN_ROUTE_CALL` notices, so every route is seen.

**The ladder replaces the dial.** Design runs top-down, and each level states an intent before the
next level works it out:

1. **Component:** its responsibility and intent (the L2 description).
2. **Contract:** the methods that responsibility needs, each with a description of its own intent. A
   method that does not serve the component's responsibility does not belong on it.
3. **Implementation method:** its intent, where the contract's description leaves the how open.
4. **Narrative:** the steps. Each step serves the method's intent.

The default is the whole ladder: the architect writes steps for every method unless the human stops
it there. Stopping is legal at any level below the contract, and it is not recorded: the tree shows
where the design stopped. Review reads each level against the one above it.

### What each use becomes

| Use | Becomes |
|---|---|
| `MISSING_NARRATIVE` | Retired. No recorded depth, so nothing is owed. The ladder default lives in the skills. |
| `DETAIL_BELOW_STEREOTYPE` | Retired, for the same reason. |
| `INTENT_FLOOR` | Kept, for every method with no steps and no `calls`: an open method must say what it is for. One severity (warning), since there is no longer a stated/default split. |
| `UNNARRATED_COMPLEXITY` | Kept, for a method with no steps: complex code behind an open method is the signal to go back and write its steps. |
| Call conformance | The "unstated narrative" middle state goes. Written steps are binding; no steps are open. |
| Briefs, status, export | "binding" when steps or `calls` exist, else "open". The export drops `detail` and keeps a derived `binding`. |
| Skills | `sdd-narrative` and `sdd-architect` teach the ladder; the `detail` slot in `sdd-narrative` becomes a `depth` slot (how far down the ladder this project goes by default), which a practice may fill. |
| Approval | `detail` leaves the digest. The upgrade that drops it re-opens approval once. |

### `designDepth`, the coarse recorded depth

A second recorded depth already exists one level up: `rules.designDepth` on the project and
`designDepth` on a subsystem (`components | interfaces | implementations | narratives`, default
`narratives`). It gates the expectation checks below the stated depth, so a black-box or
externally-owned subsystem can stop at its contracts.

With `detail` gone and no step ever owed, `narratives` and `implementations` mean the same thing, so
the `narratives` value has nothing left to gate. The rest of the field is a different kind of
statement from `detail`: it does not repeat what is written, it says a subsystem is designed elsewhere
on purpose. Recommendation: keep `designDepth` for that purpose, drop its `narratives` value (the
upgrade maps it to `implementations`), and say in its description that it marks a scope designed
elsewhere, not a depth the design owes.

### Costs, stated

- **Every written narrative becomes binding.** Today a narrative at an unstated detail binds only the
  collaborators it names; its other calls are `OPEN_ROUTE_CALL` notices. After this change those
  notices become `UNNARRATED_CALL` warnings, which fail `--ci`. Measured on 7.0.0-dev.39 with a probe
  build (2026-12-07):

  | Tree | `UNNARRATED_CALL` before | after | `OPEN_ROUTE_CALL` before | after |
  |---|---|---|---|---|
  | wairon's own tree | 0 | 58 | 52 | 0 |
  | A large Rust family | 79 | 178 | 59 | 0 |

  The new warnings sit on Orchestrators, Adapters, Stores and Registries far more than on Portals: they
  are narratives that were written without listing every call, hidden until now by the unstated
  default. Each one is a narrative that misdescribes its method, which is the reading the ladder wants.
  The fix per method is one step per missing call, or deleting the steps to make the method open on
  purpose. It is a new `--ci` failure and must be said in the release notes, with the count a project
  can expect: its current `OPEN_ROUTE_CALL` notices on methods that have steps.
- **A deliberate open Orchestrator method is no longer marked as deliberate.** Today `detail: intent`
  says "chosen". After this change, an Orchestrator method without steps is simply open. If the reason
  matters, it belongs in the method's `intent`, where a reader looks for it.
- **One re-lock** for every project that sets `detail` (here about 196 files), when the upgrade drops
  the field. A migration cost never keeps a weaker model.
- **Two migration paths.** A v6 tree loses `detail` in the v6 to v7 upgrade step. A tree already
  written by a v7 dev build is stamped 7, so `wairon upgrade` plans nothing for it; `wairon doctor --fix`
  drops the field there (the doctor already repairs spellings a release moved), and the loader refuses
  a `detail` it still finds, naming that command. No release reads both forms.
- **The upgrade must report, not guess.** A method with `detail: intent` and written steps becomes
  binding. The upgrade lists those methods so the author can decide whether the steps are the whole
  list. It never deletes steps.

## Part 2: small projects

### What the complaint is

For a single script, the component catalogue splits one file into a Portal, an Orchestrator, an
Adapter and maybe a Repository, each nearly empty. The people asking still want YAGNI, the
reuse-first ladder and the root-cause discipline. Today they get all of wairon or none of it, so the
structural part costs them the rest.

The size of a project is a dangerous thing for an agent to judge alone: a small project may grow. So
the human chooses, and the agent may suggest.

### What ponytail's levels are, and why they do not fit this axis

ponytail's `lite | full | ultra` set how hard the agent pushes toward less code: `lite` builds what was
asked and names the smaller option, `full` applies the rules, `ultra` also questions the request. It is
one axis: strictness of minimality, per session.

wairon's small-project problem is a different axis: how much structure the design records. A named
level that bundled both (say, `lite` meaning "fewer components AND softer YAGNI") would tie two knobs
nobody wants tied: a small script may want the strictest YAGNI.

ponytail's strictness axis does fit one place in wairon: the `yagni-by-phase` practice. It could ship
in strictness variants (`yagni-by-phase`, plus a stricter one that also questions the request), chosen
like any practice. That is a practice decision and needs no new concept.

### Proposal: three adoption modes from existing mechanisms

| Mode | What the project has | Built on |
|---|---|---|
| **Practices only** | The skills and the practices (YAGNI by phase, the implementation ladder, review discipline). No spec tree, no lock. The design of record is the human's request. | Packs and practices, installed without a tree. |
| **Small** | A spec tree under a small profile: the fewest blocks the rules allow, structure added only when it earns a rule. | Profiles, which already decide which stereotypes are legal and which rules apply. |
| **Full** | Today's wairon. | Unchanged. |

The human picks the mode at `wairon init` and can change it later. Growing from small to full is a
profile switch: the validator then reports what the full profile wants, and the design grows by
explicit steps, as parts and projects already do. The agent may say "this has grown past what the
small profile serves" and give its reasons; the human decides.

### Research needed before Small is designed

The minimal legal design today may already be smaller than the complaint assumes: an Adapter is
recommended, not required; a standalone Store needs no Repository; a runtime-entered Orchestrator
needs no Portal. Before a small profile is designed, measure: write the smallest design today's rules
accept for three sample projects (a CLI script, a small HTTP service, a library), count the
components, and list each rule that forces one the author would not choose. The small profile then
relaxes exactly those rules, and nothing on a guess.

### Practices only: what changes

- The base skills assume a tree ("the spec tree is the design of record"). In practices-only mode the
  invariants that name the tree do not apply, so that mode installs only the skills that make sense
  without one (implementation and review), with their slots filled by the selected practices.
- The design-phase guidance in `yagni-by-phase` (scope, generality) still applies to the plan the agent
  makes before coding; it is phrased so it holds with or without a tree.
- Nothing is validated and nothing is locked. That is the trade the human makes by choosing the mode.

## Decisions for the human

1. Remove `detail`, with written steps binding and no steps open? (Recommended: yes.)
2. Retire `MISSING_NARRATIVE` and `DETAIL_BELOW_STEREOTYPE`; keep `INTENT_FLOOR` at one severity and
   `UNNARRATED_COMPLEXITY`? (Recommended: yes.)
3. Accept that every written narrative becomes binding (its unnamed calls become `UNNARRATED_CALL`
   warnings, which fail `--ci`) as a release-noted change? (Recommended: yes; the alternative keeps
   the invisible middle state.)
4. Small projects: three modes (practices only, small profile, full), chosen by the human, rather than
   named levels? (Recommended: yes.)
5. Run the minimal-design measurement before designing the small profile? (Recommended: yes.)
6. Keep `designDepth` as the marker of a scope designed elsewhere, without its `narratives` value?
   (Recommended: yes. The alternative, removing it, leaves a black-box subsystem reported as
   incomplete.)
7. Offer a stricter `yagni-by-phase` variant (ponytail's `ultra`: also question the request)?
   (Optional; no recommendation until a user asks for it.)

## Order of work, once decided

1. Specs: drop `detail` from the model, the rules, the call conformance, the briefs, the export and the
   upgrade (a v7 step that drops the field and reports newly binding methods); the skills' ladder text.
   The human locks.
2. Code, gates, release notes naming the binding narratives.
3. The minimal-design measurement, then the small profile's specs.
4. Practices-only mode: init without a tree, the skill subset.
