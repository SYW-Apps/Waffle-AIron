# External systems and design stages

Status: **proposal, for review** (December 2026). Nothing here is in the specs yet.

This document covers two connected changes:

- External systems replace the `technologies` label with a catalogue of systems the design reaches but does not build.
- Design stages replace per-consumer pins between projects with a stage ladder and promotion.

They are one document because both answer the same question: what does a design depend on that it does not own, and which version of it?

## 1. Why

### 1.1 Technologies are the wrong unit

Today an L4 implementation declares `technologies: [mysql]`. The technology-boundaries rule then polices the token: TECH_LEAKAGE outside the declaring component's ownership tree, and VENDOR_NAME_IN_CONTRACT in any contract's identifiers. The design (docs/design/technology-boundaries-and-extensibility.md) holds up for a vendor behind an Adapter. In use it breaks in three ways.

- **Own code declared as a technology.** A project declared its own message bus as a technology. That bus is code the organisation builds. Every mention of it outside the declaring Adapter became TECH_LEAKAGE.
- **Everyday words as tokens.** `filesystem` and intent words matched ordinary design prose, each a false TECH_LEAKAGE.
- **Homes are per declaration, not per project.** The rule unions homes across the family run. One project's Adapter can therefore make a sibling project's mention look like leakage, or hide one.

The root cause is that "technology" mixes two things. One is code someone else builds, which is the real swap seam. The other is a topic word. The user's model is simpler: it is all just code, mine or someone else's, and the boundary is the Adapter. SQLite rebuilt in-house is a subsystem, not a technology.

### 1.2 Pins are per consumer

A project that consumes another declares it in `externals` and pins it. A git or hosted producer is pinned in `.wai/inputs.lock.yaml`; a path producer is read live. Every consumer chooses its own pin. That raises questions wairon cannot answer well:

- Which consumers are on which version of a producer?
- What breaks if the producer releases?
- Is it safe to release?

Treating an outside API change (PostNL moving from v4 to v5) as drift is overkill. Such a system is a black box: wairon cannot read its source, and should not try.

## 2. External systems

### 2.1 What one is

An **external system** is anything the design reaches but does not build. "Not built by us" is the only test. The kind of software does not matter.

| Kind | Examples | Today |
|---|---|---|
| Own wairon project | a sibling service with its own specs | `externals` |
| Library | sqlite, ed25519-dalek, zod | `technologies` |
| Service or API | PostNL, Stripe, Kafka cluster | `technologies` |
| Partner system | an outsourced application, a partner's webhook | not modelled |

A wairon project keeps the relation it has today: it is read through its L0 export table, `alias::name`, the pin or the stage. The other three kinds are black boxes. wairon records what they are and who reaches them, never their insides.

### 2.2 The catalogue

External systems are defined once, outside any project, so every project that reaches PostNL names the same entry.

- **Hosted.** The catalogue lives at an organisation unit: organisation or department. A partner company is a sibling organisation marked external, which can hold partner systems as projects without an implementation. Audiences follow the existing ladder (`project` < `department` < `instance` < `partner` < `external`).
- **Local.** The catalogue is a folder or repository that projects name in `.wai/project.yaml`, for example `catalogue: ../catalogue`. It is read like a path member: live, not approved by the consumer's lock.

A catalogue entry, sketched:

```yaml
id: postnl
name: PostNL Shipping API
kind: api                     # library | api | partner | tool | runtime
docs: https://developer.postnl.nl/
matches: [postnl]             # tokens that mark it; distinctive identifiers only
versions:
  - { id: v4, status: deprecated, since: 2026-06-01, docs: https://... }
  - { id: v5, status: current }
contracts:                    # optional, per version
  v5: postnl-v5.contract.yaml
```

- **`matches`** moves from the implementation to the entry, so a token is defined once. The rule that tokens must be distinctive identifiers (package names, API identifiers, never intent words) still holds. The catalogue reviewer now enforces it once, instead of every author.
- **`versions`** are optional, named labels: v1, v2, 2024-06. They need no contract. Status is `current`, `deprecated` or `retired`.
- **`contracts`** are optional. When a version has one, wairon checks the narrative calls that reach it against it, as it checks a wairon external's exports today. Without one, the system stays a black box with a docs link.
- **No drift detection and no pins.** wairon never fetches or diffs a black box. An entry changes when its owner edits the catalogue.

### 2.3 Linking: declared on L4, proven on L5

