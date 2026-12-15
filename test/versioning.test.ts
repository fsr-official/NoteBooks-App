import { beforeEach, describe, expect, it, vi } from "vitest";

const execFileMock = vi.hoisted(() => vi.fn());
const ipcHandlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());

vi.mock("node:child_process", () => ({ execFile: execFileMock }));
vi.mock("electron", () => ({
  app: { getPath: vi.fn(() => "/user-data"), getVersion: vi.fn(() => "2.7.0") },
  ipcMain: {
    removeHandler: vi.fn((channel: string) => {
      ipcHandlers.delete(channel);
    }),
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, handler);
    }),
  },
}));

import type { DesktopUpdate } from "../src/shared/contracts.js";
import { VersionService } from "../src/main/versioning.js";
import { registerVersionIpc } from "../src/main/ipc.js";

function makeStore() {
  const downloaded: DesktopUpdate[] = [];
  let installs = 0;
  const store = {
    downloadUpdate: vi.fn(async (update: DesktopUpdate, onProgress?: (bytes: number, total?: number) => void) => {
      downloaded.push(update);
      void onProgress?.(100, 200);
      return "/staged";
    }),
    installPendingUpdate: vi.fn(async () => {
      installs += 1;
      return true;
    }),
  };
  return { store, downloaded, installs };
}

function makeService(store = makeStore().store) {
  return new VersionService(() => "2.7.0", "/repo", store);
}

describe("VersionService", () => {
  beforeEach(() => {
    execFileMock.mockReset();
  });

  it("seeds the running version as current", () => {
    const svc = makeService(makeStore().store);
    expect(svc.getVersion("2.7.0")).toMatchObject({ version: "2.7.0", isCurrent: true });
    expect(svc.listVersions()).toEqual([{ version: "2.7.0", isCurrent: true }]);
  });

  it("records detected releases and lists them newest first", () => {
    const svc = makeService(makeStore().store);
    svc.recordVersion({ version: "2.9.0", downloadUrl: "https://example.test/2.9.0", notes: "Nine." });
    svc.recordVersion({ version: "2.8.0", downloadUrl: "https://example.test/2.8.0" });

    const list = svc.listVersions();
    expect(list.map((version) => version.version)).toEqual(["2.9.0", "2.8.0", "2.7.0"]);
    expect(list[0].isCurrent).toBe(false);
    expect(list[2].isCurrent).toBe(true);
    expect(svc.getVersion("2.8.0")).toMatchObject({
      version: "2.8.0",
      downloadUrl: "https://example.test/2.8.0",
      isCurrent: false,
    });
    expect(svc.getVersion("9.9.9")).toBeNull();
  });

  it("restoreVersion rejects unknown and current versions", async () => {
    const svc = makeService(makeStore().store);
    await expect(svc.restoreVersion("2.9.9")).rejects.toThrow(/Unknown version/);
    await expect(svc.restoreVersion("2.7.0")).rejects.toThrow(/already the current/);
  });

  it("restoreVersion rejects a version without a download URL", async () => {
    const svc = makeService(makeStore().store);
    svc.recordVersion({ version: "2.8.5" });
    await expect(svc.restoreVersion("2.8.5")).rejects.toThrow(/No download URL/);
  });

  it("restoreVersion throws when the auto-updater is not configured", async () => {
    const svc = new VersionService(() => "2.7.0", "/repo", null);
    svc.recordVersion({ version: "2.8.0", downloadUrl: "https://example.test/x" });
    await expect(svc.restoreVersion("2.8.0")).rejects.toThrow(/not configured/);
  });

  it("restoreVersion downloads then installs a previous version and reports progress", async () => {
    const { store, downloaded, installs } = makeStore();
    const svc = makeService(store);
    svc.recordVersion({
      version: "2.8.0",
      downloadUrl: "https://example.test/notebooks-2.8.0.AppImage",
      notes: "Shiny.",
    });

    const progress: Array<[number, number?]> = [];
    const restarted = await svc.restoreVersion("2.8.0", (bytes, total) => progress.push([bytes, total]));

    expect(restarted).toBe(true);
    expect(downloaded).toEqual([
      { version: "2.8.0", downloadUrl: "https://example.test/notebooks-2.8.0.AppImage", notes: "Shiny." },
    ]);
    expect(store.installPendingUpdate).toHaveBeenCalledTimes(1);
    expect(progress).toEqual([[100, 200]]);
  });

  it("listGitTags resolves tag, commit, and date", async () => {
    const svc = makeService(makeStore().store);
    execFileMock.mockImplementation((_cmd, _args, _options, callback) => {
      callback(
        null,
        [
          ["v2.8.0", "abc1234567890abcdef", "2026-01-15T10:00:00+00:00"].join("\0"),
          ["v2.7.0", "fedcba0987654321", "2025-06-01T00:00:00+00:00"].join("\0"),
        ].join("\n") + "\n",
        "",
      );
    });

    const tags = await svc.listGitTags();
    expect(tags).toEqual([
      { tag: "v2.8.0", commit: "abc1234567890abcdef", date: "2026-01-15T10:00:00+00:00" },
      { tag: "v2.7.0", commit: "fedcba0987654321", date: "2025-06-01T00:00:00+00:00" },
    ]);
    expect(execFileMock).toHaveBeenCalledWith(
      "git",
      ["for-each-ref", "refs/tags", "--format=%(refname:short)%00%(objectname)%00%(committerdate:iso-strict)"],
      { cwd: "/repo", encoding: "utf8" },
      expect.any(Function),
    );
  });

  it("listGitTags returns an empty list without git or without tags", async () => {
    const svc = makeService(makeStore().store);

    execFileMock.mockImplementation((_cmd, _args, _options, callback) => {
      callback(new Error("not a git repository"), "", "");
    });
    expect(await svc.listGitTags()).toEqual([]);

    execFileMock.mockImplementation((_cmd, _args, _options, callback) => {
      callback(null, "", "");
    });
    expect(await svc.listGitTags()).toEqual([]);
  });
});

