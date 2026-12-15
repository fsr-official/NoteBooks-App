import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tokenState = vi.hoisted(() => ({
  value: null as string | null,
}));

// Mock the token store that remote-source depends on.
vi.mock("../src/main/github-oauth.js", () => ({
  getGitHubToken: vi.fn(async () => tokenState.value),
}));

const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);

async function loadRemoteSource() {
  vi.resetModules();
  vi.stubEnv("NOTEBOOKS_GITHUB_CLIENT_ID", "test-client-id");
  const mod = await import("../src/main/remote-source.js");
  return { RemoteNoteSource: mod.RemoteNoteSource };
}

const owner = "test-owner";
const repo = "test-repo";
const path = "notes/lesson.md";
const identity = { owner, repo, path };
const token = "ghp_testtoken123";
const sha = "a".repeat(40);
const branch = "main";
const content = "# Lesson\n";

function metaUrl() {
  return `https://api.github.com/repos/${owner}/${repo}`;
}
function treeUrl(branchName: string) {
  return `https://api.github.com/repos/${owner}/${repo}/git/trees/${encodeURIComponent(branchName)}?recursive=1`;
}
function contentsUrl(filePath: string, ref: string) {
  return `https://api.github.com/repos/${owner}/${repo}/contents/${encodeURIComponent(filePath)}?ref=${encodeURIComponent(ref)}`;
}
function putContentsUrl(filePath: string) {
  return `https://api.github.com/repos/${owner}/${repo}/contents/${encodeURIComponent(filePath)}`;
}
function commitsUrl(filePath: string) {
  return `https://api.github.com/repos/${owner}/${repo}/commits?path=${encodeURIComponent(filePath)}&per_page=100`;
}

// Each matched URL gets a fresh Response on every call (Response bodies are
// single-use). Handlers receive the RequestInit so they can inspect the body.
function registerRoutes(entries: Array<[string, (init?: RequestInit) => Response]>): void {
  const handlers: Record<string, (init?: RequestInit) => Response> = {};
  for (const [url, fn] of entries) handlers[url] = fn;
  fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const handler = handlers[String(input)];
    if (!handler) return new Response("unexpected: " + String(input), { status: 500 });
    return handler(init);
  });
}

function meta(branchName: string = branch): Response {
  return Response.json({ default_branch: branchName });
}

beforeEach(async () => {
  tokenState.value = token;
  fetchMock.mockReset();
});

afterEach(async () => {
  vi.unstubAllEnvs();
});

