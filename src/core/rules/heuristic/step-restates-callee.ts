import { SddRule } from '../types.js';

// ---------------------------------------------------------------------------
// step-restates-callee — a long call step that retells what its callee does.
// What a method does is its contract's description; the step of a caller says
// why it calls and what it does with the answer. A step description over 200
// characters whose content words are mostly the callee's own description's
// words is that restatement, and the restated part belongs to the callee's
// contract. A notice: word overlap is a measure of the symptom, never proof.
// ---------------------------------------------------------------------------

/** A step description at or under this length is never judged: a short call step names its purpose and is done. */
const LONG_STEP = 200;
/** The share of the step's content words the callee's description also holds, at which the notice is raised. */
const RESTATED_SHARE = 0.5;

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'of', 'to', 'and', 'or', 'is', 'it', 'its', 'in', 'on', 'for', 'by', 'with', 'as', 'be',
  'that', 'this', 'from', 'at', 'not', 'no', 'when', 'which', 'what', 'any', 'are', 'was', 'one', 'so', 'but',
  'if', 'into', 'than', 'then', 'them', 'they', 'their', 'there', 'these', 'those', 'does', 'do', 'can',
]);

/** The distinct lower-cased words of three or more characters outside the stop list. */
function contentWords(text: string): Set<string> {
  const words = new Set<string>();
  for (const match of text.toLowerCase().matchAll(/[a-z_][a-z0-9_]{2,}/g)) {
    if (!STOP_WORDS.has(match[0])) words.add(match[0]);
  }
  return words;
}

export const stepRestatesCalleeRule: SddRule = {
  name: 'step-restates-callee',
  judges: 'design',
  description:
    "A call step says why its caller calls and what it does with the answer; what the called method does is that method's contract description's, and a reader opens it on demand. A call step longer than 200 characters of which at least half of its distinct content words also stand in the called method's contract description is said as a notice naming the share and the callee, so an author can cut the restated part. A content word is a lower-cased word of three or more characters, starting with a letter or underscore and made of letters, digits and underscores, outside a short stop list of function words; each text is reduced to its set of distinct content words, and the share is the step's words found in the callee's set over all the step's words. Judged on this project's own implementations, against callees whose contract this run reads; a step whose callee's description is empty, or is another project's, is not judged. Advisory: a notice never fails a gate.",
  codes: [
    { code: 'STEP_RESTATES_CALLEE', defaultSeverity: 'notice', summary: "A long call step (over 200 characters) of which at least half the content words repeat the called method's own contract description: say why the caller calls and what it does with the answer, and leave what the callee does to its contract" },
  ],
  check(ctx) {
    for (const impl of ctx.implementations) {
      if (impl.id.includes('::')) continue;
      const contract = ctx.interfaceMap.get(impl.contract);
      if (!contract || !ctx.isSpecInScope(contract.id)) continue;
      for (const method of impl.methods) {
        for (const step of method.narrative ?? []) {
          if (step.type !== 'call' || !step.targetComponent || !step.targetMethod) continue;
          if (step.targetComponent.includes('::')) continue;
          if (step.description.length <= LONG_STEP) continue;
          if (!ctx.componentMap.get(step.targetComponent)) continue;
          const callee = (ctx.interfacesByComponent.get(step.targetComponent) ?? [])
            .flatMap((i) => i.methods)
            .find((m) => m.name === step.targetMethod);
          if (!callee?.description?.trim()) continue;
          const stepWords = contentWords(step.description);
          if (stepWords.size === 0) continue;
          const calleeWords = contentWords(callee.description);
          let shared = 0;
          for (const w of stepWords) if (calleeWords.has(w)) shared++;
          const share = shared / stepWords.size;
          if (share < RESTATED_SHARE) continue;
          const calleeName = `${step.targetComponent.split('::').pop()}.${step.targetMethod}`;
          ctx.addIssue(
            'notice',
            'STEP_RESTATES_CALLEE',
            `Step ${step.stepNumber} of method "${method.name}" in implementation "${impl.id}" restates its callee: ${Math.round(share * 100)}% of its content words are words of the description of ${calleeName}. What a callee does is its contract's description, so the restated part belongs there; the step says why the caller calls and what it does with the answer.`,
            impl.id,
            ctx.isImplementationDraft(impl),
            undefined,
            { at: method.name },
          );
        }
      }
    }
  },
};
