import * as path from 'path';
import { files } from '../io/index.js';
import { ensureDir, fromProjectRoot, removeDirIfEmpty, removeFile, writeFileIfChanged } from '../utils/fs.js';
import { WAIRON_VERSION } from '../config/defaults.js';
import { activeTargetTypes as configActiveTargetTypes, pluginTargetTypes } from '../models/project.js';
import type { ProjectConfig } from '../models/project.js';
import type { LoadedPackSkill } from './extensions.js';
import { buildServerInstructions as composeServerInstructions } from './instructions.js';
// skills_core_adapter: the one seam this subsystem crosses into sdd_core
// through, in a module of its own — the composer below imports it too.
import { loadProjectExtensions, loadProjectConfig } from './adapters/skills-core.js';

// ---------------------------------------------------------------------------
// SDD skills export
//
// The built-in SDD skills (architect / narrative / auditor / implement /
// delegate) are copied into each active target tool's skills directory so the
// host AI tool can run them in-session. Skills are how wairon "equips" a
// session — it does not orchestrate sessions itself.
// ---------------------------------------------------------------------------

const SKILL_NAMES = ['sdd-architect', 'sdd-narrative', 'sdd-auditor', 'sdd-implement', 'sdd-delegate', 'sdd-review'];

/**
 * The install/resource id for a pack skill: namespaced by pack id so it never
 * collides with the reserved built-in sdd-* skills or another pack's skills.
 */
function packSkillId(skill: LoadedPackSkill): string {
  return `${packNamespace(skill.pack)}-${skill.id}`;
}

/** A pack's name reduced to an id-safe namespace. */
function packNamespace(pack: string): string {
  const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  // A scoped name keeps its scope apart with a double underscore, so
  // `@acme/sec-lint` (acme__sec-lint) never shares a namespace with a flat `acme-sec-lint`.
  const scoped = /^@([^/]+)\/(.+)$/.exec(pack);
  return scoped ? `${slug(scoped[1])}__${slug(scoped[2])}` : slug(pack);
}

// ---------------------------------------------------------------------------
// Skill composition — a pack EXTENDING a builtin (FR 7.3)
//
// A pack skill may `extends: sdd-implement` instead of standing beside it. Its
// section is appended to the builtin under `## Platform: <pack>`, in pack load
// order, so an implementing agent reads ONE coherent instruction with the
// platform part clearly attributed — rather than noticing two skills and
// reconciling them, or (worse) every wrapper forking the builtin wholesale.
//
// The builtin stays wairon's: an upgrade still updates the base text, and only
// the appended sections come from packs.
// ---------------------------------------------------------------------------

/** The pack sections extending one builtin skill, in pack load order. */
function extensionsFor(builtin: string, packSkills: LoadedPackSkill[]): LoadedPackSkill[] {
  return packSkills.filter((s) => s.extends === builtin && files.exists(s.sourcePath));
}

/**
 * A builtin skill's content with every extending pack's section appended. Returns
 * the builtin verbatim when no pack extends it, so an unextended skill is
 * byte-identical to the template it ships as.
 */
function composeBuiltinSkill(name: string, packSkills: LoadedPackSkill[]): string {
  const srcPath = skillTemplatePath(name);
  const base = files.exists(srcPath) ? files.readText(srcPath) : '';
  const sections = extensionsFor(name, packSkills);
  if (sections.length === 0) return base;

  const parts = [base.trimEnd()];
  for (const section of sections) {
    // Strip the extending file's own frontmatter: the composed skill keeps the
    // BUILTIN's frontmatter, so its name/description stay wairon's.
    const body = files.readText(section.sourcePath).replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
    parts.push(`## Platform: ${section.pack}`, body.trim());
  }
  return `${parts.join('\n\n')}\n`;
}


/** Parse a SKILL.md's YAML frontmatter (name + description) from its raw content. */
function readFrontmatter(raw: string, fallbackName: string): { name: string; description: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
  const block = match ? match[1] : '';
  const field = (key: string): string => {
    const m = new RegExp(`^${key}:\\s*(.*)$`, 'm').exec(block);
    return m ? m[1].trim() : '';
  };
  return { name: field('name') || fallbackName, description: field('description') };
}

/**
 * The built-in skills' source: `plugins/wairon/skills/<name>/SKILL.md`, the same
 * folder the agent-tool plugins ship. The build copies it to
 * `dist/templates/skills/`; running from source (tests, tsx) reads the plugin
 * folder itself.
 */
