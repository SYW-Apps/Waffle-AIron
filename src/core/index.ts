import { projectConfigRepository } from '../config/project-config.js';
import type { ProjectConfig, PracticeSelection } from '../models/project.js';
import type { Domain } from '../models/domain.js';
import * as projector from './domain_projector.js';
import * as curator from './domain_curator.js';
import * as cloneOrchestrator from './clone.js';
import type { CloneReport, CloneRequest } from './clone-plan.js';
import {
  interfaceCanonicalTypes,
  typeCanonicalTypes,
  type ComponentSpec,
  type InterfaceSpec,
  type StoredInterfaceSpec,
  type StoredTypeSpec,
  type TypeSpec,
} from '../models/index.js';
import { resolveTree, type SignatureResolution } from './signature-sources.js';

// ---------------------------------------------------------------------------
// What these Portals publish — and nothing else.
//
// This one file realizes eight capability portals (N:1): spec_tree_portal,
// spec_store_portal, spec_maintenance_portal, approval_portal,
// project_config_portal, extension_portal, agent_context_portal and
// stage_portal. Every
// runtime name below is declared on one of their contracts, or is the shared
// rule vocabulary, or is one of the reported exceptions named where it is
// exported.
//
// This file used to carry seventeen `export * from` lines. Sixteen of them
// republished modules realizing 39 components: 240 runtime names on a surface
// whose contract names 97 methods, and 438 on `@wairon/cli`, which re-exports
// this file. A star export says nothing about which of a module's functions
// the Portal means, so every consumer could reach any member and bypass the
// facade — which is why the sdd_cli→sdd_core crossings the comments below
// record kept reappearing one symbol at a time. Each one was closed by naming a
// single forward; the hole they kept coming through was this block.
//
// Every forward here is an IDENTITY re-export — `export { foo } from './bar.js'`
// — never a wrapper. The Portal method and the component's function are the
// same function, which is what lets the conformance analysis resolve the call
// by identity instead of reading a second implementation.
//
// The rule barrel is the one star that stays: ./rules/index.js realizes no
// component. It is sdd_validator's shared vocabulary — rule types, the context
// builder, the registry — imported through here by 93 modules, with no contract
// for it to overshoot.
export * from './rules/index.js';

