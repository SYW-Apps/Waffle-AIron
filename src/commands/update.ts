import { files } from '../io/index.js';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import { http, processes } from '../io/index.js';
import { logger } from '../utils/logger.js';
import { WAIRON_VERSION, GITHUB_REPO } from '../config/defaults.js';
import {
  getChannel,
  setChannel,
  isUpdateChannel,
  UPDATE_CHANNELS,
  UpdateChannel,
} from '../config/userconfig.js';
import { isNewerVersion } from '../utils/version.js';
import { downloadFile } from '../utils/download.js';

// ---------------------------------------------------------------------------
// update command
//
// Checks GitHub Releases for a newer version and optionally installs it.
//
// Channel support — each channel sees its own tier and every narrower one:
//   stable  — only stable releases (vX.Y.Z, no pre-release suffix)
//   beta    — stable + -beta.N
//   preview — stable + -beta.N + -preview.N
//   dev     — everything, including the -dev.N build cut from every dev merge
//
// Usage:
//   wairon update                   — check and install if newer (uses saved channel)
//   wairon update --check           — check only, exit 0=up-to-date 1=update-available
//   wairon update --channel beta    — switch to beta channel and update
//   wairon update --channel stable  — switch back to stable channel
// ---------------------------------------------------------------------------

export interface UpdateOptions {
  check?: boolean;
  /** Raw `--channel` value — validated here, since commander accepts any string. */
  channel?: string;
}

interface GithubRelease {
  tag_name: string;
  name: string;
  body: string;
  html_url: string;
  prerelease: boolean;
  assets: GithubAsset[];
}

interface GithubAsset {
  name: string;
  browser_download_url: string;
  size: number;
}