The model mirrors code. A manifest (`Cargo.toml`, `package.json`) declares a dependency, a line of code uses it, and a linter flags a declared dependency no line uses. wairon already works this way for components: `dependsOn` on L2 declares the collaborator, and a `call` step on L5 must stay inside it. External systems follow the same pattern.

**The declaration.** An implementation declares the external systems its code reaches, replacing `technologies`:

```yaml
# postnl_shipping_adapter.implementation.yaml
reaches: [postnl@v5]
```

- **Why L4, not L2.** An in-memory test store and a MySQL store behind the same contract are two L4s of one contract. Only the MySQL one reaches `mysql`. The reach belongs to the implementation.
- **Version.** It is optional when the entry has no versions. It is required when the entry has versions, and a missing one is reported.
- **Who declares.** The rule that a reach belongs on an Adapter, Store, Registry or Index carries over from TECH_ON_LOGIC_COMPONENT.
- **Own code is never declared.** A project's own bus is a subsystem or a wairon project, never a catalogue entry. A catalogue entry whose `kind` would have to be "our code" is the signal.

**The proof.** When the implementation has narratives, the step that makes the call names the external system and the operation:

```yaml
- stepNumber: 3
  type: call
  description: Create the shipment at PostNL
  external: postnl@v5
  operation: createShipment     # checked against the version's contract when it has one
```

- **Depth stays optional.** Without narratives, the declaration alone carries the link. It is the required minimum.
- **Both ways, when narratives exist.** A step that reaches an external system the implementation does not declare is an error (EXTERNAL_REACH_UNDECLARED). A declaration no step uses is a warning (EXTERNAL_REACH_UNUSED), like an unused dependency. An implementation without narratives is never judged unused.
- **The declaration is never derived from steps.** A reach is an architecture decision, and the doctrine rules judge it before any narrative exists. A step edit must never move it silently.
- **One write, two places.** When a narrative write introduces a reach the implementation does not declare, the write tool adds the declaration and says so in its receipt. The author writes the reach once; it is stored on both levels and checked.

### 2.4 Reaching through a transport Adapter

The PostNL Adapter often does not open the connection itself. It builds the request (base URL, `/v5/shipments`, body) and hands it to a generic HTTP client Adapter that many components share. The HTTP client never knows PostNL.

The reach therefore belongs to the component that builds the request. The step that hands the request to the transport carries the external system:

```yaml
- stepNumber: 3
  type: call
  targetComponent: http_client
  targetMethod: send
  external: postnl@v5
  operation: createShipment
```

- **Ownership.** The PostNL Adapter declares `reaches: [postnl@v5]` and is the home for leakage. The HTTP client Adapter declares nothing and reaches nothing itself.
- **Canvas.** The edge is drawn from the PostNL Adapter to `postnl@v5`, marked "via http_client". The HTTP client shows as used by many components, never as a PostNL caller.
- **Find references.** `postnl@v5` lists the PostNL Adapter and that step, not the HTTP client.
- **Without narratives,** the transport hop is not visible, and needs not be: `dependsOn: [http_client]` and `reaches: [postnl@v5]` on the PostNL Adapter already say it.

### 2.5 Own libraries are projects

A library the organisation writes for its own projects, published through a private npm registry or crate index, is code the organisation builds. It is never a catalogue entry. It is a wairon project whose Portals are `InProcess`, and consumers already reach it today:

- `alias::portal` in `dependsOn` and `alias::portal.verb` in a `call` step, against the library's L0 export table;
- no client Adapter is required, within the purity (`effect`) and language-bridge (`abi`) checks;
- on the canvas it is an external wairon project; its `InProcess` transport marks it as a library, not a service.

How the library is distributed (a registry, a git dependency, a path) is build and deployment, outside the design. The consumer declares it in `externals` like any other project, and, with stages (§3), follows its `prod` stage.

### 2.6 Packages are out of scope

Third-party packages that are not a design seam (reqwest, serde, tokio) are not modelled. A package that IS a seam, one the design isolates behind an Adapter (sqlite, ed25519-dalek, a payment SDK), is a catalogue entry like any other external system.

An organisation-wide inventory ("which projects use reqwest 0.11.x?") was considered and dropped. Hosted wairon cannot see each project's lockfile, so it would have to store every project's resolved packages, for every package ecosystem, and keep them current. That is a software composition analysis tool, and existing ones do it better.