// The spec tree itself — 1:1 forwards to the core orchestrator, which owns
// every read and every write of a spec file. Published because sdd_cli, sdd_mcp
// and sdd_host all read through these Portals and none of them may import
// ../core/specs.js.
//
// spec_tree_portal: every read of the tree (loadSystemSpec … snapshotSpecFiles).
// spec_store_portal: the raw, UNGATED writes — saveSpec, deleteSpec,
// updateSpec and moveMethods — published to
// the authoring seam alone, which gates every authored write before it lands
// here. The typed save*/delete* writes are not on any contract any more:
// after the seam took every authored write nothing called them through a
// Portal, so they stay core's own internals.
export {
  loadSystemSpec,
  loadSubsystemSpecs,
  holdsDesign,
  loadSubsystemSpec,
  loadComponentSpecs,
  loadComponentSpec,
  loadInterfaceSpecs,
  loadInterfaceSpec,
  loadImplementationSpecs,
  loadImplementationSpec,
  loadTypeSpecs,
  loadTypeSpec,
  // The type group tree (spec_tree_portal loadGroupSpecs).
  loadGroupSpecs,
  // The resolved export tables (spec_tree_portal resolveSubsystemExports /
  // resolveProjectExports): passthrough reads of the spec repository.
  resolveSubsystemExports,
  resolveProjectExports,
  // The project graph and the export usage (spec_tree_portal projectFamily /
  // exportUsage): passthrough reads of the spec repository, whose graph is
  // spec_loader.graph.
  graph as projectFamily,
  exportUsage,
  // Kind-generic access (spec_tree_portal loadSpec; spec_store_portal
  // saveSpec / deleteSpec / updateSpec / moveMethods), for a caller that holds
  // the kind as data — the authoring seam above all.
  loadSpec,
  saveSpec,
  deleteSpec,
  updateSpec,
  moveMethods,
  dryRunSerializeSpecs,
  buildProjectGraph,
  resolveChainingParent,
  resolveSubprojectForNamespace,
  computeStateIdAt,
  readLockState,
  // The loader's own reads (spec_tree_portal scanAllSpecs / getLoaderIssues /
  // clearLoaderIssues): the index relating each spec to its file, and the
  // diagnostics a read of the tree recorded. The validator needs both to run.
  scanAllSpecs,
  // spec_tree_portal scanInputs: what that read looked at, for a caller that remembers a result computed from it.
  scanInputs,
  // spec_tree_portal releaseSession: give back what the spec tree holds only for a closed
  // session, in a long-lived process serving many sessions (the shared MCP wairon).
  releaseSession,
  getLoaderIssues,
  clearLoaderIssues,
  // spec_tree_portal findChainingParent: the walk up from a root the caller
  // names. Not gated on any request's reach — resolveChainingParent above is —
  // so a caller gates on its own reach before it calls this one.
  findChainingParent,
  // spec_tree_portal assertContainedProjectPath: a member's path resolved
  // within the root that declares it.
  assertContainedProjectPath,
  // spec_maintenance_portal findLegacySpecFiles: what `doctor` and `validate`
  // report before a migration.
  findLegacySpecFiles,
  // spec_maintenance_portal findOrphanedSpecFiles: the spec files a deleted L0
  // left standing, which `validate` and `lock-check` refuse to read as empty.
  findOrphanedSpecFiles,
  // spec_tree_portal signatureFacts: what the scan's signature resolution
  // recorded — a passthrough read of the spec repository (spec_loader).
  signatureFacts,
  // spec_tree_portal typeSpellingFacts: what the scan's type canonicalisation
  // recorded — a passthrough read of the spec repository (spec_loader).
  typeSpellingFacts,
  // spec_tree_portal lockTree / unlockTree: the bound tree's
  // cross-process write lock, taken around every spec-write tool.
  lockTree,
  unlockTree,
  // readProjectSystem: the L0 an `alias::name` id names, or why none answers.
  readProjectSystem,
  // spec_tree_portal inspectLock: the bound tree's write lock as its file
  // stands, for `wairon doctor`.
  inspectLock,
} from './specs.js';
export type { LockStatus, SpecIndex, SpecScanOptions, LegacySpecFile, PinnedSpecRead, ProjectSystemRead } from './specs.js';
// reference_reader: readPinnedSpec (an external's spec read from its pin) and
// extensionPointMethods (the method names an `alias::name` extension point
// declares), both resolved through the one reference resolver.
export { readPinnedSpec, extensionPointMethods } from './reference-reader.js';
import { practiceSelection as corePracticeSelection } from './practice-selection.js';
import { digestsOf } from './approval.js';
import { stageRecorder } from './stage-recorder.js';
import type { PromotionRequest, StagePromotion, StageRecord, StageVersion, StageVersionBundle } from '../models/stages.js';
export type { TreeLockState } from './spec-files.js';
export type { SignatureFacts, SignatureResolution, SignatureSourceFact, StaleSignatureText } from './signature-sources.js';

/**
 * spec_tree_portal resolveSignatures: specs read outside the scan — a part's
 * own with its pinned parent excerpt — resolved exactly as the scan resolves
 * its own, by the pure signature resolver. An excerpt's documents are stored
 * forms and may still hold aliases, so their type positions are read under the
 * grammar first, as the scan reads its own.
 */
export function resolveSignatures(
  interfaces: ReadonlyArray<InterfaceSpec | StoredInterfaceSpec>,
  components: ReadonlyArray<ComponentSpec>,
  types: ReadonlyArray<TypeSpec | StoredTypeSpec>,
): SignatureResolution {
  // Step 1: every type position canonical, as the scan's own are.
  const canonicalInterfaces = interfaces.map((intf) => interfaceCanonicalTypes(intf).spec);
  const canonicalTypes = types.map((type) => typeCanonicalTypes(type).spec);
  // Step 2: the pure resolver, and what it resolved.
  return resolveTree(canonicalInterfaces, components, canonicalTypes);
}

// spec_tree_portal resolveExternals: the bound project's declared externals,
// each bound to its producer (a staged one at the version `versions` hands
// in) — a dispatch to the external-producers workflow, `offline` and
// `versions` passed through.
export { resolveDeclared as resolveExternals } from './external-producers.js';
// spec_tree_portal stagedSources: where each staged external's producer keeps
// its stages, for the stage gate — a dispatch to the external-producers workflow.
export { stagedSources } from './external-producers.js';
// spec_tree_portal memberSource: where a `../`, git or contained project member
// keeps its stages, for the promotion gate — a dispatch to the
// external-producers workflow, the alias, the stage and `offline` passed through.
export { memberSource } from './external-producers.js';

// spec_tree_portal resolveExternalCandidate / listExternalConsumers: one
// declaration not yet written bound as the written one will be, and the family
// projects in reach that consume the bound project — dispatches to the
// external-producers workflow.
export { resolveCandidate as resolveExternalCandidate, listConsumers as listExternalConsumers } from './external-producers.js';
// spec_tree_portal approvedRevision: the bound project's tree at its last committed approval (or a named revision), for a surface changelog.
export { approvedRevision, type ApprovedRevision } from './external-producers.js';
// spec_tree_portal memberRevisions: each live member with its usage and its tree at the approval it is judged against.
export { memberRevisions, type MemberRevision } from './external-producers.js';

