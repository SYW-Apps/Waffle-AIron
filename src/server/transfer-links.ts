import * as crypto from 'crypto';
import * as admin from './admin.js';
import * as transferLinkStore from './transfer-link-store.js';
import { authenticateCredential, principalOfSubject } from './auth.js';
import { authorize } from './authorization.js';
import { resolveProjectBinding } from './projects.js';
import * as hostedPromotion from './hosted-promotion.js';
import { releaseKeyId, StageVersionBundleFileSchema, type StageVersion } from '../models/stages.js';
import { parseYaml } from '../utils/yaml.js';
import { appendAuditEvent, effectiveAuditPolicy } from './audit.js';
import { AdminAuthError, ForbiddenError, TransferLinkNotFoundError } from './errors.js';
import { MAX_BODY_BYTES } from './httpio.js';
import { describeDecision } from './types.js';
import type { TreeExportResult, TreeImportResult } from '../core/treetransfer.js';
import type {
  AuditEvent,
  HostConfig,
  Principal,
  PrincipalSubject,
  StageVersionDelivery,
  TransferDownload,
  TransferLink,
  TransferLinkRecord,
  TransferOperation,
  TreeDelivery,
  TreeDeliveryKind,
} from './types.js';

// ---------------------------------------------------------------------------
// Transfer Link Orchestrator (sdd_host)
//
// Issue and redeem the single-use links that move a hosted project's spec tree,
// or one of its stage versions, outside a tool call. A token is 32 random bytes in base64url; the store keeps
// its SHA-256 digest. A link lives 15 minutes. Issuing authenticates the
// presented credential; redeeming presents none, and evaluates the recorded
// subject's permissions again, binding the project exactly as a tool call
// binds it.
// ---------------------------------------------------------------------------

/** A link lives 15 minutes. */
const LINK_TTL_MS = 15 * 60 * 1000;

/** The inline limit: 32 KiB of base64, well below the tool-result size an agent was measured to refuse. */
const INLINE_LIMIT_BASE64 = 32 * 1024;

const ARCHIVE_CONTENT_TYPE = 'application/zip';

/** A stage version bundle file's media type. */
const BUNDLE_CONTENT_TYPE = 'application/yaml';

/** A freshly minted token and the SHA-256 digest the store keeps. */
interface MintedToken {
  token: string;
  digest: string;
}

function mintToken(): MintedToken {
  const token = crypto.randomBytes(32).toString('base64url');
  return { token, digest: digestOf(token) };
}

