import { createHash, randomUUID } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { app, dialog, shell, type BrowserWindow, type OpenDialogOptions } from "electron";
import type {
  DesktopLocalNote,
  DesktopLocalNoteContent,
  DesktopLocalPdf,
  DesktopNoteSnapshot,
  NoteFileChange,
  ServerNoteContent,
  ServerNoteIdentity,
} from "../shared/contracts.js";
import type { NoteSource } from "./note-source.js";

const ROOT_DIRECTORY = "notebooks-local-roots";
const STATE_FILE = "desktop-local-roots.json";
const HISTORY_DIRECTORY = "local-note-history";
const MAX_NOTE_BYTES = 2 * 1024 * 1024;
const PDF_WARN_BYTES = 50 * 1024 * 1024;
const MAX_PDF_BYTES = 100 * 1024 * 1024;
const MAX_SCAN_FILES = 20_000;
const MAX_SNAPSHOTS_PER_NOTE = 100;
const MAX_HISTORY_BYTES = 100 * 1024 * 1024;
const NOTE_EXTENSIONS = new Set([".md", ".markdown", ".mdx"]);
const ALLOWED_EXTENSIONS = new Set([...NOTE_EXTENSIONS, ".pdf"]);

interface RootLink {
  name: string;
  target: string;
}

interface SnapshotRecord extends DesktopNoteSnapshot {
  content: string;
}

interface WatchedFolder {
  folder: string;
  rootName: string;
  rootTarget: string;
}

function isWithinTarget(target: string, absolutePath: string): boolean {
  const path = relative(target, absolutePath);
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

function isSafeRelativePath(path: string): boolean {
  return path.length > 0
    && path.length <= 2048
    && !path.startsWith("/")
    && !path.includes("\\")
    && !path.includes("\0")
    && path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

function noteId(relativePath: string): string {
  return createHash("sha256").update(`notebooks-local-v1:${relativePath}`).digest("hex");
}

function titleFor(path: string): string {
  return basename(path, extname(path));
}

function toPosix(path: string): string {
  return path.split(sep).join("/");
}

type PdfSizeVerdict =
  | { kind: "allow" }
  | { kind: "warn"; bytes: number }
  | { kind: "block"; bytes: number };

function pdfSizeVerdict(size: number): PdfSizeVerdict {
  if (size > MAX_PDF_BYTES) return { kind: "block", bytes: size };
  if (size > PDF_WARN_BYTES) return { kind: "warn", bytes: size };
  return { kind: "allow" };
}

/** Audit log entry for every PDF size check performed before opening a local PDF. */
function logPdfSizeCheck(absolutePath: string, size: number, verdict: PdfSizeVerdict): void {
  console.log(
    "[notebooks:pdf-size-guard]",
    JSON.stringify({
      path: absolutePath,
      sizeBytes: size,
      sizeMb: Number((size / (1024 * 1024)).toFixed(2)),
      verdict: verdict.kind,
    }),
  );
}

/** Thrown when a PDF is over the 100 MB block limit and a user-facing error dialog has already been shown. */
export class PdfSizeBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PdfSizeBlockedError";
  }
}

export class LocalNoteSource implements NoteSource {
  readonly kind = "local" as const;
  private roots = new Map<string, string>();
  private watcher: FSWatcher[] = [];
  private watchGeneration = 0;
  private watchTimer: NodeJS.Timeout | null = null;
  onChange: ((change: NoteFileChange) => void) | null = null;
  private readonly statePath = join(app.getPath("userData"), STATE_FILE);
  private readonly rootDirectory = join(app.getPath("userData"), ROOT_DIRECTORY);
  private readonly historyPath = join(app.getPath("userData"), HISTORY_DIRECTORY);

  constructor(private readonly getWindow: () => BrowserWindow | null) {}

