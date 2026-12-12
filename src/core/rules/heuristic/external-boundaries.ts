import { SddRule } from '../types.js';
import {
  externalSystemTokens, implementationReaches, implementationSourceFiles, isDraftSubsystem, isRuntimeSystem, MIN_TOKEN_LENGTH,
  type ComponentSpec, type ImplementationSpec, type MethodSignature,
} from '../../../models/index.js';

/**
 * External-boundary rules: in each project, an L4 that declares `reaches`
 * (e.g. ["postnl@v5"]) makes its component's ownership tree the external
 * system's home in that project. The rest of the project may only know the
 * boundary's intent interface — that is what makes the implementation
 * swappable (mysql → postgresql) without contract change. No hardcoded vendor
 * lists: only the tokens of catalogue entries a design reaches are policed, so
 * the rule never fires on a tree that doesn't opt in. WHICH stereotype may
 * reach one at all is external-binding's question.
 *
 * A home is per project, keyed by (project, entry id): a reach is resolved in
 * its own project's catalogue and a spec is judged only against the homes of
 * its own project. The tokens are the catalogue entry's (external_system.tokens:
 * its `matches`, else its id), defined once there — a package named after an
 * ordinary word of the tree (the `yaml` package and the YAML format every spec
 * names) says so in its entry's `matches`, and the id is then only the label
 * findings carry.
 */

/**
 * The words of a text, lower-cased: split at every character that is not a
 * letter or digit, where a lower-case letter or digit meets an upper-case one
 * (MySqlStore is my, sql, store), and before the last upper-case letter of an
 * upper-case run a lower-case letter follows (POSTNLClient is postnl, client).
 */
function catalogueWords(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z])(?=[A-Z][a-z])/g, '$1 ')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/**
 * Whole-word matcher for one catalogue token. The token's parts fuse
 * ("js-yaml" → "jsyaml"); a text hits when a run of its consecutive words
 * (catalogueWords) fuses to exactly that: "MySqlCustomerStore" and "my sql"
 * hit "mysql", prose "Google Sheets" hits "google-sheets", while
 * "synchronous" never hits "chrono" and "postgresql" never hits "postgres".
 * Returns null for a token under 3 significant characters — too noisy to
 * police.
 */
function makeMatcher(tech: string): ((text: string | undefined | null) => boolean) | null {
  const joined = tech.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).join('');
  if (joined.length < MIN_TOKEN_LENGTH) return null;
  return (text) => {
    if (!text) return false;
    const words = catalogueWords(text);
    for (let i = 0; i < words.length; i++) {
      let fused = '';
      for (let j = i; j < words.length && fused.length < joined.length; j++) {
        fused += words[j];
        if (fused === joined) return true;
      }
    }
    return false;
  };
}

/** An empty home for one external system in one project: it matches a text when any matcher added to it later does. */
function newHome(label: string, project: string): TechHome {
  const home: TechHome = {
    label,
    project,
    matchers: [],
    match: (text) => home.matchers.some((m) => m(text)),
    ownerComponents: new Set<string>(),
    scope: new Set<string>(),
  };
  return home;
}

/** The identifier surfaces of a contract method (prose descriptions excluded). */
function contractIdentifiers(m: MethodSignature): string {
  const parts: string[] = [m.name, m.signature, m.returns];
  for (const p of m.params ?? []) parts.push(p.name, p.type);
  if (m.endpoint) parts.push(Object.values(m.endpoint).map(String).join(' '));
  return parts.join(' ');
}

/**
 * The stereotypes that may reach an external system at all (external-binding's
 * DATA_LAYER). Their PROSE naming an external system describes their own
 * realization — "in memory now, Redis later" — which is no binding and no
 * leak; their identifiers still are.
 */
const SEAMS = new Set(['Adapter', 'Store', 'Registry', 'Index', 'Observer']);

/** One reach an implementation declares — the entry id and the tokens it is matched by — with the declaring component and its project. */
interface ReachDeclaration {
  comp: ComponentSpec;
  project: string;
  name: string;
  tokens: string[];
}

/** The scope one external system is at home in within one project, the matchers of its tokens, and who declared it. */
interface TechHome {
  label: string;
  project: string;
  matchers: ((text: string | undefined | null) => boolean)[];
  match: (text: string | undefined | null) => boolean;
  ownerComponents: Set<string>;
  scope: Set<string>;
}

