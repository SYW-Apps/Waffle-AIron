# wairon — Architecture Standard

> The canonical, language-neutral definition of wairon's architecture model: the
> building blocks, the patterns, the entity/behavior rules, the spec-tree layout,
> and the rules a conformant design must obey. The schema, the validator, the MCP
> tools, and the SDD skills all reconcile to this document.
>
> This standard describes *how to structure any system designed with wairon*. It
> is language-agnostic — the structural rules apply to any OOP or structured
> language. Language-specific realization (concurrency, memory) lives in
> [language-bindings.md](language-bindings.md).

---

## 1. Two orthogonal axes: containment and refinement

Everything is positioned on **two independent axes**. Conflating them is the most
common source of confusion, so they come first.

- **Containment (the tree → folders):** what contains what —
  `System ⊃ Subsystem ⊃ Component ⊃ owned blocks`.
- **Refinement (level of detail → files):** for *one* component, increasing
  detail — `structure → interface → implementation + narrative`.

The labels L0–L5 walk down containment first, then refinement:

| Label | Axis | Artifact |
|---|---|---|
| **L0 System** | containment | `.index.yaml` (specs root) |
| **L1 Subsystem** | containment | `<subsystem>/.index.yaml` |
| **L2 Component** | containment leaf **and** refinement root (structure) | `<component>/.index.yaml` |
| **L3 Interface** | refinement | `<component>/.interface.yaml` |
| **L4 Implementation** | refinement | `<component>/.implementation.yaml` |
| **L5 Narrative** | refinement (a *sub-field* of L4, not a separate file) | steps inside `.implementation.yaml` |

---

## 2. The spec tree on disk

```
.wai/specs/
  .index.yaml                      ← L0  system: vision, boundaries, global requirements
  types/                           ← shared value objects (Money, Address, Email …)
    money.yaml
    <group>/                       ← an optional type group: a folder of types (see §6)
      .index.yaml                  ←   the group (id, name, parent); its types sit beside it
      <child-group>/               ←   a child group: the folders mirror the parent chain
  <subsystem>/                     ← L1  a bounded context / service
    .index.yaml                    ← L1  public interface(s) the service exposes
    types/                         ← entities/aggregates owned by THIS subsystem (e.g. order.yaml)
    <component>/                   ← L2  a standalone block OR a pattern facade
      .index.yaml                  ← L2  structure: role/stereotype, responsibility, owns, dependsOn
      .interface.yaml              ← L3  contract: method signatures (referencing types by id)
      .implementation.yaml         ← L4+L5  sourcePath, concurrency variant, per-method narrative
      <owned-block>/               ← (only if this component is a pattern) a private owned block
        .index.yaml
        .interface.yaml
        .implementation.yaml
```

**File contents:**
- `.index.yaml` (L2) — identity, **role/stereotype**, **responsibility description**, `owns` (member blocks; patterns only), `dependsOn` (collaborators). No methods, no narratives.
- `.interface.yaml` (L3) — **method signatures** (name, params/returns referencing types, optional HTTP/gRPC/event binding). Interfaces are **method contracts only** — fields are implementation, never part of the contract.
- `.implementation.yaml` (L4+L5) — `sourcePath`, the **concurrency variant**, and the **per-method narrative** (L5 steps).

