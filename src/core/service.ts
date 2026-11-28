import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';
import { AnalyzerEnvironment, AnalyzerSettings, analyzerFor, DEFAULT_SETTINGS } from './analyzer';
import { LitFeatures } from './features';

/** The files of the analyzed project and their contents. */
export interface ProjectFiles {
  /** Root files: the workspace's JS/TS files and the event sources. */
  fileNames(): string[];
  /** Changes whenever the file's text changes. */
  version(fileName: string): string;
  /** The current text (an open editor's, or the disk's), undefined when the file doesn't exist. */
  read(fileName: string): string | undefined;
  /** Whether a folder exists, for files that are not on disk (tests); the disk is asked otherwise. */
  directoryExists?(directoryName: string): boolean;
}

export const SOURCE_EXTENSIONS = ['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts'];

export function isSourceFile(fileName: string): boolean {
  return SOURCE_EXTENSIONS.some((e) => fileName.endsWith(e));
}

/** UNC paths (`\\server\share`, `//server/share`) and `file:` URLs naming a host (`file://server/share`). */
export function isNetworkPath(value: string): boolean {
  const normalized = value.trim().replace(/\\/g, '/');
  if (normalized.startsWith('//')) return true;
  if (/^file:/i.test(normalized)) {
    const rest = normalized.slice('file:'.length);
    return rest.startsWith('//') && (!rest.startsWith('///') || rest.startsWith('////'));
  }
  return false;
}

/**
 * `ts.sys`, refusing network paths: a tsconfig `extends`, a `paths` alias or an import specifier may name one, and
 * looking one up can already send credentials to that server.
 */
export const localSys = {
  useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
  fileExists: (fileName: string): boolean => !isNetworkPath(fileName) && ts.sys.fileExists(fileName),
  readFile: (fileName: string): string | undefined => (isNetworkPath(fileName) ? undefined : ts.sys.readFile(fileName)),
  directoryExists: (directoryName: string): boolean => !isNetworkPath(directoryName) && ts.sys.directoryExists(directoryName),
  getDirectories: (directoryName: string): string[] => (isNetworkPath(directoryName) ? [] : ts.sys.getDirectories(directoryName)),
  readDirectory: (rootDir: string, extensions: readonly string[], excludes?: readonly string[], includes?: readonly string[], depth?: number): string[] =>
    isNetworkPath(rootDir) ? [] : ts.sys.readDirectory(rootDir, extensions, excludes, includes, depth),
  realpath: (fileName: string): string => (isNetworkPath(fileName) || !ts.sys.realpath ? fileName : ts.sys.realpath(fileName)),
};

/**
 * Compiler options for the analysis: the project's own (`tsconfig.json` / `jsconfig.json`, for module resolution and
 * path aliases), with JavaScript allowed and nothing emitted or type checked.
 */
export function compilerOptionsFor(folder: string | undefined, searchLibraries: boolean): ts.CompilerOptions {
  let base: ts.CompilerOptions = {};
  if (folder && !isNetworkPath(folder)) {
    for (const name of ['tsconfig.json', 'jsconfig.json']) {
      const configPath = path.join(folder, name);
      if (!fs.existsSync(configPath)) continue;
      const config = ts.readConfigFile(configPath, localSys.readFile);
      if (config.error) continue;
      base = ts.parseJsonConfigFileContent(config.config, localSys, folder, undefined, configPath).options;
      break;
    }
  }
  const options: ts.CompilerOptions = {
    ...base,
    allowJs: true,
    checkJs: false,
    noEmit: true,
    noLib: true,
    types: [],
    skipLibCheck: true,
    allowNonTsExtensions: true,
    experimentalDecorators: base.experimentalDecorators ?? true,
    maxNodeModuleJsDepth: searchLibraries ? 2 : 0,
  };
  if (options.module === undefined || options.moduleResolution === undefined) {
    options.module = ts.ModuleKind.ESNext;
    options.moduleResolution = ts.ModuleResolutionKind.Bundler;
  }
  if (options.jsx === undefined) options.jsx = ts.JsxEmit.Preserve;
  delete options.project;
  delete options.composite;
  delete options.incremental;
  delete options.tsBuildInfoFile;
  return options;
}

