# Service platform

Status: design, 2026-12-14. Phase 1 is part of v7 stable.

## Why

The "one design, two languages" feedback built one service twice, in C# and
in Rust, from one wairon design. About 40% of each codebase had no spec
(38% C#, 44% Rust), and most of the difference between the two languages
sat in that unspecified part:

| Unspecified group | C# | Rust | What it is |
| --- | --- | --- | --- |
| Host and HTTP plumbing | 17 kB | 44 kB | API-key and OIDC checks, request log, error-to-HTTP mapping, health, wiring |
| Shared helpers and outside clients | 15 kB | 30 kB | retry, background-work queue, deadline, clock, secrets |
| Wire formats and DTOs | 48 kB | 47 kB | wire dates, booleans sent as strings, the result-code catalog |
| Settings | 20 kB | 16 kB | names, defaults, start-up checks |

21 of the 97 gaps the Rust build logged sat in this part. Builders found
every one of them; the tree had nowhere to say them.

| Ask | Today | Missing |
| --- | --- | --- |
| Settings | Nothing. A step's `auth.from` takes an opaque `env:NAME`; L4 `injectedParams` names a config object | A declared setting: name, type, default, start-up check |
| Request pipeline | One Portal `auth` scheme (OpenAPI-shaped); the `gateway` variant as prose | Ordered guards; a scheme per guard; per-verb scopes; token audience; failure-to-status mapping |
| Wire formats | Named scalars (`holds`), enums, kinded value-objects | What the wire carries, its grammar, its time zone; an enum value's wire spelling |
| Deadline | Nothing; contracts carry `deadline?` and `ct` params by hand | A deadline as a property of the method; a rule against runtime mechanics in contracts |
| Runtime ports | `effect: io`, shared Adapters, catalogue `kind: runtime` | A named shape for the ports a service needs, and a check that logic uses them |

## Decisions (2026-12-14, with the maintainer)

* Phase 1, in v7 stable: settings, Portal guards with failure mapping, wire
  formats, and the deadline with a rule against runtime mechanics. Runtime
  ports come as a convention (built-in Adapter variants, an example and one
  rule), not as a new kind of block.
* Phase 2, after: typed facts about outside contracts (an Adapter's host,
  path, headers, attempts, backoff, timeout; a Store's columns, precision,
  indexes), partner-side wire formats, and a lint for such facts written in
  L4 prose; the framework a language binds (host, async runtime, DI,
  persistence library); per-language L4 of one contract (feedback R6).
  A setting's binding already belongs to its L4.
* Settings live on the component that reads them.
* A Portal's pipeline is a list of guard components, so each guard has a
  contract, a narrative and code like any other block.

Everything here is logical design. Which value a setting takes in which
environment is deployment, which wairon does not model: the tree says a
setting exists, its type, its default and what makes it valid, never its
value per stage.

## 1. Settings

### The declaration

A component declares the settings it receives, in `settings` on its L2 spec:

```yaml
settings:
  - name: databaseUrl
    type: string
    description: The PostgreSQL connection string.
    secret: true
    check: a postgres:// URL
  - name: scanClaimTimeout
    type: duration
    default: 30s
    check: between 1s and 5m
```

| Field | Meaning |
| --- | --- |
| `name` | An identifier in the project's method casing, unique within the component. Neutral: never `DATABASE_URL`, never `ConnectionStrings__X` |
| `type` | A neutral type: a primitive, a named scalar or an enum (a log level). A type position like any other: resolved (`UNDEFINED_TYPE_REFERENCE`), counted as a use by `UNUSED_TYPE`, rewritten by a type rename, and listed by delete and find-references (as a type use, never a depends-on reference, though a component holds it). It joins the type-expression path table (component kind, `settings[].type`) the family scan and migrations walk, so an `alias::name` setting type is a cross-project reference (`EXTERNAL_NOT_EXPORTED` judges it, `isTypeResolved` leaves it to that rule) and promote, demote, alias rename, internalize and externalize respell it (the migrations' position-to-kind table, `KINDS_AT`, names a component among the holders of a `type` position, so the respelled reference is written back to its component). An alias spelling in it is `TYPE_SPELLING_STALE`, and `wairon doctor --fix` respells it by re-saving the component, as it re-saves an interface or a type. The writer refuses an own type that is not a primitive, a named scalar or an enum, exactly where the gate reports `SETTING_TYPE_NOT_SCALAR`; another project's type (`alias::name`, or a bare name a `use` import supplies) is judged by neither, its shape being the producer's |
| `default` | The value when none is given, in the type's literal form (for an enum, one of its values) (a duration as a number and a unit: `500ms`, `30s`, `5m`, `2h`). Absent: the setting is required, and a start without it fails |
| `check` | Prose: what makes a value valid, checked at start-up |
| `secret` | The value is a secret: never logged, read through a `secrets` port when the project has one |
| `description` | What it is for |

"Reads" means the component **receives the value when it is built**: the
composition root reads the environment and hands the value in. The
component does not read the process environment itself.

* Only the declaring component receives a setting. Another component that
  needs the value asks the owner through its contract.
* A setting many components need is declared once on a **shared Adapter**
  (a `platform_settings` Adapter, `shared: true`), which any subsystem may
  depend on. A Store is not the place: an Adapter may not depend on one,
  and a Store is not reachable across subsystems.
* Pure logic takes no settings: a value it needs comes in as a parameter.
  A `pure` Orchestrator declaring settings is `SETTING_ON_PURE_LOGIC`
  (error).

Checks on the declaration:

* `SETTING_DEFAULT_INVALID` (error): the default does not parse as its
  type (a literal of the held primitive, or, for an enum, one of its
  values). The type is read by its canonical spelling first, so an alias
  such as `boolean` is judged as `bool`.
* `SETTING_SECRET_DEFAULT` (notice): a secret with a default.
* `SETTING_NAME_DUPLICATE` (error): two settings of one component share a
  name, compared by name key (`databaseUrl` and `database_url` are one).
* `SETTING_NAME_INVALID` (warning): a name that is not an identifier in the
  project's method casing, naming the casing. The platform's spelling
  belongs in a binding.
* `UNDEFINED_TYPE_REFERENCE` (error, the existing code): a setting type
  that resolves to nothing.
* `SETTING_TYPE_NOT_SCALAR` (error): a setting type that resolves, in this
  project, to something other than a primitive scalar (string, int,
  float, bool, bytes, date, datetime, duration), a named scalar or an enum
  (`any`, `void`, an alias of `any` such as `json`, an entity, a record, a
  kinded value-object, a signature, a collection or union). The writer refuses it too; this holds the rule at the gate
  for a hand-stored spec. Another project's type is not judged here, and
  neither is an ambiguous bare name (several own types match and nothing
  in the component's subsystem settles which is meant): there is no one
  type to judge, and `AMBIGUOUS_TYPE_REF` already reports it. The writer
  leaves both alone too.
* The type and default checks (`UNDEFINED_TYPE_REFERENCE`,
  `SETTING_TYPE_NOT_SCALAR`, `SETTING_DEFAULT_INVALID`) are a rule of
  their own, `setting-types`, run right after `setting-declarations`,
  which keeps the name and secret checks.

### Citing a setting

A narrative step names the settings it uses in `settings: [name, ...]`. A
method with no steps names them beside its `calls`, in the method's own
`settings` (never beside a narrative, as `calls`). Each name must be one
its component declares (`SETTING_UNDECLARED`, error).

A step's `auth.from` gains a checked form, `setting:<name>`, resolved the
same way. The opaque forms (`env:NAME`, a config key) stay accepted.

A declared setting that no step, method and `auth.from` cites is
`SETTING_UNUSED` (notice). It is held back while the tree is designed only
to components or interfaces (the depth gate), as other completeness
findings are. A binding is not a citation.

### Binding to the code

How a setting reaches the code differs per language and platform
(`DATABASE_URL` against `ConnectionStrings__SafeShipping`). Any L4 of the
component may say it in `settingBindings: { databaseUrl: DATABASE_URL }`.
A binding belongs to its L4: several L4 of one contract are sanctioned
(one engine per deployment, a Postgres and a MySQL realization), and each
binds a setting for its own realization, so different names across them
are legitimate and never compared.

* A binding is code linkage, outside the approval, like `sourcePath`.
* A binding naming a setting the component does not declare is
  `SETTING_BINDING_UNKNOWN` (warning).
* The bound name is looked for across every source file the project
  analyzes, because the composition root, not the L4's file, usually
  reads it (`SETTING_BINDING_UNREALIZED`, a warning at exact grade when
  the project declares source roots; a notice below exact grade, where a
  pattern or generic scan can miss a literal, and a notice when no source
  roots are declared (`rules.conformance.sourceRoots`): then only the
  files the specs name are read, rarely the composition root, and the
  notice says to declare them).
* Matching: the bound name and every string literal and property name of
  the code are split alike into key segments on `__`, `:`, `.` and `/`.
  A binding is realized when its segments appear as a contiguous run of a
  code name's segments (`ConnectionStrings__SafeShipping` matches
  `"ConnectionStrings:SafeShipping"`, `DATABASE_URL` matches
  `process.env.DATABASE_URL`), or when its last segment alone is a whole
  code name (`GetConnectionString("SafeShipping")`, where the platform
  supplies the section). The second form is deliberately lenient: a key
  ending in a common word may be matched by an unrelated literal.
* Per-language L4 of one contract (feedback R6) are Phase 2; a binding
  already belongs to its L4.

### Rejected

* **A settings spec file per subsystem.** One more spec kind, and the owner
  of each setting becomes a convention again.
* **One project-level table.** Loses ownership and grows without bound.
* **A settings Store.** Adapters, the commonest readers, may not depend on
  a Store, and a Store does not cross subsystems.
* **Values per stage or environment.** Deployment, not design.

## 2. The request pipeline

### Guards

A Portal lists the guards every request passes before dispatch, in order:

```yaml
guards:
  - component: request_log
    method: record
  - component: api_key_check
    method: admit
    auth: { scheme: apiKey, in: header, name: X-API-Key }
  - component: oidc_check
    method: admit
    auth: { scheme: openIdConnect, openIdConnectUrl: "https://issuer/.well-known/openid-configuration", tokenAudience: safe-shipping }
    verbs: [submitScan]
```

* A guard component is an Orchestrator whose variant is `guard`
  (`GUARD_NOT_A_GUARD`, error); whether `guard` is an Orchestrator variant
  is the existing variant check's business, so a project may override the
  variant. It is named in the Portal's `dependsOn`, and the method is on
  its contract (`GUARD_METHOD_UNKNOWN`, error). A pipeline runs each
  guard once, in its place: the same component and method listed twice
  is `GUARD_DUPLICATE` (error).
* A guard lives in its Portal's subsystem: a `dependsOn` edge to a
  non-Portal in another subsystem is `CROSS_SUBSYSTEM_TARGET_NON_PORTAL`,
  so one guard is not shared across subsystems (each subsystem's Portals
  have their own), and moving a guard, or its Portal, alone to another
  subsystem is refused by that same check: move them together.
* `verbs` limits a guard to some verbs, or capabilities on a generic
  dispatch Portal; absent, it runs for every one. Each name must be one of
  the Portal's (`GUARD_VERB_UNKNOWN`, error).
* An abstract Portal binds nothing and takes no guards
  (`ABSTRACT_PORTAL_BINDS`, the existing check, gains `guards`). Its
  verbs' `scopes` are part of the parity contract: `IMPLEMENTS_MISMATCH`
  (the existing check) gains them, so every implementer restating a verb
  carries the same scopes, and `SCOPE_UNDECLARED` judges them against
  each concrete Portal's own schemes. The public surface carries each
  method's scopes on every contract entry, an abstract Portal's and an
  extension point's included, so the check reads an extension point's
  scopes from its pinned entry.
* A guard method is reached through the Portal: reachability treats each
  guard as called by every verb it runs for, as a dispatch table is.
* A verb's narrative that also calls one of its own guards restates it:
  `GUARD_RESTATED` (notice), judged once, never also a missing call.
* The variant's guidance: a guard admits, rejects or annotates a request
  and never dispatches it; a rejection answers through the Portal's
  failure mapping. Request logging is a guard too: it logs the request
  it is handed. Timing is not: a guard runs before dispatch and never sees
  the response, so timing a request belongs in the Portal's own code, or a
  later phase. The
  `gateway` variant's guidance changes to "list admission checks as
  guards"; `gateway` stays as the name for a Portal whose job is admission.

### Authentication

* A Portal's `auth` stays one scheme: the scheme of every verb no
  authenticating guard covers.
* A guard entry may carry its own `auth` (the same OpenAPI-shaped scheme).
  A verb's security is the schemes of the authenticating guards that run
  for it, else the Portal's `auth`. The OpenAPI export writes each verb's
  security from that as ONE security requirement object: several
  authenticating guards on one verb are an AND (every guard must admit),
  never alternatives. The import reads it back the same way.
* `PORTAL_AUTH_UNMET` reads the called verb's security the same way: its
  guards' schemes, else the Portal's `auth`; for a cross-project call, the
  producer's `verbSecurity` for the verb, else its entry's `auth`.
  `auth-source-wiring` reads it the same way, so a modeled `auth.from`
  (`component:<id>`) on a call into a verb only a guard's scheme secures
  is judged too (`UNKNOWN_AUTH_SOURCE`, `AUTH_SOURCE_NOT_PROVIDER`,
  `AUTH_SOURCE_UNWIRED`).
* `tokenAudience` (new field on a scheme): the audience an OIDC or bearer
  token must carry. (`audience` already means the exposure ceiling on a
  surface entry.) It is part of a scheme's identity in the OpenAPI export:
  two schemes differing only in their token audience are two schemes,
  never merged.
* The credential parameter the export leaves out of an operation (the
  security scheme carries it) follows the verb's actual security: each
  scheme that secures it, its guards' schemes included, else the Portal's
  `auth`. Several are named under `x-wairon-credential-param` as a list in
  scheme order.
* Per-verb scopes: a Portal verb declares `scopes: [name, ...]` on its
  contract method; each must be a scope one of the verb's schemes lists
  (`SCOPE_UNDECLARED`, error). The OpenAPI export lists each scope under
  every scheme of the verb whose `scopes` declares it, for every scheme
  kind (3.1 allows role lists), not only OAuth2. A scheme's offered
  `scopes` are valid for any scheme kind: an OAuth2 scheme writes them in
  its flow, and any other kind as an `x-wairon-scopes` mark
  (`[{name, description}]`) on its security scheme, for the Portal's
  `auth` and each guard's `auth` alike, which the import reads back.
* A dispatch table entry on a generic dispatch Portal may declare `scopes`
  too: the capability's scopes, judged by `SCOPE_UNDECLARED` as a verb's,
  carried on the surface beside its `verbSecurity`, and written by the
  OpenAPI export with the whole dispatch table under
  `x-wairon-capabilities` (`{capability, component, method, description,
  scopes}`), which the import rebuilds, scopes included.
* The export writes the whole pipeline once, on the document:
  `x-wairon-portal-auth`, ALWAYS (the key of the Portal's scheme, or
  `none` when the Portal has no auth, so an import never takes a guard's
  scheme for the Portal's; only a document carrying neither that mark nor
  `x-wairon-guards` falls back to its document-wide or only scheme), and
  `x-wairon-guards` listing EVERY guard in
  pipeline order (component, method, scheme, verbs and capabilities,
  failure type, failures), a guard narrowed to capabilities alone
  included. Which guards run for an operation is derived from it; the
  import rebuilds every guard from it. Every guard's auth scheme is in
  `securitySchemes` and every guard's and capability's failure type is a
  component, whether or not it answers on any operation, so neither mark
  names a missing key.
* When one document holds several entries of one component (several
  exports or narrowings of one Portal), the pipeline marks
  (`x-wairon-portal-auth`, `x-wairon-guards`, `x-wairon-capabilities`,
  `x-wairon-errors`, `x-wairon-unresolved-failures`) are written per
  entry: each an object keyed by entry id, its value the mark as a lone
  entry writes it, carrying that entry's pipeline as the surface projected
  it on that entry. Each operation names its entry as its one tag, and the
  import reads the marks per entry.
* A capability is reached through the Portal's dispatch operations (the
  verbs whose narratives dispatch it, else every verb), so those
  operations also answer the capability's own mapped failures and those of
  guards that run only for capabilities, each with its own failure type as
  the body. The import keeps them attributed to the capability or guard,
  never as the verb's own E. Attribution is per operation, never over the
  whole Portal's map: a response's codes are the codes of THIS operation
  (its verb's own failure values, its guards', its capabilities') that the
  mapping sends to that status. In a wairon export the verb's
  `result<T, E>` is read from its `default` response alone, so a verb with
  no result never imports as `result<T, E>` with a guard's E. The surface
  carries each capability's failure type, values and dispatching verbs
  (`capabilities`) for this.
* A pin's carried facts include each capability's scopes, security and
  failure facts, and the surface diff (`sdd_surface_diff`) writes a row a
  client can act on for each pipeline change: a scope added or removed
  (verb or capability), a guard added, removed, reordered or re-schemed, a
  failure status that moved, the token audience, a deadline limit. A
  deadline POLICY change (none, optional, required) gets its own client
  row (`getStats now requires a deadline (was optional)`), judged before
  the generic "a type it names changed shape" signature row, so it never
  falls into it. A guard's or capability's failure type that changed gets
  a row (`guard api_key_check.admit now fails with auth_failure (was
  key_error)`), and so does a change to an own guard or capability
  failure type's values or shape (`failure type key_error gained value
  KEY_REVOKED`, `... changed shape`), so a content digest moved by a
  guard-only closure type always has a row; and a capability whose
  dispatching verbs changed (`capability "report.run" now dispatched by
  ...`).

### Failure mapping

A verb that can fail returns `result<T, E>`: its failure type E already
names its failures, usually an enum of codes or a kinded value-object. A
Portal maps those values to transport statuses:

```yaml
errors:
  - code: SCAN_NOT_FOUND
    status: 404
  - code: SCAN_ALREADY_CLAIMED
    status: 409
```

* `code` is a value of the failure type of a verb the Portal serves (an
  enum value, or a value of a kinded value-object's discriminator), of the
  method a dispatch capability of the Portal targets, or of a guard method
  that runs for a verb or capability (`ERROR_CODE_UNKNOWN`, warning). A
  code answers one status: one code mapped twice on a Portal is
  `ERROR_CODE_DUPLICATE` (error), whatever the statuses. A
  failure type another project owns is read where its producer is held:
  a contained member or `../` path producer live from the family scan (its
  export table and types, as a member's extension point is read), a
  hosted or git producer from its pinned snapshot (its enum values, or
  its kinded type's discriminator values). Only for a producer neither
  pinned nor in the scan is that type unread, and the suspension is
  narrow, never the whole Portal's: a mapped code no readable type of the
  Portal holds is left unjudged (no `ERROR_CODE_UNKNOWN`) only because a
  verb, capability or guard carrying the unread type might hold it, and
  the unread type's values raise no `ERROR_UNMAPPED`, being unknown. Every
  code a readable type holds is judged as always, and every verb,
  capability and guard whose type was read keeps all its checks.
* `status` follows the Portal's transport: an HTTP status 400-599, a gRPC
  status name, a JSON-RPC error code, a CLI exit code 1-255. Other
  transports take no mapping (`ERROR_MAPPING_TRANSPORT`, error).
* A value of a verb's failure type that no entry maps is `ERROR_UNMAPPED`
  (notice; held back below interface depth); it answers the transport's
  default failure, which the OpenAPI export already documents.
* The OpenAPI export writes each verb's mapped failures as its responses,
  and carries the whole map as `x-wairon-errors`, so an import reads it
  back. Every guard's failure type this project owns is always written as a document
  component, mapped or not and whether or not the guard runs for any
  operation, so `x-wairon-guards` never names a missing key and the round
  trip keeps the type and its closure.
* How a foreign failure type travels: a guard's or capability's failure
  type another project owns is carried by reference only. The surface's
  `failureType` is an `alias::name` kept as written when the design
  writes one; a bare name an explicit `use` list names is rewritten by
  the projector with that alias (it reads the configuration before it
  copies the pipeline). A bare name a local spec holds is the project's
  own and never rewritten, and a bare name only a `*` import supplies
  stays bare. `failures` is absent, and
  the type is not in the snapshot's closure (the projector reads no pins
  or family). Beside the reference the surface carries
  `failureProducer`, the producer id a declared external's alias names
  (read from the configuration), and `carriedFactChanges` and
  `changesSince` compare such a foreign failure type by producer and
  local name when both sides carry a `failureProducer` (otherwise as
  written): an alias rename of the same producer is no change, and
  another producer's type of the same name is a change with a row. A known
  limit: a reference through a project member's alias carries no
  `failureProducer` (a member declaration carries no id, and the
  projector reads no family), so it is compared as written; a member
  alias rename is a family migration, whose re-lock already names it. The
  OpenAPI export writes `failureProducer` beside `failureRef` in
  `x-wairon-guards` and `x-wairon-capabilities`, and the import reads it
  back. The OpenAPI export resolves the type from its render context
  (the external's pin, or the member's surface), as it resolves a
  foreign type an operation names, reads its values, attributes each
  mapped code to the guard or capability that owns it and writes those
  responses with the type as their body (a component keyed
  `<alias>.<id>`); the marks name both its `failureRef` and its
  `failureType` key, and the import attributes by that component's
  values. When the render context cannot resolve the type, its codes get
  no response and the mark carries the `failureRef` alone.
* A general limit of the OpenAPI codec, in every type position: it
  resolves only the project's own type ids and `alias::name` references.
  A foreign type written as a bare name (one a `*` import supplies, or,
  for a verb's own E or any operation type, any bare `use` name) is not
  resolved, and the export answers its codes with no response. Which
  `x::name` is foreign is decided by the render context's declared
  aliases (the project's externals and members): a reference whose
  prefix is a declared alias resolves strictly through that alias's pin
  or surface, and is unresolved when that holds no such type, never an
  own type of the same name; any other `x::name` (an own
  subsystem-qualified reference such as `billing::entry`) keeps the
  own-type resolution. The gap is never
  silent: `x-wairon-errors` carries the whole mapping verbatim, each entry
  whose code got no response marked `answered: false`, and
  `x-wairon-unresolved-failures` lists each unresolved failure type once
  (`{ref, of: verb | guard | capability, name}`). The import keeps the
  mapping entries as carried (dropping `answered`) and reads the list as
  information only. An unresolved type itself still imports as `any` (a
  pre-existing limit): write `alias::name` with a readable producer for a
  complete document and a full round trip.
* Moving a Portal verb away (`sdd_move_methods`) leaves the source Portal's
  `errors` as written; the report's `strandedErrors` names each entry whose
  code a moved verb's own failure type held and no failure type this
  project owns, still on the source (kept verbs, dispatch capabilities,
  guards), holds: a heads-up of a likely `ERROR_CODE_UNKNOWN` there. The
  move reads neither the family scan nor pins, so a code another
  project's failure type might hold is never named; validate is the
  authority.
* Settings do not travel with a moved method: the report's
  `strandedSettings` names each setting a moved method cites that the
  target does not declare (`SETTING_UNDECLARED` there) and each source
  setting a moved method cited that no remaining method cites (possible
  `SETTING_UNUSED`; a setting no moved method cited is never named), with any
  `settingBindings` left on the source implementation. Nothing is declared
  or removed automatically.
* `findings` stays what it is: the codes a validator-style method reports,
  with a severity. A service's failures are its failure type's values.

### Code

The Portal's router file should register each guard. This check is
ADVISORY: every `GUARD_UNREALIZED` is a notice, at every grade, never a
warning. The code model records no per-function value takes or class
references, so the check uses one simple file-level test: a guard counts
as registered in a file when that file is itself one of the guard
component's source files, or when it has an import binding
(`ImportBindingFact`, src/models/code-model.ts) whose `from` resolves to
a source file of the guard component (any of its implementations' or
methods' `sourcePath`; resolved by `resolveImport`, and for Rust the
`from` the module resolver rewrote, src/core/rust-modules.ts), whatever
name it binds: the method, a class (`@UseGuards(ApiKeyGuard)`), a
default, a renamed import. In the router file itself, naming the guard
method also counts (a guard written there). Unregistered, it is a
`GUARD_UNREALIZED` notice; where another analyzed file imports it
instead, an unjudged notice names that file.

* Languages whose imports name namespaces rather than files (C#, Java,
  Go) are not judged: each guard is a notice, `unjudged for <language>:
  imports do not name files`.
* A router file whose import bindings were not recorded (TypeScript or
  JavaScript read without the compiler, at pattern grade) is not judged
  either: each guard is a notice, `unjudged: the router file's imports
  were not recorded`, never a claim that it does not import the guard.
* No router read. When the implementation declares no `router`, or the
  router file is missing or unreadable, each distinct guard is a notice,
  `unjudged: the Portal declares no router the analysis reads`, naming
  why. The brief says so too.
* Limits, stated plainly: one import of a guard's file counts even when
  that guard is not the one the router wires (two guards in one file, or
  a file imported for another reason), and the check is advisory: it says
  where a registration was not seen, not that the pipeline is wrong.

## 3. Wire formats

A value's representation on this project's wire (its Portals) can differ
from its type. A named scalar says how:

```yaml
kind: value-object
id: delivery_date
holds: date
wire:
  as: string
  grammar: YYYY-MM-DD
  timeZone: Europe/Amsterdam
  example: 2026-12-14
```

| Field | Meaning |
| --- | --- |
| `as` | The primitive the wire carries: string, int, float or bool (`string` for a boolean sent as `"true"`) |
| `grammar` | The format, as readable text |
| `regex` | The format as a regular expression, when one is wanted; exported as OpenAPI `pattern` |
| `timeZone` | An IANA zone; only on a date or datetime |
| `spellings` | For a bool: `{ true: "Y", false: "N" }` |
| `example` | One valid wire value |

An enum value takes `wire: <spelling>` when the wire spells it differently
from its name.

* `WIRE_FORMAT_INVALID` (error): `wire` on anything but a named scalar,
  `timeZone` on a type that holds no date or datetime, `spellings` on
  anything but a bool, `spellings` that spell true and false alike,
  `spellings` beside an `as` other than string (spellings travel as
  strings), an `as` other than string, int, float or bool, a `regex` that does not compile, or two
  enum values sharing one wire spelling. Wire spellings are compared only
  among the values that state `wire` and the values whose name a stated
  `wire` would collide with: two values sharing a name where no wire is
  stated are the enum rule's business, never `WIRE_FORMAT_INVALID`.
* Code realizes the held type or the wire type: a named scalar written as
  its `wire.as` (`type FlagText = string`) is accepted by the type-shape
  check. The enum-values check compares code literals with an enum value's
  `wire` when one is stated.
* The OpenAPI export writes the wire form (`type` from `as`, `pattern`
  from `regex`, `x-wairon-wire-grammar`, `x-wairon-time-zone`); a plain
  `date` already exports as `format: date`. Whenever the written `type`
  and `format` do not state the held primitive (an `as`, a date with a
  grammar and so no `format`, a bool spelled as a string), the export
  writes `x-wairon-holds`, and the import rebuilds `holds` from it. A
  stated `as` is written as `x-wairon-wire-as` (never when none is
  stated), and the import reads `as` only from that mark: a bool with
  spellings and no `as` comes back with no `as`, a date with a grammar
  and `as: string` keeps it. A component carrying `x-wairon-holds` or
  `x-wairon-wire-spellings` is read as a named scalar before the
  string-with-`enum` rule, so a bool whose spellings are written as the
  string `enum` comes back a named scalar holding bool, not an enum. The
  `x-wairon-wire-spellings` payload is `{true: <spelling>, false:
  <spelling>}`, so the import knows which spelling is which. A kinded
  value-object whose discriminator enum states wire spellings writes each
  kind's discriminator constant and mapping key as that one spelling (the
  wire), never the name too, and the import reads it back as the value it
  spells.
* Briefs and the type mapping show the wire rules beside the type, so every
  language's code writes the same wire.
* Partner-side formats (an outside API's dates) are Phase 2: one named
  scalar cannot carry two partners' formats.

## 4. The deadline, and no runtime mechanics in contracts

### Deadline

A contract method states its deadline:

```yaml
deadline:
  policy: required   # required | optional | none
  limit: 30s         # optional upper bound, a duration literal
```

A caller always passes one, a caller may pass one, or the method takes
none. How a language carries it (a token, a context, a dropped future) is
the code's business; the contract never names it.

* A `limit` stands only under `required` or `optional`: the writers
  (`sdd_define_interface`, `sdd_update_spec`) refuse a limit beside
  policy `none`, and the surface and the OpenAPI export carry a limit only
  when the policy is not `none`.
* Code: a method whose policy is not `none` may take one deadline or
  cancellation parameter that its contract does not list, without
  `injectedParams`, where its language's convention puts it: leading in
  Go (`ctx context.Context` first), trailing elsewhere (a
  `CancellationToken` in C#, an `AbortSignal` in TypeScript, Rust and
  Python as their conventions go). Go has no parameter reader (parameters
  are read for TypeScript, JavaScript, Python and Rust), so the leading Go
  carrier is guidance for the implementer only, never checked; the brief
  says so. The parameter check sets aside one
  such parameter at either end, and only in two shapes: typed as a
  cancellation or context mechanic of the not-neutral list
  (`context.Context`, `CancellationToken`, `AbortSignal`, a Rust or
  Python cancellation type: tokio_util's `CancellationToken`, the futures
  crate's `AbortHandle` and `AbortRegistration`, anyio's and trio's
  `CancelScope`, none of which a domain type of this project takes), the
  type matched after stripping reference and pointer sigils and path
  qualification (`&CancellationToken` and
  `tokio_util::sync::CancellationToken` read `CancellationToken`; Go's
  `context.Context` is listed and matched with its package qualifier,
  since a bare `Context` is a domain name), or unannotated under a carrier's name (`ct`,
  `ctx`, `cancellationToken`, `cancel`, `signal`, `abortSignal`,
  `deadline`, `timeout`). Any other carrier, a typed timeout argument or
  an options object holding a signal, is declared in `injectedParams`. A
  request handle such as `HttpContext` is no deadline carrier: it is never
  set aside (it stays on the not-neutral list for `TYPE_NOT_NEUTRAL`) and
  is declared in `injectedParams` like any framework handle. The brief
  names exactly these carriers.
* An implementer's deadline policy must match its abstraction's
  (`IMPLEMENTS_MISMATCH`, the existing check, gains the policy).
* A method taking its signature with `signatureFrom` does not inherit the
  deadline: the deadline is the method's, not the signature's.
* The OpenAPI export writes a Portal verb's deadline on its operation as
  `x-wairon-deadline` (`{policy, limit}`, the limit written only when one
  is stated and the policy is not `none`), beside `x-wairon-effect` and `x-wairon-guarantees`, and the
  import reads it back; a malformed mark is ignored, not an import error.

### The rule

`RUNTIME_MECHANIC_IN_CONTRACT` (warning) flags a contract parameter that is
a runtime mechanic. It is judged the same for every target language: the
lists are the union of every language's mechanics, so a neutral contract
gets the same verdict wherever it is built.

* By type: a cancellation token, a context handle, a DI container or
  service provider, an HTTP request or response handle. These join the
  type grammar's not-neutral list, so the existing `TYPE_NOT_NEUTRAL`
  reports them once, naming the fix.
* By name, only names that mean nothing else: `ct`, `cancellationToken`,
  `serviceProvider`, `cancel`. A `request: SubmitScanRequest` or a
  `context: ShipmentContext` is a domain type and never reported.
* A `deadline` or `timeout` parameter on a method whose deadline policy
  is `required` or `optional` restates it: `DEADLINE_RESTATED` (warning).
  Elsewhere, policy `none` included, such a parameter may be real data (a
  delivery deadline) and is not reported.
* A parameter is judged where it is stated: contract methods by the
  `runtime-mechanics` rule, signature types (kind `signature`) by a rule of
  their own, `signature-mechanics`, registered next to it and reporting the
  same `RUNTIME_MECHANIC_IN_CONTRACT`. A method taking its signature with
  `signatureFrom` is judged at its source.

Exceptions in narratives (feedback B6) are already answered: `throw` and
`try` are wairon step types, and `LANGUAGE_FOREIGN_FLOW` judges them per
language.

### Rejected

* **`LANGUAGE_NAMED_IN_DESIGN`.** A tool's own domain can be languages
  (wairon's tree names Python 87 times), and the target language belongs in
  L0. The noise outweighs the catch.

## 5. Runtime ports

No new block. wairon ships four built-in **Adapter variants**, which carry
guidance only: `clock`, `work-lane` (background work with named lanes, a
reader count and a per-item timeout), `secrets` and `log`. A service's
ports are Adapters in a platform subsystem with those variants, usually
`shared: true`. A clock is one concrete Adapter; a fixed clock for tests is
a test double outside the tree, not a second implementation.

`examples/service-platform/` holds a small platform subsystem with the four
ports and their contracts, and the architect skill says when to add each
and how logic depends on it.

`PLATFORM_CALL_IN_LOGIC` (warning), a new code conformance rule, reads the
call facts of a logic component's code and flags a direct read of the
clock or randomness (`Date.now()`, `new Date()`, `Math.random()`,
`crypto.randomUUID()`, `performance.now()`, and their equivalents where the
language reader records them). A receiver an import binds is not the
platform's (an imported `Date` value-object) unless the import's module is
the platform's (`crypto`, `node:crypto`, ...), and only reads count
(`Date.now` and `new Date()`, never `Date.parse` or `new Date(value)`). A
read called bare, its function imported by name (`import { randomUUID }
from 'crypto'` then `randomUUID()`, as `src/server/instance.ts` writes; a
destructured `require`; Python's `from uuid import uuid4`), is matched by
its import binding: bound from one of the read's modules, under the read's
name (the imported name when the import renamed it). A bare name no import
binds, or one bound from another module, is the project's own. The Rust
reader records `use rand::random` with its whole path (from
`rand::random`), so a Rust binding's module is its path without the last
segment and its name that last segment: `random()` and `thread_rng()`
bound from `rand` match. A
no-argument `new Date()` is a construction, which no call fact records: the
TypeScript reader records it as a new code fact,
`SourceFileFacts.clockConstructions` (the line of each one per function,
where `Date` is bound by no import).

* Pure and read Orchestrators are judged always: pure logic takes the value
  as a parameter, read logic depends on the port.
* Workflow Orchestrators and Actors are judged only when the project has a
  `clock`-variant Adapter, then pointed at it for a time read.
* The fix follows the read: for a time read, take the value as a parameter
  or depend on the clock port; for a randomness or id read
  (`Math.random`, `randomUUID`, `uuid4`, `rand`), take the value as a
  parameter or depend on an Adapter that owns randomness or id
  generation, never the clock port.
* An environment read (`process.env.X`) is a property read the call facts
  do not record, and no rule checks it: an environment read inside a
  component is not caught (a known limit). The settings guidance (the
  composition root reads each value and hands it to the component) is
  guidance only.
* Other known limits, constructs no reader records: C# property reads
  (`DateTime.Now`, `DateTime.UtcNow`, `DateTimeOffset.UtcNow`); every C#
  read until a C# reader records call sites (the table's C# entries wait
  for one); a construction in any language but TypeScript and JavaScript;
  a `Date` or a platform function reached through another name
  (`const D = Date; new D()`, `const id = randomUUID; id()`); a read on a
  receiver that is itself an expression (`require('crypto').randomUUID()`)
  or reached through a dynamic `import()`; and a lazily loaded name the
  reader leaves unbound (two loads disagree, or the file declares a
  function of that name).
* `src/server/instance.ts` itself is matched but not judged: it holds
  `sdd_host`'s instance-identity data components, and a file mapped to a
  non-logic component is exempt.
* wairon's own tree: the rule flags wairon's own read and pure logic
  (`src/server/auth.ts` reads `Date.now()` six times in `sdd_host`'s
  authentication, and about seven logic files construct `new Date()`). The
  implementation of the rule measures those findings and carries each in
  the debt register (`sdd_carry_findings`, kind `owed`, reason: wairon
  adopts a clock port later), so the rule lands without failing the gate
  and without a port designed in the same change.

## Implementation notes

* Fields and their homes: `settings`, `guards`, `errors` on the component
  (design); `scopes`, `deadline` on the contract method (design); `settings`
  on a step and on a method (design); `scopes` on a dispatch table entry
  (design); `wire` on a type and an enum value (design); `settingBindings`
  on the L4 (code linkage); `clockConstructions` on the code model.
* The public surface carries them: a method entry carries `deadline` and
  `scopes`, a dispatch entry its `scopes`; `wire` and the deadline policy
  join the type and method shape digests (a change breaks a pinned
  consumer); the deadline limit, the failure statuses, scopes and token audience are carried
  facts.
* MCP: `sdd_add_component`, `sdd_define_interface`, `sdd_add_type` and
  `sdd_write_narrative` take the new fields; the step input schema gains
  `settings`, and a dispatch entry's (strict) input schema gains `scopes`;
  every new field joins the schema-coverage test. Briefs list each
  dispatch capability's scopes and schemes beside the verbs'. A brief's
  `## Settings` section renders an enum-typed setting with its value names
  and a named scalar with the primitive it holds, and its readPaths hold
  the specs of the types its components' settings name. `errors` are
  identified by `code` and `guards` by `component` and `method` in a delta;
  a delta restating every stored guard, with or without new ones, sets
  the pipeline to its order exactly, each new guard where it places it
  (stored `[A, B]` with `[B, A, C]` gives `[B, A, C]`); one restating
  only some stored guards is accepted when it keeps their stored
  relative order and lists every new guard after them (the new guards
  append); any other partial delta, out of order or with a new guard
  before or between stored ones, is refused, `restate the whole guards
  list to place or reorder guards`, never a silent no-op. (The code's
  merge, `inDeltaOrder` in src/core/specs.ts, changes to match.)
* Renames follow: a renamed component or method rewrites `guards`; a
  renamed Portal verb rewrites `guards[].verbs`; a renamed type rewrites
  `settings[].type`.
* Every new code gets rule-matrix fixtures.

## Phase 2 (after v7 stable)

* Typed outside-contract fields on an Adapter method: host per environment
  name, path, headers, success rule, attempts, backoff, attempt timeout.
* Store type fields: precision on a field, indexes, conflict mapping,
  statement timeout.
* Partner-side wire formats.
* Message texts as a typed list on a method.
* A lint for numbers, setting names and quoted texts in L4 prose that no
  typed field holds.
* A framework binding per language at system or subsystem level.
* Per-language L4 of one contract (R6).
