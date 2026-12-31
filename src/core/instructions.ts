import type { LoadedInstructionBlock } from './extensions.js';
import { blockReaches, FULL_BRIEFING_URI } from '../models/pack-instructions.js';
import { resolvePractices } from '../models/practices.js';
import { listSkillNames, listSkillResources, type SkillResourceDescriptor } from './skills.js';
import { loadProjectConfig, loadProjectExtensions } from './adapters/skills-core.js';

// ---------------------------------------------------------------------------
// MCP server instructions — what wairon PUSHES to a connecting agent.
//
// The MCP protocol defines `instructions` on the initialize result as "how to
// use this server"; clients inject it into the agent's system prompt. Without
// it, an agent connecting to a wairon server learns nothing: resources are
// pull-only (a client must already know to fetch wairon-skill://…), so the
// quality of an agent's spec authoring came down to whether a human remembered
// to brief it. That defeats the point of shipping skills with the server.
//
// wairon owns the SDD model, so wairon must teach it — this text is the default,
// not something each wrapper reimplements and drifts on. It stays deliberately
// SHORT and POINTER-HEAVY: the depth already exists in plugins/wairon/skills/*/SKILL.md,
// and this is the map that makes an agent go read them. A pack appends its
// platform delta through `instructions` in pack.yaml (see extensions.ts); it
// never restates what is below.
//
// Hosts cap what they deliver. Claude Code keeps the first 4,096 characters of
// a server's instructions (2,048 before v2.1.296) and drops the rest silently;
// Codex advises that the first 512 characters stand on their own. So the
// session briefing is composed to a budget: the first 512 characters say what
// wairon is, the first call and where the skills are; wairon's own map
// follows; practices and pack blocks take what is left, in load order, and a
// block that does not fit is left out and NAMED in a closing notice that
// points at the full text (the wairon-briefing://full resource).
//
// Layering (folded into this module, as skills.ts folds its own):
//   server_instructions → buildServerInstructions
// ---------------------------------------------------------------------------

// This module and skills.ts import each other: the guidance orchestrator in
// skills.ts forwards HERE to compose, and the composition reads back through
// skills.ts for the skill descriptors (skill_resources) and the pack
// load (skills_core_adapter). The cycle is safe in both the ESM and the bundled
// CJS output because every access happens inside a function body at call time —
// nothing here runs during module initialization.

/** The most a host is known to deliver of a server's instructions (Claude Code's cut). */
export const INSTRUCTIONS_BUDGET = 4096;

/**
 * The room kept for the closing notice before anything budgeted is placed:
 * the notice is written to fit it (droppedNotice), so the notice itself is
 * never what the host cuts.
 */
const NOTICE_RESERVE = 360;

/** The most of the loaded packs' names the briefing lists before counting the rest. */
const PACK_NAMES_ROOM = 240;

/**
 * The most of any one name the briefing interpolates (a pack, the profile, a
 * practice): a name is the project's input, so each is cut here and the
 * budget holds however long a name is (the full text keeps a pack block's
 * heading whole).
 */
const NAME_ROOM = 48;

/** A name cut to NAME_ROOM characters, marked when cut. */
function clip(name: string): string {
  return name.length <= NAME_ROOM ? name : `${name.slice(0, NAME_ROOM - 1)}…`;
}

/** The practices the bound project selects for itself, or none when its configuration cannot be read. */
function projectPractices(): string[] {
  try {
    return resolvePractices(loadProjectConfig()?.practices);
  } catch {
    return [];
  }
}

/** The short practices section: the project's own, and the session tool. */
function practicesSection(project: string[]): string {
  const own = project.length > 0
    ? `This project works under the practices ${project.map((id) => `\`${clip(id)}\``).join(', ')}; their slot texts are in the skills, and \`sdd_get_status\` lists what a skill does not carry.`
    : 'This project selects no practice for itself.';
  return `## Practices\n\n${own} \`sdd_use_practices\` lists the declared practices and picks this session's own.`;
}

