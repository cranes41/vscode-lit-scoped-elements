import * as vscode from 'vscode';
import { CompletionData, ComponentData, DiagnosticCode, DiagnosticOptions, LitFeatures } from '../core/features';
import { TextEdit } from '../core/imports';
import { Loc } from '../core/syntax';
import { WorkspaceProject } from './project';

const SELECTOR: vscode.DocumentSelector = ['javascript', 'typescript', 'javascriptreact', 'typescriptreact'].map((language) => ({ language, scheme: 'file' }));
const SOURCE = 'lit-scoped-elements';
const DIAGNOSTICS_DELAY_MS = 300;

type Severity = 'off' | 'hint' | 'information' | 'warning' | 'error';

const SEVERITY_SETTINGS: Record<DiagnosticCode, string> = {
  'missing-scoped-element': 'diagnostics.missingScopedElement.severity',
  'unused-scoped-element': 'diagnostics.unusedScopedElement.severity',
  'unknown-event': 'diagnostics.unknownEvent.severity',
  'unheard-event': 'diagnostics.unheardEvent.severity',
  'property-binding': 'diagnostics.propertyBinding.severity',
  'scoped-elements-declaration': 'diagnostics.scopedElementsDeclaration.severity',
  'non-bubbling-event': 'diagnostics.nonBubblingEvent.severity',
  'unknown-slot': 'diagnostics.unknownSlot.severity',
};

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const output = vscode.window.createOutputChannel('Lit Scoped Elements');
  const project = new WorkspaceProject(output);
  const diagnostics = vscode.languages.createDiagnosticCollection(SOURCE);
  const lensChanged = new vscode.EventEmitter<void>();
  context.subscriptions.push(output, project, diagnostics, lensChanged);

  // Rename asks the providers in turn, the newest first: registering after the TypeScript extension makes a rename
  // of a scopedElements key ours (key and tags), instead of TypeScript's (key only).
  try {
    await vscode.extensions.getExtension('vscode.typescript-language-features')?.activate();
  } catch {
    // not installed or disabled
  }

  const withFeatures = <T>(compute: (features: LitFeatures) => T | undefined): T | undefined => {
    const features = project.features();
    if (!features) return undefined;
    try {
      return compute(features);
    } catch (error) {
      output.appendLine(`Error: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
      return undefined;
    }
  };

  // ------------------------------------------------------------------ navigation

  context.subscriptions.push(
    vscode.languages.registerDefinitionProvider(SELECTOR, {
      provideDefinition: (document, position) =>
        withFeatures((f) => f.definitions(document.uri.fsPath, document.offsetAt(position))?.map((l) => toLocation(f, l))),
    }),
    vscode.languages.registerReferenceProvider(SELECTOR, {
      provideReferences: (document, position) =>
        withFeatures((f) => f.references(document.uri.fsPath, document.offsetAt(position))?.map((l) => toLocation(f, l))),
    }),
    vscode.languages.registerRenameProvider(SELECTOR, {
      prepareRename: (document, position) =>
        withFeatures((f) => {
          const target = f.prepareRename(document.uri.fsPath, document.offsetAt(position));
          return target && { range: new vscode.Range(document.positionAt(target.start), document.positionAt(target.end)), placeholder: target.placeholder };
        }),
      provideRenameEdits: (document, position, newName) => {
        const result = withFeatures((f) => {
          const edits = f.rename(document.uri.fsPath, document.offsetAt(position), newName);
          return edits && ('error' in edits ? edits : toWorkspaceEdit(f, edits));
        });
        // A rejected rename (thrown error or no result) makes VS Code ask the next provider: from a key, TypeScript's
        // would then rename the key alone to the invalid name. Report the error here and return an empty edit instead.
        if (result && 'error' in result) {
          void vscode.window.showErrorMessage(result.error);
          return new vscode.WorkspaceEdit();
        }
        return result;
      },
    }),
    vscode.languages.registerHoverProvider(SELECTOR, {
      provideHover: (document, position) =>
        withFeatures((f) => {
          const offset = document.offsetAt(position);
          const range = (start: number, end: number) => new vscode.Range(document.positionAt(start), document.positionAt(end));
          const property = f.propertyHover(document.uri.fsPath, offset);
          if (property) {
            const markdown = new vscode.MarkdownString();
            for (const p of property.properties) {
              markdown.appendCodeblock(`${p.owner}.${p.name}${p.type ? `: ${p.type}` : ''}`, 'typescript');
              if (p.description) markdown.appendMarkdown(`${escape(p.description)}\n\n`);
              markdown.appendMarkdown(`**Attribute:** ${p.attribute ? `\`${p.attribute}\`` : 'none (attribute: false)'}  \n`);
              if (p.defaultValue) markdown.appendMarkdown(`**Default:** \`${p.defaultValue.replace(/`/g, "'")}\`  \n`);
              markdown.appendMarkdown(`**Declared in:** \`${p.owner}\` — ${escape(p.file)}\n\n`);
            }
            return new vscode.Hover(markdown, range(property.start, property.end));
          }
          const event = f.eventHover(document.uri.fsPath, offset);
          if (event) {
            const markdown = new vscode.MarkdownString();
            markdown.appendCodeblock(`@${event.eventName}`, 'html');
            for (const d of event.dispatches) {
              markdown.appendMarkdown(`\n\n**Fired by:** \`${d.firedBy}\` — ${escape(d.file)}  \n`);
              if (d.eventType) markdown.appendMarkdown(`**Event:** \`${d.eventType.replace(/`/g, "'")}\`  \n`);
              if (d.detailType) markdown.appendMarkdown(`**Detail:** \`${d.detailType.replace(/`/g, "'")}\`  \n`);
              if (d.bubbles !== undefined) markdown.appendMarkdown(`**Options:** ${[d.bubbles ? 'bubbles' : "doesn't bubble", d.composed ? 'composed' : ''].filter(Boolean).join(', ')}`);
            }
            return new vscode.Hover(markdown, range(event.start, event.end));
          }
          const hover = f.hover(document.uri.fsPath, offset);
          if (!hover) return undefined;
          const markdown = new vscode.MarkdownString();
          markdown.appendCodeblock(`<${hover.tagName}>`, 'html');
          for (const registration of hover.registrations) {
            markdown.appendMarkdown(`\n\n**Class:** \`${registration.elementClass}\`${registration.file ? ` — ${escape(registration.file)}` : ''}  \n`);
            markdown.appendMarkdown(`**Registered in:** ${escape(registration.source)}`);
          }
          return new vscode.Hover(markdown, new vscode.Range(document.positionAt(hover.start), document.positionAt(hover.end)));
        }),
    }),
  );

  // ------------------------------------------------------------------ completion

  context.subscriptions.push(
    vscode.languages.registerCompletionItemProvider(
      SELECTOR,
      {
        provideCompletionItems: (document, position) =>
          withFeatures((f) => {
            const result = f.completions(document.uri.fsPath, document.offsetAt(position));
            if (!result) return undefined;
            const range = new vscode.Range(document.positionAt(result.start), document.positionAt(result.end));
            return result.items.map((item, index) => completionItem(item, range, result.hasValue, index));
          }),
      },
      '<',
      '@',
      '.',
      '?',
      '"',
      "'",
      '(',
    ),
  );

  // ------------------------------------------------------------------ diagnostics and fixes

  const diagnosticOptions = (): DiagnosticOptions => {
    const config = vscode.workspace.getConfiguration('litScopedElements');
    const on = (code: DiagnosticCode) => severity(code) !== 'off';
    return {
      missingScopedElement: on('missing-scoped-element'),
      ignoreGlobalElements: config.get('diagnostics.missingScopedElement.ignoreGlobalElements', true),
      ignoredTags: config.get<string[]>('diagnostics.missingScopedElement.ignoredTags', []),
      unusedScopedElement: on('unused-scoped-element'),
      unknownEvent: on('unknown-event'),
      ignoredEvents: config.get<string[]>('diagnostics.unknownEvent.ignoredEvents', []),
      unheardEvent: on('unheard-event'),
      propertyBinding: on('property-binding'),
      scopedElementsDeclaration: on('scoped-elements-declaration'),
      nonBubblingEvent: on('non-bubbling-event'),
      unknownSlot: on('unknown-slot'),
    };
  };

  let timer: NodeJS.Timeout | undefined;
  const refresh = (): void => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      updateDiagnostics();
      lensChanged.fire();
    }, DIAGNOSTICS_DELAY_MS);
  };
  const updateDiagnostics = (): void => {
    const features = project.features();
    if (!features) return;
    const options = diagnosticOptions();
    const open = new Set<string>();
    for (const document of vscode.workspace.textDocuments) {
      if (vscode.languages.match(SELECTOR, document) === 0) continue;
      open.add(document.uri.toString());
      const computed = withFeatures(() => features.diagnostics(document.uri.fsPath, options)) ?? [];
      diagnostics.set(document.uri, computed.flatMap((d) => {
        const level = severity(d.code);
        if (level === 'off') return [];
        const diagnostic = new vscode.Diagnostic(new vscode.Range(document.positionAt(d.start), document.positionAt(d.end)), d.message, toSeverity(level));
        diagnostic.source = SOURCE;
        diagnostic.code = d.code;
        if (d.code === 'unused-scoped-element') diagnostic.tags = [vscode.DiagnosticTag.Unnecessary];
        return [diagnostic];
      }));
    }
    diagnostics.forEach((uri) => {
      if (!open.has(uri.toString())) diagnostics.delete(uri);
    });
  };

  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.contentChanges.length > 0 && vscode.languages.match(SELECTOR, e.document) > 0) refresh();
    }),
    vscode.workspace.onDidOpenTextDocument(refresh),
    vscode.workspace.onDidCloseTextDocument((d) => diagnostics.delete(d.uri)),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('litScopedElements')) refresh();
    }),
    project.onDidChange(refresh),
    vscode.languages.registerCodeActionsProvider(
      SELECTOR,
      {
        provideCodeActions: (document, range, context) =>
          withFeatures((f) => {
            const fixes = f.codeFixes(document.uri.fsPath, document.offsetAt(range.start), document.offsetAt(range.end), diagnosticOptions());
            return fixes.map((fix) => {
              const action = new vscode.CodeAction(fix.title, vscode.CodeActionKind.QuickFix);
              action.edit = toWorkspaceEdit(f, fix.edits);
              action.isPreferred = fix.preferred;
              action.diagnostics = context.diagnostics.filter((d) => d.source === SOURCE && d.code === fix.code && d.range.intersection(range));
              return action;
            });
          }),
      },
      { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] },
    ),
  );

  // ------------------------------------------------------------------ code lenses

  context.subscriptions.push(
    vscode.languages.registerCodeLensProvider(SELECTOR, {
      onDidChangeCodeLenses: lensChanged.event,
      provideCodeLenses: (document) => {
        if (!vscode.workspace.getConfiguration('litScopedElements').get('codeLens.enabled', true)) return [];
        return withFeatures((f) =>
          f.codeLenses(document.uri.fsPath).map((lens) => {
            const range = new vscode.Range(document.positionAt(lens.start), document.positionAt(lens.end));
            return new vscode.CodeLens(range, {
              title: lens.title,
              command: 'editor.action.showReferences',
              arguments: [document.uri, range.start, lens.locations.map((l) => toLocation(f, l))],
            });
          }),
        );
      },
    }),
  );

  // ------------------------------------------------------------------ components view

  const components = new ComponentsProvider(() => withFeatures((f) => ({ f, data: f.components() })));
  context.subscriptions.push(
    vscode.window.createTreeView('litScopedElements.components', { treeDataProvider: components, showCollapseAll: true }),
    lensChanged.event(() => components.refresh()),
    vscode.commands.registerCommand('litScopedElements.refreshComponents', () => components.refresh()),
    vscode.commands.registerCommand('litScopedElements.openLocation', (location: vscode.Location) =>
      vscode.window.showTextDocument(location.uri, { selection: location.range }),
    ),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('litScopedElements.reload', () => {
      project.reload();
      refresh();
    }),
  );

  await project.ready();
  refresh();
}

