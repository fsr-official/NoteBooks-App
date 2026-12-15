import { join } from "node:path";
import { Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const userDataPath = join(process.cwd(), "test", ".runtime-fixtures", "user-data");
const updateDir = join(userDataPath, "updates");
const stagedPath = join(updateDir, "pending");
const metadataPath = join(updateDir, "pending.json");

const fsState = vi.hoisted(() => ({
  files: new Map<string, Buffer>(),
  renameCalls: [] as [string, string][],
  rmCalls: [] as string[],
  relaunched: false,
  exited: -1 as number | null,
}));

function createWritable(path: string) {
  return new Writable({
    write(chunk: any, _encoding, callback) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const prev = fsState.files.get(path) ?? Buffer.alloc(0);
      fsState.files.set(path, Buffer.concat([prev, buf]));
      callback();
    },
  });
}

vi.mock("electron", () => ({
  app: {
    getPath: vi.fn(() => userDataPath),
    getVersion: vi.fn(() => "2.7.0"),
    relaunch: vi.fn(() => {
      fsState.relaunched = true;
    }),
    exit: vi.fn((code: number) => {
      fsState.exited = code;
    }),
  },
}));

vi.mock("node:fs", () => ({
  createWriteStream: vi.fn((path: string) => createWritable(path)),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    mkdir: vi.fn(async () => undefined),
    readFile: vi.fn(async (p: string) => {
      const buf = fsState.files.get(p);
      if (!buf) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return buf.toString("utf8");
    }),
    rm: vi.fn(async (p: string, opts?: { recursive?: boolean; force?: boolean }) => {
      fsState.rmCalls.push(p);
      if (opts?.recursive) {
        const prefix = p.endsWith("/") ? p : `${p}/`;
        for (const key of [...fsState.files.keys()]) {
          if (key === p || key.startsWith(prefix)) fsState.files.delete(key);
        }
      } else {
        fsState.files.delete(p);
      }
    }),
    rename: vi.fn(async (from: string, to: string) => {
      fsState.renameCalls.push([from, to]);
      const buf = fsState.files.get(from);
      if (!buf) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      fsState.files.set(to, buf);
      fsState.files.delete(from);
    }),
    stat: vi.fn(async (p: string) => {
      const buf = fsState.files.get(p);
      if (!buf) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return { isFile: () => true, size: buf.byteLength } as unknown as import("node:fs").Stats;
    }),
    writeFile: vi.fn(async (p: string, data: string | Buffer) => {
      fsState.files.set(p, Buffer.isBuffer(data) ? data : Buffer.from(data));
    }),
  };
});

const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);

async function loadUpdater() {
  vi.resetModules();
  vi.stubEnv("NOTEBOOKS_BACKEND_API_BASE_URL", "https://api.example.test/api/v1/");
  const mod = await import("../src/main/updater.js");
  return { AutoUpdater: mod.AutoUpdater };
}

