import {
  nameKey,
  parseDeclaredCall,
  type AuthoredReference,
  type CrossProjectReference,
} from '../models/index.js';
import type { ExportUsage, ResolvedExportTable } from '../models/exports.js';
import { listProjectRoots, loadComponentSpecs, loadImplementationSpecs } from './specs.js';
import { implementedMethods, projectFamilyGraph } from './project-family.js';
import { emptyTable, localName } from './exports-shared.js';

// export_index — projections of the export tables the Spec Index's scan resolved
// (through export_resolver, in exports.ts) and of the reference bindings it recorded.
// The one sanctioned case of an Index over another Index of the same Repository, and
// over the Project Family Index for the references the scan bound.

/** iexport_index.resolveSubsystemExports — one subsystem's table, as the scan resolved it. */
export function resolveSubsystemExportTable(subsystemId: string): ResolvedExportTable {
  // Step 1: the roots the current scan recorded, with their subsystem tables.
  const roots = listProjectRoots();
  // Step 2: a subsystem key is unique to the root that declares it.
  for (const root of roots) {
    const table = root.subsystemExports.get(subsystemId);
    // Step 3: that table.
    if (table) return table;
  }
  return emptyTable(subsystemId, 'subsystem');
}

/** iexport_index.resolveProjectExports — a project's L0 table, as the scan resolved it. */
export function resolveProjectExportTable(project?: string): ResolvedExportTable {
  const namespace = project ?? '';
  // Step 1: the roots the current scan recorded, with their L0 tables.
  const roots = listProjectRoots();
  // Step 2: the root with the key — the bound root when none is given.
  const root = roots.find((r) => r.namespace === namespace);
  // Step 3: its table, or an empty one.
  return root?.exports ?? emptyTable(namespace, 'project');
}

/**
 * iexport_index.usage — one consumer's references into one producer, as the
 * scan bound them: each reference bound to a public name counts that name, with
 * the member it reaches; every other reference is unexported.
 */
export function exportUsageOf(consumer: string, producer: string): ExportUsage {
  // Steps 1-2: the consumer's references into the producer.
  const references = projectFamilyGraph().references.filter((r) => r.consumer === consumer && r.producer === producer);
  // Steps 3-4: none, an empty usage.
  if (references.length === 0) return { consumer, producer, used: [], unexported: [] };
  const table = resolveProjectExportTable(producer || undefined);
  const used = new Map<string, { kind: 'component' | 'type'; members: Set<string>; specs: Set<string>; memberSpecs: Map<string, Set<string>>; implemented?: Set<string> }>();
  const unexported: CrossProjectReference[] = [];
  // Step 5: each reference counted under the name it bound to.
  for (const ref of references) {
    const entry = ref.publicName !== undefined ? table.entries.find((e) => e.publicName === ref.publicName) : undefined;
    if (!entry) {
      unexported.push(ref);
      continue;
    }
    const slot = used.get(entry.publicName) ?? { kind: entry.kind, members: new Set<string>(), specs: new Set<string>(), memberSpecs: new Map<string, Set<string>>() };
    slot.specs.add(ref.specId);
    const member = entry.kind === 'type' ? 'type' : ref.member;
    if (member !== undefined) {
      slot.members.add(member);
      slot.memberSpecs.set(member, (slot.memberSpecs.get(member) ?? new Set<string>()).add(ref.specId));
      if (ref.position === 'implements' && member !== 'type') (slot.implemented ??= new Set<string>()).add(member);
    }
    used.set(entry.publicName, slot);
  }
  // Step 6: names sorted, each name's members sorted.
  return {
    consumer,
    producer,
    used: [...used.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([publicName, u]) => ({ publicName, kind: u.kind, members: [...u.members].sort(), specs: [...u.specs].sort(), ...memberSpecsOf(u.memberSpecs), ...implementedOf(u.implemented) })),
    unexported,
  };
}

