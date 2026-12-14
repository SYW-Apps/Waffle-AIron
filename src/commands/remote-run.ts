import * as path from 'path';
import chalk from 'chalk';
import { logger } from '../utils/logger.js';
import { WaironError } from '../utils/errors.js';
import { assertProjectInitialized } from '../config/paths.js';
import { getProjectRoot } from '../utils/fs.js';
import { readCredential } from './remotebinding.js';
import {
  pushTree,
  pullTree,
  resolveTarget,
  attach,
  detach,
  describeAttachment,
  storeCredential,
  forgetCredential,
  listStoredInstances,
  type RemoteCommandOptions,
  type RemoteTarget,
  type RemoteTransferOptions,
  type RemoteTransferOutcome,
} from './remote.js';

// ---------------------------------------------------------------------------
// `wairon remote`, `wairon login` and `wairon logout` — the CLI Runner's
// workflows over the remote orchestrator in remote.ts (sdd_cli → a REMOTE
// sdd_host instance).
// ---------------------------------------------------------------------------

export async function runRemote(action: string, options: RemoteCommandOptions = {}): Promise<void> {
  const root = getProjectRoot();

  // `status` and `detach` must work on an unresolvable checkout — that IS the
  // question they answer — so they run before the target is demanded.
  if (action === 'status') {
    // Step 11–12: describe what this checkout addresses and where that came from.
    reportAttachment(root);
    return;
  }
  if (action === 'detach') {
    // Step 9–10: return the checkout to purely local operation.
    detach(root);
    logger.success('Detached — wairon commands now run against this checkout\'s own .wai tree.');
    return;
  }

  // Step 1: resolve the instance, project and credential: explicit flags, then
  // the environment, then the recorded binding, then the agent's MCP config.
  const target = requireTarget(root, options);

  // Step 2: route on the action.
  switch (action) {
    case 'attach': {
      // Step 7–8: record the binding after proving it resolves.
      const binding = await attach(root, target);
      logger.success(`Attached to ${binding.projectId} on ${binding.url}.`);
      logger.info('validate, status and lock now run against the hosted tree; `wairon remote pull` brings it local.');
      return;
    }
    case 'push': {
      // A push sends THIS checkout's tree, so it must be a wairon project.
      assertProjectInitialized();
      const transfer: RemoteTransferOptions = {
        replaceExisting: options.force === true,
        includeDerived: options.includeDerived === true,
        allowPartial: options.allowPartial === true,
      };
      if (options.unit) transfer.createUnitId = options.unit;
      if (options.archive) transfer.archivePath = options.archive;
      // Step 3: migrate the local tree up.
      report(await pushTree(target, transfer));
      return;
    }
    case 'pull': {
      const transfer: RemoteTransferOptions = {
        replaceExisting: options.force === true,
        allowPartial: options.allowPartial === true,
      };
      if (options.archive) transfer.archivePath = options.archive;
      if (options.dir) transfer.destDir = path.resolve(options.dir);
      // Step 5: migrate the hosted tree down.
      report(await pullTree(target, transfer));
      return;
    }
    default:
      // Step 13: reject an unknown action, naming the supported ones.
      throw new WaironError(
        `Unknown remote action "${action}" (supported: push, pull, attach, detach, status).`,
      );
  }
}

/** `wairon login <url>` — store a credential for an instance on this machine. */
export async function runLogin(url: string, options: RemoteCommandOptions = {}): Promise<void> {
  // Step 1: take the token from --token or the environment, and normalize the URL.
  const instance = url.trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(instance)) {
    throw new WaironError(`The instance must be an http(s) URL (got "${url}").`);
  }
  const token = (options.token ?? process.env['WAIRON_REMOTE_TOKEN'] ?? '').trim();
  if (!token) {
    throw new WaironError(
      'Pass the token with --token (or WAIRON_REMOTE_TOKEN). Mint one in the hosted web UI under Tokens.',
    );
  }
  // Step 2: verify it against the instance before storing, when a project was
  // named to probe with — a stored credential that does not work turns every
  // later failure into a permission mystery.
  const probe = (options.project ?? process.env['WAIRON_REMOTE_PROJECT'] ?? '').trim();
  await storeCredential(instance, token, probe || undefined);
  // Step 3: confirm, without echoing the credential.
  logger.success(`Stored a credential for ${instance}${probe ? ` (verified against "${probe}")` : ''}.`);
  if (!probe) {
    logger.info('Not verified — pass --project <id> to check the credential works before you rely on it.');
  }
  logger.info(`Next: \`wairon remote attach --url ${instance} --project <id>\` to bind this checkout.`);
}

/** `wairon logout [url]` — forget a stored credential, or list what is stored. */
export async function runLogout(url?: string): Promise<void> {
  // Step 1: was an instance named?
  if (url && url.trim()) {
    const instance = url.trim().replace(/\/+$/, '');
    // Step 2: forget it locally.
    forgetCredential(instance);
    // Step 3: say plainly what this did NOT do.
    logger.success(`Forgot the stored credential for ${instance}.`);
    logger.warn('This is local only — the token is NOT revoked. Revoke it in the hosted web UI under Tokens.');
    return;
  }
  // Step 4: list the instances this machine holds a credential for.
  const stored = listStoredInstances();
  if (!stored.length) {
    logger.info('No stored credentials.');
    return;
  }
  logger.info('Stored credentials for:');
  for (const instance of stored) logger.info(`  ${chalk.cyan(instance)}`);
}

