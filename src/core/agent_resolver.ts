import * as path from 'path';
import { ownGet } from '../utils/own.js';
import { files as ioFiles } from '../io/index.js';
import { AgentBrief, AgentRecord } from '../models/agent.js';
// The topology configuration, through the Repository facade that owns it —
// never ../config/loader.js, which is one of its members. The narrative says
// topology_repository.loadConfig, and a namespace binding is what lets the call
// SITE say `loadConfig` too: an `as` rename compiles to the same thing, but the
// name a reader (and the conformance analysis) sees at the call is the local
// one, so the renamed form hides which contract method was reached.
import * as topology from './topology.js';
import { AI_PATHS, assertProjectInitialized } from '../config/paths.js';
import { Registry, createEmptyRegistry } from '../models/registry.js';
import { projectConfigRepository } from '../config/project-config.js';
import { getProjectRoot, pathExists, runWithProjectRoot } from '../utils/fs.js';
import { ProjectNotInitializedError, WaironError } from '../utils/errors.js';
import { loadTemplate, loadAgentOverride, renderTemplateInstructions } from './templates.js';
import { deriveExecutionProfile } from './execution_profile.js';
import { resolveBudget } from './budget_policy.js';
import {
  loadSystemSpec,
  loadSubsystemSpecs,
  loadComponentSpecs,
  loadInterfaceSpecs,
  loadImplementationSpecs,
  loadTypeSpecs,
  loadGroupSpecs,
  groupChain,
  getSubsystemPath,
  getComponentPath,
  getInterfacePath,
  getImplementationPath,
  getTypePath,
  resolveSubprojectForNamespace,
  // The members this layer declares (stage 3: a member is not a subsystem), each
  // collapsing to one delegating owner.
  graph,
} from './specs.js';
// The practice selection with the entries the project's family passes down.
import { practiceSelection } from './practice-selection.js';
import { ComponentSpec, callClaims, implementationSourceFiles, statesCalls, typeSourceFiles, type GroupSpec, type ImplementationSpec, type InterfaceSpec, type PortalAuth, type PortalGuard, type TypeSpec, type PinnedExternal } from '../models/specs.js';
import { fieldTypeRefs, methodTypeRefs, resolveTypeRef, typeMatchesRef } from '../models/type-references.js';
import { parseTypeExpression, writtenTypeRefs } from '../models/type-grammar.js';
import { languageOfSourcePath } from '../models/code-model.js';
import { methodCodeNames, siblingIndex } from '../models/method-names.js';
import { implementsChain } from './rules/read-model.js';
import { typeMappingFor } from '../models/type-dialects.js';
import { readYamlFile } from '../utils/yaml.js';
// reference_reader: the bound project's pins as the one reference resolver decides them.
import { pinnedInputs } from './reference-reader.js';
import { loadProjectVariants, composeVariantGuidance, type VariantDef } from './variants.js';
import { loadProjectExtensions, type LoadedInstructionBlock } from './extensions.js';
import { blockReaches } from '../models/pack-instructions.js';
import { practiceSections, resolvePractices } from '../models/practices.js';
import { fillSlots, shippedSkillTemplates, slotsDiffering } from './skill-slots.js';
import type { PracticeSelection } from '../models/project.js';

// Cache for project files relative to the system root
const projectFilesCache = new Map<string, string[]>();

function listFilesRecursiveSafe(dirPath: string, ext: string): string[] {
  if (!ioFiles.exists(dirPath)) return [];
  const nameLower = path.basename(dirPath).toLowerCase();
  const IGNORED_DIRS = new Set([
    'node_modules',
    'target',
    'dist',
    'build',
    '.git',
    '.wai',
    '.claude',
    '.gemini',
    '.codex',
    '.agents',
    '.vscode',
  ]);
  if (IGNORED_DIRS.has(nameLower)) return [];

  const entries = ioFiles.listEntries(dirPath);
  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      files.push(...listFilesRecursiveSafe(fullPath, ext));
    } else if (entry.isFile() && entry.name.endsWith(ext)) {
      files.push(fullPath);
    }
  }
  return files;
}

function getProjectFiles(projectDir: string): string[] {
  let files = projectFilesCache.get(projectDir);
  if (!files) {
    files = [];
    const srcDir = path.join(projectDir, 'src');
    const legacySrcDir = path.join(projectDir, 'legacy-src');
    
    let searchDir = projectDir;
    if (pathExists(srcDir)) {
      searchDir = srcDir;
    } else if (pathExists(legacySrcDir)) {
      searchDir = legacySrcDir;
    } else if (projectDir === getProjectRoot()) {
      // Avoid scanning the entire monorepo root recursively
      projectFilesCache.set(projectDir, []);
      return [];
    }
    
    const extensions = ['.rs', '.ts', '.tsx', '.js', '.jsx', '.py', '.go', '.c', '.cpp', '.cs', '.java', '.kt', '.swift', '.rb', '.php', '.lua'];
    for (const ext of extensions) {
      files.push(...listFilesRecursiveSafe(searchDir, ext));
    }
    const rootDir = getProjectRoot();
    files = files.map(f => path.relative(rootDir, f).replace(/\\/g, '/'));
    projectFilesCache.set(projectDir, files);
  }
  return files;
}

function inferSourcePathForComponent(comp: ComponentSpec, subsystems: any[]): string | null {
  try {
    const projectDir = resolveSubprojectForNamespace(comp.subsystem) || getProjectRoot();
    const files = getProjectFiles(projectDir);
    if (files.length === 0) return null;

    const compRelativeId = comp.id.split('::').pop() || comp.id;
    const subRelativeId = comp.subsystem.split('::').pop() || comp.subsystem;

    let cleanName = compRelativeId;
    if (cleanName.startsWith(`${subRelativeId}-`)) {
      cleanName = cleanName.slice(subRelativeId.length + 1);
    }

    const candidates = new Set<string>();
    candidates.add(cleanName.toLowerCase());
    candidates.add(cleanName.replace(/-/g, '_').toLowerCase());
    candidates.add(compRelativeId.toLowerCase());
    candidates.add(compRelativeId.replace(/-/g, '_').toLowerCase());
    candidates.add(comp.componentType.toLowerCase());

    let bestFile: string | null = null;
    let bestScore = -1;

    for (const f of files) {
      const ext = path.extname(f);
      const base = path.basename(f, ext).toLowerCase();
      if (candidates.has(base)) {
        let score = 0;
        const normalizedPath = f.toLowerCase();
        
        // Match directory to subsystem name or its segments
        const subPattern1 = `/${subRelativeId.toLowerCase()}/`;
        const subPattern2 = `/${subRelativeId.replace(/-/g, '_').toLowerCase()}/`;
        const hasSubsystemSegmentMatch = subRelativeId
          .split(/[-_]/)
          .some((seg: string) => seg.length >= 3 && normalizedPath.includes(`/${seg.toLowerCase()}/`));

        const hasSubsystemMatch = normalizedPath.includes(subPattern1) || 
                                  normalizedPath.includes(subPattern2) || 
                                  hasSubsystemSegmentMatch;

        if (hasSubsystemMatch) {
          score += 10;
        }

        // Deduct points or skip if file belongs to another subsystem folder
        let belongsToOtherSubsystem = false;
        for (const otherSub of subsystems) {
          if (otherSub.id === comp.subsystem) continue;
          const otherSubRelativeId = otherSub.id.split('::').pop() || otherSub.id;
          const otherPattern1 = `/${otherSubRelativeId.toLowerCase()}/`;
          const otherPattern2 = `/${otherSubRelativeId.replace(/-/g, '_').toLowerCase()}/`;
          const otherSegmentMatch = otherSubRelativeId
            .split(/[-_]/)
            .some((seg: string) => seg.length >= 3 && normalizedPath.includes(`/${seg.toLowerCase()}/`));

          if (normalizedPath.includes(otherPattern1) || 
              normalizedPath.includes(otherPattern2) || 
              otherSegmentMatch) {
            belongsToOtherSubsystem = true;
            break;
          }
        }
        if (belongsToOtherSubsystem) {
          continue; // Skip this file because it belongs to another subsystem
        }

        // Exact match of clean name
        const isCleanNameMatch = base === cleanName.toLowerCase() || base === cleanName.replace(/-/g, '_').toLowerCase();
        if (isCleanNameMatch) {
          score += 5;
        }

        // Exact match of component ID
        const isIdMatch = base === compRelativeId.toLowerCase() || base === compRelativeId.replace(/-/g, '_').toLowerCase();
        if (isIdMatch) {
          score += 3;
        }

        // A specific name match means it matches the clean name and that clean name is not just the generic component type
        const isSpecificNameMatch = isCleanNameMatch && cleanName.toLowerCase() !== comp.componentType.toLowerCase();

        // Reject matches that don't have any specific relation to the component or subsystem
        if (!hasSubsystemMatch && !isSpecificNameMatch && !isIdMatch) {
          continue;
        }

        // Under src or legacy-src folder
        if (normalizedPath.startsWith('src/') || normalizedPath.includes('/src/') ||
            normalizedPath.startsWith('legacy-src/') || normalizedPath.includes('/legacy-src/')) {
          score += 2;
        }

        // Match component type suffix
        if (base === comp.componentType.toLowerCase()) {
          score += 1;
        }

        if (score > bestScore) {
          bestScore = score;
          bestFile = f;
        }
      }
    }

    return bestFile;
  } catch {
    return null;
  }
}

/**
 * Compact one-line summary for agent descriptions. Descriptions are loaded
 * into EVERY session's agent list by the host tool — at scale (a hundred-plus
 * agents) an uncapped multi-sentence description per agent is a permanent
 * token tax. First sentence, hard-capped, single line.
 */
function summarize(text: string, max = 140): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  const period = clean.indexOf('. ');
  const firstSentence = period > 0 ? clean.slice(0, period + 1) : clean;
  if (firstSentence.length <= max) return firstSentence;
  return `${firstSentence.slice(0, max - 1).trimEnd()}…`;
}

/**
 * The "Component variants" guidance block for an owner/implementer agent.
 * Composition lives in core/variants.ts so the generated-agent renderer and the
 * MCP `sdd_get_spec` path share ONE implementation — a hosted agent and a local
 * session are told the same thing about a variant, by construction.
 */
function buildVariantGuidance(
  comps: ComponentSpec[],
  allComponents: ComponentSpec[],
  variantsById: Map<string, VariantDef>,
): string {
  return composeVariantGuidance(comps, allComponents, variantsById);
}

// ---------------------------------------------------------------------------
// Topology Resolver: Translates SDD Spec Tree into Agent Topology
// ---------------------------------------------------------------------------
export function resolveAgentTopology(): AgentRecord[] {
  return resolveLayer(true);
}

/**
 * Step 10 of resolveAgentTopology: the ids of the agents a member's OWN layer
 * resolves, bound to the member's root and qualified `<alias>::<agentId>`. Ids
 * only, and one level: the member's own members appear as its delegating
 * owners and are never expanded further. A member that cannot resolve a
 * topology of its own (no configuration yet) delegates to nothing listed.
 */
function memberAgentIds(alias: string, memberDir: string): string[] {
  try {
    return runWithProjectRoot(memberDir, () => resolveLayer(false).map((r) => `${alias}::${r.id}`));
  } catch {
    return [];
  }
}