export function deactivate(): void {
  // disposed through the subscriptions
}

function severity(code: DiagnosticCode): Severity {
  return vscode.workspace.getConfiguration('litScopedElements').get<Severity>(SEVERITY_SETTINGS[code], 'warning');
}

function toSeverity(level: Severity): vscode.DiagnosticSeverity {
  switch (level) {
    case 'error':
      return vscode.DiagnosticSeverity.Error;
    case 'warning':
      return vscode.DiagnosticSeverity.Warning;
    case 'information':
      return vscode.DiagnosticSeverity.Information;
    default:
      return vscode.DiagnosticSeverity.Hint;
  }
}

function completionItem(data: CompletionData, range: vscode.Range, hasValue: boolean, index: number): vscode.CompletionItem {
  const label: vscode.CompletionItemLabel = { label: data.label, detail: data.detail ? ` ${data.detail}` : undefined, description: data.description };
  const kinds: Record<CompletionData['kind'], vscode.CompletionItemKind> = {
    tag: vscode.CompletionItemKind.Class,
    event: vscode.CompletionItemKind.Event,
    property: vscode.CompletionItemKind.Property,
    attribute: vscode.CompletionItemKind.Field,
    booleanAttribute: vscode.CompletionItemKind.Field,
    slot: vscode.CompletionItemKind.Value,
    part: vscode.CompletionItemKind.Value,
    detailKey: vscode.CompletionItemKind.Property,
  };
  const item = new vscode.CompletionItem(label, kinds[data.kind]);
  item.range = range;
  item.filterText = data.label;
  item.sortText = `0${String(index).padStart(4, '0')}`;
  if (!hasValue) {
    if (data.kind === 'property' || data.kind === 'booleanAttribute' || data.kind === 'event') {
      item.insertText = new vscode.SnippetString().appendText(data.label).appendText('=${').appendTabstop().appendText('}');
    } else if (data.kind === 'attribute') {
      item.insertText = new vscode.SnippetString().appendText(data.label).appendText('="').appendTabstop().appendText('"');
    }
  }
  return item;
}

