import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { loadProjectExtensions } from '../../src/core/extensions.js';
import { execFileSync } from 'child_process';
import { buildServerInstructions, INSTRUCTIONS_BUDGET } from '../../src/core/instructions.js';
import { FULL_BRIEFING_URI } from '../../src/models/pack-instructions.js';

/** How much of the briefing must stand on its own (Codex's guidance). */
const SELF_CONTAINED_HEAD = 512;
import { createMcpServer } from '../../src/mcp/server.js';
import { createScopedServer } from '../../src/server/adapters/mcp.js';

// ---------------------------------------------------------------------------
// MCP server instructions — the entrypoint wairon pushes to a connecting agent.
//
// Three seams:
//   1. wairon's OWN briefing: it is composed at all, names the bound project's
//      governing profile, and points at the skills rather than restating them.
//   2. The pack channel: a pack's `instructions` block is appended under an
//      attributed heading, in pack load order, honouring profile scoping.
//   3. The protocol surface: the REAL factory (and the hosted scoped factory
//      that reuses it) delivers the text on `initialize`, where a client injects
//      it into the agent's system prompt.
// ---------------------------------------------------------------------------

function createTempProject(opts: { packs?: string[]; projectType?: string } = {}) {
  invalidateSpecCache();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-instr-test-'));

  const waiDir = path.join(tempDir, '.wai');
  fs.mkdirSync(waiDir);
  fs.writeFileSync(path.join(waiDir, 'project.yaml'), JSON.stringify({
    schemaVersion: '1.0.0',
    name: 'test-project',
    projectType: opts.projectType ?? 'backend',
    targets: [{ type: 'claude', outputDir: '.claude/agents', enabled: true }],
    rules: {},
    // Hermetic: globally installed packs (~/.wairon/packs) are auto-loaded for
    // every project on the machine, so a developer with a pack installed would
    // otherwise see foreign instruction blocks and skills in these assertions.
    extensions: { useGlobalPacks: false, ...(opts.packs?.length ? { packs: opts.packs } : {}) },
    createdAt: '2026-07-03T10:00:00Z',
    updatedAt: '2026-07-03T10:00:00Z',
  }));

  const specsDir = path.join(waiDir, 'specs');
  for (const d of ['subsystems', 'components', 'interfaces', 'implementations', 'types']) {
    fs.mkdirSync(path.join(specsDir, d), { recursive: true });
  }
  fs.writeFileSync(path.join(specsDir, '.index.yaml'),
    "schemaVersion: 1.0.0\nname: TestSystem\nvision: testing\ncreatedAt: '2026-07-03T10:00:00Z'\nupdatedAt: '2026-07-03T10:00:00Z'\n");

  return {
    writeFile: (rel: string, content: string) => {
      const p = path.join(tempDir, rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, content);
    },
    activate: () => { vi.spyOn(process, 'cwd').mockReturnValue(tempDir); },
    cleanup: () => {
      invalidateSpecCache();
      vi.restoreAllMocks();
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* win file locks */ }
    },
  };
}

async function instructionsOverProtocol(server: ReturnType<typeof createMcpServer>): Promise<string | undefined> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'instructions-test', version: '0.0.1' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client.getInstructions();
}

