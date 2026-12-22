import { ipcMain, type IpcMainInvokeEvent } from "electron";
import type { LocalNoteSource } from "./local-source.js";
import type { RemoteNoteSource } from "./remote-source.js";
import type { AutoUpdater } from "./updater.js";
import type { VersionService } from "./versioning.js";
import type {
  ServerNoteIdentity,
  DesktopUpdate,
  DesktopVersion,
  GitTag,
} from "../shared/contracts.js";
import type { NotebooksDesktopBridge, NoteFileChange } from "../shared/contracts.js";
import type { BrowserWindow } from "electron";

const MAX_CONTENT_BYTES = 2 * 1024 * 1024;
const registeredChannels = [
  "local-notes:choose",
  "local-notes:list",
  "local-notes:read",
  "local-notes:write",
  "local-notes:create",
  "local-notes:remove",
  "local-notes:snapshots",
  "local-notes:restore",
  "local-notes:pdf-list",
  "local-notes:pdf-open",
  "local-notes:roots",
  "local-notes:remove-root",
] as const;

function assertTrustedSender(event: IpcMainInvokeEvent): void {
  const frame = event.senderFrame;
  if (!frame || frame !== event.sender.mainFrame) throw new Error("Untrusted IPC frame.");
  let url: URL;
  try {
    url = new URL(frame.url);
  } catch {
    throw new Error("Untrusted IPC sender.");
  }
  if (
    url.protocol !== "app:"
    || url.hostname !== "notebooks"
    || url.username
    || url.password
    || url.port
  ) throw new Error("Untrusted IPC sender.");
}

function noteId(value: unknown): string {
  if (typeof value !== "string" || !/^[\da-f]{64}$/.test(value)) {
    throw new Error("Invalid local note identifier.");
  }
  return value;
}

export function registerLocalNoteIpc(
  localSource: LocalNoteSource,
  getWindow: () => BrowserWindow | null,
): void {
  const handlers: Record<(typeof registeredChannels)[number], (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown> = {
    "local-notes:choose": async () => localSource.addFolder(),
    "local-notes:list": async () => localSource.list(),
    "local-notes:read": async (_event, id) => localSource.read(noteId(id)),
    "local-notes:write": async (_event, id, content) => {
      if (typeof content !== "string" || Buffer.byteLength(content, "utf8") > MAX_CONTENT_BYTES) {
        throw new Error("Local note content exceeds the supported size limit.");
      }
      return localSource.write(noteId(id), content);
    },
    "local-notes:create": async (_event, relativePath, content) => {
      if (typeof relativePath !== "string") throw new Error("A local note path is required.");
      if (typeof content !== "string") throw new Error("Local note content is required.");
      return localSource.createNote(relativePath, content);
    },
    "local-notes:remove": async (_event, relativePath) => {
      if (typeof relativePath !== "string") throw new Error("A local note path is required.");
      return localSource.removeNote(relativePath);
    },
    "local-notes:snapshots": async (_event, id) => localSource.listSnapshots(noteId(id)),
    "local-notes:restore": async (_event, snapshotId) => {
      if (typeof snapshotId !== "string" || !/^[\da-f-]{36}$/i.test(snapshotId)) {
        throw new Error("Invalid snapshot identifier.");
      }
      return localSource.restoreSnapshot(snapshotId);
    },
    "local-notes:pdf-list": async () => localSource.listPdfs(),
    "local-notes:pdf-open": async (_event, id) => localSource.openPdf(noteId(id)),
    "local-notes:roots": async () => localSource.listRoots(),
    "local-notes:remove-root": async (_event, name: unknown) => {
      if (typeof name !== "string") throw new Error("A folder name is required.");
      return localSource.removeFolder(name);
    },
  };
  for (const channel of registeredChannels) {
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (event, ...args) => {
      assertTrustedSender(event);
      return handlers[channel](event, ...args);
    });
  }
  localSource.onChange = (change: NoteFileChange) => {
    const window = getWindow();
    if (window && !window.isDestroyed()) window.webContents.send("local-notes:changed", change);
  };
}