function builtinSkillsDir(): string {
  const packaged = path.resolve(__dirname, '..', 'templates', 'skills');
  if (files.exists(packaged)) return packaged;
  return path.resolve(__dirname, '..', '..', 'plugins', 'wairon', 'skills');
}

/** Built-in source for a skill: `<name>/SKILL.md`, the plugin layout. */
function skillTemplatePath(name: string): string {
  return path.join(builtinSkillsDir(), name, 'SKILL.md');
}

/**
 * Destination path for a skill inside a target's skills dir.
 *
 * Claude, Codex, and Antigravity have all converged on the same packaging:
 * a `<name>/SKILL.md` directory with YAML frontmatter (name + description).
 * Flat `<name>.md` files are silently ignored by these tools (so `Skill(<name>)`
 * reports "Unknown skill"). Only unverified targets fall back to a flat layout.
 */
function skillDestPath(type: string, destDir: string, name: string): string {
  if (type === 'claude' || type === 'codex' || type === 'gemini' || type === 'agy') {
    return path.join(destDir, name, 'SKILL.md');
  }
  return path.join(destDir, `${name}.md`);
}

/**
 * The skills directory for a given target tool, or null if the tool has none.
 *
 * Codex and Antigravity both discover project-scoped skills from `.agents/skills/`
 * (Codex scans it from cwd up to the repo root; Antigravity reads it as project
 * scope), so they share one directory. Claude uses its own `.claude/skills/`.
 */
export function skillsDirForTarget(type: string): string | null {
  switch (type) {
    case 'claude': return fromProjectRoot('.claude', 'skills');
    case 'gemini': // Gemini-based Antigravity
    case 'agy':
    case 'codex':  return fromProjectRoot('.agents', 'skills');
    case 'cursor': return fromProjectRoot('.cursor', 'skills');
    default:       return null;
  }
}

/** Names (without extension) of the built-in SDD skills. */
export function listSkillNames(): string[] {
  return [...SKILL_NAMES];
}

export interface SkillsExportResult {
  /** Skills directories written to. */
  destinations: string[];
  /** Total skill files written. */
  fileCount: number;
  /** Target types that have no skills directory (skipped). */
  skipped: string[];
  /** Target types whose built-in skills the wairon plugin provides (`via: plugin`): only their pack skills were written. */
  pluginServed: string[];
  /** Built-in skill files removed from a plugin-served target's skills directory (paths). */
  removed: string[];
}

/**
 * The target types whose built-in skills the wairon plugin provides. A target that shares its
 * skills directory with an active target the project serves is left out: that directory still
 * has to hold the built-in skills for the other tool.
 */
function pluginServedSkillTargets(config: ProjectConfig | null): string[] {
  if (!config) return [];
  const served = pluginTargetTypes(config);
  if (served.length === 0) return [];
  const projectDirs = new Set(
    configActiveTargetTypes(config).filter((t) => !served.includes(t)).map((t) => skillsDirForTarget(t)).filter((d): d is string => !!d),
  );
  return served.filter((t) => { const d = skillsDirForTarget(t); return !d || !projectDirs.has(d); });
}

/**
 * Copy the built-in SDD skill templates into each active target's skills dir.
 * If targetTypes is omitted, the active targets are read from project config.
 */
