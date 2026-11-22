import * as ts from 'typescript';
import { Analyzer } from './analyzer';
import { factsOf } from './facts';
import { classHierarchy } from './scopedElements';
import {
  callOfFirstArgument,
  calleeName,
  ClassLike,
  className,
  enclosingClass,
  extendsExpression,
  isSuperCall,
  literalString,
  Loc,
  nameText,
  variableHolding,
} from './syntax';

const EVENT_CONSTRUCTORS = new Set(['CustomEvent', 'Event']);
const ADD_LISTENER = 'addEventListener';
const MAX_DEPTH = 8;
const EVENT_SUPERCLASS = /\b(CustomEvent|Event)\b/;
// `@fires my-event - text`, `@fires {CustomEvent<T>} my-event`, `@event my-event`
const DOC_EVENT = /@(?:fires|event)\s+(?:\{[^}\n]*}\s*)?([A-Za-z][\w:.\-]*)/g;

/** Where an event is fired, and the class firing it (when the code is in a class). */
export interface Dispatch {
  loc: Loc;
  cls?: ClassLike;
}

export function loc(node: ts.Node): Loc {
  const sf = node.getSourceFile();
  return { fileName: sf.fileName, start: node.getStart(sf), end: node.end };
}

// ---------------------------------------------------------------- JS expressions

/** True when [call]'s first argument is the name of an event it fires. */
export function isDispatchCall(a: Analyzer, call: ts.CallExpression | ts.NewExpression): boolean {
  if (ts.isNewExpression(call)) return EVENT_CONSTRUCTORS.has(calleeName(call) ?? '');
  if (isSuperCall(call)) return isEventClass(a, enclosingClass(call));
  return a.eventHelpers.has(calleeName(call) ?? '');
}

function isListenerCall(call: ts.CallExpression | ts.NewExpression): boolean {
  return ts.isCallExpression(call) && calleeName(call) === ADD_LISTENER;
}

/**
 * Event name when [literal] names a fired event: first argument of `new CustomEvent(...)` / `new Event(...)`,
 * of an event helper call, or of the `super(...)` call of an `Event` subclass.
 */
export function dispatchedEventName(a: Analyzer, literal: ts.Node): string | undefined {
  const call = callOfFirstArgument(literal);
  return call && isDispatchCall(a, call) ? literalString(literal) : undefined;
}

/** Event name when [literal] is the first argument of `x.addEventListener(...)`. */
export function listenedEventName(literal: ts.Node): string | undefined {
  const call = callOfFirstArgument(literal);
  return call && isListenerCall(call) ? literalString(literal) : undefined;
}

/** True for a class extending `Event` or `CustomEvent`, directly or not. */
function isEventClass(a: Analyzer, cls: ClassLike | undefined): boolean {
  if (!cls) return false;
  return classHierarchy(a, cls).some((c) => EVENT_CONSTRUCTORS.has(className(c) ?? '') || EVENT_SUPERCLASS.test(extendsExpression(c)?.getText() ?? ''));
}

/**
 * Evaluates an event name: a string literal, or a constant initialized with one (variable, static field,
 * enum member, object property such as `Events.CHANGE`), through `( )`, `as const` and `satisfies`.
 */
export function evaluateName(a: Analyzer, expression: ts.Node | undefined, depth = 0): string | undefined {
  if (!expression || depth > MAX_DEPTH) return undefined;
  const literal = literalString(expression);
  if (literal !== undefined) return literal;
  if (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression) || ts.isSatisfiesExpression(expression) || ts.isNonNullExpression(expression)) {
    return evaluateName(a, expression.expression, depth + 1);
  }
  if (!ts.isIdentifier(expression) && !ts.isPropertyAccessExpression(expression) && !ts.isElementAccessExpression(expression)) return undefined;
  const declaration = ts.isElementAccessExpression(expression) ? undefined : a.resolveDeclaration(expression);
  if (declaration) {
    const value = initializerOf(declaration);
    if (value) {
      const name = evaluateName(a, value, depth + 1);
      if (name !== undefined) return name;
    }
  }
  // Constants the declarations don't spell out: `as const` objects, enums, literal types.
  try {
    const type = a.checker.getTypeAtLocation(expression);
    if (type.isStringLiteral()) return type.value;
  } catch {
    // no type information
  }
  return undefined;
}

