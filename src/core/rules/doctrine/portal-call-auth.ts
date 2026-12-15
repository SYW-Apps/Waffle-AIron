import { SddRule } from '../types.js';
import { calledVerbSecurity, isSecured, schemeNames } from '../request-pipeline.js';

/**
 * Cross-call auth conformance (Phase 3 of the portal-auth epic).
 *
 * A narrative call/dispatch into a Portal whose `auth` is not `none` must declare
 * WHERE the credential it presents is loaded from — the step's `auth.from` (a
 * secret-store component id, `env:API_KEY`, a config key, a vault ref, …). wairon
 * treats that source as a DESIGN NOTE and never fetches it, but its ABSENCE means
 * authenticating to the callee was silently overlooked, which fails at runtime
 * (401). So the gap is flagged — a warning by default (the real secret is not in
 * the spec), escalatable to error per project via the rule registry.
 *
 * This rule judges the CALL SITE: who presents the credential, and whether it
 * says where the credential comes from. Whether a source it does name resolves
 * to a provider it is wired to is the auth-source-wiring rule's question.
 */
export const portalCallAuthRule: SddRule = {
  name: 'portal-call-auth',
  judges: 'design',
  description:
    "Hardens authenticated cross-service calls. An OUTBOUND narrative `call` into ANOTHER component's Portal verb that is secured — its security being the schemes of the authenticating guards (guards carrying auth) that run for the verb, else the Portal's own auth, as the OpenAPI export reads it; for a cross-project call (alias::portal.verb), the producer's verbSecurity for the verb, else its entry's auth — by any scheme other than `none` must (a) be made by an Adapter — the client block a call to another service goes through, so its transport and the credential it presents are kept in one place — and (b) declare the credential source it presents via the step's `auth.from`. Absence of a source warns PORTAL_AUTH_UNMET; a non-Adapter presenter warns AUTH_PRESENTER_NOT_ADAPTER. The actual secret is never stored in the spec. A verb no guard secures on a Portal whose auth is none needs no source. Dispatch steps (a portal's OWN inbound routing) and self-calls are not cross-service calls and are excluded.",
  codes: [
    { code: 'PORTAL_AUTH_UNMET', defaultSeverity: 'warning', summary: "A narrative call into another component's secured Portal verb (a guard's scheme, the Portal's auth, or the producer's verb security) does not declare where its credential loads from" },
    { code: 'AUTH_PRESENTER_NOT_ADAPTER', defaultSeverity: 'warning', summary: 'A non-Adapter component authenticates an outbound call to a portal (external I/O must go through an Adapter)' },
  ],
  check(ctx) {
    for (const impl of ctx.implementations) {
      const ownComponent = ctx.interfaceMap.get(impl.contract)?.component;
      const presenter = ownComponent ? ctx.componentMap.get(ownComponent) : undefined;
      const draft = ctx.isImplementationDraft(impl);
      for (const method of impl.methods ?? []) {
        for (const step of method.narrative ?? []) {
          // Only OUTBOUND calls into ANOTHER component's portal. A `dispatch` is a
          // portal's own INBOUND routing (not a cross-service call), and a component
          // never calls its own portal — both are excluded.
          if (step.type !== 'call') continue;
          if (!step.targetComponent || step.targetComponent === ownComponent) continue;
          // The verb's security: its authenticating guards' schemes, else the
          // Portal's auth; across projects, the producer's verbSecurity.
          const security = calledVerbSecurity(ctx, step.targetComponent, step.targetMethod ?? '', presenter?.subsystem);
          if (!security || !isSecured(security.schemes)) continue;
          const target = { id: security.portal };

          // (1) The credential PRESENTER — the component making the authenticated
          // outbound call — must be an Adapter. An authenticated cross-service call
          // is an outside call, and the client block for one is an Adapter
          // (the presenter of an authenticated outbound call is a client Adapter).
          if (presenter && presenter.componentType !== 'Adapter') {
            ctx.addIssue(
              'warning',
              'AUTH_PRESENTER_NOT_ADAPTER',
              `Narrative step ${step.stepNumber} of "${method.name}" in "${impl.id}": "${presenter.id}" (${presenter.componentType}) authenticates an outbound call to portal "${target.id}". An authenticated cross-service call should be made by an Adapter, the client block a call to another service goes through, so its transport and the credential it presents are kept in one place.`,
              impl.id,
              draft,
            );
          }

          // (2) …and it must say where the credential comes from. What that
          // source then denotes is auth-source-wiring's question; here, only
          // its absence is a finding.
          if (!step.auth?.from) {
            ctx.addIssue(
              'warning',
              'PORTAL_AUTH_UNMET',
              `Narrative step ${step.stepNumber} of "${method.name}" in "${impl.id}" calls "${step.targetMethod}" on the authenticated portal "${target.id}" (secured by: ${schemeNames(security.schemes)}) but does not declare where its credential is loaded from. Add the credential source (the step's auth.from — a secret-store component, env var, config key, or vault ref), or drop the auth that secures the verb if it needs none.`,
              impl.id,
              draft,
            );
          }
        }
      }
    }
  },
};
