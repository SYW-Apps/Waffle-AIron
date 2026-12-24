import * as packs from './packs.js';
import * as projectPolicy from './policy.js';
import * as admin from './admin.js';
import * as transferLinks from './transfer-links.js';
import * as hostedProducers from './hosted-producers.js';
import * as identity from './identity.js';
import * as operations from './operations.js';
import * as gitbacking from './git-backing-orchestrator.js';
import * as approvalPolicy from './approval-policy.js';
import type { GitBackingStatus, GitPublish } from '../git/index.js';
import type { ProducerConfig } from '../producers/index.js';
import type { TreeExportResult, TreeImportResult } from '../core/treetransfer.js';
import type { HostedApprovalDefault } from './approval-policy.js';
import type { PackImpact } from '../models/pack-impact.js';
import type {
  AuditEvent,
  AuditQuery,
  AvailableProfile,
  GitBackingBinding,
  HostConfig,
  HostedProjectRecord,
  HostExposurePolicy,
  InstancePackPolicy,
  PackDescriptor,
  PolicyEvaluationResult,
  ProjectConfigView,
  TransferLink,
  TreeDelivery,
  StageVersionDelivery,
  TreeDeliveryKind,
} from './types.js';

// ---------------------------------------------------------------------------
// Project Ops Orchestrator (sdd_host)
//
// The single operational seam that surfaces the control-plane project/instance
// operations to BOTH the web portal (browser session as the credential) and the
// MCP data plane (bearer token as the credential): declarative packs (global +
// per-project), pack/profile policy, producer targets, per-project git backing,
// the container-level backup bindings, the scoped audit viewer, and the
// instance exposure policy.
//
// Every method is a pure 1:1 forward passing the caller's credential to the
// OWNING orchestrator, which authenticates and authorizes through
// permission rules — no authorization logic and no state lives here, so the
// two portals stay lean and the gates stay single-sourced.
// ---------------------------------------------------------------------------

// ── spec-tree transfer (.waitree) ─────────────────────────────────────────────

export function exportProjectTree(
  cfg: HostConfig,
  credential: string | null,
  project: string,
  includeDerived?: boolean,
  allowPartial?: boolean,
): TreeExportResult {
  return admin.exportProjectTree(cfg, credential, project, includeDerived, allowPartial);
}

export function importProjectTree(
  cfg: HostConfig,
  credential: string | null,
  project: string,
  archive: Uint8Array,
  replaceExisting?: boolean,
): TreeImportResult {
  return admin.importProjectTree(cfg, credential, project, archive, replaceExisting);
}

/** Forward to transfer_link_orchestrator.deliverTree: the tree inline or as a single-use download link. */
export function deliverProjectTree(
  cfg: HostConfig,
  credential: string | null,
  project: string,
  allowPartial?: boolean,
  delivery?: TreeDeliveryKind,
): TreeDelivery {
  return transferLinks.deliverTree(cfg, credential, project, allowPartial, delivery);
}

/** Forward to transfer_link_orchestrator.openUpload: a single-use upload link whose PUT imports an archive. */
export function openTreeUpload(
  cfg: HostConfig,
  credential: string | null,
  project: string,
  replaceExisting?: boolean,
): TransferLink {
  return transferLinks.openUpload(cfg, credential, project, replaceExisting);
}

/** Forward to transfer_link_orchestrator.deliverStageVersion: one stage version's bundle file inline or as a single-use download link. */
export function deliverStageVersion(
  cfg: HostConfig,
  credential: string | null,
  project: string,
  stage: string,
  number: number,
  delivery?: TreeDeliveryKind,
): StageVersionDelivery {
  return transferLinks.deliverStageVersion(cfg, credential, project, stage, number, delivery);
}

/** Forward to transfer_link_orchestrator.openStageUpload: a single-use upload link whose PUT puts a stage version bundle back. */
export function openStageUpload(cfg: HostConfig, credential: string | null, project: string): TransferLink {
  return transferLinks.openStageUpload(cfg, credential, project);
}

