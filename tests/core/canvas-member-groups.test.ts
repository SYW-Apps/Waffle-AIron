import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import realCytoscape from 'cytoscape';
import { setProjectRoot } from '../../src/utils/fs.js';
import {
  saveSystemSpec,
  saveSpec,
  saveComponentSpec,
  saveGroupSpec,
  invalidateSpecCache,
} from '../../src/core/specs.js';
import { buildCanvasModel, renderCanvasHtml } from '../../src/core/canvas.js';

const now = new Date().toISOString();

// Groups of subsystems and components on the canvas: the model carries them, and the generated
// engine draws each as one node that opens into its members (executed headlessly, as canvas-runtime does).

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function makeDomShim() {
  const elements: Record<string, any> = {};
  const handlers: Record<string, (ev: any) => void> = {};
  const stub = (id: string) => {
    if (!elements[id]) {
      const el: any = {
        _id: id,
        textContent: '',
        innerHTML: '',
        checked: false,
        value: '',
        style: {},
        classList: { add() {}, remove() {}, toggle() {} },
        addEventListener(ev: string, fn: (e: any) => void) { handlers[id + ':' + ev] = fn; },
        getAttribute() { return null; },
        // Attribute selectors ([data-…]) parse the element's innerHTML string
        // into clickable button stubs, so panel-rendered controls (flow/steps
        // buttons…) can be driven headlessly. Results are cached per selector
        // + markup so the script's wiring pass and the test share instances.
        _qsa: {} as Record<string, any[]>,
        querySelectorAll(sel: string) {
          const m = /^\[([a-zA-Z-]+)\]$/.exec(sel);
          if (!m || typeof el.innerHTML !== 'string') return [];
          const key = sel + '\u0000' + el.innerHTML;
          if (el._qsa[key]) return el._qsa[key];
          const out: any[] = [];
          for (const tag of el.innerHTML.match(new RegExp(`<[^>]*\\s${m[1]}="[^"]*"[^>]*>`, 'g')) ?? []) {
            const attrs: Record<string, string> = {};
            for (const am of tag.matchAll(/([a-zA-Z-]+)="([^"]*)"/g)) attrs[am[1]] = am[2];
            const btnHandlers: Record<string, (e: any) => void> = {};
            out.push({
              getAttribute: (k: string) => (k in attrs ? attrs[k] : null),
              addEventListener(ev: string, fn: (e: any) => void) { btnHandlers[ev] = fn; },
              click() { btnHandlers['click']?.({ stopPropagation() {} }); },
            });
          }
          el._qsa[key] = out;
          return out;
        },
        appendChild() {},
        removeChild() {},
        remove() {},
        click() {},
      };
      elements[id] = el;
    }
    return elements[id];
  };
  const document = {
    getElementById: stub,
    createElement() {
      let text = '';
      return {
        set textContent(v: string) { text = String(v); },
        get innerHTML() { return escapeHtml(text); },
        addEventListener() {},
        click() {},
        remove() {},
        href: '',
        download: '',
      };
    },
    addEventListener() {},
    body: {
      appendChild() {},
      setAttribute() {},
      removeAttribute() {},
      classList: { add() {}, remove() {}, toggle() {} },
    },
  };
  const fire = (id: string, ev: string, payload: any) => {
    const h = handlers[id + ':' + ev];
    if (!h) throw new Error(`no handler bound for ${id}:${ev}`);
    h(payload);
  };
  return { document, elements, fire };
}

/** Extract and execute the generated canvas scripts against headless cytoscape.
 *  `win` (optional) is injected as the script's `window`: passing a browser-ish
 *  stub flips the template's `inBrowser` detection ON, which activates the
 *  download path of the export buttons (Blob + object-URL). Omitting it keeps
 *  `typeof window === 'undefined'` — the behavior of all pre-existing tests. */
function bootCanvas(html: string, win?: any) {
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  const { document, elements, fire } = makeDomShim();
  const cyInstances: any[] = [];
  const cytoscape = (opts: any) => {
    const inst = realCytoscape({ ...opts, container: undefined, headless: true, styleEnabled: false });
    cyInstances.push(inst);
    return inst;
  };
  new Function('cytoscape', 'document', 'window', `${scripts[1]}\n${scripts[2]}`)(cytoscape, document, win);
  return { cy: cyInstances[0], instances: cyInstances, elements, fire };
}