export async function runUpdate(options: UpdateOptions = {}): Promise<void> {
  // Persist channel change if requested
  let requested: UpdateChannel | undefined;
  if (options.channel) {
    if (!isUpdateChannel(options.channel)) {
      logger.error(
        `Unknown update channel "${options.channel}". Valid channels: ${UPDATE_CHANNELS.join(', ')}`,
      );
      process.exit(1);
      return;
    }
    requested = options.channel;
    setChannel(requested);
    logger.success(`Update channel set to: ${requested}`);
  }

  const channel = requested ?? getChannel();
  logger.info(`Current version: ${WAIRON_VERSION}  (channel: ${channel})`);
  logger.info('Checking for updates...');

  let releases: GithubRelease[];
  try {
    releases = await fetchReleases(GITHUB_REPO);
  } catch (err) {
    logger.error(`Failed to check for updates: ${(err as Error).message}`);
    logger.info('Check your internet connection or visit the releases page manually.');
    process.exit(1);
  }

  const currentVersion = WAIRON_VERSION.replace(/^v/, '');

  // Filter releases by channel
  const eligible = releases.filter((r) => isEligibleForChannel(r.tag_name, channel, r.prerelease));
  const release = eligible[0]; // releases are sorted newest-first by GitHub

  reportOffChannelBuild(channel, currentVersion, release?.tag_name);

  if (!release || !isNewer(currentVersion, release.tag_name.replace(/^v/, ''))) {
    logger.success(`Already up to date (${WAIRON_VERSION}, channel: ${channel})`);
    reportWiderChannel(releases, channel, currentVersion);
    return;
  }

  const latestVersion = release.tag_name.replace(/^v/, '');
  const label = releaseChannelLabel(release.tag_name);
  const channelLabel = label === 'stable' ? '' : ` [${label}]`;
  logger.info(`New version available: ${release.tag_name}${channelLabel}  (current: ${WAIRON_VERSION})`);

  if (release.body) {
    logger.blank();
    logger.info('Release notes:');
    const lines = release.body.split('\n').slice(0, 10);
    for (const line of lines) {
      console.log(`  ${line}`);
    }
    if (release.body.split('\n').length > 10) {
      console.log(`  ... (see full notes at ${release.html_url})`);
    }
    logger.blank();
  }

  if (options.check) {
    // Check-only: exit 1 to signal "update available"
    process.exit(1);
  }

  // Detect platform + arch to select the right asset
  const assetName = getPlatformAssetName(latestVersion);
  if (!assetName) {
    logger.warn('Automatic update is not supported for your platform.');
    logger.info(`Download manually from: ${release.html_url}`);
    process.exit(1);
  }

  const asset = release.assets.find((a) => a.name === assetName);
  if (!asset) {
    logger.warn(`Asset "${assetName}" not found in release.`);
    logger.info(`Available assets: ${release.assets.map((a) => a.name).join(', ')}`);
    logger.info(`Download manually from: ${release.html_url}`);
    process.exit(1);
  }

  const tmpDir = os.tmpdir();
  const tmpFile = path.join(tmpDir, assetName);

  logger.info(`Downloading ${assetName}...`);
  try {
    await downloadFile(asset.browser_download_url, tmpFile);
  } catch (err) {
    logger.error(`Download failed: ${(err as Error).message}`);
    process.exit(1);
  }

  const selfPath = getSelfPath();
  if (!selfPath) {
    logger.warn('Cannot self-update: wairon was installed via npm.');
    // npm's own channel is the dist-tag, which mirrors these channels 1:1
    // (stable publishes to `latest`, the rest to a tag of the same name).
    const distTag = channel === 'stable' ? 'latest' : channel;
    logger.info(`Run \`npm install -g @wairon/cli@${distTag}\` to update.`);
    process.exit(1);
  }

  // Verify checksum before touching the installed binary
  const checksumAssetName = assetName + '.sha256';
  const checksumAsset = release.assets.find((a) => a.name === checksumAssetName);
  if (checksumAsset) {
    const tmpChecksum = path.join(tmpDir, checksumAssetName);
    logger.info(`Verifying checksum...`);
    try {
      await downloadFile(checksumAsset.browser_download_url, tmpChecksum);
      verifyChecksum(tmpFile, tmpChecksum, assetName);
      files.removeFile(tmpChecksum);
    } catch (err) {
      logger.error(`Checksum verification failed: ${(err as Error).message}`);
      try { files.removeFile(tmpFile); } catch { /* ignore */ }
      process.exit(1);
    }
  } else {
    logger.verbose(`No checksum file found for ${assetName} — skipping verification.`);
  }

  logger.info(`Installing to ${selfPath}...`);
  try {
    installBinary(tmpFile, selfPath);
  } catch (err) {
    logger.error(`Install failed: ${(err as Error).message}`);
    logger.info(`Downloaded binary is at: ${tmpFile}`);
    process.exit(1);
  }

  logger.blank();
  logger.success(`Updated to ${release.tag_name}`);
}

// ---------------------------------------------------------------------------
// Channel filtering
// ---------------------------------------------------------------------------

/**
 * Channel breadth, narrowest first. A channel is eligible for every release
 * whose tier is at or below its own rank, so `dev` sees everything and
 * `stable` sees only untagged releases.
 */
const CHANNEL_RANK: Record<UpdateChannel, number> = {
  stable: 0,
  beta: 1,
  preview: 2,
  dev: 3,
};

/**
 * Classify a release into a channel tier.
 *
 * Closed by default: anything carrying a pre-release suffix is a pre-release,
 * and a suffix this build does not recognize ranks at the widest tier rather
 * than falling through to `stable`. That fall-through is exactly what let
 * `-dev.N` builds reach stable installs — `-dev` was simply not in the list of
 * known pre-release labels, so it read as a stable release.
 */