/** The governing projectType/profile of the bound project, or null when it cannot be read. */
function governingProfile(): string | null {
  try {
    return loadProjectConfig()?.projectType ?? null;
  } catch {
    // A configuration that fails its schema — the briefing still applies.
    return null;
  }
}

/** The most of a skill's description a pointer carries: the skill itself holds the rest. */
const POINTER_GIST = 60;

/** A skill's description down to its gist: its first sentence, cut at a word within POINTER_GIST characters. */
function gist(text: string): string {
  const stop = text.search(/\.(\s|$)/);
  const sentence = stop < 0 ? text : text.slice(0, stop);
  if (sentence.length <= POINTER_GIST) return sentence;
  const cut = sentence.lastIndexOf(' ', POINTER_GIST);
  return `${sentence.slice(0, cut > 0 ? cut : POINTER_GIST)}…`;
}

/** One skill's pointer line. */
function skillPointer(s: SkillResourceDescriptor): string {
  return `- \`${s.resourceUri}\` — ${gist(s.description || s.name)}`;
}

/** Render the skill pointers an agent should read before authoring. */
function skillPointers(skills: SkillResourceDescriptor[]): string {
  if (skills.length === 0) return '(none published by this server)';
  return skills.map(skillPointer).join('\n');
}

/** The loaded packs' names, listed while they fit PACK_NAMES_ROOM, the rest counted. */
function packList(names: string[]): string {
  const shown: string[] = [];
  let used = 0;
  for (const name of names) {
    const item = `\`${clip(name)}\``;
    if (shown.length > 0 && used + item.length + 2 > PACK_NAMES_ROOM) break;
    shown.push(item);
    used += item.length + 2;
  }
  const rest = names.length - shown.length;
  return `${shown.join(', ')}${rest > 0 ? ` and ${rest} more` : ''}`;
}

/**
 * The opening: what wairon is, the first call, where the skills are and the
 * one rule. Static and well under 512 characters (Codex's guidance that the
 * first 512 stand on their own), so a host that reads only the start still
 * teaches all of it.
 */
function headSection(): string {
  return `# wairon — Spec-Driven Development (SDD)

This server owns this project's **spec tree**: the design of record, L0 System
to L5 Narrative, machine-checked and approved by the human's lock.
**First call \`sdd_get_status\`.**
Read \`wairon-skill://sdd-architect\` before you design anything; the other
skills are listed below. Author specs only through the \`sdd_*\` tools: never
edit spec files, never run the \`wairon\` CLI.`;
}

/**
 * wairon's OWN map after the opening: the model, the order, the skills and
 * the facts. `profile`, `packNames`, and `skills` are the bound project's live
 * facts, so the text describes THIS project rather than wairon in the abstract.
 */