**The flat layout.** A tree may instead keep each kind of spec in one folder:
`.wai/specs/subsystems/<id>.yaml`, `components/<id>.yaml`, `interfaces/<id>.yaml`,
`implementations/<id>.yaml` and `types/<id>.yaml` (wairon's own tree does). Both layouts are
first-class: the loader reads both, and the write tools keep whichever layout a folder already uses,
per kind. A new tree starts nested. Never move spec files between the layouts by hand.

Different agents own different refinement files: the **architect** owns
`.index.yaml` + `.interface.yaml`; the **implementer** owns `.implementation.yaml`. (A tree written by an older wairon major, with undotted names such as `system.yaml`, is moved by `wairon upgrade`.)

---

## 3. Building blocks (the primitives)

These ten are the **only** atomic component types.

| Block | Role | Owns | Default interface |
|---|---|---|---|
| **Portal** | The service's **inbound** front door — receives external commands and dispatches them | the inbound transport binding + dependencies | `dispatch(command) → result` |
| **Orchestrator** | **Logic as a flowchart** — ordered steps, conditions, branches, loops and parallel dispatch — calling its collaborators, other Orchestrators among them, nested down to leaf logic. One or more cohesive methods sharing those collaborators, realized as a class or a module of functions. Its `dependencyClass` (`pure` or `read`) bounds what it may depend on; unset, it is a **workflow** | dependencies only | domain-specific methods |
| **Supervisor** | Owns the **set** of live Actors and their lifecycle; may supervise other Supervisors | runtime state (the set of Actors) | `start/stop`, find-or-start by id |
| **Actor** | Owns **one** live thing — a session, a connection, a timer, or an entity instance — and handles its events one at a time. Its methods are full flowcharts, not shims | that thing's runtime state | `start/stop` + its messages |
| **Store** | Authoritative state boundary for **one aggregate** — the **default data component**: it holds the data and is its one interface | the aggregate's entities | `get`, `list`, `write`, `remove` |
| **Index** | **Optional** read path; derived lookup maps kept in memory over a Store's entries — **no IO** | derived lookup state | `get_by_<key>`, `list_by_<key>` |
| **Query** | A **Repository member** for computed reads over its Store — results the backend computes per call (an aggregate, a ranking, a report) | dependencies only | one method per computed read |
| **Registry** | A **directory of live things a Supervisor keeps** — the handles it registers and unregisters through lifecycle calls, or its own supervision state. Never a write path to a Store (`REGISTRY_WRITE_PATH`, since 7.0): writes are the Store's own methods | the directory of live handles | `register`, `unregister`, `find` |
| **Adapter** | A **client to an external system/protocol** (DB, FS, HTTP, gRPC, WS, message bus). The client block for an outside system: **recommended, not required** — one place to change or migrate a library, and one step for other components to make an outside call; using a library's simple API directly, or creating and using a handle, is also valid | a connection/resource handle | protocol-shaped (`query`/`execute`, `send`/`receive`, `publish`…) |
| **Observer** | Subscribes to events and forwards them to one workflow | a subscription | `on_event(event)` |

### State vs dependencies vs workflow

Every component holds **dependencies** (its injected collaborators). What differs
is whether it also owns **state** or **workflow**:

| Owns domain/runtime state | Owns workflow | Owns only dependencies (stateless paths and boundaries) |
|---|---|---|
| Store (authoritative), Index (derived); Supervisor, Actor, Registry (runtime) | Orchestrator | Query, Portal, Observer, Adapter* |

\*The Adapter holds a *resource handle* (a connection), not domain state.
"Stateless" means **no domain state** — not "no fields."

An **Orchestrator holds only its collaborators**: whatever one call computes lives
on that call's stack. Runtime state — a live session, a timer, the set of running
instances — belongs to an **Actor** or a **Supervisor**, whose own methods run
logic over it; domain state belongs to a **Store**. State an Orchestrator keeps
for itself between calls is hidden state, invisible to every rule in this
standard.

### Dependency rules

- **Pure logic** — an Orchestrator with `dependencyClass: pure` — may be used by
  **every** block: a Store, Index or Query validating or deriving
  through it, an Adapter translating with it. It depends only on other pure
  Orchestrators, so it never drags data, I/O or held state into its caller.
- **Portal** is the inbound boundary; no *local* component may depend on it. It
  dispatches to Orchestrators. A small system may let it read a Repository or
  Index directly, never silently: each such Portal is `PORTAL_READ_SHORTCUT` (a
  warning) until a `lint.allow` with its reason accepts it; the recommended shape
  is a read Orchestrator in between. A write reached from a Portal's narrative or dispatch
  table — or a lifecycle change — routes through an Orchestrator
  (`PORTAL_WRITE_SHORTCUT`). It never depends
  on a Store, Registry, Adapter or Query. A Portal may **message a Supervisor by
  id** to reach a live Actor (below).
  The **one** exception to "no component depends on a Portal" is a
  **cross-subsystem client Adapter** (see below): from its side the remote
  subsystem's Portal is an external front door, so it depends on that Portal —
  never on the remote subsystem's internals.
- **Observer** may depend on exactly **one** Orchestrator *or* one Supervisor
  entry; it may use a message-bus **Adapter** to subscribe. No component depends on it.
- **Orchestrator** — its `dependencyClass` bounds its dependencies. The class is
  checked on every hop, so by induction nothing below pure logic reaches data or I/O:
  - `pure` depends only on pure Orchestrators;
  - `read` also depends on read Orchestrators, Stores, Repositories, Indexes and Adapters,
    and never calls their write methods (judged once facade methods carry effect tags);
  - unset, it is a **workflow**: it may depend on whatever the other rules allow —
    Stores, Repositories, other Orchestrators, Adapters, and Supervisors to reach live Actors.
- **Supervisor** depends on its Actors, Orchestrators, Adapters and other
  Supervisors, and never on a presentation block
  (`ARCHITECTURE_VIOLATION_SUPERVISOR_DEP`). Its held state has two homes:
  - its **supervision state** — restart counts, live sets, run brackets — is a
    Store or Registry it **owns** (`owns`, one hop): private, read and written in
    full. A Supervisor owns nothing else (`SUPERVISOR_CONTAINMENT`), and nobody
    else depends on that state: a component that does is the intruder, and the
    finding is reported on it, naming the Supervisor and the state
    (`SUPERVISION_STATE_INTRUSION`);
  - **shared data** — a data component it does not own — it reaches only through
    `read`- and `lifecycle`-effect methods. A write to an entity's fields goes
    through a workflow: the Supervisor depends on the Orchestrator that does it
    (`SUPERVISOR_WRITE_SHORTCUT`, judged from its narrative call steps against the
    callee's declared effect; a callee that declares no effect is refused too).
    A read made on behalf of a request still passes; in practice the paired write
    forces the workflow out, and the read moves with it.
- **Actor** — a live Actor is **reached through its supervision**. A live handle
  is supervision, not data: a caller depends on a **Supervisor that supervises
  the Actor** and takes the handle from it (a lookup by id, or a runner checked
  out of a pool), with the Actor in its `dependsOn` too. A data component enters
  only when the live set has real query needs: then callers find the Actor by id
  in a **Registry its Supervisor maintains** through lifecycle calls (register
  and unregister a live handle), a directory of live handles that writes to no
  Store. A Registry the Supervisor owns is its private supervision state, which
  no caller depends on. Anything else is `ACTOR_REACHED_WITHOUT_SUPERVISOR`. A
  Supervisor depending on the Actor supervises it. The Actor itself may use
  Repository facades, Indexes, Adapters and Orchestrators, and never depends on
  its own Supervisor.
- **Method effects.** A contract method's `effect` says what it does to held
  state: `read` observes it; `write` modifies an entity's domain fields;
  `lifecycle` creates, destroys, or (un)registers an entity's existence or
  membership and never modifies its domain fields. The lifecycle effect is
  **closed under composition**: a lifecycle method calls only read and lifecycle
  methods besides its construction and local steps (`LIFECYCLE_CALLS_WRITE`).
  Both `write` and `lifecycle` are mutations: a Portal's read shortcut covers
  neither, and a durable Store needs a hydration read-back for both.
- **Store** may depend on an **Adapter** (its backend), another Store, or pure
  logic. It is depended *upon* by Indexes and Queries — never the reverse. Its writes are
  its own methods: the invariants a write keeps are pure logic it calls, and the events a
  write raises are the calling workflow's (or an Observer's).
- **Index** is an optional, read-only **projection over a Store**: it shares the
  Store's per-entry references and is kept in memory. It may depend on its Store and
  pure logic, and does **no IO** — reading data is the Store's work, so an Index
  that depends on an Adapter is `INDEX_DOES_IO` (an error since 7.0): put the
  read on the Store, which may depend on the Adapter. The Store never updates it — read and write paths are decoupled.
  As an **exceptional case**, when one Index's projection is itself worth
  re-presenting another way, a derived Index may depend on another Index — only
  one **owned by the same Repository**, and never in a cycle of Index edges
  (`ARCHITECTURE_VIOLATION_INDEX_DEP` otherwise). It is not a way to chain lookups:
  reach for it only when a second parse of the Store would duplicate state the
  first Index already holds (wairon's export tables over its scanned specs).
  An Index that **scans** a tree of project roots may read the configuration of
  the root it is walking, through that root's own binding — the same per-root
  binding it already resolves that root's files through — and nothing else of
  it (wairon's spec scan reads each root's `project.yaml` for the project graph).
- **Query** computes reads over its own Repository's Store: it depends **only on
  its Store, a backend Adapter or pure logic**, and it lives only inside a
  Repository (`UNOWNED_QUERY`).
- **Registry** is a directory of live things a Supervisor keeps — handles it
  registers and unregisters through lifecycle-effect calls, or its own supervision
  state — and writes to no Store. A Registry that depends on a Store, or that a
  Repository owns, is the retired write path (`REGISTRY_WRITE_PATH`, an error since
  7.0): its methods belong on the Store, and `wairon doctor --fix` folds them there.
  One standing alone that no Supervisor keeps is `REGISTRY_UNSUPERVISED`: a mistyped
  Store, or a directory nobody maintains.
- **Adapter** is a dependency-sink toward the system (its other side is external).
  It may use pure logic, but never a Store or any other Orchestrator. Workflows,
  read logic, Actors, Supervisors and the data blocks may depend on an Adapter to
  reach an external system. **Cross-subsystem client Adapter** (the one
  Adapter that depends *outward* on a Portal): a sibling subsystem is "potentially
  external" — designed to be swappable for a network service — so a local client
  Adapter is its only reachable surface, and it depends on the **remote subsystem's
  Portal** (its front door), which dispatches inward. It still may not depend on the
  remote subsystem's Orchestrators or Stores directly. **Shared Adapter**: an
  Adapter a subsystem publishes with `shared: true` (generic I/O: files,
  processes, outbound HTTP) is the one exception to that hop — any subsystem of
  the project may depend on it directly, judged by the matrix like an edge inside
  one subsystem. It holds no state and depends only on pure logic and other shared
  Adapters, and no pattern owns it.
- The narrative `call` graph and the `dependsOn` graph must both be **DAGs** (no
  cycles), and every narrative `call` must target a method on a declared dependency.

### Forwarders: required or removable

A **forwarder** is an Orchestrator whose every narrated method is one hand-off:
a single `call` or `dispatch` step, then the `return`. Forwarders are allowed,
and the rules above often require one:

- **Required.** A Portal never depends on an Adapter, so Portal → Orchestrator →
  Adapter is the canonical shape even when the Orchestrator only passes the call
  on. That Orchestrator is the seam where the Portal's shape is translated into
  the Adapter's and back, and where later work goes, so the Portal and the
  Adapter each stay simple and change on their own. The same holds whenever a
  caller could not make the call itself: a Portal in front of a `write`- or
  `lifecycle`-effect facade method (`PORTAL_WRITE_SHORTCUT`), an Observer in
  front of a Repository, pure logic in front of anything that is not pure, a
  caller in another subsystem in front of a component that subsystem does not
  publish.
- **Removable.** When **every** modelled caller could legally depend on and call
  the forwarded target itself, the hop adds nothing the rules require. It is
  reported as `REMOVABLE_FORWARDER` (a warning). "Legally" is the dependency
  rules' own verdict on the edge each caller would need, including a pack
  profile's `allowedEdges` and its `forbid-edge` assertions, so the warning never
  disagrees with the errors. One caller that could not make the call keeps the
  forwarder.
- **Kept on purpose.** A removable forwarder may still be the right design: the
  place where transformation will go, or one list of operations that several
  entry paths share. Keep it, and say why with a `lint.allow` for
  `REMOVABLE_FORWARDER` and a reason. Otherwise remove the hop and let the
  callers call the target directly.

A forwarder reached only from outside the narratives (a `register` step, an
`invokedBy`, a subsystem lifecycle entry) is never judged, and one no caller
reaches is the unused rules' finding, not this one.

### The Orchestrator, precisely

An Orchestrator is **logic as a flowchart**: ordered steps, conditions, branches,
loops, parallel dispatch and calls, where a call to another Orchestrator nests its
flowchart, down to leaf Orchestrators of native logic. It holds its collaborators
(constructor-injected, or closed over by a module of functions — see
[language-bindings.md](language-bindings.md)) and **no domain state**: each
call's state lives on the stack, so a shared instance is concurrency-safe and its
instantiation lifecycle is irrelevant to correctness.

- **All logic is a flowchart.** It is an Orchestrator's, an Actor's or
  Supervisor's own method over its own runtime state, or a type method for
  arithmetic over one value's own fields (§5). A verdict, a translation, a derived
  view and a multi-step workflow are all Orchestrators; what tells them apart is
  what they may depend on. **Local control flow** (guard clauses, a Store's
  `exists?` check) is fine anywhere.
- **The dependency class** says what an Orchestrator may reach:

  | `dependencyClass` | May depend on | Typical shapes |
  |---|---|---|
  | `pure` | pure Orchestrators only | a verdict over supplied facts, a format translation, a view or text derived from values it is handed |
  | `read` | pure and read Orchestrators, Stores, Repositories, Indexes, Adapters — reading, never writing | a derivation that loads its own source, a lookup that gathers the facts for a verdict |
  | unset (a workflow) | whatever the other rules allow | writes, sequences, transactions, reaching live Actors |

  Choose the narrowest class that holds, and split to reach it: loading in the
  workflow and deriving in pure logic makes the derivation replayable and
  testable without fakes.
- **One or more cohesive methods.** An Orchestrator is the unit that holds one
  set of collaborators. Its methods belong together when they serve one purpose
  and share those collaborators; groups of methods that call no common component
  are two Orchestrators in one.
- Dependencies are injected at construction; method arguments carry only the
  **workflow input**. For "same workflow over many repositories," prefer one
  instance per concrete dependency behind a shared interface; use dynamic dispatch
  only when the choice is genuinely per-call.

### Self-initiated and long-running processes

There is **no separate "Process/Daemon" block** — owning one live thing *is* the
**Actor's** defining job. An Actor holds the runtime state of one live thing — a
session, a connection, a timer, or an entity instance — and handles its events one
at a time, so that state has a single writer. Its **methods are full
flowcharts**: an Actor method may call Repository facades, Indexes, Adapters and
Orchestrators itself. A part moves into an Orchestrator only when something else
also triggers it, or when it is too big to read in place. An Actor never passes
itself to an Orchestrator; it passes values from its state and applies the result.
The **Supervisor** owns the *set* of Actors and their lifecycle (find-or-start by
id, stop, restart with backoff, unload idle instances) and may supervise other
Supervisors, so a runtime is a **tree** under one root Supervisor. The state that
bookkeeping needs is the Supervisor's own supervision state — a Store or Registry
it owns — and the live handles callers look Actors up by are a Registry it
maintains.

| Need | Modeled as |
|---|---|
| cron / scheduler | an Actor owning the timer; each tick is its own method, calling the Orchestrator that does the work |
| batch job | an Actor owning the iteration, handling each item itself or through an Orchestrator |
| stream / websocket consumer | an Actor owning the read-loop + an Adapter owning the connection |
| message-bus consumer | an Observer subscribing via a bus Adapter, or an Actor owning a poll-loop |
| daemon | an Actor owning a long-running loop |

**Entity Actors.** An Actor may be the live instance of an entity — an auction
lot, a match, a device twin. The entity type stays data with pure methods; the
Actor holds one instance's working state and handles its messages; the **Store
stays authoritative**, loaded when the Actor starts and written through the
Repository. Use an entity Actor when live in-memory interaction is the point; use
persisted status plus event-driven workflows when steps are minutes or days
apart. A live entity Actor is the **only writer of its aggregate** in its
process: every other writer messages it through its Supervisor (a cluster needs a
lease or sharded routing to keep one writer).

**Large decisions: the Decider shape.** When an Actor's handling of a message
holds real decision logic, split it: *decide* — a pure Orchestrator, given the
state and the message, returns a decision; *persist* — the Actor's method writes
it in the transaction it owns (§10); *apply* — only after the commit, the Actor
updates its own state; *act* — it notifies or emits through its collaborators.
The decision logic is then replayable and testable without the Actor.

**Timers.**

| Timer | Modeled as |
|---|---|
| per-instance and loss-safe (a heartbeat, an idle timeout) | state of the Actor that owns the instance |
| a deadline on an aggregate (a lot's end, an order's payment due) | a **field of the aggregate** (`lot.endsAt`), read by its Index; a sweep Actor handles what falls due |
| a timer that spans several aggregates | a schedule aggregate with its own Repository, fired by an Actor |
| a process-wide schedule (a backup every minute) | its own Actor |
| restart backoff, passivation | the Supervisor |
| an external scheduler | an Adapter |

A deadline kept as a field survives a restart with nothing preloaded: the sweep
finds whatever fell due while the process was down.

---

## 4. External I/O and emission — the Adapter

The **Adapter** is the recommended boundary to the outside world (a recommendation, not a requirement: using a library's simple API directly, or creating a handle such as a client or a process and using it, is valid by design; the Adapter keeps one place to change or migrate a library and lets other components make an outside call in one step), in two shapes:
1. **Behind a Store** — a DB/FS Adapter the Store translates domain calls into
   (`store.get` → `adapter.query(...)` → deserialize → entity).
2. **Standalone outbound** — an Orchestrator or Actor calling an
   HTTP/gRPC/email/message-bus Adapter directly for an external effect. An
   external tool — a linter run as a process, a policy engine behind an API — has
   the same shape: an Adapter runs it, and an Orchestrator interprets its output.

**Inbound vs outbound:** the **Portal** is *our* front door (others call us); the
**Adapter** is *our* client to external systems (we call/connect out, including
publishing). They are different roles, not duplicates. One edge needs no
Adapter: a call into another project's **library** (an `InProcess` Portal) is
made directly, from any component (§9, *Libraries are called directly*).

**Emission has no special block, and is optional.** Events are a pattern for
**decoupled reactions** — used when a producer should not know its consumers.
Realizations, smallest-first:
- *No bus (in-process):* "emit" is a **fire-and-forget** call — spawn a task/thread
  that invokes the handler/Observer; the producer does not await it.
- *Message bus:* emit by calling a **message-bus Adapter** (`publish(topic, event)`)
  — a normal `dependsOn → Adapter` edge; an Observer subscribes via a bus Adapter.
- *Simplest systems* may skip events entirely and call the next step directly.

There is no "EventPublisher" block in any case. Event topology is declared, not
inferred: a component lists the topics it `emits` and `subscribesTo` (L2
fields), and a MessageBus public interface's endpoints carry a
`direction: publish | subscribe`. The validator pairs the two by topic —
an emitted topic nobody consumes is `UNCONSUMED_TOPIC`, a subscription with no
source is `UNSOURCED_SUBSCRIPTION` (topics with external ends are acknowledged
via `lint.allow`). Trees that use no events see neither check.

### Abstractions: one contract, several implementers

A component marked `abstract: true` is an **abstraction**: it holds a contract that
several other components implement. Each implementer's contract lists the
abstraction in `implements` (a list: a local abstract component id, or an
`alias::name` extension point of another project, §9). **Callers depend on the
abstraction**, never on an implementer; the concrete implementer is chosen at
bootstrap. This is composition and polymorphism through a contract — **not**
inheritance. Pick the shape by the variation you actually have:

| The variation is… | Model it as |
|---|---|
| One engine per deployment (MySQL or Postgres behind a Store) | Several L4 implementations of **one** component's contract, each with its own `reaches` (§10) |
| Several live implementations used together (carriers, payment providers, rule sets, exporters) | An **abstraction** with one implementer per variant: `Carrier` ← `DhlAdapter`, `UpsAdapter` |
| A broadcast to whoever listens | **Events**: a topic and a payload, `emits` / `subscribesTo` |
| The same code, many live instances | **One Actor** and a Registry the Supervisor keeps |

Base classes are never modelled. A Portal over a Portal is a **gateway** (§7), or
two implementations of one Portal abstraction.

**What an abstraction is.** The mark stands on any block except an Observer, a
pattern or a UI block (`ABSTRACT_NOT_ALLOWED`). Its L3 contract declares the
methods; its L4 carries code linkage only — the file that declares the interface,
trait or Protocol — and no narrative, intent, calls or reaches
(`ABSTRACTION_HAS_BEHAVIOUR`), except a reach of a runtime catalogue entry the declaration itself
uses (`async-trait` on a Rust trait), which documents the stack and is no behaviour. An abstraction no concrete component implements,
directly or down a chain, is `ABSTRACTION_UNIMPLEMENTED` unless it, or one below it,
is exported with role `implement`; one with a single concrete implementer is the
notice `ABSTRACTION_SINGLE_IMPLEMENTER` — one engine behind a component needs
several L4 implementations, not an abstraction.

**The declaration is checked against the contract.** Where the code model reads
member signatures (TypeScript at exact grade, a Python Protocol or abstract base class), the interface is
compared with the abstraction's contract as a body is: parameters, return type and
whether it completes later. So the abstraction's code, its contract, each
implementer's contract and that implementer's code are held to one another. An
abstract class is as valid a declaration as an interface, whatever constructor,
helpers or default bodies it also holds: the design reads only the signatures it
declares for the contract's methods, and never models a body there or lets an
implementer inherit one, since each implementer realizes every method of its
contract in its own code (`UNREALIZED_METHOD` otherwise). A concrete class declares
nothing. In Python an abstract base class (`ABC` or `metaclass=ABCMeta`) with at
least one `@abstractmethod` declares, `__init__` and helpers included, and one with
none is a concrete class. An interface that extends another and an intersection
alias read as the one shape they are, the inherited members included. A declaration
nothing could compare (a language with no reader of member signatures such as Rust,
Go or Java, a file read below exact grade, or a member on a concrete class only) is
the notice `ABSTRACTION_DECLARATION_UNCOMPARED`, once per implementation: an
uncompared declaration is never silent, and never fails a gate.

**What an implementer owes.** It keeps the abstraction's stereotype
(`ABSTRACTION_STEREOTYPE_MISMATCH`) and owner (`ABSTRACTION_CONTAINMENT`), declares
every method of the abstraction with the same signature (`IMPLEMENTS_MISMATCH`), and
is no wider in effect or dependency class (`IMPLEMENTS_EFFECT_WIDER`), since callers
rely on the abstraction's. A local `implements` entry must name an abstract
component (`IMPLEMENTS_NOT_ABSTRACT`). A call that reaches, on an implementer
directly, a method its abstraction declares bypasses the abstraction
(`ABSTRACTION_BYPASSED`); the implementer's own extra methods are fine to call. In
code an implementer may import, extend or call into its abstraction's file; the
reverse is an undeclared dependency.

**Chains.** An abstraction may implement abstractions, at any depth: `Animal` ←
`Dog` ← `GoldenRetriever`. Every level is a whole contract: it states each method
of what it implements, or takes that method's signature with `signatureFrom` from
the level that states it (§9). Nothing is inherited. A concrete component is never
implemented, and a chain that returns to itself is `ABSTRACTION_CYCLE`. Calling a
narrower abstraction (`Dog` where `Animal` would do) is substitution, never a
bypass. A chain is for depth a system really has; one level is the normal shape.

**Finding codes.** A code an abstraction's method declares is one a caller of the
abstraction may meet, and only some implementers raise each (one carrier takes
several parcels in a shipment, another refuses them). It stands when at least one
concrete implementer declares it on its own method of that name, and that
implementer's code is held to it; a code none declares is
`ABSTRACTION_FINDING_UNRAISED`. An implementer may declare codes of its own that the
abstraction does not, a special state of one carrier: nothing reports them, and the
brief of a caller lists both, each with who declares it, so the caller handles the
abstraction's by code and relays the rest. An invariant owned by an abstraction is
asserted by its concrete implementers, each in its own write method of that name
(`UNASSERTED_INVARIANT`).

**Across subsystems.** An abstraction implemented from another subsystem is
published by its own subsystem with role `implement`, for that subsystem when the
entry names `consumers` (`ABSTRACTION_UNPUBLISHED`).

**Renames follow.** Renaming a method or parameter of an abstraction renames it on
every implementer in the project, down the whole chain, all or nothing; the dry run
names each one. The rename is asked of the topmost level that declares the method.
A hand edit or a moved method follows nothing, so `IMPLEMENTS_MISMATCH` reports
what drifted. Implementers in other projects are named, never written.

**One contract, several abstractions** is legal but the exception — one vendor
client serving two roles. It raises the notice `ABSTRACTION_MULTIPLE`; keep it to
one responsibility serving several roles and document it with a `lint.allow` and a
reason. Two abstractions whose same-named methods differ in params, returns or
effect cannot both be served (`IMPLEMENTS_CONFLICT`). An entry that is an ancestor
of another on the same contract is no second role.

**Portal parity.** An abstract Portal is a parity contract across transports: it
binds nothing — no transport, endpoints, auth or entry (`ABSTRACT_PORTAL_BINDS`).
Each implementer Portal binds its own transport and endpoints, and serves every
verb of the abstraction, or lists the ones it leaves out in `omits` with a reason.
`omits` stands only on a concrete Portal implementing a Portal abstraction and names
only verbs an abstraction of its chain declares (`OMISSION_NOT_ALLOWED`); any other missing verb is
`IMPLEMENTS_MISMATCH`. So an HTTP Portal and a CLI Portal can be held to one verb
set, the gaps stated rather than silent.

On the canvas an abstraction wears an «abstract» mark and each implementer draws a
dashed `implements` line with a hollow head to it, like a UML realization — a
relation of the design, never a dependency. Reachability flows from an
abstraction's methods to its implementers', and from Portal implementers to the
verbs of a Portal abstraction.

---

## 5. Object modeling: where behavior lives

Entities are **passive state**; behavior belongs to the object that can perform it.
The test: **can the object do this autonomously, using only its own state?**

- **Yes → an intrinsic method on the entity.** `order.total()`, `order.is_valid()`,
  `dog.bark()` — pure logic over the entity's own fields (computed values,
  invariants, self-contained state transitions).
- **No (it needs an external actor or system) → a method on the acting *block*,
  taking the entity as an argument.** An order cannot ship itself → a `Carrier`
  (an abstraction, §4) with `DhlAdapter.ship(order)`. A dog cannot take itself out → a
  `Caretaker` (an Orchestrator) with `take_out(dog)`.

This is the rich-vs-anemic balance, and it maps onto the blocks: **the Store holds
the entity; Registries/Orchestrators/Actors/Adapters act *on* it.** It keeps
domain logic out of passive data and prevents "god entities" that secretly
orchestrate. Behavior that belongs to **one live instance**, message by message,
lives on an entity Actor (§3), which still keeps the entity itself passive.

**Writes follow the aggregate.** An owner's value objects (a customer's address)
are saved with it in one Store call. A separate aggregate (the customer's
credentials) is written by the workflow, in one transaction when both must land
together (§10), with the ids generated in the workflow and the dependent
referencing its owner.

**Composition over inheritance.** The model has no class hierarchies. Variation is
expressed by **abstractions with several implementers** (see *Abstractions*, §4) and by **composition** (a pattern owns blocks). Inheritance is avoided;
"is-a" relationships that tempt a hierarchy are almost always "implements-an-
interface" or "is-composed-of."

---

## 6. Entities and types

Entities and value objects are **first-class type specs** (not one of the ten
blocks — they are the *data* the blocks operate on). Each is defined **exactly
once**, scoped by ownership:

- **Shared value objects** with no single owner (Money, Address, Email) → the
  **system-level `types/`** (sibling to subsystems, under L0).
- **Entities / aggregates** (Order, Customer) → defined in the **subsystem that
  owns their lifecycle** (the bounded context whose Store is authoritative):
  `<subsystem>/types/`.

A type is **never** redefined in multiple places and is **not** a sibling to all
subsystems. When other subsystems process an Order, they **reference the owner's
contract** (its L1 public interface) or hold a **local projection/DTO** (an
anti-corruption view) — they do not share or redefine the owning aggregate. An L3
interface references types by id, so signatures stay structured (which also makes
data-model/ER diagrams derivable — see §14).

### Type groups: organizing a large type surface

A shared contracts library can hold hundreds of types. A **type group** is a named folder of
types (`sdd_add_group`), and groups form a **tree**: a group may name a `parent`, and its folder
sits inside its parent's (`types/<root>/<child>/`). A type joins a group by naming it (`group`),
and moves between groups by changing it — its file follows. Groups are **layout and
presentation, never design**: type ids stay bare and project-global, no reference resolves
through a group, and grouping or re-parenting changes nothing a consumer spells. A group lives in
the shared `types/` folder or in one subsystem's `types/` (its *home*), and a group and its
parent share one home. The `type-groups` rule judges the tree: a type naming a group no spec
declares (`TYPE_GROUP_UNKNOWN`), a parent that does not exist (`GROUP_PARENT_UNKNOWN`) or lives
in another home (`GROUP_PARENT_CROSS_HOME`), a parent chain that loops (`GROUP_CYCLE`) are
errors; a file outside the folder its chain names is `TYPE_GROUP_MISPLACED`, a warning
`wairon doctor --fix` repairs by moving the file. The design export carries the tree as
`typeGroups`; the canvas folds a large type surface by group.

### Type expressions: one neutral grammar

Every structured type position — a param's `type`, a method's `returns`, a
field's `type`, a type method's and a signature type's params and returns — is
written in one language-neutral grammar, so a contract means the same thing to
every implementation language:

| Form | Meaning |
|---|---|
| `string`, `int`, `float`, `bool`, `bytes` | the scalar primitives (`int` and `float` are distinct; width is an L4 concern) |
| `date`, `datetime`, `duration` | a calendar day, an instant, an elapsed time |
| `void`, `any` | no value (a whole returns only; `()` is another spelling), and an unconstrained value |
| `list<T>`, `set<T>`, `map<K, V>` | ordered, unique, keyed; a map key is `string`, `int` or an enum |
| `T?` | T, or no value |
| `A \| B` | exactly one of the named types (a primitive or collection never joins a union) |
| `async T` | completes later with T — at the top of a returns only (`async void`) |
| `result<T, E>` | completes with T or fails with E — a whole returns only, or under its `async`; T may be `void` |
| `Invoice`, `billing::invoice`, `Page<T>` | a named type: an entity, value-object, enum or signature type |

"No value" (`T?`) belongs to a type; "may be left out" belongs to a position
and stays the `optional` flag on a param or field. Both together mean "may be
left out, and may be explicitly none".

An **enum** is a type of its own kind: a closed, ordered set of named values
(`values: [{ name, description? }]`), optionally with pure methods. A field
typed by an enum is a value domain, not a relation, so the ER diagram draws no
edge to it, and OpenAPI renders it as a string `enum`.

A **named scalar** is a value-object that declares `holds: <primitive>` in
place of fields: one value under a name (`order_id` holds `string`), a newtype
or type alias in every language (`type OrderId = string`). It holds one of
`string`, `int`, `float`, `bool`, `bytes`, `date`, `datetime` or `duration` —
not a union, not a named type, not `any` — and carries no fields beside it
(`NAMED_SCALAR_MEMBERS`). It is how a value that needs its own meaning gets a
name instead of staying a bare `string`, and how a choice that mixed in a
primitive (`PackSelection | string`) becomes a union of named types
(`PackSelection | PackPath`). Like an enum it is a value domain: the ER diagram
draws it compactly with no edge to it, OpenAPI renders it as its primitive's
schema under its name, and type-shape conformance compares it with the code's
alias through the language's dialect (`TYPE_HOLDS_MISMATCH`).

`result<T, E>` is the success-or-failure type the mainstream languages with
typed failures share (Rust's and Swift's `Result`, Kotlin's `Result`, F#'s
`Result`). In a language without typed failures it is written as its success
type: in TypeScript the function returns T and throws E, so code conformance
compares the annotation with T and never with E.

TypeScript spellings (`string[]`, `boolean`, `T | null`, `Promise<T>`,
`Record<K, V>`) and Rust's `Result<T, E>` and `()` are accepted as input and
stored in the canonical spelling; the write answers with each respelling.
`number` is not accepted ("int or float?"). Inline object shapes, inline
function types, string-literal unions, intersections, utility types and unions
mixing in a primitive are not in the grammar: each has a named replacement (a
value-object, a signature type, an enum). The writer refuses each of them; a
tree that already holds one still loads and stays lockable, with a warning per
position, and `wairon doctor --fix` rewrites every alias and proposes an `int`
or an enum where it can. How each form is written in a given language is in
[Language bindings](language-bindings.md#type-mapping).

---

## 7. Patterns (named compositions)

A **pattern** is a *named, rule-bound composition of building blocks, exposed as
one component (a facade)*. A pattern owns **only building blocks** — never another
pattern (§9).

### Repository
> The data-access-layer component for **one aggregate**, for state whose lookups or
> backend are worth keeping private behind one facade. It **owns** exactly one
> **Store** — the aggregate's entity and everything that must stay consistent with
> it, across as many tables as that takes — and the faces over it: optional
> **Indexes** (read faces, in memory, no IO), any **Queries** (computed reads), and
> optionally one **Adapter** (the backend). It contains **no logic of its own** and
> **no Registry**: the Store holds the data and is its one interface. The Adapter is
> **private behind** the Store and Queries. Its facade **forwards 1:1** to the Store
> (writes, and reads by key) and to the Indexes and Queries (reads); **consumers
> depend on the Repository facade only** — never the inner blocks.

A write is the Store's own method: `check → write`, the check pure logic the Store
calls; the events a write raises are the calling workflow's (or an Observer's), never
the Store's. A Registry beside the Store was the write path wairon 6 sanctioned; since
7.0 it is `REGISTRY_WRITE_PATH`, and `wairon doctor --fix` folds it into the Store —
its methods, narratives and code linkage moved, every reference retargeted. A write
does **not** touch the Indexes. Indexes are **projections over the Store** that share its
per-entry references — a value-content update is seen through the shared reference
with no index change; only create/delete, or an update that changes an *indexed
field*, propagates structurally from the Store to its Indexes. Write-time
constraints (uniqueness, validation) are checked against the **Store** (the
authoritative source) with pure validation logic — not via an Index.

**Index or Query.** An Index shares the Store's references, so it is never stale.
A read the backend computes on every call — an aggregate, a ranking, a report the
database assembles — is not a projection: it is a **Query** member, depending on
its Store or the backend Adapter (and pure logic). A custom computed query is a
Query, never an Adapter-backed Index method, and never a consumer→Adapter shortcut.

**Reads across aggregates.** A Repository stays a self-contained unit: a Query
never depends on another Repository's facade (two such Queries would also form a
cycle). A join falls into one of three cases:
- **within one aggregate** — a Store or Query method whose join is its implementation;
- **across aggregates** with small data or in different databases — a **read
  Orchestrator** joining the facades' results;
