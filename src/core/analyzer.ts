import * as ts from 'typescript';
import { factsOf } from './facts';
import { asClass, ClassLike } from './syntax';

/** Where a file belongs: the workspace, a library (`node_modules`), or elsewhere (event sources outside the workspace). */
export type FileKind = 'project' | 'library' | 'external';

export interface AnalyzerSettings {
  /** Functions whose first argument is a fired event's name, e.g. `this.fire('x')`. */
  eventHelpers: string[];
  /** Also search libraries (node_modules) for event dispatches and global element definitions. */
  searchLibraries: boolean;
}

export interface AnalyzerEnvironment {
  classify(fileName: string): FileKind;
  /** True for files under a configured event source (searched for event dispatches). */
  isEventSource(fileName: string): boolean;
}

export const DEFAULT_SETTINGS: AnalyzerSettings = { eventHelpers: ['fire', 'emit'], searchLibraries: false };

/**
 * Analysis of one program. Everything computed is cached until the program changes: a new program gets a new
 * analyzer (see [analyzerFor]).
 */
export class Analyzer {
  readonly checker: ts.TypeChecker;
  readonly eventHelpers: Set<string>;
  private readonly caches = new Map<string, Map<unknown, unknown>>();

  constructor(
    readonly program: ts.Program,
    readonly settings: AnalyzerSettings,
    readonly env: AnalyzerEnvironment,
  ) {
    // Creating the checker binds every file, which also sets the parent pointers the analysis relies on.
    this.checker = program.getTypeChecker();
    this.eventHelpers = new Set(settings.eventHelpers);
  }

  /** Caches [compute]'s result under [key] in the cache [name]. */
  memo<K, V>(name: string, key: K, compute: () => V): V {
    let cache = this.caches.get(name);
    if (!cache) this.caches.set(name, (cache = new Map()));
    if (cache.has(key)) return cache.get(key) as V;
    const value = compute();
    cache.set(key, value);
    return value;
  }

  sourceFile(fileName: string): ts.SourceFile | undefined {
    return this.program.getSourceFile(fileName);
  }

  // ---------------------------------------------------------------- scopes

  private filesOf(kinds: (sf: ts.SourceFile) => boolean, name: string): readonly ts.SourceFile[] {
    return this.memo('scopes', name, () => this.program.getSourceFiles().filter((sf) => !this.program.isSourceFileDefaultLibrary(sf) && kinds(sf)));
  }

  /** Files of the workspace. */
  projectFiles(): readonly ts.SourceFile[] {
    return this.filesOf((sf) => this.env.classify(sf.fileName) === 'project', 'project');
  }

  /** The workspace, plus libraries when [AnalyzerSettings.searchLibraries] is on. */
  searchFiles(): readonly ts.SourceFile[] {
    return this.filesOf((sf) => this.inSearchScope(sf.fileName), 'search');
  }

  /** Files searched for event dispatches: [searchFiles] plus the configured event sources. */
  eventSourceFiles(): readonly ts.SourceFile[] {
    return this.filesOf((sf) => this.inSearchScope(sf.fileName) || this.env.isEventSource(sf.fileName), 'events');
  }

  private inSearchScope(fileName: string): boolean {
    const kind = this.env.classify(fileName);
    return kind === 'project' || (kind === 'library' && this.settings.searchLibraries);
  }

  // ------------------------------------------------------------- resolving

  /** The symbol [node] refers to, through imports. */
  resolveSymbol(node: ts.Node): ts.Symbol | undefined {
    const target = ts.isPropertyAccessExpression(node) ? node.name : node;
    let symbol: ts.Symbol | undefined;
    try {
      const parent = target.parent;
      symbol =
        parent && ts.isShorthandPropertyAssignment(parent) && parent.name === target
          ? this.checker.getShorthandAssignmentValueSymbol(parent)
          : this.checker.getSymbolAtLocation(target);
      if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = this.checker.getAliasedSymbol(symbol);
    } catch {
      return undefined;
    }
    return symbol;
  }

  /** The declaration [node] refers to, through imports. */
  resolveDeclaration(node: ts.Node): ts.Declaration | undefined {
    const symbol = this.resolveSymbol(node);
    return symbol?.valueDeclaration ?? symbol?.declarations?.[0];
  }

  resolveClass(node: ts.Node): ClassLike | undefined {
    return asClass(this.resolveDeclaration(node));
  }

  /**
   * Identifiers referring to [declaration] in [files] (the project by default), through imports, also renamed ones
   * (`import { a as b }`, default imports). The declaration's own name is left out.
   */
  findReferences(declaration: ts.Declaration, files: readonly ts.SourceFile[] = this.projectFiles()): ts.Identifier[] {
    const name = ts.getNameOfDeclaration(declaration);
    if (!name || !ts.isIdentifier(name)) return [];
    const key = files === this.projectFiles() ? declaration : undefined;
    const compute = (): ts.Identifier[] => {
      const result: ts.Identifier[] = [];
      for (const sf of files) {
        const identifiers = factsOf(sf).identifiers;
        const names = new Set<string>();
        if (identifiers.has(name.text)) names.add(name.text);
        for (const local of this.importedAliases(sf, declaration)) names.add(local);
        for (const candidate of names) {
          for (const id of identifiers.get(candidate) ?? []) {
            if (id === name) continue;
            if (this.resolveSymbol(id)?.declarations?.includes(declaration)) result.push(id);
          }
        }
      }
      return result;
    };
    return key ? this.memo('references', key, compute) : compute();
  }

  /** Local names under which [sf] imports [declaration] with another name. */
  private importedAliases(sf: ts.SourceFile, declaration: ts.Declaration): string[] {
    const result: string[] = [];
    for (const statement of sf.statements) {
      if (!ts.isImportDeclaration(statement) || !statement.importClause) continue;
      const clause = statement.importClause;
      const locals: ts.Identifier[] = [];
      if (clause.name) locals.push(clause.name);
      if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const element of clause.namedBindings.elements) if (element.propertyName) locals.push(element.name);
      }
      for (const local of locals) {
        if (this.resolveSymbol(local)?.declarations?.includes(declaration)) result.push(local.text);
      }
    }
    return result;
  }
}

const analyzers = new WeakMap<ts.Program, { key: string; analyzer: Analyzer }>();

/** The analyzer of [program], reused while the program and the settings stay the same. */
export function analyzerFor(program: ts.Program, settings: AnalyzerSettings, env: AnalyzerEnvironment, settingsKey: string): Analyzer {
  const cached = analyzers.get(program);
  if (cached && cached.key === settingsKey) return cached.analyzer;
  const analyzer = new Analyzer(program, settings, env);
  analyzers.set(program, { key: settingsKey, analyzer });
  return analyzer;
}