// spec_tree_portal excerptParent (stage 8): with a part's root bound, the
// excerpt of its parent it can be judged against alone — a dispatch to the
// part-context read.
export { excerpt as excerptParent } from './part-context.js';

// Project provisioning and the member writers
// (spec_maintenance_portal provisionProject, createMember, moveMember,
// externalizeSubsystem, internalizeMember; spec_tree_portal
// listDirectChainedSubprojects) — 1:1 forwards to the core orchestrator.
// `wairon init` and `wairon member` are sdd_cli commands and the scaffolding
// is sdd_core's, so the boundary is crossed here.
export {
  provisionProject,
  ensureProjectInitialized,
  listDirectChainedSubprojects,
  createMember,
  moveMember,
  externalizeSubsystem,
  internalizeMember,
  // spec_maintenance_portal rewriteReferences: the family migrations'
  // reference write, at parsed positions (stage 6).
  rewriteReferences,
  // project_config_portal declareMember: an existing project declared as a
  // member under the containment guard (member attach / adopt).
  declareMember,
  // spec_maintenance_portal promoteMember / demoteMember / advanceMember
  // (stage 8): a part made a project in place and back, and a git member's
  // pinned commit moved.
  promoteMember,
  demoteMember,
  advanceMember,
} from './provision.js';
export type { InternalizeResult, PromoteResult } from './provision.js';
export type { MemberCreation, MemberAdvance } from './provision.js';
// spec_maintenance_portal describeMember: a member's description set or cleared.
export { describeMember } from './member-description.js';
export type { MemberDescriptionChange } from './member-description.js';

// The tree's content identity (approval_portal computeStateId — the snapshot
// and archive stamps).
export { computeStateId } from './statehash.js';
// approval_portal computeOwnDesignId — the bound project's OWN design identity
// (code linkage, readiness and timestamps out): the design half of the
// approval identity.
export { computeOwnDesignStateId as computeOwnDesignId } from './statehash.js';
export type { StateId } from './statehash.js';

// The lock record itself (approval_portal readLockRecord / writeLockRecord).
// `wairon lock` writes one and `wairon status` reads one; neither is allowed to
// know where the file lives.
// Both come from the core orchestrator (a Portal never reaches the lock store
// itself); the read is the store's own function, which the orchestrator binds
// and hands through.
export { readLockRecord, writeLockRecord } from './specs.js';
export type { LockRecord, LockUpgrade } from './lockfile.js';

// The rendered architecture diagram (spec_tree_portal renderDiagram) — one string
// for `wairon diagram`, which is the only thing that command needs from the
// four core modules it used to build its artifacts out of.
export { renderDiagram } from './specs.js';

// The project's types drawn per type group (spec_tree_portal renderTypeDiagrams),
// for `wairon diagram --types | --group <id>`.
export { renderTypeDiagrams } from './specs.js';
export type { TypeDiagram, TypeDiagramScope } from './diagram.js';

// The same canvas as data (spec_tree_portal buildCanvasDataModel), for a client
// that mounts the shared renderer itself — the hosted web app and share
// snapshots.
export { buildCanvasDataModel } from './diagram.js';

// The members the project declares, for the family panel (spec_tree_portal familyMembers).
export { familyMembers } from './specs.js';
export type { FamilyMember } from './diagram.js';

// The scoped diagrams and the whole set (spec_tree_portal generateComponentDiagram,
// generateSequenceDiagram, generateDiagramSet, diagramSetIndex), forwarded by
// identity to the architecture diagrams' renderComponents, renderSequence,
// renderSet and indexSet; toMarkdown is DiagramFile's own pure method.
export {
  generateComponentDiagram,
  generateSequenceDiagram,
  generateDiagramSet,
  diagramSetIndex,
  toMarkdown,
} from './diagram.js';
export type { ComponentDiagramOptions, SequenceDiagramOptions, DiagramFile } from './diagram.js';

// Domain detection (agent_context_portal detectDomainCandidates) — the detector is its
// own component, published by identity rather than wrapped. It proposes
// candidates and never registers one; the registration lives with the curator
// below.
export { detectDomainCandidates } from './detection.js';

