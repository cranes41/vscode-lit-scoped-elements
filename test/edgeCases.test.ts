import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { applyEdits, LIT_PRELUDE, project } from './helpers';

const missing = (p: ReturnType<typeof project>, file: string) =>
  p.features
    .diagnostics(p.path(file))
    .filter((d) => d.code === 'missing-scoped-element')
    .map((d) => p.text(file).slice(d.start, d.end));

describe('scopedElements declarations', () => {
  it('reads every return branch of a getter', () => {
    const p = project({
      'a.js': `${LIT_PRELUDE}
class A {} class B {}
export class El extends ScopedElementsMixin(LitElement) {
  static get scopedElements() {
    if (window.x) return { 'x-a': A };
    return { 'x-a': B, 'x-b': B };
  }
  render() { return html\`<x-a></x-a><x-b></x-b><x-c></x-c>\`; }
}`,
    });
    assert.deepEqual(missing(p, 'a.js'), ['x-c']);
    assert.deepEqual(p.describe(p.features.definitions(p.path('a.js'), p.offset('a.js', '<x-a>', 2))), ['a.js:4:A', 'a.js:4:B']);
  });

  it('follows mixins applied in an imported variable, and spreads of other classes', () => {
    const p = project({
      'mixed.js': `${LIT_PRELUDE}
class Icon {}
export class Base extends ScopedElementsMixin(LitElement) { static scopedElements = { 'x-icon': Icon }; }
const Step = SomeMixin(Base);
export const Mixed = OtherMixin(Step);`,
      'el.js': `${LIT_PRELUDE}
import { Mixed, Base } from './mixed.js';
class Extra {}
export class El extends Mixed {
  render() { return html\`<x-icon></x-icon><x-extra></x-extra>\`; }
}
export class Spreading extends ScopedElementsMixin(LitElement) {
  static scopedElements = { ...Base.scopedElements, 'x-extra': Extra };
  render() { return html\`<x-icon></x-icon><x-extra></x-extra>\`; }
}`,
    });
    assert.deepEqual(missing(p, 'el.js'), ['x-extra']);
    assert.deepEqual(p.describe(p.features.definitions(p.path('el.js'), p.offset('el.js', '<x-icon>', 2))), ['mixed.js:4:Icon']);
  });

  it("checks a base class's template with each subclass's scopedElements", () => {
    const p = project({
      'base.js': `${LIT_PRELUDE}
export class Base extends ScopedElementsMixin(LitElement) {
  static scopedElements = {};
  render() { return html\`<x-slot-el></x-slot-el>\`; }
}`,
      'sub.js': `import { Base } from './base.js';
class SlotEl {}
export class Sub extends Base { static scopedElements = { 'x-slot-el': SlotEl }; }
export class Own extends Base { render() { return 'nothing'; } }
export class Calls extends Base { static scopedElements = {}; render() { return super.render(); } }`,
    });
    const diagnostic = p.features.diagnostics(p.path('base.js')).find((d) => d.code === 'missing-scoped-element')!;
    assert.equal(diagnostic.message, 'Custom element <x-slot-el> is not declared in Base.scopedElements, Calls.scopedElements');
  });

  it('marks entries used only through a spread object as used', () => {
    const p = project({
      'shared.js': `class Icon {} class Unused {}
export const shared = { 'x-icon': Icon, 'x-unused': Unused };`,
      'el.js': `${LIT_PRELUDE}
import { shared } from './shared.js';
export class El extends ScopedElementsMixin(LitElement) {
  static scopedElements = { ...shared };
  render() { return html\`<x-icon></x-icon>\`; }
}`,
    });
    const unused = p.features.diagnostics(p.path('shared.js')).filter((d) => d.code === 'unused-scoped-element');
    assert.deepEqual(unused.map((d) => d.message), ['Scoped element <x-unused> is not used in any template']);
  });

  it('ignores objects that are not scoped elements, and comments and interpolations', () => {
    const p = project({
      'a.js': `${LIT_PRELUDE}
const headers = { 'content-type': 'json' };
export class El extends ScopedElementsMixin(LitElement) {
  static scopedElements = {};
  render() { return html\`<!-- <x-comment></x-comment> --><div title=\${'<x-string>'}></div>\`; }
}`,
    });
    assert.deepEqual(p.features.diagnostics(p.path('a.js')), []);
    assert.equal(p.features.definitions(p.path('a.js'), p.offset('a.js', "'content-type'", 2)), undefined);
  });

  it('applies the ignored tags and the global elements options', () => {
    const p = project({
      'a.js': `${LIT_PRELUDE}
export class El extends ScopedElementsMixin(LitElement) {
  static scopedElements = {};
  render() { return html\`<sl-button></sl-button><g-el></g-el>\`; }
}
@customElement('g-el') class GEl {}`,
    });
    const options = { missingScopedElement: true, ignoreGlobalElements: true, ignoredTags: ['sl-.*'], unusedScopedElement: true, unknownEvent: true, ignoredEvents: [], unheardEvent: false };
    assert.deepEqual(p.features.diagnostics(p.path('a.js'), options), []);
    assert.equal(p.features.diagnostics(p.path('a.js'), { ...options, ignoredTags: [], ignoreGlobalElements: false }).length, 2);
  });
});

