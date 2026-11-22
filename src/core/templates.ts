import * as ts from 'typescript';
import { CUSTOM_ELEMENT_NAME } from './syntax';

/** A custom element tag in a template. [start]..[end] is the tag name, in file offsets. */
export interface TagOccurrence {
  name: string;
  start: number;
  end: number;
  closing: boolean;
}

/**
 * An `@event-name=${...}` binding in a Lit template. [start]..[end] includes the `@` (file offsets);
 * [tagStart] is the offset of the `<` of the element it is attached to.
 */
export interface EventBinding {
  eventName: string;
  start: number;
  end: number;
  tagName: string;
  tagStart: number;
}

/** A Lit `html` template literal, with its tags and event bindings. */
export interface LitTemplate {
  /** The template literal (without the `html` tag). */
  node: ts.TemplateLiteral;
  start: number;
  end: number;
  /**
   * The template text with interpolations (`${...}`), the backticks and HTML comments replaced by spaces, so offsets
   * are preserved (offset 0 is [start]) and only the literal HTML remains.
   */
  literal: string;
  /** Like [literal], but interpolations are [INTERPOLATION] characters: tells a `${…}` value from blank text. */
  masked: string;
  tags: TagOccurrence[];
  bindings: EventBinding[];
}

export const INTERPOLATION = '\u0001';

