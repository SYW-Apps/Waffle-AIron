import {
  codeNameIn,
  defaultConformanceTier,
  methodCodeNames,
  hasFunctionBody,
  importBindingOf,
  methodSourceFile,
  type ConformanceTier,
} from '../../../models/index.js';
import { CodeIndex, RuleContext, SddRule } from '../types.js';
import { siblingsIn } from '../read-model.js';

// ---------------------------------------------------------------------------
// Code↔spec Level 1, second question: does the file contain the method?
//
// Each L3 contract method is checked against its OWN source file — the
// method's sourcePath, else the implementation's — in the pure CodeModel the
// source analysis adapter builds once per run.
//
// Realization is tiered per implementation (the conformance dial):
//   declared — the method name (or its per-method `symbol` override) must be
//              a declaration-tier anchor: a named declaration at any nesting
//              depth, destructuring binding, object-literal key, import
//              binding, or export specifier (barrels resolved).
//   anchored — declared, or an exact string-literal occurrence (tool/route
//              registrations). The stereotype default for Portals.
//   off      — method checks skipped (generated/vendored code); the existence
//              check of every named source file (source-file-linkage) always
//              applies. A dial turned off is SAID, once per implementation, as
//              REALIZATION_UNCHECKED (a notice): the dial is code linkage,
//              outside the approval, so one line in an implementation spec
//              switched every realization check off with `validate --ci`
//              saying "All checks passed" and `status` silent.
//
// N:1 is native: many implementations may share one file, and one anchor
// satisfies every component that declares that method name — telling WHICH
// component a symbol serves is Level 3's job.
//
// A file that escapes the root, is missing or is unreadable blocks only the
// methods realized in it: source-file-linkage reports it once, and the method
// is skipped here rather than reported twice.
//
// A name being PRESENT is not the same as an implementation being there, and
// the second question is METHOD_BODY_NOT_FOUND's: the symbol is a declaration
// of this file, and the file holds no function-like BODY under it — an
// overload signature, an ambient declaration, an interface or type member, a
// plain value binding, a name this file only imports or re-exports. Every
// deeper check reads a body (the callee set of Level 3, the measured
// complexity of an open method), so without one they all go quiet and the
// method reads as realized on the strength of its name alone. Only EXACT
// grade measures bodies, so only exact grade asks; and only a DECLARED symbol
// is asked about, because the anchored tier's string-literal registration
// deliberately claims no function at all.
// ---------------------------------------------------------------------------

/**
 * Whether a body can be REACHED under a symbol from the file that claims it —
 * here, or wherever this file's own imports and republications carry it.
 *
 * A thin adapter that forwards a name (`export const hostCore = { provision }`,
 * a re-export barrel) writes no body of its own, and demanding one would turn
 * the N:1 identity forwarding Level 1 already blesses into a finding. What is
 * NOT reachable is a name with no body at the end of that chain: a signature,
 * an ambient or interface declaration, a plain value binding.
 *
 * Every origin must be measured at exact grade before the answer can be "no":
 * a file the run did not read at exact grade holds no measured bodies at all,
 * which is not the same as holding none — and a symbol that resolves nowhere
 * (a package import) is unreadable rather than absent.
 */
function bodyReachable(code: CodeIndex, file: string, symbol: string): boolean {
  const facts = code.factsAt(file);
  if (!facts) return true;
  const names = new Set([symbol]);
  const binding = importBindingOf(facts, symbol);
  if (binding?.imported) names.add(binding.imported);
  const origins = code.originOf({ name: symbol, member: false }, file);
  if (origins.size === 0) return true;
  for (const origin of origins) {
    const at = code.factsAt(origin);
    if (!at || at.status !== 'analyzed' || at.analysisGrade !== 'exact') return true;
    for (const name of names) if (hasFunctionBody(at, name)) return true;
  }
  return false;
}

/** The class name a component id is written as in code: ingest_portal → IngestPortal. */
function pascalCase(componentId: string): string {
  const local = componentId.slice(componentId.lastIndexOf('::') + 1);
  return local.split(/[_\-]/).filter(Boolean).map(w => w[0].toUpperCase() + w.slice(1)).join('');
}

