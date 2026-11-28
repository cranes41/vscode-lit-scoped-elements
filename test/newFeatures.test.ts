import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { applyEdits, project } from './helpers';

const ELEMENTS = `export class BaseItem extends LitElement {
  static properties = {
    /** The text shown in the item. */
    label: { type: String },
  };
  constructor() { super(); this.label = 'OK'; }
}
export class ChildEl extends BaseItem {
  static properties = {
    userName: { type: String },
    maxCount: { type: Number, attribute: 'max-count' },
    items: { type: Array, attribute: false },
    open: { type: Boolean },
    size: { type: String },
  };
}
export class OtherEl extends LitElement {
  static properties = { userName: { type: String } };
}`;

const MY_EL = `import { ChildEl, OtherEl } from './elements.js';
class MyEl extends ScopedElementsMixin(LitElement) {
  static scopedElements = { 'child-el': ChildEl, 'other-el': OtherEl };
  render() {
    return html\`
      <child-el .userName=\${a} username="b" label="c" max-count="3" .items=\${[]}></child-el>
      <child-el .userName=\${d}></child-el>
      <other-el username="x"></other-el>
    \`;
  }
}`;

const codes = (p: ReturnType<typeof project>, file: string, code: string) =>
  p.features
    .diagnostics(p.path(file))
    .filter((d) => d.code === code)
    .map((d) => `${p.text(file).slice(d.start, d.end)}: ${d.message}`);

describe('properties', () => {
  const p = () => project({ 'elements.js': ELEMENTS, 'my-el.js': MY_EL });

  it('goes from a binding to the property, through the element class', () => {
    const t = p();
    const at = (search: string) => t.describe(t.features.definitions(t.path('my-el.js'), t.offset('my-el.js', search, 2)));
    assert.deepEqual(at('.userName'), ['elements.js:10:userName']);
    assert.deepEqual(at('label='), ['elements.js:4:label']);
    assert.deepEqual(at('max-count='), ['elements.js:11:maxCount']);
    assert.deepEqual(at('username="x"'), ['elements.js:18:userName']);
  });

  it('shows the type, attribute, default and description on hover', () => {
    const t = p();
    const hover = t.features.propertyHover(t.path('my-el.js'), t.offset('my-el.js', 'label=', 2))!;
    assert.deepEqual(hover.properties, [
      { owner: 'BaseItem', name: 'label', type: 'String', attribute: 'label', defaultValue: "'OK'", description: 'The text shown in the item.', file: 'elements.js' },
    ]);
    assert.equal(t.features.propertyHover(t.path('my-el.js'), t.offset('my-el.js', '.items', 2))!.properties[0].attribute, undefined);
  });

  it('finds the bindings of a property, not those of a homonym', () => {
    const t = p();
    const refs = t.features.references(t.path('elements.js'), t.offset('elements.js', 'userName', 2));
    assert.deepEqual(t.describe(refs), ['my-el.js:6:userName', 'my-el.js:6:username', 'my-el.js:7:userName']);
  });

  it('renames the property, its bindings and its default attribute', () => {
    const t = p();
    const edits = t.features.rename(t.path('my-el.js'), t.offset('my-el.js', '.userName', 2), 'fullName');
    assert.ok(Array.isArray(edits));
    const changed = applyEdits(t, edits);
    assert.match(changed['elements.js'], /fullName: \{ type: String \}/);
    assert.match(changed['my-el.js'], /<child-el \.fullName=\$\{a\} fullname="b" label="c"/);
    assert.match(changed['my-el.js'], /<child-el \.fullName=\$\{d\}>/);
    assert.match(changed['my-el.js'], /<other-el username="x">/);
  });

  it('keeps an attribute named by the attribute option', () => {
    const t = p();
    const edits = t.features.rename(t.path('elements.js'), t.offset('elements.js', 'maxCount', 2), 'limit');
    assert.ok(Array.isArray(edits));
    assert.match(applyEdits(t, edits)['my-el.js'] ?? t.text('my-el.js'), /max-count="3"/);
  });

  it('reports bindings that do not set the property, with fixes', () => {
    const t = project({
      'elements.js': ELEMENTS,
      'my-el.js': `import { ChildEl } from './elements.js';
class MyEl extends ScopedElementsMixin(LitElement) {
  static scopedElements = { 'child-el': ChildEl };
  render() { return html\`<child-el ?open=\${a} size="c" id="i" ?size=\${d} items=\${e} maxcount="3"></child-el><other-el ?size=\${f}></other-el>\`; }
}`,
    });
    assert.deepEqual(codes(t, 'my-el.js', 'property-binding'), [
      "?size: 'size' of ChildEl has type String, not Boolean: ?size only adds or removes the attribute",
      "items: Property 'items' of ChildEl is declared with attribute: false: no attribute sets it",
      "maxcount: 'maxcount' doesn't set 'maxCount' of ChildEl, whose attribute is 'max-count'",
    ]);
    const fix = (search: string) => {
      const offset = t.offset('my-el.js', search, 1);
      const [first] = t.features.codeFixes(t.path('my-el.js'), offset, offset).filter((f) => f.code === 'property-binding');
      return `${first.title} -> ${applyEdits(t, first.edits)['my-el.js'].match(/<child-el[^>]*>/)![0]}`;
    };
    assert.equal(fix('?size'), 'Use the attribute binding size= -> <child-el ?open=${a} size="c" id="i" size=${d} items=${e} maxcount="3">');
    assert.equal(fix('items='), 'Use the property binding .items= -> <child-el ?open=${a} size="c" id="i" ?size=${d} .items=${e} maxcount="3">');
    assert.equal(fix('maxcount'), "Use 'max-count' -> <child-el ?open=${a} size=\"c\" id=\"i\" ?size=${d} items=${e} max-count=\"3\">");
  });
});