/** Each member's referring specs, sorted, as an ExportUse records them; nothing when no member was reached. */
function memberSpecsOf(perMember: Map<string, Set<string>>): { memberSpecs?: Record<string, string[]> } {
  if (perMember.size === 0) return {};
  const out: Record<string, string[]> = {};
  for (const member of [...perMember.keys()].sort()) out[member] = [...perMember.get(member)!].sort();
  return { memberSpecs: out };
}

/** The members a consumer implements, sorted, as an ExportUse records them; nothing when it implements none. */
function implementedOf(implemented: Set<string> | undefined): { implementedMembers?: string[] } {
  return implemented !== undefined && implemented.size > 0 ? { implementedMembers: [...implemented].sort() } : {};
}

/** The public name a bare import spells, as the consumer's `use` on the alias writes it. */
function importedName(authored: string, use: string[]): string {
  const key = nameKey(authored);
  return use.find((u) => u !== '*' && nameKey(u) === key) ?? authored;
}

/**
 * The members one outside reference reaches, read off the position it stands
 * at: each call or register step's method and each dispatch step's capability
 * naming it, a declared call's method, a dispatch binding's method, `type` at a
 * type position — nothing for a bare dependsOn or mount.
 */
function membersAt(ref: AuthoredReference): string[] {
  if (ref.position === 'type') return ['type'];
  if (ref.position === 'implements') return implementedMethods(ref.specId, ref.authored);
  if (ref.position === 'narrative' || ref.position === 'calls') {
    const impl = loadImplementationSpecs().find((i) => i.id === ref.specId);
    const out: string[] = [];
    for (const method of impl?.methods ?? []) {
      if (ref.position === 'calls') {
        for (const entry of method.calls ?? []) {
          const call = parseDeclaredCall(entry);
          if (call && call.compId === ref.authored) out.push(call.methodName);
        }
        continue;
      }
      for (const step of method.narrative) {
        if (step.targetComponent !== ref.authored && step.targetComponent !== ref.resolved) continue;
        if ((step.type === 'call' || step.type === 'register') && step.targetMethod) out.push(step.targetMethod);
        if (step.type === 'dispatch' && step.capability) out.push(`capability:${step.capability}`);
      }
    }
    return out;
  }
  if (ref.position === 'dispatch') {
    const comp = loadComponentSpecs().find((c) => c.id === ref.specId);
    return (comp?.dispatch ?? []).filter((b) => b.component === ref.authored && b.method).map((b) => b.method!);
  }
  return [];
}

/**
 * iexport_index.pinnedUsage — one consumer's references into a producer the
 * scan did NOT read (an external outside the family, or a referenced project
 * member), counted by the public name they spell (stage 8): each `alias::name`
 * through the alias counts `name`, each bare name the consumer's `use` on the
 * alias imports counts that name, each with the member its position reaches.
 * Nothing is unexported here: what the producer exports is the pin's and the
 * status's to compare.
 */