export function releaseTier(tag: string, githubPrerelease = false): number {
  const version = tag.replace(/^v/, '');
  const dash = version.indexOf('-');

  if (dash === -1) {
    // No suffix. Cross-check GitHub's own flag: a release the publisher marked
    // pre-release is never a stable-channel candidate, whatever the tag says.
    return githubPrerelease ? CHANNEL_RANK.dev : CHANNEL_RANK.stable;
  }

  const label = version.slice(dash + 1).replace(/\.\d+$/, '');
  const rank = CHANNEL_RANK[label as UpdateChannel];
  return rank === undefined || rank === CHANNEL_RANK.stable ? CHANNEL_RANK.dev : rank;
}

/**
 * Say so when the running build is wider than the configured channel — e.g. a
 * `stable` install running a `-dev.N` build, which is what the old filter
 * produced. Such a build is not "newer" than the stable line it forked from, so
 * the version check alone reports "up to date" and the mismatch stays invisible
 * until the next stable release catches up.
 */
function reportOffChannelBuild(
  channel: UpdateChannel,
  currentVersion: string,
  newestOnChannel: string | undefined,
): void {
  const tier = releaseTier(currentVersion);
  if (tier <= (CHANNEL_RANK[channel] ?? CHANNEL_RANK.stable)) return;

  const label = releaseChannelLabel(currentVersion);
  logger.warn(
    `This is a ${label} build (${WAIRON_VERSION}) but the update channel is ${channel}.`,
  );
  const target = newestOnChannel ? ` The newest ${channel} release is ${newestOnChannel}.` : '';
  const track = isUpdateChannel(label)
    ? `Track this build with \`wairon update --channel ${label}\`, or reinstall`
    : 'Reinstall';
  logger.info(`It will not update until ${channel} passes it.${target} ${track} to return to ${channel}.`);
  logger.blank();
}

/**
 * When an up-to-date narrower channel is sitting behind a newer pre-release,
 * say so once. Without this the only signal is silence, which reads as "there
 * is nothing newer" rather than "there is nothing newer *on your channel*".
 */
function reportWiderChannel(
  releases: GithubRelease[],
  channel: UpdateChannel,
  currentVersion: string,
): void {
  const wider = releases.find(
    (r) =>
      !isEligibleForChannel(r.tag_name, channel, r.prerelease) &&
      isNewer(currentVersion, r.tag_name.replace(/^v/, '')),
  );
  if (!wider) return;

  const label = releaseChannelLabel(wider.tag_name);
  const hint = isUpdateChannel(label)
    ? ` — install it with \`wairon update --channel ${label}\`.`
    : '.';
  logger.info(`A newer pre-release exists: ${wider.tag_name} [${label}]${hint}`);
}

/** Determine whether a release is eligible for the given channel. */
export function isEligibleForChannel(
  tag: string,
  channel: UpdateChannel,
  githubPrerelease = false,
): boolean {
  return releaseTier(tag, githubPrerelease) <= (CHANNEL_RANK[channel] ?? CHANNEL_RANK.stable);
}

/** The channel label to show for a release — the raw suffix when unrecognized. */
export function releaseChannelLabel(tag: string): string {
  const version = tag.replace(/^v/, '');
  const dash = version.indexOf('-');
  if (dash === -1) return 'stable';
  return version.slice(dash + 1).replace(/\.\d+$/, '') || 'stable';
}

// ---------------------------------------------------------------------------
// GitHub API
// ---------------------------------------------------------------------------

async function fetchReleases(repo: string): Promise<GithubRelease[]> {
  // 100 (the GitHub maximum) rather than a page that a run of pre-releases
  // can fill: `dev` cuts a build per merge, so a page of 20 can hold nothing
  // but -dev.N and leave a stable install seeing no eligible release at all.
  const url = `https://api.github.com/repos/${repo}/releases?per_page=100`;
  const headers = {
    'User-Agent': `wairon/${WAIRON_VERSION}`,
    'Accept': 'application/vnd.github+json',
  };

  const { status, body } = await http.getText(url, headers);
  if (status !== 200) {
    throw new Error(`GitHub API returned ${status}: ${body.slice(0, 200)}`);
  }
  try {
    return JSON.parse(body) as GithubRelease[];
  } catch {
    throw new Error('Failed to parse GitHub API response');
  }
}