- **across aggregates in one database, as one statement** — a **read-model
  Repository** whose Query runs the join through the shared database Adapter.
  Declaring which aggregates a read model reads is not modelled yet; name them in
  its description.

**Mapping an ORM.** An object-relational mapper fits the model: the database
context (Entity Framework's `DbContext`, for one) is the database **Adapter** —
the connection, change tracking and the transaction context §10 has it issue;
entity mappings, navigation properties and `Include` joins implement a **Store**;
cross-aggregate projections and view-mapped keyless entities are read-model
**Queries**. The one habit the model pushes against is querying the context
straight from a workflow.

**The Store is the default; the Repository is earned.** Held state is **one
Store**: read logic, workflows and Actors depend on it directly (a Portal still goes
through an Orchestrator), and a standalone Store needs no `lint.allow` — the
`UNOWNED_STORE` warning is retired, and an allow naming it is the notice
`RETIRED_LINT_ALLOW_CODE`. A Repository earns its place when Indexes, Queries or a
backend Adapter are worth keeping private behind one facade, or write-time
constraints exist. A Store declares its `durability` like every Store (`durable` | `read-through` |
`ram-projection` | `cache`). The durability axis is **orthogonal** to the shape:
an in-memory Repository (`ram-projection` Store inside) and a persisted bare Store
(`read-through` file backing) are both legal quadrants. What is NEVER sanctioned is
the third path — folding held state into an Orchestrator's fields; hidden state
is invisible to every rule in this standard. And a **Registry** is no data shape at
all: it is a directory of live things a Supervisor keeps (`REGISTRY_WRITE_PATH` for
one writing a Store, `REGISTRY_UNSUPERVISED` for one nobody keeps) — a component that
itself holds persisted state is a *Store*, whatever its file I/O looks like. A **Query** has no standalone shape either: it lives only inside the
Repository whose Store it reads (`UNOWNED_QUERY`).

### gateway: a Portal variant
> A gateway is a **Portal** with the built-in `gateway` variant: a Portal that
> **authenticates, authorizes, validates or rate-limits before it dispatches**, and
> declares its inbound authentication in `auth`. Checking the credential `auth`
> declares — reading it from the request and verifying it — is the gateway's own
> admission step and may be a step of its narrative. A check that needs state or
> policy is logic it calls: Orchestrators it depends on — typically read logic
> that gathers the caller's grants and pure logic that rules on them — never
> members it owns. A Portal with no ingress checks needs no variant.
>
> Inside a declared **network**, the gateway is also the only Portal that may be
> entered from outside it, and the only one a modelled call from outside may land
> on (`GATEWAY_BYPASSED`; §9, *Networks and gateways*).

The variant carries the implementation guidance (§8). The Gateway *pattern*
(`Portal + ingress Orchestrator + interceptor Specialists`) is not a v6
stereotype; §8 lists how `wairon upgrade` moves it.

### The facade rule (mechanically enforced: `FACADE_FORWARDING`)
A pattern's facade does **pure 1:1 forwarding with no logic**: **every facade
method's authored narrative is exactly one `call` step targeting an owned
member.** More than one step, a `local` step, or a call that leaves the pattern
means the facade contains logic — a violation. The validator enforces this on
Repository facades as the `FACADE_FORWARDING` warning
(lint.allow-suppressible for deliberate exceptions); methods without an
authored narrative are governed by the detail dial, not this rule.

### No wildcard block
The model has no residual block for what fits nowhere else. A need that seems to
fit no block is a decomposition not yet made: held or derived state → a Store,
Index or Repository; behavior over a value's own fields → a type method; external
I/O → an Adapter; logic → an Orchestrator with the narrowest `dependencyClass`
that holds; one live thing → an Actor.

---

## 8. Roles (naming vocabulary)

Below patterns are **roles** — conventional names for Orchestrators (and some
Indexes) that share a block's rules but carry a documented name + recommended
interface. They are vocabulary, **not** distinct types.

| Role | Recommended interface | Underlying block |
|---|---|---|
| Router | `route(input) → destination` | Index (flat key→target) or a pure Orchestrator (rule-based) |
| Validator | `validate(x) → Result` | a pure Orchestrator |
| Scanner | `scan(scope) → findings` | a pure Orchestrator handed the scope, or a read Orchestrator that loads it |
| Mapper / Compiler / Evaluator | one transform method | a pure Orchestrator |

### The built-in variants

One step above roles sit **variants** — recurring shapes with a machine-recognized
identity (`variant:` on the component, resolved against the variant registry)
whose guidance travels into every agent brief. wairon ships a **built-in layer**.
The registry loads it first, then the global variants (`WAIRON_VARIANTS_DIR`, else
`~/.wairon/variants`), then the project's `.wai/variants/`; a later layer
**overrides a variant with the same id**, so a project can reword the built-in
guidance for its own team. A component's stereotype must equal its variant's
`base` (`VARIANT_BASE_MISMATCH`).

Variants carry **identity and guidance, not rules**. What an Orchestrator may
depend on is its `dependencyClass` field, which the validator enforces; one shape
can sit in either class, which is why the class is a field and not a variant.

| Variant | Base | Class | Shape | Discipline (guidance-enforced) |
|---|---|---|---|---|
| `arbiter` | Orchestrator | `pure` | subject + supplied world → deterministic verdict + reasons | NO I/O, no state deps — the caller gathers the world (companion shape: read logic or a workflow gathers, the arbiter rules); no clock/randomness; `idempotent` where it holds |
| `projector` | Orchestrator | `pure` when handed its source, `read` when it loads it | source model → self-contained derived view (snapshot, graph, artifact, digest) | ≤1 read facade or parameters-only; recomputed per call, owns nothing, writes nothing. NOT an Index: an Index is a maintained read model over an owned Store (or, exceptionally, over another Index of the same Repository) |
| `composer` | Orchestrator | `pure` when handed its values, `read` when it loads them | templates + values → authored text/file map | returns content, never writes or executes it; degrades gracefully on missing optional inputs |
| `codec` | Orchestrator | `pure` | format ↔ format, bidirectional | pure whole-value translation; inbound half validates + safety-checks; both directions in one component so the round-trip stays testable |
| `gateway` | Portal | — | a Portal that authenticates, authorizes, validates or rate-limits before dispatching | checks the credential its `auth` declares itself and calls logic needing state or policy, before it dispatches; writes still route through Orchestrators |

A variant is **promoted to a first-class stereotype** only when independent
projects/packs keep re-registering it, or when its edge rules exceed what guidance
can express.

### Retired stereotypes

`Specialist` and `Gateway` are not stereotypes in v6. A tree written by an older
wairon major that still types a component with either is moved by `wairon upgrade`.

| Retired | Becomes | Migration |
|---|---|---|
| `Specialist` | an Orchestrator with the `dependencyClass` its dependencies give it | `wairon upgrade` retypes it with that class, and rebases each Specialist-based variant onto Orchestrator |
| `Gateway` | the Portal it owned, with the `gateway` variant | `wairon upgrade` merges it: the owned Portal becomes the front door with `variant: gateway`, the Gateway's other members become that Portal's dependencies, its consumers and exports name the Portal, and the Gateway spec is removed. A Gateway it cannot merge (for example one that owns no Portal or several, a Portal that already has another variant, a Gateway owned by another component) refuses the upgrade, naming the hand steps |

**Router vs Portal vs Facade:** a **Router** selects a destination from *dynamic
input values*; a **Portal** is the *transport* boundary that *uses* a Router/Index
to dispatch; a **Facade** does *no* routing (the caller already chose the method).

---

## 9. Relationships, composition, and layering

- **`owns` (composition):** a pattern owns its member blocks — **exactly one hop**;
  patterns never own patterns, blocks own nothing. This makes depth finite (no
  "L2.5").
- **`dependsOn` (collaboration):** any component uses others.
- **Visibility rule:** a component may depend on (a) blocks within its own group,
  (b) the *facade* of any other group, or (c) any standalone block — **never** a
  block private to another group.
- **"Leaf" is graph-specific:** an *ownership-leaf* owns no sub-components (every
  block); a *dependency-sink* depends on nothing (typically a Store or Adapter). A
  read Orchestrator is an ownership-leaf that may still depend on a Repository —
  so it is not a dependency-sink. The two are orthogonal.

**Layering inside a subsystem:**
```
Ingress:   Portal  (with the gateway variant when it authenticates, authorizes, validates or rate-limits first)
Workflow:  Orchestrators: workflows, over read and pure logic
Data:      Store (default, one aggregate; its writes are its own); Repository = Store + optional Indexes (in memory, no IO) / Queries (read) + Adapter (private)
Process:   a Supervisor tree + Actors (sessions, connections, timers, live entity instances)
```

Workflow Orchestrators **use** Repositories; Repositories never contain a Portal or
an Orchestrator. **When you are tempted to nest a pattern inside a
component, promote it to a subsystem (L1)** — composition of *patterns* is an L1
concern. A **Saga** is therefore an L1-level arrangement (an Orchestrator + an
Observer + a sibling Repository for its persisted progress), not an L2 pattern.

### Crossing a subsystem boundary: published surfaces and their consumers
A component in another subsystem may depend only on what that subsystem
**publishes** in its `publicInterfaces` (`CROSS_SUBSYSTEM_PRIVATE_ACCESS`
otherwise), and the hop enters through a Portal (`CROSS_SUBSYSTEM_TARGET_NON_PORTAL`).
An entry may narrow who may use it with **`consumers`**: a list of subsystem ids.
Without it, any subsystem may depend on the entry; with it, only those listed
may — a dependency from any other subsystem is `CROSS_SUBSYSTEM_UNLISTED_CONSUMER`
(an error). When several entries publish the same component, each naming
consumers, the union of their lists is the whole set.

An own entry for an **Adapter** may say `shared: true`: generic I/O (files,
processes, outbound HTTP) that every subsystem of the project may depend on
directly, with no client Adapter, `trustedLink` or Portal in front. The edge is
judged by the stereotype matrix as an edge inside one subsystem is (a Portal never
depends on an Adapter, pure logic never does), and `consumers` still restricts who
may. A shared Adapter must be an Adapter (`PUBLIC_INTERFACE_SHARED_NOT_ADAPTER`),
owned by no pattern or Supervisor (`SHARED_ADAPTER_OWNED`), and depend only on pure
Orchestrators and other shared Adapters (`SHARED_ADAPTER_DEPENDENCY`), so it holds no
state and each deployable runs its own copy in-process. Generic I/O is no
responsibility, so the fan-out caps (`GOD_COMPONENT`, `EXCESSIVE_DEPENDENCIES`) do
not count a dependency on a shared Adapter.

### Transports: how callers reach a Portal
A Portal states its **`transport`**, one vocabulary shared with its endpoint
bindings: **network** (`HTTP`, `gRPC`, `GraphQL`, `MessageBus`, and `Custom` as
the escape hatch), **local** (`CLI`, `IPC`, `NamedPipe`, and `JSONRPC` for
JSON-RPC over stdio — a language server, a stdio MCP tool surface) or
**`InProcess`**: a library, whose verbs are its contract methods and bind no
endpoint. A Portal has one transport, one `auth` and one entry posture; a surface
that needs two is two Portals. JSON-RPC over HTTP is an `HTTP` verb with a
dispatch table. Which process hosts which Portal is implementation: the Portal's
L4 **`router`** names the router entry its own file exports, through which
whatever serves it hands it requests (route coverage reads the routes there).

### Entries: every verb is reached
Every Portal verb must be **reached**. Either a modelled caller reaches it — a
`call` step along a `dependsOn` edge, `alias::portal.verb` across projects, a
`dispatch` table, a `register` step — or the verb is an **entry**: callers
outside the design reach it over the Portal's transport. A Portal is not reached
merely by existing, so one nothing calls and nothing enters is
`UNUSED_COMPONENT` / `UNUSED_METHOD`, with both remedies named.

- Declare an entry with `invokedBy: { kind: entry, caller: "…" }` — on the
  Portal (every verb inherits it) or on one verb. The `caller` says who, as
  reviewable prose (browsers of the shop, the operator's terminal, an AI tool
  over stdio, the applications that link the crate).
- `kind: runtime` is for the process's own runtime invoking a method — a
  composition root, a timer, a signal, a framework callback — on any component.
- **Never invent an entry to silence a finding.** An entry says real callers
  exist outside the design. When the caller is inside the design, model the
  call; when there is none, remove the verb.
- An `Observer`'s subscriptions and the subsystem `lifecycle` roots reach their
  methods as before, and a contract that `implements` an imported extension
  point is reached by its producer.

### Networks and gateways
A project may declare **`network`** in `.wai/project.yaml` (`true`, or
`{ description }`): it and every member below it sit inside that network.
Networks nest, one level per declaring project; parts cannot declare one.

- An entry's **`scope`** is relative: `outside` (the default: callers from
  outside the innermost network containing the Portal) or `network` (sibling
  services inside it). A scope on a local or in-process verb means nothing
  (`ENTRY_SCOPE_NOT_NETWORK`).
