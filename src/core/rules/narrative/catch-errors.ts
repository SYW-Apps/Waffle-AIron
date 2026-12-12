import { parseTypeExpression } from '../../../models/index.js';
import type { NarrativeStep, TypeSpec } from '../../../models/index.js';
import type { TypeExpression } from '../../../models/type-grammar.js';
import { RuleContext, SddRule } from '../types.js';

// ---------------------------------------------------------------------------
// The error a catch names, against what the guarded calls can raise. Judged
// only where that is a closed list: every guarded call targets a contract
// method of this project returning result<T, E>, with E an enum (its values)
// or a kinded value-object (its discriminator's values). Anything else leaves
// the label as prose and nothing is reported.
// ---------------------------------------------------------------------------

/** The last segment of a qualified reference (`sub::Type`, `sub.Type`). */
const lastSegment = (ref: string): string => ref.split(/::|\./).filter(Boolean).pop() ?? ref;

/** The names a closed error list holds for one guarded call, or undefined when the call's error is open. */
function closedErrorsOf(ctx: RuleContext, step: NarrativeStep, from: string | undefined): string[] | undefined {
  const target = step.targetComponent;
  if (!target || !step.targetMethod || target.includes('::')) return undefined;
  let returns: string | undefined;
  for (const intf of ctx.interfacesByComponent.get(target) ?? []) {
    const found = intf.methods.find(m => m.name === step.targetMethod);
    if (found) { returns = found.returns; break; }
  }
  if (!returns) return undefined;
  let expr: TypeExpression | null = parseTypeExpression(returns, 'returns').expression;
  if (expr?.form === 'async') expr = expr.args[0] ?? null;
  if (expr?.form !== 'result') return undefined;
  const err = expr.args[1];
  if (!err || err.form !== 'named' || !err.name) return undefined;

  const names = new Set<string>([err.name, lastSegment(err.name)]);
  const resolved = ctx.resolveTypeRef(err.name, from);
  const type: TypeSpec | undefined = resolved.type !== undefined ? ctx.types.find(t => t.id === resolved.type) : undefined;
  if (!type) return undefined;
  names.add(type.id);
  names.add(type.name);
  if (type.kind === 'enum') {
    for (const v of type.values ?? []) names.add(v.name);
    return [...names];
  }
  if (type.kind === 'value-object' && type.discriminator) {
    const field = type.fields.find(f => f.name === type.discriminator);
    const fieldRef = field ? parseTypeExpression(field.type, 'field').expression : null;
    if (fieldRef?.form !== 'named' || !fieldRef.name) return undefined;
    const enumRes = ctx.resolveTypeRef(fieldRef.name, type.subsystem);
    const enumType = enumRes.type !== undefined ? ctx.types.find(t => t.id === enumRes.type) : undefined;
    if (enumType?.kind !== 'enum') return undefined;
    for (const v of enumType.values ?? []) names.add(v.name);
    return [...names];
  }
  return undefined;
}

export const catchErrorsRule: SddRule = {
  name: 'catch-errors',
  judges: 'design',
  description:
    'The error a catch names is checked against what the guarded calls can raise, where that is a closed list. The guarded calls are a call step\'s own call, or the call steps of a try body. Each such call whose target is a contract method of this project returning result<T, E> raises E; an E that is an enum raises its values, and a kinded value-object (one naming a discriminator) raises its kinds. A catch may name E itself, one of those values or kinds, `panic` or `any`; any other name is CATCH_ERROR_UNDECLARED. Judged only where every guarded call\'s error is such a closed list: a guarded call that declares no result error, targets another project, or whose E is an open value-object leaves the label as prose and nothing is reported, so a descriptive label ("audit append failure") on code that throws is never asked to change.',
  codes: [
    {
      code: 'CATCH_ERROR_UNDECLARED',
      defaultSeverity: 'warning',
      judgedFromNarratives: true,
      summary: 'A catch names an error none of the guarded calls can raise: each guarded call declares a closed result error (an enum, or a kinded value-object), and the label is none of them, nor panic or any',
    },
  ],
  check(ctx) {
    for (const impl of ctx.implementations) {
      const isDraftCtx = ctx.isImplementationDraft(impl);
      const from = ctx.componentMap.get(ctx.interfaceMap.get(impl.contract)?.component ?? '')?.subsystem;

      for (const implMethod of impl.methods) {
        const steps = implMethod.narrative;
        if (!steps.length) continue;

        for (const step of steps) {
          if (!step.catches?.length) continue;
          let guarded: NarrativeStep[];
          if (step.type === 'call') {
            guarded = [step];
          } else if (step.type === 'try' && step.endStep !== undefined) {
            const handlers = [...step.catches.map(c => c.step), ...(step.finallyStep !== undefined ? [step.finallyStep] : [])];
            const to = Math.min(step.endStep, ...handlers.map(h => h - 1));
            guarded = steps.filter(s => s.type === 'call' && s.stepNumber > step.stepNumber && s.stepNumber <= to);
          } else {
            continue;
          }
          if (!guarded.length) continue;

          const lists = guarded.map(g => closedErrorsOf(ctx, g, from));
          if (lists.some(l => l === undefined)) continue;
          const raised = new Set<string>(lists.flatMap(l => l ?? []));

          for (const c of step.catches) {
            if (c.error === 'panic' || c.error === 'any' || raised.has(c.error) || raised.has(lastSegment(c.error))) continue;
            ctx.addIssue(
              'warning',
              'CATCH_ERROR_UNDECLARED',
              `Method "${implMethod.name}" in implementation "${impl.id}": step ${step.stepNumber} catches "${c.error}", but the guarded calls (${guarded.map(g => `${g.targetComponent}.${g.targetMethod}`).join(', ')}) can raise only ${[...raised].map(r => `"${r}"`).join(', ')} — name one of them, \`panic\` or \`any\`.`,
              impl.id,
              isDraftCtx,
              undefined,
              { at: implMethod.name },
            );
          }
        }
      }
    }
  },
};
