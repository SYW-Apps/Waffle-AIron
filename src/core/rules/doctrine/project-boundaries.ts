import { SddRule, type RuleContext } from '../types.js';
import {
  familyNode,
  isDraftSubsystem,
  ownerOf,
  producerOf,
  PROJECT_ID_RE,
  EXTERNAL_ALIAS_RE,
  nameKey,
  type AuthoredReference,
  type ProjectNode,
  type ReferenceResolution,
} from '../../../models/index.js';

// ---------------------------------------------------------------------------
// Project boundaries: every project is a crate of its own (decision 9).
// Another project reaches it only through its L0 exports, and only as a
// dependency it declared — a member it contains, or an external it names in
// project.yaml. This rule is the ONE judge of every cross-project reference
// the bound project writes (stage 4).
//
// The rule does no I/O and resolves nothing itself: the rule context's
// resolveCrossProject decides each reference's outcome from the project's own
// files (its scan, its members' live tables, its pins) before any severity,
// and each outcome but resolved becomes one finding carrying that resolution.
// ---------------------------------------------------------------------------

/** The draft context a finding on this spec takes. */
function draftOf(ctx: RuleContext, specId: string): boolean {
  const sub = ctx.subsystems.find((s) => s.id === specId);
  if (sub) return isDraftSubsystem(sub);
  if (ctx.componentMap.has(specId)) return ctx.isComponentDraft(specId);
  const intf = ctx.interfaceMap.get(specId);
  if (intf) return ctx.isComponentDraft(intf.component);
  const impl = ctx.implementations.find((i) => i.id === specId);
  return impl ? ctx.isImplementationDraft(impl) : false;
}

/** How a project reads in a finding. */
function label(node: ProjectNode | null, namespace: string): string {
  if (!node) return `"${namespace}"`;
  const id = node.id ?? node.name ?? '(no id)';
  return node.namespace === '' ? `"${id}"` : `"${id}" (keyed "${node.namespace}")`;
}

/** The last segment of a possibly-qualified id. */
function lastSegment(id: string): string {
  return id.split('::').pop()!.split('.').pop()!;
}

/** The edit distance between two names. */
function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const next = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = row[j];
      row[j] = next;
    }
  }
  return row[b.length];
}

/**
 * The "did you mean" of an unexported reference: the public name the
 * producer's rename trace carries the written name to — a contained member's
 * renamed component, interface or type (its previousIds), or a pin's
 * `formerly` and unresolved re-exports — else up to three public names closest
 * to it. '' when the producer's table cannot be read.
 */
function didYouMean(ctx: RuleContext, ref: AuthoredReference): string {
  const written = lastSegment(ref.authored);
  const key = nameKey(written);
  let names: string[] = [];
  let renamedTo: string | undefined;
  const table = ref.producer !== undefined ? (ctx.exportTables ?? []).find((t) => t.level === 'project' && t.owner === ref.producer) : undefined;
  if (table) {
    names = table.entries.map((e) => e.publicName);
    const traced = (holder: { previousIds?: string[] } | undefined): boolean => (holder?.previousIds ?? []).some((p) => nameKey(lastSegment(p)) === key);
    for (const e of table.entries) {
      const holder = e.kind === 'type'
        ? ctx.types.find((t) => t.id === e.typeDef || t.id === `${ref.producer}::${e.typeDef}`)
        : e.interface !== undefined ? ctx.interfaceMap.get(e.interface) : ctx.componentMap.get(e.component ?? '');
      if (traced(holder)) { renamedTo = e.publicName; break; }
    }
  } else {
    const alias = ref.authored.includes('::') ? ref.authored.split('::')[0] : undefined;
    const pin = alias !== undefined ? ctx.pinnedExternals.find((p) => p.alias === alias)?.snapshot : undefined;
    if (pin) {
      names = [...pin.interfaces.map((e) => e.id), ...(pin.exportedTypes ?? []).map((t) => t.id)];
      renamedTo = pin.interfaces.find((e) => (e.formerly ?? []).some((f) => nameKey(f) === key))?.id
        ?? (pin.exportedTypes ?? []).find((t) => (pin.types.find((d) => d.id === t.type)?.formerly ?? []).some((f) => nameKey(f) === key))?.id
        ?? pin.unresolvedExports?.find((u) => nameKey(u.id) === key)?.renamedTo;
    }
  }
  if (renamedTo !== undefined && renamedTo !== written) return ` It was renamed to "${renamedTo}" (the producer's rename trace records "${written}") — did you mean "${renamedTo}"?`;
  const close = [...new Set(names)].filter((n) => n !== written)
    .sort((a, b) => distance(written, a) - distance(written, b) || (a < b ? -1 : 1))
    .filter((n) => distance(written, n) <= Math.max(2, Math.floor(written.length / 2)))
    .slice(0, 3);
  return close.length ? ` Did you mean ${close.map((n) => `"${n}"`).join(' or ')}?` : '';
}