/** Whether `target` is `dir` or lies under it. */
function isWithinDir(dir: string, target: string): boolean {
  const rel = path.relative(path.resolve(dir), path.resolve(target));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * One layer's topology; `delegate` lists each member's own agents by reference.
 * `implementers` derives every component's implementer record — what a
 * per-component brief composes from. Never part of the materialized topology:
 * the owner of each subsystem owns its components' code.
 */
function resolveLayer(delegate: boolean, implementers = false): AgentRecord[] {
  projectFilesCache.clear();

  const system = loadSystemSpec();
  if (!system) return [];

  // LAYERED topology: generate agents ONLY for THIS project's own layer. The
  // loader reads every member project too (their specs carry the member's
  // project key as a `::` prefix); those belong to the MEMBER's layer, generated
  // in the member's own .wai. Here a member collapses to a single delegating
  // owner. A LOCAL spec id carries no `::` prefix. This keeps each
  // .claude/agents/ (and the context every session loads) proportional to one
  // layer, not the whole deep tree.
  const isLocal = (id: string): boolean => !id.includes('::');
  // Each member the bound root declares in `members` is one delegating owner
  // here, shaped as a subsystem carrying its project path.
  const members = graph().nodes
    .filter((n) => n.parent === '' && n.mountAlias !== undefined)
    .map((n) => ({
      id: n.mountAlias!,
      name: n.mountAlias!,
      projectPath: path.relative(getProjectRoot(), n.directory).replace(/\\/g, '/'),
      createdAt: system.createdAt,
      updatedAt: system.updatedAt,
    }));
  const subsystems = [
    ...loadSubsystemSpecs().filter((s) => isLocal(s.id)),
    ...members,
  ] as ReturnType<typeof loadSubsystemSpecs>;
  // Stage 8: the parts this layer declares — their subsystems are this
  // layer's own (no delegating owner); a git part's files are read-only here.
  const parts = graph().nodes.find((n) => n.namespace === '')?.parts ?? [];
  const readOnlyPartDirs = parts.filter((p) => p.storage === 'git' && p.directory !== undefined).map((p) => p.directory!);
  const partOf = new Map(parts.flatMap((p) => p.subsystems.map((s) => [s, p.storage === 'git'
    ? `Stored in the part "${p.alias}", fetched from git at ${p.commit ?? 'its pinned commit'}: read-only here — change it in its own repository, then \`wairon member update ${p.alias}\`.`
    : `Stored in the part "${p.alias}" (${p.storage === 'path' ? 'a sibling checkout' : 'its own folder'}); it is this project's own subsystem.`] as const)));
  const components = loadComponentSpecs().filter((c) => isLocal(c.id) && isLocal(c.subsystem));
  const interfaces = loadInterfaceSpecs();
  const implementations = loadImplementationSpecs();
  // This project's own types: another project's (a member's, a live external's) name files of
  // their own folder, so a path or a component id both use puts nothing in a fence of ours.
  const types = loadTypeSpecs().filter((t) => isLocal(t.id));
  // Which subsystems' specs name each code file — implementations through
  // their component, types directly — so a file shared across subsystems is
  // never fenced to one owner.
  const namedBy = new Map<string, Set<string>>();
  const nameFile = (file: string, subsystem: string | undefined): void => {
    if (!subsystem) return;
    const set = namedBy.get(file) ?? new Set<string>();
    set.add(subsystem);
    namedBy.set(file, set);
  };
  for (const impl of implementations) {
    const contract = interfaces.find((i) => i.id === impl.contract);
    const owner = contract ? components.find((c) => c.id === contract.component)?.subsystem : undefined;
    for (const file of codeLocationsOf(impl)) nameFile(file, owner);
  }
  for (const type of types) for (const file of typeSourceFiles(type)) nameFile(file, type.subsystem);
  // Component-variant registry (dynamic layer on top of packs) — resolved here so
  // each owner/implementer carries its variant-tagged components' guidance + siblings.
  const variantsById = new Map(loadProjectVariants().map((v) => [v.id, v]));

  const config = projectConfigRepository.load();
  if (!config) throw new ProjectNotInitializedError();
  const activeTargets = config.targets
    .filter((t) => !('enabled' in t) || t.enabled)
    .map((t) => typeof t === 'string' ? t : t.type) as AgentRecord['targets'];

  const agents: AgentRecord[] = [];

  // 1. Global System Architect
  agents.push({
    id: 'system-architect',
    name: `${system.name} Architect`,
    description: `Global architect for ${system.name} — owns the spec tree and topology. ${summarize(system.vision)}`,
    template: 'architect',
    creationReason: 'Automatically inferred from L0 system spec',
    ownedPaths: ['.wai/specs/**'],
    readPaths: ['**'],
    writePaths: ['.wai/specs/**'],
    tags: ['architect', 'global', 'sdd'],
    dependencies: subsystems.map((s) => `${s.id}-owner`),
    status: 'active',
    targets: activeTargets,
    createdAt: system.createdAt,
    updatedAt: system.updatedAt,
  });

  // 2. Subsystem Owners (Domain Owners)
  for (const sub of subsystems) {
    // A member project collapses to ONE delegating owner: it owns only the
    // parent-side declaration and points work DOWN into the member, whose own
    // detailed agents are generated in that member's .wai (one layer deeper).
    // It never enumerates the child's internals here — that is the whole point of
    // stacking agents per layer instead of flattening the tree at the top.
    if (sub.projectPath) {
      // The declaration it owns: the member's own tree it delegates into.
      const mountSpecPath = `${sub.projectPath}/**`;
      agents.push({
        id: `${sub.id}-owner`,
        name: `${sub.name} (member project)`,
        description: `Delegates into the member project "${sub.id}" at ${sub.projectPath}. Its own agents live in that member's .wai — run \`wairon generate\` there (or spawn from ${sub.projectPath}/.claude/agents). Do not implement its internals from this layer.`,
        template: 'domain-owner',
        creationReason: `Automatically inferred from the member "${sub.id}" this project declares`,
        domainRoot: sub.id,
        ownedPaths: [mountSpecPath],
        readPaths: ['**'],
        writePaths: [mountSpecPath],
        tags: ['owner', 'subproject', 'delegate', 'sdd'],
        dependencies: [],
        // The member's own agents BY REFERENCE, never copied into this layer.
        ...(delegate ? { delegatesTo: memberAgentIds(sub.id, path.resolve(getProjectRoot(), sub.projectPath)) } : {}),
        status: 'active',
        targets: activeTargets,
        createdAt: sub.createdAt,
        updatedAt: sub.updatedAt,
      });
      continue;
    }

    const subComponents = components.filter((c) => c.subsystem === sub.id);

    const ownedPaths: string[] = [];
    // Subsystem Owners own subsystem specification and component specifications under their domain
    ownedPaths.push(path.relative(getProjectRoot(), getSubsystemPath(sub.id)).replace(/\\/g, '/'));
    for (const c of subComponents) {
      ownedPaths.push(path.relative(getProjectRoot(), getComponentPath(c.id, sub.id)).replace(/\\/g, '/'));
    }

    // Aggregate all component implementation source paths under the subsystem owner.
    // Several spec-level roles may be realized in one shared module, so dedupe —
    // an owner claiming the same path twice would trip OVERLAPPING_OWNERSHIP.
    for (const comp of subComponents) {
      // Find contract interfaces for this component
      const compInterfaces = interfaces.filter((i) => i.component === comp.id);
      const compInterfaceIds = compInterfaces.map((i) => i.id);

      // Find implementations of those contracts
      const compImpls = implementations.filter((impl) => compInterfaceIds.includes(impl.contract));

      let hasExplicitSource = false;
      for (const impl of compImpls) {
        // Every code location the implementation names, existing or PLANNED:
        // its own sourcePath, each method's, and its simPath harness.
        const files = codeLocationsOf(impl);
        if (files.length > 0) hasExplicitSource = true;
        for (const file of files) {
          // A file the specs of another subsystem name too is no single
          // owner's: the brief lists it as shared instead.
          if ((namedBy.get(file)?.size ?? 0) > 1) continue;
          if (!ownedPaths.includes(file)) ownedPaths.push(file);
        }
      }

      // Inference is a FALLBACK for components whose implementations name no
      // source file at all. Running it on implemented components lets a filename
      // that matches the component TYPE claim a foreign file — e.g. a
      // Repository facade realized in specs.ts inferring rules/repository.ts
      // owned by another subsystem — tripping OVERLAPPING_OWNERSHIP.
      if (!hasExplicitSource) {
        const inferred = inferSourcePathForComponent(comp, subsystems);
        if (inferred && !ownedPaths.includes(inferred)) {
          ownedPaths.push(inferred);
        }
      }
    }

    // The types this subsystem owns are its code too: each one's own
    // sourcePath and its methods', existing or planned. A file the specs of
    // ANOTHER subsystem name as well (a shared models module) is no single
    // owner's to fence: claiming it would give one path two owners.
    for (const type of types.filter((t) => t.subsystem === sub.id)) {
      for (const file of typeSourceFiles(type)) {
        if ((namedBy.get(file)?.size ?? 0) > 1) continue;
        if (!ownedPaths.includes(file)) ownedPaths.push(file);
      }
    }

    // The owner depends on the other subsystems' owners its components depend on.
    const depSubsystems = new Set<string>();
    for (const c of subComponents) {
      for (const depId of c.dependsOn) {
        const depComp = components.find((other) => other.id === depId);
        if (depComp && depComp.subsystem !== sub.id) {
          depSubsystems.add(`${depComp.subsystem}-owner`);
        }
      }
    }
    const dependencies = Array.from(depSubsystems);

    // Stage 8: a part's subsystems are this project's own, so the same owner
    // covers them — its spec files where the part stores them. A part fetched
    // from git is read-only here (its files are the fetch cache's): it is read,
    // never owned, and changed in its own repository.
    const writable = ownedPaths.filter((p) => !readOnlyPartDirs.some((dir) => isWithinDir(dir, path.resolve(getProjectRoot(), p))));
    const partNote = partOf.get(sub.id);
    agents.push({
      id: `${sub.id}-owner`,
      name: `${sub.name} Owner`,
      description: `Owns the ${sub.id} subsystem. ${summarize(sub.description)}${partNote ? ` ${partNote}` : ''}`,
      template: 'domain-owner',
      creationReason: `Automatically inferred from L1 subsystem spec: ${sub.id}`,
      domainRoot: sub.id,
      ownedPaths: writable,
      readPaths: ['**'],
      writePaths: writable,
      tags: ['owner', 'domain', 'sdd'],
      dependencies,
      variantGuidance: buildVariantGuidance(subComponents, components, variantsById),
      status: 'active',
      targets: activeTargets,
      createdAt: sub.createdAt,
      updatedAt: sub.updatedAt,
    });
  }

  // 3. Component Implementers
  if (implementers) {
    // Which components' specs name each code file: a file one component's
    // specs alone name is that component's fence; one several name is shared.
    const claims = componentClaims(components, interfaces, implementations, types);
    const rel = (p: string): string => path.relative(getProjectRoot(), p).replace(/\\/g, '/');
    for (const comp of components) {
      // Find contract interfaces for this component
      const compInterfaces = interfaces.filter((i) => i.component === comp.id);
      const compInterfaceIds = compInterfaces.map((i) => i.id);

      // Find implementations of those contracts
      const compImpls = implementations.filter((impl) => compInterfaceIds.includes(impl.contract));

      const ownedPaths: string[] = [];
      const add = (file: string): void => {
        if (!ownedPaths.includes(file)) ownedPaths.push(file);
      };
      // Existing or PLANNED: every file this component's specs ALONE name —
      // implementation and method files, the simPath harness, binding modules,
      // and the types only its own contracts use.
      for (const [file, owners] of claims) {
        if (owners.size === 1 && owners.has(comp.id)) add(file);
      }
      // The types this component realizes (its componentClass) are its code
      // too, whoever else's contract uses them — but only in a file no other
      // component's specs name: one types file holding the entity types of
      // two Stores is neither Store's to fence.
      for (const type of types.filter((t) => t.componentClass === comp.id && t.subsystem === comp.subsystem)) {
        for (const file of typeSourceFiles(type)) {
          const owners = claims.get(file);
          if (!owners || [...owners].every((o) => o === comp.id)) add(file);
        }
      }

      const namesAny = compImpls.some((impl) => codeLocationsOf(impl).length > 0);
      if (ownedPaths.length === 0 && !namesAny) {
        const inferred = inferSourcePathForComponent(comp, subsystems);
        if (inferred) {
          ownedPaths.push(inferred);
        }
      }

      const dependencies = comp.dependsOn.map((depId) => `${depId}-implementer`);

      // An implementer reads its own specs, the specs of the types its
      // contracts use, and the contracts — and the code — of what it calls.
      const deps = components.filter((c) => c.id !== comp.id && (comp.dependsOn.includes(c.id) || (comp.owns ?? []).includes(c.id)));
      const depInterfaces = interfaces.filter((i) => deps.some((d) => d.id === i.component));
      const depFiles = implementations
        .filter((impl) => depInterfaces.some((i) => i.id === impl.contract))
        .flatMap((impl) => implementationSourceFiles(impl))
        .filter((file) => ioFiles.exists(path.resolve(getProjectRoot(), file)));
      const readPaths = [...new Set([
        rel(AI_PATHS.specsSystem()),
        rel(getComponentPath(comp.id, comp.subsystem)),
        ...compInterfaces.map((i) => rel(getInterfacePath(i.id, comp.id))),
        ...compImpls.map((impl) => rel(getImplementationPath(impl.id, impl.contract))),
        ...contractTypes(compInterfaces, types, new Map([[comp.id, comp.subsystem]])).map((t) => rel(getTypePath(t.id, t.subsystem, t.group))),
        ...settingTypesOf(comp, types).map((t) => rel(getTypePath(t.id, t.subsystem, t.group))),
        ...depInterfaces.map((i) => rel(getInterfacePath(i.id, i.component))),
        ...depFiles,
      ])];

      agents.push({
        id: `${comp.id}-implementer`,
        name: `${comp.name} Implementer`,
        description: `Developer agent implementing ${comp.name} (${comp.componentType})`,
        template: 'implementer',
        creationReason: `Automatically inferred from L2 component spec: ${comp.id}`,
        domainRoot: comp.subsystem,
        ownedPaths,
        readPaths,
        writePaths: ownedPaths,
        tags: ['implementer', 'component', 'sdd', comp.componentType.toLowerCase()],
        dependencies,
        variantGuidance: buildVariantGuidance([comp], components, variantsById),
        status: 'active',
        targets: activeTargets,
        createdAt: comp.createdAt,
        updatedAt: comp.updatedAt,
      });
    }

    // The invariant held outright: no file in two implementers' fences. A
    // file that still lands in two (an inferred fallback path meeting a named
    // one) is taken out of both — the briefs list it as shared instead.
    const implementerRecords = agents.filter((a) => a.template === 'implementer');
    const fencedBy = new Map<string, number>();
    for (const r of implementerRecords) for (const p of r.ownedPaths) fencedBy.set(p, (fencedBy.get(p) ?? 0) + 1);
    for (const r of implementerRecords) {
      if (!r.ownedPaths.some((p) => (fencedBy.get(p) ?? 0) > 1)) continue;
      r.ownedPaths = r.ownedPaths.filter((p) => (fencedBy.get(p) ?? 0) <= 1);
      r.writePaths = r.ownedPaths;
    }
  }


  // 4. Free-standing domain owners (declared in .wai/topology.yaml)
  const now = new Date().toISOString();
  for (const dom of topology.loadConfig().domains) {
    agents.push({
      id: `${dom.id}-owner`,
      name: `${dom.name ?? dom.id} Owner`,
      description: dom.description ? summarize(dom.description) : `Owner agent for the free-standing "${dom.id}" domain.`,
      template: 'domain-owner',
      creationReason: 'Inferred from a free-standing domain in .wai/topology.yaml',
      domainRoot: dom.id,
      ownedPaths: dom.ownedPaths,
      readPaths: ['**'],
      writePaths: dom.ownedPaths,
      tags: ['owner', 'domain'],
      dependencies: [],
      status: 'active',
      targets: activeTargets,
      createdAt: now,
      updatedAt: now,
    });
  }

  return agents;
}

/** Thrown when composeAgentBrief is asked for an id the current topology does not resolve. */
export class UnknownAgentError extends WaironError {
  constructor(agentId: string, knownIds: string[]) {
    super(`Unknown agent id: "${agentId}". Known agent ids: ${knownIds.join(', ')} — or any component id of this project, which composes that component's implementer brief.`);
    this.name = 'UnknownAgentError';
  }
}

// ---------------------------------------------------------------------------
// Live delegation brief: composed on demand from the CURRENT spec tree, the
// dynamic replacement for generate-time agent files.
// ---------------------------------------------------------------------------
export function composeAgentBrief(agentId: string, sessionPractices?: readonly string[]): AgentBrief {
  // Steps 1-4: an id qualified by a direct member's alias composes AT THE
  // MEMBER'S ROOT (brief-through-mount) — exactly the brief the member's own
  // session gets, so it never grows with the family — and comes back with its
  // fence re-expressed under the member's directory. One hop per member.
  const hop = memberHop(agentId);
  if (hop) {
    const brief = runWithProjectRoot(hop.directory, () => composeAgentBrief(hop.rest, sessionPractices));
    return throughMount(brief, hop.alias, hop.relative);
  }

  // Always resolve against the live topology — a re-lock changes the next call.
  const records = resolveAgentTopology();
  // Step 5: the record, or — for a component id (`<component>` or
  // `<component>-implementer`) — that component's implementer record derived
  // on demand, so a per-component brief never needs agent files or a setting.
  const record = records.find((r) => r.id === agentId) ?? componentImplementer(agentId);
  if (!record) {
    throw new UnknownAgentError(agentId, records.map((r) => r.id));
  }

  // The project configuration, read once: the global templates directory the template
  // lookup consults, and the execution settings the budget is resolved from. The
  // practice selection is read apart, with the entries the family passes down.
  const config = projectConfigRepository.load();
  if (!config) throw new ProjectNotInitializedError();
  const template = loadTemplate(record.template, config.globalTemplatesDir);
  // The same variable map the generate-time exporter feeds templates (see
  // exporters/generate.ts buildVars) — duplicated here because core must not
  // import exporters.
  let instructions = renderTemplateInstructions(template, {
    agentId: record.id,
    agentName: record.name,
    agentDescription: record.description,
    ownedPaths: record.ownedPaths.join('\n'),
    tags: record.tags.join(', '),
    renderContext: 'root',
    contextNote: '',
    domainPath: '.',
    domainName: '',
    variantGuidance: record.variantGuidance ?? '',
  });

  // Step 13 (part): the code write fence — where this agent may write CODE —
  // ahead of the user's own guidance, which stays the last word.
  // Exact files, never a folder glob: what this agent's specs alone name.
  const codeFence = codeFenceOf(record);
  // The files it may touch but does not own: the ones its specs name that
  // other components' specs name too, the project setup on the way to its
  // code, the package roots there and the unnamed files beside its own — so
  // a first implementation (module setup, composition root, test setup) is
  // never blocked, and is never silent either.
  const sharedPaths = codeFence ? sharedFilesOf(record, codeFence) : [];
  if (codeFence) {
    // A planned file (named, not on disk yet) is marked, so the implementer
    // writes it rather than looks for it.
    const shown = (p: string): string => (ioFiles.exists(path.resolve(getProjectRoot(), p))
      ? `- \`${p}\``
      : `- \`${p}\` (planned — create it)`);
    const ownSection = codeFence.length > 0
      ? `Write code only in these files (and tests beside them, as the project lays tests out):\n\n${codeFence.map(shown).join('\n')}\n`
      : sharedPaths.length > 0 && namesAnyCode(record)
        ? 'Every file this agent\'s specs name is named by another component\'s specs too, so none is this agent\'s alone: they are listed as shared below.\n'
        : 'No spec names a code location yet, so no code location is declared. The spawning session should declare the planned `sourcePath` on the implementation now — it is code linkage, not part of the approval, so declaring it costs no re-lock — and that file is then this agent\'s fence.\n';
    const sharedSection = sharedPaths.length > 0
      ? `\nShared, owned by no single agent — create or extend these only for what this component needs (an import, a wiring line, a module setting), and name each one you touch in your report. A shared type file is created at its planned home exactly as its spec declares it, never redeclared in your own file. A module root listed here (\`mod.rs\`, \`index.ts\`, \`__init__.py\`) may be another agent's file: add only the line that declares or re-exports your module:\n\n${sharedPaths.map(shown).join('\n')}\n`
      : '';
    const rule = '\nA file no spec names — a shared helper, the composition root, test setup, a module manifest beside your code — may be created or extended the same way, for this component\'s needs only. If a shared or unnamed file would need a responsibility of its own (domain logic, held state, a decision the design does not make), that is a design change: stop and report it instead of writing it. Never delete or move a file or folder outside the files this brief fences — an ignored or scratch-looking folder of the project included — and never use an existing project folder as scratch space: keep scratch work in a temporary directory outside the repository.\n';
    instructions = `${instructions.trimEnd()}\n\n## Code write fence\n\n${ownSection}${sharedSection}${rule}`;
    instructions = `${instructions.trimEnd()}\n\n${linkageSection(record)}`;
  }

  // What the design fixes and what it leaves open, per method this agent implements.
  const detail = codeFence ? detailSection(record) : null;
  if (detail) instructions = `${instructions.trimEnd()}\n\n${detail}`;

  // Steps 11-12: the governing packs' guidance for briefs, under the profile
  // governing this agent, ahead of the project guidance (the last word).
  const packGuidance = packBriefSections(record, config.projectType ?? null, practiceSelection() ?? undefined, sessionPractices ?? []);
  if (packGuidance) instructions = `${instructions.trimEnd()}\n\n${packGuidance}\n`;

  // Step colocationBrief: the files this record's components share with other
  // modules, and the rules for sharing, ahead of the project guidance.
  const colocation = colocationBrief(record);
  if (colocation) instructions = `${instructions.trimEnd()}\n\n${colocation}\n`;

  // Step abstractionBrief: what the abstractions this record's components take
  // part in ask of its code, ahead of the project guidance.
  const abstractions = abstractionBrief(record);
  if (abstractions) instructions = `${instructions.trimEnd()}\n\n${abstractions.section}\n`;

  // Step 19: the record's namespace, ahead of the project guidance.
  const namespace = namespaceBrief(record);
  if (namespace) instructions = `${instructions.trimEnd()}\n\n${namespace}\n`;

  // Step 20 (settingsBrief): the settings the record's components receive, ahead of the project guidance.
  const settings = settingsBrief(record);
  if (settings) instructions = `${instructions.trimEnd()}\n\n${settings}\n`;

  // Step 21 (pipelineBrief): a Portal's request pipeline, ahead of the project guidance.
  const pipeline = pipelineBrief(record);
  if (pipeline) instructions = `${instructions.trimEnd()}\n\n${pipeline}\n`;

  // Fold the optional user-owned project guidance (.wai/agents/<agentId>.md,
  // read LIVE — an edit applies on the next call) under an attributed section,
  // so the user's delta stays legible AS a delta over the inferred brief.
  const guidance = loadAgentOverride(agentId);
  if (guidance !== null) {
    instructions = `${instructions.trimEnd()}\n\n## Project guidance\n\n${guidance.trim()}\n`;
  }

  // Step 13: the type mapping — how the neutral contract types are spelled in
  // the language this agent's implementations are written in, so an
  // implementer maps list<T>, T?, async T and an enum by rule, not by guess.
  const language = implementationLanguage(record);
  const dialectMapping = (language ? typeMappingFor(language) : null) ?? undefined;
  // Step 22 (wireAndDeadlineBrief): the wire rules of the types the contracts
  // reach follow the dialect's mapping lines, or stand alone, for every language.
  const wire = wireLines(record);
  const typeMapping = dialectMapping || wire.length > 0 ? [...(dialectMapping ?? []), ...wire] : undefined;
  const wireBlock = wire.length > 0
    ? `On this project's wire, these types are written and read in exactly this form, the same in every language, while the contract keeps the neutral type:\n\n${wire.map((line) => `- ${line}`).join('\n')}\n\n`
    : '';
  if (dialectMapping) {
    instructions = `${instructions.trimEnd()}\n\n## Types in ${language}\n\nContracts speak wairon's neutral type grammar; write each type in ${language} as:\n\n${dialectMapping.map((line) => `- ${line}`).join('\n')}\n\n${wireBlock}${methodNamesSection(record, language!)}`;
  } else {
    if (wireBlock) instructions = `${instructions.trimEnd()}\n\n## Wire formats\n\n${wireBlock}`;
    // Every language gets the method spellings: where no type table is
    // shipped (C#, Go), in a section of their own. No language known at all
    // leaves it out — a camelCase rendering would say nothing about the code.
    if (language) instructions = `${instructions.trimEnd()}\n\n## Method names in ${language}\n\n${methodNamesSection(record, language)}`;
  }
  const deadlines = deadlinesSection(record, language);
  if (deadlines) instructions = `${instructions.trimEnd()}\n\n${deadlines}\n`;

  // The externals a consumer codes against: each other project this record's
  // components reach, the names they use, the producer's transport and abi
  // where the pin records them, and the pinned snapshot — the contract the
  // consumer codes against — which joins the read list.
  const externals = externalsUsedBy(record);
  let readPaths = abstractions ? [...new Set([...record.readPaths, ...abstractions.readPaths])] : record.readPaths;
  if (externals.length > 0) {
    const bindings = bindingModulesOf(record);
    // What the binding is compared with: a pin, a member's live export table, or either.
    const membersOnly = externals.every((e) => e.member);
    const pinsOnly = externals.every((e) => !e.member);
    const source = membersOnly
      ? 'the member\'s live L0 export table names them now'
      : pinsOnly ? 'the pin has them' : 'the pin has them (for a member, as its live L0 export table names them now)';
    const comparedWith = membersOnly ? 'that table' : pinsOnly ? 'the pin' : 'the pin or the table';
    // The tag convention: a doc comment naming the export ties a declaration to it, so a verb the
    // producer no longer holds is named; untagged, a declaration nothing matches by name is the
    // binding's own plumbing and never judged. Spelled with an alias these components really use.
    const tagAlias = externals[0].alias;
    const tagNote = ` Tag each declaration in a binding that mirrors a producer name with a doc comment naming it — \`/** ${tagAlias}::<public name> */\` above an interface, a class or a type, \`/** ${tagAlias}::<public name>.<method> */\` above a free function — so \`validate\` compares it with that export alone and names a verb the producer no longer holds; an untagged declaration is matched by name, and one nothing matches is read as the binding's own plumbing and never judged.`;
    const bindingNote = bindings.length > 0
      ? `\nThe binding modules these implementations name are the one place the code spells the producer's names — keep them exactly as ${source} (\`validate\` compares them with it and reports a stale name, parameter or field as BINDING_DRIFT, with the rename to follow): ${bindings.map((b) => `\`${b}\``).join(', ')}.${tagNote}\n`
      : `\nWhen the code reaches a producer through a hand-written binding module (a typed binding to a native library, a client stub), name it on the implementation as \`bindings\` — code linkage, no re-lock — so \`validate\` compares it with ${comparedWith}.${tagNote}\n`;
    instructions = `${instructions.trimEnd()}\n\n## Externals used\n\nThese components reach other projects through \`alias::name\`; code against the pinned snapshot (for a member project, its live L0 export table), never the producer's source:\n\n${externals.map(describeExternal).join('\n')}\n${bindingNote}`;
    readPaths = [...new Set([...readPaths, ...externals.filter((e) => e.pinned).map((e) => e.pin)])];
  }

  // The resource axis, resolved from the same live topology as the rest of the
  // brief. Absent at tier `off` (the default), so a consumer that never opted
  // in sees exactly the brief it saw before budgets existed.
  const profile = deriveExecutionProfile(record);
  const budget = resolveBudget(profile, config.execution, record.id);

  return {
    agentId: record.id,
    name: record.name,
    template: record.template,
    domainRoot: record.domainRoot,
    ownedPaths: record.ownedPaths,
    readPaths,
    instructions,
    variantGuidance: record.variantGuidance || undefined,
    ...(typeMapping ? { typeMapping } : {}),
    ...(codeFence ? { codeFence } : {}),
    ...(sharedPaths.length > 0 ? { sharedPaths } : {}),
    profile: budget ? profile : undefined,
    budget,
  };
}