export function exportSddSkills(targetTypes?: string[]): SkillsExportResult {
  const config = loadProjectConfig();
  const types = targetTypes ?? activeTargetTypes();
  const servedTypes = pluginServedSkillTargets(config);

  const destinations: string[] = [];
  const skipped: string[] = [];
  const pluginServed: string[] = [];
  const removed: string[] = [];
  let fileCount = 0;

  // Pack-provided skills discovered from the loaded extension packs (empty when
  // no packs declare any — so projects without pack skills see no change).
  const packSkills = loadProjectExtensions().skills;

  for (const type of types) {
    const destDir = skillsDirForTarget(type);
    if (!destDir) {
      skipped.push(type);
      continue;
    }
    ensureDir(destDir);
    destinations.push(destDir);

    const byPlugin = servedTypes.includes(type);
    if (byPlugin) pluginServed.push(type);

    for (const name of SKILL_NAMES) {
      const destPath = skillDestPath(type, destDir, name);
      if (byPlugin) {
        // The plugin provides the built-in skills: take out a copy an earlier export left (only the reserved sdd-* names).
        if (files.exists(destPath)) {
          removeFile(destPath);
          removed.push(destPath);
          // The <name>/ folder the export made for it goes too, once nothing else is in it.
          if (path.dirname(destPath) !== destDir) removeDirIfEmpty(path.dirname(destPath));
        }
        continue;
      }
      if (!files.exists(skillTemplatePath(name))) continue;
      // The builtin, plus any pack sections extending it. Otherwise copied
      // verbatim — skills are agent-facing and reference MCP tools, not the
      // `wairon` CLI, so there is no dev-path command to substitute.
      const content = composeBuiltinSkill(name, packSkills.filter((s) => s.targets.includes(type)));
      ensureDir(path.dirname(destPath));
      // Through the shared helper: the installed file keeps its line endings
      // (CRLF stays CRLF) and an unchanged one is not rewritten.
      writeFileIfChanged(destPath, content);
      fileCount++;
    }

    // NEW pack skills targeting this client: installed namespaced
    // <pack-id>-<skill-id>. An `extends` skill is not installed on its own — it
    // composed into its builtin above.
    for (const skill of packSkills) {
      if (skill.extends !== undefined) continue;
      if (!skill.targets.includes(type)) continue;
      if (!files.exists(skill.sourcePath)) continue;
      const id = packSkillId(skill);
      const content = files.readText(skill.sourcePath);
      const destPath = skillDestPath(type, destDir, id);
      ensureDir(path.dirname(destPath));
      // Through the shared helper: the installed file keeps its line endings
      // (CRLF stays CRLF) and an unchanged one is not rewritten.
      writeFileIfChanged(destPath, content);
      fileCount++;
    }
  }

  return { destinations, fileCount, skipped, pluginServed, removed };
}

export interface SkillFreshness {
  /** The skills directory for this target, or null if the target has none. */
  dir: string | null;
  /** Skill files that are missing on disk. */
  missing: string[];
  /** Skill files present on disk but differing from the current built-in template. */
  stale: string[];
  /** Skill files present and byte-identical to the built-in template. */
  ok: string[];
  /** For a plugin-served target: the built-in skills still present in the project's skills directory. */
  duplicate: string[];
}

/**
 * Compare a target's installed SDD skills against the built-in templates, so
 * `wairon doctor` can report missing or stale (out-of-date) skill files.
 */
export function checkSkillFreshness(type: string): SkillFreshness {
  const dir = skillsDirForTarget(type);
  const result: SkillFreshness = { dir, missing: [], stale: [], ok: [], duplicate: [] };
  if (!dir) return result;

  // A target the wairon plugin serves owes no built-in skill: none is missing or stale,
  // and each one still copied into the project is a duplicate the agent would see twice.
  if (pluginServedSkillTargets(loadProjectConfig()).includes(type)) {
    for (const name of SKILL_NAMES) {
      if (files.exists(skillDestPath(type, dir, name))) result.duplicate.push(name);
    }
    return result;
  }

  // Compare against what exportSddSkills WOULD write, not against the raw
  // template: a builtin extended by a pack legitimately differs from its
  // template, and comparing to the template would report every extended skill as
  // permanently stale — telling users to run `generate` forever.
  const packSkills = loadProjectExtensions().skills.filter((s) => s.targets.includes(type));

  for (const name of SKILL_NAMES) {
    const destPath = skillDestPath(type, dir, name);
    if (!files.exists(destPath)) { result.missing.push(name); continue; }
    const want = composeBuiltinSkill(name, packSkills);
    const have = files.readText(destPath);
    // Line endings are the checkout's, not content: compare them normalised.
    if (have.replace(/\r\n/g, '\n') === want.replace(/\r\n/g, '\n')) result.ok.push(name);
    else result.stale.push(name);
  }
  return result;
}

export function activeTargetTypes(): string[] {
  // An uninitialized project (or one whose configuration cannot be read) has no
  // enabled targets — exportSddSkills then writes nothing, rather than throwing.
  const config = loadProjectConfig();
  if (!config) return [];
  return configActiveTargetTypes(config);
}

// ---------------------------------------------------------------------------
// SDD skills as MCP resources
//
// Cloud-only agents cannot receive the filesystem-exported skills above, so the
// MCP server also publishes the five built-in SDD skills as read-only MCP
// resources. The functions below resolve the SAME packaged templates that
// exportSddSkills copies to disk (plugins/wairon/skills/<name>/SKILL.md) into MCP-safe
// descriptors and markdown content.
//
// Layering (mirroring exportSddSkills):
//   skill_resources             → listSkillResources / readSkillResource (pure)
//   skills_resource_orchestrator→ validation + dispatch (inside readResource)
//   skills_portal               → ./skills-portal.ts, forwarding to listResources / readResource
// ---------------------------------------------------------------------------

