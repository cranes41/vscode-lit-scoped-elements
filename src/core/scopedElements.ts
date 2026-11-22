import * as ts from 'typescript';
import { Analyzer } from './analyzer';
import {
  ancestor,
  ClassLike,
  classDeclarationNode,
  enclosingClass,
  extendsExpression,
  isAncestor,
  isClassLike,
  memberName,
  nameText,
  returnedExpressions,
  unwrap,
} from './syntax';
import { LitTemplate } from './templates';

/** One `'tag-name': ElementClass` entry of a `scopedElements` declaration. */
export interface ScopedElementEntry {
  tagName: string;
  property: ts.ObjectLiteralElementLike;
}

export const MEMBER_NAME = 'scopedElements';
const MIXIN_NAME = 'ScopedElementsMixin';
const MAX_VARIABLE_DEPTH = 5;
const MAX_DEPTH = 16;
const MAX_SPREAD_DEPTH = 4;
const MAX_OWNER_DEPTH = 8;
const MAX_SUBCLASSES = 64;

export function entryValue(entry: ScopedElementEntry): ts.Expression | undefined {
  const property = entry.property;
  if (ts.isPropertyAssignment(property)) return property.initializer;
  if (ts.isShorthandPropertyAssignment(property)) return property.name;
  return undefined;
}

/** The key of an entry: `'ui-button'` in `'ui-button': UiButton`. */
export function entryKey(entry: ScopedElementEntry): ts.Node {
  return (entry.property as ts.PropertyAssignment).name;
}

// ------------------------------------------------------------- declarations

/** Expressions that define `scopedElements` in [cls] itself: a field initializer or getter return values. */
export function declarationExpressions(cls: ClassLike): ts.Expression[] {
  for (const member of cls.members) {
    if (ts.isPropertyDeclaration(member) && memberName(member) === MEMBER_NAME && member.initializer) return [member.initializer];
  }
  for (const member of cls.members) {
    if ((ts.isGetAccessorDeclaration(member) || ts.isMethodDeclaration(member)) && memberName(member) === MEMBER_NAME) {
      return returnedExpressions(member);
    }
  }
  return [];
}

/** The object literal written directly in [cls]'s own `scopedElements` declaration, if any. */
export function ownObjectLiteral(cls: ClassLike): ts.ObjectLiteralExpression | undefined {
  for (const expression of declarationExpressions(cls)) {
    const literal = unwrap(expression);
    if (literal && ts.isObjectLiteralExpression(literal)) return literal;
  }
  return undefined;
}

/** True when the class (or one of its supers) declares `scopedElements` or applies `ScopedElementsMixin`. */
export function usesScopedElements(a: Analyzer, cls: ClassLike): boolean {
  return a.memo('usesScopedElements', cls, () => computeUses(a, cls, new Set()));
}

function computeUses(a: Analyzer, cls: ClassLike, visited: Set<ClassLike>): boolean {
  if (visited.has(cls)) return false;
  visited.add(cls);
  if (declarationExpressions(cls).length > 0) return true;
  if (extendsExpressions(a, cls).some((e) => e.getText().includes(MIXIN_NAME))) return true;
  return superClassesOf(a, cls).some((s) => computeUses(a, s, visited));
}

/**
 * All tag names available in [cls], including the ones inherited or spread from other declarations.
 *
 * A tag usually maps to one entry. It maps to several when a `scopedElements` getter has several `return`
 * branches registering it: each branch is a possible registry, so all of its entries are kept.
 */
export function scopedElementsOf(a: Analyzer, cls: ClassLike): Map<string, ScopedElementEntry[]> {
  return a.memo('scopedElements', cls, () => collect(a, cls, new Set(), 0));
}

function collect(a: Analyzer, cls: ClassLike, visited: Set<ClassLike>, depth: number): Map<string, ScopedElementEntry[]> {
  const result = new Map<string, ScopedElementEntry[]>();
  if (depth > MAX_DEPTH || visited.has(cls)) return result;
  visited.add(cls);
  const expressions = declarationExpressions(cls);
  if (expressions.length === 0) {
    // Static members are inherited: no own declaration means the super class one applies.
    // The nearest super class wins for a tag registered by several of them.
    for (const superClass of superClassesOf(a, cls)) {
      for (const [tag, entries] of collect(a, superClass, visited, depth + 1)) if (!result.has(tag)) result.set(tag, entries);
    }
  } else {
    // Each return branch of a getter is an alternative registry: merge them, keeping every entry.
    // Inside one expression, a later entry overrides an earlier one, as in JavaScript.
    for (const expression of expressions) {
      const branch = new Map<string, ScopedElementEntry[]>();
      collectFromExpression(a, expression, cls, branch, visited, depth + 1);
      for (const [tag, entries] of branch) {
        const merged = [...(result.get(tag) ?? [])];
        for (const entry of entries) if (!merged.some((e) => e.property === entry.property)) merged.push(entry);
        result.set(tag, merged);
      }
    }
  }
  return result;
}