/**
 * A component's implementer record, derived on demand for an id naming a
 * component (`<component>` or `<component>-implementer`) of this layer — the
 * record a per-component brief composes from. Null when the id names no
 * component.
 */
function componentImplementer(agentId: string): AgentRecord | null {
  const componentId = agentId.endsWith('-implementer') ? agentId.slice(0, -'-implementer'.length) : agentId;
  if (componentId === '' || componentId.includes('::')) return null;
  return resolveLayer(true, true).find((r) => r.id === `${componentId}-implementer`) ?? null;
}

/**
 * Every code location an implementation names, existing or planned: its own
 * sourcePath, each method's, then its simPath harness.
 */
function codeLocationsOf(impl: ImplementationSpec): string[] {
  const files = implementationSourceFiles(impl);
  if (impl.simPath && !files.includes(impl.simPath)) files.push(impl.simPath);
  for (const binding of impl.bindings ?? []) if (!files.includes(binding)) files.push(binding);
  return files;
}

/**
 * The named types a set of contracts uses — their params and returns — and,
 * transitively, the types those types' fields name, within the loaded tree.
 */
function contractTypes(contracts: InterfaceSpec[], types: TypeSpec[], subsystemOf: ReadonlyMap<string, string | undefined>): TypeSpec[] {
  const found: TypeSpec[] = [];
  // Each reference is read from the subsystem of the spec writing it first (type_ref_resolution.resolve).
  const pending = contracts.flatMap((c) => c.methods.flatMap((m) => methodTypeRefs(m).map((ref) => ({ ref, from: subsystemOf.get(c.component) }))));
  const local = types.filter((t) => !t.id.includes('::'));
  while (pending.length > 0) {
    const { ref, from } = pending.shift()!;
    if (ref.includes('::')) continue; // another project's: its pin is read instead
    const r = resolveTypeRef(ref, from, local);
    // An ambiguous reference puts every candidate in the brief.
    const hits = r.outcome === 'resolved' ? local.filter((t) => t.id === r.type)
      : r.outcome === 'ambiguous' ? local.filter((t) => typeMatchesRef(t, ref)) : [];
    for (const type of hits) {
      if (found.includes(type)) continue;
      found.push(type);
      for (const field of type.fields ?? []) pending.push(...fieldTypeRefs(type, field.type).map((r2) => ({ ref: r2, from: type.subsystem })));
    }
  }
  return found;
}

