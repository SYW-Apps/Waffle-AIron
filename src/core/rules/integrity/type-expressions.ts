import { isDraftSubsystem, isTypeVocabulary, typeProblemIntProposal, type TypeExpressionProblem } from '../../../models/index.js';
import { RuleContext, SddRule } from '../types.js';

// ---------------------------------------------------------------------------
// type-expressions — what the scan's type canonicalisation recorded about the
// stored spellings. Every reader is handed canonical text (the loader
// canonicalises in memory), so the stored form lives only in the file — which
// is what a diff, a review and a lock approval read — and in the facts the
// loader keeps of it. This rule reports those facts, one finding per
// position: the ones the writer would refuse today, and the aliases any save
// rewrites. It never parses anything itself: the loader read every position
// once, and two readings could disagree.
// ---------------------------------------------------------------------------

/** Whether the spec holding a position is judged in a draft context. */
function draftContext(ctx: RuleContext, specId: string, kind: 'interface' | 'type' | 'component' | undefined): boolean {
  if (kind === 'component') return ctx.isComponentDraft(specId);
  if (kind === 'interface') {
    const intf = ctx.interfaceMap.get(specId);
    return !!intf && (ctx.isComponentDraft(intf.component) || intf.status === 'draft' || intf.status === 'design');
  }
  const type = ctx.types.find((t) => t.id === specId);
  const sub = type?.subsystem ? ctx.subsystems.find((s) => s.id === type.subsystem) : undefined;
  return !!sub && (sub.status === 'draft' || sub.status === 'design');
}

/**
 * The site a position's path names: the method for anything under
 * `methods.<name>`, the field for `fields.<name>`, and the path itself for a
 * signature type's own `params.<name>` and `returns`.
 */
function siteOf(path: string): string {
  const [head, name] = path.split('.');
  return (head === 'methods' || head === 'fields') && name ? name : path;
}

/** Where a position stands, in the words a message uses. */
function located(kind: string | undefined, specId: string, path: string | undefined): string {
  return `${path ? `"${path}" of ` : ''}${kind ?? 'spec'} "${specId}"`;
}

/** The bare generic head a "needs its type arguments" problem names, or null for any other problem. */
function bareGenericName(problem: TypeExpressionProblem): string | null {
  if (problem.code !== 'TYPE_EXPRESSION_INVALID') return null;
  return /"([^"]+)" needs its type arguments$/.exec(problem.detail)?.[1] ?? null;
}

/**
 * The type a bare generic head most likely means, when one carries its name ignoring case: a type
 * of this project, or a name an external or member exports (through a `*` import, or not imported).
 */
function typeCarrying(ctx: RuleContext, name: string): string | null {
  const own = ctx.types.find((t) => t.id.toLowerCase() === name.toLowerCase() && ctx.projectOf(t.id) === '');
  if (own) return `"${own.id}" of this project`;
  const imported = ctx.importOfName(name);
  if (imported) return imported;
  const hint = ctx.importHint(name);
  return hint ? `an external or member exports under that name (imported by ${hint})` : null;
}

/**
 * A bare generic head that is also a type's name: the text most likely means that type, which type
 * vocabulary shadows. Advising the generic form would write a different shape that still validates,
 * so the message names the type and the rename instead. Null when the problem is not that case.
 */
function shadowedGenericMessage(ctx: RuleContext, problem: TypeExpressionProblem, specId: string): string | null {
  const name = bareGenericName(problem);
  const target = name ? typeCarrying(ctx, name) : null;
  if (!name || !target) return null;
  const where = located(problem.kind, specId, problem.path);
  return `Rename the type ${target} (sdd_rename_type) and reference it by its new id at ${where}: "${name}" there most likely means that type, but the grammar reads it as a generic head that needs its type arguments — type vocabulary shadows the type, so no bare reference reaches it. Do not write ${problem.replacement ?? 'the generic form'}: it would describe a different shape and still validate. Every reader treats the position as opaque any until it is fixed.`;
}

/** The message one problem is reported with: what is wrong and what to write instead. */
function problemMessage(problem: TypeExpressionProblem, specId: string): string {
  const where = located(problem.kind, specId, problem.path);
  const replacement = problem.replacement ? ` Write ${problem.replacement} instead.` : '';
  switch (problem.code) {
    case 'TYPE_EXPRESSION_INVALID':
      return `The type at ${where} does not parse under the type grammar: ${problem.detail}.${replacement} Every reader treats the position as opaque any until it does.`;
    case 'TYPE_POSITION_INVALID':
      return `The type at ${where} breaks a position rule: ${problem.detail}.${replacement}`;
    case 'TYPE_FORM_UNSUPPORTED':
      return `The type at ${where} uses a form the type grammar leaves out: ${problem.detail}.${replacement} Every reader treats the position as opaque any until it is remodelled; the writer refuses it in a new write.`;
    case 'TYPE_NOT_NEUTRAL': {
      if (problem.replacement === 'int or float') {
        const proposal = typeProblemIntProposal({ ...problem, specId })
          ? ` Its name says a whole number, so \`wairon doctor\` proposes int here — confirm it by writing int, or write float.`
          : ' Write int or float.';
        return `The type at ${where} is "${problem.written}": number does not say whether it holds an integer — int or float?${proposal} Until then it is read as float.`;
      }
      return `The type at ${where} is "${problem.written}": ${problem.detail}, so it is read as any.${replacement}`;
    }
  }
}

