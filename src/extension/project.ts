import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { AnalyzerSettings } from '../core/analyzer';
import { LitFeatures } from '../core/features';
import { globExcluder } from '../core/glob';
import { compilerOptionsFor, folderEnvironment, isNetworkPath, isSourceFile, LitService, ProjectFiles, SOURCE_EXTENSIONS } from '../core/service';

const SOURCE_GLOB = `**/*{${SOURCE_EXTENSIONS.join(',')}}`;
const MAX_EVENT_SOURCE_FILES = 5000;

/** The extension's settings that the analysis depends on. */
export function readSettings(): AnalyzerSettings & { eventSources: string[] } {
  const config = vscode.workspace.getConfiguration('litScopedElements');
  const clean = (values: unknown) =>
    Array.isArray(values) ? [...new Set(values.filter((v): v is string => typeof v === 'string').map((v) => v.trim()).filter((v) => v.length > 0))] : [];
  return {
    eventHelpers: clean(config.get('eventHelpers', ['fire', 'emit'])),
    searchLibraries: config.get('searchLibraries', false),
    eventSources: clean(config.get('eventSources', [])),
  };
}

/** The workspace's JS/TS files, as the analysis sees them: open editors' text, the disk otherwise. */
class WorkspaceFiles implements ProjectFiles {
  readonly roots = new Set<string>();
  eventSourceFiles: string[] = [];
  private readonly diskVersions = new Map<string, number>();

  fileNames(): string[] {
    const names = new Set(this.roots);
    for (const file of this.eventSourceFiles) names.add(file);
    for (const document of vscode.workspace.textDocuments) {
      if (document.uri.scheme === 'file' && isSourceFile(document.uri.fsPath)) names.add(document.uri.fsPath);
    }
    return [...names];
  }

  version(fileName: string): string {
    const document = openDocument(fileName);
    return document ? `open:${document.version}` : `disk:${this.diskVersions.get(fileName) ?? 0}`;
  }

  read(fileName: string): string | undefined {
    const document = openDocument(fileName);
    if (document) return document.getText();
    try {
      return fs.readFileSync(fileName, 'utf8');
    } catch {
      return undefined;
    }
  }

  changedOnDisk(fileName: string): void {
    this.diskVersions.set(fileName, (this.diskVersions.get(fileName) ?? 0) + 1);
  }
}

function openDocument(fileName: string): vscode.TextDocument | undefined {
  return vscode.workspace.textDocuments.find((d) => d.uri.scheme === 'file' && d.uri.fsPath === fileName);
}

/**
 * The analyzed project: every JS/TS file of the workspace folders (outside `node_modules` and `files.exclude`),
 * the files they import, and the configured event sources.
 */
export class WorkspaceProject implements vscode.Disposable {
  private readonly files = new WorkspaceFiles();
  private service: LitService | undefined;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  /** Fired when the project's files or settings changed: diagnostics and code lenses are refreshed. */
  readonly onDidChange = this.changeEmitter.event;
  private scanning: Promise<void> | undefined;
  /** Counts the scans: a scan overtaken by a newer one (two reloads close together) drops its result. */
  private scanGeneration = 0;
  /** The `node_modules` and `files.exclude` globs of the last reload, for the scan and for files created later. */
  private excludeGlobs: string[] = [];
  private isExcluded: (relativePath: string) => boolean = () => false;