/**
 * Which components' specs name each code file, existing or planned: an
 * implementation's files (its own, its methods', its simPath, its bindings)
 * through the component owning its contract, and a type's files through its
 * componentClass — or, when it has none, through every component whose
 * contracts use it. A file one component alone names is that component's to
 * fence; a file several name is shared.
 */
function componentClaims(
  components: ComponentSpec[],
  interfaces: InterfaceSpec[],
  implementations: ImplementationSpec[],
  types: TypeSpec[],
): Map<string, Set<string>> {
  const local = new Set(components.map((c) => c.id));
  const claims = new Map<string, Set<string>>();
  const claim = (file: string, component: string | undefined): void => {
    if (!component || !local.has(component)) return;
    const owners = claims.get(file) ?? new Set<string>();
    owners.add(component);
    claims.set(file, owners);
  };
  const contractOwner = new Map(interfaces.map((i) => [i.id, i.component]));
  const subsystemOf = new Map(components.map((c) => [c.id, c.subsystem]));
  for (const impl of implementations) for (const file of codeLocationsOf(impl)) claim(file, contractOwner.get(impl.contract));
  const users = new Map<string, Set<string>>();
  for (const contract of interfaces) {
    for (const type of contractTypes([contract], types, subsystemOf)) {
      const set = users.get(type.id) ?? new Set<string>();
      set.add(contract.component);
      users.set(type.id, set);
    }
  }
  for (const type of types) {
    const owners = type.componentClass ? [type.componentClass] : [...(users.get(type.id) ?? [])];
    for (const file of typeSourceFiles(type)) {
      // A file only the type's METHODS name holds their pure logic, and the
      // component whose narratives call those methods implements them: it
      // alone claims the file, so one brief fences it instead of every
      // contract that merely names the type listing it as shared.
      const caller = type.componentClass ? undefined : methodFileCaller(type, file, implementations, contractOwner);
      for (const owner of caller ? [caller] : owners) claim(file, owner);
    }
  }
  return claims;
}

/**
 * The one component whose implementations' narratives (or intents) call a
 * method of the type that lives in `file` — a file the type's METHODS name
 * and its own declaration does not. Undefined when the file is the type's own,
 * when no component calls one of its methods, or when several do.
 */
function methodFileCaller(
  type: TypeSpec,
  file: string,
  implementations: ImplementationSpec[],
  contractOwner: Map<string, string>,
): string | undefined {
  if (type.sourcePath === file) return undefined;
  // Method names are identifiers; one that is not names no call to match.
  const names = (type.methods ?? []).filter((m) => m.sourcePath === file).map((m) => m.name).filter((n) => /^\w+$/.test(n));
  if (names.length === 0) return undefined;
  const called = new RegExp(`\\b(?:${names.join('|')})\\s*\\(`);
  const callers = new Set<string>();
  for (const impl of implementations) {
    const owner = contractOwner.get(impl.contract);
    if (!owner) continue;
    if (impl.methods.some((m) => called.test(JSON.stringify([m.narrative ?? [], m.intent ?? ''])))) callers.add(owner);
  }
  return callers.size === 1 ? [...callers][0] : undefined;
}

/**
 * The code write fence of a record that implements components: exactly the
 * code files it owns, existing or planned — never a folder glob, so two
 * fences never overlap and nothing outside the named files is claimed. Empty
 * when the record implements components but owns no file yet; null for a
 * record that implements nothing (the architect, a delegating member owner, a
 * free-standing domain).
 */
function codeFenceOf(record: AgentRecord): string[] | null {
  if (!implementsComponents(record)) return null;
  return record.ownedPaths.filter((p) => !p.startsWith('.wai/') && !p.includes('/.wai/') && !/[*?]/.test(p));
}

/**
 * The brief's account of what the design fixes and what it leaves open, one
 * line per method this agent implements. A method with written steps or
 * declared calls is binding: the code makes exactly the calls they name. One
 * with neither is open: every collaborator the component depends on is a
 * route the design allows without saying the method takes it, never assumed — used only as the method needs, and
 * named in the report. Null when the agent implements no method.
 */
function detailSection(record: AgentRecord): string | null {
  const owned = new Set(record.ownedPaths);
  const contracts = new Map(loadInterfaceSpecs().map((i) => [i.id, i]));
  const components = new Map(loadComponentSpecs().map((c) => [c.id, c]));
  const lines: string[] = [];
  for (const impl of loadImplementationSpecs().filter((i) => implementationSourceFiles(i).some((file) => owned.has(file)))) {
    const component = components.get(contracts.get(impl.contract)?.component ?? '');
    if (!component) continue;
    for (const method of impl.methods) {
      const named = [...new Set(callClaims(method).map((c) => c.component))];
      const where = `\`${component.id}.${method.name}\``;
      if (statesCalls(method)) {
        const list = method.narrative.length > 0 ? 'narrative' : 'declared calls';
        lines.push(`- ${where}: binding — make exactly the calls its ${list} name${named.length > 0 ? ` (${named.join(', ')})` : ''}.`);
        continue;
      }
      const open = component.dependsOn;
      lines.push(open.length > 0
        ? `- ${where}: open — it has no steps and declares no calls; it may call ${open.join(', ')}, which the design allows without saying this method does.`
        : `- ${where}: open — it has no steps and declares no calls, and its component depends on no collaborator.`);
    }
  }
  if (lines.length === 0) return null;
  return [
    '## What the design fixes and what it leaves open',
    '',
    'Where a method has written steps (or declares its calls) its calls are binding: they are the whole list, and a call they leave out fails `validate --ci` (UNNARRATED_CALL). Where it has neither, the method is open: take an open route only as the method needs it, and name every one you use in your report — `validate` shows each as OPEN_ROUTE_CALL.',
    '',
    ...lines,
    '',
  ].join('\n');
}

/**
 * The language a record's implementations are written in: the language their
 * source files are analyzed as. Undefined when the record implements nothing
 * (the architect, a delegating member owner) or no file names a language.
 */
/**
 * How the contracts' neutral method names are written in this language's code
 * (the first entry of naming_rule_config.methodCodeNames with the stored names
 * and declared symbols of the contract's other methods as siblingNames: the
 * symbol when set, else the stored name, rendered in the language's
 * convention, unless a sibling claims that spelling), naming each of the
 * record's contract methods whose code name differs from its contract name —
 * so the implementer writes the name the conformance checks look up.
 */
function methodNamesSection(record: AgentRecord, language: string): string {
  const owned = new Set(record.ownedPaths);
  const contracts = new Map(loadInterfaceSpecs().map((i) => [i.id, i]));
  const lines = new Set<string>();
  // The record's contract methods: the implementations of the components it
  // implements, and any whose files it owns — a design with no code yet (a
  // fresh clone, a planned component) is briefed as well as a written one.
  const scope = new Set(scopeComponents(record).map((c) => c.id));
  const scopedContracts = new Set([...contracts.values()].filter((c) => scope.has(c.component)).map((c) => c.id));
  const realizations = loadImplementationSpecs().filter((i) => scopedContracts.has(i.contract) || implementationSourceFiles(i).some((file) => owned.has(file)));
  for (const impl of realizations) {
    // One sibling index per realization: every method's set from one pass.
    const siblingsOf = siblingIndex(contracts.get(impl.contract)?.methods, impl.methods, { defaultFile: impl.sourcePath, language });
    for (const method of contracts.get(impl.contract)?.methods ?? []) {
      const entry = impl.methods.find((m) => m.name === method.name);
      const file = entry?.sourcePath ?? impl.sourcePath;
      const fileLanguage = (file ? languageOfSourcePath(file) : undefined) ?? language;
      const siblings = siblingsOf.of(method.name);
      const written = methodCodeNames(method.name, entry?.symbol, fileLanguage, siblings)[0];
      if (written !== method.name) lines.add(`- contract method \`${method.name}\` is \`${written}\` in this ${fileLanguage} code`);
    }
  }
  const rule = `Contract method names are neutral: ${language} code writes each in its own convention (a symbol the implementation pins is rendered the same way), and the conformance checks look the method up under that spelling — the spelling the contract stores is accepted too; a wire name stays on the endpoint.`;
  return lines.size > 0 ? `${rule} Here:\n\n${[...lines].join('\n')}\n` : `${rule}\n`;
}

/**
 * Step 22 (wireAndDeadlineBrief), the wire half: one line per named type the
 * record's contracts reach (params and returns, through their types' fields
 * and a signature type's params and returns) that states a wire form — a
 * named scalar with its `wire`, an enum whose values state wire spellings.
 */
