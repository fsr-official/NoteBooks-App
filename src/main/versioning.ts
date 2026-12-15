import { execFile } from "node:child_process";

import type { DesktopUpdate, DesktopVersion, GitTag } from "../shared/contracts.js";

interface VersionStore {
  downloadUpdate(
    update: DesktopUpdate,
    onProgress?: (bytesReceived: number, totalBytes?: number) => void,
  ): Promise<string>;
  installPendingUpdate(): Promise<boolean>;
}

/**
 * Phase M versioning for the NoteBooks desktop application.
 *
 * Tracks the running version plus every release the AutoUpdater detects
 * (startup poll or SSE push), and can restore a previous release by
 * downloading and installing it through the existing v2.7 Phase 3 update
 * flow (background download + install-on-restart). Local git tags of the
 * Electron source are also resolvable so the UI can show which commit each
 * tag points at.
 *
 * Nothing here touches the Backend: versions come from the update checker and
 * from local git tags only.
 */
export class VersionService {
  private readonly versions = new Map<string, DesktopVersion>();

  constructor(
    private readonly getCurrentVersion: () => string,
    private readonly repoRoot: string,
    private readonly store: VersionStore | null,
  ) {
    // The running version is always part of the history.
    this.record({ version: this.getCurrentVersion(), isCurrent: true });
  }

  /** Records a release detected by the AutoUpdater (poll or SSE push). */
  recordVersion(update: DesktopUpdate): void {
    this.record({
      version: update.version,
      tag: undefined,
      commit: undefined,
      date: update.publishedAt,
      notes: update.notes,
      downloadUrl: update.downloadUrl,
      isCurrent: update.version === this.getCurrentVersion(),
    });
  }

  /** All known versions, newest first; the running version is flagged. */
  listVersions(): DesktopVersion[] {
    return [...this.versions.values()].sort((left, right) =>
      compareVersions(right.version, left.version),
    );
  }

  /** Returns a single version's details, or `null` when it is unknown. */
  getVersion(version: string): DesktopVersion | null {
    return this.versions.get(version) ?? null;
  }

  /**
   * Restores a previous version: downloads its release artifact and installs
   * it on restart through the existing update flow. Throws when the version
   * is unknown, already current, or has no download URL, and when updates are
   * not configured at all.
   */
  async restoreVersion(
    version: string,
    onProgress?: (bytesReceived: number, totalBytes?: number) => void,
  ): Promise<boolean> {
    const target = this.versions.get(version);
    if (!target) throw new Error(`Unknown version: ${version}.`);
    if (target.isCurrent) throw new Error(`${version} is already the current version.`);
    if (!this.store) {
      throw new Error("Auto-updater is not configured; cannot restore a version.");
    }
    if (!target.downloadUrl) {
      throw new Error(`No download URL recorded for version ${version}.`);
    }
    await this.store.downloadUpdate(
      { version: target.version, downloadUrl: target.downloadUrl, notes: target.notes },
      onProgress,
    );
    return this.store.installPendingUpdate();
  }

  /** Local git tags of the Electron source, each resolved to commit + date. */
  async listGitTags(): Promise<GitTag[]> {
    let stdout: string;
    try {
      stdout = await new Promise<string>((resolve, reject) => {
        execFile(
          "git",
          [
            "for-each-ref",
            "refs/tags",
            "--format=%(refname:short)%00%(objectname)%00%(committerdate:iso-strict)",
          ],
          { cwd: this.repoRoot, encoding: "utf8" },
          (error, stdoutResult) => {
            if (error) reject(error);
            else resolve(stdoutResult ?? "");
          },
        );
      });
    } catch {
      // No git repository, no git binary, or no tags: the tag list is empty.
      return [];
    }
    const tags: GitTag[] = [];
    for (const line of stdout.split("\n").filter((line) => line.length > 0)) {
      const [tag, commit, date] = line.split("\0");
      if (tag && commit) tags.push({ tag, commit, date: date ?? "" });
    }
    return tags;
  }

  private record(version: DesktopVersion): void {
    this.versions.set(version.version, version);
  }
}

function compareVersions(a: string, b: string): number {
  const partsA = a.split(".").map((part) => Number(part));
  const partsB = b.split(".").map((part) => Number(part));
  const length = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < length; i += 1) {
    const x = partsA[i] ?? 0;
    const y = partsB[i] ?? 0;
    if (x < y) return -1;
    if (x > y) return 1;
  }
  return 0;
}
