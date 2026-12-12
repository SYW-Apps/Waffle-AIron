import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { validateProject } from '../../src/core/validation.js';
import { invalidateSpecCache } from '../../src/core/specs.js';

// ---------------------------------------------------------------------------
// Integration conformance (docs/design/integration-conformance.md §4): the
// committed sim harness must EXIST and WIRE the real modules; execution is
// CI's job. MISSING_INTEGRATION_SIM activates per subsystem on first simPath.
// ---------------------------------------------------------------------------

function createTempProject() {
  invalidateSpecCache();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-intconf-test-'));

  const waiDir = path.join(tempDir, '.wai');
  fs.mkdirSync(waiDir);
  fs.writeFileSync(path.join(waiDir, 'project.yaml'), JSON.stringify({
    schemaVersion: '1.0.0',
    name: 'test-project',
    targets: [{ type: 'claude', outputDir: '.claude/agents', enabled: true }],
    rules: {},
  }));

  const specsDir = path.join(waiDir, 'specs');
  for (const d of ['subsystems', 'components', 'interfaces', 'implementations', 'types']) {
    fs.mkdirSync(path.join(specsDir, d), { recursive: true });
  }

  const stamp = "createdAt: '2026-07-19T10:00:00Z'\nupdatedAt: '2026-07-19T10:00:00Z'";
  const writeSpec = (type: string, name: string, content: string) => {
    const filePath = type === 'system'
      ? path.join(specsDir, '.index.yaml')
      : path.join(specsDir, `${type}s`, `${name}.yaml`);
    fs.writeFileSync(filePath, `${content}\n${stamp}\n`);
  };

  writeSpec('system', 'system', 'schemaVersion: 1.0.0\nname: TestSystem\nvision: testing');
  writeSpec('subsystem', 'sub-a', 'schemaVersion: 1.0.0\nid: sub-a\nname: SubA\ndescription: d\nparentSystem: TestSystem');

  return {
    tempDir,
    writeSpec,
    /** One catalogue entry, `<id>.yaml` in the project's default catalogue folder. */
    catalogue: (id: string) => {
      fs.mkdirSync(path.join(waiDir, 'catalogue'), { recursive: true });
      fs.writeFileSync(path.join(waiDir, 'catalogue', `${id}.yaml`), `id: ${id}\nname: ${id}\nkind: api\n`);
    },
    component: (id: string, type: string, extra = '') =>
      writeSpec('component', id, `schemaVersion: 1.0.0\nid: ${id}\nname: ${id}\ndescription: d\nsubsystem: sub-a\ncomponentType: ${type}\n${extra}`),
    wire: (compId: string, file: string, extraImpl = '') => {
      const m = `run${compId.replace(/-/g, '')}`;
      writeSpec('interface', `i${compId}`, [
        'schemaVersion: 1.0.0',
        `id: i${compId}`,
        `name: I${compId}`,
        'description: contract',
        `component: ${compId}`,
        'methods:',
        `  - name: ${m}`,
        '    description: does its one thing, carefully and observably',
        `    signature: "${m}(): void"`,
        '    returns: "void"',
      ].join('\n'));
      writeSpec('implementation', `impl-${compId}`, `schemaVersion: 1.0.0\nid: impl-${compId}\nname: Impl${compId}\ndescription: impl\ncontract: i${compId}\nsourcePath: ${file}\n${extraImpl}methods:\n  - name: ${m}\n    detail: intent\n    intent: Performs its one thing against held state; failures surface as thrown errors.`);
    },
    source: (relPath: string, content: string) => {
      const abs = path.join(tempDir, relPath);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content);
    },
    activate: () => { vi.spyOn(process, 'cwd').mockReturnValue(tempDir); },
    cleanup: () => {
      invalidateSpecCache();
      vi.restoreAllMocks();
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* win file locks */ }
    },
  };
}

const simIssues = (res: { issues: { code: string; specId?: string; message: string; severity: string }[] }) =>
  res.issues.filter(i => ['MISSING_INTEGRATION_SIM', 'SIM_FILE_MISSING', 'UNWIRED_INTEGRATION_SIM', 'SIM_PATH_UNCOVERED'].includes(i.code));

const body = (name: string, extra = '') => `export function run${name}(): void {}\n${extra}`;

