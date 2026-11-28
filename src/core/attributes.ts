import { isCustomElementName } from './syntax';
import { INTERPOLATION, LitTemplate } from './templates';

/**
 * An attribute of an element in a Lit template: `name="…"`, `.prop=${…}`, `?flag=${…}` or `@event=${…}`.
 *
 * Offsets are file offsets. [nameStart]..[nameEnd] is the name without its [prefix] (`.`, `?`, `@` or '').
 * [value] is the text of a literal value (quoted or not, without quotes), undefined for none or `${…}`;
 * [valueStart]..[valueEnd] is its range. [interpolated] is true for a `${…}` value.
 */
export interface BoundAttribute {
  prefix: '' | '.' | '?' | '@';
  name: string;
  nameStart: number;
  nameEnd: number;
  tagName: string;
  /** The `<` of the element, as a file offset. */
  tagStart: number;
  value?: string;
  valueStart?: number;
  valueEnd?: number;
  interpolated: boolean;
}

/** Where an attribute's name starts, its prefix included. */
export function fullStart(attribute: BoundAttribute): number {
  return attribute.nameStart - attribute.prefix.length;
}

const TAG_WITH_ATTRIBUTES = /<([a-zA-Z][\w.\-]*)((?:[^<>"']|"[^"]*"|'[^']*')*)/g;
const cache = new WeakMap<LitTemplate, BoundAttribute[]>();

/** The attributes of every opening tag of [template]. */
export function attributesOf(template: LitTemplate): BoundAttribute[] {
  let result = cache.get(template);
  if (!result) {
    result = parse(template);
    cache.set(template, result);
  }
  return result;
}

/** The attributes of custom elements only: those can be bound to the element class's properties. */
export function customElementAttributes(template: LitTemplate): BoundAttribute[] {
  return attributesOf(template).filter((a) => isCustomElementName(a.tagName));
}

/** The attribute whose name (prefix included) contains [offset]. */
export function attributeAt(template: LitTemplate, offset: number): BoundAttribute | undefined {
  return attributesOf(template).find((a) => offset >= fullStart(a) && offset <= a.nameEnd);
}

/** The attribute whose literal value contains [offset] (quotes excluded, ends included). */
export function attributeValueAt(template: LitTemplate, offset: number): BoundAttribute | undefined {
  return attributesOf(template).find((a) => a.valueStart !== undefined && offset >= a.valueStart && offset <= a.valueEnd!);
}

function parse(template: LitTemplate): BoundAttribute[] {
  const literal = template.literal;
  const masked = template.masked;
  const base = template.start;
  const result: BoundAttribute[] = [];
  for (const tag of literal.matchAll(TAG_WITH_ATTRIBUTES)) {
    const start = tag.index! + 1 + tag[1].length;
    const end = start + tag[2].length;
    let i = start;
    while (i < end) {
      const c = masked[i];
      if (/\s/.test(c) || c === '/' || c === INTERPOLATION) {
        i++;
        continue;
      }
      if (c === '"' || c === "'" || c === '=') {
        // A stray value: skip it.
        const quote = c === '=' ? masked[i + 1] : c;
        const from = c === '=' ? i + 1 : i;
        if (quote === '"' || quote === "'") {
          const close = masked.indexOf(quote, from + 1);
          i = close < 0 || close >= end ? end : close + 1;
        } else i = from + 1;
        continue;
      }
      const nameStart = i;
      while (i < end && !/[\s=/>"']/.test(masked[i]) && masked[i] !== INTERPOLATION) i++;
      const written = masked.slice(nameStart, i);
      const prefix = (['.', '?', '@'].includes(written[0]) ? written[0] : '') as BoundAttribute['prefix'];
      const name = written.slice(prefix.length);
      let j = i;
      while (j < end && /\s/.test(masked[j])) j++;
      const attribute: BoundAttribute = {
        prefix,
        name,
        nameStart: base + nameStart + prefix.length,
        nameEnd: base + nameStart + written.length,
        tagName: tag[1],
        tagStart: base + tag.index!,
        interpolated: false,
      };
      if (masked[j] === '=') {
        j++;
        while (j < end && /\s/.test(masked[j])) j++;
        const q = masked[j];
        if (q === INTERPOLATION) {
          attribute.interpolated = true;
          while (j < end && masked[j] === INTERPOLATION) j++;
        } else if (q === '"' || q === "'") {
          const close = masked.indexOf(q, j + 1);
          const valueEnd = close < 0 || close > end ? end : close;
          attribute.value = literal.slice(j + 1, valueEnd);
          attribute.valueStart = base + j + 1;
          attribute.valueEnd = base + valueEnd;
          attribute.interpolated = masked.slice(j + 1, valueEnd).includes(INTERPOLATION);
          j = Math.min(valueEnd + 1, end);
        } else if (j < end) {
          const valueStart = j;
          while (j < end && !/[\s>]/.test(masked[j])) j++;
          attribute.value = literal.slice(valueStart, j);
          attribute.valueStart = base + valueStart;
          attribute.valueEnd = base + j;
        }
        i = j;
      }
      if (name) result.push(attribute);
    }
  }
  return result;
}

const VOID_ELEMENTS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
const ANY_TAG = /<(\/?)([a-zA-Z][\w.\-]*)((?:[^<>"']|"[^"]*"|'[^']*')*)(\/?)>/g;

/**
 * The name and `<` offset (file offset) of the element enclosing the one whose `<` is at [tagStart], in the same
 * template; undefined at the template's top level.
 */
export function parentElement(template: LitTemplate, tagStart: number): { name: string; tagStart: number } | undefined {
  const stack: { name: string; tagStart: number }[] = [];
  for (const match of template.literal.matchAll(ANY_TAG)) {
    const at = template.start + match.index!;
    if (at === tagStart) return stack[stack.length - 1];
    if (at > tagStart) break;
    const name = match[2].toLowerCase();
    if (match[1] === '/') {
      const index = stack.map((e) => e.name).lastIndexOf(name);
      if (index >= 0) stack.length = index;
    } else if (!match[4] && !VOID_ELEMENTS.has(name)) {
      stack.push({ name: match[2], tagStart: at });
    }
  }
  return undefined;
}
