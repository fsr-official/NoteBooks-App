import { app } from "electron";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, rm, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { BrowserWindow } from "electron";
import type { DesktopUpdate, PendingUpdate } from "../shared/contracts.js";
import { getBackendApiBaseUrl } from "./backend-config.js";

/**
 * Phase 1 + 2 + 3 auto-update checker for NoteBooks-Electron.
 *
 * Phase 1: polls `GET /api/v1/updates/latest` on startup and compares the
 * published version against the running app version.
 * Phase 2: opens a server-sent events stream to `GET /api/v1/updates/stream`
 * so the Backend can push a new release immediately when GitHub publishes it,
 * with automatic reconnect on disconnect.
 * Phase 3: downloads a detected release to disk in the background and installs
 * it on restart (replace the running executable + relaunch), honouring the
 * opt-in `autoDownloadUpdates` setting.
 *
 * This module is intentionally dependency-free (uses Node `fetch`, already
 * available in the Electron main process). It is unsigned MVP code: installing
 * over a running executable is best-effort on macOS and unsupported on Windows
 * without code-signing certificates, so smooth Windows/macOS UX is deferred
 * until a signed installer updater (e.g. NSIS/Squirrel) is adopted.
 */
export class AutoUpdater {
  private autoDownload = false;
  private readonly backendBase: string;
  private onUpdate: ((update: DesktopUpdate) => void) | null = null;
  private updateWindow: BrowserWindow | null = null;

  // SSE connection state.
  private sseController: AbortController | null = null;
  private sseReconnectTimeout: NodeJS.Timeout | null = null;
  private sseReconnectDelay = 1_000;
  private sseConnected = false;

  // Staged-update paths.
  private readonly updateDir: string;
  private readonly stagedPath: string;
  private readonly pendingMetadataPath: string;

  constructor() {
    // Falls back to the production Backend URL baked into the app;
    // NOTEBOOKS_BACKEND_API_BASE_URL overrides it when set.
    const base = getBackendApiBaseUrl();
    this.backendBase = base.replace(/\/$/, "");

    const userData = app.getPath("userData");
    this.updateDir = join(userData, "updates");
    this.stagedPath = join(this.updateDir, "pending");
    this.pendingMetadataPath = join(this.updateDir, "pending.json");
  }

  /**
   * Registers a callback fired whenever an update is detected, whether by
   * the Phase 1 startup poll or the Phase 2 SSE push.
   */
  setUpdateListener(listener: (update: DesktopUpdate) => void): void {
    this.onUpdate = listener;
  }

  /** Associates a renderer window so download progress/completion can be pushed. */
  setWindow(window: BrowserWindow | null): void {
    this.updateWindow = window;
  }

  /**
   * Sends an event to the renderer window when one is available.
   */
  private send(channel: string, payload: unknown): void {
    const window = this.updateWindow;
    if (window && !window.isDestroyed()) {
      void window.webContents.send(channel, payload);
    }
  }

  /**
   * Checks the Backend for a newer desktop version. Returns `null` when no
   * update is available, when the Backend is unreachable, or when the
   * response cannot be parsed.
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

    if (this.compareVersions(parsed.version, current) <= 0) return null;
    return parsed;
  }

  /**
   * Returns whether a staged update is waiting to be installed.
   */
  async hasPendingUpdate(): Promise<boolean> {
    try {
      return Boolean(await this.getPendingUpdate());
    } catch {
      return false;
    }
  }

  /**
   * Returns the staged pending update, or `null` if none is staged or the
   * staged file is missing/corrupt (in which case any stale state is cleared).
   */
  async getPendingUpdate(): Promise<PendingUpdate | null> {
    let metadata: unknown;
    try {
      metadata = JSON.parse(await readFile(this.pendingMetadataPath, "utf8"));
    } catch {
      return null;
    }
    if (
      !metadata
      || typeof metadata !== "object"
      || !("version" in metadata)
      || !("path" in metadata)
      || !("size" in metadata)
    ) {
      return null;
    }
    const pending = metadata as PendingUpdate;

    // Verify the staged file is present and matches the recorded size.
    try {
      const fileStat = await stat(pending.path);
      if (!fileStat.isFile() || fileStat.size !== pending.size) {
        await this.clearPending();
        return null;
      }
    } catch {
      await this.clearPending();
      return null;
    }
    return pending;
  }