describe('integration conformance — subsystem adoption + wiring proof', () => {
  it('stays silent on a subsystem that has not adopted sims', () => {
    const proj = createTempProject();
    proj.component('orch-a', 'Orchestrator', 'dependsOn: [orch-b]');
    proj.component('orch-b', 'Orchestrator', 'dependencyClass: pure');
    proj.wire('orch-a', 'src/a.ts');
    proj.wire('orch-b', 'src/b.ts');
    proj.source('src/a.ts', body('orcha', "import { runorchb } from './b.js';\nrunorchb();\n"));
    proj.source('src/b.ts', body('orchb'));
    proj.activate();
    try {
      expect(simIssues(validateProject())).toHaveLength(0);
    } finally { proj.cleanup(); }
  });

  it('a wired sim is clean; siblings without sims get MISSING_INTEGRATION_SIM; leaves are exempt', () => {
    const proj = createTempProject();
    proj.component('orch-a', 'Orchestrator', 'dependsOn: [orch-b]');
    proj.component('orch-c', 'Orchestrator', 'dependsOn: [orch-b]');
    proj.component('orch-b', 'Orchestrator', 'dependencyClass: pure');
    proj.wire('orch-a', 'src/a.ts', 'simPath: tests/integration/a.sim.ts\n');
    proj.wire('orch-c', 'src/c.ts');
    proj.wire('orch-b', 'src/b.ts');
    proj.source('src/a.ts', body('orcha', "import { runorchb } from './b.js';\nrunorchb();\n"));
    proj.source('src/b.ts', body('orchb'));
    proj.source('src/c.ts', body('orchc', "import { runorchb } from './b.js';\nrunorchb();\n"));
    proj.source('tests/integration/a.sim.ts', "import { runorcha } from '../../src/a.js';\nrunorcha();\n");
    proj.activate();
    try {
      const found = simIssues(validateProject());
      expect(found).toHaveLength(1);
      expect(found[0].code).toBe('MISSING_INTEGRATION_SIM');
      expect(found[0].specId).toBe('impl-orch-c');
      expect(found[0].severity).toBe('warning');
      // orch-b is a leaf (no deps) — exempt even though the subsystem adopted.
      expect(found.some(i => i.specId === 'impl-orch-b')).toBe(false);
    } finally { proj.cleanup(); }
  });

  it('flags a simPath that resolves to no file (SIM_FILE_MISSING), incl. root escapes', () => {
    const proj = createTempProject();
    proj.component('orch-a', 'Orchestrator', 'dependsOn: [orch-b]');
    proj.component('orch-b', 'Orchestrator', 'dependencyClass: pure');
    proj.wire('orch-a', 'src/a.ts', 'simPath: tests/integration/gone.sim.ts\n');
    proj.wire('orch-b', 'src/b.ts', 'simPath: ../outside.sim.ts\n');
    proj.source('src/a.ts', body('orcha', "import { runorchb } from './b.js';\nrunorchb();\n"));
    proj.source('src/b.ts', body('orchb'));
    proj.activate();
    try {
      const found = simIssues(validateProject()).filter(i => i.code === 'SIM_FILE_MISSING');
      expect(found).toHaveLength(2);
      expect(found.find(i => i.specId === 'impl-orch-a')!.message).toContain('resolves to no file');
      expect(found.find(i => i.specId === 'impl-orch-b')!.message).toContain('escapes the project root');
    } finally { proj.cleanup(); }
  });

  it('flags a sim that does not import the real modules (UNWIRED_INTEGRATION_SIM)', () => {
    const proj = createTempProject();
    proj.component('orch-a', 'Orchestrator', 'dependsOn: [orch-b]');
    proj.component('orch-b', 'Orchestrator', 'dependencyClass: pure');
    proj.wire('orch-a', 'src/a.ts', 'simPath: tests/integration/a.sim.ts\n');
    proj.wire('orch-b', 'src/b.ts');
    proj.source('src/a.ts', body('orcha'));
    proj.source('src/b.ts', body('orchb'));
    proj.source('tests/integration/a.sim.ts', 'export const nothing = 1;\n');
    proj.activate();
    try {
      const found = simIssues(validateProject()).filter(i => i.code === 'UNWIRED_INTEGRATION_SIM');
      expect(found).toHaveLength(1);
      expect(found[0].specId).toBe('impl-orch-a');
      expect(found[0].message).toContain("the component's own module");
      expect(found[0].message).toContain('"orch-b"');
    } finally { proj.cleanup(); }
  });

  it('reach is transitive through the component module, and deps that reach an external system stay exempt', () => {
    const proj = createTempProject();
    proj.component('orch-a', 'Orchestrator', 'dependsOn: [orch-b, mail-adapter]');
    proj.component('orch-b', 'Orchestrator', 'dependencyClass: pure');
    proj.component('mail-adapter', 'Adapter');
    proj.wire('orch-a', 'src/a.ts', 'simPath: tests/integration/a.sim.ts\n');
    proj.wire('orch-b', 'src/b.ts');
    proj.catalogue('sendgrid');
    proj.wire('mail-adapter', 'src/mail.ts', 'reaches: [sendgrid]\n');
    // The sim imports only the component; the component imports its dep —
    // transitive reach over the analyzed set covers orch-b. The mail adapter
    // reaches an external system: a contract-faithful fake is fine.
    proj.source('src/a.ts', body('orcha', "import { runorchb } from './b.js';\nrunorchb();\n"));
    proj.source('src/b.ts', body('orchb'));
    proj.source('src/mail.ts', body('mailadapter'));
    proj.source('tests/integration/a.sim.ts', "import { runorcha } from '../../src/a.js';\nrunorcha();\n");
    proj.activate();
    try {
      expect(simIssues(validateProject())).toHaveLength(0);
    } finally { proj.cleanup(); }
  });

  for (const kind of ['runtime', 'api'] as const) {
    it(`a dependency reaching only a ${kind} entry is ${kind === 'runtime' ? 'NOT' : ''} exempt`.replace('  ', ' '), () => {
      const proj = createTempProject();
      proj.component('orch-a', 'Orchestrator', 'dependsOn: [orch-b]');
      proj.component('orch-b', 'Orchestrator', 'dependencyClass: pure');
      proj.wire('orch-a', 'src/a.ts', 'simPath: tests/integration/a.sim.ts\n');
      fs.mkdirSync(path.join(proj.tempDir, '.wai', 'catalogue'), { recursive: true });
      fs.writeFileSync(path.join(proj.tempDir, '.wai', 'catalogue', 'tokio.yaml'), `id: tokio\nname: tokio\nkind: ${kind}\n`);
      // orch-b reaches tokio: a runtime entry documents the stack, it is no external system a fake may stand in for.
      proj.wire('orch-b', 'src/b.ts', 'reaches: [tokio]\n');
      proj.source('src/a.ts', body('orcha'));
      proj.source('src/b.ts', body('orchb'));
      proj.source('tests/integration/a.sim.ts', "import { runorcha } from '../../src/a.js';\nrunorcha();\n");
      proj.activate();
      try {
        const found = simIssues(validateProject()).filter(i => i.code === 'UNWIRED_INTEGRATION_SIM');
        if (kind === 'runtime') {
          expect(found).toHaveLength(1);
          expect(found[0].message).toContain('"orch-b"');
        } else {
          expect(found).toEqual([]);
        }
      } finally { proj.cleanup(); }
    });
  }

  // A narrated orchestrator with a labeled error path, wired to a real dep —
  // the §4.5 path-coverage fixture (orch-a validates via orch-b, then throws
  // on rejection through the labeled path).
  function narratedScenario(proj: ReturnType<typeof createTempProject>, simBody: string) {
    proj.component('orch-a', 'Orchestrator', 'dependsOn: [orch-b]');
    proj.component('orch-b', 'Orchestrator', 'dependencyClass: pure');
    proj.writeSpec('interface', 'iorch-a', [
      'schemaVersion: 1.0.0', 'id: iorch-a', 'name: IOrchA', 'description: contract', 'component: orch-a',
      'methods:',
      '  - name: ingest',
      '    description: Ingests one record end to end, rejecting invalid payloads loudly.',
      '    signature: "ingest(): void"',
      '    returns: "void"',
    ].join('\n'));
    proj.writeSpec('implementation', 'impl-orch-a', [
      'schemaVersion: 1.0.0', 'id: impl-orch-a', 'name: ImplOrchA', 'description: impl', 'contract: iorch-a',
      'sourcePath: src/a.ts',
      'simPath: tests/integration/a.sim.ts',
      'conformance: off',
      'methods:',
      '  - name: ingest',
      '    narrative:',
      '      - stepNumber: 1',
      '        description: Validate the payload through orch-b',
      '        type: call',
      '        targetComponent: orch-b',
      '        targetMethod: runorchb',
      '      - stepNumber: 2',
      '        description: Accept the record',
      '        type: branch',
      '        condition: payload valid',
      '        onFalseStep: 4',
      '      - stepNumber: 3',
      '        description: Done',
      '        type: return',
      '        outcome: accepted',
      '      - stepNumber: 4',
      '        label: invalid-payload',
      '        description: Reject the invalid payload',
      '        type: throw',
      '        error: InvalidPayload',
    ].join('\n'));
    proj.wire('orch-b', 'src/b.ts');
    proj.source('src/a.ts', "import { runorchb } from './b.js';\nexport function ingest(): void { runorchb(); }\n");
    proj.source('src/b.ts', body('orchb'));
    proj.source('tests/integration/a.sim.ts', simBody);
  }

  it('§4.5: a fully anchored harness is clean; a missing error-path anchor is SIM_PATH_UNCOVERED', () => {
    const proj = createTempProject();
    narratedScenario(proj, [
      "import { ingest } from '../../src/a.js';",
      "console.log('sim:orch-a.ingest'); ingest();",
      "console.log('sim:orch-a.ingest:invalid-payload');",
    ].join('\n'));
    proj.activate();
    try {
      expect(simIssues(validateProject()).filter(i => i.code === 'SIM_PATH_UNCOVERED')).toHaveLength(0);
    } finally { proj.cleanup(); }

    const proj2 = createTempProject();
    narratedScenario(proj2, [
      "import { ingest } from '../../src/a.js';",
      "console.log('sim:orch-a.ingest'); ingest();",
    ].join('\n'));
    proj2.activate();
    try {
      const found = simIssues(validateProject()).filter(i => i.code === 'SIM_PATH_UNCOVERED');
      expect(found).toHaveLength(1);
      expect(found[0].message).toContain('invalid-payload');
      expect(found[0].message).toContain('sim:orch-a.ingest:invalid-payload');
    } finally { proj2.cleanup(); }
  });

  it('§4.5: a harness without sim: anchors claims nothing (opt-in), and anchors for a file-mate do not drag this component in', () => {
    const proj = createTempProject();
    narratedScenario(proj, [
      "import { ingest } from '../../src/a.js';",
      "ingest();",
      "console.log('sim:some-other-component.run');",
    ].join('\n'));
    proj.activate();
    try {
      expect(simIssues(validateProject()).filter(i => i.code === 'SIM_PATH_UNCOVERED')).toHaveLength(0);
    } finally { proj.cleanup(); }
  });

  it('draft implementations in an adopted subsystem are not expected to have sims yet', () => {
    const proj = createTempProject();
    proj.component('orch-a', 'Orchestrator', 'dependsOn: [orch-b]');
    proj.component('orch-c', 'Orchestrator', 'dependsOn: [orch-b]');
    proj.component('orch-b', 'Orchestrator', 'dependencyClass: pure');
    proj.wire('orch-a', 'src/a.ts', 'simPath: tests/integration/a.sim.ts\n');
    proj.wire('orch-c', 'src/c.ts', 'status: draft\n');
    proj.wire('orch-b', 'src/b.ts');
    proj.source('src/a.ts', body('orcha', "import { runorchb } from './b.js';\nrunorchb();\n"));
    proj.source('src/b.ts', body('orchb'));
    proj.source('src/c.ts', body('orchc', "import { runorchb } from './b.js';\nrunorchb();\n"));
    proj.source('tests/integration/a.sim.ts', "import { runorcha } from '../../src/a.js';\nrunorcha();\n");
    proj.activate();
    try {
      expect(simIssues(validateProject()).filter(i => i.code === 'MISSING_INTEGRATION_SIM')).toHaveLength(0);
    } finally { proj.cleanup(); }
  });
});