export const methodRealizationRule: SddRule = {
  name: 'method-realization',
  judges: 'code',
  description:
    "Code↔spec Level 1: every L3 contract method must be realized in its own source file (the method's sourcePath, else the implementation's) at its conformance tier — declared | anchored | off; Portals default to anchored, everything else to declared. The method is looked up under the names naming_rule_config.methodCodeNames accepts in the file's language (from the code model), so a neutral contract name addParcel is found as add_parcel in a Rust file and AddParcel in a C# one, and code that keeps the contract's own spelling is found too. The anchored default is for a Portal written as a route table; a Portal whose file declares its own class (ingest_portal as IngestPortal) holds its verbs as that class's members, so there a verb found only as a word (a call of it, a route entry still naming it) is unrealized, unless anchored is set on purpose on the method or the implementation. A method realized by a DECLARATION owes a function BODY as well: at exact grade one must be reachable under the symbol, here or through the imports and republications this file forwards it by, so a signature, an ambient or interface declaration or a plain value binding stops reading as an implementation (METHOD_BODY_NOT_FOUND) — except on an abstraction, whose methods are the interface, trait or Protocol members its file declares and which is never asked for a body. Findings carry the analysis grade (exact AST | pattern table | generic scan) so weaker analysis is visible. A dial turned off is said once per implementation as a notice (REALIZATION_UNCHECKED) naming the methods it covers: the dial is code linkage, outside the approval, so without it one line in an implementation spec would switch the realization checks off — method, parameters, async, whether narrated calls are found — with no surface saying so; the doctrine checks still run. Methods whose file escapes the root, is missing or could not be analyzed are left to source-file-linkage, and implementations under chained subsystems (projectPath) validate standalone in their own project run.",
  codes: [
    { code: 'UNREALIZED_METHOD', defaultSeverity: 'warning', summary: 'An L3 contract method has no anchor in its own source file (the method\'s sourcePath, else the implementation\'s) at the required conformance tier; a design deliberately ahead of its code may carry it under kind owed', carryable: true },
    { code: 'METHOD_BODY_NOT_FOUND', defaultSeverity: 'warning', summary: 'The method symbol IS declared in its own source file, but the file holds no function-like body under it — a signature, an ambient or interface declaration, a value binding, an imported or re-exported name', carryable: true },
    { code: 'REALIZATION_UNCHECKED', defaultSeverity: 'notice', summary: "An implementation's conformance dial is off, on itself or on some of its methods, so whether those methods are realized in its code — present, taking the contract's parameters, async as declared, making the calls their narratives claim — is not checked" },
  ],

  check(ctx: RuleContext): void {
    // declarationsAt is the declaration tier (declared + exported names);
    // anchorsAt adds the weak anchors the `anchored` tier also accepts.
    const code = ctx.codeIndex();

    for (const impl of ctx.implementations) {
      const contract = ctx.interfaceMap.get(impl.contract);
      if (!contract) continue;
      const component = ctx.componentMap.get(contract.component);
      if (!component) continue;
      if (ctx.isInChainedSubproject(component.subsystem)) continue;

      const draft = ctx.isImplementationDraft(impl);
      const specTier = (impl.conformance as ConformanceTier | undefined)
        ?? defaultConformanceTier(component);

      // A dial turned off — on the implementation, or on some of its methods
      // — is said once: it is code linkage outside the approval, and this is
      // the one finding where switching the realization checks off shows.
      const offMethods = contract.methods
        .filter(method => ((impl.methods.find(m => m.name === method.name)?.conformance as ConformanceTier | undefined) ?? specTier) === 'off')
        .map(method => method.name);
      if (specTier === 'off' || offMethods.length > 0) {
        const covers = specTier === 'off' && offMethods.length === contract.methods.length
          ? `on the implementation itself — every method of contract "${impl.contract}"`
          : `on ${offMethods.length} method(s) of contract "${impl.contract}" — ${offMethods.map(name => `"${name}"`).join(', ')}`;
        ctx.addIssue(
          'notice',
          'REALIZATION_UNCHECKED',
          `Realization not checked: conformance off on "${impl.id}", ${covers}. Whether those methods are in the code, take `
          + 'the contract\'s parameters, are async as declared and make the calls their narratives claim is not compared; the '
          + 'doctrine checks (an unnarrated write, a call the analysis cannot follow, a Portal write shortcut, route coverage) '
          + 'still run. The dial is code linkage, outside the approval — this notice is where it shows. It is meant for '
          + 'generated or vendored code; drop it (sdd_update_spec unset conformance) to have the code compared again.',
          impl.id,
          draft,
          undefined,
          { at: 'conformance' },
        );
      }

      for (const method of contract.methods) {
        const methodImpl = impl.methods.find(m => m.name === method.name);
        // Tier off, no file at all (MISSING_SOURCE_PATH covers it), no code
        // model for the path (context built without one), or a file that
        // escaped, is missing or is unreadable (source-file-linkage covers it).
        const tier = (methodImpl?.conformance as ConformanceTier | undefined) ?? specTier;
        if (tier === 'off') continue;
        const file = methodSourceFile(methodImpl ?? {}, impl.sourcePath);
        if (!file) continue;
        const facts = code.factsAt(file);
        if (!facts || facts.status !== 'analyzed') continue;

        // The names the method may carry in this file's language: the symbol
        // as written and rendered, else the contract name rendered (add_parcel
        // in a Rust file for addParcel) and as the contract writes it.
        // Its siblings decide clashes: the stored names of the contract's other methods and the symbols impl declares for them.
        const names = methodCodeNames(method.name, methodImpl?.symbol, facts.language, siblingsIn(ctx, { contract: impl.contract }, method.name, impl));
        const symbol = codeNameIn(names, code.declarationsAt(file), code.anchorsAt(file));
        const inDeclared = names.some((n) => code.declarationsAt(file).has(n));
        const inAnchored = inDeclared || names.some((n) => code.anchorsAt(file).has(n));
        // The anchored default exists for a Portal written as a route table,
        // whose verbs live in handlers rather than functions of their own. A
        // file that declares the component's own CLASS (`IngestPortal` for
        // ingest_portal) is written in the declared style: its verbs are that
        // class's members, so a verb found there only as a word (a call of it,
        // a route entry still naming it) is a verb removed or renamed — unless
        // anchored was chosen on purpose, on the method or the implementation.
        const explicitTier = methodImpl?.conformance !== undefined || impl.conformance !== undefined;
        const declaredStyle = tier === 'anchored' && !explicitTier && !inDeclared
          && facts.analysisGrade === 'exact'
          && code.declarationsAt(file).has(pascalCase(component.id));
        const realized = tier === 'declared' || declaredStyle ? inDeclared : inAnchored;
        if (realized) {
          // Realized by a DECLARATION, at the grade that measures bodies, and
          // no body under that name anywhere the model can follow: the spec
          // points at a symbol no deeper check can read.
          if (component.abstract === true || !inDeclared || facts.analysisGrade !== 'exact' || bodyReachable(code, file, symbol)) continue; // an abstraction's method is the interface member itself, never asked for a body
          const bodyLabel = methodImpl?.symbol ? `"${method.name}" (symbol "${symbol}")` : symbol !== method.name ? `"${method.name}" (code name "${symbol}")` : `"${method.name}"`;
          ctx.addIssue(
            'warning',
            'METHOD_BODY_NOT_FOUND',
            `Method ${bodyLabel} of contract "${impl.contract}" is declared in "${file}" but has no function body there — a signature, an ambient or interface declaration, a value binding, or a name this file only imports or re-exports. Every deeper check reads a body (the realized calls of Level 3, the measured complexity of an open method), so this method is judged on its name alone. Point the sourcePath at the file that implements it, map the code name via a per-method SYMBOL, or dial this method to "off". If nothing implements it yet, implement the method in that file (a body, not only a signature), or point the implementation's sourcePath/symbol at the file that does.`,
            impl.id,
            draft,
            undefined,
            // One method, one indivisible fact: nothing here aggregates, so
            // the site alone is the whole identity.
            { at: method.name },
          );
          continue;
        }

        const label = methodImpl?.symbol ? `"${method.name}" (symbol "${symbol}")` : names.length > 1 ? `"${method.name}" (looked for as ${names.map((n) => `"${n}"`).join(' / ')})` : `"${method.name}"`;
        const weakHint = declaredStyle && inAnchored
          ? ` The file declares the component's own class "${pascalCase(component.id)}", so its verbs are held to declarations: the name appears here only as a word (a call of it, a route entry still naming it), which reads as a method removed or renamed. Declare it, map the code name via a per-method \`symbol\`, or, for a verb realized by a route handler beside the class, set this method's conformance to \`anchored\`.`
          : tier === 'declared' && inAnchored
            ? ' Only a weak string/word anchor exists — declare the symbol, map it via a per-method `symbol`, or dial this method to `anchored`.'
            : '';
        ctx.addIssue(
          'warning',
          'UNREALIZED_METHOD',
          `Method ${label} of contract "${impl.contract}" is not realized in "${file}" at the "${tier}" tier (analysis grade: ${facts.analysisGrade}).${weakHint} A design deliberately ahead of its code may carry this finding under kind owed (sdd_carry_findings).`,
          impl.id,
          draft,
          undefined,
          { at: method.name },
        );
      }
    }
  },
};
