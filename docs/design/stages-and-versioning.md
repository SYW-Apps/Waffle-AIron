# Design stages, versions and one reference resolver

Status: design, 2026-12-17; 9 review rounds, the last fixed, moved to specs at the maintainer's call. Part of v7 stable. Replaces §3 of
[external-systems-and-stages.md](external-systems-and-stages.md) (stages) and
its plan steps 5 and 6.

## Why

Three gaps, one subject: which design does a reader see?

| Gap | Today |
| --- | --- |
| No releases | A consumer pins a producer's live tree at the moment it is approved and unchanged. Every consumer pins its own moment. Nothing says "this design is the one released to production". |
| No history | A hosted project keeps one lock record, overwritten by each lock, and may have no git. A local project without git has no way back. |
| Two resolvers | `alias::name` is resolved in about ten places with different sources. The validator falls back to foreign surface snapshots (`.wai/surfaces/`); authoring (`extensionPointMethods`), renames and briefs do not. `readPinnedSpec` reads a snapshot file without a lock entry; `listPinnedExternals` requires one. |

Decided with the maintainer (2026-12-17):

* **Locking is not releasing.** A lock approves the design to implement. It
  happens only in dev, the one stage where specs are edited, and it is taken as
  often as the design changes. A lock never creates a version and never
  promotes.
* **Dev keeps history, not versions:** an audit log and manual checkpoints.
* **A version is a release.** Promotion snapshots dev's approved design into
  the next stage as a version; higher stages only receive promotions, never
  edits or locks.
* **Promotion is a manual release action** (or a CI/CD step acting for the
  user). It requires the dev lock to hold; it does not judge whether the code
  is finished.
* **Locally, with git, a stage is a branch.** Promotion is a merge into the
  stage's branch, gated in CI; versions are that branch's history. Without
  git, wairon stores versions itself. Hosted, the server does.
* **Versions stay until the user prunes them.** Remove, export and import are
  commands; a version a stage holds now cannot be removed.
* **A production fix** resets dev to the released version, fixes, locks and
  promotes up again.
* **Pins stay;** a pin can read a stage.
* **An incompatible promotion is refused;** the promoter may override with a
  stated reason, recorded with the promotion.
* **A family root promotes its project members with it.**

## 1. Stages

A project declares its stages, lowest first. The lowest is dev.

```yaml
# .wai/project.yaml
stages:
  - { name: dev, branch: dev }
  - { name: staging, branch: staging }
  - { name: prod, branch: main }
```

* A project with no `stages` has only dev, and nothing changes for it.
* `branch` maps a stage to a git branch (§3.2). Dev's branch is the one
  feature work merges into. Hosted and git-less projects ignore `branch`; in a
  git repository every stage, dev included, must name one (a ladder change,
  `stage check` and `promote` refuse otherwise, naming the stage).
* `wairon lock` and `sdd_lock` refuse on a branch mapped to a stage above dev:
  locking happens only in dev.
* A part has no stages: it shares its parent's.
* `stages` is project configuration, outside the approval, written with
  `sdd_configure_project` or by hand. A ladder change keeps the order of the
  stages that stay (a reorder is refused), never removes dev, and removes a
  stage that holds a version only when no known consumer pins it (§4.3 finds
  them; locally, without `search`, the change says none was looked for). The
  removed stage's versions stay in the store, held by no stage, until pruned.

## 2. Dev: lock and history

Dev is where specs are written, approved and locked, as today. The lock keeps
its meaning: the human agrees with the design as it stands and implementation
may follow it. The loop design → lock → implement → back to the specs repeats
in dev as often as needed.

Dev keeps history, never versions:

* **The audit log.** Hosted, the server's audit already records each tool
  call and each hosted lock (`lifecycle.completed`, kind `project:lock`); it
  gains `checkpoint.taken`, `checkpoint.removed` and `dev.reset` events. Locally,
  git's log is the history; a project without git keeps a log of locks and
  checkpoints in `.wai/.local/history.jsonl`.