function collectFromExpression(
  a: Analyzer,
  expression: ts.Node | undefined,
  owner: ClassLike,
  out: Map<string, ScopedElementEntry[]>,
  visited: Set<ClassLike>,
  depth: number,
): void {
  if (depth > MAX_DEPTH) return;
  const expr = unwrap(expression);
  if (!expr) return;
  if (ts.isObjectLiteralExpression(expr)) {
    for (const element of expr.properties) {
      if (ts.isSpreadAssignment(element)) {
        collectFromExpression(a, element.expression, owner, out, visited, depth + 1);
      } else if (ts.isPropertyAssignment(element) || ts.isShorthandPropertyAssignment(element)) {
        const name = nameText(element.name);
        if (name !== undefined) out.set(name, [{ tagName: name, property: element }]);
      }
    }
    return;
  }
  if (ts.isPropertyAccessExpression(expr) && expr.name.text === MEMBER_NAME) {
    // ...super.scopedElements  /  ...OtherElement.scopedElements
    const qualifier = expr.expression;
    const classes =
      qualifier.kind === ts.SyntaxKind.SuperKeyword
        ? superClassesOf(a, owner)
        : [a.resolveClass(qualifier)].filter((c): c is ClassLike => !!c);
    for (const cls of classes) for (const [tag, entries] of collect(a, cls, new Set(visited), depth + 1)) out.set(tag, entries);
    if (classes.length > 0) return;
  }
  // ...sharedElements, where `const sharedElements = { ... }`
  if (ts.isIdentifier(expr) || ts.isPropertyAccessExpression(expr)) {
    const resolved = a.resolveDeclaration(expr);
    if (resolved && ts.isVariableDeclaration(resolved)) collectFromExpression(a, resolved.initializer, owner, out, visited, depth + 1);
  }
}

/**
 * True when [literal] defines scoped elements: it is the `scopedElements` declaration of its class (field or
 * getter return value), or an object held in a variable that is spread into such a declaration
 * (`const shared = {...}` + `...shared`), possibly through other spread objects.
 */
export function isScopedElementsObject(a: Analyzer, literal: ts.ObjectLiteralExpression): boolean {
  return a.memo('isScopedElementsObject', literal, () => computeIsScopedElementsObject(a, literal, 0));
}

function computeIsScopedElementsObject(a: Analyzer, literal: ts.ObjectLiteralExpression, depth: number): boolean {
  if (depth > MAX_SPREAD_DEPTH) return false;
  const cls = enclosingClass(literal, false);
  if (cls && declarationExpressions(cls).some((e) => unwrap(e) === literal)) return true;

  let holder: ts.Node = literal.parent;
  while (ts.isParenthesizedExpression(holder) || ts.isAsExpression(holder) || ts.isSatisfiesExpression(holder)) holder = holder.parent;
  if (!ts.isVariableDeclaration(holder) || unwrap(holder.initializer) !== literal) return false;
  return a.findReferences(holder).some((reference) => {
    const spread = reference.parent;
    if (!ts.isSpreadAssignment(spread) || !ts.isObjectLiteralExpression(spread.parent)) return false;
    return computeIsScopedElementsObject(a, spread.parent, depth + 1);
  });
}

/** The element class registered for [entry], resolved through imports when possible; else the value itself. */
export function resolveElementClass(a: Analyzer, entry: ScopedElementEntry): ts.Node | undefined {
  const value = unwrap(entryValue(entry));
  if (!value) return undefined;
  if (ts.isIdentifier(value) || ts.isPropertyAccessExpression(value)) {
    const property = entry.property;
    if (ts.isShorthandPropertyAssignment(property)) return a.resolveDeclaration(property.name);
    return a.resolveDeclaration(value);
  }
  return value;
}

export function resolveElementClassLike(a: Analyzer, entry: ScopedElementEntry): ClassLike | undefined {
  const resolved = resolveElementClass(a, entry);
  if (isClassLike(resolved)) return resolved;
  if (resolved && ts.isVariableDeclaration(resolved)) {
    const init = unwrap(resolved.initializer);
    if (init && ts.isClassExpression(init)) return init;
  }
  return undefined;
}