describe('quick fixes', () => {
  it('adds the entry and the import of the class registered elsewhere', () => {
    const p = project({
      'components/x-card.ts': `export class XCard {}`,
      'other.js': `${LIT_PRELUDE}
import { XCard } from './components/x-card.js';
export class Other extends ScopedElementsMixin(LitElement) {
  static scopedElements = { 'x-card': XCard };
  render() { return html\`<x-card></x-card>\`; }
}`,
      'el.js': `${LIT_PRELUDE}
class Icon {}
export class El extends ScopedElementsMixin(LitElement) {
  static scopedElements = {
    'x-icon': Icon,
  };
  render() { return html\`<x-icon></x-icon><x-card></x-card>\`; }
}`,
    });
    const offset = p.offset('el.js', '<x-card>', 2);
    const [fix] = p.features.codeFixes(p.path('el.js'), offset, offset);
    assert.equal(fix.title, "Add 'x-card' to scopedElements");
    const updated = applyEdits(p, fix.edits)['el.js'];
    assert.match(updated, /import \{ XCard \} from '\.\/components\/x-card\.js';\n\nclass Icon/);
    assert.match(updated, /'x-icon': Icon,\n {4}'x-card': XCard,\n {2}\};/);
  });

  it('formats single-line and empty objects, guessing the class name', () => {
    const p = project({
      'el.js': `${LIT_PRELUDE}
class A {}
export class One extends ScopedElementsMixin(LitElement) {
  static scopedElements = { 'x-a': A };
  render() { return html\`<x-a></x-a><my-new-el></my-new-el>\`; }
}
export class Empty extends ScopedElementsMixin(LitElement) {
  static scopedElements = {};
  render() { return html\`<my-other-el></my-other-el>\`; }
}`,
    });
    const fix = (search: string) => {
      const offset = p.offset('el.js', search, 2);
      return applyEdits(p, p.features.codeFixes(p.path('el.js'), offset, offset)[0].edits)['el.js'];
    };
    assert.match(fix('<my-new-el>'), /static scopedElements = \{ 'x-a': A, 'my-new-el': MyNewEl \};/);
    assert.match(fix('<my-other-el>'), /static scopedElements = \{ 'my-other-el': MyOtherEl \};/);
  });
});