function toPosition(f: LitFeatures, fileName: string, offset: number): vscode.Position {
  const sf = f.a.sourceFile(fileName);
  if (!sf) return new vscode.Position(0, 0);
  const { line, character } = sf.getLineAndCharacterOfPosition(offset);
  return new vscode.Position(line, character);
}

function toLocation(f: LitFeatures, loc: Loc): vscode.Location {
  return new vscode.Location(vscode.Uri.file(loc.fileName), new vscode.Range(toPosition(f, loc.fileName, loc.start), toPosition(f, loc.fileName, loc.end)));
}

function toWorkspaceEdit(f: LitFeatures, edits: TextEdit[]): vscode.WorkspaceEdit {
  const edit = new vscode.WorkspaceEdit();
  for (const e of edits) {
    edit.replace(vscode.Uri.file(e.fileName), new vscode.Range(toPosition(f, e.fileName, e.start), toPosition(f, e.fileName, e.end)), e.newText);
  }
  return edit;
}

type ComponentNode =
  | { kind: 'component'; component: ComponentData; depth: number; path: string[] }
  | { kind: 'element'; element: ComponentData['elements'][number]; nested?: ComponentData; depth: number; path: string[] }
  | { kind: 'events'; label: string; names: string[] };

/** Nesting of components shown under their parents' elements (each also has its own top-level node). */
const MAX_COMPONENT_DEPTH = 4;

