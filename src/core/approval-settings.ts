import * as os from 'os';
import * as path from 'path';
import { threadId } from 'worker_threads';
import { files } from '../io/index.js';
import type { FindingSeverity } from './reviews.js';

// ---------------------------------------------------------------------------
// Approval Settings Store (sdd_core)
//
// This machine's approval settings, ~/.wairon/approval.json: a machine default
// and one override per project root. It lives with the user, never in a
// repository, so a teammate's checkout keeps its own settings, and no MCP tool
// writes it: only the human's CLI and the local dev page do. Read through on
// every call, so a change holds for a running agent session at once.
//
// The folder is ~/.wairon unless WAIRON_CONFIG_DIR names another one (tests
// and sandboxes use it so they never touch the real home folder).
// ---------------------------------------------------------------------------

/** Who approves a design before an agent may lock it. */
export type ApprovalApprover = 'human' | 'agent';

/** The level an approval setting was taken from, narrowest first. */
export type ApprovalSettingsLevel = 'project' | 'family' | 'instance' | 'machine' | 'default';

/** The approval settings in force for one project on this machine, each with the level it came from. */
export interface ApprovalSettings {
  /** Who approves before an agent may lock. */
  approver: ApprovalApprover;
  /** The level `approver` was taken from. */
  approverFrom: ApprovalSettingsLevel;
  /** Whether an approving agent review of the design as it stands is required before the lock. */
  agentReview: boolean;
  /** The level `agentReview` was taken from. */
  agentReviewFrom: ApprovalSettingsLevel;
  /** The root of the project whose override supplied `approver` (project or family level, local only). */
  approverRoot?: string;
  /** The root of the project whose override supplied `agentReview` (project or family level, local only). */
  agentReviewRoot?: string;
  /** The lowest severity whose open findings in the agent review block approval (warning, error or critical); error by default. */
  reviewGate: FindingSeverity;
  /** The level `reviewGate` was taken from. */
  reviewGateFrom: ApprovalSettingsLevel;
  /** The root of the project whose override supplied `reviewGate` (project or family level, local only). */
  reviewGateRoot?: string;
  /**
   * The review round cap: once a review series holds this many rounds without approving it stops
   * converging, and the agent brings the ledger to the human (a stop signal, never a refusal). At least 1; 5 by default.
   */
  reviewRounds: number;
  /** The level `reviewRounds` was taken from. */
  reviewRoundsFrom: ApprovalSettingsLevel;
  /** The root of the project whose override supplied `reviewRounds` (project or family level, local only). */
  reviewRoundsRoot?: string;
  /**
   * Whether sdd_await_review shows a desktop notification when only the human's approval is missing; on by
   * default. Local only: a hosted instance's settings carry none, and a hosted server never shows one.
   */
  notify?: boolean;
  /** The level `notify` was taken from. */
  notifyFrom?: ApprovalSettingsLevel;
  /** The root of the project whose override supplied `notify` (project or family level, local only). */
  notifyRoot?: string;
}

/** The approval settings one level states: a field left out takes the next wider level's value. */
export interface ApprovalSettingsOverride {
  approver?: ApprovalApprover;
  agentReview?: boolean;
  /** The lowest severity whose open findings block approval: warning, error or critical (note is refused). */
  reviewGate?: FindingSeverity;
  /** The review round cap, at least 1 (a value below 1 is refused). */
  reviewRounds?: number;
  /** Whether sdd_await_review shows a desktop notification (local levels only; a hosted server refuses it). */
  notify?: boolean;
}

/** This machine's approval settings file. */
export interface ApprovalSettingsFile {
  /** The machine default, for every project this machine has no override for. */
  machine?: ApprovalSettingsOverride;
  /** The absolute project root (normalized, POSIX separators) to its override. */
  projects: Record<string, ApprovalSettingsOverride>;
}

/** The folder holding the settings file: WAIRON_CONFIG_DIR, else ~/.wairon. */
function settingsDir(): string {
  const override = process.env.WAIRON_CONFIG_DIR;
  return override && override.trim() !== '' ? override : path.join(os.homedir(), '.wairon');
}

function settingsFile(): string {
  return path.join(settingsDir(), 'approval.json');
}

/** One stored override read leniently: a field that is not valid reads as unset. */
function readOverride(value: unknown): ApprovalSettingsOverride {
  const out: ApprovalSettingsOverride = {};
  if (value && typeof value === 'object') {
    const v = value as Record<string, unknown>;
    if (v.approver === 'human' || v.approver === 'agent') out.approver = v.approver;
    if (typeof v.agentReview === 'boolean') out.agentReview = v.agentReview;
    // A gate of note is never written (configure refuses it), so a stored one reads as unset like any invalid value.
    if (v.reviewGate === 'warning' || v.reviewGate === 'error' || v.reviewGate === 'critical') out.reviewGate = v.reviewGate;
    if (typeof v.notify === 'boolean') out.notify = v.notify;
    // A cap below 1 is never written (configure refuses it), so a stored one reads as unset like any invalid value.
    if (typeof v.reviewRounds === 'number' && Number.isInteger(v.reviewRounds) && v.reviewRounds >= 1) out.reviewRounds = v.reviewRounds;
  }
  return out;
}

/** A parsed settings body read leniently into the file shape. */
function readFile(body: { machine?: unknown; projects?: unknown }): ApprovalSettingsFile {
  const out: ApprovalSettingsFile = { projects: {} };
  if (body.machine !== undefined) out.machine = readOverride(body.machine);
  const projects = body.projects;
  if (projects && typeof projects === 'object' && !Array.isArray(projects)) {
    for (const [root, override] of Object.entries(projects as Record<string, unknown>)) {
      out.projects[root] = readOverride(override);
    }
  }
  return out;
}

export class ApprovalSettingsStore {
  /** The settings file as stored; an absent or unreadable file reads as no machine default and no project overrides. Never throws. */
  load(): ApprovalSettingsFile {
    const empty: ApprovalSettingsFile = { projects: {} };
    try {
      const file = settingsFile();
      if (!files.exists(file)) return empty;
      const raw = JSON.parse(files.readText(file)) as unknown;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return empty;
      return readFile(raw as { machine?: unknown; projects?: unknown });
    } catch {
      return empty;
    }
  }

  /**
   * Replace the settings file, creating the folder when absent: one write under
   * the file's write lock, through a temp file renamed over the old one, so a
   * concurrent read never sees half a file.
   */
  save(file: ApprovalSettingsFile): void {
    const target = settingsFile();
    files.ensureDir(path.dirname(target));
    const temp = `${target}.${process.pid}.${threadId}.${Date.now()}.tmp`;
    files.writeText(temp, JSON.stringify(file, null, 2) + '\n');
    files.rename(temp, target);
  }
}