function mapSections(
  profile: string | null,
  packNames: string[],
  skills: SkillResourceDescriptor[],
  variants: { id: string; base: string }[],
): string[] {
  const sections = [
    `## The tree: L0 → L5

- **L0 System** — vision, boundaries, requirements, target language.
- **L1 Subsystem** — an isolated service and its \`publicInterfaces\`.
- **L2 Component** — a block (\`Portal\`, \`Orchestrator\`, \`Supervisor\`, \`Actor\`,
  \`Store\`, \`Index\`, \`Query\`, \`Registry\`, \`Adapter\`, \`Observer\`, \`View\`) or a
  pattern (\`Repository\`, \`FeatureComponent\`, \`RouterComponent\`), with \`owns\` and
  \`dependsOn\`. Logic is an \`Orchestrator\`, its \`dependencyClass\` (\`pure\`, \`read\`)
  bounding what it uses; a gateway is a \`Portal\` with the \`gateway\` variant.
  \`Specialist\` and \`Gateway\` are retired.
- **L3 Interface** — the contract: methods, structured \`params\`, \`endpoint\`s.
- **L4 Implementation** — a contract's realization: what it \`reaches\`, its \`sourcePath\`.
- **L5 Narrative** — each method's numbered steps; \`call\` steps name real methods.

The stereotypes carry enforced rules (a Portal never depends on a Store);
\`sdd_validate_tree\` is the gate.`,
    `## Authoring order

1. \`sdd_initialize_system\` (L0), then \`sdd_add_subsystem\` (L1).
2. One subsystem at a time: \`sdd_add_component\` → \`sdd_define_interface\` →
   \`sdd_set_endpoints\` (Portals) → \`sdd_write_narrative\` (L4+L5).
3. \`sdd_validate_tree\` early and per subsystem; edit with \`sdd_update_spec\`.

Every tool's input schema is self-describing: read it rather than guess field
names. Specs are ${profile === null ? 'validated against the project\'s configured profile' : `governed by the **\`${clip(profile)}\`** profile`}, which decides the legal
stereotypes and rules. Loaded extension packs: ${packNames.length === 0 ? 'None — only wairon\'s built-in doctrine applies.' : `${packList(packNames)} — enforced by the same gate.`}
A piece that needs its own folder is a **part** (\`sdd_add_member\`); make it a
**project** only for its own team, release or approval (\`sdd_promote_member\`).`,
  ];
  if (variants.length > 0) {
    sections.push(`## Component variants in play

${variants.map((v) => `\`${v.id}\` (a kind of ${v.base})`).join(', ')}: tag a component with \`variant\`
and read its guidance from \`sdd_get_spec\` (kind: component).`);
  }
  sections.push(
    `## Skills (MCP resources): read before authoring

${skillPointers(skills)}`,
    `## Delegating implementation

Spawn a subagent from a LIVE brief (\`sdd_get_agent_brief\` or
\`wairon-agent://\`), never a generated file; briefs are always current.
Flow: \`wairon-skill://sdd-delegate\`.`,
    `## Facts to state, not guess

\`injectedParams\` are never set at design time: the implementer sets them once its
code takes one. The human runs the CLI: \`wairon lock\`; \`wairon validate --ci\`
(fails on errors and non-draft warnings, never on notices);
\`wairon surface export --format openapi --portal <id>\` for a Portal's OpenAPI.`,
  );
  return sections;
}

/**
 * The closing notice naming what the budget left out, and where the full text
 * is, written to fit NOTICE_RESERVE: the parts are named while they fit and
 * the rest counted, and skill pointers are counted rather than named.
 */
function droppedNotice(dropped: BriefingPart[]): string {
  const pointers = dropped.filter((p) => p.pointer).length;
  const named = dropped.filter((p) => !p.pointer).map((p) => p.label);
  const frame = (list: string): string => `## Not shown here

Hosts deliver about ${INSTRUCTIONS_BUDGET.toLocaleString('en-US')} characters of this briefing, so it leaves out ${list}.
Read the full briefing at the resource \`${FULL_BRIEFING_URI}\`.`;
  const items = [...(pointers > 0 ? [`${pointers} pack skill pointer${pointers === 1 ? '' : 's'} (resources/list lists every skill)`] : []), ...named];
  for (let shown = items.length; shown > 0; shown--) {
    const rest = items.length - shown;
    const text = frame(`${items.slice(0, shown).join(', ')}${rest > 0 ? ` and ${rest} more` : ''}`);
    if (text.length <= NOTICE_RESERVE) return text;
  }
  return frame(`${items.length} part${items.length === 1 ? '' : 's'}`);
}

/** One budgeted part of the briefing: its text and how the closing notice names it. */
interface BriefingPart {
  text: string;
  label: string;
  /** A pack skill's pointer line: placed under the pack skills heading, and counted, not named, when left out. */
  pointer?: boolean;
}

/** The heading the pack skills' pointers are placed under. */
const PACK_SKILLS_HEADING = '## Pack skills (MCP resources)';

