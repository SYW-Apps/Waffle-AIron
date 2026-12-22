import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import realCytoscape from 'cytoscape';
import { setProjectRoot } from '../../src/utils/fs.js';
import { saveSystemSpec, saveSpec, saveComponentSpec, invalidateSpecCache } from '../../src/core/specs.js';
import { buildCanvasModel, renderCanvasHtml } from '../../src/core/canvas.js';

// Render step 3 (spec_canvas_impl): Top-down, ordered Layered and Concentric, Grid by
// link count, and the Reach toggle — run headless against the generated page.

const now = new Date().toISOString();

function boot(html: string) {
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const elements: Record<string, any> = {};
  const handlers: Record<string, (ev: any) => void> = {};
  const stub = (id: string) => {
    if (!elements[id]) {
      elements[id] = {
        _id: id, textContent: '', innerHTML: '', checked: false, value: '', style: {},
        classList: { add() {}, remove() {}, toggle() {} },
        addEventListener(ev: string, fn: (e: any) => void) { handlers[id + ':' + ev] = fn; },
        getAttribute() { return null; },
        setAttribute(k: string, v: string) { (elements[id] as any)['attr:' + k] = v; },
        querySelectorAll() { return []; },
        appendChild() {}, removeChild() {}, remove() {}, click() {},
      };
    }
    return elements[id];
  };
  const document = {
    getElementById: stub,
    createElement() { return { addEventListener() {}, click() {}, remove() {}, href: '', download: '', textContent: '', innerHTML: '' }; },
    addEventListener() {},
    body: { appendChild() {}, setAttribute() {}, removeAttribute() {}, classList: { add() {}, remove() {}, toggle() {} } },
  };
  const fire = (id: string, ev: string, payload?: any) => {
    const h = handlers[id + ':' + ev];
    if (!h) throw new Error(`no handler bound for ${id}:${ev}`);
    h(payload);
  };
  const instances: any[] = [];
  const cytoscape = (opts: any) => {
    const inst = realCytoscape({ ...opts, container: undefined, headless: true, styleEnabled: false });
    instances.push(inst);
    return inst;
  };
  new Function('cytoscape', 'document', 'window', `${scripts[1]}\n${scripts[2]}`)(cytoscape, document, undefined);
  return { cy: instances[0], elements, fire };
}

let proj = '';
afterEach(() => {
  invalidateSpecCache();
  if (proj) fs.rmSync(proj, { recursive: true, force: true });
  proj = '';
});

function tree(build: (comp: (over: Record<string, unknown>) => void) => void) {
  proj = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-canvas-layouts-'));
  fs.mkdirSync(path.join(proj, '.wai', 'specs'), { recursive: true });
  setProjectRoot(proj);
  saveSystemSpec({ schemaVersion: '1.0.0', name: 'LaySys', vision: 'v', boundaries: [], globalRequirements: [], createdAt: now, updatedAt: now });
  const subs = new Set<string>();
  const comp = (over: Record<string, unknown>) => {
    const sub = (over.subsystem as string) ?? 'app';
    if (!subs.has(sub)) {
      subs.add(sub);
      saveSpec('subsystem', { id: sub, name: sub, description: 'd', parentSystem: 'LaySys', publicInterfaces: [], trustedLinks: [], createdAt: now, updatedAt: now });
    }
    saveComponentSpec({ description: 'd', subsystem: 'app', componentType: 'Orchestrator', owns: [], dependsOn: [], createdAt: now, updatedAt: now, name: over.id, ...over } as any);
  };
  build(comp);
  return renderCanvasHtml(buildCanvasModel());
}

