import { callSitesOf, methodSourceFile, pathKey, type CallSiteFact, type ComponentSpec, type ImplementationSpec, type ImportBindingFact, type SourceFileFacts } from '../../../models/index.js';
import { ownGet } from '../../../utils/own.js';
import { SddRule } from '../types.js';

// ---------------------------------------------------------------------------
// PLATFORM_CALL_IN_LOGIC — logic that reads the clock or randomness directly.
//
// The reads are a table (PLATFORM_READS), the union of what every language
// reader records. A read is matched on its receiver (`crypto.randomUUID()`,
// `Utc::now()`), the receiver bound by no import or by an import from one of
// the read's modules, or bare by its import binding alone (`randomUUID()`
// imported from crypto, Rust's `use rand::random`). A no-argument
// `new Date()` is read from source_file_facts.clockConstructions. Which
// components are judged and which fix is named follow the component's kind.
// ---------------------------------------------------------------------------

/** What a read reads: the time, or a random value or a new id. */
type ReadKind = 'time' | 'random';

interface PlatformRead {
  /** The receiver the read is called on, as written (`Date`, `crypto`, `Utc`, `rand`). */
  receiver: string;
  /** The read's name: the function called. */
  name: string;
  kind: ReadKind;
  /** The import modules that bind the receiver, or the bare name, to the platform. */
  modules: readonly string[];
  /** The receiver is the module itself, so a namespace import of the module under any name reads the same. */
  receiverIsModule?: boolean;
}

const CRYPTO = ['crypto', 'node:crypto'];

/** Step 1: the clock and randomness reads the language readers record. */
const PLATFORM_READS: readonly PlatformRead[] = [
  // TypeScript and JavaScript.
  { receiver: 'Date', name: 'now', kind: 'time', modules: [] },
  { receiver: 'performance', name: 'now', kind: 'time', modules: [] },
  { receiver: 'Math', name: 'random', kind: 'random', modules: [] },
  { receiver: 'crypto', name: 'randomUUID', kind: 'random', modules: CRYPTO, receiverIsModule: true },
  { receiver: 'crypto', name: 'getRandomValues', kind: 'random', modules: CRYPTO, receiverIsModule: true },
  // Rust.
  { receiver: 'Utc', name: 'now', kind: 'time', modules: ['chrono'] },
  { receiver: 'Local', name: 'now', kind: 'time', modules: ['chrono'] },
  { receiver: 'SystemTime', name: 'now', kind: 'time', modules: ['std::time'] },
  { receiver: 'Instant', name: 'now', kind: 'time', modules: ['std::time'] },
  { receiver: 'rand', name: 'random', kind: 'random', modules: ['rand'], receiverIsModule: true },
  { receiver: 'rand', name: 'thread_rng', kind: 'random', modules: ['rand'], receiverIsModule: true },
  { receiver: 'Uuid', name: 'new_v4', kind: 'random', modules: ['uuid'] },
  // Python.
  { receiver: 'datetime', name: 'now', kind: 'time', modules: ['datetime'] },
  { receiver: 'datetime', name: 'utcnow', kind: 'time', modules: ['datetime'] },
  { receiver: 'date', name: 'today', kind: 'time', modules: ['datetime'] },
  { receiver: 'time', name: 'time', kind: 'time', modules: ['time'], receiverIsModule: true },
  { receiver: 'time', name: 'monotonic', kind: 'time', modules: ['time'], receiverIsModule: true },
  { receiver: 'random', name: 'random', kind: 'random', modules: ['random'], receiverIsModule: true },
  { receiver: 'random', name: 'randint', kind: 'random', modules: ['random'], receiverIsModule: true },
  { receiver: 'uuid', name: 'uuid4', kind: 'random', modules: ['uuid'], receiverIsModule: true },
  // C#: no reader records a C# file's call sites yet, so these match nothing until one does.
  { receiver: 'Guid', name: 'NewGuid', kind: 'random', modules: ['System'] },
  { receiver: 'Stopwatch', name: 'GetTimestamp', kind: 'time', modules: ['System'] },
  { receiver: 'Random.Shared', name: 'Next', kind: 'random', modules: ['System'] },
];

