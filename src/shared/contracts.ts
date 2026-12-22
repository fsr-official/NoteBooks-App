export interface DesktopLocalNote {
  id: string;
  path: string;
  title?: string;
}

export interface DesktopLocalNoteContent extends DesktopLocalNote {
  content: string;
}

export interface DesktopNoteSnapshot {
  id: string;
  noteId: string;
  createdAt: string;
  path: string;
}

export interface DesktopLocalPdf {
  id: string;
  path: string;
  title: string;
}

export interface NoteFileChange {
  path: string;
  kind: "added" | "changed" | "removed" | "unknown";
}

export interface NotebooksDesktopBridge {
  chooseLocalNotes(): Promise<void>;
  listLocalNotes(): Promise<DesktopLocalNote[]>;
  readLocalNote(id: string): Promise<DesktopLocalNoteContent>;
  listLocalRoots(): Promise<Array<{ name: string; target: string }>>;
  removeLocalRoot(name: string): Promise<void>;
  writeLocalNote(id: string, content: string): Promise<DesktopLocalNoteContent>;
  createLocalNote(path: string, content: string): Promise<DesktopLocalNoteContent>;
  removeLocalNote(path: string): Promise<void>;
  listSnapshots(noteId: string): Promise<DesktopNoteSnapshot[]>;
  restoreSnapshot(snapshotId: string): Promise<DesktopLocalNoteContent>;
  openLocalPdf(id: string): Promise<void>;
  listLocalPdfs(): Promise<DesktopLocalPdf[]>;
  onLocalNotesChanged(listener: (change: NoteFileChange) => void): () => void;

  // Remote (user-owned GitHub repo) notes, v2.7.
  githubAuthorizeUrl(): Promise<string>;
  exchangeGitHubCode(code: string): Promise<string>;
  storeGitHubToken(token: string): Promise<void>;
  getGitHubToken(): Promise<string | null>;
  deleteGitHubToken(): Promise<void>;
  listRemoteNotes(): Promise<ServerNoteIdentity[]>;
  readRemoteNote(identity: ServerNoteIdentity): Promise<ServerNoteContent>;
  writeRemoteNote(identity: ServerNoteIdentity, content: string): Promise<ServerNoteContent>;
  listRemoteNoteHistory(identity: ServerNoteIdentity): Promise<DesktopNoteSnapshot[]>;

  // Desktop updates, v2.7 Phase 1.
  checkForUpdates(): Promise<DesktopUpdate | null>;
  getAutoDownloadUpdates(): Promise<boolean>;
  setAutoDownloadUpdates(value: boolean): Promise<void>;
  onUpdateAvailable(listener: (update: DesktopUpdate) => void): () => void;

  // Desktop updates, v2.7 Phase 3.
  /** Download an update to disk in the background. Resolves with the staged file path. */
  downloadUpdate(update: DesktopUpdate): Promise<string>;
  /** Install a staged update on the next restart and relaunch. Resolves when the restart is triggered. */
  installAndRestart(): Promise<void>;
  /** Returns the staged pending update, or null if none is staged. */
  getPendingUpdate(): Promise<PendingUpdate | null>;
  onDownloadProgress(listener: (progress: { bytesReceived: number; totalBytes?: number }) => void): () => void;
  onUpdateReadyToInstall(listener: (update: PendingUpdate) => void): () => void;

  // Desktop versioning, v2.7 Phase M.
  /** All known versions of the desktop app, newest first. */
  listVersions(): Promise<DesktopVersion[]>;
  /** Details for a single version, or `null` when unknown. */
  getVersion(version: string): Promise<DesktopVersion | null>;
  /** Downloads and installs a previous version on restart. */
  restoreVersion(version: string): Promise<boolean>;
  /** Opens the desktop version-history window. */
  openVersioningWindow(): Promise<void>;
  /** Local git tags of the Electron source. */
  listGitTags(): Promise<GitTag[]>;
}

declare global {
  interface Window {
    notebooksDesktop?: NotebooksDesktopBridge;
  }
}

export interface ServerNoteIdentity {
  owner: string;
  repo: string;
  path: string;
}

export interface DesktopUpdate {
  version: string;
  downloadUrl: string;
  notes?: string;
  mandatory?: boolean;
  publishedAt?: string;
}

/** A staged update downloaded to disk and ready to install on restart. */
export interface PendingUpdate {
  version: string;
  downloadUrl: string;
  path: string;
  size: number;
  downloadedAt: string;
  notes?: string;
  mandatory?: boolean;
  publishedAt?: string;
}

/** A release of the NoteBooks desktop application, as tracked by the version history. */
export interface DesktopVersion {
  version: string;
  tag?: string;
  commit?: string;
  date?: string;
  notes?: string;
  downloadUrl?: string;
  isCurrent: boolean;
}

/** A local git tag of the Electron source, resolved to a commit and date. */
export interface GitTag {
  tag: string;
  commit: string;
  date: string;
}

export interface ServerNoteContent extends ServerNoteIdentity {
  content: string;
  contentType: string;
  branch: string;
  fileSha: string;
  contentSha256: string;
}
