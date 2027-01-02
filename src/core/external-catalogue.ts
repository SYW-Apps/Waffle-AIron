// ---------------------------------------------------------------------------
// external_catalogue — the workflows over a project's catalogue of external
// systems: read it, add or replace an entry, remove one (refused while an
// implementation reaches it), and retire wairon 6's `technologies` into reaches
// and catalogue entries.
//
// Holds no state: the entries live in the catalogue Store, the reaches on the
// implementations. Changing a reached entry's tokens re-opens the approval (the
// approval identity states them); the retirement rewrites implementations,
// which is a design change.
// ---------------------------------------------------------------------------
import * as path from 'path';
import { files } from '../io/index.js';
import { projectConfigRepository, projectConfigRepositoryAt } from '../config/project-config.js';
import { catalogueFolder, declaredExternals, declaredMembers, type ProjectConfig } from '../models/project.js';
import { nameKey } from '../models/type-references.js';
import {
  ExternalSystemSchema,
  externalSystemProblems,
  readReach,
  sameExternalSystem,
  type CatalogueProblem,
  type CatalogueRead,
  type ExternalSystem,
  type ExternalSystemChange,
  type RetiredTechnology,
  type TechnologyRetirement,
} from '../models/external-systems.js';
import type { ImplementationSpec } from '../models/specs.js';
import { WaironError } from '../utils/errors.js';
import { getProjectRoot } from '../utils/fs.js';
import { parseYaml } from '../utils/yaml.js';
import * as store from './external-catalogue-store.js';
import { getImplementationPath, loadImplementationSpecs, loadSubsystemSpecs, saveImplementationSpec } from './specs.js';

/** A catalogue write that was refused: nothing was written. */
export class ExternalSystemRefused extends WaironError {
  constructor(message: string) {
    super(message);
    this.name = 'ExternalSystemRefused';
  }
}

/** A path as the design writes it: relative to the root, forward slashes. */
function relativeTo(root: string, target: string): string {
  const rel = path.relative(root, target);
  return (rel === '' ? '.' : rel).split(path.sep).join('/');
}

/**
 * iexternal_catalogue.read — the catalogue of the project at a root (the bound
 * root when omitted): its configuration's catalogue folder, resolved against
 * that root and read whole. A folder the configuration names that does not exist
 * is a problem; the default folder absent is an empty catalogue. A part has no
 * catalogue of its own: the caller passes its project's root.
 */
export function read(root?: string): CatalogueRead {
  const rootDir = root ?? getProjectRoot();
  // An unreadable configuration is the project-config rules' to report; the catalogue reads from the default folder then.
  let config: ProjectConfig | null = null;
  try {
    config = projectConfigRepositoryAt(rootDir).load();
  } catch {
    config = null;
  }
  const folder = path.resolve(rootDir, config ? catalogueFolder(config) : '.wai/catalogue');
  const found = store.read(folder, config?.catalogue !== undefined);
  const relative = (file: string): string => relativeTo(rootDir, file);
  return {
    folder: relative(folder),
    entries: found.entries,
    problems: found.problems.map((p): CatalogueProblem => ({ file: relative(p.file), message: p.message })),
  };
}

/** The own implementations of the bound project (a chained project's are its own to judge). */
function ownImplementations(): ImplementationSpec[] {
  return loadImplementationSpecs().filter((impl) => !impl.id.includes('::'));
}

/** The implementations reaching an entry, each `<implementation id>: <reach as written>`. */
function reachedBy(id: string, implementations: readonly ImplementationSpec[]): string[] {
  const out: string[] = [];
  for (const impl of implementations) {
    for (const reach of impl.reaches ?? []) {
      if (readReach(reach).system === id) out.push(`${impl.id}: ${reach}`);
    }
  }
  return out;
}

