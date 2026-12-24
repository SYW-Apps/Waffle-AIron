import { SddRule } from '../types.js';

/**
 * The INTRINSIC half of the portal family: whether a component's wire fields
 * match its own stereotype. Every check here reads one component's own fields
 * and nothing else, which is what makes it `scope: 'spec'` — it also runs at the
 * write boundary, so a Portal-only field on a non-Portal is refused when it is
 * authored instead of becoming a permanent validate-time error on a spec the
 * author may have no way to repair.
 *
 * Split out of portalsRule (the endpoint-binding half) for exactly that reason:
 * these verdicts need no tree, and holding them back until validate time was
 * the difference between a typo and a wedged spec.
 */
export const portalFieldsRule: SddRule = {
  name: 'portal-fields',
  judges: 'design',
  scope: 'spec',
  description:
    "A Portal declares its transport; only an InProcess Portal may declare an abi. An abstract Portal declares none: it holds only the contract its implementers realize, each binding its own transport (abstraction-shape judges what it must not declare). A Custom transport, the free-form escape hatch, is read as a network transport, and a notice on each Custom Portal says so, naming the local and in-process transports to state instead when its callers are not across a network. An Adapter may declare a transport: the one it calls its target Portal over (adapter-transport judges it against the target). Every other non-Portal component carries no transport, and no non-Portal carries an abi, basePath, auth or Portal-level invokedBy entry (auth is inbound transport auth: it belongs on the Portal that exposes the surface; an entry on a non-Portal is entry-declarations' ENTRY_ON_NON_PORTAL). Intrinsic to one component: no tree required.",
  codes: [
    { code: 'MISSING_PORTAL_TRANSPORT', defaultSeverity: 'error', summary: 'Portal without a transport' },
    { code: 'UNEXPECTED_PORTAL_FIELD', defaultSeverity: 'error', summary: "Non-Portal component with an abi, basePath, guards or errors, or a transport on one that is not an Adapter, or an abi on a Portal whose transport is not InProcess" },
    { code: 'CUSTOM_TRANSPORT_AS_NETWORK', defaultSeverity: 'notice', summary: 'A Portal with transport Custom, which is read as a network transport (scopes, the gateway rule, network flows)' },
    { code: 'AUTH_ON_NON_PORTAL', defaultSeverity: 'warning', summary: 'Non-Portal component declaring auth (auth is inbound transport auth, only meaningful on a Portal)' },
  ],
  check(ctx) {
    for (const comp of ctx.components) {
      const isDraftCtx = ctx.isComponentDraft(comp.id);

      if (comp.componentType === 'Portal') {
        // A completeness code (draft-downgraded to a warning), so authoring a
        // Portal and setting its transport on the next call stays legal.
        if (!comp.transport && comp.abstract !== true) {
          ctx.addIssue(
            'error',
            'MISSING_PORTAL_TRANSPORT',
            `Component "${comp.id}" has type "Portal" but declares no "transport" (HTTP, gRPC, GraphQL, MessageBus, CLI, IPC, NamedPipe, JSONRPC, InProcess or Custom).`,
            comp.id,
            isDraftCtx,
          );
        }
        if (comp.abi !== undefined && comp.transport !== 'InProcess') {
          // An abi says how a foreign language links a library: it belongs on
          // an InProcess Portal only.
          ctx.addIssue(
            'error',
            'UNEXPECTED_PORTAL_FIELD',
            `Portal "${comp.id}" has ${comp.transport ? `transport "${comp.transport}"` : 'no transport'} but declares an abi ("${comp.abi}"). An abi says how a foreign language links a library, so it belongs on an InProcess Portal only — drop it, or make the Portal InProcess.`,
            comp.id,
            isDraftCtx,
          );
        }
        if (comp.transport === 'Custom') {
          // Custom is the free-form escape hatch, read as a network transport:
          // an assumption about where its callers are, so it is said once.
          ctx.addIssue(
            'notice',
            'CUSTOM_TRANSPORT_AS_NETWORK',
            `Portal "${comp.id}" has transport "Custom", which is read as a network transport: its entries take a scope, it falls under the gateway rule, and its calls appear in the network flows. If its callers are in the same process or on the same machine, state that transport instead (InProcess, CLI, IPC, NamedPipe or JSONRPC); keep Custom for a network protocol the list does not name.`,
            comp.id,
            isDraftCtx,
          );
        }
        continue;
      }

      // An Adapter may state the transport it calls its target Portal over.
      const strayTransport = comp.transport !== undefined && comp.componentType !== 'Adapter';
      const pipeline = (comp.guards ?? []).length > 0 || (comp.errors ?? []).length > 0;
      if (strayTransport || comp.abi !== undefined || comp.basePath !== undefined || pipeline) {
        ctx.addIssue(
          'error',
          'UNEXPECTED_PORTAL_FIELD',
          `Component "${comp.id}" is a ${comp.componentType}, not a Portal, but has "transport", "abi", "basePath", "guards" or "errors" configured. abi, basePath, guards and errors are Portal-only (a request pipeline and a failure mapping belong to the Portal requests arrive at), and a transport belongs to a Portal (or to an Adapter, as the one it calls its target over) — drop them, or make this component a Portal.`,
          comp.id,
          isDraftCtx,
        );
      }

      // Auth is inbound transport auth — it only means something on a
      // component that exposes a surface (a Portal). On anything else it is
      // ignored by the OpenAPI projection, so its presence is a modeling
      // mistake: auth belongs on the Portal that exposes the surface, not on
      // whatever sits behind it.
      if (comp.auth !== undefined) {
        ctx.addIssue(
          'warning',
          'AUTH_ON_NON_PORTAL',
          `Component "${comp.id}" is a ${comp.componentType}, not a Portal, but declares "auth". Auth is inbound transport auth and is only meaningful on a Portal (auth belongs on the Portal that exposes the surface). Move it to the exposed Portal, or remove it.`,
          comp.id,
          isDraftCtx,
        );
      }
    }
  },
};
