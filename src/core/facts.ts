import * as ts from 'typescript';
import { ClassLike, isClassLike, isCustomElementName, nameText } from './syntax';
import { isLitHtmlTemplate, LitTemplate, parseTemplate } from './templates';

/**
 * What the searches look for in one file, read from its syntax only (never resolving anything).
 * Cached per source file object: the language service creates a new one when the file changes.
 */
export interface FileFacts {
  templates: LitTemplate[];
  /** Calls and `new` expressions. */
  calls: (ts.CallExpression | ts.NewExpression)[];
  /** Object literal entries named like a custom element (`{ 'x-el': XEl }`), maybe scopedElements entries. */
  registrations: ts.ObjectLiteralElementLike[];
  classes: ClassLike[];
  /** Entries of TypeScript `…EventMap` interfaces: `interface HTMLElementEventMap { 'my-event': … }`. */
  eventMapEntries: ts.PropertySignature[];
  /** Identifiers by name, for reference searches. */
  identifiers: Map<string, ts.Identifier[]>;
}

const cache = new WeakMap<ts.SourceFile, FileFacts>();
const EVENT_MAP = /^.*EventMap$/;

export function factsOf(sf: ts.SourceFile): FileFacts {
  let facts = cache.get(sf);
  if (!facts) {
    facts = compute(sf);
    cache.set(sf, facts);
  }
  return facts;
}

function compute(sf: ts.SourceFile): FileFacts {
  const facts: FileFacts = { templates: [], calls: [], registrations: [], classes: [], eventMapEntries: [], identifiers: new Map() };
  const visit = (node: ts.Node): void => {
    switch (node.kind) {
      case ts.SyntaxKind.Identifier: {
        const id = node as ts.Identifier;
        const list = facts.identifiers.get(id.text);
        if (list) list.push(id);
        else facts.identifiers.set(id.text, [id]);
        break;
      }
      case ts.SyntaxKind.TaggedTemplateExpression: {
        const tagged = node as ts.TaggedTemplateExpression;
        if (isLitHtmlTemplate(tagged)) facts.templates.push(parseTemplate(sf, tagged.template));
        break;
      }
      case ts.SyntaxKind.CallExpression:
      case ts.SyntaxKind.NewExpression:
        facts.calls.push(node as ts.CallExpression | ts.NewExpression);
        break;
      case ts.SyntaxKind.PropertyAssignment:
      case ts.SyntaxKind.ShorthandPropertyAssignment: {
        const name = nameText((node as ts.PropertyAssignment).name);
        if (name && isCustomElementName(name) && ts.isObjectLiteralExpression(node.parent)) {
          facts.registrations.push(node as ts.ObjectLiteralElementLike);
        }
        break;
      }
      case ts.SyntaxKind.PropertySignature: {
        const owner = node.parent;
        if (ts.isInterfaceDeclaration(owner) && EVENT_MAP.test(owner.name.text)) facts.eventMapEntries.push(node as ts.PropertySignature);
        break;
      }
    }
    if (isClassLike(node)) facts.classes.push(node);
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sf, visit);
  return facts;
}