// The extension packs governing this project (extension_portal
// loadProjectExtensions … uninstallPack) — 1:1 forwards to the extension
// orchestrator, which fronts the pack store so no consumer has to know its
// layout. Two components legitimately expose a `loadProjectExtensions`:
// sdd_core's real pack loader (extensions.js) and sdd_skills' thin client
// adapter onto it (skills.js, named for the contract method it realizes). On
// the PUBLIC core surface the loader is the one callers mean.
//
// The two WRITES are why the forwards come from the orchestrator and not from
// ../core/packstore.js: installing and removing a pack is an effect, and a
// Portal that reached the store adapter for it would be taking the persistence
// shortcut the standard names by code. `wairon packs` goes through here.
export { loadProjectExtensions, defaultPackSelections } from './extensions.js';

// extension_portal loadExtensionsFor / packManifest (governance stage): the packs
// a given configuration (and candidate) would apply, and the manifest one entry
// resolves to — the dry run behind a pack impact reads both. Forwarded by
// identity to the extension orchestrator's loadFor / manifestOf; both write nothing.
export { loadFor as loadExtensionsFor, manifestOf as packManifest } from './extensions.js';
export type { ExtensionPack } from './extensions.js';

// The pack sources and entries (extension_portal globalPacksDir …
// diagnoseProjectPacks): where machine-wide packs live, what a
// directory holds, a pack loaded on its own, a manifest judged as declarative,
// what a configured entry resolves to and is called, and the doctor's pack
// diagnosis (a report only: --fix never selects a machine's packs into a project). The sdd_cli pack commands, `wairon doctor` and
// sdd_host's pack plane all read these; before, each imported them straight out
// of ./extensions.js.
export {
  globalPacksDir,
  discoverPacks,
  packInstallLockFile,
  findPackDeclaring,
  packDirEntry,
  loadExtensionPacks,
  checkDeclarativePack,
  parseDeclarativePack,
  packEntryRef,
  packEntryLabel,
  globalPacksEnabled,
  diagnoseProjectPacks,
} from './extensions.js';
export type { LoadedExtensions, LoadedPackSkill, PackRef, PackScope, PackDiagnosis } from './extensions.js';

// The component-variant registry (extension_portal loadProjectVariants /
// resolveVariantGuidance): the variant rules judge against it, and the MCP
// server attaches a component's guidance to its spec.
export { loadProjectVariants, resolveVariantGuidance } from './variants.js';

// The machine's pack store (extension_portal packStoreDir … uninstallPack) —
// forwarded from the extension orchestrator, which binds the same five
// functions from the store adapter and publishes them, so this Portal method,
// the orchestrator's method and the store's function are one function under
// three names — the identity the forward is worth having — and the Portal
// never reaches the Adapter itself.
export {
  packStoreDir,
  listInstalledPacks,
  resolveInstalledPack,
  installPackFromDirectory,
  uninstallPack,
} from './extensions.js';
export type { InstalledPack } from './packstore.js';

// The agent topology as the spec tree and the registry describe it (agent_context_portal
// composeAgentBrief / resolveAgentTopology / loadRegistry) — 1:1 forwards to the
// agent resolver. The brief is composed against the CURRENT tree on every call,
// which is why nothing here caches it.
export { composeAgentBrief, resolveAgentTopology, loadRegistry } from './agent_resolver.js';

// Agent FILE generation (agent_context_portal generateAll / resolveExpectedOutputPaths)
// — pure 1:1 forwards to the agent file generator, published here because
// `wairon generate` is an sdd_cli command and the generator is an sdd_core
// component: the command importing ../exporters/generate.js directly is exactly
// the crossing this Portal exists to prevent. That reach has now been found
// five times in two days — movedChildren, diffSize and settledSpecPaths out of
// ./approval.js, and the four core modules `wairon diagram` was building its
// artifacts out of, were the first four — and it closes the same way every
// time: the boundary is crossed HERE, once, by identity.
//
// The path enumeration is published beside the write for the reason the
// contract separates them: `generate` needs to know which files it owns before
// it decides to render anything, and a caller that can be handed a summary from
// here must be able to ask for the paths from here, or it is back to importing
// the module.
export { generateAll, resolveExpectedOutputPaths } from '../exporters/generate.js';
export type { GenerateOptions, GenerateSummary } from '../exporters/generate.js';

// Spec-tree transfer (spec_tree_portal exportSpecTree / spec_maintenance_portal importSpecTree) — pure 1:1
// forwards to the tree transfer orchestrator, stated explicitly for the same
// anchored conformance check.
export { exportSpecTree, importSpecTree } from './tree-transfer-orchestrator.js';
// The demo project's example tree (spec_maintenance_portal seedDemoTree) — a 1:1
// forward to the demo orchestrator.
export { seedDemoTree } from './demo-seed.js';
export type { TreeExportResult, TreeImportOptions, TreeImportResult } from './treetransfer.js';