describe('events', () => {
  it('evaluates constants, enums, as const objects and static fields', () => {
    const p = project({
      'names.ts': `export const Events = { CHANGE: 'x-change' } as const;
export enum Kind { Open = 'x-open' }
export class Names { static CLOSE = 'x-close'; }`,
      'el.ts': `${LIT_PRELUDE}
import { Events, Kind, Names } from './names.js';
export class El extends LitElement {
  a() { this.dispatchEvent(new CustomEvent(Events.CHANGE)); }
  b() { this.dispatchEvent(new Event(Kind.Open)); }
  c() { this.dispatchEvent(new Event(Names.CLOSE)); }
  render() { return html\`<div @x-change=\${1} @x-open=\${1} @x-close=\${1} @x-none=\${1}></div>\`; }
}`,
    });
    const unknown = p.features.diagnostics(p.path('el.ts')).filter((d) => d.code === 'unknown-event').map((d) => d.message);
    assert.deepEqual(unknown, ["Nothing in the project fires 'x-none'"]);
    assert.deepEqual(p.describe(p.features.definitions(p.path('el.ts'), p.offset('el.ts', '@x-open', 2))), ['el.ts:7:Kind.Open']);
  });

  it('uses JSDoc @fires, event maps and the events of the element class for completion', () => {
    const p = project({
      'lib.ts': `/**
 * @fires {CustomEvent<string>} x-documented - documented
 * @event x-also
 */
export class Lib extends HTMLElement {}
declare global { interface HTMLElementEventMap { 'x-mapped': CustomEvent } }`,
      'el.js': `${LIT_PRELUDE}
import { Lib } from './lib.js';
export class El extends ScopedElementsMixin(LitElement) {
  static scopedElements = { 'x-lib': Lib };
  render() { return html\`<x-lib @x-documented=\${1} @x-mapped=\${1} @<caret>></x-lib>\`; }
}`,
    });
    assert.deepEqual(p.features.diagnostics(p.path('el.js')).filter((d) => d.code === 'unknown-event'), []);
    assert.deepEqual(p.describe(p.features.definitions(p.path('el.js'), p.offset('el.js', '@x-mapped', 2))), ["lib.ts:6:'x-mapped'"]);
    const completion = p.features.completions(p.path('el.js'), p.carets.get('el.js')!)!;
    assert.deepEqual(completion.items.map((i) => i.label), ['@x-documented', '@x-also']);
  });

  it('prefers the dispatches of the listened element, and finds Event subclasses and helpers', () => {
    const p = project({
      'a.js': `${LIT_PRELUDE}
class Picked extends Event { constructor() { super('x-pick'); } }
export class Picker extends LitElement { pick() { this.dispatchEvent(new Picked()); } }
export class Other extends LitElement { pick() { this.emit('x-pick'); } }
export class App extends ScopedElementsMixin(LitElement) {
  static scopedElements = { 'x-picker': Picker };
  render() { return html\`<x-picker @x-pick=\${1}></x-picker><div @x-pick=\${1}></div>\`; }
}`,
    });
    const at = (n: number) => p.describe(p.features.definitions(p.path('a.js'), p.offset('a.js', '@x-pick', 2, n)));
    assert.deepEqual(at(1), ['a.js:5:new Picked()']);
    assert.deepEqual(at(2), ["a.js:6:'x-pick'", 'a.js:5:new Picked()'].sort());
  });

  it('searches the configured event sources', () => {
    const files = {
      'vendor/lib.js': `export class V extends HTMLElement { go() { this.dispatchEvent(new CustomEvent('x-vendor')); } }`,
      'src/el.js': `${LIT_PRELUDE}
export class El extends LitElement { render() { return html\`<div @x-vendor=\${1}></div>\`; } }`,
    };
    // Outside the project (here: node_modules-like library folder) the dispatch is found only when configured.
    const withLibrary = { ...files, 'node_modules/vendor/lib.js': files['vendor/lib.js'] } as Record<string, string>;
    delete withLibrary['vendor/lib.js'];
    const plain = project(withLibrary);
    assert.equal(plain.features.diagnostics(plain.path('src/el.js')).filter((d) => d.code === 'unknown-event').length, 1);
    const configured = project(withLibrary, {}, ['node_modules/vendor']);
    assert.equal(configured.features.diagnostics(configured.path('src/el.js')).filter((d) => d.code === 'unknown-event').length, 0);
  });
});

