import * as path from 'path';
import * as ts from 'typescript';
import { Analyzer } from './analyzer';
import { classNameFor, findElementClass, findGlobalDefinitions, isDefinedGlobally } from './elements';
import { dispatchedEventName, eventsFiredBy, findDispatches, findListeners, listenedEventName, loc } from './events';
import { factsOf } from './facts';
import { importEdit, TextEdit } from './imports';
import { isNativeEvent } from './nativeEvents';
import { isBooleanProperty, propertiesOf } from './properties';
import {
  entryKey,
  entryValue,
  isScopedElementsObject,
  ownerClasses,
  ownObjectLiteral,
  resolveElementClass,
  resolveElementClassLike,
  ScopedElementEntry,
  scopedElementsOf,
  usesScopedElements,
} from './scopedElements';
import { ClassLike, className, enclosingClass, isClassLike, isCustomElementName, literalString, Loc, nameText, nodeAt, unwrap } from './syntax';
import { EventBinding, LitTemplate, markupContextAt, TagOccurrence } from './templates';

export type DiagnosticCode = 'missing-scoped-element' | 'unused-scoped-element' | 'unknown-event' | 'unheard-event';

export interface LitDiagnostic {
  code: DiagnosticCode;
  start: number;
  end: number;
  message: string;
}

export interface DiagnosticOptions {
  missingScopedElement: boolean;
  ignoreGlobalElements: boolean;
  ignoredTags: string[];
  unusedScopedElement: boolean;
  unknownEvent: boolean;
  ignoredEvents: string[];
  unheardEvent: boolean;
}

export const DEFAULT_DIAGNOSTIC_OPTIONS: DiagnosticOptions = {
  missingScopedElement: true,
  ignoreGlobalElements: true,
  ignoredTags: [],
  unusedScopedElement: true,
  unknownEvent: true,
  ignoredEvents: [],
  unheardEvent: false,
};

export interface CodeFix {
  title: string;
  code: DiagnosticCode;
  edits: TextEdit[];
  /** Where to put the caret after the fix, when it is in the file being edited. */
  preferred: boolean;
}

export type CompletionKind = 'tag' | 'event' | 'property' | 'attribute' | 'booleanAttribute';

export interface CompletionData {
  label: string;
  kind: CompletionKind;
  /** The element class, or the property type. */
  detail?: string;
  /** A short description shown after the label. */
  description?: string;
}

export interface CompletionResult {
  /** The range the completion replaces (what was typed of the name). */
  start: number;
  end: number;
  /** True when a value already follows the name (`=`): bindings then don't add `=${}` / `=""`. */
  hasValue: boolean;
  items: CompletionData[];
}

export interface Registration {
  elementClass: string;
  file?: string;
  source: string;
}

export interface HoverResult {
  start: number;
  end: number;
  tagName: string;
  registrations: Registration[];
}

export interface RenameTarget {
  start: number;
  end: number;
  placeholder: string;
}

export interface CodeLensData {
  start: number;
  end: number;
  title: string;
  locations: Loc[];
}

const MESSAGES = {
  missing: (tag: string, where: string) => `Custom element <${tag}> is not declared in ${where}`,
  scopedElementsOf: (cls: string | undefined) => (cls ? `${cls}.scopedElements` : 'the scopedElements of the class'),
  unused: (tag: string) => `Scoped element <${tag}> is not used in any template`,
  unknownEvent: (name: string) => `Nothing in the project fires '${name}'`,
  unheardEvent: (name: string) => `Nothing in the project listens to '${name}'`,
  addFix: (tag: string) => `Add '${tag}' to scopedElements`,
  addFixQualified: (tag: string, cls: string) => `Add '${tag}' to ${cls}.scopedElements`,
  removeFix: (tag: string) => `Remove '${tag}' from scopedElements`,
  usedIn: (n: number) => `Used in ${n} ${n === 1 ? 'template' : 'templates'}`,
  listenedIn: (n: number) => `Listened to in ${n} ${n === 1 ? 'place' : 'places'}`,
  firedIn: (n: number) => `Fired in ${n} ${n === 1 ? 'place' : 'places'}`,
};