/** The findings that leave a position unread, so it cannot be judged neutral or stale. */
const UNREADABLE_POSITION = ['TYPE_EXPRESSION_INVALID', 'TYPE_POSITION_INVALID', 'TYPE_FORM_UNSUPPORTED'];

/** The warning a type name that is type vocabulary earns, and what to do about it. */
function shadowedMessage(typeId: string, name: string, viaExport: boolean): string {
  const what = viaExport ? `its public name "${name}"` : 'its id';
  return `Rename type "${typeId}" (sdd_rename_type): ${what} is type vocabulary, so no bare reference can name it — a qualified alias::name still reaches it.`;
}

/** Steps 6-7: every type id, and every export's public name for a type, that is type vocabulary ignoring case. */
function reportShadowedNames(ctx: RuleContext): void {
  for (const t of ctx.types) {
    if (!isTypeVocabulary(t.id) || !ctx.isSpecInScope(t.id)) continue;
    const sub = ctx.subsystems.find((x) => x.id === t.subsystem);
    ctx.addIssue('warning', 'TYPE_NAME_SHADOWED_BY_VOCABULARY', shadowedMessage(t.id, t.id, false), t.id, sub ? isDraftSubsystem(sub) : false);
  }
  const entry = (owner: string, draft: boolean, e: { as?: string; typeDef?: string }): void => {
    if (!e.typeDef || !e.as || !isTypeVocabulary(e.as) || !ctx.isSpecInScope(owner)) return;
    ctx.addIssue('warning', 'TYPE_NAME_SHADOWED_BY_VOCABULARY', shadowedMessage(e.typeDef, e.as, true), owner, draft, undefined, { at: e.as });
  };
  for (const sub of ctx.subsystems) for (const pi of sub.publicInterfaces) entry(sub.id, isDraftSubsystem(sub), pi);
  for (const e of ctx.system.publicInterfaces ?? []) entry(ctx.system.name ?? 'system', false, e);
}