/** The name keys of everything that is the project's own code: subsystems, member aliases, external aliases. */
function ownCodeKeys(config: ProjectConfig | null): Map<string, string> {
  const keys = new Map<string, string>();
  for (const s of loadSubsystemSpecs()) if (!s.id.includes('::')) keys.set(nameKey(s.id), `the subsystem "${s.id}"`);
  if (config) {
    for (const m of declaredMembers(config)) keys.set(nameKey(m.alias), `the member "${m.alias}"`);
    for (const x of declaredExternals(config)) keys.set(nameKey(x.alias), `the external "${x.alias}"`);
  }
  return keys;
}

/** The catalogue folder of the bound project, absolute, and the read of it. */
function boundCatalogue(config: ProjectConfig | null): { root: string; folder: string; found: CatalogueRead } {
  const root = getProjectRoot();
  const folder = path.resolve(root, config ? catalogueFolder(config) : '.wai/catalogue');
  return { root, folder, found: store.read(folder, config?.catalogue !== undefined) };
}

/**
 * iexternal_catalogue.setExternalSystem — add or replace one entry of the bound
 * project's catalogue. The entry is judged before anything is written: an id
 * that is not lower case letters, digits, `-` and `_`, a `matches` token under
 * 3 significant characters, a duplicate version label, or an id that is, by
 * nameKey, one of the project's own subsystems, a member's alias or a declared
 * external's alias is refused, naming the fix. An entry equal to the stored one
 * writes nothing (unchanged). Changing a reached entry's tokens re-opens the
 * approval; its other fields are read live.
 */
export function setExternalSystem(entry: ExternalSystem, dryRun = false): ExternalSystemChange {
  const config = projectConfigRepository.load();
  const own = ownCodeKeys(config);
  const parsed = ExternalSystemSchema.safeParse(entry);
  const problems: string[] = [];
  if (!parsed.success) {
    problems.push(...parsed.error.issues.map((i) => `${i.path.length > 0 ? i.path.join('.') : '(entry)'}: ${i.message}`));
  } else {
    problems.push(...externalSystemProblems(parsed.data));
    const owner = own.get(nameKey(parsed.data.id));
    if (owner !== undefined) {
      problems.push(`id "${parsed.data.id}" is ${owner}: own code is never an external system — reach it through its public surface, or pick the id of the system it talks to`);
    }
  }
  if (!parsed.success || problems.length > 0) {
    throw new ExternalSystemRefused(`The external system "${(entry as { id?: string }).id ?? ''}" was refused, nothing was written: ${problems.join('; ')}.`);
  }
  const next = parsed.data;

  const { root, folder, found } = boundCatalogue(config);
  const before = found.entries.find((e) => e.id === next.id);
  const reached = reachedBy(next.id, ownImplementations());
  const file = relativeTo(root, path.join(folder, `${next.id}.yaml`));

  if (before !== undefined && sameExternalSystem(before, next)) {
    return { id: next.id, action: 'unchanged', file, dryRun: true, entry: next, before, reachedBy: reached };
  }
  const action = before === undefined ? 'added' : 'updated';
  if (dryRun) return { id: next.id, action, file, dryRun: true, entry: next, before: before ?? null, reachedBy: reached };
  store.write(folder, next);
  return { id: next.id, action, file, dryRun: false, entry: next, before: before ?? null, reachedBy: reached };
}

/**
 * iexternal_catalogue.removeExternalSystem — remove one entry from the bound
 * project's catalogue. Refused while an implementation of the bound project
 * reaches it, naming each; refused for an id the catalogue does not hold,
 * naming the ids it holds.
 */
export function removeExternalSystem(id: string, dryRun = false): ExternalSystemChange {
  const config = projectConfigRepository.load();
  const { root, folder, found } = boundCatalogue(config);
  const before = found.entries.find((e) => e.id === id);
  const reached = reachedBy(id, ownImplementations());
  if (before === undefined) {
    const held = found.entries.map((e) => e.id);
    throw new ExternalSystemRefused(`The catalogue holds no external system "${id}", nothing was removed. It holds: ${held.length > 0 ? held.join(', ') : '(no entries)'}.`);
  }
  if (reached.length > 0) {
    throw new ExternalSystemRefused(`The external system "${id}" is still reached, nothing was removed: ${reached.join('; ')}. Remove those reaches first.`);
  }
  if (!dryRun) store.remove(folder, id);
  return { id, action: 'removed', file: relativeTo(root, path.join(folder, `${id}.yaml`)), dryRun, entry: null, before, reachedBy: [] };
}

