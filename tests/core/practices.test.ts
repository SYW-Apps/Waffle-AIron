import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import * as portal from '../../src/core/index.js';
import { setProjectRoot, runWithProjectBinding } from '../../src/utils/fs.js';
import { parse as parseYaml } from 'yaml';
import { projectConfigRepositoryAt } from '../../src/config/project-config.js';
import { loadProjectExtensions } from '../../src/core/extensions.js';
import { buildServerInstructions } from '../../src/core/instructions.js';
import { composeAgentBrief } from '../../src/core/agent_resolver.js';
import { guideBody } from '../../src/utils/ai-guide.js';
import { resolvePractices } from '../../src/models/practices.js';
import { createMcpServer } from '../../src/mcp/server.js';
import { WAIRON_MAJOR } from '../../src/config/defaults.js';

// ---------------------------------------------------------------------------
// Practices: declared by packs, selected per scope in project.yaml, picked per
// session with sdd_use_practices, and delivered through the guide, the
// briefs and the server instructions.
// ---------------------------------------------------------------------------

const PACK = `name: craft
practices:
  - id: test-first
    description: Write the failing test before the code.
    guidance: Write a failing test for each method before implementing it.
  - id: lean-scope
    description: Build only what has a caller.
    guidance: Build nothing without a caller.
  - id: security-review
    description: Review for security before approval.
    guidance: Check every input boundary for validation and authorization.
`;

function createTempProject(practices?: Record<string, unknown>, packs: string[] = ['.wai/packs/craft.yaml']) {
  invalidateSpecCache();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-practices-test-'));
  const waiDir = path.join(tempDir, '.wai');
  fs.mkdirSync(waiDir);
  fs.writeFileSync(path.join(waiDir, 'project.yaml'), JSON.stringify({
    schemaVersion: '1.0.0',
    name: 'test-project',
    waironMajor: WAIRON_MAJOR,
    projectType: 'backend',
    targets: [{ type: 'claude', outputDir: '.claude/agents', enabled: true }],
    rules: {},
    extensions: { useGlobalPacks: false, packs },
    ...(practices ? { practices } : {}),
    createdAt: '2026-11-06T10:00:00Z',
    updatedAt: '2026-11-06T10:00:00Z',
  }));
  const specsDir = path.join(waiDir, 'specs');
  for (const d of ['subsystems', 'components', 'interfaces', 'implementations', 'types']) {
    fs.mkdirSync(path.join(specsDir, d), { recursive: true });
  }
  const stamp = "createdAt: '2026-11-06T10:00:00Z'\nupdatedAt: '2026-11-06T10:00:00Z'";
  const writeSpec = (folder: string, name: string, content: string) => {
    fs.writeFileSync(path.join(specsDir, folder, `${name}.yaml`), `${content}\n${stamp}\n`);
  };
  fs.writeFileSync(path.join(specsDir, '.index.yaml'), `schemaVersion: 1.0.0\nname: TestSystem\nvision: testing\n${stamp}\n`);
  writeSpec('subsystems', 'payments', 'schemaVersion: 1.0.0\nid: payments\nname: payments\ndescription: d\nparentSystem: TestSystem');
  for (const id of ['ledger', 'checkout']) {
    writeSpec('components', id, `id: ${id}\nname: ${id}\ndescription: d\nsubsystem: payments\ncomponentType: Orchestrator`);
    writeSpec('interfaces', `i${id}`, `id: i${id}\nname: I${id}\ndescription: d\ncomponent: ${id}\nmethods: []`);
    writeSpec('implementations', `${id}_impl`, `id: ${id}_impl\nname: ${id}\ndescription: d\ncontract: i${id}\nsourcePath: src/${id}.ts\nmethods: []`);
  }
  const writeFile = (rel: string, content: string) => {
    const p = path.join(tempDir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  };
  writeFile('.wai/packs/craft.yaml', PACK);
  return {
    writeFile,
    activate: () => { vi.spyOn(process, 'cwd').mockReturnValue(tempDir); },
    cleanup: () => {
      invalidateSpecCache();
      vi.restoreAllMocks();
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* win file locks */ }
    },
  };
}

