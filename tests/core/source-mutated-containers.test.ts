import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { buildCodeModel } from '../../src/core/source-analysis.js';
import type { ImplementationSpec } from '../../src/models/specs.js';

// SourceFileFacts.topLevelMutatedContainers: module-scope const containers a
// function, method or accessor body mutates by name (exact grade only).

function containersOf(text: string): string[] | undefined {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-mutated-containers-'));
  try {
    const file = 'src/mod.ts';
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
    const impls = [{ id: 'impl-a', contract: 'ia', sourcePath: file, methods: [] }] as unknown as ImplementationSpec[];
    const facts = buildCodeModel(impls, [], root).files.find(f => f.path === file);
    if (!facts) throw new Error('no facts');
    return facts.topLevelMutatedContainers;
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* win file locks */ }
  }
}

describe('topLevelMutatedContainers', () => {
  it('keeps a Map a function writes', () => {
    expect(containersOf('const seen = new Map<string, number>();\nexport function note(k: string): void { seen.set(k, 1); }\n')).toEqual(['seen']);
  });

  it('keeps a Set added to in a method and an array pushed to in an arrow', () => {
    const found = containersOf([
      'const issued = new Set<string>();',
      'const log: string[] = [];',
      'export class A { issue(id: string): void { issued.add(id); } }',
      'export const note = (m: string): void => { log.push(m); };',
    ].join('\n'));
    expect(found).toEqual(['issued', 'log']);
  });

  it('does not keep a container filled only at module scope', () => {
    expect(containersOf('const table = new Map<string, number>();\ntable.set("a", 1);\nexport function read(k: string): number | undefined { return table.get(k); }\n')).toEqual([]);
  });

  it('does not keep a container a local or a parameter shadows', () => {
    const found = containersOf([
      'const cache = new Map<string, number>();',
      'export function a(): void { const cache = new Map<string, number>(); cache.set("k", 1); }',
      'export function b(cache: string[]): void { cache.push("x"); }',
      'export function read(k: string): number | undefined { return cache.get(k); }',
    ].join('\n'));
    expect(found).toEqual([]);
  });

  it('keeps an object literal whose property or element a function assigns, and a delete', () => {
    const found = containersOf([
      'const counts: Record<string, number> = {};',
      'const flags = { on: false };',
      'const items: Record<string, string> = { a: "1" };',
      'export function bump(k: string): void { counts[k] += 1; }',
      'export function flip(): void { flags.on = true; }',
      'export function drop(k: string): void { delete items[k]; }',
    ].join('\n'));
    expect(found).toEqual(['counts', 'flags', 'items']);
  });

  it('does not follow a container reached through another name and ignores reads and plain consts', () => {
    const found = containersOf([
      'const store = new Map<string, number>();',
      'const limit = 3;',
      'export function a(): void { const alias = store; alias.set("k", 1); }',
      'export function b(): number { return limit + (store.get("k") ?? 0); }',
    ].join('\n'));
    expect(found).toEqual([]);
  });
});