describe('scopedElements declarations', () => {
  it('reports declarations that have no effect', () => {
    const t = project({
      'plain.js': 'export class Plain {}\nexport class Child extends Plain {}\nexport class Mixed extends SomeMixin(Plain) {}',
      'el.js': 'export class XEl extends HTMLElement {}',
      'decl.js': `import { Plain, Child, Mixed } from './plain.js';
import { XEl } from './el.js';
class A extends ScopedElementsMixin(LitElement) {
  static scopedElements = { 'x-el': XEl, 'x-el': XEl, 'y-el': 'YEl', 'p-el': Plain, 'c-el': Child, 'm-el': Mixed, 'u-el': Unknown };
}
class B extends ScopedElementsMixin(LitElement) { scopedElements = {}; }
class C extends LitElement { static scopedElements = {}; }
const Scoped = ScopedElementsMixin(LitElement);
class D extends Scoped { static scopedElements = {}; }
class E extends OtherMixin(LitElement) { static scopedElements = {}; }
class F extends A { static get scopedElements() { return {}; } }`,
    });
    assert.deepEqual(codes(t, 'decl.js', 'scoped-elements-declaration'), [
      "'x-el': 'x-el' is registered again later in this object: this entry is ignored",
      "'YEl': 'YEl' is not a custom element class: <y-el> can't be registered with it",
      "Plain: Plain is not a custom element class: <p-el> can't be registered with it",
      "Child: Child is not a custom element class: <c-el> can't be registered with it",
      'scopedElements: scopedElements must be static: an instance member is ignored',
      'scopedElements: ScopedElementsMixin is not applied to C: its scopedElements are ignored',
    ]);
    const offset = t.offset('decl.js', "'x-el'", 1);
    const [fix] = t.features.codeFixes(t.path('decl.js'), offset, offset).filter((f) => f.code === 'scoped-elements-declaration');
    assert.match(applyEdits(t, fix.edits)['decl.js'], /static scopedElements = \{ 'x-el': XEl, 'y-el'/);
  });
});

const EMITTERS = `export class FlatEl extends LitElement {
  a() { this.dispatchEvent(new CustomEvent('flat', { detail: { itemId: 1, pickedLabel: 'x' } })); }
}
export class BubblyEl extends LitElement {
  a() { this.dispatchEvent(new CustomEvent('bubbly', { bubbles: true, composed: true })); }
}
export class HelperEl extends LitElement {
  a() { this.fire('helped'); }
}
export class BareEl extends LitElement {
  a() { this.dispatchEvent(new Event('bare')); }
}
export class TypedEl extends LitElement {
  go() { this.dispatchEvent(new CustomEvent<{ when: string }>('typed-event')); }
}`;

const listener = (markup: string, extra = '') => `import { FlatEl, BubblyEl, TypedEl } from './emitters';
class L extends ScopedElementsMixin(LitElement) {
  static scopedElements = { 'flat-el': FlatEl, 'bubbly-el': BubblyEl, 'typed-el': TypedEl };
  render() { return html\`${markup}\`; }
  ${extra}
}`;

describe('events', () => {
  it('reports listeners an event without bubbles never reaches, and adds bubbles', () => {
    const t = project({
      'emitters.ts': EMITTERS,
      'listener.ts': listener('<flat-el @flat=${h}></flat-el><div @flat=${h}><flat-el></flat-el></div><bubbly-el @flat=${h}></bubbly-el><div @bubbly=${h} @helped=${h} @click=${h} @bare=${h}></div><unknown-el @flat=${h}></unknown-el>'),
    });
    assert.deepEqual(codes(t, 'listener.ts', 'non-bubbling-event'), [
      "@flat: 'flat' is fired without bubbles: true and <div> doesn't fire it itself, so this listener never hears it",
      "@flat: 'flat' is fired without bubbles: true and <bubbly-el> doesn't fire it itself, so this listener never hears it",
      "@bare: 'bare' is fired without bubbles: true and <div> doesn't fire it itself, so this listener never hears it",
    ]);
    const fix = (search: string, delta: number) => {
      const offset = t.offset('listener.ts', search, delta);
      const [first] = t.features.codeFixes(t.path('listener.ts'), offset, offset).filter((f) => f.code === 'non-bubbling-event');
      assert.equal(first.title, "Add 'bubbles: true' to the event");
      return applyEdits(t, first.edits)['emitters.ts'];
    };
    assert.match(fix('<div @flat', 6), /new CustomEvent\('flat', \{ detail: \{ itemId: 1, pickedLabel: 'x' }, bubbles: true }\)/);
    assert.match(fix('@bare', 2), /new Event\('bare', \{ bubbles: true }\)/);
  });

  it('shows who fires an event, its type, detail and options on hover', () => {
    const t = project({ 'emitters.ts': EMITTERS, 'listener.ts': listener('<flat-el @flat=${h}></flat-el><typed-el @typed-event=${h}></typed-el><bubbly-el @bubbly=${h}></bubbly-el>') });
    const hover = (search: string) => t.features.eventHover(t.path('listener.ts'), t.offset('listener.ts', search, 2))!;
    const flat = hover('@flat').dispatches[0];
    assert.equal(flat.firedBy, 'FlatEl');
    assert.equal(flat.file, 'emitters.ts');
    assert.match(flat.eventType!, /^CustomEvent<\{ itemId: number; pickedLabel: string; }>$/);
    assert.equal(flat.bubbles, false);
    assert.equal(hover('@typed-event').dispatches[0].eventType, 'CustomEvent<{ when: string }>');
    assert.deepEqual([hover('@bubbly').dispatches[0].bubbles, hover('@bubbly').dispatches[0].composed], [true, true]);
    assert.equal(t.features.eventHover(t.path('listener.ts'), t.offset('listener.ts', '<flat-el', 2)), undefined);
  });

  it('completes the detail keys in handlers', () => {
    const labels = (source: string) => {
      const t = project({ 'emitters.ts': EMITTERS, 'listener.ts': source });
      return t.features.completions(t.path('listener.ts'), t.carets.get('listener.ts')!)?.items.map((i) => i.label) ?? [];
    };
    assert.deepEqual(labels(listener('<flat-el @flat=${(e) => e.detail.<caret>}></flat-el>')), ['itemId', 'pickedLabel']);
    assert.deepEqual(labels(listener('<flat-el @flat=${this.onFlat}></flat-el>', 'onFlat(event) { return event.detail.<caret> }')), ['itemId', 'pickedLabel']);
    assert.deepEqual(labels(listener('<flat-el @flat=${this.onFlat}></flat-el>', 'other(event) { return event.detail.<caret> }')), []);
  });
});

const CARD = `/**
 * A card.
 * @slot footer - Shown at the bottom.
 * @csspart frame - The outer box.
 */
export class CardBase extends LitElement {
  render() { return html\`<div part="body title"><slot name="header"></slot><slot></slot></div>\`; }
}
export class CardEl extends CardBase {
  renderExtra() { return html\`<span part="badge" exportparts="icon:badge-icon"><slot name="extra"></slot></span>\`; }
}
export class DynamicEl extends LitElement {
  render() { return html\`<slot name=\${this.slotName}></slot>\`; }
}
export class NoTemplateEl extends LitElement {}`;

const host = (markup: string, styles = '') => `import { CardEl, DynamicEl, NoTemplateEl } from './card.js';
class MyEl extends ScopedElementsMixin(LitElement) {
  static scopedElements = { 'card-el': CardEl, 'dynamic-el': DynamicEl, 'empty-el': NoTemplateEl };
  static styles = css\`${styles}\`;
  render() { return html\`${markup}\`; }
}`;

describe('slots and parts', () => {
  const labels = (source: string) => {
    const t = project({ 'card.js': CARD, 'my-el.js': source });
    return t.features.completions(t.path('my-el.js'), t.carets.get('my-el.js')!)?.items.map((i) => i.label).sort() ?? [];
  };

  it('completes slot names on a child of an element', () => {
    assert.deepEqual(labels(host('<card-el><span slot="<caret>"></span></card-el>')), ['extra', 'footer', 'header']);
    assert.deepEqual(labels(host('<card-el><img><span slot="<caret>"></span></card-el>')), ['extra', 'footer', 'header']);
    assert.deepEqual(labels(host('<span slot="<caret>"></span>')), []);
  });

  it('completes part names in styles', () => {
    assert.deepEqual(labels(host('<card-el></card-el>', 'card-el::part(<caret>) { color: red; }')), ['badge', 'badge-icon', 'body', 'frame', 'title']);
  });

  it('reports unknown slot names when all the slots are known', () => {
    const t = project({
      'card.js': CARD,
      'my-el.js': host(
        '<card-el><span slot="header"></span><span slot="footer"></span><span slot="heading"></span></card-el><dynamic-el><span slot="anything"></span></dynamic-el><empty-el><span slot="anything"></span></empty-el><unknown-el><span slot="anything"></span></unknown-el>',
      ),
    });
    assert.deepEqual(codes(t, 'my-el.js', 'unknown-slot'), ["heading: <card-el> has no slot named 'heading' (slots: extra, header, footer): this content is not displayed"]);
  });
});

describe('components', () => {
  it('lists the classes with scopedElements, their elements and events', () => {
    const t = project({
      'card.js': CARD,
      'app.js': `import { CardEl } from './card.js';
class PanelEl extends ScopedElementsMixin(LitElement) {
  static scopedElements = { 'card-el': CardEl };
  save() { this.dispatchEvent(new CustomEvent('panel-saved')); }
}
class AppEl extends ScopedElementsMixin(LitElement) {
  static scopedElements = { 'panel-el': PanelEl, 'missing-el': Missing };
  render() { return html\`<panel-el @panel-saved=\${this.x} @click=\${this.y}></panel-el>\`; }
}`,
    });
    const components = t.features.components();
    assert.deepEqual(components.map((c) => c.name), ['AppEl', 'PanelEl']);
    const app = components[0];
    assert.deepEqual(app.elements.map((e) => `${e.tagName}:${e.className}`), ['missing-el:undefined', 'panel-el:PanelEl']);
    assert.deepEqual(app.listens, ['panel-saved']);
    assert.deepEqual(components[1].fires, ['panel-saved']);
    assert.deepEqual(app.elements[1].target, components[1].loc);
  });
});