/** The editor features, on file names and offsets. */
export class LitFeatures {
  constructor(readonly a: Analyzer) {}

  // ------------------------------------------------------------------ lookups

  private sourceFile(fileName: string): ts.SourceFile | undefined {
    return this.a.sourceFile(fileName);
  }

  /** The innermost Lit template containing [offset]. */
  private templateAt(sf: ts.SourceFile, offset: number): LitTemplate | undefined {
    let found: LitTemplate | undefined;
    for (const template of factsOf(sf).templates) {
      if (offset > template.start && offset < template.end && (!found || template.start > found.start)) found = template;
    }
    return found;
  }

  private tagAt(template: LitTemplate, offset: number): TagOccurrence | undefined {
    return template.tags.find((t) => offset >= t.start && offset <= t.end);
  }

  private bindingAt(template: LitTemplate, offset: number): EventBinding | undefined {
    return template.bindings.find((b) => offset >= b.start && offset <= b.end);
  }

  /** The string literal at [offset], when it is the first argument of a call. */
  private stringArgumentAt(sf: ts.SourceFile, offset: number): ts.StringLiteralLike | undefined {
    const node = nodeAt(sf, offset);
    return node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node : undefined;
  }

  /** The `scopedElements` entry whose key is at [offset]. */
  private scopedKeyAt(sf: ts.SourceFile, offset: number): ScopedElementEntry | undefined {
    const node = nodeAt(sf, offset);
    if (!node || !(ts.isStringLiteral(node) || ts.isIdentifier(node))) return undefined;
    const property = node.parent;
    if (!property || !(ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) || property.name !== node) return undefined;
    const tagName = nameText(property.name);
    if (!tagName || !isCustomElementName(tagName) || !ts.isObjectLiteralExpression(property.parent)) return undefined;
    // Bail out before any project search for objects that aren't scoped elements, e.g. { 'content-type': ... }.
    if (!isScopedElementsObject(this.a, property.parent)) return undefined;
    return { tagName, property };
  }

  /** The entries registering [tagName] for the classes rendering [template]. */
  private entriesFor(template: LitTemplate, tagName: string): ScopedElementEntry[] {
    const result: ScopedElementEntry[] = [];
    for (const owner of ownerClasses(this.a, template)) {
      for (const entry of scopedElementsOf(this.a, owner).get(tagName) ?? []) {
        if (!result.some((e) => e.property === entry.property)) result.push(entry);
      }
    }
    return result;
  }

  /**
   * What [tagName] in [template] resolves to: the element class registered in the `scopedElements` of every class
   * rendering the template (or the entry itself when unresolved). When no scoped registry has the tag, the globally
   * defined classes.
   */
  private tagTargets(template: LitTemplate, tagName: string): ts.Node[] {
    const result: ts.Node[] = [];
    const add = (node: ts.Node | undefined): void => {
      if (node && !result.includes(node)) result.push(node);
    };
    for (const entry of this.entriesFor(template, tagName)) add(resolveElementClass(this.a, entry) ?? entry.property);
    if (result.length > 0) return result;
    for (const definition of findGlobalDefinitions(this.a, tagName)) add(definition.elementClass ?? definition.site);
    return result;
  }

  private tagClasses(template: LitTemplate, tagName: string): ClassLike[] {
    const result: ClassLike[] = [];
    for (const target of this.tagTargets(template, tagName)) {
      const cls = isClassLike(target) ? target : ts.isVariableDeclaration(target) ? (unwrap(target.initializer) as ClassLike) : undefined;
      if (isClassLike(cls) && !result.includes(cls)) result.push(cls);
    }
    return result;
  }

  /** Where to navigate for a declaration: its name. */
  private targetLoc(node: ts.Node): Loc {
    const name = ts.isClassDeclaration(node) || ts.isClassExpression(node) || ts.isVariableDeclaration(node) || ts.isFunctionDeclaration(node) ? node.name : undefined;
    if (name) return loc(name);
    if (ts.isClassExpression(node)) {
      const sf = node.getSourceFile();
      return { fileName: sf.fileName, start: node.getStart(sf), end: node.getStart(sf) + 'class'.length };
    }
    return loc(node);
  }

