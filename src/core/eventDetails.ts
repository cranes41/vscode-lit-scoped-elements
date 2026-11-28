import * as ts from 'typescript';
import { Analyzer } from './analyzer';
import { documentedEvents, evaluateName, isDispatchCall } from './events';
import { factsOf } from './facts';
import { calleeName, ClassLike, enclosingClass, isSuperCall, literalString, nameText, oneLine, unwrap } from './syntax';

/**
 * A visible dispatch of an event: the call creating it, `new CustomEvent(…)` / `new Event(…)`, a helper call
 * (`this.fire(…)`), or the `super(…)` call of an `Event` subclass. [firedBy] is the class containing the call.
 */
export interface EventDispatch {
  call: ts.CallExpression | ts.NewExpression;
  firedBy?: ClassLike;
}

export function isHelperCall(dispatch: EventDispatch): boolean {
  return !ts.isNewExpression(dispatch.call) && !isSuperCall(dispatch.call);
}

/**
 * The visible dispatches of [eventName], and whether the event is also declared without one (JSDoc `@fires` on a
 * class firing nothing visible, or a TypeScript event map entry): such events may be fired in ways that can't be seen.
 */
export function dispatchSummary(a: Analyzer, eventName: string): { dispatches: EventDispatch[]; declaredWithoutDispatch: boolean } {
  return a.memo('dispatchSummary', eventName, () => {
    const dispatches: EventDispatch[] = [];
    for (const sf of a.eventSourceFiles()) {
      const mentionsName = sf.text.includes(eventName);
      for (const call of factsOf(sf).calls) {
        const argument = call.arguments?.[0];
        if (!argument) continue;
        const literal = literalString(argument);
        if (literal !== undefined ? literal !== eventName : !mentionsName && !ts.isIdentifier(argument) && !ts.isPropertyAccessExpression(argument)) continue;
        if (!isDispatchCall(a, call) || evaluateName(a, argument) !== eventName) continue;
        dispatches.push({ call, firedBy: enclosingClass(call) });
      }
    }
    const dispatching = new Set(dispatches.map((d) => d.firedBy));
    let declared = false;
    for (const sf of a.eventSourceFiles()) {
      if (!sf.text.includes(eventName)) continue;
      const facts = factsOf(sf);
      if (facts.eventMapEntries.some((e) => nameText(e.name) === eventName)) declared = true;
      for (const cls of facts.classes) {
        if (!dispatching.has(cls) && documentedEvents(cls).some((d) => d.name === eventName)) declared = true;
      }
    }
    return { dispatches, declaredWithoutDispatch: declared };
  });
}

function optionsObject(node: ts.Node | undefined): ts.ObjectLiteralExpression | undefined {
  const value = unwrap(node);
  return value && ts.isObjectLiteralExpression(value) ? value : undefined;
}