function initializerOf(declaration: ts.Declaration): ts.Node | undefined {
  if (ts.isVariableDeclaration(declaration) || ts.isPropertyDeclaration(declaration) || ts.isEnumMember(declaration)) return declaration.initializer;
  if (ts.isPropertyAssignment(declaration)) return declaration.initializer;
  return undefined;
}

// ---------------------------------------------------------------- declarations

/** An event named in a JSDoc `@fires` / `@event` tag of a class. */
export interface DocumentedEvent {
  name: string;
  loc: Loc;
}

/** Events declared in the JSDoc comment of [cls] with `@fires` or `@event`. */
export function documentedEvents(cls: ClassLike): DocumentedEvent[] {
  const sf = cls.getSourceFile();
  const holder = variableHolding(cls);
  const anchors: ts.Node[] = [cls];
  if (holder) anchors.push(holder.parent.parent ?? holder);
  const result: DocumentedEvent[] = [];
  const seen = new Set<number>();
  for (const anchor of anchors) {
    for (const range of ts.getLeadingCommentRanges(sf.text, anchor.pos) ?? []) {
      if (seen.has(range.pos)) continue;
      seen.add(range.pos);
      const text = sf.text.slice(range.pos, range.end);
      if (!text.startsWith('/**')) continue;
      for (const match of text.matchAll(DOC_EVENT)) {
        const start = range.pos + match.index! + match[0].length - match[1].length;
        result.push({ name: match[1], loc: { fileName: sf.fileName, start, end: start + match[1].length } });
      }
    }
  }
  return result;
}

// ---------------------------------------------------------------- searches

/**
 * Places that fire [eventName]. With [listenerTagClasses] (the classes of the element the listener is attached to),
 * dispatches from those classes or their super classes are preferred; events can bubble from any descendant, so all
 * dispatches are returned when those classes fire nothing.
 */
export function findDispatches(a: Analyzer, eventName: string, listenerTagClasses: ClassLike[] = []): Loc[] {
  const all = a.memo('dispatches', eventName, () => computeDispatches(a, eventName));
  if (listenerTagClasses.length > 0) {
    const hierarchy = new Set(listenerTagClasses.flatMap((c) => classHierarchy(a, c)));
    const own = all.filter((d) => d.cls && hierarchy.has(d.cls));
    if (own.length > 0) return own.map((d) => d.loc);
  }
  return all.map((d) => d.loc);
}