export function registerRemoteNoteIpc(
  remoteSource: RemoteNoteSource,
  getWindow: () => BrowserWindow | null,
): void {
  const MAX_CONTENT_BYTES = 2 * 1024 * 1024;
  const registeredChannels = [
    "remote-notes:configure",
    "remote-notes:list",
    "remote-notes:read",
    "remote-notes:write",
    "remote-notes:history",
  ] as const;

  const handlers: Record<(typeof registeredChannels)[number], (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown> = {
    "remote-notes:configure": async (_event, owner: unknown, repo: unknown) => {
      if (typeof owner !== "string" || typeof repo !== "string") {
        throw new Error("Remote notes require a repository owner and name.");
      }
      remoteSource.configure(owner, repo);
    },
    "remote-notes:list": async () => remoteSource.list(),
    "remote-notes:read": async (_event, identity: unknown) => remoteSource.read(identity as ServerNoteIdentity),
    "remote-notes:write": async (_event, identity: unknown, content: unknown) => {
      if (typeof content !== "string" || Buffer.byteLength(content, "utf8") > MAX_CONTENT_BYTES) {
        throw new Error("Remote note content exceeds the supported size limit.");
      }
      return remoteSource.write(identity as ServerNoteIdentity, content);
    },
    "remote-notes:history": async (_event, identity: unknown) => remoteSource.history(identity as ServerNoteIdentity),
  };
  for (const channel of registeredChannels) {
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (event, ...args: unknown[]) => {
      assertTrustedSender(event);
      return handlers[channel](event, ...args);
    });
  }
}

export function registerUpdateIpc(
  getUpdater: () => AutoUpdater,
  getWindow: () => BrowserWindow | null,
): void {
  const registeredChannels = [
    "updates:check",
    "updates:setting:get",
    "updates:setting:set",
    "updates:download",
    "updates:install-and-restart",
    "updates:pending:get",
  ] as const;

  const handlers: Record<(typeof registeredChannels)[number], (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown> = {
    "updates:check": async () => getUpdater().checkForUpdate(),
    "updates:setting:get": async () => getUpdater().getAutoDownload(),
    "updates:setting:set": async (_event, value: unknown) => {
      if (typeof value !== "boolean") {
        throw new Error("autoDownloadUpdates must be a boolean.");
      }
      getUpdater().setAutoDownload(value);
    },
    "updates:download": async (_event, update: unknown) => {
      const updater = getUpdater();
      if (
        !update
        || typeof update !== "object"
        || !("version" in update)
        || !("downloadUrl" in update)
      ) {
        throw new Error("A valid update descriptor is required.");
      }
      const window = getWindow();
      return updater.downloadUpdate(update as DesktopUpdate, (bytesReceived, totalBytes) => {
        if (window && !window.isDestroyed()) {
          void window.webContents.send("updates:download:progress", {
            bytesReceived,
            totalBytes,
          });
        }
      });
    },
    "updates:install-and-restart": async () => getUpdater().installPendingUpdate(),
    "updates:pending:get": async () => getUpdater().getPendingUpdate(),
  };
  for (const channel of registeredChannels) {
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (event, ...args) => {
      assertTrustedSender(event);
      return handlers[channel](event, ...args);
    });
  }
}

export function registerVersionIpc(
  getVersionService: () => VersionService,
  getWindow: () => BrowserWindow | null,
  openVersioningWindow: () => void,
): void {
  const registeredChannels = [
    "versions:list",
    "versions:get",
    "versions:restore",
    "versions:git-tags",
    "versions:open-window",
  ] as const;

  const handlers: Record<(typeof registeredChannels)[number], (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown> = {
    "versions:list": async () => getVersionService().listVersions(),
    "versions:get": async (_event, version: unknown) => {
      if (typeof version !== "string") {
        throw new Error("A version is required.");
      }
      return getVersionService().getVersion(version);
    },
    "versions:restore": async (_event, version: unknown) => {
      if (typeof version !== "string") {
        throw new Error("A version is required.");
      }
      return getVersionService().restoreVersion(version);
    },
    "versions:git-tags": async () => getVersionService().listGitTags(),
    "versions:open-window": async () => {
      openVersioningWindow();
    },
  };
  for (const channel of registeredChannels) {
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (event, ...args) => {
      assertTrustedSender(event);
      return handlers[channel](event, ...args);
    });
  }
}

export type DesktopBridge = NotebooksDesktopBridge;