* **Checkpoints.** A checkpoint is a named copy of dev's design (its specs,
  `project.yaml`, lock record and inputs) to reset to; a family root's
  checkpoint also holds its project members' designs, so one reset brings the
  family back together. With git, a checkpoint is a commit and wairon adds
  nothing. Without git (`.wai/.local/checkpoints/`) and hosted (the server
  store), `wairon checkpoint [name]` and `sdd_checkpoint` take one, list them
  and remove one (`wairon checkpoint remove <name>`). One taken with `keep`
  stays until removed; the others are capped.

The user sets both for a local project, in `project.yaml` (outside the
approval) or with `sdd_configure_project`:

```yaml
history:
  log: true          # false turns the local history log off
  logEntries: 200    # oldest dropped beyond this
  checkpoints: 10    # unkept checkpoints kept; oldest dropped beyond this
```

The defaults are those shown. A solo developer or an agent with no use for a
log turns it off. Hosted, `checkpoints` applies the same way, but the
audit events are instance audit and follow the instance's audit policy
(which the administrator may turn off or shorten), never a project setting: a
project editor cannot erase who locked.

**Reset.** `wairon reset <checkpoint | stage@version>` and `sdd_reset_dev`
(with `dryRun`) replace dev's design with a checkpoint or a released version:
its specs, its catalogue, the policy fields of `project.yaml` (projectType,
rules, composition, network, pack selections, catalogue folder), its lock
record, and its inputs (`inputs.lock.yaml` and the pinned snapshots), so the
lock stands and a production fix is judged against the contracts that release
used. The rest of `project.yaml` (stages, history, externals, members,
settings) stays dev's. It is refused while dev, or for a family root any of
its project members, has changes no checkpoint holds (take one, or pass
`discard`), and when the source's project id or parts
differ from dev's, or a used alias is declared differently (missing, another
source or another stage) in dev's `project.yaml`; the refusal names the
difference. Resetting a family root to a released version resets each project
member to the newest version with the release key the root's `members`
recorded (versions with one key carry the same design, inputs and members), in the same
all-or-nothing step (hosted, under the mutexes of §3.6); a member with no
such version refuses the reset and is named. Reset is for git-less and hosted
projects; with git it refuses and
names the git flow below.

A production fix: checkpoint dev, reset dev to the released version, fix, lock,
promote up through the stages, then take a checkpoint of the fix (or pass
`discard`: dev then holds the fix, which no checkpoint holds, so the reset is
refused without one or the other), reset dev to the first checkpoint and carry
the fix over.

With git, the reset dev is a **hotfix branch**: cut it from the stage-branch
commit of the released version, so it carries that release's code as well as
its design. Fix, lock on it (it is no stage branch, so the lock is allowed),
and open a pull request into the stage above dev; from there the fix promotes
up as any version (§3.2). That merge takes the hotfix branch's `.wai/`
whole: a stage holds one released design, so a newer version that stage held
(promoted to it but not yet beyond) is replaced, and the check's report names
it. A git merge does not do this by itself (files only the newer version has
survive, and edits on both sides mix), so the pull request resolves it: `git
checkout <hotfix> -- .wai` and remove the `.wai/` files the hotfix does not
have (`wairon stage check` lists them when they are left over). Merge the hotfix back into dev afterwards, as git flows do; dev's next
promotion brings the newer work up again with the fix.

## 3. Versions and promotion