  // ------------------------------------------------------------------ tag usages

  /** Templates with a `<tagName>` whose `scopedElements` resolve [tagName] to [property]. */
  private templatesUsing(property: ts.ObjectLiteralElementLike, tagName: string): LitTemplate[] {
    return this.a.memo('templatesUsing', property, () => {
      const result: LitTemplate[] = [];
      for (const sf of this.a.searchFiles()) {
        for (const template of factsOf(sf).templates) {
          if (!template.tags.some((t) => t.name === tagName)) continue;
          const applies = ownerClasses(this.a, template).some((owner) =>
            (scopedElementsOf(this.a, owner).get(tagName) ?? []).some((e) => e.property === property),
          );
          if (applies) result.push(template);
        }
      }
      return result;
    });
  }

  /** Every `<tagName>` and `</tagName>` in templates whose `scopedElements` resolve [tagName] to [property]. */
  private tagUsages(property: ts.ObjectLiteralElementLike, tagName: string): Loc[] {
    return this.templatesUsing(property, tagName).flatMap((template) => this.tagLocs(template, tagName));
  }

  private tagLocs(template: LitTemplate, tagName: string): Loc[] {
    const fileName = template.node.getSourceFile().fileName;
    return template.tags.filter((t) => t.name === tagName).map((t) => ({ fileName, start: t.start, end: t.end }));
  }

  /** Opening tags using [entry], from the `<` to the end of the name. */
  private openingTagUsages(entry: ScopedElementEntry): Loc[] {
    return this.tagUsages(entry.property, entry.tagName)
      .filter((l) => this.a.sourceFile(l.fileName)?.text[l.start - 1] === '<')
      .map((l) => ({ ...l, start: l.start - 1 }));
  }

  // ------------------------------------------------------------------ navigation

  /**
   * Go to Definition:
   * - a tag in a template → the class registered in `scopedElements` (or globally)
   * - a `scopedElements` key → the tags using it
   * - `@my-event` in a template → where it is fired (the tag's class's own dispatches first)
   * - the name in a dispatch → who listens; the name in `addEventListener` → where it is fired
   */
  definitions(fileName: string, offset: number): Loc[] | undefined {
    const sf = this.sourceFile(fileName);
    if (!sf) return undefined;
    const template = this.templateAt(sf, offset);
    if (template) {
      const tag = this.tagAt(template, offset);
      if (tag) return nonEmpty(this.tagTargets(template, tag.name).map((n) => this.targetLoc(n)));
      const binding = this.bindingAt(template, offset);
      if (binding) return nonEmpty(findDispatches(this.a, binding.eventName, this.tagClasses(template, binding.tagName)));
      return undefined;
    }
    const key = this.scopedKeyAt(sf, offset);
    if (key) return nonEmpty(this.openingTagUsages(key));
    const literal = this.stringArgumentAt(sf, offset);
    if (literal) {
      const dispatched = dispatchedEventName(this.a, literal);
      if (dispatched !== undefined) return nonEmpty(findListeners(this.a, dispatched));
      const listened = listenedEventName(literal);
      if (listened !== undefined) return nonEmpty(findDispatches(this.a, listened));
    }
    return undefined;
  }

  /**
   * Find All References:
   * - a `scopedElements` key → the tags using it (opening and closing)
   * - a tag in a template → the keys registering it, and every tag using those keys
   * - an event name (binding, dispatch, `addEventListener`) → its dispatches and listeners
   */
  references(fileName: string, offset: number): Loc[] | undefined {
    const sf = this.sourceFile(fileName);
    if (!sf) return undefined;
    const template = this.templateAt(sf, offset);
    if (template) {
      const tag = this.tagAt(template, offset);
      if (tag) {
        const entries = this.entriesFor(template, tag.name);
        if (entries.length === 0) return undefined;
        return dedupe(entries.flatMap((e) => [loc(entryKey(e)), ...this.tagUsages(e.property, e.tagName)]));
      }
      const binding = this.bindingAt(template, offset);
      if (binding) return this.eventReferences(binding.eventName);
      return undefined;
    }
    const key = this.scopedKeyAt(sf, offset);
    if (key) return this.tagUsages(key.property, key.tagName);
    const literal = this.stringArgumentAt(sf, offset);
    if (literal) {
      const name = dispatchedEventName(this.a, literal) ?? listenedEventName(literal);
      if (name !== undefined) return this.eventReferences(name);
    }
    return undefined;
  }