// ── packs ─────────────────────────────────────────────────────────────────────

export function listGlobalPacks(cfg: HostConfig, credential: string | null): PackDescriptor[] {
  return packs.listGlobalPacks(cfg, credential);
}

export function installGlobalPack(cfg: HostConfig, credential: string | null, name: string, content: string): PackDescriptor {
  return packs.installGlobalPack(cfg, credential, name, content);
}

export function removeGlobalPack(cfg: HostConfig, credential: string | null, name: string): void {
  packs.removeGlobalPack(cfg, credential, name);
}

export function listProjectPacks(cfg: HostConfig, credential: string | null, project: string): PackDescriptor[] {
  return packs.listProjectPacks(cfg, credential, project);
}

export function installProjectPack(cfg: HostConfig, credential: string | null, project: string, name: string, content: string): PackDescriptor {
  return packs.installProjectPack(cfg, credential, project, name, content);
}

export function removeProjectPack(cfg: HostConfig, credential: string | null, project: string, name: string): void {
  packs.removeProjectPack(cfg, credential, project, name);
}

export function installGlobalPackArchive(cfg: HostConfig, credential: string | null, archive: Uint8Array, name?: string): PackDescriptor {
  return packs.installGlobalPackArchive(cfg, credential, archive, name);
}

export function installProjectPackArchive(cfg: HostConfig, credential: string | null, project: string, archive: Uint8Array, name?: string): PackDescriptor {
  return packs.installProjectPackArchive(cfg, credential, project, archive, name);
}

export function listAvailableProfiles(cfg: HostConfig, credential: string | null): AvailableProfile[] {
  return packs.listAvailableProfiles(cfg, credential);
}

export function listAdoptableProjectPacks(cfg: HostConfig, credential: string | null, project: string): PackDescriptor[] {
  return packs.listAdoptableProjectPacks(cfg, credential, project);
}

export function adoptProjectPack(cfg: HostConfig, credential: string | null, project: string, name: string): PackDescriptor {
  return packs.adoptProjectPack(cfg, credential, project, name);
}

/** What installing (content given) or adopting (content omitted) a declarative
 *  pack would change on the project, writing nothing (project:read upstream). */
export function previewProjectPack(
  cfg: HostConfig,
  credential: string | null,
  project: string,
  name: string,
  content?: string,
): PackImpact {
  return packs.previewProjectPack(cfg, credential, project, name, content);
}

/** What removing a registered pack would change on the project, writing nothing
 *  (project:read upstream). */
export function previewProjectPackRemoval(cfg: HostConfig, credential: string | null, project: string, name: string): PackImpact {
  return packs.previewProjectPackRemoval(cfg, credential, project, name);
}

// ── pack/profile policy ───────────────────────────────────────────────────────

export function getPackPolicy(cfg: HostConfig, credential: string | null): InstancePackPolicy {
  return projectPolicy.getPackPolicy(cfg, credential);
}

export function setPackPolicy(cfg: HostConfig, credential: string | null, policy: InstancePackPolicy): InstancePackPolicy {
  return projectPolicy.setPackPolicy(cfg, credential, policy);
}

export function evaluateProjectPolicy(cfg: HostConfig, credential: string | null, projectId: string): PolicyEvaluationResult {
  return projectPolicy.evaluateProjectPolicy(cfg, credential, projectId);
}

export function reconcileProjectPolicy(cfg: HostConfig, credential: string | null, projectId: string): PolicyEvaluationResult {
  return projectPolicy.reconcileProjectPolicy(cfg, credential, projectId);
}

export function getProjectConfig(cfg: HostConfig, credential: string | null, projectId: string): ProjectConfigView {
  return projectPolicy.getProjectConfig(cfg, credential, projectId);
}

export function setProjectType(cfg: HostConfig, credential: string | null, projectId: string, projectType: string): ProjectConfigView {
  return projectPolicy.setProjectType(cfg, credential, projectId, projectType);
}

export function listProjectProfiles(cfg: HostConfig, credential: string | null, project: string): AvailableProfile[] {
  return packs.listProjectProfiles(cfg, credential, project);
}

