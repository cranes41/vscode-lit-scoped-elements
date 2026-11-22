import * as ts from 'typescript';
import { Analyzer } from './analyzer';
import { factsOf } from './facts';
import { isScopedElementsObject, resolveElementClassLike } from './scopedElements';
import { asClass, calleeName, ClassLike, isClassLike, isCustomElementName, literalString, nameText, unwrap } from './syntax';

/** A global custom element definition: [site] is the define call or decorator, [elementClass] the class it registers. */
export interface GlobalDefinition {
  tagName: string;
  elementClass?: ClassLike;
  site: ts.CallExpression;
  how: 'customElements.define' | '@customElement';
}

/**
 * Custom elements registered in the global registry:
 * - `customElements.define('x-el', XEl)` (also `window.customElements.define`)
 * - the Lit decorator `@customElement('x-el')` on a class
 */
export function findGlobalDefinitions(a: Analyzer, tagName: string): GlobalDefinition[] {
  return a.memo('globals', tagName, () => {
    const result: GlobalDefinition[] = [];
    for (const sf of a.searchFiles()) {
      if (!sf.text.includes(tagName)) continue;
      for (const call of factsOf(sf).calls) {
        if (!ts.isCallExpression(call)) continue;
        const definition = definitionOf(a, call);
        if (definition?.tagName === tagName) result.push(definition);
      }
    }
    return result;
  });
}

export function isDefinedGlobally(a: Analyzer, tagName: string): boolean {
  return findGlobalDefinitions(a, tagName).length > 0;
}

function definitionOf(a: Analyzer, call: ts.CallExpression): GlobalDefinition | undefined {
  const tagName = literalString(call.arguments[0]);
  if (tagName === undefined || !isCustomElementName(tagName)) return undefined;
  const callee = call.expression;
  if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'define') {
    const registry = callee.expression;
    const registryName = ts.isIdentifier(registry) ? registry.text : ts.isPropertyAccessExpression(registry) ? registry.name.text : undefined;
    if (registryName !== 'customElements') return undefined;
    const value = unwrap(call.arguments[1]);
    let elementClass: ClassLike | undefined;
    if (value && (ts.isIdentifier(value) || ts.isPropertyAccessExpression(value))) elementClass = a.resolveClass(value);
    else if (isClassLike(value)) elementClass = value;
    return { tagName, elementClass, site: call, how: 'customElements.define' };
  }
  if (calleeName(call) === 'customElement' && ts.isDecorator(call.parent)) {
    const cls = call.parent.parent;
    return { tagName, elementClass: isClassLike(cls) ? cls : undefined, site: call, how: '@customElement' };
  }
  return undefined;
}

/** `my-child-el` -> `MyChildEl` */
export function classNameFor(tagName: string): string {
  return tagName
    .split(/[-._]/)
    .filter((part) => part.length > 0)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join('');
}

/**
 * The class to register for [tagName], looked up in order:
 * 1. the class registered for the tag in another `scopedElements`
 * 2. a global definition (`customElements.define` / `@customElement`)
 * 3. a class named after the tag (`my-card` → `MyCard`)
 */
export function findElementClass(a: Analyzer, tagName: string): ClassLike | undefined {
  return a.memo('elementClass', tagName, () => {
    for (const sf of a.searchFiles()) {
      for (const property of factsOf(sf).registrations) {
        if (nameText(property.name) !== tagName || !isScopedElementsObject(a, property.parent as ts.ObjectLiteralExpression)) continue;
        const cls = resolveElementClassLike(a, { tagName, property });
        if (cls) return cls;
      }
    }
    for (const definition of findGlobalDefinitions(a, tagName)) if (definition.elementClass) return definition.elementClass;
    const name = classNameFor(tagName);
    for (const sf of a.searchFiles()) {
      if (!sf.text.includes(name)) continue;
      for (const cls of factsOf(sf).classes) {
        if (cls.name?.text === name) return cls;
        if (!cls.name && asClass(cls.parent) === cls && nameText((cls.parent as ts.VariableDeclaration).name) === name) return cls;
      }
    }
    return undefined;
  });
}