  private eventReferences(name: string): Loc[] {
    return dedupe([...findDispatches(this.a, name), ...findListeners(this.a, name)]);
  }

  // ------------------------------------------------------------------ rename

  /** The entries a rename at [offset] applies to, and the range of the name there. */
  private renameEntries(fileName: string, offset: number): { entries: ScopedElementEntry[]; start: number; end: number; name: string } | undefined {
    const sf = this.sourceFile(fileName);
    if (!sf) return undefined;
    const template = this.templateAt(sf, offset);
    if (template) {
      const tag = this.tagAt(template, offset);
      if (!tag) return undefined;
      const entries = this.entriesFor(template, tag.name);
      return entries.length > 0 ? { entries, start: tag.start, end: tag.end, name: tag.name } : undefined;
    }
    const key = this.scopedKeyAt(sf, offset);
    if (!key) return undefined;
    const name = entryKey(key);
    const quoted = ts.isStringLiteral(name) ? 1 : 0;
    return { entries: [key], start: name.getStart(sf) + quoted, end: name.end - quoted, name: key.tagName };
  }

  prepareRename(fileName: string, offset: number): RenameTarget | undefined {
    const found = this.renameEntries(fileName, offset);
    return found && { start: found.start, end: found.end, placeholder: found.name };
  }

  /**
   * Renaming a `scopedElements` key (or a tag registered by one) renames the key and the matching opening and
   * closing tags in every template it applies to.
   */
  rename(fileName: string, offset: number, newName: string): TextEdit[] | { error: string } | undefined {
    const found = this.renameEntries(fileName, offset);
    if (!found) return undefined;
    if (!isCustomElementName(newName)) return { error: `'${newName}' is not a valid custom element name (lowercase, starting with a letter, with a hyphen)` };
    // A template rendered by several classes (a base class and its subclasses) may resolve the tag through entries of
    // each: they are renamed together, or the template's tags would no longer match the entries left unrenamed.
    const entries = [...found.entries];
    const templates: LitTemplate[] = [];
    for (let i = 0; i < entries.length; i++) {
      for (const template of this.templatesUsing(entries[i].property, entries[i].tagName)) {
        if (templates.includes(template)) continue;
        templates.push(template);
        for (const entry of this.entriesFor(template, entries[i].tagName)) {
          if (!entries.some((e) => e.property === entry.property)) entries.push(entry);
        }
      }
    }
    const edits: TextEdit[] = [];
    for (const template of templates) {
      for (const usage of this.tagLocs(template, found.name)) edits.push({ ...usage, newText: newName });
    }
    for (const entry of entries) {
      const key = entryKey(entry);
      const sf = key.getSourceFile();
      if (ts.isStringLiteral(key)) {
        edits.push({ fileName: sf.fileName, start: key.getStart(sf) + 1, end: key.end - 1, newText: newName });
      } else {
        edits.push({ fileName: sf.fileName, start: key.getStart(sf), end: key.end, newText: `'${newName}'` });
      }
    }
    return dedupe(edits);
  }

  // ------------------------------------------------------------------ completion