function wireLines(record: AgentRecord): string[] {
  const scope = new Set(scopeComponents(record).map((c) => c.id));
  if (scope.size === 0) return [];
  const types = loadTypeSpecs().filter((t) => !t.id.includes('::'));
  const pending: { ref: string; from: string | undefined }[] = [];
  for (const intf of loadInterfaceSpecs().filter((i) => scope.has(i.component))) {
    const subsystem = loadComponentSpecs().find((c) => c.id === intf.component)?.subsystem;
    for (const method of intf.methods) for (const ref of methodTypeRefs(method)) pending.push({ ref, from: subsystem });
  }
  const seen = new Set<TypeSpec>();
  const reached: TypeSpec[] = [];
  while (pending.length > 0) {
    const { ref, from } = pending.shift()!;
    if (ref.includes('::')) continue;
    const r = resolveTypeRef(ref, from, types);
    if (r.outcome !== 'resolved') continue;
    const type = types.find((t) => t.id === r.type && t.subsystem === from) ?? types.find((t) => t.id === r.type);
    if (!type || seen.has(type)) continue;
    seen.add(type);
    reached.push(type);
    for (const field of type.fields ?? []) for (const next of fieldTypeRefs(type, field.type)) pending.push({ ref: next, from: type.subsystem });
    if (type.kind === 'signature') {
      for (const next of methodTypeRefs({ params: type.params ?? [], returns: type.returns })) pending.push({ ref: next, from: type.subsystem });
    }
  }
  const lines: string[] = [];
  for (const type of reached.sort((a, b) => a.id.localeCompare(b.id))) {
    const wire = type.wire;
    if (type.kind === 'value-object' && type.holds !== undefined && wire) {
      const parts = [wire.format !== undefined ? `travels as any ${wire.format} value` : `travels as ${wire.as ?? type.holds}`];
      if (wire.grammar) parts.push(`grammar \`${wire.grammar}\``);
      if (wire.regex) parts.push(`matching \`${wire.regex}\``);
      if (wire.timeZone) parts.push(`in time zone ${wire.timeZone}`);
      if (wire.spellings) parts.push(`true spelled \`${wire.spellings.true}\` and false \`${wire.spellings.false}\``);
      if (wire.example) parts.push(`for example \`${wire.example}\``);
      lines.push(`\`${type.id}\` (a named scalar holding ${type.holds}) on the wire: ${parts.join(', ')}`);
    } else if (type.kind === 'enum' && (type.values ?? []).some((v) => v.wire !== undefined)) {
      lines.push(`\`${type.id}\` (an enum) on the wire: ${(type.values ?? []).map((v) => `\`${v.name}\` as \`${v.wire ?? v.name}\``).join(', ')}`);
    }
  }
  return lines;
}

/** The deadline carrier the record's language takes, by its convention (the carriers param-conformance sets aside). */
function deadlineCarrierRule(language: string | undefined): string {
  const lang = language?.toLowerCase();
  const any = 'Any other carrier — a typed timeout argument (`timeout: number`, a TimeSpan), an options object holding a signal — is declared in the implementation\'s `injectedParams`; a request handle such as HttpContext is no deadline carrier and is declared there too. Never add it to the contract (DEADLINE_RESTATED, RUNTIME_MECHANIC_IN_CONTRACT).';
  const names = 'or a parameter left unannotated under one of the names ct, ctx, cancellationToken, cancel, signal, abortSignal, deadline, timeout';
  if (lang === 'go') {
    return `In Go the deadline is carried by a leading \`ctx context.Context\`, the first parameter, which the contract does not list. No Go parameter reader exists, so this convention is not checked: follow it. ${any}`;
  }
  const by: Record<string, string> = {
    typescript: 'a trailing `AbortSignal` (a reference to one, or a path-qualified spelling, counts the same)',
    javascript: 'a trailing `AbortSignal`',
    csharp: 'a trailing `CancellationToken`',
    'c#': 'a trailing `CancellationToken`',
    rust: 'a trailing Rust cancellation type — tokio_util\'s `CancellationToken`, or the futures crate\'s `AbortHandle` or `AbortRegistration` (`&CancellationToken` or `tokio_util::sync::CancellationToken` counts the same)',
    python: 'a trailing anyio or trio `CancelScope`',
  };
  const position = lang && by[lang]
    ? `In ${language} it is ${by[lang]}, ${names}`
    : `It is ONE parameter the contract does not list — leading in Go (\`ctx context.Context\`), trailing elsewhere by the language's convention — typed as a cancellation or context mechanic (a context.Context in Go, a CancellationToken in C#, an AbortSignal in TypeScript, a Rust cancellation type — tokio_util's CancellationToken, the futures crate's AbortHandle or AbortRegistration — or Python's anyio or trio CancelScope; a reference or pointer to one, or a path-qualified spelling, counts the same), ${names}`;
  return `${position}: ONE such parameter, which the contract does not list, needs no \`injectedParams\`. ${any}${lang === undefined ? ' Go has no parameter reader, so its leading carrier is the convention to follow and is not checked.' : ''}`;
}

/**
 * Step 22 (wireAndDeadlineBrief), the deadline half: a '## Deadlines' section
 * naming each contract method the record implements whose deadline policy is
 * required or optional, and how the code carries it. Null when none has one.
 */
function deadlinesSection(record: AgentRecord, language: string | undefined): string | null {
  const scope = new Set(scopeComponents(record).map((c) => c.id));
  const lines: string[] = [];
  for (const intf of loadInterfaceSpecs().filter((i) => scope.has(i.component))) {
    for (const method of intf.methods) {
      const deadline = method.deadline;
      if (!deadline || (deadline.policy !== 'required' && deadline.policy !== 'optional')) continue;
      const policy = deadline.policy === 'required' ? 'required: every caller passes one' : 'optional: a caller may pass one';
      lines.push(`- \`${intf.id}.${method.name}\` — deadline ${policy}${deadline.limit ? `; at most ${deadline.limit}` : ''}`);
    }
  }
  if (lines.length === 0) return null;
  return ['## Deadlines', '', 'These methods take a deadline; the contract states it as a property of the method, never as a parameter:', '', ...lines, '', deadlineCarrierRule(language)].join('\n');
}

function implementationLanguage(record: AgentRecord): string | undefined {
  const owned = new Set(record.ownedPaths);
  const implementations = loadImplementationSpecs()
    .filter((impl) => implementationSourceFiles(impl).some((file) => owned.has(file)));
  for (const impl of implementations) {
    for (const file of implementationSourceFiles(impl)) {
      const language = languageOfSourcePath(file);
      if (language) return language;
    }
  }
  // Else the language any fenced file's extension names — a planned file
  // selects the mapping as well as an existing one.
  for (const file of record.ownedPaths.filter((p) => !p.startsWith('.wai/') && !p.includes('/.wai/'))) {
    const language = languageOfSourcePath(file);
    if (language) return language;
  }
  // Else the language the design declares: a subsystem's own targetLanguage
  // for its owner, then the L0's — a design with no code yet still says it.
  if (!implementsComponents(record)) return undefined;
  const subsystem = loadSubsystemSpecs().find((s) => record.ownedPaths.some((p) => p.includes(`/${s.id}/`) || p.endsWith(`/${s.id}.yaml`)));
  const declared = subsystem?.targetLanguage ?? loadSystemSpec()?.targetLanguage;
  return declared ? declared.toLowerCase() : undefined;
}

/**
 * The pack instruction blocks that reach the brief channel for this agent, each
 * under its attributed heading, in pack load order — or null when none does.
 * The governing profile is the agent's subsystem profile, else the project's.
 * A pack load that fails leaves the brief without pack guidance.
 */
function packBriefSections(
  record: AgentRecord,
  projectProfile: string | null,
  selection: PracticeSelection | undefined,
  sessionPractices: readonly string[],
): string | null {
  let extensions: ReturnType<typeof loadProjectExtensions>;
  try {
    extensions = loadProjectExtensions();
  } catch {
    return null;
  }
  const scope = workScopeOf(record);
  const profile = (scope.subsystem ? loadSubsystemSpecs().find((s) => s.id === scope.subsystem)?.profile : undefined) ?? projectProfile;
  const sections = extensions.instructions
    .filter((block: LoadedInstructionBlock) => blockReaches(block, 'brief', profile))
    .map((block) => `## From pack "${block.pack}"\n\n${block.text.trim()}`);
  // The practices in force for this agent: its subsystem, component and role,
  // then the session's own picks.
  const inForce = resolvePractices(selection, { ...scope, role: record.template, session: sessionPractices });
  const practices = practiceSections(inForce, extensions.practices ?? []);
  if (practices) sections.push(practices);
  // The slot texts this agent's scope resolves where they differ from the project-level
  // ones the installed skills carry: an override for this component, saying it takes the
  // place of what the skill holds for that slot. A slot that resolves the same adds nothing.
  const declared = extensions.practices ?? [];
  if (declared.some((p) => (p.fills?.length ?? 0) > 0)) {
    const own = fillSlots(selection, { ...scope, role: record.template, session: sessionPractices }, declared);
    const project = fillSlots(selection, {}, declared);
    for (const slot of slotsDiffering(shippedSkillTemplates(), own, project)) {
      sections.push(`## For this component: slot "${slot.slot}" of ${slot.skill}

This takes the place of what the ${slot.skill} skill holds for this slot.

${slot.text}`);
    }
  }
  return sections.length > 0 ? sections.join('\n\n') : null;
}

/** The subsystem (and, for an implementer, the component) an agent's work belongs to. */
function workScopeOf(record: AgentRecord): { subsystem?: string; component?: string } {
  if (record.template === 'implementer') {
    const componentId = record.id.endsWith('-implementer') ? record.id.slice(0, -'-implementer'.length) : record.id;
    const component = loadComponentSpecs().find((c) => c.id === componentId);
    return component ? { component: component.id, subsystem: component.subsystem } : {};
  }
  if (isSubsystemOwner(record)) {
    const subsystem = loadSubsystemSpecs().find((s) => record.ownedPaths.some((p) => p.includes(`/${s.id}/`) || p.endsWith(`/${s.id}.yaml`)));
    return subsystem ? { subsystem: subsystem.id } : {};
  }
  return {};
}

/** Whether a record implements components (an implementer, or a subsystem owner inferred from an L1). */
function implementsComponents(record: AgentRecord): boolean {
  return record.template === 'implementer' || isSubsystemOwner(record);
}

/** A qualified id's first hop: the direct member its alias names, and the rest of the id. */
function memberHop(agentId: string): { alias: string; rest: string; directory: string; relative: string } | null {
  const at = agentId.indexOf('::');
  if (at < 0) return null;
  const alias = agentId.slice(0, at);
  const member = graph().nodes.find((n) => n.parent === '' && n.mountAlias === alias);
  if (!member) return null; // not a direct member: an unknown agent id, reported as such
  const relative = path.relative(getProjectRoot(), member.directory).split(path.sep).join('/');
  return { alias, rest: agentId.slice(at + 2), directory: member.directory, relative };
}

/** A member's brief as seen from the asking root: paths under the member's directory, id qualified. */
function throughMount(brief: AgentBrief, alias: string, relative: string): AgentBrief {
  const under = (p: string): string => path.posix.join(relative, p);
  return {
    ...brief,
    agentId: `${alias}::${brief.agentId}`,
    ownedPaths: brief.ownedPaths.map(under),
    ...(brief.codeFence ? { codeFence: brief.codeFence.map(under) } : {}),
    ...(brief.sharedPaths ? { sharedPaths: brief.sharedPaths.map(under) } : {}),
    ...(brief.readPaths ? { readPaths: brief.readPaths.map(under) } : {}),
    root: brief.root ? under(brief.root) : relative,
  };
}

/**
 * The derived agent topology in the Registry shape callers expect.
 *
 * There is no registry FILE: the agents come from the spec tree, and this is
 * resolveAgentTopology() wrapped for callers that still speak Registry. It
 * lived in config/loader.ts until the topology store was modelled, which is
 * why that file had to lazily require THIS one - a store calling an
 * orchestrator, through a require that existed only to break the cycle it
 * created. Derivation belongs with the deriver.
 */
export function loadRegistry(): Registry {
  assertProjectInitialized();
  if (!pathExists(AI_PATHS.specsSystem())) return createEmptyRegistry();
  return {
    schemaVersion: '1.0.0',
    agents: resolveAgentTopology(),
    updatedAt: new Date().toISOString(),
  };
}

/** Whether a record is a subsystem's owner, inferred from an L1 — the one that implements the subsystem's components. */
function isSubsystemOwner(record: AgentRecord): boolean {
  return record.template === 'domain-owner' && record.creationReason.startsWith('Automatically inferred from L1');
}

/** The project setup files a folder may hold: manifests, lockfiles, compiler settings. */
const SHARED_SETUP_FILES = [
  'package.json', 'package-lock.json', 'tsconfig.json', 'Cargo.toml', 'Cargo.lock',
  'pyproject.toml', 'setup.py', 'setup.cfg', 'requirements.txt', 'go.mod',
];

/** The crate or package roots a folder's modules are reached through. */
const SHARED_ROOT_FILES = ['index.ts', 'index.js', 'lib.rs', 'main.rs', 'mod.rs', '__init__.py'];

/** Source extensions an unnamed sibling file is recognised by. */
const SOURCE_EXTENSIONS = new Set(['.rs', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.java', '.kt', '.cs']);

/** At most this many unnamed sibling files are listed, so the brief stays small. */
const MAX_UNNAMED_SIBLINGS = 8;

/**
 * The code linkage the implementer owns, as brief sections: for a record
 * whose components include a Portal, the honest handler shape; for every
 * record with a fence, that injectedParams are declared once the code takes
 * such a parameter — never guessed at design time — with the ones its
 * implementations already declare, which may be such guesses.
 */
function linkageSection(record: AgentRecord): string {
  const comps = scopeComponents(record);
  const ids = new Set(comps.map((c) => c.id));
  const contractOwner = new Map(loadInterfaceSpecs().map((i) => [i.id, i.component]));
  const impls = loadImplementationSpecs().filter((impl) => ids.has(contractOwner.get(impl.contract) ?? ''));
  const parts: string[] = [];
  if (comps.some((c) => c.componentType === 'Portal')) {
    parts.push('## Handler shape\n\n'
      + 'Each verb\'s function takes the contract\'s OWN parameters, in order, under the contract\'s names. What its framework hands it besides those — a request, a response, a context, `next` — is wiring: name it in the implementation\'s `injectedParams` (it matches at the start or the end of the list, with or without a leading `_`). Two honest shapes: the router unpacks the path, query and body and calls the verb with the contract\'s parameters; or the function gets the request alone and reads each contract parameter off it by its own name (`req.params.<name>`, `req.query.<name>`, `req.body.<name>`, `url.searchParams.get(\'<name>\')`, or a helper\'s result), and the one record parameter by the body read whole (`req.body`, or `const <record> = await readJsonBody(req)` passed on whole). A `(req, res)` handler that reads nothing by the contract\'s names is reported as substitutions. Set the implementation\'s `router` to the table or function the server actually dispatches: the entry its file exports, a class\'s method as `Class.method`, or a central route table (`src/routes.ts#routes`) — the aggregate the server dispatches, never a Portal\'s own table spread into it. `conformance: off` is only for generated or vendored code: it switches the realization checks off, never the doctrine. The full rules: `sdd-implement`, **Handler shape** and **Routers**.\n');
  }
  const declared = impls.filter((impl) => (impl.injectedParams ?? []).length > 0);
  const listed = declared.length > 0
    ? ` Declared now: ${declared.map((impl) => `\`${impl.id}\`: [${(impl.injectedParams ?? []).join(', ')}]`).join('; ')}. These may be guesses written before any code existed: keep the ones your code really takes and remove the rest with \`sdd_update_spec\` (\`{"injectedParams": [{"value": "<name>", "action": "delete"}]}\`, or \`[]\` to clear) — an injection no function takes is UNUSED_INJECTED_PARAM.`
    : '';
  parts.push('## Code linkage you own\n\n'
    + '`injectedParams` are code linkage, not design: declare them only when your code takes a parameter its framework or wiring imposes beside the contract\'s own (a request handle, a context), with `sdd_write_narrative` (`injectedParams`) or `sdd_update_spec` — no re-lock. A dependency held as a field or passed to a constructor is not one.\n\n'
    + 'How a collaborator reaches its code is yours too, where the design does not say: each component this one `dependsOn` or `owns` is reached through its contract (a Query and an Index through their Store\'s, a facade through its members\'), passed in — a constructor parameter or a field typed by the collaborator\'s class or a port interface, built where the program is composed — or imported directly. Either shows: the gate reads a runtime or type-only import of the collaborator\'s file, or a call the type checker lands there, as the declared edge realized (UNREALIZED_DEPENDENCY when none shows).'
    + `${listed}\n`);
  return parts.join('\n');
}