  constructor(private readonly output: vscode.OutputChannel) {
    const watcher = vscode.workspace.createFileSystemWatcher(SOURCE_GLOB);
    this.disposables.push(
      watcher,
      watcher.onDidCreate((uri) => this.fileCreated(uri)),
      watcher.onDidChange((uri) => this.fileChanged(uri)),
      watcher.onDidDelete((uri) => this.fileDeleted(uri)),
      vscode.workspace.onDidCloseTextDocument((d) => this.fileChanged(d.uri)),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.reload()),
      vscode.workspace.onDidGrantWorkspaceTrust(() => this.reload()),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('litScopedElements.eventHelpers') || e.affectsConfiguration('litScopedElements.searchLibraries') || e.affectsConfiguration('litScopedElements.eventSources') || e.affectsConfiguration('files.exclude')) {
          this.reload();
        }
      }),
    );
    this.reload();
  }

  /** The features of the current state of the project. */
  features(): LitFeatures | undefined {
    try {
      return this.service?.features();
    } catch (error) {
      this.output.appendLine(`Analysis failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
      return undefined;
    }
  }

  /** Rebuilds the project: settings, compiler options, file list. */
  reload(): void {
    const settings = readSettings();
    const folders = (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file').map((f) => f.uri.fsPath);
    const sourceRoots = resolveEventSources(settings.eventSources, folders[0], vscode.workspace.isTrusted, this.output);
    this.files.eventSourceFiles = listSourceFiles(sourceRoots);
    this.service?.dispose();
    this.service = new LitService({
      files: this.files,
      compilerOptions: compilerOptionsFor(folders[0], settings.searchLibraries),
      currentDirectory: folders[0] ?? os.homedir(),
      settings,
      environment: folderEnvironment(folders, sourceRoots),
      settingsKey: JSON.stringify({ settings, sourceRoots }),
    });
    const excluded = Object.entries(vscode.workspace.getConfiguration('files').get<Record<string, boolean>>('exclude') ?? {})
      .filter(([, on]) => on === true)
      .map(([glob]) => glob);
    this.excludeGlobs = ['**/node_modules/**', ...excluded];
    this.isExcluded = globExcluder(this.excludeGlobs);
    this.scanning = this.scan();
  }

  /** Waits for the initial listing of the workspace files. */
  ready(): Promise<void> {
    return this.scanning ?? Promise.resolve();
  }

  private async scan(): Promise<void> {
    const generation = ++this.scanGeneration;
    const exclude = `{${this.excludeGlobs.join(',')}}`;
    try {
      const uris = await vscode.workspace.findFiles(SOURCE_GLOB, exclude);
      if (generation !== this.scanGeneration) return;
      this.files.roots.clear();
      for (const uri of uris) if (uri.scheme === 'file') this.files.roots.add(uri.fsPath);
      this.output.appendLine(`Analyzing ${this.files.roots.size} files, ${this.files.eventSourceFiles.length} event source files.`);
    } catch (error) {
      if (generation !== this.scanGeneration) return;
      this.output.appendLine(`Listing the workspace files failed: ${String(error)}`);
    }
    this.changeEmitter.fire();
  }

  private fileCreated(uri: vscode.Uri): void {
    if (uri.scheme !== 'file') return;
    // The exclusions of the scan: the watcher reports every file created in the workspace.
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    if (!folder || this.isExcluded(path.relative(folder.uri.fsPath, uri.fsPath).split(path.sep).join('/'))) return;
    this.files.roots.add(uri.fsPath);
    this.files.changedOnDisk(uri.fsPath);
    this.changeEmitter.fire();
  }

  private fileChanged(uri: vscode.Uri): void {
    if (uri.scheme !== 'file') return;
    this.files.changedOnDisk(uri.fsPath);
    this.changeEmitter.fire();
  }

  private fileDeleted(uri: vscode.Uri): void {
    if (uri.scheme !== 'file') return;
    this.files.roots.delete(uri.fsPath);
    this.files.changedOnDisk(uri.fsPath);
    this.changeEmitter.fire();
  }

  dispose(): void {
    this.service?.dispose();
    this.changeEmitter.dispose();
    for (const d of this.disposables) d.dispose();
  }
}

// ------------------------------------------------------------------ event sources

/**
 * The configured event sources as local paths. The setting can be committed with a workspace, so paths are not
 * trusted blindly: network paths are never used (looking one up can already send credentials to that server), and
 * in an untrusted workspace only paths inside the workspace folder are. Roots too broad to search, a filesystem
 * root or the home folder (or a folder containing it), are skipped.
 */
export function resolveEventSources(paths: string[], base: string | undefined, trusted: boolean, output?: { appendLine(line: string): void }): string[] {
  const result: string[] = [];
  for (const raw of paths) {
    const resolved = resolveEventSource(raw, base, trusted);
    if (!resolved) {
      output?.appendLine(`Event source ignored: ${raw}`);
      continue;
    }
    if (!fs.existsSync(resolved) || !isAcceptable(resolved)) {
      output?.appendLine(`Event source ignored (missing or too broad): ${raw}`);
      continue;
    }
    if (!trusted && (!base || !isInside(resolved, base))) continue;
    if (!result.includes(resolved)) result.push(resolved);
  }
  return result;
}

export function resolveEventSource(raw: string, base: string | undefined, trusted: boolean): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed || isNetworkPath(trimmed)) return undefined;
  if (trimmed.includes('://')) {
    if (!trusted || !/^file:\/\/\//i.test(trimmed)) return undefined;
    return path.resolve(vscode.Uri.parse(trimmed).fsPath);
  }
  if (path.isAbsolute(trimmed) || /^[A-Za-z]:/.test(trimmed) || trimmed.startsWith('\\')) return trusted ? path.resolve(trimmed) : undefined;
  // `..` could leave the workspace folder: not in an untrusted workspace, where only its own files may be read.
  if (!trusted && trimmed.replace(/\\/g, '/').split('/').includes('..')) return undefined;
  return base ? path.resolve(base, trimmed) : undefined;
}

function isAcceptable(file: string): boolean {
  if (path.dirname(file) === file) return false;
  return !isInside(os.homedir(), file);
}

function isInside(file: string, folder: string): boolean {
  const relative = path.relative(folder, file);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/** The JS/TS files of [roots] (files, or folders searched recursively, without nested `node_modules`). */
function listSourceFiles(roots: string[]): string[] {
  const result: string[] = [];
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (result.length >= MAX_EVENT_SOURCE_FILES) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && !entry.name.startsWith('.')) walk(full);
      } else if (isSourceFile(entry.name)) {
        result.push(full);
      }
    }
  };
  for (const root of roots) {
    try {
      if (fs.statSync(root).isDirectory()) walk(root);
      else if (isSourceFile(root)) result.push(root);
    } catch {
      // vanished
    }
  }
  return result;
}