  /**
   * Completion in a template:
   * - an opening tag name → the tags available in `scopedElements` (inherited and spread entries included)
   * - `@` on an element → the events its class fires
   * - other attribute names → its class's reactive properties: `.prop`, `attribute`, `?attribute` for booleans
   */
  completions(fileName: string, offset: number): CompletionResult | undefined {
    const sf = this.sourceFile(fileName);
    if (!sf) return undefined;
    const template = this.templateAt(sf, offset);
    if (!template) return undefined;
    const context = markupContextAt(template, offset - template.start);
    if (!context) return undefined;
    const start = template.start + context.prefixStart;
    let end = offset;
    while (end < template.end && /[\w.\-:?@]/.test(sf.text[end])) end++;
    const hasValue = /^\s*=/.test(sf.text.slice(end, end + 8));

    if (context.kind === 'tagName') {
      const byTag = new Map<string, Set<string>>();
      for (const owner of ownerClasses(this.a, template)) {
        for (const [tagName, entries] of scopedElementsOf(this.a, owner)) {
          const classes = byTag.get(tagName) ?? new Set<string>();
          for (const entry of entries) {
            const cls = resolveElementClassLike(this.a, entry);
            const name = cls ? className(cls) : undefined;
            if (name) classes.add(name);
          }
          byTag.set(tagName, classes);
        }
      }
      const items: CompletionData[] = [...byTag].map(([tagName, classes]) => ({
        label: tagName,
        kind: 'tag',
        detail: [...classes].join(' | ') || 'scopedElements',
        description: 'scoped',
      }));
      return items.length > 0 ? { start, end, hasValue: false, items } : undefined;
    }

    const typed = sf.text.slice(start, offset);
    const classes = this.tagClasses(template, context.tagName);
    if (typed.startsWith('@')) {
      const items: CompletionData[] = [];
      for (const cls of classes) {
        for (const event of eventsFiredBy(this.a, cls)) {
          if (items.some((i) => i.label === `@${event}`)) continue;
          items.push({ label: `@${event}`, kind: 'event', detail: className(cls) ?? 'event', description: `fired by <${context.tagName}>` });
        }
      }
      return items.length > 0 ? { start, end, hasValue, items } : undefined;
    }

    const caret = offset - template.start;
    const bound = new Set(
      context.attributes.filter((a) => !(caret >= a.start && caret <= a.end)).map((a) => a.name.replace(/^[.?]+/, '').toLowerCase()),
    );
    const items: CompletionData[] = [];
    const seen = new Set<string>();
    for (const cls of classes) {
      for (const property of propertiesOf(this.a, cls)) {
        if (seen.has(property.name)) continue;
        seen.add(property.name);
        if (bound.has(property.name.toLowerCase()) || (property.attribute && bound.has(property.attribute))) continue;
        const description = property.owner;
        items.push({ label: `.${property.name}`, kind: 'property', detail: property.type, description });
        if (property.attribute === undefined) continue;
        items.push({ label: property.attribute, kind: 'attribute', detail: property.type, description });
        if (isBooleanProperty(property)) items.push({ label: `?${property.attribute}`, kind: 'booleanAttribute', detail: property.type, description });
      }
    }
    return items.length > 0 ? { start, end, hasValue, items } : undefined;
  }

  // ------------------------------------------------------------------ hover

  /** What a tag resolves to: the registering `scopedElements` entries, or the global definitions. */
  hover(fileName: string, offset: number): HoverResult | undefined {
    const sf = this.sourceFile(fileName);
    if (!sf) return undefined;
    const template = this.templateAt(sf, offset);
    const tag = template && this.tagAt(template, offset);
    if (!template || !tag) return undefined;
    const registrations: Registration[] = [];
    const add = (r: Registration): void => {
      if (!registrations.some((x) => x.elementClass === r.elementClass && x.file === r.file && x.source === r.source)) registrations.push(r);
    };
    for (const owner of ownerClasses(this.a, template)) {
      for (const entry of scopedElementsOf(this.a, owner).get(tag.name) ?? []) {
        const cls = resolveElementClassLike(this.a, entry);
        add({
          elementClass: (cls && className(cls)) ?? entryValue(entry)?.getText() ?? '?',
          file: cls ? path.basename(cls.getSourceFile().fileName) : undefined,
          source: `${className(owner) ?? 'class'}.scopedElements`,
        });
      }
    }
    if (registrations.length === 0) {
      for (const definition of findGlobalDefinitions(this.a, tag.name)) {
        const cls = definition.elementClass;
        add({
          elementClass: (cls && className(cls)) ?? '?',
          file: path.basename((cls ?? definition.site).getSourceFile().fileName),
          source: `global (${definition.how})`,
        });
      }
    }
    return registrations.length > 0 ? { start: tag.start, end: tag.end, tagName: tag.name, registrations } : undefined;
  }