/** One finding code a method may report, with who declares it: the severity and summary as its contract declares them. */
interface BriefFinding { code: string; severity: string; summary: string; declaredBy: string[]; own: boolean }

/** The finding codes an abstraction's contract declares on each of its methods, by method name (a Map: a code or method name is only ever a key). */
function declaredFindings(contracts: readonly InterfaceSpec[]): Map<string, { code: string; severity: string; summary: string }[]> {
  const out = new Map<string, { code: string; severity: string; summary: string }[]>();
  for (const contract of contracts) {
    for (const method of contract.methods) {
      for (const finding of method.findings ?? []) {
        const held = out.get(method.name) ?? [];
        if (!held.some((h) => h.code === finding.code)) held.push({ code: finding.code, severity: finding.severity, summary: finding.summary });
        out.set(method.name, held);
      }
    }
  }
  return out;
}

/**
 * The finding codes a caller of an abstraction may meet, per method: the ones the abstraction
 * declares and those only its concrete implementers declare on their own method of that name,
 * each with its severity, summary and the implementers that declare it, read now from their
 * contracts so a new implementer's code shows on the next brief. No codes, no lines.
 */
function callerFindingLines(dep: ComponentSpec, interfaces: readonly InterfaceSpec[], concrete: readonly string[]): string[] {
  const own = declaredFindings(interfaces.filter((i) => i.component === dep.id));
  const methods = [...new Set(interfaces.filter((i) => i.component === dep.id).flatMap((i) => i.methods.map((m) => m.name)))];
  const out: string[] = [];
  for (const method of methods) {
    const found = new Map<string, BriefFinding>();
    for (const x of own.get(method) ?? []) found.set(x.code, { ...x, declaredBy: [], own: true });
    for (const id of concrete) {
      for (const contract of interfaces.filter((i) => i.component === id)) {
        for (const finding of contract.methods.find((m) => m.name === method)?.findings ?? []) {
          const held = found.get(finding.code) ?? { code: finding.code, severity: finding.severity, summary: finding.summary, declaredBy: [], own: false };
          if (!held.declaredBy.includes(id)) held.declaredBy.push(id);
          found.set(finding.code, held);
        }
      }
    }
    for (const x of found.values()) {
      const who = x.declaredBy.length > 0 ? `declared by ${x.declaredBy.map((id) => `\`${id}\``).join(', ')}` : 'declared by no implementer yet';
      out.push(`  - \`${dep.id}.${method}\` may report \`${x.code}\` (${x.severity}: ${x.summary}); ${x.own ? "the abstraction's own" : 'its implementers\' own'}, ${who}.`);
    }
  }
  if (out.length === 0) return out;
  return [`  Finding codes a call to \`${dep.id}\` may meet: handle the abstraction's own by code, and relay any other with its code and the message or work instruction it carries, never branching on which implementer raised it, so the caller keeps working when an implementer is added.`, ...out];
}

/**
 * Step 19: the namespace the record's components sit in — each one's path through its subsystem's groups, the
 * subsystem and its own groups, and why each group exists. A matching code folder is a hint, never enforced.
 */
function namespaceBrief(record: AgentRecord): string | null {
  const comps = scopeComponents(record).filter((c) => !c.id.includes('::'));
  const groups = loadGroupSpecs().filter((g) => !g.id.includes('::'));
  if (comps.length === 0 || groups.length === 0) return null;
  const byId = new Map(groups.map((g) => [g.id, g] as const));
  const subsystems = new Map(loadSubsystemSpecs().map((s) => [s.id, s] as const));
  const chainOf = (id: string | undefined): GroupSpec[] => {
    const g = id === undefined ? undefined : byId.get(id);
    return g === undefined ? [] : groupChain(g, groups).map((x) => byId.get(x)).filter((x): x is GroupSpec => x !== undefined);
  };
  const used = new Map<string, GroupSpec>();
  const lines: string[] = [];
  for (const comp of comps) {
    const subGroups = chainOf(subsystems.get(comp.subsystem)?.group);
    const compGroups = chainOf(comp.group);
    if (subGroups.length === 0 && compGroups.length === 0) continue;
    for (const g of [...subGroups, ...compGroups]) used.set(g.id, g);
    const segments = [subGroups.map((g) => g.id).join('/'), comp.subsystem, [...compGroups.map((g) => g.id), comp.id].join('/')].filter((s) => s !== '');
    lines.push(`- \`${segments.join(' > ')}\``);
  }
  if (lines.length === 0) return null;
  const why = [...used.values()].map((g) => `- \`${g.id}\` (${g.name}): ${g.intent ?? 'no intent stated'} ${g.responsibility ?? ''}`.trimEnd());
  return [
    '## Namespace',
    '',
    'Where the components you implement sit (system groups / subsystem groups > subsystem > component groups / component):',
    '',
    ...lines,
    '',
    'Why each group exists:',
    '',
    ...why,
    '',
    'A code folder or module that matches a group is a hint, never enforced: code layout follows the language\'s conventions, and a group is a namespace with no functional effect, so no id, reference or import is derived from it.',
  ].join('\n');
}

/**
 * The own types a component's settings name (component_spec.settings, each
 * setting's type: an enum, a named scalar), each resolved from the component's
 * subsystem first; an ambiguous one names every candidate. Another project's
 * type is read through its pin instead.
 */
function settingTypesOf(comp: ComponentSpec, types: TypeSpec[]): TypeSpec[] {
  const local = types.filter((t) => !t.id.includes('::'));
  const found: TypeSpec[] = [];
  for (const setting of comp.settings ?? []) {
    for (const ref of writtenTypeRefs(setting.type, 'field')) {
      if (ref.includes('::')) continue;
      const r = resolveTypeRef(ref, comp.subsystem, local);
      const hits = r.outcome === 'resolved' ? local.filter((t) => t.id === r.type)
        : r.outcome === 'ambiguous' ? local.filter((t) => typeMatchesRef(t, ref)) : [];
      for (const t of hits) if (!found.includes(t)) found.push(t);
    }
  }
  return found;
}

/**
 * Step 20 (settingsBrief): the settings of the record's components, in a
 * '## Settings' section — one line per setting with its type (an enum with its
 * value names, a named scalar with the primitive it holds), its default or that
 * it is required, its check, its description, its secrecy, and the name each
 * implementation binds it to in code. Null when no component declares settings.
 */
function settingsBrief(record: AgentRecord): string | null {
  const comps = scopeComponents(record).filter((c) => (c.settings ?? []).length > 0);
  if (comps.length === 0) return null;
  const types = loadTypeSpecs().filter((t) => !t.id.includes('::'));
  const interfaces = loadInterfaceSpecs();
  const implementations = loadImplementationSpecs();
  const hasSecretsPort = loadComponentSpecs().some((c) => !c.id.includes('::') && c.componentType === 'Adapter' && c.variant === 'secrets');
  const typeWords = (comp: ComponentSpec, written: string): string => {
    if (written.includes('::')) return `\`${written}\` (another project's type)`;
    const r = resolveTypeRef(written, comp.subsystem, types);
    const type = r.outcome === 'resolved'
      ? types.find((t) => t.id === r.type && t.subsystem === comp.subsystem) ?? types.find((t) => t.id === r.type)
      : undefined;
    if (type?.kind === 'enum') return `\`${written}\` (an enum: ${(type.values ?? []).map((v) => `\`${v.name}\``).join(', ')} — accept exactly these)`;
    if (type?.kind === 'value-object' && type.holds !== undefined) return `\`${written}\` (a named scalar holding ${type.holds})`;
    return `\`${written}\``;
  };
  const blocks: string[] = [];
  for (const comp of comps) {
    const contracts = new Set(interfaces.filter((i) => i.component === comp.id).map((i) => i.id));
    const impls = implementations.filter((impl) => contracts.has(impl.contract));
    const lines = (comp.settings ?? []).map((s) => {
      const parts = [`- \`${s.name}\`: ${typeWords(comp, s.type)}`, s.default !== undefined ? `default \`${s.default}\`` : 'required'];
      if (s.check) parts.push(`check: ${s.check}`);
      if (s.description) parts.push(s.description);
      if (s.secret) parts.push(`secret: never logged${hasSecretsPort ? ', read through the project\'s secrets port (the Adapter with the secrets variant)' : ''}`);
      const bound = impls.map((impl) => {
        const name = ownGet(impl.settingBindings, s.name);
        return name !== undefined ? `\`${impl.id}\` binds it to \`${name}\`` : `\`${impl.id}\` leaves it unbound yet`;
      });
      return `${parts.join('; ')}${bound.length ? ` — ${bound.join(', ')}` : ''}`;
    });
    blocks.push(`Component \`${comp.id}\`:`, '', ...lines, '');
  }
  return [
    '## Settings',
    '',
    'The settings the components you implement receive when they are built:',
    '',
    ...blocks,
    'The composition root reads each value and hands it to the component when it is built; the component never reads the process environment itself, and a start without a required setting fails. The check is enforced at start-up. Each method uses the settings it cites (on its steps, its own `settings` list, or a step\'s `auth.from: setting:<name>`). Once the code reads a value under a name, declare that name as the implementation\'s `settingBindings` (sdd_update_spec — code linkage, no re-lock); it is looked for as a literal across every analyzed file (SETTING_BINDING_UNREALIZED otherwise, a notice while the project declares no source roots, rules.conformance.sourceRoots, since only then is the composition root read).',
  ].join('\n');
}