// ---------------------------------------------------------------------------
// Download — lifted to utils/download.ts so the pack store fetches a .wpack
// with the same redirect-following implementation this uses for a release.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Checksum verification
// ---------------------------------------------------------------------------

/**
 * Verify the SHA-256 checksum of a downloaded file.
 *
 * The .sha256 file format produced by sha256sum / Get-FileHash is:
 *   <hex-hash>  <filename>
 */
function verifyChecksum(filePath: string, checksumFile: string, expectedFilename: string): void {
  const checksumContent = files.readText(checksumFile).trim();
  // Handle both "hash  filename" and bare "hash" formats
  const expectedHash = checksumContent.split(/\s+/)[0].toLowerCase();

  const fileBuffer = files.readBytes(filePath);
  const actualHash = crypto.createHash('sha256').update(fileBuffer).digest('hex').toLowerCase();

  if (actualHash !== expectedHash) {
    throw new Error(
      `SHA-256 mismatch for ${expectedFilename}\n  expected: ${expectedHash}\n  actual:   ${actualHash}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Platform detection
// ---------------------------------------------------------------------------

function getPlatformAssetName(version: string): string | null {
  const platform = process.platform;
  const arch = process.arch;

  const archMap: Record<string, string> = { x64: 'x64', arm64: 'arm64' };
  const mappedArch = archMap[arch];
  if (!mappedArch) return null;

  if (platform === 'win32') return `wairon-${version}-windows-${mappedArch}.zip`;
  if (platform === 'darwin') return `wairon-${version}-macos-${mappedArch}.tar.gz`;
  if (platform === 'linux')  return `wairon-${version}-linux-${mappedArch}.tar.gz`;

  return null;
}

// ---------------------------------------------------------------------------
// Binary replacement
// ---------------------------------------------------------------------------

function getSelfPath(): string | null {
  if (isPkgBinary()) return process.execPath;
  return null;
}

function isPkgBinary(): boolean {
  return !!(process as NodeJS.Process & { pkg?: unknown }).pkg;
}

/** The extracted binary at the extract root or one folder down, or undefined. */
export function findExtractedBinary(dir: string, name: string): string | undefined {
  const atRoot = path.join(dir, name);
  if (files.exists(atRoot)) return atRoot;
  if (!files.exists(dir)) return undefined;
  for (const entry of files.listEntries(dir)) {
    if (!entry.isDirectory()) continue;
    const nested = path.join(dir, entry.name, name);
    if (files.exists(nested)) return nested;
  }
  return undefined;
}

/** What a failed extractor left to say: its stderr, else its message, trimmed. */
function extractorFailure(err: unknown): string {
  const e = err as { stderr?: unknown; message?: string; status?: number | null };
  const stderr = e?.stderr ? String(e.stderr).trim() : '';
  const text = stderr || String(e?.message ?? err).trim();
  return e?.status != null ? `exit ${e.status}: ${text}` : text;
}

/** The programs that unpack an archive: a tar, and the PowerShell a zip falls back to. */
export interface ExtractTools {
  tar: string;
  powershell: string;
}

/**
 * The extractors to run on this platform. On Windows the system's own programs
 * by absolute path: a GNU tar earlier on PATH (Git's) reads `C:` as a remote
 * host, and a PowerShell found on PATH may be another edition. A program the
 * system folder does not hold falls back to its bare name.
 */
export function extractTools(
  platform: NodeJS.Platform = process.platform,
  systemRoot: string | undefined = process.env.SystemRoot ?? process.env.windir,
  exists: (p: string) => boolean = (p) => files.exists(p),
): ExtractTools {
  if (platform !== 'win32' || !systemRoot) return { tar: 'tar', powershell: 'powershell' };
  const tar = path.win32.join(systemRoot, 'System32', 'tar.exe');
  const powershell = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return { tar: exists(tar) ? tar : 'tar', powershell: exists(powershell) ? powershell : 'powershell' };
}

/** A PowerShell single-quoted string literal. */
function psQuote(text: string): string {
  return `'${text.replace(/'/g, "''")}'`;
}

