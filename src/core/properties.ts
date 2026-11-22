import * as ts from 'typescript';
import { Analyzer } from './analyzer';
import { superClassesOf } from './scopedElements';
import { ClassLike, className, literalString, memberName, nameText, returnedExpressions, unwrap } from './syntax';

/**
 * A reactive property of a Lit element.
 *
 * [attribute] is the attribute it is set from (lowercased name by default), undefined with `attribute: false`;
 * [type] is the `type` option (`String`, `Boolean`…) or the TypeScript type, when known.
 */
export interface LitProperty {
  name: string;
  attribute?: string;
  type?: string;
  owner: string | undefined;
}

export function isBooleanProperty(property: LitProperty): boolean {
  return property.type === 'Boolean' || property.type === 'boolean';
}

const PROPERTIES = 'properties';
const STATE_DECORATORS = new Set(['state', 'internalProperty']);

/**
 * Public reactive properties of [cls] and its super classes (a redeclared property comes from the most derived
 * class), declared with `static properties = {...}` (or a `static get properties()` getter) or `@property()`.
 * Internal state (`state: true`, `@state()`, `@internalProperty()`) is left out: it can't be set from a template.
 */
export function propertiesOf(a: Analyzer, cls: ClassLike): LitProperty[] {
  return a.memo('properties', cls, () => {
    const result = new Map<string, LitProperty>();
    const queue = [cls];
    const visited = new Set<ClassLike>();
    while (queue.length > 0 && visited.size < 32) {
      const current = queue.shift()!;
      if (visited.has(current)) continue;
      visited.add(current);
      for (const property of ownProperties(current)) if (!result.has(property.name)) result.set(property.name, property);
      queue.push(...superClassesOf(a, current));
    }
    return [...result.values()];
  });
}

function ownProperties(cls: ClassLike): LitProperty[] {
  return [...fromStaticProperties(cls), ...fromDecorators(cls)];
}

function fromStaticProperties(cls: ClassLike): LitProperty[] {
  const objects: ts.ObjectLiteralExpression[] = [];
  for (const member of cls.members) {
    if (memberName(member) !== PROPERTIES) continue;
    if (ts.isPropertyDeclaration(member)) pushObject(objects, member.initializer);
    if (ts.isGetAccessorDeclaration(member)) for (const returned of returnedExpressions(member)) pushObject(objects, returned);
  }
  const result: LitProperty[] = [];
  for (const literal of objects) {
    for (const entry of literal.properties) {
      const name = nameText(entry.name);
      if (name === undefined) continue;
      const options = ts.isPropertyAssignment(entry) ? objectLiteral(entry.initializer) : undefined;
      if (options && isTrue(option(options, 'state'))) continue;
      result.push(property(name, options, undefined, cls));
    }
  }
  return result;
}

function fromDecorators(cls: ClassLike): LitProperty[] {
  const result: LitProperty[] = [];
  for (const member of cls.members) {
    if (!ts.isPropertyDeclaration(member) && !ts.isGetAccessorDeclaration(member) && !ts.isSetAccessorDeclaration(member)) continue;
    const name = memberName(member);
    if (name === undefined || result.some((p) => p.name === name)) continue; // a getter and its setter
    const decorators = ts.canHaveDecorators(member) ? ts.getDecorators(member) ?? [] : [];
    if (decorators.some((d) => STATE_DECORATORS.has(decoratorName(d) ?? ''))) continue;
    const decorator = decorators.find((d) => decoratorName(d) === 'property');
    if (!decorator) continue;
    const call = ts.isCallExpression(decorator.expression) ? decorator.expression : undefined;
    const typeText = ts.isPropertyDeclaration(member) ? member.type?.getText() : undefined;
    result.push(property(name, objectLiteral(call?.arguments[0]), typeText, cls));
  }
  return result;
}

function decoratorName(decorator: ts.Decorator): string | undefined {
  const expression = ts.isCallExpression(decorator.expression) ? decorator.expression.expression : decorator.expression;
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  return undefined;
}

function property(name: string, options: ts.ObjectLiteralExpression | undefined, typeText: string | undefined, owner: ClassLike): LitProperty {
  const attributeValue = options && option(options, 'attribute');
  let attribute: string | undefined;
  if (!attributeValue) attribute = name.toLowerCase();
  else if (attributeValue.kind === ts.SyntaxKind.FalseKeyword) attribute = undefined;
  else attribute = literalString(attributeValue) ?? name.toLowerCase();
  const type = (options && option(options, 'type')?.getText()) ?? typeText;
  return { name, attribute, type, owner: className(owner) };
}

function option(options: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined {
  for (const entry of options.properties) {
    if (ts.isPropertyAssignment(entry) && nameText(entry.name) === name) return entry.initializer;
  }
  return undefined;
}

function pushObject(out: ts.ObjectLiteralExpression[], expression: ts.Node | undefined): void {
  const literal = objectLiteral(expression);
  if (literal) out.push(literal);
}

function objectLiteral(expression: ts.Node | undefined): ts.ObjectLiteralExpression | undefined {
  const value = unwrap(expression);
  return value && ts.isObjectLiteralExpression(value) ? value : undefined;
}

function isTrue(expression: ts.Node | undefined): boolean {
  return expression?.kind === ts.SyntaxKind.TrueKeyword;
}