export interface LitServiceOptions {
  files: ProjectFiles;
  compilerOptions: ts.CompilerOptions;
  currentDirectory: string;
  settings?: AnalyzerSettings;
  environment: AnalyzerEnvironment;
  /** Changes when the settings or the environment change, so cached analyses are dropped. */
  settingsKey?: string;
}

/** A TypeScript language service over the project files, giving the [LitFeatures] of its current program. */
export class LitService {
  private readonly service: ts.LanguageService;
  private readonly snapshots = new Map<string, { version: string; snapshot: ts.IScriptSnapshot }>();

  constructor(private readonly options: LitServiceOptions) {
    const files = options.files;
    const host: ts.LanguageServiceHost = {
      getCompilationSettings: () => options.compilerOptions,
      getScriptFileNames: () => files.fileNames(),
      getScriptVersion: (fileName) => files.version(fileName),
      getScriptSnapshot: (fileName) => {
        const version = files.version(fileName);
        const cached = this.snapshots.get(fileName);
        if (cached && cached.version === version) return cached.snapshot;
        const text = files.read(fileName);
        if (text === undefined) return undefined;
        const snapshot = ts.ScriptSnapshot.fromString(text);
        this.snapshots.set(fileName, { version, snapshot });
        return snapshot;
      },
      getCurrentDirectory: () => options.currentDirectory,
      getDefaultLibFileName: (o) => ts.getDefaultLibFilePath(o),
      // Network paths are refused before the project files are asked: see [localSys].
      fileExists: (fileName) => !isNetworkPath(fileName) && (files.read(fileName) !== undefined || localSys.fileExists(fileName)),
      readFile: (fileName) => (isNetworkPath(fileName) ? undefined : files.read(fileName) ?? localSys.readFile(fileName)),
      readDirectory: localSys.readDirectory,
      directoryExists: (d) => !isNetworkPath(d) && (files.directoryExists?.(d) ?? localSys.directoryExists(d)),
      getDirectories: localSys.getDirectories,
      realpath: localSys.realpath,
      useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
    };
    this.service = ts.createLanguageService(host, ts.createDocumentRegistry());
  }

  /** The features of the current program (rebuilt incrementally when files changed). */
  features(): LitFeatures | undefined {
    const program = this.service.getProgram();
    if (!program) return undefined;
    const settings = this.options.settings ?? DEFAULT_SETTINGS;
    const analyzer = analyzerFor(program, settings, this.options.environment, this.options.settingsKey ?? JSON.stringify(settings));
    // The language service renames a property's declaration and its uses in code; the features add the templates.
    return new LitFeatures(analyzer, (fileName, offset) => this.service.findRenameLocations(fileName, offset, false, false, {}));
  }

  /** Forgets cached file contents (after files changed outside the editor). */
  clearSnapshots(): void {
    this.snapshots.clear();
  }

  dispose(): void {
    this.service.dispose();
  }
}

/** Classifies files: in one of [folders] and outside `node_modules` → project; in `node_modules` → library. */
export function folderEnvironment(folders: string[], eventSources: string[] = []): AnalyzerEnvironment {
  const normalizedFolders = folders.map(withSlash);
  const sources = eventSources.map((s) => path.resolve(s));
  return {
    classify(fileName) {
      const normalized = path.resolve(fileName);
      if (normalized.split(path.sep).includes('node_modules')) return 'library';
      return normalizedFolders.some((f) => normalized.startsWith(f)) ? 'project' : 'external';
    },
    isEventSource(fileName) {
      const normalized = path.resolve(fileName);
      return sources.some((s) => normalized === s || normalized.startsWith(withSlash(s)));
    },
  };
}

function withSlash(folder: string): string {
  const resolved = path.resolve(folder);
  return resolved.endsWith(path.sep) ? resolved : resolved + path.sep;
}
