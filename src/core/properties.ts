import * as ts from 'typescript';
import { Analyzer } from './analyzer';
import { superClassesOf } from './scopedElements';
import { ClassLike, className, literalString, memberName, nameText, returnedExpressions, unwrap } from './syntax';

/**
 * A reactive property of a Lit element.
 *
 * [attribute] is the attribute it is set from (lowercased name by default), undefined with `attribute: false`;
 * [type] is the `type` option (`String`, `Boolean`…) or the TypeScript type, when known.
 * [declaration] is the `static properties` entry or the decorated member; [attributeExplicit] is true when the
 * attribute is given by an `attribute: '…'` option, so it doesn't follow the name.
 */
export interface LitProperty {
  name: string;
  attribute?: string;
  type?: string;
  owner: string | undefined;
  ownerClass: ClassLike;
  declaration: ts.ObjectLiteralElementLike | ts.ClassElement;
  attributeExplicit: boolean;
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
      result.push(property(name, options, undefined, cls, entry));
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
    result.push(property(name, objectLiteral(call?.arguments[0]), typeText, cls, member));
  }
  return result;
}

function decoratorName(decorator: ts.Decorator): string | undefined {
  const expression = ts.isCallExpression(decorator.expression) ? decorator.expression.expression : decorator.expression;
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  return undefined;
}

function property(
  name: string,
  options: ts.ObjectLiteralExpression | undefined,
  typeText: string | undefined,
  owner: ClassLike,
  declaration: ts.ObjectLiteralElementLike | ts.ClassElement,
): LitProperty {
  const attributeValue = options && option(options, 'attribute');
  const explicit = attributeValue ? literalString(attributeValue) : undefined;
  let attribute: string | undefined;
  if (!attributeValue) attribute = name.toLowerCase();
  else if (attributeValue.kind === ts.SyntaxKind.FalseKeyword) attribute = undefined;
  else attribute = explicit ?? name.toLowerCase();
  const type = (options && option(options, 'type')?.getText()) ?? typeText;
  return { name, attribute, type, owner: className(owner), ownerClass: owner, declaration, attributeExplicit: explicit !== undefined };
}

/** True when [type] is known and is not a boolean (`boolean | undefined` still counts as one). */
export function isKnownNonBoolean(property: LitProperty): boolean {
  return property.type !== undefined && !/\b[Bb]oolean\b/.test(property.type);
}

/** The name node of a property's declaration, where navigation goes and where a rename starts. */
export function declarationName(property: LitProperty): ts.Node {
  return (property.declaration as ts.NamedDeclaration).name ?? property.declaration;
}

/**
 * The default value of [property], as written: the initializer of its field (`size = 'small'`), or the value
 * assigned to `this.<name>` in the constructor.
 */
export function defaultValue(property: LitProperty): string | undefined {
  const cls = property.ownerClass;
  for (const member of cls.members) {
    if (ts.isPropertyDeclaration(member) && memberName(member) === property.name && member.initializer) return member.initializer.getText();
  }
  const constructor = cls.members.find(ts.isConstructorDeclaration);
  let found: string | undefined;
  const visit = (node: ts.Node): void => {
    if (found !== undefined) return;
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(node.left) &&
      node.left.expression.kind === ts.SyntaxKind.ThisKeyword &&
      node.left.name.text === property.name
    ) {
      found = node.right.getText();
      return;
    }
    ts.forEachChild(node, visit);
  };
  if (constructor?.body) visit(constructor.body);
  return found;
}

/** The description in the doc comment of [property] (or of the field of the same name), without block tags. */
export function description(property: LitProperty): string | undefined {
  const candidates: ts.Node[] = [property.declaration];
  for (const member of property.ownerClass.members) {
    if (ts.isPropertyDeclaration(member) && memberName(member) === property.name && member !== property.declaration) candidates.push(member);
  }
  for (const candidate of candidates) {
    const sf = candidate.getSourceFile();
    for (const range of ts.getLeadingCommentRanges(sf.text, candidate.pos) ?? []) {
      const text = sf.text.slice(range.pos, range.end);
      if (!text.startsWith('/**')) continue;
      const lines = text.replace(/^\/\*\*/, '').replace(/\*\/$/, '').split('\n').map((l) => l.trim().replace(/^\*\s?/, '').trim());
      const end = lines.findIndex((l) => l.startsWith('@'));
      const result = (end < 0 ? lines : lines.slice(0, end)).join(' ').replace(/\s+/g, ' ').trim();
      if (result) return result;
    }
  }
  return undefined;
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