async function connect(): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'practices-test', version: '0.0.1' });
  await Promise.all([createMcpServer().connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

function textOf(result: unknown): string {
  return ((result as { content: { type: string; text: string }[] }).content ?? []).map((c) => c.text).join('\n');
}

describe('resolvePractices', () => {
  it('applies family before project, and a project drop removes a family entry', () => {
    expect(resolvePractices({ family: ['a', 'b'], use: ['!a', 'c'] })).toEqual(['b', 'c']);
    expect(resolvePractices({ family: ['a'], use: ['a', 'c'] })).toEqual(['a', 'c']);
  });

  it('applies project, subsystem, component, role and session in order; an id adds once and `!id` drops', () => {
    const selection = {
      use: ['lean-scope', 'test-first'],
      subsystems: { payments: ['security-review'] },
      components: { ledger: ['!lean-scope'] },
      roles: { reviewer: ['!test-first'] },
    };
    expect(resolvePractices(selection)).toEqual(['lean-scope', 'test-first']);
    expect(resolvePractices(selection, { subsystem: 'payments', component: 'ledger' })).toEqual(['test-first', 'security-review']);
    expect(resolvePractices(selection, { subsystem: 'payments', component: 'ledger', role: 'reviewer' })).toEqual(['security-review']);
    expect(resolvePractices(selection, { session: ['lean-scope', 'test-first'] })).toEqual(['lean-scope', 'test-first']);
    expect(resolvePractices(undefined, { session: ['!lean-scope', 'test-first'] })).toEqual(['test-first']);
  });
});

describe('practices loading', () => {
  it('a practice id a later pack declares again is left out and reported', () => {
    const proj = createTempProject(undefined, ['.wai/packs/craft.yaml', '.wai/packs/other.yaml']);
    proj.writeFile('.wai/packs/other.yaml', 'name: other\npractices:\n  - id: test-first\n    description: d\n    guidance: g\n');
    proj.activate();
    try {
      const ext = loadProjectExtensions();
      expect(ext.practices.filter((p) => p.id === 'test-first').map((p) => p.pack)).toEqual(['craft']);
      expect(ext.errors.some((e) => e.includes('"test-first"') && e.includes('craft'))).toBe(true);
    } finally { proj.cleanup(); }
  });
});

describe('practices delivery', () => {
  const selection = {
    use: ['lean-scope'],
    subsystems: { payments: ['security-review'] },
    components: { ledger: ['!lean-scope', 'test-first'] },
  };

  it('the local guide carries the project\'s own practices; the global guide none', () => {
    const proj = createTempProject(selection);
    proj.activate();
    try {
      const local = guideBody('local');
      expect(local).toContain('## Practice "lean-scope" (pack "craft")');
      expect(local).toContain('Build nothing without a caller.');
      expect(local).not.toContain('Practice "security-review"');
      expect(guideBody('global')).not.toContain('## Practice');
    } finally { proj.cleanup(); }
  });

  it('a brief carries the practices in force for its subsystem and component, in order, before the project guidance', () => {
    const proj = createTempProject(selection);
    proj.writeFile('.wai/agents/ledger.md', 'Ledger guidance.');
    proj.activate();
    try {
      const ledger = composeAgentBrief('ledger').instructions;
      expect(ledger).not.toContain('Practice "lean-scope"');
      expect(ledger.indexOf('Practice "security-review"')).toBeGreaterThan(-1);
      expect(ledger.indexOf('Practice "security-review"')).toBeLessThan(ledger.indexOf('Practice "test-first"'));
      expect(ledger.indexOf('Practice "test-first"')).toBeLessThan(ledger.indexOf('## Project guidance'));

      const checkout = composeAgentBrief('checkout').instructions;
      expect(checkout).toContain('Practice "lean-scope"');
      expect(checkout).toContain('Practice "security-review"');
      expect(checkout).not.toContain('Practice "test-first"');
    } finally { proj.cleanup(); }
  });

  it('a brief carries the session\'s picks after the project\'s selection', () => {
    const proj = createTempProject(selection);
    proj.activate();
    try {
      const brief = composeAgentBrief('checkout', ['!security-review', 'test-first']).instructions;
      expect(brief).toContain('Practice "lean-scope"');
      expect(brief).not.toContain('Practice "security-review"');
      expect(brief).toContain('Practice "test-first"');
    } finally { proj.cleanup(); }
  });

  it('the server instructions name the project\'s practices and the session tool', () => {
    const proj = createTempProject(selection);
    proj.activate();
    try {
      const text = buildServerInstructions();
      expect(text).toContain('## Practices');
      expect(text).toContain('`lean-scope`');
      expect(text).toContain('sdd_use_practices');
    } finally { proj.cleanup(); }
    const bare = createTempProject(undefined, []);
    bare.activate();
    try {
      // Only the practice wairon ships is declared, and this project selects none.
      expect(buildServerInstructions()).toContain('This project selects no practice for itself.');
    } finally { bare.cleanup(); }
  });
});

describe('sdd_use_practices', () => {
  it('lists, adds and drops for the session; later briefs carry the picks; project.yaml is untouched', async () => {
    const proj = createTempProject({ use: ['lean-scope'] });
    proj.activate();
    try {
      const client = await connect();
      const listed = JSON.parse(textOf(await client.callTool({ name: 'sdd_use_practices', arguments: {} })));
      expect(listed.available.map((p: { id: string }) => p.id)).toEqual(['yagni-by-phase', 'test-first', 'lean-scope', 'security-review']);
      expect(listed.project).toEqual(['lean-scope']);
      expect(listed.inForce).toEqual(['lean-scope']);
      expect(listed.remembered).toBe(true);

      const picked = JSON.parse(textOf(await client.callTool({ name: 'sdd_use_practices', arguments: { add: ['test-first'], drop: ['lean-scope'] } })));
      expect(picked.session).toEqual(['test-first', '!lean-scope']);
      expect(picked.inForce).toEqual(['test-first']);
      expect(picked.guidance).toContain('## Practice "test-first" (pack "craft")');

      const brief = textOf(await client.callTool({ name: 'sdd_get_agent_brief', arguments: { agentId: 'checkout' } }));
      expect(brief).toContain('Practice \\"test-first\\"');
      expect(brief).not.toContain('Practice \\"lean-scope\\"');
    } finally { proj.cleanup(); }
  });

  it('refuses a practice no loaded pack declares and changes nothing', async () => {
    const proj = createTempProject();
    proj.activate();
    try {
      const client = await connect();
      const refused = await client.callTool({ name: 'sdd_use_practices', arguments: { add: ['pair-programming'] } });
      expect((refused as { isError?: boolean }).isError).toBe(true);
      expect(textOf(refused)).toContain('"pair-programming"');
      const after = JSON.parse(textOf(await client.callTool({ name: 'sdd_use_practices', arguments: {} })));
      expect(after.session).toEqual([]);
    } finally { proj.cleanup(); }
  });
});

// ---------------------------------------------------------------------------
// Slots: the texts a practice puts into the built-in skills reach a brief where its
// component resolves them differently from the project, and sdd_get_status where the
// skill text an agent reads does not carry them.
// ---------------------------------------------------------------------------

const SLOT_PACK = `name: slotty
practices:
  - id: lean-code
    description: Build only the design.
    fills:
      - skill: sdd-implement
        slot: code-economy
        mode: replace
        text: Build exactly the design, nothing else.
  - id: loud-talk
    description: Discuss loudly.
    fills:
      - skill: sdd-architect
        slot: discussion
        mode: append
        text: Raise your voice for every trade-off.
`;

const slotProject = (practices?: Record<string, unknown>) => {
  const proj = createTempProject(practices, ['.wai/packs/craft.yaml', '.wai/packs/slotty.yaml']);
  proj.writeFile('.wai/packs/slotty.yaml', SLOT_PACK);
  return proj;
};

describe('slot overrides in a brief', () => {
  it('adds nothing where the component resolves the slots as the project does', () => {
    const proj = slotProject({ use: ['lean-code'] });
    proj.activate();
    try {
      expect(composeAgentBrief('ledger').instructions).not.toContain('For this component');
      expect(composeAgentBrief('checkout').instructions).not.toContain('For this component');
    } finally { proj.cleanup(); }
  });

  it('carries the text a component resolves where it differs from the project level, headed as an override', () => {
    const proj = slotProject({ components: { ledger: ['lean-code'] } });
    proj.writeFile('.wai/agents/ledger.md', 'Ledger guidance.');
    proj.activate();
    try {
      const ledger = composeAgentBrief('ledger').instructions;
      const at = ledger.indexOf('## For this component: slot "code-economy" of sdd-implement');
      expect(at).toBeGreaterThan(-1);
      expect(ledger).toContain('takes the place of what the sdd-implement skill holds');
      expect(ledger).toContain('Build exactly the design, nothing else.');
      expect(at).toBeLessThan(ledger.indexOf('## Project guidance'));
      expect(composeAgentBrief('checkout').instructions).not.toContain('For this component');
    } finally { proj.cleanup(); }
  });

  it('carries the default where a component drops what the project selects', () => {
    const proj = slotProject({ use: ['lean-code'], components: { ledger: ['!lean-code'] } });
    proj.activate();
    try {
      const ledger = composeAgentBrief('ledger').instructions;
      expect(ledger).toContain('## For this component: slot "code-economy" of sdd-implement');
      expect(ledger).toContain('Write clear code that does what the design says.');
      expect(ledger).not.toContain('Build exactly the design, nothing else.');
    } finally { proj.cleanup(); }
  });
});

describe('Practices in force in sdd_get_status', () => {
  it('lists a session pick the installed skills do not carry, whole, in the summary', async () => {
    const proj = slotProject({ use: ['lean-code'] });
    proj.activate();
    try {
      const client = await connect();
      // The project-level fill is in the installed skills: nothing to list.
      expect(textOf(await client.callTool({ name: 'sdd_get_status', arguments: {} }))).not.toContain('Practices in force');

      await client.callTool({ name: 'sdd_use_practices', arguments: { add: ['loud-talk'] } });
      const status = textOf(await client.callTool({ name: 'sdd_get_status', arguments: {} }));
      expect(status).toContain('Practices in force');
      expect(status).toContain('slot "discussion" of sdd-architect');
      expect(status).toContain('Raise your voice for every trade-off.');
      expect(status).not.toContain('Build exactly the design, nothing else.');

      await client.callTool({ name: 'sdd_use_practices', arguments: { drop: ['lean-code'] } });
      const dropped = textOf(await client.callTool({ name: 'sdd_get_status', arguments: {} }));
      expect(dropped).toContain('slot "code-economy" of sdd-implement');
      expect(dropped).toContain('Write clear code that does what the design says.');
    } finally { proj.cleanup(); }
  });
});

describe('sdd_configure_project usePractices', () => {
  it('appends each missing entry to practices.use, creating the section, and moves no approval part', async () => {
    const proj = createTempProject(undefined, ['.wai/packs/craft.yaml']);
    proj.activate();
    try {
      const client = await connect();
      const dry = await client.callTool({ name: 'sdd_configure_project', arguments: { usePractices: ['lean-scope'], dryRun: true } });
      expect(textOf(dry)).toContain('Dry run');
      const first = await client.callTool({ name: 'sdd_configure_project', arguments: { usePractices: ['lean-scope', 'test-first'] } });
      expect(textOf(first)).toContain('The change moves nothing the lock approves.');
      const again = await client.callTool({ name: 'sdd_configure_project', arguments: { usePractices: ['test-first', 'security-review'] } });
      const after = (again as { structuredContent?: { after?: { practices?: { use?: string[] } } } }).structuredContent?.after;
      expect(after?.practices?.use).toEqual(['lean-scope', 'test-first', 'security-review']);
    } finally { proj.cleanup(); }
  });
});

describe('practices.family: inherited at load, never written', () => {
  const stamp = '2026-09-11T10:00:00Z';
  const dirs: string[] = [];
  afterEach(() => {
    setProjectRoot(null);
    invalidateSpecCache();
    for (const d of dirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* win locks */ } }
  });

  /** Write a project's configuration at `dir`, with its practices.use and the members it declares. */
  const writeProject = (dir: string, use: string[] | undefined, members?: Record<string, string>): void => {
    fs.mkdirSync(path.join(dir, '.wai', 'specs'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.wai', 'project.yaml'), JSON.stringify({
      schemaVersion: '1.0.0', name: path.basename(dir), projectType: 'backend', rules: {}, createdAt: stamp, updatedAt: stamp,
      ...(use ? { practices: { use } } : {}),
      ...(members ? { members } : {}),
    }));
  };
  const familyRoot = (): string => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-family-practices-'));
    dirs.push(root);
    return root;
  };
  const loadAt = (dir: string) => {
    invalidateSpecCache();
    setProjectRoot(dir);
    return portal.practiceSelection();
  };
  const configAt = (dir: string) => {
    invalidateSpecCache();
    setProjectRoot(dir);
    return portal.loadProjectConfig();
  };

  it('a standalone project reads exactly as its file says: no family list', () => {
    const root = familyRoot();
    writeProject(root, ['lean-scope']);
    expect(loadAt(root)).toEqual({ use: ['lean-scope'] });
  });

  it.each([['./packages/auth/builtin'], ['packages/auth/builtin']])('a member declared as %s inherits the parent practices.use', (declared) => {
    const root = familyRoot();
    writeProject(root, ['lean-scope', 'test-first'], { builtin: declared });
    const member = path.join(root, 'packages', 'auth', 'builtin');
    writeProject(member, ['security-review']);
    const selection = loadAt(member);
    expect(selection?.family).toEqual(['lean-scope', 'test-first']);
    expect(selection?.use).toEqual(['security-review']);
    // Resolved: the family's entries first, then the member's own.
    expect(resolvePractices(selection ?? undefined)).toEqual(['lean-scope', 'test-first', 'security-review']);
    // The plain configuration read (what the owner's gate reads) carries no family.
    expect(configAt(member)?.practices).toEqual({ use: ['security-review'] });
  });

  it('a member with no practices of its own still inherits', () => {
    const root = familyRoot();
    writeProject(root, ['lean-scope'], { core: './core' });
    writeProject(path.join(root, 'core'), undefined);
    expect(loadAt(path.join(root, 'core'))).toEqual({ family: ['lean-scope'] });
  });

  it('a two-level chain collects each project\'s entries outermost first, and a drop in the middle removes one below', () => {
    const root = familyRoot();
    writeProject(root, ['x', 'y'], { core: './core' });
    const core = path.join(root, 'core');
    writeProject(core, ['!x', 'z'], { transpiler: './transpiler' });
    const transpiler = path.join(core, 'transpiler');
    writeProject(transpiler, ['w']);
    const selection = loadAt(transpiler);
    expect(selection?.family).toEqual(['x', 'y', '!x', 'z']);
    expect(resolvePractices(selection ?? undefined)).toEqual(['y', 'z', 'w']);
    // The middle project sees only the root above it.
    expect(loadAt(core)?.family).toEqual(['x', 'y']);
  });

  it('the store never writes practices.family to the member\'s own project.yaml', () => {
    const root = familyRoot();
    writeProject(root, ['lean-scope'], { core: './core' });
    const core = path.join(root, 'core');
    writeProject(core, ['test-first']);
    const selection = loadAt(core)!;
    expect(selection.family).toEqual(['lean-scope']);
    const config = { ...configAt(core)!, practices: selection };
    // A write of the loaded configuration (family included) drops the inherited list.
    const fresh = familyRoot();
    projectConfigRepositoryAt(fresh).create(config);
    const stored = parseYaml(fs.readFileSync(path.join(fresh, '.wai', 'project.yaml'), 'utf8')) as { practices?: Record<string, unknown> };
    expect(stored.practices).toEqual({ use: ['test-first'] });
  });

  it('a request whose binding denies parent reach inherits nothing, and one bounded at the member reads nothing above it', () => {
    const root = familyRoot();
    writeProject(root, ['lean-scope'], { core: './core' });
    const core = path.join(root, 'core');
    writeProject(core, ['test-first']);
    invalidateSpecCache();
    expect(runWithProjectBinding(core, { topRoot: root, parentReach: false }, () => portal.practiceSelection())).toEqual({ use: ['test-first'] });
    expect(runWithProjectBinding(core, { topRoot: core, parentReach: true }, () => portal.practiceSelection())).toEqual({ use: ['test-first'] });
    expect(runWithProjectBinding(core, { topRoot: root, parentReach: true }, () => portal.practiceSelection())).toEqual({ use: ['test-first'], family: ['lean-scope'] });
  });

  it('a family key written in project.yaml is never read', () => {
    const root = familyRoot();
    writeProject(root, undefined);
    const file = path.join(root, '.wai', 'project.yaml');
    const written = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(file, JSON.stringify({ ...written, practices: { use: ['a'], family: ['b'] } }));
    expect(loadAt(root)).toEqual({ use: ['a'] });
  });
});