/** The code name of an abstraction's declared interface: the component id in PascalCase (a symbol names a method, never the interface). */
function abstractionTypeName(abstraction: ComponentSpec): string {
  return abstraction.id.split(/[-_]/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join('');
}

/**
 * What the abstractions a record's components take part in ask of its code, in
 * an '## Abstractions' section, and the abstractions' contracts to read. Every
 * level of a chain is named (an abstraction may implement abstractions; the
 * chain is read through implementsChain, the queries rule_context answers). An
 * implementer is told the contract of each abstraction it implements, directly
 * or through the chain, and the interface its class declares it implements at
 * each level; an abstraction declares the interface, trait or Protocol only, in
 * the one file its implementation names, with each method's symbol naming the
 * member, states every method of the abstractions it implements itself (nothing
 * inherits) and lists its implementers at every level below it; a caller holds
 * the abstraction's type, never an implementer's, a narrower abstraction's
 * included. Null when the record touches no abstraction.
 */
function abstractionBrief(record: AgentRecord): { section: string; readPaths: string[] } | null {
  const comps = scopeComponents(record);
  if (comps.length === 0) return null;
  const byId = new Map(loadComponentSpecs().filter((c) => !c.id.includes('::')).map((c) => [c.id, c]));
  const interfaces = loadInterfaceSpecs();
  const implementations = loadImplementationSpecs();
  const chain = implementsChain(byId, interfaces, () => '');
  const implsOf = (componentId: string): ImplementationSpec[] => {
    const ids = new Set(interfaces.filter((i) => i.component === componentId).map((i) => i.id));
    return implementations.filter((impl) => ids.has(impl.contract));
  };
  const rel = (p: string): string => path.relative(getProjectRoot(), p).replace(/\\/g, '/');
  const lines: string[] = [];
  const readPaths: string[] = [];
  for (const comp of comps) {
    // Implementer: each local abstraction this component implements, directly or through the chain.
    const above = chain.abstractionsOf(comp.id).map((id) => byId.get(id)).filter((c): c is ComponentSpec => c !== undefined && c.abstract === true);
    for (const abstraction of above) {
      const abstractImpls = implsOf(abstraction.id);
      const abstractContracts = interfaces.filter((i) => i.component === abstraction.id);
      for (const i of abstractContracts) readPaths.push(rel(getInterfacePath(i.id, abstraction.id)));
      // An abstraction's own declaration states every method of what it implements itself, so it
      // reads each contract but has no class to declare anything with.
      if (comp.abstract === true) continue;
      const typeName = abstractionTypeName(abstraction);
      const file = abstractImpls.flatMap((impl) => implementationSourceFiles(impl))[0];
      const methods = abstractContracts.flatMap((i) => i.methods.map((m) => m.name));
      const symbols = abstractImpls.flatMap((impl) => impl.methods.filter((m) => m.symbol !== undefined).map((m) => `\`${m.name}\` as \`${m.symbol}\``));
      const declaration = file
        ? `the interface, trait or Protocol that \`${file}\` declares for \`${abstraction.id}\`${symbols.length > 0 ? ` (its members are named by each method's symbol: ${symbols.join(', ')})` : ''}`
        : `the interface, trait or Protocol for \`${abstraction.id}\`, which is not written yet (name it \`${typeName}\` when you write it)`;
      let line = `- \`${comp.id}\` implements the abstraction \`${abstraction.id}\` (${methods.length > 0 ? `methods: ${methods.join(', ')}` : 'no methods yet'}). Its class declares that it implements ${declaration}, and provides every one of those methods with the same signature, with effects and a dependencyClass no wider than the abstraction's.`;
      if (comp.componentType === 'Portal') {
        const omits = interfaces.filter((i) => i.component === comp.id).flatMap((i) => i.omits ?? []);
        line += ` It binds its own transport, endpoints, auth and entry${omits.length > 0 ? `, and deliberately leaves out ${omits.map((o) => `\`${o.method}\` (${o.reason})`).join('; ')}` : ''}.`;
      }
      // The finding codes its methods declare: only some implementers raise some of them, so it
      // declares on its own contract each it raises, beside any code of its own.
      const codes = [...declaredFindings(abstractContracts)].flatMap(([method, found]) => found.map((x) => `\`${x.code}\` on \`${method}\` (${x.severity}: ${x.summary})`));
      if (codes.length > 0) {
        line += ` \`${abstraction.id}\` declares finding codes: ${codes.join('; ')}. Declare on your own contract, on the method of that name, each of them your code raises (only some implementers raise some of them), and any code of your own beside them.`;
      }
      lines.push(line);
    }
    // The abstraction itself: the declaration only.
    if (comp.abstract === true) {
      const files = [...new Set(implsOf(comp.id).flatMap((impl) => implementationSourceFiles(impl)))];
      const implementers = chain.implementersOf(comp.id).filter((id) => byId.has(id));
      const named = files.length > 0 ? ` in ${files.map((f) => `\`${f}\``).join(', ')}` : ` (the file is not named yet; name the type \`${abstractionTypeName(comp)}\` when you write it)`;
      const inTurn = above.length > 0 ? ` It implements ${above.map((c) => `\`${c.id}\``).join(', ')} in turn: its declaration states every method of each itself, since nothing inherits.` : '';
      lines.push(`- \`${comp.id}\` IS an abstraction. Declare the interface, trait or Protocol only${named} — no behaviour, no body, no narrative, no reach: its methods are realized by that declaration, which serves every implementer${implementers.length > 0 ? ` (${implementers.map((c) => `\`${c}\``).join(', ')})` : ''}, at every level below it.${inTurn}`);
    }
    // Caller: a dependency that is an abstraction.
    for (const depId of [...comp.dependsOn, ...(comp.owns ?? [])]) {
      const dep = byId.get(depId);
      if (!dep || dep.abstract !== true) continue;
      const depFile = implsOf(dep.id).flatMap((impl) => implementationSourceFiles(impl))[0];
      const depType = depFile ? `the one \`${depFile}\` declares` : `not written yet; name it \`${abstractionTypeName(dep)}\` when it is written`;
      lines.push(`- \`${comp.id}\` depends on the abstraction \`${dep.id}\`: hold its interface type, ${depType}, never an implementer's class, nor a narrower abstraction's, so the code keeps working when an implementer is added or replaced.`);
      lines.push(...callerFindingLines(dep, interfaces, chain.implementersOf(dep.id).filter((id) => byId.has(id) && byId.get(id)!.abstract !== true)));
    }
  }
  if (lines.length === 0) return null;
  return { section: `## Abstractions\n\n${lines.join('\n')}`, readPaths: [...new Set(readPaths)] };
}

/**
 * The '## Shared source files' section: each file the record's implementations
 * name that implementations of another module of the project name too (a
 * pattern and the members it owns are one module, so a Repository's own file is
 * not shared), with the rules for living in it. Null when no file is shared.
 */
function colocationBrief(record: AgentRecord): string | null {
  const own = scopeComponents(record);
  if (own.length === 0) return null;
  const components = loadComponentSpecs().filter((c) => !c.id.includes('::'));
  const ownerOf = new Map<string, string>();
  for (const component of components) for (const member of component.owns ?? []) if (!ownerOf.has(member)) ownerOf.set(member, component.id);
  const moduleOf = (id: string): string => ownerOf.get(id) ?? id;
  const interfaces = loadInterfaceSpecs();
  const componentOfContract = new Map(interfaces.map((i) => [i.id, i.component]));
  const ownIds = new Set(own.map((c) => c.id));
  const ownModules = new Set(own.map((c) => moduleOf(c.id)));
  const sharers = new Map<string, Set<string>>();
  const named = new Map<string, Set<string>>();
  for (const impl of loadImplementationSpecs()) {
    const componentId = componentOfContract.get(impl.contract);
    if (!componentId) continue;
    for (const file of implementationSourceFiles(impl)) {
      const key = file.replace(/\\/g, '/');
      const ids = named.get(key) ?? new Set<string>();
      ids.add(componentId);
      named.set(key, ids);
    }
  }
  for (const [file, ids] of named) {
    if (![...ids].some((id) => ownIds.has(id))) continue;
    const others = [...ids].filter((id) => !ownModules.has(moduleOf(id))).sort();
    if (others.length > 0) sharers.set(file, new Set(others));
  }
  if (sharers.size === 0) return null;
  const lines = [...sharers].sort(([a], [b]) => a.localeCompare(b))
    .map(([file, others]) => `- \`${file}\`, shared with ${[...others].map((id) => `\`${id}\``).join(', ')}`);
  return `## Shared source files\n\n${lines.join('\n')}\n\nSharing a file is a decision the design took. Keep each component's functions apart; a call from one to the other is the narrated step it is (\`UNDECLARED_COLOCATED_CALL\` otherwise), and the smaller one holds no state of its own. When a component outgrows a shared file (\`COLOCATION_OUTGROWN\`), report it: moving it to its own file is the design's call, never done in passing.`;
}

/** Whether any implementation of the record's components names a code file at all. */
function namesAnyCode(record: AgentRecord): boolean {
  const ids = new Set(scopeComponents(record).map((c) => c.id));
  const contracts = new Set(loadInterfaceSpecs().filter((i) => ids.has(i.component)).map((i) => i.id));
  return loadImplementationSpecs().some((impl) => contracts.has(impl.contract) && codeLocationsOf(impl).length > 0);
}

/** The components a record implements: its one component for an implementer, its subsystem's local components for an owner. */
function scopeComponents(record: AgentRecord): ComponentSpec[] {
  const components = loadComponentSpecs().filter((c) => !c.id.includes('::'));
  if (record.template === 'implementer') return components.filter((c) => `${c.id}-implementer` === record.id);
  return components.filter((c) => c.subsystem === record.domainRoot);
}

/**
 * The files a record may touch but does not own, existing or planned: the
 * files its components' specs name that are not in its fence (another
 * component's specs name them too), the system-level types' files for an
 * owner, and — where they exist — the setup files from the project root down
 * to each folder of its own files, the package or crate roots in those
 * folders, and up to MAX_UNNAMED_SIBLINGS source files beside its own that no
 * spec names.
 */
function sharedFilesOf(record: AgentRecord, fence: string[]): string[] {
  const root = getProjectRoot();
  const comps = scopeComponents(record);
  const ids = new Set(comps.map((c) => c.id));
  const interfaces = loadInterfaceSpecs();
  const implementations = loadImplementationSpecs();
  const types = loadTypeSpecs().filter((t) => !t.id.includes('::'));
  const owned = new Set(fence);
  const out: string[] = [];
  const add = (file: string): void => {
    if (!owned.has(file) && !out.includes(file)) out.push(file);
  };
  // The files its specs name that are another's too.
  const claims = componentClaims(loadComponentSpecs().filter((c) => !c.id.includes('::')), interfaces, implementations, types);
  for (const [file, owners] of claims) if ([...owners].some((o) => ids.has(o))) add(file);
  if (isSubsystemOwner(record)) {
    for (const type of types) if (!type.subsystem) for (const file of typeSourceFiles(type)) add(file);
  }
  // The folders its code lives in, and every folder from the root down to them.
  const ownFolders = [...new Set([...fence, ...out].map((f) => path.posix.dirname(f.replace(/\\/g, '/'))))];
  const chain = new Set<string>(['.']);
  for (const folder of ownFolders) {
    const parts = folder === '.' ? [] : folder.split('/');
    for (let i = 1; i <= parts.length; i++) chain.add(parts.slice(0, i).join('/'));
  }
  const join = (dir: string, file: string): string => (dir === '.' ? file : `${dir}/${file}`);
  for (const dir of [...chain].sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b))) {
    for (const file of SHARED_SETUP_FILES) if (ioFiles.exists(path.join(root, dir, file))) add(join(dir, file));
  }
  // The package or crate roots of its folders — existing, or PLANNED where a
  // spec names one (a Portal's mod.rs): a first-wave module beside it needs
  // the one line that declares it there.
  const named = new Set<string>(claims.keys());
  for (const type of types) for (const file of typeSourceFiles(type)) named.add(file);
  for (const dir of ownFolders) {
    for (const file of SHARED_ROOT_FILES) {
      const rootFile = join(dir, file);
      if (named.has(rootFile) || ioFiles.exists(path.join(root, dir, file))) add(rootFile);
    }
  }
  // The unnamed source files beside its own: shared helpers, a composition root.
  let siblings = 0;
  for (const dir of ownFolders) {
    let entries: ioFiles.DirEntry[] = [];
    try {
      entries = ioFiles.listEntries(path.join(root, dir));
    } catch {
      continue; // a planned folder: nothing beside it yet
    }
    for (const entry of entries.filter((e) => e.isFile()).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = join(dir, entry.name);
      if (siblings >= MAX_UNNAMED_SIBLINGS) break;
      if (!SOURCE_EXTENSIONS.has(path.extname(entry.name)) || named.has(file) || owned.has(file) || out.includes(file)) continue;
      if (/\.(test|spec)\.[a-z]+$/.test(entry.name)) continue;
      add(file);
      siblings++;
    }
  }
  return out;
}

/** One other project a record's components reach: its alias, the names used, the pin and what it records of each. */
interface ExternalUse {
  alias: string;
  names: string[];
  /** The pinned snapshot, project-relative. */
  pin: string;
  /** Whether the pin is on disk. */
  pinned: boolean;
  /** The producer Portal's transport and abi per used name, where the pin records them. */
  bindings: Map<string, { transport?: string; abi?: string }>;
  /** A contained member project, read live and never pinned: its id and its L0 spec, project-relative. */
  member?: { id: string; system: string; pathExternal?: { root: string } };
}

/** The components a record implements: those whose implementations name a file it owns, or the one its id names. */
function implementedComponents(record: AgentRecord): ComponentSpec[] {
  const owned = new Set(record.ownedPaths);
  const components = loadComponentSpecs();
  const contractOwner = new Map(loadInterfaceSpecs().map((i) => [i.id, i.component]));
  const ids = new Set<string>();
  for (const impl of loadImplementationSpecs()) {
    if (!implementationSourceFiles(impl).some((file) => owned.has(file))) continue;
    const component = contractOwner.get(impl.contract);
    if (component) ids.add(component);
  }
  if (record.id.endsWith('-implementer')) ids.add(record.id.slice(0, -'-implementer'.length));
  return components.filter((c) => ids.has(c.id));
}

/**
 * Every other project the record's components reach through `alias::name` —
 * a dependsOn or owns, a narrative call or declared call, a contract's
 * `implements` — with what the alias's pinned snapshot records of each name.
 */