// spec_maintenance_portal cloneProject: a new project made from the bound
// project's design in another folder, or under dryRun its plan alone — a 1:1
// forward to the project clone orchestrator.
export function cloneProject(destination: string, request: CloneRequest): CloneReport {
  return cloneOrchestrator.copyInto(destination, request);
}
export type { CloneRequest, CloneReport, ClonePlan, CloneDepth } from './clone-plan.js';

// The agent topology (agent_context_portal resolveDomains / addDomain / removeDomain) —
// 1:1 forwards to the two Orchestrators above the topology Repository, which is
// all this Portal knows about the domains. The READ goes to `domain_projector`,
// which answers across the spec tree and the configuration alike; both WRITES
// go to `domain_curator`, never to the facade, because a Portal reaching a
// write-effect facade method is the shortcut the standard names by code.
//
// This file used to `export * from './domains.js'`, republishing the whole raw
// surface of a member — `findDomain`, `listFreeStandingDomains`,
// `deriveSubsystemDomains` and the two mutators — from a Portal that names four
// domain operations on its contract. A star export says nothing about which of
// those the Portal means, and it let every consumer keep depending on the
// member rather than on the facade, which is the difference between a
// Repository and two modules with a label. `detectDomainCandidates` stays a
// star export from ./detection.js: the detector is its own component, published
// by identity rather than wrapped.
//
// Each collaborator is bound as a namespace so the call SITE names the contract
// method it reaches — `curator.registerDomain(…)`, not a renamed
// `addTopologyDomain()` that reads like a second implementation and tells
// neither a reader nor the conformance analysis which method was called.
export function resolveDomains(): Domain[] {
  return projector.resolveDomains();
}

export function addDomain(domain: Domain): void {
  curator.registerDomain(domain);
}

export function removeDomain(id: string): void {
  curator.unregisterDomain(id);
}

// Component rename, contract-method rename, type rename and Specialist retirement
// (spec_maintenance_portal renameComponent / renameMethod / renameType / retireSpecialists / retireGateways) — pure 1:1
// forwards to the core orchestrator, stated explicitly for the same anchored
// conformance check.
export { renameComponent, renameMethod, renameType, renameField, renameParam } from './provision.js';
export type { FieldRename, ParamRename } from './provision.js';
// spec_maintenance_portal deriveParams — structured params from prose signatures, a 1:1 forward to the core orchestrator.
export { deriveParams } from './param-derivation.js';
export type { ParamDerivation, ParamDerivationReport, DerivedParam } from './param-derivation.js';
export type { ComponentRename, MethodRename, TypeRename } from './provision.js';
// spec_maintenance_portal renameSpecId (a contract or an implementation renamed
// on its own); spec_store_portal moveSpec (a component or a type moved to
// another subsystem, the authoring seam judging it first); spec_tree_portal
// publishedUsesOf (what a removal takes away from consumers) — 1:1 forwards.
export { renameSpecId, moveSpec, publishedUsesOf, rehearsalCopy, discardRehearsal } from './provision.js';
export type { SpecIdRename, SpecMove } from './provision.js';
// spec_tree_portal crossProjectWriteRefusal: the project boundary every
// authored write asks before it writes — a 1:1 forward to the core orchestrator.
export { crossProjectWriteRefusal } from './specs.js';
export { repairForeignStepFields, retireNarrativeDetail } from './narrative-repair.js';
export type { ForeignFieldRepair, DetailRetirement } from './narrative-repair.js';
// spec_maintenance_portal foldWriteRegistries: the 7.0 fold of each write-path
// Registry into its Store — a 1:1 forward to the core orchestrator.
export { foldWriteRegistries } from './registry-fold.js';
export type { RegistryFold, FoldedRegistry } from './registry-fold.js';
// spec_maintenance_portal repairSignatures: the doctor's one-time regeneration
// of stored signature texts into their stored form — a 1:1 forward to the core
// orchestrator.
export { repairSignatures } from './signature-repair.js';
export type { SignatureTextRepair } from './signature-repair.js';
// spec_maintenance_portal repairTypeSpellings: the doctor's one-time rewrite of
// stored type positions into their canonical spelling, with int proposed for
// the number positions whose name says so and the positions only an author can
// settle listed — a 1:1 forward to the core orchestrator.
export { repairTypeSpellings } from './type-spelling-repair.js';
// spec_maintenance_portal relocateAllows: the doctor's move of a component's
// UNUSED_METHOD allows onto its contracts' methods, and its retarget of recoded
// allows — a 1:1 forward to the core orchestrator.
export { relocateAllows } from './allow-relocation.js';
export type { AllowRelocation } from './allow-relocation.js';

