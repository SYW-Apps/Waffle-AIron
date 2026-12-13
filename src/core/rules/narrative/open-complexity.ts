import {
  defaultConformanceTier,
  methodSourceFile,
  statesCalls,
} from '../../../models/index.js';
import { SddRule } from '../types.js';
import { implementationTargetLanguage, methodAnchorAt, siblingsIn } from '../read-model.js';

// ---------------------------------------------------------------------------
// Open complexity. An open method (no narrative steps, no declared calls) may
// be hiding behavior it owes a reader. A measured function's branching is
// evidence: above the threshold, the design should go back and write steps.
// ---------------------------------------------------------------------------

// Above this cyclomatic complexity a realized function has enough real
// branching that leaving its method open hides logic from every deeper
// conformance check. Overridable via rules.complexity.maxUnnarratedComplexity.
const DEFAULT_MAX_UNNARRATED_COMPLEXITY = 8;

/** The measure UNNARRATED_COMPLEXITY carries, which a lint allow's `while` may name (a proven shortcut). */
const MEASURES = [
  { name: 'complexity', summary: "The realized function's cyclomatic complexity, measured at exact grade", cap: 30 },
];

/**
 * Enforces that an open method does not hide real branching: its realized
 * function, measured at exact grade, may not exceed the configured complexity.
 */
export const openComplexityRule: SddRule = {
  name: 'open-complexity',
  judges: 'code',
  description:
    "An open method — no narrative steps and no declared calls — may be hiding behavior it owes a reader. A method whose realized function, in the method's own source file, else the implementation's, measures real branching (cyclomatic complexity above rules.complexity.maxUnnarratedComplexity, exact AST grade only) is reported (UNNARRATED_COMPLEXITY): the signal to go back to the design and write its steps. An honest lint: it never claims a narrative would be correct, only that the open method hides something. An abstraction's implementation is never judged, as open-intent never judges it: it declares an interface and has no function body to measure or narrate.",
  codes: [
    { code: 'UNNARRATED_COMPLEXITY', defaultSeverity: 'warning', summary: 'Open method (no narrative steps, no declared calls) whose realized function, in the method\'s source file, has real branching (cyclomatic complexity over the configured threshold, exact-grade analysis only); measures complexity (cap 30) for a lint allow\'s `while`', measures: MEASURES },
  ],
  check(ctx) {
    const code = ctx.codeIndex();

    for (const impl of ctx.implementations) {
      const contract = ctx.interfaceMap.get(impl.contract);
      if (!contract) continue;
      const component = ctx.componentMap.get(contract.component);
      // An abstraction's implementation declares an interface: no function body to measure, no narrative owed.
      if (component?.abstract === true) continue;
      const draftContext = ctx.isImplementationDraft(impl);

      for (const method of impl.methods) {
        if (!contract.methods.some(m => m.name === method.name)) continue;
        if (statesCalls(method)) continue;

        // Exact-grade analysis only — a weaker grade measures nothing rather
        // than guessing, and `off` conformance means the name-symbol mapping
        // is untrusted. A chained subproject's files are relative to its own
        // root, so it is measured in its own run.
        const tier = method.conformance ?? impl.conformance ?? defaultConformanceTier(component);
        const file = methodSourceFile(method, impl.sourcePath);
        // The function under the method's code names (naming_rule_config.methodCodeNames in its file's language).
        const symbol = file ? methodAnchorAt(code, file, method.name, method.symbol, implementationTargetLanguage(ctx, impl), siblingsIn(ctx, { contract: impl.contract }, method.name, impl)) : method.name;
        const limit = ctx.complexityConfigFor(component?.subsystem)?.maxUnnarratedComplexity
          ?? DEFAULT_MAX_UNNARRATED_COMPLEXITY;
        if (!file || tier === 'off') continue;
        if (component && ctx.isInChainedSubproject(component.subsystem)) continue;

        const facts = code.factsAt(file);
        // Own-property lookup: a method named e.g. "constructor" must not
        // resolve to Object.prototype members.
        const complexity = facts?.status === 'analyzed' && facts.analysisGrade === 'exact'
          && facts.functionComplexity
          && Object.prototype.hasOwnProperty.call(facts.functionComplexity, symbol)
          ? facts.functionComplexity[symbol]
          : undefined;
        if (complexity !== undefined && complexity > limit) {
          ctx.addIssue(
            'warning',
            'UNNARRATED_COMPLEXITY',
            `Method "${method.name}" in implementation "${impl.id}" is open (no narrative steps, no declared calls), but its realized function "${symbol}" in "${file}" measures cyclomatic complexity ${complexity} (limit ${limit}) — real branching is hiding behind the open method. Write its steps, or keep it open with a lint.allow stating why the branching needs no choreography.`,
            impl.id,
            draftContext,
            undefined,
            undefined,
            undefined,
            { complexity },
          );
        }
      }
    }
  },
};
