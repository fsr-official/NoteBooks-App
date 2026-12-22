import { contextBridge, ipcRenderer } from "electron";
import type {
  DesktopLocalNote,
  DesktopLocalNoteContent,
  DesktopLocalPdf,
  DesktopNoteSnapshot,
  DesktopUpdate,
  DesktopVersion,
  GitTag,
  NoteFileChange,
  NotebooksDesktopBridge,
  PendingUpdate,
  ServerNoteContent,
  ServerNoteIdentity,
} from "../shared/contracts.js";

const bridge: NotebooksDesktopBridge = {
  chooseLocalNotes: () => ipcRenderer.invoke("local-notes:choose") as Promise<void>,
  listLocalNotes: () => ipcRenderer.invoke("local-notes:list") as Promise<DesktopLocalNote[]>,
  readLocalNote: (id) => ipcRenderer.invoke("local-notes:read", id) as Promise<DesktopLocalNoteContent>,
  writeLocalNote: (id, content) =>
    ipcRenderer.invoke("local-notes:write", id, content) as Promise<DesktopLocalNoteContent>,
  createLocalNote: (path, content) =>
    ipcRenderer.invoke("local-notes:create", path, content) as Promise<DesktopLocalNoteContent>,
  removeLocalNote: (path) =>
    ipcRenderer.invoke("local-notes:remove", path) as Promise<void>,
  listSnapshots: (noteId) =>
    ipcRenderer.invoke("local-notes:snapshots", noteId) as Promise<DesktopNoteSnapshot[]>,
  restoreSnapshot: (snapshotId) =>
    ipcRenderer.invoke("local-notes:restore", snapshotId) as Promise<DesktopLocalNoteContent>,
  openLocalPdf: (id) => ipcRenderer.invoke("local-notes:pdf-open", id) as Promise<void>,
  listLocalPdfs: () => ipcRenderer.invoke("local-notes:pdf-list") as Promise<DesktopLocalPdf[]>,
  listLocalRoots: () =>
    ipcRenderer.invoke("local-notes:roots") as Promise<Array<{ name: string; target: string }>>,
  removeLocalRoot: (name: string) =>
    ipcRenderer.invoke("local-notes:remove-root", name) as Promise<void>,

  // Remote (user-owned GitHub repo) notes, v2.7.
  githubAuthorizeUrl: () => ipcRenderer.invoke("github-oauth:authorize-url") as Promise<string>,
  exchangeGitHubCode: (code) =>
    ipcRenderer.invoke("github-oauth:exchange", code) as Promise<string>,
  storeGitHubToken: (token) => ipcRenderer.invoke("github-token:store", token) as Promise<void>,
  getGitHubToken: () => ipcRenderer.invoke("github-token:get") as Promise<string | null>,
  deleteGitHubToken: () => ipcRenderer.invoke("github-token:delete") as Promise<void>,
  listRemoteNotes: () => ipcRenderer.invoke("remote-notes:list") as Promise<ServerNoteIdentity[]>,
  readRemoteNote: (identity) =>
    ipcRenderer.invoke("remote-notes:read", identity) as Promise<ServerNoteContent>,
  writeRemoteNote: (identity, content) =>
    ipcRenderer.invoke("remote-notes:write", identity, content) as Promise<ServerNoteContent>,
  listRemoteNoteHistory: (identity) =>
    ipcRenderer.invoke("remote-notes:history", identity) as Promise<DesktopNoteSnapshot[]>,

  // Desktop updates, v2.7 Phase 1.
  checkForUpdates: () =>
    ipcRenderer.invoke("updates:check") as Promise<DesktopUpdate | null>,
  getAutoDownloadUpdates: () =>
    ipcRenderer.invoke("updates:setting:get") as Promise<boolean>,
  setAutoDownloadUpdates: (value: boolean) =>
    ipcRenderer.invoke("updates:setting:set", value) as Promise<void>,
  onUpdateAvailable(listener) {
    if (typeof listener !== "function") throw new TypeError("A listener is required.");
    const handler = (_event: Electron.IpcRendererEvent, value: unknown) => {
      if (
        typeof value === "object"
        && value !== null
        && "version" in value
        && typeof (value as Record<string, unknown>).version === "string"
        && "downloadUrl" in value
        && typeof (value as Record<string, unknown>).downloadUrl === "string"
      ) listener(value as DesktopUpdate);
    };
    ipcRenderer.on("updates:available", handler);
    return () => ipcRenderer.removeListener("updates:available", handler);
  },

  // Desktop updates, v2.7 Phase 3.
  downloadUpdate: (update) =>
    ipcRenderer.invoke("updates:download", update) as Promise<string>,
  installAndRestart: () =>
    ipcRenderer.invoke("updates:install-and-restart") as Promise<void>,
  getPendingUpdate: () =>
    ipcRenderer.invoke("updates:pending:get") as Promise<PendingUpdate | null>,
  onDownloadProgress(listener) {
    if (typeof listener !== "function") throw new TypeError("A listener is required.");
    const handler = (_event: Electron.IpcRendererEvent, value: unknown) => {
      if (
        typeof value === "object"
        && value !== null
        && "bytesReceived" in value
        && typeof (value as Record<string, unknown>).bytesReceived === "number"
      ) listener(value as { bytesReceived: number; totalBytes?: number });
    };
    ipcRenderer.on("updates:download:progress", handler);
    return () => ipcRenderer.removeListener("updates:download:progress", handler);
  },
  onUpdateReadyToInstall(listener) {
    if (typeof listener !== "function") throw new TypeError("A listener is required.");
    const handler = (_event: Electron.IpcRendererEvent, value: unknown) => {
      if (
        typeof value === "object"
        && value !== null
        && "version" in value
        && "path" in value
        && "size" in value
        && typeof (value as Record<string, unknown>).size === "number"
      ) listener(value as PendingUpdate);
    };
    ipcRenderer.on("updates:download-complete", handler);
    return () => ipcRenderer.removeListener("updates:download-complete", handler);
  },

  // Desktop versioning, v2.7 Phase M.
  listVersions: () =>
    ipcRenderer.invoke("versions:list") as Promise<DesktopVersion[]>,
  getVersion: (version: string) =>
    ipcRenderer.invoke("versions:get", version) as Promise<DesktopVersion | null>,
  restoreVersion: (version: string) =>
    ipcRenderer.invoke("versions:restore", version) as Promise<boolean>,
  openVersioningWindow: () =>
    ipcRenderer.invoke("versions:open-window") as Promise<void>,
  listGitTags: () =>
    ipcRenderer.invoke("versions:git-tags") as Promise<GitTag[]>,

  onLocalNotesChanged(listener) {
    if (typeof listener !== "function") throw new TypeError("A change listener is required.");
    const handler = (_event: Electron.IpcRendererEvent, value: unknown) => {
      if (
        typeof value === "object"
        && value !== null
        && "path" in value
        && typeof value.path === "string"
        && "kind" in value
        && ["added", "changed", "removed", "unknown"].includes(String(value.kind))
      ) listener(value as NoteFileChange);
    };
    ipcRenderer.on("local-notes:changed", handler);
    return () => ipcRenderer.removeListener("local-notes:changed", handler);
  },
};

contextBridge.exposeInMainWorld("notebooksDesktop", bridge);