/**
 * Compose the `instructions` returned on the MCP initialize handshake: wairon's
 * own briefing, then the practices section and each governing pack's
 * applicable blocks under an attributed heading, in pack load order.
 *
 * For a session (the default) the text is held to INSTRUCTIONS_BUDGET: the
 * opening and wairon's map always stay, and practices and pack blocks take
 * what is left in order; a part that does not fit is left out and named in a
 * closing notice pointing at FULL_BRIEFING_URI. `full` composes everything
 * with no budget — the text that resource serves.
 *
 * Never throws. A connecting agent must always be taught something, so a failure
 * to resolve packs or skills degrades to the briefing rather than to silence.
 */
export function buildServerInstructions(full = false): string {
  const profile = governingProfile();

  let skills: SkillResourceDescriptor[] = [];
  let blocks: LoadedInstructionBlock[] = [];
  let packNames: string[] = [];
  let declaredPractices: string[] = [];
  // The variant vocabulary is deliberately NOT listed here. Reading the variant
  // registry from this module would be an sdd_skills → sdd_core hop onto an
  // internal Adapter, which the boundary rules refuse; routing it through the
  // core portal would mean a barrel import cycle for what is only a pointer.
  // A component's variant guidance is served where the hop is already legal:
  // `sdd_get_spec` (kind: component) returns it resolved, with its siblings.
  const variants: { id: string; base: string }[] = [];
  try {
    skills = listSkillResources();
    const extensions = loadProjectExtensions();
    blocks = extensions.instructions;
    // The pack wairon ships declares practices, never doctrine: it is not listed among the loaded packs.
    packNames = extensions.packs.filter((p) => p.scope !== 'builtin').map((p) => p.name);
    declaredPractices = (extensions.practices ?? []).map((p) => p.id);
  } catch {
    // Degrade to wairon's own briefing — see the contract above.
  }

  // wairon's own skills are pointed at in its map, always; a pack's skills are
  // budgeted like the rest of what packs bring, so any number of them fits.
  const builtin = new Set(listSkillNames());
  const own = [headSection(), ...mapSections(profile, packNames, skills.filter((s) => builtin.has(s.id)), variants)];
  const parts: BriefingPart[] = skills
    .filter((s) => !builtin.has(s.id))
    .map((s) => ({ text: skillPointer(s), label: `the pointer to ${s.resourceUri}`, pointer: true }));
  // Step 4 (part): when the packs declare practices, name the project's own and
  // point at the tool that lists them and picks this session's.
  if (declaredPractices.length > 0) parts.push({ text: practicesSection(projectPractices()), label: 'the practices section' });
  for (const block of blocks) {
    // Step 5: only blocks that reach the server under the governing profile.
    if (!blockReaches(block, 'server', profile)) continue;
    // Attribution is what keeps a pack's delta legible AS a delta instead of
    // blending into wairon's own doctrine.
    const text = `## From pack "${full ? block.pack : clip(block.pack)}"\n\n${block.text.trim()}`;
    parts.push({ text, label: `pack "${clip(block.pack)}" (${text.length.toLocaleString('en-US')} characters)` });
  }

  /** The briefing with these parts placed: the pack skills' pointers under one heading, then the rest in order. */
  const compose = (placed: BriefingPart[], notice?: string): string => {
    const lines = placed.filter((p) => p.pointer).map((p) => p.text);
    return [
      ...own,
      ...(lines.length > 0 ? [`${PACK_SKILLS_HEADING}\n\n${lines.join('\n')}`] : []),
      ...placed.filter((p) => !p.pointer).map((p) => p.text),
      ...(notice !== undefined ? [notice] : []),
    ].join('\n\n');
  };
  const everything = compose(parts);
  if (full || everything.length <= INSTRUCTIONS_BUDGET) return everything;

  // Over budget: wairon's own text stays, the notice's room is kept first, and
  // each part, in order, is placed while it fits in what is left.
  const room = INSTRUCTIONS_BUDGET - NOTICE_RESERVE - 2;
  const kept: BriefingPart[] = [];
  const dropped: BriefingPart[] = [];
  for (const part of parts) {
    if (compose([...kept, part]).length <= room) kept.push(part);
    else dropped.push(part);
  }
  return compose(kept, droppedNotice(dropped));
}