/** Resolve the target, or refuse with guidance naming exactly what is missing. */
function requireTarget(root: string, options: RemoteCommandOptions): RemoteTarget {
  const target = resolveTarget(root, options);
  if (target) {
    if (!/^https?:\/\//i.test(target.url)) {
      throw new WaironError(`The instance must be an http(s) URL (got "${target.url}").`);
    }
    return target;
  }
  // Name what is actually absent rather than a generic failure: the three
  // inputs come from four possible places, and "which one" is the whole
  // question a developer has at this moment.
  const url = (options.url ?? process.env['WAIRON_REMOTE_URL'] ?? '').trim();
  const projectId = (options.project ?? process.env['WAIRON_REMOTE_PROJECT'] ?? '').trim();
  const token = (options.token ?? process.env['WAIRON_REMOTE_TOKEN'] ?? '').trim();
  const missing: string[] = [];
  if (!url) missing.push('--url (or WAIRON_REMOTE_URL)');
  if (!projectId) missing.push('--project (or WAIRON_REMOTE_PROJECT)');
  if (!token) missing.push('--token (or WAIRON_REMOTE_TOKEN, or `wairon login <url>`)');
  throw new WaironError(
    `Missing ${missing.join(', ')}. This checkout is not attached and nothing was resolvable from ` +
      'the agent\'s MCP configuration — pass the flags, or run `wairon remote attach` once.',
  );
}

/** Print what this checkout addresses and where that answer came from. */
function reportAttachment(root: string): void {
  const binding = describeAttachment(root);
  if (!binding) {
    logger.info('Not attached — wairon commands run against this checkout\'s own .wai tree.');
    const stored = listStoredInstances();
    if (stored.length) logger.info(`Credentials stored for: ${stored.map((u) => chalk.cyan(u)).join(', ')}`);
    return;
  }
  const via = binding.source === 'mcp-config'
    ? "derived from the agent's MCP configuration (not an explicit attach)"
    : 'explicitly attached';
  logger.success(`Attached to ${chalk.cyan(binding.projectId)} on ${chalk.cyan(binding.url)} — ${via}.`);
  if (binding.attachedAt) logger.info(`Attached at ${binding.attachedAt}`);
  logger.info(
    readCredential(binding.url)
      ? 'A credential is stored for this instance.'
      : `No stored credential for this instance — run \`wairon login ${binding.url}\`.`,
  );
}

/** The TOP project id of a possibly subproject-qualified selector. */
function topProjectId(selector: string): string {
  return selector.split('::')[0];
}

/** Step 8 (report): print what moved — a replaced tree must always name the
 *  backup it can be undone from. */
function report(outcome: RemoteTransferOutcome): void {
  const where =
    outcome.direction === 'push'
      ? `${outcome.url} → ${outcome.projectId}`
      : `${outcome.projectId} → ${outcome.destDir ?? getProjectRoot()}`;
  logger.success(
    `${outcome.direction === 'push' ? 'Pushed' : 'Pulled'} "${outcome.projectName}": ` +
      `${outcome.fileCount} file(s) across ${outcome.roots.length} root(s) — ${where}`,
  );
  if (outcome.roots.length > 1) {
    logger.info(`Roots: ${outcome.roots.map((r) => chalk.cyan(r)).join(', ')}`);
  }
  if (outcome.createdProject) {
    logger.info(`Created the hosted project "${topProjectId(outcome.projectId)}".`);
  }
  if (outcome.archivePath) {
    logger.info(`Archive written to ${chalk.cyan(outcome.archivePath)}`);
  }
  if (outcome.backupPath) {
    const place = outcome.direction === 'push' ? ' in the hosted project' : '';
    logger.info(`The replaced tree was backed up${place} to ${chalk.cyan(outcome.backupPath)} — restore it by moving it back.`);
  }
  if (outcome.stagingLeftBehind) {
    const place = outcome.direction === 'push' ? ' in the hosted project' : '';
    logger.warn(`The import's staging directory could not be removed${place}: ${chalk.cyan(outcome.stagingLeftBehind)} — remove it by hand.`);
  }
  if (outcome.renamedFrom) {
    logger.info(
      outcome.direction === 'push'
        ? `The local project id "${outcome.renamedFrom}" was replaced by the hosted record's id: the hosted copy answers to "${topProjectId(outcome.projectId)}".`
        : `The hosted project id "${outcome.renamedFrom}" was replaced by this project's own id; the local id is kept.`,
    );
  }
  if (outcome.approvalsDropped && outcome.approvalsDropped.length > 0) {
    const where = outcome.direction === 'push' ? 'approving the hosted project needs approval:decide there. Someone who holds it locks the project on the instance.' : 'lock the pulled design again here to approve it.';
    logger.warn(`The approval was not carried over (${outcome.approvalsDropped.join(', ')}): ${where}`);
  }
  if (outcome.skipped && outcome.skipped.length > 0) {
    logger.warn(
      `Skipped ${outcome.skipped.length} mount(s) — allowPartial let this through: ` +
        outcome.skipped.map((s) => `${s.mount} (${s.reason})`).join(', '),
    );
  }
}
