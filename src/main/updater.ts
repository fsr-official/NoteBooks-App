import { app } from "electron";

export interface DesktopUpdate {
  version: string;
  downloadUrl: string;
  notes?: string;
  mandatory?: boolean;
  publishedAt?: string;
}

/**
 * Phase 1 auto-update checker for NoteBooks-Electron.
 *
 * Polls `GET /api/v1/updates/latest` on the Backend and compares the published
 * version against the running app version. When an update is available it is
 * reported through IPC; the renderer decides whether to prompt or silently
 * download based on the opt-in `autoDownloadUpdates` setting.
 *
 * No download or install happens in Phase 1 — that is Phase 3. This module is
 * intentionally dependency-free (uses Node `fetch`, already available in the
 * Electron main process).
 */
export class AutoUpdater {
  private autoDownload = false;
  private readonly backendBase: string;

  constructor() {
    const base = process.env.NOTEBOOKS_BACKEND_API_BASE_URL;
    if (!base) {
      throw new Error("NOTEBOOKS_BACKEND_API_BASE_URL is not configured.");
    }
    this.backendBase = base.replace(/\/$/, "");
  }

  /**
   * Checks the Backend for a newer desktop version. Returns `null` when no
   * update is available, when the Backend is unreachable, or when the response
   * cannot be parsed.
   */
  async checkForUpdate(): Promise<DesktopUpdate | null> {
    const current = app.getVersion();
    let response: Response;
    try {
      response = await fetch(`${this.backendBase}/api/v1/updates/latest`, {
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      return null;
    }

    if (response.status === 204) return null;
    if (!response.ok) return null;

    let update: unknown;
    try {
      update = await response.json();
    } catch {
      return null;
    }
    if (
      !update
      || typeof update !== "object"
      || !("version" in update)
      || !("downloadUrl" in update)
    ) {
      return null;
    }
    const parsed = update as DesktopUpdate;

    // Only notify when the published version is strictly newer than running.
    if (this.compareVersions(parsed.version, current) <= 0) return null;
    return parsed;
  }

  getAutoDownload(): boolean {
    return this.autoDownload;
  }

  setAutoDownload(value: boolean): void {
    this.autoDownload = !!value;
  }

  private compareVersions(a: string, b: string): number {
    const partsA = a.split(".").map((part) => Number(part));
    const partsB = b.split(".").map((part) => Number(part));
    const length = Math.max(partsA.length, partsB.length);
    for (let i = 0; i < length; i++) {
      const x = partsA[i] ?? 0;
      const y = partsB[i] ?? 0;
      if (x < y) return -1;
      if (x > y) return 1;
    }
    return 0;
  }
}