function digestOf(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function expiryFromNow(): string {
  return new Date(Date.now() + LINK_TTL_MS).toISOString();
}

/** True when the principal carries no subject a link's authority could be evaluated for. */
function hasNoLinkSubject(principal: Principal): boolean {
  return !principal.subject || principal.subject.kind === 'bootstrap';
}

/** The record fields every link carries: digest, project, subject, any key narrowing and the expiry. */
function baseRecord(
  digest: string,
  operation: TransferOperation,
  project: string,
  principal: Principal,
): TransferLinkRecord {
  const record: TransferLinkRecord = {
    tokenDigest: digest,
    operation,
    projectId: project,
    subject: principal.subject as PrincipalSubject,
    expiresAt: expiryFromNow(),
  };
  if (principal.keyNarrowing && principal.keyNarrowing.length > 0) record.keyNarrowing = [...principal.keyNarrowing];
  return record;
}

/** The archive's details every delivery answers. */
function exportDetails(exported: TreeExportResult): Omit<TreeDelivery, 'delivery' | 'reason'> {
  return {
    projectName: exported.projectName,
    roots: exported.roots,
    fileCount: exported.fileCount,
    ...(exported.stateId !== undefined ? { stateId: exported.stateId } : {}),
    suggestedFileName: exported.suggestedFileName,
    skipped: exported.skipped,
  };
}

/**
 * itransfer_link_orchestrator.deliverTree — export the project's spec tree and
 * deliver it inline as base64, or keep it and answer a single-use download link.
 */
export function deliverTree(
  cfg: HostConfig,
  credential: string | null,
  project: string,
  allowPartial?: boolean,
  delivery?: TreeDeliveryKind,
): TreeDelivery {
  // Step 1: export; admin_orchestrator authenticates and requires project:read.
  const exported = admin.exportProjectTree(cfg, credential, project, undefined, allowPartial);
  const archiveBase64 = Buffer.from(exported.archive).toString('base64');
  // Step 2: inline when asked, or when unset and within the inline limit.
  if (delivery === 'inline' || (delivery === undefined && archiveBase64.length <= INLINE_LIMIT_BASE64)) {
    // Step 3: the archive inline.
    const reason = delivery === 'inline' ? 'inline delivery was asked for' : `the base64 archive is within the inline limit of ${INLINE_LIMIT_BASE64} bytes`;
    return { ...exportDetails(exported), delivery: 'inline', reason, archiveBase64 };
  }
  // Step 4: resolve the credential again, to record who asked.
  const principal = authenticateCredential(cfg.dataDir, credential);
  // Step 5-6: a credential with no subject behind it gets no link.
  if (hasNoLinkSubject(principal)) {
    throw new Error('a transfer link needs a credential with a subject behind it — ask for inline delivery, or use the admin API');
  }
  // Step 7: mint the token and assemble the download record.
  const minted = mintToken();
  const record: TransferLinkRecord = { ...baseRecord(minted.digest, 'download', project, principal), suggestedFileName: exported.suggestedFileName };
  // Step 8: keep the record with the archive.
  transferLinkStore.keep(cfg.dataDir, record, exported.archive);
  // Step 9: the details without the bytes, and the download link.
  const reason = delivery === 'link' ? 'link delivery was asked for' : `the base64 archive is above the inline limit of ${INLINE_LIMIT_BASE64} bytes`;
  return { ...exportDetails(exported), delivery: 'link', reason, download: downloadLink(minted.token, record.expiresAt, exported.suggestedFileName) };
}

function downloadLink(token: string, expiresAt: string, fileName: string, contentType: string = ARCHIVE_CONTENT_TYPE): TransferLink {
  const linkPath = `/transfer/${token}`;
  return {
    path: linkPath,
    method: 'GET',
    contentType,
    expiresAt,
    howTo: `curl -fsS -o ${fileName} <server-address>${linkPath}`,
  };
}

function uploadLink(token: string, expiresAt: string): TransferLink {
  const linkPath = `/transfer/${token}`;
  return {
    path: linkPath,
    method: 'PUT',
    contentType: ARCHIVE_CONTENT_TYPE,
    expiresAt,
    maxBytes: MAX_BODY_BYTES,
    howTo: `curl -fsS -X PUT -H 'content-type: ${ARCHIVE_CONTENT_TYPE}' --data-binary @<archive-file>.waitree <server-address>${linkPath}`,
  };
}

/**
 * itransfer_link_orchestrator.openUpload — hand out an upload link whose PUT
 * imports the archive it carries. Requires project:admin now (and again at
 * redemption); the replace choice is fixed here.
 */
export function openUpload(
  cfg: HostConfig,
  credential: string | null,
  project: string,
  replaceExisting?: boolean,
): TransferLink {
  // Step 1: authenticate the credential.
  const principal = authenticateCredential(cfg.dataDir, credential);
  // Step 2-4: project:admin over the project.
  if (authorize(cfg.dataDir, principal, 'project:admin', 'project', project).value !== 'yes') {
    throw new AdminAuthError("Forbidden — importing a project's spec tree requires project:admin over it");
  }
  // Step 5-6: a credential with no subject behind it gets no link.
  if (hasNoLinkSubject(principal)) {
    throw new Error('a transfer link needs a credential with a subject behind it — import inline with archiveBase64 instead');
  }
  // Step 7: mint the token and assemble the upload record.
  const minted = mintToken();
  const record: TransferLinkRecord = { ...baseRecord(minted.digest, 'upload', project, principal), replaceExisting: replaceExisting === true };
  // Step 8: keep the record.
  transferLinkStore.keep(cfg.dataDir, record);
  // Step 9: the upload link.
  return uploadLink(minted.token, record.expiresAt);
}

/**
 * Steps 4-9 of both redemptions: the recorded subject's principal now, with the
 * link's project bound for it exactly as a tool call binds it.
 */
function boundSubject(cfg: HostConfig, record: TransferLinkRecord): Principal {
  // Step 4: the recorded subject's principal now.
  const principal = principalOfSubject(cfg.dataDir, record.subject, record.keyNarrowing);
  // Step 5-6: a subject that no longer stands.
  if (!principal.authenticated) {
    throw new ForbiddenError('the subject that asked for this link is no longer active');
  }
  // Step 7-9: the project binds for that principal, or the link no longer serves.
  if (!resolveProjectBinding(cfg.dataDir, principal, record.projectId)) throw new TransferLinkNotFoundError();
  return principal;
}

/** The audit event a successful redemption records: the project, the recorded subject as actor, the link as the door. */
function redemptionEvent(record: TransferLinkRecord, action: string, metadata: Record<string, unknown>, level: AuditEvent['level'] = 'info'): AuditEvent {
  return {
    id: '',
    timestamp: '',
    level,
    category: 'project',
    action,
    outcome: 'success',
    actor: record.subject,
    projectId: record.projectId,
    target: 'transfer-link',
    metadata: JSON.stringify(metadata),
  };
}

/** A failed best-effort append is logged; the redemption stands. */
function logAuditFailure(event: AuditEvent, failure: unknown): void {
  console.error(`[sdd_host] audit append failed for ${event.action} (project=${event.projectId}): ` + (failure instanceof Error ? failure.message : String(failure)));
}

/**
 * itransfer_link_orchestrator.redeemDownload — take the link (gone afterwards,
 * whatever follows), re-authorize the recorded subject's project:read now, and
 * answer the kept archive.
 */
export function redeemDownload(cfg: HostConfig, token: string): TransferDownload {
  // Step 1-3: take the download record; nothing taken is not found.
  const taken = transferLinkStore.take(cfg.dataDir, digestOf(token), 'download');
  if (!taken) throw new TransferLinkNotFoundError();
  // Step 4-9: the recorded subject, with the project bound for it.
  const principal = boundSubject(cfg, taken.record);
  // Step 10-12: project:read over the project now.
  if (authorize(cfg.dataDir, principal, 'project:read', 'project', taken.record.projectId).value !== 'yes') {
    throw new ForbiddenError('the subject that asked for this link may no longer read the project');
  }
  // Step 13-15: the download's own audit event, named by the kept file, best effort.
  const bundle = taken.record.contentType === BUNDLE_CONTENT_TYPE;
  const event = redemptionEvent(taken.record, bundle ? 'stage.version_downloaded' : 'project.tree_downloaded', { door: 'transfer-link' });
  try {
    appendAuditEvent(cfg.dataDir, event, effectiveAuditPolicy(cfg));
  } catch (failure) {
    logAuditFailure(event, failure);
  }
  // Step 16: the kept file, its file name and its media type.
  return {
    archive: taken.archive ?? new Uint8Array(),
    suggestedFileName: taken.record.suggestedFileName ?? `${taken.record.projectId}.waitree`,
    contentType: taken.record.contentType ?? ARCHIVE_CONTENT_TYPE,
  };
}

/**
 * itransfer_link_orchestrator.redeemUpload — take the link (gone afterwards,
 * whatever follows), re-authorize the recorded subject's project:admin now, and
 * import the archive with the replace choice fixed at issue.
 */
export function redeemUpload(cfg: HostConfig, token: string, archive: Uint8Array): TreeImportResult {
  // Step 1-3: take the upload record; nothing taken is not found.
  const taken = transferLinkStore.take(cfg.dataDir, digestOf(token), 'upload');
  if (!taken) throw new TransferLinkNotFoundError();
  const record = taken.record;
  // Step 4-9: the recorded subject, with the project bound for it.
  const principal = boundSubject(cfg, record);
  // Step 10-12: project:admin over the project now.
  if (authorize(cfg.dataDir, principal, 'project:admin', 'project', record.projectId).value !== 'yes') {
    throw new ForbiddenError('the subject that asked for this link may no longer import into the project');
  }
  // Step 13: approval:decide decides whether the archive's approval records ride in.
  const mayApprove = authorize(cfg.dataDir, principal, 'approval:decide', 'project', record.projectId).value === 'yes';
  // Step 14: import; a CommitFailure rises unchanged.
  const result = admin.executeApprovedImport(cfg, record.projectId, archive, record.replaceExisting === true, mayApprove);
  // Step 15-17: the import's own audit event, best effort.
  const event = redemptionEvent(record, 'project.tree_imported', {
    door: 'transfer-link',
    fileCount: result.fileCount,
    ...(result.renamedFrom !== undefined ? { renamedFrom: result.renamedFrom } : {}),
  });
  try {
    appendAuditEvent(cfg.dataDir, event, effectiveAuditPolicy(cfg));
  } catch (failure) {
    logAuditFailure(event, failure);
  }
  // Step 18: the import result.
  return result;
}

/** The bundle's version record, read from its bytes: the details a stage export answers. */
function bundledVersion(bytes: Uint8Array): StageVersion {
  return StageVersionBundleFileSchema.parse(parseYaml(Buffer.from(bytes).toString('utf8'), 'bundle')).version;
}

/**
 * itransfer_link_orchestrator.deliverStageVersion — export one version of a
 * stage of the project (project:read over the bound record) and deliver its
 * bundle file inline as base64, or keep it and answer a single-use download
 * link answering application/yaml.
 */
export function deliverStageVersion(
  cfg: HostConfig,
  credential: string | null,
  project: string,
  stage: string,
  number: number,
  delivery?: TreeDeliveryKind,
): StageVersionDelivery {
  // Step 1: authenticate the credential.
  const principal = authenticateCredential(cfg.dataDir, credential);
  // Step 2: bind the project exactly as a tool call binds it.
  const binding = resolveProjectBinding(cfg.dataDir, principal, project);
  // Steps 3-5: project:read over the bound project; nothing bound reads as not yes.
  if (!binding || authorize(cfg.dataDir, principal, 'project:read', 'project', binding.projectId).value !== 'yes') {
    throw new ForbiddenError('exporting a stage version requires project:read over the project');
  }
  // Step 6: pack the version from the bound record's stage store.
  const bytes = hostedPromotion.packVersion(cfg, binding.projectId, stage, number);
  const version = bundledVersion(bytes);
  const bundleBase64 = Buffer.from(bytes).toString('base64');
  const details = {
    stage: version.stage,
    number: version.number,
    releaseKey: releaseKeyId(version.key),
    suggestedFileName: `${binding.projectId}.${version.stage}.${version.number}.yaml`,
  };
  // Step 7: inline when asked, or when unset and within the inline limit.
  if (delivery === 'inline' || (delivery === undefined && bundleBase64.length <= INLINE_LIMIT_BASE64)) {
    // Step 8: the bundle inline.
    const reason = delivery === 'inline' ? 'inline delivery was asked for' : `the base64 bundle is within the inline limit of ${INLINE_LIMIT_BASE64} bytes`;
    return { ...details, delivery: 'inline', reason, bundleBase64 };
  }
  // Steps 9-10: a credential with no subject behind it gets no link.
  if (hasNoLinkSubject(principal)) {
    throw new Error('a transfer link needs a credential with a subject behind it — ask for inline delivery instead');
  }
  // Step 11: mint the token and assemble the download record.
  const minted = mintToken();
  const record: TransferLinkRecord = {
    ...baseRecord(minted.digest, 'download', binding.projectId, principal),
    suggestedFileName: details.suggestedFileName,
    contentType: BUNDLE_CONTENT_TYPE,
  };
  // Step 12: keep the record with the bundle file.
  transferLinkStore.keep(cfg.dataDir, record, bytes);
  // Step 13: the details without the bytes, and the download link.
  const reason = delivery === 'link' ? 'link delivery was asked for' : `the base64 bundle is above the inline limit of ${INLINE_LIMIT_BASE64} bytes`;
  return { ...details, delivery: 'link', reason, download: downloadLink(minted.token, record.expiresAt, details.suggestedFileName, BUNDLE_CONTENT_TYPE) };
}

/** The stage upload link: PUT /transfer/stage/<token>, the bundle file as the raw body. */
function stageUploadLink(token: string, expiresAt: string): TransferLink {
  const linkPath = `/transfer/stage/${token}`;
  return {
    path: linkPath,
    method: 'PUT',
    contentType: BUNDLE_CONTENT_TYPE,
    expiresAt,
    maxBytes: MAX_BODY_BYTES,
    howTo: `curl -fsS -X PUT -H 'content-type: ${BUNDLE_CONTENT_TYPE}' --data-binary @<bundle-file>.yaml <server-address>${linkPath}`,
  };
}

/**
 * itransfer_link_orchestrator.openStageUpload — hand out an upload link whose
 * PUT puts the stage version bundle it carries back into the project's stage
 * store. Requires stage:promote now (yes only) and again at redemption.
 */
export function openStageUpload(cfg: HostConfig, credential: string | null, project: string): TransferLink {
  // Step 1: authenticate the credential.
  const principal = authenticateCredential(cfg.dataDir, credential);
  // Steps 2-4: stage:promote over the project, yes only (an import runs no approval request).
  const promote = authorize(cfg.dataDir, principal, 'stage:promote', 'project', project);
  if (promote.value !== 'yes') {
    throw new ForbiddenError(`importing a stage version requires stage:promote over the project (decided at ${describeDecision(promote)})`);
  }
  // Steps 5-6: a credential with no subject behind it gets no link.
  if (hasNoLinkSubject(principal)) {
    throw new Error('a transfer link needs a credential with a subject behind it — import inline with bundleBase64 instead');
  }
  // Step 7: mint the token and assemble the stage-upload record.
  const minted = mintToken();
  const record = baseRecord(minted.digest, 'stage-upload', project, principal);
  // Step 8: keep the record.
  transferLinkStore.keep(cfg.dataDir, record);
  // Step 9: the upload link.
  return stageUploadLink(minted.token, record.expiresAt);
}

/**
 * itransfer_link_orchestrator.redeemStageUpload — take the stage upload link
 * (gone afterwards, whatever follows), re-authorize the recorded subject's
 * stage:promote now, and put the bundle back into the project's stage store.
 */
export function redeemStageUpload(cfg: HostConfig, token: string, bundle: Uint8Array): StageVersion {
  // Steps 1-3: take the stage-upload record; nothing taken (a tree upload link included) is not found.
  const taken = transferLinkStore.take(cfg.dataDir, digestOf(token), 'stage-upload');
  if (!taken) throw new TransferLinkNotFoundError();
  const record = taken.record;
  // Steps 4-9: the recorded subject, with the project bound for it.
  const principal = boundSubject(cfg, record);
  // Steps 10-12: stage:promote over the project now.
  if (authorize(cfg.dataDir, principal, 'stage:promote', 'project', record.projectId).value !== 'yes') {
    throw new ForbiddenError('the subject that asked for this link may no longer import stage versions into the project');
  }
  // Step 13: put the bundle back, under the record's tree write lock; refusals rise unchanged.
  const version = hostedPromotion.unpackVersion(cfg, record.projectId, bundle);
  // Steps 14-16: the import's own audit event, best effort.
  const event = redemptionEvent(record, 'stage.imported', { door: 'transfer-link', stage: version.stage, number: version.number }, 'security');
  try {
    appendAuditEvent(cfg.dataDir, event, effectiveAuditPolicy(cfg));
  } catch (failure) {
    logAuditFailure(event, failure);
  }
  // Step 17: the version's record.
  return version;
}