/** Two entrypoints: p1 calls o1 and o2, which share the store s; p2 calls only o3. */
function sharedGraph() {
  return tree((comp) => {
    comp({ id: 'p1', componentType: 'Portal', transport: 'HTTP', dependsOn: ['o1', 'o2'] });
    comp({ id: 'p2', componentType: 'Portal', transport: 'HTTP', dependsOn: ['o3'] });
    comp({ id: 'o1', dependsOn: ['s'] });
    comp({ id: 'o2', dependsOn: ['s'] });
    comp({ id: 'o3' });
    comp({ id: 's', componentType: 'Store' });
  });
}

const at = (cy: any, id: string) => cy.getElementById('c~' + id).position();

/** The drawn box: a node's own size, or for an open container (a compound) the bounds of what it holds. */
function rect(n: any) {
  const own = (m: any) => ({ x1: m.position('x') - m.data('w') / 2, x2: m.position('x') + m.data('w') / 2, y1: m.position('y') - m.data('h') / 2, y2: m.position('y') + m.data('h') / 2 });
  if (!n.isParent()) return own(n);
  const r = { x1: Infinity, x2: -Infinity, y1: Infinity, y2: -Infinity };
  n.descendants().forEach((d: any) => {
    if (d.isParent()) return;
    const o = own(d);
    r.x1 = Math.min(r.x1, o.x1); r.x2 = Math.max(r.x2, o.x2); r.y1 = Math.min(r.y1, o.y1); r.y2 = Math.max(r.y2, o.y2);
  });
  return r;
}

function expectNoOverlap(nodes: any[]) {
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      const a = rect(nodes[i]), b = rect(nodes[j]);
      const overlap = a.x1 < b.x2 && b.x1 < a.x2 && a.y1 < b.y2 && b.y1 < a.y2;
      expect(overlap, `${nodes[i].id()} overlaps ${nodes[j].id()}`).toBe(false);
    }
  }
}

