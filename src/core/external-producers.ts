import { files, gitHistory } from '../io/index.js';
import * as path from 'path';
import { parseYaml } from '../utils/yaml.js';
import { getHostedLookup, getHostedRecordListing, getProjectRoot, getRequestParentReach, runWithProjectRoot, stagesPlaced, userCacheDir } from '../utils/fs.js';
import { bindDeclaredExternal, declaredExternals, declaredMembers, effectiveProjectId, type DeclaredMember, FULL_COMMIT_RE, stageLadder, type DeclaredExternal, type ExportUsage, type ExternalBinding, type ExternalConsumer, type ExternalDeclaration, type ProjectConfig, type ProjectFamily, type ProjectNode, type ResolvedExternal } from '../models/index.js';
import type { ProducerStageVersion, StagedSource } from '../models/stages.js';
import { projectConfigRepository } from '../config/project-config.js';
import { parseLockRecord } from '../models/lock.js';
// stage_store: a git-less path producer's record for a stage, read with its root bound.
import { stageStore } from './stage-store.js';
// core_orchestrator.resolveChainingParent (the reach-gated detection) and the
// spec repository's graph, export usage and pinned usage, all on the one core module.
import { exportUsage, graph, listProjectRoots, pinnedUsage, resolveChainingParent } from './specs.js';
// git_source_adapter (stage 8): a git producer's ref resolved and its commit materialized in the fetch cache.
import * as gitSource from './adapters/git-source.js';

// ---------------------------------------------------------------------------
// external_producers — the producers of the bound project's declared externals.
//
// A family producer (parent, sibling, member) is visible only from the
// family's top root, so the workflow climbs the mount chain hop by hop through
// the core workflow's reach-gated chaining detection — the caller must gate on
// reach itself, and a hop that is out of reach ends the climb — binds the
// highest reachable root read-only, reads the project graph there, finds the
// bound project's node by its directory, and answers its externals, each bound
// to its producer, with the consumer's references into each family producer
// mapped onto that producer's public names. Every binding is scoped with
// runWithProjectRoot, so the caller's binding is restored on every path. It
// holds no state: the graph belongs to the spec repository.
//
// A source.hosted external (stage 7) names a producer by its hosted record id,
// in another isolated root no path reaches: it is resolved through the
// request binding's hosted record lookup, which answers only a record the
// request may read. Outside a hosted server there is no lookup, and the
// external is unavailable — never a pass: the consumer's own gate still judges
// it against its pin.
// ---------------------------------------------------------------------------

/** The reason a source.hosted external cannot be read outside a hosted server. */
export function hostedOnlyProducer(id: string): string {
  return `hosted-only producer \`${id}\`: available only through the hosted server`;
}

/** Step 10: a source.hosted external bound to the root the hosting server's record lookup answers, or unresolved. */
function resolveHosted(external: ResolvedExternal): ResolvedExternal {
  if (external.sourceKind !== 'hosted' || external.hosted === undefined) return external;
  const lookup = getHostedLookup();
  const unresolved = (problem: string): ResolvedExternal => ({ ...external, sourceKind: 'unresolved', problem });
  if (!lookup) return unresolved(hostedOnlyProducer(external.hosted));
  const root = lookup(external.hosted);
  return root === null
    ? unresolved(`the hosted producer \`${external.hosted}\` is unknown or outside this request's reach`)
    : { ...external, directory: path.resolve(root) };
}