  /**
   * Clears any staged update metadata and file.
   */
  async clearPending(): Promise<void> {
    await rm(this.updateDir, { recursive: true, force: true });
  }

  /**
   * Downloads an update to disk in the background, reporting progress via
   * `onProgress` and the renderer window. Resolves with the staged file path.
   * Rejects on network failure, non-2xx response, or write error.
   */
  async downloadUpdate(
    update: DesktopUpdate,
    onProgress?: (bytesReceived: number, totalBytes?: number) => void,
  ): Promise<string> {
    await mkdir(this.updateDir, { recursive: true });

    const stream = createWriteStream(this.stagedPath);
    let response: Response;
    try {
      response = await fetch(update.downloadUrl, {
        redirect: "error",
        signal: AbortSignal.timeout(300_000), // 5 minute download ceiling
      });
    } catch {
      stream.destroy();
      throw new Error(`Unable to reach update server for ${update.version}.`);
    }

    if (!response.ok || !response.body) {
      stream.destroy();
      response.body?.cancel?.();
      throw new Error(`Update download failed: HTTP ${response.status}.`);
    }

    const totalBytes =
      response.headers.get("content-length") != null
        ? Number(response.headers.get("content-length"))
        : undefined;
    let bytesReceived = 0;
    const reader = response.body.getReader();

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          await this.writeChunk(stream, value);
          bytesReceived += value.byteLength;
          onProgress?.(bytesReceived, totalBytes);
          this.send("updates:download:progress", {
            bytesReceived,
            totalBytes,
          });
        }
      }
    } finally {
      reader.releaseLock();
      await new Promise<void>((resolve, reject) => {
        stream.on("finish", resolve);
        stream.on("error", reject);
        stream.end();
      });
    }

    const pending: PendingUpdate = {
      ...update,
      path: this.stagedPath,
      size: bytesReceived,
      downloadedAt: new Date().toISOString(),
    };
    await writeFile(this.pendingMetadataPath, JSON.stringify(pending));

    this.send("updates:download-complete", pending);
    return this.stagedPath;
  }

  /**
   * Writes a chunk to a writable stream, respecting backpressure.
   */
  private writeChunk(stream: NodeJS.WritableStream, chunk: Uint8Array): Promise<void> {
    return new Promise((resolve, reject) => {
      const onError = (err: unknown) => {
        reject(err);
      };
      stream.once("error", onError);
      if (stream.write(chunk)) {
        stream.off("error", onError);
        resolve();
      } else {
        stream.once("drain", () => {
          stream.off("error", onError);
          resolve();
        });
      }
    });
  }

  /**
   * Installs a staged update by replacing the running executable and relaunching.
   * Returns `true` when the restart has been triggered (the process will exit),
   * `false` when there is nothing pending. Throws if the replacement cannot be
   * completed safely (the previous executable is restored on rollback).
   *
   * Supported on posix (Linux/macOS) where an executing file can be replaced.
   * Windows is not supported in this unsigned MVP — a running executable cannot
   * be replaced in place, so a code-signed installer updater is required there.
   */
  async installPendingUpdate(): Promise<boolean> {
    const pending = await this.getPendingUpdate();
    if (!pending) return false;

    if (process.platform === "win32") {
      throw new Error(
        "In-place update install is not supported on Windows in this unsigned build; " +
          "a code-signed installer updater is required.",
      );
    }

    const execPath = process.execPath;
    const backupPath = `${execPath}.old`;

    try {
      await rename(execPath, backupPath);
      await rename(this.stagedPath, execPath);
      await rm(backupPath, { force: true });
      await this.clearPending();
    } catch (error) {
      // Roll back: restore the previous executable if the swap failed.
      try {
        await rename(backupPath, execPath);
      } catch {
        // Best-effort rollback; the executable may be in an inconsistent state.
      }
      throw error;
    }

    // Relaunch with the newly installed executable and quit this process.
    app.relaunch();
    app.exit(0);
    return true;
  }

  /**
   * Opens the SSE update stream and keeps it alive with automatic reconnect.
   * Safe to call multiple times; only one stream is open at a time.
   */
  connectSse(): void {
    this.disconnectSse();
    this.sseConnected = false;
    this.sseReconnectDelay = 1_000;
    this.sseLoop();
  }

  /** Closes the SSE stream and cancels any pending reconnect. */
  disconnectSse(): void {
    if (this.sseReconnectTimeout) {
      clearTimeout(this.sseReconnectTimeout);
      this.sseReconnectTimeout = null;
    }
    if (this.sseController) {
      this.sseController.abort();
      this.sseController = null;
    }
    this.sseConnected = false;
  }

  getAutoDownload(): boolean {
    return this.autoDownload;
  }

  setAutoDownload(value: boolean): void {
    this.autoDownload = !!value;
  }

  /** Whether the SSE stream is currently connected. */
  isSseConnected(): boolean {
    return this.sseConnected;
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

  notifyUpdate(update: DesktopUpdate): void {
    this.send("updates:available", update);
    if (this.onUpdate) {
      try {
        this.onUpdate(update);
      } catch {
        // Listener errors must not break the updater loop.
      }
    }
    // Opt-in background download: fetch the release now so it is ready to install.
    if (this.autoDownload) {
      void this.downloadUpdate(update, (bytesReceived, totalBytes) => {
        this.send("updates:download:progress", {
          bytesReceived,
          totalBytes,
        });
      }).then((pending) => {
        this.send("updates:download-complete", pending);
      });
    }
  }

  private handleSseUpdate(update: DesktopUpdate): void {
    const current = app.getVersion();
    if (this.compareVersions(update.version, current) <= 0) return;
    this.notifyUpdate(update);
  }

  /** Main SSE loop: connects, reads events, reconnects on drop. */
  private async sseLoop(): Promise<void> {
    while (true) {
      this.sseController = new AbortController();
      let response: Response;
      try {
        response = await fetch(`${this.backendBase}/api/v1/updates/stream`, {
          redirect: "error",
          signal: this.sseController.signal,
        });
      } catch {
        // Connection failed: schedule reconnect.
        this.scheduleReconnect();
        return;
      }

      if (!response.ok || !response.body) {
        response.body?.cancel?.();
        this.scheduleReconnect();
        return;
      }

      this.sseConnected = true;
      this.sseReconnectDelay = 1_000; // reset backoff on successful connect

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          let eventIndex: number;
          while ((eventIndex = buffer.indexOf("\n\n")) !== -1) {
            const block = buffer.slice(0, eventIndex);
            buffer = buffer.slice(eventIndex + 2);

            const dataLine = block
              .split("\n")
              .find((line) => line.startsWith("data: "));
            if (!dataLine) continue;
            const data = dataLine.slice("data: ".length);
            try {
              const parsed = JSON.parse(data) as unknown;
              if (
                parsed
                && typeof parsed === "object"
                && "version" in parsed
                && typeof (parsed as Record<string, unknown>).version === "string"
                && "downloadUrl" in parsed
              ) {
                this.handleSseUpdate(parsed as DesktopUpdate);
              }
            } catch {
              // Ignore malformed SSE events.
            }
          }
        }
      } catch {
        // Stream read error: fall through to reconnect.
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // Ignore.
        }
      }

      this.sseConnected = false;
      this.scheduleReconnect();
      return;
    }
  }

  private scheduleReconnect(): void {
    if (this.sseReconnectTimeout) {
      clearTimeout(this.sseReconnectTimeout);
    }
    this.sseReconnectTimeout = setTimeout(() => {
      this.sseReconnectTimeout = null;
      this.sseLoop();
    }, this.sseReconnectDelay);
    // Exponential backoff, capped at 5 minutes.
    this.sseReconnectDelay = Math.min(this.sseReconnectDelay * 2, 300_000);
  }
}
