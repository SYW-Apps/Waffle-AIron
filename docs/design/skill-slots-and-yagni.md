# Direction: skill slots, YAGNI by phase, and structured review

Status: direction, agreed in outline before the stable v7 release. Not a design yet: the design of record
is the spec tree, and each stage below is designed there and approved by the lock before it is built.

This continues [workflow-tailoring.md](workflow-tailoring.md): practices already exist as a pack element
with scope resolution. What is missing is a structure that lets several packs adjust wairon's own skills
without contradicting them or each other.

## The problem

- A pack skill may `extends: sdd-implement` today. Its text is appended at the end of the built-in skill
  under `## Platform: <pack>`. The base text does not know it is there, so an extension can only add to
  the base or contradict it; it can never adjust one part of it. Two packs extending one skill pile up
  in load order and may contradict each other with nothing to notice it.
- Practices reach the briefs, the generated guide and the server instructions, but not the skills, and
  they are not tied to a phase. "Build only what is needed" means one thing while designing and another
  while implementing; one undivided practice text cannot say both.
- The phrase "the smallest sound shape" in the doctrine reads two ways. It is meant to bound
  **unrequested scope** (an endpoint nobody calls, an option nobody sets). It is not meant to bound
  **requested generality** (a separate concern, a seam, an extension point). Agents read it as both.

## Principles

1. **The base skills hold invariants and slots.** An invariant is wairon's and no pack changes it. A
   slot is a named place where wairon deliberately stays open, with a loose default text. A pack never
   overrules a sentence of the base; it fills a slot the base left open.
2. **A practice fills slots.** The practice element gains `fills`. Selecting a practice, at whatever
   scope, puts its slot texts into the skills, briefs and guide that scope reaches.
3. **YAGNI bounds unrequested scope, never requested generality.** Design for the unexpected; build only
   what the design says.
4. **Agents judge what a rule cannot.** Checks that need judgement (does this code do more than the
   design asked?) are taught to the agent in the skills, in a way that holds for any language. They are
   not added as deterministic findings tied to one language's reader.

## The phases

| Phase | Skills | What happens |
|---|---|---|
| Design | `sdd-architect`, `sdd-narrative` | The spec tree is written: subsystems, components, contracts, narratives. |
| Approval | (the human; `sdd-review` first when agent review is on) | The design is reviewed and locked. |
| Implementation | `sdd-delegate`, `sdd-implement` | Code is written against the locked design, from live briefs. |
| Review | `sdd-review`, `sdd-auditor` | Design against intent before the lock; code against design after it. |

## Invariants (core, never a slot)

- The spec tree is the design of record; the lock is the approval.
- Implementation builds exactly the locked design: nothing more, nothing less.
- Where the design is unclear or wrong, implementation stops and the question goes back to the design.
  The agent never guesses and never fixes the design locally in code.
- **The agent defends the best design, and the human decides.** When the human's feedback would make
  the design worse by the rules (a grouping that adds a layer with no meaning, a split folded back into
  its consumer, a seam removed for brevity), the agent says so and argues its case with concrete reasons
  from the rules and from this project. It may say that the current shape is already the best one this
  problem allows, and explain why the complexity belongs to the problem. It considers the feedback
  seriously and changes its mind when the feedback is right. It does not give in at the first pushback.
  It argues only with real reasons, never to win. When the human has heard the case and still decides
  otherwise, the agent follows the human's decision and records it.

## Slots

Each base skill names its slots in place, with the default text the slot holds when no practice fills
it. A slot is marked `appendable` (practices add text after the default) or `replaceable` (a practice
may also replace the default). Only slots the base marks `replaceable` can be replaced, so wairon can
keep some defaults firm.

First cut, to be settled in the design:

| Skill | Slot | Default (loose) | Mode |
|---|---|---|---|
| `sdd-architect` | `generality` | Separate concerns into their own components; add a seam where variation is likely. | replaceable |
| `sdd-architect` | `scope` | Design what the intent asks for; name what you left out. | replaceable |
| `sdd-architect` | `discussion` | How the design conversation with the human is run. | appendable |
| `sdd-narrative` | `detail` | The detail a narrative states (intent, calls only, full). | replaceable |
| `sdd-implement` | `code-economy` | Write clear code that does what the design says. | replaceable |
| `sdd-implement` | `tests` | Test what the narrative states. | replaceable |
| `sdd-review` | `depth` | What a review reads and how far it follows a change. | appendable |
| `sdd-review` | `finding-bar` | What a finding must carry to count. | replaceable |

