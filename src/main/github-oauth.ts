import { dirname, join } from "node:path";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import {
  app,
  BrowserWindow,
  ipcMain,
  safeStorage,
  type Event,
  type WebContentsWillNavigateEventParams,
} from "electron";
import { proxyApiRequest } from "./api-proxy.js";

const GITHUB_AUTHORIZE_BASE = "https://github.com/login/oauth/authorize";
const DEFAULT_REDIRECT_URI = "http://localhost:34427/auth/github/callback";

function tokenFilePath(): string {
  // app.getPath("userData") is only valid after the `ready` event, so the path
  // is resolved lazily on first use rather than at module load time.
  return join(app.getPath("userData"), "github-token.enc");
}

function env(name: string): string | undefined {
  return process.env[name];
}

function redirectUri(): string {
  return env("NOTEBOOKS_GITHUB_REDIRECT_URI") ?? DEFAULT_REDIRECT_URI;
}

function redirectOriginAndPath(): { origin: string; path: string } {
  const uri = new URL(redirectUri());
  return { origin: `${uri.protocol}//${uri.host}`, path: uri.pathname };
}

/**
 * Builds the GitHub OAuth authorization URL for this desktop app.
 *
 * NoteBooks uses a GitHub App (fine-grained repository permissions: Contents
 * read/write) rather than a classic OAuth App, so no OAuth `scope` is
 * requested here. The resulting user token carries whatever repository
 * permissions the user grants this GitHub App.
 *
 * Call `authorizeGitHub()` to open the embedded authorization window and
 * obtain the code; `exchangeGitHubCode(code)` then swaps the code for a
 * user access token through the NoteBooks Backend (which holds the app
 * secret and never sees nor stores the user's note content).
 */
export function buildAuthorizeUrl(): string {
  const clientId = env("NOTEBOOKS_GITHUB_CLIENT_ID");
  if (typeof clientId !== "string" || !clientId) {
    throw new Error("NOTEBOOKS_GITHUB_CLIENT_ID is not configured.");
  }
  const state = crypto.randomUUID().replace(/-/g, "");
  pendingState = state;
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri(),
    state,
  });
  return `${GITHUB_AUTHORIZE_BASE}?${params.toString()}`;
}

let pendingState: string | null = null;

/**
 * Opens an embedded browser window for the user to authorize NoteBooks on
 * GitHub, intercepts the redirect to the configured redirect URI, and
 * returns the OAuth authorization code.
 */
async function captureCodeInWindow(authorizeUrl: string): Promise<string> {
  const { origin, path } = redirectOriginAndPath();
  let settled = false;

  const promise = new Promise<string>((resolve, reject) => {
    const authWindow = new BrowserWindow({
      width: 600,
      height: 700,
      show: true,
      autoHideMenuBar: true,
      title: "Connect NoteBooks to GitHub",
      webPreferences: {
        sandbox: true,
        nodeIntegration: false,
        contextIsolation: true,
        webSecurity: true,
      },
    });

    const settle = (value: string | { message: string }): void => {
      if (settled) return;
      settled = true;
      if (!authWindow.isDestroyed()) authWindow.close();
      if (typeof value === "string") resolve(value);
      else reject(new Error(value.message));
    };

    const handler = (details: Event<WebContentsWillNavigateEventParams>, _url: string): void => {
      let navigationUrl: URL;
      try {
        navigationUrl = new URL(details.url);
      } catch {
        return;
      }
      if (navigationUrl.origin !== origin || navigationUrl.pathname !== path) return;
      details.preventDefault();
      const code = navigationUrl.searchParams.get("code");
      const error = navigationUrl.searchParams.get("error");
      const description = navigationUrl.searchParams.get("error_description");
      if (error) {
        settle({ message: `GitHub authorization failed: ${error}${description ? ` (${description})` : ""}` });
      } else if (code) {
        if (pendingState !== null && navigationUrl.searchParams.get("state") !== pendingState) {
          settle({ message: "GitHub authorization state mismatch; please try again." });
        } else {
          settle(code);
        }
      } else {
        settle({ message: "GitHub authorization returned no code." });
      }
      pendingState = null;
    };

    authWindow.webContents.on("will-navigate", handler);
    authWindow.on("closed", () => {
      if (!settled) settle({ message: "Authorization window was closed before completing." });
    });

    void authWindow.loadURL(authorizeUrl).catch((error: unknown) => {
      if (!settled) settle({ message: `Failed to open authorization window: ${error}` });
    });
  });

  return promise;
}

