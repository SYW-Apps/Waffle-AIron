import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setProjectRoot } from '../../src/utils/fs.js';
import {
  saveSystemSpec, saveSpec, saveComponentSpec, saveInterfaceSpec, saveImplementationSpec,
  loadSpec, invalidateSpecCache,
} from '../../src/core/specs.js';
import { NarrativeStepSchema } from '../../src/models/specs.js';
import { narrativeStepForeignFields, STEP_COMMON_FIELDS } from '../../src/models/step-config.js';
import { buildCanvasModel } from '../../src/core/canvas.js';

const now = new Date().toISOString();
const BASE = { stepNumber: 1, type: 'local', description: 'Work' };

describe('narrative step title', () => {
  it('accepts a title of 80 characters and keeps it', () => {
    const title = 'x'.repeat(80);
    expect(NarrativeStepSchema.parse({ ...BASE, title }).title).toBe(title);
  });

  it('refuses 81 characters', () => {
    expect(NarrativeStepSchema.safeParse({ ...BASE, title: 'x'.repeat(81) }).success).toBe(false);
  });

  it('refuses a line break', () => {
    expect(NarrativeStepSchema.safeParse({ ...BASE, title: 'two\nlines' }).success).toBe(false);
    expect(NarrativeStepSchema.safeParse({ ...BASE, title: 'two\rlines' }).success).toBe(false);
  });

  it('is a common field, so foreignFields never reports it', () => {
    expect(STEP_COMMON_FIELDS).toContain('title');
    for (const type of ['local', 'call', 'branch', 'return']) {
      expect(narrativeStepForeignFields({ ...BASE, type, title: 'A name' } as never)).toEqual([]);
    }
  });
});

describe('step title through the specs and the canvas', () => {
  let proj: string;
  afterEach(() => {
    setProjectRoot(null);
    invalidateSpecCache();
    if (proj) fs.rmSync(proj, { recursive: true, force: true });
  });

  function seed(title: string | undefined) {
    proj = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-step-title-'));
    fs.mkdirSync(path.join(proj, '.wai', 'specs'), { recursive: true });
    setProjectRoot(proj);
    saveSystemSpec({ schemaVersion: '1.0.0', name: 'TitleSys', vision: 'v', targetLanguage: 'typescript', boundaries: [], globalRequirements: [], createdAt: now, updatedAt: now });
    saveSpec('subsystem', { id: 'billing', name: 'Billing', description: 'd', parentSystem: 'TitleSys', publicInterfaces: [], trustedLinks: [], createdAt: now, updatedAt: now });
    const comp = (over: Record<string, unknown>) => ({
      id: '', name: '', description: 'd', subsystem: 'billing', componentType: 'Orchestrator' as const,
      owns: [] as string[], dependsOn: [] as string[], createdAt: now, updatedAt: now, ...over,
    });
    saveComponentSpec(comp({ id: 'billing-orchestrator', name: 'Billing Orchestrator' }) as never);
    saveInterfaceSpec({
      id: 'ibilling', name: 'IBilling', description: 'c', component: 'billing-orchestrator',
      methods: [{ name: 'charge', description: 'charge', signature: 'charge(): void', returns: 'void' }],
      createdAt: now, updatedAt: now,
    } as never);
    saveImplementationSpec({
      id: 'billing-impl', name: 'Impl', description: 'impl', contract: 'ibilling',
      methods: [{ name: 'charge', narrative: [{ stepNumber: 1, description: 'Charge the card', type: 'local', ...(title !== undefined ? { title } : {}) }] }],
      createdAt: now, updatedAt: now,
    } as never);
  }

  it('keeps a title through save and load, and the canvas model carries it', () => {
    seed('Charge the card');
    const loaded = loadSpec('implementation', 'billing-impl') as { methods: { narrative: { title?: string }[] }[] };
    expect(loaded.methods[0].narrative[0].title).toBe('Charge the card');
    const model = buildCanvasModel();
    const step = model.components.find(c => c.id === 'billing-orchestrator')!.narratives[0].steps[0];
    expect(step.title).toBe('Charge the card');
    expect(step.text).toBe('Charge the card');
  });

  it('a step without a title carries none into the canvas model', () => {
    seed(undefined);
    const model = buildCanvasModel();
    const step = model.components.find(c => c.id === 'billing-orchestrator')!.narratives[0].steps[0];
    expect('title' in step).toBe(false);
  });

  it('refuses a title over 80 characters at the write', () => {
    expect(() => seed('y'.repeat(81))).toThrow();
  });
});

describe('flowStepLabel with a title', () => {
  // The engine lives in a template literal in canvas.ts; evaluate that one function the way the page sees it.
  function loadLabel(): (s: Record<string, unknown>) => string {
    const src = fs.readFileSync(path.resolve(__dirname, '..', '..', 'src', 'core', 'canvas.ts'), 'utf8').replace(/\r\n/g, '\n');
    const from = src.indexOf('  function flowStepLabel(s) {');
    const to = src.indexOf('\n  }\n', from) + 4;
    const text = new Function('return `' + src.slice(from, to) + '`')() as string;
    return new Function(text + '\nreturn flowStepLabel;')() as (s: Record<string, unknown>) => string;
  }

  it('replaces only the text of the kind, keeping number, mark and catch suffix', () => {
    const label = loadLabel();
    expect(label({ n: 3, kind: 'local', text: 'Long description' })).toBe('3. Long description');
    expect(label({ n: 3, kind: 'local', text: 'Long description', title: 'Short name' })).toBe('3. Short name');
    expect(label({ n: 2, kind: 'branch', text: 'd', cond: 'x > 1', title: 'Big?' })).toBe('2. ◇ Big?');
    expect(label({ n: 2, kind: 'branch', text: 'd', cond: 'x > 1' })).toBe('2. ◇ x > 1');
    expect(label({ n: 4, kind: 'return', text: 'd', outcome: 'ok', title: 'Done' })).toBe('4. ⏎ Done');
    expect(label({ n: 4, kind: 'return', text: 'd', outcome: 'ok' })).toBe('4. ⏎ return — ok');
    expect(label({ n: 5, kind: 'call', text: 'd', title: 'Ask', catches: [{ error: 'E', step: 9 }] })).toBe('5. Ask — on E → 9');
  });
});