function externalsUsedBy(record: AgentRecord): ExternalUse[] {
  const components = implementedComponents(record);
  if (components.length === 0) return [];
  const ids = new Set(components.map((c) => c.id));
  const refs: string[] = [];
  for (const c of components) refs.push(...c.dependsOn, ...(c.owns ?? []));
  const contracts = loadInterfaceSpecs().filter((i) => ids.has(i.component));
  for (const contract of contracts) refs.push(...(contract.implements ?? []));
  // The types its contracts name: a types-only library is reached through them.
  for (const contract of contracts) for (const m of contract.methods) refs.push(...methodTypeRefs(m));
  const contractIds = new Set(contracts.map((i) => i.id));
  for (const impl of loadImplementationSpecs()) {
    if (!contractIds.has(impl.contract)) continue;
    for (const method of impl.methods) {
      for (const step of method.narrative) if (step.targetComponent) refs.push(step.targetComponent);
      for (const call of method.calls ?? []) refs.push(call.slice(0, call.lastIndexOf('.')));
    }
  }
  // A first segment names another project unless it is one of this project's
  // own subsystems (which qualifies a local item); a contained member is named
  // by its alias or its project id (the bound references spell it by its id).
  const root = getProjectRoot();
  const externals = new Set(Object.keys(projectConfigRepository.load()?.externals ?? {}));
  const local = new Set(loadSubsystemSpecs().filter((s) => !s.id.includes('::')).map((s) => s.id));
  const members = graph().nodes.filter((n) => n.parent === '' && n.namespace !== '');
  const memberOf = (segment: string) => members.find((n) => n.mountAlias === segment || n.namespace === segment);
  // A path external (a `../` source) is read live like a member, though it is declared under `externals`.
  const pathExternalOf = (segment: string) => members.find((n) => n.pathExternal !== undefined && n.mountAlias === segment);
  const liveNodeOf = (segment: string) => pathExternalOf(segment) ?? (externals.has(segment) ? undefined : memberOf(segment));
  const byAlias = new Map<string, Set<string>>();
  for (const ref of refs) {
    const cut = ref.indexOf('::');
    if (cut <= 0) continue;
    const segment = ref.slice(0, cut);
    const node = liveNodeOf(segment);
    if (!externals.has(segment) && !node && local.has(segment)) continue;
    const alias = node?.mountAlias ?? segment;
    const names = byAlias.get(alias) ?? new Set<string>();
    names.add(ref.slice(cut + 2));
    byAlias.set(alias, names);
  }
  // Step 15: the bound project's pins, lock-gated — read once, only when an alias is no live project.
  let pins: Map<string, PinnedExternal> | undefined;
  const pinOf = (alias: string): PinnedExternal | undefined => {
    pins ??= new Map(pinnedInputs().map((p) => [p.alias, p]));
    return pins.get(alias);
  };
  const out: ExternalUse[] = [];
  for (const [alias, names] of [...byAlias].sort(([a], [b]) => a.localeCompare(b))) {
    const node = liveNodeOf(alias);
    if (node) {
      // A contained member is read live: its L0 export table is the contract, never a pin.
      const system = path.relative(root, path.join(node.directory, '.wai', 'specs', '.index.yaml')).replace(/\\/g, '/');
      // Spelled by the PUBLIC names of its export table: the loader resolves
      // `geo::distance` to the internal id it names, which the brief maps back.
      const publicName = memberPublicNames(path.join(node.directory, '.wai', 'specs', '.index.yaml'));
      const spelled = [...new Set([...names].map((n) => publicName.get(n) ?? n))].sort();
      out.push({ alias, names: spelled, pin: system, pinned: true, bindings: new Map(), member: { id: node.id ?? node.namespace, system, ...(node.pathExternal ? { pathExternal: { root: path.relative(root, node.directory).replace(/\\/g, '/') || '.' } } : {}) } });
      continue;
    }
    // A pinned snapshot counts only with its lock entry; an alias without one is named as unpinned.
    const pin = `.wai/externals/${alias}.yaml`;
    const held = pinOf(alias);
    const snapshot = held?.entry && !held.problem ? held.snapshot : undefined;
    const bindings = new Map<string, { transport?: string; abi?: string }>();
    for (const entry of snapshot?.interfaces ?? []) {
      if (entry.id && names.has(entry.id)) bindings.set(entry.id, { transport: entry.transport, abi: entry.abi });
    }
    out.push({ alias, names: [...names].sort(), pin, pinned: snapshot !== undefined, bindings });
  }
  return out;
}

/**
 * A member's L0 export table read as internal id → public name: each entry's
 * component or typeDef under the name it is exported `as`. Empty when the
 * table cannot be read — the internal ids are then shown as they are.
 */
function memberPublicNames(systemSpec: string): Map<string, string> {
  const out = new Map<string, string>();
  try {
    const doc = readYamlFile(systemSpec) as { publicInterfaces?: Array<{ component?: string; typeDef?: string; as?: string; name?: string }> } | null;
    for (const entry of doc?.publicInterfaces ?? []) {
      const exported = entry.as ?? entry.name;
      const internal = entry.component ?? entry.typeDef;
      if (internal && exported && !out.has(internal)) out.set(internal, exported);
    }
  } catch { /* unreadable: the ids are shown as they are */ }
  return out;
}

/** The binding modules the implementations of a record's components name, in first-seen order. */
function bindingModulesOf(record: AgentRecord): string[] {
  const ids = new Set(implementedComponents(record).map((c) => c.id));
  const contracts = new Set(loadInterfaceSpecs().filter((i) => ids.has(i.component)).map((i) => i.id));
  return [...new Set(loadImplementationSpecs().filter((impl) => contracts.has(impl.contract)).flatMap((impl) => impl.bindings ?? []))];
}

/** One external as the brief's section lists it. */
function describeExternal(use: ExternalUse): string {
  const names = use.names.map((name) => {
    const binding = use.bindings.get(name);
    const how = [binding?.transport ? `transport ${binding.transport}` : '', binding?.abi ? `abi ${binding.abi}` : ''].filter(Boolean).join(', ');
    return `\`${use.alias}::${name}\`${how ? ` (${how})` : ''}`;
  });
  if (use.member?.pathExternal) {
    return `- **${use.alias}** — uses ${names.join(', ')}; a path external (\`${use.member.id}\`, root \`${use.member.pathExternal.root}\`), read live and never pinned: code against what its L0 export table (\`${use.member.system}\`) exports now`;
  }
  if (use.member) {
    return `- **${use.alias}** — uses ${names.join(', ')}; a member project (\`${use.member.id}\`), read live and never pinned: code against what its L0 export table (\`${use.member.system}\`) exports now`;
  }
  return `- **${use.alias}** — uses ${names.join(', ')}; pinned snapshot \`${use.pin}\`${use.pinned ? '' : ` (not pinned yet — run \`wairon externals pin ${use.alias}\` before coding against it)`}`;
}

/**
 * The failure values of a returns text's failure type E (`result<T, E>`, async
 * or not), read from the project's own types only: an enum's values, or a
 * kinded value-object's discriminator enum's; none for no E, a foreign E, or
 * an own E that is neither.
 */
function ownFailureValues(returns: string | undefined, types: readonly TypeSpec[]): string[] {
  if (!returns) return [];
  let expr = parseTypeExpression(returns, 'returns').expression;
  if (expr?.form === 'async') expr = expr.args[0] ?? null;
  const err = expr?.form === 'result' ? expr.args[1] : undefined;
  if (err?.form !== 'named' || !err.name) return [];
  const last = (ref: string): string => ref.split(/::|\./).filter(Boolean).pop() ?? ref;
  const find = (ref: string): TypeSpec | undefined => types.find((t) => t.id === ref)
    ?? (ref.includes('::') ? undefined : types.find((t) => t.name === last(ref) || t.id === last(ref)));
  const type = find(err.name);
  if (type?.kind === 'enum') return (type.values ?? []).map((v) => v.name);
  const field = type?.discriminator ? type.fields.find((f) => f.name === type.discriminator) : undefined;
  const ref = field ? parseTypeExpression(field.type, 'field').expression : null;
  const enumType = ref?.form === 'named' && ref.name ? find(ref.name) : undefined;
  return enumType?.kind === 'enum' ? (enumType.values ?? []).map((v) => v.name) : [];
}

/** A scheme as a brief names it: its kind, where it reads the credential, its token audience. */
function describeScheme(auth: PortalAuth | undefined): string {
  if (!auth || auth.scheme === 'none') return 'none';
  const where = auth.in && auth.name ? ` (${auth.in} \`${auth.name}\`)` : '';
  const audience = auth.tokenAudience ? `, token audience \`${auth.tokenAudience}\`` : '';
  return `${auth.scheme}${where}${audience}`;
}

/** Whether a guard runs for a verb or capability: it states no verbs, or lists the name. */
function briefGuardRunsFor(guard: PortalGuard, name: string): boolean {
  return guard.verbs === undefined || guard.verbs.length === 0 || guard.verbs.includes(name);
}

/**
 * Step 21 (pipelineBrief): for a record implementing a Portal that declares
 * guards, a failure mapping or a dispatch table whose entries declare scopes,
 * a '## Request pipeline' section: the guards in order, each verb's and
 * capability's security and scopes, and the failure mapping with the failure
 * values no entry maps. Null when no Portal of the record has any of these.
 */
function pipelineBrief(record: AgentRecord): string | null {
  const portals = scopeComponents(record).filter((c) => c.componentType === 'Portal' && c.abstract !== true
    && ((c.guards ?? []).length > 0 || (c.errors ?? []).length > 0 || (c.dispatch ?? []).some((d) => (d.scopes ?? []).length > 0)));
  if (portals.length === 0) return null;
  const interfaces = loadInterfaceSpecs();
  const types = loadTypeSpecs().filter((t) => !t.id.includes('::'));
  const methodsOf = (compId: string): InterfaceSpec['methods'] => interfaces.filter((i) => i.component === compId).flatMap((i) => i.methods);
  const blocks: string[] = [];
  for (const portal of portals) {
    const verbs = methodsOf(portal.id);
    const capabilities = portal.dispatch ?? [];
    const names = [...verbs.map((v) => v.name), ...capabilities.map((d) => d.capability)];
    const security = (name: string): string => {
      const guarded = (portal.guards ?? []).filter((g) => g.auth && briefGuardRunsFor(g, name)).map((g) => describeScheme(g.auth));
      return guarded.length > 0 ? `${guarded.join(' AND ')} (its guards)` : `${describeScheme(portal.auth)} (the Portal's auth)`;
    };
    const scopes = (list: string[] | undefined): string => ((list ?? []).length > 0 ? `; scopes ${list!.map((s) => `\`${s}\``).join(', ')}` : '');
    const lines: string[] = [`Portal \`${portal.id}\`:`, ''];
    (portal.guards ?? []).forEach((g, i) => {
      const runs = g.verbs && g.verbs.length > 0 ? `runs for ${g.verbs.map((v) => `\`${v}\``).join(', ')}` : 'runs for every verb and capability';
      lines.push(`${i + 1}. guard \`${g.component}.${g.method}\` — ${runs}${g.auth ? `; authenticates with ${describeScheme(g.auth)}` : ''}`);
    });
    if ((portal.guards ?? []).length > 0) lines.push('');
    for (const v of verbs) lines.push(`- verb \`${v.name}\`: secured by ${security(v.name)}${scopes(v.scopes)}`);
    for (const d of capabilities) lines.push(`- capability \`${d.capability}\` (dispatched to \`${d.component}.${d.method}\`): secured by ${security(d.capability)}${scopes(d.scopes)}`);
    const mapped = portal.errors ?? [];
    if (mapped.length > 0) {
      lines.push('', 'Failure mapping:', '', ...mapped.map((e) => `- \`${e.code}\` → ${e.status}${e.description ? ` — ${e.description}` : ''}`));
    }
    const codes = new Set(mapped.map((e) => e.code));
    const failureOf = (compId: string, method: string): string[] => {
      return ownFailureValues(methodsOf(compId).find((m) => m.name === method)?.returns, types);
    };
    const unmapped = [
      ...verbs.map((v) => ({ who: `verb \`${v.name}\``, values: failureOf(portal.id, v.name) })),
      ...capabilities.map((d) => ({ who: `capability \`${d.capability}\``, values: failureOf(d.component, d.method) })),
      ...(portal.guards ?? []).filter((g) => names.some((n) => briefGuardRunsFor(g, n))).map((g) => ({ who: `guard \`${g.component}.${g.method}\``, values: failureOf(g.component, g.method) })),
    ].map((c) => ({ ...c, values: c.values.filter((v) => !codes.has(v)) })).filter((c) => c.values.length > 0);
    if (unmapped.length > 0) {
      lines.push('', `Unmapped failure values (each answers the ${portal.transport ?? 'transport'}'s default failure):`, '',
        ...unmapped.map((c) => `- ${c.who}: ${c.values.map((v) => `\`${v}\``).join(', ')}`));
    }
    blocks.push(...lines, '');
  }
  return [
    '## Request pipeline',
    '',
    ...blocks,
    'The guards run before dispatch, in the listed order, and are registered in the Portal\'s router: the router file imports each guard\'s source file (by any name: the method, its class, a default), or the guard is written in the router file itself (naming the guard method there counts as registering it). The check is an advisory notice (GUARD_UNREALIZED), never a warning — where the router does not import a guard\'s file, and unjudged where the router\'s language\'s imports do not name files (C#, Java, Go), where the router file\'s imports were not recorded (TypeScript or JavaScript read without the compiler, at pattern grade), or where no router is declared or its file is missing or unreadable; declaring a router the analysis reads (`router`, code linkage, no re-lock) lets it judge. A verb\'s narrative never calls its own guards: the pipeline runs them. A capability\'s scopes are checked like a verb\'s, before it is dispatched. A failure value answers with the status its mapping names, and an unmapped one with the transport\'s default failure.',
  ].join('\n');
}