describe('integration conformance — a component\'s own modules are all its files', () => {
  // A component whose single contract method names its own source file.
  const wireMethodFile = (proj: ReturnType<typeof createTempProject>, compId: string, implFile: string, methodFile: string, extraImpl = '') => {
    const m = `run${compId.replace(/-/g, '')}`;
    proj.writeSpec('interface', `i${compId}`, [
      'schemaVersion: 1.0.0', `id: i${compId}`, `name: I${compId}`, 'description: contract', `component: ${compId}`,
      'methods:', `  - name: ${m}`, '    description: does its one thing, carefully and observably', `    signature: "${m}(): void"`, '    returns: "void"',
    ].join('\n'));
    proj.writeSpec('implementation', `impl-${compId}`, [
      'schemaVersion: 1.0.0', `id: impl-${compId}`, `name: Impl${compId}`, 'description: impl', `contract: i${compId}`,
      `sourcePath: ${implFile}`,
      ...(extraImpl ? [extraImpl.replace(/\n$/, '')] : []),
      'methods:', `  - name: ${m}`, `    sourcePath: ${methodFile}`, '    detail: intent',
      '    intent: Performs its one thing against held state; failures surface as thrown errors.',
    ].join('\n'));
  };
  const unwired = (res: { issues: { code: string; specId?: string; message: string; severity: string }[] }) =>
    simIssues(res).filter(i => i.code === 'UNWIRED_INTEGRATION_SIM');

  it('a harness reaching the component through a method\'s own source file wires the component', () => {
    const proj = createTempProject();
    proj.component('orch-a', 'Orchestrator', 'dependsOn: [orch-b]');
    proj.component('orch-b', 'Orchestrator', 'dependencyClass: pure');
    wireMethodFile(proj, 'orch-a', 'src/a.ts', 'src/commands/run-a.ts', 'simPath: tests/integration/a.sim.ts\n');
    proj.wire('orch-b', 'src/b.ts');
    proj.source('src/a.ts', "export const orchestratorName = 'orch-a';\n");
    proj.source('src/commands/run-a.ts', body('orcha', "import { runorchb } from '../b.js';\nrunorchb();\n"));
    proj.source('src/b.ts', body('orchb'));
    proj.source('tests/integration/a.sim.ts', "import { runorcha } from '../../src/commands/run-a.js';\nrunorcha();\n");
    proj.activate();
    try {
      expect(unwired(validateProject())).toHaveLength(0);
    } finally { proj.cleanup(); }
  });

  it('reaching a dependency\'s method source file proves the dependency is wired', () => {
    const proj = createTempProject();
    proj.component('orch-a', 'Orchestrator', 'dependsOn: [orch-b]');
    proj.component('orch-b', 'Orchestrator', 'dependencyClass: pure');
    proj.wire('orch-a', 'src/a.ts', 'simPath: tests/integration/a.sim.ts\n');
    wireMethodFile(proj, 'orch-b', 'src/b.ts', 'src/checks/check-b.ts');
    proj.source('src/a.ts', body('orcha', "import { runorchb } from './checks/check-b.js';\nrunorchb();\n"));
    proj.source('src/b.ts', "export const componentName = 'orch-b';\n");
    proj.source('src/checks/check-b.ts', body('orchb'));
    proj.source('tests/integration/a.sim.ts', "import { runorcha } from '../../src/a.js';\nrunorcha();\n");
    proj.activate();
    try {
      expect(unwired(validateProject())).toHaveLength(0);
    } finally { proj.cleanup(); }
  });

  it('still fires when the harness reaches none of the component\'s files', () => {
    const proj = createTempProject();
    proj.component('orch-a', 'Orchestrator', 'dependsOn: [orch-b]');
    proj.component('orch-b', 'Orchestrator', 'dependencyClass: pure');
    wireMethodFile(proj, 'orch-a', 'src/a.ts', 'src/commands/run-a.ts', 'simPath: tests/integration/a.sim.ts\n');
    proj.wire('orch-b', 'src/b.ts');
    proj.source('src/a.ts', "export const orchestratorName = 'orch-a';\n");
    proj.source('src/commands/run-a.ts', body('orcha'));
    proj.source('src/b.ts', body('orchb'));
    proj.source('tests/integration/a.sim.ts', "import { runorchb } from '../../src/b.js';\nrunorchb();\n");
    proj.activate();
    try {
      const found = unwired(validateProject());
      expect(found).toHaveLength(1);
      expect(found[0].message).toContain("the component's own module (src/a.ts | src/commands/run-a.ts)");
    } finally { proj.cleanup(); }
  });
});
