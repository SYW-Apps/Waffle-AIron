import { createHash } from 'crypto';
import {
  loadImplementationSpecs,
  loadTypeSpecs,
  loadProjectConfig,
} from '../adapters/validator-core.js';
import { buildCodeModel, compilerIdentity, sourceFiles } from '../source-analysis.js';
import * as contentFingerprint from '../content-fingerprint.js';
import * as cache from './code-model-cache.js';
import * as files from '../../io/files.js';
import { getProjectRoot } from '../../utils/fs.js';
import type { CachedCodeModel } from '../../models/lookup.js';
import type { RootRelease } from '../../utils/root-release.js';
import type { CodeModel } from '../../models/code-model.js';
import type { ImplementationSpec, TypeSpec } from '../../models/specs.js';

/**
 * The code model a lookup or the validator's gate reads, never older than the
 * files on disk as their content fingerprint sees them.
 */
export function current(): CachedCodeModel {
  const projectRoot = getProjectRoot();
  const implementations = loadImplementationSpecs();
  const types = loadTypeSpecs();
  const conformance = loadProjectConfig()?.rules?.conformance;
  return modelFor(implementations, types, projectRoot, conformance?.sourceRoots ?? [], conformance?.exclude ?? []);
}

/**
 * code_model_loader.releaseRoot — give back the code model held for each root
 * to release and the file digests its fingerprints keep under them (never
 * under a kept root); the next reader builds them again. The parsed source
 * files a build reads are already let go once each build's reading is taken.
 */
export function releaseRoot(release: RootRelease): void {
  // Step 1: drop the root's code model.
  cache.releaseRoot(release);
  // Step 2: drop the file digests held under the root.
  contentFingerprint.releaseRoot(release);
  // Step 3: done.
}

/**
 * The fingerprint a code model built for these specs is held under: the
 * content of every file the model reads, with the files the implementations
 * claim folded in.
 */
export function fingerprint(
  implementations: ImplementationSpec[],
  types: TypeSpec[],
  projectRoot: string,
  sourceRoots: readonly string[] = [],
  exclude: readonly string[] = [],
): string {
  const set = sourceFiles(implementations, types, projectRoot, sourceRoots, exclude);
  const content = contentFingerprint.digest(projectRoot, set.files);
  // Step 3: the compiler an exact reading takes, so installing, upgrading or
  // removing TypeScript changes the fingerprint.
  const compiler = compilerIdentity(projectRoot);
  return createHash('sha256').update(JSON.stringify([content, compiler, set.files, set.claimed])).digest('hex');
}

/**
 * The code model for these specs: the cached entry when its fingerprint
 * matches theirs and everything its build looked at still has the content it
 * read, else a fresh
 * build. The fingerprint and the build run under one read trace, so every file
 * and folder they looked at is noted with its identity when first looked at
 * (a file the compiler reads itself through the fingerprint's stat of it,
 * taken before the build); the build is held only when none of it moved
 * before the build ended — a write landing after the fingerprint, an edit
 * undone during the build included — so a held model is always one built from
 * the content its fingerprint names. The model answered is shared: a caller
 * never changes it.
 */
export function modelFor(
  implementations: ImplementationSpec[],
  types: TypeSpec[],
  projectRoot: string,
  sourceRoots: readonly string[] = [],
  exclude: readonly string[] = [],
): CachedCodeModel {
  // Steps 1-3, traced: fingerprint the inputs and ask the cache.
  const trace = files.openReadTrace();
  let taken: string;
  let model: CodeModel;
  try {
    taken = fingerprint(implementations, types, projectRoot, sourceRoots, exclude);
    const held = cache.get(projectRoot);
    // Steps 4-7: a held entry answers only while everything its build looked at has the content it read.
    if (held && held.fingerprint === taken && held.reads && held.readsDigest === contentFingerprint.digestReads(held.reads)) return held;
    // Step 8: build it.
    model = buildCodeModel(implementations, types, projectRoot, sourceRoots, exclude);
  } finally {
    files.closeReadTrace(trace);
  }
  // Steps 9-14: digest what it looked at FIRST, then prove none of it moved since it was first looked
  // at (a write landing after the fingerprint, an edit undone during the build); hold it only then.
  const reads = { paths: [...trace.paths.keys()], listed: [...trace.listed.keys()] };
  const entry: CachedCodeModel = { fingerprint: taken, model, builtAt: new Date().toISOString(), reads, readsDigest: contentFingerprint.digestReads(reads) };
  if (trace.untraceable === undefined && files.movedSince(trace) === undefined) cache.put(projectRoot, entry);
  return entry;
}