function computeDispatches(a: Analyzer, eventName: string): Dispatch[] {
  const all: Dispatch[] = [];
  for (const sf of a.eventSourceFiles()) {
    const mentionsName = sf.text.includes(eventName);
    for (const call of factsOf(sf).calls) {
      const argument = call.arguments?.[0];
      if (!argument) continue;
      const literal = literalString(argument);
      if (literal !== undefined ? literal !== eventName : !mentionsName && !isNameLike(argument)) continue;
      if (!isDispatchCall(a, call) || evaluateName(a, argument) !== eventName) continue;
      if (isSuperCall(call)) {
        // Event subclass: the events are fired where the class is instantiated.
        const eventClass = enclosingClass(call)!;
        const instantiations = instantiationsOf(a, eventClass);
        if (instantiations.length === 0) all.push({ loc: loc(argument), cls: eventClass });
        else for (const created of instantiations) all.push({ loc: loc(created), cls: enclosingClass(created) });
      } else {
        all.push({ loc: loc(argument), cls: enclosingClass(call) });
      }
    }
  }
  // `@fires` in the JSDoc of a class that fires nothing visible itself (a dispatch is a better target).
  const dispatching = new Set(all.map((d) => d.cls).filter((c) => !!c));
  for (const sf of a.eventSourceFiles()) {
    if (!sf.text.includes(eventName)) continue;
    for (const cls of factsOf(sf).classes) {
      if (dispatching.has(cls)) continue;
      for (const documented of documentedEvents(cls)) if (documented.name === eventName) all.push({ loc: documented.loc, cls });
    }
  }
  // An event map entry only says the event exists: a target when nothing else is found.
  if (all.length === 0) all.push(...eventMapEntries(a, eventName).map((l) => ({ loc: l })));
  const seen = new Set<string>();
  return all.filter((d) => {
    const key = `${d.loc.fileName}:${d.loc.start}:${d.loc.end}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Constants can be imported from another file: identifiers and property accesses must be evaluated. */
function isNameLike(node: ts.Node): boolean {
  return ts.isIdentifier(node) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) || ts.isParenthesizedExpression(node) || ts.isAsExpression(node);
}

/** Names of the entries of TypeScript event maps declaring [eventName]. */
function eventMapEntries(a: Analyzer, eventName: string): Loc[] {
  const result: Loc[] = [];
  for (const sf of a.eventSourceFiles()) {
    for (const signature of factsOf(sf).eventMapEntries) {
      if (nameText(signature.name) === eventName) result.push(loc(signature.name));
    }
  }
  return result;
}

/** Places that listen to [eventName]: `@event-name=` template bindings and `addEventListener(...)` calls. */
export function findListeners(a: Analyzer, eventName: string): Loc[] {
  return a.memo('listeners', eventName, () => {
    const result: Loc[] = [];
    for (const sf of a.searchFiles()) {
      const facts = factsOf(sf);
      for (const template of facts.templates) {
        for (const binding of template.bindings) {
          if (binding.eventName === eventName) result.push({ fileName: sf.fileName, start: binding.start, end: binding.end });
        }
      }
      const mentionsName = sf.text.includes(eventName);
      for (const call of facts.calls) {
        if (!isListenerCall(call)) continue;
        const argument = call.arguments?.[0];
        if (!argument) continue;
        const literal = literalString(argument);
        if (literal !== undefined ? literal !== eventName : !mentionsName && !isNameLike(argument)) continue;
        if (evaluateName(a, argument) === eventName) result.push(loc(argument));
      }
    }
    return result;
  });
}

/**
 * Names of the events fired by code in [cls] or its super classes: dispatch calls, instantiations of `Event`
 * subclasses, and events declared with JSDoc `@fires`.
 */
export function eventsFiredBy(a: Analyzer, cls: ClassLike): string[] {
  return a.memo('eventsFiredBy', cls, () => {
    const names = new Set<string>();
    for (const current of classHierarchy(a, cls)) {
      for (const documented of documentedEvents(current)) names.add(documented.name);
      const sf = current.getSourceFile();
      for (const call of factsOf(sf).calls) {
        if (call.pos < current.pos || call.end > current.end || isSuperCall(call)) continue;
        if (isDispatchCall(a, call)) {
          const name = evaluateName(a, call.arguments?.[0]);
          if (name !== undefined) names.add(name);
        } else if (ts.isNewExpression(call)) {
          const created = a.resolveClass(call.expression);
          const name = created && eventSubclassName(a, created);
          if (name !== undefined) names.add(name);
        }
      }
    }
    return [...names];
  });
}

/** The event name an `Event` subclass passes to `super(...)` in its constructor. */
function eventSubclassName(a: Analyzer, eventClass: ClassLike): string | undefined {
  if (!isEventClass(a, eventClass)) return undefined;
  const constructor = eventClass.members.find(ts.isConstructorDeclaration);
  if (!constructor?.body) return undefined;
  let superCall: ts.CallExpression | undefined;
  const visit = (node: ts.Node): void => {
    if (superCall) return;
    if (isSuperCall(node)) superCall = node;
    else ts.forEachChild(node, visit);
  };
  visit(constructor.body);
  return superCall ? evaluateName(a, superCall.arguments[0]) : undefined;
}

/** `new EventClass(...)` expressions in the event sources. */
function instantiationsOf(a: Analyzer, eventClass: ClassLike): ts.NewExpression[] {
  const declaration = eventClass.name ? eventClass : variableHolding(eventClass);
  if (!declaration) return [];
  const result: ts.NewExpression[] = [];
  for (const reference of a.findReferences(declaration, a.eventSourceFiles())) {
    const parent = reference.parent;
    if (ts.isNewExpression(parent) && parent.expression === reference && !result.includes(parent)) result.push(parent);
  }
  return result;
}