/**
 * The PowerShell that unpacks a zip. It calls .NET's ZipFile directly rather
 * than the Archive module, which another PowerShell edition's module path can
 * shadow, and it stops on the first error so a failure exits non-zero.
 */
export function zipExtractScript(archive: string, extractDir: string): string {
  return (
    "$ErrorActionPreference = 'Stop'; " +
    'Add-Type -AssemblyName System.IO.Compression.FileSystem; ' +
    `[System.IO.Compression.ZipFile]::ExtractToDirectory(${psQuote(archive)}, ${psQuote(extractDir)})`
  );
}

/**
 * Unpack the downloaded archive and find the binary. tar first (Windows 10+
 * ships a bsdtar that reads zip), then PowerShell for a zip. No shell is
 * involved. An extractor that exits cleanly without leaving the binary counts
 * as failed, and what it printed is kept. When no extractor yields the binary
 * the error names each one tried and the archive, so the person can unpack it
 * by hand.
 */
export function extractArchive(
  archive: string,
  extractDir: string,
  binaryName: string,
  isZip: boolean,
  runner: (command: string, args: string[]) => unknown,
  tools: ExtractTools = extractTools(),
): string {
  const attempts: { label: string; command: string; args: string[] }[] = [
    { label: 'tar', command: tools.tar, args: [isZip ? '-xf' : '-xzf', archive, '-C', extractDir] },
  ];
  if (isZip) {
    attempts.push({
      label: 'powershell',
      command: tools.powershell,
      args: ['-NoProfile', '-NonInteractive', '-Command', zipExtractScript(archive, extractDir)],
    });
  }
  const tried: string[] = [];
  for (const [index, attempt] of attempts.entries()) {
    if (index > 0 && files.exists(extractDir)) {
      // A failed extractor may have left part of the archive; the next starts clean.
      files.removeExisting(extractDir, { recursive: true });
      files.ensureDir(extractDir);
    }
    try {
      const output = runner(attempt.command, attempt.args);
      const said = typeof output === 'string' || Buffer.isBuffer(output) ? String(output).trim() : '';
      tried.push(`${attempt.label}: ran, but ${binaryName} was not in the output${said ? `: ${said}` : ''}`);
    } catch (err) {
      tried.push(`${attempt.label}: ${extractorFailure(err)}`);
    }
    const found = findExtractedBinary(extractDir, binaryName);
    if (found) return found;
  }
  throw new Error(
    `Could not extract ${binaryName} from the downloaded archive ${archive}.\n` +
    tried.map((t) => `  - ${t}`).join('\n') +
    `\n  Unpack the archive by hand and put ${binaryName} where the running wairon is.`,
  );
}

function installBinary(tmpFile: string, destPath: string): void {
  const platform = process.platform;
  const isZip = tmpFile.endsWith('.zip');
  const extractDir = path.join(os.tmpdir(), 'wairon-extract');

  if (files.exists(extractDir)) files.removeExisting(extractDir, { recursive: true });
  files.ensureDir(extractDir);

  const binaryName = platform === 'win32' ? 'wairon.exe' : 'wairon';
  const extractedBinary = extractArchive(tmpFile, extractDir, binaryName, isZip, (cmd, args) =>
    processes.run(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] }),
  );

  if (platform === 'win32') {
    try {
      swapRunningBinary(extractedBinary, destPath);
    } catch (err: any) {
      if (err.code === 'EPERM' || err.code === 'EBUSY') {
        throw new Error(
          `The update was not installed (${err.code}: ${err.message}); the wairon you run is unchanged.\n` +
          `  A file it needs is held, usually by a running wairon (background MCP servers or IDE agents).\n` +
          `  Close the running wairon processes (or run 'taskkill /F /IM wairon.exe' in PowerShell) and try again.`
        );
      }
      throw err;
    }
  } else {
    const tmpDest = destPath + '.new';
    files.copyFile(extractedBinary, tmpDest);
    files.chmod(tmpDest, 0o755);
    files.rename(tmpDest, destPath);
  }

  try { files.removeFile(tmpFile); } catch { /* ignore */ }
  try { files.removeExisting(extractDir, { recursive: true }); } catch { /* ignore */ }
}

