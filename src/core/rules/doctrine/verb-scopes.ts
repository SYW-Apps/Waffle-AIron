import type { ComponentSpec } from '../../../models/index.js';
import { RuleContext, SddRule } from '../types.js';
import { localVerbSecurity, schemeNames } from '../request-pipeline.js';

// ---------------------------------------------------------------------------
// verb-scopes — a verb's (or dispatch capability's) scopes must each be offered
// by a scheme that runs for it: its authenticating guards' schemes, else the
// Portal's own auth.
// ---------------------------------------------------------------------------

/** One unit that declares scopes: a contract method, or a dispatch capability. */
interface ScopedUnit {
  comp: ComponentSpec | undefined;
  compId: string;
  name: string;
  scopes: string[];
  specId: string;
  at: string;
  kind: 'verb' | 'capability';
}

/** Step 1: every method and capability declaring a non-empty scopes list. */
function scopedUnits(ctx: RuleContext): ScopedUnit[] {
  const units: ScopedUnit[] = [];
  for (const intf of ctx.interfaces) {
    for (const m of intf.methods) {
      if (!m.scopes?.length) continue;
      units.push({ comp: ctx.componentMap.get(intf.component), compId: intf.component, name: m.name, scopes: m.scopes, specId: intf.id, at: m.name, kind: 'verb' });
    }
  }
  for (const comp of ctx.components) {
    if (comp.componentType !== 'Portal') continue;
    for (const d of comp.dispatch ?? []) {
      if (!d.scopes?.length) continue;
      units.push({ comp, compId: comp.id, name: d.capability, scopes: d.scopes, specId: comp.id, at: `dispatch[${d.capability}]`, kind: 'capability' });
    }
  }
  return units;
}

/** Steps 5-9: the scopes no scheme running for the unit offers. */
function judgeUnit(ctx: RuleContext, u: ScopedUnit): void {
  const isPortal = u.comp?.componentType === 'Portal';
  const schemes = isPortal ? localVerbSecurity(u.comp!, u.name).filter((s) => s.scheme !== 'none') : [];
  const offered = new Set(schemes.flatMap((s) => (s.scopes ?? []).map((o) => o.name)));
  const draft = ctx.isComponentDraft(u.compId);
  for (const s of u.scopes) {
    if (offered.has(s)) continue;
    const running = !isPortal
      ? `"${u.compId}" is no Portal, so no scheme runs for it at all`
      : schemes.length === 0
        ? `no scheme runs for it (Portal "${u.compId}" declares no auth and no authenticating guard runs for it)`
        : `the schemes that run for it (${schemeNames(schemes)}) offer ${offered.size > 0 ? [...offered].join(', ') : 'no scopes'}`;
    ctx.addIssue('error', 'SCOPE_UNDECLARED', `The ${u.kind} "${u.name}" of "${u.compId}" requires the scope "${s}", but ${running}. Offer the scope on a scheme that runs for it (the Portal's auth, or an authenticating guard's), or drop it.`, u.specId, draft, undefined, { at: u.at });
  }
}

export const verbScopesRule: SddRule = {
  name: 'verb-scopes',
  judges: 'design',
  description:
    'A contract method\'s scopes are what a caller\'s credential must grant, so each must be offered by a scheme that runs for that verb: the schemes of the authenticating guards (guards carrying auth) of the Portal\'s pipeline that run for the verb, else, when none does, the Portal\'s own auth — for every scheme kind, not only oauth2 (OpenAPI 3.1 allows role lists). A dispatch table entry on a generic dispatch Portal may declare scopes too (dispatch_binding.scopes): they are the capability\'s scopes, judged exactly as a verb\'s against the schemes that run for the capability (a guard\'s verbs may list capabilities). A scope on a method of a non-Portal contract has no scheme at all and is reported the same way. An abstract Portal binds no auth, so its verbs\' scopes are never judged on the abstraction: implements-contracts holds every implementer Portal that restates the verb to the same scopes (IMPLEMENTS_MISMATCH), and this rule keeps judging those scopes, as each concrete Portal\'s own, against that Portal\'s schemes.',
  codes: [
    { code: 'SCOPE_UNDECLARED', defaultSeverity: 'error', summary: 'A verb\'s or dispatch capability\'s scope that no scheme running for it (an authenticating guard\'s auth, else the Portal\'s auth) lists, or a scope on a method of a non-Portal contract' },
  ],
  check(ctx) {
    for (const u of scopedUnits(ctx)) {
      // Steps 3-4: an abstract Portal binds no auth; implementers are judged.
      if (u.comp?.componentType === 'Portal' && u.comp.abstract === true) continue;
      judgeUnit(ctx, u);
    }
  },
};