// ---------------------------------------------------------------- inheritance

/**
 * Super classes of [cls], including the ones passed to a mixin in its `extends` clause: `class A extends
 * SomeMixin(Base)`, nested mixins `A(B(Base))`, and mixins applied in a variable, `const Mixed = SomeMixin(Base)` +
 * `extends Mixed` (possibly imported, or a chain of variables). The direct super classes come first.
 */
export function superClassesOf(a: Analyzer, cls: ClassLike): ClassLike[] {
  return a.memo('superClasses', cls, () => {
    const result: ClassLike[] = [];
    for (const expression of extendsExpressions(a, cls)) {
      for (const reference of referencesIn(expression)) {
        if (isCallee(reference)) continue;
        const resolved = a.resolveClass(reference);
        if (resolved && resolved !== cls && !result.includes(resolved)) result.push(resolved);
      }
    }
    return result;
  });
}

/**
 * The `extends` expression of [cls], followed by the initializers of the variables it goes through:
 * for `const Mixed = SomeMixin(Base)` + `class A extends Mixed`, `Mixed` then `SomeMixin(Base)`.
 */
function extendsExpressions(a: Analyzer, cls: ClassLike): ts.Expression[] {
  const root = extendsExpression(cls);
  if (!root) return [];
  const result: ts.Expression[] = [];
  const visited = new Set<ts.VariableDeclaration>();
  const visit = (expression: ts.Expression, depth: number): void => {
    result.push(expression);
    if (depth >= MAX_VARIABLE_DEPTH) return;
    for (const reference of referencesIn(expression)) {
      if (isCallee(reference)) continue;
      const declaration = a.resolveDeclaration(reference);
      if (!declaration || !ts.isVariableDeclaration(declaration) || visited.has(declaration) || !declaration.initializer) continue;
      visited.add(declaration);
      visit(declaration.initializer, depth + 1);
    }
  };
  visit(root, 0);
  return result;
}

/** Identifiers and property accesses in [expression] (itself included), outermost first. */
function referencesIn(expression: ts.Node): ts.Expression[] {
  const result: ts.Expression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAccessExpression(node)) {
      result.push(node);
      visit(node.expression);
      return;
    }
    if (ts.isIdentifier(node)) {
      result.push(node);
      return;
    }
    if (ts.isFunctionLike(node) || isClassLike(node)) return;
    ts.forEachChild(node, visit);
  };
  visit(unwrap(expression) ?? expression);
  return result;
}

/** True for `SomeMixin` in `SomeMixin(Base)`: the mixin itself, not a class. */
function isCallee(reference: ts.Node): boolean {
  const parent = reference.parent;
  return !!parent && ts.isCallExpression(parent) && parent.expression === reference;
}

/** The class whose `extends` clause contains [node]. */
function classExtendingWith(node: ts.Node): ClassLike | undefined {
  const clause = ancestor(node, ts.isHeritageClause);
  if (!clause || clause.token !== ts.SyntaxKind.ExtendsKeyword) return undefined;
  return isClassLike(clause.parent) ? clause.parent : undefined;
}

/**
 * The classes extending the class referenced by [reference]: `class A extends Base`, `class A extends
 * SomeMixin(Base)`, or through variables holding the mixin result, `const Mixed = SomeMixin(Base)` +
 * `class A extends Mixed` (variables are followed with a reference search, so imports and chains of variables work).
 */