// The approval (approval_portal captureApprovedSpecs … approvalVerdict) — the
// per-spec digests a lock RECORDS instead of writing statuses into the tree.
// Published on the portal because both the local lock and the hosted admin
// plane (through host_core_adapter) approve through it. The stage-1 child pins
// (currentChildPins, movedChildren) are gone: a member's subject, state and
// pin need gate identities, which only the validator computes
// (validator_portal.familyApprovals).
//
// `diffSize` is not a Portal method and is not claimed as one: it is the
// `ApprovalDiff` value object's own arithmetic, realized as a free function
// over the value. It ships beside the type because a method travels with its
// type — a caller that can receive an `ApprovalDiff` from here must be able to
// count one from here, or it is back to importing the module.
export {
  captureApprovedSpecs,
  approvalRecord,
  diffAgainstApproval,
  diffSize,
  // The validator needs it to tell an approved spec from an unapproved one, and
  // was importing it straight from ./approval.js - the same reach past this
  // Portal that diffSize was making.
  settledSpecPaths,
  // What the lock says about the tree as it stands. Republished by IDENTITY,
  // like getStatusReport below: the Portal method and the Orchestrator function
  // are the same function. Every presenter needs the same answer — the terminal,
  // the MCP status tool, anything else — and `wairon status` used to keep a
  // private copy of it, which is how sdd_get_status came to say nothing at all
  // about a tree that had drifted from its approval.
  approvalVerdict,
} from './approval.js';
export type { ApprovalDiff, ApprovalVerdict } from './approval.js';

/**
 * approval_portal.designDigestsOf — the design digest of each spec text handed
 * in, by approval key, as a lock records them: forwarded 1:1 to the approval
 * comparison. What the stage gate compares a commit's lock record with.
 */
export function designDigestsOf(files: Record<string, string>): Record<string, string> {
  return digestsOf(files);
}

// Stage portal (stage_portal): a git-less project's released versions. Each
// verb forwards 1:1 to the Stage Recorder, which routes every write through
// the stage store.

/** stage_portal.promote — promote to a stage, or revert it. */
export function promote(request: PromotionRequest, dryRun: boolean): StagePromotion {
  const promotion = stageRecorder.promote(request, dryRun);
  return promotion;
}

/** stage_portal.prune — remove versions a stage does not hold now. */
export function prune(stage: string, numbers: number[]): number[] {
  const removed = stageRecorder.prune(stage, numbers);
  return removed;
}

/** stage_portal.exportVersion — write one version to a file and answer it. */
export function exportVersion(stage: string, number: number, file: string): StageVersionBundle {
  return stageRecorder.exportVersion(stage, number, file);
}

/** stage_portal.importVersion — put an exported version back into its stage's folder. */
export function importVersion(file: string): StageVersion {
  const version = stageRecorder.importVersion(file);
  return version;
}

/** stage_portal.holding — what a stage holds now and held before. */
export function holding(stage: string): StageRecord | null {
  const record = stageRecorder.holding(stage);
  return record;
}

/** stage_portal.versions — a stage folder's versions. */
export function versions(stage: string): StageVersion[] {
  const listed = stageRecorder.versions(stage);
  return listed;
}

/** stage_portal.packVersion — one version as the bytes of a StageVersionBundle file. */
export function packVersion(stage: string, number: number): Uint8Array {
  return stageRecorder.packVersion(stage, number);
}

/** stage_portal.unpackVersion — put a version back from the bytes of a StageVersionBundle file. */
export function unpackVersion(bundle: Uint8Array): StageVersion {
  const version = stageRecorder.unpackVersion(bundle);
  return version;
}

/** stage_portal.restore — put a stage's record back as it was before a promotion moved it (a failed family promotion's undo). */
export function restore(stage: string, previous: StageRecord | null): void {
  stageRecorder.restore(stage, previous);
}

/** stage_portal.held — the stages above dev that hold a version now. */
export function held(): string[] {
  const stages = stageRecorder.held();
  return stages;
}
// approval_portal diffOrigin: the bound clone's origin diff. Republished by
// IDENTITY: the Portal method and origin_comparison.diff are the same function.
export { diff as diffOrigin } from './origin-diff.js';
export type { OriginReport, OriginDiff, SpecEntry } from '../models/clone-origin.js';
// Who to record as the approver on a machine with no wairon account — resolved
// through the portal like everything else sdd_cli reaches in sdd_core.
export { localApprover } from './approver.js';