A **version** is a released design: dev's approved design as it was promoted.
It holds the design (specs, catalogue, `project.yaml`, lock record), its
inputs (`inputs.lock.yaml` and pinned snapshots) and its surface snapshot at
`project` audience (the producer's whole export table). Its identity is a
number per project (hosted, git-less) or the stage branch's commit (git).

What a version releases is its **release key**: the approval stateId together
with the inputs digest, a digest of the parsed `inputs.lock.yaml` as canonical
JSON with its provenance fields (an external's `commit`, `stage` and
`version`, a pack's `source`) left out, so line endings, and a producer that
moved or promoted without changing the surface, never change it. A family root's key also holds its `members`
(each project member's own release key, §3.6), so a member's re-lock is a new
root version too. A re-pin with no spec edit changes the key, so it is a new
version, promoted and gated like any other; wherever this document compares
versions, it compares release keys.

Promotion, like `lock-check`, refuses while input debts remain (an unpinned
external, an unrecorded use). It also refuses while a path external reads dev
live (no stage above dev): a release pins everything it consumes, so a reset
to it later is judged against the contracts it was released with.

### 3.1 Promotion

Promotion puts a version into the next stage:

* from dev, it takes dev's design as a new version; the dev lock must hold
  (approved, unchanged since, and final under the approval setting: with
  `--by human`, an agent's unratified lock is refused);
* from a higher stage, it moves the version that stage holds, unchanged;
* one stage at a time, in ladder order;
* it never locks, re-digests or changes dev.

Who promotes follows the approval setting: with `--by human`, an agent's
promotion answers its dry run and refuses the write. Locally the setting lives
on each machine (`~/.wairon/approval.json`), which a CI runner does not have,
so `wairon stage check` takes it explicitly (`--by human|agent`, default
`human`), written in the CI configuration the team reviews. Hosted, promotion
needs the new permission `stage:promote`. Callers are classified by the call,
as the hosted lock is today: `sdd_promote_stage` is the agent's tool and
always counts as an agent; `sdd_host_promote_stage` (the human CLI's `wairon
remote promote`, the web panel, a CI job) counts as the human approver only
when the caller also holds `approval:decide`, exactly as
`sdd_host_lock_project` does; without it, the approval setting applies as to
an agent. A CI job therefore promotes under `--by human` through
`sdd_host_promote_stage` with a service principal a human granted
`stage:promote` and `approval:decide`; the record names the service principal.

### 3.2 Local, with git: a stage is a branch

Promotion is a merge into the stage's branch, through the team's own pull
request. wairon writes nothing; it gates. `wairon stage check <stage>` runs in
CI on the stage branch (on the pull request and on the merge). It fetches the
branches it compares itself (`origin/<lower branch>` and `origin/<stage
branch>`, full first-parent history), so a shallow checkout is enough. It
never needs the pull request's context: on a pull request CI checks out the
merge result, whose parents are the target and the source, so both cases read
the commit's parents and fetch what they reach. It fails unless:

* the lock holds at the checked tree, judged as **held at a commit** below
  (so the digest-drift allowance applies here too: a revert to a version
  locked by an older build is not blocked by a newer CI build), input debts
  are settled as `lock-check` requires, and the lock is final under `--by`
  (with `human`, an unratified agent lock fails, as `lock-check
  --require-human` does);
* the release key was **held** below. For the stage above dev: held by dev's
  branch, or by a **hotfix**: a parent other than the first whose history
  holds the key and whose fork point (its merge-base with the stage branches)
  is a version commit of a stage at or above the target. A feature branch
  cut from dev forks from dev, not from a released version, so it cannot skip
  dev. For a higher stage: held by the stage below's branch. A candidate holds
  the key when a commit in its first-parent history records it (`lock.json`
  stateId, `inputs.lock.yaml` digest and, for a root, `members`) and its lock
  held at that commit;
* **held at a commit** is judged from git objects, never a temporary
  checkout: every spec and policy part matches the lock record at that commit
  by its per-spec digests and policy parts, and a spec whose digest differs
  counts as holding when its bytes are unchanged since the commit that wrote
  that lock record, a policy part when its parsed fields in `project.yaml` are
  unchanged since then (the file's other fields, such as `stages`, may move) (the digest-drift allowance: a newer
  build reading a key an older one ignored never un-releases a version). Only
  commits recording the key are judged (usually one). A spec edit and lock
  made directly on a stage branch fails: no lower commit holds it (and
  `wairon lock` refuses there);
* or, for a **revert**, the release key is an earlier version of the same
  branch that was itself held below: a commit in the branch's own
  first-parent history recording it, which passes the held rule its own
  promotion used (held by the lower branch, or a hotfix parent of that
  commit). A design merged in the past without ever being held below is never
  a revert target;
* for a family root, each contained project member's lock holds in the
  checked tree and its release key equals the one the root's `members`
  records (§3.6);
* and no known consumer breaks (§4.3), or an override is committed for this
  promotion: `.wai/overrides/<stage>-<release key>.yaml` with the reason and
  the consumers it overrides. It passes only when it names every consumer the
  check finds broken. The file is part of the PR, so the check sees it on the
  pull request, and it is scoped to one stage and one release key, so it never
  carries over to a later promotion.

The stage's versions are the commits on its branch where the recorded release
key changed and that pass what git alone can show again: the lock and held
tests, and an override file present when the impact check fails. Nothing
records that CI passed; branch protection (the check required, admin bypass
off) is the team's guarantee that no merge skipped it, and `stage versions`,
status and pins recompute the tests rather than trust the branch. The version a stage holds now is the last
first-parent commit at or before the branch tip where the key changed; a
code-only merge moves the tip, not the version. Pruning is git's business. A
squash or rebase merge of dev or a lower stage into a stage branch is fine:
the version is the commit on the stage branch. A hotfix needs a true merge
commit into the stage above dev, since its key is held only by the merged
branch; on a single-parent commit whose key no lower branch holds, the check
fails and says so.

### 3.3 Local, without git

`wairon promote <stage>` writes the version to `.wai/stages/<stage>/` (the
design archive and its record) and moves `.wai/stages/<stage>.yaml`, the stage
record: the version, when, who, the override reason when one was given, and
the surface snapshot with its content digest. `--version <n>` puts back a
version the stage held before (revert).

### 3.4 Hosted

The server keeps a stage store per project: numbered versions (design archive
and surface snapshot), and per stage an append-only list of entries (promoted,
reverted, with who, when and any override reason). `sdd_promote_stage` (with
`dryRun` and `version` for a revert) promotes. Lock, promote and reset on one
project run one at a time. A git-backed project publishes its design as today;
its stages live in the store.

### 3.5 Pruning, export and import

`wairon stage versions`, `wairon stage prune <stage> <version…>`, `wairon
stage export <stage> <version> <file>` and `wairon stage import <file>` (and
the hosted `sdd_stage_versions`, `sdd_stage_prune`; export and import ride the
transfer links of
[paging-and-hosted-transfer.md](paging-and-hosted-transfer.md)). A version a
stage holds now cannot be removed. Git projects prune with git.

An exported version is one file: the version's record and its design archive
(base64) as YAML. Hosted, `sdd_host_stage_export` delivers it inline or by a
download link and needs `project:read`; `sdd_host_stage_import` takes it
inline (`bundleBase64`) or hands out an upload link, and needs
`stage:promote`. An attached checkout's `wairon stage export` and `wairon
stage import` go to the instance. An import puts the version back into the
folder of the stage its record names, held by no stage; a revert (`wairon
promote <stage> --revert <n>`) then puts it back into the stage.

Only a version that stage released is put back. Each history entry records
what the stage came to hold: the version's number, its release key, the
SHA-256 digest of its archive bytes and the SHA-256 digest of its record. The
record digest is taken over the record as the stage's folder keeps it, every
field (the surface snapshot whole: effects, audiences, endpoints, target
language; and the stamps), in one form wherever it is taken: parsed as a stage
version record is read (defaults filled, unknown keys dropped) and written as
canonical JSON with sorted keys. So the promotion that writes the entry, a
revert reading the folder's copy and an import reading a file get the same
digest from the same record.

An import is refused, writing nothing, when the file is no stage version
file, when it is another project's (its surface names another project id),
when the history of the stage it names records no entry with its number,
release key, archive digest and record digest (an edited archive, an edited
record or surface snapshot, a borrowed key, a number the stage never held),
and when the folder holds that number with another release key. A version
already in the folder is answered as it is. A revert is refused the same way
when the folder's copy is not the version the history recorded. So an import
moves no design and no export table into a stage that never released it,
whoever may import, and a version goes back only into the store whose history
released it: carried to another instance or another project, it finds no
entry there. Archives are compared byte for byte; records in the parsed form
above, so a record that differs only in key order, an added unknown key or a
default written out is the same record.

A stage record written by an earlier v7 prerelease has no key and digests in
its entries; it does not parse, and the store refuses it naming the file. v7
is unreleased, so no migration carries such records.

Hosted, a project's stage folder lives outside its tree, under its record id.
Removing the record sets the folder aside first, out of every id's reach
(refusing the removal when that fails), renames it back when the record's
deletion fails, and deletes it once the record is gone; a set-aside folder a
removal could not delete is retried by the next. An id used again, by a new
project or a member, never finds versions it did not release.

### 3.6 Families

A root's lock record keeps `members`: each DIRECT project member's effective
project id with the id of that member's own release key when the root locked
(the member's lock record with its inputs lock, its own `members` included).
Parts, a member with no lock and a member with no usable id are left out. It is
evidence beside the approval, never part of it: a re-lock of an unchanged
design refreshes it without re-approving (locally and hosted), and "re-lock
the root" always brings it up to date. It is an optional field of lock format
4. Because the root's release key carries these `members`, a root's key
changes whenever a member's key does, and a version records exactly the family
it was released with.

Promoting a family root to stage S promotes its whole family below it, at
every depth, in walk order (a parent before its members):

* each project member is matched by the release key its PARENT's version
  records for its project id: the promoted version's `members` for a direct
  member, its parent's judged version for a deeper one;
* a member is moved with the root into S through its own stage store, or left
  as it is when its S already holds that key (a `../`, git or hosted member
  that promoted alone, ahead of its root);
* a member is classified relative to its PARENT's repository, never from its
  storage alone: the core answers where it keeps its stages (`memberSource`).
  A member in its parent's own repository — contained, or a `../` sibling
  inside the same repository (a parent below the repository's top declaring
  `../lib`) — is treated exactly as a contained member of that parent; a
  contained member in a nested repository of its own (a submodule) is refused:
  declare it by its git source or as a `../` member;
* a member whose stages are git branches of its own repository (a `../`
  member in another repository, its stage branch fetched from its origin
  first, or a git-source member read through the fetch cache's full-history
  mirror, as a staged external's producer is) is never moved, only verified:
  its S branch must already hold a passing version with the recorded key, else
  the promotion is refused with "promote it in its own repository first"
  (naming why: another version, a ladder without S, a branch that could not be
  fetched or read). Its contained members, and its `../` members in its own
  repository, travel on its branches with it; its other members are judged on
  their own;
* a member whose S already holds the recorded key is left as it is before
  anything else is judged of it: its dev may have moved on since, and nothing
  of it is released again;
* when any member a project declares cannot be opened — absent from this
  checkout, an unavailable member or part, a declaration the loader refuses or
  skips (`PROJECTPATH_ESCAPE`, `CIRCULAR_SUBPROJECT_REFERENCE`, or a
  declaration problem the validator reports as `MEMBER_DECLARATION_INVALID`),
  or a referenced member that cannot be read — that project's family is refused
  as **members unreadable**: one entry per such declaration with its reason, and
  the recorded project ids its readable members do not account for named in
  the refusal text; its members are not judged;
* a member several projects of the family declare is walked and judged once,
  under its first parent, and refused unless every other parent's version
  records the same key for it; it is written before the deepest project that
  declares it;
* a member is refused, naming the fix, when its parent's version records no
  key for it, when its ladder lacks S, when (from dev) it is not releasable —
  not approved or changed since, its own key no longer the recorded one, an
  unratified lock under a human approver, an input debt, a path external read
  live — or when its stage below S holds another version than recorded
  (promote it there first). From dev the fix names the lock chain: lock the
  member at its own root, re-lock its parent and every project above it, then
  promote from dev;
* a version that records another family than the project now declares (a
  member recorded that it no longer declares, or one it declares that is not
  recorded) refuses: on a moved-up or put-back version "the family changed
  since version n, promote from dev"; from dev "the lock records another
  family: lock each member, re-lock the root, promote from dev". This holds for
  the root and for every member against its own version;
* any member refusing refuses the whole promotion, writing nothing, with every
  refusing member named (members below a refusing parent are not judged);
* every project that moves is impact-checked against its own consumers; one
  override reason covers all and is recorded on each;
* a revert of the root puts back, for each member, the newest version its
  stage held before whose entry carries the recorded key;
* when the root's S already holds the key, nothing is written and the family is
  not moved, but each member's stage is read (drift): a member whose S does not
  hold the key the held version records for it is reported as a **note** on the
  outcome (`wairon promote` prints it), never a refusal — a `../`, git or
  hosted member may promote alone and run ahead of its root, and the root's S
  records what the root released. To release them together, re-lock the root
  over the members as they are and promote from dev.

The write is all or none: everything is judged and dry-run first, then the
members are written deepest first and the root last, each through its own
stage store with its own root bound. A write that fails puts back every stage
record already moved, the last first, each in its own project (the versions
written stay in their folders, held by no stage), and the promotion is refused
naming the project whose write failed.

A contained member promotes only with its root: promoting it alone is refused,
naming the root (locally the walk up the folders finds the parent). A `../`,
git or hosted member may promote alone, ahead of its root.

Hosted, the family is the record's whole subtree: the member records below it
at every depth and the records any `hosted:` member of the subtree names, with
their own subtrees. A member record promoted directly is refused, naming its
parent. The caller needs `stage:promote` over the record and over every member
record of the subtree; a refusal or an outcome names a member (its alias, its
project id, what happened to it) when it is a direct member or the caller may
promote or read its parent's record, and only counts it otherwise ("and N
member projects you cannot read"). The promotion takes the tree write locks of
the root and of every authorized member in record-id order, reads the subtree
again under the locks and refuses when it changed since it was authorized,
and hands the authorized project ids to the gate, which refuses a family that
differs from them; every lock is released on success and on failure. The
audit event lists each moved member with its record and version.

Hosted, a family holding a git-source or `../` member or part is refused
before anything is authorized or locked (a hosting server neither reads nor
moves one, nor archives a part it cannot read); the gate refuses it again as a
backstop. Entries exist only for declarations: a project id no declaration
stands for (authorized but no longer in the family, or recorded but no longer a
member) appears only in the refusal text, where the hosted naming rule replaces
it by a count.

With git, a version is a merge commit and the root's lock at that commit
carries the `members` evidence in its release key, so the stage branches
record which member keys each release was built with; a contained member's
`.wai` moves with the root's merge. `wairon stage check <stage>` verifies the
family at the checked commit and prints each member's result and the family's
refusal:

* a member in the root's repository (contained, or a `../` sibling inside it),
  under the root or a parent verified at the commit, moves with the root's
  merge: its ladder must map every stage of the root's ladder to the same
  branch, its lock must hold at the checked commit and its release key there
  must be the one its parent records — so the same commit gets the same
  verdict on the pull request's merge result and after the merge;
* a `../` member in a repository of its own (checked out beside its parent,
  its stage branch fetched first) or a git member (read through the cache's
  mirror) is verified on its own stages: its stage must already hold a passing
  version with the recorded key; one not checked out, whose branch cannot be
  fetched, or that cannot be compared offline is refused — nothing is assumed
  of a member that was not read;
* a hosted member is refused: a local check does not read its hosting server;
* the root's family is refused as members unreadable (a sparse or partial
  checkout included) or as changed when its key records another set of direct
  members than it declares at the commit (lock each member, re-lock the root on
  dev, merge again).

Family migrations keep stages consistent:

* demote and internalize are refused (`stages-held`) while the member's stages
  above dev hold a version, naming each stage. The refusal is permanent, not a
  transition rule: a released version stays with the project that released it,
  which its consumers pin, so the member keeps its boundary while any stage of
  it holds one;
* detach drops the member's entry from the root's lock `members` (no re-lock
  is owed for evidence) and leaves the member its own stages;
* `members` is keyed by project id: renaming a member's ALIAS
  (`rename_member_alias`) leaves it as it is, while renaming the member
  PROJECT (`rename_project`) re-keys its entry, its release key kept;
* attach's dry run notes a ladder that differs from the root's, naming both,
  since the root's promotion refuses a member whose ladder lacks one of its
  stages.

## 4. Consumers pin a stage

```yaml
externals:
  billing: { source: hosted:billing, stage: prod }
```

Built in two steps: local stage pins (git, path and git-less sources) first,
hosted stage pins with the hosted stage store (§3.4). Until then a `stage` on
a hosted source is refused, naming why.

### 4.1 Pinning

The pin mechanism stays; with `stage` its source is the stage:

* **hosted**: the stage store's current entry;
* **git**: the branch the producer's ladder maps the stage to (the ladder read
  from its default branch, and confirmed in the stage branch's own
  `project.yaml`); the pin takes the version that branch holds now (§3.2),
  runs the held test on it, refuses one that fails, and records the version
  commit. Drift compares versions, so a code-only merge raises nothing;
* **path**: the sibling's `origin/<branch>` when it has a remote, else its
  local branch, with the same test; without git, its
  `.wai/stages/<stage>.yaml`;
* the inputs entry records `stage` and the version.

Without `stage`, an external reads what it reads today: a path producer live,
a git producer at its ref or default branch, a hosted producer from its lock.
`stage` naming dev is the same as no `stage`, for every kind of source (a path
producer stays live). A producer without that
stage refuses the pin (`EXTERNAL_STAGE_UNKNOWN`), and `stage` together with a
git ref (`<url>#<ref>`) is refused: the stage names the branch.

A promotion never moves a pinned consumer. The live comparison sees a new
version at the stage and reports `EXTERNAL_DRIFTED` (advisory), naming the
stage and the version; `wairon externals pin <alias>` takes it.

### 4.2 Audience

A pin narrows the version's snapshot to the consumer's audience by the
projector's audience rule (an export narrower than the consumer's audience is
dropped, the type closure recomputed). A test proves it equals a live
projection at that audience. Hosted, a snapshot is served only narrowed,
through a pin.

### 4.3 Impact and refusal

Before a promotion to S, the consumers that pin this project at S are compared
with the promoted snapshot at their audience (the comparison
`EXTERNAL_LIVE_INCOMPATIBLE` makes):

* hosted, every project on the instance;
* locally, the folders passed as `search` (`wairon stage check --search`).

The report names each consumer the promoter may read (others are counted), its
incompatible uses, and whether it already pins the version at a lower stage. A
promotion with an incompatible consumer is refused unless an override reason
is given; the reason is kept with the promotion and shown in those consumers'
`EXTERNAL_LIVE_INCOMPATIBLE`.

Members take no `stage`: §3.6 moves them.

## 5. One reference resolver

The core owns one resolver for `alias::name` and a bare imported name. Every
reader asks it; none reads a pin file, a member table or a snapshot directly.
It answers from, in order:

1. the bound project's own id (`<ownId>::name`): its own export table;
2. a scanned producer's live table: a contained or `../` member, and a path
   external with no stage above dev;
3. a pinned producer's input: the pinned snapshot with its lock entry (git
   and hosted members, git and hosted externals; a path external with a stage
   above dev joins them in step 2 of §7, with stages);
4. a part opened alone: its parent's pinned excerpt;
5. a foreign surface snapshot (`.wai/surfaces/`, from `wairon surface
   import`), as an implicit external whose alias is its provider, matched as
   the validator matches it today.

A declared alias resolves only through its own source (2 or 3). A pinned kind
without a pin (never pinned, or its lock entry's snapshot file missing or
unreadable) binds `unpinned`: the owner's gate (project-boundaries) reports
`EXTERNAL_UNPINNED` once per alias with the problem, so a run without the
family composition says it too; no finding is reported per reference, the
composition adds no second one, and it never falls through to a foreign
snapshot. A snapshot file without a lock entry is not a pin. Every
reader takes the same decision; the scan's index still reads the pin files
through its own file store (an Index may not depend on a Repository), but
which of them count is the resolver's `pins`.

Where it lives (sdd_core):

* `reference_resolver`, pure logic: `resolve` (with its import and foreign
  steps) over sources its caller hands in, and `pins`, the one rule for which
  snapshot files count as pins (a file with its lock entry).
* `reference_reader`, a read Orchestrator: gathers the bound project's sources
  (own and live tables, aliases with imports and pins, parent excerpt, foreign
  snapshots) and answers `resolveReference`, `referenceSources`,
  `pinnedInputs`, `readPinnedSpec` and `extensionPointMethods`. The last two
  leave the spec loader facade.
* The inputs data moves into sdd_core: `externals_repository` (inputs lock,
  pins, parent excerpt) and `surface_repository` (`.wai/surfaces/`). sdd_core
  publishes them through `inputs_portal`, whose writes go through
  `input_recorder`; sdd_surfaces keeps the pin workflows and reaches the data
  through its core adapter.

Callers moved onto it:

* the scan's binding (the resolver with the scan's sources: no pins, so a
  pinned kind stays `outside` there);
* the index's signature step, whose pins `pins` decides;
* the validator, which gathers `referenceSources` once per run and hands the
  rule context the pure resolver (`inputs_portal.resolveWith`): the context's
  `resolveCrossProject`, `resolveSurfaceRef`, `importHint`, `importOfName`,
  `aliasSpelling` and `pinnedExternals` all answer from them, so
  project-boundaries and the other reference rules take the same answer;
* `implementsProblem`, define, update and rename (`extensionPointMethods`);
* `readPinnedSpec`, the agent brief's externals, and the surfaces'
  `listPinnedExternals`.

`readProjectSystem` decides no reference and reads no pin: for an external it
says its L0 is not held here and its exports are read by `alias::name`.

What changes for a tree: an extension point reached only through a foreign
snapshot is found by authoring and renames as the validator finds it; a
snapshot file without a lock entry is no longer read by authoring or briefs; a
reference to a declared but unpinned alias no longer resolves through a
foreign snapshot.

## 6. Surfaces

| Surface | Adds |
| --- | --- |
| CLI | `wairon stage check`, `wairon promote`, `wairon remote promote`, `wairon stage versions / prune / export / import`, `wairon checkpoint [remove]`, `wairon reset` |
| MCP (local and hosted) | `sdd_promote_stage`, `sdd_stage_versions`, `sdd_checkpoint`, `sdd_reset_dev`; `stages` on `sdd_configure_project`; `stage` on `sdd_add_external` / `sdd_update_external` |
| MCP (hosted, human twin) | `sdd_host_promote_stage` |
| Status | `sdd_get_status` and `wairon status` name each stage and its version |
| Web (hosted) | a Stages panel (versions per stage, promote with the impact report, revert, prune) and checkpoints |
| Audit (hosted) | `checkpoint.taken`, `checkpoint.removed`, `dev.reset`, `stage.promoted`, `stage.reverted`, `stage.pruned`, `stage.imported` |

## 7. Plan

One branch, three steps, each specs → lock → code → review:

1. **One reference resolver** (§5). No new feature; closes the drift.
2. **Stages and versions** (§1, §3, §4): ladder, promotion (git branch gate,
   git-less store, hosted store), consumers pinning a stage, impact and
   override, families, pruning, export and import.
3. **Dev history** (§2): audit events, checkpoints, reset; the hosted web
   panels.

## Rejected

* **Every lock is a version.** A lock approves work in progress; it is taken
  many times per release. Versions are releases.
* **Version files in a git repository.** Git already holds the stage
  branch's history.
* **Stage records written back by CI.** CI would commit to the branch it
  checks, and the record would have to travel back to dev.
* **Retiring pins.** A consumer reading a stage live moves the moment the
  producer promotes, and an offline producer could not be judged.
* **Promotion requires the code gate.** Code can pass and still not be ready
  to release; promotion is the user's call.

## Known limits

* Locally, impact covers only the folders passed as `search`.
* A git-less sibling is trusted for its stage records as for its lock.
* A family promotion across local repositories is several steps: a member on
  its own git branches is promoted in its own repository first, and the
  git-less root's promotion only verifies it; nothing makes them one step.
* A git-source member is verified through the fetch cache's full-history
  mirror, brought up to date; offline with no mirror it is not compared, and
  the family is refused rather than passed.
* A project whose part is stored outside its repository (a `../` or git part)
  cannot have its lock judged at a commit (`heldAt`), so a stage check of it,
  or of a family member holding one, always refuses. This is permanent: store
  the part inside the repository, or make it a project member, whose own lock
  and stages the family check verifies by the release key its parent records.
* A `../` member is classified relative to its parent's repository: in the
  same repository it travels with its parent's merge, so its ladder must map
  the root's stages to the root's branches. A `../` member of a git-less parent
  shares no repository and is promoted through its own stage store.
* With git, an admin merge past the check is caught only when the version is
  next read (pins and status recompute the tests); branch protection is what
  prevents it.
* A stage records design, never what runs.