export const externalBoundariesRule: SddRule = {
  name: 'external-boundaries',
  judges: 'design',
  description: "An external system stays behind the boundary that reaches it: in each project, an L4 that declares `reaches` (e.g. [postnl@v5]) makes its component's ownership tree the system's home in that project. A home is per project: another project's declaration never widens or narrows it, so a family run judges each project against its own declarations only, and a spec is judged only against the homes of its own project. References outside the home are leakage, and L3 contract identifiers must stay intent-language — the contract is the swap seam, so the system's name is wrong even on the owning component's own interface. A word in prose is not a reach: the PROSE of a seam (an Adapter, Store, Registry or Index, or an Observer subscribing to a messaging system — the stereotypes that may reach one at all) — its component description, its contract's descriptions and its implementations' descriptions, intents and step prose — names the system about its own realization (\"in memory now, Redis later\"), so it is not leakage; its identifiers (id, name, dependsOn, owns, basePath, a step's call target, a source file) still are, and every surface of any other stereotype still is. Only the catalogue entry's tokens are policed (external_system.tokens: its `matches`, else its id), defined once in the catalogue; a reach naming an entry the catalogue lacks polices nothing (external-reaches reports it), a word no entry names is policed nowhere, and a runtime entry (external_system_kind runtime) is never a home, its tokens policed nowhere. A token matches whole words only: text splits into words at every character that is not a letter or digit, where a lower-case letter or digit meets an upper-case one, and before the last upper-case letter of an upper-case run that a lower-case letter follows (POSTNLClient is postnl and client), lower-cased, and a token, its parts fused, hits when a run of consecutive words fuses to exactly it. So MySqlCustomerStore hits mysql and the prose \"Google Sheets\" hits google-sheets, while synchronous never hits chrono and postgresql never hits postgres: an entry lists every spelling its system goes by in its matches. Tokens under 3 characters are not policed. Two reaches of one entry in a project, whatever versions they name, are one home. The catalogue declares the findings contract these codes keep: EXTERNAL_LEAKAGE is recoded from TECH_LEAKAGE and EXTERNAL_NAME_IN_CONTRACT from VENDOR_NAME_IN_CONTRACT since 7.0.0, at the same sites.",
  codes: [
    { code: 'EXTERNAL_LEAKAGE', defaultSeverity: 'warning', summary: 'An external system referenced outside the boundary that reaches it', recodedFrom: [{ code: 'TECH_LEAKAGE', since: '7.0.0' }] },
    { code: 'EXTERNAL_NAME_IN_CONTRACT', defaultSeverity: 'warning', summary: 'An external system\'s name in L3 contract identifiers', recodedFrom: [{ code: 'VENDOR_NAME_IN_CONTRACT', since: '7.0.0' }] },
  ],
  check(ctx) {
    // -- ownership helpers ----------------------------------------------------
    // A PLAIN owner map: every `owns` claim, last claimant winning, including
    // the ones pattern-membership reports as illegal. ctx.ownershipIndex()
    // reads only LEGAL claims, and swapping this for it would widen a home's
    // scope on a tree that already carries an ownership error — turning one
    // finding into two. That is a doctrine decision, not a refactor.
    const ownerOf = new Map<string, string>();
    for (const c of ctx.components) for (const m of c.owns) ownerOf.set(m, c.id);

    const ownershipRoot = (id: string): string => {
      const seen = new Set<string>();
      let cur = id;
      while (ownerOf.has(cur) && !seen.has(cur)) {
        seen.add(cur);
        cur = ownerOf.get(cur)!;
      }
      return cur;
    };

    const ownsClosure = (rootId: string): Set<string> => {
      const out = new Set<string>([rootId]);
      const queue = [rootId];
      while (queue.length) {
        const c = ctx.componentMap.get(queue.shift()!);
        for (const m of c?.owns ?? []) {
          if (!out.has(m)) { out.add(m); queue.push(m); }
        }
      }
      return out;
    };

    // -- collect declarations → per-project, per-entry owning scopes -----------
    // Every reach, paired with the component that declares it, its project and
    // the tokens of the entry its project's catalogue holds under that id: a
    // dangling contract declares nothing (the hierarchy rule reports it), and a
    // reach whose entry the catalogue lacks carries no tokens (external-reaches
    // reports it).
    const declarations: ReachDeclaration[] = [];
    for (const impl of ctx.implementations) {
      if (!impl.reaches?.length) continue;
      const intf = ctx.interfaceMap.get(impl.contract);
      const comp = intf ? ctx.componentMap.get(intf.component) : undefined;
      // An abstraction reaches nothing (abstraction-shape reports it).
      if (!comp || comp.abstract === true) continue;
      for (const reach of implementationReaches(impl)) {
        const entry = ctx.externalSystemOf(impl.id, reach.system);
        // A runtime entry declares nothing: it is never a home, its tokens policed nowhere.
        if (isRuntimeSystem(entry)) continue;
        declarations.push({ comp, project: ctx.projectOf(impl.id), name: reach.system, tokens: entry ? externalSystemTokens(entry) : [] });
      }
    }

    // The owning scope of a declaring component: the whole ownership tree
    // containing it (pattern root + members), those components' contracts and
    // implementations, and the ancestor subsystem chain. Memoized, because a
    // component that declares several tokens has one scope.
    const scopes = new Map<string, Set<string>>();
    const scopeOf = (comp: ComponentSpec): Set<string> => {
      const cached = scopes.get(comp.id);
      if (cached) return cached;
      const compSet = ownsClosure(ownershipRoot(comp.id));
      const scope = new Set<string>(compSet);
      for (const i of ctx.interfaces) if (compSet.has(i.component)) scope.add(i.id);
      for (const im of ctx.implementations) {
        const owner = ctx.interfaceMap.get(im.contract)?.component;
        if (owner && compSet.has(owner)) scope.add(im.id);
      }
      for (const cid of compSet) {
        const subId = ctx.componentMap.get(cid)?.subsystem;
        if (!subId) continue;
        for (const s of ctx.subsystems) {
          if (subId === s.id || subId.startsWith(`${s.id}::`)) scope.add(s.id);
        }
      }
      scopes.set(comp.id, scope);
      return scope;
    };

    // Keyed by the project and the entry id, so two reaches of one entry in a
    // project share a home whatever versions they name, and one project's reach
    // never widens another's; a home matches a text when any of its tokens does.
    const homes = new Map<string, TechHome>();
    for (const { comp, project, name, tokens } of declarations) {
      // A reach whose tokens police nothing (a 2-letter package name) still
      // puts its component INSIDE the home.
      const matchers = tokens.map(makeMatcher).filter((m): m is NonNullable<typeof m> => m !== null);
      const key = JSON.stringify([project, name]);
      const home = homes.get(key) ?? newHome(name, project);
      home.matchers.push(...matchers);
      home.ownerComponents.add(comp.id);
      for (const id of scopeOf(comp)) home.scope.add(id);
      homes.set(key, home);
    }
    // A home none of whose declarations brought a policeable token cannot be
    // matched without drowning in noise.
    for (const [key, home] of homes) if (home.matchers.length === 0) homes.delete(key);
    if (homes.size === 0) return;

    const ownersDesc = (h: TechHome): string => [...h.ownerComponents].map(c => `"${c}"`).join(', ');
    // A word in a seam's prose is not a binding (see SEAMS).
    const isSeam = (componentId: string | undefined): boolean =>
      componentId !== undefined && SEAMS.has(ctx.componentMap.get(componentId)?.componentType ?? '');

    for (const home of homes.values()) {
      // L3 identifier surfaces — ALL interfaces, including the owning
      // component's own: the contract is the swap seam, so the vendor name
      // is wrong even there. (Prose descriptions inside the owning scope may
      // name the tech — that is honest documentation, not coupling.)
      for (const intf of ctx.interfaces) {
        if (ctx.projectOf(intf.id) !== home.project) continue;
        const offending = intf.methods.filter(m => home.match(contractIdentifiers(m))).map(m => m.name);
        if (offending.length) {
          ctx.addIssue(
            'warning',
            'EXTERNAL_NAME_IN_CONTRACT',
            `Interface "${intf.id}" exposes external system "${home.label}" in contract identifiers (method${offending.length > 1 ? 's' : ''}: ${offending.join(', ')}). Name the intent, not the vendor — the external system is reached by component ${ownersDesc(home)} and must stay swappable behind this contract.`,
            intf.id,
            ctx.isComponentDraft(intf.component) || intf.status === 'draft' || intf.status === 'design',
          );
        }
      }

      // Leakage — every spec outside the owning scope, all text surfaces.
      for (const comp of ctx.components) {
        if (home.scope.has(comp.id) || ctx.projectOf(comp.id) !== home.project) continue;
        const surfaces: [string, string | undefined][] = [
          ['id/name', `${comp.id} ${comp.name}`],
          ['description', isSeam(comp.id) ? undefined : comp.description],
          ['dependsOn', comp.dependsOn.join(' ')],
          ['owns', comp.owns.join(' ')],
          ['basePath', comp.basePath],
        ];
        const found = surfaces.filter(([, t]) => home.match(t)).map(([s]) => s);
        if (found.length) {
          ctx.addIssue(
            'warning',
            'EXTERNAL_LEAKAGE',
            `Component "${comp.id}" references "${home.label}" (${found.join(', ')}) outside its owning boundary — the external system lives behind component ${ownersDesc(home)}. Route through that boundary's intent interface.`,
            comp.id,
            ctx.isComponentDraft(comp.id),
          );
        }
      }

      for (const sub of ctx.subsystems) {
        if (home.scope.has(sub.id) || ctx.projectOf(sub.id) !== home.project) continue;
        if (home.match(`${sub.id} ${sub.name} ${sub.description}`)) {
          ctx.addIssue(
            'warning',
            'EXTERNAL_LEAKAGE',
            `Subsystem "${sub.id}" references "${home.label}" outside the external system's owning boundary (component ${ownersDesc(home)}).`,
            sub.id,
            isDraftSubsystem(sub),
          );
        }
      }

      for (const intf of ctx.interfaces) {
        if (home.scope.has(intf.id) || ctx.projectOf(intf.id) !== home.project || isSeam(intf.component)) continue;
        const prose = [intf.description, ...intf.methods.map(m => m.description)].join(' ');
        if (home.match(prose)) {
          ctx.addIssue(
            'warning',
            'EXTERNAL_LEAKAGE',
            `Interface "${intf.id}" describes "${home.label}" outside its owning boundary (component ${ownersDesc(home)}) — consumers must not know backend specifics.`,
            intf.id,
            ctx.isComponentDraft(intf.component) || intf.status === 'draft' || intf.status === 'design',
          );
        }
      }

      for (const impl of ctx.implementations) {
        if (home.scope.has(impl.id) || ctx.projectOf(impl.id) !== home.project) continue;
        if (home.match(implementationText(impl, !isSeam(ctx.interfaceMap.get(impl.contract)?.component)))) {
          ctx.addIssue(
            'warning',
            'EXTERNAL_LEAKAGE',
            `Implementation "${impl.id}" references "${home.label}" outside its owning boundary — call the intent interface of component ${ownersDesc(home)} instead of naming its external system.`,
            impl.id,
            ctx.isImplementationDraft(impl),
          );
        }
      }

      // Types are shared data space — vendor-specific shapes don't belong in
      // it at all, so every type is scanned (there is no owning exemption).
      for (const t of ctx.types) {
        if (ctx.projectOf(t.id) !== home.project) continue;
        const parts: string[] = [t.id, t.name, t.description ?? ''];
        for (const f of t.fields ?? []) parts.push(f.name, f.type);
        for (const m of t.methods ?? []) parts.push(m.name, m.signature, m.returns);
        if (home.match(parts.join(' '))) {
          ctx.addIssue(
            'warning',
            'EXTERNAL_LEAKAGE',
            `Type "${t.id}" carries external system "${home.label}" in the shared type space — vendor-specific shapes belong inside the owning boundary (component ${ownersDesc(home)}), or the type should be renamed to its intent.`,
            t.id,
          );
        }
      }
    }
  },
};

/**
 * The text surfaces of an implementation: its files and every narrative step's
 * call target, and — with `prose` — its own description, its methods' intents
 * and every step's prose fields (a seam's implementation passes false).
 */
function implementationText(impl: ImplementationSpec, prose: boolean): string {
  const parts: (string | undefined)[] = [...implementationSourceFiles(impl)];
  if (prose) parts.push(impl.description);
  for (const m of impl.methods) {
    if (prose) parts.push(m.intent);
    for (const s of m.narrative ?? []) {
      parts.push(s.targetComponent, s.targetMethod);
      if (!prose) continue;
      parts.push(s.description, s.condition, s.over, s.on, s.outcome, s.error);
      for (const c of s.cases ?? []) parts.push(c.value);
      for (const c of s.catches ?? []) parts.push(c.error);
    }
  }
  return parts.filter(Boolean).join(' ');
}
