import * as fs from 'fs';
import * as path from 'path';
import { AnalyzerSettings, DEFAULT_SETTINGS } from '../src/core/analyzer';
import { LitFeatures } from '../src/core/features';
import { TextEdit } from '../src/core/imports';
import { compilerOptionsFor, folderEnvironment, isSourceFile, LitService } from '../src/core/service';
import { Loc } from '../src/core/syntax';

export const ROOT = path.resolve('/virtual/project');
const CARET = '<caret>';

export interface TestProject {
  features: LitFeatures;
  /** The caret offset of each file that had a `<caret>` marker. */
  carets: Map<string, number>;
  text(file: string): string;
  path(file: string): string;
  /** Offset of the [occurrence]th match of [search] in [file] (plus [delta]). */
  offset(file: string, search: string, delta?: number, occurrence?: number): number;
  /** `file:line:text` of each location, to compare in assertions. */
  describe(locs: Loc[] | undefined): string[];
  /** Updates a file and returns the new features. */
  update(file: string, text: string): LitFeatures;
}

/** An in-memory project. Files may contain one `<caret>` marker. */
export function project(files: Record<string, string>, settings: Partial<AnalyzerSettings> = {}, eventSources: string[] = []): TestProject {
  const texts = new Map<string, string>();
  const versions = new Map<string, number>();
  const carets = new Map<string, number>();
  for (const [name, content] of Object.entries(files)) {
    const caret = content.indexOf(CARET);
    const fileName = path.join(ROOT, name);
    if (caret >= 0) carets.set(name, caret);
    texts.set(fileName, content.replace(CARET, ''));
    versions.set(fileName, 1);
  }
  const fullSettings = { ...DEFAULT_SETTINGS, ...settings };
  const service = new LitService({
    files: {
      fileNames: () => [...texts.keys()].filter((f) => isSourceFile(f) && !f.endsWith('.json')),
      version: (f) => String(versions.get(f) ?? 0),
      read: (f) => texts.get(f),
      directoryExists: (d) => [...texts.keys()].some((f) => f.startsWith(d.endsWith('/') ? d : `${d}/`)),
    },
    compilerOptions: compilerOptionsFor(undefined, fullSettings.searchLibraries),
    currentDirectory: ROOT,
    settings: fullSettings,
    environment: folderEnvironment([ROOT], eventSources.map((s) => path.join(ROOT, s))),
  });
  return wrap(service, texts, versions, carets);
}

/** The sample project shared by the VS Code and JetBrains plugins, next to this repository. */
export const SAMPLE_PROJECT = path.resolve(__dirname, '../../../sample-project');

/** The sample project, read from disk. */
export function sampleProject(settings: Partial<AnalyzerSettings> = {}): TestProject {
  const root = SAMPLE_PROJECT;
  const files: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (isSourceFile(entry.name)) files[path.relative(root, full)] = fs.readFileSync(full, 'utf8');
    }
  };
  walk(path.join(root, 'src'));
  return project(files, settings);
}

function wrap(service: LitService, texts: Map<string, string>, versions: Map<string, number>, carets: Map<string, number>): TestProject {
  const filePath = (file: string) => path.join(ROOT, file);
  const text = (file: string) => texts.get(filePath(file))!;
  const result: TestProject = {
    features: service.features()!,
    carets,
    text,
    path: filePath,
    offset(file, search, delta = 0, occurrence = 1) {
      // Occurrences in JS comments are skipped: the samples mention tags and events in their docs.
      const content = text(file);
      const comments = [...content.matchAll(/\/\*[\s\S]*?\*\/|(?<![:'"`])\/\/[^\n]*/g)].map((m) => [m.index!, m.index! + m[0].length]);
      let index = -1;
      for (let i = 0; i < occurrence; i++) {
        do index = content.indexOf(search, index + 1);
        while (index >= 0 && comments.some(([s, e]) => index >= s && index < e));
        if (index < 0) throw new Error(`'${search}' (#${occurrence}) not found in ${file}`);
      }
      return index + delta;
    },
    describe(locs) {
      return (locs ?? []).map((l) => {
        const content = texts.get(l.fileName) ?? '';
        const line = content.slice(0, l.start).split('\n').length;
        return `${path.relative(ROOT, l.fileName)}:${line}:${content.slice(l.start, l.end)}`;
      }).sort();
    },
    update(file, content) {
      const fileName = filePath(file);
      texts.set(fileName, content);
      versions.set(fileName, (versions.get(fileName) ?? 0) + 1);
      result.features = service.features()!;
      return result.features;
    },
  };
  return result;
}

/** Applies [edits] to the in-memory texts of [p]; returns the new text of each changed file (relative names). */
export function applyEdits(p: TestProject, edits: TextEdit[]): Record<string, string> {
  const byFile = new Map<string, TextEdit[]>();
  for (const edit of edits) byFile.set(edit.fileName, [...(byFile.get(edit.fileName) ?? []), edit]);
  const result: Record<string, string> = {};
  for (const [fileName, fileEdits] of byFile) {
    const relative = path.relative(ROOT, fileName);
    let content = p.text(relative);
    for (const edit of [...fileEdits].sort((x, y) => y.start - x.start)) {
      content = content.slice(0, edit.start) + edit.newText + content.slice(edit.end);
    }
    result[relative] = content;
  }
  return result;
}

export const LIT_PRELUDE = `import { LitElement, html } from 'lit';
import { ScopedElementsMixin } from '@open-wc/scoped-elements/lit-element.js';
`;