/** A directory as a comparable key: resolved, and case-folded where the filesystem folds case. */
function dirKey(dir: string): string {
  const resolved = path.resolve(dir);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** Climb to the highest root in reach; whether the family could be read whole. */
function climb(bound: string): { top: string; whole: boolean } {
  let top = bound;
  // Steps 2-4: one hop at a time, through the reach-gated detection.
  for (;;) {
    const parent = runWithProjectRoot(top, () => resolveChainingParent());
    if (!parent) break;
    top = path.resolve(parent.parentRoot);
  }
  // A request narrowed to its own root reads nothing above it: the family
  // above the bound root could not be looked at. Neither could it when the
  // caller narrowed the ceiling itself (a family run without --family) and the
  // climb stopped at that ceiling.
  const reach = getRequestParentReach();
  const stoppedAtNarrowedCeiling = !!reach?.narrowed && reach.topRoot !== undefined && dirKey(top) === dirKey(reach.topRoot);
  return { top, whole: !(reach && !reach.parentReach) && !stoppedAtNarrowedCeiling };
}

/** The consumer's node: the one whose directory is the bound root. */
function consumerNode(family: ProjectFamily, bound: string): ProjectNode | undefined {
  return family.nodes.find((n) => dirKey(n.directory) === dirKey(bound));
}

/** Where a git producer lives, as the consumer declares it: its URL, the ref an external follows, its commit and its root inside the repository. */
interface GitDeclaration {
  url: string;
  ref?: string;
  commit?: string;
  dir?: string;
}

/** A git producer's declaration in the consumer's configuration, as an external or as a referenced member. */
function gitDeclarationOf(config: ProjectConfig | null, external: ResolvedExternal): GitDeclaration | null {
  if (!config) return null;
  if (external.role === 'member') {
    const member = declaredMembers(config).find((m) => m.alias === external.alias);
    return member?.source.git ? { url: member.source.git, commit: member.source.commit, ref: member.source.ref, dir: member.source.dir } : null;
  }
  const declared = declaredExternals(config).find((e) => e.alias === external.alias);
  return declared?.sourceGit ? { url: declared.sourceGit, ref: declared.sourceRef, dir: declared.sourceDir } : null;
}

/**
 * Steps 13-14: a git producer bound to the cache directory of one commit — an
 * external's ref head resolved now (the live producer a status compares the
 * pin against), a referenced member's declared commit (the family is made of
 * the pinned revision). A remote that cannot be reached, or a commit that
 * cannot be fetched, leaves the binding without a directory and with the
 * problem: unavailable, never a pass.
 */
function resolveGit(external: ResolvedExternal, config: ProjectConfig | null, offline: boolean): ResolvedExternal {
  if (external.sourceKind !== 'git') return external;
  const declared = gitDeclarationOf(config, external);
  if (!declared) return { ...external, problem: 'git producer unavailable: its declaration names no repository' };
  // Steps 13-15: offline, an external's live producer is not read — bound
  // without a directory, never a pass; `externals status` fetches it. A
  // referenced member keeps its pinned commit, which the cache may already hold.
  if (offline && external.role !== 'member') {
    const { directory: _none, ...rest } = external;
    return { ...rest, problem: NOT_COMPARED_OFFLINE };
  }
  try {
    // Step 16: an external follows its ref — a ref that is a full commit
    // (`<url>#<commit>`) fixes it, with no remote to ask; a member keeps its
    // declared commit.
    const fixed = declared.ref !== undefined && FULL_COMMIT_RE.test(declared.ref) ? declared.ref : undefined;
    const commit = external.role === 'member' && declared.commit ? declared.commit : fixed ?? gitSource.resolve(declared.url, declared.ref);
    // Step 14: that commit materialized (served from the cache offline when it is there).
    const directory = gitSource.fetch(declared.url, commit, declared.dir);
    return { ...external, directory: path.resolve(directory), commit, problem: undefined };
  } catch (e) {
    const { directory: _gone, ...rest } = external;
    return { ...rest, problem: `git producer unavailable: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/** Why an offline read leaves a git external uncompared, naming the command that compares it. */
export const NOT_COMPARED_OFFLINE = 'not compared offline — `wairon externals status` fetches it';

/** The consumer's configuration, as the scan the graph came from read it. */
function consumerConfig(bound: string): ProjectConfig | null {
  return listProjectRoots().find((r) => dirKey(r.directory) === dirKey(bound))?.config ?? null;
}

/**
 * iexternal_producers.resolveDeclared — every declared external of the bound
 * project, and every referenced project member it declares (stage 8), bound to
 * its producer, each with the project's usage of it by public name. A staged
 * external is bound at the version its stage holds, as `versions` hands it in,
 * and is never read live. Offline, nothing touches the network: a git external
 * is bound unreachable with the reason that `wairon externals status` fetches it.
 */
export function resolveDeclared(offline?: boolean, versions?: ProducerStageVersion[]): ExternalBinding[] {
  // Step 1: the consumer is the bound root.
  const bound = path.resolve(getProjectRoot());
  // Steps 2-4: climb to the highest root in reach.
  const { top, whole } = climb(bound);
  // Steps 5-17: read the graph at the highest root reached; the bound root's
  // own graph when the consumer is not in it (a mount that could not load).
  const answer = (root: string): ExternalBinding[] | null => runWithProjectRoot(root, () => {
    // Step 5.
    const family = graph();
    // Step 6.
    const node = consumerNode(family, bound);
    if (!node) return null;
    const config = consumerConfig(bound);
    // Step 7: each external, then each referenced project member.
    return node.externals.map((declared) => bindProducer(node, declared, config, whole, offline === true, versions ?? []));
  });
  // Step 25: the caller's binding is restored; the bindings in declaration order.
  return answer(top) ?? answer(bound) ?? [];
}

/** Steps 8-24 for one producer: the usage, and — outside the family or staged — where its table is. */
function bindProducer(node: ProjectNode, declared: ResolvedExternal, config: ProjectConfig | null, whole: boolean, offline: boolean, versions: ProducerStageVersion[]): ExternalBinding {
  // Steps 8-10: a family producer read live (one naming no stage), its usage mapped onto its live table.
  if (declared.sourceKind === 'family' && declared.producer !== undefined && declared.stage === undefined) {
    return { external: declared, usage: exportUsage(node.namespace, declared.producer), reachable: whole };
  }
  if (declared.sourceKind === 'unresolved') return { external: declared, reachable: whole };
  // Step 11: any other producer, its usage counted by the public name it spells. A
  // staged producer is a pinned kind: the scan binds its references outside,
  // through its alias, as it binds a git external's, so they are counted the same way.
  const usage = pinnedUsage(node.namespace, declared.alias);
  // Steps 12-14: a staged producer, bound at the version its stage holds — never read live.
  if (declared.stage !== undefined) return { external: bindStaged(declared, versions), usage, reachable: whole };
  // Steps 15-23: git through the fetch cache; hosted through the record lookup.
  const external = declared.sourceKind === 'git' ? resolveGit(declared, config, offline) : headAcross(node.directory, resolveHosted(declared));
  // Step 24.
  return { external, usage, reachable: whole };
}

/** The reason a staged external is bound with no version: nothing resolved its stage here. */
function stageNotResolved(alias: string): string {
  return `its stage version is not resolved here: \`wairon externals pin ${alias}\` resolves it`;
}

/**
 * iexternal_producers.bindStaged — one staged external bound at the version
 * its stage holds, as `versions` hands it in: with git, its version commit
 * materialized from the repository the version names, under its dir, as the
 * producer's root; without git, or from a hosted stage store, no directory and
 * the version carried (the pin
 * and the live comparison read its snapshot from `versions`). With no version
 * for its alias, or one answering a problem, no directory and that problem —
 * unavailable, never a pass, and never read live in its place.
 */
export function bindStaged(external: ResolvedExternal, versions: ProducerStageVersion[]): ResolvedExternal {
  const version = versions.find((v) => v.alias === external.alias);
  const { directory: _live, commit: _head, ...rest } = external;
  // Step 1: a version commit to materialize?
  if (version && version.problem === undefined && version.commit !== undefined && version.repository !== undefined) {
    try {
      // Step 2: the version commit from the repository the version names, under its dir.
      const directory = gitSource.fetch(version.repository, version.commit, version.dir ? version.dir : undefined);
      // Step 3.
      return { ...rest, directory: path.resolve(directory), commit: version.commit, stage: version.stage, stageVersion: version, problem: undefined };
    } catch (e) {
      return { ...rest, stage: version.stage, stageVersion: version, problem: `its stage version ${version.commit.slice(0, 12)} cannot be read: ${e instanceof Error ? e.message : String(e)}` };
    }
  }
  // Step 4: without git, the version carried; else its problem, or that nothing resolved it.
  if (version && version.problem === undefined && version.surface !== undefined) return { ...rest, stage: version.stage, stageVersion: version, problem: undefined };
  return { ...rest, ...(version ? { stageVersion: version } : {}), problem: version?.problem ?? stageNotResolved(external.alias) };
}

/** A directory as git roots compare: resolved, and case-folded where the filesystem folds case. */
const repoKey = (dir: string): string => (process.platform === 'win32' ? path.resolve(dir).toLowerCase() : path.resolve(dir));

/**
 * Step 17: a `../` sibling or path producer records the head of the work tree
 * holding it only when that is another git repository than the consumer's —
 * a same-repository producer records no commit (a monorepo re-pin never
 * churns the lock) and runs no git process.
 */
function headAcross(consumerDir: string, external: ResolvedExternal): ResolvedExternal {
  if (external.directory === undefined || external.sourceKind === 'git') return external;
  const theirs = gitSource.repositoryRoot(external.directory);
  const ours = gitSource.repositoryRoot(consumerDir);
  if (theirs === null || (ours !== null && repoKey(ours) === repoKey(theirs))) {
    const { commit: _same, ...rest } = external;
    return rest;
  }
  if (external.commit !== undefined) return external;
  const head = gitSource.head(external.directory);
  return head ? { ...external, commit: head } : external;
}

/**
 * iexternal_producers.resolveCandidate — one external declaration the bound
 * project does NOT hold yet, bound to its producer exactly as the written one
 * will be: the graph read at the highest root in reach, the declaration read
 * through the configuration's own reading and bound with
 * project_family.bindExternal, then git through the fetch cache and hosted
 * through the record lookup. No usage: nothing references the alias yet.
 * Read-only; the caller's binding is restored.
 */
export function resolveCandidate(alias: string, declaration: ExternalDeclaration): ExternalBinding {
  // Step 1: the would-be consumer is the bound root.
  const bound = path.resolve(getProjectRoot());
  // Step 2: climb to the highest root in reach.
  const { top, whole } = climb(bound);
  const config = consumerConfig(bound);
  // Steps 3-8: the graph there, the declaration bound over its nodes.
  const answer = (root: string): ExternalBinding | null => runWithProjectRoot(root, () => {
    const family = graph();
    const node = consumerNode(family, bound);
    if (!node) return null;
    const [declared] = declaredExternals({ externals: { [alias]: declaration }, ...(config?.members ? { members: config.members } : {}) });
    const candidate = bindDeclaredExternal(declared, node, family.nodes);
    // Git through the fetch cache (the candidate's declaration, not the configuration's), hosted through the lookup.
    const external = candidate.sourceKind === 'git'
      ? resolveGit(candidate, { externals: { [alias]: declaration } } as ProjectConfig, false)
      : headAcross(node.directory, resolveHosted(candidate));
    return { external, reachable: whole };
  });
  // Step 9: the caller's binding is restored.
  return answer(top) ?? answer(bound) ?? {
    external: { alias, project: declaration.project ?? alias, sourceKind: 'unresolved', audience: 'instance', role: 'external', problem: 'the bound project is not in the family graph its root reads' },
    reachable: whole,
  };
}

/**
 * iexternal_producers.listConsumers — the family projects that consume the
 * bound project, from its own root: the graph read at the highest root the
 * reach-gated climb reaches, and for every other project in it that declares
 * the bound project — as an external bound to it, or as a member — its id,
 * key, root, alias, section and the public names its specs use. Read-only and
 * within reach: a consumer outside the family read is never listed, except in
 * the searched folders (locally) or, on a hosted request, the records the
 * hosting server bound to it (a hosted promotion's impact).
 */
export function listConsumers(search?: string[]): ExternalConsumer[] {
  // Step 1: the producer is the bound root.
  const bound = path.resolve(getProjectRoot());
  // Step 2: climb to the highest root in reach.
  const { top } = climb(bound);
  // Steps 3-8: the graph there, each project that declares the producer.
  const family = familyConsumers(bound, top);
  const seen = new Set([bound, top, ...family.map((c) => c.directory)].map(dirKey));
  // Steps 9-13: a project composing it as a member from a path no climb follows (a `../` sibling).
  const parents = composingParents(bound, top, seen);
  for (const c of parents) seen.add(dirKey(c.directory));
  // Steps 14-20: each searched root (folders, or the hosting server's listed records) that declares it.
  const found = searchedConsumers(bound, search ?? [], seen).filter((c) => !seen.has(dirKey(c.directory)));
  return [...family, ...parents, ...found];
}

/** Whether a project configuration declares the bound root as a member by a path source (a `../` sibling, or a contained path). */
function composesByPath(config: Pick<ProjectConfig, 'members' | 'externals'>, root: string, bound: string): boolean {
  return declaredMembers(config).some((m) => !m.problem && m.source.path !== undefined && m.source.path.trim() !== ''
    && dirKey(path.resolve(root, m.source.path)) === dirKey(bound));
}

/**
 * Steps 9-13 of listConsumers: the projects that compose the bound one as a
 * MEMBER from a path the climb never follows — a parent declaring it as a
 * `../` sibling — found in the folders enclosing the bound root and the top
 * root reached, each with every project of its graph that declares the
 * producer. Never on a hosted request, nor when the reach stops at the bound root.
 */
function composingParents(bound: string, top: string, seen: ReadonlySet<string>): ExternalConsumer[] {
  if (getHostedLookup() !== null) return [];
  const reach = getRequestParentReach();
  if (reach && !reach.parentReach) return [];
  const folders = [...new Set([path.dirname(top), path.dirname(bound)].map((d) => path.resolve(d)))];
  const out: ExternalConsumer[] = [];
  for (const root of [...new Set(folders.flatMap(enclosedRoots).map((r) => path.resolve(r)))]) {
    if (seen.has(dirKey(root)) || out.some((c) => dirKey(c.directory) === dirKey(root))) continue;
    // Read cheaply: only a configuration that declares members is parsed.
    const config = membersConfigAt(root);
    if (!config || !composesByPath(config, root, bound)) continue;
    out.push(...familyConsumers(bound, root).filter((c) => !seen.has(dirKey(c.directory))));
  }
  return out;
}

/** The most folders an enclosing folder may hold to be read without a search: a checkout folder, never a temp or home directory. */
const ENCLOSING_FOLDER_LIMIT = 256;

/** The project roots directly under an enclosing folder — none when it holds more folders than a checkout folder would. */
function enclosedRoots(folder: string): string[] {
  let entries: files.DirEntry[];
  try {
    entries = files.listEntries(folder).filter((d) => d.isDirectory() && !d.name.startsWith('.') && d.name !== 'node_modules');
  } catch {
    return [];
  }
  if (entries.length > ENCLOSING_FOLDER_LIMIT) return [];
  return entries.map((d) => path.join(folder, d.name)).filter((dir) => files.exists(path.join(dir, '.wai', 'project.yaml')));
}

/** A root's configuration when it declares members — read straight from its file, never a scan; null otherwise. */
function membersConfigAt(root: string): Pick<ProjectConfig, 'members' | 'externals'> | null {
  try {
    const text = files.readText(path.join(root, '.wai', 'project.yaml'));
    if (!/^members\s*:/m.test(text)) return null;
    const parsed = parseYaml(text) as Pick<ProjectConfig, 'members' | 'externals'> | null;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/** Steps 3-10 of listConsumers: the family read at the top root in reach. */
function familyConsumers(bound: string, top: string): ExternalConsumer[] {
  return runWithProjectRoot(top, () => {
    const family = graph();
    const producer = consumerNode(family, bound);
    if (!producer) return [];
    const consumers: ExternalConsumer[] = [];
    for (const node of family.nodes) {
      if (node === producer) continue;
      const external = node.externals.find((e) => e.sourceKind === 'family' && e.producer === producer.namespace);
      const memberAlias = [...node.aliases.entries()].find(([alias, key]) => key === producer.namespace && !node.externals.some((e) => e.alias === alias))?.[0];
      const alias = external?.alias ?? memberAlias;
      if (alias === undefined) continue;
      const usage = exportUsage(node.namespace, producer.namespace);
      consumers.push({
        project: node.id ?? node.namespace,
        key: node.namespace,
        directory: node.directory,
        alias,
        section: external ? 'externals' : 'members',
        names: usage.used.map((u) => u.publicName).sort(),
        ...usesOf(usage),
        ...brokenNames(usage),
        // An external carries the stage it pins and the audience it reads at; a member neither.
        ...(external?.stage !== undefined ? { stage: external.stage } : {}),
        ...(external ? { audience: external.audience } : {}),
      });
    }
    return consumers.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  });
}

/**
 * The names a consumer still writes that bind to no public name of the
 * producer — the ones a breaking change just broke — so "who breaks" never
 * drops them. Absent when there are none.
 */
function brokenNames(usage: { unexported: { authored: string }[] }): { broken?: string[] } {
  const names = [...new Set(usage.unexported.map((r) => r.authored.split('::').pop() ?? r.authored))].sort();
  return names.length ? { broken: names } : {};
}

/** What a consumer uses, method-granular (each public name with the members its references reach); absent when nothing. */
function usesOf(usage: { used: ExternalConsumer['uses'] & object }): { uses?: NonNullable<ExternalConsumer['uses']> } {
  return usage.used.length ? { uses: usage.used.map((u) => ({ publicName: u.publicName, kind: u.kind, members: [...u.members].sort(), ...(u.specs ? { specs: [...u.specs].sort() } : {}), ...(u.implementedMembers ? { implementedMembers: [...u.implementedMembers].sort() } : {}) })) } : {};
}

/** The project roots a searched folder holds: itself when it is one, else each folder directly under it that is. */
function projectRootsUnder(folder: string): string[] {
  const isRoot = (dir: string): boolean => files.exists(path.join(dir, '.wai', 'project.yaml'));
  const at = path.resolve(folder);
  if (!files.exists(at)) return [];
  if (isRoot(at)) return [at];
  return files.listEntries(at)
    .filter((d) => d.isDirectory() && !d.name.startsWith('.') && d.name !== 'node_modules')
    .map((d) => path.join(at, d.name))
    .filter(isRoot);
}

/**
 * Steps 14-17 of listConsumers: the roots to read for consumers outside the
 * family — locally, the project roots in (or directly under) each searched
 * folder; on a hosted request, the root of each record the hosting server
 * listed, read as a project root and never walked — with the bound project's
 * own record id there (what a hosted source names). Null when nothing is to
 * be searched. A hosted request may not search folders on the server's disk.
 */
function searchedRoots(bound: string, search: string[]): { roots: string[]; ownRecord?: string } | null {
  const listing = getHostedRecordListing();
  // Step 14: folders given, or the hosting server's record listing bound.
  if (search.length === 0 && listing === null) return null;
  // Steps 15-16: a hosted request reads its own project's records, never a folder a caller names.
  if (getHostedLookup() !== null && search.length > 0) throw new Error('searching folders for consumers is a local read: a hosted request reads no folder outside its project');
  // Step 17: the roots, other than the bound one.
  const found = listing !== null && search.length === 0 ? listing.map((r) => r.root) : search.flatMap(projectRootsUnder);
  const roots = [...new Set(found.map((r) => path.resolve(r)))].filter((r) => dirKey(r) !== dirKey(bound));
  const ownRecord = listing?.find((r) => dirKey(r.root) === dirKey(bound))?.id;
  return { roots, ...(ownRecord !== undefined ? { ownRecord } : {}) };
}

/**
 * Steps 14-20 of listConsumers: every searched root (searchedRoots) that
 * declares the bound project as an external — by a path source that resolves
 * to the bound root, by a git source whose declared project id is the bound
 * project's, or (on a hosted request) by a hosted source naming the bound
 * project's own record — each with the alias, and the public names its specs
 * spell through that alias. Read-only; each root is bound in turn and the
 * caller's binding restored.
 */
function searchedConsumers(bound: string, search: string[], seen: ReadonlySet<string> = new Set()): ExternalConsumer[] {
  const searched = searchedRoots(bound, search);
  if (searched === null) return [];
  const { roots, ownRecord } = searched;
  const producerId = runWithProjectRoot(bound, () => {
    const config = consumerConfig(bound);
    return config ? effectiveProjectId(config) : null;
  });
  const out: ExternalConsumer[] = [];
  for (const root of roots) {
    if (seen.has(dirKey(root))) continue;
    // A root that composes the producer as a member from a path: every project of its graph that declares it.
    const members = membersConfigAt(root);
    const composing = members !== null && composesByPath(members, root, bound);
    if (composing) {
      out.push(...searchedFamilyConsumers(bound, root).filter((c) => !seen.has(dirKey(c.directory))).map((c) => ({ ...c, found: 'search' as const })));
      continue;
    }
    const answer = runWithProjectRoot(root, (): ExternalConsumer | null => {
      let config: ProjectConfig | null;
      try {
        config = consumerConfig(root);
      } catch {
        return null;
      }
      if (!config) return null;
      const declared = declaredExternals(config).find((e) => !e.problem && (
        (e.sourcePath !== undefined && dirKey(path.resolve(root, e.sourcePath)) === dirKey(bound))
        || (e.sourceGit !== undefined && producerId !== null && e.project === producerId)
        || (e.sourceHosted !== undefined && ownRecord !== undefined && e.sourceHosted === ownRecord)));
      if (!declared) return null;
      // Step 19: that root's graph; a broken tree is skipped, unnamed, and the search goes on.
      const read = readableGraph();
      if (read === null) return null;
      const node = consumerNode(read, root);
      // Step 20: a path producer naming no stage is a node of that root's scan, read live: its usage is
      // counted against its live table. Any other, a staged producer included (bound outside, through
      // its alias), by the public names its specs spell through the alias.
      const producerBinding = node?.externals.find((e) => e.alias === declared.alias);
      const usage = !node ? null
        : producerBinding?.sourceKind === 'family' && producerBinding.producer !== undefined && producerBinding.stage === undefined ? exportUsage(node.namespace, producerBinding.producer)
          : pinnedUsage(node.namespace, declared.alias);
      return {
        project: effectiveProjectId(config) ?? path.basename(root),
        key: node?.namespace ?? '',
        directory: root,
        alias: declared.alias,
        section: 'externals',
        names: (usage?.used ?? []).map((u) => u.publicName).sort(),
        ...(usage ? usesOf(usage) : {}),
        found: 'search',
        ...(declared.stage !== undefined ? { stage: declared.stage } : {}),
        audience: producerBinding?.audience ?? 'instance',
      };
    });
    if (answer) out.push(answer);
  }
  return out.sort((a, b) => (a.directory < b.directory ? -1 : a.directory > b.directory ? 1 : 0));
}

/**
 * listConsumers step 19: the bound root's project graph, or null when it
 * cannot be read (a broken tree) — that root is skipped, its path never named,
 * so one project's broken tree never stops another project's impact.
 */
function readableGraph(): ProjectFamily | null {
  try {
    return graph();
  } catch {
    return null;
  }
}

/** listConsumers step 19 for a searched root composing the producer: its family's consumers, none when its graph cannot be read. */
function searchedFamilyConsumers(bound: string, root: string): ExternalConsumer[] {
  try {
    return familyConsumers(bound, root);
  } catch {
    return [];
  }
}

/**
 * iexternal_producers.stagedSources — where each staged external of the bound
 * project keeps its stages, for the stage gate to judge which version the stage
 * holds: a git source's full-history mirror in the cache (fetched unless
 * offline), a path producer's own repository when it is in one and the binding
 * carries no stage placement, else its ladder and its stage store's record for
 * the stage. A hosted source is read on a hosting server only: its producer's
 * root through the request binding's hosted record lookup, then its stage
 * store, which the hosting server's stage placement places by that root. A declaration with a problem, a hosted source outside a hosted
 * server, or a hosted record unknown or outside the request's reach answers
 * that problem; externals with no stage are left out. The caller's binding is
 * restored before it answers.
 */
export function stagedSources(offline?: boolean): StagedSource[] {
  // Step 1: the consumer is the bound root.
  const bound = path.resolve(getProjectRoot());
  // Step 2: the graph at the bound root — the consumer's node and its configuration.
  const read = runWithProjectRoot(bound, () => {
    const node = consumerNode(graph(), bound);
    return { node, config: consumerConfig(bound) };
  });
  if (!read.config) return [];
  const out: StagedSource[] = [];
  // Steps 3-14: each staged external, in declaration order; its source recorded.
  for (const declared of declaredExternals(read.config)) {
    if (declared.stage === undefined) continue;
    out.push(stagedSourceOf(declared, read.node?.externals.find((e) => e.alias === declared.alias), offline === true));
  }
  // Steps 15-16: the caller's binding is restored (runWithProjectRoot); the sources in declaration order.
  return out;
}

/** Steps 4-14 for one staged external: where its producer keeps its stages. */
function stagedSourceOf(declared: DeclaredExternal, bound: ResolvedExternal | undefined, offline: boolean): StagedSource {
  const head = { alias: declared.alias, stage: declared.stage! };
  // Steps 4-6: a git source is its mirror in the cache.
  if (declared.problem === undefined && declared.sourceGit !== undefined) return gitStagedSource(head, declared.sourceGit, declared.sourceDir, offline);
  // Steps 7-8: the producer's root, or the problem why there is none.
  const root = producerRootOf(declared, bound);
  if ('problem' in root) return { ...head, problem: root.problem };
  // Steps 9-13: its ladder, then its stage branches or its stage store.
  return producerStagedSource(head, root);
}

/** A staged producer's root as stagedSources reads it. */
type ProducerRoot = { directory: string } | { problem: string };

/**
 * stagedSources step 7: the producer's root — a path source's (a `../`
 * sibling, or a family producer named by path) as the graph bound it; a hosted
 * source's through the request binding's hosted record lookup. A declaration
 * with a problem, a hosted source outside a hosted server, or a record unknown
 * or outside the request's reach carries that problem.
 */
function producerRootOf(declared: DeclaredExternal, bound: ResolvedExternal | undefined): ProducerRoot {
  if (declared.problem !== undefined) return { problem: declared.problem };
  if (declared.sourceHosted !== undefined) {
    const lookup = getHostedLookup();
    if (lookup === null) return { problem: hostedOnlyProducer(declared.sourceHosted) };
    const root = lookup(declared.sourceHosted);
    if (root === null) return { problem: `the hosted producer \`${declared.sourceHosted}\` is unknown or outside this request's reach` };
    return { directory: path.resolve(root) };
  }
  if (bound?.directory !== undefined && (bound.sourceKind === 'path' || bound.sourceKind === 'family')) return { directory: bound.directory };
  return { problem: bound?.problem ?? 'its producer does not resolve' };
}

/** Steps 5-6: a git source's full-history mirror in the cache; offline, the one it holds. */
function gitStagedSource(head: { alias: string; stage: string }, url: string, dir: string | undefined, offline: boolean): StagedSource {
  try {
    const repository = gitSource.mirror(url, !offline);
    if (repository === null) return { ...head, problem: NOT_COMPARED_OFFLINE };
    return { ...head, repository, mirror: true, dir: dir ?? '' };
  } catch (e) {
    return { ...head, problem: `git producer unavailable: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/**
 * Steps 9-13: a producer with a root — its ladder; then its own repository
 * when its stages are branches (a local request, a path producer in a git
 * repository, with no stage placement), else its stage store's record for the
 * stage, read with its root bound read-only (under a hosting server's stage
 * placement its own record's stage folder follows the root).
 */
function producerStagedSource(head: { alias: string; stage: string }, root: { directory: string }): StagedSource {
  const { directory } = root;
  // Step 9: the producer's ladder.
  const config = producerConfig(directory);
  if (!config) return { ...head, problem: `the producer ${stagesPlaced() ? `"${head.alias}"` : `at ${directory}`} holds no readable .wai/project.yaml` };
  const ladder = stageLadder(config);
  // Step 10: the git repository holding the producer's root, if any (no git process).
  const repository = gitSource.repositoryRoot(directory);
  // Steps 11-12: its stages are branches only with no stage placement, for a producer in git.
  if (repository !== null && !stagesPlaced()) {
    return { ...head, repository, mirror: false, dir: path.relative(repository, directory).split(path.sep).join('/'), ladder };
  }
  // Step 13: its stage store's record for the stage, with its root bound read-only; the consumer's binding restored.
  try {
    const record = runWithProjectRoot(directory, () => stageStore.record(head.stage));
    return { ...head, ladder, ...(record ? { record } : {}) };
  } catch (e) {
    return { ...head, ladder, problem: `the producer's stage store cannot be read: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/**
 * iexternal_producers.memberSource — where a `../`, git or contained project
 * member the bound project declares under the alias keeps its stages,
 * classified relative to its parent (the bound project), for the stage gate
 * to judge: a git source's mirror; a member travelling with its parent's
 * commits (inParentRepository); a `../` member's own repository with its stage
 * branch fetched first (failing closed); or its ladder and stage store record.
 * A member that cannot be read answers the problem naming why. The caller's
 * binding is restored.
 */
export function memberSource(alias: string, stage: string, offline?: boolean): StagedSource {
  const head = { alias, stage };
  const bound = path.resolve(getProjectRoot());
  // Step 1: the bound project's configuration — the member declared under the alias.
  const config = runWithProjectRoot(bound, () => projectConfigRepository.load());
  const member = config ? declaredMembers(config).find((m) => m.alias === alias) : undefined;
  // Steps 2-3: a project member stored contained, beside or in git — else the problem why not.
  const notMember = notAProjectMember(bound, alias, member);
  if (notMember !== null) return { ...head, problem: notMember };
  const declared = member!;
  // Steps 4-6: a git source is its full-history mirror in the cache.
  if (declared.storage === 'git') return gitStagedSource(head, declared.source.git ?? '', declared.source.dir, offline === true);
  const memberDir = path.resolve(bound, declared.source.path ?? declared.path ?? '');
  // Step 9: its node in the graph at the bound root (a folder that is not present is no node) —
  // read once, before step 7 asks whether a cached parent's member is present in its entry.
  const node = runWithProjectRoot(bound, () => graph().nodes.find((n) => n.parent === '' && n.mountAlias === alias));
  // Steps 7-8: a parent read from the fetch cache at its pinned commit.
  const entry = cacheEntryHolding(bound);
  if (entry !== null) {
    if (isInside(entry, memberDir)) {
      if (node !== undefined) return { ...head, inParentRepository: true };
      // Inside the entry but absent: the pinned commit does not hold the folder (step 8's second case).
      return { ...head, problem: `"${alias}" is declared at "${declared.source.path ?? declared.path ?? ''}", but ${parentName(config)}'s pinned commit does not hold that folder (the cache entry of that commit has no ${memberDir}), so it is in no commit its parent releases; declare it by its own git source` };
    }
    return { ...head, problem: `"${alias}" lies outside ${parentName(config)}'s pinned commit (it resolves to ${memberDir}, which the cache entry of that commit does not hold), so it is in no commit its parent releases; declare it by its own git source` };
  }
  // Steps 10-11: its folder not present — the problem naming it.
  if (!node) return { ...head, problem: memberNotPresent(alias, declared) };
  return memberStagedSource(head, declared, bound, node.directory, offline === true);
}

/** Steps 12-25 for a present `../` or contained member: by its repository, its stage branches, or its stage store. */
function memberStagedSource(head: { alias: string; stage: string }, declared: DeclaredMember, bound: string, directory: string, offline: boolean): StagedSource {
  // Step 12: the member's configuration, its root bound read-only, for its ladder.
  const memberConfig = runWithProjectRoot(directory, () => projectConfigRepository.load());
  if (!memberConfig) return { ...head, problem: `the member "${head.alias}" at ${directory} holds no readable .wai/project.yaml` };
  const ladder = stageLadder(memberConfig);
  // Step 13: the git repositories holding the member's root and its parent's.
  const memberRepository = gitSource.repositoryRoot(directory);
  const parentRepository = gitSource.repositoryRoot(bound);
  // Steps 14-15: in its parent's own repository, it travels with its parent's commits.
  if (memberRepository !== null && parentRepository !== null && dirKey(memberRepository) === dirKey(parentRepository)) return { ...head, inParentRepository: true };
  // Steps 16-17: a contained member in a repository of its own (a submodule) is refused.
  if (declared.storage === 'contained' && memberRepository !== null) {
    return { ...head, problem: `"${head.alias}" is declared inside its parent but is a nested repository of its own (a submodule), so its design is not in its parent's commits and does not move with its parent's merge, while its own branches are not what a contained member releases with; declare it by its git source (verified on its own branches through the mirror) or as a \`../\` member, or make it part of its parent's repository` };
  }
  // Steps 18-23: its stages are branches of a repository of its own (a local run, no stage placement).
  if (!stagesPlaced() && memberRepository !== null) return memberBranchSource(head, memberRepository, directory, ladder, offline);
  // Steps 24-25: without git, its stage store's record for the stage, its root bound read-only.
  try {
    const record = runWithProjectRoot(directory, () => stageStore.record(head.stage));
    return { ...head, ladder, ...(record ? { record } : {}) };
  } catch (e) {
    return { ...head, ladder, problem: `the member's stage store cannot be read: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/** Steps 19-23: a `../` member's own repository, its stage branch fetched from origin first, failing closed. */
function memberBranchSource(head: { alias: string; stage: string }, repository: string, directory: string, ladder: NonNullable<StagedSource['ladder']>, offline: boolean): StagedSource {
  const answered: StagedSource = { ...head, repository, mirror: false, dir: path.relative(repository, directory).split(path.sep).join('/'), ladder };
  // Step 19: a ladder lacking the stage, or naming no branch for it, is answered unfetched.
  const at = ladder.findIndex((s) => s.name === head.stage);
  const branch = at < 0 ? undefined : ladder[at].branch;
  if (branch === undefined) return answered;
  // Steps 20-22: fetch origin/<branch> unless offline; offline or a failed fetch fails closed.
  if (offline) return { ...head, problem: `could not read ${head.alias}'s stage branch "${branch}": offline, nothing was fetched` };
  // Every stage branch of the ladder is fetched, as the stage check fetches the root's: the held
  // tests read the lower ones (and a hotfix the higher ones), so none is judged on a stale ref.
  // The stage's own branch first, so a remote out of reach is named by it.
  const order = [at, ...ladder.keys()].filter((j, i) => i === 0 || j !== at);
  for (const j of order) {
    const b = ladder[j].branch;
    if (b === undefined) continue;
    let fetched: boolean;
    try {
      fetched = gitHistory.fetchBranch(repository, b);
    } catch (e) {
      return { ...head, problem: `could not read ${head.alias}'s stage branch "${b}": ${e instanceof Error ? e.message : String(e)}` };
    }
    // The stage's own branch and every lower one must be on origin: a branch only local, or a
    // stale origin/<branch> origin has since deleted, is never read in its place (fail closed).
    // A higher branch origin lacks is not cut yet.
    if (fetched || j > at) continue;
    return j === at
      ? { ...head, problem: `origin has no stage branch "${b}" for ${head.alias}: not released — push it first` }
      : { ...head, problem: `origin has no branch "${b}" for ${head.alias} (its lower stage "${ladder[j].name}", which the held tests read): push it first` };
  }
  // Step 23: the repository, its stage branches read as origin/<branch> only, just fetched.
  return { ...answered, fetched: true };
}

/** Step 2: why the alias names no `../`, git or contained project member, or null when it does. */
function notAProjectMember(bound: string, alias: string, member: DeclaredMember | undefined): string | null {
  if (!member) return `no member is declared under the alias "${alias}"`;
  if (member.problem !== undefined) return `the member "${alias}" cannot be read: ${member.problem}`;
  if (member.storage === 'hosted') return `the member "${alias}" is a hosted record, read on its hosting server only`;
  const root = listProjectRoots().find((r) => dirKey(r.directory) === dirKey(bound));
  // A folder the scan could not find is no part it read: it is answered as not present (steps 10-11).
  if (root?.parts.some((p) => p.alias === alias && (p.availability !== 'unavailable' || p.storage === 'git'))) return `the member "${alias}" is a part, which has no stages of its own: it is released with its parent`;
  return null;
}

/** Steps 10-11: a member whose folder is not present, named with where it is declared. */
function memberNotPresent(alias: string, declared: DeclaredMember): string {
  const at = declared.source.path ?? declared.path ?? '';
  return declared.storage === 'path'
    ? `the member "${alias}" declared at "${at}" is not checked out beside its parent: its stages are read from its own folder, which must be present (in CI, checked out beside its parent with its whole history); nothing is assumed of a member that is not read`
    : `the member "${alias}" declared at "${at}" is not in its parent's working tree (a sparse or partial checkout): check out the whole tree; nothing is assumed of a member that is not read`;
}

/**
 * Step 7: the fetch-cache entry (<cache>/git/<repository>/<commit>) holding a
 * directory, or null when it is not read from the cache — decided from where
 * it is read, never from repositoryRoot: a cache entry has no .git.
 */
function cacheEntryHolding(directory: string): string | null {
  const gitCache = path.join(userCacheDir(), 'git');
  if (!isInside(gitCache, directory)) return null;
  const segments = path.relative(gitCache, directory).split(path.sep).filter((s) => s !== '');
  return segments.length >= 2 ? path.join(gitCache, segments[0], segments[1]) : null;
}

/** Whether a path lies at or inside a folder. */
function isInside(folder: string, at: string): boolean {
  const relative = path.relative(dirKey(folder), dirKey(at));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/** The parent's name for a refusal: its id, else "the parent". */
function parentName(config: ProjectConfig | null): string {
  return (config ? effectiveProjectId(config) : null) ?? 'the parent';
}

/** A producer's configuration: as the scan read it, else read from its root. */
function producerConfig(directory: string): ProjectConfig | null {
  const scanned = listProjectRoots().find((r) => dirKey(r.directory) === dirKey(directory))?.config;
  if (scanned) return scanned;
  try {
    return runWithProjectRoot(directory, () => projectConfigRepository.load()) ?? null;
  } catch {
    return null;
  }
}

/**
 * member_revision — one live member of the bound project: where it lives, the
 * bound project's usage of it, and its tree at the approval it is judged against.
 */
export interface MemberRevision {
  alias: string;
  project: string;
  root: string;
  usage: ExportUsage;
  revision?: ApprovedRevision;
}

/**
 * iexternal_producers.memberRevisions — each live member of the bound project
 * (a contained member or a `../` sibling, read where it is stored and never
 * pinned) with its root, the bound project's usage of it, and its tree at its
 * own last committed approval. The bound project's lock records no member, so
 * the member's own `.wai/lock.json` history is the only source. With `asOf`,
 * the member's last approval committed at or before that moment (`surface
 * diff` passes its baseline's commit time). Never on a hosted request. No
 * network.
 */
export function memberRevisions(asOf?: Date): MemberRevision[] {
  // Steps 1-2: a hosted request reads no folder outside its own records.
  if (getHostedLookup() !== null) return [];
  const bound = path.resolve(getProjectRoot());
  // Step 3: the bound project's graph — its direct live members.
  const family = graph();
  const own = consumerNode(family, bound);
  if (!own) return [];
  const out: MemberRevision[] = [];
  // Steps 4-9: each live member.
  for (const node of family.nodes) {
    if (node.parent !== own.namespace || node === own || node.mountAlias === undefined || node.pathExternal !== undefined) continue;
    const alias = node.mountAlias;
    const usage = exportUsage(own.namespace, node.namespace);
    const entry: MemberRevision = { alias, project: node.id ?? node.namespace, root: node.directory, usage };
    const repo = gitSource.repositoryRoot(node.directory);
    if (repo) {
      // Step 7: the member's own last committed approval, as of then when asked.
      const commit = gitSource.lastCommitOf(node.directory, path.join('.wai', 'lock.json'), asOf);
      if (commit) {
        try {
          // Step 8: its tree at that commit, read-only.
          const relative = path.relative(repo, node.directory);
          const directory = gitSource.fetch(repo, commit, relative === '' ? undefined : relative);
          // Step 9.
          const committedAt = gitSource.commitTime(repo, commit) ?? new Date(0);
          // Step 10: the record that commit holds tells an approval from an upgrade in the label.
          const what = recordsAnUpgrade(node.directory, commit) ? 'the upgrade of its own last committed approval' : 'its own last committed approval';
          entry.revision = { directory, commit, committedAt, label: `${what} (${commit.slice(0, 12)})` };
        } catch {
          // A tree that cannot be materialized leaves the revision out, never fails the read.
        }
      }
    }
    out.push(entry);
  }
  // Step 11.
  return out;
}

/** Whether the lock record a commit holds for a project carries `upgraded`; false when it holds no readable record. */
function recordsAnUpgrade(directory: string, commit: string): boolean {
  const text = gitSource.fileAt(directory, commit, '.wai/lock.json');
  if (text === null) return false;
  try {
    return parseLockRecord(text, '.wai/lock.json').upgraded !== undefined;
  } catch {
    return false;
  }
}

/** Where the baseline of a surface comparison was read: the tree at one commit, and how a reader names it. */
export interface ApprovedRevision {
  directory: string;
  commit: string;
  label: string;
  /** The commit's committer time: the moment a sibling member's approval is read as of when this revision is a comparison's baseline. */
  committedAt: Date;
}

/**
 * iexternal_producers.approvedRevision — the bound project's tree as it stood
 * at a revision, materialized read-only in the fetch cache: the given ref
 * (a branch, tag or commit), else the commit that last recorded its approval
 * (the last commit to change .wai/lock.json). Throws naming why when the
 * project is in no git work tree, the ref names no commit, or no approval was
 * ever committed. No network: the repository is the local one.
 */
export function approvedRevision(against?: string): ApprovedRevision {
  // Step 1: the bound root and the work tree holding it.
  const bound = path.resolve(getProjectRoot());
  const repo = gitSource.repositoryRoot(bound);
  if (!repo) throw new Error(`${bound} is in no git work tree, so there is no earlier revision to compare with — pass a saved surface snapshot (\`--against <file>\`) instead`);
  // Step 2: the commit — the ref asked for, else the last approval committed.
  const commit = against !== undefined ? gitSource.commitOf(bound, against) : gitSource.lastCommitOf(bound, path.join('.wai', 'lock.json'));
  if (!commit) {
    throw new Error(against !== undefined
      ? `"${against}" names no commit of the repository at ${repo}`
      : 'no approval of this project was ever committed (.wai/lock.json is in no commit this clone holds) — lock and commit first, fetch the history when this is a shallow clone (`git fetch --unshallow`; `fetch-depth: 0` in CI), or name a revision (`--against <ref>`)');
  }
  // Step 3: the commit's committer time, which a sibling member's approval is read as of.
  const committedAt = gitSource.commitTime(repo, commit) ?? new Date(0);
  // Step 4: that commit's tree of the project, from the fetch cache.
  const relative = path.relative(repo, bound);
  const directory = gitSource.fetch(repo, commit, relative === '' ? undefined : relative);
  // Steps 11-12: without a named revision, an upgrade's commit is labelled as one, never as the approval.
  let label = `${against} (${commit.slice(0, 12)})`;
  if (against === undefined) {
    const what = recordsAnUpgrade(bound, commit) ? 'the upgrade of the last approval' : 'the last approval';
    label = `${what}, committed at ${commit.slice(0, 12)}`;
  }
  return { directory, commit, committedAt, label };
}