export const typeExpressionsRule: SddRule = {
  name: 'type-expressions',
  judges: 'design',
  description:
    "Reports what the scan's type canonicalisation recorded (ctx.typeSpellingFacts), one finding per position, located by spec and path: a stored text that does not parse (TYPE_EXPRESSION_INVALID); one that breaks a position rule — void, async or result out of place, a map key that is not string, int or an enum, a named scalar's holds that is not one primitive other than void (any is an open value), `T??` (TYPE_POSITION_INVALID); one using a form the grammar leaves out — an inline object shape, an inline function type, a string-literal union, a union mixing in a primitive or a collection, an intersection, a utility type or a tuple (TYPE_FORM_UNSUPPORTED); one naming `number` or a legacy builtin with no neutral meaning (TYPE_NOT_NEUTRAL); and one that is an alias of its canonical spelling (TYPE_SPELLING_STALE, which any save or doctor --fix repairs). Every message names the replacement: `number` asks \"int or float?\" (and says when the doctor repair proposes int), a function type names a signature type, a literal union an enum (which the doctor repair proposes), an inline object, a mixed union or a tuple a named value-object. A tuple is recognised in both spellings, TypeScript's `[A, B]` and Rust's `(A, B)`, and so is the unit `()` (void); when its elements name legacy builtins with no neutral meaning (Uuid, Arc), the tuple's message names each with the replacement TYPE_NOT_NEUTRAL would name for it, so the value-object it asks for is written neutral the first time. A one-element bracket `[T]` is no tuple: it is a slice or sequence spelling, and its replacement is `list<T>`, named with T as written. A generic named bare, without its type arguments, names its canonical form with a placeholder for them: `Promise` advises `async T` (async is a returns prefix, never a generic: `async<T>` is not in the grammar), `Option` advises `T?`, and any other generic its form with `<...>`. When that bare name is also, ignoring case, the id of a type of this project or a name an external or member exports (imported or not), the text most likely means that type, which type vocabulary shadows: the message names it and says to rename it (sdd_rename_type) and reference the new id, and never advises the generic form, which would write a different, validating shape. A text that is a valid type followed by a trailing note — the longest prefix that parses, followed by a remainder starting with `(`, an em or en dash, ` - ` or `;`, which is never parsed itself — is still TYPE_EXPRESSION_INVALID, and its message names the type that precedes the note in its canonical spelling, exactly as `returns` would store it, and says to move the note into the description; when that type names a legacy builtin with no neutral meaning, it is still shown canonical around that name — `Result<Uuid, E>` reads `result<Uuid, E>`, the builtin kept as written, never the raw prefix — and the message adds the replacement TYPE_NOT_NEUTRAL would name for it, so every fix the position needs is in one finding. A type whose id, or an export's public name for it (`as`), is type vocabulary ignoring case — a primitive, an alias, a generic head such as promise or list, or a legacy builtin such as uuid or error — can never be named by a bare reference, which the grammar reads as that vocabulary first: TYPE_NAME_SHADOWED_BY_VOCABULARY on the type spec or the export table naming it, saying a qualified `alias::name` still reaches it and to rename it (sdd_rename_type). The writer refuses all but the stale spelling at write time; on load every one of them is a warning — these findings are how a tree that held them before the grammar existed is told, while it still loads, stays lockable with its debt in view, and its consumers read the position as opaque any, which never invents a shape. The catalogue declares the findings contract these codes keep: TYPE_FORM_UNSUPPORTED is recoded from TYPE_EXPRESSION_INVALID since 7.0.0 (the Rust tuple), at the same site; TYPE_NOT_NEUTRAL and TYPE_SPELLING_STALE are unjudged at a site where TYPE_EXPRESSION_INVALID, TYPE_POSITION_INVALID or TYPE_FORM_UNSUPPORTED fires, since a position that does not read cannot be judged neutral or stale. No finding when the run carries no facts (a candidate run).",
  codes: [
    { code: 'TYPE_EXPRESSION_INVALID', defaultSeverity: 'warning', summary: 'A structured type position does not parse under the type grammar' },
    { code: 'TYPE_POSITION_INVALID', defaultSeverity: 'warning', summary: 'A type position breaks a position rule: void, async or result out of place, a non-scalar map key, or T??' },
    { code: 'TYPE_FORM_UNSUPPORTED', defaultSeverity: 'warning', summary: 'A type position uses a form the grammar leaves out — inline object, inline function type, string-literal union, union mixing in a primitive or collection, intersection, utility type or tuple — and the message names its named replacement', recodedFrom: [{ code: 'TYPE_EXPRESSION_INVALID', since: '7.0.0' }] },
    { code: 'TYPE_NOT_NEUTRAL', defaultSeverity: 'warning', summary: "A type position names number (int or float?), a legacy builtin with no neutral meaning, or a runtime mechanic (a cancellation token, a context handle, a DI container, an HTTP request or response handle), and the message names the replacement", unjudgedBy: UNREADABLE_POSITION },
    { code: 'TYPE_SPELLING_STALE', defaultSeverity: 'warning', summary: "A stored type position — a param, returns or field, or a component setting's type — is an alias of its canonical spelling; any save or doctor --fix rewrites it (the doctor re-saves the holding interface, type or component)", unjudgedBy: UNREADABLE_POSITION },
    { code: 'TYPE_NAME_SHADOWED_BY_VOCABULARY', defaultSeverity: 'warning', summary: "A type id, or an export's public name for a type, is type vocabulary ignoring case, so no bare reference can name it; a qualified alias::name still reaches it" },
  ],
  check(ctx) {
    // Steps 6-7 of the design hold for every run, facts or not.
    reportShadowedNames(ctx);
    // Step 1: a candidate run carries no facts, and says nothing about spellings.
    const facts = ctx.typeSpellingFacts;
    if (!facts) return;
    // Steps 2-3: every recorded problem, in scope, under its own code.
    for (const problem of facts.problems) {
      if (problem.specId === undefined || !ctx.isSpecInScope(problem.specId)) continue;
      // A warning on load, whatever the code: the writer already refuses each at write time.
      ctx.addIssue(
        'warning',
        problem.code,
        shadowedGenericMessage(ctx, problem, problem.specId) ?? problemMessage(problem, problem.specId),
        problem.specId,
        draftContext(ctx, problem.specId, problem.kind),
        undefined,
        problem.path ? { at: siteOf(problem.path) } : undefined,
      );
    }
    // Steps 4-5: every recorded respelling, in scope.
    for (const respelling of facts.respellings) {
      if (!ctx.isSpecInScope(respelling.specId)) continue;
      ctx.addIssue(
        'warning',
        'TYPE_SPELLING_STALE',
        `The type at ${located(respelling.kind, respelling.specId, respelling.path)} is stored as "${respelling.written}", an alias of its canonical spelling "${respelling.stored}" — which is what every reader is shown. Any save of the spec writes the canonical text, and \`wairon doctor --fix\` rewrites every stale spelling at once.`,
        respelling.specId,
        draftContext(ctx, respelling.specId, respelling.kind),
        undefined,
        { at: siteOf(respelling.path) },
      );
    }
    // Step 6: nothing else to judge.
  },
};