### Composition

- Slot texts are resolved per slot, in the scope order practices already use: project, subsystem,
  component, role, session. `!<practice>` drops a practice as today.
- Appended texts stack in that order, each under the practice's attributed heading.
- Two practices that replace one slot at the same scope is a finding (`PRACTICE_SLOT_CONFLICT`); the
  project's selection decides by dropping one. A replacement at a narrower scope wins over a wider one.
- A pack disabled in a project fills nothing there.
- A fill naming a slot the skill does not have, or replacing a slot that is only appendable, is a
  finding (`PRACTICE_FILL_INVALID`).

### Retiring `extends`

Pack skills keep `id` (a new skill of the pack's own, namespaced). `extends` is retired before the
stable v7 release with no compatibility layer, in line with the per-major policy: a pack that extended a
built-in skill moves its text into a practice that fills that skill's slots.

## The first practice: `yagni-by-phase`

Shipped by wairon, selected by default, droppable with `!yagni-by-phase` at any scope. Its impact is text
only: no rule, no finding, no effect on approval. Dropped, the skills fall back to the slot defaults.

- **Design (`generality`, `scope`).** Design for change: separate concerns, generic seams, and an
  extension point where variation is plausible are welcome even with one consumer today. A capability
  nobody asked for (an endpoint, an option, a fallback, a configuration) stays out of the design. Name
  what you left out in one line.
- **Implementation (`code-economy`, `tests`).** Build exactly what the design says. Where a method has
  full narrative steps, implement those steps. Where it has only a description, write the smallest code
  that does what the description says. Then take the first option that works: what this codebase
  already has, the standard library or platform, an installed dependency, the minimum new code. No
  option, wrapper, configuration or "for later" code the design does not name. Be minimal about the
  solution, never about the change: finish every caller, test and fixture the change reaches. Where the
  design is unclear, stop and ask. When done, list what you built that the design does not name; the
  list must be empty, or each entry goes back to the design.
- **Review (`finding-bar`).** Every finding carries a concrete case: this input or situation leads to
  this wrong result. No case, no finding.

## Structured review

Learned over sixteen review passes on one large design round in a downstream project, each rule earned
by a defect. These go into `sdd-review` as invariants (the review method) and into the recorded verdict.

- **Three lists, which leave no sentence in an unknown state.**
  - *Known false*: every claim found wrong, each with an explicit ruling (fixed, or kept with a reason).
    An entry without a ruling is a defect hiding in a list.
  - *Known true*: text read against code and kept, one entry each, with the file and line it was
    checked against. If one is false, that is a finding against the checking.
  - *Known unchecked*: sentences in the changed specs that nobody verified, named, so nobody reads them
    as checked. Nothing passes silently.
- **New or recurrence.** Every finding is classified. A recurrence is a finding in text just fixed, or
  another place holding a claim just closed: a failure of the fix, not a new discovery. The share of
  recurrences is what tells whether a change of method worked.
- **Search on the code's names, not on the prose.** Searching the specs for one's own phrasing finds
  only that phrasing; a synonym escapes. Search for the code's identifiers across every field. A phrase
  search, a full read of the component, and a search on the claim's subject do three different jobs; a
  hit from a subject search is a candidate, never a finding.
- **Check every subject of a sentence.** Expensive errors were sentences true of something other than
  what they are about: true of the cited code path but not of the subject, of one stage but not of the
  pipeline, of the right mechanism with the wrong actor, of one subject of two, or of each state but not
  of their combination. Name everything a sentence is about and check each part, and the reachability
  of any combination.
- **Evidence.** A spec sentence is never evidence about the code, and a comment is never evidence,
  in either direction.
- **Verdicts, not deference.** The author answers each finding as accepted with its measurement, or
  contested with a measurement.
- **Code against design, in any language.** After implementation, the reviewer reads the code for what
  the design never asked for: members no spec names and nothing designed reaches, readers that only
  tests use, probes added to get something working, a second spelling of one fact. Members that are
  designed but have no caller remain `UNUSED_METHOD`'s population. Worked examples go in the skill. A
  reader the agent cannot settle (a call through a trait object or a re-export, a field read by a derive
  or by destructuring) is named as unchecked, never guessed.
  - *Why a method and not a rule.* A deterministic rule would fire on every run but stay narrow: the
    shapes it cannot reach (a derive, destructuring, trait dispatch, a path-qualified impl) are exactly
    the ones an agent reading the code can settle case by case. The method is broad, but it fires only
    when someone looks, and a method without a trigger gets skipped. Do not turn it back into a rule;
    give it a trigger instead.
  - *The trigger.* It is a standing part of every post-implementation review, so a review that is
    silent on it is visibly incomplete. The verdict names the components the check covered and the
    ones it did not examine, so "nobody looked" never reads as "looked and found nothing".
- **Prompt hygiene for whoever hands the review.** Generate the list of touched files from the write
  record; ask "where does this fail?" rather than "does this hold?"; never state what you want the
  reviewer to conclude; do not amend a brief once the review is running; name the members of a set,
  never only its count.

## Language-specific checks

The deterministic conformance readers (TypeScript through the compiler, Rust through a tokenizer and
module resolution) stay as they are for v7, and no new language-specific checks are added. The
direction is a language-agnostic core where the agent does the judging, with the readers moved into
optional language packs that add deterministic checks on top. That move belongs with the v8 rewrite.

## Seeing changes on the canvas

The canvas already marks components touched by the changes under review, and the review cockpit shows a
field diff of old against new. Next:

1. **Old and new views.** Render the approved design and the working design as two views of the canvas
   and switch between them.
2. **Proposals (later).** Several candidate designs, each a branch or worktree, rendered as separate
   views; the human approves the one that reads best.
3. **Density as feedback (later, its own design).** A view that is too dense to read is a signal that a
   layer may be missing. A new layer must mean something (a subsystem split, a part, a pattern); a box
   drawn only to reduce clutter hides coupling instead of removing it, and the agent says so (see the
   invariant above). The canvas shows structure, not meaning: false prose and wrong behaviour are found
   by review, not by the diagram.

## Withdrawn: partial approval

A round that changes a few specs already reviews only those: the lock records one digest per spec, lists
the specs changed since the last approval, and one lock approves the whole design again. The pain that
motivated partial approval came from mixing two kinds of work in one round (a new design and a
tree-wide correction of existing prose). The answer is one kind of work per branch and a better diff
view, not a third approval state.

## Stages before the stable v7 release

1. **Slots and practices.** Slots in the base skills, `fills` on practices, composition and its two
   findings, `extends` retired, the `yagni-by-phase` practice, the "defend the best design" invariant,
   and the rule-4 wording (scope, never generality).
2. **Structured review.** The review method above in `sdd-review`, and the three lists and the
   new/recurrence classification in the recorded verdict.
3. **Old and new canvas views.**

Later: proposals, density-driven layers, language readers moved into packs.

## Decided

- **Slot texts reach each channel at its own scope.** The skills carry the project-level fill of every
  slot (design, implementation, review), because design and review agents read skills, not briefs. A
  live brief carries a component's own resolution of the implementation slots only where it differs
  from the project level, headed as an override for that component; where nothing differs, the brief
  adds nothing. No agent misses an instruction it needs, and none reads one twice.
- **The review's lists live in the existing review record.** `sdd_review` already stores one record per
  review. Its findings grow from one-sentence strings into entries carrying a reference, new or
  recurrence, and a ruling or measurement; the record gains the known-true list (each entry with its
  file and line), the known-unchecked list, and the components the code-against-design check examined
  and did not. The next round reads it through `sdd_get_status`. No new file.
- **An earlier review informs; it never excuses.** A later round reads the earlier review's lists as
  information, not as ground already covered. The earlier reviewer may have taken a shortcut, and a
  change since may reach parts it passed. Re-reviewing a part an earlier review covered is always
  allowed and often worth it; the earlier known-true list is something to re-check, never a reason to
  skip.
- **`yagni-by-phase` ships in a built-in pack, through the same mechanism as any pack.** wairon ships a
  pack (working name `wairon`) loaded like any other: its practices declare `fills`, and they go
  through the same composition and findings as a third-party pack's. `wairon init` writes
  `practices: { use: [yagni-by-phase] }` into `.wai/project.yaml`, and the v7 upgrade adds it to
  existing projects, so the default is visible configuration and not hidden behaviour. Removing it, or
  `!yagni-by-phase` at a scope, turns it off there. Built-in content and pack content then share one
  proven path, wairon exercises its own pack interface first, and more built-in guidance can move into
  the built-in pack slot by slot later.
- **The base stays complete.** Invariants live in the base skills, never in a pack, the built-in pack
  included. Disabling every pack never removes "build exactly the design", "design gaps go back to the
  design" or "defend the best design".