/**
 * The role an `alias::name` reference's entry is exported with — from the
 * external's pin, else the contained member's live table; `call` when it names
 * none; undefined when the entry cannot be found here.
 */
function exportedRole(ctx: RuleContext, authored: string): string | undefined {
  const surface = ctx.resolveSurfaceRef(authored);
  if (surface.kind === 'resolved') return surface.entry.role ?? 'call';
  const [alias, name] = authored.split('::');
  if (name === undefined) return undefined;
  const key = ctx.projectFamily?.nodes.find((n) => n.namespace === '')?.aliases.get(alias);
  if (key === undefined) return undefined;
  const entry = (ctx.exportTables ?? []).find((t) => t.level === 'project' && t.owner === key)?.entries.find((e) => e.publicName === name);
  if (!entry || entry.kind !== 'component') return undefined;
  return entry.role ?? 'call';
}

/** The `externals` entry that would declare the producer. */
function declaration(producer: ProjectNode | null): string {
  const id = producer?.id;
  if (!id || !PROJECT_ID_RE.test(id)) return 'an `externals` entry naming it (it has no usable id yet — declare one first)';
  return EXTERNAL_ALIAS_RE.test(id) ? `\`externals: { ${id}: {} }\`` : `\`externals: { ${id.replace(/\./g, '-')}: { project: ${id} } }\``;
}