  async initialize(): Promise<void> {
    await mkdir(this.rootDirectory, { recursive: true });
    try {
      const state = JSON.parse(await readFile(this.statePath, "utf8")) as RootLink[];
      if (Array.isArray(state)) {
        for (const entry of state) {
          try {
            const canonical = await realpath(entry.target);
            if ((await stat(canonical)).isDirectory()) {
              this.roots.set(entry.name, canonical);
            }
          } catch {
            // Root target no longer available; skip it.
          }
        }
      }
    } catch {
      // No state yet.
    }
    this.refreshWatcher();
  }

  async listRoots(): Promise<Array<{ name: string; target: string }>> {
    return [...this.roots.entries()].map(([name, target]) => ({ name, target }));
  }

  async addFolder(): Promise<void> {
    const options: OpenDialogOptions = {
      title: "Choose a local notes folder",
      properties: ["openDirectory"],
    };
    const window = this.getWindow();
    const selection = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options);
    if (selection.canceled || !selection.filePaths[0]) return;
    const target = await realpath(selection.filePaths[0]);
    if (!(await stat(target)).isDirectory()) throw new Error("The selected notes path is not a folder.");
    const name = this.uniqueFolderName(basename(target));
    const symlinkPath = join(this.rootDirectory, name);
    await mkdir(this.rootDirectory, { recursive: true });
    try {
      await symlink(target, symlinkPath);
    } catch {
      throw new Error("Could not create a local notes folder link.");
    }
    this.roots.set(name, target);
    await this.persistRoots();
    this.refreshWatcher();
  }

  /** Backward-compatible alias for `addFolder`. */
  chooseRoot(): Promise<void> {
    return this.addFolder();
  }

  async removeFolder(name: string): Promise<void> {
    if (!this.roots.has(name)) throw new Error("Local notes folder is not tracked.");
    const symlinkPath = join(this.rootDirectory, name);
    await unlink(symlinkPath).catch(() => undefined);
    this.roots.delete(name);
    await this.persistRoots();
    this.refreshWatcher();
  }

  private uniqueFolderName(desired: string): string {
    let name = desired;
    let counter = 1;
    while (this.roots.has(name)) {
      name = `${desired} (${counter})`;
      counter += 1;
    }
    return name;
  }

  private async persistRoots(): Promise<void> {
    await mkdir(app.getPath("userData"), { recursive: true });
    const entries = [...this.roots.entries()].map(([name, target]) => ({ name, target }));
    const temporary = `${this.statePath}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify(entries), { flag: "w" });
    await rename(temporary, this.statePath);
  }

  async list(): Promise<DesktopLocalNote[]> {
    return (await this.listEntries("notes")).map(({ path, id }) => ({
      id,
      path,
      title: titleFor(path),
    }));
  }

  async listPdfs(): Promise<DesktopLocalPdf[]> {
    return (await this.listEntries("pdf")).map(({ path, id }) => ({
      id,
      path,
      title: titleFor(path),
    }));
  }

  async read(identity: string | ServerNoteIdentity): Promise<DesktopLocalNoteContent | ServerNoteContent> {
    if (typeof identity !== "string") throw new Error("Local notes do not support server identities.");
    const id = identity;
    const entry = await this.findById(id, "notes");
    const content = await readFile(entry.absolutePath);
    if (content.byteLength > MAX_NOTE_BYTES) throw new Error("Local note exceeds the supported size limit.");
    return { id, path: entry.path, title: titleFor(entry.path), content: content.toString("utf8") };
  }

  async write(
    identity: string | ServerNoteIdentity,
    content: string,
  ): Promise<DesktopLocalNoteContent> {
    if (typeof identity !== "string") throw new Error("Local notes do not support server identities.");
    const id = identity;
    if (typeof content !== "string" || Buffer.byteLength(content, "utf8") > MAX_NOTE_BYTES) {
      throw new Error("Local note content exceeds the supported size limit.");
    }
    const entry = await this.findById(id, "notes");
    const before = await readFile(entry.absolutePath, "utf8");
    if (before !== content) await this.createSnapshot(entry.path, id, before);
    await this.atomicWrite(entry.absolutePath, content);
    this.emitChange({ path: entry.path, kind: "changed" });
    return { id, path: entry.path, title: titleFor(entry.path), content };
  }

  private async resolveNotePath(relativePath: string): Promise<{
    target: string;
    absolutePath: string;
    segments: string[];
  }> {
    if (!isSafeRelativePath(relativePath)) throw new Error("Invalid local note path.");
    const [rootName, ...restSegments] = relativePath.split("/");
    if (!rootName || restSegments.length === 0) {
      throw new Error("A local note path must include a folder and a file name.");
    }
    const target = this.roots.get(rootName);
    if (!target) throw new Error("Local note folder is no longer tracked.");
    let current = target;
    for (const segment of restSegments.slice(0, -1)) {
      current = join(current, segment);
      const info = await lstat(current);
      if (info.isSymbolicLink()) throw new Error("Symbolic links are not allowed inside local notes folders.");
    }
    const absolutePath = join(target, ...restSegments);
    return { target, absolutePath, segments: restSegments };
  }

  async createNote(relativePath: string, content: string): Promise<DesktopLocalNoteContent> {
    if (typeof content !== "string" || Buffer.byteLength(content, "utf8") > MAX_NOTE_BYTES) {
      throw new Error("Local note content exceeds the supported size limit.");
    }
    const { absolutePath } = await this.resolveNotePath(relativePath);
    const info = await stat(absolutePath).catch(() => null);
    if (info) throw new Error("A local note with this path already exists.");
    const parent = join(absolutePath, "..");
    await mkdir(parent, { recursive: true });
    await this.atomicWrite(absolutePath, content);
    this.emitChange({ path: relativePath, kind: "added" });
    return {
      id: noteId(relativePath),
      path: relativePath,
      title: titleFor(relativePath),
      content,
    };
  }

  async removeNote(relativePath: string): Promise<void> {
    const { absolutePath } = await this.resolveNotePath(relativePath);
    const info = await stat(absolutePath).catch(() => null);
    if (!info || !info.isFile()) throw new Error("Local note was not found.");
    await rm(absolutePath, { force: true });
    this.emitChange({ path: relativePath, kind: "removed" });
  }

  async openPdf(id: string): Promise<void> {
    const entry = await this.findById(id, "pdf");
    const info = await stat(entry.absolutePath);
    await this.enforcePdfGuard(entry.absolutePath, info.size);
    const error = await shell.openPath(entry.absolutePath);
    if (error) throw new Error("The system could not open this local PDF.");
  }

  async choosePdf(): Promise<void> {
    const roots = await this.listRoots();
    if (roots.length === 0) throw new Error("Add a local notes folder first.");
    const options: OpenDialogOptions = {
      title: "Open a PDF from a local notes folder",
      defaultPath: roots[0]!.target,
      properties: ["openFile"],
      filters: [{ name: "PDF documents", extensions: ["pdf"] }],
    };
    const window = this.getWindow();
    const selection = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options);
    if (selection.canceled || !selection.filePaths[0]) return;

    const selectedPath = resolve(selection.filePaths[0]);
    const targets = roots.map((r) => r.target);
    if (!targets.some((target) => isWithinTarget(target, selectedPath))) {
      throw new Error("Choose a PDF inside one of the local notes folders.");
    }
    const containing = roots.find((r) => isWithinTarget(r.target, selectedPath));
    if (!containing) throw new Error("Choose a PDF inside one of the local notes folders.");
    const rel = toPosix(relative(containing.target, selectedPath));
    if (!isSafeRelativePath(rel) || extname(rel).toLowerCase() !== ".pdf") {
      throw new Error("The selected file is not a supported local PDF.");
    }
    let current = containing.target;
    for (const segment of rel.split("/")) {
      current = join(current, segment);
      if ((await lstat(current)).isSymbolicLink()) {
        throw new Error("Symbolic links are not allowed for local PDFs.");
      }
    }
    const canonical = await realpath(selectedPath);
    if (!targets.some((target) => isWithinTarget(target, canonical))) {
      throw new Error("Choose a PDF inside one of the local notes folders.");
    }
    const info = await stat(canonical);
    if (!info.isFile()) {
      throw new Error("The selected path is not a file.");
    }
    await this.enforcePdfGuard(canonical, info.size);
    const error = await shell.openPath(canonical);
    if (error) throw new Error("The system could not open this local PDF.");
  }

  /** Applies the warn-at-50 MB / block-at-100 MB PDF size guard and records an audit log entry. */
  private async enforcePdfGuard(absolutePath: string, size: number): Promise<void> {
    const verdict = pdfSizeVerdict(size);
    logPdfSizeCheck(absolutePath, size, verdict);
    if (verdict.kind === "block") {
      const window = this.getWindow();
      await dialog.showMessageBox(window!, {
        type: "error",
        title: "Cannot open PDF",
        message: "This PDF is too large to open.",
        detail: `“${basename(absolutePath)}” is ${(size / (1024 * 1024)).toFixed(1)} MB and exceeds the 100 MB size limit.`,
        buttons: ["OK"],
      });
      throw new PdfSizeBlockedError("PDF exceeds the supported size limit.");
    }
    if (verdict.kind === "warn" && !(await this.confirmPdfOpen(absolutePath, size))) {
      throw new Error("Opening the PDF was cancelled.");
    }
  }

  /** Shows the 50 MB–100 MB warning dialog and returns true only when the user confirms. */
  private async confirmPdfOpen(absolutePath: string, size: number): Promise<boolean> {
    const window = this.getWindow();
    const { response } = await dialog.showMessageBox(window!, {
      type: "warning",
      title: "Large PDF",
      message: "This PDF is larger than 50 MB.",
      detail: `“${basename(absolutePath)}” is ${(size / (1024 * 1024)).toFixed(1)} MB and may be slow to open. Continue?`,
      buttons: ["Open PDF", "Cancel"],
      cancelId: 1,
      defaultId: 0,
    });
    return response === 0;
  }

  async listSnapshots(id: string): Promise<DesktopNoteSnapshot[]> {
    const entry = await this.findById(id, "notes");
    const files = await readdir(this.historyPath).catch(() => []);
    const snapshots: DesktopNoteSnapshot[] = [];
    for (const filename of files.filter((name) => name.endsWith(".json"))) {
      try {
        const record = JSON.parse(await readFile(join(this.historyPath, filename), "utf8")) as SnapshotRecord;
        if (
          record.noteId === id
          && record.path === entry.path
          && typeof record.createdAt === "string"
          && typeof record.content === "string"
        ) {
          snapshots.push({
            id: record.id,
            noteId: record.noteId,
            createdAt: record.createdAt,
            path: record.path,
          });
        }
      } catch {
        // Ignore partial or obsolete device-only history entries.
      }
    }
    return snapshots.sort((left, right) => right.createdAt.localeCompare(left.createdAt)).slice(0, 100);
  }

  async history(identity: string | ServerNoteIdentity): Promise<DesktopNoteSnapshot[]> {
    if (typeof identity !== "string") {
      throw new Error("Local note history requires a local note identifier.");
    }
    return this.listSnapshots(identity);
  }

  async restoreSnapshot(snapshotId: string): Promise<DesktopLocalNoteContent> {
    if (!/^[\da-f-]{36}$/i.test(snapshotId)) throw new Error("Invalid snapshot identifier.");
    const record = JSON.parse(
      await readFile(join(this.historyPath, `${snapshotId}.json`), "utf8"),
    ) as SnapshotRecord;
    if (
      record.id !== snapshotId
      || typeof record.noteId !== "string"
      || typeof record.path !== "string"
      || typeof record.content !== "string"
      || Buffer.byteLength(record.content, "utf8") > MAX_NOTE_BYTES
    ) throw new Error("The local snapshot is invalid.");
    const entry = await this.findById(record.noteId, "notes");
    if (entry.path !== record.path) throw new Error("The local snapshot does not match the selected note.");
    await this.createSnapshot(entry.path, record.noteId, await readFile(entry.absolutePath, "utf8"));
    await this.atomicWrite(entry.absolutePath, record.content);
    this.emitChange({ path: entry.path, kind: "changed" });
    return {
      id: record.noteId,
      path: entry.path,
      title: titleFor(entry.path),
      content: record.content,
    };
  }

  dispose(): void {
    this.clearWatcher();
  }

  private async listEntries(kind: "notes" | "pdf"): Promise<Array<{ id: string; path: string; absolutePath: string }>> {
    const result: Array<{ id: string; path: string; absolutePath: string }> = [];
    let visited = 0;
    for (const [name, target] of [...this.roots.entries()]) {
      const pending = [target];
      while (pending.length > 0 && visited < MAX_SCAN_FILES) {
        const directory = pending.pop();
        if (!directory) continue;
        const children = await readdir(directory, { withFileTypes: true }).catch(() => []);
        for (const child of children) {
          if (++visited > MAX_SCAN_FILES || child.name.startsWith(".")) continue;
          const absolutePath = join(directory, child.name);
          if (child.isSymbolicLink()) continue;
          if (child.isDirectory()) {
            pending.push(absolutePath);
            continue;
          }
          if (!child.isFile()) continue;
          const extension = extname(child.name).toLowerCase();
          if (kind === "notes" ? !NOTE_EXTENSIONS.has(extension) : extension !== ".pdf") continue;
          const path = toPosix(`${name}/${relative(target, absolutePath)}`);
          if (!isSafeRelativePath(path)) continue;
          result.push({ id: noteId(path), path, absolutePath });
        }
      }
    }
    return result.sort((left, right) => left.path.localeCompare(right.path));
  }

  private async findById(id: string, kind: "notes" | "pdf") {
    if (typeof id !== "string" || !/^[\da-f]{64}$/.test(id)) throw new Error("Invalid local note identifier.");
    const entry = (await this.listEntries(kind)).find((candidate) => candidate.id === id);
    if (!entry || !isSafeRelativePath(entry.path)) throw new Error("Local note was not found in any tracked folder.");
    const [rootName] = entry.path.split("/");
    if (!rootName) throw new Error("Local note was not found in any tracked folder.");
    const target = this.roots.get(rootName);
    if (!target) throw new Error("Local note folder is no longer tracked.");
    let current = target;
    const segments = entry.path.split("/").slice(1);
    for (const segment of segments) {
      current = join(current, segment);
      const info = await lstat(current);
      if (info.isSymbolicLink()) throw new Error("Symbolic links are not allowed inside local notes folders.");
    }
    const canonical = await realpath(current);
    if (!isWithinTarget(target, canonical) || !(await stat(canonical)).isFile()) {
      throw new Error("Local note path is outside its tracked folder.");
    }
    const info = await stat(canonical);
    if (kind === "notes" && info.size > MAX_NOTE_BYTES) {
      throw new Error("Local file exceeds the supported size limit.");
    }
    return { ...entry, absolutePath: canonical };
  }

  private async createSnapshot(path: string, id: string, content: string): Promise<void> {
    await mkdir(this.historyPath, { recursive: true });
    const record: SnapshotRecord = {
      id: randomUUID(),
      noteId: id,
      createdAt: new Date().toISOString(),
      path,
      content,
    };
    const destination = join(this.historyPath, `${record.id}.json`);
    const temporary = `${destination}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify(record), { flag: "wx" });
    await rename(temporary, destination);
    await this.trimHistory(id);
  }

  private async trimHistory(noteIdValue: string): Promise<void> {
    const files = await readdir(this.historyPath).catch(() => []);
    const records: Array<{ path: string; noteId: string; createdAt: string; size: number }> = [];
    for (const filename of files.filter((name) => name.endsWith(".json"))) {
      const path = join(this.historyPath, filename);
      try {
        const [record, info] = await Promise.all([
          readFile(path, "utf8").then((value) => JSON.parse(value) as SnapshotRecord),
          stat(path),
        ]);
        if (typeof record.noteId === "string" && typeof record.createdAt === "string") {
          records.push({ path, noteId: record.noteId, createdAt: record.createdAt, size: info.size });
        }
      } catch {
        // Ignore invalid history entries.
      }
    }
    records.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
    let totalBytes = records.reduce((sum, record) => sum + record.size, 0);
    const remove = new Set<string>();
    let noteCount = records.filter((record) => record.noteId === noteIdValue).length;
    for (const record of records) {
      if (noteCount <= MAX_SNAPSHOTS_PER_NOTE) break;
      if (record.noteId !== noteIdValue) continue;
      remove.add(record.path);
      totalBytes -= record.size;
      noteCount -= 1;
    }
    for (const record of records) {
      if (totalBytes <= MAX_HISTORY_BYTES) break;
      if (remove.has(record.path)) continue;
      remove.add(record.path);
      totalBytes -= record.size;
    }
    await Promise.all([...remove].map((path) => rm(path, { force: true })));
  }

  private async atomicWrite(target: string, content: string): Promise<void> {
    const temporary = join(
      resolve(target, ".."),
      `.${basename(target)}.${randomUUID()}.tmp`,
    );
    try {
      await writeFile(temporary, content, { encoding: "utf8", flag: "wx" });
      await rename(temporary, target);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  private refreshWatcher(): void {
    this.clearWatcher();
    const generation = this.watchGeneration;
    void (async () => {
      const folders: WatchedFolder[] = [];
      for (const [rootName, rootTarget] of this.roots) {
        folders.push({ folder: rootTarget, rootName, rootTarget });
      }
      const watchers: FSWatcher[] = [];
      while (folders.length > 0 && folders.length < MAX_SCAN_FILES) {
        if (generation !== this.watchGeneration) break;
        const folder = folders.pop();
        if (!folder) continue;
        const entries = await readdir(folder.folder, { withFileTypes: true }).catch(() => []);
        for (const entry of entries) {
          if (entry.isDirectory() && !entry.isSymbolicLink() && !entry.name.startsWith(".")) {
            folders.push({ folder: join(folder.folder, entry.name), rootName: folder.rootName, rootTarget: folder.rootTarget });
          }
        }
        try {
          watchers.push(watch(folder.folder, (_event, filename) => {
            const name = filename?.toString();
            const extension = extname(name ?? "").toLowerCase();
            if (ALLOWED_EXTENSIONS.has(extension) && name) {
              this.emitChange({ path: `${folder.rootName}/${toPosix(relative(folder.rootTarget, join(folder.folder, name)))}`, kind: "unknown" });
            }
            if (this.watchTimer) clearTimeout(this.watchTimer);
            this.watchTimer = setTimeout(() => this.refreshWatcher(), 220);
          }));
        } catch {
          // A folder that cannot be watched remains safely readable.
        }
      }
      if (generation !== this.watchGeneration) {
        for (const watcher of watchers) watcher.close();
        return;
      }
      this.watcher = watchers;
    })().catch(() => undefined);
  }

  private clearWatcher(): void {
    this.watchGeneration += 1;
    for (const watcher of this.watcher) watcher.close();
    this.watcher = [];
    if (this.watchTimer) clearTimeout(this.watchTimer);
    this.watchTimer = null;
  }

  private emitChange(change: NoteFileChange): void {
    this.onChange?.(change);
  }

  async getRootPath(): Promise<string> {
    const roots = await this.listRoots();
    if (roots.length === 0) throw new Error("No local notes folders are tracked.");
    return roots[0]!.target;
  }
}