// Project configuration (project_config_portal loadProjectConfig … markSelectionsBundled).
// Reads go straight through the project config Repository. Writes are routed
// through the core orchestrator (specs.js), which writes through the Repository.
// No other subsystem reaches .wai/project.yaml any other way.

/** The bound project's configuration, or null when it has none. */
export function loadProjectConfig(): ProjectConfig | null {
  return projectConfigRepository.load();
}

/**
 * The bound project's practice selection with the entries its family passes
 * down (practices.family), for the composers of practice guidance. Null when
 * the project has no configuration.
 */
export function practiceSelection(): PracticeSelection | null {
  return corePracticeSelection();
}

/** Whether the bound project has a configuration file. */
export function projectConfigExists(): boolean {
  return projectConfigRepository.exists();
}

/** Whether the bound project's configuration sets `extensions.useGlobalPacks` explicitly. */
export function declaresGlobalPacks(): boolean {
  return projectConfigRepository.declaresGlobalPacks();
}

export {
  createProjectConfig,
  upsertPackSelection,
  removePackSelection,
  registerPackRef,
  deregisterPackRef,
  markSelectionsBundled,
  setProjectType,
  describeProject,
  setNetwork,
  reviseRules,
  reviseDebt,
  reviseProject,
  recordProfileSelection,
  setExecutionTier,
  // project_config_portal setId / declareExternal: the deliberate identity and
  // dependency declarations. The
  // portal's setId IS the orchestrator's setProjectId, by identity.
  setProjectId as setId,
  declareExternal,
  // project_config_portal importNames: stage 4's `use` imports, which
  // `doctor --fix`'s positional step writes.
  importNames,
  // project_config_portal renameId / renameAlias / repointExternal /
  // removeExternal / removeMember: the family migrations' configuration
  // writes (stage 6). The portal's renameId IS the orchestrator's
  // renameProjectId, by identity.
  renameProjectId as renameId,
  renameAlias,
  repointExternal,
  removeExternal,
  removeMember,
} from './specs.js';

// The catalogue of external systems (project_config_portal readCatalogue /
// setExternalSystem / removeExternalSystem, spec_maintenance_portal
// retireTechnologies) — forwards to the catalogue workflows, republished by
// identity.
export {
  read as readCatalogue,
  setExternalSystem,
  removeExternalSystem,
  retireTechnologies,
} from './external-catalogue.js';

// The project_config type's own behaviour, for callers deriving from a loaded configuration.
export { declaredPackNames, declaredProfileIds } from '../models/project.js';

// What an agent's work is LIKE, and what that work earns (agent_context_portal
// deriveExecutionProfile / resolveBudget) — pure 1:1 forwards to the execution
// profiler and the budget policy, republished by identity rather than wrapped,
// so this Portal method and the Orchestrator's function are the same function.
//
// Published because `wairon execution show` is an sdd_cli command while both
// derivations are sdd_core components: the command importing
// ../core/execution_profile.js and ../core/budget_policy.js directly is
// exactly the crossing this Portal exists to prevent. That reach has now been
// found seven times — movedChildren, diffSize and settledSpecPaths out of
// ./approval.js, the four modules `wairon diagram` built its artifacts out of,
// the generator `wairon generate` wrote through, and the two domain modules
// `wairon domains` read — and it closes the way it always does: the boundary
// is crossed HERE, once.
//
// The two stay separate methods because they answer separate questions: the
// profile describes the work and names no model, tool or host, and the budget
// maps that shape onto an allowance. A caller that only wants to SAY what an
// agent's work is like should not have to resolve a budget to find out.
export { deriveExecutionProfile } from './execution_profile.js';
export { resolveBudget } from './budget_policy.js';

// The guide wairon writes into another tool's configuration file, and the stamp
// that says which build wrote it (agent_context_portal globalGuideFilePath …
// readStampVersion) — pure 1:1 forwards to the tool guide and the version
// stamp, republished by identity rather than wrapped, so each Portal method and
// the function behind it are the same function.
//
// Published because `wairon init`, `wairon generate` and `wairon doctor` are
// sdd_cli commands while the guide and the stamp are sdd_core components: those
// three importing ../utils/ai-guide.js and ../core/stamp.js directly is exactly
// the crossing this Portal exists to prevent. That reach has now been found
// eight times — movedChildren, diffSize and settledSpecPaths out of
// ./approval.js, the four modules `wairon diagram` built its artifacts out of,
// the generator `wairon generate` wrote through, the two domain modules `wairon
// domains` read, and the two derivations `wairon execution` resolved were the
// first seven — and it closes the way it always does: the boundary is crossed
// HERE, once.
//
// `stripGuideSection` stays unpublished on purpose. It is the guide's own
// internal seam — inject strips before it appends, which is what makes
// injection idempotent — and no command outside sdd_core has ever needed to
// take a section out without putting one back. A Portal that republished it
// would be offering a half-write nobody asked for.
export {
  globalGuideFilePath,
  localGuideFilePath,
  injectGuide,
  writeRootGuideDelegator,
  reinjectLocalGuides,
  registerProjectServer,
} from '../utils/ai-guide.js';
export { readStampVersion } from './stamp.js';