- **Gateways.** Inside a declared network, only a Portal with the `gateway`
  variant may be entered from `outside`, and a modelled call crossing into a
  network must land on its gateway (`GATEWAY_BYPASSED`, an error). Traffic from
  the outermost network to the innermost passes one gateway per level.
- **Proof.** A `network` entry claims sibling callers, so the family run at the
  root proves each one has a modelled caller inside its boundary
  (`ENTRY_UNPROVEN`). A member validated alone counts it as declared.
- **Audience is a different axis.** An export's `audience` says who may design
  against a contract; scope says who can reach a verb at runtime. They meet in
  one place: a network verb exported beyond the project must be the outermost
  gateway, entered from `outside` (`EXPORT_BEYOND_NETWORK`).
- A project that declares no network never sees any of this: its entries are
  `outside` and any Portal may take them. Addresses never appear in specs —
  `wairon network` derives flows, policy and diagrams from this reach.

### Libraries are called directly
A library — a crate, a package, a jar, or an FFI/DLL surface — is a project whose
Portals are `InProcess`. Another project calls its exported verbs **directly**,
from any component: `alias::portal` in `dependsOn` and `alias::portal.verb` in a
`call` step. No client Adapter is required (`CROSS_SUBSYSTEM_NON_ADAPTER` and
`ARCHITECTURE_VIOLATION_PORTAL_DEP` exempt exactly this edge). Two checks take
the Adapter's place:

- **Purity** (`LIBRARY_CALL_IMPURE`): `pure` logic may call only library verbs
  declared `effect: none`, and `read` logic also `effect: read`; a verb that does
  I/O or writes (`io`, `write`, `lifecycle`), or declares no effect, is for
  workflows.
- **The language bridge** (`LANGUAGE_BRIDGE_MISSING`): an `InProcess` Portal
  with no `abi` is a native API in its project's `targetLanguage`. Called from
  another language it needs `abi: c` (a C-ABI shared library, DLL or FFI) or
  `abi: wasm`, or a network Portal in front.

Within one project nothing changes: a sibling subsystem's Portal is reached
through a client Adapter or a `trustedLink`; only an Adapter a subsystem publishes
as shared (generic I/O) is depended on directly from any subsystem. Wrapping a volatile third-party
API in an Adapter of your own — an anti-corruption layer that absorbs upstream
contract changes — remains a recommended pattern; it is never enforced.

### Extension points: contracts consumers implement
A producer that *calls* a contract its consumers *supply* — a trait, a
callback, a webhook — exports it with **`role: implement`** (typically the
Adapter holding the port). A consumer's L3 interface declares
**`implements: alias::name`** and states every method of it with the same
signature (`IMPLEMENTS_MISMATCH` otherwise); those methods count as reached,
because the producer calls them. In-process, the consumer registers its
implementation with a `register` step; over a network, the implementing
component is a Portal the producer calls through an Adapter.