// ── retireTechnologies ──────────────────────────────────────────────────────

/** Programming languages, by nameKey: how the code is written, never something it reaches. */
const LANGUAGES: ReadonlySet<string> = new Set([
  'typescript', 'ts', 'javascript', 'js', 'python', 'rust', 'go', 'golang', 'java', 'kotlin', 'csharp', 'c', 'cpp',
  'ruby', 'php', 'swift', 'scala', 'dart', 'elixir', 'haskell', 'lua', 'perl',
]);

/** Platform capabilities with no distinctive token, by nameKey: not external systems. */
const PLATFORM: ReadonlySet<string> = new Set([
  'filesystem', 'fs', 'file', 'files', 'network', 'net', 'http', 'https', 'process', 'shell', 'os', 'env', 'clock',
  'time', 'console', 'stdio', 'memory',
]);

/** One technology as the stored files declare it, grouped by nameKey across implementations. */
interface DeclaredTechnology {
  name: string;
  implementations: string[];
  matches?: string[];
}

/** The technologies a stored implementation file declares: a bare name, or `{ name, matches }`. */
function technologiesOf(document: unknown): Array<{ name: string; matches?: string[] }> {
  if (!document || typeof document !== 'object') return [];
  const list = (document as Record<string, unknown>).technologies;
  if (!Array.isArray(list)) return [];
  const out: Array<{ name: string; matches?: string[] }> = [];
  for (const item of list) {
    if (typeof item === 'string' && item.trim() !== '') out.push({ name: item });
    else if (item && typeof item === 'object' && typeof (item as { name?: unknown }).name === 'string') {
      const matches = (item as { matches?: unknown }).matches;
      out.push({
        name: (item as { name: string }).name,
        ...(Array.isArray(matches) ? { matches: matches.filter((m): m is string => typeof m === 'string' && m !== '') } : {}),
      });
    }
  }
  return out;
}

/** Whether a stored implementation file holds the `technologies` key at all, even as an empty list. */
function holdsTechnologiesKey(document: unknown): boolean {
  return !!document && typeof document === 'object' && (document as Record<string, unknown>).technologies !== undefined;
}

/** The catalogue entry id of a technology name: lower case, every run of other characters one `-`. */
function slugOf(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return slug === '' ? 'external-system' : slug;
}

/**
 * iexternal_catalogue.retireTechnologies — plan, and with `apply` write, the
 * retirement of wairon 6's `technologies` from the bound project's own
 * implementations. The key is read from each implementation's stored file (the
 * loader no longer knows it). Each distinct technology name (by nameKey) gets one
 * outcome: own_code, language, platform, else moved to the catalogue entry whose
 * id is the name's slug — an existing entry kept as it is, else one proposed
 * (kind library, for its author to confirm) and written into the project's
 * catalogue unless project.yaml names the catalogue folder (a shared catalogue
 * is its owner's to change). Every implementation that declared any technology is
 * re-saved through the ordinary writer without it, gaining a reach for each
 * moved technology it declared. Narrative steps are never rewritten.
 * Idempotent: after an applied run no implementation declares technologies.
 */
