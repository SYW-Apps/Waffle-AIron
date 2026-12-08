# Direction: groups as reasoned namespaces

Status: direction, agreed in outline by the human on 2026-12-07. The design of record is the spec tree:
this is designed there and approved by the lock before it is built.

## Why

A large system should be many small scopes at many depths, not a few huge scopes at little depth.
Today wairon has one flat level of subsystems under the system and one flat level of components inside
a subsystem. A big system then shows as a few enormous canvas views: hard to render, hard to read, and
hard to follow. Only types can be grouped today.

Namespaces and folders are part of how a system is understood. Each segment should have a reason to
exist, and that reason should be written down, so a reader can rely on why the grouping is there.

## The rule: a group exists only when it can be reasoned

A group is a namespace segment that holds other parts of the design under one name. It has:

- a **name**;
- an **intent**: why this segment exists, why these members belong apart from the rest;
- a **responsibility**: what it holds together, stated so a member that does not serve it visibly does
  not belong.

When no honest name, intent and responsibility can be written, the group is not made. The members are
not forced under a name; the decomposition is reconsidered instead. An unnameable group is evidence
that the split is wrong, not that the namer lacked imagination.

The validator checks that the reasoning is present: a group without an intent or a responsibility is a
finding, with a floor like the intent floor. Whether the reasoning is right (a group described wrongly,
or a member that does not serve the group's responsibility) is a reviewer's judgement, taught in
`sdd-review` and `sdd-architect`.

The rule holds for every kind of group, existing type groups included.

## What a group is, and what it is not

- **Zero functional effect.** A group changes no rule. Ids stay bare and global, every reference
  resolves exactly as before, and dependencies go straight from component to component through the
  group, as code reads straight through a namespace. A group is never a boundary: it publishes nothing,
  hides nothing, and needs no lock of its own.
- **Direction is declared where it already lives.** "One way" between parts of the system is said by
  the existing per-subsystem `publicInterfaces` and `trustedLinks`, never derived from tree position.
  A rule a reader must infer from nesting becomes folklore.
- **Not a member.** A part or a project is a real boundary with its own folder and lock. A group never
  crosses a member boundary: it groups what one project holds.

## What can be grouped

One group kind, homed where its members live:

| Home | Members |
|---|---|
| The system (L0) | Subsystems, and shared types |
| A subsystem | Components, and that subsystem's types |

Choosing between a group of components and subsystems under a group: when each part has a public
surface of its own and a direction worth declaring (its own `publicInterfaces`, `trustedLinks` that
say what may reach it), it is a subsystem, grouped at system level. When the split is for reading only,
it is a component group inside one subsystem.

A group may sit under another group of the same home, so groups form a tree at any depth. Spec folders
mirror the group chain, as type-group folders do today.

## The canvas

A group is one node on the view that holds it. Opening it shows a subview with its members. A
dependency from outside onto a member is drawn as an edge into the group node, so a view stays small
while still showing that something below the group is reached. The internals stay one click away.
This is what makes deep systems readable: each view holds a handful of nodes, each with a stated
reason.

## Open points for the design

1. Whether a group with a single member is a finding. A segment with one child may be honest (room to
   grow named in its intent) or a wasted level. Recommendation: no finding; the reviewer judges it from
   the stated intent.
2. Whether a group suggests a code namespace or folder for its members' code (a brief hint, never
   enforced). Recommendation: a hint only, since code layout follows the language's conventions.
3. Approval: a group's name, intent and responsibility are design, so they are inside the approval
   digest. Moving a member between groups changes the member's design and re-opens approval.
4. The existing type groups gain the required intent and responsibility. The upgrade lists groups that
   lack them; it never invents the text.

## Decided 2026-12-08

- **Folders.** The human prefers that the spec folders match the code, where namespaces usually follow
  the folder structure. So a grouped subsystem's or component's spec files move into the group's
  folder, as type groups do today:
  - nested layout: `.wai/specs/<group-chain>/<subsystem>/…` and
    `<subsystem>/<group-chain>/<component>/…`;
  - flat layout: the chain inside each kind's folder (`subsystems/<chain>/<id>.yaml`,
    `components/<chain>/<id>.yaml`, `interfaces/<chain>/…`, `implementations/<chain>/…`).
- **References stay bare global ids.** The loader indexes every spec by id wherever its file sits, so
  moving files between groups breaks no relation and needs no reference rewritten. Unlike code imports,
  a regroup is never a rename. A namespaced display path (`payments/ledger/ledger_store`) shows the
  chain in the canvas, status and briefs. Namespaced references (`payments.ledger.ledger_store` as the
  form a relation is written in) were considered and declined: every regroup would become a rename
  cascading through every caller.
- **One group spec, one member kind per group.** A group states what it `holds`: `types` (today's
  groups, the default), `subsystems` (homed at the system) or `components` (homed in a subsystem).
  Mixed members would need one folder in two places.
- **A move is one write.** Regrouping a component moves its component, contract and implementation
  files together; regrouping a subsystem moves its whole folder.
- **Staging.** PR 1: model, the reasoning rule, folders and tools, export, status, briefs, skills, and
  the listing of existing type groups that lack reasoning. PR 2: the canvas group nodes and subviews.