### Forwarding a contract: `signatureFrom`
A method that takes its params and returns from somewhere else names the source
in **`signatureFrom`** instead of restating them: a signature type
(`billing.change_listener`, or `alias::name` across projects), or a contract
method `component.method` that its component reaches along a `dependsOn` or
`owns` edge — the shape of a facade or a forwarding Portal. The loader resolves
the source on every read, so the forwarding method can never drift from it.

---

## 10. Implementation variants (L4) — language-neutral rule

Structure (L2/L3) is *what it is*; the concurrency strategy (L4) is *how it is
realized*. **Concurrency is only a concern when shared mutable state is actually
accessed concurrently** — a single-threaded or simple system uses plain ownership
and skips this section entirely; do not add concurrency machinery a system does not
need. When it *is* needed, the rule, stated neutrally:

| Updating… | Strategy |
|---|---|
| one value, simple read-modify-write (counter, flag, single reference) | a single **atomic operation** — wait-free, ordered, cheaper than a lock |
| one location, compound update with no atomic equivalent (rare) | a compare-and-set retry (race-free; avoid over large/variable values) |
| multiple locations that must stay mutually consistent (a map; or two fields) | **serialize writes (in order) + wait-free snapshot reads** (the default) |

**Default = wait-free reads / in-order serialized writes:** readers read a snapshot
reference without blocking; writers are serialized so they apply in order; on
commit the snapshot reference is swapped for all readers. Values are held by
reference so the snapshot swap is pointer-only (zero-copy).