describe("remote note source (GitHub)", () => {
  it("requires configuration before any operation", async () => {
    const { RemoteNoteSource } = await loadRemoteSource();
    const source = new RemoteNoteSource();
    await expect(source.list()).rejects.toThrow("not configured");
    await expect(source.read(identity)).rejects.toThrow("not configured");
    await expect(source.write(identity, content)).rejects.toThrow("not configured");
    await expect(source.history(identity)).rejects.toThrow("not configured");
  });

  it("rejects invalid owner/repo in configure", async () => {
    const { RemoteNoteSource } = await loadRemoteSource();
    const source = new RemoteNoteSource();
    expect(() => source.configure("../evil", repo)).toThrow("Invalid");
    expect(() => source.configure(owner, "../../evil")).toThrow("Invalid");
    expect(() => source.configure("a b", repo)).toThrow("Invalid");
    expect(() => source.configure(owner, repo)).not.toThrow();
    expect(source.configured()).toBe(true);
  });

  it("throws when no GitHub token is stored", async () => {
    const { RemoteNoteSource } = await loadRemoteSource();
    const source = new RemoteNoteSource();
    source.configure(owner, repo);
    tokenState.value = null;
    await expect(source.list()).rejects.toThrow("Not authenticated with GitHub");
  });

  it("lists markdown notes from the git tree, skipping non-note blobs", async () => {
    const { RemoteNoteSource } = await loadRemoteSource();
    const source = new RemoteNoteSource();
    source.configure(owner, repo);

    registerRoutes([
      [metaUrl(), () => meta(branch)],
      [treeUrl(branch), () =>
        Response.json({
          tree: [
            { path: "notes/lesson.md", type: "blob", size: 100 },
            { path: "notes/readme.mdx", type: "blob", size: 200 },
            { path: "notes/draft.markdown", type: "blob", size: 50 },
            { path: "notes/image.png", type: "blob", size: 30 },
            { path: "notes/draft.txt", type: "blob", size: 20 },
            { path: "notes/sub", type: "tree", size: 0 },
            { path: "notes/sub/deep.md", type: "blob", size: 10 },
          ],
        })],
    ]);

    const notes = await source.list();
    expect(notes).toEqual([
      { owner, repo, path: "notes/draft.markdown" },
      { owner, repo, path: "notes/lesson.md" },
      { owner, repo, path: "notes/readme.mdx" },
      { owner, repo, path: "notes/sub/deep.md" },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0]![0])).toBe(metaUrl());
  });

  it("reads a note: decodes base64 content, returns metadata and content hash", async () => {
    const { RemoteNoteSource } = await loadRemoteSource();
    const source = new RemoteNoteSource();
    source.configure(owner, repo);

    const encoded = Buffer.from(content, "utf8").toString("base64");
    registerRoutes([
      [metaUrl(), () => meta(branch)],
      [contentsUrl(path, branch), () =>
        Response.json({ content: encoded, encoding: "base64", sha })],
    ]);

    const result = await source.read(identity);
    expect(result).toMatchObject({
      owner, repo, path, content, branch, fileSha: sha,
      contentType: "text/markdown; charset=utf-8",
    });
    expect(result.contentSha256).toHaveLength(64);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("reads a PDF with the correct content type", async () => {
    const { RemoteNoteSource } = await loadRemoteSource();
    const source = new RemoteNoteSource();
    source.configure(owner, repo);

    const pdfPath = "notes/sheet.pdf";
    const pdfIdentity = { owner, repo, path: pdfPath };
    registerRoutes([
      [metaUrl(), () => meta(branch)],
      [contentsUrl(pdfPath, branch), () =>
        Response.json({ content: "JVBERi0xLjQ=", encoding: "base64", sha })],
    ]);

    const result = await source.read(pdfIdentity);
    expect(result.contentType).toBe("application/pdf");
  });

  it("rejects path traversal in read identity", async () => {
    const { RemoteNoteSource } = await loadRemoteSource();
    const source = new RemoteNoteSource();
    source.configure(owner, repo);
    await expect(
      source.read({ owner, repo, path: "../../etc/passwd" } as never),
    ).rejects.toThrow("Invalid remote note path");
  });

  it("writes a new file without a current SHA", async () => {
    const { RemoteNoteSource } = await loadRemoteSource();
    const source = new RemoteNoteSource();
    source.configure(owner, repo);

    const encoded = Buffer.from(content, "utf8").toString("base64");
    let putBody: string | undefined;
    registerRoutes([
      [metaUrl(), () => meta(branch)],
      [contentsUrl(path, branch), () => new Response("Not Found", { status: 404 })],
      [putContentsUrl(path), (init) => {
        putBody = String(init?.body);
        return Response.json({ content: { sha: "b".repeat(40) }, commit: { sha: "c".repeat(40) } });
      }],
    ]);

    const result = await source.write(identity, content);
    expect(result.fileSha).toBe("b".repeat(40));
    expect(result.content).toBe(content);
    expect(result.contentSha256).toHaveLength(64);
    expect(putBody).toBeDefined();
    const parsed = JSON.parse(putBody!);
    expect(parsed.content).toBe(encoded);
    expect(parsed.branch).toBe(branch);
    expect(parsed.sha).toBeUndefined();
    expect(parsed.message).toBe(`Update ${path}`);
  });

  it("includes current SHA on PUT for existing file (conflict detection)", async () => {
    const { RemoteNoteSource } = await loadRemoteSource();
    const source = new RemoteNoteSource();
    source.configure(owner, repo);

    registerRoutes([
      [metaUrl(), () => meta(branch)],
      [contentsUrl(path, branch), () => Response.json({ sha })],
      [putContentsUrl(path), (init) => {
        const body = JSON.parse(String(init?.body));
        expect(body.sha).toBe(sha);
        return Response.json({ content: { sha: "d".repeat(40) } });
      }],
    ]);

    const result = await source.write(identity, content);
    expect(result.fileSha).toBe("d".repeat(40));
  });

  it("throws a conflict error when GitHub returns 409 on PUT", async () => {
    const { RemoteNoteSource } = await loadRemoteSource();
    const source = new RemoteNoteSource();
    source.configure(owner, repo);

    registerRoutes([
      [metaUrl(), () => meta(branch)],
      [contentsUrl(path, branch), () => Response.json({ sha })],
      [putContentsUrl(path), () => new Response("Conflict", { status: 409 })],
    ]);

    await expect(source.write(identity, content)).rejects.toThrow(
      "modified by another client",
    );
  });

  it("propagates non-404 errors when probing the current file SHA", async () => {
    const { RemoteNoteSource } = await loadRemoteSource();
    const source = new RemoteNoteSource();
    source.configure(owner, repo);

    registerRoutes([
      [metaUrl(), () => meta(branch)],
      [contentsUrl(path, branch), () => new Response("Forbidden", { status: 403 })],
    ]);

    await expect(source.write(identity, content)).rejects.toThrow(
      "lacks permission for this repository",
    );
  });

  it("returns commit history mapped to DesktopNoteSnapshot", async () => {
    const { RemoteNoteSource } = await loadRemoteSource();
    const source = new RemoteNoteSource();
    source.configure(owner, repo);

    registerRoutes([
      [commitsUrl(path), () =>
        Response.json([
          { sha: "c1".repeat(20), commit: { author: { date: "2026-01-01T00:00:00Z" } } },
          { sha: "c2".repeat(20), commit: { author: { date: "2026-02-01T00:00:00Z" } } },
        ])],
    ]);

    const history = await source.history(identity);
    expect(history).toEqual([
      { id: "c1".repeat(20), noteId: expect.stringMatching(/^[0-9a-f]{64}$/), createdAt: "2026-01-01T00:00:00Z", path },
      { id: "c2".repeat(20), noteId: expect.stringMatching(/^[0-9a-f]{64}$/), createdAt: "2026-02-01T00:00:00Z", path },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("maps GitHub 401 to an invalid-token error", async () => {
    const { RemoteNoteSource } = await loadRemoteSource();
    const source = new RemoteNoteSource();
    source.configure(owner, repo);
    registerRoutes([[metaUrl(), () => new Response("Unauthorized", { status: 401 })]]);
    await expect(source.list()).rejects.toThrow("invalid or revoked");
  });

  it("maps GitHub 403 to a permissions error", async () => {
    const { RemoteNoteSource } = await loadRemoteSource();
    const source = new RemoteNoteSource();
    source.configure(owner, repo);
    registerRoutes([[metaUrl(), () => new Response("Forbidden", { status: 403 })]]);
    await expect(source.list()).rejects.toThrow("lacks permission");
  });

  it("maps GitHub 404 to a not-found error", async () => {
    const { RemoteNoteSource } = await loadRemoteSource();
    const source = new RemoteNoteSource();
    source.configure(owner, repo);
    registerRoutes([[metaUrl(), () => new Response("Not Found", { status: 404 })]]);
    await expect(source.list()).rejects.toThrow("not found");
  });

  it("rejects content over the 2 MB limit on write", async () => {
    const { RemoteNoteSource } = await loadRemoteSource();
    const source = new RemoteNoteSource();
    source.configure(owner, repo);
    await expect(source.write(identity, "x".repeat(3 * 1024 * 1024))).rejects.toThrow(
      "exceeds the supported size limit",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("default branch is cached across calls", async () => {
    const { RemoteNoteSource } = await loadRemoteSource();
    const source = new RemoteNoteSource();
    source.configure(owner, repo);

    registerRoutes([
      [metaUrl(), () => meta(branch)],
      [treeUrl(branch), () => Response.json({ tree: [{ path: "notes/a.md", type: "blob", size: 1 }] })],
    ]);

    await source.list();
    await source.list();
    // Only one metadata call despite two list operations.
    const metaCalls = fetchMock.mock.calls.filter(([input]) =>
      String(input) === metaUrl()
    );
    expect(metaCalls).toHaveLength(1);
  });
});
