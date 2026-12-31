// ---------------------------------------------------------------------------
// Typed error classes for waffle-airon
// ---------------------------------------------------------------------------

export class WaironError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WaironError';
  }
}

/**
 * The extension packs could not be loaded at all, so nothing can be said about
 * which apply: whoever records them keeps the recorded ones.
 */
export class PacksNotLoaded extends WaironError {
  constructor(message: string) {
    super(message);
    this.name = 'PacksNotLoaded';
  }
}

/**
 * Thrown when a YAML file does not parse (a duplicated key, a bad indent):
 * one line naming the file, the line and — when the error is about one — the
 * key, e.g. `.wai/project.yaml:33: duplicated mapping key "rules"`. A
 * WaironError, so every command prints it as one `✖` line, never a stack.
 */
export class YamlSyntaxError extends WaironError {
  constructor(
    readonly file: string | undefined,
    readonly line: number | undefined,
    readonly reason: string,
    readonly key: string | undefined,
  ) {
    const where = file ? `${file}${line !== undefined ? `:${line}` : ''}: ` : line !== undefined ? `line ${line}: ` : '';
    const advice = /duplicated mapping key/.test(reason)
      ? ' — a key may appear once per mapping: merge the two blocks into one'
      : '';
    super(`${where}${reason}${key !== undefined ? ` "${key}"` : ''}${advice} (the YAML does not parse, so nothing in it was read)`);
    this.name = 'YamlSyntaxError';
  }
}

/** One field of a configuration its schema refused: the dotted path, and what it takes. */
export interface RefusedField {
  path: string;
  reason: string;
}

/** Refused fields as one line, `<path>: <reason>` each: never the schema's own issue list. */
export function refusedFieldsText(fields: RefusedField[]): string {
  return fields.map((f) => `${f.path}: ${f.reason}`).join('; ');
}

/**
 * Thrown when a .wai/project.yaml parses but its schema refuses it: the
 * project root and each refused field with the reason, in the message and by
 * itself, so whoever reports it knows what to change.
 */
export class InvalidProjectConfigError extends WaironError {
  constructor(readonly fields: RefusedField[], readonly root: string) {
    super(`Invalid .wai/project.yaml: ${refusedFieldsText(fields)}\n(project root: ${root})`);
    this.name = 'InvalidProjectConfigError';
  }
}

/** Why a configuration could not be read, for a line that already names whose it is: each refused field, or the failure's own words. */
export function configRefusalText(failure: unknown): string {
  if (failure instanceof InvalidProjectConfigError) return refusedFieldsText(failure.fields);
  return failure instanceof Error ? failure.message : String(failure);
}

/**
 * Thrown when a lock record EXISTS but cannot be read as one: it does not
 * parse, it is empty, it is JSON that is not a lock record, or it names a
 * format this release does not read. An approval that cannot be read is
 * never read as no approval — that turned a truncated merge into "nothing is
 * gated" — so every reader fails closed on it, with one line naming the file,
 * what is wrong, and the two ways out. A WaironError: every command prints it
 * as one `✖` line and exits non-zero. A record an older major wrote (format 1
 * or 2) is refused with `remedy` naming the upgrade instead of the two ways out.
 */
export class LockRecordUnreadableError extends WaironError {
  constructor(readonly file: string, readonly reason: string, remedy?: string) {
    super(`${file} cannot be read as an approval record: ${reason}. The approval cannot be judged, so nothing is passed on it. `
      + (remedy ?? `Restore it from version control (\`git checkout -- ${file}\`), or — to approve the design afresh — delete it and run \`wairon lock\`; `
        + 'wairon never overwrites a record it cannot read.'));
    this.name = 'LockRecordUnreadableError';
  }
}

/**
 * Thrown when a clone's .wai/origin.json exists but cannot be read as an
 * origin record (origin_store.read): a broken record is never read as no
 * record, so the origin diff fails closed, naming the file and what is wrong.
 */
export class OriginRecordUnreadableError extends WaironError {
  constructor(readonly file: string, readonly reason: string) {
    super(`${file} cannot be read as a clone's origin record: ${reason}. Restore it from version control (\`git checkout -- ${file}\`); `
      + 'wairon never reads a broken origin record as no record.');
    this.name = 'OriginRecordUnreadableError';
  }
}

/**
 * Thrown when the project has not been initialized (.wai/ directory missing).
 */
export class ProjectNotInitializedError extends WaironError {
  constructor() {
    super(
      'No wairon project found in this directory.\n' +
        'Run `wairon init` to initialize the project.',
    );
    this.name = 'ProjectNotInitializedError';
  }
}

/**
 * Thrown when configuration is invalid or missing required fields.
 */
export class ConfigValidationError extends WaironError {
  constructor(detail: string) {
    super(`Configuration validation failed: ${detail}`);
    this.name = 'ConfigValidationError';
  }
}

/**
 * Thrown when a template referenced by an agent or bundle does not exist.
 */
export class TemplateNotFoundError extends WaironError {
  constructor(id: string) {
    super(`Template not found: "${id}"`);
    this.name = 'TemplateNotFoundError';
  }
}

/**
 * Thrown when a bundle definition does not exist.
 */
export class BundleNotFoundError extends WaironError {
  constructor(id: string) {
    super(`Bundle not found: "${id}"`);
    this.name = 'BundleNotFoundError';
  }
}

/**
 * Thrown by the `wairon network` commands for a missing input: a policy needs
 * the team's bindings file, a check needs an observed-flow export.
 */
export class NetworkOptionsError extends WaironError {
  constructor(detail: string) {
    super(`wairon network: ${detail}`);
    this.name = 'NetworkOptionsError';
  }
}

/**
 * Thrown by the spec store when a write would replace a spec document another
 * session changed on disk after this one read it: the write is refused so the
 * other session's change is kept, and nothing is written to that file.
 */
export class SpecWriteConflictError extends WaironError {
  constructor(message: string) {
    super(message);
    this.name = 'SpecWriteConflictError';
  }
}