/** Minimal window stub satisfying every `window.*` touch on the boot + export
 *  paths (embed check, panel sizing, resize listener, OpenAPI protocol guard). */
const makeBrowserWindow = () => ({
  location: { search: '', protocol: 'file:', pathname: '' },
  innerWidth: 1200,
  addEventListener() {},
  open() {},
});

const idPrefix = (cy: any, p: string) => cy.nodes().filter((n: any) => n.id().indexOf(p) === 0);


function bootWithOpts(html: string, opts?: any) {
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  const { document, elements, fire } = makeDomShim();
  const cyInstances: any[] = [];
  const cytoscape = (o: any) => {
    const inst = realCytoscape({ ...o, container: undefined, headless: true, styleEnabled: false });
    cyInstances.push(inst);
    return inst;
  };
  new Function('cytoscape', 'document', 'window', 'opts', `${scripts[1]}
${scripts[2]}`)(cytoscape, document, undefined, opts);
  return { cy: cyInstances[0], elements, fire };
}

describe('canvas model — groups of subsystems and components', () => {
  let proj: string;
  afterEach(() => {
    setProjectRoot(null);
    invalidateSpecCache();
    if (proj) fs.rmSync(proj, { recursive: true, force: true });
  });

  it('carries every group of subsystems or components, parents first, and each member its group and groupPath', () => {
    proj = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-canvas-mg-'));
    fs.mkdirSync(path.join(proj, '.wai', 'specs'), { recursive: true });
    setProjectRoot(proj);
    saveSystemSpec({ schemaVersion: '1.0.0', name: 'GroupSys', vision: 'v', boundaries: [], globalRequirements: [], createdAt: now, updatedAt: now });
    const intent = 'Keeps everything that moves money behind one named segment of the system.';
    const group = (id: string, holds: string, over: Record<string, unknown> = {}) =>
      saveGroupSpec({ kind: 'group', id, name: id.toUpperCase(), holds, intent, responsibility: intent, createdAt: now, updatedAt: now, ...over } as any);
    group('money', 'subsystems');
    group('ledgers', 'subsystems', { parent: 'money' });
    group('handlers', 'components', { subsystem: 'shipping' });
    group('shared-types', 'types');
    const sub = (id: string, over: Record<string, unknown> = {}) =>
      saveSpec('subsystem', { id, name: id, description: 'd', parentSystem: 'GroupSys', publicInterfaces: [], trustedLinks: [], createdAt: now, updatedAt: now, ...over } as any);
    sub('billing', { group: 'money' });
    sub('books', { group: 'ledgers' });
    sub('shipping');
    sub('loose', { group: 'handlers' }); // a components group named by a subsystem: ignored
    const comp = (id: string, over: Record<string, unknown> = {}) =>
      saveComponentSpec({ id, name: id, description: 'd', subsystem: 'shipping', componentType: 'Adapter', owns: [], dependsOn: [], createdAt: now, updatedAt: now, ...over } as any);
    comp('ship-a', { group: 'handlers' });
    comp('ship-b');

    const model = buildCanvasModel();
    expect(model.groups?.map((g) => [g.id, g.holds, g.chain.join('>'), g.parent ?? null, g.subsystem ?? null])).toEqual([
      ['handlers', 'components', 'handlers', null, 'shipping'],
      ['money', 'subsystems', 'money', null, null],
      ['ledgers', 'subsystems', 'money>ledgers', 'money', null],
    ]);
    expect(model.groups?.find((g) => g.id === 'money')).toMatchObject({ name: 'MONEY', intent, responsibility: intent });
    // Type groups stay apart.
    expect(model.typeGroups?.map((g) => g.id)).toEqual(['shared-types']);
    const byId = (list: { id: string; group?: string; groupPath?: string[] }[], id: string) => list.find((x) => x.id === id)!;
    expect(byId(model.subsystems, 'billing')).toMatchObject({ group: 'money', groupPath: ['money'] });
    expect(byId(model.subsystems, 'books')).toMatchObject({ group: 'ledgers', groupPath: ['money', 'ledgers'] });
    expect(byId(model.subsystems, 'shipping').group).toBeUndefined();
    expect(byId(model.subsystems, 'loose').group).toBeUndefined();
    expect(byId(model.components, 'ship-a')).toMatchObject({ group: 'handlers', groupPath: ['handlers'] });
    expect(byId(model.components, 'ship-b').group).toBeUndefined();
  });

  it('has no groups key when the tree holds none', () => {
    proj = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-canvas-mg-'));
    fs.mkdirSync(path.join(proj, '.wai', 'specs'), { recursive: true });
    setProjectRoot(proj);
    saveSystemSpec({ schemaVersion: '1.0.0', name: 'Plain', vision: 'v', boundaries: [], globalRequirements: [], createdAt: now, updatedAt: now });
    expect(buildCanvasModel().groups).toBeUndefined();
  });
});

