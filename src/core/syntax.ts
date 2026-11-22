import * as ts from 'typescript';

export type ClassLike = ts.ClassDeclaration | ts.ClassExpression;

/** A range of a file: what navigation, references and diagnostics point at. */
export interface Loc {
  fileName: string;
  start: number;
  end: number;
}

export function isClassLike(node: ts.Node | undefined): node is ClassLike {
  return !!node && (ts.isClassDeclaration(node) || ts.isClassExpression(node));
}

/** Strips `( )`, `as`, `satisfies`, `!` and `<T>` from an expression. */
export function unwrap(node: ts.Node | undefined): ts.Node | undefined {
  let current = node;
  while (
    current &&
    (ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isNonNullExpression(current) ||
      ts.isTypeAssertionExpression(current))
  ) {
    current = current.expression;
  }
  return current;
}

/** The closest class containing [node] (or [node] itself when [includeSelf]). */
export function enclosingClass(node: ts.Node | undefined, includeSelf = true): ClassLike | undefined {
  let current = includeSelf ? node : node?.parent;
  while (current) {
    if (isClassLike(current)) return current;
    current = current.parent;
  }
  return undefined;
}

export function ancestor<T extends ts.Node>(node: ts.Node | undefined, test: (n: ts.Node) => n is T): T | undefined {
  let current = node?.parent;
  while (current) {
    if (test(current)) return current;
    current = current.parent;
  }
  return undefined;
}

export function isAncestor(parent: ts.Node, node: ts.Node, strict = true): boolean {
  let current: ts.Node | undefined = strict ? node.parent : node;
  while (current) {
    if (current === parent) return true;
    current = current.parent;
  }
  return false;
}

/** Text of a property, member or binding name; undefined for computed names that aren't literals. */
export function nameText(name: ts.Node | undefined): string | undefined {
  if (!name) return undefined;
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name)) return name.text;
  if (ts.isStringLiteral(name) || ts.isNumericLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) return name.text;
  if (ts.isComputedPropertyName(name)) return literalString(name.expression);
  return undefined;
}

/** The value of a string literal, including a template literal without `${...}`. No resolving. */
export function literalString(node: ts.Node | undefined): string | undefined {
  if (!node) return undefined;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return undefined;
}

/** The name of a class: its own, or the variable holding a class expression. */
export function className(cls: ClassLike): string | undefined {
  if (cls.name) return cls.name.text;
  const holder = variableHolding(cls);
  return holder && ts.isIdentifier(holder.name) ? holder.name.text : undefined;
}

/** `const X = class {}`: the variable whose initializer is [node]. */
export function variableHolding(node: ts.Node): ts.VariableDeclaration | undefined {
  let parent = node.parent;
  while (parent && (ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent) || ts.isSatisfiesExpression(parent))) parent = parent.parent;
  return parent && ts.isVariableDeclaration(parent) && unwrap(parent.initializer) === node ? parent : undefined;
}

/** The node whose name the class is referenced by: the class declaration, or the variable holding the expression. */
export function classDeclarationNode(cls: ClassLike): ts.Declaration | undefined {
  if (ts.isClassDeclaration(cls)) return cls;
  return variableHolding(cls);
}

/** A class, or a variable initialized with a class expression, as a class. */
export function asClass(node: ts.Node | undefined): ClassLike | undefined {
  if (!node) return undefined;
  if (isClassLike(node)) return node;
  if (ts.isVariableDeclaration(node)) {
    const init = unwrap(node.initializer);
    if (init && ts.isClassExpression(init)) return init;
  }
  return undefined;
}

/** The `extends` expression of a class. */
export function extendsExpression(cls: ClassLike): ts.Expression | undefined {
  for (const clause of cls.heritageClauses ?? []) {
    if (clause.token === ts.SyntaxKind.ExtendsKeyword) return clause.types[0]?.expression;
  }
  return undefined;
}

/** Name of the function called: `fire` for `this.fire()`, `CustomEvent` for `new CustomEvent()`. */
export function calleeName(call: ts.CallExpression | ts.NewExpression): string | undefined {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return undefined;
}

export function isSuperCall(node: ts.Node): node is ts.CallExpression {
  return ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.SuperKeyword;
}

/** The call or `new` expression [node] is the first argument of. */
export function callOfFirstArgument(node: ts.Node): ts.CallExpression | ts.NewExpression | undefined {
  const parent = node.parent;
  if (!parent || !(ts.isCallExpression(parent) || ts.isNewExpression(parent))) return undefined;
  return parent.arguments?.[0] === node ? parent : undefined;
}

/** Members of a class, with their name. */
export function memberName(member: ts.ClassElement): string | undefined {
  return nameText(member.name);
}

/** Expressions returned by [fn] itself (not by nested functions or classes). */
export function returnedExpressions(fn: ts.FunctionLikeDeclaration): ts.Expression[] {
  const result: ts.Expression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isReturnStatement(node)) {
      if (node.expression) result.push(node.expression);
      return;
    }
    if (ts.isFunctionLike(node) || isClassLike(node)) return;
    ts.forEachChild(node, visit);
  };
  if (fn.body) ts.forEachChild(fn.body, visit);
  return result;
}

/** All descendants of [root] matching [test], in document order. */
export function descendants<T extends ts.Node>(root: ts.Node, test: (n: ts.Node) => n is T): T[] {
  const result: T[] = [];
  const visit = (node: ts.Node): void => {
    if (test(node)) result.push(node);
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(root, visit);
  return result;
}

/** The deepest node of [sf] containing [offset] (end inclusive, so a caret right after a word is on it). */
export function nodeAt(sf: ts.SourceFile, offset: number): ts.Node | undefined {
  let found: ts.Node | undefined;
  const visit = (node: ts.Node): void => {
    if (offset < node.getStart(sf) || offset > node.end) return;
    found = node;
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sf, visit);
  return found;
}

/** Valid custom element names start with a lowercase ASCII letter and contain a hyphen. */
export const CUSTOM_ELEMENT_NAME = '[a-z][a-z0-9._]*-[a-z0-9._\\-]*';
const CUSTOM_ELEMENT_NAME_REGEX = new RegExp(`^${CUSTOM_ELEMENT_NAME}$`);

export function isCustomElementName(name: string): boolean {
  return CUSTOM_ELEMENT_NAME_REGEX.test(name);
}

export function oneLine(text: string, max = 80): string {
  const line = text.replace(/\s+/g, ' ');
  return line.length > max ? `${line.slice(0, max - 3)}…` : line;
}