export function retireTechnologies(apply: boolean): TechnologyRetirement {
  const config = projectConfigRepository.load();
  const shared = config?.catalogue !== undefined;
  const own = ownCodeKeys(config);
  const { root, folder, found } = boundCatalogue(config);
  const implementations = ownImplementations();

  // Gathered: each implementation's raw `technologies`, grouped by nameKey.
  const groups = new Map<string, DeclaredTechnology>();
  const perImplementation = new Map<string, string[]>();
  for (const impl of implementations) {
    const file = getImplementationPath(impl.id, impl.contract);
    // A file that cannot be read (gone, unreadable) holds nothing to retire.
    let declared: Array<{ name: string; matches?: string[] }>;
    let holdsKey: boolean;
    try {
      const document = parseYaml(files.readText(file), file);
      declared = technologiesOf(document);
      holdsKey = holdsTechnologiesKey(document);
    } catch {
      continue;
    }
    // A file with no key holds nothing to retire; an empty list is still the key, re-saved without it.
    if (!holdsKey) continue;
    const keys: string[] = [];
    for (const tech of declared) {
      const key = nameKey(tech.name);
      keys.push(key);
      const group = groups.get(key) ?? { name: tech.name, implementations: [] };
      if (!group.implementations.includes(impl.id)) group.implementations.push(impl.id);
      if (tech.matches && tech.matches.length > 0) group.matches = [...new Set([...(group.matches ?? []), ...tech.matches])];
      groups.set(key, group);
    }
    perImplementation.set(impl.id, keys);
  }

  // Decided: each technology's outcome, entry and message.
  const held = new Set(found.entries.map((e) => e.id));
  const proposals = new Map<string, ExternalSystem>();
  const outcomes = new Map<string, RetiredTechnology>();
  for (const [key, group] of groups) {
    const base = { name: group.name, implementations: [...group.implementations].sort(), proposal: null };
    const ownCode = own.get(key);
    if (ownCode !== undefined) {
      outcomes.set(key, { ...base, outcome: 'own_code', entryWritten: false, message: `"${group.name}" names ${ownCode}: own code is never an external system, so the declaration is dropped and no reach written.` });
    } else if (LANGUAGES.has(key)) {
      outcomes.set(key, { ...base, outcome: 'language', entryWritten: false, message: `"${group.name}" names a programming language: it is how the code is written, never something it reaches, so the declaration is dropped.` });
    } else if (PLATFORM.has(key)) {
      outcomes.set(key, { ...base, outcome: 'platform', entryWritten: false, message: `"${group.name}" names a platform capability with no distinctive token: not an external system, so the declaration is dropped.` });
    } else {
      const id = slugOf(group.name);
      if (held.has(id)) {
        outcomes.set(key, { ...base, outcome: 'moved', entryId: id, entryWritten: false, message: `"${group.name}" now reaches the catalogue entry "${id}", which already holds that id and is kept as it is.` });
      } else {
        const proposal: ExternalSystem = proposals.get(id) ?? {
          id,
          name: group.name,
          kind: 'library',
          ...(group.matches && group.matches.length > 0 ? { matches: group.matches } : {}),
        };
        proposals.set(id, proposal);
        const written = apply && !shared;
        outcomes.set(key, {
          ...base,
          outcome: 'moved',
          entryId: id,
          entryWritten: written,
          proposal,
          message: shared
            ? `"${group.name}" reaches "${id}", which the shared catalogue "${relativeTo(root, folder)}" does not hold: ask its owner to add the proposed entry (kind library, to confirm).`
            : `"${group.name}" ${written ? 'is now' : 'would become'} the catalogue entry "${id}" (kind library): confirm its kind${proposal.matches ? '' : ' and add distinctive matches if its name is no marker of it'}.`,
        });
      }
    }
  }

  // Applied: the proposed entries, then each implementation re-saved without `technologies`.
  const rewritten: string[] = [];
  for (const impl of implementations) {
    const keys = perImplementation.get(impl.id);
    if (keys === undefined) continue;
    rewritten.push(impl.id);
    if (!apply) continue;
    const reaches = [...(impl.reaches ?? [])];
    for (const key of keys) {
      const outcome = outcomes.get(key);
      if (outcome?.outcome !== 'moved' || outcome.entryId === undefined) continue;
      if (!reaches.some((r) => readReach(r).system === outcome.entryId)) reaches.push(outcome.entryId);
    }
    saveImplementationSpec({ ...impl, ...(reaches.length > 0 ? { reaches } : {}) });
  }
  if (apply && !shared) for (const proposal of proposals.values()) store.write(folder, proposal);

  return {
    applied: apply,
    catalogueFolder: relativeTo(root, folder),
    sharedCatalogue: shared,
    technologies: [...outcomes.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    rewritten: rewritten.sort(),
  };
}
