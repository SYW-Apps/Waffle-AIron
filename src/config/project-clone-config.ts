import { ProjectNotInitializedError, WaironError } from '../utils/errors.js';
import { ownGet } from '../utils/own.js';
import { identifierProblem } from '../models/identifiers.js';
import { PROJECT_ID_RE, type ExternalDeclaration, type ProjectConfig } from '../models/project.js';
import type { CloneConfigChange, CloneRelocation } from '../core/clone-plan.js';
import type { ProjectConfigStore } from './project-config.js';

// ---------------------------------------------------------------------------
// recordClone (project_config_registry / project_config_repository) — the one
// write that turns a staged copy of a clone's source configuration into the
// clone's own. The registry half reads and writes through the store; the
// repository half is the facade's forward to it. Both are composed into the
// Repository by src/config/project-config.ts.
// ---------------------------------------------------------------------------

/** The registry's clone write. */
export interface CloneRegistry {
  recordClone(change: CloneConfigChange): boolean;
}

/** The facade's clone write. */
export interface CloneRepository {
  recordClone(change: CloneConfigChange): boolean;
}

/** The raw rules section, before any schema defaults, so the write keeps the document as stated. */
function rawRulesOf(store: Pick<ProjectConfigStore, 'readField'>): Record<string, unknown> {
  const raw = store.readField('rules');
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? structuredClone(raw as Record<string, unknown>) : {};
}

/** The rules section with the change's depth and debt register applied. */
function cloneRules(rules: Record<string, unknown>, change: CloneConfigChange): Record<string, unknown> {
  const next = { ...rules };
  if (change.designDepth !== null) next.designDepth = change.designDepth;
  const conformance = next.conformance;
  if (change.dropCarriedDebt && conformance !== null && typeof conformance === 'object' && !Array.isArray(conformance)) {
    const { carried: _dropped, ...rest } = conformance as Record<string, unknown>;
    if (Object.keys(rest).length > 0) next.conformance = rest;
    else delete next.conformance;
  }
  return next;
}

/** Refuse each relocated alias the configuration does not declare, and each pack entry it does not hold. */
function assertRelocationsDeclared(config: ProjectConfig, change: CloneConfigChange, root: string): void {
  const missing = [
    ...change.members.filter((r) => ownGet(config.members, r.alias) === undefined).map((r) => `member "${r.alias}"`),
    ...change.externals.filter((r) => ownGet(config.externals, r.alias) === undefined).map((r) => `external "${r.alias}"`),
    ...change.packPaths.filter((r) => !(config.extensions?.packs ?? []).includes(r.alias)).map((r) => `extensions.packs entry "${r.alias}"`),
  ];
  if (missing.length > 0) {
    throw new WaironError(`Refusing to record the clone at ${root}: the configuration declares no ${missing.join(', ')}.`);
  }
}

/** Whether a location reads as a git URL (the only storage a member's `ref` and `dir` belong to). */
function isGitLocation(location: string): boolean {
  return /^(?:(?:https?|ssh|git|file):\/\/|[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:)/.test(location);
}

/** The members map with each relocated source replaced: the shorthand stays a shorthand, the long form keeps its keys. */
function relocatedMembers(members: ProjectConfig['members'], relocations: CloneRelocation[]): ProjectConfig['members'] {
  if (relocations.length === 0 || members === undefined) return members;
  const next = { ...members };
  for (const { alias, to } of relocations) {
    const value = next[alias];
    if (typeof value === 'string') {
      next[alias] = to;
      continue;
    }
    // A member's ref and dir belong to a git source only: a copied-in git part is contained now.
    const { ref, dir, ...rest } = value;
    next[alias] = isGitLocation(to) ? { ...rest, ...(ref !== undefined ? { ref } : {}), ...(dir !== undefined ? { dir } : {}), source: to } : { ...rest, source: to };
  }
  return next;
}

/** The externals map with each relocated path source replaced, in the form it was written. */
function relocatedExternals(externals: ProjectConfig['externals'], relocations: CloneRelocation[]): ProjectConfig['externals'] {
  if (relocations.length === 0 || externals === undefined) return externals;
  const next = { ...externals };
  for (const { alias, to } of relocations) {
    const declaration: ExternalDeclaration = next[alias];
    const source = declaration.source;
    next[alias] = { ...declaration, source: typeof source === 'object' && source !== null ? { ...source, path: to } : to };
  }
  return next;
}

/** The extensions with each relocated legacy pack path entry replaced at its position. */
function relocatedPacks(extensions: ProjectConfig['extensions'], relocations: CloneRelocation[]): ProjectConfig['extensions'] {
  if (relocations.length === 0 || extensions === undefined) return extensions;
  const packs = extensions.packs.map((entry) => {
    if (typeof entry !== 'string') return entry;
    const relocation = relocations.find((r) => r.alias === entry);
    return relocation ? relocation.to : entry;
  });
  return { ...extensions, packs };
}

/** The configuration the change makes: the clone's own. */
function cloneConfigOf(config: ProjectConfig, rules: Record<string, unknown>, change: CloneConfigChange): ProjectConfig {
  const { previousIds: _history, ...rest } = config;
  const next: ProjectConfig = {
    ...rest,
    id: change.id,
    clonedFrom: change.clonedFrom,
    rules: cloneRules(rules, change) as ProjectConfig['rules'],
    members: relocatedMembers(config.members, change.members),
    externals: relocatedExternals(config.externals, change.externals),
    extensions: relocatedPacks(config.extensions, change.packPaths),
  };
  if (next.members === undefined) delete next.members;
  if (next.externals === undefined) delete next.externals;
  if (next.extensions === undefined) delete next.extensions;
  if (change.catalogue !== null) next.catalogue = change.catalogue;
  return next;
}

/**
 * project_config_registry.recordClone, over a store: refuse a clone id outside
 * the grammar before reading anything, refuse a project without a configuration
 * and a relocation the configuration does not declare, then write the clone's
 * configuration in one write. Answers whether it wrote.
 */
export function cloneRegistryOver(store: Pick<ProjectConfigStore, 'read' | 'write' | 'readField'>, root: string): CloneRegistry {
  return {
    recordClone(change: CloneConfigChange): boolean {
      if (!PROJECT_ID_RE.test(change.id)) {
        throw new WaironError(`Refusing to record the clone at ${root}: ${identifierProblem(change.id, 'project-id') ?? `"${change.id}" breaks the project-id grammar`}.`);
      }
      const config = store.read();
      if (!config) throw new ProjectNotInitializedError();
      assertRelocationsDeclared(config, change, root);
      const rules = rawRulesOf(store);
      const next = cloneConfigOf(config, rules, change);
      if (JSON.stringify({ ...config, rules }) === JSON.stringify(next)) return false;
      store.write(next);
      return true;
    },
  };
}

/** project_config_repository.recordClone — the facade's forward to the registry. */
export function cloneRepositoryOver(registry: CloneRegistry): CloneRepository {
  return {
    recordClone(change: CloneConfigChange): boolean {
      return registry.recordClone(change);
    },
  };
}
