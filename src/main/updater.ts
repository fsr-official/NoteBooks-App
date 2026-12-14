import { app } from "electron";

export interface DesktopUpdate {
  version: string;
  downloadUrl: string;
  notes?: string;
  mandatory?: boolean;
  publishedAt?: string;
}

/**
 * Phase 1 + 2 auto-update checker for NoteBooks-Electron.
 *
 * Phase 1: polls `GET /api/v1/updates/latest` on startup and compares the
 * published version against the running app version.
 * Phase 2: opens a server-sent events stream to `GET /api/v1/updates/stream`
 * so the Backend can push a new release immediately when GitHub publishes it,
 * with automatic reconnect on disconnect.
 *
 * No download or install happens here — that is Phase 3. This module is
 * intentionally dependency-free (uses Node `fetch`, already available in the
 * Electron main process).
 */
export class AutoUpdater {
  private autoDownload = false;
  private readonly backendBase: string;
  private onUpdate: ((update: DesktopUpdate) => void) | null = null;

  // SSE connection state.
  private sseController: AbortController | null = null;
  private sseReconnectTimeout: NodeJS.Timeout | null = null;
  private sseReconnectDelay = 1_000;
  private sseConnected = false;

  constructor() {
    const base = process.env.NOTEBOOKS_BACKEND_API_BASE_URL;
    if (!base) {
      throw new Error("NOTEBOOKS_BACKEND_API_BASE_URL is not configured.");
    }
    this.backendBase = base.replace(/\/$/, "");
  }

  /**
   * Registers a callback fired whenever an update is detected, whether by
   * the Phase 1 startup poll or the Phase 2 SSE push.
   */
  setUpdateListener(listener: (update: DesktopUpdate) => void): void {
    this.onUpdate = listener;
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

  private notifyUpdate(update: DesktopUpdate): void {
    if (this.onUpdate) {
      try {
        this.onUpdate(update);
      } catch {
        // Listener errors must not break the updater loop.
      }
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