describe('completion', () => {
  it('completes reactive properties, leaving out state and bound ones', () => {
    const p = project({
      'el.ts': `${LIT_PRELUDE}
import { property, state } from 'lit/decorators.js';
export class Child extends LitElement {
  @property({ type: Boolean }) open = false;
  @property() label: string = '';
  @property({ attribute: 'max-items' }) maxItems = 3;
  @state() private hidden = true;
}
export class El extends ScopedElementsMixin(LitElement) {
  static scopedElements = { 'x-child': Child };
  render() { return html\`<x-child label="a" <caret>></x-child>\`; }
}`,
    });
    const completion = p.features.completions(p.path('el.ts'), p.carets.get('el.ts')!)!;
    assert.deepEqual(completion.items.map((i) => i.label), ['.open', 'open', '?open', '.maxItems', 'max-items']);
  });

  it('completes tag names only at the start of opening tags', () => {
    const p = project({
      'el.js': `${LIT_PRELUDE}
class A {}
export class El extends ScopedElementsMixin(LitElement) {
  static scopedElements = { 'x-a': A };
  render() { return html\`<x-<caret>\`; }
}`,
    });
    const completion = p.features.completions(p.path('el.js'), p.carets.get('el.js')!)!;
    assert.deepEqual(completion.items.map((i) => [i.label, i.detail]), [['x-a', 'A']]);
    assert.equal(p.text('el.js').slice(completion.start, completion.end), 'x-');
  });
});

describe('rename', () => {
  it('renames from a tag, and refuses invalid names', () => {
    const p = project({
      'el.js': `${LIT_PRELUDE}
class A {}
export class El extends ScopedElementsMixin(LitElement) {
  static scopedElements = { 'x-a': A };
  render() { return html\`<x-a></x-a>\`; }
}`,
    });
    const offset = p.offset('el.js', '</x-a>', 3);
    assert.deepEqual(p.features.rename(p.path('el.js'), offset, 'Bad'), {
      error: "'Bad' is not a valid custom element name (lowercase, starting with a letter, with a hyphen)",
    });
    const edits = p.features.rename(p.path('el.js'), offset, 'x-b');
    assert.ok(Array.isArray(edits));
    assert.match(applyEdits(p, edits)['el.js'], /\{ 'x-b': A \};\n {2}render\(\) \{ return html`<x-b><\/x-b>`; \}/);
  });

  it('renames together the entries of every class rendering a shared template', () => {
    const p = project({
      'el.js': `${LIT_PRELUDE}
class A extends HTMLElement {}
class B extends HTMLElement {}
class Base extends ScopedElementsMixin(LitElement) {
  static scopedElements = { 'x-a': A };
  render() { return html\`<x-a></x-a>\`; }
}
class Sub extends Base { static scopedElements = { 'x-a': B }; }`,
    });
    const edits = p.features.rename(p.path('el.js'), p.offset('el.js', `'x-a': B`, 1), 'x-b');
    assert.ok(Array.isArray(edits));
    const renamed = applyEdits(p, edits)['el.js'];
    assert.match(renamed, /\{ 'x-b': A \};\n {2}render\(\) \{ return html`<x-b><\/x-b>`; \}/);
    assert.match(renamed, /\{ 'x-b': B \}/);
    assert.doesNotMatch(renamed, /x-a/);
    p.update('el.js', renamed);
    assert.deepEqual(p.features.diagnostics(p.path('el.js')), []);
  });
});

describe('incremental updates', () => {
  it('sees edits of other files', () => {
    const p = project({
      'shared.js': `class A {}\nexport const shared = { 'x-a': A };`,
      'el.js': `${LIT_PRELUDE}
import { shared } from './shared.js';
export class El extends ScopedElementsMixin(LitElement) {
  static scopedElements = { ...shared };
  render() { return html\`<x-a></x-a><x-b></x-b>\`; }
}`,
    });
    assert.deepEqual(missing(p, 'el.js'), ['x-b']);
    p.update('shared.js', `class A {}\nexport const shared = { 'x-a': A, 'x-b': A };`);
    assert.deepEqual(missing(p, 'el.js'), []);
  });
});