### 2.7 Leakage, owned by the declaration

The leakage rules keep their purpose: the Adapter is the boundary. The owner now comes from the link.

- **Home.** The home of `postnl` in a project is the ownership tree of the components whose implementations declare it in that project. A sibling project's declaration never moves this project's home. That makes a separate per-project scoping of technology homes unnecessary.
- **Codes.** TECH_LEAKAGE, VENDOR_NAME_IN_CONTRACT and TECH_ON_LOGIC_COMPONENT keep their meaning. They are renamed to EXTERNAL_LEAKAGE, EXTERNAL_NAME_IN_CONTRACT and EXTERNAL_ON_LOGIC_COMPONENT. An allow of an old code becomes RETIRED_LINT_ALLOW_CODE, and the major's migration rewrites it.
- **Tokens.** Only the catalogue entry's `matches` are policed. A name not in the catalogue is policed nowhere.

### 2.8 Versions and deprecation

- An entry's version moving to `deprecated` reports EXTERNAL_VERSION_DEPRECATED on every implementation that still declares it.
- `retired` reports EXTERNAL_VERSION_RETIRED.
- **Find references** from a catalogue entry, or from one version, lists every project, implementation and step that reaches it, at the scope the caller can read: department, organisation or instance. This answers "who is still on PostNL v4?" without opening each project.

### 2.9 The canvas

- An external system is drawn outside the project boundary, beside external wairon projects. It has its own tint, so a black box is never mistaken for a sibling whose specs can be opened.
- A version label sits on the edge from the declaring Adapter; a reach through a transport Adapter is marked "via" (2.4).
- A deprecated version is drawn with the deprecation colour.

### 2.10 Migration

This is a breaking change to the spec model, so it belongs to a major and its migration module (one chainable migration module per major). v7 is not released yet, so it rides the v7 migration: `technologies` never ships in a stable v7.

- `wairon upgrade` turns each distinct `technologies` entry into a catalogue entry proposal in the project's local catalogue, and each declaration into a `reaches` declaration.
- An entry whose name matches a subsystem, member or external of the family is flagged as own code, and is not moved.
- A bare entry that has no distinctive token (`filesystem`) is flagged for its author: a platform capability is not an external system.
- Narrative steps are not rewritten. A step gains `external` only when its author writes it.
- The upgrade report lists every proposal. Nothing is written to a shared catalogue without its owner's action.

## 3. Design stages

### 3.1 The ladder

The instance defines a stage ladder: by default `dev`, `test`, `staging`, `prod`. A project may use fewer stages, for example only `dev` and `prod`.

A stage is a **design version**, not a deployment. It says which approved design a project offers at that level. Where code runs is out of scope (wairon models the logical design only). Reported deployments may come later, as an optional signal.

### 3.2 Locking and promotion

- **Approval happens in the lowest stage.** Authors edit, approve and lock there, as today.
- **Promotion is a status change, not a new approval.** It records that the approval with stateId X now also stands at the next stage. Nothing is re-locked or re-digested.
- **Promotion goes one stage at a time,** in ladder order.

### 3.3 Consumers follow a stage

A consumer names the stage it reads, instead of pinning a commit:

```yaml
externals:
  billing: { source: hosted:billing, stage: prod }
```

- **Consistent default.** By default a consumer reads its producers at the consumer's own stage: dev reads dev, and prod reads prod. A consumer can therefore adapt to a producer change in its own dev stage before the producer promotes.
- **The stage is the shared pin.** All consumers on `billing@prod` see the same design until the next promotion.
- **Build reproducibility.** `.wai/inputs.lock.yaml` still records, mechanically, which stateId each stage resolved to when the consumer was last locked. A promotion therefore shows as a pending input change, Cargo-style, and never silently moves a locked consumer.

### 3.4 Impact on promotion

Before a producer promotes stage S to S+1, wairon reports every consumer reading the producer at S+1:

- whether the promoted design is compatible with that consumer's uses (the existing EXTERNAL_LIVE_INCOMPATIBLE comparison, run against the candidate);
- whether that consumer has already adapted in its own lower stage.

The intended flow: fix the consumers first, promote them, then promote the producer clean.

**Open:** whether an incompatible promotion is refused, or allowed with the impact recorded.

### 3.5 What pins become

- `wairon externals pin <alias>` and per-consumer git commit pins are replaced by `stage`.
- A path producer (a sibling folder) stays live. It is the dev experience, and has no stage unless it declares one.
- A part shares its parent's lock, so it has no stages of its own.