  // ------------------------------------------------------------------ diagnostics

  diagnostics(fileName: string, options: DiagnosticOptions = DEFAULT_DIAGNOSTIC_OPTIONS): LitDiagnostic[] {
    const sf = this.sourceFile(fileName);
    if (!sf) return [];
    const result: LitDiagnostic[] = [];
    if (options.missingScopedElement) {
      for (const missing of this.missingTags(sf, options)) {
        const where = missing.missingIn.map((c) => MESSAGES.scopedElementsOf(className(c))).join(', ');
        result.push({ code: 'missing-scoped-element', start: missing.tag.start, end: missing.tag.end, message: MESSAGES.missing(missing.tag.name, where) });
      }
    }
    if (options.unusedScopedElement) {
      for (const entry of this.unusedEntries(sf)) {
        const key = entryKey(entry);
        result.push({ code: 'unused-scoped-element', start: key.getStart(sf), end: key.end, message: MESSAGES.unused(entry.tagName) });
      }
    }
    if (options.unknownEvent) {
      const ignored = patterns(options.ignoredEvents);
      for (const template of factsOf(sf).templates) {
        for (const binding of template.bindings) {
          const name = binding.eventName;
          if (isNativeEvent(name) || ignored.some((p) => p.test(name))) continue;
          if (findDispatches(this.a, name).length > 0) continue;
          result.push({ code: 'unknown-event', start: binding.start, end: binding.end, message: MESSAGES.unknownEvent(name) });
        }
      }
    }
    if (options.unheardEvent) {
      for (const call of factsOf(sf).calls) {
        const argument = call.arguments?.[0];
        if (!argument || literalString(argument) === undefined) continue;
        const name = dispatchedEventName(this.a, argument);
        if (name === undefined || findListeners(this.a, name).length > 0) continue;
        result.push({ code: 'unheard-event', start: argument.getStart(sf), end: argument.end, message: MESSAGES.unheardEvent(name) });
      }
    }
    return result;
  }

  /**
   * Custom elements used in a template but not registered in the `scopedElements` of the classes rendering it.
   * Only classes using scoped elements (declaring `scopedElements` or applying `ScopedElementsMixin`, directly or
   * through a super class) are checked.
   */
  private missingTags(sf: ts.SourceFile, options: DiagnosticOptions) {
    const ignored = patterns(options.ignoredTags);
    const result: { tag: TagOccurrence; template: LitTemplate; owners: ClassLike[]; missingIn: ClassLike[] }[] = [];
    for (const template of factsOf(sf).templates) {
      const owners = ownerClasses(this.a, template).filter((o) => usesScopedElements(this.a, o));
      if (owners.length === 0) continue;
      for (const tag of template.tags) {
        if (tag.closing || ignored.some((p) => p.test(tag.name))) continue;
        const missingIn = owners
          .filter((o) => !scopedElementsOf(this.a, o).has(tag.name))
          .sort((x, y) => (className(x) ?? '').localeCompare(className(y) ?? ''));
        if (missingIn.length === 0) continue;
        // Only search for a global definition once the tag is known to be missing.
        if (options.ignoreGlobalElements && isDefinedGlobally(this.a, tag.name)) continue;
        result.push({ tag, template, owners, missingIn });
      }
    }
    return result;
  }

  /** `scopedElements` entries of [sf] whose tag is used in none of the templates they apply to. */
  private unusedEntries(sf: ts.SourceFile): ScopedElementEntry[] {
    const result: ScopedElementEntry[] = [];
    for (const property of factsOf(sf).registrations) {
      const literal = property.parent as ts.ObjectLiteralExpression;
      if (!isScopedElementsObject(this.a, literal)) continue;
      const entry = { tagName: nameText(property.name)!, property };
      if (this.tagUsages(property, entry.tagName).length === 0) result.push(entry);
    }
    return result;
  }