export function pinnedUsageOf(consumer: string, alias: string): ExportUsage {
  // Step 1: the graph, whose authored references keep each reference's form, binding and position.
  const family = projectFamilyGraph();
  const use = family.nodes.find((n) => n.namespace === consumer)?.imports.find((i) => i.alias === alias)?.use ?? [];
  // Step 2: the consumer's references bound outside through the alias.
  const through = family.authoredReferences.filter((r) => (family.owners.get(r.specId) ?? '') === consumer && r.binding === 'outside'
    && ((r.form === 'alias' && r.authored.split('::').length === 2 && r.authored.startsWith(`${alias}::`))
      || (r.form === 'import' && (r.importedVia ?? '').split(', ').includes(alias))));
  // Step 3: each counted under the public name it spells, with the members its position reaches.
  const used = new Map<string, { kind: 'component' | 'type'; members: Set<string>; specs: Set<string>; memberSpecs: Map<string, Set<string>>; implemented?: Set<string> }>();
  for (const ref of through) {
    const publicName = ref.form === 'import' ? importedName(ref.authored, use) : ref.authored.slice(alias.length + 2);
    const slot = used.get(publicName) ?? { kind: ref.position === 'type' ? 'type' as const : 'component' as const, members: new Set<string>(), specs: new Set<string>(), memberSpecs: new Map<string, Set<string>>() };
    slot.specs.add(ref.specId);
    for (const member of membersAt(ref)) {
      slot.members.add(member);
      slot.memberSpecs.set(member, (slot.memberSpecs.get(member) ?? new Set<string>()).add(ref.specId));
      if (ref.position === 'implements' && member !== 'type') (slot.implemented ??= new Set<string>()).add(member);
    }
    used.set(publicName, slot);
  }
  // Step 4: no unexported references; names sorted, each name's members sorted.
  return {
    consumer,
    producer: alias,
    used: [...used.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([publicName, u]) => ({ publicName, kind: u.kind, members: [...u.members].sort(), specs: [...u.specs].sort(), ...memberSpecsOf(u.memberSpecs), ...implementedOf(u.implemented) })),
    unexported: [],
  };
}

/**
 * Follow a producer's rename trace on a table's invalid named re-exports: each
 * re-export of a name the producer (`source` → its key) no longer exports
 * whose former local id the producer's trace records is told the public name
 * it is exported by now (`renamedTo`, and a "did you mean" in its detail).
 * The scan runs it once every producer's table is resolved; it rewrites the
 * problems in place.
 */
export function followProducerRenames(
  table: ResolvedExportTable,
  producerOf: (source: string) => { table: ResolvedExportTable; specs: Parameters<typeof publicRenameTrace>[1] } | undefined,
): void {
  for (const problem of table.problems) {
    if (problem.kind !== 'invalid' || problem.source === undefined || problem.renamedTo !== undefined) continue;
    const requested = /^re-exports "([^"]+)" from /.exec(problem.detail)?.[1];
    const producer = requested !== undefined ? producerOf(problem.source) : undefined;
    const renamedTo = producer ? publicRenameTrace(producer.table, producer.specs).get(requested!) : undefined;
    if (renamedTo === undefined) continue;
    problem.renamedTo = renamedTo;
    problem.detail = problem.detail.replace(' — another project is reached only through its L0 exports', ` — it was renamed to "${renamedTo}" there (did you mean "${renamedTo}"?): re-export the new name`);
  }
}

/**
 * A project's rename trace over its public names: each former local id of an
 * exported component, interface or type → the public name it is exported by
 * now. What a parent's named re-export of a renamed member name is told.
 */
function publicRenameTrace(
  table: ResolvedExportTable,
  specs: { components: ReadonlyArray<{ id: string; previousIds?: string[] }>; interfaces: ReadonlyArray<{ id: string; previousIds?: string[] }>; types: ReadonlyArray<{ id: string; previousIds?: string[] }> },
): Map<string, string> {
  const trace = new Map<string, string>();
  const byId = <T extends { id: string }>(list: ReadonlyArray<T>): Map<string, T[]> =>
    list.reduce((m, x) => m.set(x.id, [...(m.get(x.id) ?? []), x]), new Map<string, T[]>());
  const components = byId(specs.components);
  const interfaces = byId(specs.interfaces);
  const types = byId(specs.types);
  for (const entry of table.entries) {
    const holders = entry.kind === 'type'
      ? types.get(entry.typeDef ?? '') ?? []
      : entry.interface !== undefined ? interfaces.get(entry.interface) ?? [] : components.get(entry.component ?? '') ?? [];
    for (const holder of holders) {
      for (const former of holder.previousIds ?? []) {
        const name = localName(former);
        if (name !== entry.publicName && !trace.has(name)) trace.set(name, entry.publicName);
      }
    }
  }
  return trace;
}