beforeEach(async () => {
  fsState.files.clear();
  fsState.renameCalls = [];
  fsState.rmCalls = [];
  fsState.relaunched = false;
  fsState.exited = null;
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function metadata(version = "2.8.0", size = 0, path = stagedPath) {
  return JSON.stringify({
    version,
    downloadUrl: `https://example.test/notebooks-${version}.AppImage`,
    path,
    size,
    downloadedAt: new Date().toISOString(),
  });
}

describe("update download + pending staging", () => {
  it("downloads an update to disk, writes metadata, and reports progress", async () => {
    const { AutoUpdater } = await loadUpdater();
    const updater = new AutoUpdater();
    const body = "update-binary-content";
    fetchMock.mockResolvedValue(new Response(body));

    const progress: Array<{ bytesReceived: number; totalBytes?: number }> = [];
    const path = await updater.downloadUpdate(
      {
        version: "2.8.0",
        downloadUrl: "https://example.test/notebooks-2.8.0.AppImage",
        notes: "Shiny new release.",
      },
      (bytesReceived, totalBytes) => progress.push({ bytesReceived, totalBytes }),
    );

    expect(path).toBe(stagedPath);
    expect(fsState.files.get(stagedPath)?.toString("utf8")).toBe(body);
    expect(progress.length).toBeGreaterThan(0);
    expect(progress[progress.length - 1]!.bytesReceived).toBe(body.length);

    const pending = await updater.getPendingUpdate();
    expect(pending).toMatchObject({
      version: "2.8.0",
      downloadUrl: "https://example.test/notebooks-2.8.0.AppImage",
      notes: "Shiny new release.",
      path: stagedPath,
      size: body.length,
      downloadedAt: expect.any(String),
    });
    expect(await updater.hasPendingUpdate()).toBe(true);
  });

  it("clears pending state", async () => {
    const { AutoUpdater } = await loadUpdater();
    const updater = new AutoUpdater();
    await updater.clearPending();
    expect(await updater.hasPendingUpdate()).toBe(false);
    expect(await updater.getPendingUpdate()).toBeNull();
  });

  it("getPendingUpdate returns null when nothing is staged", async () => {
    const { AutoUpdater } = await loadUpdater();
    const updater = new AutoUpdater();
    expect(await updater.getPendingUpdate()).toBeNull();
    expect(await updater.hasPendingUpdate()).toBe(false);
  });

  it("discards a corrupt/stale pending update", async () => {
    const { AutoUpdater } = await loadUpdater();
    const updater = new AutoUpdater();
    fsState.files.set(metadataPath, Buffer.from(metadata("9.9.9", 999)));
    fsState.files.set(stagedPath, Buffer.from("short"));
    expect(await updater.getPendingUpdate()).toBeNull();
    expect(await updater.hasPendingUpdate()).toBe(false);
    expect(fsState.files.has(stagedPath)).toBe(false);
  });
});

describe("install-on-restart", () => {
  it("returns false and does not restart when nothing is pending", async () => {
    const { AutoUpdater } = await loadUpdater();
    const updater = new AutoUpdater();
    const installed = await updater.installPendingUpdate();
    expect(installed).toBe(false);
    expect(fsState.relaunched).toBe(false);
    expect(fsState.exited).toBeNull();
  });

  it("replaces the running executable and relaunches when a valid update is staged", async () => {
    const { AutoUpdater } = await loadUpdater();
    const updater = new AutoUpdater();
    const execPath = process.execPath;
    const backupPath = `${execPath}.old`;

    fsState.files.set(execPath, Buffer.from("old-binary-bytes"));
    fsState.files.set(stagedPath, Buffer.from("new-binary-bytes"));
    fsState.files.set(metadataPath, Buffer.from(metadata("2.8.0", 16)));

    const installed = await updater.installPendingUpdate();
    expect(installed).toBe(true);
    expect(fsState.relaunched).toBe(true);
    expect(fsState.exited).toBe(0);
    expect(fsState.renameCalls).toContainEqual([execPath, backupPath]);
    expect(fsState.renameCalls).toContainEqual([stagedPath, execPath]);
    expect(fsState.rmCalls).toContain(backupPath);
    expect(await updater.getPendingUpdate()).toBeNull();
  });

  it("rolls back and rethrows when the executable swap fails", async () => {
    const { AutoUpdater } = await loadUpdater();
    const updater = new AutoUpdater();
    fsState.files.set(stagedPath, Buffer.from("staged-bytes"));
    fsState.files.set(metadataPath, Buffer.from(metadata("2.8.0", 12)));

    await expect(updater.installPendingUpdate()).rejects.toThrow();
    expect(fsState.relaunched).toBe(false);
  });

  it("throws on Windows where in-place install is unsupported", async () => {
    const { AutoUpdater } = await loadUpdater();
    const updater = new AutoUpdater();
    const originalPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      fsState.files.set(stagedPath, Buffer.from("x"));
      fsState.files.set(metadataPath, Buffer.from(metadata("2.8.0", 1)));
      await expect(updater.installPendingUpdate()).rejects.toThrow(/Windows/);
    } finally {
      Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
    }
  });
});

describe("startup poll (checkForUpdate)", () => {
  it("returns null when the Backend reports no content", async () => {
    const { AutoUpdater } = await loadUpdater();
    const updater = new AutoUpdater();
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
    expect(await updater.checkForUpdate()).toBeNull();
  });

  it("returns the update when the published version is newer", async () => {
    const { AutoUpdater } = await loadUpdater();
    const updater = new AutoUpdater();
    fetchMock.mockResolvedValue(
      Response.json({ version: "2.8.0", downloadUrl: "https://example.test/notebooks-2.8.0.AppImage" }),
    );
    const update = await updater.checkForUpdate();
    expect(update?.version).toBe("2.8.0");
    expect(update?.downloadUrl).toBe("https://example.test/notebooks-2.8.0.AppImage");
  });

  it("returns null when the published version is not newer", async () => {
    const { AutoUpdater } = await loadUpdater();
    const updater = new AutoUpdater();
    fetchMock.mockResolvedValue(Response.json({ version: "2.7.0", downloadUrl: "https://example.test/x" }));
    expect(await updater.checkForUpdate()).toBeNull();
  });

  it("auto-downloads a detected update when autoDownloadUpdates is opted in", async () => {
    const { AutoUpdater } = await loadUpdater();
    const updater = new AutoUpdater();
    updater.setAutoDownload(true);
    fetchMock
      .mockResolvedValueOnce(
        Response.json({ version: "2.8.0", downloadUrl: "https://example.test/notebooks-2.8.0.AppImage" }),
      )
      .mockResolvedValueOnce(new Response("auto-downloaded-bytes"));
    const update = await updater.checkForUpdate();
    expect(update).not.toBeNull();
    updater.notifyUpdate(update!);
    await vi.waitFor(() => expect(updater.hasPendingUpdate()).resolves.toBe(true));
    const pending = await updater.getPendingUpdate();
    expect(pending?.version).toBe("2.8.0");
    expect(fsState.files.get(stagedPath)?.toString("utf8")).toBe("auto-downloaded-bytes");
  });
});