describe('wairon instructions (the wairon-owned default)', () => {
  it('teaches the SDD model: the tree shape, the authoring order, and the tools', () => {
    const text = buildServerInstructions();
    // The L0→L5 shape — an agent that never read a skill still learns the levels.
    for (const level of ['L0 System', 'L1 Subsystem', 'L2 Component', 'L3 Interface', 'L4 Implementation', 'L5 Narrative']) {
      expect(text).toContain(level);
    }
    // Authoring order + the gate, by tool name.
    expect(text).toContain('sdd_initialize_system');
    expect(text).toContain('sdd_add_subsystem');
    expect(text).toContain('sdd_validate_tree');
    // The tool schemas are the field reference — not this text.
    expect(text).toMatch(/self-describing/i);
  });

  it('names the blocks and patterns the validator accepts, and the retired stereotypes as retired', () => {
    const text = buildServerInstructions();
    const l2 = text.split('\n- **L3 Interface**')[0].split('- **L2 Component**')[1];
    expect(l2).toContain('`Query`');
    expect(l2).toContain('pattern (`Repository`');
    // The UI patterns stay in the vocabulary.
    expect(l2).toContain('`FeatureComponent`');
    expect(l2).toContain('`RouterComponent`');
    // Logic is an Orchestrator bounded by its class; a gateway is a Portal variant.
    expect(l2).toContain('`dependencyClass`');
    expect(l2).toMatch(/`gateway` variant/);
    const retired = '`Specialist` and `Gateway` are retired';
    expect(l2).toContain(retired);
    // Named nowhere else: the briefing never offers them as something to design with.
    expect(text.replace(retired, '')).not.toMatch(/`Specialist`|`Gateway`/);
  });

  it('directs the agent to read sdd-architect BEFORE authoring, by resource uri', () => {
    const text = buildServerInstructions();
    expect(text).toContain('wairon-skill://sdd-architect');
    expect(text).toMatch(/before you design anything/i);
    // Every published skill is reachable, so the pointer list cannot go stale
    // against the skills the server actually serves.
    for (const id of ['sdd-architect', 'sdd-auditor', 'sdd-delegate', 'sdd-implement', 'sdd-narrative']) {
      expect(text).toContain(`wairon-skill://${id}`);
    }
  });

  it('directs delegation through LIVE agent briefs, not generated files', () => {
    const text = buildServerInstructions();
    // The delegation directive: fetch the target's current brief and spawn a
    // scoped subagent from it — a re-lock never requires a session restart.
    expect(text).toContain('sdd_get_agent_brief');
    expect(text).toContain('wairon-agent://');
    expect(text).toContain('wairon-skill://sdd-delegate');
  });

  it('names the governing profile of the BOUND project', () => {
    const proj = createTempProject({ projectType: 'frontend-reactive' });
    proj.activate();
    try {
      expect(buildServerInstructions()).toContain('`frontend-reactive`');
    } finally { proj.cleanup(); }
  });

  it('never throws and names no profile when the project has no configuration at all', () => {
    // No .wai/project.yaml — not even .wai/ — unlike createTempProject above.
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-instr-noconfig-'));
    invalidateSpecCache();
    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(tempDir);
    try {
      const text = buildServerInstructions();
      // Still composes wairon's own briefing rather than degrading to silence.
      expect(text).toContain('# wairon — Spec-Driven Development (SDD)');
      // No governing profile to name, so the generic phrasing stands instead of
      // a `` `<profile>` `` mention.
      expect(text).toMatch(/validated against the project's configured profile/);
      expect(text).toContain("None — only wairon's built-in doctrine applies.");
    } finally {
      cwdSpy.mockRestore();
      invalidateSpecCache();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('stays a map, not a copy of the skills — pointer-heavy and bounded', () => {
    // Hermetic on purpose: pack skills and pack blocks legitimately add length,
    // so the ceiling is measured against wairon's own briefing — with room left
    // under the host budget for practices and pack blocks.
    const proj = createTempProject();
    proj.activate();
    try {
      // At least 700 characters stay free for pack blocks.
      expect(buildServerInstructions().length).toBeLessThan(INSTRUCTIONS_BUDGET - 700);
    } finally { proj.cleanup(); }
  });

  it('opens with 512 characters that stand on their own: what wairon is, the first call, where the skills are', () => {
    const head = buildServerInstructions().slice(0, SELF_CONTAINED_HEAD);
    expect(head).toContain('spec tree');
    expect(head).toContain('`sdd_get_status`');
    expect(head).toContain('wairon-skill://sdd-architect');
    expect(head).toContain('`sdd_*` tools');
    // The opening ends inside the window, not cut mid-sentence.
    expect(head).toContain('never run the `wairon` CLI.');
  });
});

describe('the briefing fits what hosts deliver (4,096 characters)', () => {
  const REPO_ROOT = path.resolve(__dirname, '..', '..');
  const TSX_CLI = path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const WAIRON_CLI = path.join(REPO_ROOT, 'src', 'cli', 'index.ts');

  it('a default `wairon init` project (yagni-by-phase selected) composes within the budget, dropping nothing', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-instr-init-'));
    try {
      execFileSync(process.execPath, [TSX_CLI, WAIRON_CLI, 'init', '--yes'], {
        cwd: tempDir, timeout: 180_000, stdio: 'ignore',
      });
      invalidateSpecCache();
      vi.spyOn(process, 'cwd').mockReturnValue(tempDir);
      const text = buildServerInstructions();
      expect(text).toContain('`yagni-by-phase`');
      expect(text.length).toBeLessThanOrEqual(INSTRUCTIONS_BUDGET);
      expect(text).not.toContain('## Not shown here');
      for (const id of ['sdd-architect', 'sdd-auditor', 'sdd-delegate', 'sdd-implement', 'sdd-narrative', 'sdd-review']) {
        expect(text).toContain(`wairon-skill://${id}`);
      }
      expect(text).toContain('## Delegating implementation');
      expect(text).toContain('## Facts to state, not guess');
    } finally {
      vi.restoreAllMocks();
      invalidateSpecCache();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }, 180_000);

  /** A pack publishing `count` skills, with an instructions block, and a second pack with a block. */
  function skillPacks(count: number) {
    const proj = createTempProject({ packs: ['.wai/packs/skillful', '.wai/packs/tail.yaml'] });
    const entries = Array.from({ length: count }, (_, i) => `  - id: skill-${i}\n    source: skills/skill-${i}/SKILL.md\n`).join('');
    proj.writeFile('.wai/packs/skillful/pack.yaml', `name: skillful\nversion: 1.0.0\ninstructions: Skillful pack delta.\nskills:\n${entries}`);
    for (let i = 0; i < count; i++) {
      proj.writeFile(`.wai/packs/skillful/skills/skill-${i}/SKILL.md`, `---\nname: Skill ${i}\ndescription: Platform guidance number ${i} for implementing components on the skillful platform. Use when building.\n---\nbody`);
    }
    proj.writeFile('.wai/packs/tail.yaml', 'name: tail\ninstructions: Tail pack delta.\n');
    return proj;
  }

  for (const count of [7, 14, 50]) {
    it(`holds the budget with ${count} pack skills, the notice inside it, wairon's own pointers kept`, () => {
      const proj = skillPacks(count);
      proj.activate();
      try {
        const text = buildServerInstructions();
        expect(text.length).toBeLessThanOrEqual(INSTRUCTIONS_BUDGET);
        for (const id of ['sdd-architect', 'sdd-auditor', 'sdd-delegate', 'sdd-implement', 'sdd-narrative', 'sdd-review']) {
          expect(text).toContain(`wairon-skill://${id}`);
        }
        // Pack skills are pointed at while they fit, in order, under their own heading.
        expect(text).toContain('## Pack skills (MCP resources)');
        expect(text).toContain('wairon-skill://skillful-skill-0`');
        const full = buildServerInstructions(true);
        expect(full).toContain(`wairon-skill://skillful-skill-${count - 1}\``);
        if (text !== full) {
          // What was left out is named, and the notice ends the briefing whole.
          expect(text.trimEnd().endsWith(`\`${FULL_BRIEFING_URI}\`.`)).toBe(true);
          expect(text).toContain('## Not shown here');
        }
      } finally { proj.cleanup(); }
    });
  }

  it('holds the budget for a 900-character pack name, the name cut where it is interpolated', () => {
    const name = `p${'x'.repeat(899)}`;
    const proj = createTempProject({ packs: ['.wai/packs/long.yaml'] });
    proj.writeFile('.wai/packs/long.yaml', `name: ${name}\ninstructions: Long-named pack delta.\n`);
    proj.activate();
    try {
      const text = buildServerInstructions();
      expect(text.length).toBeLessThanOrEqual(INSTRUCTIONS_BUDGET);
      expect(text).not.toContain(name);
      expect(text).toContain(`\`${name.slice(0, 47)}…\``);
      expect(text).toContain('Long-named pack delta.');
    } finally { proj.cleanup(); }
  });

  it('holds the budget for 60 packs with long names, each with a block and skills', () => {
    const packs = Array.from({ length: 60 }, (_, i) => `.wai/packs/p${i}`);
    const proj = createTempProject({ packs });
    for (let i = 0; i < 60; i++) {
      const name = `pack-${i}-${'n'.repeat(300)}`;
      proj.writeFile(`.wai/packs/p${i}/pack.yaml`, `name: ${name}\nversion: 1.0.0\ninstructions: Delta of pack ${i}.\nskills:\n  - id: s${i}\n    source: skills/s${i}/SKILL.md\n`);
      proj.writeFile(`.wai/packs/p${i}/skills/s${i}/SKILL.md`, `---\nname: ${'T'.repeat(500)}\ndescription: ${'D'.repeat(500)}\n---\nbody`);
    }
    proj.activate();
    try {
      const text = buildServerInstructions();
      expect(text.length).toBeLessThanOrEqual(INSTRUCTIONS_BUDGET);
      expect(text).toMatch(/and \d+ more — enforced by the same gate/);
      for (const id of ['sdd-architect', 'sdd-review']) expect(text).toContain(`wairon-skill://${id}`);
      expect(text.trimEnd().endsWith(`\`${FULL_BRIEFING_URI}\`.`)).toBe(true);
    } finally { proj.cleanup(); }
  });

  it('with 50 pack skills, counts the pointers it leaves out rather than naming each', () => {
    const proj = skillPacks(50);
    proj.activate();
    try {
      const text = buildServerInstructions();
      expect(text).not.toContain('wairon-skill://skillful-skill-49`');
      const notice = text.slice(text.indexOf('## Not shown here'));
      expect(notice).toMatch(/\d+ pack skill pointers \(resources\/list lists every skill\)/);
      expect(notice.length).toBeLessThan(400);
    } finally { proj.cleanup(); }
  });

  it('pack blocks take what is left in load order; one that does not fit is named, and the full text is served', async () => {
    const big = 'A long platform delta. '.repeat(120); // ~2,760 characters
    const proj = createTempProject({ packs: ['.wai/packs/small.yaml', '.wai/packs/big.yaml', '.wai/packs/tail.yaml'] });
    proj.writeFile('.wai/packs/small.yaml', 'name: small\ninstructions: Small pack delta.\n');
    proj.writeFile('.wai/packs/big.yaml', `name: big\ninstructions: ${big}\n`);
    proj.writeFile('.wai/packs/tail.yaml', 'name: tail\ninstructions: Tail pack delta.\n');
    proj.activate();
    try {
      const text = buildServerInstructions();
      expect(text.length).toBeLessThanOrEqual(INSTRUCTIONS_BUDGET);
      // wairon's own map always stays: the skill pointers are never what is cut.
      expect(text).toContain('wairon-skill://sdd-review');
      // The parts that fit stay, in load order, around the one that does not.
      expect(text).toContain('Small pack delta.');
      expect(text).toContain('Tail pack delta.');
      expect(text.indexOf('## From pack "small"')).toBeLessThan(text.indexOf('## From pack "tail"'));
      expect(text).not.toContain('A long platform delta.');
      // The closing notice names what was left out and where it is.
      const notice = text.slice(text.indexOf('## Not shown here'));
      expect(notice).toContain('pack "big"');
      expect(notice).toContain(FULL_BRIEFING_URI);
      expect(text.trimEnd().endsWith(`\`${FULL_BRIEFING_URI}\`.`)).toBe(true);

      // The full text carries everything, and the server serves it at that URI.
      const fullText = buildServerInstructions(true);
      expect(fullText).toContain('A long platform delta.');
      expect(fullText).not.toContain('## Not shown here');
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'instructions-test', version: '0.0.1' });
      await Promise.all([createMcpServer().connect(serverTransport), client.connect(clientTransport)]);
      expect(client.getInstructions()).toBe(text);
      const listed = await client.listResources();
      expect(listed.resources.map((r) => r.uri)).toContain(FULL_BRIEFING_URI);
      const read = await client.readResource({ uri: FULL_BRIEFING_URI });
      expect((read.contents[0] as { text: string }).text).toBe(fullText);
    } finally { proj.cleanup(); }
  });
});

const PACK_WITH_INSTRUCTIONS = `name: appenser
version: 1.2.0
instructions: >-
  Specs in this project stay target-agnostic. Make.com mechanics (method
  selector, JSON argument envelope, Router branches, blueprint patches) never
  enter a spec.
`;

const SCOPED_PACK = `name: scopedpack
profiles:
  make-automation:
    family: neutral
instructions:
  - text: Applies only under the make-automation profile.
    profile: [make-automation]
  - text: Applies to every project this pack governs.
`;

describe('pack-contributed instructions (the pack channel)', () => {
  it('loads a scalar instructions block with pack provenance', () => {
    const proj = createTempProject({ packs: ['.wai/packs/appenser.yaml'] });
    proj.writeFile('.wai/packs/appenser.yaml', PACK_WITH_INSTRUCTIONS);
    proj.activate();
    try {
      const ext = loadProjectExtensions();
      expect(ext.instructions).toHaveLength(1);
      expect(ext.instructions[0].pack).toBe('appenser');
      expect(ext.instructions[0].text).toContain('target-agnostic');
      expect(ext.instructions[0].profile).toBeUndefined();
    } finally { proj.cleanup(); }
  });

  it('appends the block to wairon\'s own text under an attributed heading', () => {
    const proj = createTempProject({ packs: ['.wai/packs/appenser.yaml'] });
    proj.writeFile('.wai/packs/appenser.yaml', PACK_WITH_INSTRUCTIONS);
    proj.activate();
    try {
      const text = buildServerInstructions();
      expect(text).toContain('## From pack "appenser"');
      expect(text).toContain('target-agnostic');
      // Appended AFTER wairon's own briefing — the pack adjusts the default, it
      // does not replace or precede it.
      expect(text.indexOf('# wairon — Spec-Driven Development')).toBeLessThan(text.indexOf('## From pack "appenser"'));
      // And the pack is reported as governing this project.
      expect(text).toContain('`appenser`');
    } finally { proj.cleanup(); }
  });

  it('honours profile scoping: withholds a block whose profile is not governing', () => {
    const proj = createTempProject({ packs: ['.wai/packs/scoped.yaml'], projectType: 'backend' });
    proj.writeFile('.wai/packs/scoped.yaml', SCOPED_PACK);
    proj.activate();
    try {
      const text = buildServerInstructions();
      expect(text).not.toContain('Applies only under the make-automation profile.');
      expect(text).toContain('Applies to every project this pack governs.');
    } finally { proj.cleanup(); }
  });

  it('includes a scoped block once its profile IS governing', () => {
    const proj = createTempProject({ packs: ['.wai/packs/scoped.yaml'], projectType: 'make-automation' });
    proj.writeFile('.wai/packs/scoped.yaml', SCOPED_PACK);
    proj.activate();
    try {
      const text = buildServerInstructions();
      expect(text).toContain('Applies only under the make-automation profile.');
      expect(text).toContain('Applies to every project this pack governs.');
    } finally { proj.cleanup(); }
  });

  it('appends multiple packs in LOAD order (project.yaml order is precedence)', () => {
    const proj = createTempProject({ packs: ['.wai/packs/first.yaml', '.wai/packs/second.yaml'] });
    proj.writeFile('.wai/packs/first.yaml', 'name: first\ninstructions: First pack delta.\n');
    proj.writeFile('.wai/packs/second.yaml', 'name: second\ninstructions: Second pack delta.\n');
    proj.activate();
    try {
      const text = buildServerInstructions();
      expect(text.indexOf('## From pack "first"')).toBeLessThan(text.indexOf('## From pack "second"'));
    } finally { proj.cleanup(); }
  });

  it('reports no packs and appends nothing when none are declared', () => {
    const proj = createTempProject();
    proj.activate();
    try {
      const text = buildServerInstructions();
      expect(text).not.toContain('## From pack');
      expect(text).toMatch(/None — only wairon's built-in doctrine applies\./);
    } finally { proj.cleanup(); }
  });
});

describe('instructions over the MCP protocol', () => {
  it('the real stdio factory delivers instructions on initialize', async () => {
    const instructions = await instructionsOverProtocol(createMcpServer());
    expect(instructions).toBeTruthy();
    expect(instructions).toContain('wairon-skill://sdd-architect');
  });

  it('the hosted scoped factory delivers them too', async () => {
    const instructions = await instructionsOverProtocol(createScopedServer());
    expect(instructions).toBeTruthy();
    expect(instructions).toContain('Spec-Driven Development');
  });
});