/** The construction read: `new Date()` with no argument (clockConstructions). */
const CONSTRUCTION = 'new Date()';

const readLabel = (read: PlatformRead): string =>
  read.modules.some((m) => m.includes('::')) || ['Utc', 'Local', 'Uuid', 'rand'].includes(read.receiver)
    ? `${read.receiver}::${read.name}`
    : `${read.receiver}.${read.name}`;

/**
 * The module an import binding comes from and the name that module publishes
 * it under. A Rust binding of a lower-case item records its whole path
 * (`use rand::random` → from `rand::random`, namespace), so its module is
 * every segment but the last and its name the last (or the renamed use's
 * imported name).
 */
function bindingSource(binding: ImportBindingFact, local: string): { module: string; name: string } {
  if (binding.namespace && binding.from.includes('::')) {
    const segments = binding.from.split('::');
    return { module: segments.slice(0, -1).join('::'), name: binding.imported ?? segments[segments.length - 1] };
  }
  return { module: binding.from, name: binding.imported ?? local };
}

/** The import binding a name has in a body: the body's own `use` items first, then the file's. */
function bindingOf(name: string, own: Record<string, ImportBindingFact> | undefined, facts: SourceFileFacts): ImportBindingFact | undefined {
  if (own && Object.prototype.hasOwnProperty.call(own, name)) return own[name];
  const file = facts.importBindings;
  return file && Object.prototype.hasOwnProperty.call(file, name) ? file[name] : undefined;
}

/** Step 8: the platform read a call site is, or undefined for the project's own call. */
function platformReadOf(site: CallSiteFact, own: Record<string, ImportBindingFact> | undefined, facts: SourceFileFacts): PlatformRead | undefined {
  // A site the Rust module resolver landed in a project file is the project's own.
  if (site.lands && site.lands.length > 0) return undefined;
  // The receiver: the identifier the call is made on, a receiver chain read
  // as written, or a Rust path call's last path segment.
  const receiver = site.via
    ?? (site.receiverPath && site.receiverPath[0] !== 'this' ? site.receiverPath.join('.') : undefined)
    ?? (!site.member && site.modulePath && site.modulePath.length > 0 ? site.modulePath[site.modulePath.length - 1] : undefined);
  if (receiver !== undefined) {
    const root = receiver.split('.')[0];
    const binding = site.modulePath && !site.member ? bindingOf(site.modulePath[0], own, facts) : bindingOf(root, own, facts);
    for (const read of PLATFORM_READS) {
      if (read.name !== site.name) continue;
      if (read.receiver === receiver) {
        if (!binding) return read;
        const source = bindingSource(binding, root);
        if (read.modules.includes(source.module) || read.modules.includes(binding.from)) return read;
        continue;
      }
      // A namespace import of the read's module under another name
      // (`import * as c from 'node:crypto'`, `import random as rnd`).
      if (read.receiverIsModule && binding?.namespace && !binding.from.includes('::') && read.modules.includes(binding.from)) return read;
    }
    return undefined;
  }
  if (site.member) return undefined;
  // A bare call: matched by its import binding alone.
  const binding = bindingOf(site.name, own, facts);
  if (!binding) return undefined;
  const source = bindingSource(binding, site.name);
  return PLATFORM_READS.find((read) => read.name === source.name && read.modules.includes(source.module));
}

/** The kinds of component the rule may judge. */
const isPureOrRead = (c: ComponentSpec): boolean =>
  c.componentType === 'Orchestrator' && (c.dependencyClass === 'pure' || c.dependencyClass === 'read');
const isWorkflowOrActor = (c: ComponentSpec): boolean =>
  (c.componentType === 'Orchestrator' && c.dependencyClass === undefined) || c.componentType === 'Actor';