  // ------------------------------------------------------------------ quick fixes

  /** Fixes for the diagnostics of [fileName] overlapping [start]..[end]. */
  codeFixes(fileName: string, start: number, end: number, options: DiagnosticOptions = DEFAULT_DIAGNOSTIC_OPTIONS): CodeFix[] {
    const sf = this.sourceFile(fileName);
    if (!sf) return [];
    const overlaps = (s: number, e: number) => s <= end && e >= start;
    const fixes: CodeFix[] = [];
    if (options.missingScopedElement) {
      for (const missing of this.missingTags(sf, options)) {
        if (!overlaps(missing.tag.start, missing.tag.end)) continue;
        const enclosing = enclosingClass(missing.template.node);
        const qualify = missing.owners.length > 1 || missing.missingIn[0] !== enclosing || missing.missingIn.length > 1;
        const elementClass = findElementClass(this.a, missing.tag.name);
        for (const cls of missing.missingIn) {
          const literal = ownObjectLiteral(cls);
          if (!literal) continue;
          const name = className(cls);
          fixes.push({
            title: qualify && name ? MESSAGES.addFixQualified(missing.tag.name, name) : MESSAGES.addFix(missing.tag.name),
            code: 'missing-scoped-element',
            edits: this.addEntryEdits(literal, missing.tag.name, elementClass),
            preferred: missing.missingIn.length === 1,
          });
        }
      }
    }
    if (options.unusedScopedElement) {
      for (const entry of this.unusedEntries(sf)) {
        const key = entryKey(entry);
        if (!overlaps(key.getStart(sf), key.end)) continue;
        fixes.push({ title: MESSAGES.removeFix(entry.tagName), code: 'unused-scoped-element', edits: [removeEntryEdit(entry)], preferred: true });
      }
    }
    return fixes;
  }

  /**
   * Adds `'tag-name': ElementClass` to a `scopedElements` object literal (maybe in another file, when the template
   * is rendered by a sub function), and imports the class. Without a known class its name is guessed from the tag.
   */
  private addEntryEdits(literal: ts.ObjectLiteralExpression, tagName: string, elementClass: ClassLike | undefined): TextEdit[] {
    const sf = literal.getSourceFile();
    const text = sf.text;
    const valueName = (elementClass && className(elementClass)) ?? classNameFor(tagName);
    const firstKey = literal.properties.find((p) => p.name && ts.isStringLiteral(p.name))?.name;
    const quote = firstKey && firstKey.getText(sf).startsWith('"') ? '"' : "'";
    const entry = `${quote}${tagName}${quote}: ${valueName}`;
    const edits: TextEdit[] = [];
    const properties = literal.properties;
    const line = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line;
    const indentOf = (pos: number) => /^[ \t]*/.exec(text.slice(text.lastIndexOf('\n', pos - 1) + 1))![0];
    const open = literal.getStart(sf);
    if (properties.length === 0) {
      if (line(open) === line(literal.end)) {
        edits.push({ fileName: sf.fileName, start: open, end: literal.end, newText: `{ ${entry} }` });
      } else {
        const indent = indentOf(open);
        edits.push({ fileName: sf.fileName, start: open, end: literal.end, newText: `{\n${indent}  ${entry},\n${indent}}` });
      }
    } else {
      const last = properties[properties.length - 1];
      const trailingComma = properties.hasTrailingComma;
      const after = trailingComma ? text.indexOf(',', last.end) + 1 : last.end;
      if (line(open) === line(last.getStart(sf))) {
        edits.push({ fileName: sf.fileName, start: after, end: after, newText: trailingComma ? ` ${entry},` : `, ${entry}` });
      } else {
        const indent = indentOf(last.getStart(sf));
        edits.push({ fileName: sf.fileName, start: after, end: after, newText: trailingComma ? `\n${indent}${entry},` : `,\n${indent}${entry}` });
      }
    }
    if (elementClass) {
      const edit = importEdit(sf, elementClass);
      if (edit) edits.push(edit);
    }
    return edits;
  }

