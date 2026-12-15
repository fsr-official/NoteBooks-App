import { extname } from "node:path";
import { createHash } from "node:crypto";
import { getGitHubToken } from "./github-oauth.js";
import type { NoteSource } from "./note-source.js";
import type {
  DesktopNoteSnapshot,
  ServerNoteContent,
  ServerNoteIdentity,
} from "../shared/contracts.js";

const GITHUB_API = "https://api.github.com";
const MAX_NOTE_BYTES = 2 * 1024 * 1024;

const NOTE_EXTENSIONS = new Set([".md", ".markdown", ".mdx"]);

function contentTypeFor(path: string): string {
  const ext = extname(path).toLowerCase();
  if (NOTE_EXTENSIONS.has(ext)) return "text/markdown; charset=utf-8";
  if (ext === ".pdf") return "application/pdf";
  return "text/plain; charset=utf-8";
}

function isSafeRelativePath(value: string): boolean {
  return value.length > 0
    && value.length <= 2048
    && !value.startsWith("/")
    && !value.includes("\\")
    && !value.includes("\0")
    && value.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

async function requireToken(): Promise<string> {
  const token = await getGitHubToken();
  if (!token) {
    throw new Error("Not authenticated with GitHub. Store a GitHub access token first.");
  }
  return token;
}

async function githubJson<T>(token: string, path: string, init: RequestInit = {}): Promise<T> {
  const url = new URL(path, GITHUB_API);
  const headers = new Headers({
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "NoteBooks/1.0",
  });
  if (init.headers) {
    for (const [key, value] of new Headers(init.headers)) headers.set(key, String(value));
  }
  const response = await fetch(url.toString(), {
    ...init,
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status === 401) throw new Error("GitHub access token is invalid or revoked.");
  if (response.status === 403) throw new Error("GitHub access token lacks permission for this repository.");
  if (response.status === 404) throw new Error("GitHub resource was not found.");
  if (!response.ok) {
    throw new Error(`GitHub API request failed (${response.status}).`);
  }
  return (await response.json()) as T;
}

export class RemoteNoteSource implements NoteSource {
  readonly kind = "remote" as const;
  private owner: string | null = null;
  private repo: string | null = null;
  private defaultBranch: string | null = null;

  configure(owner: string, repo: string): void {
    if (!/^[\w.-]{1,100}$/.test(owner) || !/^[\w.-]{1,100}$/.test(repo)) {
      throw new Error("Invalid GitHub repository owner or name.");
    }
    this.owner = owner;
    this.repo = repo;
    this.defaultBranch = null;
  }

  configured(): boolean {
    return this.owner !== null && this.repo !== null;
  }

  private requireRepo(): { owner: string; repo: string } {
    if (!this.owner || !this.repo) {
      throw new Error("Remote notes are not configured with a GitHub repository.");
    }
    return { owner: this.owner, repo: this.repo };
  }

  private async getDefaultBranch(token: string, owner: string, repo: string): Promise<string> {
    if (this.defaultBranch) return this.defaultBranch;
    const meta = await githubJson<{ default_branch: string }>(token, `/repos/${owner}/${repo}`);
    this.defaultBranch = meta.default_branch;
    return this.defaultBranch;
  }

  private resolveIdentity(identity: string | ServerNoteIdentity): ServerNoteIdentity {
    if (typeof identity === "string") {
      throw new Error("Remote notes require a repository identity (owner, repo, path).");
    }
    if (!isSafeRelativePath(identity.path)) {
      throw new Error("Invalid remote note path.");
    }
    return identity;
  }

  async list(): Promise<ServerNoteIdentity[]> {
    const token = await requireToken();
    const { owner, repo } = this.requireRepo();
    const defaultBranch = await this.getDefaultBranch(token, owner, repo);
    const tree = await githubJson<{ tree: Array<{ path: string; type: string; size?: number }> }>(
      token,
      `/repos/${owner}/${repo}/git/trees/${encodeURIComponent(defaultBranch)}?recursive=1`,
    );
    const identities: ServerNoteIdentity[] = [];
    for (const entry of tree.tree ?? []) {
      if (entry.type !== "blob") continue;
      if (!NOTE_EXTENSIONS.has(extname(entry.path).toLowerCase())) continue;
      if (!isSafeRelativePath(entry.path)) continue;
      identities.push({ owner, repo, path: entry.path });
    }
    identities.sort((left, right) => left.path.localeCompare(right.path));
    return identities;
  }

  async read(identity: string | ServerNoteIdentity): Promise<ServerNoteContent> {
    const id = this.resolveIdentity(identity);
    const token = await requireToken();
    const { owner, repo } = this.requireRepo();
    const branch = await this.getDefaultBranch(token, owner, repo);
    const data = await githubJson<{ content: string; encoding: string; sha: string }>(
      token,
      `/repos/${owner}/${repo}/contents/${encodeURIComponent(id.path)}?ref=${encodeURIComponent(branch)}`,
    );
    if (data.encoding !== "base64") {
      throw new Error("GitHub returned an unexpected file encoding.");
    }
    const content = Buffer.from(data.content, "base64").toString("utf8");
    if (Buffer.byteLength(content, "utf8") > MAX_NOTE_BYTES) {
      throw new Error("Remote note exceeds the supported size limit.");
    }
    return {
      ...id,
      content,
      contentType: contentTypeFor(id.path),
      branch,
      fileSha: data.sha,
      contentSha256: createHash("sha256").update(content, "utf8").digest("hex"),
    };
  }

  async write(
    identity: string | ServerNoteIdentity,
    content: string,
  ): Promise<ServerNoteContent> {
    const id = this.resolveIdentity(identity);
    if (typeof content !== "string" || Buffer.byteLength(content, "utf8") > MAX_NOTE_BYTES) {
      throw new Error("Remote note content exceeds the supported size limit.");
    }
    const token = await requireToken();
    const { owner, repo } = this.requireRepo();
    const branch = await this.getDefaultBranch(token, owner, repo);
    const pathParam = encodeURIComponent(id.path);

    // Conflict detection: include the current file SHA so GitHub rejects the write
    // if the file was modified by another client between read and write.
    let currentSha: string | undefined;
    try {
      const current = await githubJson<{ sha: string }>(
        token,
        `/repos/${owner}/${repo}/contents/${pathParam}?ref=${encodeURIComponent(branch)}`,
      );
      currentSha = current.sha;
    } catch (error) {
      if ((error as Error).message === "GitHub resource was not found.") {
        currentSha = undefined;
      } else {
        throw error;
      }
    }

    const body: Record<string, unknown> = {
      message: `Update ${id.path}`,
      content: Buffer.from(content, "utf8").toString("base64"),
      branch,
    };
    if (currentSha) body.sha = currentSha;

    const response = await fetch(
      new URL(`/repos/${owner}/${repo}/contents/${pathParam}`, GITHUB_API).toString(),
      {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "NoteBooks/1.0",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      },
    );
    if (response.status === 409) {
      throw new Error("The remote note was modified by another client; re-read and retry (conflict).");
    }
    if (!response.ok) {
      throw new Error(`GitHub API request failed (${response.status}).`);
    }
    const result = (await response.json() as unknown) as {
      content?: { sha?: string };
      commit?: { sha?: string };
    };
    const fileSha = result.content?.sha ?? result.commit?.sha ?? "";
    return {
      ...id,
      content,
      contentType: contentTypeFor(id.path),
      branch,
      fileSha,
      contentSha256: createHash("sha256").update(content, "utf8").digest("hex"),
    };
  }

  async history(identity: string | ServerNoteIdentity): Promise<DesktopNoteSnapshot[]> {
    const id = this.resolveIdentity(identity);
    const token = await requireToken();
    const { owner, repo } = this.requireRepo();
    const commits = await githubJson<Array<{
      sha: string;
      commit: { author: { date: string } };
    }>>(
      token,
      `/repos/${owner}/${repo}/commits?path=${encodeURIComponent(id.path)}&per_page=100`,
    );
    const noteId = createHash("sha256").update(`notebooks-remote-v1:${owner}/${repo}/${id.path}`).digest("hex");
    return commits.map((commit) => ({
      id: commit.sha,
      noteId,
      createdAt: commit.commit.author.date,
      path: id.path,
    }));
  }
}
