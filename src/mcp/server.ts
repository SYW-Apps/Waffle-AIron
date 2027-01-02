import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
// The zod 3 wording of refused values, set before any parse (models/zod-messages.ts).
import '../models/zod-messages';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import {
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
  McpError,
  ErrorCode,
} from '@modelcontextprotocol/sdk/types.js';
import { parentPort, workerData, type MessagePort } from 'worker_threads';
import { files as ioFiles } from '../io/index.js';
import * as path from 'path';
import { getProjectRoot, getRequestSessionFolder } from '../utils/fs.js';
import { readYamlFile } from '../utils/yaml.js';
import { LockRecordUnreadableError, ProjectNotInitializedError } from '../utils/errors.js';
import { WAIRON_VERSION } from '../config/defaults.js';
import type { ValidationIssue, TestsToRevisit } from '../core/validation.js';
import * as crypto from 'crypto';
import {
  SystemSpecSchema,
  SubsystemSpecSchema,
  ComponentSpecSchema,
  InterfaceSpecSchema,
  ImplementationSpecSchema,
  TypeSpecSchema,
  storedMethodSignature,
} from '../models/specs.js';
import { MethodEffectSchema, EndpointSchema, transportKind, transportRequiresEndpoint, type Endpoint, type EndpointTransport, type Transport, type PublicInterface, type SubsystemSpec, type SystemSpec, type TypeSpec, type GroupSpec, type InterfaceSpec, type ImplementationSpec } from '../models/specs.js';
import type { ComponentSpec, DeadlineDeclaration, PortalGuard, SettingDeclaration, WireFormat } from '../models/specs.js';
import { PortalAuthSchema } from '../models/specs.js';
import { ExternalSystemSchema, type ExternalSystem } from '../models/external-systems.js';
import type { SpecDeletion, SpecRestatement, SpecWriteReceipt } from '../core/authoring.js';
import type { CallersToReview, ProjectSystemRead, SpecChange, SpecChangeReport } from '../core/specs.js';
import * as pathsModule from '../config/paths.js';
import type { ParamDerivationReport } from '../core/param-derivation.js';
// The server's client adapters, one module per provider subsystem. Every name
// this server takes from another subsystem lands on one of these modules, which
// re-export the provider's portal by identity under the adapter's contract
// names. They are STATIC imports, not lazy requires: each call reads the
// request-scoped project root at CALL time, so a static binding stays correct per
// bound project, while a lazy require of a relative path resolves neither under
// the test runner nor inside the bundled hosted server.
import {
  loadSystemSpec,
  loadSubsystemSpec,
  loadComponentSpec,
  loadComponentSpecs,
  loadInterfaceSpec,
  loadInterfaceSpecs,
  loadImplementationSpec,
  loadTypeSpec,
  loadGroupSpecs,
  resolveChainingParent,
  createMember,
  moveMember,
  listDirectChainedSubprojects,
  renameComponent,
  renameSpecId,
  renameMethod,
  renameType,
  renameField,
  renameParam,
  deriveParams,
  setExternalSystem,
  removeExternalSystem,
  readCatalogue,
  loadProjectConfig,
  practiceSelection,
  loadProjectExtensions,
  lockReadiness,
  hostedRoutes,
  changedSinceReview,
  allowCensus,
  fieldLines,
  getStatusReport,
  approvalVerdict,
  composeAgentBrief,
  findingBlocks,
  loadRegistry,
  resolveDomains,
  loadProjectVariants,
  resolveVariantGuidance,
  lockTree,
  unlockTree,
  readPinnedSpec,
  getLoaderIssues,
  readProjectSystem,
  publishedUsesOf,
  ensureProjectInitialized,
  diffOrigin,
} from './adapters/core.js';
import { unparsedSpecSentence } from '../models/unparsed-spec.js';
import { standing as treeStanding } from './adapters/upgrade.js';
import { writeSpec, deleteSpec, updateSpecGated, moveMethods, moveSpec } from './adapters/authoring.js';
import { captureBuildStamp, isBuildStale, readBuildFingerprint, findNewerWriter, type BuildStamp } from './build.js';
import { listResources, readResource, buildServerInstructions } from './adapters/skills.js';
import { search as lookupSearch, references as lookupReferences } from './lookup.js';
import { statusAnswer, type StatusDetail } from './status-summary.js';
// declareExternal as addExternal: sdd_add_external's workflow (mcp_externals_orchestrator.declare).
import { pinExternals, getExternalsStatus, declareExternal as addExternal } from './adapters/surfaces.js';
// removeExternal as dropExternal / updateExternalUse as changeExternalUse:
// sdd_remove_external's and sdd_update_external's workflows
// (mcp_externals_orchestrator.remove and .update).
import { removeExternal as dropExternal, updateExternalUse as changeExternalUse } from './adapters/surfaces.js';
import { listConsumers as externalConsumers, diffSurface as surfaceDiff } from './adapters/surfaces.js';
// The read-only network tools' workflows (mcp_network_orchestrator).
import { flows as networkFlows, explain as explainNetworkFlow, declare as declareNetwork } from './network.js';
import { reviseRules as reviseProjectRules, reviseDebt as reviseProjectDebt, reviseProject as reviseProjectSettings, reviseMember } from './configuration.js';
import { PackSelectionSchema, TargetConfigSchema, CompositionConfigSchema, DesignDepthSchema, StageDeclarationSchema, HistorySettingsSchema, type PackSelection, type TargetConfig, type CompositionConfig, type StageDeclaration, type HistorySettings } from '../models/project.js';
import type { NetworkFlow } from './adapters/network.js';
import type { ExternalUseChange } from '../models/specs.js';
import type { ProducerStageVersion } from '../models/stages.js';
import { relationHealth, type ExternalPin, type ExternalAddition, type ExternalRequest, type ExternalStatus } from '../models/specs.js';
import { validateProject, validateRegistry, validateFamily, measurePackImpact, familyApprovals, adviseExternals, adviseNetwork, stageVersions, stageProducerVersions } from './adapters/validator.js';
import { promoteStage } from './agent-promote.js';
import { checkpoint as takeAgentCheckpoint, resetDev as resetAgentDev } from './agent-history.js';
import type { CheckpointAction } from '../models/history.js';
import { releaseKeyId } from '../models/stages.js';
import type { StageHolding } from '../validator/stages.js';
import { advertiseHostedTools } from './hosting-portal.js';
import { AWAIT_REVIEW_DEFAULT_SECONDS, awaitReview, reviewDesign, lockDesign, listPublishedResources, readPublishedResource, findingLine, ledgerLine, roundReads, withoutRepeats } from './orchestrator.js';
import { of as validationPageOf, checkRequest as validationPageCheck, ValidationPageRefusal } from './validation-page.js';
import { SKILL_RESOURCE_MIME, currentSessionId, structured, errText, errMessage, currentApprovalId, type ToolExtra } from './server-shared.js';
import { useLiveThreads } from '../utils/lock-holder.js';
import { ignoreBrokenPipes } from './shared/common.js';
import { McpSessionSupervisor } from './shared/sessions.js';
import { SharedWaironSupervisor } from './shared/supervisor.js';
import { ProjectThreadPortal } from './shared/thread-portal.js';
import { handleConnection } from './shared/listener.js';
import type { McpServerFactory, ProjectThreadData, RelayJournal, SharedSessionHello } from './shared/types.js';
import type { PackCandidate, PackImpact } from '../models/pack-impact.js';
import type { ApprovalSettings, FindingSeverity, MemberCreation, OriginReport, ReviewReport, SeriesState } from '../core/index.js';
import { declaredExternals, declaredMembers, effectiveProjectId } from '../models/project.js';
import { consumerMethodLabels, narrowedToUses, type ExternalConsumer } from '../models/project-family.js';
import type { ExportUse } from '../models/exports.js';
import { selectsFamily } from '../models/validation-options.js';
import { practiceSections, resolvePractices } from '../models/practices.js';
import { pluginTargetTypes } from '../models/project.js';
import { fillSlots, shippedSkillTemplates, slotsDiffering, slotsFilled } from '../core/skill-slots.js';
import { SessionPracticeStore, type PracticeReport } from './session-practices.js';
// The pending-transaction banner sdd_get_status and sdd_validate_tree lead
// with: unfinished family migrations under the bound root (mcp_migration_orchestrator).
import { pending as pendingMigrations, run as runMigration, scaffold as scaffoldSessions } from './migrations.js';
import type { FamilyMigrationReport, MigrationRequest } from '../migrations/types.js';

// ---------------------------------------------------------------------------
// wairon MCP Server
//
// Exposes the wairon library over the Model Context Protocol so AI tools can
// query agent topology, validate configuration, and author/validate the SDD
// spec tree — all without manual CLI invocation.
//
// Transport: stdio (for use with Claude Code / Gemini CLI MCP config)
// Usage: wairon mcp serve  (add to .claude/settings.json mcpServers)
// ---------------------------------------------------------------------------

/**
 * The family context sdd_get_status opens with (mcp_orchestrator getStatus step
 * 5): where the bound root sits among chained projects, told in-band, because a
 * connected agent never sees the startup log. The parent appears only within the
 * request's reach (resolveChainingParent); the mounts listed are this root's
 * own. A detection failure leaves the header out rather than break the report.
 */
export function statusFamilyContext(): string {
  const lines: string[] = [];
  try {
    const parent = resolveChainingParent();
    if (parent) {
      let parentName: string | undefined;
      try {
        const system = readYamlFile(pathsModule.aiPathsAt(parent.parentRoot).specsSystem()) as { name?: unknown } | null;
        if (typeof system?.name === 'string') parentName = system.name;
      } catch { /* the parent's name stays unknown */ }
      lines.push(
        `Family: this project is a member of ` +
          `${parentName ? `the parent project "${parentName}"` : 'its parent project'}, declared as "${parent.alias}"` +
          ' — ' +
          'what it consumes is declared under `externals` (sdd_get_externals_status).',
      );
    }
    // Step 2: the members this root declares.
    const root = getProjectRoot();
    const members = listDirectChainedSubprojects(root);
    if (members.length > 0) {
      const described = members.map((m) => {
        const rel = path.relative(root, m.dir).split(path.sep).join('/') || '.';
        return `${m.alias} (${rel})`;
      });
      lines.push(`Family: member projects declared here — ${described.join(', ')}.`);
    }
  } catch { /* the family context must never break the status report */ }
  return lines.length > 0 ? `${lines.join('\n')}\n\n` : '';
}

/**
 * mcp_orchestrator — a variant-tagged component's guidance, resolved against
 * the bound project's variant registry through the core adapter.
 */
function resolveComponentVariantGuidance(component: { id: string; variant?: string }) {
  if (!component.variant) return null;
  const byId = new Map(loadProjectVariants().map((v) => [v.id, v]));
  return resolveVariantGuidance(component, loadComponentSpecs(), byId);
}

/**
 * mcp_orchestrator.renameComponent and .renameMethod step 1 — the component id
 * a tool's id names in the bound tree: the id itself when a component holds it,
 * a root-anchored `::id` as its bare id, and a bare id naming exactly one chained component as
 * that component's qualified id, so core refuses it as a chained component
 * rather than a missing one. Any other id is passed on as given, for core to
 * refuse.
 */
function qualifiedComponentId(id: string): string {
  const ids = loadComponentSpecs().map((c) => c.id);
  if (ids.includes(id)) return id;
  const bare = id.startsWith('::') ? id.slice(2) : id;
  if (ids.includes(bare)) return bare;
  const chained = ids.filter((known) => known.endsWith(`::${bare}`));
  return chained.length === 1 ? chained[0] : id;
}

/**
 * mcp_orchestrator.setPublicInterfaces step 2 — a REPLACEMENT expressed as the
 * one delta the store's merge understands.
 *
 * The merge upserts publicInterfaces by their identity — the component and
 * interface an entry is bound to, or, for an entry not yet bound, its type and
 * details. A restated entry updates in place and a new one is appended, so what
 * the list no longer names has to be DELETED explicitly: one marker per stored
 * entry beyond the number the list restates under that identity (a stored
 * duplicate the list restates once loses its surplus copy). A list naming one
 * identity twice is a genuine duplicate — the merge would fold the second entry
 * into the first — so it is answered with the refusal instead of being written
 * as something other than what was asked. A restated entry that no longer
 * states a field its stored twin holds unsets it, for the same reason.
 */
function publicInterfacesReplacement(
  subsystem: string,
  stored: PublicInterface[],
  list: PublicInterface[],
): { publicInterfaces: Record<string, unknown>[] } | string {
  // The store's own key (specs.ts publicInterfaceKey), restated because the
  // store does not publish it: a re-export or type export → [from:]item[.interface][ as name],
  // bound → component[.interface], unbound → type details.
  const identity = (pi: PublicInterface): string => {
    if (pi.from || pi.typeDef) {
      const item = pi.typeDef ? `type ${pi.typeDef}` : pi.component ?? '*';
      return `${pi.from ? `${pi.from}:` : ''}${item}${pi.interface ? `.${pi.interface}` : ''}${pi.as ? ` as ${pi.as}` : ''}`;
    }
    return pi.component
      ? `${pi.component}${pi.interface ? `.${pi.interface}` : ''}`
      : `${pi.type ?? ''} ${pi.details}`.trim();
  };
  const restated = new Map<string, number>();
  for (const pi of list) restated.set(identity(pi), (restated.get(identity(pi)) ?? 0) + 1);
  const twice = [...restated].filter(([, n]) => n > 1).map(([key]) => `"${key}"`);
  if (twice.length) {
    return `Refusing to set the public interfaces of subsystem "${subsystem}": the list names ${twice.join(', ')} more than once. `
      + 'An entry is identified by the component and interface it is bound to — or, not yet bound, by its type and '
      + 'details — so two entries sharing one are the same entry stated twice. Drop the duplicate. '
      + 'An own entry is identified by component AND interface, so the same component published both for call and implement is legal when each entry narrows with `interface:`. Nothing was written.';
  }
  // Only an Adapter is published as shared (public-surface-shared); a component
  // not found yet is left to the validator, which names it.
  const notAdapters = list
    .filter((pi) => pi.shared === true && !pi.from && !pi.typeDef && pi.component)
    .map((pi) => loadComponentSpec(pi.component!))
    .filter((c): c is ComponentSpec => !!c && c.componentType !== 'Adapter')
    .map((c) => `"${c.id}" (a ${c.componentType})`);
  if (notAdapters.length) {
    return `Refusing to set the public interfaces of subsystem "${subsystem}": it publishes ${notAdapters.join(', ')} as shared, `
      + 'but only an Adapter may be published as shared (PUBLIC_INTERFACE_SHARED_NOT_ADAPTER). Publish a Portal for anything else, '
      + 'or drop shared. Nothing was written.';
  }
  const deleteMarker = (pi: PublicInterface): Record<string, unknown> => (pi.from || pi.typeDef
    ? { from: pi.from, component: pi.component, interface: pi.interface, typeDef: pi.typeDef, as: pi.as, action: 'delete' }
    : pi.component
      ? { component: pi.component, interface: pi.interface, action: 'delete' }
      : { type: pi.type, details: pi.details, action: 'delete' });
  const seen = new Map<string, number>();
  const deletes: Record<string, unknown>[] = [];
  for (const pi of stored) {
    const key = identity(pi);
    seen.set(key, (seen.get(key) ?? 0) + 1);
    if (seen.get(key)! > (restated.get(key) ?? 0)) {
      deletes.push(deleteMarker(pi));
    }
  }
  // A restated entry merges INTO the stored one by identity, so a field the
  // stored entry holds and the list no longer states (consumers above all)
  // would survive the "replacement" — each is unset explicitly instead.
  // A list the entry restates (consumers above all) is merged by upsert too, so a
  // shorter list would keep what it dropped: an entry whose stored twin holds a
  // different list is deleted and written afresh, which REPLACES every list.
  const sameValue = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
  const restatedEntries = list.flatMap((pi) => {
    const prev = stored.find((s) => identity(s) === identity(pi));
    const dropped = prev ? Object.keys(prev).filter((f) => (prev as Record<string, unknown>)[f] !== undefined && (pi as Record<string, unknown>)[f] === undefined) : [];
    const listChanged = prev !== undefined && Object.entries(pi).some(([f, v]) => Array.isArray(v) && !sameValue((prev as Record<string, unknown>)[f], v));
    if (listChanged) return [deleteMarker(prev!), pi as Record<string, unknown>];
    return [dropped.length ? { ...pi, unset: dropped } : pi] as Record<string, unknown>[];
  });
  return { publicInterfaces: [...deletes, ...restatedEntries] };
}


// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function text(content: string): CallToolResult {
  return { content: [{ type: 'text', text: content }] };
}

function json(value: unknown): CallToolResult {
  return text(JSON.stringify(value, null, 2));
}

/**
 * The refusal of a write naming a spec the bound project does not hold, in the
 * authoring seam's one sentence: its boundary answers another project's spec
 * (a member's, an external's, or a bare id only a member holds) as living in
 * another project and anything else as missing. Asked as a dry run of an empty
 * delta, which the seam refuses before it reads anything else.
 */
function absentTargetRefusal(kind: 'subsystem' | 'interface', id: string, tool: string): string {
  try {
    updateSpecGated(kind, id, {}, true, tool);
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  return `spec-missing: this project has no ${kind} "${id}". Nothing was written.`;
}

/**
 * What an author may write where a type goes, said once and attached to every
 * such field. A type string is TOKENIZED rather than parsed as a type
 * expression, so a union needs no special syntax — and an author who does not
 * know that writes `Invoice` where `Invoice | null` is the truth. The full
 * grammar, and the tests pinning it, live on src/models/type-references.ts.
 */
const TYPE_REF_GRAMMAR = (what: string): string =>
  `${what}, in the neutral type grammar: a primitive (string, int, float, bool, bytes, date, datetime, `
  + 'duration, any; void only as a whole returns), a defined type id ("billing.Invoice", "alias::name"), '
  + 'list<T>, set<T>, map<K, V> (K is string, int or an enum), T? (T or no value), a union of NAMED types '
  + '("Invoice | Receipt"), and on a returns only, async T ("async void") and result<T, E> (completes with T or fails '
  + 'with E; "async result<void, E>"). Every named type must resolve. '
  + 'TypeScript and Rust spellings are accepted and respelled — "Invoice[]" → list<Invoice>, "Invoice | null" → Invoice?, '
  + 'boolean → bool, Record<string, V> → map<string, V>, Promise<T> → async T, Result<(), E> → result<void, E> — and the answer lists each '
  + 'respelling. Refused, naming the replacement: number ("int or float?"), inline object or function types '
  + '(name a value-object or a signature type), string-literal unions (name an enum), and unions mixing in a '
  + 'primitive or a collection.';

// ---------------------------------------------------------------------------
// Structured results
//
// Every tool answered in one text block, so an agent that wanted to know what a
// write DID had to parse English — and several waves went into making those
// sentences trustworthy precisely because prose was the only channel. A tool
// that declares an `outputSchema` answers with `structuredContent` as well,
// under a shape a client can read off tools/list before it ever calls.
//
// The text block never changes. A client that understands no structured content
// must see exactly what it saw before, so the helpers here ADD a field beside
// the content array and never touch it; tests/mcp/structured-results.test.ts
// pins that byte for byte.
//
// Per the MCP specification a tool declaring an outputSchema MUST return
// structuredContent validating against it — on every non-error result. A
// refusal (`isError`) is exempt, both in the SDK's server-side check and in the
// client's, which is what lets errText stay a text-only result: a refusal
// carries no report to structure, and inventing an empty one would be the very
// "nothing happened, reported as something" this surface exists to end.
// ---------------------------------------------------------------------------

/**
 * A family-migration tool's answer (mcp_portal's seven migration tools, each a
 * dispatch to mcp_migration_orchestrator.run): the report as structured
 * content, its JSON as text. A refused plan and a failed apply are tool errors
 * carrying the report, so an agent cannot read either as success; a dry run
 * or an empty plan answers applied false, having written nothing.
 */
function migrationTool(request: MigrationRequest, dryRun?: boolean): CallToolResult {
  let report: FamilyMigrationReport;
  try {
    report = runMigration(request, dryRun);
  } catch (e) {
    return errMessage(e);
  }
  const view = migrationView(report, dryRun === true);
  const body = JSON.stringify(view, null, 2);
  if (report.plan.refusals.length > 0) return errText(`the ${request.verb} migration is refused; nothing was written.\n${body}`);
  if (!report.applied && report.outcome) {
    const how = report.outcome.restored ? 'the family was restored exactly as before' : 'some files could not be restored: a person must run `wairon doctor --fix` in the project';
    return errText(`the ${request.verb} migration failed (${report.outcome.failure ?? 'unknown failure'}) and ${how}.\n${body}`);
  }
  // The text block of an externalize summarizes the per-file change list; the structured content keeps it whole.
  return structured(request.verb === 'externalize' ? JSON.stringify(summarizedChanges(view), null, 2) : body, view);
}

/** The one sentence a rename answers with when no `search` folder was given: who was not looked for. */
function unsearchedNote(search: string[] | undefined, dryRun: boolean | undefined): { searchNote?: string } {
  return dryRun === true && (search === undefined || search.length === 0)
    ? { searchNote: 'Consumers outside this family were not searched — pass `search: [<folder holding sibling checkouts>]` to name them.' }
    : {};
}

/** The per-file change list as counts per project and action, the first few paths, then "N more". */
function summarizedChanges(view: Record<string, unknown>): Record<string, unknown> {
  const plan = view.plan as { changes?: { project: string; path: string; action: string }[] } | undefined;
  const changes = plan?.changes ?? [];
  if (!plan || changes.length <= 8) return view;
  const counts = new Map<string, number>();
  for (const c of changes) counts.set(`${c.project} ${c.action}`, (counts.get(`${c.project} ${c.action}`) ?? 0) + 1);
  const shown = changes.slice(0, 5).map((c) => `${c.action} ${c.project}: ${c.path}`);
  return {
    ...view,
    plan: {
      ...plan,
      changes: undefined,
      changesSummary: {
        total: changes.length,
        counts: [...counts].map(([key, n]) => `${key}: ${n}`),
        first: shown,
        more: `${changes.length - shown.length} more (the full list is in the structured content)`,
      },
    },
  };
}

/** A family-migration report as a tool answers it: the plan without its private rehearsal, the edits without their write calls. */
function migrationView(report: FamilyMigrationReport, dryRun: boolean): Record<string, unknown> {
  const plan = report.plan;
  // A project the migration made (promote, externalize --as project): where it
  // lives and what the human runs there so a team's own session can open it.
  const request = plan.request;
  const madeProject = request.verb === 'promote' || (request.verb === 'externalize' && request.as === 'project');
  const madeAt = madeProject && report.applied
    ? plan.changes.find((c) => c.action === 'create' && c.path.replace(/\\/g, '/') === '.wai/project.yaml')?.project
    : undefined;
  return {
    dryRun,
    applied: report.applied,
    relock: report.applied ? report.relock : plan.relock,
    ...(madeAt ? {
      newProject: {
        root: madeAt,
        ...(report.sessionScaffold ? { sessionScaffold: report.sessionScaffold } : {}),
        next: report.sessionScaffold && !report.sessionScaffold.some((f) => f.startsWith('not set up'))
          ? `The new project at ${madeAt} is set up for its own sessions (its guide, skills and .mcp.json, listed under sessionScaffold), as the CLI's \`wairon member promote\` / \`subsystem externalize --as project\` set it up. A session opened in that folder designs it — its specs, L0 export table and project.yaml are written from its own root.`
          : `The new project at ${madeAt} has no guide, skills or MCP registration of its own yet. The human runs, in that folder: \`wairon generate\` and \`wairon mcp install --backend claude\` (the CLI's \`wairon member promote\` / \`subsystem externalize --as project\` do this themselves). Its own session then designs it — its specs, L0 export table and project.yaml are written from its own root.`,
      },
    } : {}),
    ...(report.outcome ? { outcome: { committed: report.outcome.committed, restored: report.outcome.restored, unrestored: report.outcome.unrestored, ...(report.outcome.failure ? { failure: report.outcome.failure } : {}) } } : {}),
    plan: {
      verb: plan.request.verb,
      familyRoot: plan.familyRoot,
      whole: plan.whole,
      edits: plan.edits.map((e) => ({ project: e.project, kind: e.kind, detail: e.detail, ...(e.reference ? { reference: e.reference } : {}) })),
      refusals: plan.refusals,
      changes: plan.changes.map((c) => ({ project: c.project, path: c.path, action: c.action })),
      notes: plan.notes,
    },
  };
}

/** The readable text block of a deriveParams report: counts, derivable methods, blocked ones, unused keys. */
/** What adopting derived parameters owes. */
const DERIVED_REOPENS = 'The contracts written re-open their approval: the human re-locks (`wairon lock`).';

function deriveParamsText(report: ParamDerivationReport, applied: boolean): string {
  const lines = [
    `${applied ? 'Wrote' : 'Planned (dry run, nothing written)'}: ${report.proseOnly} prose-only method(s), ${report.derivable} derivable, ${report.adopted} adopted.`,
  ];
  const derivable = report.methods.filter((m) => m.blocked.length === 0);
  const blocked = report.methods.filter((m) => m.blocked.length > 0);
  if (derivable.length > 0) {
    lines.push('', 'Derivable:');
    for (const m of derivable) lines.push(`- ${m.contract}.${m.method}(${m.params.map((p) => `${p.name}${p.optional ? '?' : ''}: ${p.type}`).join(', ')})${m.adopted ? ' [adopted]' : ''}`);
  }
  if (blocked.length > 0) {
    lines.push('', 'Blocked:');
    for (const m of blocked) lines.push(`- ${m.contract}.${m.method}`, ...m.blocked.map((b) => `    ${b}`));
  }
  if (report.unusedReplacements.length > 0) lines.push('', `Replacement keys no position used: ${report.unusedReplacements.join(', ')}`);
  if (report.adopted > 0) lines.push('', DERIVED_REOPENS);
  return lines.join('\n');
}

/** The same for a tool whose text block already IS the JSON of its answer. */
function jsonStructured(value: object): CallToolResult {
  return structured(JSON.stringify(value, null, 2), value);
}

/** What the answer's text tells the agent to know or do next and no other field carries, for a client that shows its agent the structured answer only. */
const messageOutput = { message: z.string().optional().describe('What to know or do next, where no other field says it.') };

/**
 * The stale-build warning as a FIELD, so the guard survives an agent moving to
 * structured reading. The banner below is appended to the text block; a reader
 * that only looks at structuredContent would never see it, and this is the
 * warning that twice stopped a stale process from silently stripping fields.
 * Declared by every outputSchema this module registers.
 */
const staleServerOutput = {
  staleServer: z.boolean().optional().describe(
    'True when the wairon build on disk changed after this server started — the structured twin of '
    + 'the text answer\'s STALE SERVER banner. When the rebuild left the spec and tool schemas alone, '
    + 'writes still go through; reconnect to run the new code.',
  ),
  writesRefused: z.boolean().optional().describe(
    'True when the rebuild changed a spec or tool schema (or its schemas could not be compared): every '
    + 'spec write through this server is refused and writes nothing, because it would silently drop the '
    + 'fields only the new build knows. The human has to reconnect the server (/mcp reconnect wairon).',
  ),
};

/** The version skew as a FIELD (markOlderServer): the wairon this server runs, when a newer one last wrote the project. */
const olderServerOutput = z.string().optional().describe(
  'Present when this server is OLDER than the wairon that last wrote the bound project: the version this server runs. '
  + 'The structured twin of the text answer\'s OLDER SERVER banner.',
);

/** sdd_pin_externals' structured answer: one outcome per alias. */
const externalPinsOutput = {
  pins: z.array(z.object({
    alias: z.string(),
    outcome: z.enum(['pinned', 'unchanged', 'unresolved', 'unreachable', 'refused']),
    project: z.string().optional(),
    snapshot: z.string().optional(),
    digest: z.string().optional(),
    usedNames: z.number(),
    unexported: z.array(z.record(z.string(), z.unknown())),
    detail: z.string().optional(),
  })).describe('One outcome per alias pinned, in declaration order, with its unexported references.'),
  stages: z.array(z.object({
    alias: z.string(),
    stage: z.string(),
    version: z.string().optional().describe('The version the stage held: its commit, or `v<number>` for a git-less producer.'),
    problem: z.string().optional().describe('Why no version could be taken (an unknown stage, nothing released yet, a version failing its tests), naming the fix.'),
  })).optional().describe('For each staged external pinned: its stage and the version it was pinned at, or the version\'s problem.'),
  ...staleServerOutput,
};

/** sdd_add_external's structured answer: what declaring the external wrote, reached and pinned — or the refusal. */
const externalAdditionOutput = {
  alias: z.string(),
  written: z.boolean().describe('Whether .wai/project.yaml now carries the declaration (false on a refusal and on a dry run).'),
  dryRun: z.boolean().optional().describe('Present, true, on a dry run: nothing was written.'),
  declaration: z.record(z.string(), z.unknown()).nullable().describe('The declaration as written, in object form; null on a refusal.'),
  project: z.string().optional().describe('The producer\'s project id as the producer answered to it.'),
  pin: z.record(z.string(), z.unknown()).nullable().optional().describe('The pin taken right after, when asked.'),
  refusal: z.string().optional().describe('Why nothing was written, in one sentence naming the accepted form.'),
  unreachable: z.string().optional().describe('Set when the declaration was written but its producer could not be read: why, and that nothing was pinned.'),
  ...staleServerOutput,
};

/** sdd_remove_external's structured answer: what removing the external took out — or the refusal. */
const externalRemovalOutput = {
  alias: z.string(),
  removed: z.boolean().describe('Whether .wai/project.yaml no longer carries the declaration because this call took it out (false on a dry run).'),
  unpinned: z.boolean().describe('Whether the alias\'s lock entry and pinned snapshot were removed by this call (false on a dry run).'),
  dryRun: z.boolean().optional().describe('Present, true, on a dry run: nothing was written.'),
  wouldRemove: z.object({ declaration: z.boolean(), pin: z.boolean() }).optional().describe('On a dry run: what the real run would take out.'),
  refusal: z.string().optional().describe('Why nothing was removed, in one sentence.'),
  ...staleServerOutput,
};

/** sdd_list_consumers' structured answer: one row per project that consumes the bound one. */
const externalConsumersOutput = {
  ...messageOutput,
  consumers: z.array(z.object({
    project: z.string(),
    key: z.string(),
    directory: z.string(),
    alias: z.string(),
    section: z.enum(['externals', 'members']),
    names: z.array(z.string()),
    broken: z.array(z.string()).optional(),
    found: z.enum(['search']).optional(),
    stage: z.string().optional().describe('The stage of this project the consumer pins, when its declaration names one other than dev.'),
    audience: z.string().optional().describe('The audience the consumer reads this project at (absent for a member).'),
    uses: z.array(z.object({
      publicName: z.string(),
      kind: z.string(),
      members: z.array(z.string()),
      implementedMembers: z.array(z.string()).optional().describe('Of members, the ones the consumer implements (an abstraction it realizes) rather than calls.'),
      specs: z.array(z.string()).optional(),
    })).optional().describe('Method-granular use: each public name with the contract methods (or `type`, `capability:<name>`) its references reach, and the specs that reach it.'),
  })).describe('Each consumer with the alias and section it declares this project under, the public names its specs use (and, in uses, the methods it calls on each), the names it still writes that this project no longer exports (broken), and found: search for one met in a searched folder outside the family.'),
  ...staleServerOutput,
};

/** sdd_surface_diff's structured answer: the public-surface changelog. */
const surfaceDiffOutput = {
  project: z.string(),
  against: z.string().describe('What the surface was compared with: the last committed approval, a named revision, or a saved snapshot file.'),
  changes: z.array(z.object({
    kind: z.enum(['added', 'removed', 'renamed', 'changed']),
    name: z.string(),
    member: z.string().optional(),
    from: z.string().optional(),
    detail: z.string(),
  })).describe('Every public name or contract method added, removed, renamed (traced) or changed in signature, sorted by name.'),
  ...staleServerOutput,
};

/** sdd_update_external's structured answer: the `use` list after the change and what moved — or the refusal. */
const externalUseChangeOutput = {
  alias: z.string(),
  written: z.boolean().describe('Whether .wai/project.yaml now carries the changed `use` (false on a refusal, a dry run and when nothing changed).'),
  dryRun: z.boolean().optional().describe('Present, true, on a dry run: nothing was written.'),
  use: z.array(z.string()).describe('The `use` list after the change, in order.'),
  added: z.array(z.string()).describe('The names this change imports that were not imported before.'),
  removed: z.array(z.string()).describe('The names this change stops importing.'),
  refusal: z.string().optional().describe('Why nothing was written, in one sentence.'),
  source: z.string().optional().describe('The location the declaration names after the change, when the change set one.'),
  pin: z.string().optional().describe('What the location change did to the pin: dropped (a path producer, read live) or re-taken; absent when the location did not change.'),
  ...staleServerOutput,
};

/** A staged external's version, spelled: its commit, or `v<number>` for a git-less producer. */
function stageVersionLabel(v: ProducerStageVersion): string | undefined {
  return v.commit ?? (v.number !== undefined ? `v${v.number}` : undefined);
}

/** The stage and version one alias was pinned at, or the version's problem, as a line suffix; empty for an unstaged alias. */
function describeStagePin(versions: ProducerStageVersion[], alias: string): string {
  const v = versions.find((x) => x.alias === alias);
  if (v === undefined) return '';
  return v.problem ? ` [stage ${v.stage}: ${v.problem}]` : ` [stage ${v.stage}${stageVersionLabel(v) ? ` at ${stageVersionLabel(v)}` : ''}]`;
}

/** mcp_externals_orchestrator.pin, steps 1-2: the version each staged external's stage holds now, then the pin taken from them. */
function pinResolved(aliases?: string[]): { versions: ProducerStageVersion[]; pins: ExternalPin[] } {
  const versions = stageProducerVersions();
  return { versions, pins: pinExternals(aliases, versions) };
}

/** mcp_externals_orchestrator.status, steps 1-2: each external's status, a staged one against the version its stage holds now. */
function statusResolved(): ExternalStatus[] {
  return getExternalsStatus(stageProducerVersions());
}

/**
 * mcp_externals_orchestrator.declare, steps 2-5: a staged external the
 * declaration left unpinned is pinned from the version its stage holds; a
 * version problem leaves it declared and unpinned, carried with its fix.
 */
function pinStaged(addition: ExternalAddition): ExternalAddition {
  const stage = addition.declaration?.stage;
  if (!addition.written || stage === undefined || stage === 'dev') return addition;
  const version = stageProducerVersions().find((v) => v.alias === addition.alias);
  if (version === undefined || version.problem !== undefined) {
    return { ...addition, unreachable: `${version?.problem ?? `no version of stage ${stage} could be resolved`}; nothing was pinned` };
  }
  return { ...addition, pin: pinExternals([addition.alias], [version])[0] ?? null };
}

/**
 * mcp_externals_orchestrator.update, steps 2-5: an external moved to a stage is
 * pinned from the version that stage holds; a version problem keeps the previous
 * pin and is carried into the answer with its fix.
 */
function pinMoved(change: ExternalUseChange, stage: string): ExternalUseChange {
  if (!change.written) return change;
  const version = stageProducerVersions().find((v) => v.alias === change.alias);
  if (version === undefined || version.problem !== undefined) {
    return { ...change, pin: `not re-taken: ${version?.problem ?? `no version of stage ${stage} could be resolved`} (the previous pin stays)` };
  }
  const pin = pinExternals([change.alias], [version])[0];
  return { ...change, pin: `${pin?.outcome ?? 'unresolved'} at stage ${stage}${stageVersionLabel(version) ? ` ${stageVersionLabel(version)}` : ''}${pin?.detail ? ` — ${pin.detail}` : ''}` };
}

/**
 * sdd_add_external's answer, shaped from the addition the surfaces adapter
 * answered (mcp_externals_orchestrator.declare): the addition as structured
 * content beside a one-line summary; a refusal as its one sentence (never a
 * schema dump).
 */
function additionAnswer(request: ExternalRequest, addition: ExternalAddition): CallToolResult {
  if (addition.refusal) {
    return { ...structured(addition.refusal, { ...addition }), isError: true };
  }
  const summary = request.dryRun
    ? `Dry run: would declare "${addition.alias}" → ${addition.project ?? addition.alias} as ${JSON.stringify(addition.declaration)}${addition.unreachable ? `; ${addition.unreachable}` : '; the producer was read and agrees'}. Nothing was written.`
    : `Declared "${addition.alias}" → ${addition.project ?? addition.alias} as ${JSON.stringify(addition.declaration)}`
      + (addition.pin ? `; pin ${addition.pin.outcome}${addition.pin.detail ? ` — ${addition.pin.detail}` : ''}` : '')
      + (addition.unreachable ? `. Declared but not pinned: ${addition.unreachable}` : '')
      + '.';
  return structured(summary, { ...addition, ...(request.dryRun ? { dryRun: true } : {}) });
}

/** One end of a flow, as sdd_get_network_flows and sdd_explain_flow answer it. */
const flowPartyOutput = z.object({
  project: z.string().optional(),
  subsystem: z.string().optional(),
  component: z.string().optional(),
  verb: z.string().optional(),
  scope: z.enum(['outside', 'network']).optional(),
  network: z.string().optional(),
});

/** One allowed flow of the matrix. */
const networkFlowOutput = z.object({
  from: flowPartyOutput,
  to: flowPartyOutput,
  transport: z.string(),
  binding: z.string().optional(),
  crosses: z.array(z.string()),
  via: z.string().optional(),
  evidence: z.array(z.string()),
  verbs: z.array(z.string()).optional(),
  refusedBy: z.array(z.string()).optional().describe('The gate\'s error findings on this flow (`CODE: message`): the design refuses it, so it is never allowed.'),
  flaggedBy: z.array(z.string()).optional().describe('The gate\'s warnings and notices on this flow (`CODE: message`): allowed, but marked.'),
});

/** sdd_get_network_flows' structured answer: the allowed flows, filtered when asked. */
const networkFlowsOutput = {
  flows: z.array(networkFlowOutput).describe('One allowed flow per row: who reaches which Portal verb, over which transport and binding, through which networks and gateway, on what evidence.'),
  ...staleServerOutput,
};

/** sdd_explain_flow's structured answer. */
const flowExplanationOutput = {
  allowed: z.boolean().describe('Whether any flow of the design allows it.'),
  flows: z.array(networkFlowOutput).describe('The flows that allow it.'),
  chain: z.array(z.string()).describe('Each step of the justification, one line each; when not allowed, why not: refused by the gate, in-process, an unknown party, or what reaches the callee instead.'),
  inProcess: z.boolean().optional().describe('True when the callee takes no network flow at all: it is reached in-process, never over the network.'),
  unknown: z.array(z.string()).optional().describe('The party names the design does not know: a typo, not a refusal.'),
  refusedBy: z.array(z.string()).optional().describe('The gate\'s error findings on the flows between the pair: the design names them, the gate refuses them.'),
  ...staleServerOutput,
};

/** sdd_set_network's structured answer. */
const networkDeclarationOutput = {
  written: z.boolean().describe('Whether .wai/project.yaml changed: false when it already read that way.'),
  declared: z.boolean().describe('Whether the project now declares a network.'),
  ...messageOutput,
  ...staleServerOutput,
};

/** One flow as one line. */
function flowLine(f: NetworkFlow): string {
  const from = f.from.scope !== undefined ? (f.from.scope === 'network' ? `network${f.from.network ? `:${f.from.network}` : ''}` : 'outside') : (f.from.component ?? '?');
  return `${from} -> ${f.to.component}.${f.to.verb} over ${f.transport}${f.binding ? ` (${f.binding})` : ''}`
    + `${f.crosses.length ? `, entering ${f.crosses.map((n) => n || '(root network)').join(' > ')}` : ''}${f.via ? ` via ${f.via}` : ''}`;
}

/** sdd_get_externals_status' structured answer: one status per declared external. */
const externalStatusesOutput = {
  statuses: z.array(z.object({
    alias: z.string(),
    project: z.string(),
    sourceKind: z.string(),
    pinned: z.boolean(),
    reachable: z.boolean(),
    stale: z.boolean(),
    drifted: z.boolean().optional(),
    uses: z.array(z.record(z.string(), z.unknown())),
    detail: z.string().optional(),
    outOfReach: z.boolean().optional(),
    health: z.enum(['incompatible', 'unavailable', 'drifted', 'ok']).optional().describe(
      'The relation\'s health in one word: incompatible (a used member changed, was renamed or went away), unavailable '
      + '(something could not be compared — never a pass), drifted (the producer moved while nothing used did), ok.',
    ),
    pinnedDigest: z.string().optional().describe('The content digest the lock recorded; provenance, never compared here.'),
    pinnedCommit: z.string().optional().describe('The producer commit the lock recorded, for one in another repository; provenance only.'),
    stage: z.string().optional().describe('The producer\'s stage a staged external pins.'),
    pinnedVersion: z.string().optional().describe('For a staged external, the version the pin records: its commit, or `v<number>`.'),
    liveVersion: z.string().optional().describe('For a staged external, the version its stage holds now; drifted when it differs from pinnedVersion.'),
    overrideReason: z.string().optional().describe('The reason the producer promoted that live version past incompatible consumers.'),
  })).describe('One status per declared external, in declaration order; EXTERNAL_CHECK_UNAVAILABLE marks what could not be compared.'),
  ...staleServerOutput,
};

/**
 * A write's answer, as the caller needs to read it: what changed, addressed
 * path by path — or that nothing did and nothing was written.
 *
 * "Successfully updated" was the same sentence whether a delta rewrote a
 * narrative or landed nowhere at all, so an edit that never happened read
 * exactly like one that did.
 */
function renderChangeReport(report: SpecChangeReport, searched?: boolean): string {
  const lines = [report.dryRun ? `DRY RUN — nothing was written. ${report.summary}` : report.summary];
  for (const change of report.changes) {
    const to = change.after === undefined ? '' : `: ${JSON.stringify(change.after)}`;
    const from = change.before === undefined ? '' : ` (was ${JSON.stringify(change.before)})`;
    lines.push(`- ${change.path} ${report.dryRun ? `would be ${change.change}` : change.change}${to}${from}`);
  }
  // The half a permissive delta cannot refuse at the boundary: say what landed
  // nowhere, by path, rather than let a typo read as a completed edit.
  if (report.ineffective.length) {
    lines.push('', 'NO EFFECT:', ...report.ineffective.map(i => `- ${i}`));
  }
  if (report.warnings.length) lines.push('', 'WARNING:', ...report.warnings.map(n => `- ${n}`));
  if (report.notices.length) lines.push('', 'NOTICE:', ...report.notices.map(n => `- ${n}`));
  // Keys the stored file carried that the schema does not know: the write
  // re-serializes through the schema, so they are named rather than lost.
  if (report.strippedKeys?.length) {
    lines.push('', `DROPPED FROM THE STORED FILE (${report.dryRun ? 'would be ' : ''}removed — the schema does not know them):`, ...report.strippedKeys.map(k => `- ${k}`));
  }
  // The tests this write just invalidated. A structured field nobody renders
  // is a field nobody reads, and the whole point is that the change which
  // creates the collision is the one that says so.
  lines.push(...renderRespellings(report.respellings));
  lines.push(...renderBreaks(report.published ?? [], report.breaks ?? [], report.dryRun, report.rerouted === true, searched));
  // A changed abstraction removes nothing published, yet breaks every consumer implementing it.
  if (!(report.published ?? []).length && (report.breaks ?? []).length > 0) {
    lines.push('', `BREAKS ${report.breaks!.length} consumer(s) implementing this abstraction: each reports IMPLEMENTS_MISMATCH until it restates the changed methods (this project never writes them):`);
    for (const c of report.breaks!) {
      const uses = (c.uses ?? []).map((u) => `${u.publicName}${u.members.length ? ` (changed: ${u.members.join(', ')})` : ''}, implemented in ${u.specs?.length ? u.specs.join(', ') : 'its specs'} (today: ${(u.implementedMembers ?? []).join('/')})`);
      lines.push(`- ${c.project} (${c.section}.${c.alias})${c.found === 'search' ? ` [${c.directory}]` : ''}${uses.length ? `: ${uses.join('; ')}` : ''}`);
    }
  }
  lines.push(...renderCallersToReview(report.callersToReview));
  lines.push(...renderAbstractionFindings(report.findings, report.dryRun, report.findingsChecked));
  lines.push(...renderTestsToRevisit(report.testsToRevisit));
  return lines.join('\n');
}

/** What an answer about consumers says when it looked in the family alone. */
const CONSUMERS_UNSEARCHED = 'No consumer in this family uses it; consumers outside it were not searched — pass `search: [<folder holding sibling checkouts>]` to name them.';

/**
 * The public names a removal takes something away from, and the consumers it
 * breaks there — the block a rename's dry run has always carried, for a delete
 * and a method removal alike.
 */
function renderBreaks(published: ReadonlyArray<ExportUse>, breaks: ReadonlyArray<ExternalConsumer>, dryRun: boolean, rerouted = false, searched?: boolean): string[] {
  if (published.length === 0) return [];
  // A route moved (sdd_set_endpoints) takes nothing away: a client spelling the old route breaks.
  const loses = rerouted
    ? `— the route of each ${dryRun ? 'would move' : 'moved'}: a consumer's client spelling the old route (a hand-written HTTP client, a binding) breaks until it follows`
    : `— a consumer of these ${dryRun ? 'would lose' : 'lost'} what goes`;
  const lines = ['', `PUBLISHED as: ${published.map((u) => `${u.publicName}${u.members.length ? ` (${u.members.join(', ')})` : ''}`).join('; ')} ${loses}.`];
  if (breaks.length === 0) {
    // Said once: an unsearched answer is about the family alone, and says how to look further.
    lines.push(searched === false
      ? CONSUMERS_UNSEARCHED
      : 'No consumer in reach uses it (the family, and the searched folders when `search` names any).');
    return lines;
  }
  lines.push(`BREAKS ${breaks.length} consumer(s), whose specs still reach it:`);
  for (const c of breaks) {
    const uses = (c.uses ?? []).map((u) => `${u.publicName}${u.members.length ? `.${u.members.join('/')}` : ''}${u.specs?.length ? ` in ${u.specs.join(', ')}` : ''}`);
    lines.push(`- ${c.project} (${c.section}.${c.alias})${c.found === 'search' ? ` [${c.directory}]` : ''}${uses.length ? `: ${uses.join('; ')}` : ''}`);
  }
  return lines;
}

/**
 * The L0 export entries a replaced subsystem table leaves naming nothing
 * (mcp_orchestrator.setPublicInterfaces steps 6-7): a named re-export of a
 * component or type the subsystem no longer publishes, or a wildcard
 * re-export (`from` alone) of a subsystem that now publishes nothing.
 */
function danglingReExports(subsystem: string, after: PublicInterface[]): { publicName: string; item?: string; unconsumable?: string }[] {
  const system = loadSystemSpec();
  const entries = ((system as { publicInterfaces?: PublicInterface[] } | null)?.publicInterfaces ?? []).filter((e) => e.from === subsystem);
  const published = new Set(after.flatMap((pi) => [pi.component, pi.typeDef, pi.as].filter((v): v is string => typeof v === 'string' && v !== '')));
  const out: { publicName: string; item?: string; unconsumable?: string }[] = [];
  for (const e of entries) {
    const item = e.component ?? e.typeDef;
    if (item) {
      if (published.has(item)) continue;
      // Step 6: the role the L0 entry itself declares decides what can serve it, once the subsystem's entry is gone.
      const comp = e.component ? loadComponentSpec(e.component) : null;
      let unconsumable: string | undefined;
      if (comp) {
        const implemented = e.role === 'implement';
        const serves = implemented
          ? ['Portal', 'Adapter'].includes(comp.componentType) || comp.abstract === true
          : ['Portal', 'Observer'].includes(comp.componentType);
        if (!serves) {
          unconsumable = implemented
            ? `${comp.componentType} "${comp.id}" cannot back an extension point (only a Portal, an Adapter or an abstract component can)`
            : `${comp.componentType} "${comp.id}" cannot be called across the boundary (only a Portal or an Observer can)`;
        }
      }
      out.push({ publicName: e.as ?? item, item, ...(unconsumable ? { unconsumable } : {}) });
    } else if (after.length === 0) {
      out.push({ publicName: e.as ?? subsystem });
    }
  }
  return out;
}

/**
 * The implementers a replaced export table leaves unpublished: for every
 * abstraction the subsystem published with role implement, the components of
 * OTHER subsystems whose contract lists it in `implements` and whose subsystem
 * the old table served but the new one does not (an entry dropped entirely
 * serves nobody; an entry without consumers serves every subsystem).
 */
function unpublishedImplementers(
  subsystem: string,
  before: PublicInterface[],
  after: PublicInterface[],
): { component: string; subsystem: string; abstraction: string }[] {
  const serves = (list: PublicInterface[], abstraction: string, consumer: string): boolean =>
    list.some((pi) => pi.role === 'implement' && !pi.from && pi.component === abstraction
      && ((pi.consumers ?? []).length === 0 || (pi.consumers ?? []).includes(consumer)));
  const abstractions = [...new Set(before.filter((pi) => pi.role === 'implement' && !pi.from && pi.component).map((pi) => pi.component!))];
  if (abstractions.length === 0) return [];
  const components = loadComponentSpecs();
  const out: { component: string; subsystem: string; abstraction: string }[] = [];
  for (const intf of loadInterfaceSpecs()) {
    const owner = components.find((c) => c.id === intf.component);
    if (!owner || owner.subsystem === subsystem) continue;
    for (const abstraction of abstractions) {
      if (!(intf.implements ?? []).includes(abstraction)) continue;
      if (serves(before, abstraction, owner.subsystem) && !serves(after, abstraction, owner.subsystem)) {
        out.push({ component: owner.id, subsystem: owner.subsystem, abstraction });
      }
    }
  }
  return out;
}

/** A deletion as one answer: what went (or would), what still references it, and the tests to revisit. */
function renderDeletion(deletion: SpecDeletion, searched?: boolean): string {
  const others = deletion.removed.filter((r) => !(r.kind === deletion.kind && r.id === deletion.id));
  const lines = [deletion.dryRun
    ? `DRY RUN — nothing was deleted. Deleting ${deletion.kind} "${deletion.id}" would remove ${deletion.removed.length} spec${deletion.removed.length === 1 ? '' : 's'}.`
    : `Successfully deleted ${deletion.kind} spec "${deletion.id}"${others.length ? ` and ${others.length} spec${others.length === 1 ? '' : 's'} it contained` : ''}.`];
  if (others.length) lines.push(...others.map((r) => `- ${deletion.dryRun ? 'would remove' : 'removed'} ${r.kind} "${r.id}"`));
  if (deletion.references.length) {
    lines.push('', deletion.dryRun
      ? 'STILL REFERENCED — the deletion would be refused unless forced (force: true leaves these dangling):'
      : 'LEFT DANGLING (forced) — validate reports each:');
    lines.push(...deletion.references.map((r) => `- ${r.kind} "${r.id}" (${r.position}) -> ${r.target.kind} "${r.target.id}"`));
  }
  lines.push(...renderBreaks(deletion.published, deletion.breaks ?? [], deletion.dryRun, false, searched));
  if (deletion.released?.length) {
    lines.push('', deletion.dryRun ? 'RELEASED — these owns entries would be dropped from their owners:' : 'RELEASED — these owns entries were dropped from their owners:');
    lines.push(...deletion.released.map((r) => `- ${r.kind} "${r.id}" no longer owns ${r.target.kind} "${r.target.id}"`));
  }
  if (deletion.testsSearched === false) {
    lines.push('', 'TESTS NOT SEARCHED — the project declares no test roots (rules.conformance.testRoots in .wai/project.yaml), so no tests were looked for; an empty list here is not "none found". To have them searched, declare the test folders with sdd_update_rules (add: {"conformance.testRoots": ["tests"]}); the rules are part of the approval, so the human re-locks after it.');
  }
  lines.push(...renderTestsToRevisit(deletion.testsToRevisit));
  if (deletion.findingsChecked === false) {
    lines.push('', `FINDINGS not checked: the findings this deletion ${deletion.dryRun ? 'would leave' : 'left'} in the tree were not checked (it was not rehearsed); run sdd_validate_tree to see them.`);
  } else if (deletion.findings?.length) {
    lines.push('', `FINDINGS the deletion ${deletion.dryRun ? 'would leave' : 'left'} that the tree does not report now:`);
    lines.push(...deletion.findings.map((f) => `- ${f}`));
  }
  return lines.join('\n');
}

/** The kinds a spec write addresses, as the receipt and the change report name them. */
const SPEC_KINDS = ['system', 'subsystem', 'component', 'interface', 'implementation', 'type', 'group'] as const;
type SpecKind = typeof SPEC_KINDS[number];

/**
 * The kinds whose loader holds this id — how sdd_get_spec infers an omitted kind.
 * The L0 is a singleton read by its name or by "system".
 */
function specKindsHolding(id: string): SpecKind[] {
  const system = loadSystemSpec();
  const held: Record<SpecKind, boolean> = {
    system: !!system && (id === 'system' || id === system.name),
    subsystem: !!loadSubsystemSpec(id),
    component: !!loadComponentSpec(id),
    interface: !!loadInterfaceSpec(id),
    implementation: !!loadImplementationSpec(id),
    type: !!loadTypeSpec(id),
    group: loadGroupSpecs().some((g) => g.id === id),
  };
  return SPEC_KINDS.filter((k) => held[k]);
}

/**
 * The lifecycle statuses a tool's input may state, as the zod vocabulary its
 * schema is built from. What a stated status MAY do — raise or restate the
 * stored one, never lower it — is the authoring seam's rule, not this list's.
 */
const STATUS_VALUES = ['draft', 'design', 'complete'] as const;
type StatedStatus = typeof STATUS_VALUES[number];

/** The tests a write invalidated, field for field as the authoring seam reports them. */
const testsToRevisitOutput = z.array(z.object({
  method: z.string().describe('The contract method this write changed or deleted.'),
  symbol: z.string().describe('The code-level name searched for: the method\'s `symbol` when it declares one, else its name.'),
  imported: z.array(z.string()).describe('Test files that IMPORT that symbol — the high-confidence list, because an import is a binding and not a coincidence.'),
  mentioned: z.array(z.string()).describe('Test files that name the symbol without importing it — usually a test driving it through a portal. Empty when `indiscriminate` is true.'),
  indiscriminate: z.boolean().describe('True when the bare name matched more than a tenth of the test suite, so the mention list was withheld as noise.'),
})).describe(
  'The tests that encode a method this write changed or deleted, one entry per such method. Empty when the '
  + 'write touched no method, when the project declares no `rules.conformance.testRoots`, or when nothing '
  + 'references them. Read it before promising that existing tests still pass.',
);

/**
 * The tests-to-revisit block of a text answer — rendered identically for a
 * delta, a restatement and a delete, because a structured field nobody renders
 * is a field nobody reads.
 */
function renderTestsToRevisit(entries: TestsToRevisit[]): string[] {
  if (!entries.length) return [];
  const lines = ['', 'TESTS TO REVISIT:'];
  for (const entry of entries) {
    lines.push(`- ${entry.method} (searched as "${entry.symbol}")`);
    if (entry.imported.length) lines.push(`  imports it: ${entry.imported.join(', ')}`);
    if (entry.mentioned.length) lines.push(`  names it: ${entry.mentioned.join(', ')}`);
    if (entry.indiscriminate) {
      lines.push('  names it: withheld — the bare name matches more than a tenth of the suite, so the list carries no signal.');
    }
  }
  return lines;
}

/**
 * The callers of a method whose signature a write changed: information for
 * whoever made the change, never a finding. Rendered after a delta, a
 * restatement and a dry run alike.
 */
function renderCallersToReview(entries: CallersToReview[] | undefined): string[] {
  if (!entries?.length) return [];
  const lines = ['', 'CALLERS TO REVIEW:'];
  for (const entry of entries) {
    const capped = entry.total > entry.callers.length ? ` (${entry.callers.length} of ${entry.total}; sdd_find_references lists all)` : '';
    lines.push(`- ${entry.method} (${entry.change}): ${entry.callers.join(', ')}${capped}`);
    if (entry.implementers?.length) {
      const later = new Set(entry.implementersLater ?? []);
      const now = entry.implementers.filter((i) => !later.has(i));
      if (now.length) lines.push(`  implementers to restate it (report IMPLEMENTS_MISMATCH now): ${now.join(', ')}`);
      if (later.size) lines.push(`  implementers further down (report IMPLEMENTS_MISMATCH after the level above is restated): ${[...later].join(', ')}`);
    }
  }
  return lines;
}

/** callers_to_review as data: the same entries the text lists. */
const callersToReviewOutput = z.array(z.object({
  method: z.string().describe('The changed contract method, as <component>.<method>.'),
  change: z.string().describe('What changed in its signature, in one line.'),
  callers: z.array(z.string()).describe('Up to ten callers: calling specs as <component>.<method>, then code sites as path:line.'),
  total: z.number().describe('How many callers the lookup found; more than callers lists when it was capped.'),
  implementers: z.array(z.string()).optional().describe('For a method of an abstraction: each contract implementing it, at any depth, that restates the old signature, as <contract>.<method>; each reports IMPLEMENTS_MISMATCH until edited.'),
  implementersLater: z.array(z.string()).optional().describe('The part of implementers further down a chain (an implementer that is itself an abstraction implemented below): each reports IMPLEMENTS_MISMATCH only after the level above is restated.'),
})).optional().describe(
  'For each contract method whose signature this write changed (or, on a dry run, would change), the callers to review. '
  + 'Information only: never a finding, never a gate. Absent when no signature changed or nothing calls it.',
);

/** One type position a write respelled, field for field as the authoring seam reports it. */
const typeRespellingOutput = z.object({
  specId: z.string().describe('The interface or type holding the position.'),
  kind: z.enum(['interface', 'type']).describe('interface | type.'),
  path: z.string().describe('Where in the spec: methods.save.params.key, methods.save.returns, fields.createdAt, params.listener.'),
  written: z.string().describe('The text the input (or the stored file) held.'),
  stored: z.string().describe('The canonical spelling, which is what is stored and shown.'),
});

/**
 * The respellings block of a text answer — each alias the write normalised,
 * so the author learns the canonical form from the answer itself.
 */
function renderRespellings(entries: ReadonlyArray<{ path: string; written: string; stored: string }>): string[] {
  if (!entries.length) return [];
  return ['', 'RESPELLED (stored canonical):', ...entries.map((r) => `- ${r.path}: "${r.written}" → "${r.stored}"`)];
}

/** The findings a write touching an abstraction brings, on a change report or a write receipt. */
const abstractionFindingsOutput = z.array(z.string()).optional().describe(
  'The design findings a write touching an abstraction brings, read off a rehearsal on a copy of the tree, as `<severity> <CODE> [spec] message` (an IMPLEMENTS_MISMATCH on an implementer, say). Information only: such a write is never refused for them. Absent when the write touches no abstraction.',
);

/** Whether the findings of a write were checked. */
const findingsCheckedOutput = z.boolean().optional().describe(
  'True when a rehearsal ran and `findings` (possibly empty) is its answer; false when the findings this write brings were not checked (a real write rehearses only when it touches an abstraction, or the rehearsal failed): run sdd_validate_tree.',
);

/** What a write whose findings were not checked says of them, in the text and in the structured answer alike. */
function findingsNote(dryRun: boolean): string {
  return `the findings this write ${dryRun ? 'would bring' : 'brings'} in the tree were not checked (a real write rehearses only when it touches an abstraction); run sdd_validate_tree to see them.`;
}

/** What a deletion whose rehearsal failed says of its findings. */
const DELETION_UNCHECKED = 'The findings this deletion leaves in the tree were not checked (it could not be rehearsed); run sdd_validate_tree to see them.';

/** What a write's answer says beside its data: that its findings were not checked, and that consumers of what it removed were looked for in this family alone. */
function writeMessage(report: { findingsChecked?: boolean; dryRun?: boolean; published?: ReadonlyArray<ExportUse>; breaks?: ReadonlyArray<ExternalConsumer> }, searched?: boolean, more: string[] = []): string | undefined {
  const said = [
    ...(report.findingsChecked === false ? [`Not an error: ${findingsNote(report.dryRun === true)}`] : []),
    ...((report.published ?? []).length > 0 && (report.breaks ?? []).length === 0 && searched === false ? [CONSUMERS_UNSEARCHED] : []),
    ...more,
  ];
  return said.length > 0 ? said.join(' ') : undefined;
}

/** The findings a write touching an abstraction brings: information, never a refusal. */
function renderAbstractionFindings(findings: string[] | undefined, dryRun: boolean, checked?: boolean): string[] {
  if (checked === false) return ['', `FINDINGS not checked: ${findingsNote(dryRun)}`];
  if (!findings?.length) return [];
  return ['', `FINDINGS this write ${dryRun ? 'would bring' : 'brought'} in the tree (information, not a refusal: an abstraction and its implementers mismatch until each is restated, and validate reports them until then):`, ...findings.map((f) => `- ${f}`)];
}

/** One public name a removal takes something away from: a delete's or a method removal's published list. */
const exportUseOutput = z.object({
  publicName: z.string(),
  kind: z.string(),
  members: z.array(z.string()).describe('The contract methods (or `type`) a consumer reaches on it that the removal takes away.'),
  implementedMembers: z.array(z.string()).optional().describe('Of members, the ones the consumer implements rather than calls.'),
  specs: z.array(z.string()).optional(),
  formerNames: z.array(z.string()).optional(),
  formerMembers: z.record(z.string(), z.array(z.string())).optional(),
});

/** One consumer a removal breaks, narrowed to what it uses of what goes. */
const breakingConsumerOutput = z.object({
  project: z.string(),
  key: z.string(),
  directory: z.string(),
  alias: z.string(),
  section: z.enum(['externals', 'members']),
  names: z.array(z.string()),
  broken: z.array(z.string()).optional(),
  found: z.enum(['search']).optional(),
  stage: z.string().optional(),
  audience: z.string().optional(),
  uses: z.array(exportUseOutput).optional(),
});

const specWriteReceiptOutput = {
  kind: z.enum(SPEC_KINDS).describe('The spec kind written.'),
  id: z.string().describe('The id the spec is stored under; "system" for the L0 singleton.'),
  name: z.string().describe('The spec\'s display name as written.'),
  replacedExisting: z.boolean().describe(
    'True when a spec already held this id and the call re-authored it in place rather than adding one. '
    + 'The notices then say what was carried forward, removed or cleared by the restatement.',
  ),
  status: z.enum(STATUS_VALUES).optional().describe(
    'The lifecycle status written. Absent for the L0 and a type, which carry none.',
  ),
  notices: z.array(z.string()).describe(
    'The notice lines the text answer lists, one per entry: what was carried forward, what a restatement '
    + 'removed, what an omission cleared, and every notice-severity gate finding (`<CODE> (notice): <message>`). '
    + 'Gate warnings are in `warnings`, never here. Empty for a clean create.',
  ),
  warnings: z.array(z.string()).describe(
    'The gate\'s warning-severity findings the write raised, one per entry as `<CODE>: <message>`. '
    + 'Empty when the gate raised none.',
  ),
  respellings: z.array(typeRespellingOutput).describe(
    'Each type position the write normalised: what the input wrote against the canonical spelling stored. '
    + 'Aliases are accepted, never refused, and this list is how an author learns the canonical form. Empty when '
    + 'every position was already canonical.',
  ),
  testsToRevisit: testsToRevisitOutput,
  dryRun: z.boolean().optional().describe('Present, true, on a dry run: every judgement ran and nothing was written.'),
  cascaded: z.array(z.string()).optional().describe(
    'Each implementation method entry a contract restatement removed with a method it dropped, as `<implementation>.<method>`.',
  ),
  callersToReview: callersToReviewOutput,
  findings: abstractionFindingsOutput,
  findingsChecked: findingsCheckedOutput,
  ...messageOutput,
  ...staleServerOutput,
} satisfies Record<keyof SpecWriteReceipt | 'message' | keyof typeof staleServerOutput, z.ZodTypeAny>;

/**
 * A create's answer: the sentence it has always given, with the NOTICE block
 * composed from the receipt's own notices and the tests it invalidated, and the
 * receipt itself beside it. One list feeds both channels, so the prose can never
 * report a notice the data omits.
 */
function writeReceipt(sentence: string, receipt: SpecWriteReceipt, said?: string): CallToolResult {
  const warningBlock = receipt.warnings.length ? `\n\nWARNING:\n- ${receipt.warnings.join('\n- ')}` : '';
  const noticeBlock = receipt.notices.length ? `\n\nNOTICE:\n- ${receipt.notices.join('\n- ')}` : '';
  const respelledBlock = renderRespellings(receipt.respellings).join('\n');
  const callersBlock = [...renderCallersToReview(receipt.callersToReview), ...renderAbstractionFindings(receipt.findings, receipt.dryRun === true, receipt.findingsChecked)].join('\n');
  const testsBlock = renderTestsToRevisit(receipt.testsToRevisit).join('\n');
  return structured(`${sentence}${warningBlock}${noticeBlock}${respelledBlock ? `\n${respelledBlock}` : ''}${callersBlock ? `\n${callersBlock}` : ''}${testsBlock ? `\n${testsBlock}` : ''}`, receipt, writeMessage(receipt, undefined, said ? [said] : []));
}

/** What sdd_delete_spec answers with as data. */
const specDeletionOutput = {
  kind: z.enum(SPEC_KINDS).describe('The spec kind deleted.'),
  id: z.string().describe('The id the spec was stored under.'),
  deleted: z.boolean().describe('True when the spec and its subtree were removed; false on a dry run and when nothing held the id.'),
  dryRun: z.boolean().describe('True when only the plan was asked for: nothing was removed.'),
  removed: z.array(z.object({ kind: z.string(), id: z.string() })).describe('Every spec the deletion removes (or would), innermost first and the addressed spec last.'),
  references: z.array(z.object({ kind: z.string(), id: z.string(), position: z.string(), target: z.object({ kind: z.string(), id: z.string() }) })).describe('Every reference a spec outside the removed set holds to it: why a deletion is refused, or what a forced one left dangling.'),
  testsToRevisit: testsToRevisitOutput,
  published: z.array(exportUseOutput).describe(
    'Every public name of this project a consumer reaches what the deletion removes through, read before anything goes. Empty when nothing removed is published.',
  ),
  breaks: z.array(breakingConsumerOutput).optional().describe(
    'The consumers in reach (family members included, and checkouts in the searched folders) whose specs reach a published name on a member the deletion takes — the projects it breaks. Absent when none breaks.',
  ),
  findings: z.array(z.string()).optional().describe(
    'What the deletion leaves that the tree does not report now, rehearsed on a copy: `<severity> <CODE> [spec] message`, errors, warnings and notices. Absent when findingsChecked is false.',
  ),
  findingsChecked: z.boolean().describe(
    'True when a rehearsal ran and `findings` (possibly empty) is its answer; false when the findings this deletion brings were not checked (it could not be rehearsed): run sdd_validate_tree.',
  ),
  testsSearched: z.boolean().optional().describe(
    'False when the project declares no test roots (rules.conformance.testRoots, set with sdd_update_rules): an empty testsToRevisit then means tests were not searched, never that none were found. Absent when the deletion took away no contract, implementation or type.',
  ),
  released: z.array(z.object({ kind: z.string(), id: z.string(), position: z.string(), target: z.object({ kind: z.string(), id: z.string() }) })).optional().describe(
    'Each `owns` entry naming a removed spec that the deletion dropped from its owner (would drop, on a dry run): never dangling, never a refusal.',
  ),
  ...messageOutput,
  ...staleServerOutput,
} satisfies Record<keyof SpecDeletion | keyof typeof staleServerOutput, z.ZodTypeAny>;

/** ONE change a write made, field for field as core reports it. */
const specChangeOutput = {
  path: z.string().describe('The dotted path the change addresses, with names and indexes.'),
  change: z.enum(['set', 'added', 'removed', 'cleared', 'renumbered', 'relocated', 'reordered']).describe(
    'What happened at that path. A narrative is compared by step identity: `renumbered` is a run of unchanged '
    + 'steps shifted by an insert or delete (before/after name the ranges), `relocated` a jump field that '
    + 'followed its target to the target\'s new number; `reordered` a list holding the same elements in a new order.',
  ),
  before: z.string().optional().describe('The previous value, summarized; absent when there was none.'),
  after: z.string().optional().describe('The new value, summarized; absent when there is none.'),
} satisfies Record<keyof SpecChange, z.ZodTypeAny>;

/** A spec an origin diff names: its approval key, kind and id. */
const originEntryOutput = z.object({ key: z.string(), kind: z.enum(SPEC_KINDS), id: z.string() });

/** sdd_origin_diff's structured answer: the origin report as core answers it. */
const originDiffOutput = {
  clonedFrom: z.object({ project: z.string(), stateId: z.string(), at: z.string() }).describe('The clone\'s clonedFrom: the source project\'s id, the state cloned, and when.'),
  source: z.string().describe('The source root folder the diff looked for, absolute.'),
  sourceUnreached: z.string().nullable().describe('Why the source was not read, so only what moved in the clone is listed; null when it was read.'),
  diff: z.object({
    divergedHere: z.array(originEntryOutput),
    movedAtSource: z.array(originEntryOutput),
    removedAtSource: z.array(originEntryOutput),
    both: z.array(originEntryOutput).describe('Moved on both sides: the specs to reconcile by hand.'),
    addedHere: z.array(originEntryOutput),
    removedHere: z.array(originEntryOutput),
    addedAtSource: z.array(originEntryOutput),
    droppedByDepth: z.array(originEntryOutput),
    unchanged: z.number(),
  }).describe('Each spec in exactly one list, each list sorted by approval key.'),
  toReview: z.record(z.string(), z.array(z.string())).describe('The implementations the clone listed for review, with the libraries each reaches.'),
  fields: z.record(z.string(), z.array(z.object(specChangeOutput))).nullable().describe('Asked for only: each moved spec\'s field changes from the source\'s design view to the clone\'s, by approval key; null when not asked for or the source was not read.'),
  sourceProject: z.string().nullable().describe('The id a folder named with source holds now, when it is not the one clonedFrom names (the source was renamed); null otherwise.'),
  ...staleServerOutput,
} satisfies Record<keyof OriginReport | keyof typeof staleServerOutput, z.ZodTypeAny>;

/** sdd_origin_diff's text: where the clone came from, the source read or why not, each non-empty list and the review list. */
function originDiffText(report: OriginReport): string {
  const lines = [`Origin of this clone: ${report.clonedFrom.project} at ${report.clonedFrom.stateId} (cloned ${report.clonedFrom.at}).`];
  lines.push(report.sourceUnreached === null
    ? `Source read: ${report.source}${report.sourceProject !== null ? ` (its project is "${report.sourceProject}" now, renamed since the clone)` : ''}.`
    : `Source not read: ${report.sourceUnreached}. Only what moved in the clone is listed.`);
  const lists: [keyof Omit<OriginReport['diff'], 'unchanged'>, string][] = [
    ['divergedHere', 'Diverged here'], ['movedAtSource', 'Moved at the source'], ['removedAtSource', 'Removed at the source'],
    ['both', 'Moved on both sides (reconcile by hand)'], ['addedHere', 'Added here'], ['removedHere', 'Removed here'],
    ['addedAtSource', 'Added at the source'], ['droppedByDepth', 'Dropped by the depth'],
  ];
  for (const [list, heading] of lists) {
    const entries = report.diff[list];
    if (entries.length === 0) continue;
    lines.push(`${heading} (${entries.length}):`);
    for (const entry of entries) {
      lines.push(`- ${entry.kind} ${entry.id} (${entry.key})`);
      for (const c of report.fields?.[entry.key] ?? []) lines.push(`  ${c.path}: ${c.change}${c.before !== undefined ? ` ${c.before}` : ''}${c.after !== undefined ? ` -> ${c.after}` : ''}`);
    }
  }
  lines.push(`${report.sourceUnreached === null ? 'Unchanged' : 'Unchanged in the clone'}: ${report.diff.unchanged}.`);
  const toReview = Object.entries(report.toReview);
  if (toReview.length > 0) lines.push(`Implementations listed for review (${toReview.length}): ${toReview.map(([id, libs]) => `${id} (${libs.join(', ')})`).join('; ')}.`);
  return lines.join('\n');
}

const specChangeReportOutput = {
  kind: z.enum(SPEC_KINDS).describe('The spec kind written.'),
  id: z.string().describe('The stored spec\'s id.'),
  written: z.boolean().describe('False when the merged spec equals what is stored: nothing reached disk.'),
  dryRun: z.boolean().describe(
    'True when the caller asked what the delta WOULD do. `written` is false for a dry run exactly as it is '
    + 'for a delta that changed nothing, and only this field tells the two apart.',
  ),
  changes: z.array(z.object(specChangeOutput)).describe(
    'Every change the write made; empty exactly when `written` is false.',
  ),
  ineffective: z.array(z.string()).describe(
    'Every path the delta named that the write did not act on, each with why. Read it: a nested typo the '
    + 'permissive delta cannot refuse shows up here and nowhere else.',
  ),
  notices: z.array(z.string()).describe('Store placement notices, the gate\'s notice-severity findings, step references a renumbering left pointing at a moved or removed step (a reference to check; the text is never rewritten) and delta notices.'),
  warnings: z.array(z.string()).describe('The gate\'s warning-severity findings, one per entry as `<CODE>: <message>`. Empty when the gate raised none.'),
  respellings: z.array(typeRespellingOutput).describe(
    'Each type position the write normalised (or, on a dry run, would): what the delta or the stored file wrote '
    + 'against the canonical spelling stored. Aliases are accepted and respelled, never refused — this is how the '
    + 'canonical form is taught. Empty when every position was already canonical.',
  ),
  summary: z.string().describe('One line for people.'),
  testsToRevisit: testsToRevisitOutput,
  strippedKeys: z.array(z.string()).optional().describe(
    "Keys the stored file carries that the level's schema does not know, each as `path: value`, which this write "
    + 'drops (or, on a dry run, would drop). Absent when there are none.',
  ),
  cascaded: z.array(z.string()).optional().describe(
    'Each implementation method entry removed with a contract method the delta removed, as `<implementation>.<method>` (on a dry run, would be).',
  ),
  published: z.array(exportUseOutput).optional().describe(
    'Every public name a consumer reaches a removed contract method through — or, with rerouted, a method whose wire endpoint moved. Absent when no such method is published.',
  ),
  breaks: z.array(breakingConsumerOutput).optional().describe(
    'The consumers in reach whose specs call a removed (or rerouted) method on a published name — the projects the change breaks.',
  ),
  rerouted: z.boolean().optional().describe(
    'True on sdd_set_endpoints when published names the methods whose route moved, not methods removed.',
  ),
  callersToReview: callersToReviewOutput,
  findings: abstractionFindingsOutput,
  findingsChecked: findingsCheckedOutput,
  ...messageOutput,
  ...staleServerOutput,
} satisfies Record<keyof SpecChangeReport | 'message' | keyof typeof staleServerOutput, z.ZodTypeAny>;

/**
 * sdd_get_status' Network line (mcp_orchestrator getStatus step 4): whether
 * this project declares a network, said in-band. A status answer that never
 * mentioned the declaration let a fresh session tell its user that a
 * declared, gated boundary did not exist. A read failure leaves it out.
 */
export function statusNetworkLine(): string {
  try {
    const network = loadProjectConfig()?.network;
    if (network) {
      const description = typeof network === 'object' && network.description ? ` ("${network.description}")` : '';
      return `Network: declared${description} — this project and every member below it form one isolated network boundary, and the network rules (GATEWAY_BYPASSED, ENTRY_UNPROVEN, ...) judge the design; sdd_get_network_flows lists who may reach what.\n`;
    }
    if (resolveChainingParent()) {
      return 'Network: none declared here — a network the enclosing family declares is judged at its root, and sdd_get_network_flows reads it from there.\n';
    }
    return 'Network: none declared — Portal entries are not narrowed by an isolated network (sdd_set_network declares one).\n';
  } catch {
    return '';
  }
}

/**
 * sdd_get_status' Externals section: one line per advisory finding — what
 * moved live, who uses it and the fix — or nothing when every external is
 * current.
 */
function externalsSection(advised: ValidationIssue[]): string {
  if (advised.length === 0) return '';
  const lines = advised.map((i) => `- [${i.code}] ${i.message}`);
  return `\nExternals (compared live, advisory — the pin still gates):\n${lines.join('\n')}\n`;
}

/** One line per stage of the ladder, its versions beneath it newest first: what sdd_stage_versions and the status Stages section print. */
function stageLines(holdings: StageHolding[]): string[] {
  const lines: string[] = [];
  for (const [index, stage] of holdings.entries()) {
    const branch = stage.branch !== undefined ? ` (branch ${stage.branch})` : '';
    if (index === 0) {
      lines.push(`- ${stage.stage}${branch}: where specs are locked`);
      continue;
    }
    const held = stage.holds !== undefined ? stage.versions.find((v) => v.version === stage.holds) : undefined;
    const holds = stage.holds !== undefined ? `holds ${stage.holds}${held ? ` (key ${releaseKeyId(held.key).slice(0, 12)})` : ''}` : 'holds nothing';
    lines.push(`- ${stage.stage}${branch}: ${holds}`);
    for (const version of stage.versions) {
      const when = version.at !== undefined ? ` ${version.at}` : '';
      const by = version.by !== undefined ? ` by ${version.by}` : '';
      lines.push(`    ${version.version}${version.version === stage.holds ? ' (held)' : ''} key ${releaseKeyId(version.key).slice(0, 12)}${when}${by}${version.passes ? '' : ` — FAILS: ${version.problems.join('; ')}`}`);
    }
    for (const problem of stage.problems) lines.push(`    ! ${problem}`);
  }
  return lines;
}

/**
 * sdd_get_status' Stages section (mcp_orchestrator getStatus step 8): each stage
 * of a declared ladder with its branch and the version it holds, read offline
 * (full false). Nothing for a project with only dev, or when the stages cannot be read.
 */
function stagesSection(): string {
  try {
    const holdings = stageVersions(false);
    if (holdings.length <= 1) return '';
    return `\nStages:\n${stageLines(holdings).join('\n')}\n`;
  } catch {
    return '';
  }
}

/**
 * sdd_get_status' Catalogue section (mcp_orchestrator getStatus step 7): the
 * bound project\'s catalogue of external systems — each entry's id, kind and
 * versions with the implementations reaching it, and each file that did not
 * read. Nothing when the catalogue is empty and reads clean.
 */
function catalogueSection(): string {
  try {
    const read = readCatalogue();
    if (read.entries.length === 0 && read.problems.length === 0) return '';
    const lines = read.entries.map((entry) => {
      const versions = entry.versions && entry.versions.length > 0
        ? ` (${entry.versions.map((v) => (v.status && v.status !== 'current' ? `${v.id} ${v.status}` : v.id)).join(', ')})`
        : '';
      // The receipt of an unchanged write names who reaches the entry; a dry run writes nothing.
      let reached: string[] = [];
      try {
        reached = setExternalSystem(entry, true).reachedBy;
      } catch {
        reached = [];
      }
      return `- ${entry.id} [${entry.kind}]${versions}${reached.length > 0 ? ` — reached by ${reached.join(', ')}` : ' — reached by nothing'}`;
    });
    for (const problem of read.problems) lines.push(`- [unreadable] ${problem.file}: ${problem.message}`);
    return `\nCatalogue (${read.folder}):\n${lines.join('\n')}\n`;
  } catch {
    return '';
  }
}

/**
 * sdd_get_status' Practices in force section (mcp_orchestrator getStatus steps
 * 11-13): the slot texts an agent of this session must follow that the skill text
 * it reads does not carry. When the project's skills reach a target through the
 * wairon plugin (whose skills are the templates with their defaults) every
 * resolved slot is listed; otherwise only the slots whose resolution differs from
 * the project-level one the installed skills carry. Nothing when there is none,
 * or when the packs cannot be loaded.
 */
function practicesSection(sessionEntries: readonly string[]): string {
  try {
    const config = loadProjectConfig();
    // The selection with the entries the project's family passes down.
    const selection = practiceSelection() ?? undefined;
    const practices = loadProjectExtensions().practices ?? [];
    // An inherited practice no pack here declares: the gate never sees the
    // family, so this section is where it shows.
    const declaredIds = new Set(practices.map((p) => p.id));
    const unavailable = [...new Set((selection?.family ?? []).map((entry: string) => (entry.startsWith('!') ? entry.slice(1) : entry)))].filter((id) => !declaredIds.has(id));
    const unavailableLines = unavailable.map((id) => `- practice "${id}" comes from the family, but no pack this project loads declares it: it contributes nothing here`);
    const templates = shippedSkillTemplates();
    const withSession = fillSlots(selection, { session: sessionEntries }, practices);
    const viaPlugin = !!config && pluginTargetTypes(config).length > 0;
    const listed = practices.length === 0 ? [] : viaPlugin
      ? slotsFilled(templates, withSession)
      : slotsDiffering(templates, withSession, fillSlots(selection, {}, practices));
    if (listed.length === 0 && unavailableLines.length === 0) return '';
    const lines = listed.map((s) => `- slot "${s.slot}" of ${s.skill} (${s.replaces ? 'replaces what the skill holds there' : 'adds to what the skill holds there'}):\n${s.text.split('\n').map((l) => `  ${l}`).join('\n')}`);
    return `\nPractices in force (slot texts your skills do not carry; follow them):\n${[...lines, ...unavailableLines].join('\n')}\n`;
  } catch {
    return '';
  }
}

/**
 * sdd_get_status' Review section (mcp_orchestrator getStatus steps 8-10): the
 * project id and the identity under review, the approval settings, the baseline
 * with the specs changed since it (the reviewer's work list), the agent review
 * with its session, and what the lock still needs. Nothing when it cannot be read.
 */
/** The report sdd_review takes (the hosted data plane reads the same shape). */
const reviewReportSchema = z.object({
  // Strict, with the refusal a ruling earns: a reviewer never sends one (REVIEW_RULING_SENT).
  findings: z.array(z.strictObject({
    ref: z.string().min(1).describe('Where the wrong claim is: a spec reference (`<subsystem>/<component>`, `<implementation>.<method> step <n>`) or, for code, a file and line'),
    spec: z.string().min(1).optional().describe('The id of the one spec the finding is about, whenever it is about one spec'),
    text: z.string().min(1).describe('What is wrong and why it matters, in one sentence'),
    severity: z.enum(['note', 'warning', 'error', 'critical']).describe('critical: the design would ship broken or unsafe (data loss, a security hole, a contract that cannot be met); error: a contradiction between specs, a broken contract or a doctrine rule broken; warning: a gap, an ambiguity or an unstated decision an implementer would have to guess; note: wording, naming or style'),
    security: z.boolean().optional().describe('true when the finding concerns authentication, authorization, secrets, injection or data exposure, whatever its severity'),
    origin: z.enum(['new', 'recurrence']).describe('new, or a recurrence of a claim an earlier round fixed'),
    id: z.string().min(1).optional().describe('The series id (`R<round>.<n>`) of the ledger finding this one continues: an open one still standing, or a settled one found false again (then origin recurrence); each id once, and none on a new finding'),
  }, {
    error: (issue) => (issue.code === 'unrecognized_keys' && (issue.keys as string[]).includes('ruling')
      ? 'REVIEW_RULING_SENT: a reviewer never sends a ruling: only the human rules (`wairon review ignore`, or the review page), and the server keeps the ruling of a finding repeated unchanged. Send the findings without the ruling field.'
      : undefined),
  })).describe('The known-false list; stored sorted, security first, then by severity'),
  checked: z.array(z.object({
    ref: z.string().min(1).describe('The claim\'s spec reference, or a file and line'),
    claim: z.string().min(1).describe('The claim checked and found true'),
    evidence: z.string().min(1).describe('What it was checked against: a file and line, or a search and its result; never a spec sentence or a comment'),
  })).describe('The known-true list'),
  unchecked: z.array(z.object({
    ref: z.string().min(1).describe('The claim\'s spec reference, or a file and line'),
    claim: z.string().min(1).describe('A claim of the changed specs nobody verified'),
    reason: z.string().min(1).optional().describe('Why it was not checked'),
  })).describe('The known-unchecked list'),
  codeExamined: z.array(z.string().min(1)).optional().describe('After implementation: the component ids whose code you read'),
  codeNotExamined: z.array(z.string().min(1)).optional().describe('After implementation: the component ids the change touches whose code you did not read'),
});

/** The latest agent review's report: whole, or, in the summary, each finding that blocks (none with agent review off: no gate) and how much else it holds. */
function reportLines(report: ReviewReport | undefined, whole: boolean, gate: FindingSeverity | null, missing: readonly string[]): string[] {
  if (!report) return [];
  const lines: string[] = [];
  const indent = '  ';
  if (!whole) {
    const blocking = report.findings.map((f, i) => ({ f, i })).filter(({ f }) => gate !== null && findingBlocks(f, gate));
    // Each once: what the lock still needs, below, names the blocking findings of the design as it stands.
    const named = blocking.every(({ f }) => missing.some((m) => m.includes(f.text)));
    if (blocking.length > 0 && named) lines.push(`${indent}Blocking: ${blocking.length}, named below in what the lock still needs.`);
    else if (blocking.length > 0) lines.push(`${indent}Blocking (${blocking.length}):`, ...blocking.map(({ f, i }) => `${indent}- ${findingLine(f, i)}`));
    lines.push(`${indent}Its report holds ${report.findings.length - blocking.length}${blocking.length > 0 ? ' more' : ''} finding(s) that do not block, ${report.checked.length} claim(s) checked and ${report.unchecked.length} unchecked: sdd_get_status with \`detail: review\` lists them.`);
    return lines;
  }
  lines.push(`${indent}Findings (${report.findings.length}; a finding repeated unchanged keeps the human's ruling, and a reviewer never sends one):`);
  report.findings.forEach((f, i) => lines.push(`${indent}- ${findingLine(f, i)}`));
  lines.push(`${indent}Checked (${report.checked.length}):`);
  for (const c of report.checked) lines.push(`${indent}- ${c.ref}: ${c.claim} (evidence: ${c.evidence})`);
  lines.push(`${indent}Unchecked (${report.unchecked.length}):`);
  for (const u of report.unchecked) lines.push(`${indent}- ${u.ref}: ${u.claim}${u.reason ? ` (${u.reason})` : ''}`);
  if (report.codeExamined?.length) lines.push(`${indent}Code examined: ${report.codeExamined.join(', ')}`);
  if (report.codeNotExamined?.length) lines.push(`${indent}Code not examined: ${report.codeNotExamined.join(', ')}`);
  return lines;
}

/**
 * getStatus step 11: the review series with agent review on: the round owed and what it reads, the specs
 * changed since the latest round, its rounds against the cap, why it stopped, and its ledger by id.
 */
function seriesLines(series: SeriesState | undefined, whole: boolean, blocking: ReadonlySet<string> = new Set()): string[] {
  if (!series) return [];
  const lines = [`- Review series (since the last lock): ${series.rounds} of ${series.cap} round(s)`];
  if (series.stopped !== undefined) {
    lines.push(`  Stopped converging: ${series.stopped}. Start no other reviewer: bring the ledger to the human, who decides how to go on.`);
  } else if (series.next !== undefined) {
    lines.push(`  Round owed: ${roundReads(series.next)}.`);
  }
  if (series.changedSinceRound.length > 0) lines.push(`  Changed since the latest round: ${series.changedSinceRound.join(', ')}`);
  const open = series.ledger.filter((entry) => entry.status === 'open');
  const unnamed = open.filter((entry) => !blocking.has(entry.id));
  if (!whole && series.ledger.length > 0) {
    lines.push(`  Ledger: ${open.length} open of ${series.ledger.length} (\`detail: review\` lists every one)${unnamed.length > 0 ? `; open and not blocking:` : ''}`, ...unnamed.map((entry) => `  ${ledgerLine(entry)}`));
  } else if (series.ledger.length > 0) {
    lines.push(`  Ledger (${series.ledger.length}; continue an open finding by its id, send a claim found false again with the id it had as a recurrence, never report a settled one anew):`);
    for (const entry of series.ledger) lines.push(`  ${ledgerLine(entry)}`);
  }
  return lines;
}

/** The Review section of the status: `summary` in short, `review` with the report and the ledger whole, `full` with each changed spec's fields too (very many on a large change). */
export function reviewSection(detail: StatusDetail = 'full', settings?: ApprovalSettings, unread?: string): string {
  if (unread !== undefined) return `\nReview: not shown, since the approval settings this instance holds for the project could not be read (${unread}).\n`;
  const withFields = detail === 'full';
  const whole = detail !== 'summary';
  try {
    const config = loadProjectConfig();
    const id = config ? effectiveProjectId(config) : null;
    const stateId = currentApprovalId();
    const readiness = lockReadiness(stateId, undefined, undefined, settings);
    const since = changedSinceReview();
    const s = readiness.settings;
    const lines = [
      'Review (what a reviewer reads; the sdd-review skill is the review itself):',
      `- Project: ${id ?? 'unnamed'}`,
      `- Under review: ${stateId}`,
      `- Approval settings: approver ${s.approver} (from ${s.approverFrom}${s.approverRoot ? ` at ${s.approverRoot}` : ''}), agent review ${s.agentReview ? 'on' : 'off'} (from ${s.agentReviewFrom}${s.agentReviewRoot ? ` at ${s.agentReviewRoot}` : ''}), review gate ${s.reviewGate} (from ${s.reviewGateFrom}${s.reviewGateRoot ? ` at ${s.reviewGateRoot}` : ''}), review round cap ${s.reviewRounds} (from ${s.reviewRoundsFrom}${s.reviewRoundsRoot ? ` at ${s.reviewRoundsRoot}` : ''})${s.notify === undefined ? '' : `, desktop notification ${s.notify ? 'on' : 'off'} (from ${s.notifyFrom ?? 'default'}${s.notifyRoot ? ` at ${s.notifyRoot}` : ''})`}`,
    ];
    if (since.baseline && since.diff) {
      const { added, changed, removed } = since.diff;
      lines.push(`- Baseline: the ${since.baseline} of ${since.since}; changed since: ${added.length} added, ${changed.length} changed, ${removed.length} removed`);
      if (added.length > 0) lines.push(`  added: ${added.join(', ')}`);
      if (changed.length > 0 && !withFields) lines.push(`  changed: ${changed.join(', ')}`);
      if (changed.length > 0 && withFields) {
        lines.push('  changed:');
        for (const spec of changed) {
          lines.push(`  - ${spec}`, ...fieldLines(since, spec));
        }
      }
      if (removed.length > 0) lines.push(`  removed: ${removed.join(', ')}`);
      lines.push('  Read each with sdd_get_spec.');
    } else {
      lines.push('- Baseline: none (no human approval and no lock yet): the whole design is new to a reviewer.');
    }
    // getStatus step 11: a count beside the work list, never a finding.
    const allows = allowCensus();
    if (allows.withEvidence + allows.withoutEvidence > 0) {
      lines.push(`- Allows: ${allows.withEvidence} with evidence, ${allows.withoutEvidence} without (an allow counts as checked only while its evidence holds; one without evidence is not a failure)`);
    }
    const review = readiness.lastAgentReview;
    if (review) {
      const moved = readiness.agentReview ? '' : ` (of an earlier design: the design moved after it, at ${review.at})`;
      const round = review.round !== undefined ? `, round ${review.round}${review.kind ? ` (${review.kind})` : ''}` : '';
      lines.push(`- Agent review: ${review.verdict} (derived against the review gate ${s.reviewGate}) by ${review.reviewer.id}, session ${review.session ?? 'unknown'}${round}${moved}`);
      // What the lock still needs is printed below only while the design is not locked.
      lines.push(...reportLines(review.report, whole, s.agentReview ? s.reviewGate : null, readiness.locked ? [] : readiness.missing));
    } else {
      lines.push(`- Agent review: none for this design${s.agentReview ? '' : ' (not asked for)'}`);
    }
    const blocking = (readiness.lastAgentReview?.report?.findings ?? []).filter((f) => findingBlocks(f, s.reviewGate)).flatMap((f) => (f.id ? [f.id] : []));
    lines.push(...seriesLines(readiness.series, whole, new Set(blocking)));
    if (readiness.locked) {
      lines.push(`- Locked: this design is locked, ${readiness.locked}; no review or approval is owed for it.`);
    } else {
      lines.push(readiness.ready ? '- The lock needs nothing more: sdd_lock may run.' : `- The lock still needs: ${readiness.missing.join(' ')}`);
    }
    return `\n${lines.join('\n')}\n`;
  } catch {
    return '';
  }
}

/** One finding, field for field as the validator raises it. */
const validationIssueOutput = {
  severity: z.enum(['error', 'warning', 'notice']).describe('The finding\'s severity after project overrides.'),
  code: z.string().describe('The rule code, UPPER_SNAKE — the stable handle to filter and suppress by.'),
  message: z.string().describe('What is wrong, named.'),
  agentId: z.string().optional().describe('The agent the finding concerns, when it concerns one.'),
  specId: z.string().optional().describe('The spec the finding concerns, when it concerns one.'),
  at: z.string().optional().describe('The site inside the spec the finding reports, when its rule names one (a contract method, an import edge): the value a lint.allow `at` must name to cover it.'),
  draftContext: z.boolean().optional().describe(
    'True when the finding was raised against a draft/design spec — what the --ci gate waives.',
  ),
  resolution: z.object({
    outcome: z.enum(['resolved', 'missing', 'ambiguous', 'unavailable', 'forbidden']).describe('How the owner\'s gate resolved the reference, decided before the severity.'),
    owner: z.string().describe('The referring project\'s id: the one project whose gate judges the reference.'),
    callSite: z.string().describe('Where the reference is written: the referring spec and the position in it.'),
    canonicalTarget: z.string().optional().describe('The target in producer-id form, `<producer id>::<public name>`.'),
    inputDigest: z.string().optional().describe('The digest of the input the reference was judged against (a pin, or a member\'s live table).'),
    reason: z.string().describe('One sentence saying why the outcome is what it is.'),
    importedVia: z.string().optional().describe('For a bare name resolved through a `use` import: the alias that supplied it.'),
  }).optional().describe(
    'On a finding about a cross-project reference: how the owner\'s gate resolved it, decided before the severity.',
  ),
  project: z.string().optional().describe(
    'In a family run: the key of the project whose gate the finding belongs to (\'\' for the family root).',
  ),
  advisory: z.boolean().optional().describe(
    'True on a finding reported beside the gate rather than by it — the live comparison of an external with its '
    + 'producer (EXTERNAL_LIVE_INCOMPATIBLE, EXTERNAL_DRIFTED, EXTERNAL_LIVE_UNCOMPARED, EXTERNAL_STAGE_UNKNOWN). Counted with its severity, '
    + 'but never part of `valid` or `--ci`: the pin is the reproducible gate.',
  ),
} satisfies Record<Exclude<keyof ValidationIssue, 'target' | 'unparsed'>, z.ZodTypeAny>; // target and unparsed are internal to the fold (foldUnparsedReferences), never in an answer

/** sdd_add_member's structured answer: what creating the member wrote about packs. */
const memberCreationOutput = {
  configCreated: z.boolean().describe("Whether this call created the member's configuration; only then were the declaring project's required packs scaffolded."),
  adopted: z.array(z.object({
    name: z.string(),
    version: z.string().optional(),
    integrity: z.string().optional(),
    source: z.string().optional(),
    bundle: z.boolean().optional(),
  })).describe("The selections written into the new member's extensions.packs, each pinned to the highest installed version its requirement admits."),
  unadopted: z.array(z.object({
    pack: z.string(),
    version: z.string(),
    profile: z.string().optional(),
  })).describe('Requirements no installed version satisfies: nothing was written for them, and the next family run reports each as POLICY_NOT_ADOPTED.'),
  projectType: z.string().optional().describe("The profile written as the new member's projectType, when exactly one adopted requirement names one."),
  as: z.string().describe('part | project: what was created (a part by default).'),
  storage: z.string().describe('contained | path | git: where its files live.'),
  commit: z.string().optional().describe('git: the commit the member was pinned at.'),
  ...messageOutput,
  ...staleServerOutput,
};

/** What a member creation applied, as one sentence (empty when its configuration already existed or nothing is required). */
function describeMemberPacks(creation: MemberCreation): string {
  if (!creation.configCreated) return '';
  const parts: string[] = [];
  if (creation.adopted.length > 0) {
    parts.push(` Applied the required pack(s) ${creation.adopted.map((s) => `${s.name}@${s.version}`).join(', ')} to its new configuration (an unattended write: no impact report was shown).`);
  }
  if (creation.projectType) parts.push(` Set its projectType to "${creation.projectType}".`);
  if (creation.unadopted.length > 0) {
    parts.push(` No installed version satisfies ${creation.unadopted.map((r) => `"${r.pack}" ${r.version}`).join(', ')}: nothing was written for ${creation.unadopted.length === 1 ? 'it' : 'them'}, and the family run reports POLICY_NOT_ADOPTED until the member selects ${creation.unadopted.length === 1 ? 'it' : 'them'} (\`wairon pack install <source>\`, then \`wairon pack use <name>@<version> --pin\` at the member's root).`);
  }
  return parts.join('');
}

/** One doctrine change, as sdd_pack_impact states it. */
const doctrineChangeOutput = z.object({
  axis: z.enum(['rule', 'concept']),
  change: z.string().describe('loosened | raised | off | added | depth | inert | redefined | removed | discouraged | licensed | gated — stated, never judged.'),
  subject: z.string(),
  profile: z.string().optional(),
  from: z.string().optional(),
  to: z.string().optional(),
  reason: z.string().optional(),
});

/** One run's totals in a pack impact. */
const impactTotalsOutput = z.object({
  key: z.string(),
  id: z.string().optional(),
  directory: z.string(),
  valid: z.boolean(),
  errors: z.number(),
  warnings: z.number(),
  notices: z.number(),
});

/** sdd_pack_impact's structured answer: the PackImpact itself. */
const packImpactOutput = {
  pack: z.string().describe('The pack measured.'),
  version: z.string().optional().describe('The version the candidate resolves to; absent for an unversioned pack.'),
  replaces: z.string().optional().describe('The version applied now under the same name, when the selection would replace it.'),
  direction: z.enum(['apply', 'remove']).describe('remove when the pack is already applied exactly as asked: the findings then read as what the pack accounts for now.'),
  doctrine: z.array(doctrineChangeOutput).describe("The pack's changes against wairon's defaults. Nothing in it is a finding."),
  previousDoctrine: z.array(doctrineChangeOutput).optional().describe("On an update: the replaced version's changes against the same defaults."),
  governing: z.array(z.string()).describe("The pack's profiles that would govern something in this project."),
  findings: z.object({
    introduced: z.array(z.object(validationIssueOutput)),
    resolved: z.array(z.object(validationIssueOutput)),
    regraded: z.array(z.object({ finding: z.object(validationIssueOutput), from: z.string() })),
  }).describe("The owner's-gate findings that differ between the current and the candidate configuration."),
  before: impactTotalsOutput.describe("The current configuration's totals."),
  after: impactTotalsOutput.describe("The candidate configuration's totals."),
  ...staleServerOutput,
};

/** A pack impact as text: the doctrine changes by profile, the governing profiles, the finding changes. */
function renderPackImpact(impact: PackImpact): string {
  const lines: string[] = [];
  const removal = impact.direction === 'remove';
  lines.push(`Pack impact: ${impact.pack}${impact.version ? ` v${impact.version}` : ''}${impact.replaces ? ` (replaces v${impact.replaces})` : ''} — ${removal ? 'already applied exactly as asked; measured as removed, so the findings are what the pack accounts for now' : 'measured as applied'}. Nothing was written.`);
  lines.push('', "Doctrine against wairon's defaults (stated, never judged):");
  if (impact.doctrine.length === 0) lines.push('  (no changes)');
  for (const c of impact.doctrine) {
    const range = c.from !== undefined || c.to !== undefined ? ` (${c.from ?? '-'} -> ${c.to ?? '-'})` : '';
    lines.push(`  ${c.profile ? `[${c.profile}] ` : ''}${c.axis} ${c.change}: ${c.subject}${range}${c.reason ? ` — ${c.reason}` : ''}`);
  }
  lines.push('', `Governing here: ${impact.governing.length > 0 ? impact.governing.join(', ') : 'none of its profiles'}`);
  const f = impact.findings;
  lines.push('', `Findings: ${f.introduced.length} introduced, ${f.resolved.length} resolved, ${f.regraded.length} regraded.`);
  for (const i of f.introduced) lines.push(`  + [${i.severity}] ${i.code}${i.specId ? ` (${i.specId})` : ''}: ${i.message}`);
  for (const i of f.resolved) lines.push(`  - [${i.severity}] ${i.code}${i.specId ? ` (${i.specId})` : ''}: ${i.message}`);
  for (const r of f.regraded) lines.push(`  ~ [${r.from} -> ${r.finding.severity}] ${r.finding.code}${r.finding.specId ? ` (${r.finding.specId})` : ''}`);
  const totals = (v: PackImpact['before']): string => `${v.errors} error(s), ${v.warnings} warning(s), ${v.notices} notice(s)`;
  lines.push('', `Before: ${totals(impact.before)}. After: ${totals(impact.after)}.`);
  return lines.join(String.fromCharCode(10));
}


/**
 * The pending-transaction banner: one line per unfinished family migration
 * under the bound root, or none. A banner that cannot be read is no banner —
 * the tool's own answer is what the caller asked for.
 */
function pendingBanner(): string[] {
  try {
    return pendingMigrations();
  } catch {
    return [];
  }
}

const lookupPlaceOutput = z.object({
  project: z.string(), member: z.string().optional(), subsystem: z.string().optional(),
  component: z.string().optional(), container: z.string().optional(),
});
const lookupMatchOutput = z.object({
  id: z.string().describe('The exact id: pass it to sdd_find_references or sdd_get_spec.'),
  kind: z.string(), name: z.string(), place: lookupPlaceOutput,
  evidence: z.enum(['id', 'declared', 'resolved', 'syntactic', 'text', 'unresolved']),
  matchedOn: z.string(),
  approval: z.enum(['approved', 'changed', 'added', 'unlocked', 'not-applicable']),
  sourcePath: z.string().optional(), planned: z.boolean(),
  briefId: z.string().optional().describe('The component whose sdd_get_agent_brief covers this element.'),
});
const lookupSnapshotOutput = z.object({
  codeFingerprint: z.string(), codeGrade: z.enum(['exact', 'pattern', 'generic', 'none']), builtAt: z.string(),
  searched: z.array(z.string()), notSearched: z.array(z.string()),
});

/** sdd_search_specs' structured answer: the text an agent reads and the whole typed result. */
const searchSpecsOutput = {
  report: z.string().describe('The text answer: one line per match, how many more, and what was searched and what was not.'),
  result: z.object({
    matches: z.array(lookupMatchOutput), total: z.number().describe('Every match found before the limit cut the list.'),
    snapshot: lookupSnapshotOutput,
  }),
  ...staleServerOutput,
};

/** sdd_find_references' structured answer: the text an agent reads and the whole typed result, every group whole. */
const findReferencesOutput = {
  report: z.string().describe('The text answer: the target, then each group cut to its strongest few (expand names the rest).'),
  result: z.object({
    target: lookupMatchOutput.nullable(),
    candidates: z.array(lookupMatchOutput),
    references: z.array(z.object({
      kind: z.string(), evidence: z.enum(['id', 'declared', 'resolved', 'syntactic', 'text', 'unresolved']),
      agreement: z.enum(['confirmed', 'declared-only', 'observed-only', 'unjudged']),
      fromSpec: z.string().optional(), fromMember: z.string().optional(), file: z.string().optional(), line: z.number().optional(),
      place: lookupPlaceOutput, inTest: z.boolean(), linked: z.boolean(),
      through: z.string().optional().describe('For a reference found on the same-named method of an abstraction below the target: that abstraction\'s component id. Absent for a direct reference.'),
    })),
    waivers: z.array(z.object({ kind: z.enum(['unclaimed', 'carried', 'lint-allow']), subject: z.string(), reason: z.string() })),
    impact: z.enum(['none', 'component', 'subsystem', 'project', 'family', 'public']),
    snapshot: lookupSnapshotOutput,
  }),
  ...staleServerOutput,
};

const getStatusOutput = {
  validatorVersion: z.string().describe('The wairon release of the running server process (StatusReport.validatorVersion), so a reading can be dated and a stale server told from a current one.'),
  detail: z.enum(['summary', 'review', 'full']).optional().describe('Which cut this answer is: summary (the default), review or full'),
  report: z.string().describe('The status answer of the detail asked for, exactly the text block: for full the tree with its completeness, the approval verdict, any banner and the Externals section; for summary the verdict, the counts and any finding the report itself carries (status does not validate: sdd_validate_tree lists the findings). A client that reads only the structured content would otherwise see nothing but the release.'),
  olderServer: olderServerOutput,
  ...staleServerOutput,
};

const validateTreeOutput = {
  validatorVersion: z.string().describe('The wairon release of the running server process (ValidationResult.validatorVersion), so a verdict pasted into a thread can be dated.'),
  valid: z.boolean().describe('False when the tree holds at least one error; warnings and notices never make it false, and neither does an advisory finding of any severity.'),
  totals: z.object({ errors: z.number(), warnings: z.number(), notices: z.number() }).describe("The WHOLE run's finding counts by severity, whatever the page shows."),
  byCode: z.array(z.object({ code: z.string(), severity: z.enum(['error', 'warning', 'notice']), count: z.number() })).describe('One entry per code and severity in the WHOLE run with its count, most frequent first: the shape of the run without reading a finding.'),
  page: z.object({
    matched: z.number().describe('How many findings matched the filters'),
    offset: z.number().describe("Position of this page's first finding among them"),
    returned: z.number().describe('How many this page holds'),
    nextCursor: z.string().optional().describe('Pass as `cursor` for the next page; absent on the last page and under all'),
  }).describe('Where this page sits among the matching findings.'),
  errors: z.array(z.object(validationIssueOutput)).describe("The page's findings of severity error (an advisory one is marked `advisory: true` and never makes the tree invalid)."),
  warnings: z.array(z.object(validationIssueOutput)).describe("The page's findings of severity warning."),
  notices: z.array(z.object(validationIssueOutput)).describe(
    'The page\'s findings of severity notice: reported, never a failure — they never make the tree invalid and '
    + 'never fail `wairon validate --ci`.',
  ),
  hint: z.string().optional().describe(
    "The owner's gate: present when the project declares externals — they were judged against their pins alone, "
    + 'and `validate` without `--no-recursive` composes them against their live producers. A family run: present when '
    + "externals were left out because their producers lie outside the run's reach, naming what widens it. At a member's own root it also "
    + 'says that the member\'s network proofs are judged at the family root, as `wairon validate` prints it.',
  ),
  projects: z.array(z.object({
    key: z.string().describe("The project's key in the family root's scan ('' for the root itself)."),
    id: z.string().optional().describe("The project's effective id."),
    directory: z.string().describe("The project's root directory."),
    valid: z.boolean().describe('Whether its own gate found no error.'),
    errors: z.number().describe("Its own gate's error count."),
    warnings: z.number().describe("Its own gate's warning count."),
    notices: z.number().describe("Its own gate's notice count."),
    codeReading: z.string().optional().describe('How its own gate read its code: exact where most files were read so, naming the weaker ones, else the weakest grade any file was read at, or that no source file the design names exists yet. Never a finding.'),
    codeCompact: z.string().optional().describe('The same reading in a few words, per language.'),
  })).optional().describe(
    "A family run only: one line per selected project (the root first) with its own gate's totals. Absent on the owner's gate.",
  ),
  olderServer: olderServerOutput,
  ...staleServerOutput,
};

const getSpecOutput = {
  kind: z.enum(SPEC_KINDS).describe('The kind of spec read.'),
  id: z.string().describe('The id it was read by.'),
  spec: z.record(z.string(), z.unknown()).describe(
    'The stored spec, exactly as the text block renders it — minus the two derived markers below, which '
    + 'the text folds in and this answer keeps separate so nothing derived can be mistaken for stored.',
  ),
  partialResult: z.object({
    shown: z.array(z.string()).describe('The method names this answer carries.'),
    omitted: z.number().describe('How many of the spec\'s methods are NOT in it.'),
    warning: z.string().describe('Why it must never be re-authored from.'),
  }).optional().describe(
    'Present only when `methods` filtered the read. A filtered spec is a partial one: sdd_define_interface '
    + 'and sdd_write_narrative REPLACE the method list, so re-authoring from it would delete every method '
    + 'left out.',
  ),
  pinnedSnapshot: z.object({
    alias: z.string().describe('The external\'s alias the read went through.'),
    project: z.string().describe('The producer project the alias names.'),
    file: z.string().describe('The pinned snapshot file the entry was read from, project-relative.'),
    stateId: z.string().optional().describe('The producer\'s StateId the pin was taken at, when recorded.'),
    readOnly: z.literal(true).describe('Always true: a pinned entry is the pin\'s record, written from the producer\'s own root.'),
    note: z.string().describe('One sentence saying where the entry comes from and where it is written.'),
  }).optional().describe(
    'Present only when the id named an EXTERNAL through its alias (`alias::name`): `spec` is then the entry the '
    + 'pinned snapshot records — read-only, never a spec of this tree, never written back.',
  ),
  memberProject: z.object({
    alias: z.string().describe('The member\'s alias the read went through.'),
    project: z.string().describe('The member project the alias names.'),
    root: z.string().describe('The member\'s root, relative to the bound project.'),
    readOnly: z.literal(true).describe('Always true: a member project\'s L0 is written from its own root.'),
    note: z.string().describe('One sentence saying whose L0 this is and where it is written.'),
  }).optional().describe(
    'Present only when a system read named a MEMBER project through its alias (`alias::system`, `alias::<its L0 name>`): '
    + '`spec` is then that member\'s own L0 as stored at its root, its export table included — never this project\'s.',
  ),
  variantGuidance: z.object({
    variant: z.string().describe('The variant id the component declares.'),
    base: z.string().describe('The core stereotype it specializes.'),
    guidance: z.string().describe('How to implement a component of this variant.'),
    siblings: z.array(z.string()).describe('Other components of the same variant, to implement alike.'),
    target: z.string().optional().describe('The target language the variant scopes itself to, if any.'),
    profile: z.string().optional().describe('The architectural profile it scopes itself to, if any.'),
  }).optional().describe(
    'Derived, read-only guidance for a variant-tagged component — resolved from the variant registry, not '
    + 'part of the spec. Never write it back.',
  ),
  resolvedSignatures: z.array(z.object({
    method: z.string().describe('The contract method that takes its signature from a source.'),
    signatureFrom: z.string().describe('The source it names, as the spec holds it.'),
    signature: z.string().describe('The text it shows, derived from the resolved params and returns.'),
    params: z.array(z.record(z.string(), z.unknown())).optional().describe('The params the source supplies; absent when it supplies none (unresolved, ambiguous or chained).'),
    returns: z.string().describe('The returns the source supplies (`unknown` when it supplies none).'),
    effect: z.string().optional().describe('The effect in force: the one the method states, else the source\'s; absent when neither has one. The spec shows an effect only when the method states it.'),
  })).optional().describe(
    'Derived, read-only: for a contract whose methods take their signature from a source, each such method\'s '
    + 'RESOLVED params, returns and text. The spec carries those methods in stored form (the signatureFrom alone) '
    + 'so it can be re-authored from as it is; never write these back beside the source.',
  ),
  ...staleServerOutput,
};

/** One sourced method's resolved signature, as sdd_get_spec answers it beside the stored spec. */
interface ResolvedSignatureMarker {
  method: string;
  signatureFrom: string;
  signature: string;
  params?: unknown[];
  returns: string;
  effect?: string;
}

/**
 * A loaded contract in its STORED form, and the resolved signatures of its
 * sourced methods beside it (mcp_orchestrator.getSpec): the loader resolves a
 * source's params into the method, and an answer carrying them would be
 * re-authored with the source AND its params — which the seam refuses.
 */
function storedContractAnswer(loaded: InterfaceSpec): { spec: InterfaceSpec; resolvedSignatures: ResolvedSignatureMarker[] } {
  const resolvedSignatures = loaded.methods
    .filter((m) => m.signatureFrom !== undefined)
    .map((m) => ({
      method: m.name,
      signatureFrom: m.signatureFrom!,
      signature: m.signature,
      ...(m.params ? { params: m.params } : {}),
      returns: m.returns,
      ...(m.effect !== undefined ? { effect: m.effect } : {}),
    }));
  return { spec: { ...loaded, methods: loaded.methods.map((m) => storedMethodSignature(m)) } as InterfaceSpec, resolvedSignatures };
}

// Spec WRITES go through core/authoring.ts, never straight to the store: the
// candidate gate (and anything else that decides what may be written) lives
// there so the CLI, this stdio server, the hosted MCP dispatch, and the hosted
// web interface all share one behaviour. This module is a transport.

// TypeScript hits TS2589 ("type instantiation excessively deep") on McpServer.registerTool
// when inputSchema contains ZodOptional / ZodDefault / ZodString.describe() wrappers,
// because the SDK's generic chain recurses beyond TS's limit. This helper breaks the
// inference chain while preserving typed callback args via the explicit <Args> param.
// ---------------------------------------------------------------------------
// Build freshness — the stale-server guard.
//
// A long-running MCP server keeps the Zod schemas it was started with; after a
// rebuild, writes through the OLD process silently STRIP any field a newer
// schema added (this destroyed data three times). The server stamps the build
// it stands for and, once that file changes on disk, compares SCHEMA
// FINGERPRINTS: the running process's own against the one the build on disk
// computes for itself. A rebuild that left every schema a write passes through
// alone only earns a warning — refusing it would block an agent that rebuilds
// and then authors specs, and only the human can reconnect. A rebuild that
// changed one refuses every spec write, because that is the rebuild that loses
// data.
// ---------------------------------------------------------------------------

/** Whether the build on disk is still the one this server runs, and whether its schemas moved. */
export type BuildFreshnessState = 'fresh' | 'build-changed' | 'schema-changed' | 'unreadable';

/** Whether this server still runs the build on disk, and whether a spec write through it may proceed. */
export interface BuildFreshness {
  state: BuildFreshnessState;
  writesRefused: boolean;
  reason: string;
}

/** Bumped when what the fingerprint reads changes, so that change reads as a schema change too. */
const FINGERPRINT_VERSION = 2;

/** The definition of a zod schema or check, or undefined for anything else. */
function zodDef(value: unknown): Record<string, unknown> | undefined {
  return (value as { _zod?: { def?: Record<string, unknown> } } | null)?._zod?.def;
}

/**
 * A zod schema read STRUCTURALLY: what it accepts and what it keeps, never its
 * prose. Object keys and their strictness, element types, unions, enums,
 * literals, defaults and checks all count; a description does not (zod keeps
 * it in its registry, outside the definition), so a reworded field is no reason
 * to refuse a write while a retyped one is. Refinement and transform bodies are
 * code, not structure: only their presence is read.
 */
function schemaShape(schema: unknown, seen: Map<unknown, number> = new Map()): unknown {
  const def = zodDef(schema);
  if (!def) return null;
  const known = seen.get(schema);
  if (known !== undefined) return { ref: known };
  seen.set(schema, seen.size);
  // A lazy schema's getter is the one function whose result is structure.
  if (def.type === 'lazy') return { type: 'lazy', of: schemaShape((def.getter as () => unknown)(), seen) };
  // Every other definition is plain data whose nested schemas are read the same way:
  // an object's shape and catchall, an array's element, a union's options, a check.
  const plain = (value: unknown): unknown => {
    if (zodDef(value)) return schemaShape(value, seen);
    if (typeof value === 'function') return 'fn';
    if (value instanceof RegExp) return String(value);
    if (typeof value === 'bigint') return `${value}n`;
    if (Array.isArray(value)) return value.map(plain);
    if (value && typeof value === 'object') {
      return Object.keys(value).sort().map((key) => [key, plain((value as Record<string, unknown>)[key])]);
    }
    return value === undefined ? null : value;
  };
  return plain(def);
}

let runningFingerprint: string | undefined;

/**
 * mcp_server.schemaFingerprint — a stable hash over everything a spec write
 * passes through: the six canonical spec schemas and the input schema of every
 * spec-write tool. The build on disk is asked for its own through this export,
 * in a child process (mcp_build_adapter.readBuildFingerprint).
 */
export function schemaFingerprint(): string {
  // Step 1: the schemas a process runs cannot change underneath it.
  if (runningFingerprint !== undefined) return runningFingerprint;
  // Step 2: the canonical spec schemas, read structurally.
  const specs = {
    system: schemaShape(SystemSpecSchema),
    subsystem: schemaShape(SubsystemSpecSchema),
    component: schemaShape(ComponentSpecSchema),
    interface: schemaShape(InterfaceSpecSchema),
    implementation: schemaShape(ImplementationSpecSchema),
    type: schemaShape(TypeSpecSchema),
  };
  // Step 3: a throwaway server, for the input schema every write tool registers.
  const registered = (createBareMcpServer() as unknown as { _registeredTools: Record<string, { inputSchema?: unknown }> })._registeredTools;
  const tools = [...SPEC_WRITE_TOOLS].sort().map((name) => [name, schemaShape(registered[name]?.inputSchema)]);
  // Step 4: the hash, versioned.
  runningFingerprint = crypto.createHash('sha256')
    .update(JSON.stringify({ version: FINGERPRINT_VERSION, specs, tools }))
    .digest('hex');
  return runningFingerprint;
}

const RECONNECT = 'The human has to reconnect this MCP server (in Claude Code: /mcp reconnect wairon) — an agent cannot.';

/**
 * mcp_server.assessBuildFreshness — whether this server still runs the build on
 * disk, and whether a spec write through it may proceed.
 */
export function assessBuildFreshness(stamp: BuildStamp | null): BuildFreshness {
  // Steps 1-3: an unchanged entry file is the build that is running.
  if (!isBuildStale(stamp)) return { state: 'fresh', writesRefused: false, reason: '' };
  // Step 4: what this process runs.
  const running = schemaFingerprint();
  // Steps 5-6: what the build on disk says of itself.
  let onDisk: string;
  try {
    onDisk = readBuildFingerprint(stamp as BuildStamp);
  } catch (e) {
    // Step 10: a schema change cannot be ruled out.
    return {
      state: 'unreadable',
      writesRefused: true,
      reason: 'the wairon build on disk changed after this MCP server started, and its schemas could not be compared '
        + `(${e instanceof Error ? e.message : String(e)}), so a schema change cannot be ruled out. Every spec write through `
        + `this server is REFUSED and writes nothing. ${RECONNECT}`,
    };
  }
  // Steps 7-8: the rebuild left every schema a write passes through alone.
  if (onDisk === running) {
    return {
      state: 'build-changed',
      writesRefused: false,
      reason: 'the wairon build on disk changed after this MCP server started. Its spec and tool schemas did not change, so '
        + 'spec writes still go through; reconnect the server (/mcp reconnect wairon) to run the new code.',
    };
  }
  // Step 9: the rebuild that loses data.
  return {
    state: 'schema-changed',
    writesRefused: true,
    reason: 'the wairon build on disk changed after this MCP server started, and its spec or tool schemas changed with it. '
      + 'A write through this server would silently drop the fields only the new build knows, so every spec write is '
      + `REFUSED and writes nothing. ${RECONNECT}`,
  };
}

/**
 * A result carrying the staleness in BOTH channels — the banner on the text
 * block, and `staleServer: true` (with `writesRefused` when writes are refused)
 * on the structured content when the tool has any. Half a warning protects
 * half the readers: an agent that reads only structuredContent would never see
 * the banner.
 *
 * The banner trails the answer, except where it must LEAD: sdd_get_status is
 * the first call of a session, and a warning at the bottom of a long dashboard
 * is a warning read last.
 *
 * Unconditional, so the marking can be tested on its own; the guard decides
 * WHEN to apply it.
 */
export function markStale(
  result: CallToolResult,
  freshness: BuildFreshness = assessedAsChanged,
  placement: 'lead' | 'trail' = 'trail',
): CallToolResult {
  const marked: CallToolResult = result.structuredContent
    ? {
      ...result,
      structuredContent: {
        ...result.structuredContent,
        staleServer: true,
        ...(freshness.writesRefused ? { writesRefused: true } : {}),
      },
    }
    : result;
  const banner = `⚠ STALE SERVER: ${freshness.reason}`;
  const first = marked.content?.[0];
  if (first && first.type === 'text') {
    const textWithBanner = placement === 'lead' ? `${banner}\n\n${first.text}` : `${first.text}\n\n${banner}`;
    return { ...marked, content: [{ ...first, text: textWithBanner }, ...marked.content.slice(1)] };
  }
  return marked;
}

/**
 * A result carrying the version skew in both channels when this server is OLDER
 * than the wairon that last wrote the bound project (its approval or guides):
 * the banner on the text, and `olderServer` (the version this server runs) on
 * the structured content. Unchanged when nothing newer wrote the project.
 */
function markOlderServer(result: CallToolResult, placement: 'lead' | 'trail'): CallToolResult {
  let newer: ReturnType<typeof findNewerWriter> = null;
  try { newer = findNewerWriter(getProjectRoot(), WAIRON_VERSION); } catch { /* no bound project: nothing to compare */ }
  if (!newer) return result;
  const banner = `⚠ OLDER SERVER: this MCP server is wairon ${WAIRON_VERSION}, but ${newer.file} was written by wairon ${newer.version}. `
    + 'The `wairon` this project\'s .mcp.json launches is an older install than the one used on the project, and an older server can '
    + 'drop fields a newer schema knows. Update that install (find it with `where wairon` on Windows or `which -a wairon`), or run '
    + '`wairon doctor` in the project, then reconnect this server. The human has to do this — an agent cannot.';
  const marked: CallToolResult = result.structuredContent
    ? { ...result, structuredContent: { ...result.structuredContent, olderServer: WAIRON_VERSION } }
    : result;
  const first = marked.content?.[0];
  if (first && first.type === 'text') {
    const text = placement === 'lead' ? `${banner}\n\n${first.text}` : `${first.text}\n\n${banner}`;
    return { ...marked, content: [{ ...first, text }, ...marked.content.slice(1)] };
  }
  return marked;
}

/** The staleness markStale reports when it is handed none: a rebuild whose schemas were not compared. */
const assessedAsChanged: BuildFreshness = {
  state: 'build-changed',
  writesRefused: false,
  reason: 'the wairon build on disk changed after this MCP server started. Reconnect the server (/mcp reconnect wairon) '
    + 'before further spec edits — a write through a stale server can silently drop fields a newer schema introduced.',
};

/** Each server's build stamp: the build it stands for, settled when it is created. */
const serverBuildStamps = new WeakMap<McpServer, BuildStamp | null>();

/**
 * The dispatcher this process was started through (process.argv[1], resolved), stamped when the
 * module is loaded — the build the process started from, whenever its first server is built.
 */
const SERVER_BUILD_STAMP = captureBuildStamp(process.argv[1] ?? __filename);

// The definitive spec-WRITE tool set: every tool that persists a change to the
// spec tree. The agent topology (and therefore the wairon-agent:// brief
// resources) is derived live from these specs, so a successful call to any of
// them is what makes the long-lived stdio session emit resources/prompts
// list-changed notifications (see emitListsChanged in createMcpServer).
const SPEC_WRITE_TOOLS = new Set([
  'sdd_initialize_system',
  'sdd_add_subsystem',
  'sdd_set_public_interfaces',
  'sdd_add_member',
  'sdd_move_member',
  'sdd_externalize_subsystem',
  'sdd_internalize_member',
  'sdd_promote_member',
  'sdd_demote_member',
  'sdd_attach_member',
  'sdd_detach_member',
  'sdd_adopt_member',
  'sdd_rename_project',
  'sdd_rename_member_alias',
  'sdd_rename_component',
  'sdd_rename_method',
  'sdd_rename_type',
  'sdd_rename_field',
  'sdd_rename_param',
  'sdd_rename_spec',
  'sdd_move_spec',
  'sdd_add_component',
  'sdd_define_interface',
  'sdd_set_endpoints',
  'sdd_write_narrative',
  'sdd_add_type',
  'sdd_add_group',
  'sdd_delete_spec',
  'sdd_update_spec',
  'sdd_move_methods',
]);

// Per-server list-changed emitter, registered ONLY for the long-lived stdio
// server (the stateless hosted per-request server never emits — it advertises
// no listChanged and stays correct-on-poll). Keyed per instance because the
// hosted path creates many servers from this same factory.
const listChangedEmitters = new WeakMap<McpServer, () => void>();

/**
 * A tool description with its argument names appended — the required ones
 * bare, the optional ones with a `?` — read from the input schema itself.
 */
function withArgumentNames(description: string, inputSchema: Record<string, z.ZodTypeAny>): string {
  const names = Object.entries(inputSchema).map(([name, schema]) => (schema.isOptional() ? `${name}?` : name));
  if (names.length === 0) return description;
  return `${description.trimEnd()} Arguments: ${names.join(', ')}.`;
}

/** Whether two folders are one, compared as the platform's filesystem compares them. */
function sameFolder(a: string, b: string): boolean {
  const norm = (p: string): string => {
    const resolved = path.resolve(p);
    return process.platform === 'win32' || process.platform === 'darwin' ? resolved.toLowerCase() : resolved;
  };
  return norm(a) === norm(b);
}

/**
 * mcp_orchestrator.initializeSystem steps 1-3: the refusal for a session that
 * may not write the bound tree's L0 — one opened in a folder that is not the
 * bound project's root (it bound upward) while that tree already holds an L0 —
 * or null when it may.
 */
function initializeFromElsewhereRefusal(): string | null {
  // The folder the session was opened in, from its scope (mcp_session): the client's first root, else the
  // pinned WAIRON_PROJECT_DIR, else the launch folder. None for a server no session opened (the hosted
  // per-request server, an in-process test), which has no such folder to compare.
  const sessionFolder = getRequestSessionFolder();
  const existing = loadSystemSpec();
  if (sessionFolder === null || existing === null) return null;
  const root = getProjectRoot();
  if (sameFolder(sessionFolder, root)) return null;
  const rel = path.relative(root, sessionFolder).split(path.sep).join('/');
  const inside = rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  const alias = path.basename(sessionFolder).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'member';
  return `Refused: this session was opened in ${sessionFolder}, which is not the root of the project it is bound to — ${root}, `
    + `whose L0 "${existing.name}" already exists. sdd_initialize_system here would re-author THAT project's L0 (its name, vision, boundaries, `
    + 'requirements and targetLanguage). Nothing was written. '
    + (inside
      ? `To make this folder a project of its own, as \`wairon init\` there says: from the root run \`wairon member add ${alias} ${rel} --project\`, `
        + 'then open a session in this folder (its own guide and .mcp.json) and design it from there. '
      : '')
    + `To re-author ${existing.name}'s L0 itself, open the session at ${root}.`;
}

/**
 * mcp_server.create steps 5-6: run one spec-write handler under the bound
 * tree's cross-process write lock, released whatever the handler answers or
 * throws. A lock that cannot be taken (another session holding it past the
 * wait) is the tool's refusal, never a crash.
 */
function underTreeLock(handler: () => CallToolResult): CallToolResult {
  try {
    lockTree();
  } catch (e) {
    return errText(e instanceof Error ? e.message : String(e));
  }
  try {
    const answer = handler();
    // The lock is re-entrant within a process, so two sessions one process serves (the shared
    // wairon) are kept apart only by the write running synchronously under it: a write handler
    // never awaits while it holds the lock.
    if (answer !== null && typeof (answer as { then?: unknown }).then === 'function') {
      throw new Error('a spec-write handler answered a promise under the tree lock; write handlers stay synchronous');
    }
    return answer;
  } finally {
    unlockTree();
  }
}

/**
 * The command the human runs wairon with at a root: `npx wairon` when the
 * project's package.json declares wairon as a dependency (a local install the
 * human reaches through npx), else `wairon`. The server's own binary says
 * nothing about it: the server may run from another checkout.
 */
function humanWaironCommand(root: string): string {
  const file = path.join(root, 'package.json');
  if (!ioFiles.exists(file)) return 'wairon';
  try {
    const pkg = JSON.parse(ioFiles.readText(file)) as Record<string, Record<string, string> | undefined>;
    const declared = ['dependencies', 'devDependencies'].some((k) => pkg[k]?.['@wairon/cli'] !== undefined || pkg[k]?.wairon !== undefined);
    return declared ? 'npx wairon' : 'wairon';
  } catch {
    return 'wairon';
  }
}

/**
 * mcp_server.create step 4: the standing guard. The refusal for a tool call
 * whose bound tree was not written by the running wairon major, or null when it
 * may run. Judged per call, on the root the call is bound to (a hosted call
 * binds its project per request), from the tree's stamp alone. A call with no
 * bound project, or a bound root without a project.yaml, is not refused here:
 * the tools report those themselves. The assistant never runs the upgrade.
 */
function standingRefusal(name: string): string | null {
  let root: string;
  try {
    root = getProjectRoot();
  } catch {
    return null;
  }
  const hasConfig = ['.wai', '.wairon'].some((dir) => ioFiles.exists(path.join(root, dir, 'project.yaml')));
  if (!hasConfig) return null;
  const tree = treeStanding(root);
  if (tree.state === 'current') return null;
  if (tree.state === 'older') {
    // An unstamped tree is not read as written by an older major: no stamp was
    // found, and the oldest major the upgrade reads is assumed, as upgrade says.
    const written = tree.stamped
      ? `was written by an older wairon major (${tree.writtenMajor}) than the one running (${tree.runningMajor})`
      : `carries no major stamp, so it is assumed to be written by wairon ${tree.writtenMajor} (the running major is ${tree.runningMajor}); if wairon 6.0.0 made it before the stamp existed, \`wairon upgrade\` only adds the stamp`;
    return `${name} refused — the project at ${root} ${written}. `
      + `Ask the human to run \`${humanWaironCommand(root)} upgrade\` there; the assistant never runs it. Nothing was read or written.`;
  }
  return `${name} refused — the project at ${root} cannot be served by this wairon (major ${tree.runningMajor}; the tree was written by major ${tree.writtenMajor}). ${tree.advice ?? ''}`.trim();
}

/**
 * A handler's answer, with a throw or a rejection answered as the tool's error result, so the guard
 * marks it like any other answer: a stale build is most often the cause of exactly those failures.
 * As the SDK does, a URL elicitation is handed back as thrown.
 */
export function answerThrown(handler: () => CallToolResult | Promise<CallToolResult>): CallToolResult | Promise<CallToolResult> {
  const thrown = (e: unknown): CallToolResult => {
    if (e instanceof McpError && e.code === ErrorCode.UrlElicitationRequired) throw e;
    return errText(e instanceof Error ? e.message : String(e));
  };
  try {
    const answered = handler();
    return answered instanceof Promise ? answered.catch(thrown) : answered;
  } catch (e) {
    return thrown(e);
  }
}

function reg<Args extends Record<string, unknown>>(
  server: McpServer,
  name: string,
  config: {
    description: string;
    inputSchema?: Record<string, z.ZodTypeAny>;
    /**
     * The shape of this tool's `structuredContent`. Declaring it obliges every
     * non-error result to carry one (the SDK enforces it on both sides), so a
     * tool gains this only together with the code that fills it.
     *
     * Deliberately NOT made strict, unlike inputSchema: a strict output would
     * turn a good write into a tool error the day a report grew a field, which
     * is the opposite of what a guard should do. Output drift is caught at
     * COMPILE time instead — each shape below is `satisfies
     * Record<keyof <the report type>, z.ZodTypeAny>`, so a field added to the
     * report and not to the schema fails `tsc`.
     */
    outputSchema?: Record<string, z.ZodTypeAny>;
  },
  cb: (args: Args, extra: ToolExtra) => CallToolResult | Promise<CallToolResult>,
): void {
  const guarded = (args: Args, extra: ToolExtra): CallToolResult | Promise<CallToolResult> => {
    // The standing guard. A tree an older major wrote must be upgraded by the
    // human first: the tool runs nothing and answers why.
    const refusal = standingRefusal(name);
    if (refusal !== null) return errText(refusal);
    // The build-freshness guard. A spec write through a server whose schemas
    // differ from the build on disk is refused before it runs — the handler
    // never sees the arguments, so nothing can be written. Every other answer
    // from a stale server carries the staleness; sdd_get_status leads with it.
    const freshness = assessBuildFreshness(serverBuildStamps.get(server) ?? null);
    if (freshness.writesRefused && SPEC_WRITE_TOOLS.has(name)) {
      return errText(`${name} refused — ${freshness.reason}`);
    }
    // A spec write is a read-modify-write of the tree: serialized across
    // processes by the tree's write lock (which also re-reads the tree), so two
    // sessions writing one spec land both writes instead of losing one.
    const answered = answerThrown(() => (SPEC_WRITE_TOOLS.has(name) ? underTreeLock(() => cb(args, extra) as CallToolResult) : cb(args, extra)));
    if (answered instanceof Promise) return answered.then((r) => finish(r, freshness));
    return finish(answered, freshness);
  };
  const finish = (answered: CallToolResult, freshness: BuildFreshness): CallToolResult => {
    const fresh = freshness.state === 'fresh'
      ? answered
      : markStale(answered, freshness, name === 'sdd_get_status' ? 'lead' : 'trail');
    // The two answers a session builds on say when the wairon behind them is
    // older than the one that last wrote the project (two installs on one machine).
    const result = name === 'sdd_get_status' || name === 'sdd_validate_tree'
      ? markOlderServer(fresh, name === 'sdd_get_status' ? 'lead' : 'trail')
      : fresh;
    // A SUCCESSFUL spec write just changed the derived agent topology — tell
    // the connected session its resources/prompts lists are stale.
    if (result.isError !== true && SPEC_WRITE_TOOLS.has(name)) listChangedEmitters.get(server)?.();
    return result;
  };
  // A raw shape is parsed by the SDK as a NON-strict z.object, which silently
  // DROPS any key it does not know. A caller writing `dependson` instead of
  // `dependsOn` was told "Successfully added" while nothing was set, and the
  // tree validated clean afterwards because nothing had changed — the write
  // never happened and nothing said so.
  //
  // Handing the SDK a strict object instead refuses the unknown key by name.
  // It also tightens the advertised JSON Schema to additionalProperties:false,
  // which steers a model away from inventing the field in the first place —
  // cheaper than catching it after the fact.
  //
  // The same rule is applied to every SHAPED object nested inside a tool's
  // input — a method, a param, a narrative step, a finding, an endpoint. This
  // wrapper only reaches the top level, so `{"methods":[{"descriptoin": "…"}]}`
  // still merged, was stripped at write time, and was never mentioned: the same
  // silent drop one depth lower. The one deliberate exception is
  // sdd_update_spec's `delta`, which stays a permissive record because the
  // shapes below it nest further than any hand-copied schema here should
  // restate; that surface names what it dropped instead (SpecChangeReport's
  // `ineffective`), which is the only honest answer where a schema cannot help.
  // Every description ends with the tool's own argument names. A caller that
  // guessed them from the CLI's vocabulary (`id` for externalize's `subsystem`,
  // `newName` for a component rename's `newId`) learned them only from a
  // refusal; the names are the schema's, so they can never drift from it.
  const strictConfig = config.inputSchema
    ? { ...config, description: withArgumentNames(config.description, config.inputSchema), inputSchema: z.object(config.inputSchema).strict() }
    : config;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (server as any).registerTool(name, strictConfig as any, guarded as any);
}

// ---------------------------------------------------------------------------
// Re-authoring: a create tool STATES a restatement — the spec as its arguments
// give it, plus the fields its own input schema can express — and the authoring
// seam (core/authoring.ts writeSpec) decides everything from there: status,
// carry, clear, removal, the gate, and the tests the write invalidated. Only the
// door can tell a field left out from a field it has no way to say, so each tool
// passes its `*InputFields` list; the rules that read it live in the seam, once,
// for every door.
// ---------------------------------------------------------------------------

const statusInput = z.enum(STATUS_VALUES).optional().describe(
  'The spec\'s lifecycle status. Omitted means draft for a NEW spec and the status already stored for a '
  + 're-authoring, so a restatement never reopens a frozen spec. State it to author straight at design or '
  + 'complete instead of promoting afterwards. A status that would LOWER the stored one is refused — reopening '
  + 'a spec for revision is sdd_update_spec\'s job, which sets the demotion deliberately.',
);

// ---------------------------------------------------------------------------
// Built-in SDD skill resources (mcp_skills_adapter + SDK registration)
//
// The MCP server publishes the four built-in SDD skills as read-only MCP
// resources so cloud-only agents (which cannot receive the filesystem-exported
// skills) can still discover and pull them. mcp_skills_adapter is the sanctioned
// cross-subsystem hop into the sdd_skills portal.
// ---------------------------------------------------------------------------

/**
 * Register the resources/list + resources/read endpoints on the SDK server so
 * both the stdio server and the hosted per-project scoped server (which reuse
 * this same factory) publish the built-in SDD skills PLUS one live agent-brief
 * resource per agent in the current topology. Reads route on the URI scheme:
 * wairon-agent:// composes that agent's live brief; everything else stays the
 * skill path, where an unknown URI surfaces the not-found message as an MCP
 * error. `listChanged` is declared ONLY by the long-lived stdio server, which
 * actually emits list-changed after topology-altering spec writes; the
 * stateless hosted per-request server advertises none and stays correct-on-poll.
 */
function registerSkillResources(server: McpServer, listChanged: boolean): void {
  server.server.registerCapabilities({ resources: listChanged ? { listChanged: true } : {} });

  server.server.setRequestHandler(ListResourcesRequestSchema, () => ({ resources: listPublishedResources() }));

  server.server.setRequestHandler(ReadResourceRequestSchema, (request) => {
    const uri = request.params.uri;
    return { contents: [{ uri, mimeType: SKILL_RESOURCE_MIME, text: serveResourceRead(uri) }] };
  });
}

/**
 * mcp_portal.readResource — the MCP resources/read request for one resource id,
 * answered by the resource workflow. The SDK request handler above calls it.
 */
function serveResourceRead(resourceId: string): string {
  return readPublishedResource(resourceId);
}

/**
 * Publish the same skill set as MCP PROMPTS.
 *
 * Resources are pull-only: a client must already know to fetch
 * `wairon-skill://…`. Prompts are what makes a skill *discoverable* — clients
 * surface them as slash commands or attachable context, so a human driving an
 * agent can reach `sdd-architect` or `appenser-make-implementer` directly.
 *
 * Deliberately mirrored from the SAME descriptor list the resources use, so the
 * two surfaces can never drift: one skill set, two ways in.
 */
function registerSkillPrompts(server: McpServer, listChanged: boolean): void {
  server.server.registerCapabilities({ prompts: listChanged ? { listChanged: true } : {} });

  server.server.setRequestHandler(ListPromptsRequestSchema, () => ({
    prompts: listResources().map((d) => ({
      name: d.id,
      title: d.name,
      description: d.description,
    })),
  }));

  server.server.setRequestHandler(GetPromptRequestSchema, (request) => {
    const name = request.params.name;
    try {
      const content = readResource(name);
      return {
        description: `The wairon "${name}" skill.`,
        messages: [{ role: 'user' as const, content: { type: 'text' as const, text: content } }],
      };
    } catch (e) {
      throw new McpError(ErrorCode.InvalidParams, e instanceof Error ? e.message : String(e));
    }
  });
}

// ---------------------------------------------------------------------------
// Server factory
// ---------------------------------------------------------------------------

export interface McpServerOptions {
  /**
   * Advertise the hosted data-plane tools (self-service approvals + landscape
   * discovery/exchange) in tools/list. Their EXECUTION is intercepted by the
   * hosting request orchestrator BEFORE any call reaches this server — the
   * registrations here exist so MCP clients can DISCOVER the tools; the stub
   * handlers only fire outside a hosted request, where the tools are
   * unsupported by design. Never set for the local stdio server.
   */
  hostedTools?: boolean;
  /**
   * The server answers the local development server's /mcp: the hosted tools are advertised
   * without sdd_host_lock_project (the remote CLI's lock, which the dev server refuses), and
   * answers keep their local wording (`wairon lock`, the dev page), never the hosted one.
   */
  localDev?: boolean;
  /**
   * The build this server stands for, judged by the build-freshness guard on
   * every call. Omitted, it is this process's own entry file as stamped when
   * the module loaded; null opts out (nothing to compare against).
   */
  buildStamp?: BuildStamp | null;
  /**
   * The practice entries a session resumed after a restart of the shared wairon (or after losing
   * it) had picked: the server's session practice store starts from them instead of empty.
   */
  practices?: string[];
  /**
   * The approval settings in force for the bound project, where whoever builds the server holds them: a
   * hosted instance keeps its projects' settings itself. Omitted, they are read from the project, its
   * family root and the machine, as everywhere locally.
   */
  approvalSettings?: ApprovalSettings;
  /** Why the settings the builder holds could not be read: the status then says so instead of a review state judged under others. */
  approvalSettingsUnread?: string;
}

/**
 * mcp_hosting_portal.createMcpServer — the entry every caller uses: the bare server the
 * MCP server supervisor builds (mcp_server.create), with the portal's own
 * surface mounted on it (resources, prompts, and the hosted-tool advertisement).
 */
export function createMcpServer(options: McpServerOptions = {}): McpServer {
  return mountMcpPortal(createBareMcpServer(options), options);
}

/**
 * mcp_server.create — instantiate the server with its instructions and build
 * stamp, wrap every tool in the build-freshness guard, and register the core
 * sdd_* tools. The portal's own surface is mounted on top by mountMcpPortal.
 */
function createBareMcpServer(options: McpServerOptions = {}): McpServer {
  // The protocol's own "how to use this server" channel, which clients inject
  // into the agent's system prompt. Composed BEFORE construction because it is a
  // constructor option, and composed per call so the hosted per-request scoped
  // server reports ITS bound project's profile and packs, not a stale snapshot.
  const server = new McpServer({
    name: 'wairon',
    version: WAIRON_VERSION,
  }, {
    instructions: buildServerInstructions(),
  });

  // mcp_server.create step 3: the build this server stands for.
  serverBuildStamps.set(server, options.buildStamp === undefined ? SERVER_BUILD_STAMP : options.buildStamp);

  // Truthful listChanged: ONLY the long-lived stdio session declares it, so
  // ONLY that session emits. Fired by reg() after a successful SPEC_WRITE_TOOLS
  // call — the derived agent topology (and its wairon-agent:// briefs) just
  // changed. A no-op before a transport is connected, and never allowed to
  // throw into a tool result.
  if (!options.hostedTools) {
    listChangedEmitters.set(server, () => {
      try {
        void server.server.sendResourceListChanged().catch(() => { /* transport gone mid-send */ });
        void server.server.sendPromptListChanged().catch(() => { /* transport gone mid-send */ });
      } catch { /* not connected yet — nothing to notify */ }
    });
  }

  // ── Topology tools ────────────────────────────────────────────────────────

  reg<{ domainId?: string }>(server,
    'listAgents',
    {
      description: 'List all AI agents registered in this project. Returns id, name, description, domainRoot, template, tags, and status for each agent. Filter by domainId to scope to one domain.',
      inputSchema: { domainId: z.string().optional() },
    },
    ({ domainId }) => {
      try {
        const registry = loadRegistry();
        const agents = domainId
          ? registry.agents.filter((a) => a.domainRoot === domainId)
          : registry.agents;
        return json(agents.map((a) => ({
          id:          a.id,
          name:        a.name,
          description: a.description,
          domainRoot:  a.domainRoot,
          template:    a.template,
          tags:        a.tags,
          status:      a.status,
        })));
      } catch (e) {
        return errText(String(e));
      }
    },
  );

  reg<{ id: string }>(server,
    'getAgent',
    {
      description: 'Get full details of a specific agent by id, including ownership rules, context, and output targets.',
      inputSchema: { id: z.string() },
    },
    ({ id }) => {
      try {
        const registry = loadRegistry();
        const agent = registry.agents.find((a) => a.id === id);
        if (!agent) return errText(`Agent "${id}" not found.`);
        return json(agent);
      } catch (e) {
        return errText(String(e));
      }
    },
  );

  reg<Record<string, never>>(server,
    'listDomains',
    {
      description: 'List all domains in this project: subsystem-derived (boundTo set) plus free-standing domains from .wai/topology.yaml.',
    },
    () => {
      try {
        // Static import (see the adapter imports above): a lazy require never resolves in
        // the bundled server, so listDomains failed there instead of answering.
        return json(resolveDomains());
      } catch (e) {
        return errText(String(e));
      }
    },
  );

  reg<{ subsystem?: string }>(server,
    'validateTopology',
    {
      description: 'Validate the project\'s agent topology. Returns errors, warnings and notices (duplicate ids, overlapping ownership, missing paths, etc.). Supports optional subsystem scoping.',
      inputSchema: {
        subsystem: z.string().optional().describe('Only validate topology for agents under the specified subsystem'),
      },
    },
    ({ subsystem }) => {
      try {
        let registry = loadRegistry();
        if (subsystem) {
          registry = {
            ...registry,
            agents: registry.agents.filter((a) => a.domainRoot === subsystem || a.domainRoot?.startsWith(`${subsystem}::`)),
          };
        }
        // A missing config errored before (the loader's loadProjectConfig threw);
        // keep that outcome now that the adapter reads null instead of throwing.
        const config = loadProjectConfig();
        if (!config) throw new ProjectNotInitializedError();
        const result = validateRegistry(registry, config.rules);
        return json({
          valid:    result.issues.filter((i: ValidationIssue) => i.severity === 'error').length === 0,
          errors:   result.issues.filter((i: ValidationIssue) => i.severity === 'error'),
          warnings: result.issues.filter((i: ValidationIssue) => i.severity === 'warning'),
          notices:  result.issues.filter((i: ValidationIssue) => i.severity === 'notice'),
        });
      } catch (e) {
        return errText(String(e));
      }
    },
  );

  reg<Record<string, never>>(server,
    'getProjectConfig',
    {
      description: 'Get the current project configuration (name, targets, rules, paths).',
    },
    () => {
      try {
        const config = loadProjectConfig();
        // A missing config errored before (the loader's loadProjectConfig threw);
        // keep that outcome now that the adapter reads null instead of throwing.
        if (!config) throw new ProjectNotInitializedError();
        return json(config);
      } catch (e) {
        return errText(String(e));
      }
    },
  );


  // ── SDD Spec-Driven Development Tools ─────────────────────────────────────

  // Hoisted so the handler can drive carry-forward from the tool's OWN input keys
  // (see the re-authoring seam above) — one source of truth, no parallel list.
  const systemInput = {
    name: z.string().describe('Overarching name of the project/system'),
    vision: z.string().describe('Vision, mission, and core goals of the system'),
    boundaries: z.array(z.union([z.string(), z.object({ name: z.string(), description: z.string().optional() }).strict()])).optional().describe('System boundary rules or scope statements (strings or name/description objects)'),
    globalRequirements: z.array(z.union([z.string(), z.object({ description: z.string() }).strict()])).optional().describe('Global functional and non-functional requirements (strings or description objects)'),
    targetLanguage: z.string().optional().describe('Default implementation language for the system (e.g. "typescript", "rust", "python"). Subsystems may override. Enables language-aware validation.'),
  };
  const systemInputFields = Object.keys(systemInput);

  reg<{ name: string; vision: string; boundaries?: any[]; globalRequirements?: any[]; targetLanguage?: string }>(server,
    'sdd_initialize_system',
    {
      description: 'Initialize the L0 System Specification (system.yaml). Re-running it on an existing system RE-AUTHORS it: the fields above are replaced, and everything this tool cannot express (databases, the project gateway publicInterfaces, diagram defaults) is carried forward. Refused, writing nothing, when the session was opened in a folder that is not the bound project\'s root (it bound upward to the project above it) and that project already has an L0: the refusal names the root and the next step — `wairon member add <alias> <path> --project` from the root makes the folder a project of its own. The answer carries a write receipt as structured content beside the sentence — what was written, and whether a system spec already existed — so a caller never has to read English to find out.',
      inputSchema: systemInput,
      outputSchema: specWriteReceiptOutput,
    },
    ({ name, vision, boundaries, globalRequirements, targetLanguage }) => {
      try {
        // mcp_orchestrator.initializeSystem steps 1-3: never the L0 of a project
        // this session only bound to from a subfolder.
        const elsewhere = initializeFromElsewhereRefusal();
        if (elsewhere !== null) return errText(elsewhere);
        // mcp_orchestrator.initializeSystem step 1: the restatement. Re-initializing
        // used to hard-reset databases and drop the gateway publicInterfaces and
        // diagram defaults; the seam carries whatever this input cannot express,
        // and a genuinely new system gets the schema's defaults.
        const restatement: SpecRestatement = {
          kind: 'system',
          spec: {
            name,
            vision,
            boundaries: boundaries ?? [],
            globalRequirements: globalRequirements ?? [],
            ...(targetLanguage ? { targetLanguage } : {}),
          } as unknown as SystemSpec,
          fields: systemInputFields,
        };
        // Step 5 (mcp_orchestrator.initializeSystem): a project started over MCP
        // alone has no configuration; create the default one as `wairon init`
        // would, and say so. A configuration that exists is left as it is. The L0
        // the helper may bootstrap is the one step 6 then writes over, so it does
        // not count as an existing system.
        // The id as `wairon init` picks it: the name slugified, else `<slug>-project`
        // when the id grammar refuses the slug (a device name, a reserved word).
        const projectId = effectiveProjectId({ name }) ?? effectiveProjectId({ name: name + ' project' }) ?? 'project';
        const bootstrapped = ensureProjectInitialized(name, projectId, vision);
        // Step 6: through the authoring seam. Step 7: the receipt — the L0 is a
        // singleton, read back by the id "system", the handle sdd_get_spec takes.
        const receipt = writeSpec(restatement);
        // Whether the L0 existed is decided by the bootstrap, before the write: an L0 it just wrote is this
        // call's own, so the receipt says it was written, with no re-authoring or carried-forward notice.
        if (bootstrapped.wroteSystem) {
          receipt.replacedExisting = false;
          receipt.notices = receipt.notices.filter((n) => !/already existed — re-authored in place|^Carried forward \(not expressible|^CLEARED by omission/.test(n));
        }
        if (bootstrapped.wroteConfig) receipt.notices.push('Created the default project configuration .wai/project.yaml (this folder had none), as `wairon init --yes` would; its id is ' + JSON.stringify(projectId) + '. Edit it with sdd_configure_project.');
        return writeReceipt(
          `Successfully ${receipt.replacedExisting ? 're-authored' : 'initialized'} L0 System Spec for "${name}".`,
          receipt,
        );
      } catch (e) {
        return errMessage(e);
      }
    },
  );

  // One entry of a subsystem's export table, shared by sdd_add_subsystem and
  // sdd_set_public_interfaces: an own item (details + the component or type it
  // owns) or a re-export (`from` another subsystem, one component, interface or
  // type, optionally renamed with `as`; `from` alone re-exports everything it
  // exports). details are required on an own component item — the canonical
  // schema refuses one without them at the write. The export kind is derived
  // from the backing Portal's transport, so there is no `type` to author.
  const publicInterfaceItemInput = z.object({
    role: z.enum(['call', 'implement']).optional().describe('What consumers do with the entry: call it (the default) or implement it — an extension point (a trait, callback or webhook contract) whose realization consumers supply; an Adapter may back an implement entry'),
    details: z.string().optional().describe('Consumer-facing description of an own item (required on an own component item); a re-export inherits its target\'s'),
    component: z.string().optional().describe('For an own item, the L2 component that realizes it (this subsystem\'s published surface); for a re-export, the component re-exported from `from`'),
    interface: z.string().optional().describe('Optional L3 interface id the entry narrows to'),
    consumers: z.array(z.string()).optional().describe('The subsystem ids this surface is published to. Absent, any subsystem may depend on the component; present, only these may — when every entry publishing the component names consumers, the union of the lists is the whole set, and a dependency from any other subsystem is CROSS_SUBSYSTEM_UNLISTED_CONSUMER. Every id must name a subsystem of the tree (PUBLIC_INTERFACE_UNKNOWN_CONSUMER).'),
    from: z.string().optional().describe('Re-export source: another subsystem of this project. With neither component nor typeDef, the entry re-exports everything that subsystem exports (a wildcard)'),
    typeDef: z.string().optional().describe('A type exported as is: owned by this subsystem, or re-exported from `from`'),
    as: z.string().optional().describe('The public name; defaults to the narrowed interface, then the component or type id. Must fit [a-z0-9-_]+ (EXPORT_INVALID otherwise)'),
    shared: z.boolean().optional().describe('An own Adapter item published as shared: any component of any subsystem of this project may depend on the Adapter directly — no client Adapter, trustedLink or Portal in front. Generic I/O only (public-surface-shared: an Adapter, owned by no pattern, depending only on pure Orchestrators and other shared Adapters)'),
  }).strict();

  const subsystemInput = {
        id: z.string().describe('Lowercase identifier for the subsystem'),
        name: z.string().describe('Human-readable display name'),
        description: z.string().describe('Purpose and details of the subsystem'),
        group: z.string().optional().describe('A group holding subsystems (sdd_add_group) this subsystem sits in; its folder follows. Omitted, the subsystem is in no group'),
        publicInterfaces: z.array(publicInterfaceItemInput).optional().describe('The subsystem\'s export table: its own entrypoints, each bound to a realizing component, and re-exports of what other subsystems of this project export'),
        targetLanguage: z.string().optional().describe('Override of the system-level targetLanguage for this subsystem'),
        profile: z.string().optional().describe('Architectural profile override for this subsystem (built-ins: backend, frontend-reactive, frontend-controller, lowlevel-os, game-ecs, realtime-embedded, plc-cyclic; extension packs may add more — unknown names get UNKNOWN_PROFILE)'),
        designDepth: DesignDepthSchema.optional().describe('Where the design of THIS subsystem is held to stop because it is designed elsewhere on purpose (overrides project rules.designDepth; default implementations). Expectation checks below the depth are gated — soundness of authored content always applies.'),
        trustedLinks: z.array(z.object({
          subsystem: z.string().describe('Peer subsystem id'),
          reason: z.string().describe('Why the coupling is sanctioned (e.g. "dispatch latency fast lane")'),
        }).strict()).optional().describe('Sanctioned tight couplings with peers — required to acknowledge a mutual subsystem dependency; the Adapter → published Portal shape still applies.'),
        lifecycle: z.array(z.object({
          phase: z.enum(['init', 'shutdown', 'cyclic', 'interrupt', 'scheduled']).describe('Which lifecycle/execution flow this roots (cyclic = every scan/tick, interrupt = hardware/OS interrupt, scheduled = timer/cron)'),
          component: z.string().describe('Component id whose method the runtime invokes at this phase'),
          method: z.string().describe('Method name on that component\'s interface'),
          description: z.string().optional(),
        }).strict()).optional().describe('Declared execution-flow roots — reachability entrypoints alongside Portals/Observers. Only init flows feed the durable-Store hydration check (MISSING_HYDRATION); cyclic/interrupt/scheduled root non-request/response execution models (PLC scan, ISR, cron).'),
    status: statusInput,
  };
  const subsystemInputFields = [...Object.keys(subsystemInput), 'parentSystem'];

  reg<{ id: string; name: string; description: string; group?: string; publicInterfaces?: { details?: string; component?: string; interface?: string; consumers?: string[]; from?: string; typeDef?: string; as?: string }[]; targetLanguage?: string; profile?: string; designDepth?: 'components' | 'interfaces' | 'implementations' | 'narratives'; trustedLinks?: { subsystem: string; reason: string }[]; lifecycle?: { phase: 'init' | 'shutdown' | 'cyclic' | 'interrupt' | 'scheduled'; component: string; method: string; description?: string }[]; status?: StatedStatus }>(server,
    'sdd_add_subsystem',
    {
      description: 'Add an L1 Subsystem / Service under the system boundary. publicInterfaces should bind each entry to the component that realizes it (the subsystem\'s published surface); if components do not exist yet, add them later with sdd_set_public_interfaces. Re-running it on an existing id RE-AUTHORS it: the fields above are replaced, lint/ext are carried forward, and the stored status is kept unless this input states a higher one. A member project is declared with sdd_add_member, in project.yaml `members`, never as a subsystem. The answer carries a write receipt as structured content beside the sentence — the status written and whether a spec already held the id.',
      inputSchema: subsystemInput,
      outputSchema: specWriteReceiptOutput,
    },
    ({ id, name, description, group, publicInterfaces, targetLanguage, profile, designDepth, trustedLinks, lifecycle, status }) => {
      try {
        // mcp_orchestrator.addSubsystem step 1: the restatement. parentSystem is
        // the seam's to derive from the L0; everything this input cannot say
        // (lint, ext) is the seam's to carry.
        const restatement: SpecRestatement = {
          kind: 'subsystem',
          spec: {
            id,
            name,
            description,
            ...(group ? { group } : {}),
            publicInterfaces: publicInterfaces ?? [],
            ...(targetLanguage ? { targetLanguage } : {}),
            ...(profile ? { profile } : {}),
            ...(designDepth ? { designDepth } : {}),
            ...(lifecycle ? { lifecycle } : {}),
            trustedLinks: trustedLinks ?? [],
          } as unknown as SubsystemSpec,
          fields: subsystemInputFields,
          status,
        };
        // Step 2: through the authoring seam, which requires the L0. Step 3: the receipt.
        const receipt = writeSpec(restatement);
        return writeReceipt(`Successfully added L1 Subsystem Spec "${name}" (${id}).`, receipt);
      } catch (e) {
        return errMessage(e);
      }
    },
  );

  reg<{ subsystem: string; dryRun?: boolean; publicInterfaces: { role?: 'call' | 'implement'; details?: string; component?: string; interface?: string; consumers?: string[]; from?: string; typeDef?: string; as?: string; shared?: boolean }[] }>(server,
    'sdd_set_public_interfaces',
    {
      description: 'Set (replace) an existing subsystem\'s export table (its publicInterfaces). An OWN item binds details to the component (and optional interface) that realizes it, or exports a type the subsystem owns (typeDef). A RE-EXPORT names another subsystem of the project in `from` and one component (optionally narrowed with `interface`) or one typeDef from what it exports, optionally renamed with `as` — `from` alone re-exports everything it exports; details are optional on a re-export, which inherits its target\'s. An own Adapter item may say `shared: true` to publish the Adapter to every subsystem of the project. The export kind is derived from the backing Portal\'s transport, so `type` is no longer authored; `role: implement` exports an extension point consumers implement. Use this to backfill bindings once the subsystem\'s components exist — cross-subsystem dependencies may only target a component its owning subsystem publishes; a re-export is a name, not a licence. A replacement, not a merge: an entry left out is removed. An own entry\'s identity is its component and interface, a re-export\'s its source, item and name, so a list naming one identity twice is refused. Written through the authoring seam as one gated delta, and answered with the change report — every entry added, changed or removed, or that nothing changed — as structured content beside the sentence.',
      inputSchema: {
        subsystem: z.string().describe('The L1 subsystem id to update'),
        publicInterfaces: z.array(publicInterfaceItemInput).describe('The full replacement list of the subsystem\'s export table: own items and re-exports'),
        dryRun: z.boolean().optional().describe('Answer what the replacement would change — and each implementer it would leave unpublished (ABSTRACTION_UNPUBLISHED) — and write nothing'),
      },
      outputSchema: specChangeReportOutput,
    },
    ({ subsystem, publicInterfaces, dryRun }) => {
      try {
        // mcp_orchestrator.setPublicInterfaces step 1: the subsystem whose
        // published surface is being set.
        const sub = loadSubsystemSpec(subsystem);
        // One the bound project does not hold is refused with the authoring seam's
        // boundary sentence (another project's, or missing), as every write tool answers it.
        if (!sub) return errText(absentTargetRefusal('subsystem', subsystem, 'sdd_set_public_interfaces'));
        // Step 2: the replacement as ONE delta, so it stays a single judged write.
        const delta = publicInterfacesReplacement(subsystem, sub.publicInterfaces ?? [], publicInterfaces);
        if (typeof delta === 'string') return errText(delta);
        // Step 3: through the authoring seam. Step 4: the change report.
        const report = updateSpecGated('subsystem', subsystem, delta, dryRun === true ? true : undefined, 'sdd_set_public_interfaces');
        // Step 5: each implementer the removed consumers leave without a publication to reach.
        const unpublished = unpublishedImplementers(subsystem, sub.publicInterfaces ?? [], publicInterfaces as PublicInterface[]);
        const unpublishedBlock = unpublished.length
          ? `\n${unpublished.map((u) => `- ${u.component} (subsystem "${u.subsystem}") implements "${u.abstraction}": will report ABSTRACTION_UNPUBLISHED. Restore "${u.subsystem}" as a consumer of the role-implement entry for "${u.abstraction}", or drop the implements entry of "${u.component}".`).join('\n')}`
          : '';
        // Steps 6-7: the L0 entries re-exporting what the replacement no longer publishes.
        const dangling = danglingReExports(subsystem, publicInterfaces as PublicInterface[]);
        const danglingBlock = dangling.length
          ? `\n${dangling.map((d) => `- L0 export "${d.publicName}" re-exports ${d.item ? `"${d.item}" ` : ''}from subsystem "${subsystem}", which ${d.item ? 'no longer publishes it' : 'publishes nothing now'}: will report EXPORT_INVALID${d.unconsumable ? `, and EXPORT_UNCONSUMABLE: ${d.unconsumable}` : ''}. Restore the subsystem entry, or drop the L0 entry (sdd_update_spec on the system).`).join('\n')}\nConsumers outside this family were not searched: sdd_list_consumers with search names them.`
          : '';
        return structured(
          `${dryRun === true ? 'DRY RUN — nothing was written. Would update' : 'Updated'} public interfaces for subsystem "${subsystem}" (${publicInterfaces.length} ${publicInterfaces.length === 1 ? 'entry' : 'entries'}).\n${renderChangeReport(report)}${unpublishedBlock}${danglingBlock}`,
          report,
          writeMessage(report, undefined, [`${unpublishedBlock}${danglingBlock}`.trim()].filter((said) => said !== '')),
        );
      } catch (e) {
        return errMessage(e);
      }
    },
  );

  reg<{ alias: string; source: string; description?: string; as?: string }>(server,
    'sdd_add_member',
    {
      description: "Create a member of the bound project at `source`, in the one members grammar: `services/scheduler` (contained), `../admin` (a sibling checkout), `git@host:acme/payments.git` (a git repository, pinned at its default branch head unless `#<commit>` is given). By default a PART: a piece of this project stored in another folder or repository, whose subsystems are this project's own (local ids, the ordinary subsystem rules, this project's lock); it gets only a specs folder, plus a configuration naming this project when it is not contained. With `as: project` an independent PROJECT instead: its project content is created — a project.yaml declaring the alias as its id, its L0, and the bound project's required packs (composition.requirePolicies) once — and it is reached only as `alias::name` through its L0 exports. What a member is follows from that content. A git member is not scaffolded; the repository's content decides what it is. Boundaries are earned: create a part unless the piece needs its own team, release, approval or public surface; sdd_promote_member makes one later. Idempotent — the same call again writes nothing; a different member under the alias is refused.",
      inputSchema: {
        alias: z.string().describe("The member's alias ([a-z0-9-_]+); a project's new id"),
        source: z.string().describe('A contained path, a `../` sibling path, or a git URL (optionally `#<commit>`)'),
        description: z.string().optional().describe('What the member is to this project; also the vision of a bootstrapped project L0'),
        as: z.enum(['part', 'project']).optional().describe('project to create the project content; omitted creates a part'),
      },
      outputSchema: memberCreationOutput,
    },
    ({ alias, source, description, as }) => {
      try {
        // mcp_orchestrator.addMember step 1: whether the folder exists yet — a
        // `../` source that does not is a folder this call creates OUTSIDE the project.
        const root = getProjectRoot();
        const dir = typeof source === 'string' && !/^[a-z][a-z0-9+.-]*:|^git@|#/i.test(source.trim()) ? path.resolve(root, source.trim()) : null;
        const relToRoot = dir === null ? null : path.relative(root, dir);
        const outside = dir !== null && relToRoot !== null && (relToRoot.startsWith('..') || path.isAbsolute(relToRoot));
        const createdOutside = outside && !ioFiles.exists(dir!);
        // Step 2: create and declare via core; the answer states what was
        // created and, for a project, its packs.
        const creation = createMember(alias, source, description, as);
        const next = creation.as === 'project'
          ? `${describeMemberPacks(creation)} Design it from its own root and export what others consume from its L0; reference it here as ${alias}::<name>.`
          : ` Its subsystems are this project's own: write them by their local ids. sdd_add_subsystem adds a subsystem to the top project's tree; move one into this part with sdd_externalize_subsystem (path: ${source}). sdd_promote_member makes it a project when it needs its own team, release, approval or public surface.`;
        // Step 3: a project in a folder on disk is set up for its own sessions,
        // as `wairon member add` sets it up: without them a session opened there
        // has no tools to design it with.
        const files = creation.as === 'project' && dir !== null && ioFiles.exists(path.join(dir, '.wai', 'project.yaml')) ? scaffoldSessions(dir) : null;
        const sessions = files === null ? ''
          : files.some((f) => f.startsWith('not set up'))
            ? ` Its own sessions are ${files.join('; ')}.`
            : ` It is set up for its own sessions (${files.join(', ')}): a session opened in that folder designs it.`;
        // Step 4: a folder created beside the project is said first, never left to be found.
        const created = createdOutside ? `Created a new folder OUTSIDE this project, at ${dir} (beside ${root}). ` : '';
        return structured(`${created}Added the ${creation.as} "${alias}" at ${source}${creation.commit ? ` (pinned at ${creation.commit})` : ''}, declared in project.yaml \`members\`.${next}${sessions}`, creation, `${created}${next.trim()}${sessions}`);
      } catch (e) {
        return errText(String(e));
      }
    },
  );

  // Read-only and local: the local server has no pack-selecting tool, so an
  // agent proposes a pack with this report and the human applies it with
  // `wairon pack use`. Not advertised on the hosted data plane, whose pack
  // previews are the hosted pack workflow's.
  if (!options.hostedTools) {
    reg<{ pack: string; version?: string }>(server,
      'sdd_pack_impact',
      {
        description: "What selecting (or updating to) an installed pack would change on the bound project, writing nothing — the pack's doctrine against wairon's defaults (rules loosened, raised, turned off or added; profiles, stereotype fencing, edge licenses, patterns, guarantees and language tables added, redefined or removed), which of its profiles would govern, and the findings that change here. A pack the project already applies exactly as asked is measured as removed, so the findings read as what it accounts for now. Nothing in it is a finding: packs exist to adjust wairon's checks, and a loosening is stated like any other change. Apply a pack with `wairon pack use`.",
        inputSchema: {
          pack: z.string().describe('The pack name'),
          version: z.string().optional().describe('An exact version; omitted, the latest installed'),
        },
        outputSchema: packImpactOutput,
      },
      ({ pack, version }) => {
        try {
          // mcp_orchestrator.packImpact step 1: does the bound project apply the pack exactly as asked?
          const config = loadProjectConfig();
          if (!config) throw new ProjectNotInitializedError();
          const stored = (config.extensions?.packs ?? []).find((e) => typeof e !== 'string' && e.name === pack);
          const exact = stored !== undefined && typeof stored !== 'string' && (stored.version ?? '') === (version ?? '');
          // Step 2: the stored entry removed, or the by-name selection.
          const candidate: PackCandidate = exact
            ? { entry: stored, remove: true }
            : { entry: { name: pack, ...(version ? { version } : {}) } };
          // Step 3: measured through the validator client adapter, writing nothing.
          const impact = measurePackImpact(candidate);
          // Step 4: the impact as structured content, with its text rendering.
          return structured(renderPackImpact(impact), impact);
        } catch (e) {
          return errMessage(e);
        }
      },
    );
  }

  reg<{ alias: string; newPath: string }>(server,
    'sdd_move_member',
    {
      description: "Relocate a member's directory on disk and point its `members` entry there in one step. Errors if the alias declares no member, or the new path escapes the project or already exists.",
      inputSchema: {
        alias: z.string().describe("The member's alias"),
        newPath: z.string().describe("The member's new root, relative to the bound project"),
      },
    },
    ({ alias, newPath }) => {
      try {
        // mcp_orchestrator.moveMember step 1: relocate via core.
        moveMember(alias, newPath);
        return text(`Moved member "${alias}" to: ${newPath}`);
      } catch (e) {
        return errText(String(e));
      }
    },
  );

  // ── the family migrations (stage 6) ──────────────────────────────────────
  // Each tool builds its request and dispatches it to mcp_migration_orchestrator.run:
  // plan, then with dryRun answer the plan and write nothing; otherwise apply it
  // all or nothing. A refused plan (or a failed apply) is a tool error carrying
  // it, so an agent cannot read it as success. None ever locks.
  const dryRunArg = z.boolean().optional().describe('Answer the plan and write nothing — run this first and show the plan');

  reg<{ subsystem: string; path: string; as?: string; dryRun?: boolean }>(server,
    'sdd_externalize_subsystem',
    {
      description: "Move an internal subsystem out to the path. By default into a PART — a storage move: the subsystem's specs move to that directory (a new part, or the existing part there), and nothing else changes: no reference, export, external or lock entry, the same verdict. With `as: project`, into a member PROJECT instead, family-wide and all-or-nothing — the move followed by a promote: what crosses the new boundary exported and imported, references respelled `alias::name`, this project declared as the new member's external where it uses it (read live, never pinned), and every other family project's references checked to still resolve (a reference that would need a component made public refuses the plan). Source code is not moved. dryRun answers the plan and writes nothing; run it first and show the plan. Never locks: the answer names the projects to re-lock.",
      inputSchema: {
        subsystem: z.string().describe('The subsystem to move out'),
        path: z.string().describe("The part's root, relative to the bound project (a new directory, or an existing part's)"),
        as: z.enum(['part', 'project']).optional().describe('part (default) or project'),
        dryRun: dryRunArg,
      },
    },
    ({ subsystem, path: memberPath, as, dryRun }) => migrationTool({ verb: 'externalize', subsystem, path: memberPath, ...(as !== undefined ? { as } : {}) }, dryRun),
  );

  reg<{ alias: string; id?: string; dryRun?: boolean }>(server,
    'sdd_promote_member',
    {
      description: "Promote a part of the bound project to an independent project in place — its files stay where they are; it gets an id, an L0 exporting exactly what the rest of the project uses of it, its references across the new boundary respelled `alias::name`, and the parent declared as its external where it uses it (read live, so neither side pins the other). Refused (each reason listed) for a part fetched from git, a trusted link that would cross the new boundary, a used component its subsystem does not publish, or an id already taken. All-or-nothing; dryRun answers the plan and writes nothing — run it first and show the plan. Never locks: the answer names the project to re-lock and the new one to lock.",
      inputSchema: {
        alias: z.string().describe("The part's alias"),
        id: z.string().optional().describe("The new project's id (default: the alias)"),
        dryRun: dryRunArg,
      },
    },
    ({ alias, id, dryRun }) => migrationTool({ verb: 'promote', alias, ...(id !== undefined ? { newId: id } : {}) }, dryRun),
  );

  reg<{ alias: string; destination?: { home?: string; packs?: string; exports?: string[] }; dryRun?: boolean }>(server,
    'sdd_demote_member',
    {
      description: "Demote a project member of the bound project to a part in place — sdd_promote_member's inverse: its files stay where they are; its own metadata goes to the homes the destination names (as sdd_internalize_member sends it), its L0, lock and pins end, its references across the old boundary become local ids, and its configuration is reduced to naming its parent. Refused while another family project consumes it (a part has no exports — each consumer listed), for a member fetched from git, or for internalize's reasons. All-or-nothing; dryRun answers the plan and writes nothing — run it first and show the plan. Never locks.",
      inputSchema: {
        alias: z.string().describe("The project member's alias"),
        destination: z.object({
          home: z.string().optional().describe("The subsystem that receives the member's L0 vision"),
          packs: z.enum(['adopt', 'drop']).optional().describe('adopt | drop: packs only the member selects'),
          exports: z.array(z.string()).optional().describe('Public names of the member the bound project exports afterwards'),
        }).optional().describe('Where its own metadata goes (its home subsystem, packs to adopt or drop)'),
        dryRun: dryRunArg,
      },
    },
    ({ alias, destination, dryRun }) => migrationTool({
      verb: 'demote', alias,
      destination: { home: destination?.home ?? '', ...(destination?.packs !== undefined ? { packs: destination.packs } : {}), ...(destination?.exports?.length ? { exports: destination.exports } : {}) },
    }, dryRun),
  );

  reg<{ alias: string; into?: string; packs?: string; exports?: string[]; dryRun?: boolean }>(server,
    'sdd_internalize_member',
    {
      description: "Fold a member — every subsystem of it — back into the bound project, sending its own metadata to the destination (its L0 vision to the `into` subsystem's description; its requirements, boundaries and databases to the bound L0; its language, profile and depth onto the moved subsystems; its members and externals to the bound project's; its packs adopted or dropped as `packs` says) and re-pointing every other family project that consumed it at the bound project. What has no home — its lock, pins, derived outputs — is listed as deleted. Refused for a member carrying conformance debt, a pack only it selects with no `packs` answer, or a name collision. All-or-nothing; dryRun answers the plan and writes nothing; run it first and show the plan. Never locks.",
      inputSchema: {
        alias: z.string().describe("The member's alias"),
        into: z.string().optional().describe("The home subsystem for the member's L0 vision; required when it holds several subsystems"),
        packs: z.enum(['adopt', 'drop']).optional().describe('adopt | drop: packs only the member selects'),
        exports: z.array(z.string()).optional().describe('Extra public names of the member the bound project exports afterwards'),
        dryRun: dryRunArg,
      },
    },
    ({ alias, into, packs, exports, dryRun }) => migrationTool({
      verb: 'internalize', alias,
      destination: { home: into ?? '', ...(packs !== undefined ? { packs } : {}), ...(exports && exports.length > 0 ? { exports } : {}) },
    }, dryRun),
  );

  reg<{ alias: string; path: string; description?: string; dryRun?: boolean }>(server,
    'sdd_attach_member',
    {
      description: "Make an existing project at the path a member of the bound project, keeping its L0, subsystems, packs and lock (sdd_add_member scaffolds a new one instead). The path reads as sdd_add_member reads a location: inside this project, or a sibling with a leading ../ — any other way out is not-contained. Refused when its id collides with a family project's. All-or-nothing; dryRun answers the plan and writes nothing. Never locks.",
      inputSchema: {
        alias: z.string().describe('The alias to declare ([a-z0-9-_]+)'),
        path: z.string().describe("The project's root, relative to the bound project"),
        description: z.string().optional().describe('What the member is to this project'),
        dryRun: dryRunArg,
      },
    },
    ({ alias, path: memberPath, description, dryRun }) => migrationTool({ verb: 'attach', alias, path: memberPath, ...(description !== undefined ? { description } : {}) }, dryRun),
  );

  reg<{ newId: string; project?: string; dryRun?: boolean }>(server,
    'sdd_rename_project',
    {
      description: "Move a project's id — the bound project's, or a member's named by its alias path — and every reference to the old id across the family (aliases that were the id, their references and re-exports, externals naming it, pins). The whole family must be in reach. Every project it writes must be re-locked; the answer names them. All-or-nothing; dryRun answers the plan and writes nothing; run it first and show the plan.",
      inputSchema: {
        newId: z.string().describe('The new project id'),
        project: z.string().optional().describe("The member's alias path from the bound project (e.g. billing/payments); the bound project when omitted"),
        dryRun: dryRunArg,
      },
    },
    ({ newId, project, dryRun }) => migrationTool({ verb: 'rename', newId, ...(project ? { project } : {}) }, dryRun),
  );

  reg<{ alias: string; newAlias: string; dryRun?: boolean }>(server,
    'sdd_rename_member_alias',
    {
      description: "Rename one alias of the bound project (a member or an external) and respell the bound project's references through it; nothing in any member or sibling changes. All-or-nothing; dryRun answers the plan and writes nothing. Never locks.",
      inputSchema: {
        alias: z.string().describe('The alias as declared now'),
        newAlias: z.string().describe('The new alias'),
        dryRun: dryRunArg,
      },
    },
    ({ alias, newAlias, dryRun }) => migrationTool({ verb: 'rename-alias', alias, newAlias }, dryRun),
  );

  reg<{ alias: string; widen?: boolean; dryRun?: boolean }>(server,
    'sdd_detach_member',
    {
      description: 'Take a member out of the family; the bound project and every family consumer then reach it as an external: by path and read live in a checkout, by its hosted id (pinned when a pin is owed) on a hosted server. No reference text changes. Refused (audience-too-narrow, each export named with its users) while a family project uses an export the member gives the family alone, unless widen is set: then exactly those used exports are widened to the instance audience in the member\'s L0, each shown in the plan. All-or-nothing; dryRun answers the plan and writes nothing. Never locks.',
      inputSchema: {
        alias: z.string().describe("The member's alias"),
        widen: z.boolean().optional().describe('Widen the used family-only exports to the instance audience instead of refusing'),
        dryRun: dryRunArg,
      },
    },
    ({ alias, widen, dryRun }) => migrationTool({ verb: 'detach', alias, ...(widen ? { widen: true } : {}) }, dryRun),
  );

  reg<{ alias: string; path?: string; dryRun?: boolean }>(server,
    'sdd_adopt_member',
    {
      description: "Make the bound project's external a member — sdd_detach_member's inverse. Locally the external is found by a path inside the bound project or a `../` sibling checkout, and adopted where it is; on a hosted instance it names a project by source.hosted and `path` says where to adopt it (the hosting server relocates it there). All-or-nothing; dryRun answers the plan and writes nothing. Never locks.",
      inputSchema: {
        alias: z.string().describe("The external's alias"),
        path: z.string().optional().describe('Hosted: the member path to adopt a source.hosted external at, relative to the bound project; a source.path external is adopted where it is'),
        dryRun: dryRunArg,
      },
    },
    ({ alias, dryRun }) => migrationTool({ verb: 'adopt', alias }, dryRun),
  );

  reg<{ id: string; newId: string; dryRun?: boolean }>(server,
    'sdd_rename_component',
    {
      description: 'Rename a component and rewrite every reference to it in the bound tree: dependsOn, owns and dispatch entries, lifecycle entrypoints, published interfaces at L1 and L0, narrative call/dispatch/register targets, an interface\'s component, an implementation\'s contract and an entity\'s componentClass. The interface named i<id> and the implementation named <id>_impl move to the new ids and files; interfaces and implementations named otherwise keep their ids, and their files follow the component\'s folder (rename one of those on its own with sdd_rename_spec). Findings keyed on the component follow it too: every lint allow naming it on an edge site or in a covered unit, and every entry of the debt register (.wai/project.yaml rules.conformance.carried) anchored on a renamed spec or naming the component in its site or units — rewritten in place, every comment and all other formatting of the register kept, so unchanged debt never reads as paid and new at once. A register that cannot be rewritten that precisely is refused before the first write. Display names are left as they are. Refuses, writing nothing: a component no project in reach holds (spec-missing), one another project holds (chained-spec — by its alias, its key, or a bare id only a member holds; the refusal names that project and how it is changed there), a new id that is not a lowercase identifier without a namespace separator (invalid-id), and a new id — or i<newId> or <newId>_impl — already in use (id-taken). With dryRun it answers what it would move, rewrite, keep and rekey, and writes nothing. Returns the specs moved, each with its old and new id, the ids of the other specs rewritten (lint allows included), and `carried`: each register edit — the entry by code, spec and site as it stood, the key changed (spec, at or covers), from and to.',
      inputSchema: {
        id: z.string().describe('The component to rename (namespaced if needed)'),
        newId: z.string().describe('Its new id: a lowercase identifier with no namespace separator'),
        dryRun: z.boolean().optional().describe('Answer what the rename would do — refused exactly as the real rename would be — and write nothing'),
      },
    },
    ({ id, newId, dryRun }) => {
      try {
        // mcp_orchestrator.renameComponent: resolve the id in the bound tree,
        // rename (or ask what it would do) through the core adapter, and return the report.
        return json(renameComponent(qualifiedComponentId(id), newId, dryRun));
      } catch (e) {
        return errMessage(e);
      }
    },
  );

  reg<{ id: string; method: string; newName: string; pinSymbol?: boolean; dryRun?: boolean; search?: string[] }>(server,
    'sdd_rename_method',
    {
      description: 'Rename a contract method and retarget every reference to it in the bound tree. The method moves on every interface of the component that declares it — its name, and the name inside its signature — and on the implementations of those contracts, carrying narrative, sourcePath, symbol, detail, intent and findings unchanged; an implementation that declared no symbol is pinned to the old name when its code exists (the file realizing the method is on disk), so the function it already binds to keeps binding — with no code written yet nothing is pinned unless pinSymbol is true, and pinSymbol false never pins. Narrative call, register and dispatch steps naming this component and method, dispatch-table bindings and lifecycle entrypoints are retargeted, and so are the findings keyed on it: a lint allow at the method on a spec it moved in or covering `<component>.<method>`, and every debt-register entry (.wai/project.yaml rules.conformance.carried) keyed the same way — rewritten in place with every comment and all other formatting kept (a register that cannot be rewritten that precisely is refused before the first write). Renaming a method of an abstraction renames it on every implementer of this project too, directly or through a chain of abstractions, all or nothing: the implementer\'s contract with its own rename trace, its implementation, every call, register, dispatch, lifecycle and signatureFrom reference and every matching `omits` entry, the lint allows and the debt-register entries; the dry run and the report name each implementer method that follows (`followed`). Another project\'s implementers are never written: `breaks` names the consumers that implement the abstraction. Prose is never rewritten and a gRPC endpoint binding keeps its wire method — renaming a contract method must not silently rename an RPC; both are reported as mentions. Refuses, writing nothing: an implementer that already holds the new name (name-taken, name-retired), one in a subsystem whose language does not accept it (invalid-name), one that also implements, outside the chain, an abstraction or extension point declaring the old name (follow-conflict), a rename asked of an implementer for a method an abstraction it implements still declares (declared-above, naming the abstraction to rename instead; once that abstraction no longer declares it, a manual edit, renaming the implementer is the repair), a component no project in reach holds (spec-missing), one another project holds (chained-spec — by its alias, its key, or a bare id only a member holds; the refusal names that project and how it is changed there), a new name that is not an identifier in the method casing of the tree — the configured rules.naming.methods, else the convention of its targetLanguage: snake_case for Rust or Python, camelCase for TypeScript; for a component one of whose contracts implements another project\'s extension point, any identifier, since the producer names those methods (invalid-name), a method the component does not declare (method-missing), and a name a moving contract already declares (name-taken). Returns the specs the method moved in, the specs retargeted (lint allows included), the specs whose prose still names it, the pinned symbol when one was set, and `carried`: each register edit.',
      inputSchema: {
        id: z.string().describe('The component whose method is renamed (namespaced if needed)'),
        method: z.string().describe('The method name as it stands'),
        newName: z.string().describe('Its new name: an identifier in the project\'s method casing (rules.naming.methods, else the casing its own contract method names use; never its target language); any identifier for a component one of whose contracts implements another project\'s extension point (an `alias::name` entry), since the producer names those methods — a local abstraction\'s methods follow the casing'),
        pinSymbol: z.boolean().optional().describe('Whether an implementation that declares no symbol is pinned to the old name as the spec stored it, which a lookup accepts as written and rendered in the file\'s language, so its function still binds: omitted, only when the file realizing the method exists; true always pins, false never does'),
        dryRun: z.boolean().optional().describe('Answer what the rename would move, retarget and break (the consumers that call the method through an export), and write nothing'),
        search: z.array(z.string()).optional().describe('Folders to scan for consumer checkouts outside the family (e.g. the folder holding sibling checkouts), relative to the bound project root or absolute'),
      },
    },
    ({ id, method, newName, pinSymbol, dryRun, search }) => {
      try {
        // mcp_orchestrator.renameMethod: resolve the id in the bound tree, read
        // the consumers before anything moves, rename (or ask what it would
        // do) through the core adapter, and name the consumers it breaks.
        const root = getProjectRoot();
        const consumers = externalConsumers(search?.map((d) => path.resolve(root, d)));
        const report = renameMethod(qualifiedComponentId(id), method, newName, pinSymbol, dryRun);
        // Narrowed to the one method, as the CLI's dry run says it: the
        // public names publishing it, each with that member alone.
        // A contract a consumer depends on as a whole counts too (external_consumer.narrowedToUses).
        const published = report.publishedIn.map((publicName) => ({ publicName, kind: 'component' as const, members: [method] }));
        const breaks = consumers.map((c) => narrowedToUses(c, published)).filter((c): c is ExternalConsumer => c !== null);
        return json({ ...report, ...(breaks.length > 0 ? { breaks } : {}), ...unsearchedNote(search, dryRun) });
      } catch (e) {
        return errMessage(e);
      }
    },
  );

  reg<{ id: string; newId: string; dryRun?: boolean; search?: string[]; allowShadowed?: boolean }>(server,
    'sdd_rename_type',
    {
      description: 'Rename a type and rewrite every reference to it in the bound tree: every type position that resolves to it from where it is written (contract and type-method params and returns, fields, a signature type\'s params and returns), a signatureFrom naming it as a signature type, and an L1 or L0 export entry\'s typeDef. Only the named members of a type expression that resolve to this type are respelled, in the style they were written (`Invoice` → `Bill`, `invoice` → `bill`); the rest of the text stays as written. A bare name resolves in the referring subsystem first, so a same-named type of another subsystem is left alone. A contract method\'s stored signature text is re-derived from its params; a prose signature without params has only its result respelled. The type moves to the new id and file under the same owner, and its old id joins its rename trace (previousIds) so a consumer of the design export reads the rename as a rename; an export entry that derived its public name from the old id gets `as: <that name>` first, so the published name and every consumer\'s pin stay. The exception is a name that is type vocabulary ignoring case (TYPE_NAME_SHADOWED_BY_VOCABULARY): no bare reference ever reached it, so the entry publishes the new id, the old name is reported in `droppedPublicNames` and its qualified consumers are among the `breaks`. Rename traces are never rewritten. Findings keyed on the type follow it: lint allows naming it, and every debt-register entry anchored on it, rewritten in place (a register that cannot be rewritten that precisely is refused before the first write). The display name is left as it is. Refuses, writing nothing: a type no project in reach holds (spec-missing), one another project holds (chained-spec — the refusal names that project and how it is changed there), a new id that is not a lowercase identifier (invalid-id), a new id another type of the same owner holds (id-taken) or retired (id-retired — unsetting the holder\'s previousIds releases it), a new id that is type vocabulary ignoring case (shadowed-by-vocabulary), a reference that matches several types including this one (ambiguous-ref — every such site is listed; qualify each as subsystem::name first), and a reference that binds to this type while another type carries that name and sits at least as close to where it is written (shadowed-ref — every such site is listed as `<file> <position>: "<token>" binds to <boundTo> while <shadowedBy> carries that name`; write which type is meant, the type\'s id or subsystem::name, in those specs, or pass allowShadowed to rename anyway and respell them). A `subsystem::id` also reaches the second half of a duplicate id (two types of different subsystems declaring one id): that half moves to the new id and only the references that resolve to it are respelled. With dryRun it answers what it would rewrite, keep and rekey, lists the shadowed sites separately (the real rename refuses them without allowShadowed), and writes nothing; an ambiguous site still refuses it. Returns from and to, the specs rewritten, `shadowed` (the shadowed sites respelled), keptPublicNames, `droppedPublicNames`, `carried`: each register edit, `publishedIn` — every public name a consumer reaches the type through (an exported type that is or embeds it, member `type`; an exported contract whose methods name one in their signature closure, those methods) — and `breaks`: the consumers in reach (family members included, and checkouts in the `search` folders) whose specs reach one of those, a contract they depend on as a whole included, narrowed to what carries the type — as sdd_rename_field and sdd_rename_param name theirs.',
      inputSchema: {
        id: z.string().describe('The type to rename, qualified by its owning subsystem (`subsystem::id`) — required to reach the second half of a duplicate id'),
        newId: z.string().describe('Its new id: a lowercase identifier with no namespace separator'),
        dryRun: z.boolean().optional().describe('Answer what the rename would rewrite, keep and rekey, listing shadowed sites instead of refusing on them, and write nothing'),
        allowShadowed: z.boolean().optional().describe('Rename although some references bind to this type while another type carries that name and sits at least as close to where they are written: those references are respelled to the new id and listed in the report\'s `shadowed`. An ambiguous reference has no such escape'),
        search: z.array(z.string()).optional().describe('Folders to scan for consumer checkouts outside the family (e.g. the folder holding sibling checkouts), relative to the bound project root or absolute'),
      },
    },
    ({ id, newId, dryRun, search, allowShadowed }) => {
      try {
        // mcp_orchestrator.renameType: resolve the id in the bound tree, read
        // the consumers before anything moves, rename through the core adapter,
        // and name the consumers whose specs reach a public name carrying it.
        const bare = id.startsWith('::') ? id.slice(2) : id;
        const resolved = loadTypeSpec(bare) ? bare : id;
        const consumers = externalConsumers(search?.map((d) => path.resolve(getProjectRoot(), d)));
        const report = renameType(resolved, newId, dryRun, allowShadowed);
        const breaks = consumers.map((c) => narrowedToUses(c, report.publishedIn)).filter((c): c is ExternalConsumer => c !== null);
        return json({ ...report, ...(breaks.length > 0 ? { breaks } : {}), ...unsearchedNote(search, dryRun) });
      } catch (e) {
        return errMessage(e);
      }
    },
  );

  reg<{ id: string; field: string; newName: string; dryRun?: boolean; search?: string[] }>(server,
    'sdd_rename_field',
    {
      description: 'Rename a field of a type and respell every reference to it in the bound tree: a foreign key\'s `references: <type>.<field>` naming it from any type (the type\'s own self-references included). The field keeps its place, type and description under the new name, and its old name joins the field\'s rename trace (previousNames), which the design export shows as `formerly` so a consumer holding the old name can follow the move. Rename traces and prose are never rewritten. Refuses, writing nothing: a type no project in reach holds (spec-missing), one another project holds (chained-spec — the refusal names that project and how it is changed there), a field the type does not declare (field-missing), a new name that is not an identifier (invalid-name), and a name another field of the type holds (name-taken) or retired (name-retired — unsetting the holder\'s previousNames releases it). Prose still naming the old field is reported as `mentions`: the type itself and every spec that has it in view (naming a type that carries the field, a contract naming one in its signature, or an implementation of such a contract) whose descriptions, intents or narrative step text name the old field. Returns the type, from and to, the specs rewritten, `mentions`, `publishedIn` — every public name a consumer reaches the field through (an exported type that is or embeds the renamed type, member `type`; an exported contract whose methods name one, those methods) — and `breaks`: the consumers in reach (family members included, and checkouts in the `search` folders) whose specs reach one of those, narrowed to what carries the field. With dryRun it answers all of that and writes nothing. The approval reads the type as changed until the next `wairon lock`, as with any edit.',
      inputSchema: {
        id: z.string().describe('The type whose field is renamed (qualified by its owning subsystem if needed, `subsystem::id`)'),
        field: z.string().describe('The field\'s name as it stands'),
        newName: z.string().describe('Its new name: an identifier'),
        dryRun: z.boolean().optional().describe('Answer what the rename would do — refused exactly as the real rename would be — and write nothing'),
        search: z.array(z.string()).optional().describe('Folders to scan for consumer checkouts outside the family (e.g. the folder holding sibling checkouts), relative to the bound project root or absolute'),
      },
    },
    ({ id, field, newName, dryRun, search }) => {
      try {
        // mcp_orchestrator.renameField: resolve the id in the bound tree,
        // rename through the core adapter, and return the report as the result.
        const bare = id.startsWith('::') ? id.slice(2) : id;
        const resolved = loadTypeSpec(bare) ? bare : id;
        // The consumers, before anything moves — the family in reach, members included.
        const consumers = externalConsumers(search?.map((d) => path.resolve(getProjectRoot(), d)));
        const report = renameField(resolved, field, newName, dryRun);
        const breaks = consumers.map((c) => narrowedToUses(c, report.publishedIn)).filter((c): c is ExternalConsumer => c !== null);
        return json({ ...report, ...(breaks.length > 0 ? { breaks } : {}), ...unsearchedNote(search, dryRun) });
      } catch (e) {
        return errMessage(e);
      }
    },
  );

  reg<{ id: string; method: string; param: string; newName: string; dryRun?: boolean; search?: string[] }>(server,
    'sdd_rename_param',
    {
      description: 'Rename a parameter of a contract method. The parameter moves on every interface of the component that declares the method, keeping its place, type, description and optionality, and its old name joins the parameter\'s rename trace (previousNames), which the design export shows as `formerly` so a generator or consumer can tell the rename from a signature change; each signature is re-derived from the params, a method whose signatureFrom names this one follows by itself, and an HTTP endpoint path placeholder `{old}` (or `/:old`) is respelled on the method\'s own binding and on every method whose signatureFrom takes its signature (the URL a caller sends is unchanged). Renaming a parameter of an abstraction\'s method renames the parameter at the same position on every implementer of this project that holds it under the old name, directly or through a chain of abstractions, all or nothing; the dry run and the report name each (`followed`), and another project\'s implementers are never written (`breaks` names the consumers that implement the abstraction). Prose is never rewritten. Refuses, writing nothing: a name another parameter of an implementer that would follow holds or retired (name-taken or name-retired, naming it), a name that is no identifier, or a reserved word, in the language of an implementer that would follow (invalid-name, naming it), a component no project in reach holds (spec-missing), one another project holds (chained-spec — by its alias, its key, or a bare id only a member holds; the refusal names that project and how it is changed there), a method no contract of the component declares (method-missing), a parameter the method does not declare, or takes from another project\x27s method or a signature type (param-missing, naming that source), a new name that is not an identifier, or not in rules.naming.variables when that is set and the component implements no extension point (an `alias::name` entry; invalid-name), and a name another parameter of the method holds (name-taken) or retired (name-retired). Asked of a method that takes its signature from another of this project\x27s contract methods (a Portal verb with signatureFrom), the rename is made on that source and reaches the asked method through its signatureFrom; `routedFrom` names the method asked for. Returns the component, method, from and to, the interfaces it moved in, the placeholders respelled, `publishedIn` (the export entries carrying the method, and every published verb forwarding it), `published` (the same, method-granular, with former names), `codeToRename` (the code that keeps the old name until someone edits it, `<file>: <symbol>` for each realizing function of each method the parameter moved on, an abstraction\x27s declaration included, from the recorded sourcePath and symbol of the implementations; the code itself is never read or written; absent when none names a file) and `breaks`: the consumers in reach (family members included, and checkouts in the `search` folders) that call it there — a call by a former method name included. With dryRun it answers all of that and writes nothing. The approval reads the contract as changed until the next `wairon lock`, as with any edit.',
      inputSchema: {
        id: z.string().describe('The component whose contract method\'s parameter is renamed (namespaced if needed)'),
        method: z.string().describe('The contract method'),
        param: z.string().describe('The parameter\'s name as it stands'),
        newName: z.string().describe('Its new name: an identifier'),
        dryRun: z.boolean().optional().describe('Answer what the rename would do — refused exactly as the real rename would be — and write nothing'),
        search: z.array(z.string()).optional().describe('Folders to scan for consumer checkouts outside the family (e.g. the folder holding sibling checkouts), relative to the bound project root or absolute'),
      },
    },
    ({ id, method, param, newName, dryRun, search }) => {
      try {
        // mcp_orchestrator.renameParam: resolve the id in the bound tree,
        // rename through the core adapter, and return the report as the result.
        // The consumers, before anything moves — the family in reach, members included.
        const consumers = externalConsumers(search?.map((d) => path.resolve(getProjectRoot(), d)));
        const report = renameParam(qualifiedComponentId(id), method, param, newName, dryRun);
        // Every entry publishing the method or a follower verb forwarding it,
        // a call by a former name included: who must follow.
        const breaks = consumers.map((c) => narrowedToUses(c, report.published ?? [])).filter((c): c is ExternalConsumer => c !== null);
        return json({ ...report, ...(breaks.length > 0 ? { breaks } : {}), ...unsearchedNote(search, dryRun) });
      } catch (e) {
        return errMessage(e);
      }
    },
  );

  reg<{ replacements?: Record<string, string>; scope?: string[]; dryRun?: boolean }>(server,
    'sdd_derive_params',
    {
      description: 'Derive structured params for contract methods that carry only a prose signature, from the param list in their prose (`name: type`, `name?: type`, a receiver such as `self` skipped). The type is read under the type grammar, aliases respelled; a legacy builtin with no neutral meaning (`Uuid`, `number`, ...) is replaced through `replacements` (`{"Uuid": "uuid-value"}`, matched ignoring case, inside generics too) or the method stays blocked. A method is adopted whole or not at all: an entry with no type, a type that does not read, a builtin the map does not name, a name that is no identifier in the tree\'s method casing, or a duplicate name blocks it, and the report names each position and why. The prose result part is never read: the method\'s `returns` is kept as stored. DRY RUN BY DEFAULT: the answer counts the prose-only methods, the derivable ones, lists every method with its derived params or why it is blocked, plus replacement keys nothing used, and writes nothing. With dryRun false every derivable method is written through the ordinary writer (one save per contract, the type gate included) — a design change: the approval of each contract written re-opens and the human re-locks. Only the bound project\'s own specs are read and written; implementations are untouched. Idempotent: an adopted method has params and is never prose-only again.',
      inputSchema: {
        replacements: z.record(z.string(), z.string()).optional().describe('Legacy builtin name to the type written in its place (`{"Uuid": "uuid-value"}`), matched ignoring case; each value must read under the type grammar. Omitted: no builtin is replaced'),
        scope: z.array(z.string()).optional().describe('Subsystem or component ids whose contracts are read; omitted: the whole bound project'),
        dryRun: z.boolean().optional().describe('Answer the plan and write nothing; true when omitted, so adopting is always asked for'),
      },
    },
    ({ replacements, scope, dryRun }) => {
      try {
        // mcp_orchestrator.deriveParams: derive through the core adapter, apply = dryRun is false
        // (dryRun defaults to true), and answer the report.
        const apply = dryRun === false;
        const report = deriveParams(apply, replacements, scope);
        return structured(deriveParamsText(report, apply), report, report.adopted > 0 ? DERIVED_REOPENS : undefined);
      } catch (e) {
        return errMessage(e);
      }
    },
  );

  reg<{ entry: ExternalSystem; dryRun?: boolean }>(server,
    'sdd_set_external_system',
    {
      description: 'Add or replace one entry of the project\'s catalogue of external systems — something the design reaches but does not build (a library, a service, a partner\'s system, a program it runs, a runtime library the whole codebase uses). Its id is the name a reach declares; kind is library | api | partner | tool | runtime — a runtime entry (an async runtime, serialization, date and time, logging, a test framework: tokio, serde, async-trait) is never policed by the leakage, contract-name or binding checks and any component may reach it, so listing it in reaches documents the stack; docs is a link; matches are the distinctive tokens the leakage checks police, matched as whole words (consecutive parts of one identifier, split at _, -, case and letter/digit changes, must fuse to exactly the token or the token and a plural s, and a token of several parts also hits that many consecutive words; never a fusion across identifiers, so list every spelling the system goes by: postgres and postgresql; the id when omitted — never an intent word the design uses anyway); packages are the package names its code is imported by; versions are labels each with an optional status (current | deprecated | retired) and docs link, and when any is listed a reach names one (`postnl@v5`). Never the project\'s own code: an id naming one of its subsystems, members or externals is refused. For an entry of the project\'s own catalogue that an implementation reaches, a change of its tokens (a non-runtime entry\'s: a runtime entry polices none), or of its kind to or from runtime, re-opens the approval (they decide which design findings are raised, as tuning a design rule does); its name, docs, versions and packages never do, and neither does an entry nothing reaches or a shared catalogue. The answer is the receipt: added, updated or unchanged, the entry\'s file, and the implementations that reach it.',
      inputSchema: {
        entry: ExternalSystemSchema.describe('The entry to store: { id, name, kind, docs?, matches?, packages?, versions? }'),
        dryRun: z.boolean().optional().describe('Answer the receipt and write nothing'),
      },
    },
    ({ entry, dryRun }) => {
      try {
        // mcp_orchestrator.setExternalSystem: write through the core adapter, passing dryRun, answer the receipt.
        return json(setExternalSystem(entry, dryRun === true));
      } catch (e) {
        return errMessage(e);
      }
    },
  );

  reg<{ id: string; dryRun?: boolean }>(server,
    'sdd_remove_external_system',
    {
      description: 'Remove one entry of the project\'s catalogue of external systems. Refused while an implementation still reaches it, naming each (remove those reaches first through sdd_write_narrative or sdd_update_spec). An entry nothing reaches is in no approval. The answer is the receipt.',
      inputSchema: {
        id: z.string().describe('The entry\'s id'),
        dryRun: z.boolean().optional().describe('Answer the receipt and write nothing'),
      },
    },
    ({ id, dryRun }) => {
      try {
        // mcp_orchestrator.removeExternalSystem: remove through the core adapter, passing dryRun, answer the receipt.
        return json(removeExternalSystem(id, dryRun === true));
      } catch (e) {
        return errMessage(e);
      }
    },
  );

  reg<{ from: string; to: string; methods: string[]; dryRun?: boolean }>(server,
    'sdd_move_methods',
    {
      description: 'Move contract methods from one component to another, carrying each method\'s narrative, calls and bindings, and re-pointing every reference that named the old home: narrative call/register/dispatch steps, dispatch-table bindings, lifecycle entrypoints, `calls` entries and a Portal\'s guards (a guard naming a moved method names the target, and a moved Portal verb leaves its own guards\' verbs). Settings do not travel: the report\'s `strandedSettings` names each setting a moved method cites that the target does not declare and each source setting a moved method cited that no remaining method cites (with any settingBindings left on the source implementation); its `strandedErrors` names each source Portal failure-mapping entry a moved verb\'s own failure type held that no failure type this project owns, still on the source, holds (a heads-up of a likely ERROR_CODE_UNKNOWN; validate is the authority). Nothing is declared or removed automatically. The target gains the dependencies the moved narratives call. Findings keyed on a moved method follow it: a lint allow anchored at it moves to the receiving spec, one covering `<from>.<method>` names `<to>.<method>`, and the debt register (.wai/project.yaml rules.conformance.carried) is rekeyed the same way in place, every comment and all other formatting kept — the report\'s `carried` lists each register edit, and a register that cannot be rewritten that precisely is refused before the first write. ONE all-or-nothing gated write: if a rule refuses the move nothing is written and the report names the rule plus where these methods could live instead, cheapest legal home first, with the requested target among them so its shortfall reads beside the others. Prose is never rewritten and a wire endpoint keeps its address — moving a method between components must not silently re-address an RPC; both are reported as mentions. A target that declares no contract yet receives one, i<target>, and when implementation entries travel and no implementation realizes the receiving contract, <target>_impl is created for them, inheriting the source implementation\'s sourcePath; the report\'s `created` names every spec the move created. Refuses before the first write (unmovable request): a component or method that does not exist, a method name already declared on the target, a source and target that are the same component, a target with several contracts none named i<target>, a contract or implementation to create whose id another spec already holds, and a component inside a chained subproject (move it from that project\'s own root). A dry run runs the whole move, gate included, and reports what it would have done.',
      inputSchema: {
        from: z.string().describe('The component the methods belong to (namespaced if needed)'),
        to: z.string().describe('The component that should receive them (namespaced if needed)'),
        methods: z.array(z.string()).describe('The method names to move; every one must exist on the source contract'),
        dryRun: z.boolean().optional().describe('Answer with what the move would do and write nothing'),
      },
    },
    ({ from, to, methods, dryRun }) => {
      try {
        // mcp_orchestrator.moveMethods step 1: hand it to the authoring gate. Its
        // project boundary refuses a component the bound project does not hold
        // first — another project's, or missing, in the one sentence every write
        // tool answers with — so a mistyped id reads as a mistyped id rather than
        // as a rule refusing the design; then the move is judged as a whole and
        // writes all of it or none of it.
        const report = moveMethods(qualifiedComponentId(from), qualifiedComponentId(to), methods, dryRun);
        const found = report.findings?.length
          ? `\n\nFINDINGS the move ${report.dryRun ? 'would bring' : report.moved ? 'brought' : 'would bring (refused)'}:\n${report.findings.map((f) => `- ${f}`).join('\n')}`
          : '';
        // Settings do not travel and a failure mapping stays put: both heads-ups
        // are said beside the report, since nothing is declared or removed.
        const settings = report.strandedSettings?.length
          ? `\n\nSTRANDED SETTINGS (nothing was declared or removed; SETTING_UNDECLARED on the target or SETTING_UNUSED on the source may follow):\n${report.strandedSettings.map((s) => `- ${s}`).join('\n')}`
          : '';
        const errors = report.strandedErrors?.length
          ? `\n\nSTRANDED FAILURE MAPPING (the entries stay on the source Portal; likely ERROR_CODE_UNKNOWN there — validate is the authority):\n${report.strandedErrors.map((s) => `- ${s}`).join('\n')}`
          : '';
        return text(`${JSON.stringify(report, null, 2)}${found}${settings}${errors}`);
      } catch (e) {
        return errMessage(e);
      }
    },
  );

  reg<{ kind: 'interface' | 'implementation' | 'group'; id: string; newId: string; dryRun?: boolean }>(server,
    'sdd_rename_spec',
    {
      description: 'Rename ONE contract (kind interface), ONE implementation or ONE group of any kind (kind group) on its own — the ids sdd_rename_component keeps when they are not derived from the component\'s (i<id>, <id>_impl) — and rewrite every reference to it in the bound tree: every implementation\'s contract and every L1 and L0 export entry\'s interface (an entry whose public name derived from the old id gets `as: <that name>` first, so the published surface and every consumer\'s pin stay), lint allows and debt-register entries keyed on it. A GROUP rename moves the group\'s folder to the new id and retargets the `group` of every member in it (types, components or subsystems) and the `parent` of every child group; member ids never change, and the answer\'s `renamed` entry records the old id. The spec moves to its new id and file beside its owner, its old id in its rename trace (previousIds). Refuses, writing nothing: another kind (invalid-kind, naming the tool that renames it), a spec that does not exist (spec-missing) or lives in another project (chained-spec), a new id outside the grammar — a contract id begins with i — (invalid-id), and one taken or retired (id-taken, id-retired). With dryRun it answers what it would move, rewrite and keep, and writes nothing.',
      inputSchema: {
        kind: z.enum(['interface', 'implementation', 'group']).describe('interface (a contract), implementation or group (of any kind)'),
        id: z.string().describe('The spec to rename'),
        newId: z.string().describe('Its new id: a lowercase identifier with no namespace separator (a contract\'s begins with i)'),
        dryRun: z.boolean().optional().describe('Answer what the rename would do — refused exactly as the real rename would be — and write nothing'),
      },
    },
    ({ kind, id, newId, dryRun }) => {
      try {
        // mcp_orchestrator.renameSpec: through the core adapter.
        return json(renameSpecId(kind, id, newId, dryRun));
      } catch (e) {
        return errMessage(e);
      }
    },
  );

  reg<{ kind: 'component' | 'type' | 'group'; id: string; subsystem?: string; dryRun?: boolean; together?: string[]; parent?: string }>(server,
    'sdd_move_spec',
    {
      description: 'Move a component, a type or a group (of any kind) to another subsystem of the bound project with everything that follows it. A component takes the members it owns, its contracts and their implementations (their files move to the new subsystem\'s folder in the nested layout); ids never change, so references by id stay, and what names the OLD subsystem follows: its export entries and lifecycle entrypoints for the moved components, and an L0 re-export from it. A type takes its file, its L1 export entries and every reference qualified by the old subsystem, in either spelling and wherever it stands in a type expression (`old::type` becomes `new::type`, `list<old.type>` becomes `list<new.type>`); omit subsystem to make a type system-level. A GROUP moves with its whole folder (its members and child groups) either to another subsystem (`subsystem`; a components group takes its components, their contracts and implementations; a subsystems group stays at the system) or under another parent group (`parent`; omitted, it becomes top-level in the destination home); every member keeps its id, and a parent that does not exist, lives in another home, holds another kind or would close a loop is refused. Several specs of the same kind move as ONE move with `together` — a connected cluster (a subsystem split) whose edges no single move could keep inside one subsystem: every one is planned, the components are judged together in their new subsystem, and all are written or none. Gated like every write: a move that would create a forbidden doctrine edge, or a cross-subsystem edge into a non-Portal, is refused with the rule\'s own words — naming the collaborators left behind as the `together` list that takes them along — and a curable boundary finding (a direct cross-subsystem edge into a Portal, which a client Adapter or a trustedLink would license) is named among the notices. Refuses, writing nothing: a kind other than component, type or group, a spec that does not exist or lives in another project, a subsystem the bound tree does not have or the one it already lives in, a component a pattern owns (move its owner), a type id the target already holds. With dryRun it answers the plan and the notices, and writes nothing.',
      inputSchema: {
        kind: z.enum(['component', 'type', 'group']).describe('component, type or group'),
        id: z.string().describe('The spec to move (a type by its bare id, or as <subsystem>::<id>)'),
        subsystem: z.string().optional().describe('The subsystem it moves to; omitted for a type made system-level'),
        dryRun: z.boolean().optional().describe('Answer what the move would do — refused exactly as the move would be — and write nothing'),
        together: z.array(z.string()).optional().describe('More specs of the same kind that move with it to the same subsystem, as one move judged together — the collaborators a single move\'s refusal names'),
        parent: z.string().optional().describe('kind group only: the parent group the moved group goes under (a group of the destination home); omitted, the group becomes top-level in the destination home'),
      },
    },
    ({ kind, id, subsystem, dryRun, together, parent }) => {
      try {
        // mcp_orchestrator.moveSpec: through the authoring seam, which judges the moved components together first.
        return json(moveSpec(kind, id, subsystem, dryRun, together, parent));
      } catch (e) {
        return errMessage(e);
      }
    },
  );

  const componentInput = {
        id: z.string().describe('Lowercase identifier for the component'),
        name: z.string().describe('Human-readable display name'),
        description: z.string().describe('Responsibility / internal architecture details'),
        subsystem: z.string().describe('The L1 subsystem ID this component belongs to'),
        group: z.string().optional().describe('A group holding components (sdd_add_group), homed in this subsystem, this component sits in; its files follow. Omitted, the component is in no group'),
        componentType: z.enum(['Portal', 'Orchestrator', 'Supervisor', 'Actor', 'Store', 'Index', 'Query', 'Registry', 'Adapter', 'Observer', 'Repository']).describe('The building block, or the pattern Repository. Specialist and Gateway are retired and cannot be authored: logic is an Orchestrator with a dependencyClass, a gateway is a Portal with the gateway variant'),
        owns: z.array(z.string()).optional().describe('Member block ids privately owned by this component (patterns only)'),
        dependsOn: z.array(z.string()).optional().describe('IDs of other components this collaborates with (facades or standalone blocks)'),
        transport: z.enum(['HTTP', 'gRPC', 'GraphQL', 'MessageBus', 'CLI', 'NamedPipe', 'IPC', 'JSONRPC', 'InProcess', 'Custom']).optional().describe('Expected on every Portal: how callers reach its verbs, one vocabulary with the endpoint discriminator. Network: HTTP, gRPC, GraphQL, MessageBus, Custom. Local: CLI, NamedPipe, IPC, JSONRPC (JSON-RPC over stdio, e.g. a language server or stdio MCP). InProcess: a library (or FFI/DLL with an abi), whose verbs are its contract methods and bind no endpoint.  On an Adapter, optional: the transport it calls its target Portal over — omit it and it is taken from the Portals its dependsOn names when they share one; a stated one that differs from the target\'s is ADAPTER_TRANSPORT_MISMATCH. OMIT IT on any other componentType — passing it there is refused at the write (UNEXPECTED_PORTAL_FIELD), nothing is saved.'),
        abi: z.string().optional().describe('Portal-only, InProcess only: how a foreign language links this library — "c" (a C-ABI shared library, DLL or FFI) or "wasm" (a WebAssembly component). Omit for a native API in the project\'s targetLanguage.'),
        invokedBy: z.object({
          kind: z.enum(['entry', 'runtime']).describe('entry (a Portal only): callers outside the design reach every verb of this Portal over its transport. runtime (any component): the process\'s own runtime invokes every method (a composition root, scheduler, framework callback); a method\'s own invokedBy replaces it'),
          caller: z.string().optional().describe('WHO calls it and from where, as reviewable prose (e.g. "Browsers and mobile clients of the shop") — missing or placeholder-thin prose is INVOKED_BY_UNDESCRIBED'),
          scope: z.enum(['outside', 'network']).optional().describe('Network transports only: where the callers come from — outside the innermost declared network (the default) or inside it (sibling services). Refused on a local or in-process transport'),
          planned: z.boolean().optional().describe('true while the caller is planned, not built yet: the declaration still reaches every method, and ENTRY_CALLER_PLANNED (a notice) says so until the flag is dropped'),
        }).strict().optional().describe('The declaration every method inherits. On a Portal: the entry, declared ONLY when callers outside the design reach it (a verb may override just the scope). On any component: kind runtime, when the process\'s own runtime calls its methods and no modelled component does. Never defaulted: a blanket entry the author did not decide would hide unreached verbs. Omit it when modelled callers reach the verbs.'),
        basePath: z.string().optional().describe('Portal-only: base path/prefix all the portal\'s endpoints mount under. OMIT IT on any other componentType — passing it there is refused at the write (UNEXPECTED_PORTAL_FIELD), nothing is saved.'),
        dispatch: z.array(z.object({
          capability: z.string().describe('Capability name exactly as dispatched at runtime (e.g. "shadow_module.get")'),
          component: z.string().describe('Component id serving this capability (must also appear under dependsOn/owns)'),
          method: z.string().describe('Method name on the serving component\'s interface'),
          description: z.string().optional(),
          scopes: z.array(z.string().min(1)).optional().describe('The scopes (or roles) a caller\'s credential must grant to reach this capability, as a verb\'s contract method states them; each must be one a scheme that runs for the capability lists (SCOPE_UNDECLARED, judged by validate)'),
        }).strict()).optional().describe('Portal-only: capability → component.method dispatch table for generic-handle portals. Gives the reachability walker real edges and is validated against target interfaces (UNSERVED_CAPABILITY). Each entry may state the scopes its capability requires.'),
        guards: z.array(z.object({
          component: z.string().min(1).describe('The guard component: an Orchestrator of the guard variant this Portal names in dependsOn (GUARD_NOT_A_GUARD), in this Portal\'s subsystem'),
          method: z.string().min(1).describe('The method on the guard\'s contract that runs for each request (GUARD_METHOD_UNKNOWN)'),
          auth: PortalAuthSchema.optional().describe('When the guard authenticates: its scheme, OpenAPI-shaped as a Portal\'s auth (tokenAudience: the audience a token must carry; scopes: the scopes or roles it offers). A verb\'s security is the schemes of the authenticating guards that run for it, else the Portal\'s auth'),
          verbs: z.array(z.string().min(1)).optional().describe('The Portal verbs (or, on a generic dispatch Portal, capabilities) this guard runs for; omitted, every one (GUARD_VERB_UNKNOWN)'),
        }).strict()).optional().describe('Portal-only: the ordered request pipeline every request passes before dispatch, stored in the order given; each guard admits, rejects or annotates and never dispatches, and runs once (GUARD_DUPLICATE). An abstract Portal takes none (ABSTRACT_PORTAL_BINDS); on any other component it is refused (UNEXPECTED_PORTAL_FIELD). sdd_update_spec addresses a guard by component and method: restate the whole list to reorder it'),
        errors: z.array(z.object({
          code: z.string().min(1).describe('A value of the failure type E of a verb\'s (a capability\'s, a guard\'s) result<T, E>: an enum value, or a kinded value-object\'s discriminator value (ERROR_CODE_UNKNOWN)'),
          status: z.union([z.string().min(1), z.number()]).describe('The status it answers with on the Portal\'s transport: an HTTP status 400-599, a gRPC status name, a JSON-RPC error code, a CLI exit code 1-255 (ERROR_MAPPING_TRANSPORT on any other transport); stored as text'),
          description: z.string().optional().describe('What the failure means to a caller, carried into the exported response'),
        }).strict()).optional().describe('Portal-only: the failure mapping, each failure value mapped once (ERROR_CODE_DUPLICATE); a value no entry maps answers the transport\'s default failure (ERROR_UNMAPPED, a notice). An abstract Portal takes none; on any other component it is refused (UNEXPECTED_PORTAL_FIELD). sdd_update_spec addresses an entry by code'),
        settings: z.array(z.object({
          name: z.string().min(1).describe('An identifier in the project\'s method casing, unique within the component — never the platform\'s spelling (DATABASE_URL), which is an implementation\'s settingBindings (SETTING_NAME_INVALID, SETTING_NAME_DUPLICATE)'),
          type: z.string().min(1).describe('A primitive scalar (string, int, float, bool, bytes, date, datetime, duration), a named scalar or an enum; an own type that is anything else is refused (SETTING_TYPE_NOT_SCALAR)'),
          default: z.string().optional().describe('The value when none is given, in the type\'s literal form (a duration as 500ms, 30s, 5m, 2h; an enum\'s value name) — SETTING_DEFAULT_INVALID otherwise. Omitted: the setting is required'),
          check: z.string().optional().describe('Prose: what makes a value valid, checked at start-up'),
          secret: z.boolean().optional().describe('The value is a secret: never logged, read through a secrets port when the project has one (a default beside it is SETTING_SECRET_DEFAULT)'),
          description: z.string().optional().describe('What the setting is for'),
        }).strict()).optional().describe('The settings this component receives when it is built: the composition root reads each value and hands it in, and only this component receives it. A setting many components need is declared once on a shared Adapter; pure logic takes none (SETTING_ON_PURE_LOGIC). Steps and step-less methods cite them by name; an unused one is SETTING_UNUSED'),
        durability: z.enum(['ram-projection', 'durable', 'read-through', 'cache']).optional().describe('Store-only — OMIT IT on any other componentType, where it is refused at the write (DURABILITY_ON_NON_STORE) and nothing is saved. Every Store should declare one (MISSING_DURABILITY): durable = persisted RAM projection (hydration read-back from a lifecycle init entrypoint required — MISSING_HYDRATION); read-through = persisted with no RAM copy (every read is the read-back, hydration exempt); ram-projection = rebuilt not restored; cache = evictable loss-safe memo state.'),
        dependencyClass: z.enum(['pure', 'read']).optional().describe('Orchestrator-only — OMIT IT on any other componentType, where it is refused at the write (DEPENDENCY_CLASS_ON_NON_ORCHESTRATOR) and nothing is saved. Declares what logic may depend on, enforced as a Store\'s durability is (DEPENDENCY_CLASS_VIOLATION): pure = depends only on pure Orchestrators (a computation over the values it is handed, e.g. an arbiter or codec); read = also on read Orchestrators, Repositories, Indexes and Adapters, never calling their write methods; unset = a workflow.'),
        emits: z.array(z.object({
          topic: z.string().describe('Topic/channel name exactly as used on the bus'),
          event: z.string().optional().describe('Optional event name within the topic (informational; pairing is by topic)'),
          description: z.string().optional(),
        }).strict()).optional().describe('Topics this component publishes — every emitted topic needs a subscriber somewhere in the tree (UNCONSUMED_TOPIC).'),
        subscribesTo: z.array(z.object({
          topic: z.string().describe('Topic/channel name exactly as used on the bus'),
          event: z.string().optional(),
          description: z.string().optional(),
        }).strict()).optional().describe('Topics this component consumes (typical on Observers) — every subscription needs an emitter somewhere in the tree (UNSOURCED_SUBSCRIPTION).'),
        ext: z.record(z.string(), z.unknown()).optional().describe('Opaque pack/tool extension data (namespaced keys, e.g. "mypack:priority") — preserved verbatim, never validated or interpreted by the core'),
        variant: z.string().optional().describe('A declared specialization of the componentType, e.g. "gateway" on a Portal that authenticates, authorizes, validates or rate-limits before it dispatches (UNKNOWN_VARIANT / VARIANT_BASE_MISMATCH). Omitted on a re-authoring, the stored variant is carried; sdd_update_spec {"unset": ["variant"]} removes it'),
    abstract: z.boolean().optional().describe('true marks an ABSTRACTION: a component whose contract several OTHER components implement (their contracts declare `implements` on it) and callers depend on instead of an implementer. Abstractions chain (an abstraction\'s own contract may implement abstractions, each level a complete contract), a concrete component is never implemented, and one implemented from another subsystem is published with role implement (ABSTRACTION_UNPUBLISHED). Allowed on every block but an Observer, a pattern (Repository) and a UI block (ABSTRACT_NOT_ALLOWED). An abstract Portal states no transport, endpoints, auth, basePath, dispatch or entry (ABSTRACT_PORTAL_BINDS) and an abstract Store no durability: each implementer binds its own. Never defaulted; omitted on a re-authoring, the stored mark is carried, and sdd_update_spec {"unset": ["abstract"]} removes it'),
    status: statusInput,
  };
  const componentInputFields = Object.keys(componentInput);

  reg<{ id: string; name: string; description: string; subsystem: string; group?: string; componentType: 'Portal' | 'Orchestrator' | 'Supervisor' | 'Actor' | 'Store' | 'Index' | 'Query' | 'Registry' | 'Adapter' | 'Observer' | 'Repository'; owns?: string[]; dependsOn?: string[]; transport?: Transport; abi?: string; invokedBy?: { kind: 'entry'; caller?: string; scope?: 'outside' | 'network' }; basePath?: string; dispatch?: { capability: string; component: string; method: string; description?: string; scopes?: string[] }[]; guards?: PortalGuard[]; errors?: { code: string; status: string | number; description?: string }[]; settings?: SettingDeclaration[]; durability?: 'ram-projection' | 'durable' | 'read-through' | 'cache'; dependencyClass?: 'pure' | 'read'; emits?: { topic: string; event?: string; description?: string }[]; subscribesTo?: { topic: string; event?: string; description?: string }[]; ext?: Record<string, unknown>; variant?: string; abstract?: boolean; status?: StatedStatus }>(server,
    'sdd_add_component',
    {
      description: 'Add an L2 Component under a subsystem. A Portal states its `transport` (the retired portalType and listener `mounts` are no longer accepted), an `abi` only when it is InProcess, and, only when callers outside the design reach it, a Portal-level `invokedBy` entry with its scope; the tool never defaults an entry, because a blanket entry the author did not decide would hide unreached verbs. componentType is a building block (Portal, Orchestrator, Supervisor, Actor, Store, Index, Query, Registry, Adapter, Observer) or the pattern Repository. Specialist and Gateway are retired (STEREOTYPE_RETIRED) and cannot be authored: logic is an Orchestrator with a dependencyClass (pure | read; unset = a workflow), and a gateway is a Portal with the gateway variant (state `variant: gateway` here). Patterns set "owns" (their private member blocks); all components set "dependsOn" (collaborators — facades or standalone blocks). Held/persisted state (configs, permissions, sessions, caches): the default is one Store (read logic and workflows may depend on it directly); add a Repository (owning the Store, optional Indexes kept in memory with no IO, Queries, a backend Adapter) only when lookups or a backend are worth keeping private behind one facade. Never hold state as fields inside an Orchestrator because a Store link was refused. Re-running it on an existing id RE-AUTHORS it: the fields above are replaced (an omitted array is CLEARED), while lint.allow, a Portal\'s auth, patterns and externalLinks — and a variant this input leaves out — are carried forward; edit those with sdd_update_spec. A component may state `abstract: true` to be an abstraction several other components implement; abstractions chain, an abstraction\'s own contract implementing abstractions in turn (Animal, Dog, GoldenRetriever), each one a complete contract that declares every method of what it implements, and a concrete component is never implemented, so there is no class inheritance; an abstraction implemented from another subsystem is published by its own subsystem with role implement (ABSTRACTION_UNPUBLISHED otherwise). A component may declare the `settings` it receives when it is built (name, type, default, check, secret, description), each typed by a primitive scalar, a named scalar or an enum — an own type that is anything else is refused (SETTING_TYPE_NOT_SCALAR); another project\'s type is judged by its producer. A Portal may declare its `guards` (component, method, auth?, verbs?), the ordered request pipeline stored in the order given, each naming a guard-variant Orchestrator it depends on, and its `errors` (code, status, description?), its verbs\' and guards\' failure values mapped to transport statuses; both are Portal-only (UNEXPECTED_PORTAL_FIELD elsewhere). A dispatch entry may state the `scopes` its capability requires. The stored status is kept unless this input states a higher one. The answer carries a write receipt as structured content beside the sentence — the status written, whether a spec already held the id, and every gate notice the write raised, each as its own entry.',
      inputSchema: componentInput,
      outputSchema: specWriteReceiptOutput,
    },
    ({ id, name, description, subsystem, group, componentType, owns, dependsOn, transport, abi, invokedBy, basePath, dispatch, guards, errors, settings, durability, dependencyClass, emits, subscribesTo, ext, variant, abstract, status }) => {
      try {
        // A scope says where a NETWORK verb's callers come from; on a local or
        // in-process transport no network is crossed, so it is refused here
        // rather than written (ENTRY_SCOPE_NOT_NETWORK on a hand edit).
        if (invokedBy?.scope !== undefined && transport !== undefined && transportKind(transport) !== 'network') {
          return errText(`Component "${id}": an entry scope applies only to a network transport, and "${transport}" is ${transportKind(transport)} — drop the scope.`);
        }
        // mcp_orchestrator.addComponent steps 1-2: an Adapter that states no
        // transport takes its target Portals' when they share one — it calls
        // their verbs over it (ADAPTER_TRANSPORT_MISMATCH guards a stated one).
        let inferredTransport: Transport | undefined;
        if (componentType === 'Adapter' && transport === undefined) {
          const portals = (dependsOn ?? []).map((dep) => loadComponentSpec(dep)).filter((c): c is ComponentSpec => c?.componentType === 'Portal' && c.transport !== undefined);
          const kinds = [...new Set(portals.map((p) => p.transport!))];
          if (kinds.length === 1) inferredTransport = kinds[0];
        }
        const statedTransport = transport ?? inferredTransport;
        // Step 3: the restatement. Re-adding an
        // existing component used to erase everything this input cannot express
        // — lint.allow above all, whose only symptom is the suppressed warning
        // silently coming back — so the seam carries it, and says so.
        const restatement: SpecRestatement = {
          kind: 'component',
          spec: {
            id,
            name,
            description,
            subsystem,
            ...(group ? { group } : {}),
            componentType,
            owns: owns ?? [],
            dependsOn: dependsOn ?? [],
            ...(statedTransport ? { transport: statedTransport } : {}),
            ...(abi ? { abi } : {}),
            ...(invokedBy ? { invokedBy } : {}),
            ...(basePath ? { basePath } : {}),
            ...(dispatch ? { dispatch } : {}),
            ...(guards ? { guards } : {}),
            ...(errors ? { errors: errors.map((e) => ({ ...e, status: String(e.status) })) } : {}),
            ...(settings ? { settings } : {}),
            ...(durability ? { durability } : {}),
            ...(dependencyClass ? { dependencyClass } : {}),
            ...(emits ? { emits } : {}),
            ...(subscribesTo ? { subscribesTo } : {}),
            ...(ext ? { ext } : {}),
            ...(variant ? { variant } : {}),
            ...(abstract ? { abstract } : {}),
          } as unknown as ComponentSpec,
          // A variant or an abstract mark left out is carried, as a variant always was; stated, it is replaced.
          fields: componentInputFields.filter((field) => (field !== 'variant' || variant !== undefined) && (field !== 'abstract' || abstract !== undefined)),
          status,
        };
        // Step 2: the seam requires the subsystem and judges the candidate —
        // carried fields included, so retyping a Portal carries its `auth` into
        // the judgement — before anything reaches disk. Step 3: the receipt.
        const receipt = writeSpec(restatement);
        const inferred = inferredTransport ? ` Its transport, ${inferredTransport}, was taken from the Portal it calls (an Adapter calls its target's verbs over the target's transport).` : '';
        return writeReceipt(
          `Successfully ${receipt.replacedExisting ? 're-authored' : 'added'} L2 Component Spec "${name}" (${id}, ${componentType}).${inferred}`,
          receipt,
          inferred.trim(),
        );
      } catch (e) {
        return errMessage(e);
      }
    },
  );

  // One structured parameter, the shape a contract method, a type method and a
  // signature type all state their params in.
  const methodParamItem = z.object({
    name: z.string(),
    type: z.string().describe(TYPE_REF_GRAMMAR('The parameter\'s type')),
    description: z.string().optional(),
    optional: z.boolean().optional().describe(
      'Whether the parameter may be OMITTED by a caller. It is not nullability: a parameter that must be '
      + 'passed but may be passed as nothing is a required parameter whose type says so — "ProjectConfig?". '
      + 'Say whichever is true; they are different contracts (both together: may be left out, and may be none).',
    ),
  }).strict();

  const interfaceMethodShape = {
          name: z.string(),
          description: z.string(),
          signature: z.string().optional().describe(
            'Prose signature — only for a method WITHOUT params. With params the server derives and writes the text '
            + '(`name(a: T, b?: U): R`) and ignores this one (a notice names one that differed); a method with a signatureFrom states none.',
          ),
          returns: z.string().optional().describe(TYPE_REF_GRAMMAR('The type the method answers with. Required unless signatureFrom is set, whose source supplies it')),
          signatureFrom: z.string().min(1).optional().describe(
            'Take this method\'s params and returns from ONE source instead of stating them: a signature type id '
            + '(`billing.change_listener`, `alias::name`) or a contract method `component.method` whose component this one '
            + 'names in dependsOn or owns (no chains). State it ALONE — params or returns beside it are refused '
            + '(SIGNATURE_SOURCE_RESTATED). A value that names both a method and a signature type is ambiguous: qualify it.',
          ),
          params: z.array(methodParamItem).optional().describe('Structured parameters — authoritative for type checking, and the signature text is derived from them. Strongly preferred.'),
          guarantees: z.array(z.string().min(1)).optional().describe('Semantic guarantees the method promises (combinable); any guarantee a narrative step asserts must be declared here. Builtin tokens: idempotent | atomic | transactional | exactly-once; extension packs may declare more (any other token is UNKNOWN_GUARANTEE)'),
          effect: MethodEffectSchema.optional().describe('What the method does to the component\'s held state, and whether it reaches outside the process: none computes over its arguments only (the one effect pure logic may call on a library); io reaches files, the network, the clock or randomness; read observes held state; write modifies an entity\'s domain fields; lifecycle creates, destroys, or (un)registers an entity\'s existence or membership without modifying its fields, and calls only read and lifecycle methods (LIFECYCLE_CALLS_WRITE). Required on a durable Store\'s contract methods so the durability round-trip rule can pair mutations with hydration read-backs; a Supervisor may call a data component it does not own only through read and lifecycle methods (SUPERVISOR_WRITE_SHORTCUT)'),
          invokedBy: z.object({
            kind: z.enum(['entry', 'runtime']).describe('entry: callers outside the design reach this Portal verb over the Portal\'s transport (a Portal only; under a Portal-level entry, a verb\'s own overrides just the scope). runtime: the process\'s own runtime invokes it: a composition root, scheduler, signal or shutdown hook, framework callback. The retired kinds external and sibling-subsystem are no longer accepted'),
            caller: z.string().optional().describe('WHO invokes it and when, as reviewable prose — missing or placeholder-thin prose is INVOKED_BY_UNDESCRIBED'),
            scope: z.enum(['outside', 'network']).optional().describe('entry on a network transport only: outside (the default) or network (sibling services inside the innermost declared network)'),
            planned: z.boolean().optional().describe('true while the caller is planned, not built yet: the method still counts as reached, and ENTRY_CALLER_PLANNED (a notice) says so until the flag is dropped'),
          }).strict().optional().describe('Typed acknowledgment of a real caller OUTSIDE the modeled narrative graph. Unused-detection seeds the method as an entrypoint so reachability propagates through its narrative (unlike lint.allow); a runtime method the internal walk already reaches is flagged stale (INVOKED_BY_REDUNDANT). Prefer a `register` narrative step when the wiring is internal.'),
          findings: z.array(z.object({
            code: z.string().describe('UPPER_SNAKE finding code, unique within the method; a pack\'s codes carry the pack prefix (<PACK>_<CODE>)'),
            severity: z.enum(['error', 'warning', 'notice']).describe('Default severity, before project severity overrides and draft-context downgrades. A notice is reported but never fails the gate'),
            summary: z.string().describe('One line saying what the finding means'),
          }).strict()).optional().describe('The finding codes this method can report, each with its default severity and summary. Each declared code must be anchored in the method\'s source file, as a string literal or a property-access name (UNREALIZED_FINDING). A code is declared once per method; sdd_update_spec upserts and deletes findings by code.'),
          ext: z.record(z.string(), z.unknown()).optional().describe('Opaque pack/tool extension data for this method (namespaced keys) — preserved verbatim'),
          scopes: z.array(z.string().min(1)).optional().describe('A Portal verb\'s required scopes (or roles): each must be one a scheme that runs for the verb lists — an authenticating guard\'s auth, else the Portal\'s auth (SCOPE_UNDECLARED, judged by validate, never refused here)'),
          deadline: z.object({
            policy: z.enum(['required', 'optional', 'none']).describe('required: every caller passes a deadline; optional: a caller may; none: the method takes none'),
            limit: z.string().optional().describe('The longest deadline a caller may grant, a duration literal (500ms, 30s, 5m, 2h); refused unless a duration literal, and refused beside policy none'),
          }).strict().optional().describe('The method\'s deadline, a property of the method never carried by a signatureFrom. How a language carries it is the code\'s business: never state a token, context or timeout parameter (RUNTIME_MECHANIC_IN_CONTRACT, DEADLINE_RESTATED)'),
  };
  const interfaceMethodInputFields = Object.keys(interfaceMethodShape);
  const interfaceInput = {
    id: z.string().describe('Lowercase identifier prefixed with "i", e.g. "istorage"'),
    name: z.string().describe('Human-readable contract name'),
    description: z.string().describe('Contract description and obligations'),
    component: z.string().describe('The L2 component ID this interface belongs to'),
    implements: z.union([z.string().min(1), z.array(z.string().min(1))]).optional().describe('The abstractions this contract realizes: one entry or a list, each a local abstract component id (IMPLEMENTS_NOT_ABSTRACT when it names none; a concrete component is never implemented; a local entry is a component reference, followed by a rename of the abstraction) or alias::name, another project\'s export entry with role implement (a trait, callback or webhook contract). An abstraction\'s own contract may list implements too, so abstractions chain, each level declaring every method itself (a path returning to its start is ABSTRACTION_CYCLE). Declare every method of each here with the same signature (IMPLEMENTS_MISMATCH), with an effect and a dependencyClass no wider than theirs (IMPLEMENTS_EFFECT_WIDER); the methods count as reached when the abstraction\'s are. Implementing several is legal but the exception (ABSTRACTION_MULTIPLE)'),
    omits: z.array(z.object({
      method: z.string().min(1).describe('The name of a method the implemented Portal abstraction declares'),
      reason: z.string().min(1).describe('Why this transport does not serve it, for example that streaming has no form on a command line'),
    }).strict()).optional().describe('Only on a concrete Portal contract that implements a Portal abstraction, directly or through a chain: the verbs this transport deliberately does not serve, each with a reason (an abstract Portal never omits). A verb left out and not listed is IMPLEMENTS_MISMATCH; omits anywhere else is OMISSION_NOT_ALLOWED'),
    methods: z.array(z.object(interfaceMethodShape).strict()).optional().describe('List of method signature contracts'),
    status: statusInput,
  };
  const interfaceInputFields = Object.keys(interfaceInput);

  reg<{ id: string; name: string; description: string; component: string; methods?: { name: string; description: string; signature?: string; returns?: string; signatureFrom?: string; params?: { name: string; type: string; description?: string; optional?: boolean }[]; guarantees?: string[]; effect?: 'none' | 'read' | 'write' | 'lifecycle' | 'io'; invokedBy?: { kind: 'entry' | 'runtime'; caller?: string; scope?: 'outside' | 'network' }; findings?: { code: string; severity: 'error' | 'warning'; summary: string }[]; ext?: Record<string, unknown>; scopes?: string[]; deadline?: DeadlineDeclaration }[]; implements?: string | string[]; omits?: { method: string; reason: string }[]; status?: StatedStatus }>(server,
    'sdd_define_interface',
    {
      description: 'Define an L3 Contract / Interface with method signatures for a component. Each method states its signature ONE of three ways: structured `params` with `returns` (strongly preferred — authoritative for type checking, and the signature text is then DERIVED and written by the server; a text you pass is ignored and a notice names one that differed), a `signatureFrom` naming its source — a signature type, or `component.method` along a dependsOn/owns edge, or, on an implementer, a method of an abstraction it implements, directly or through a chain — with neither params nor returns (both together are refused, SIGNATURE_SOURCE_RESTATED; a source never chains: name the level that states the signature), or, for a method without params, a prose `signature` with `returns`. The contract may state `implements`, a list of the abstractions it realizes: each a local abstract component id, or `alias::name` for another project\'s extension point (a single string is read as a one-element list; a concrete component is never implemented). An abstraction\'s own contract may implement abstractions too, and is then exploded: it declares every method of each itself, so each abstraction is one complete contract and nothing inherits, and a path that returns to its start is ABSTRACTION_CYCLE. On a concrete Portal that implements a Portal abstraction, directly or through a chain, `omits` states the verbs this transport deliberately does not serve, each with a reason (an abstract Portal never omits). A method declares the finding codes it reports in `findings` ({code, severity, summary}); each code must be anchored in the method\'s source file, as a string literal or a property-access name (UNREALIZED_FINDING). A method may state its `deadline` ({policy: required | optional | none, limit?: a duration literal such as 30s}), which a signatureFrom never carries; a limit that is no duration literal is refused, and so is a limit beside policy none. A Portal verb may state its `scopes`, each one a scheme that runs for the verb lists (SCOPE_UNDECLARED, judged by validate). Re-defining an existing id REPLACES the method list: a method left out of the input is REMOVED (and reported); spec-level lint/ext and each method\'s endpoint binding are carried forward, and the stored status is kept unless this input states a higher one. The answer carries a write receipt as structured content beside the sentence — the status written, whether a spec already held the id, and the notices a restatement raised, each as its own entry.',
      inputSchema: interfaceInput,
      outputSchema: specWriteReceiptOutput,
    },
    ({ id, name, description, component, implements: implementsPoint, omits, methods, status }) => {
      try {
        // mcp_orchestrator.defineInterface step 1: the restatement. The input
        // cannot express spec-level lint/ext or a method's endpoint binding
        // (sdd_set_endpoints), and may omit a method's ext: the seam carries
        // those at BOTH levels, keyed off this input's own field lists.
        const restatement: SpecRestatement = {
          kind: 'interface',
          spec: { id, name, description, component, ...(implementsPoint ? { implements: typeof implementsPoint === 'string' ? [implementsPoint] : implementsPoint } : {}), ...(omits?.length ? { omits } : {}), methods: methods ?? [] } as unknown as InterfaceSpec,
          fields: interfaceInputFields,
          memberFields: interfaceMethodInputFields,
          status,
        };
        // Step 2: through the seam, which requires the component, names every
        // method the restatement removed, and reports the tests a changed or
        // removed method invalidated. Step 3: the receipt.
        const receipt = writeSpec(restatement);
        return writeReceipt(
          `Successfully ${receipt.replacedExisting ? 're-authored' : 'defined'} L3 Interface Contract "${name}" (${id}).`,
          receipt,
        );
      } catch (e) {
        return errMessage(e);
      }
    },
  );

  /** The endpoint vocabulary a binding is stored in: every transport but InProcess, whose verbs bind none. */
  type StoredTransport = EndpointTransport;
  // One generic tool for ALL public-facing wire endpoints — HTTP, gRPC, GraphQL,
  // MessageBus, NamedPipe, IPC, CLI, JSONRPC, Custom — binding each interface method to a
  // concrete `endpoint`. This is what a Portal needs to satisfy the gate's
  // MISSING_ENDPOINT / ENDPOINT_TRANSPORT_MISMATCH rules. Run it after
  // sdd_define_interface (the methods must already exist).
  reg<{ interface: string; endpoints: Array<{ method: string; transport: 'HTTP' | 'gRPC' | 'GraphQL' | 'MessageBus' | 'NamedPipe' | 'IPC' | 'CLI' | 'JSONRPC' | 'Custom'; httpMethod?: string; path?: string; status?: number; service?: string; rpcMethod?: string; operation?: string; field?: string; topic?: string; event?: string; queue?: string; direction?: string; pipe?: string; channel?: string; command?: string; jsonRpcMethod?: string; address?: string }>; dryRun?: boolean; search?: string[] }>(server,
    'sdd_set_endpoints',
    {
      description: 'Bind concrete wire endpoints to existing L3 interface methods, for a Portal whose transport requires them (every transport but InProcess and Custom). Pick the Portal\'s own `transport` and fill that transport\'s address fields — for HTTP the verb, the path and, optionally, the success `status` (a 2xx or 3xx code: 202 Accepted, a redirect, a 201 for a workflow verb) the operation answers with, which the OpenAPI export uses in place of its convention. A binding for an InProcess Portal is refused: its verbs are its contract methods. Run after sdd_define_interface. Written through the authoring seam as one gated delta, and answered with the change report — every binding set or changed, or that nothing changed — as structured content beside the sentence. A binding that MOVES a route a consumer reaches through an export names, as a rename or a removal does, the public names publishing it and the consumers it breaks (published, breaks, rerouted): a client that spells the old route breaks until it follows.',
      inputSchema: {
        interface: z.string().describe('The L3 interface ID (e.g. "ibilling-gateway")'),
        endpoints: z.array(z.object({
          method: z.string().describe('The NAME of the interface method to bind (not the HTTP verb)'),
          transport: z.enum(['HTTP', 'gRPC', 'GraphQL', 'MessageBus', 'NamedPipe', 'IPC', 'CLI', 'JSONRPC', 'Custom']).describe('Wire protocol; must be the Portal\'s own transport. Any other transport is refused, naming the Portal\'s'),
          httpMethod: z.enum(['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS', 'HEAD']).optional().describe('HTTP: verb'),
          path: z.string().optional().describe('HTTP: route path, e.g. "/v1/checkout"'),
          status: z.number().int().min(200).max(399).optional().describe('HTTP: the success status the operation answers with when it is not the verb\'s convention — 202 Accepted, a 3xx redirect, a 201 for a workflow verb that files something. The OpenAPI export uses it; omitted, the export answers 204 for a method returning nothing, 201 for a POST that creates, else 200'),
          service: z.string().optional().describe('gRPC: service name'),
          rpcMethod: z.string().optional().describe('gRPC: rpc method name'),
          operation: z.enum(['query', 'mutation', 'subscription']).optional().describe('GraphQL: operation kind'),
          field: z.string().optional().describe('GraphQL: root field name'),
          topic: z.string().optional().describe('MessageBus: topic'),
          event: z.string().optional().describe('MessageBus: event name'),
          queue: z.string().optional().describe('MessageBus: optional queue/consumer group'),
          direction: z.enum(['subscribe', 'publish']).optional().describe('MessageBus: subscribe (default) or publish'),
          pipe: z.string().optional().describe('NamedPipe: pipe name, e.g. "\\\\.\\pipe\\gk-events"'),
          channel: z.string().optional().describe('IPC: channel name'),
          command: z.string().optional().describe('CLI: command/subcommand'),
          jsonRpcMethod: z.string().optional().describe('JSONRPC: the JSON-RPC method name'),
          address: z.string().optional().describe('Custom: free-form address'),
        }).strict()).describe('One binding per method'),
        dryRun: z.boolean().optional().describe('Answer the change report the binding would give — the gate (a route another method binds is refused) and the writer\'s parse included — and write nothing'),
        search: z.array(z.string()).optional().describe('Folders to scan for consumer checkouts outside the family, read when a binding moves a route: the move names the consumers it breaks, as a rename does'),
      },
      outputSchema: specChangeReportOutput,
    },
    ({ interface: interfaceId, endpoints, dryRun, search }) => {
      try {
        // mcp_orchestrator.setEndpoints step 1: the contract the bindings attach to.
        const intf = loadInterfaceSpec(interfaceId);
        if (!intf) return errText(absentTargetRefusal('interface', interfaceId, 'sdd_set_endpoints'));
        // Step 2: the Portal the contract belongs to, and its own transport.
        const owner = intf.component ? loadComponentSpec(intf.component) : null;
        if (owner?.componentType === 'Portal' && owner.transport === 'InProcess') {
          return errText(`Interface "${interfaceId}" belongs to "${owner.id}", an InProcess Portal: its verbs are its contract methods and bind no endpoint.`);
        }
        const implied = owner?.componentType === 'Portal' && owner.transport && transportRequiresEndpoint(owner.transport)
          ? owner.transport
          : undefined;

        const buildRaw = (e: typeof endpoints[number], transport: StoredTransport): Record<string, unknown> => {
          switch (transport) {
            case 'HTTP':       return { transport: 'HTTP', method: e.httpMethod, path: e.path, ...(e.status !== undefined ? { status: e.status } : {}) };
            case 'gRPC':       return { transport: 'gRPC', service: e.service, method: e.rpcMethod };
            case 'GraphQL':    return { transport: 'GraphQL', operation: e.operation, field: e.field };
            case 'MessageBus': return { transport: 'MessageBus', topic: e.topic, event: e.event, queue: e.queue, direction: e.direction ?? 'subscribe' };
            case 'NamedPipe':  return { transport: 'NamedPipe', pipe: e.pipe };
            case 'IPC':        return { transport: 'IPC', channel: e.channel };
            case 'CLI':        return { transport: 'CLI', command: e.command };
            case 'JSONRPC':    return { transport: 'JSONRPC', method: e.jsonRpcMethod };
            case 'Custom':     return { transport: 'Custom', address: e.address };
          }
        };

        // Step 2: every binding checked at the door — a method the contract does
        // not declare (a delta would add a bare method under that name) or an
        // endpoint the schema rejects refuses the whole write.
        const bound: string[] = [];
        const methods: { name: string; endpoint: Endpoint }[] = [];
        for (const e of endpoints) {
          const m = intf.methods.find(x => x.name === e.method);
          if (!m) return errText(`Method "${e.method}" not found on interface "${interfaceId}". Define it via sdd_define_interface first.`);
          // Step 3: the binding's transport is the Portal's own, or it is refused.
          const transport: StoredTransport = e.transport;
          if (implied && transport !== implied) {
            return errText(
              `Method "${e.method}": transport "${e.transport}" does not match ${owner!.id}'s transport `
              + `"${implied}". Bind it as "${implied}", or change the Portal's transport.`,
            );
          }
          const parsed = EndpointSchema.safeParse(buildRaw(e, transport));
          if (!parsed.success) {
            const detail = parsed.error.issues.map(i => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
            return errText(`Invalid ${transport} endpoint for method "${e.method}": ${detail}`);
          }
          methods.push({ name: e.method, endpoint: parsed.data as Endpoint });
          bound.push(`${e.method}→${transport}`);
        }
        // Step 4: the consumers, before anything moves — only when a binding
        // replaces a route the contract already states.
        const holdsRoute = (name: string): boolean => intf.methods.find((x) => x.name === name)?.endpoint !== undefined;
        const consumers = methods.some((m) => holdsRoute(m.name)) ? externalConsumers(search?.map((d) => path.resolve(getProjectRoot(), d))) : [];
        // Step 5: one delta naming each method with its endpoint, through the
        // authoring seam.
        const report = updateSpecGated('interface', interfaceId, { methods }, dryRun, 'sdd_set_endpoints');
        // Step 6: a route a published method held that the write moved breaks
        // every consumer whose client spells it, as a rename does: the public
        // names publishing it, and the consumers reaching it there.
        const rerouted = methods.filter((m) => holdsRoute(m.name)
          && report.changes.some((c) => c.path === `methods.${m.name}.endpoint` || c.path.startsWith(`methods.${m.name}.endpoint.`))).map((m) => m.name);
        if (rerouted.length > 0) {
          const published = publishedUsesOf([], rerouted.map((m) => `${interfaceId}.${m}`));
          if (published.length > 0) {
            report.published = published;
            report.rerouted = true;
            const breaks = consumers.map((c) => narrowedToUses(c, published)).filter((c): c is ExternalConsumer => c !== null);
            if (breaks.length > 0) report.breaks = breaks;
          }
        }
        // Step 7: the change report.
        return structured(
          `${dryRun ? 'Would bind' : 'Bound'} ${bound.length} endpoint(s) on "${interfaceId}": ${bound.join(', ')}.\n${renderChangeReport(report)}`,
          report,
          writeMessage(report),
        );
      } catch (e) {
        return errMessage(e);
      }
    },
  );

  const stepNo = () => z.number().int().positive();
  const labelRef = () => z.string().min(1);
  const narrativeStepInput = z.object({
    stepNumber: stepNo().optional().describe('Defaults to the 1-based array position — jump fields reference these numbers'),
    label: labelRef().optional().describe('Optional symbolic anchor for this step (unique per narrative). Every jump-by-number field has a *Label twin resolved against these anchors at write time — prefer labels over hand-counted step numbers'),
    title: z.string().max(80, 'A step title is at most 80 characters').regex(/^[^\r\n]*$/, 'A step title is one line: no line break').optional().describe('Optional one-line name for this step (at most 80 characters, no line break): the flowchart box shows it in place of the text of the step itself. A call step title says why the caller calls and what it does with the answer, never what the callee does (that is the description of the callee contract)'),
    description: z.string(),
    type: z.enum(['local', 'call', 'dispatch', 'register', 'branch', 'switch', 'loop', 'try', 'parallel', 'jump', 'return', 'throw']),
    targetComponent: z.string().optional().describe('call/register/dispatch: L2 component id (for dispatch, the Portal routed through)'),
    targetMethod: z.string().optional().describe('call/register: method name on the target. A register step hands the target method to the runtime as a callback (timer, event listener, shutdown hook): reachability follows the edge, but it is never an invocation — exempt from call-graph conformance, call-cycle detection, and the durability boot walk'),
    auth: z.object({ from: z.string(), note: z.string().optional() }).strict().optional().describe('call/dispatch: the credential this step presents to an AUTHED callee Portal and WHERE it loads from (`from`). Opaque form (env:API_KEY, a config key, vault:path) = a design note wairon never resolves; modeled form `component:<id>` references the Adapter/Store that provides the secret and is validated (must resolve, be an Adapter/Store, and be wired to the presenter). Absence on a call into a Portal whose auth ≠ none warns (PORTAL_AUTH_UNMET). The authenticated call itself should be made by an Adapter (AUTH_PRESENTER_NOT_ADAPTER).'),
    detach: z.boolean().optional().describe('call/dispatch: fire-and-forget — issue the call and continue without awaiting the result (no later step consumes it)'),
    capability: z.string().optional().describe('dispatch: the capability routed through the target Portal\'s dispatch table (validated against it — UNSERVED_CAPABILITY)'),
    assertsGuarantees: z.array(z.string().min(1)).optional().describe('Semantic guarantees this step relies on — each must be declared in the called method\'s L3 guarantees (NARRATIVE_SEMANTIC_UNBACKED otherwise). Builtin tokens: idempotent | atomic | transactional | exactly-once; extension packs may declare more (any other token is UNKNOWN_GUARANTEE)'),
    assertsInvariants: z.array(z.string()).optional().describe('Declared entity invariants this step upholds, as "<type-id>.<invariant-id>" refs (UNKNOWN_INVARIANT_REF when unresolved); write-effect methods of the entity\'s componentClass must carry one per declared invariant (UNASSERTED_INVARIANT)'),
    condition: z.string().optional().describe('branch / while / doWhile'),
    onTrueStep: stepNo().optional().describe('branch: default = next step'),
    onTrueLabel: labelRef().optional().describe('branch: symbolic alternative to onTrueStep'),
    onFalseStep: stepNo().optional().describe('branch: required (or onFalseLabel)'),
    onFalseLabel: labelRef().optional().describe('branch: symbolic alternative to onFalseStep'),
    on: z.string().optional().describe('switch: the dispatched value'),
    cases: z.array(z.object({ value: z.string(), step: stepNo().optional(), label: labelRef().optional() }).strict()).optional().describe('switch: required; each case targets its region by step number or label'),
    defaultStep: stepNo().optional().describe('switch: default = next step'),
    defaultLabel: labelRef().optional().describe('switch: symbolic alternative to defaultStep'),
    loopKind: z.enum(['forEach', 'for', 'while', 'doWhile']).optional().describe('loop: default forEach when "over" is set, else while'),
    over: z.string().optional().describe('loop forEach/for: iteration source'),
    endStep: stepNo().optional().describe('loop/try: last step of the body region (required, or endLabel)'),
    endLabel: labelRef().optional().describe('loop/try: symbolic alternative to endStep'),
    catches: z.array(z.object({ error: z.string(), step: stepNo().optional(), label: labelRef().optional() }).strict()).optional().describe('try: handler regions, each targeted by step number or label; call: the catch edges of that one call (an error it raises continues at the step)'),
    finallyStep: stepNo().optional().describe('try: first step of the always-runs region'),
    finallyLabel: labelRef().optional().describe('try: symbolic alternative to finallyStep'),
    branches: z.array(z.object({ step: stepNo().optional(), label: labelRef().optional(), name: z.string().optional() }).strict()).optional().describe('parallel: >= 2 arm entries (step number or label), ascending, first = the step after the header; arms are contiguous sub-regions of body next..endStep, joining after endStep once ALL complete'),
    toStep: stepNo().optional().describe('jump: required (break/continue/rejoin), or toLabel'),
    toLabel: labelRef().optional().describe('jump: symbolic alternative to toStep — resolves to the labeled step at write time'),
    outcome: z.string().optional().describe('return: e.g. "success", "not found"'),
    error: z.string().optional().describe('throw: the raised error'),
    settings: z.array(z.string().min(1)).optional().describe('Any step type: the settings of its own component this step uses, by name (a branch reading a limit, a call passing a timeout); each must be one the component declares (SETTING_UNDECLARED). A citation keeps a setting from SETTING_UNUSED'),
  }).strict();
  type NarrativeStepIn = z.infer<typeof narrativeStepInput>;

  const conformanceEnum = z.enum(['declared', 'anchored', 'off']);
  const implMethodShape = {
    name: z.string(),
    sourcePath: z.string().optional().describe('Optional: the source file realizing THIS method when it is not the implementation\'s sourcePath (e.g. a command whose body lives in its own file); the implementation\'s sourcePath is the default. Relative to project root — for a chained subproject\'s implementation (qualified id), relative to that subproject\'s root; a path given relative to this root that lands inside the subproject is re-expressed for you'),
    intent: z.string().optional().describe('Behavioral prose (what it does and how it fails): what an open method — no narrative steps, no declared calls — is implemented against'),
    conformance: conformanceEnum.optional().describe('Conformance tier for this method (overrides the spec default)'),
    symbol: z.string().optional().describe('Code-level name realizing this contract method in the sourcePath file, when it legitimately differs from the intent-language contract name (e.g. put realized by saveSnapshot)'),
    exportedVia: z.string().optional().describe('The exported binding a consumer imports to REACH this method, when the realization is published as a value that composes it rather than exported in its own right (a rule module publishes callConformanceRule, and the method is the check inside it). Not symbol, which names the function itself: this names the route to it, so the surface check reads that export as promised. A handle the method\'s own source file does not actually export is reported (UNREALIZED_EXPORT_HANDLE) and allows nothing'),
    ext: z.record(z.string(), z.unknown()).optional().describe('Opaque pack/tool extension data for this method (namespaced keys) — preserved verbatim'),
    narrative: z.array(narrativeStepInput).optional(),
    settings: z.array(z.string().min(1)).optional().describe('The settings this method uses, by name, when it has no narrative steps — beside its calls, and like them refused beside a non-empty narrative (cite them on the steps there); each must be one the component declares (SETTING_UNDECLARED)'),
    calls: z.array(z.string().min(1)).optional().describe('The calls this method makes, when it has no narrative steps — each as "<component>.<method>", the spelling the debt register and lint allows name a unit with. The narrative walk takes exactly these edges and no others, so an undeclared collaborator is NOT reached: this is what keeps unused-detection honest for a method with no steps. Each entry is validated like a call step (the component resolves, this component declares it, the method is on its contract). Refused beside a non-empty narrative — add the call step there instead'),
  };
  const implMethodInputFields = Object.keys(implMethodShape);
  const implInput = {
    id: z.string().describe('Lowercase identifier, e.g. "vfs_storage"'),
    name: z.string().describe('Human-readable implementation name'),
    description: z.string().describe('Implementation details'),
    contract: z.string().describe('The L3 Interface contract ID this implements'),
    sourcePath: z.string().optional().describe('Optional: target source code file path relative to project root — for a chained subproject\'s implementation (qualified id), relative to that subproject\'s root; a path given relative to this root that lands inside the subproject is re-expressed for you'),
    simPath: z.string().optional().describe('Optional: the committed integration-sim harness file (project-relative; N:1 sharing allowed). The validator proves it exists and its import graph wires the REAL modules (this component + each direct dependency; external-system adapters may stay faked) — running it is CI\'s job. Declaring the first simPath in a subsystem activates MISSING_INTEGRATION_SIM for its other complete non-leaf implementations'),
    bindings: z.array(z.string()).optional().describe('Optional code linkage: the hand-written binding modules (project-relative; N:1 sharing allowed) through which this realization reaches another project\'s code — a typed binding to a native library, a client stub. Outside the approval, like sourcePath. Validate compares each with the pinned snapshots of the externals this component reaches (function and method names, parameter names and arity, type field names) and reports a name the pin renamed or no longer exports (BINDING_DRIFT)'),
    router: z.string().min(1).optional().describe('Portal-only code linkage: the router entry this Portal\'s own file exports, through which whatever process serves the Portal hands it its requests (replaces the retired listener mount\'s `via`). Route coverage reads the routes out of it and export conformance holds the file to it. Outside the approval, like sourcePath'),
    reaches: z.array(z.string().min(1)).optional().describe('The external systems this implementation\'s code reaches (the manifest line of the realization, replacing wairon 6\'s technologies): each a catalogue entry id ("mysql"), written `<id>@<version>` ("postnl@v5") when the entry lists versions. Add the entry first with sdd_set_external_system; an unknown id is EXTERNAL_SYSTEM_UNKNOWN, an unlisted version EXTERNAL_VERSION_UNKNOWN, a missing one EXTERNAL_VERSION_MISSING. Declares this component\'s ownership tree as the system\'s home: references to its tokens outside it are flagged (EXTERNAL_LEAKAGE) and contract identifiers must stay intent-language. A non-runtime entry belongs on an Adapter, Store, Registry, Index or Observer (a seam; EXTERNAL_ON_LOGIC_COMPONENT on any other stereotype), or on a Portal for the framework that serves its endpoints, never a system a data-layer component of the project reaches too. A runtime entry (kind runtime: an async runtime, serialization) may be reached from any component and is never policed. Never the project\'s own code.'),
    injectedParams: z.array(z.string()).optional().describe('Code linkage, set by the implementer once the code exists — never at design time: leave it out while designing, and remove a name the code does not take. The parameter names this realization takes BEFORE the ones its contract declares — a config object, a data root, the transport handles a portal is handed. Supplied by whatever wires the component up, never by the caller the contract describes, which is why they belong here and not to the contract: another realization may hold them as fields instead. Declared rather than guessed, because a leading parameter the contract does not name cannot be told from one it named under a different name (`seed(config)` realized as `bootstrapInstance(cfg)`); a leading parameter this list does not name is reported (UNDECLARED_PARAM). A name matches with or without a leading `_` (`ctx` names `_ctx`). A LEADING run of these names is dropped, and so is a TRAILING run of names the contract does not declare (a handler\'s `res` after the contract\'s own parameters); one appearing in the middle of the contract\'s parameters is an argument of the caller\'s list, not wiring'),
    conformance: conformanceEnum.optional().describe('Spec-level conformance tier default: declared | anchored | off (omitted = stereotype default: Portal → anchored, else declared)'),
    settingBindings: z.record(z.string(), z.string().min(1)).optional().describe('Code linkage: the name each setting of the component is read under in code, by setting name ({ databaseUrl: "DATABASE_URL" }). Outside the approval, like sourcePath; it belongs to this implementation alone and is never a citation. A key the component does not declare is SETTING_BINDING_UNKNOWN; a name no analyzed source file holds is SETTING_BINDING_UNREALIZED'),
    methods: z.array(z.object(implMethodShape).strict()).optional().describe('Method implementations containing L5 narratives'),
    status: statusInput,
  };
  const implInputFields = Object.keys(implInput);

  reg<{ id: string; name: string; description: string; contract: string; sourcePath?: string; simPath?: string; bindings?: string[]; router?: string; reaches?: string[]; injectedParams?: string[]; conformance?: 'declared' | 'anchored' | 'off'; settingBindings?: Record<string, string>; methods?: { name: string; sourcePath?: string; intent?: string; conformance?: 'declared' | 'anchored' | 'off'; symbol?: string; exportedVia?: string; ext?: Record<string, unknown>; narrative?: NarrativeStepIn[]; settings?: string[]; calls?: string[] }[]; status?: StatedStatus }>(server,
    'sdd_write_narrative',
    {
      description: 'Write L4 Concrete Implementation spec containing L5 method narratives. Any narrative step may cite the settings of its own component it uses (`settings: [name, ...]`), a method with no steps cites them in its own `settings` (refused beside a non-empty narrative, as calls are), and a call step\'s auth.from may name one as `setting:<name>`; each must be one the component declares (SETTING_UNDECLARED). `settingBindings` binds each setting to the name its code reads it under ({ databaseUrl: DATABASE_URL }): code linkage, never a citation. Narratives are a FLAT ordered step list; flow steps (branch/switch/loop/try/parallel/jump/return/throw) jump by step number — blocks are just skipped regions. Steps may declare a `label` anchor, and every jump field has a *Label twin (toLabel, onTrueLabel, endLabel, …) resolved to step numbers at write time — prefer labels over hand-counted numbers; an unresolvable label rejects the write. How deep a method is designed is read from what is written, never declared: a method with narrative steps or declared calls is binding (they are the whole list of its calls; an unnamed call into another component is UNNARRATED_CALL), a method with neither is open and is implemented against its `intent`. A method whose narrative shows no steps declares the calls it makes in `calls` (one "<component>.<method>" each): the reachability walk takes exactly those edges and no others, so a method that reaches a collaborator must name it or that collaborator is reported unused. Conformance dial per method or spec: declared | anchored | off — how strictly structural conformance requires contract methods to be realized in their source file (omitted = Portal: anchored, else declared). A method whose body lives in its own file names it in the method\'s sourcePath; the implementation\'s sourcePath is the default for every method that names none. Parameters the realization takes BEFORE its contract\'s own — a config object, a data root, a portal\'s transport handles — or after them (a handler\'s response handle), are wiring, and are declared once for the spec in injectedParams (matched with or without a leading `_`); a leading or trailing parameter it does not name is reported against the contract (UNDECLARED_PARAM). injectedParams are code linkage, set when the code exists: do NOT declare them while designing — the implementer declares them once its code takes such a parameter, and removes a design-time guess its code does not take (UNUSED_INJECTED_PARAM); neither asks for a re-lock. Re-authoring an existing id REPLACES the method list: a method left out of the input is REMOVED together with its narrative (and reported); spec-level lint/ext are carried forward, and the stored status is kept unless this input states a higher one. The answer carries a write receipt as structured content beside the sentence — the status written, whether a spec already held the id, and the notices a restatement raised, each as its own entry.',
      inputSchema: implInput,
      outputSchema: specWriteReceiptOutput,
    },
    ({ id, name, description, contract, sourcePath, simPath, bindings, router, reaches, injectedParams, conformance, settingBindings, methods, status }) => {
      try {
        // mcp_orchestrator.writeNarrative step 1: the restatement, each step
        // numbered by its position where the input left the number out. The
        // input cannot express spec-level lint/ext and may omit a method's ext:
        // the seam carries those forward instead of silently dropping them.
        const restatement: SpecRestatement = {
          kind: 'implementation',
          spec: {
            id,
            name,
            description,
            contract,
            sourcePath,
            simPath,
            ...(bindings ? { bindings } : {}),
            ...(router ? { router } : {}),
            reaches,
            injectedParams,
            conformance,
            ...(settingBindings ? { settingBindings } : {}),
            methods: (methods ?? []).map(m => ({
              ...m,
              narrative: (m.narrative ?? []).map((s, i) => ({ ...s, stepNumber: s.stepNumber ?? i + 1 })),
            })),
          } as unknown as ImplementationSpec,
          fields: implInputFields,
          memberFields: implMethodInputFields,
          status,
        };
        // Step 2: through the seam, which requires the contract, resolves every
        // *Label reference (an unresolved one refuses the whole write), names
        // every method a restatement removed, and reports the tests a changed or
        // removed method invalidated. Step 3: the receipt.
        const receipt = writeSpec(restatement);
        return writeReceipt(
          `Successfully saved L4 Implementation Spec "${name}" (${id}) with method narratives.`,
          receipt,
        );
      } catch (e) {
        return errMessage(e);
      }
    },
  );

  const typeInput = {
        kind: z.enum(['entity', 'value-object', 'signature', 'enum']).describe('entity (owned by a subsystem), value-object (often system-level shared), signature — a named function type: params and returns, nothing else — or enum: a closed, ordered set of named values'),
        id: z.string().describe('Lowercase identifier'),
        name: z.string().describe('Human-readable name'),
        description: z.string().optional(),
        subsystem: z.string().optional().describe('Owning subsystem id; omit for a system-level shared value object. A subsystem the tree does not have is refused and nothing is written'),
        group: z.string().optional().describe('Optional logical group ID to organize this type in subfolders'),
        fields: z.array(z.object({
          name: z.string(),
          type: z.string().describe(TYPE_REF_GRAMMAR('The field\'s type')),
          description: z.string().optional(),
          optional: z.boolean().optional(),
          key: z.enum(['primary', 'unique', 'foreign']).optional().describe('Identity marker (PK/unique/FK) for ERD and database schema derivation'),
          references: z.string().optional().describe('For foreign keys, the referenced type/table id and optional field, e.g. "invoice.id"'),
          when: z.array(z.string()).optional().describe('On a kinded value-object (one naming a discriminator): the values of the discriminator\'s enum whose kinds carry this field; omit it on a field every kind carries. KINDED_TYPE_INVALID when the type names no discriminator, or a value is not one of the enum\'s'),
        }).strict()).optional().describe('Data fields (type is a primitive or a qualified type id, e.g. "billing.Invoice")'),
        methods: z.array(z.object({
          name: z.string(),
          signature: z.string().optional().describe('Prose signature — only for a method WITHOUT params; with params the server derives and writes the text'),
          params: z.array(methodParamItem).optional().describe('Structured parameters — authoritative for type checking; the signature text is derived from them'),
          returns: z.string().describe(TYPE_REF_GRAMMAR('The type the method answers with')),
          description: z.string().optional(),
          sourcePath: z.string().optional().describe('Source file realizing this method when the type\'s own sourcePath does not hold it — a pure type method often lives apart from the declaration'),
          symbol: z.string().optional().describe('Code-level name realizing this method when it differs from the method name, e.g. narrative_step.foreignFields realized by narrativeStepForeignFields'),
        }).strict()).optional().describe('Pure intrinsic methods only'),
        componentClass: z.string().optional().describe('Optional component id that implements or owns this logical entity'),
        invariants: z.array(z.object({
          id: z.string().describe('Stable invariant id, unique within the entity'),
          description: z.string().describe('The property that must hold, stated precisely'),
        }).strict()).optional().describe('Declared domain invariants (entities): every write-effect method of the componentClass must carry a narrative step asserting each (assertsInvariants) — declarations checked, enforcement never proven'),
        database: z.string().optional().describe('Optional database id for table-schema types'),
        table: z.string().optional().describe('Optional database table name for table-schema types'),
        linkedEntity: z.string().optional().describe('Optional logical entity id represented by this table-schema type'),
        sourcePath: z.string().optional().describe('Source file holding the declaration of this type (project-relative). Naming one turns the type into a claim on code: the file must resolve and the declaration must be anchored in it (UNREALIZED_TYPE)'),
        symbol: z.string().optional().describe('Code-level name realizing the declaration when it differs from name, e.g. a type named "Invoice Line" declared as InvoiceLine'),
        params: z.array(methodParamItem).optional().describe('kind signature only: the function type\'s parameters, in declared order (SIGNATURE_TYPE_MEMBERS on any other kind)'),
        returns: z.string().optional().describe(TYPE_REF_GRAMMAR('kind signature only, and required there: the function type\'s one output')),
        values: z.array(z.object({
          name: z.string().min(1).describe('The value\'s name, exactly as data carries it ("stable", "local_only")'),
          description: z.string().optional().describe('What the value means'),
          wire: z.string().min(1).optional().describe('The value\'s spelling on this project\'s wire when it differs from its name ("SCAN-OK" for scan_ok); two values spelled alike on the wire is WIRE_FORMAT_INVALID'),
        }).strict()).optional().describe('kind enum only, and required there: the values in declared order — the order is part of the design (a narrowest-first track list means something). Unique by name ignoring case and separators; no ordinals. A value may state its wire spelling'),
        holds: z.string().optional().describe('kind value-object only: makes it a NAMED SCALAR — one primitive under a name (string, int, float, bool, bytes, date, datetime or duration), a newtype or type alias in every language (`type PackPath = string`), declared in place of fields. Not a union and not a named type. `any` makes it an OPEN VALUE: any value of the wire format its wire.format names (a MessagePack value), opaque to the design. Fields beside it, or holds on another kind, is NAMED_SCALAR_MEMBERS. Aliases are respelled (boolean → bool) and number is refused ("int or float?")'),
        status: z.enum(['draft', 'design', 'complete']).optional().describe('Authoring readiness (draft, design or complete), as on every other spec: outside the approval, and no finding reads it'),
        discriminator: z.string().optional().describe('kind value-object only: makes it a KINDED value-object — names one of its own fields, whose type is an enum type, as its kind. Fields that carry `when: [<enum values>]` are carried by those kinds only; a field without `when` is carried by every kind. Maps to a Rust enum with data, a TypeScript discriminated union, a class per kind. Never beside holds; the discriminator field carries no `when` (KINDED_TYPE_INVALID)'),
        wire: z.object({
          as: z.string().optional().describe('The primitive the wire carries: string, int, float or bool (string for a bool sent as "true"). Omitted: the held primitive'),
          grammar: z.string().optional().describe('The format as readable text (YYYY-MM-DD)'),
          regex: z.string().optional().describe('The format as a regular expression (must compile); exported as the OpenAPI pattern'),
          timeZone: z.string().optional().describe('An IANA time zone; only on a named scalar holding date or datetime'),
          spellings: z.object({ true: z.string(), false: z.string() }).strict().optional().describe('How the wire spells true and false ({ true: "Y", false: "N" }); only on a named scalar holding bool, with no as or as string'),
          format: z.string().optional().describe('An open value only (holds any), and required there: the encoding whose every value it admits (msgpack, json, cbor). An open value states no as, grammar, regex, timeZone or spellings'),
          example: z.string().optional().describe('One valid wire value, as the wire writes it'),
        }).strict().optional().describe('Named scalar only: its representation on this project\'s wire (its Portals) where it differs from what it holds; anything else is WIRE_FORMAT_INVALID. Briefs and the OpenAPI export show it, so every language writes the same wire'),
  };
  const typeInputFields = Object.keys(typeInput);

  // The fields sdd_add_group expresses: a re-definition replaces these and carries the rest.
  const groupInputFields = ['id', 'name', 'description', 'holds', 'intent', 'responsibility', 'parent', 'subsystem'];

  type ParamInput = { name: string; type: string; description?: string; optional?: boolean };
  reg<{ kind: 'entity' | 'value-object' | 'signature' | 'enum'; id: string; name: string; description?: string; subsystem?: string; group?: string; fields?: { name: string; type: string; description?: string; optional?: boolean; key?: 'primary' | 'unique' | 'foreign'; references?: string; when?: string[] }[]; methods?: { name: string; signature?: string; params?: ParamInput[]; returns: string; description?: string; sourcePath?: string; symbol?: string }[]; componentClass?: string; invariants?: { id: string; description: string }[]; database?: string; table?: string; linkedEntity?: string; sourcePath?: string; symbol?: string; params?: ParamInput[]; returns?: string; values?: { name: string; description?: string; wire?: string }[]; holds?: string; status?: 'draft' | 'design' | 'complete'; discriminator?: string; wire?: WireFormat; dryRun?: boolean }>(server,
    'sdd_add_type',
    {
      description: 'Define a type: an entity or value-object (the data components operate on), a signature — a named function type — or an enum: a closed, ordered set of named `values` ({name, description?}, unique by name ignoring case and separators; the name is also the value as data carries it), with optional pure methods and nothing else (no fields, params or returns). A value-object may instead be a NAMED SCALAR: it `holds` one primitive in place of fields (a newtype or type alias in every language), and may state its `wire` format (as, grammar, regex, timeZone, spellings, example) where this project\'s wire differs from what it holds; one holding `any` is an OPEN VALUE, any value of the wire format its `wire.format` names (msgpack, json), opaque to the design; an enum value may state its `wire` spelling. Every type position (a field\'s type, a method\'s params and returns, a signature\'s params and returns, a named scalar\'s holds) is written in the neutral type grammar; aliases are respelled and listed in the receipt. Entities are owned by a subsystem; shared value objects and signatures omit subsystem (system-level). Fields are data; methods are PURE intrinsic behaviour only — anything needing a collaborator belongs on a component, taking the entity as an argument — and a type method may carry structured params, which then derive its signature text as a contract method\'s do. A signature carries top-level params and returns and nothing else (no fields, methods or invariants — SIGNATURE_TYPE_MEMBERS); a contract method takes it by naming it as its signatureFrom, and a param may be typed by one (a callback). A type may also CLAIM code: sourcePath names the file holding its declaration (and each method may name its own), symbol binds the code-level name when it differs — the file must then resolve and the declaration must be anchored in it. An owning subsystem the tree does not have is refused, writing nothing, exactly as a component under an unknown subsystem is. Re-defining an existing id REPLACES fields/methods/invariants and restates sourcePath/symbol (an omitted list or path is CLEARED, and a dropped member is reported); lint/ext are carried forward. The answer carries a write receipt as structured content beside the sentence — whether a spec already held the id, and the notices a restatement raised, each as its own entry. A type may state its authoring status (draft, design or complete), readiness only and never part of the approval.',
      inputSchema: { ...typeInput, dryRun: z.boolean().optional().describe('Answer the receipt the write would give — every judgement run, a refusal exactly as the write would give it — and write nothing') },
      outputSchema: specWriteReceiptOutput,
    },
    ({ kind, id, name, description, subsystem, group, fields, methods, componentClass, invariants, database, table, linkedEntity, sourcePath, symbol, params, returns, values, holds, status, discriminator, wire, dryRun }) => {
      try {
        // mcp_orchestrator.addType step 1: the restatement, each field's
        // optional flag defaulted to false.
        const spec = {
          kind,
          id,
          name,
          ...(description ? { description } : {}),
          ...(subsystem ? { subsystem } : {}),
          ...(group ? { group } : {}),
          fields: (fields ?? []).map((f) => ({
            name: f.name,
            type: f.type,
            description: f.description,
            optional: f.optional ?? false,
            ...(f.key ? { key: f.key } : {}),
            ...(f.references ? { references: f.references } : {}),
            ...(f.when?.length ? { when: f.when } : {}),
          })),
          methods: methods ?? [],
          ...(componentClass ? { componentClass } : {}),
          ...(invariants?.length ? { invariants } : {}),
          ...(database ? { database } : {}),
          ...(table ? { table } : {}),
          ...(linkedEntity ? { linkedEntity } : {}),
          ...(sourcePath ? { sourcePath } : {}),
          ...(symbol ? { symbol } : {}),
          ...(params ? { params } : {}),
          ...(returns ? { returns } : {}),
          ...(values ? { values } : {}),
          ...(holds ? { holds } : {}),
          ...(discriminator ? { discriminator } : {}),
          ...(wire ? { wire } : {}),
        } as unknown as TypeSpec;
        // Step 2: through the seam, which names every field or method the
        // restatement removed. Step 3: the receipt — `kind` here is the type's
        // OWN kind (entity | value-object); the receipt's kind is the spec
        // level, always a type; its status follows the restatement rules (born draft, never lowered).
        const receipt = writeSpec({ kind: 'type', spec, fields: typeInputFields, ...(status ? { status } : {}), ...(dryRun ? { dryRun: true } : {}) });
        return writeReceipt(
          `${dryRun ? 'DRY RUN — nothing was written. Would have ' : 'Successfully '}${receipt.replacedExisting ? 're-authored' : 'defined'} ${kind} type "${name}" (${id}).`,
          receipt,
        );
      } catch (e) {
        return errMessage(e);
      }
    },
  );

  reg<{ id: string; name: string; description?: string; holds?: 'types' | 'subsystems' | 'components'; intent?: string; responsibility?: string; parent?: string; subsystem?: string; dryRun?: boolean }>(server,
    'sdd_add_group',
    {
      description: 'Define a group: a reasoned namespace holding ONE kind of member (`holds`: types, the default; subsystems, homed at the system; or components, homed in `subsystem`) under one name. A group has zero functional effect — member ids stay bare and project-global, no reference resolves through it, a regroup is never a rename — and exists only when it can be reasoned: `intent` (why these belong apart) and `responsibility` (what it holds together) are required by the rule, 40 characters or more each (GROUP_UNREASONED). A group may name a `parent` group holding the same kind, making a tree whose folders mirror the parent chain; the parent must exist and share the group\'s home. `subsystem` homes a components group in that subsystem, or a types group in that subsystem\'s types folder (omit it for the shared one); a subsystems group has none. A member joins a group by naming it (`group` on sdd_add_type, sdd_add_component, sdd_add_subsystem, or sdd_update_spec) and its files follow. A define is an UPSERT: re-defining an id restates its name, description, intent, responsibility and parent (an omitted one is CLEARED and reported); moving a group is sdd_move_spec kind group, a rename is sdd_rename_spec kind group, a delete is sdd_delete_spec kind group (refused while a member or child group names it, unless forced). Gated like any write: a parent that does not exist, lives in another home, holds another kind or would close a loop is refused, writing nothing. The answer carries a write receipt as structured content beside the sentence. A group carries no lifecycle status.',
      inputSchema: {
        id: z.string().describe('Lowercase identifier for the group; also its folder name'),
        name: z.string().describe('Human-readable display name'),
        description: z.string().optional().describe('What the group\'s members have in common'),
        holds: z.enum(['types', 'subsystems', 'components']).optional().describe('What the group holds: types (the default), subsystems or components'),
        intent: z.string().optional().describe('Why the segment exists: why these members belong apart from the rest (40+ characters)'),
        responsibility: z.string().optional().describe('What the group holds together, so a member that does not serve it visibly does not belong (40+ characters)'),
        parent: z.string().optional().describe('The id of the group this one sits under; omit for a top-level group. It must exist, hold the same kind and share this group\'s home'),
        subsystem: z.string().optional().describe('The home subsystem: required for a components group, its types folder for a types group (omit for the shared one); none for a subsystems group'),
        dryRun: z.boolean().optional().describe('Answer the receipt the write would give — every judgement run, a refusal exactly as the write would give it — and write nothing'),
      },
      outputSchema: specWriteReceiptOutput,
    },
    ({ id, name, description, holds, intent, responsibility, parent, subsystem, dryRun }) => {
      try {
        // mcp_orchestrator.addGroup step 1: the restatement of the group.
        const spec = {
          kind: 'group',
          id,
          name,
          ...(description ? { description } : {}),
          ...(holds ? { holds } : {}),
          ...(intent ? { intent } : {}),
          ...(responsibility ? { responsibility } : {}),
          ...(parent ? { parent } : {}),
          ...(subsystem ? { subsystem } : {}),
        } as unknown as GroupSpec;
        // Step 2: through the seam (parent, home and loop judged before anything reaches disk).
        const receipt = writeSpec({ kind: 'group', spec, fields: groupInputFields, ...(dryRun ? { dryRun: true } : {}) });
        // Step 3: the receipt.
        return writeReceipt(
          `${dryRun ? 'DRY RUN — nothing was written. Would have ' : 'Successfully '}${receipt.replacedExisting ? 're-authored' : 'defined'} ${holds ?? 'types'} group "${name}" (${id}).`,
          receipt,
        );
      } catch (e) {
        return errMessage(e);
      }
    },
  );

  reg<{ subsystem?: string; recursive?: boolean; family?: boolean; codes?: string[]; severity?: 'error' | 'warning' | 'notice'; spec?: string; limit?: number; cursor?: string; all?: boolean }>(server,
    'sdd_validate_tree',
    {
      description: 'Validate the SDD spec tree, checking parent references, contract compatibility, narratives, and component type boundaries. Supports scoping and recursion controls: a project that declares members or externals runs its family by default (every member\'s own gate, and its externals composed against their live producers within the bound root), `recursive: false` asks for the owner\'s gate alone, and `family: true` widens the reach of the walk to producers outside the bound root (a sibling checkout, a member\'s parents) within the request\'s reach. At a member judged by its owner\'s gate alone, the family root\'s network findings on it are listed too, marked advisory (never part of `valid`, whatever their severity), when the root is on disk and in the request\'s reach. Findings come back as structured content too, under the schema this tool declares — errors, warnings and notices already split into three lists (a notice never makes the tree invalid and never fails --ci), each with its code, severity, message and the spec it concerns — so a caller filters them as objects instead of parsing the JSON text block and hoping its shape holds. Externals the run did not compose are also compared with their LIVE producers, offline: those findings (EXTERNAL_LIVE_INCOMPATIBLE, EXTERNAL_DRIFTED, EXTERNAL_LIVE_UNCOMPARED, and EXTERNAL_STAGE_UNKNOWN for a staged external whose producer has no such stage) carry advisory: true and never make the tree invalid — the pin is the gate — and say what moved, who uses it and the fix. The answer is PAGED: `valid`, `totals` and `byCode` describe the whole run, and errors, warnings and notices hold one page (25 findings by default, errors first, then warnings, then notices) with `page.nextCursor` for the next; narrow with `codes`, `severity` or `spec`, or pass `all: true` for every matching finding. Every page reruns the gate.',
      inputSchema: {
        subsystem: z.string().optional().describe('Only validate the specified subsystem (granular)'),
        recursive: z.boolean().optional().describe("At a project that declares members or externals: the family run (true, the default) or the owner's gate alone (false)"),
        codes: z.array(z.string().min(1)).optional().describe('Only findings with one of these codes'),
        severity: z.enum(['error', 'warning', 'notice']).optional().describe('Only findings of this severity'),
        spec: z.string().optional().describe('Only findings about this spec id'),
        limit: z.number().int().min(1).max(500).optional().describe('Findings per page, 1 to 500; default 25'),
        cursor: z.string().optional().describe('The page.nextCursor of the page before; refused when the filters or the matching findings differ from the ones that made it (then ask again without a cursor)'),
        all: z.boolean().optional().describe('Every matching finding, unpaged (large on a big tree); refused together with limit or cursor'),
        family: z.boolean().optional().describe("Ask for the family run explicitly, widening its reach: every member's own gate, and this project's externals composed against their live producers within the request's reach, producers outside the bound root included (`wairon validate --family`)"),
      },
      outputSchema: validateTreeOutput,
    },
    async ({ subsystem, recursive, family, codes, severity, spec, limit, cursor, all: askedAll }) => {
      // Step 1: the pending-transaction banner first — a crash mid-swap may
      // leave the tree below unreadable — each line a notice, never an error.
      const banner = pendingBanner();
      try {
        // The request's own shape is refused before the gate runs.
        validationPageCheck({ codes, severity, spec, limit, cursor, all: askedAll });
        const config = loadProjectConfig();
        // A missing config errored before (the loader's loadProjectConfig threw);
        // keep that outcome now that the adapter reads null instead of throwing.
        if (!config) throw new ProjectNotInitializedError();
        const options = {
          rules: config.rules,
          projectType: config.projectType,
          scopeSubsystem: subsystem,
          // The tool's flag at the edge: recursive false is a member depth of 0.
          ...(recursive === false ? { memberDepth: 0 } : {}),
          family,
        };
        // Step 2: which run — the same reading `wairon validate` makes. Steps
        // 3/5: the family run (within the request's reach, which it never
        // widens) or the owner's gate.
        const familyRun = selectsFamily(options, declaredMembers(config).length > 0, declaredExternals(config).length > 0);
        const result = familyRun ? await validateFamily(options) : await validateProject(options);
        // Step 6: the advisory live comparison of every external the run did
        // not compose (a family run hands over the aliases it composed in
        // reach) — marked advisory, never part of `valid`.
        const advised = adviseExternals(familyRun ? result.composed : undefined);
        // Step 7: the owner's gate of a member has no family run behind it:
        // the family root's network findings on it, marked advisory (never a
        // hosted request, never part of `valid`, whatever their severity).
        const network = familyRun ? [] : adviseNetwork(options, result.issues);
        const all = [...result.issues, ...advised, ...network];
        // Step 8-9: at a member's own root, the line `wairon validate` prints:
        // its network proofs are judged at the family root.
        const parent = resolveChainingParent();
        const memberLine = parent
          ? `Member "${parent.alias}" of ${parent.parentRoot}: its network proofs are judged at the family root — run \`wairon validate\` there${familyRun ? ' (this family run took them from the enclosing family, narrowed to this member)' : '; here its network entries count as declared, not proven'}.${network.length > 0 ? " The root's findings on this member are listed with the findings, advisory: the root's own run gates them." : ''}`
          : undefined;
        const hint = [result.hint, memberLine, (result as { codeReading?: string }).codeReading, `Validated by wairon ${result.validatorVersion}.`].filter((h): h is string => !!h).join(' ');
        // The text block is the same JSON it has always been; the structured
        // twin is that very object, so the two can never disagree.
        // Step 3: the page — the run's verdict, every finding (the banner's
        // notices first among the notices) and the request's filters.
        const findings = [
          ...all.filter((i) => i.severity === 'error'),
          ...all.filter((i) => i.severity === 'warning'),
          ...banner.map((message) => ({ severity: 'notice' as const, code: 'TRANSACTION_PENDING', message })),
          ...all.filter((i) => i.severity === 'notice'),
        ];
        const page = validationPageOf(
          { validatorVersion: result.validatorVersion, valid: result.valid, ...(hint ? { hint } : {}), ...(result.projects ? { projects: result.projects } : {}) },
          findings,
          { codes, severity, spec, limit, cursor, all: askedAll },
        );
        return jsonStructured(page);
      } catch (e) {
        if (e instanceof ValidationPageRefusal) return errText(e.message);
        return errText(`${banner.map((line) => `TRANSACTION_PENDING: ${line}
`).join('')}${String(e)}`);
      }
    },
  );

  reg<{ kind?: 'system' | 'subsystem' | 'component' | 'interface' | 'implementation' | 'type'; id: string; methods?: string[] }>(server,
    'sdd_get_spec',
    {
      description: 'Get/read the parsed JSON contents of a specific spec from the spec tree. Returns structural contents without file system path searching. An `alias::name` id resolves through the bound project\'s alias table exactly as a write resolves it: a member\'s spec reads under its key, and an EXTERNAL\'s spec reads from the pinned snapshot this project holds of it — the pinned contract entry or exported type as the spec, a read-only "pinnedSnapshot" marker beside it (it is written from the producer\'s own root). A system read by `alias::system` (or `alias::<its L0 name>`) answers that MEMBER project\'s own L0 — its export table included — with a read-only "memberProject" marker beside it, and is refused, naming why, for a part, an external (naming the names its pin exports) or an unknown prefix; a bare id answers this project\'s L0 only by one of its names, so no read answers one project\'s L0 under another\'s id. Pass "methods" to read only the named methods of a contract, an implementation or a type — a 45-method spec fetched whole to look at one of them is the read side of the same waste a restatement is on the write side; the answer then carries a "partialResult" marker naming what was left out, and must never be re-authored from. For a variant-tagged COMPONENT the result also carries a derived, read-only "variantGuidance" (the variant\'s base, its implementation guidance, and the same-variant sibling components to implement alike) — it is resolved from the variant registry, not part of the spec, so never write it back. A contract\'s methods come back in their STORED form — a method that takes its signature from a source carries its signatureFrom, not the params the loader resolves into it — so the answer can be re-authored from as it is; the resolved params, returns and text of each such method come back as a derived, read-only "resolvedSignatures" marker. The structured content carries the same answer with the derived markers KEPT SEPARATE from the stored spec ({kind, id, spec, partialResult?, variantGuidance?, resolvedSignatures?}), so nothing derived can be mistaken for something stored; the text block folds them in as it always has.',
      inputSchema: {
        kind: z.enum(['system', 'subsystem', 'component', 'interface', 'implementation', 'type', 'group']).optional().describe('The kind of specification. Omit it to infer the kind from the id: the read is refused, naming the candidate kinds, when the id names specs at more than one level (an interface and an implementation sharing an id, say), or at none'),
        id: z.string().describe('The identifier of the spec to fetch (the L0 system spec is a singleton — pass "system", its name or the project id; a member project\'s L0 is read as "<alias>::system")'),
        methods: z.array(z.string().min(1)).optional().describe('Return only these methods by name; every other field of the spec comes back unchanged. Only an interface, an implementation or a type declares methods — asking for one elsewhere is refused, as is a name the spec does not declare (the answer names the ones it does). Omit it for the whole spec.'),
      },
      outputSchema: getSpecOutput,
    },
    ({ kind: askedKind, id, methods }) => {
      try {
        // mcp_orchestrator.getSpec steps 18-19: an external's spec, read from
        // the pin this project holds of it — the pinned entry as the spec, the
        // pinnedSnapshot marker beside it. Read-only: never a spec of this tree.
        const pinnedAnswer = (asked: SpecKind | undefined): CallToolResult | null => {
          if (!id.includes('::')) return null;
          // A contract entry answers to the kinds that hold one (a component, its
          // interface) and a type to its own; no kind is the pin's own word.
          if (asked !== undefined && asked !== 'component' && asked !== 'interface' && asked !== 'type') return null;
          const read = readPinnedSpec(asked, id);
          if (!read) return null;
          // The kind answered is the one the pin holds: a type, or the contract entry under the kind asked (interface unless component was).
          const kindRead: SpecKind = read.kind === 'type' ? 'type' : (asked === 'component' ? 'component' : 'interface');
          const carried = read.carriedBy !== undefined
            ? ` The producer exports no type "${read.id}" under its own name: it is carried by ${read.carriedBy.length ? read.carriedBy.map((n) => `"${n}"`).join(', ') : 'none of its exports'} — a spec of this project references it through what carries it, never as ${read.alias}::${read.id}.`
            : '';
          const marker = {
            alias: read.alias,
            project: read.project,
            file: read.file,
            ...(read.stateId !== undefined ? { stateId: read.stateId } : {}),
            readOnly: true as const,
            note: `"${read.alias}" is an external of this project: this is its pinned ${read.kind === 'type' ? 'type' : 'contract entry'} "${read.id}" as ${read.file} records it — written from ${read.project}'s own root, never here.${carried}`,
          };
          let spec = read.spec as Record<string, unknown>;
          let partial: { shown: string[]; omitted: number; warning: string } | undefined;
          if (methods !== undefined) {
            // The same filter a spec of this tree takes: a name the pinned entry does not hold is refused, a partial answer says so.
            const declared = Array.isArray(spec.methods) ? (spec.methods as { name?: unknown }[]) : null;
            if (!declared) return errText(`The pinned ${read.kind === 'type' ? 'type' : 'contract entry'} "${id}" declares no methods, so "methods" cannot filter it. Drop the argument to read it whole.`);
            const names = declared.map((m) => String(m?.name));
            const unknown = methods.filter((n) => !names.includes(n));
            if (unknown.length > 0) {
              return errText(`The pinned ${read.kind === 'type' ? 'type' : 'contract entry'} "${id}" does not declare ${unknown.map((n) => `"${n}"`).join(', ')}. It declares: ${names.join(', ')}. Nothing was returned, so a misspelled name never reads as a method with no content.`);
            }
            const kept = declared.filter((m) => methods.includes(String(m?.name)));
            partial = {
              shown: kept.map((m) => String(m?.name)),
              omitted: names.length - kept.length,
              warning: `PARTIAL: ${names.length - kept.length} of this entry's ${names.length} methods are not in this answer. It is the pin's record, never re-authored here.`,
            };
            spec = { ...spec, methods: kept };
          }
          return structured(JSON.stringify({ ...spec, ...(partial ? { partialResult: partial } : {}), pinnedSnapshot: marker }, null, 2), {
            kind: kindRead,
            id,
            spec,
            ...(partial ? { partialResult: partial } : {}),
            pinnedSnapshot: marker,
          });
        };
        // mcp_orchestrator.getSpec step 6: the L0 a system id names — this
        // project's own by one of its names, a member's own read from its root
        // by `alias::system` — or refused naming why none answers; never one
        // project's L0 under another project's id. Null for this project's own
        // L0, which takes the shared answer path.
        const memberSystem = (read: ProjectSystemRead): CallToolResult | null => {
          if (!read.spec) return errText(`No L0 answers "${id}": ${read.problem}.`);
          if (read.source === 'own') return null;
          const marker = {
            alias: read.alias,
            project: read.project,
            root: read.root,
            readOnly: true as const,
            note: `"${read.alias}" is a member project of this one: this is ${read.project}'s own L0 as stored at ${read.root} — its export table is what this project may reference as ${read.alias}::<name>; it is written from ${read.project}'s own root, never here.`,
          };
          const spec = read.spec as unknown as Record<string, unknown>;
          return structured(JSON.stringify({ ...spec, memberProject: marker }, null, 2), { kind: 'system', id, spec, memberProject: marker });
        };
        // mcp_orchestrator.getSpec steps 1-4: no kind asked for — infer it from the id.
        let kind: SpecKind;
        if (askedKind) {
          kind = askedKind;
        } else {
          const holders = specKindsHolding(id);
          if (holders.length === 0) {
            const pinned = pinnedAnswer(undefined);
            if (pinned) return pinned;
            // A member's L0 by its alias: no kind needed (a name its L0 does not go by is no L0 read).
            const member = id.includes('::') ? readProjectSystem(id) : null;
            if (member?.spec) return memberSystem(member)!;
          }
          if (holders.length !== 1) {
            return errText(holders.length === 0
              ? `No spec of any kind has the ID "${id}".`
              : `The ID "${id}" names specs of more than one kind (${holders.join(', ')}). Pass "kind" to choose one.`);
          }
          kind = holders[0];
        }
        let result: unknown = null;
        /** The filter marker, when `methods` narrowed the read; null when it read whole. */
        let partial: { shown: string[]; omitted: number; warning: string } | null = null;
        const systemRead = kind === 'system' ? readProjectSystem(id) : null;
        if (systemRead) {
          const answered = memberSystem(systemRead);
          if (answered) return answered;
        }
        switch (kind) {
          case 'system':         result = systemRead?.spec ?? null; break;
          case 'subsystem':      result = loadSubsystemSpec(id); break;
          case 'component':      result = loadComponentSpec(id); break;
          case 'interface':      result = loadInterfaceSpec(id); break;
          case 'implementation': result = loadImplementationSpec(id); break;
          case 'type':           result = loadTypeSpec(id); break;
          case 'group':          result = loadGroupSpecs().find((g) => g.id === id) ?? null; break;
        }
        if (!result) return pinnedAnswer(kind) ?? errText(unparsedSpecSentence(kind, id, getLoaderIssues()) ?? `Spec of kind "${kind}" with ID "${id}" does not exist.`);
        // A contract answers in STORED form, its sourced methods' resolved
        // signatures beside it as a derived marker (mcp_orchestrator.getSpec).
        let resolvedSignatures: ResolvedSignatureMarker[] = [];
        if (kind === 'interface') {
          const answer = storedContractAnswer(result as InterfaceSpec);
          result = answer.spec;
          resolvedSignatures = answer.resolvedSignatures;
        }
        // A filter that quietly returned nothing, or quietly returned everything,
        // would be the same silent drop this surface exists to end — so a name the
        // spec does not declare is refused, and a partial answer says it is one.
        if (methods !== undefined) {
          const declared = (result as { methods?: { name?: string }[] }).methods;
          if (!Array.isArray(declared)) {
            return errText(
              `A ${kind} spec declares no methods, so "methods" cannot filter it. Drop the argument to read `
              + `"${id}" whole; methods live on an interface, an implementation and a type.`,
            );
          }
          const names = declared.map((m) => String(m?.name));
          const unknown = methods.filter((n) => !names.includes(n));
          if (unknown.length > 0) {
            return errText(
              `${kind} "${id}" does not declare ${unknown.map((n) => `"${n}"`).join(', ')}. It declares: `
              + `${names.join(', ')}. Nothing was returned, so a misspelled name never reads as a method with no content.`,
            );
          }
          const kept = declared.filter((m) => methods.includes(String(m?.name)));
          partial = {
            shown: kept.map((m) => String(m?.name)),
            omitted: names.length - kept.length,
            warning:
              `PARTIAL: ${names.length - kept.length} of this spec's ${names.length} methods are not in this answer. `
              + 'Never re-author from it — sdd_define_interface and sdd_write_narrative REPLACE the method list, '
              + 'so every method missing here would be removed from the spec.',
          };
          result = { ...(result as object), methods: kept };
          resolvedSignatures = resolvedSignatures.filter((r) => methods.includes(r.method));
        }
        // A variant carries implementation guidance that attaches to the component
        // an implementer is holding — the right hook for platform guidance, with no
        // doctrine duplication. It reached only GENERATED agent files, so a hosted
        // agent never saw it; attach it here as a clearly-derived read-only field.
        const guidance = kind === 'component'
          ? resolveComponentVariantGuidance(result as { id: string; variant?: string })
          : null;
        // Two renderings of ONE answer. The text block folds both derived markers
        // into the spec, exactly as it always has — a client reading only text
        // sees no change. The structured twin keeps `spec` to what is STORED and
        // the markers beside it, so nothing derived can be re-authored by
        // accident.
        const resolved = resolvedSignatures.length > 0 ? { resolvedSignatures } : {};
        const folded = {
          ...(result as object),
          ...(partial ? { partialResult: partial } : {}),
          ...(guidance ? { variantGuidance: guidance } : {}),
          ...resolved,
        };
        return structured(JSON.stringify(folded, null, 2), {
          kind,
          id,
          spec: result as Record<string, unknown>,
          ...(partial ? { partialResult: partial } : {}),
          ...(guidance ? { variantGuidance: guidance } : {}),
          ...resolved,
        });
      } catch (e) {
        return errText(String(e));
      }
    }
  );

  reg<{ kind: 'subsystem' | 'component' | 'interface' | 'implementation' | 'type' | 'group'; id: string; dryRun?: boolean; force?: boolean; search?: string[] }>(server,
    'sdd_delete_spec',
    {
      description: 'Delete a spec and everything it contains — a contract with its implementations, a component with its contracts and owned members, a subsystem with its components and types — pruning the folders left empty. Refused, naming every reference, while a spec that stays still references what would go (the invalid references the deletion would introduce); force: true deletes anyway and leaves them for validate to report. Refused outright, the dry run included: a spec of another project (a member\'s spec read through this tree, `alias::name`, is deleted from that member\'s own root — the refusal names its folder), an id no spec of the kind holds (the refusal names what it might have meant: another kind holding it, the `<subsystem>::<id>` form of a type, the ids the kind holds), and the L0. dryRun answers the same plan and removes nothing. Like a rename, it reports `published` — every public name of this project a consumer reaches what goes through — and `breaks`: the consumers in reach (family members included, and checkouts in the `search` folders) whose specs reach one of those. The structured answer lists every spec removed, every reference, the published names, the consumers it breaks, and the tests that encode a removed method (when the project declares test roots).',
      inputSchema: {
        kind: z.enum(['subsystem', 'component', 'interface', 'implementation', 'type', 'group']).describe('The kind of spec to delete (a group takes only itself: it is refused while types or child groups still name it, unless forced)'),
        id: z.string().describe('The ID of the spec to delete'),
        dryRun: z.boolean().optional().describe('Answer with the plan — every spec that would be removed, every reference that would be left — and remove nothing'),
        force: z.boolean().optional().describe('Delete even though specs that stay still reference what goes, leaving those references for validate to report. Without it such a deletion is refused'),
        search: z.array(z.string()).optional().describe('Folders to scan for consumer checkouts outside the family (e.g. the folder holding sibling checkouts), relative to the bound project root or absolute'),
      },
      outputSchema: specDeletionOutput,
    },
    ({ kind, id, dryRun, force, search }) => {
      try {
        // mcp_orchestrator.deleteSpec step 1: the consumers, before anything goes.
        const consumers = externalConsumers(search?.map((d) => path.resolve(getProjectRoot(), d)));
        // Step 2: through the authoring seam, which refuses another project's
        // spec and an id nothing holds, and reports what the deletion publishes
        // and the tests a removed method invalidated.
        const deletion = deleteSpec(kind, id, dryRun, force);
        // Step 3: the consumers it breaks, narrowed to what they use of what goes.
        const breaks = consumers.map((c) => narrowedToUses(c, deletion.published)).filter((c): c is ExternalConsumer => c !== null);
        const answer = breaks.length > 0 ? { ...deletion, breaks } : deletion;
        // Step 4.
        return structured(renderDeletion(answer, (search ?? []).length > 0), answer, writeMessage({ ...answer, findingsChecked: undefined }, (search ?? []).length > 0,
          answer.findingsChecked === false ? [DELETION_UNCHECKED] : []));
      } catch (e) {
        return errText(String(e));
      }
    }
  );

  reg<{ kind: 'system' | 'subsystem' | 'component' | 'interface' | 'implementation' | 'type' | 'group'; id: string; delta: Record<string, any>; dryRun?: boolean; search?: string[] }>(server,
    'sdd_update_spec',
    {
      description: 'Patch an existing spec (system, subsystem, component, interface, implementation or type) with a granular delta, and answer with exactly what changed — and, under NO EFFECT, every path the delta named that the write did not act on. Type positions use the neutral type grammar: an alias (string[], T | null, Promise<T>) is stored canonical and listed under `respellings`; a position with no canonical spelling (number, an inline object, a literal union) is refused, naming the replacement. A delta edits what a spec says, never which spec it is: its id, createdAt, a component\'s or a type\'s subsystem, a contract\'s component and an implementation\'s contract are refused, naming the tool that owns the change. A component or contract write is judged in its tree too: a doctrine edge (a Portal depending on a Store) or a route another method binds is refused, as validate would report it. dryRun takes the same path as the write — the gate and the writer\'s parse included — and is refused exactly when the write would be; it only skips the disk.',
      inputSchema: {
        kind: z.enum(['system', 'subsystem', 'component', 'interface', 'implementation', 'type', 'group']).describe('The spec kind to update (group = a group: name, description, holds, intent, responsibility, parent, subsystem; system = the singleton L0 — vision, boundaries, globalRequirements, databases, and publicInterfaces: the project export table, each entry a re-export {from, component, interface, typeDef, as, name, type, details, audience: project|department|instance|partner|external} — from alone re-exports everything a subsystem exports)'),
        id: z.string().describe('The ID of the spec to update (namespaced if needed)'),
        delta: z.record(z.string(), z.any()).describe('The fields to merge. LISTS UPSERT by identity at every depth: naming one element leaves the others, and a named element merges field by field — a field left out, or null, keeps its stored value (a method named without "narrative" keeps its steps). Identity is name or id by default; dispatch by capability, lifecycle by phase+component+method, emits/subscribesTo by topic+event, trustedLinks by subsystem, publicInterfaces by component+interface (a re-export by from+item+interface+as), lint.allow by code+at, findings by code, errors by code, guards by component+method, boundaries by name, globalRequirements by description, cases by value, catches by error. Plain-value lists (owns, dependsOn, guarantees, reaches, requirements and boundaries written as text) append what they lack and keep what they hold. Restating a list with exactly its stored elements in another order REORDERS it. Remove an element with "action": "delete" beside its identity, a plain value as {"value": …, "action": "delete"}; [] clears a list; {"unset": ["basePath"]} removes an optional field (null means no change). NARRATIVE steps are addressed by stepNumber, applied in ascending order against the numbering earlier entries of the same delta left: "action": "insert" shifts later steps up, "delete" shifts them down — refused when a jump still targets the step, when a restated label or description does not match it, or for a loop/try/parallel header whose body stands. Stored jumps relocate; a jump the delta writes names the final numbering; "captureJumps": true on an insert lands entry jumps on the new step. An insert or delete names each prose "step N" in the method that now points at a moved or removed step (never rewritten); prose elsewhere is not checked. Every jump field has a *Label twin (toLabel, onFalseLabel, endLabel, a case or catch "label") resolved after the merge. Retyping a step names the fields it drops. lint: {"allow": [{code, at, covers, while, reason, evidence}]} silences a warning or notice on this spec: "at" is the site the finding reports (required when it reports one), "while" maps a declared measure to a limit (past it, the allow lapses), "covers" an aggregating finding\'s units, "evidence" what was measured (outside approval); errors never silence. Local ids are qualified as the loader qualifies them. Guards keep their order: restate all to reorder; new ones append. A key that is not a field at its depth is named back under NO EFFECT: read that list.'),
        dryRun: z.boolean().optional().describe('Ask what this delta WOULD do: the whole write runs — the gate and the writer\'s parse included — and answers the report it would produce, marked DRY RUN, with not one byte written.'),
        search: z.array(z.string()).optional().describe('Folders to scan for consumer checkouts outside the family, read when the delta removes contract methods: the removal names the consumers it breaks, as a rename does'),
      },
      outputSchema: specChangeReportOutput,
    },
    ({ kind, id, delta, dryRun, search }) => {
      try {
        // mcp_orchestrator.updateSpec step 1: a delta removing contract methods
        // reads the consumers before anything moves.
        const removes = kind === 'interface' && delta && typeof delta === 'object'
          && ((Array.isArray(delta.methods) && (delta.methods.length === 0 || delta.methods.some((m: any) => m?.action === 'delete' || m?.remove === true)))
            || (Array.isArray(delta.unset) && delta.unset.includes('methods')));
        // ...or writes the methods of an abstraction's contract, which consumers may implement.
        const abstractContract = kind === 'interface' && delta && typeof delta === 'object'
          && (Array.isArray(delta.methods) || (Array.isArray(delta.unset) && delta.unset.includes('methods')))
          && loadComponentSpec(loadInterfaceSpec(id)?.component ?? '')?.abstract === true;
        const consumers = removes || abstractContract ? externalConsumers(search?.map((d) => path.resolve(getProjectRoot(), d))) : [];
        // Step 2: the gated write. The change report was ALREADY a structure;
        // only the rendering was prose. Both channels carry it, from the one report.
        const report = updateSpecGated(kind, id, delta, dryRun);
        // Step 3: the public names a consumer reaches the abstraction's contract through.
        // Only a method added or removed, or a signature changed, breaks an implementer: prose does not.
        const changedMethods = [...new Set(report.changes.flatMap((c) => {
          const m = /^methods\.([^.]+)(?:\.(params|returns|signature|signatureFrom|async)(?:\.|$))?/.exec(c.path);
          if (!m) return c.path === 'methods' ? ['(all)'] : [];
          return m[2] || c.path === `methods.${m[1]}` ? [m[1]] : [];
        }))];
        const methodsChanged = changedMethods.length > 0;
        const implementedNames = abstractContract && methodsChanged
          ? new Set(publishedUsesOf([{ kind: 'interface', id }], []).map((u) => u.publicName))
          : new Set<string>();
        // Step 4: the consumers a removed published method breaks, and those implementing a changed abstraction.
        const breaks = report.published ? consumers.map((c) => narrowedToUses(c, report.published!)).filter((c): c is ExternalConsumer => c !== null) : [];
        for (const c of consumers) {
          // Each use names the methods that changed (members) beside the ones it implements now.
          const implemented = (c.uses ?? [])
            .filter((u) => implementedNames.has(u.publicName) && (u.implementedMembers ?? []).length > 0)
            .map((u) => ({ ...u, members: changedMethods.filter((m) => m !== '(all)') }));
          if (implemented.length === 0) continue;
          const held = breaks.find((b) => b.key === c.key && b.alias === c.alias);
          if (held) held.uses = [...(held.uses ?? []), ...implemented.filter((u) => !(held.uses ?? []).some((h) => h.publicName === u.publicName))];
          else breaks.push({ ...c, uses: implemented });
        }
        if (breaks.length > 0) report.breaks = breaks;
        const searched = (search ?? []).length > 0;
        // A removal's published block already says what was not searched: say it once.
        if (implementedNames.size > 0 && !searched && !(report.published ?? []).length) {
          report.notices.push(`Consumers implementing ${[...implementedNames].join(', ')} outside this family were not searched: pass search (a folder holding sibling checkouts) to name them.`);
        }
        return structured(renderChangeReport(report, removes ? searched : undefined), report, writeMessage(report, removes ? searched : undefined));
      } catch (e) {
        return errText(String(e));
      }
    }
  );

  reg<{ subsystem?: string; recursive?: boolean; detail?: StatusDetail }>(server,
    'sdd_get_status',
    {
      description: 'Get the status of the SDD spec tree. Answers a SUMMARY by default: the approval verdict, the counts per subsystem (members as projects), any Externals section and the Network line. Status does not validate: sdd_validate_tree lists the findings. Pass detail: review as a reviewer, for the last agent review\'s whole report and the ledger, detail: full for the whole per-spec tree with its completeness, and sdd_search_specs to look one spec up. Supports scoping and recursion controls. The structured content carries the answer (the text block, as `report`), the `detail` it is, and validatorVersion, the wairon release of the running server; the text ends with `wairon <version>`.',
      inputSchema: {
        subsystem: z.string().optional().describe('Only show status for the specified subsystem'),
        recursive: z.boolean().optional().describe('Whether to descend into the members this project declares (default: true)'),
        detail: z.enum(['summary', 'review', 'full']).optional().describe('summary (default): approval, counts per level and subsystem, what blocks the lock, what to read next (sdd_validate_tree for the findings). review: the summary with the last agent review\'s whole report and ledger, which a reviewer reads first. full: the whole report, as `wairon status` prints it over a local tree'),
      },
      outputSchema: getStatusOutput,
    },
    ({ subsystem, recursive, detail }) => {
      const asked: StatusDetail = detail ?? 'summary';
      // The tool's flag at the edge: recursive false is a member depth of 0, the default every level.
      const memberDepth = recursive === false ? 0 : undefined;
      // Step 1: the pending-transaction banner, led in the answer so an agent
      // sees it before a tree a crash may have half-swapped.
      const banner = pendingBanner().map((line) => `⚠ TRANSACTION PENDING: ${line}
`).join('');
      try {
        // STATIC import, not a lazy require: the server is bundled (tsup), and a
        // runtime require of a relative path resolves against the BUNDLE's
        // directory — where the module does not exist. This report was lazily
        // required from src/commands/status.ts once: it worked from the CLI
        // (whose bundle happened to contain that file) and failed on the HOSTED
        // data plane, where sdd_get_status answered "Cannot find module" instead
        // of the dashboard. The source module moved; the reason it must be bound
        // at the top of the file did not.
        // Step 1: the approvals — this project's own approval state and each
        // member's, every one computed at that project's OWN root, so the
        // states printed here are the ones status prints from the member's
        // root (status-agrees). The hosted data plane has already bound a
        // root within the credential's reach.
        let approvals;
        try {
          approvals = familyApprovals(memberDepth);
        } catch (e) {
          // An approval record that cannot be read is never answered as no
          // approval: the tool fails closed on it, naming the record.
          if (e instanceof LockRecordUnreadableError) throw e;
          approvals = undefined; // a tree that will not load: the report says why
        }
        const report = getStatusReport({
          subsystem,
          memberDepth,
          approvals,
        });
        // The text goes out whether or not the tree loaded. A client asking
        // after status most needs to hear that it will NOT load, and unlike
        // the terminal this tool has no exit code to spend on it — so the
        // report's `failed` fact belongs to `wairon status`, and the
        // explanation belongs here.
        // Step 2: which trees this answer spans, and the network it declares.
        const family = statusFamilyContext();
        const network = statusNetworkLine();
        // Step 3: what the lock says about the tree as it stands. An agent
        // reading this tool is deciding whether it may write code against these
        // specs, so a tree that has drifted from its approval is the single most
        // important thing this answer can carry — and silence reads exactly like
        // being current, which is what this tool used to answer.
        const verdict = approvalVerdict(approvals);
        // Steps 5-6: the externals compared with their live producers, offline
        // and advisory — an Externals section only when one moved, drifted or
        // could not be compared; the pin still gates.
        // Step 7: the cut, unless the whole report was asked for.
        const cut = statusAnswer(asked, { banner, family, network, report: report.text, verdict: verdict.text, externals: externalsSection(adviseExternals()), stages: stagesSection(), catalogue: catalogueSection(), practices: practicesSection(sessionPractices.entries()), review: reviewSection(asked, options.approvalSettings, options.approvalSettingsUnread), version: report.validatorVersion, failed: report.failed === true });
        // Step 18: on the hosted data plane, the hosted ways to approve and lock in place of the local CLI's.
        const text = options.hostedTools && !options.localDev ? hostedRoutes(cut) : cut;
        return structured(text, { validatorVersion: report.validatorVersion, report: text, detail: asked });
      } catch (e) {
        return errText(`${banner}${String(e)}`);
      }
    },
  );

  reg<{ aliases?: string[] }>(server,
    'sdd_pin_externals',
    {
      description: 'Pin the bound project\'s declared externals (.wai/project.yaml `externals`) — the named aliases, else all; a staged external from the version its producer\'s stage holds, which is resolved first (a version problem — an unknown stage, nothing released yet — is reported as the outcome and the previous pin stays) — into .wai/externals/<alias>.yaml and the inputs lock (.wai/inputs.lock.yaml), taking each pin from the producer\'s APPROVED state and recording the signature digest of every member the project\'s references use. A path external is read live and never pinned. Answers one outcome per alias (pinned, unchanged, unresolved, unreachable) with the references that land on no public name of the producer (export them from its L0 to pin them). A tree-scoped write: a producer the request may not read is reported unreachable, never read.',
      inputSchema: {
        aliases: z.array(z.string()).optional().describe('The aliases to pin; all declared externals when omitted'),
      },
      outputSchema: externalPinsOutput,
    },
    ({ aliases }) => {
      try {
        // Steps 1-2: the version each staged external's stage holds, then the pin from them.
        const { versions, pins } = pinResolved(aliases);
        const staged = versions.filter((v) => !aliases?.length || aliases.includes(v.alias));
        const lines = pins.length
          ? pins.map((p) => `${p.alias} → ${p.project ?? '?'}: ${p.outcome}${p.digest ? `, ${p.usedNames} used name(s)` : ''}${p.unexported.length ? `, ${p.unexported.length} unexported reference(s)` : ''}${p.detail ? ` — ${p.detail}` : ''}${describeStagePin(versions, p.alias)}`)
          : ['This project declares no externals.'];
        return structured(lines.join('\n'), { pins, ...(staged.length ? { stages: staged.map((v) => ({ alias: v.alias, stage: v.stage, ...(v.problem ? { problem: v.problem } : {}), ...(v.problem === undefined && (v.commit ?? v.number) !== undefined ? { version: v.commit ?? `v${v.number}` } : {}) })) } : {}) });
      } catch (e) {
        return errMessage(e);
      }
    },
  );

  reg<Record<string, never>>(server,
    'sdd_get_externals_status',
    {
      description: 'Each declared external\'s pin compared with its live producer at signature level — per used member unchanged, changed, renamed (with renamedTo: the name the producer\'s rename trace carries it to), removed or unlocked (used now but not in the lock) — each external\'s health (incompatible | unavailable | drifted | ok), and EXTERNAL_CHECK_UNAVAILABLE for anything that cannot be compared (an unreachable producer, an unexported reference, a producer outside the family), never a pass, and EXTERNAL_STAGE_UNKNOWN for a staged external whose producer\'s ladder has no such stage. A staged external is compared with the version its stage holds now (stage, pinnedVersion, liveVersion). Stale only when a used member changed, was renamed or went away. Git producers are fetched: this is the live comparison `wairon externals status` gates on. A tree-scoped read: writes nothing.',
      outputSchema: externalStatusesOutput,
    },
    () => {
      try {
        // Steps 1-2: the version each staged external's stage holds now, then the status against it.
        const statuses = statusResolved();
        const renames = (s: ExternalStatus): string => s.uses.filter((u) => u.state === 'renamed')
          .map((u) => `; ${[u.publicName, u.member].filter(Boolean).join('.')} renamed to ${u.renamedTo}`).join('');
        const lines = statuses.length
          ? statuses.map((s) => `${s.alias} → ${s.project}: ${s.sourceKind}, ${s.pinned ? 'pinned' : s.reachable && s.stage === undefined && (s.sourceKind === 'family' || s.sourceKind === 'path') ? 'read live' : 'not pinned'}, ${s.reachable ? (s.stale ? 'stale' : 'current') : 'unreachable'}${s.drifted ? ', drifted' : ''}, ${relationHealth(s)}${s.stage !== undefined ? `, stage ${s.stage} (pinned ${s.pinnedVersion ?? 'none'}, live ${s.liveVersion ?? 'unknown'})` : ''}${s.detail ? ` — ${s.detail}` : ''}${renames(s)}`)
          : ['This project declares no externals.'];
        return structured(lines.join('\n'), { statuses: statuses.map((s) => ({ ...s, health: relationHealth(s) })) });
      } catch (e) {
        return errMessage(e);
      }
    },
  );

  reg<{ alias: string; source?: string; project?: string; ref?: string; stage?: string; dir?: string; use?: string[]; description?: string; pin?: boolean; dryRun?: boolean }>(server,
    'sdd_add_external',
    {
      description: 'Declare one external of the bound project in .wai/project.yaml — the alias its specs will reference as `alias::name` and where the producer is, in the one location grammar members use (`../sibling`, `hosted:<id>`, `<git url>`, `<git url>#<commit>`; a `#<commit>` fixes the ref the pin follows) — then check it against the producer it reaches (the id it answers to, the `use` names it exports to this project; a contradiction takes the declaration back out) and pin it unless pin is false. Refusals are one sentence naming the accepted form. A producer that cannot be read leaves it declared and unpinned, saying why. Use it instead of editing .wai/project.yaml by hand. A tree-scoped write.',
      inputSchema: {
        alias: z.string().describe('The alias specs will reference the producer by (`alias::name`): [a-z0-9-_]+, not already a member or external'),
        source: z.string().optional().describe('Where the producer is: `../sibling`, `hosted:<id>`, `<git url>` or `<git url>#<commit>`; omitted, the relative path of the family project on disk that answers to the producer id is written for it'),
        project: z.string().optional().describe('The producer\'s project id when it differs from the alias'),
        ref: z.string().optional().describe('git only: the branch, tag or full commit the pin follows'),
        stage: z.string().optional().describe('The producer\'s stage to pin (staging, prod), from the version that stage holds: its git branch, or its released version without git; dev, or none, reads its dev design. Refused beside a ref or a `#<ref>` source. An unknown stage or a stage nothing was released to yet leaves the external declared and unpinned, saying so'),
        dir: z.string().optional().describe('git only: the producer\'s root inside the repository'),
        use: z.array(z.string()).optional().describe('Public names to import bare (`*` for all)'),
        description: z.string().optional().describe('What the producer is to this project'),
        pin: z.boolean().optional().describe('Pin right after declaring (default true)'),
        dryRun: z.boolean().optional().describe('Answer what would be declared, writing nothing'),
      },
      outputSchema: externalAdditionOutput,
    },
    (request) => {
      try {
        // Step 1: declare; steps 2-5: a staged external is pinned from the version its stage holds.
        const addition = addExternal(request);
        return additionAnswer(request, request.pin === false ? addition : pinStaged(addition));
      } catch (e) {
        return errMessage(e);
      }
    },
  );

  reg<{ alias: string; dryRun?: boolean }>(server,
    'sdd_remove_external',
    {
      description: 'Remove one external of the bound project: its declaration in .wai/project.yaml and its pin (the lock entry and the pinned snapshot) together, so no orphaned pin is left; an orphaned pin alone (a declaration someone deleted by hand) is removed too. Refused in one sentence when the alias is neither declared nor pinned. References to the alias are the validator\'s to report afterwards. Use it instead of editing .wai/project.yaml by hand. A tree-scoped write.',
      inputSchema: {
        alias: z.string().describe('The external to remove'),
        dryRun: z.boolean().optional().describe('Answer what would be removed, writing nothing'),
      },
      outputSchema: externalRemovalOutput,
    },
    ({ alias, dryRun }) => {
      try {
        const removal = dropExternal(alias, dryRun);
        if (removal.refusal) return { ...structured(removal.refusal, { ...removal }), isError: true };
        const declaration = removal.wouldRemove?.declaration ?? removal.removed;
        const pin = removal.wouldRemove?.pin ?? removal.unpinned;
        const what = [declaration || dryRun ? 'its declaration' : '', pin ? 'its pin (lock entry and snapshot)' : ''].filter(Boolean).join(' and ') || 'nothing more';
        return structured(dryRun ? `Dry run: would remove "${alias}" — ${what}. Nothing was written.` : `Removed "${alias}": ${what}.`, { ...removal });
      } catch (e) {
        return errMessage(e);
      }
    },
  );

  reg<{ alias: string; addUse?: string[]; removeUse?: string[]; source?: string; stage?: string; dryRun?: boolean }>(server,
    'sdd_update_external',
    {
      description: 'Change one declared external field by field: add and remove `use` imports, so this project\'s specs may name the producer\'s public names bare (e.g. so an `implements` of another project\'s trait may spell the producer\'s types as the producer does), and give it a new location without removing and re-adding it. An added name is checked against what the producer exports to this project, a new location against the id its producer answers to; the pin follows a new location (dropped for a path producer, read live; re-taken for a git or hosted one). Refusals are one sentence naming the closest exported names, the audience, or the id. Use it instead of editing .wai/project.yaml by hand. A tree-scoped write.',
      inputSchema: {
        alias: z.string().describe('The declared external whose `use` changes'),
        addUse: z.array(z.string()).optional().describe('Public names to import bare (`*` for all)'),
        removeUse: z.array(z.string()).optional().describe('Names to stop importing'),
        source: z.string().optional().describe('A new location: `../sibling`, `hosted:<id>`, `<git url>` or `<git url>#<commit>`; checked against the id its producer answers to, the pin following it'),
        stage: z.string().optional().describe('Move the external to this stage of its producer (staging, prod), the pin following from the version that stage holds; `dev` removes the stage (the producer\'s dev design is read again). Refused while its source carries a git ref'),
        dryRun: z.boolean().optional().describe('Answer the resulting list, writing nothing'),
      },
      outputSchema: externalUseChangeOutput,
    },
    ({ alias, addUse, removeUse, source, stage, dryRun }) => {
      try {
        const written = changeExternalUse({
          alias,
          ...(addUse !== undefined ? { add: addUse } : {}),
          ...(removeUse !== undefined ? { remove: removeUse } : {}),
          ...(source !== undefined ? { source } : {}),
          ...(stage !== undefined ? { stage } : {}),
          ...(dryRun ? { dryRun: true } : {}),
        });
        // Steps 2-5: an external moved to a stage is pinned from the version that stage holds.
        const change = stage !== undefined && stage !== 'dev' ? pinMoved(written, stage) : written;
        if (change.refusal) return { ...structured(change.refusal, { ...change }), isError: true };
        const moved = [change.added.length ? `+ ${change.added.join(', ')}` : '', change.removed.length ? `- ${change.removed.join(', ')}` : ''].filter(Boolean).join('; ') || 'no change';
        const list = change.use.length ? change.use.join(', ') : '(none)';
        return structured(`${dryRun ? 'Dry run: ' : ''}${alias}.use ${dryRun ? 'would be' : change.written ? 'is now' : 'is already'} [${list}] (${moved})${change.source ? `; location ${change.source}${change.pin ? `, pin ${change.pin}` : ''}` : ''}.`, { ...change, ...(dryRun ? { dryRun: true } : {}) });
      } catch (e) {
        return errMessage(e);
      }
    },
  );

  reg<{ query: string; limit?: number }>(server,
    'sdd_search_specs',
    {
      description: 'Answers "where is X designed?" and "which spec holds this file or symbol?". Finds design elements (subsystems, components, contracts, methods, types, fields, endpoints) from whatever you hold: a name, a fragment of one, an exact id, a project-relative source path, a symbol, or a phrase the design\'s prose uses (a setting name, a header, a message text — descriptions, intents and narrative step text, matched as whole words in order without regard to case, so timeout finds "request timeout" and never timeouts or timeoutMs; a query of fewer than 3 letters or digits is not matched against prose, and a prose match ranks below a match on part of a name). One line per match: id, kind, place, evidence, approval state, sourcePath (or planned) and the brief id of the component that covers it. Matches are graded by evidence (id, declared, resolved, syntactic, text), strongest first; the closing line says what was searched and what was not. Take a returned id to sdd_find_references or sdd_get_spec. A read: writes nothing.',
      inputSchema: {
        query: z.string().describe('A name, id, fragment, source path, symbol or prose phrase'),
        limit: z.number().int().positive().optional().describe('The most matches to list (default 10); the answer says how many more there were'),
      },
      outputSchema: searchSpecsOutput,
    },
    ({ query, limit }) => {
      try {
        const answer = lookupSearch(query, limit);
        return structured(answer.text, { report: answer.text, result: answer.result });
      } catch (e) {
        return errMessage(e);
      }
    },
  );

  reg<{ target: string; expand?: string[]; includeText?: boolean }>(server,
    'sdd_find_references',
    {
      description: 'Answers "who uses X?" and "what breaks if I change it?". For one element (a component, contract method, type, field or source file; use sdd_search_specs first when you only hold a fragment) lists everything that refers to it: design references (dependencies, call steps, type positions, exports used), code references (calls and imports, file:line where known), tests, bare-name text mentions, the waivers that cover it, and where design and code disagree (declared-only: the spec says it, the code does not do it; observed-only: the code does it, no spec says so). Each is graded by evidence and agreement; the target line carries the impact (how far a change reaches). Default text keeps each group to its strongest five: name a group in expand (design, code, tests, text, waivers, declared-only, observed-only) to read it whole. An ambiguous target answers candidates; call again with one exact id. A read: writes nothing.',
      inputSchema: {
        target: z.string().describe('An exact id from sdd_search_specs (a spec id, owner.member, portal.verb) or a project-relative file path'),
        expand: z.array(z.enum(['design', 'code', 'tests', 'text', 'waivers', 'declared-only', 'observed-only'])).optional().describe('Groups to write whole instead of their strongest five'),
        includeText: z.boolean().optional().describe('Also count bare-name mentions in prose (default: off)'),
      },
      outputSchema: findReferencesOutput,
    },
    ({ target, expand, includeText }) => {
      try {
        const answer = lookupReferences(target, expand, includeText);
        return structured(answer.text, { report: answer.text, result: answer.result });
      } catch (e) {
        return errMessage(e);
      }
    },
  );

  reg<{ search?: string[] }>(server,
    'sdd_list_consumers',
    {
      description: 'Who consumes the bound project — the producer\'s answer to "who breaks if I change my surface": every project of the family in reach that declares it (as an external or a member), and, with search, every project root in (or directly under) the named folders that declares it as an external by a path source reaching it or a git source naming its id — a sibling checkout outside the family. Each with the alias, the public names its specs use, and the names it still writes that this project no longer exports. A read: writes nothing.',
      inputSchema: {
        search: z.array(z.string()).optional().describe('Folders to scan for consumers outside the family (e.g. the folder holding the sibling checkouts), relative to the bound project root or absolute'),
      },
      outputSchema: externalConsumersOutput,
    },
    ({ search }) => {
      try {
        const root = getProjectRoot();
        const consumers = externalConsumers(search?.map((d) => path.resolve(root, d)));
        const lines = consumers.length
          ? consumers.map((c) => {
            const { calls, implements: implemented } = consumerMethodLabels(c);
            return `${c.project} (${c.section}.${c.alias})${c.found ? ` [${c.directory}]` : ''}: ${c.names.length ? c.names.join(', ') : 'declares it, uses no name yet'}${c.broken?.length ? ` — still writes ${c.broken.join(', ')} (no longer exported)` : ''}${calls.length ? `; calls ${calls.join(', ')}` : ''}${implemented.length ? `\n  implements: ${implemented.join(', ')}` : ''}`;
          })
          : [`No project ${search?.length ? 'of the family in reach, nor in the searched folders,' : 'of the family in reach'} consumes this project.${search?.length ? '' : ' Pass search with the folder holding sibling checkouts to look outside the family.'}`];
        return structured(lines.join('\n'), { consumers }, search?.length ? undefined : 'Only the family in reach was looked at: pass search with the folder holding sibling checkouts to look outside it.');
      } catch (e) {
        return errMessage(e);
      }
    },
  );

  reg<{ against?: string }>(server,
    'sdd_surface_diff',
    {
      description: 'The bound project\'s public-surface changelog: its export table now against the same table at its last committed approval (the last commit that changed .wai/lock.json; after `wairon upgrade`, until a lock records a new approval, that is the upgraded tree, and the label says it is the upgrade of the last approval) — or at a named git revision, or in a saved native surface snapshot file — as names and contract methods added, removed, renamed (from the rename trace) and changed in signature. Against a revision it also covers the project\'s own HTTP Portals (its service API, exported or not), and every type its shapes name from a pinned external or a member project is expanded from the pin or member of each side — so a re-pin that reshapes the project\'s own wire format is a change here. A field rename keeps its row beside a type rename, and a type reshaped only by a rename it embeds says which. What a producer writes release notes from and weighs a breaking change by (pair it with sdd_list_consumers). A read: writes nothing.',
      inputSchema: {
        against: z.string().optional().describe('A git revision (branch, tag, commit) or a saved native surface snapshot file to compare with; the last committed approval when omitted'),
      },
      outputSchema: surfaceDiffOutput,
    },
    ({ against }) => {
      try {
        const diff = surfaceDiff(against);
        const lines = diff.changes.length
          ? diff.changes.map((c) => `${c.kind} ${c.member ? `${c.name}.${c.member}` : c.name} — ${c.detail}`)
          : ['no change — every exported name, method and signature is as it was'];
        return structured(`Public surface of "${diff.project}" against ${diff.against}:\n${lines.join('\n')}`, { ...diff });
      } catch (e) {
        return errMessage(e);
      }
    },
  );

  // Served locally and on the hosted data plane as a read: inside a hosted request the diff reads
  // no path (the record's or a caller-named one) and reaches a source only as `hosted:<id>`
  // through the request's record lookup, so a caller can never point it at a server folder.
  {
    reg<{ source?: string; fields?: boolean }>(server,
      'sdd_origin_diff',
      {
        description: 'The bound clone\'s origin diff — how this clone and its source moved since the clone, spec by spec: diverged here, moved or removed at the source, moved on both sides (to reconcile by hand), added and removed on either side, dropped by the depth, and the implementations listed for review; with fields, each moved spec\'s field changes from the source to the clone. When the source is out of reach the answer says why and lists only what moved in the clone. Served locally and on the hosted data plane as a read (project:read over the bound clone); hosted, the source is reached only as `hosted:<id>`, through a record the caller may read, and no path is read. The structured content carries the report. A read: writes nothing. Refuses a project that is not a clone, or a clone without an origin record.',
        inputSchema: {
          source: z.string().optional().describe('The source\'s location read instead of the one the origin record names (the source was moved, renamed or is checked out elsewhere): a folder, absolute or relative to the project root, or `hosted:<id>`'),
          fields: z.boolean().optional().describe('Add the field view: each moved spec\'s field changes from the source to the clone'),
        },
        outputSchema: originDiffOutput,
      },
      ({ source, fields }) => {
        try {
          // mcp_portal.diffOrigin: dispatch to the origin diff workflow; a refusal is answered as an error.
          // mcp_orchestrator.diffOrigin step 1: the bound clone's origin diff through the core client adapter,
          // the source location override passed as given (a folder the diff resolves against the project root, or hosted:<id>).
          const report = diffOrigin(source, fields);
          // Step 2: the report, as text and structured content.
          return structured(originDiffText(report), { ...report });
        } catch (e) {
          return errMessage(e);
        }
      },
    );
  }

  reg<{ to?: string }>(server,
    'sdd_get_network_flows',
    {
      description: 'The allowed-flows matrix derived from the design: who reaches which Portal verb, over which transport and binding, through which declared networks and gateway, on what evidence (a modelled call, or a declared entry with its caller). Only network transports (HTTP, gRPC, GraphQL, MessageBus, Custom) produce flows; in-process and local verbs never do. At a project that declares members it is the matrix of the whole family, and a network-scoped entry the family proves is narrowed to its modelled callers. Optionally filtered to the flows into one project, Portal or verb. A tree-scoped read: writes nothing.',
      inputSchema: {
        to: z.string().optional().describe('Keep only the flows into this project, project::portal or project::portal.verb'),
      },
      outputSchema: networkFlowsOutput,
    },
    ({ to }) => {
      try {
        const flows = networkFlows(to ?? null);
        const text = flows.length ? flows.map(flowLine).join('\n') : (to ? `No flow reaches ${to}.` : 'No network-transport flows: in-process and local verbs never produce one.');
        return structured(text, { flows });
      } catch (e) {
        return errMessage(e);
      }
    },
  );

  reg<{ from: string; to: string }>(server,
    'sdd_explain_flow',
    {
      description: 'Why one party may reach another, from the design: each allowing flow with its chain from the declared entry or the modelled call through every network and gateway it crosses, or that nothing allows it (with what reaches the callee instead). The parties are design names: from is outside, network[:<id>], a project, a subsystem or a component; to is a project, a Portal or a portal.verb. A tree-scoped read: writes nothing.',
      inputSchema: {
        from: z.string().describe('The caller: outside, network[:<id>], a project, a subsystem, or a (project::)component'),
        to: z.string().describe('The callee: a project, a (project::)portal, or a (project::)portal.verb'),
      },
      outputSchema: flowExplanationOutput,
    },
    ({ from, to }) => {
      try {
        const explanation = explainNetworkFlow(from, to);
        const head = explanation.allowed ? `${from} may reach ${to}:`
          : explanation.unknown?.length ? `unknown party: ${explanation.unknown.join(', ')}:`
            : explanation.refusedBy?.length ? `${from} may NOT reach ${to} — the gate refuses the flow:`
              : explanation.inProcess ? `${to} is reached in-process — never a network flow:`
                : `${from} may NOT reach ${to}:`;
        return structured([head, ...explanation.chain.map((l) => `  ${l}`)].join('\n'), { ...explanation });
      } catch (e) {
        return errMessage(e);
      }
    },
  );

  reg<{ declared: boolean; description?: string }>(server,
    'sdd_set_network',
    {
      description: 'Declare (declared: true, with an optional description) or remove (declared: false) the bound project\'s `network` in .wai/project.yaml: that this project and every member below it form one isolated network boundary. It changes which rules fire (GATEWAY_BYPASSED, ENTRY_UNPROVEN, ...), so run sdd_validate_tree after it; it is part of the approval identity, so the human re-locks. Use it instead of editing .wai/project.yaml by hand. A project-scoped write.',
      inputSchema: {
        declared: z.boolean().describe('true declares the network, false removes the declaration'),
        description: z.string().optional().describe('What the network encloses, in the project\'s words (shown on the network diagram); only with declared: true'),
      },
      outputSchema: networkDeclarationOutput,
    },
    ({ declared, description }) => {
      try {
        if (!declared && description !== undefined) return errText('sdd_set_network: a description goes with declared: true — removing the declaration takes none.');
        const written = declareNetwork(declared, description ?? null);
        const text = declared
          ? (written ? `Declared this project's network${description ? ` ("${description}")` : ''}. Run sdd_validate_tree: the network rules now judge the design. The human re-locks once it validates.` : 'This project already declares that network: nothing was written.')
          : (written ? 'Removed this project\'s network declaration. Run sdd_validate_tree; the human re-locks.' : 'This project declares no network: nothing was removed.');
        return structured(text, { written, declared }, text);
      } catch (e) {
        return errMessage(e);
      }
    },
  );

  reg<{ set?: Record<string, unknown>; unset?: string[]; add?: Record<string, string[]>; remove?: Record<string, string[]>; why?: string; dryRun?: boolean }>(server,
    'sdd_update_rules',
    {
      description: 'Change the bound project\'s `rules` in .wai/project.yaml granularly — `set` (path: value, e.g. {"conformance.requireCode": true, "sddRuleSeverity.UNUSED_COMPONENT": "notice"}), `unset`, and `add`/`remove` on list fields (conformance.unclaimed, sourceRoots, exclude, testRoots, metaAgentTags); paths are relative to `rules`. Each value is checked against the rules schema. Setting a rule below its default severity is a LOWERING: it needs `why`, which is written beside it, and every run keeps reporting it (RULE_LOWERED) — quieting a rule is never a fix for its finding, only a decision the human approves. The debt register is not changed here (sdd_carry_findings). The rules are part of the approval, so the human re-locks after a written change. Use it instead of editing .wai/project.yaml by hand. Answers the rules before and after and every rule lowered; dryRun writes nothing. A tree-scoped write.',
      inputSchema: {
        set: z.record(z.string(), z.unknown()).optional().describe('Path (relative to rules, dotted) to value: each value is written at its path and checked against the rules schema'),
        unset: z.array(z.string()).optional().describe('Paths removed, so the setting falls back to its default'),
        add: z.record(z.string(), z.array(z.string())).optional().describe('List path to entries appended when absent'),
        remove: z.record(z.string(), z.array(z.string())).optional().describe('List path to entries removed'),
        why: z.string().optional().describe('Why the change lowers a rule below its default severity; required when it does, and written as that code\'s severityReasons entry'),
        dryRun: z.boolean().optional().describe('Answer what the change would do and write nothing'),
      },
    },
    ({ dryRun, ...change }) => {
      try {
        const revision = reviseProjectRules(change, dryRun ?? false);
        const next = revision.wrote ? 'The rules are part of the approval: the human re-locks. Run sdd_validate_tree.' : undefined;
        const lowered = revision.lowered.map((l) => `${l.code}: ${l.from} -> ${l.to} (${l.why ?? 'no reason'})`);
        const head = !revision.wrote
          ? (dryRun ? 'Dry run: nothing was written.' : 'The rules already read that way: nothing was written.')
          : 'Wrote the rules to .wai/project.yaml.';
        const text = [
          head,
          lowered.length > 0 ? `Lowered below their default (every run reports each as RULE_LOWERED with its reason): ${lowered.join('; ')}.` : 'No rule was newly lowered.',
          next ?? '',
          JSON.stringify({ before: revision.before, after: revision.after }, null, 2),
        ].filter((line) => line !== '').join('\n');
        return structured(text, { ...revision }, next);
      } catch (e) {
        return errMessage(e);
      }
    },
  );

  reg<{ action: 'add' | 'extend' | 'revise' | 'remove'; group?: number; kind?: 'drift' | 'undecided' | 'owed' | 'unreadable'; why?: string; revisit?: string | null; findings?: { code: string; spec: string; at: string; covers?: string[] }[]; dryRun?: boolean }>(server,
    'sdd_carry_findings',
    {
      description: 'Change the conformance debt register (`rules.conformance.carried`) in .wai/project.yaml — `add` a reason group (kind: drift | undecided | owed | unreadable, why, optional revisit; owed is a design deliberately ahead of its code, for UNREALIZED_METHOD and METHOD_SOURCE_PATH_MISSING) with its findings ({code, spec, at, covers?}), `extend` a group with findings, `revise` a group\'s kind, why or revisit, or `remove` findings from a group (the whole group when none are named). Groups are addressed by position; dryRun shows which group that is. Only a code a rule declares carryable may be carried. An entry is the claim that a finding is right and unpaid, never that it is wrong — for that, fix the spec or the code. Run sdd_validate_tree after it: it names a unit a carried finding reports that the entry does not list, and an entry that stopped applying. Use it instead of editing .wai/project.yaml by hand. Answers the register before and after. A tree-scoped write.',
      inputSchema: {
        action: z.enum(['add', 'extend', 'revise', 'remove']).describe('What the change does'),
        group: z.number().int().min(0).optional().describe('The reason group\'s position (0-based); required for extend, revise and remove'),
        kind: z.enum(['drift', 'undecided', 'owed', 'unreadable']).optional().describe('The group\'s kind: required for add, optional for revise'),
        why: z.string().optional().describe('The group\'s reason: required for add, optional for revise'),
        revisit: z.string().nullable().optional().describe('What would settle a provisional classification; null on revise removes it'),
        findings: z.array(z.object({
          code: z.string().describe('The finding\'s issue code, which a rule must declare carryable'),
          spec: z.string().describe('The spec the finding is anchored to'),
          at: z.string().describe('The site inside that spec the finding names'),
          covers: z.array(z.string()).optional().describe('The units an aggregating finding covers'),
        })).optional().describe('The findings to add (add, extend) or remove (remove; by code, spec and at)'),
        dryRun: z.boolean().optional().describe('Answer what the change would do and write nothing'),
      },
    },
    ({ dryRun, ...change }) => {
      try {
        const revision = reviseProjectDebt(change, dryRun ?? false);
        const next = 'Run sdd_validate_tree: it names a unit a carried finding reports that its entry does not list, and an entry that stopped applying.';
        const head = !revision.wrote
          ? (dryRun ? 'Dry run: nothing was written.' : 'The register already reads that way: nothing was written.')
          : 'Wrote the debt register to .wai/project.yaml.';
        const text = [
          head,
          `The register held ${revision.before.length} reason group${revision.before.length === 1 ? '' : 's'} and now holds ${revision.after.length}.`,
          next,
          JSON.stringify({ before: revision.before, after: revision.after }, null, 2),
        ].join('\n');
        return structured(text, { ...revision }, next);
      } catch (e) {
        return errMessage(e);
      }
    },
  );

  reg<{ name?: string; description?: string; projectType?: string; executionTier?: string; selectPacks?: PackSelection[]; deselectPacks?: string[]; useGlobalPacks?: boolean; targets?: TargetConfig[]; composition?: CompositionConfig; usePractices?: string[]; stages?: StageDeclaration[]; history?: HistorySettings; search?: string[]; dryRun?: boolean }>(server,
    'sdd_configure_project',
    {
      description: 'Change the bound project\'s own settings in .wai/project.yaml — name, description, projectType, execution tier, packs to select and deselect, useGlobalPacks, targets, composition, the stage ladder (stages; with search folders, a removed or renamed stage names the consumers there that pin it), the history settings of dev (history: log, logEntries and checkpoints, the last two at least 1; on a hosting server only checkpoints) and the practices selected for the whole project (usePractices; a session picks its own with sdd_use_practices); each only when stated. Members, externals, network and rules have their own tools. Answers the configuration before and after and the parts of the approval the change moves (packs, composition, projectType), which the human re-locks. Use it instead of editing .wai/project.yaml by hand. dryRun writes nothing. A tree-scoped write.',
      inputSchema: {
        name: z.string().optional().describe('The project\'s human-readable name'),
        description: z.string().optional().describe('The project\'s description'),
        projectType: z.string().optional().describe('The governing profile (backend, frontend, ...)'),
        executionTier: z.string().optional().describe('execution.tier, the execution-budget dial'),
        selectPacks: z.array(PackSelectionSchema).optional().describe('Packs to select (a re-selected pack moves last)'),
        deselectPacks: z.array(z.string()).optional().describe('Pack names to deselect'),
        useGlobalPacks: z.boolean().optional().describe('extensions.useGlobalPacks'),
        targets: z.array(TargetConfigSchema).optional().describe('The output targets, replacing the stored list'),
        composition: CompositionConfigSchema.optional().describe('The composition policy, replacing the stored one'),
        usePractices: z.array(z.string().min(1)).optional().describe('Practice entries to add to practices.use (the whole project), each appended after the entries already there; one already present stays where it is; `!<id>` drops an inherited practice. A practice selection is process and moves nothing the lock approves'),
        stages: z.array(StageDeclarationSchema).optional().describe('The stage ladder, lowest first (the first is dev), replacing the stored one; an empty list removes it. Every stage names its branch in a git repository. Refused for a reorder, a missing or moved dev, a duplicate name or branch, or a part. Configuration outside the approval: no re-lock'),
        history: HistorySettingsSchema.optional().describe('Dev\'s history settings, each field stated replacing the stored one: log (a git-less local project appends its locks, checkpoints and resets to .wai/.local/history.jsonl; default true), logEntries (how many entries the log keeps; at least 1, default 200) and checkpoints (how many unkept checkpoints are kept; at least 1, default 10). On a hosting server only checkpoints may be stated. Configuration outside the approval: no re-lock'),
        search: z.array(z.string()).optional().describe('Folders holding consumer checkouts (relative to the bound project root or absolute): a ladder change (stages) that removes or renames a stage names the consumers found there that pin it, which would read EXTERNAL_STAGE_UNKNOWN. Without it no consumer is looked for'),
        dryRun: z.boolean().optional().describe('Answer what the change would do and write nothing'),
      },
    },
    ({ dryRun, search, ...change }) => {
      try {
        const revision = reviseProjectSettings(change, dryRun ?? false, search);
        const next = revision.approvalMoves.length > 0
          ? `The change moves what the lock approves (${revision.approvalMoves.join(', ')}): the human re-locks.`
          : 'The change moves nothing the lock approves.';
        const head = !revision.wrote
          ? (dryRun ? 'Dry run: nothing was written.' : 'The configuration already reads that way: nothing was written.')
          : 'Wrote the project settings to .wai/project.yaml.';
        const text = [
          head,
          next,
          ...(revision.stageNotes ?? []),
          ...(revision.strandedConsumers?.length ? [`Stranded consumers (${revision.strandedConsumers.length}): ${revision.strandedConsumers.map((c) => `${c.project} (${c.alias}, stage ${c.stage}) at ${c.directory}`).join('; ')}.`] : []),
          JSON.stringify({ before: revision.before, after: revision.after }, null, 2),
        ].join('\n');
        return structured(text, { ...revision }, next);
      } catch (e) {
        return errMessage(e);
      }
    },
  );

  reg<{ alias: string; description: string; dryRun?: boolean }>(server,
    'sdd_update_member',
    {
      description: 'Set, or with an empty text clear, the description of one member the bound project declares in .wai/project.yaml `members`, keeping every other part of its entry. The text is stored exactly as given, line breaks and paragraphs included, and is refused, writing nothing, if it would not read back equal. A member\'s description documents the family; it is outside every approval, so nothing is re-locked. Use it instead of editing .wai/project.yaml by hand. Answers the description before and after. dryRun writes nothing. Moving a git member\'s pin is the human\'s `wairon member update`. A tree-scoped write.',
      inputSchema: {
        alias: z.string().min(1).describe('The member\'s alias'),
        description: z.string().describe('The new description; empty clears it'),
        dryRun: z.boolean().optional().describe('Answer the change and write nothing'),
      },
    },
    ({ alias, description, dryRun }) => {
      try {
        const change = reviseMember(alias, description, dryRun ?? false);
        const next = 'A member\'s description is outside every approval: nothing re-opens, no re-lock is owed.';
        const head = !change.written
          ? (dryRun ? 'Dry run: nothing was written.' : 'The description already reads that way: nothing was written.')
          : `Wrote the description of "${alias}" to .wai/project.yaml.`;
        const text = [
          head,
          next,
          JSON.stringify({ before: change.before ?? null, after: change.after ?? null }, null, 2),
        ].join('\n');
        return structured(text, { ...change, approvalMoves: [] }, next);
      } catch (e) {
        return errMessage(e);
      }
    },
  );

  // The practice entries this session picked (sdd_use_practices): one store per
  // server instance, so a session keeps them and two sessions never share. A session
  // resumed after losing the shared wairon starts from the entries it had picked.
  const sessionPractices = new SessionPracticeStore();
  if (options.practices) sessionPractices.replace(options.practices);

  reg<{ add?: string[]; drop?: string[] }>(server,
    'sdd_use_practices',
    {
      description: 'List the practices the loaded extension packs declare and pick the ones in force for THIS session: add a practice on top of the project\'s selection (project.yaml `practices`), or drop one, the project\'s own included. Answers the practices available, the project\'s, this session\'s entries, those now in force and their guidance. A local (stdio) session keeps its picks, and the briefs it fetches afterwards with sdd_get_agent_brief carry them; the hosted server is built per request, so there the answer covers that call only (remembered: false). Never changes project.yaml. Call with no arguments to only list.',
      inputSchema: {
        add: z.array(z.string().min(1)).optional().describe('Practice ids to put in force for this session'),
        drop: z.array(z.string().min(1)).optional().describe('Practice ids to take out of force for this session, the project\'s own included'),
      },
    },
    ({ add, drop }) => {
      try {
        // Steps 1-2: the declared practices and the project's selection.
        const declared = loadProjectExtensions().practices ?? [];
        const selection = practiceSelection() ?? undefined;
        // Steps 3-4: refuse an id no loaded pack declares, changing nothing.
        const ids = new Set(declared.map((p) => p.id));
        const unknown = [...(add ?? []), ...(drop ?? [])].filter((id) => !ids.has(id));
        if (unknown.length > 0) {
          const offered = declared.length > 0 ? `The loaded packs declare: ${declared.map((p) => p.id).join(', ')}.` : 'No loaded pack declares any practice.';
          return errText(`Unknown practice ${unknown.map((id) => `"${id}"`).join(', ')}: no loaded extension pack declares it. ${offered} Nothing was changed.`);
        }
        // Steps 5-7: apply add then drop to the session's entries and keep them.
        let entries = sessionPractices.entries();
        for (const id of add ?? []) {
          entries = entries.filter((e) => e !== id && e !== `!${id}`);
          entries.push(id);
        }
        for (const id of drop ?? []) {
          entries = entries.filter((e) => e !== id && e !== `!${id}`);
          entries.push(`!${id}`);
        }
        sessionPractices.replace(entries);
        // Steps 8-9: the report.
        const project = resolvePractices(selection);
        const inForce = resolvePractices(selection, { session: entries });
        const report: PracticeReport = {
          available: declared.map((p) => ({ id: p.id, description: p.description, pack: p.pack })),
          project,
          session: entries,
          inForce,
          guidance: practiceSections(inForce, declared) ?? '',
          remembered: !options.hostedTools,
        };
        return json(report);
      } catch (e) {
        return errText(String(e));
      }
    },
  );

  reg<{ agentId: string }>(server,
    'sdd_get_agent_brief',
    {
      description: 'Compose the LIVE delegation brief for one resolved agent: the fully rendered instruction body plus the ownedPaths/readPaths scope fence, the codeFence (where the agent may write CODE: exactly the files its specs alone name, planned ones included, never a folder glob; empty when no file is named yet — then declare the planned sourcePath, which costs no re-lock) and the sharedPaths (files it may touch only for its own needs: files other components\' specs name too, the module setup on the way to its code, unnamed helpers beside it — a shared responsibility is a design change to report) — the dynamic replacement for generated per-component agent files. A COMPONENT id (or `<component>-implementer`) composes that one component\'s implementer brief, with no agent files and no setting needed. Fetch a brief and spawn a generic subagent with it: always fresh after a re-lock, no session restart needed. List agent ids via listAgents or resources/list (the wairon-agent:// entries).',
      inputSchema: {
        agentId: z.string().describe('The resolved agent id (list via listAgents or resources/list), or a component id for that component\'s implementer brief'),
      },
    },
    ({ agentId }) => {
      try {
        // The brief carries the practices this session picked.
        return json(withoutRepeats(composeAgentBrief(agentId, sessionPractices.entries())));
      } catch (e) {
        return errText(String(e));
      }
    },
  );

  // ── The approval handshake: the human approves, an agent may review and lock ──
  reg<{ report: ReviewReport }>(server,
    'sdd_review',
    {
      description: 'Record an AGENT REVIEW of the design as it stands — your report, no verdict: the verdict follows from your findings against the review gate the human set (an open finding at or above it asks for changes; none approves). The report: the findings (known false), each with its reference, its severity (required: critical when the design would ship broken or unsafe — data loss, a security hole, a contract that cannot be met; error for a contradiction between specs, a broken contract or a doctrine rule broken; warning for a gap, an ambiguity or an unstated decision an implementer would have to guess; note for wording, naming or style), security true on anything about authentication, authorization, secrets, injection or data exposure whatever its severity, the spec id it is about whenever it is about one spec, new or a recurrence of a claim an earlier round fixed, and the series id of the ledger finding it continues when it does (an open one still standing, or a settled one found false again as a recurrence; never a settled finding reported anew, and each id once); the claims you checked and found true, each with what you checked it against (a file and line, or a search and its result; never a spec sentence or a comment); the claims of the change you did not check; and after implementation the components whose code you read for what the design never asked for and those you did not; a reference is a spec reference or, for code, a file and line. You never send a ruling: only the human ignores a finding, and a finding carrying one is refused (REVIEW_RULING_SENT). A finding the human ignored that you repeat unchanged (same ref, spec, text, severity and security as sdd_get_status with detail: review shows it) keeps its ruling: the server carries it; a finding you change is open again. A finding naming an id the ledger does not hold, or an id another finding names too, is refused (REVIEW_FINDING_ID). The findings are stored sorted (security first, then by severity), and their stored numbers are the ones the human sees; a finding sent without an id that repeats a finding of the latest round word for word (same ref, spec, text, severity and security) keeps that finding\'s id, and any other gets a new one (`R<round>.<n>`). The review is the next round of the review series since the last lock, of the kind sdd_get_status names (full, delta or sweep). For the reviewer the sdd-review skill describes: a subagent the author started and handed only the review, or a fresh session opened in this project where the AI tool has no subagents — never the author reviewing its own work in its own context. Accepted only while the approval settings ask for an agent review; otherwise refused, naming the settings. Refused for a report naming no claim as checked and none as unchecked (REVIEW_UNACCOUNTED). It validates first: a design with errors is refused, and so is a report whose design changed while it was validated (review it as it stands then). It answers the review recorded, with its derived verdict, its round and kind, without the per-spec digests; its text names the review gate in force and marks each open finding at or above it as blocking. A review counts for the design exactly as it stands: any change after it needs a new review. The human sees the report, and which session recorded it, beside their Approve button, and may ignore a finding there or with `wairon review ignore`, which changes the verdict without a new review; the next reviewer reads it in sdd_get_status with detail: review.',
      inputSchema: {
        report: reviewReportSchema.describe('The findings (known false, each with its severity, its security tag where it concerns security, the spec it is about where it is about one, new or a recurrence, and the series id of the ledger finding it continues when it does; never a ruling), the claims checked with their evidence (known true), the claims left unchecked, and after implementation the components whose code was and was not examined'),
      },
    },
    ({ report }) => reviewDesign(server.server.getClientVersion()?.name ?? 'unknown agent', currentSessionId(), report),
  );

  reg<Record<string, never>>(server,
    'sdd_lock',
    {
      description: "Lock the design as it stands once it is approved — the long mechanical run (validate as complete, write .wai/lock.json, refresh the owed build inputs and the generated outputs) carried out for the approver. The approval settings decide what must exist first: by default a human's approval of exactly this design (`wairon review approve`, or Approve in `wairon dev`); with agent review on, also an agent review of it (sdd_review, by a reviewer the sdd-review skill describes) with no open finding at or above the review gate; with the approver set to agent, the agent itself approves and the record reads unratified until a human locks the same design. A human's approval of exactly this design always records that human as the approver, so an agent carrying it out over an agent's unratified record ratifies it. A record that already certifies the design stands as its own approval: the run keeps it (current) and still refreshes owed inputs. Not approved and no certifying record: the run refuses before writing anything, naming what is missing. In a checkout attached to a hosted project (its binding, or WAIRON_REMOTE_URL and WAIRON_REMOTE_PROJECT, with a credential for that instance) the instance judges and records the lock as this agent's. Answers what the lock did as its outcome, read from the report the run writes to a fresh file outside the repository (WAIRON_LOCK_REPORT_FILE), never from its output — written (commit .wai/lock.json with the change), current (the record already certified this design: nothing to commit, unless the owed build inputs it refreshed changed .wai/inputs.lock.yaml — inputsRefreshed — which is then committed), hosted (routed to the hosted project this checkout is bound to: the instance locked it, or kept the record it held; certified names the identity the instance certified, kept whether it kept its record, and matchesLocal whether that is the design of this checkout's tree as it stands — absent, and said so, when the checkout has no spec tree of its own to compare), nothing_to_approve (no design below the L0, here or on the instance: no record exists), not_approved, or refused (a refusal of the instance is worded from its answer, and an instance the run never reached is said to be unreachable, never to have refused; a run that wrote no report is refused) — with locked true only for written, current and hosted, the approver recorded, and what the lock printed.",
      inputSchema: {},
    },
    () => lockDesign(server.server.getClientVersion()?.name ?? 'unknown agent', currentSessionId()),
  );

  reg<{ timeoutSeconds?: number }>(server,
    'sdd_await_review',
    {
      description: 'Wait until the design as it stands may be locked — the human approved it (and, when the settings ask, the agent review of it names no open finding at or above the review gate, from a full or sweep round). It blocks until then, until the review series stops converging, or until timeoutSeconds pass — 300 by default, at most 1800 locally (a longer one is cut to that), at most 300 on a hosted project — sending a progress notification every few minutes so a long wait stays alive. The wait is bounded so a session nobody watches is never stuck: a wait that ends unapproved is a normal outcome, and answers what is still missing, each blocking finding named; then make sure the human has your summary and how to approve, end your turn, and when they say it is approved call sdd_lock (or wait again with a longer timeoutSeconds while they review). Locally, once the human holds the next step (their approval is the one piece missing, or the series stopped), it shows one desktop notification per call naming the project (and opening the dev page where the platform allows), unless the human turned it off (`wairon approval --notify off`); the agent needs no notification of its own for the handoff. The design is read anew on every poll: editing it while waiting makes an earlier approval count for nothing, and a finding the human ignores meanwhile counts at once. BEFORE waiting, present your summary to the human in the conversation — what changed, what to look at, and how to approve — since nothing you write after the call reaches them until it returns. When an agent review is needed, start the reviewer yourself: the approval settings are the human\'s standing request for one, so never ask the human whether or how. Hand a subagent only the handoff (`Use the sdd-review skill to review the design of project <id>. Intent of this change: <one or two sentences>.`; a reviewer whose skill list lacks sdd-review reads `wairon-skill://sdd-review`). Reviews converge as a series since the last lock: the first round is full, later ones are delta rounds that read the ledger and the specs changed since, and an approving delta round leaves one sweep round owed, which reads the whole change cold; the answer names the round owed. When a round asks for changes (an open finding at or above the gate), fix those findings and start a new reviewer; bring a finding you dispute to the human, who may ignore it. When the series stops converging (it reached the round cap, `wairon approval --review-rounds`, 5 by default, or its last three rounds all had blocking findings and their count did not fall), the wait answers at once: start no other reviewer; bring the ledger to the human, who decides how to go on (more rounds, fixing chosen findings, ignoring the rest and approving, or checking chosen findings by hand). A review records against the project the reviewer\'s wairon connection is rooted at, so a member project is reviewed from a session opened at that member\'s root. Only where the AI tool has no subagents, show the handoff to the human to paste into a fresh session opened in this project. The human approves, or tells you what to change. Claude Code moves a long call to the background, so the agent can keep working and is told when the answer arrives. Then call sdd_lock.',
      inputSchema: {
        timeoutSeconds: z.number().int().min(0).optional().describe('How long to wait at most, in seconds (default 300; at most 1800 locally and 300 on a hosted project, a longer one cut to that); 0 reads the readiness once'),
      },
    },
    ({ timeoutSeconds }, extra) => awaitReview(timeoutSeconds ?? AWAIT_REVIEW_DEFAULT_SECONDS, currentSessionId(), extra),
  );

  // ── Stages: an agent uses the same tools locally and hosted. On the hosted data plane the
  // hosting request orchestrator serves them before a call reaches this server; on the local
  // development server they run here, as the local CLI does. ──
  reg<{ stage: string; version?: number; dryRun?: boolean; reason?: string }>(server,
    'sdd_promote_stage',
    {
      description: 'Promote a stage — put dev\'s approved design into the next stage as a new version, move the version a stage holds up one stage, or with version put back a version the stage held before. Locally it runs `wairon promote` with this agent as the one running it: in a checkout with git it is refused (a stage is a branch: promote by a pull request gated with `wairon stage check`); without git it is refused unless dev\'s lock holds, is final under the approval setting and owes no input, and no path external reads dev live, and under approver human it answers its dry run and refuses the write (a human runs `wairon promote`); in a checkout attached to a hosted project it promotes on the instance as this agent. On a hosted project it promotes into the project\'s hosted stage store (stage:promote, the hosted approval settings, always as an agent), so an agent uses the same tool locally and hosted. dryRun writes nothing. Never locks or changes dev.',
      inputSchema: {
        stage: z.string().describe('The target stage'),
        version: z.number().int().optional().describe('A revert: the number of a version the stage held before'),
        dryRun: z.boolean().optional().describe('Answer the promotion and write nothing'),
        reason: z.string().optional().describe('The override reason, kept with the promotion, to promote past consumers it breaks'),
      },
    },
    async ({ stage, version, dryRun, reason }) => {
      try {
        const answer = await promoteStage(server.server.getClientVersion()?.name ?? 'unknown agent', currentSessionId(), stage, version, dryRun, reason);
        const head = answer.promoted ? 'Promoted.' : answer.dryRun ? 'Dry run only: nothing was written.' : 'Not promoted.';
        return structured(answer.output ? `${head}\n${answer.output}` : head, answer);
      } catch (e) {
        return errMessage(e);
      }
    },
  );

  reg<Record<string, never>>(server,
    'sdd_stage_versions',
    {
      description: 'Every stage of the ladder with the version it holds and its versions newest first (git: the stage branch commits where the release key changed, their tests recomputed, the last passing one held; git-less, and every hosted project: the stage store). A read: writes nothing, fetches nothing. On a hosted project it needs project:read.',
      inputSchema: {},
    },
    () => {
      try {
        // Step 1: every stage with all its versions, each recomputed.
        const holdings = stageVersions(true);
        // Step 2.
        return structured(stageLines(holdings).join('\n'), { stages: holdings });
      } catch (e) {
        return errMessage(e);
      }
    },
  );

  // ── Dev history: an agent's checkpoints and resets of dev, run through the CLI's own
  // `wairon checkpoint` and `wairon reset` (the hosted data plane serves them itself). ──
  reg<{ action: CheckpointAction; name?: string; keep?: boolean }>(server,
    'sdd_checkpoint',
    {
      description: 'Dev\'s checkpoints. take: a named copy of dev\'s design to reset to (for a family root, every project member\'s design too), the name asked or the UTC time, keep to hold it outside the cap (history.checkpoints unkept ones are kept, the oldest dropped); list: every checkpoint, newest first; remove: one by name. Locally it runs `wairon checkpoint` with this agent as the one running it (--via): with git it is refused (a checkpoint is a commit), without git the checkpoints live in .wai/.local/checkpoints/. Never locks and never changes dev.',
      inputSchema: {
        action: z.enum(['take', 'list', 'remove']).describe('take, list or remove'),
        name: z.string().optional().describe('take: the name (absent, the UTC time); remove: the checkpoint to remove (required there)'),
        keep: z.boolean().optional().describe('take: keep it until removed, outside the cap'),
      },
    },
    async ({ action, name, keep }) => {
      try {
        const answer = await takeAgentCheckpoint(server.server.getClientVersion()?.name ?? 'unknown agent', action, name, keep);
        const head = !answer.succeeded ? 'Refused.' : answer.wrote ? (action === 'take' ? 'Checkpoint taken.' : 'Checkpoint removed.') : 'Nothing was written.';
        return structured(answer.output ? `${head}\n${answer.output}` : head, answer);
      } catch (e) {
        return errMessage(e);
      }
    },
  );

  reg<{ source: string; discard?: boolean; dryRun?: boolean }>(server,
    'sdd_reset_dev',
    {
      description: 'Reset dev to a checkpoint (its name) or a released version (<stage>@<number>): the specs, catalogue, lock record, inputs and the policy fields of project.yaml replaced by the source\'s, for a family root every project member\'s too, all or nothing; every other setting stays dev\'s. The lock record comes back with it, and each project\'s approval answers whether that record certifies the design restored (current), another identity (stale: a new approval is owed) or none came back (absent). Refused while dev holds changes no checkpoint holds (take one, or pass discard), a dry run excepted (its discarded says the reset would drop them), when the source\'s project id or parts differ, when an alias the source uses is declared differently, and with git (cut a hotfix branch from the released version\'s stage-branch commit instead). Locally it runs `wairon reset` with this agent as the one running it (--via). dryRun writes nothing.',
      inputSchema: {
        source: z.string().min(1).describe('A checkpoint\'s name, or <stage>@<number>'),
        discard: z.boolean().optional().describe('Reset even when dev holds changes no checkpoint holds, discarding them'),
        dryRun: z.boolean().optional().describe('Answer the reset and write nothing'),
      },
    },
    async ({ source, discard, dryRun }) => {
      try {
        // No tree lock here: the child `wairon reset` takes the family's tree locks itself.
        const answer = await resetAgentDev(server.server.getClientVersion()?.name ?? 'unknown agent', source, discard, dryRun);
        // Step 9 of mcp_server.create: dev's specs were rewritten by the child, which has answered
        // and released its locks — the derived agent topology and briefs are stale.
        if (answer.wrote) listChangedEmitters.get(server)?.();
        const head = !answer.succeeded ? 'Not reset.' : answer.wrote ? 'Dev was reset.' : 'Dry run only: nothing was written.';
        return structured(answer.output ? `${head}\n${answer.output}` : head, answer);
      } catch (e) {
        return errMessage(e);
      }
    },
  );

  // ── Chained-subproject bind-time announcement ─────────────────────────────
  // When the bound root is a chained subproject, announce it on the startup
  // log (stderr — stdout is the JSON-RPC channel): the parent project root,
  // the mounting subsystem id, and how many vendored external surfaces are
  // discoverable. An agent bound inside a subproject KNOWS its world is a
  // subtree from the first line, instead of learning it incidentally from
  // validate warnings. Detection or discovery failures are swallowed — the
  // announcement must never break server startup.
  try {
    const chainingParent = resolveChainingParent();
    if (chainingParent) {
      process.stderr.write(
        `[wairon mcp] member project: this root is declared as "${chainingParent.alias}" ` +
        `by the parent project at ${chainingParent.parentRoot} — its externals are listed by sdd_get_externals_status\n`,
      );
    }
  } catch { /* chaining detection must never break server startup */ }

  return server;
}

/**
 * Mount the MCP portal's own surface on a server: the built-in SDD skills and
 * live agent briefs as read-only resources, the same skills as prompts, and —
 * for a hosted caller — the hosted data-plane tool advertisement.
 */
function mountMcpPortal(server: McpServer, options: McpServerOptions): McpServer {
  // ── Built-in SDD skills + live agent briefs as read-only MCP resources ────
  registerSkillResources(server, !options.hostedTools);

  // ── The same skills as MCP prompts (discoverable, not merely fetchable) ────
  registerSkillPrompts(server, !options.hostedTools);

  // ── Hosted data-plane tool ADVERTISEMENT (discovery only) ─────────────────
  advertiseHostedTools(server, options, reg);

  return server;
}

// ---------------------------------------------------------------------------
// Start server with stdio transport
// ---------------------------------------------------------------------------

/**
 * mcp_hosting_portal.serveHere — serve a session in this process, the full bundle's run-time entry
 * the relay's bundle reaches it by. An empty journal: opened through the session supervision on a
 * stdio transport and connected exactly as before the shared wairon. A journal holding a lost
 * session's initialization: resumed on the primed stdio transport, bound where the journal says and
 * with its practice entries. Either way the server is built by createMcpServer standing for the build the relay stamped.
 */
export async function serveHere(hello: SharedSessionHello, journal: RelayJournal, buildStamp: BuildStamp | null): Promise<void> {
  const buildServer: McpServerFactory = (options) => createMcpServer({ ...options, buildStamp });
  // Step 1: this process's one session supervision (a process serves here once), built first.
  const sessions = new McpSessionSupervisor();
  // Step 2: before anything opens, EPIPE is ignored and the client's going away ends the process.
  ignoreBrokenPipes();
  onStdinGone(() => { void sessions.exitWhenSettled(SERVE_HERE_EXIT_BOUND_MS); });
  // Steps 3-5: a session that lost the shared wairon is resumed here.
  if (journal.initializeRequest !== null) {
    await sessions.resume(hello, journal, buildServer);
    return;
  }
  // Step 6: as before the shared wairon: stdout is the JSON-RPC channel from here on.
  const transport = new StdioServerTransport();
  // Steps 7-9: the one session of this process, connected at once: no admission comes first on stdio.
  await sessions.open(hello, transport, buildServer);
  // A relay that carried the session before left stdin paused. It flows again from the next tick on, when connect listens already.
  process.stdin.resume();
  await sessions.connect(hello.sessionId, transport);
}

/** How long a process serving here waits for its CLI child runs once its client went away: a run's own timeout. */
const SERVE_HERE_EXIT_BOUND_MS = 10 * 60 * 1000;

/** Run fire once when stdin ends or closes, whichever comes first; at once when it already has. */
function onStdinGone(fire: () => void): void {
  let fired = false;
  const once = (): void => {
    if (fired) return;
    fired = true;
    fire();
  };
  process.stdin.once('end', once);
  process.stdin.once('close', once);
  if (process.stdin.readableEnded || process.stdin.destroyed) once();
}

/**
 * mcp_hosting_portal.serveShared — `wairon mcp shared`: be the shared wairon of this build and
 * environment until no project is in use any more, each admitted session handed to the thread of its
 * project.
 */
export async function serveShared(): Promise<void> {
  // Step 1: the shared wairon's supervision, its listener running the shared endpoint portal's router.
  await new SharedWaironSupervisor(handleConnection).serveShared();
  // Step 2: the listener runs until the idle period ends the process.
}

/**
 * mcp_hosting_portal.serveProjectThread — serve one project's sessions inside a worker thread of the
 * shared wairon, answering its main thread's messages until it ends the thread.
 */
export async function serveProjectThread(): Promise<void> {
  // Step 1: the dispatcher's path is this thread's own process.argv[1], so a CLI child run a tool starts here is this
  // same wairon, and a tree lock's holder in another thread is judged by the table of live project threads.
  const { dispatcher, buildStamp, liveThreads } = workerData as ProjectThreadData;
  process.argv[1] = dispatcher;
  useLiveThreads(liveThreads);
  // Step 2: the thread's session supervision, and the router on its port, each session's server standing for the
  // shared wairon's build.
  new ProjectThreadPortal(parentPort as MessagePort, new McpSessionSupervisor(), (options) => createMcpServer({ ...options, buildStamp }));
  // Step 3: the port keeps the thread running until the main thread ends it.
}