describe('canvas layouts (render step 3)', () => {
  it('Top-down draws depths as rows, centres a shared box under its callers and keeps one entrypoint\'s boxes together', () => {
    const { cy, elements, fire } = boot(sharedGraph());
    cy.getElementById('s~app').emit('dbltap');
    fire('layoutTopdown', 'click');
    expect(elements['layoutBtn'].textContent).toContain('Top-down');
    const p1 = at(cy, 'p1'), p2 = at(cy, 'p2'), o1 = at(cy, 'o1'), o2 = at(cy, 'o2'), o3 = at(cy, 'o3'), s = at(cy, 's');
    expect(p1.y).toBe(p2.y);
    expect(o1.y).toBe(o3.y);
    expect(o1.y).toBeGreaterThan(p1.y);
    expect(s.y).toBeGreaterThan(o1.y);
    // The shared store sits centred under its two callers.
    expect(Math.abs(s.x - (o1.x + o2.x) / 2)).toBeLessThan(1);
    // p2's callee stays on p2's side: no line from p1 crosses p2's.
    const p1Left = p1.x < p2.x;
    expect(Math.max(o1.x, o2.x) < o3.x).toBe(p1Left);
  });

  it('Layered draws depths as columns with the same ordering', () => {
    const { cy, fire } = boot(sharedGraph());
    cy.getElementById('s~app').emit('dbltap');
    fire('layoutTopdown', 'click');
    fire('layoutLayered', 'click');
    const p1 = at(cy, 'p1'), o1 = at(cy, 'o1'), o2 = at(cy, 'o2'), s = at(cy, 's');
    expect(o1.x).toBeGreaterThan(p1.x);
    expect(s.x).toBeGreaterThan(o1.x);
    expect(Math.abs(s.y - (o1.y + o2.y) / 2)).toBeLessThan(1);
  });

  it('Concentric puts a one-link box beside the box it links with, and no two boxes overlap', () => {
    const html = tree((comp) => {
      // A hub many boxes use, four spokes, and a leaf linked only to spoke a3.
      comp({ id: 'hub', componentType: 'Store' });
      ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7'].forEach((id) => comp({ id, dependsOn: ['hub'] }));
      comp({ id: 'leaf', componentType: 'Store' });
      comp({ id: 'a3', dependsOn: ['hub', 'leaf'] });
    });
    const { cy, fire } = boot(html);
    cy.getElementById('s~app').emit('dbltap');
    fire('layoutConcentric', 'click');
    const leaf = at(cy, 'leaf'), a3 = at(cy, 'a3');
    const d = (p: any, q: any) => Math.hypot(p.x - q.x, p.y - q.y);
    const others = ['a1', 'a2', 'a4', 'a5', 'a6', 'a7'].map((id) => d(leaf, at(cy, id)));
    // The leaf's own link is shorter than its distance to any other spoke.
    expect(d(leaf, a3)).toBeLessThanOrEqual(Math.min(...others) + 1);
    expectNoOverlap(cy.nodes().filter((n: any) => n.id().indexOf('c~') === 0).toArray());
  });

  it('Concentric spaces boxes of different sizes (open containers) so none overlap', () => {
    const html = tree((comp) => {
      comp({ id: 'big1', subsystem: 'core' });
      ['big2', 'big3', 'big4', 'big5', 'big6', 'big7', 'big8'].forEach((id) => comp({ id, subsystem: 'core', dependsOn: ['big1'] }));
      ['edge1', 'edge2', 'edge3', 'edge4', 'edge5', 'edge6'].forEach((id, i) => comp({ id, subsystem: 'sub' + i, dependsOn: ['big1'] }));
    });
    const { cy, fire } = boot(html);
    fire('internalsToggle', 'change', { target: { checked: true } });
    fire('layoutConcentric', 'click');
    const boxes = cy.nodes().filter((n: any) => n.id().indexOf('s~') === 0).toArray();
    expect(boxes.length).toBe(7);
    expectNoOverlap(boxes);
  });

  it('Reach focuses what the selected box reaches and dims its callers; off, the neighbours both ways', () => {
    const { cy, elements, fire } = boot(sharedGraph());
    cy.getElementById('s~app').emit('dbltap');
    const node = (id: string) => cy.getElementById('c~' + id);
    // Off: selecting o1 keeps its caller p1 and its callee s.
    node('o1').emit('tap');
    expect(node('p1').hasClass('defocus')).toBe(false);
    expect(node('s').hasClass('defocus')).toBe(false);
    // On: selecting p1 keeps everything it reaches, transitively; p2 and o3 recede.
    fire('reachBtn', 'click');
    expect(elements['reachBtn']['attr:aria-pressed']).toBe('true');
    node('p1').emit('tap');
    for (const id of ['p1', 'o1', 'o2', 's']) expect(node(id).hasClass('defocus'), id).toBe(false);
    for (const id of ['p2', 'o3']) expect(node(id).hasClass('defocus'), id).toBe(true);
    // On, selecting o1: its caller p1 recedes.
    node('o1').emit('tap');
    expect(node('p1').hasClass('defocus')).toBe(true);
    expect(node('s').hasClass('defocus')).toBe(false);
    // Off again: the caller is back.
    fire('reachBtn', 'click');
    expect(node('p1').hasClass('defocus')).toBe(false);
  });

  it('Grid inside an opened container packs by link count, most-linked first', () => {
    const { cy, fire } = boot(sharedGraph());
    fire('internalsToggle', 'change', { target: { checked: true } });
    fire('layoutGrid', 'click');
    const tile = (id: string) => cy.getElementById('i~component~' + id).position();
    // s, o1 and o2... s has 2 links, p1 has 2, o3 has 1: the first tile (top-left) is a 2-link box.
    const tiles = ['p1', 'p2', 'o1', 'o2', 'o3', 's'].map((id) => ({ id, p: tile(id) }));
    tiles.sort((a, b) => (a.p.y - b.p.y) || (a.p.x - b.p.x));
    expect(['o1', 'o2', 'p1', 's']).toContain(tiles[0].id);
    expect(['p2', 'o3']).not.toContain(tiles[0].id);
  });
});
