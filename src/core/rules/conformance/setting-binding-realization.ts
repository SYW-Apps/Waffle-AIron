import { SddRule } from '../types.js';

// ---------------------------------------------------------------------------
// setting-binding-realization — each name an implementation binds a setting to
// (implementation_spec.settingBindings) must appear in the code, looked for
// across EVERY analyzed source file, because the composition root usually
// reads it (service platform §1). Names are compared as key-segment sequences:
// split on __, :, . and /, empty segments dropped, segments compared exactly.
// ---------------------------------------------------------------------------

/** A name's key-segment sequence: split on __, :, . and /, empty segments dropped. */
export function keySegments(name: string): string[] {
  return name.split(/__|[:./]/).filter((s) => s !== '');
}

/** Whether `run` appears as a contiguous run of `within`. */
function containsRun(within: readonly string[], run: readonly string[]): boolean {
  if (run.length === 0 || run.length > within.length) return false;
  for (let i = 0; i + run.length <= within.length; i++) {
    let all = true;
    for (let j = 0; j < run.length; j++) {
      if (within[i + j] !== run[j]) { all = false; break; }
    }
    if (all) return true;
  }
  return false;
}

/**
 * Whether a bound name is realized among the code's key-segment sequences:
 * (a) its sequence is a contiguous run of some code name's sequence, or (b)
 * its last segment alone is a whole code name (a sequence of one).
 */
export function bindingRealized(bound: string, codeKeys: readonly (readonly string[])[], singles: ReadonlySet<string>): boolean {
  const segments = keySegments(bound);
  if (segments.length === 0) return false;
  if (singles.has(segments[segments.length - 1])) return true;
  return codeKeys.some((key) => containsRun(key, segments));
}

export const settingBindingRealizationRule: SddRule = {
  name: 'setting-binding-realization',
  judges: 'code',
  description:
    'Code↔spec: each name an implementation binds a setting to (implementation_spec.settingBindings) must appear in the code — looked for across EVERY source file the run analyzes, not the implementation\'s own, because the composition root usually reads it. The code\'s names are the string literals and property-access names of every analyzed file (source_file_facts.anchoredNames: "DATABASE_URL", process.env.DATABASE_URL), and the bound name and each of them are normalised alike into a key-segment sequence: split on __, :, . and /, empty segments dropped, segments compared exactly (a name with no separator is a sequence of one). A binding is realized when (a) its segment sequence appears as a contiguous run of some code name\'s segment sequence — so ConnectionStrings__SafeShipping matches "ConnectionStrings:SafeShipping" and "ConnectionStrings:SafeShipping:Timeout", and DATABASE_URL matches "DATABASE_URL" and process.env.DATABASE_URL — or (b) its last segment alone is a whole code name (a sequence of one), so ConnectionStrings__SafeShipping matches GetConnectionString("SafeShipping"), where the platform supplies the section. Rule (b) is deliberately lenient: a key that ends in a common word may be matched by an unrelated literal, which the rule accepts rather than report a binding the platform reads by its last key. Judged per binding: a name found anywhere is never reported. A name not found anywhere is SETTING_BINDING_UNREALIZED: a warning when every analyzed file was read at exact grade and the project declares source roots (rules.conformance.sourceRoots); a notice, naming why, otherwise — with no source roots declared only the files the specs name are read, rarely the composition root, so the notice says to declare source roots; a file read below exact grade can miss a literal in a pattern or generic scan. Unjudged — no finding — only when the run analyzed no source. A key the component does not declare is setting-bindings\' finding and is not looked for. An expectation code: the depth gate holds it below implementations depth, as the other code findings.',
  codes: [
    { code: 'SETTING_BINDING_UNREALIZED', defaultSeverity: 'warning', summary: 'A setting\'s bound name appears in no analyzed source file as a literal, a key segment or a property name (a warning when every file was read at exact grade and source roots are declared; else a notice, saying why)' },
  ],
  check(ctx) {
    // Steps 1-2: every readable file; nothing to judge when no source was analyzed (step 9).
    const files = ctx.codeModel.files.filter((f) => f.status === 'analyzed');
    if (files.length === 0) return;
    // Step 3: the code's key-segment sequences, the grade and whether source roots are declared.
    const codeKeys: string[][] = [];
    const singles = new Set<string>();
    const seen = new Set<string>();
    for (const file of files) {
      for (const name of file.anchoredNames) {
        if (seen.has(name)) continue;
        seen.add(name);
        const segments = keySegments(name);
        if (segments.length === 0) continue;
        codeKeys.push(segments);
        if (segments.length === 1) singles.add(segments[0]);
      }
    }
    const below = files.find((f) => f.analysisGrade !== undefined && f.analysisGrade !== 'exact');
    const exact = below === undefined;
    const rooted = (ctx.rules?.conformance?.sourceRoots ?? []).length > 0;
    // Step 4: every implementation in scope that declares settingBindings.
    for (const impl of ctx.implementations) {
      const bindings = impl.settingBindings;
      if (!bindings || Object.keys(bindings).length === 0 || !ctx.isSpecInScope(impl.id)) continue;
      const intf = ctx.interfaceMap.get(impl.contract);
      const comp = intf ? ctx.componentMap.get(intf.component) : undefined;
      if (!comp || ctx.isInChainedSubproject(comp.subsystem)) continue;
      const declared = new Set((comp.settings ?? []).map((s) => s.name));
      // Steps 5-6: each binding whose key the component declares.
      for (const [setting, bound] of Object.entries(bindings)) {
        if (!declared.has(setting)) continue;
        if (bindingRealized(bound, codeKeys, singles)) continue;
        // Step 7.
        const why: string[] = [];
        if (!rooted) why.push('the project declares no source roots (rules.conformance.sourceRoots), so only the files the specs name were read and the composition root that usually reads a setting is rarely one of them — declare source roots');
        if (!exact) why.push(`${below!.path} was read at ${below!.analysisGrade} grade, where a pattern or generic scan can miss a literal`);
        ctx.addIssue(
          exact && rooted ? 'warning' : 'notice',
          'SETTING_BINDING_UNREALIZED',
          `Implementation "${impl.id}" binds setting "${setting}" to ${bound}, which no analyzed source file holds as a literal, a key segment or a property name (${files.length} file${files.length === 1 ? '' : 's'} searched). Read the setting under that name in the code, or correct the binding.${why.length ? ` Not judged firmly: ${why.join('; ')}.` : ''}`,
          impl.id,
          ctx.isImplementationDraft(impl),
        );
      }
    }
    // Step 8: every binding was looked for.
  },
};