/**
 * Runs the embedded GitHub OAuth flow and returns the authorization code.
 */
export async function authorizeGitHub(): Promise<string> {
  const url = buildAuthorizeUrl();
  return await captureCodeInWindow(url);
}

/**
 * Exchanges a single-use GitHub OAuth code for a user access token via the
 * NoteBooks Backend (`POST /api/v1/auth/github`). The Backend holds the
 * GitHub App secret and never writes the token to logs or durable storage;
 * Electron persists the token in the OS keychain via `storeGitHubToken`.
 */
export async function exchangeGitHubCode(code: unknown): Promise<string> {
  if (typeof code !== "string" || !code) {
    throw new Error("A GitHub OAuth code is required.");
  }
  const request = new Request("app://notebooks/api/v1/auth/github", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      // Desktop client id convention; the Backend authenticates the signed
      // request against its registered `desktop` client.
      "x-client-id": "desktop",
    },
    body: JSON.stringify({ code }),
  });
  const response = await proxyApiRequest(request);
  let parsed: { access_token?: string; error?: string } | null = null;
  try {
    parsed = (await response.json()) as { access_token?: string; error?: string } | null;
  } catch {
    // Ignore unreadable error bodies; fall back to the status below.
  }
  if (!response.ok) {
    throw new Error(
      `Failed to exchange GitHub code (${response.status})${parsed?.error ? `: ${parsed.error}` : ""}.`,
    );
  }
  const token = parsed?.access_token;
  if (typeof token !== "string" || !token) {
    throw new Error("GitHub token exchange returned no access token.");
  }
  return token;
}

async function requireEncryption(): Promise<void> {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error("Encrypted storage is not available on this device.");
  }
}

/**
 * Persists a GitHub user access token. The token is encrypted with
 * Electron `safeStorage` (backed by the OS keychain where available) and
 * written to the user data directory. Never logs the token.
 */
export async function storeGitHubToken(token: string): Promise<void> {
  if (typeof token !== "string" || !token) {
    throw new Error("A GitHub access token is required.");
  }
  await requireEncryption();
  const ciphertext = safeStorage.encryptString(token);
  const tokenFile = tokenFilePath();
  await mkdir(dirname(tokenFile), { recursive: true });
  await writeFile(tokenFile, Buffer.from(ciphertext).toString("base64"), {
    encoding: "utf8",
    mode: 0o600,
  });
}

/**
 * Reads the stored GitHub access token, or `null` when none is stored,
 * encrypted storage is unavailable, or the stored ciphertext cannot be
 * decrypted.
 */
export async function getGitHubToken(): Promise<string | null> {
  if (!safeStorage.isEncryptionAvailable()) return null;
  const tokenFile = tokenFilePath();
  let encoded: string | null = null;
  try {
    encoded = await readFile(tokenFile, "utf8");
  } catch {
    return null;
  }
  if (!encoded) return null;
  try {
    return safeStorage.decryptString(Buffer.from(encoded, "base64"));
  } catch {
    return null;
  }
}

/**
 * Removes the stored GitHub access token, if any.
 */
export async function deleteGitHubToken(): Promise<void> {
  await unlink(tokenFilePath()).catch(() => {
    // No token stored; nothing to delete.
  });
}

/**
 * Registers IPC handlers for the GitHub OAuth + keychain flow.
 */
export function registerGitHubAuthIpc(): void {
  ipcMain.handle("github-oauth:authorize-url", async () => authorizeGitHub());
  ipcMain.handle("github-oauth:exchange", async (_event, code: unknown) => exchangeGitHubCode(code));
  ipcMain.handle("github-token:store", async (_event, token: unknown) => {
    if (typeof token !== "string") throw new Error("A GitHub access token is required.");
    await storeGitHubToken(token);
  });
  ipcMain.handle("github-token:get", async () => getGitHubToken());
  ipcMain.handle("github-token:delete", async () => deleteGitHubToken());
}