/** A hand-built model: payments (billing, books) is a closed group on the system view; shipping reaches into it twice. */
function groupedModel(): any {
  const comp = (id: string, subsystem: string, dependsOn: string[], over: Record<string, unknown> = {}) => ({
    id, name: id, description: '', subsystem, componentType: 'Adapter', public: false, owns: [], dependsOn, interfaces: [], narratives: [], intents: [], ...over,
  });
  const sub = (id: string, over: Record<string, unknown> = {}) => ({ id, name: id, description: '', trustedLinks: [], ...over });
  return {
    system: { name: 'Shop' },
    generatedAt: '2026-01-01T00:00:00.000Z',
    subsystems: [
      sub('billing', { group: 'payments', groupPath: ['payments'] }),
      sub('books', { group: 'payments', groupPath: ['payments'] }),
      sub('shipping'),
    ],
    components: [
      comp('bill-portal', 'billing', [], { componentType: 'Portal' }),
      comp('bill-store', 'billing', [], { componentType: 'Store' }),
      comp('book-keeper', 'books', ['bill-portal']),
      comp('ship-a', 'shipping', ['bill-portal'], { group: 'carriers', groupPath: ['carriers'] }),
      comp('ship-b', 'shipping', ['bill-store'], { group: 'carriers', groupPath: ['carriers'] }),
      comp('ship-c', 'shipping', ['ship-a']),
    ],
    groups: [
      { id: 'carriers', name: 'Carriers', holds: 'components', subsystem: 'shipping', chain: ['carriers'], intent: 'Everything that talks to a carrier.', responsibility: 'Carrier adapters only.' },
      { id: 'payments', name: 'Payments', holds: 'subsystems', chain: ['payments'], intent: 'Everything that moves money.', responsibility: 'Billing and the books.' },
    ],
    edges: [
      { from: 'book-keeper', to: 'bill-portal', cross: true },
      { from: 'ship-a', to: 'bill-portal', cross: true },
      { from: 'ship-b', to: 'bill-store', cross: true },
      { from: 'ship-c', to: 'ship-a', cross: false },
    ],
    types: [], typeEdges: [], dataEdges: [],
    issues: [{ severity: 'warning', code: 'W1', message: 'a warning inside billing', specId: 'bill-store' }],
  };
}