/** MCP resource URI scheme for a built-in SDD skill (e.g. wairon-skill://sdd-architect). */
const SKILL_RESOURCE_SCHEME = 'wairon-skill';

/**
 * The packaged SDD skills published as MCP resources, in a stable
 * (alphabetical) order. Derived from SKILL_NAMES so the resource set can never
 * drift from the export source of truth.
 */
const RESOURCE_SKILL_IDS: string[] = [...SKILL_NAMES].sort();

/** MCP-safe descriptor for a Wairon-provided built-in skill resource. */
export interface SkillResourceDescriptor {
  /** Stable skill resource id, such as "sdd-architect". */
  id: string;
  /** Human-readable skill name. */
  name: string;
  /** Short description of when an agent should use the skill. */
  description: string;
  /** Skill content version / Wairon version that provides it. */
  version?: string;
  /** MCP resource URI used to fetch the skill content. */
  resourceUri: string;
  /** Whether hosted MCP advertises this skill by default. */
  defaultForHostedMcp: boolean;
}

/** Thrown when a skill resource id is not one of the built-in SDD skills. */
export class SkillResourceNotFoundError extends Error {
  constructor(resourceId: string) {
    super(`Unknown SDD skill resource id: "${resourceId}".`);
    this.name = 'SkillResourceNotFoundError';
  }
}

/** Parse a skill template's YAML frontmatter for its name and description. */
function readSkillFrontmatter(name: string): { name: string; description: string } {
  return readFrontmatter(files.readText(skillTemplatePath(name)), name);
}

// ── skill_resources ─────────────────────────────────────────────────────────

/** List the five built-in SDD skills as MCP-safe resource descriptors. */
export function listSkillResources(): SkillResourceDescriptor[] {
  const builtin: SkillResourceDescriptor[] = RESOURCE_SKILL_IDS.map((id) => {
    const fm = readSkillFrontmatter(id);
    return {
      id,
      name: fm.name,
      description: fm.description,
      version: WAIRON_VERSION,
      resourceUri: `${SKILL_RESOURCE_SCHEME}://${id}`,
      defaultForHostedMcp: true,
    };
  });
  // Pack-provided skills (namespaced by pack id), published alongside the
  // built-ins. An `extends` skill gets no resource of its own — it composed into
  // its builtin's content above, which is the point: one coherent instruction.
  const pack: SkillResourceDescriptor[] = loadProjectExtensions().skills
    .filter((s) => s.extends === undefined && files.exists(s.sourcePath))
    .map((skill) => {
      const id = packSkillId(skill);
      const fm = readFrontmatter(files.readText(skill.sourcePath), id);
      return {
        id,
        name: fm.name,
        description: fm.description,
        version: skill.packVersion ?? WAIRON_VERSION,
        resourceUri: `${SKILL_RESOURCE_SCHEME}://${id}`,
        defaultForHostedMcp: true,
      };
    });
  return [...builtin, ...pack];
}

/**
 * Read one skill's markdown content. A builtin is returned COMPOSED with any pack
 * sections extending it (the same text `exportSddSkills` writes to disk), so a
 * cloud-only agent reading over MCP and a local session reading from disk get the
 * identical instruction.
 */
export function readSkillResource(resourceId: string): string {
  const packSkills = loadProjectExtensions().skills;
  if (SKILL_NAMES.includes(resourceId)) return composeBuiltinSkill(resourceId, packSkills);
  const packSkill = packSkills.find((s) => s.extends === undefined && packSkillId(s) === resourceId);
  if (packSkill) return files.readText(packSkill.sourcePath);
  return files.readText(skillTemplatePath(resourceId));
}

// ── skills_resource_orchestrator (the portal forwards from ./skills-portal.ts) ─

/** skills_resource_orchestrator.list: the built-in SDD skills as MCP resource descriptors. */
export function listResources(): SkillResourceDescriptor[] {
  return listSkillResources();
}

/**
 * skills_resource_orchestrator.buildServerInstructions: compose the `instructions` the MCP server returns on
 * the initialize handshake, through server_instructions. (That module
 * imports back into this one — see the note in core/instructions.ts.)
 */
export function buildServerInstructions(): string {
  return composeServerInstructions();
}

/**
 * skills_resource_orchestrator.read: one built-in SDD skill's content by MCP resource id. Rejects an
 * unknown id — validated against the listed descriptors — before reading.
 */
export function readResource(resourceId: string): string {
  const known = listSkillResources().some((d) => d.id === resourceId);
  if (!known) throw new SkillResourceNotFoundError(resourceId);
  return readSkillResource(resourceId);
}