The concrete primitives per language (atomics, swappable references, sharded maps,
persistent structures, transactional backends) live in
[language-bindings.md](language-bindings.md). The standard itself prescribes only
the *strategy*, so it remains language-agnostic.

**Exceptions to the default:** write-heavy large collections → sharded locks or a
persistent structure; cross-store atomic transactions → a transactional backend via
the Adapter (see the unit-of-work rule below); single-writer (Actor) state →
wait-free reads, no write lock; non-shared / write-once state → plain ownership.

### Transactions & the unit of work

A transaction is a **value, not a place**. The doctrine, in five rules:

1. **The backend Adapter issues the transaction context.** The Adapter over the
   transactional external system (declared via `reaches` on its L4) exposes
   begin/commit/rollback as ordinary contract methods; `begin` returns an opaque
   transaction-context value. No other block ever creates one.
2. **The method that owns the workflow owns the scope** — an Orchestrator's
   method, or an Actor's own method when the Actor runs the workflow. Begin,
   commit, and rollback are narrative steps of that method — begin, then a
   `try` region whose calls carry the context, commit as the body's last step,
   rollback in the `catch` handler. The transaction boundary is thereby VISIBLE
   in the L5 narrative, reviewable like any other flow.
3. **The context travels as an explicit method argument.** Repository facades
   (and their inner Store) MAY accept an optional transaction-context
   parameter on write-face methods and pass it through to the backend Adapter.
   Never store the context in component state — a held transaction is hidden
   state and a concurrency hazard in one.
4. **In-memory state changes only after commit.** An Actor applies a decision to
   its own state after the commit step, never before: a rollback leaves nothing in
   memory to undo, and no reader sees a state the Store does not hold.
5. **Guarantee tags stay honest.** A method declaring `transactional`/`atomic`
   should either bind a transactional backend through its Adapter over that system or
   accept the context parameter. The validator checks claim↔declaration
   consistency (a narrative step asserting a guarantee must call a method
   declaring it) — whether the transaction actually holds is implementation
   correctness, proven by tests, not by the gate.