describe('canvas runtime — groups of subsystems and components', () => {
  it('draws a closed subsystems group as one node with its count, folding the edges onto its members into one counted edge', () => {
    const { cy, elements } = bootWithOpts(renderCanvasHtml(groupedModel()));
    expect(cy.getElementById('s~billing').length).toBe(0);
    expect(cy.getElementById('s~books').length).toBe(0);
    const g = cy.getElementById('g~payments');
    expect(g.length).toBe(1);
    expect(g.hasClass('groupBox')).toBe(true);
    expect(g.hasClass('drillable')).toBe(true);
    expect(g.data('label')).toContain('Payments');
    expect(g.data('label')).toContain('2 subsystems');
    // Two edges from shipping onto two members fold into ONE edge into the group node, labelled with how many it stands for.
    const into = cy.edges().filter((e: any) => e.source().id() === 's~shipping' && e.target().id() === 'g~payments');
    expect(into.length).toBe(1);
    expect(into[0].data('lbl')).toBe('2 links');
    // Nothing else is drawn: the group and shipping only.
    expect(cy.nodes().map((n: any) => n.id()).sort()).toEqual(['g~payments', 's~shipping']);
    // Its intent and responsibility show in the side panel once it is selected.
    g.emit('tap');
    expect(elements['panel'].innerHTML).toContain('Everything that moves money.');
    expect(elements['panel'].innerHTML).toContain('Billing and the books.');
  });

  it('opens a group into its members, names it on the breadcrumb, and keeps the edges between members inside', () => {
    const { cy, elements } = bootWithOpts(renderCanvasHtml(groupedModel()));
    cy.getElementById('g~payments').emit('dbltap');
    expect(cy.nodes().filter((n: any) => !n.hasClass('ghost')).map((n: any) => n.id()).sort()).toEqual(['s~billing', 's~books']);
    // The outside endpoint of the edges onto the members is the external shipping, drawn as a ghost.
    expect(cy.getElementById('x~subsystem~shipping').length).toBe(1);
    const between = cy.edges().filter((e: any) => e.source().id() === 's~books' && e.target().id() === 's~billing');
    expect(between.length).toBe(1);
    const crumbs = elements['crumbs'].innerHTML as string;
    expect(crumbs).toContain('data-ck="group"');
    expect(crumbs).toContain('Payments');
    // The breadcrumb walks back out to the system view, where the group is closed again.
    cy.getElementById('s~billing').emit('dbltap');
    expect(elements['crumbs'].innerHTML).toMatch(/Payments[\s\S]*billing/);
  });

  it('draws a components group on its subsystem view and folds the edge onto a member into the group node', () => {
    const { cy } = bootWithOpts(renderCanvasHtml(groupedModel()));
    cy.getElementById('s~shipping').emit('dbltap');
    expect(cy.nodes().filter((n: any) => !n.hasClass('ghost')).map((n: any) => n.id()).sort()).toEqual(['c~ship-c', 'g~carriers']);
    expect(cy.getElementById('g~carriers').data('label')).toContain('2 components');
    // ship-c depends on ship-a, which sits in the closed group.
    const edge = cy.edges().filter((e: any) => e.source().id() === 'c~ship-c' && e.target().id() === 'g~carriers');
    expect(edge.length).toBe(1);
    cy.getElementById('g~carriers').emit('dbltap');
    expect(cy.nodes().filter((n: any) => !n.hasClass('ghost')).map((n: any) => n.id()).sort()).toEqual(['c~ship-a', 'c~ship-b']);
  });

  it('marks a closed group with the findings of its members', () => {
    const on = bootWithOpts(renderCanvasHtml(groupedModel()), { showIssues: true });
    expect(on.cy.getElementById('g~payments').hasClass('hasIssue')).toBe(true);
    expect(on.cy.getElementById('s~shipping').hasClass('hasIssue')).toBe(false);
    const off = bootWithOpts(renderCanvasHtml(groupedModel()));
    expect(off.cy.getElementById('g~payments').hasClass('hasIssue')).toBe(false);
  });

  it('draws the same nodes and edges as a tree with no groups, one click deeper', () => {
    const flat = groupedModel();
    flat.groups = [];
    flat.subsystems.forEach((s: any) => { delete s.group; delete s.groupPath; });
    flat.components.forEach((c: any) => { delete c.group; delete c.groupPath; });
    const plain = bootWithOpts(renderCanvasHtml(flat));
    expect(plain.cy.nodes().map((n: any) => n.id()).sort()).toEqual(['s~billing', 's~books', 's~shipping']);
    expect(plain.cy.edges().length).toBe(2);
  });
});


describe('exports of a view with a closed group', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  /** Boot in browser mode with Blob and object URLs captured, open shipping, and click one export button. */
  function exportOf(button: string): string {
    const texts: string[] = [];
    vi.stubGlobal('Blob', class { constructor(parts: string[]) { texts.push(parts.join('')); } });
    vi.stubGlobal('URL', { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} });
    const { cy, fire } = bootCanvas(renderCanvasHtml(groupedModel()), makeBrowserWindow());
    cy.getElementById('s~shipping').emit('dbltap');
    fire(button, 'click', {});
    expect(texts).toHaveLength(1);
    return texts[0];
  }

  it('draws the group node in draw.io and folds the edge onto its member into it', () => {
    const xml = exportOf('expDrawio');
    expect(xml).toMatch(/<mxCell id="grp_carriers" value="Carriers&#10;2 components|<mxCell id="grp_carriers" value="Carriers\n2 components/);
    expect(xml).toContain('source="comp_ship-c" target="grp_carriers"');
    expect(xml).not.toContain('comp_ship-a');
  });

  it('draws the group node in Excalidraw and binds the folded arrow to it', () => {
    const scene = JSON.parse(exportOf('expExcalidraw')) as { elements: any[] };
    expect(scene.elements.some((e) => e.id === 'grp-carriers' && e.type === 'rectangle')).toBe(true);
    const arrows = scene.elements.filter((e) => e.type === 'arrow');
    expect(arrows.some((a) => a.endBinding?.elementId === 'grp-carriers' && a.startBinding?.elementId === 'comp-ship-c')).toBe(true);
  });
});