export const projectBoundariesRule: SddRule = {
  name: 'project-boundaries',
  judges: 'design',
  description:
    "The one judge of every cross-project reference the bound project writes (every project is a crate of its own, reached only through its L0 exports and only as a dependency it declared). It reads each of the project's own references from the project graph — `::` forms and bare names bound through `use` imports alike — takes its resolution from resolveCrossProject, decided before any severity from the project's own files alone, and reports every outcome but resolved once, carrying the resolution: forbidden is EXTERNAL_UNDECLARED (the reference reaches a project the referrer declares neither as a member nor as an external, or names a first segment that is none of its subsystems, aliases or foreign providers); missing is EXTERNAL_NOT_EXPORTED (the producer's table — a contained member's live one, or the external's pin — has no public name covering the referrer, or not the used method, or exports the type only inside a signature's closure); an ambiguous import is IMPORT_AMBIGUOUS (two imports supply one bare name: two explicit `use` names, or two `*` with no explicit one — name it `alias::name` or narrow a `use`); unavailable is EXTERNAL_CHECK_UNAVAILABLE (a member absent on disk, or a deprecated form naming no alias — never a pass); unpinned (an alias holding no pin: never pinned, or its lock entry's snapshot file missing or unreadable) is not reported per reference: this rule reports EXTERNAL_UNPINNED (error) once per alias, with the problem and the specs using it, so the owner's gate alone says it and the family composition reports no second one. A bare name no import supplies is not this rule's: it is the unresolved-reference finding it always was, with rule_context.importHint appended. A trustedLinks entry naming a subsystem of another project (`alias::sub`) is TRUSTED_LINK_CROSSES_PROJECT: a sanctioned fast lane stays inside one project. An undeclared, unexported or ambiguous reference is an error, since the owner's gate judges it exactly; a reference is never left to a parent's verdict.",
  codes: [
    { code: 'EXTERNAL_UNDECLARED', defaultSeverity: 'error', summary: "A reference reaches another project the referring project declares neither as a member nor as an external, or names a first segment that is none of its subsystems, aliases or foreign providers" },
    { code: 'EXTERNAL_NOT_EXPORTED', defaultSeverity: 'error', summary: "A reference reaches another project at anything but a public name, or a member of one, whose audience covers the referrer" },
    { code: 'TRUSTED_LINK_CROSSES_PROJECT', defaultSeverity: 'error', summary: "A trustedLinks entry names a subsystem of another project" },
    { code: 'EXTERNAL_CHECK_UNAVAILABLE', defaultSeverity: 'warning', summary: "A reference into another project has nothing to be judged against: a member absent on disk, or a deprecated form naming no alias" },
    { code: 'IMPORT_AMBIGUOUS', defaultSeverity: 'error', summary: "Two `use` imports supply one bare name: two explicit names, or two `*` imports with no explicit one" },
    { code: 'EXTERNAL_UNPINNED', defaultSeverity: 'error', summary: "A project uses a git or hosted external or member that holds no pin (never pinned, or its snapshot file missing or unreadable): nothing records what its design is judged against" },
  ],
  check(ctx) {
    // Step 1: the graph.
    const family = ctx.projectFamily;
    // Steps 2-3: a candidate run carries none.
    if (!family) return;
    // Steps 4-14: every reference the bound project's own specs write with
    // `::`, and every bare name it binds through a `use` import — a contained
    // member's references are its own gate's.
    const judged = new Set<string>();
    const unpinned = new Map<string, UnpinnedAlias>();
    for (const ref of family.authoredReferences) {
      if ((family.owners.get(ref.specId) ?? '') !== '') continue;
      const key = `${ref.specId}|${ref.position}|${ref.authored}`;
      if (judged.has(key)) continue;
      judged.add(key);
      // Step 5: the resolution, decided before any severity; an unpinned one is
      // gathered under its alias and judged once after the references.
      const resolution = ctx.resolveCrossProject(ref.specId, ref.position, ref.authored);
      if (!resolution) continue;
      if (resolution.outcome === 'unpinned') {
        gatherUnpinned(unpinned, ref, resolution);
        continue;
      }
      const draft = draftOf(ctx, ref.specId);
      const where = `"${ref.specId}" writes "${ref.authored}" (${ref.position})`;
      // Step 6: what did it resolve to?
      switch (resolution.outcome) {
        case 'forbidden': {
          // Step 7.
          const producer = ref.producer !== undefined ? familyNode(family, ref.producer) : null;
          const remedy = producer
            ? `, which reaches project ${label(producer, producer.namespace)} — a project this one declares neither as a member nor as an external. Declare it in this project's .wai/project.yaml with ${declaration(producer)}, after which the reference is written \`alias::name\`.`
            : `: ${resolution.reason}. Declare the project it means as a member or an external and write \`alias::name\`, or fix the reference.`;
          ctx.addIssue('error', 'EXTERNAL_UNDECLARED', `${where}${remedy}`, ref.specId, draft, resolution);
          break;
        }
        case 'missing':
          // Step 9.
          ctx.addIssue(
            'error',
            'EXTERNAL_NOT_EXPORTED',
            `${where}, which reaches "${resolution.canonicalTarget}" at no public name the referrer may see: ${resolution.reason}.${didYouMean(ctx, ref)} Another project may reach it only through a public name of its L0 table whose audience covers the referrer — export it from that project's L0 (a project-level type takes one own \`{ typeDef }\` entry) and re-pin, or reach it by a name the producer exports.`,
            ref.specId,
            draft,
            resolution,
          );
          break;
        case 'ambiguous':
          // Step 11: only an import's ambiguity is this rule's; foreign
          // snapshots that disagree are SURFACE_REF_AMBIGUOUS where the edge is judged.
          if (ref.form !== 'import' && !resolution.importedVia) break;
          ctx.addIssue(
            'error',
            'IMPORT_AMBIGUOUS',
            `${where}: ${resolution.reason}. Write it \`alias::name\`, or narrow a \`use\` so one import supplies it.`,
            ref.specId,
            draft,
            resolution,
          );
          break;
        case 'unavailable':
          // Step 13: never a pass.
          ctx.addIssue(
            'warning',
            'EXTERNAL_CHECK_UNAVAILABLE',
            `${where}: ${resolution.reason}. The reference cannot be judged, which is never a pass.`,
            ref.specId,
            draft,
            resolution,
          );
          break;
        default: {
          // Steps 14-15: a resolved `implements` must land on an extension
          // point — an entry exported with role implement.
          if (ref.position !== 'implements') break;
          const role = exportedRole(ctx, ref.authored);
          if (role === undefined || role === 'implement') break;
          ctx.addIssue(
            'error',
            'EXTERNAL_NOT_EXPORTED',
            `${where}, which the producer exports for consumers to call (role ${role}), not as an extension point: \`implements\` names an entry exported with role implement. Implement an extension point the producer exports with role implement, or call this one instead.`,
            ref.specId,
            draft,
            resolution,
          );
          break;
        }
      }
    }
    // Steps 17-21: a trusted link stays inside its project.
    for (const sub of ctx.subsystems) {
      const home = ownerOf(family, sub.id);
      if (!home || home.namespace !== '') continue;
      for (const link of sub.trustedLinks ?? []) {
        // Step 16: the loader leaves trustedLinks raw, so read it the way the scan binds
        // a reference: a bare subsystem id is local, `alias::sub` lands where the alias names.
        const producer = producerOf(family, link.subsystem, home.namespace);
        // Step 17: unknown, or its own project.
        if (!producer || producer.namespace === home.namespace) continue;
        // Step 18.
        ctx.addIssue(
          'error',
          'TRUSTED_LINK_CROSSES_PROJECT',
          `Subsystem "${sub.id}" declares a trusted link to "${link.subsystem}", a subsystem of project ${label(producer, producer.namespace)} — a trusted link waives the client-Adapter shim inside one project and cannot pierce a project boundary. Reach the other project through its exports.`,
          sub.id,
          isDraftSubsystem(sub),
          {
            outcome: 'forbidden', owner: familyNode(family, '')?.id ?? '', callSite: `${sub.id} (trustedLinks)`,
            canonicalTarget: `${producer.id ?? producer.namespace}::${link.subsystem.split('::').pop()}`,
            reason: 'a trusted link cannot cross into another project',
          },
        );
      }
    }
    // Step 22: EXTERNAL_UNPINNED once per gathered alias, on the bound project's L0.
    for (const [alias, gathered] of unpinned) {
      const specs = [...gathered.specs].map((s) => `"${s}"`).join(', ');
      ctx.addIssue(
        'error',
        'EXTERNAL_UNPINNED',
        `This project uses "${alias}", which holds no pin: ${gathered.problem}. Nothing records what its design is judged against, so the references of ${specs} into it cannot be judged. Pin it: \`wairon externals pin ${alias}\`.`,
        undefined,
        false,
        gathered.resolution,
      );
    }
    // Step 23: every boundary is judged.
  },
};

/** One alias holding no pin, gathered across the references that use it. */
interface UnpinnedAlias {
  problem: string;
  specs: Set<string>;
  resolution: ReferenceResolution;
}

/** The alias an unpinned resolution went through: the first segment of `alias::name`, or the import that supplied a bare name. */
function unpinnedAlias(ref: AuthoredReference, resolution: ReferenceResolution): string {
  if (ref.form === 'import' && resolution.importedVia) return resolution.importedVia.split(' (')[0];
  return ref.authored.split('::')[0];
}

/** Step 5: gather an unpinned resolution under its alias, with the pin's problem and the referring spec. */
function gatherUnpinned(unpinned: Map<string, UnpinnedAlias>, ref: AuthoredReference, resolution: ReferenceResolution): void {
  const alias = unpinnedAlias(ref, resolution);
  const gathered = unpinned.get(alias);
  if (gathered) gathered.specs.add(ref.specId);
  else unpinned.set(alias, { problem: resolution.reason, specs: new Set([ref.specId]), resolution });
}