### 3.6 Where a stage lives

A project may have no git repository. A project with git may still edit on `main`, use one stage, and deploy by hand. So git can never be the stage record: it may be absent, and when present nothing guarantees a branch or tag matches what runs.

- **wairon owns the record.** Promotion writes the approved design itself, not a pointer into history: a snapshot of the locked design, keyed by its stateId, at `.wai/stages/<stage>.yaml` locally, or in the server's store when hosted. A consumer reads the snapshot, so nothing needs a git history to resolve a stage.
- **Git is optional context.** When the project is a git repository, the promotion also records the commit it was made from, as information. It is never read back to resolve a stage.
- **A stage is a claim about design, never about runtime.** `prod` means "the design approved for prod", not "what prod runs". wairon cannot know what runs and does not pretend to. Reported deployments (later, optional, 3.1) are shown beside the stage and a mismatch is reported, never trusted to move it.
- **One stage is the default.** A project that declares no ladder has one stage, and its lock is that stage. Nothing changes for it: a consumer reading it reads its lock, as today. Stages are opt-in, for projects that want promotion.
- **Consumers.** A consumer naming `stage: prod` reads the producer's `prod` snapshot, wherever the producer is: a path, a git source or hosted. A path producer without a named stage stays live.

## 4. Open questions

Each question blocks one step of the plan (section 5); the steps before it can ship without an answer. Each has a recommendation, taken as the plan unless changed before its step starts.

1. **Local stages** — DECIDED (see 3.6). wairon owns the stage record; git is never required, and never trusted to say what runs.
2. **Deprecation severity** (blocks step 3). Is EXTERNAL_VERSION_DEPRECATED a notice or a warning? A warning fails `--ci` on a date set by someone outside the project. A notice may be ignored until the version is retired.

   Recommended: a notice, which becomes a warning after a grace date the entry states (`warnFrom`). Without a date it stays a notice.
3. **Incompatible promotion** (blocks step 6). Is it refused or recorded (see 3.4)?

   Recommended: refused while a consumer at the target stage is incompatible and has not adapted in a lower stage. The promoter may override with a stated reason, which is recorded on the promotion and shown to those consumers.
4. **Catalogue approval** (blocks step 4). Does a catalogue have its own lock?

   Recommended: no separate lock. Locally the catalogue is a repository, and its own review (pull requests) approves it. Hosted, editing an organisation unit's catalogue is a permission in the existing role model.
5. **Contracts for black boxes** (blocks step 3). Is an OpenAPI document enough as a version's contract, through the existing codec, or is a wairon contract needed?

   Recommended: both are accepted. An OpenAPI document is read through the existing codec, which covers most services; a wairon contract covers what OpenAPI cannot describe (a library, a message protocol).

## 5. Plan

This is comparable to the v7 lock redesign. Each step is one PR, shippable on its own, and follows the usual order: specs through the `sdd_*` tools, the human's lock, then code, tests, E2E and `validate --ci` on a copy.

1. **Local catalogue and `reaches`** (2.1–2.3 declaration, 2.7, 2.10). Catalogue entries read from a local folder, `reaches` on L4, leakage owned by the declaration, the codes renamed, `technologies` retired through the v7 migration. Needs no answer.
2. **Steps prove the reach** (2.3 proof, 2.4). `external` and `operation` on `call` steps, EXTERNAL_REACH_UNDECLARED and EXTERNAL_REACH_UNUSED, the write tool adding the declaration with a receipt, the transport hop marked "via", find references down to the step. Needs no answer.
3. **Versions and contracts** (2.8). Version status, deprecation and retirement findings, a contract per version (question 5), checking operations against it. Needs questions 2 and 5.
4. **Hosted catalogue** (2.2 hosted, 2.9). Catalogues at organisation units, partner organisations, find references across the scope the caller can read, the canvas tint and the "via" edge. Needs question 4.
5. **Stages** (3.1–3.3, 3.5). The ladder, the promotion record, consumers following a stage, inputs-lock resolution, per-consumer pins retired, the stage record of 3.6. If v7 is released first, retiring pins moves to the next major's migration.
6. **Promotion impact** (3.4). The impact report and the gate from question 3. Needs question 3.

Section 2.5 (own libraries) needs no change: it is how `InProcess` projects already work. Section 2.6 (packages) is a decision not to build.