const TEMPLATE_TAGS = new Set(['html', 'staticHtml']);
const TAG_REGEX = new RegExp(`<(/?)(${CUSTOM_ELEMENT_NAME})(?=[\\s/>]|$)`, 'g');
const COMMENT_REGEX = /<!--[\s\S]*?-->/g;
// Attributes may contain quoted values with "<" or ">" in them.
const TAG_WITH_ATTRIBUTES = /<([a-zA-Z][\w.\-]*)((?:[^<>"']|"[^"]*"|'[^']*')*)/g;
const QUOTED = /"[^"]*"|'[^']*'/g;
const EVENT_ATTRIBUTE = /@([^\s=/>"'`]+)\s*=/g;

/** True for `html`...``, `staticHtml`...`` and qualified forms such as `lit.html`...``. */
export function isLitHtmlTemplate(tagged: ts.TaggedTemplateExpression): boolean {
  const tag = tagged.tag;
  const name = ts.isIdentifier(tag) ? tag.text : ts.isPropertyAccessExpression(tag) ? tag.name.text : undefined;
  return name !== undefined && TEMPLATE_TAGS.has(name);
}

export function parseTemplate(sf: ts.SourceFile, node: ts.TemplateLiteral): LitTemplate {
  const start = node.getStart(sf);
  const end = node.end;
  const text = sf.text;
  const chars: string[] = new Array(end - start).fill(INTERPOLATION);
  const keep = (from: number, to: number): void => {
    for (let i = Math.max(from, start); i < Math.min(to, end); i++) chars[i - start] = text[i];
  };
  chars[0] = ' ';
  chars[end - start - 1] = ' ';
  if (ts.isNoSubstitutionTemplateLiteral(node)) {
    keep(start + 1, end - 1);
  } else {
    keep(node.head.getStart(sf) + 1, node.head.end - 2);
    for (const span of node.templateSpans) {
      const literal = span.literal;
      keep(literal.getStart(sf) + 1, ts.isTemplateTail(literal) ? literal.end - 1 : literal.end - 2);
    }
  }
  let masked = chars.join('');
  masked = masked.replace(COMMENT_REGEX, (comment) => ' '.repeat(comment.length));
  const literal = masked.split(INTERPOLATION).join(' ');
  return { node, start, end, literal, masked, tags: findTags(literal, start), bindings: findBindings(literal, start) };
}

function findTags(literal: string, base: number): TagOccurrence[] {
  const result: TagOccurrence[] = [];
  for (const match of literal.matchAll(TAG_REGEX)) {
    const nameStart = match.index! + 1 + match[1].length;
    result.push({ name: match[2], start: base + nameStart, end: base + nameStart + match[2].length, closing: match[1] === '/' });
  }
  return result;
}

function findBindings(literal: string, base: number): EventBinding[] {
  const result: EventBinding[] = [];
  for (const tag of literal.matchAll(TAG_WITH_ATTRIBUTES)) {
    const attributes = tag[2];
    const attributesStart = tag.index! + 1 + tag[1].length;
    // Blank quoted values so `title="@x=1"` is not taken for a binding; offsets are preserved.
    const unquoted = attributes.replace(QUOTED, (quoted) => ' '.repeat(quoted.length));
    for (const attribute of unquoted.matchAll(EVENT_ATTRIBUTE)) {
      const start = attributesStart + attribute.index!;
      result.push({
        eventName: attribute[1],
        start: base + start,
        end: base + start + 1 + attribute[1].length,
        tagName: tag[1],
        tagStart: base + tag.index!,
      });
    }
  }
  return result;
}

/** An attribute of an opening tag; offsets relative to the template. */
export interface TemplateAttribute {
  name: string;
  start: number;
  end: number;
}

/** What the caret is on inside a template's markup, for completion. */
export type MarkupContext =
  | { kind: 'tagName'; prefixStart: number }
  | { kind: 'attributeName'; prefixStart: number; tagName: string; tagStart: number; attributes: TemplateAttribute[] };

/**
 * The markup context at [offset] (relative to the template), scanning the template's markup from its start:
 * the name of an opening tag being typed, or an attribute name of an opening tag.
 */
export function markupContextAt(template: LitTemplate, offset: number): MarkupContext | undefined {
  const text = template.masked;
  if (offset <= 0 || offset >= text.length) return undefined;
  type State = 'text' | 'tagName' | 'inTag' | 'attrName' | 'afterEq' | 'quoted' | 'unquoted';
  let state: State = 'text';
  let quote = '';
  let tagStart = -1;
  let tokenStart = -1;
  for (let i = 0; i < offset; i++) {
    const c = text[i];
    switch (state) {
      case 'text':
        if (c === '<' && /[a-zA-Z]/.test(text[i + 1] ?? '') ) {
          state = 'tagName';
          tagStart = i;
          tokenStart = i + 1;
        } else if (c === '<' && i + 1 === offset) {
          state = 'tagName';
          tagStart = i;
          tokenStart = i + 1;
        }
        break;
      case 'tagName':
        if (/\s/.test(c)) state = 'inTag';
        else if (c === '>') state = 'text';
        else if (c === '/' ) state = 'inTag';
        break;
      case 'inTag':
        if (c === '>') state = 'text';
        else if (c === '/' || /\s/.test(c)) break;
        else if (c === '=') state = 'afterEq';
        else {
          state = 'attrName';
          tokenStart = i;
        }
        break;
      case 'attrName':
        if (c === '=') state = 'afterEq';
        else if (c === '>') state = 'text';
        else if (/\s/.test(c) || c === '/') state = 'inTag';
        break;
      case 'afterEq':
        if (c === '"' || c === "'") {
          state = 'quoted';
          quote = c;
        } else if (c === '>') state = 'text';
        else if (!/\s/.test(c)) state = 'unquoted';
        break;
      case 'quoted':
        if (c === quote) state = 'inTag';
        break;
      case 'unquoted':
        if (/\s/.test(c)) state = 'inTag';
        else if (c === '>') state = 'text';
        break;
    }
  }
  if (state === 'tagName') {
    if (text[tagStart + 1] === '/') return undefined;
    return { kind: 'tagName', prefixStart: tokenStart };
  }
  if (state !== 'inTag' && state !== 'attrName') return undefined;
  const tag = openingTagAt(template, tagStart);
  if (!tag) return undefined;
  return { kind: 'attributeName', prefixStart: state === 'attrName' ? tokenStart : offset, tagName: tag.name, tagStart, attributes: tag.attributes };
}

/** The opening tag starting at [tagStart] (the `<`, relative to the template): its name and attributes. */
export function openingTagAt(template: LitTemplate, tagStart: number): { name: string; attributes: TemplateAttribute[]; end: number } | undefined {
  const text = template.masked;
  const nameMatch = /^<([a-zA-Z][\w.\-]*)/.exec(text.slice(tagStart));
  if (!nameMatch) return undefined;
  const attributes: TemplateAttribute[] = [];
  let i = tagStart + nameMatch[0].length;
  while (i < text.length) {
    const c = text[i];
    if (c === '>') return { name: nameMatch[1], attributes, end: i + 1 };
    if (/\s/.test(c) || c === '/' || c === INTERPOLATION) {
      i++;
      continue;
    }
    const start = i;
    while (i < text.length && !/[\s=>/]/.test(text[i]) && text[i] !== INTERPOLATION) i++;
    attributes.push({ name: text.slice(start, i), start, end: i });
    while (i < text.length && /\s/.test(text[i])) i++;
    if (text[i] !== '=') continue;
    i++;
    while (i < text.length && /\s/.test(text[i])) i++;
    const q = text[i];
    if (q === '"' || q === "'") {
      const close = text.indexOf(q, i + 1);
      i = close < 0 ? text.length : close + 1;
    } else {
      while (i < text.length && !/[\s>]/.test(text[i])) i++;
    }
  }
  return { name: nameMatch[1], attributes, end: text.length };
}