// The shared context documents (agent_context_portal syncContextFiles / hasContext /
// derivedDocPaths) — 1:1 forwards to the context composer, republished by
// identity rather than wrapped, so each Portal method and the Orchestrator's
// function are the same function.
//
// This file used to `export * from './context.js'`, republishing a whole
// module — `contextDir`, `CONTEXT_PATHS`, both renderers and both human-file
// readers — from a Portal whose contract names three context operations. It is
// the same thing the `export * from './domains.js'` above it was: a star export
// says nothing about which of those the Portal means, and it lets a consumer
// keep depending on the module rather than on the facade. Three commands were
// doing exactly that, importing ../core/context.js straight out of sdd_cli.
//
// Only the derived PAIR is published. There is no write for the two documents a
// person writes, here or anywhere: nothing in wairon should be able to
// overwrite what somebody wrote about their own system, and the two functions
// that could (`writeProjectContext`, `writeArchitectureContext`) are gone
// rather than merely unpublished.
export { syncContextFiles, hasContext, derivedDocPaths, staleDerivedDocs } from './context.js';
export type { SyncResult } from './context.js';

// The completeness report (spec_tree_portal getStatusReport) — a 1:1 forward to the
// project status, republished by identity rather than wrapped, so the Portal
// method and the Orchestrator function are the same function.
//
// sdd_mcp was importing this out of ../commands/status.js: the MCP server
// reaching into an sdd_cli command file for a report that was never
// CLI-specific, which put sdd_mcp behind sdd_cli for its own status tool. The
// terminal, the MCP server and two test files all want the same report; this is
// where they get it.
//
// `StatusDecor` rides the same forward because it is how a caller asks for the
// report to be marked up: `wairon status` passes chalk in through it, and that
// is the whole of what the terminal dashboard now does. It is a vocabulary of
// ROLES, not colours, so the renderer behind this never learns what a terminal
// is — which is the only reason one renderer can serve both readers.
//
// `StatusReport` rides it for the opposite reason: the report answers a FACT
// beside the text — whether the tree could be read at all — and a presenter
// that cannot see that fact has to recognise the prose instead. `wairon status`
// did not, so it exited 0 over a tree that would not parse.
export { getStatusReport } from './status.js';
// approval_portal.hostedRoutes: the hosted wording of the local ways to approve, rule, review and lock.
export { hostedRoutes } from './hosted-routes.js';
export type { StatusDecor, StatusOptions, StatusReport } from './status.js';

// approval_portal approvalSettings … withdrawDevServer — the approval settings and the reviews of the design.
export {
  approvalSettings,
  configureApproval,
  approveDesign,
  recordAgentReview,
  lockReadiness,
  changedSinceReview,
  allowCensus,
  announceDevServer,
  withdrawDevServer,
  // review_baseline_diff.fieldLines: the value's own formatting travels with the type, as diffSize does.
  fieldLines,
  // design_review.summary and review_report.fromInput: the types' own methods travel with them.
  summarizeReview,
  reviewReportFromInput,
  // review_finding.blocks, review_report.blocking and design_review.judged: the types' own methods.
  findingBlocks,
  blockingFindings,
  judgeReview,
  // review_series.ledger, .next and .stopped.
  seriesLedger,
  seriesNext,
  seriesStopped,
  // approval_portal.ruleFindings: a human's rulings on findings of the agent review.
  ruleFindings,
} from './reviews.js';
export type {
  ApprovalApprover, ApprovalSettings, ApprovalSettingsFile, ApprovalSettingsLevel, ApprovalSettingsOverride,
  ReviewVerdict, DesignReview, ReviewSummary, FindingOrigin, FindingSeverity, FindingRuling, FindingRulingRequest, ReviewFinding, CheckedClaim, UncheckedClaim, ReviewReport, LockReadiness, ReviewBaselineDiff, AllowCensus,
  ReviewRoundKind, LedgerStatus, LedgerEntry, ReviewRound, ReviewSeries, SeriesState,
} from './reviews.js';
// lock_readiness.stoppedOnChanges: the type's own rule, from its home in the models layer.
export { seriesStoppedOnChanges } from '../models/lock.js';
