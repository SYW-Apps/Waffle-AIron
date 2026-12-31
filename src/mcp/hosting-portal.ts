// mcp_hosting_portal's hosted-tool advertisement: the discovery entries for the
// sdd_host_* and sdd_landscape_* tools. The registration helper (the build-
// freshness and standing guard every tool goes through) stays with the MCP server
// supervisor in server.ts and is handed in, so this file imports none of it.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { McpServerOptions } from './server.js';
import { errText, type ToolExtra } from './server-shared.js';

/** The server's guarded tool registration (server.ts reg), handed in by the caller. */
export type RegisterTool = <Args extends Record<string, unknown>>(
  server: McpServer,
  name: string,
  config: { description: string; inputSchema?: Record<string, z.ZodTypeAny>; outputSchema?: Record<string, z.ZodTypeAny> },
  cb: (args: Args, extra: ToolExtra) => CallToolResult | Promise<CallToolResult>,
) => void;

// ---------------------------------------------------------------------------
// mcp_hosting_portal.advertiseHostedTools — ONE method for the twenty-three sdd_host_* and
// sdd_landscape_* entries, because publishing a discovery list is one job.
// Execution is intercepted upstream by the hosting request orchestrator, which
// owns their contracts; these registrations exist so an MCP client can FIND the
// tools, and the stub handler only fires outside a hosted request, where they
// are unsupported by design. The local stdio server advertises none of them.
// ---------------------------------------------------------------------------
export function advertiseHostedTools(server: McpServer, options: McpServerOptions, reg: RegisterTool): void {
  if (options.hostedTools) {
    const hostedStub = (): CallToolResult =>
      errText('This hosted tool is dispatched by the hosting data plane before reaching the MCP server; it is unavailable outside a hosted request.');

    // The local development server refuses the remote CLI's lock, so it does not list it.
    if (!options.localDev) reg<Record<string, never>>(server, 'sdd_host_lock_project', {
      description: 'Hosted project lifecycle (execute-primary): LOCK the bound project (validate-as-complete gate + commit-scoped lock record). The lock is an action, never a request: when your approval:decide over the project is yes, your lock is your approval and returns the completed outcome; when you may write the project but not approve it, it locks once the design is approved as the project\'s approval settings require (an approver approves it on the project\'s Review tab), and until then it is refused, naming what is missing and writing nothing.',
      inputSchema: {},
    }, hostedStub);
    reg<{ id: string; ownerUnitId: string }>(server, 'sdd_host_initialize_project', {
      description: 'Hosted project lifecycle (execute-primary): initialize a new hosted project into its REQUIRED owner organization unit (with an optional profile selection). Executes directly when your resolved permission is yes; when it is approval, a pending approval request is created instead.',
      inputSchema: {
        id: z.string().describe('Requested project id'),
        displayName: z.string().optional().describe("Human-readable project name, written as `name` into the new project's .wai/project.yaml"),
        description: z.string().optional().describe("Short project description, written into the new project's .wai/project.yaml"),
        ownerUnitId: z.string().describe('REQUIRED organization unit that owns the new project (every project is placed at creation)'),
      },
    }, hostedStub);
    reg<{ sourceProjectId: string; id: string; ownerUnitId: string; depth?: 'interfaces' | 'implementations'; language?: string }>(server, 'sdd_host_clone_project', {
      description: 'Hosted project lifecycle (execute-primary): make a new hosted project from a hosted project\'s design, into its REQUIRED owner organization unit. You need project:read over the source (an unknown and an unreadable source are refused alike). The source\'s packs are judged against the pack policy first; then executes directly when your project:create over the unit is yes, or files a pending project:clone request (decided by an instance admin) when it is approval. The answer names the new project, the plan applied and the packs installed, never a server path; the clone is never locked.',
      inputSchema: {
        sourceProjectId: z.string().describe('The hosted project to clone'),
        id: z.string().describe('The new project id (the project-id grammar), unused on the instance'),
        ownerUnitId: z.string().describe('REQUIRED organization unit that owns the new project'),
        depth: z.enum(['interfaces', 'implementations']).optional().describe('How much of the design the clone keeps; omitted, implementations'),
        language: z.string().optional().describe('The language the clone is realized in; omitted, the source\'s'),
      },
    }, hostedStub);
    reg<{ requestId: string }>(server, 'sdd_host_get_approval_status', {
      description: 'Hosted project lifecycle: read the status of one of your approval requests.',
      inputSchema: { requestId: z.string() },
    }, hostedStub);
    reg<{ requestId: string; timeoutSeconds?: number }>(server, 'sdd_host_await_approval', {
      description: 'Hosted project lifecycle: long-poll one of YOUR approval requests until it is decided (approved requests auto-execute, so an approval resolves as completed) or the timeout elapses. Returns the request in its current state.',
      inputSchema: {
        requestId: z.string(),
        timeoutSeconds: z.number().optional().describe('How long to wait server-side (clamped; 0 returns the current state immediately)'),
      },
    }, hostedStub);
    reg<{ requestId: string; reason?: string }>(server, 'sdd_host_withdraw_request', {
      description: 'Hosted project lifecycle: WITHDRAW one of YOUR approval requests while it is still pending (for example a project creation you no longer need). The request becomes cancelled and is never decided or executed; only its requester may withdraw it, and a request already decided, completed or expired is refused. Ask again for a fresh one.',
      inputSchema: {
        requestId: z.string(),
        reason: z.string().optional().describe('Why you withdraw it; recorded on the cancelled request'),
      },
    }, hostedStub);
    reg<Record<string, never>>(server, 'sdd_landscape_list_reachable_projects', {
      description: 'Hosted landscape: the projects reachable from the BOUND project through ACTIVE cross-project relations (directional, relations-only), each with the relation ids/kinds and target public interface ids.',
      inputSchema: {},
    }, hostedStub);
    reg<{ projectId: string }>(server, 'sdd_landscape_list_reachable_project_interfaces', {
      description: 'Hosted landscape: redacted, audience-filtered public interface summaries of one reachable target project (Forbidden outside the reachable set; private by default).',
      inputSchema: { projectId: z.string().describe('The reachable target project id') },
    }, hostedStub);
    reg<Record<string, never>>(server, 'sdd_landscape_list_visible_surfaces', {
      description: 'Hosted landscape: the visibility-resolved discovery catalog for the BOUND project — every target the organization unit graph exposes to it (open-within-tenant, closed groups hidden, exposeTo grants honored), with audience distance and audience-filtered summaries. No relation required.',
      inputSchema: {},
    }, hostedStub);
    reg<{ projectId: string }>(server, 'sdd_landscape_get_project_surface', {
      description: 'Hosted landscape: fetch a visible target project\'s CONTRACT-GRADE surface snapshot (full method contracts, dispatch tables, type closure) at your audience-distance ceiling, origin "exchanged" — save it under .wai/surfaces/ (wairon surface import) so your adapters validate against the declared contract.',
      inputSchema: { projectId: z.string().describe('The visible target project id') },
    }, hostedStub);
    reg<Record<string, never>>(server, 'sdd_host_pack_list', {
      description: 'Hosted project ops: list the BOUND project\'s registered extension packs (requires project:read over it).',
      inputSchema: {},
    }, hostedStub);
    reg<{ name: string; content: string }>(server, 'sdd_host_pack_install', {
      description: 'Hosted project ops: install a DECLARATIVE extension pack (profiles + language/platform tables — never rule/code packs) into the BOUND project (requires project:admin over it).',
      inputSchema: {
        name: z.string().describe('Pack name (letters, digits, dot, underscore, hyphen)'),
        content: z.string().describe('The declarative pack YAML content'),
      },
    }, hostedStub);
    reg<{ name: string; content?: string }>(server, 'sdd_host_pack_impact', {
      description: "Hosted project ops: measure, writing nothing, what installing a DECLARATIVE pack (content given) or adopting the server-global pack of that name (content omitted) would change on the BOUND project — the pack's doctrine against wairon's defaults (rules loosened, raised, turned off or added; profiles and concepts added, redefined or removed), which of its profiles would govern, and the findings that change. Show it to your human before sdd_host_pack_install, which applies without it. Nothing in it is a finding: packs exist to adjust wairon's checks. Requires project:read over the project.",
      inputSchema: {
        name: z.string().describe('Pack name (letters, digits, dot, underscore, hyphen); the server-global pack to adopt when content is omitted'),
        content: z.string().optional().describe('The declarative pack YAML an install would upload; omitted, the server-global pack an adoption would vendor'),
      },
    }, hostedStub);
    reg<Record<string, never>>(server, 'sdd_host_policy_evaluate', {
      description: 'Hosted project ops: evaluate the BOUND project\'s packs and profile selection against the instance pack policy — compliance without side effects (requires project:write over it).',
      inputSchema: {},
    }, hostedStub);
    reg<Record<string, never>>(server, 'sdd_host_policy_reconcile', {
      description: 'Hosted project ops: reconcile the BOUND project against the instance pack policy — under auto_reconcile enforcement the missing required/default declarative packs are applied (requires project:write over it).',
      inputSchema: {},
    }, hostedStub);
    reg<{ target: string }>(server, 'sdd_host_produce', {
      description: 'Hosted project ops: run a configured producer projection (Notion/Miro) of the BOUND project to the named target (requires project:admin over it).',
      inputSchema: { target: z.string().describe('The configured producer target (e.g. notion, miro)') },
    }, hostedStub);
    reg<{ subsystem?: string; message?: string }>(server, 'sdd_host_commit_project', {
      description: 'Hosted project ops: publish a DELIBERATE, .wai/-scoped commit+push of the BOUND project\'s specs to its bound repository (commit = local save, push = the actual backup; a clean scope publishes nothing). The data plane binds ONE project, so there is no project argument. Requires project:write over it.',
      inputSchema: {
        subsystem: z.string().optional().describe('Narrow staging to .wai/specs/<subsystem>/ (a convenience — git history stays per-repo)'),
        message: z.string().optional().describe('Commit message; defaults to a timestamped wairon message'),
      },
    }, hostedStub);
    reg<{ allowPartial?: boolean; delivery?: 'inline' | 'link' }>(server, 'sdd_host_export_tree', {
      description: 'Hosted spec-tree transfer: pack the BOUND project\'s WHOLE spec tree — its own .wai plus every chained subproject — into a .waitree archive, returned with its roots, file count and state id, and the bytes either inline as base64 or behind a download link (see delivery). The migration counterpart of an import: use it to take a hosted project local, or to move it to another instance. Requires project:read over the project. A link is single-use and expires in 15 minutes; fetching it removes it. Refuses when a chained mount cannot be packed (escaping, missing, cyclic, too deep, or holding no .wai), naming every one and why, unless allowPartial is set — then the archive is built anyway and the result lists what was skipped.',
      inputSchema: {
        delivery: z.enum(['inline', 'link']).optional().describe('inline: the archive as base64 in the answer. link: the archive is built and kept, and the answer carries a single-use download link (valid 15 minutes) instead of the bytes. Unset: inline when the base64 archive is at most 32 KiB, link above it; the answer says which was chosen and why.'),
        allowPartial: z.boolean().optional().describe('Build the archive even when some members cannot be packed, listing them as skipped; default false (refuse and name them)'),
      },
    }, hostedStub);
    reg<{ archiveBase64?: string; replaceExisting?: boolean }>(server, 'sdd_host_import_tree', {
      description: 'Hosted spec-tree transfer: REPLACE the BOUND project\'s spec tree from a .waitree archive: given as base64 in archiveBase64, or, without it, the answer is a single-use upload link (valid 15 minutes) whose PUT with the archive as the raw body performs the import (replaceExisting is decided now), for archives too large to send as an argument. A hosted import always takes the hosted project\'s own id. Requires project:admin over the project (strictly above project:write — this replaces the whole design, not one spec). Refuses an occupied destination unless replaceExisting is set, always refuses executable entries (rule/code packs install only through the trusted filesystem), and moves the previous tree aside to a backup whose path is returned.',
      inputSchema: {
        archiveBase64: z.string().optional().describe('The .waitree archive bytes, base64-encoded. Omit it for large archives: the tool then answers an upload link (PUT, raw body, single-use, 15 minutes) that imports it'),
        replaceExisting: z.boolean().optional().describe('Replace a tree already present (backed up first); without it an occupied destination is refused'),
      },
    }, hostedStub);
    reg<{ stage: string; version?: number; dryRun?: boolean; reason?: string }>(server, 'sdd_host_promote_stage', {
      description: 'Hosted stages (the human\'s promotion: an attached `wairon promote`, a CI job): promote the BOUND project\'s stage in its hosted stage store — put dev\'s approved design into the next stage as a new version, move the version a stage holds up one stage, or with version put back a version the stage held before. Requires stage:promote over the project, resolved yes. A credential holding approval:decide promotes as the human approver; any other counts as an agent under its token\'s label, so under a human approver it answers its dry run only. Refused unless dev\'s lock holds (ratified under a human approver) and owes no input. Each consumer a promotion breaks is named by its hosted record when you may read it, counted otherwise; a reason promotes past them. dryRun writes nothing. Agents use sdd_promote_stage.',
      inputSchema: {
        stage: z.string().describe('The target stage'),
        version: z.number().int().optional().describe('A revert: the number of a version the stage held before'),
        dryRun: z.boolean().optional().describe('Answer the promotion and its impact, writing nothing'),
        reason: z.string().optional().describe('The override reason, kept with the promotion, to promote past the consumers it breaks'),
      },
    }, hostedStub);
    reg<{ stage: string; numbers: number[] }>(server, 'sdd_host_stage_prune', {
      description: 'Hosted stages: remove versions the BOUND project\'s stage does not hold now from its hosted stage store. Requires stage:promote over the project, resolved yes. A version the stage holds refuses the prune, removing nothing; a number the stage\'s folder does not hold is skipped. Answers the numbers removed.',
      inputSchema: {
        stage: z.string().describe('The stage whose folder is pruned'),
        numbers: z.array(z.number().int()).describe('The version numbers to remove'),
      },
    }, hostedStub);
    reg<{ stage: string; number: number; delivery?: 'inline' | 'link' }>(server, 'sdd_host_stage_export', {
      description: "Hosted stages: export one version of the BOUND project's stage from its hosted stage store as a stage version bundle file (its record and its design archive, YAML), answered with its stage, number and release key, and the bytes either inline as base64 or behind a download link (see delivery). Take it before a prune, to put the version back later with sdd_host_stage_import. Requires project:read over the project. A link is single-use and expires in 15 minutes; fetching it removes it. Refused when the stage's folder does not hold the version.",
      inputSchema: {
        stage: z.string().describe("The stage whose folder holds the version"),
        number: z.number().int().describe("The version's number"),
        delivery: z.enum(['inline', 'link']).optional().describe("inline: the bundle as base64 in the answer. link: the bundle is kept, and the answer carries a single-use download link (valid 15 minutes, application/yaml) instead of the bytes. Unset: inline when the base64 bundle is at most 32 KiB, link above it; the answer says which was chosen and why."),
      },
    }, hostedStub);
    reg<{ bundleBase64?: string }>(server, 'sdd_host_stage_import', {
      description: "Hosted stages: put a version exported with sdd_host_stage_export back into the BOUND project's hosted stage store, held by no stage (sdd_host_promote_stage with its version then puts it back into the stage): given as base64 in bundleBase64, or, without it, the answer is a single-use upload link (valid 15 minutes) whose PUT with the bundle file as the raw body performs the import. Requires stage:promote over the project, resolved yes, at issue and at redemption. Only a version the stage released is put back — its history must record its number, release key, archive digest and record digest — so an edited archive, record or surface snapshot, a borrowed key, a number the stage never held and another project's bundle are refused, as is a number the folder holds with another release key; a version already there is answered as it is.",
      inputSchema: {
        bundleBase64: z.string().optional().describe("The bundle file's bytes, base64-encoded. Omit it for large bundles: the tool then answers an upload link (PUT /transfer/stage/<token>, raw body, single-use, 15 minutes) that imports it"),
      },
    }, hostedStub);
  }
}