  // ------------------------------------------------------------------ code lenses

  /**
   * Links shown above the code, as the gutter icons of the JetBrains plugin:
   * - on a `scopedElements` key → templates using the tag
   * - on the event name of a dispatch → listeners; of `addEventListener` → dispatches
   * - on `@event` bindings → dispatches
   */
  codeLenses(fileName: string): CodeLensData[] {
    const sf = this.sourceFile(fileName);
    if (!sf) return [];
    const result: CodeLensData[] = [];
    const facts = factsOf(sf);
    for (const property of facts.registrations) {
      if (!isScopedElementsObject(this.a, property.parent as ts.ObjectLiteralExpression)) continue;
      const entry = { tagName: nameText(property.name)!, property };
      const usages = this.openingTagUsages(entry);
      const key = entryKey(entry);
      if (usages.length > 0) result.push({ start: key.getStart(sf), end: key.end, title: MESSAGES.usedIn(usages.length), locations: usages });
    }
    for (const call of facts.calls) {
      const argument = call.arguments?.[0];
      if (!argument || literalString(argument) === undefined) continue;
      const dispatched = dispatchedEventName(this.a, argument);
      if (dispatched !== undefined) {
        const listeners = findListeners(this.a, dispatched);
        if (listeners.length > 0) result.push({ start: argument.getStart(sf), end: argument.end, title: MESSAGES.listenedIn(listeners.length), locations: listeners });
        continue;
      }
      const listened = listenedEventName(argument);
      if (listened !== undefined) {
        const dispatches = findDispatches(this.a, listened);
        if (dispatches.length > 0) result.push({ start: argument.getStart(sf), end: argument.end, title: MESSAGES.firedIn(dispatches.length), locations: dispatches });
      }
    }
    for (const template of facts.templates) {
      for (const binding of template.bindings) {
        const dispatches = findDispatches(this.a, binding.eventName, this.tagClasses(template, binding.tagName));
        if (dispatches.length > 0) result.push({ start: binding.start, end: binding.end, title: MESSAGES.firedIn(dispatches.length), locations: dispatches });
      }
    }
    return result.sort((x, y) => x.start - y.start);
  }
}

/** Removes an entry, with the line break and indentation before it, so no blank line is left. */
function removeEntryEdit(entry: ScopedElementEntry): TextEdit {
  const property = entry.property;
  const literal = property.parent as ts.ObjectLiteralExpression;
  const sf = literal.getSourceFile();
  const text = sf.text;
  const properties = literal.properties;
  const index = properties.indexOf(property);
  const next = properties[index + 1];
  const previous = properties[index - 1];
  if (next) return { fileName: sf.fileName, start: property.getStart(sf), end: next.getStart(sf), newText: '' };
  const afterComma = (pos: number) => {
    const match = /^\s*,/.exec(text.slice(pos));
    return match ? pos + match[0].length : pos;
  };
  const end = properties.hasTrailingComma ? afterComma(property.end) : property.end;
  if (previous) {
    const start = properties.hasTrailingComma ? afterComma(previous.end) : previous.end;
    return { fileName: sf.fileName, start, end, newText: '' };
  }
  return { fileName: sf.fileName, start: literal.getStart(sf) + 1, end: literal.end - 1, newText: '' };
}

function patterns(sources: string[]): RegExp[] {
  const result: RegExp[] = [];
  for (const source of sources) {
    try {
      result.push(new RegExp(`^(?:${source})$`));
    } catch {
      // invalid patterns are ignored
    }
  }
  return result;
}

function nonEmpty<T>(items: T[]): T[] | undefined {
  const unique = dedupe(items as unknown as Loc[]) as unknown as T[];
  return unique.length > 0 ? unique : undefined;
}

function dedupe<T extends Loc>(items: T[]): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const key = `${item.fileName}:${item.start}:${item.end}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