describe("versioning IPC", () => {
  it("serves versions from the trusted app frame and rejects untrusted senders", async () => {
    const svc = new VersionService(() => "2.7.0", "/repo", null);
    svc.recordVersion({ version: "2.8.0", downloadUrl: "https://example.test/x" });

    registerVersionIpc(() => svc, () => null, () => undefined);

    expect(ipcHandlers.has("versions:list")).toBe(true);
    expect(ipcHandlers.has("versions:get")).toBe(true);
    expect(ipcHandlers.has("versions:restore")).toBe(true);
    expect(ipcHandlers.has("versions:git-tags")).toBe(true);
    expect(ipcHandlers.has("versions:open-window")).toBe(true);

    const mainFrame = { url: "app://notebooks/" };
    const trustedEvent = { senderFrame: mainFrame, sender: { mainFrame } } as never;

    const listHandler = ipcHandlers.get("versions:list")!;
    await expect(listHandler(trustedEvent)).resolves.toEqual(
      expect.arrayContaining([expect.objectContaining({ version: "2.8.0", isCurrent: false })]),
    );

    const getHandler = ipcHandlers.get("versions:get")!;
    await expect(getHandler(trustedEvent, "2.8.0")).resolves.toMatchObject({ version: "2.8.0" });
    await expect(getHandler(trustedEvent, "nope")).resolves.toBeNull();

    const untrustedEvent = {
      senderFrame: { url: "https://evil.example/" },
      sender: { mainFrame: { url: "https://evil.example/" } },
    } as never;
    await expect(listHandler(untrustedEvent)).rejects.toThrow(/Untrusted/);
    await expect(getHandler(untrustedEvent, "2.8.0")).rejects.toThrow(/Untrusted/);
  });
});