/**
 * Swap a running Windows executable for a new one. A running exe cannot be
 * overwritten but CAN be renamed (executables are opened with
 * FILE_SHARE_DELETE), so the running one moves aside and the new one takes its
 * slot. The leftovers of earlier updates are swept first; one a process still
 * runs from (an MCP server started before the last update) cannot be removed
 * and holds its name, so this update moves aside under a fresh name instead of
 * failing on it.
 */
export function swapRunningBinary(newBinary: string, destPath: string): void {
  cleanStaleBinary(destPath);
  // The new build is staged beside the slot first: a copy that fails (a full
  // disk, a scanner holding the file) leaves the running one untouched, and
  // what follows is two renames on one volume.
  const staged = `${destPath}.new`;
  try {
    files.copyFile(newBinary, staged);
  } catch (err) {
    try { files.removeFileIfPresent(staged); } catch { /* nothing was written */ }
    throw err;
  }
  const aside = freeAsideName(destPath);
  try {
    files.rename(destPath, aside);
  } catch (err) {
    try { files.removeFileIfPresent(staged); } catch { /* swept by a later update */ }
    throw err;
  }
  try {
    files.rename(staged, destPath);
  } catch (err) {
    // The new build could not take the slot: the running one goes back, so the
    // install is never left with no executable at all, and the caller reports
    // the rename's own error.
    files.rename(aside, destPath);
    try { files.removeFileIfPresent(staged); } catch { /* swept by a later update */ }
    throw err;
  }
  // Gone once no process runs from it; until then the next start's sweep retries.
  try { files.removeFile(aside); } catch { /* removed by a later sweep */ }
}

/** A name beside the executable no leftover holds: `.old`, else `.old-<time>`, counted on past one taken in the same millisecond. */
function freeAsideName(destPath: string): string {
  if (!files.exists(`${destPath}.old`)) return `${destPath}.old`;
  const stamp = Date.now();
  for (let n = 0; ; n++) {
    const candidate = n === 0 ? `${destPath}.old-${stamp}` : `${destPath}.old-${stamp}-${n}`;
    if (!files.exists(candidate)) return candidate;
  }
}

/**
 * Remove the binaries earlier self-updates left beside an executable (its
 * `.old` and `.old-<time>` siblings), or beside the running packaged one when
 * none is named. A leftover a process still runs from is left for a later
 * sweep. Called at startup (cli/index.ts) and before each swap.
 */
export function cleanStaleBinary(executable?: string): void {
  const exe = executable ?? (isPkgBinary() ? process.execPath : null);
  if (!exe) return;
  const dir = path.dirname(exe);
  const base = path.basename(exe);
  let names: string[];
  try {
    names = files.list(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (name !== `${base}.old` && !name.startsWith(`${base}.old-`)) continue;
    try { files.removeFile(path.join(dir, name)); } catch { /* still running — a later sweep */ }
  }
}

// ---------------------------------------------------------------------------
// Version comparison — lifted to utils/version.ts so the pack store shares one
// comparator with the update check instead of a second copy that drifts.
// Aliased (not re-exported) so this module's own call site still binds locally.
// ---------------------------------------------------------------------------

export const isNewer = isNewerVersion;