function kindOf(c: ComponentSpec): string {
  if (c.componentType === 'Actor') return 'an Actor';
  if (c.dependencyClass === 'pure') return 'a pure Orchestrator';
  if (c.dependencyClass === 'read') return 'a read Orchestrator';
  return 'a workflow Orchestrator';
}

/** Step 9: the fix, by the read's kind and the judged component's kind. */
function fixFor(kind: ReadKind, component: ComponentSpec, clockPorts: readonly string[]): string {
  if (kind === 'random') {
    return 'take the value as a parameter, or depend on an Adapter that owns randomness or id generation (never the clock port)';
  }
  const named = clockPorts.length > 0 ? ` "${clockPorts.join('", "')}"` : '';
  if (component.dependencyClass === 'pure') return 'take the time as a parameter: pure logic reads nothing';
  if (component.dependencyClass === 'read') return `depend on a clock port${named} (an Adapter with variant clock)`;
  return `depend on the clock port${named}`;
}

export const platformCallsRule: SddRule = {
  name: 'platform-calls',
  judges: 'code',
  description:
    'Logic that reads the clock or randomness directly cannot be replayed or tested: pure logic takes such a value as a parameter; read logic and workflows read the time through a port, a clock-variant Adapter, and a random value or a new id through an Adapter that owns randomness or id generation. This rule reads the call facts of a logic component\'s code (source_file_facts.functionCallSites) and its clock constructions (source_file_facts.clockConstructions) and flags each direct read of the clock or randomness as PLATFORM_CALL_IN_LOGIC (warning), naming the read, the function it sits in and the fix, which depends on the read\'s kind: for a time read (Date.now, performance.now, `new Date()`, Utc::now, Local::now, SystemTime::now, Instant::now, datetime.now, datetime.utcnow, date.today, time.time, time.monotonic, Stopwatch.GetTimestamp), take the value as a parameter or depend on the clock port; for a randomness or id read (Math.random, crypto.randomUUID, crypto.getRandomValues, rand::random, thread_rng, Uuid::new_v4, random.random, random.randint, uuid.uuid4, Guid.NewGuid, Random.Shared.Next), take the value as a parameter or depend on an Adapter that owns randomness or id generation — never the clock port. The reads are a table, the union of what every language reader records: Date.now, performance.now, Math.random, crypto.randomUUID and crypto.getRandomValues, and the no-argument construction `new Date()`, in TypeScript and JavaScript; Utc::now, Local::now, SystemTime::now, Instant::now, rand::random, thread_rng and Uuid::new_v4 in Rust; datetime.now, datetime.utcnow, date.today, time.time, time.monotonic, random.random, random.randint and uuid.uuid4 in Python; Guid.NewGuid, Stopwatch.GetTimestamp and Random.Shared.Next in C#. Only reads count: Date.now and `new Date()`, never Date.parse or `new Date(value)`. A read is matched in two forms. Called on its receiver (crypto.randomUUID(), time.time()): a receiver a name an import binds is not the platform\'s (an imported `Date` value-object), unless the import\'s module is one the table names for that receiver (crypto, node:crypto, chrono, std::time, rand, uuid, datetime, time, random, System). Called bare, the function imported by name (`import { randomUUID } from \'crypto\'` then randomUUID(), the form src/server/instance.ts writes; a destructured `const { randomUUID } = require(\'node:crypto\')`; Python\'s `from uuid import uuid4` then uuid4(); Rust\'s `use rand::random` then random()): matched by its import binding alone — the bare name is bound by an import from one of the modules the table names for that read, and the name the module publishes it under (the binding\'s imported name when the import renamed it, `import { randomUUID as newId }`, else the bare name) is the read\'s name; a bare call whose name no import binds, or one bound from another module, is the project\'s own function and never matched. The Rust reader records a use of a lower-case item with its whole path (`use rand::random` as from `rand::random`, a namespace binding), so a Rust binding whose source is a `::` path is read as its module (every segment but the last) and its published name (the last segment, or the imported name of a renamed use): random() and thread_rng() bound from rand match, and a use the module resolver lands on a project file is the project\'s own. Known limits, constructs no reader records and so no rule catches: a property read (C# DateTime.Now, DateTime.UtcNow and DateTimeOffset.UtcNow, process.env.X: an environment read inside a component is not caught, and that settings are read by the composition root and handed to the component is guidance, the brief\'s Settings section, not a check); every C# read until a C# reader records call sites (no reader records a C# file\'s calls yet, so the table\'s C# entries wait for one); a construction in any language but TypeScript and JavaScript, whose readers record calls only; a Date reached through another name (`const D = Date; new D()`) and a platform function reached through another name (`const id = randomUUID; id()`); a read on a receiver that is itself an expression (`require(\'crypto\').randomUUID()`, `globalThis.crypto.randomUUID()` read through a path the reader does not record as the receiver) or reached through a dynamic `import()`; and a lazily loaded name the reader leaves unbound (two lazy loads disagree on it, or the file declares a function of that name). Which components are judged: a pure or read Orchestrator always (pure logic takes the value as a parameter, read logic depends on the port); a workflow Orchestrator or an Actor only when the project has an Adapter of its OWN whose variant is clock, and a time read\'s message then names that Adapter — the clock port of another project in the family (a member\'s, a sibling\'s) is that project\'s, so it never switches this on and is never named. The files judged are those the component\'s implementations and their methods name, unless the conformance dial is off, and a file also mapped to a non-logic component is exempt (N:1 collapse, as hidden-state) — so src/server/instance.ts, a file of sdd_host\'s instance-identity data components, is matched but not judged. A file mapped to several logic components reports on a judged one: of the mapped components whose kind gets them judged (a pure or read Orchestrator; a workflow Orchestrator or an Actor only when a clock-variant Adapter of this project\'s own exists), the one with the lowest id, on its implementation mapping the file, and the fix follows that component\'s kind — never a component the rule would not judge. Judged wherever the file\'s facts carry call sites; a file read without them is not judged. The finding is carryable: it measures this project\'s code against its design. On wairon\'s own tree the rule flags its own read and pure logic (src/server/auth.ts reads Date.now in sdd_host\'s authentication, and some seven logic files construct `new Date()`): the implementation of this rule measures those findings on the tree and carries each in the debt register (sdd_carry_findings, kind owed, reason: wairon adopts a clock port later), so the rule lands without the gate failing and without a port being designed in the same change.',
  codes: [
    { code: 'PLATFORM_CALL_IN_LOGIC', defaultSeverity: 'warning', summary: 'Logic code reads the clock or randomness directly (Date.now, new Date(), Math.random, crypto.randomUUID, performance.now and their equivalents): pure logic takes the value as a parameter; other logic depends on the clock port for a time read, or on an Adapter that owns randomness or id generation for a random value or a new id', carryable: true },
  ],
  check(ctx) {
    // Step 2: this project's own clock ports. A member's or a family sibling's
    // is that project's: it neither switches the judging on here nor is named
    // as the fix.
    const clockPorts = ctx.components
      .filter((c) => c.componentType === 'Adapter' && c.variant === 'clock' && !ctx.isInChainedSubproject(c.subsystem))
      .map((c) => c.id)
      .sort();
    const judges = (c: ComponentSpec): boolean => isPureOrRead(c) || (clockPorts.length > 0 && isWorkflowOrActor(c));

    // Step 3: each source file to the implementations (and components) naming it.
    const byPath = new Map<string, { impl: ImplementationSpec; component: ComponentSpec }[]>();
    for (const impl of ctx.implementations) {
      const contract = ctx.interfaceMap.get(impl.contract);
      const component = contract ? ctx.componentMap.get(contract.component) : undefined;
      if (!component) continue;
      if (ctx.isInChainedSubproject(component.subsystem)) continue;
      const trusted: string[] = [];
      if (impl.sourcePath && impl.conformance !== 'off') trusted.push(impl.sourcePath);
      for (const method of impl.methods) {
        if ((method.conformance ?? impl.conformance) === 'off') continue;
        const file = methodSourceFile(method, impl.sourcePath);
        if (file) trusted.push(file);
      }
      for (const file of trusted) {
        const key = pathKey(file);
        const list = byPath.get(key) ?? [];
        if (list.some((m) => m.impl === impl)) continue;
        list.push({ impl, component });
        byPath.set(key, list);
      }
    }

    const code = ctx.codeIndex();
    // Step 4: judge each mapped file.
    for (const [path, mapped] of [...byPath].sort(([a], [b]) => a.localeCompare(b))) {
      const facts = code.factsAt(path);
      // Step 5: every mapped component logic (an Orchestrator or an Actor),
      // at least one judged, and the facts carry call sites.
      if (!facts?.functionCallSites) continue;
      if (!mapped.every((m) => m.component.componentType === 'Orchestrator' || m.component.componentType === 'Actor')) continue;
      const judged = mapped.filter((m) => judges(m.component));
      if (judged.length === 0) continue;
      // Step 9: the judged component (the lowest id) and its implementation mapping the file (the lowest id).
      const componentId = judged.map((m) => m.component.id).sort()[0];
      const anchor = judged.filter((m) => m.component.id === componentId).sort((a, b) => a.impl.id.localeCompare(b.impl.id))[0];

      // Steps 6–8: the platform reads, by function.
      const found = new Map<string, Map<string, { kind: ReadKind; lines: Set<number> }>>();
      const note = (fn: string, label: string, kind: ReadKind, line: number | undefined): void => {
        const reads = found.get(fn) ?? new Map<string, { kind: ReadKind; lines: Set<number> }>();
        const entry = reads.get(label) ?? { kind, lines: new Set<number>() };
        if (line !== undefined) entry.lines.add(line);
        reads.set(label, entry);
        found.set(fn, reads);
      };
      for (const [fn, lines] of Object.entries(facts.clockConstructions ?? {})) {
        for (const line of lines) note(fn, CONSTRUCTION, 'time', line);
      }
      for (const fn of Object.keys(facts.functionCallSites)) {
        const bodies = ownGet(facts.functionBodies, fn);
        const groups = bodies && bodies.length > 0
          ? bodies.map((b) => ({ sites: b.sites, own: b.importBindings }))
          : [{ sites: callSitesOf(facts, fn) ?? [], own: undefined }];
        for (const { sites, own } of groups) {
          for (const site of sites) {
            // A site carried from the file it was read in resolves in that file's scope.
            const scope = site.from ? code.factsAt(site.from) ?? facts : facts;
            const read = platformReadOf(site, own, scope);
            if (read) note(fn, readLabel(read), read.kind, site.line);
          }
        }
      }

      // Step 10: one finding per function, its reads the units.
      const component = anchor.component;
      for (const fn of [...found.keys()].sort()) {
        const reads = found.get(fn)!;
        const labels = [...reads.keys()].sort();
        const described = labels.map((label) => {
          const entry = reads.get(label)!;
          const lines = [...entry.lines].sort((a, b) => a - b);
          return `${label}${lines.length > 0 ? ` (line ${lines.join(', ')})` : ''}: ${entry.kind === 'time' ? 'a time read' : 'a randomness or id read'} — ${fixFor(entry.kind, component, clockPorts)}`;
        });
        ctx.addIssue(
          'warning',
          'PLATFORM_CALL_IN_LOGIC',
          `"${facts.path}" function "${fn}" reads the platform directly in ${component.id} (${kindOf(component)}): ${described.join('; ')}. Logic that reads the clock or randomness itself cannot be replayed or tested.`,
          anchor.impl.id,
          ctx.isImplementationDraft(anchor.impl),
          undefined,
          { at: `${facts.path}#${fn}`, covers: labels },
        );
      }
    }
  },
};
