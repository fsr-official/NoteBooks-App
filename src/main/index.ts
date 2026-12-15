import { join } from "node:path";
import { app, BrowserWindow, dialog, Menu, session, shell } from "electron";
import { registerLocalNoteIpc, registerRemoteNoteIpc, registerUpdateIpc, registerVersionIpc } from "./ipc.js";
import { PdfSizeBlockedError } from "./local-source.js";
import { APP_ORIGIN, registerAppProtocol, registerAppProtocolScheme } from "./protocol.js";
import { createNoteSources } from "./note-source.js";
import { registerGitHubAuthIpc } from "./github-oauth.js";
import { AutoUpdater } from "./updater.js";
import { VersionService } from "./versioning.js";
import type { WebContents } from "electron";

registerAppProtocolScheme();
app.setName("NoteBooks");

let mainWindow: BrowserWindow | null = null;
let versioningWindow: BrowserWindow | null = null;
const noteSources = createNoteSources(() => mainWindow);
const localSource = noteSources.local;
const remoteSource = noteSources.remote;

// A remote/ source points at the user's own GitHub repository. Configure it
// from the environment so the adapter can authenticate reads/writes against it.
const githubOwner = process.env.NOTEBOOKS_GITHUB_OWNER;
const githubRepo = process.env.NOTEBOOKS_GITHUB_REPO;
if (githubOwner && githubRepo) remoteSource.configure(githubOwner, githubRepo);

// The auto-update checker polls the Backend for a newer desktop version and
// exposes the opt-in auto-download setting over IPC. It is optional: if the
// Backend URL is not configured the updater is silently skipped.
let updater: AutoUpdater | null = null;
try {
  updater = new AutoUpdater();
} catch {
  // NOTEBOOKS_BACKEND_API_BASE_URL not configured; updates are unavailable.
}

// Phase M versioning: history of the running version plus every release the
// AutoUpdater detects, and restore of a previous release through the same
// download + install-on-restart flow. It works without a Backend (history is
// just the running version); restoring requires a configured updater.
const versionService = new VersionService(
  () => app.getVersion(),
  app.getAppPath(),
  updater ?? null,
);

function isTrustedAppUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "app:"
      && url.hostname === "notebooks"
      && !url.username
      && !url.password
      && !url.port;
  } catch {
    return false;
  }
}

function openValidatedExternalLink(value: string): void {
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && url.hostname && !url.username && !url.password) {
      void shell.openExternal(url.toString());
    }
  } catch {
    // Invalid external destinations are ignored.
  }
}

async function createWindow(): Promise<void> {
  const preload = join(__dirname, "../preload/index.js");
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 760,
    minHeight: 560,
    show: false,
    webPreferences: {
      preload,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  });
  mainWindow.once("ready-to-show", () => mainWindow?.show());
  mainWindow.webContents.on("will-navigate", (event, navigationUrl) => {
    if (!isTrustedAppUrl(navigationUrl)) {
      event.preventDefault();
      openValidatedExternalLink(navigationUrl);
    }
  });
  mainWindow.webContents.on("will-redirect", (event, navigationUrl) => {
    if (!isTrustedAppUrl(navigationUrl)) event.preventDefault();
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    openValidatedExternalLink(url);
    return { action: "deny" };
  });
  mainWindow.on("closed", () => { mainWindow = null; });
  await mainWindow.loadURL(APP_ORIGIN);
}

/** Applies the same navigation guardrails to every Electron-rendered window. */
function guardWebContents(webContents: WebContents): void {
  webContents.on("will-navigate", (event, navigationUrl) => {
    if (!isTrustedAppUrl(navigationUrl)) {
      event.preventDefault();
      openValidatedExternalLink(navigationUrl);
    }
  });
  webContents.on("will-redirect", (event, navigationUrl) => {
    if (!isTrustedAppUrl(navigationUrl)) event.preventDefault();
  });
  webContents.setWindowOpenHandler(({ url }) => {
    openValidatedExternalLink(url);
    return { action: "deny" };
  });
}

/** Opens the Phase M version-history window (focuses it if already open). */
function openVersioningWindow(): void {
  if (versioningWindow && !versioningWindow.isDestroyed()) {
    void versioningWindow.focus();
    return;
  }
  const preload = join(__dirname, "../preload/index.js");
  versioningWindow = new BrowserWindow({
    width: 920,
    height: 680,
    minWidth: 640,
    minHeight: 480,
    show: false,
    webPreferences: {
      preload,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  guardWebContents(versioningWindow.webContents);
  versioningWindow.once("ready-to-show", () => versioningWindow?.show());
  // Loaded from the local source tree during development; the pinned Client
  // export is not modified by this phase, so the versioning UI ships as a
  // dedicated Electron-side window.
  void versioningWindow.loadFile(join(app.getAppPath(), "src", "renderer", "versioning", "index.html"));
  versioningWindow.on("closed", () => { versioningWindow = null; });
}

app.whenReady().then(async () => {
  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  registerAppProtocol(session.defaultSession, join(app.getAppPath(), "out", "renderer"));
  await localSource.initialize();
  registerLocalNoteIpc(localSource, () => mainWindow);
  registerRemoteNoteIpc(remoteSource, () => mainWindow);
  registerGitHubAuthIpc();
  if (updater) registerUpdateIpc(() => updater, () => mainWindow);
  registerVersionIpc(() => versionService, () => mainWindow, openVersioningWindow);
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {
      label: "File",
      submenu: [
        {
          label: "Open Local PDF…",
          accelerator: "CmdOrCtrl+O",
          click: () => {
            void localSource.choosePdf().catch((error: unknown) => {
              if (error instanceof PdfSizeBlockedError) return; // size-guard error dialog already shown
              const message = error instanceof Error ? error.message : "The PDF could not be opened.";
              dialog.showErrorBox("Unable to open local PDF", message);
            });
          },
        },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    {
      label: "View",
      submenu: [
        {
          label: "Version History…",
          accelerator: "CmdOrCtrl+Shift+V",
          click: () => void openVersioningWindow(),
        },
      ],
    },
  ]));
  await createWindow();
  if (updater) {
    // Version history: record every release the updater detects (poll or SSE)
    // so the version-history UI can list it, then notify the renderer.
    updater.setUpdateListener((update) => {
      versionService.recordVersion(update);
      updater.notifyUpdate(update);
    });
    // Install any staged update before opening the window; if this triggers a
    // restart the rest of startup is skipped by the exiting process.
    const installed = await updater.installPendingUpdate();
    if (installed) return;
    // Push update detection + opt-in background download to the renderer.
    updater.setWindow(mainWindow);
    // Phase 1 startup poll (catches up after a restart when SSE memory is empty).
    void updater.checkForUpdate().then((update) => {
      if (update) {
        versionService.recordVersion(update);
        updater.notifyUpdate(update);
      }
    });
    // Phase 2 SSE stream for real-time push from the Backend.
    updater.connectSse();
  }
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) void createWindow();
  });
}).catch((error: unknown) => {
  console.error("Unable to start NoteBooks Desktop.", error);
  app.quit();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("will-quit", () => localSource.dispose());