/**
 * The Lit Components view: every class with `scopedElements`, the elements it registers (a registered component shows
 * its own elements in turn), the events it fires and those it listens to.
 */
class ComponentsProvider implements vscode.TreeDataProvider<ComponentNode> {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  private cache: { f: LitFeatures; data: ComponentData[] } | undefined;

  constructor(private readonly compute: () => { f: LitFeatures; data: ComponentData[] } | undefined) {}

  refresh(): void {
    this.cache = undefined;
    this.changed.fire();
  }

  private current() {
    return (this.cache ??= this.compute());
  }

  getChildren(node?: ComponentNode): ComponentNode[] {
    const current = this.current();
    if (!current) return [];
    const all = current.data;
    if (!node) return all.map((component) => ({ kind: 'component', component, depth: 0, path: [component.loc.fileName + component.name] }));
    const childrenOf = (component: ComponentData, depth: number, path: string[]): ComponentNode[] => {
      const result: ComponentNode[] = component.elements.map((element) => {
        const nested = element.target && all.find((c) => c.loc.fileName === element.target!.fileName && c.loc.start === element.target!.start);
        const key = nested ? nested.loc.fileName + nested.name : undefined;
        const usable = nested && depth + 1 < MAX_COMPONENT_DEPTH && !path.includes(key!) ? nested : undefined;
        return { kind: 'element', element, nested: usable, depth: depth + 1, path: usable ? [...path, key!] : path };
      });
      if (component.fires.length > 0) result.push({ kind: 'events', label: 'fires', names: component.fires });
      if (component.listens.length > 0) result.push({ kind: 'events', label: 'listens to', names: component.listens });
      return result;
    };
    if (node.kind === 'component') return childrenOf(node.component, node.depth, node.path);
    if (node.kind === 'element' && node.nested) return childrenOf(node.nested, node.depth, node.path);
    return [];
  }

  getTreeItem(node: ComponentNode): vscode.TreeItem {
    const f = this.current()?.f;
    const open = (target: { fileName: string; start: number; end: number } | undefined): vscode.Command | undefined =>
      f && target ? { title: 'Open', command: 'litScopedElements.openLocation', arguments: [toLocation(f, target)] } : undefined;
    if (node.kind === 'component') {
      const item = new vscode.TreeItem(node.component.name, vscode.TreeItemCollapsibleState.Collapsed);
      item.description = vscode.workspace.asRelativePath(node.component.loc.fileName);
      item.iconPath = new vscode.ThemeIcon('symbol-class');
      item.command = open(node.component.loc);
      return item;
    }
    if (node.kind === 'element') {
      const state = node.nested ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None;
      const item = new vscode.TreeItem(`<${node.element.tagName}>`, state);
      item.description = node.element.className ?? '?';
      item.iconPath = new vscode.ThemeIcon('symbol-field');
      item.command = open(node.element.target ?? node.element.loc);
      return item;
    }
    const item = new vscode.TreeItem(node.names.join(', '));
    item.description = node.label;
    item.iconPath = new vscode.ThemeIcon('symbol-event');
    return item;
  }
}

function escape(text: string): string {
  return text.replace(/[\\`*_{}[\]()#+\-.!<>|]/g, '\\$&');
}