**Publish-and-persist atomically = the outbox pattern.** When a workflow must
persist domain state AND emit an event without a gap, do not call the bus in the
same breath as the write: append an outbox entry in the SAME transaction as the
domain write, through a **sibling outbox Repository** (the outbox is an aggregate
of its own, so it has its own Store), and let an Actor (or Observer on the
backend's change feed) drain the outbox, publish through the bus Adapter, and mark
entries delivered. A relay that restarts republishes, so consumers drop duplicates
by event id. The Saga arrangement (§9) composes with this: the outbox is its
delivery half, and the saga's progress Repository its memory.

---

## 11. Zero-copy / reference semantics (language-neutral)

The **Store** owns the authoritative per-entry reference. **Indexes** hold the
**same** references (shared, not value-copied), keyed differently — so reads are
zero-copy and **value-content updates are transparent**: updating the entity behind
its shared reference is seen by the Store and every Index at once, with no index
change. Only **structural** changes — create, delete, or an update that changes an
indexed field — propagate from the Store to its Indexes (an internal change-
propagation mechanism, *not* the domain Observer block). A write goes to the
Store alone; it never updates Indexes. (Where a language can't share references
safely, the binding appendix gives the equivalent.)

A derived Index — the exceptional Index over another Index of the same
Repository (§3) — projects that Index's references rather than the Store's,
and is dropped and rebuilt with it, so the same holds for it.

A coherent Index defined this way is **never stale**. A deliberately **evicting /
TTL cache** is a different thing — it is for *external or expensive-to-compute*
data, not a projection of an in-process Store. An external cache service (e.g.
Redis) is a caching **Adapter**; an in-process memo/TTL cache is a **Store with
`durability: cache`** — evictable, loss-safe, hydration-exempt, and VISIBLE as
held state. It is never a memoizing Orchestrator (an Orchestrator holds only its
collaborators) and never a private field inside a logic component (hidden state).

---

## 12. Infrastructure (not building blocks)

- **Message broker** — external infra (like a database). *Our client to it is an
  Adapter* (so publish/subscribe edges are visible in the graph — see §4).
- **Composition root / wiring (DI)** — the bootstrap that constructs the graph and
  injects dependencies. Infrastructure, not a domain block.
- **Cross-cutting** (authz, logging/metrics/tracing, config): coarse checks run at
  the ingress — a Portal with the `gateway` variant calls authentication,
  authorization, validation and rate-limit logic before it dispatches — plus infra
  facilities; fine-grained authz lives in Registries/Orchestrators. Config loaded
  at boot is infra injected at the composition root.

---

## 13. Right-sizing the model

The standard upholds good structure at **any scale** — it must not force
microservice / distributed / concurrent complexity on a system that doesn't need it.

- **L1 is optional.** A small system (a restaurant reservation app, a single
  webapp) can be **one subsystem ≈ the whole system** — the L1 layer collapses into
  L0. Use multiple subsystems only when there are real bounded-context or deployment
  boundaries.
- **Concurrency is optional** (§10) — only when shared mutable state is actually
  accessed concurrently. A simple single-threaded app uses plain ownership.
- **Events are optional** (§4) — a pattern for decoupled reactions, not a mandate.
  Without a message bus, in-process events are fire-and-forget calls; the simplest
  systems call the next step directly.
- **Use the smallest set of blocks/patterns the system needs.** A tiny app might be
  one Portal + a couple of Orchestrators + one Store. Don't add blocks,
  patterns, or layers a system doesn't require.

The *discipline* is the same everywhere (right block for the job, correct
dependencies, behavior on the right object); only the *amount* of structure scales.

---

## 14. Diagram generation

The spec tree is a typed graph, so it renders to diagrams with no extra
modeling. These surfaces are SHIPPED (interactive canvas, Mermaid, draw.io,
Excalidraw exports, and the flow modal):
- component + `dependsOn` → C4 / component diagrams
- `owns` tree → containment / module diagrams
- typed entities (§6) → data-model / ER diagrams
- L3 interfaces → contract views; L1 public interfaces → API maps
- **L5 narratives → sequence diagrams and flowcharts** (each `call` is a
  message; `parallel` fans out, `detach` renders fire-and-forget)

Designs should stay faithful to the typed model so the diagrams stay free.

---

## 15. Worked example: a live auction

Sellers list lots. Bidders watch a lot live and place bids; a bid in the last
seconds extends the lot's end. An open lot closes at its deadline, a payment feed
marks sold lots paid, and each seller has a dashboard of their lots, bids and
bidders.

| Component | Block | Responsible for |
|---|---|---|
| `bidding_portal` | Portal (HTTP and WebSocket) | bids, watch subscriptions, admin commands |
| `bidding` | Orchestrator (workflow) | `place(lotId, bid)`: load the bidder, hand the bid to the live lot |
| `lot_lifecycle` | Orchestrator (workflow) | `open`, `close`, `cancel`, `markPaid` — shared by the deadline sweep, admins and the payment feed |
| `bid_rules` | Orchestrator, `pure` | `decide(lot, bid, bidder, policy, now)`, including the last-second extension |
| `seller_dashboard` | Orchestrator, `read` | a seller's lots with their bids and bidders, joined across two Repositories |
| `live_lot` | Actor | one open lot's working state, its watchers, its heartbeat |
| `live_lots` | Supervisor | find-or-start a live lot by id, stop it, unload idle ones |
| `deadline_sweep` | Actor | the process-wide tick that closes lots whose deadline has passed |
| `outbox_relay` | Actor | publishing outbox entries through the event bus and marking them delivered |
| `auction_runtime` | Supervisor (root) | starting and stopping `live_lots`, `deadline_sweep` and `outbox_relay` |
| `lot_repository` | Repository | the lot aggregate: a Store over the tables `lots` and `bids` (its writes its own), an Index by id and by `endsAt`, and the Query `bid_history` |
| `bidder_repository` | Repository | the bidder aggregate |
| `outbox_repository` | Repository | the outbox aggregate |
| `auction_database` | Adapter | the database connection; issues transactions |
| `event_bus` | Adapter | publishing and subscribing to events |
| `watcher_sockets` | Adapter | pushing updates to watching clients over WebSocket |
| `payment_feed` | Observer | forwarding payment events to `lot_lifecycle.markPaid` |

```
bidding_portal    → bidding, lot_lifecycle, seller_dashboard, live_lots, live_lot
bidding           → bidder_repository, live_lots, live_lot
lot_lifecycle     → live_lots, live_lot
seller_dashboard  → lot_repository, bidder_repository
payment_feed      → lot_lifecycle, event_bus
auction_runtime   → live_lots, deadline_sweep, outbox_relay
live_lots         → live_lot
live_lot          → bid_rules, lot_repository, outbox_repository, auction_database, watcher_sockets
deadline_sweep    → lot_repository, lot_lifecycle
outbox_relay      → outbox_repository, event_bus
```

**Placing a bid.** `bidding_portal` hands the bid to `bidding.place`, which loads
the bidder through `bidder_repository`, asks `live_lots` for the live lot by id
(starting it, with its state loaded through `lot_repository`, when it is not
running) and calls `live_lot.placeBid(bid, bidder)`. That method is the Decider
shape (§3):
1. **decide** — `bid_rules.decide(lot, bid, bidder, policy, now)` accepts or
   rejects the bid, and moves `endsAt` when the bid lands in the last seconds; a
   rejection returns at once;
2. **persist** — begin a transaction through `auction_database`; in a `try`
   region, write the bid and the lot's `endsAt` through `lot_repository` and
   append a `bid_placed` entry through `outbox_repository`, both carrying the
   context; commit; on failure, roll back and rethrow;
3. **apply** — only after the commit, update its own leading bid and `endsAt`;
4. **act** — push the new standing to the lot's watchers through `watcher_sockets`.

`outbox_relay` later publishes `bid_placed` through `event_bus` and marks the
entry delivered.

**Closing.** The deadline is the field `lot.endsAt`, which the lot Index keeps in
order. On each tick `deadline_sweep` reads the lots that are due through
`lot_repository` and calls `lot_lifecycle.close` for each; `close` reaches the live
lot through `live_lots`, the same single writer a bid goes through. `live_lot`
checks `endsAt` against its own state before it closes, because a last-second bid
it handled first may have moved the deadline.

**After a restart.** Nothing is preloaded. A lot's Actor starts again on its next
bid, watch or close; lots that fell due while the process was down close within one
tick; the relay republishes entries it had not marked delivered, and consumers drop
duplicates by event id.

**The names.** Each component is named for what it is responsible for: a process
(`bidding`, `lot_lifecycle`), a live thing (`live_lot`), a set of them
(`live_lots`), an aggregate's data (`lot_repository`), an external system
(`auction_database`, `event_bus`), an audience or a feed (`seller_dashboard`,
`payment_feed`). Logic without collaborators is named for the rules it holds
(`bid_rules`). A method is a verb phrase that does not repeat its component's
words — `bidding.place`, not `bidding.placeBid` — and arithmetic over one value's
own fields is a method on its type (`lot.isOpen(now)`). A role word appears only to
tell apart components that share a noun, and it matches the block:
`lot_repository` is a Repository.

**The rules it demonstrates.**
1. **A live Actor is addressed through its Supervisor.** `bidding`,
   `lot_lifecycle` and `bidding_portal` reach a lot by id through `live_lots` and
   never hold it; each lists `live_lot` together with `live_lots` in `dependsOn`,
   since a call must target a declared dependency.
2. **One writer per live aggregate.** `live_lot` is the only writer of its lot in
   the process: a close from the sweep or an admin goes through `live_lots` just as
   a bid does. A cluster needs a lease or sharded routing to keep it so.
3. **The method that owns the workflow owns the transaction.** `live_lot.placeBid`
   begins, commits and rolls back, and changes its in-memory state only after the
   commit.
4. **Supervisors form a tree.** `auction_runtime` supervises `live_lots` and the
   two process-wide Actors.
5. **A Portal messages a Supervisor by id**, as an Observer may: `bidding_portal`
   adds a watcher to a live lot through `live_lots`.
6. **Deadlines are aggregate fields read by an Index.** A schedule aggregate is
   only for timers that span aggregates.
7. **Reads across aggregates go through read logic.** `seller_dashboard` joins
   `lot_repository` (its `bid_history` Query computes a lot's bids per call) with
   `bidder_repository`; the outbox is a sibling Repository, written in the bid's
   transaction.

---

## 16. Summary of binding rules

1. Two axes: containment (folders) and refinement (the three files per component).
2. Ten building blocks only; dependency rules fixed; the **Adapter** is the single
   external-I/O boundary.
3. A pattern owns **only blocks**, **one hop**, **never a pattern**; compose
   patterns at L1. The one block that owns is a Supervisor, owning its
   supervision state (its own Stores and Registries), private to it.
4. `owns` ≠ `dependsOn`; cross-group access is via facades only.
5. A Repository facade forwards 1:1 with no logic (single-`call`-to-owned-member
   narratives; enforced as `FACADE_FORWARDING`). A forwarding Orchestrator is
   required where a caller could not make the call itself (Portal → Orchestrator
   → Adapter), and removable where every caller could (`REMOVABLE_FORWARDER`,
   kept on purpose with a reasoned `lint.allow`).
6. State-owners (Store/Index for domain state; Supervisor/Actor/Registry for runtime state) ≠
   components holding only collaborators (Orchestrator/Query/Portal/Observer).
7. All logic is a flowchart: an Orchestrator's methods, or an Actor's or
   Supervisor's own methods over its runtime state. An Orchestrator's
   `dependencyClass` bounds its dependencies — `pure` on pure logic only, `read` also
   on read logic, Stores, Repositories, Indexes and Adapters, unset a workflow — and pure
   logic may be used by every block. Local control flow → anywhere.
8. Behavior lives where it can be performed autonomously; coordinated/external
   behavior lives on the acting block, taking the entity as an argument.
   Composition + interfaces over inheritance.
9. Entities are first-class types, defined once by their owner; referenced, never
   redefined, elsewhere. Interfaces are method contracts; fields are implementation.
10. The Actor owns one live thing and its methods are full flowcharts; the
    Supervisor owns the set of Actors, may supervise Supervisors, owns its
    supervision state, and reaches shared data only through read and lifecycle
    methods — writes go through a workflow. A live Actor is reached through its
    supervision — its handle taken from a Supervisor that supervises it, or looked
    up by id in a Registry such a Supervisor maintains — and is
    the only writer of its aggregate; the method that owns a workflow owns its
    transaction, and in-memory state changes only after commit. A lifecycle
    method changes what exists, never domain fields, and calls only read and
    lifecycle methods.
11. Structure is L2/L3; the concurrency variant is L4 (neutral strategy here,
    primitives in the language-bindings appendix). The bus client, composition root,
    and cross-cutting concerns are infrastructure, not blocks.
12. A Store covers one aggregate, is the default data component and holds its
    own writes (invariants are pure logic it calls, events the workflow's). Index
    and Query (read) are decoupled from it — Indexes are in-memory,
    reference-sharing projections that do no IO, Queries compute per call inside
    their Repository, and a write updates neither. A Registry is no write path: it
    is a directory of live things a Supervisor keeps. Reads across aggregates go through read logic or a read-model Repository.
13. Right-size: L1, concurrency, and events are all optional; use the smallest set
    of blocks a system needs, while upholding the same discipline at any scale.
14. A gateway is a Portal with the `gateway` variant. Variants load built-in →
    global → project and carry guidance, not rules. `Specialist` and `Gateway` are
    not stereotypes in v6 (`wairon upgrade` moves an older tree).
15. Every Portal verb is reached: by a modelled caller, or as a declared entry
    (`invokedBy: { kind: entry }`) whose callers are outside the design — never an
    entry invented to silence a finding. A Portal states one `transport`; entries
    are scoped `outside | network` by the networks projects declare, and inside a
    network only a gateway is entered from outside. A library (`InProcess`) of
    another project is called directly, checked for purity and language bridge.