function option(options: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined {
  for (const property of options.properties) {
    if (ts.isPropertyAssignment(property) && nameText(property.name) === name) return property.initializer;
    if (ts.isShorthandPropertyAssignment(property) && property.name.text === name) return property.name;
  }
  return undefined;
}

/**
 * Whether [dispatch] creates a bubbling event: true or false when its options are written in the call
 * (`{ bubbles: true }`, or none at all), undefined when they can't be read (a helper call, options in a variable).
 */
export function bubbles(dispatch: EventDispatch): boolean | undefined {
  if (isHelperCall(dispatch)) return undefined;
  const second = dispatch.call.arguments?.[1];
  if (!second) return false;
  const options = optionsObject(second);
  if (!options || options.properties.some(ts.isSpreadAssignment)) return undefined;
  const value = option(options, 'bubbles');
  if (!value) return false;
  if (value.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (value.kind === ts.SyntaxKind.FalseKeyword) return false;
  return undefined;
}

export function composed(dispatch: EventDispatch): boolean {
  const options = optionsObject(dispatch.call.arguments?.[1]);
  return !!options && option(options, 'composed')?.kind === ts.SyntaxKind.TrueKeyword;
}

/** The `detail` [dispatch] passes: the `detail` option, or a helper call's second argument. */
export function detailOf(dispatch: EventDispatch): ts.Expression | undefined {
  const second = dispatch.call.arguments?.[1];
  if (!second) return undefined;
  if (isHelperCall(dispatch)) return second;
  const options = optionsObject(second);
  return options && option(options, 'detail');
}

function typeOf(a: Analyzer, node: ts.Node): string | undefined {
  try {
    return oneLine(a.checker.typeToString(a.checker.getTypeAtLocation(node), undefined, ts.TypeFormatFlags.NoTruncation), 120);
  } catch {
    return undefined;
  }
}

/** The type of the event [dispatch] creates: `CustomEvent<{ id: number }>`, or an `Event` subclass. */
export function eventType(a: Analyzer, dispatch: EventDispatch): string | undefined {
  const call = dispatch.call;
  if (isSuperCall(call)) return dispatch.firedBy?.name?.text;
  if (isHelperCall(dispatch)) return undefined;
  const constructor = calleeName(call);
  if (!constructor) return undefined;
  if (call.typeArguments?.length) return `${constructor}<${call.typeArguments.map((t) => t.getText()).join(', ')}>`;
  const detail = detailOf(dispatch);
  return detail ? `${constructor}<${typeOf(a, detail) ?? '…'}>` : constructor;
}

export function detailType(a: Analyzer, dispatch: EventDispatch): string | undefined {
  const detail = detailOf(dispatch);
  return detail && typeOf(a, detail);
}

/** The keys of the object literals the dispatches of [eventName] pass as `detail`, with their value's type. */
export function detailKeys(a: Analyzer, eventName: string): Map<string, string | undefined> {
  const keys = new Map<string, string | undefined>();
  for (const dispatch of dispatchSummary(a, eventName).dispatches) {
    const detail = unwrap(detailOf(dispatch));
    if (!detail || !ts.isObjectLiteralExpression(detail)) continue;
    for (const property of detail.properties) {
      const name = nameText(property.name);
      if (name === undefined || keys.has(name)) continue;
      const value = ts.isPropertyAssignment(property) ? property.initializer : ts.isShorthandPropertyAssignment(property) ? property.name : undefined;
      keys.set(name, value && typeOf(a, value));
    }
  }
  return keys;
}

const BINDING_VALUE_START = /^\s*=\s*["']?\$\{\s*$/;

/**
 * The events whose handler [fn] is: a function written in an `@event=${…}` binding, or a method of a class referenced
 * as `this.method` in such a binding in the class's templates.
 */
export function eventsHandledBy(fn: ts.FunctionLikeDeclaration): string[] {
  const sf = fn.getSourceFile();
  const templates = factsOf(sf).templates;
  const result = new Set<string>();
  const fnStart = fn.getStart(sf);
  const holder = templates.find((t) => fnStart > t.start && fn.end < t.end);
  if (holder) {
    const binding = holder.bindings.find((b) => b.end <= fnStart && BINDING_VALUE_START.test(sf.text.slice(b.end, fnStart)));
    if (binding) result.add(binding.eventName);
    return [...result];
  }
  const cls = fn.parent;
  if (!cls || !(ts.isClassDeclaration(cls) || ts.isClassExpression(cls)) || !ts.isMethodDeclaration(fn)) return [];
  const name = nameText(fn.name);
  if (!name) return [];
  const bound = new RegExp(`^\\s*=\\s*["']?\\$\\{\\s*this\\.${name.replace(/[$]/g, '\\$&')}\\s*\\}`);
  for (const template of templates) {
    if (template.start < cls.pos || template.end > cls.end) continue;
    for (const binding of template.bindings) if (bound.test(sf.text.slice(binding.end, binding.end + 200))) result.add(binding.eventName);
  }
  return [...result];
}

// ---------------------------------------------------------------- slots and parts

/**
 * The slots and parts an element class exposes, read from the Lit templates written in it and its super classes
 * (`<slot name="icon">`, `part="label"`, `exportparts="…"`), and from the JSDoc of the custom elements manifest
 * convention (`@slot icon`, `@csspart label`). [complete] is false when a name can't be read (`name=${…}`) or when
 * no template was found: names may then be missing, so nothing should be reported as unknown.
 */
export interface ElementShape {
  slots: string[];
  hasDefaultSlot: boolean;
  parts: string[];
  complete: boolean;
}

const SLOT = /<slot\b((?:[^<>"']|"[^"]*"|'[^']*')*)>/g;
const NAME = /\bname\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/;
const PART = /\b(?:part|exportparts)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const DOC_SLOT = /@slot(?:[ \t]+([A-Za-z][\w-]*))?/g;
const DOC_PART = /@csspart\s+([A-Za-z][\w-]*)/g;

export function shapeOf(a: Analyzer, cls: ClassLike, hierarchy: ClassLike[]): ElementShape {
  return a.memo('shape', cls, () => {
    const slots = new Set<string>();
    const parts = new Set<string>();
    let hasDefault = false;
    let complete = true;
    let templates = 0;
    for (const current of hierarchy) {
      const sf = current.getSourceFile();
      for (const template of factsOf(sf).templates) {
        if (template.start < current.pos || template.end > current.end) continue;
        templates++;
        for (const slot of template.literal.matchAll(SLOT)) {
          const attributes = slot[1];
          const name = NAME.exec(attributes);
          const maskedAttributes = template.masked.slice(slot.index!, slot.index! + slot[0].length);
          if (!name) {
            if (/\bname\s*=/.test(attributes)) complete = false; // name=${…}: blanked
            else hasDefault = true;
            continue;
          }
          const value = name[1] ?? name[2] ?? name[3] ?? '';
          if (!value.trim() || maskedAttributes.includes('\u0001')) complete = false;
          else slots.add(value);
        }
        for (const part of template.literal.matchAll(PART)) {
          const value = part[1] ?? part[2] ?? '';
          // exportparts="inner, inner:outer": the exported name is after the colon.
          for (const item of value.split(/[\s,]+/)) {
            const exported = item.includes(':') ? item.slice(item.indexOf(':') + 1) : item;
            if (exported.trim()) parts.add(exported.trim());
          }
        }
      }
      for (const range of ts.getLeadingCommentRanges(sf.text, current.pos) ?? []) {
        const text = sf.text.slice(range.pos, range.end);
        if (!text.startsWith('/**')) continue;
        for (const match of text.matchAll(DOC_SLOT)) {
          if (match[1]) slots.add(match[1]);
          else hasDefault = true;
        }
        for (const match of text.matchAll(DOC_PART)) parts.add(match[1]);
      }
    }
    return { slots: [...slots], hasDefaultSlot: hasDefault, parts: [...parts], complete: complete && templates > 0 };
  });
}

/** True for a `css`...`` (or `x.css`...``) template. */
export function isCssTemplate(tagged: ts.TaggedTemplateExpression): boolean {
  const tag = tagged.tag;
  return (ts.isIdentifier(tag) && tag.text === 'css') || (ts.isPropertyAccessExpression(tag) && tag.name.text === 'css');
}