function classesExtendingThrough(a: Analyzer, reference: ts.Node): ClassLike[] {
  const result: ClassLike[] = [];
  const visited = new Set<ts.VariableDeclaration>();
  const visit = (node: ts.Node, depth: number): void => {
    const cls = classExtendingWith(node);
    if (cls) {
      if (!result.includes(cls)) result.push(cls);
      return;
    }
    if (depth >= MAX_VARIABLE_DEPTH) return;
    // `const Mixed = SomeMixin(Base)` (or a plain alias, `const Alias = Mixed`).
    const variable = ancestor(node, ts.isVariableDeclaration);
    const initializer = variable?.initializer;
    if (!variable || !initializer || visited.has(variable)) return;
    const parent = node.parent;
    const inCall = !!parent && (ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.arguments?.includes(node as ts.Expression) === true;
    const isValue = inCall || unwrap(initializer) === node;
    if (!isValue || !isAncestor(initializer, node, false)) return;
    visited.add(variable);
    for (const usage of a.findReferences(variable)) visit(usage, depth + 1);
  };
  visit(reference, 0);
  return result;
}

/** Direct subclasses of [cls] in the project, including through mixins. */
export function directSubclasses(a: Analyzer, cls: ClassLike): ClassLike[] {
  return a.memo('directSubclasses', cls, () => {
    const declaration = classDeclarationNode(cls);
    if (!declaration) return [];
    const result: ClassLike[] = [];
    for (const reference of a.findReferences(declaration)) {
      for (const subclass of classesExtendingThrough(a, reference)) {
        if (subclass !== cls && !result.includes(subclass)) result.push(subclass);
      }
    }
    return result;
  });
}

/** [cls] and its super classes, nearest first. */
export function classHierarchy(a: Analyzer, cls: ClassLike): ClassLike[] {
  const result: ClassLike[] = [];
  const queue = [cls];
  while (queue.length > 0 && result.length < 32) {
    const current = queue.shift()!;
    if (result.includes(current)) continue;
    result.push(current);
    queue.push(...superClassesOf(a, current));
  }
  return result;
}

// ---------------------------------------------------------------- template owners

/**
 * The component classes whose `scopedElements` apply to [template].
 *
 * - A template written inside a class (render(), helper methods, arrow callbacks) belongs to that class, and to
 *   its subclasses that use the method holding it: subclasses that don't redefine the method, or whose override
 *   calls `super.method()`. Each of those renders the template with its own `scopedElements`.
 * - A template written in a function or variable outside any class ("sub render function") belongs to every
 *   class that uses it, directly or through other functions, in any file of the project.
 */
export function ownerClasses(a: Analyzer, template: LitTemplate): ClassLike[] {
  return a.memo('owners', template.node, () => [...computeOwners(a, template.node, new Set(), 0)]);
}

function computeOwners(a: Analyzer, node: ts.Node, visited: Set<ts.Node>, depth: number): Set<ClassLike> {
  const cls = enclosingClass(node);
  if (cls) return classAndInheritingSubclasses(a, cls, node);
  if (depth > MAX_OWNER_DEPTH) return new Set();
  const holder = namedHolder(node);
  if (!holder || visited.has(holder)) return new Set();
  visited.add(holder);
  const result = new Set<ClassLike>();
  for (const reference of a.findReferences(holder)) {
    for (const owner of computeOwners(a, reference, visited, depth + 1)) result.add(owner);
  }
  return result;
}

/**
 * [cls] plus its subclasses (transitively, in the project) that run the class member containing [node]:
 * they don't declare a member with the same name, or their override calls `super.<name>`.
 */
function classAndInheritingSubclasses(a: Analyzer, cls: ClassLike, node: ts.Node): Set<ClassLike> {
  const name = enclosingMemberName(cls, node);
  if (name === undefined) return new Set([cls]);
  const result = new Set<ClassLike>([cls]);
  const queue = [cls];
  while (queue.length > 0 && result.size < MAX_SUBCLASSES) {
    const current = queue.shift()!;
    for (const subclass of directSubclasses(a, current)) {
      if (result.has(subclass)) continue;
      const override = ownMember(subclass, name);
      if (!override || callsSuper(override, name)) {
        result.add(subclass);
        queue.push(subclass);
      }
    }
  }
  return result;
}

/** The name of the member of [cls] containing [node]. */
function enclosingMemberName(cls: ClassLike, node: ts.Node): string | undefined {
  let current: ts.Node | undefined = node;
  while (current && current.parent !== cls) current = current.parent;
  return current && current !== cls ? memberName(current as ts.ClassElement) : undefined;
}

function ownMember(cls: ClassLike, name: string): ts.ClassElement | undefined {
  return cls.members.find((m) => memberName(m) === name && !ts.isSetAccessorDeclaration(m));
}

function callsSuper(member: ts.Node, name: string): boolean {
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isPropertyAccessExpression(node) && node.expression.kind === ts.SyntaxKind.SuperKeyword && node.name.text === name) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(member);
  return found;
}

/**
 * The closest named declaration that contains [node] and can be referenced elsewhere: a function declaration
 * (`function renderX() {}`) or a variable (`const renderX = () => html`...``, `const footer = html`...``).
 * Anonymous callbacks (`items.map(i => html`...`)`) are skipped.
 */
function namedHolder(node: ts.Node): ts.Declaration | undefined {
  let current = node.parent;
  while (current && !ts.isSourceFile(current)) {
    if (ts.isVariableDeclaration(current) && ts.isIdentifier(current.name)) return current;
    if (ts.isFunctionDeclaration(current) && current.name) return current;
    current = current.parent;
  }
  return undefined;
}