// ── producers ─────────────────────────────────────────────────────────────────

export function listProducers(cfg: HostConfig, credential: string | null, project: string): ProducerConfig[] {
  return hostedProducers.list(cfg, credential, project);
}

export function configureProducer(cfg: HostConfig, credential: string | null, project: string, target: string, parentPageId: string): void {
  hostedProducers.configure(cfg, credential, project, target, parentPageId);
}

export function removeProducer(cfg: HostConfig, credential: string | null, project: string, target: string): void {
  hostedProducers.remove(cfg, credential, project, target);
}

export async function produceProducer(cfg: HostConfig, credential: string | null, project: string, target: string): Promise<void> {
  await hostedProducers.produce(cfg, credential, project, target);
}

// ── per-project git backing ───────────────────────────────────────────────────

export function getGitBinding(cfg: HostConfig, credential: string | null, project: string): GitBackingStatus {
  return admin.getGitBinding(cfg, credential, project);
}

export function enableGit(
  cfg: HostConfig,
  credential: string | null,
  project: string,
  remote: string,
  branch: string,
  pat?: string,
): HostedProjectRecord {
  return admin.enableGit(cfg, credential, project, remote, branch, pat);
}

export function disableGit(cfg: HostConfig, credential: string | null, project: string): void {
  admin.disableGit(cfg, credential, project);
}

export function syncGit(cfg: HostConfig, credential: string | null, project: string): void {
  admin.syncGit(cfg, credential, project);
}

export function commitProject(cfg: HostConfig, credential: string | null, project: string, subsystem?: string, message?: string): GitPublish {
  return admin.commitProject(cfg, credential, project, subsystem, message);
}

export function configureGitSync(cfg: HostConfig, credential: string | null, project: string, periodicSyncMinutes?: number, skipIfClean?: boolean): void {
  admin.configureGitSync(cfg, credential, project, periodicSyncMinutes, skipIfClean);
}

// ── container-level backup bindings ───────────────────────────────────────────

export function listBackingBindings(cfg: HostConfig, credential: string | null): GitBackingBinding[] {
  return gitbacking.listBackingBindings(cfg, credential);
}

export function bindBackingScope(
  cfg: HostConfig,
  credential: string | null,
  binding: GitBackingBinding,
  pat?: string,
): GitBackingBinding {
  return gitbacking.bindScope(cfg, credential, binding, pat);
}

export function unbindBackingScope(cfg: HostConfig, credential: string | null, bindingId: string): void {
  gitbacking.unbindScope(cfg, credential, bindingId);
}

export function syncBackingScope(cfg: HostConfig, credential: string | null, bindingId: string): boolean {
  return gitbacking.syncScope(cfg, credential, bindingId);
}

// ── audit viewer ──────────────────────────────────────────────────────────────

export function queryAuditEvents(cfg: HostConfig, credential: string | null, query: AuditQuery): AuditEvent[] {
  return identity.queryAuditEvents(cfg, credential, query);
}

export function countAuditEvents(cfg: HostConfig, credential: string | null, query: AuditQuery): number {
  return identity.countAuditEvents(cfg, credential, query);
}

// ── instance exposure policy ──────────────────────────────────────────────────

export function getExposurePolicy(cfg: HostConfig, credential: string | null): HostExposurePolicy {
  return operations.getExposurePolicy(cfg, credential);
}

export function setExposurePolicy(cfg: HostConfig, credential: string | null, policy: HostExposurePolicy): HostExposurePolicy {
  return operations.setExposurePolicy(cfg, credential, policy);
}

// ── instance approval default ─────────────────────────────────────────────────

export function getApprovalDefault(cfg: HostConfig, credential: string | null): HostedApprovalDefault {
  return approvalPolicy.getInstance(cfg, credential);
}

export function setApprovalDefault(cfg: HostConfig, credential: string | null, change: HostedApprovalDefault, reset?: boolean): HostedApprovalDefault {
  return approvalPolicy.configureInstance(cfg, credential, change, reset);
}
