import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { validateProject } from '../../src/core/validation.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { MethodEffectSchema } from '../../src/models/specs.js';

let dir: string | undefined;
afterEach(() => {
  invalidateSpecCache();
  vi.restoreAllMocks();
  try { if (dir) fs.rmSync(dir, { recursive: true, force: true }); } catch { /* win locks */ }
  dir = undefined;
});

const stamp = "createdAt: '2026-10-05T10:00:00Z'\nupdatedAt: '2026-10-05T10:00:00Z'";

function project(files: Record<string, string>): void {
  invalidateSpecCache();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-effect-hints-'));
  fs.mkdirSync(path.join(dir, '.wai', 'specs'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.wai', 'project.yaml'), JSON.stringify({
    schemaVersion: '1.0.0', name: 'fx', targets: [], rules: {}, createdAt: '2026-10-05T10:00:00.000Z', updatedAt: '2026-10-05T10:00:00.000Z',
  }));
  fs.writeFileSync(path.join(dir, '.wai', 'specs', '.index.yaml'), `schemaVersion: 1.0.0\nname: Fx\nvision: testing\n${stamp}\n`);
  for (const [rel, body] of Object.entries(files)) {
    const file = path.join(dir, '.wai', 'specs', rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  }
  vi.spyOn(process, 'cwd').mockReturnValue(dir);
}

describe('method effect: a pure method is spelled none', () => {
  it('the shared schema says so for pure, and names the allowed values for any other bad value', () => {
    const pure = MethodEffectSchema.safeParse('pure');
    expect(pure.success).toBe(false);
    expect(pure.error?.issues[0].message).toContain('`pure` is not an effect: a pure method is spelled `none`');
    const other = MethodEffectSchema.safeParse('bogus');
    expect(other.error?.issues[0].message).toContain('none, read, write, lifecycle, io');
    expect(MethodEffectSchema.safeParse('none').success).toBe(true);
  });

  it('a contract file naming effect pure is refused through the loader with that said', () => {
    project({
      'interfaces/istore.yaml': [
        'id: istore', 'name: IStore', 'description: d', 'component: store', 'methods:',
        '  - name: size', '    signature: "size(): int"', '    returns: int', '    effect: pure', stamp,
      ].join('\n') + '\n',
    });
    const issue = validateProject().issues.find((i) => i.code === 'SCHEMA_VALIDATION_ERROR' && i.message.includes('pure'));
    expect(issue?.message).toContain('a pure method is spelled `none`');
  });
});

describe('unknown-key hints for a type', () => {
  it('status and a method effect on a type say what a type carries instead', () => {
    project({
      'types/point.yaml': [
        'kind: value-object', 'id: point', 'name: Point', 'description: d', 'subsystem: dom', 'status: draft',
        'fields: []', 'methods:', '  - name: norm', '    signature: "norm(): float"', '    params: []', '    returns: float',
        '    effect: none', stamp,
      ].join('\n') + '\n',
    });
    const issue = validateProject().issues.find((i) => i.code === 'UNKNOWN_SPEC_KEY' && i.message.includes('point.yaml'));
    expect(issue?.message).toContain('A type carries no lifecycle status');
    expect(issue?.message).toContain('A type method is pure by definition and declares no effect.');
  });
});
