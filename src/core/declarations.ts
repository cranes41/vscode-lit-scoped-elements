import * as ts from 'typescript';
import { Analyzer } from './analyzer';
import { declarationExpressions, MEMBER_NAME, superClassesOf } from './scopedElements';
import { asClass, ClassLike, className, extendsExpression, memberName, unwrap } from './syntax';

const MIXIN_NAME = 'ScopedElementsMixin';
const ELEMENT_BASES = new Set(['HTMLElement', 'LitElement', 'ReactiveElement']);
const MAX_CLASSES = 32;

/** A problem of a `scopedElements` declaration that makes it, or one of its entries, have no effect. */
export interface DeclarationProblem {
  kind: 'not-static' | 'no-mixin' | 'duplicate' | 'not-element';
  node: ts.Node;
  message: string;
  /** For a duplicate key: the entry to remove. */
  entry?: ts.ObjectLiteralElementLike;
}

/** The `scopedElements` field, getter or method of [cls] itself. */
function declaringMember(cls: ClassLike): ts.ClassElement | undefined {
  return cls.members.find(
    (m) => memberName(m) === MEMBER_NAME && (ts.isPropertyDeclaration(m) || ts.isGetAccessorDeclaration(m) || ts.isMethodDeclaration(m)),
  );
}

function isStatic(member: ts.ClassElement): boolean {
  return (ts.getCombinedModifierFlags(member as ts.Declaration) & ts.ModifierFlags.Static) !== 0;
}

/**
 * Problems of the `scopedElements` declaration of [cls]:
 * - not `static`: the mixin reads the static member, so an instance one is ignored
 * - a class to which `ScopedElementsMixin` is not applied (when its whole hierarchy is known)
 * - a key registered twice in the same object: only the last entry counts
 * - a value that is not an element class: a literal, or a class whose hierarchy is known and extends nothing
 */
export function declarationProblems(a: Analyzer, cls: ClassLike): DeclarationProblem[] {
  const member = declaringMember(cls);
  if (!member) return [];
  const result: DeclarationProblem[] = [];
  const name = member.name ?? member;
  if (!isStatic(member)) {
    result.push({ kind: 'not-static', node: name, message: 'scopedElements must be static: an instance member is ignored' });
  } else if (isMixinApplied(a, cls) === false) {
    result.push({ kind: 'no-mixin', node: name, message: `ScopedElementsMixin is not applied to ${className(cls) ?? 'the class'}: its scopedElements are ignored` });
  }
  for (const expression of declarationExpressions(cls)) {
    const literal = unwrap(expression);
    if (!literal || !ts.isObjectLiteralExpression(literal)) continue;
    const properties = literal.properties;
    properties.forEach((property, index) => {
      if (!ts.isPropertyAssignment(property) && !ts.isShorthandPropertyAssignment(property)) return;
      const key = property.name.getText().replace(/^['"`]|['"`]$/g, '');
      if (properties.slice(index + 1).some((p) => p.name && p.name.getText().replace(/^['"`]|['"`]$/g, '') === key)) {
        result.push({ kind: 'duplicate', node: property.name, message: `'${key}' is registered again later in this object: this entry is ignored`, entry: property });
      }
      const value = ts.isPropertyAssignment(property) ? unwrap(property.initializer) : property.name;
      if (value && isNotAnElementClass(a, value)) {
        result.push({ kind: 'not-element', node: value, message: `${value.getText()} is not a custom element class: <${key}> can't be registered with it` });
      }
    });
  }
  return result;
}

function isNotAnElementClass(a: Analyzer, value: ts.Node): boolean {
  if (
    ts.isStringLiteral(value) ||
    ts.isNumericLiteral(value) ||
    ts.isNoSubstitutionTemplateLiteral(value) ||
    ts.isTemplateExpression(value) ||
    ts.isObjectLiteralExpression(value) ||
    ts.isArrayLiteralExpression(value) ||
    value.kind === ts.SyntaxKind.TrueKeyword ||
    value.kind === ts.SyntaxKind.FalseKeyword ||
    value.kind === ts.SyntaxKind.NullKeyword
  ) {
    return true;
  }
  if (!ts.isIdentifier(value) && !ts.isPropertyAccessExpression(value)) return false;
  const cls = asClass(a.resolveDeclaration(value));
  return !!cls && isElementClass(a, cls) === false;
}

/**
 * False when every class in the hierarchy of [cls] is known and the topmost one extends nothing: it can't be an
 * element. Undefined when that can't be told (an unresolved super class, or a mixin call, which may add anything);
 * true when the hierarchy reaches a known element base class.
 */
export function isElementClass(a: Analyzer, cls: ClassLike): boolean | undefined {
  const queue = [cls];
  const visited = new Set<ClassLike>();
  while (queue.length > 0 && visited.size < MAX_CLASSES) {
    const current = queue.shift()!;
    if (visited.has(current)) continue;
    visited.add(current);
    if (ELEMENT_BASES.has(className(current) ?? '')) return true;
    const extended = extendsExpression(current);
    if (!extended) continue; // extends nothing: a root
    if (containsCall(extended)) return undefined;
    if (ELEMENT_BASES.has(extended.getText())) return true;
    const supers = superClassesOf(a, current);
    if (supers.length === 0) return undefined;
    queue.push(...supers);
  }
  return queue.length === 0 ? false : undefined;
}

/**
 * True when [cls] or a super class applies `ScopedElementsMixin`, false when its whole hierarchy is known without it,
 * undefined when it can't be told (another mixin, which may apply it, or an unresolved super class).
 */
export function isMixinApplied(a: Analyzer, cls: ClassLike): boolean | undefined {
  const queue = [cls];
  const visited = new Set<ClassLike>();
  let unknown = false;
  while (queue.length > 0 && visited.size < MAX_CLASSES) {
    const current = queue.shift()!;
    if (visited.has(current)) continue;
    visited.add(current);
    const extended = extendsExpression(current);
    if (!extended) continue;
    if (extended.getText().includes(MIXIN_NAME)) return true;
    // A mixin held in a variable: `const Base = ScopedElementsMixin(LitElement)` + `extends Base`.
    if (ts.isIdentifier(extended)) {
      const declaration = a.resolveDeclaration(extended);
      const initializer = declaration && ts.isVariableDeclaration(declaration) ? unwrap(declaration.initializer) : undefined;
      if (initializer?.getText().includes(MIXIN_NAME)) return true;
      if (initializer && (ts.isCallExpression(initializer) || ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))) unknown = true;
    }
    if (containsCall(extended)) unknown = true;
    const supers = superClassesOf(a, current);
    if (supers.length === 0 && !ELEMENT_BASES.has(extended.getText())) unknown = true;
    queue.push(...supers);
  }
  return unknown || queue.length > 0 ? undefined : false;
}

function containsCall(node: ts.Node): boolean {
  if (ts.isCallExpression(node)) return true;
  return ts.forEachChild(node, (child) => (containsCall(child) ? true : undefined)) ?? false;
}
