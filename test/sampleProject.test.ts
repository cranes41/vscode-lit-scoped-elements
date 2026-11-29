import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEFAULT_DIAGNOSTIC_OPTIONS } from '../src/core/features';
import * as fs from 'node:fs';
import { applyEdits, SAMPLE_PROJECT, sampleProject } from './helpers';

// The expectations of ../sample-project/README.md (the sample project shared with the JetBrains plugin).
const skip = fs.existsSync(SAMPLE_PROJECT) ? false : `no sample project at ${SAMPLE_PROJECT}`;

describe('sample project', { skip }, () => {
  const p = sampleProject();
  const f = p.features;

  const missing = (file: string) =>
    f
      .diagnostics(p.path(file))
      .filter((d) => d.code === 'missing-scoped-element')
      .map((d) => p.text(file).slice(d.start, d.end));

  it('reports the elements missing from scopedElements', () => {
    assert.deepEqual(missing('src/my-app.js'), ['ui-avatar', 'ui-tooltip']);
    assert.deepEqual(missing('src/features/user-card.js'), ['ui-button']);
    assert.deepEqual(missing('src/features/team-panel.js'), ['ui-badge', 'ui-avatar']);
    assert.deepEqual(missing('src/features/my-dashboard.ts'), ['ui-avatar']);
    assert.deepEqual(missing('src/features/renderers.js'), ['ui-tooltip']);
    assert.deepEqual(missing('src/features/notifications.js'), []);
    assert.deepEqual(missing('src/features/edge-cases.js'), ['ui-button', 'sl-button']);
  });

  it('names every class missing a tag of a sub render function', () => {
    const diagnostic = f.diagnostics(p.path('src/features/renderers.js')).find((d) => d.code === 'missing-scoped-element')!;
    assert.equal(diagnostic.message, 'Custom element <ui-tooltip> is not declared in MyApp.scopedElements, TeamPanel.scopedElements');
    const fixes = f.codeFixes(p.path('src/features/renderers.js'), diagnostic.start, diagnostic.end);
    assert.deepEqual(
      fixes.map((x) => x.title),
      ["Add 'ui-tooltip' to MyApp.scopedElements", "Add 'ui-tooltip' to TeamPanel.scopedElements"],
    );
  });

  it('navigates from tags to classes', () => {
    const at = (file: string, search: string, occurrence = 1) => p.describe(f.definitions(p.path(file), p.offset(file, search, 2, occurrence)));
    assert.deepEqual(at('src/my-app.js', '<ui-button'), ['src/components/ui-button.js:3:UiButton']);
    assert.deepEqual(at('src/my-app.js', '</ui-button'), ['src/components/ui-button.js:3:UiButton']);
    assert.deepEqual(at('src/my-app.js', '<user-card'), ['src/features/user-card.js:13:UserCard']);
    assert.deepEqual(at('src/features/user-card.js', '<ui-badge'), ['src/components/ui-badge.js:3:UiBadge']);
    assert.deepEqual(at('src/features/team-panel.js', '<ui-button'), ['src/components/ui-button.js:3:UiButton']);
    assert.deepEqual(at('src/features/my-dashboard.ts', '<ui-badge'), ['src/components/ui-badge.js:3:UiBadge']);
    assert.deepEqual(at('src/features/notifications.js', '<app-toast'), ['src/components/app-toast.js:17:AppToast']);
    assert.deepEqual(at('src/features/renderers.js', '<user-card'), ['src/features/user-card.js:13:UserCard']);
  });

  it('lists the templates using a scopedElements key', () => {
    const usages = (file: string, key: string) => p.describe(f.definitions(p.path(file), p.offset(file, key, 2)));
    assert.deepEqual(usages('src/my-app.js', "'ui-button'"), ['src/features/renderers.js:23:<ui-button', 'src/my-app.js:46:<ui-button']);
    assert.deepEqual(usages('src/features/base-panel.js', "'ui-button'"), [
      'src/features/renderers.js:23:<ui-button',
      'src/features/team-panel.js:31:<ui-button',
      'src/features/team-panel.js:34:<ui-button',
      'src/features/team-panel.js:47:<ui-button',
    ]);
  });

  it('navigates between events and their dispatches and listeners', () => {
    const at = (file: string, search: string, delta = 2) => p.describe(f.definitions(p.path(file), p.offset(file, search, delta)));
    assert.deepEqual(at('src/my-app.js', '@user-selected'), ["src/features/user-card.js:29:'user-selected'"]);
    assert.deepEqual(at('src/my-app.js', '@panel-close'), ['src/features/base-panel.js:18:PANEL_CLOSE']);
    assert.deepEqual(at('src/features/user-card.js', "'user-selected'"), [
      'src/features/renderers.js:30:@user-selected',
      "src/features/team-panel.js:24:'user-selected'",
      'src/my-app.js:51:@user-selected',
    ]);
    assert.deepEqual(at('src/features/team-panel.js', "'user-selected'"), ["src/features/user-card.js:29:'user-selected'"]);
    assert.equal(f.definitions(p.path('src/my-app.js'), p.offset('src/my-app.js', '@click', 2)), undefined);
    assert.deepEqual(at('src/features/notifications.js', '@toast-closed'), ["src/components/app-toast.js:32:'toast-closed'"]);
    assert.deepEqual(at('src/features/notifications.js', '@toast-shown'), ['src/components/app-toast.js:27:new ToastShownEvent()']);
    assert.deepEqual(at('src/features/notifications.js', '`notify`'), ['src/features/notifications.js:50:@notify']);
  });

  it('reports unused entries, unknown and unheard events', () => {
    const file = 'src/features/notifications.js';
    const all = f.diagnostics(p.path(file), { ...DEFAULT_DIAGNOSTIC_OPTIONS, unheardEvent: true });
    const of = (code: string) => all.filter((d) => d.code === code).map((d) => p.text(file).slice(d.start, d.end));
    assert.deepEqual(of('unused-scoped-element'), ["'ui-icon'"]);
    assert.deepEqual(of('unknown-event'), ['@toast-vanished']);
    assert.deepEqual(of('unheard-event'), ["'never-heard'"]);
    assert.equal(f.diagnostics(p.path(file)).filter((d) => d.code === 'unheard-event').length, 0, 'off by default');
  });

  it('removes an unused entry', () => {
    const file = 'src/features/notifications.js';
    const start = p.offset(file, "'ui-icon'", 1);
    const [fix] = f.codeFixes(p.path(file), start, start);
    assert.equal(fix.title, "Remove 'ui-icon' from scopedElements");
    const updated = applyEdits(p, fix.edits)[file];
    assert.match(updated, /static scopedElements = \{\n {4}'ui-badge': UiBadge,\n {2}\};/);
  });

  it('completes tags, events and properties', () => {
    const file = 'src/features/notifications.js';
    const tags = f.completions(p.path(file), p.offset(file, '<ui-badge>', 1))!;
    assert.deepEqual(tags.items.map((i) => i.label).sort(), ['ui-badge', 'ui-icon']);
    const events = f.completions(p.path(file), p.offset(file, '@toast-closed', 1))!;
    assert.deepEqual(events.items.map((i) => i.label).sort(), ['@toast-closed', '@toast-shown']);
    const properties = f.completions(p.path(file), p.offset(file, 'message="Saved"', 0))!;
    assert.deepEqual(properties.items.map((i) => i.label), ['.message', 'message']);
  });

  it('renames a key with its tags', () => {
    const file = 'src/features/notifications.js';
    const offset = p.offset(file, "'ui-badge'", 2);
    assert.deepEqual(f.prepareRename(p.path(file), offset), { start: p.offset(file, "'ui-badge'", 1), end: p.offset(file, "'ui-badge'", 9), placeholder: 'ui-badge' });
    const edits = f.rename(p.path(file), offset, 'ui-counter');
    assert.ok(Array.isArray(edits));
    const updated = applyEdits(p, edits)[file];
    assert.match(updated, /'ui-counter': UiBadge/);
    assert.match(updated, /<ui-counter>2<\/ui-counter>/);
  });

  it('shows where a tag is registered on hover', () => {
    const file = 'src/features/notifications.js';
    const hover = f.hover(p.path(file), p.offset(file, '<ui-badge>', 2))!;
    assert.deepEqual(hover.registrations, [{ elementClass: 'UiBadge', file: 'ui-badge.js', source: 'NotificationCenter.scopedElements' }]);
    const global = f.hover(p.path(file), p.offset(file, '<app-toast', 2))!;
    assert.deepEqual(global.registrations, [{ elementClass: 'AppToast', file: 'app-toast.js', source: 'global (customElements.define)' }]);
  });
  describe('properties, events, slots and parts (product-editor.js)', () => {
    const file = 'src/features/product-editor.js';
    const at = (search: string, delta = 2) => p.offset(file, search, delta);
    const found = (code: string) =>
      f
        .diagnostics(p.path(file))
        .filter((d) => d.code === code)
        .map((d) => [p.text(file).slice(d.start, d.end), f.codeFixes(p.path(file), d.start, d.end).map((x) => x.title).filter((t) => !t.startsWith('Remove'))]);

    it('navigates from bindings to properties and shows them on hover', () => {
      assert.deepEqual(p.describe(f.definitions(p.path(file), at('.open'))), ['src/components/ui-dialog.js:18:open']);
      assert.deepEqual(p.describe(f.definitions(p.path(file), at('dismiss-label="Cancel'))), ['src/components/ui-dialog.js:22:dismissLabel']);
      const [heading] = f.propertyHover(p.path(file), at('heading="Edit'))!.properties;
      assert.deepEqual([heading.type, heading.attribute, heading.defaultValue], ['String', 'heading', "'Dialog'"]);
      assert.match(heading.description!, /^The title/);
    });

    it('finds the bindings of a property', () => {
      const dialog = 'src/components/ui-dialog.js';
      const refs = p.describe(f.references(p.path(dialog), p.offset(dialog, 'heading: {', 1)));
      assert.ok(refs.includes('src/features/product-editor.js:58:heading'), refs.join());
      assert.ok(refs.includes('src/features/product-editor.js:73:heading'), refs.join());
    });

    it('describes events and completes their detail', () => {
      const hover = f.eventHover(p.path(file), at('@dialog-closed'))!;
      assert.deepEqual(hover.dispatches.map((d) => [d.firedBy, d.bubbles, d.composed]), [['UiDialog', true, true]]);
      const keys = f.completions(p.path(file), at('detail.reason', 7))!.items.map((i) => i.label);
      assert.deepEqual(keys, ['reason', 'heading']);
    });

    it('completes slot and part names', () => {
      assert.deepEqual(f.completions(p.path(file), at('slot="footer"', 6))!.items.map((i) => i.label), ['header', 'footer']);
      assert.deepEqual(f.completions(p.path(file), at('::part(frame)', 7))!.items.map((i) => i.label), ['backdrop', 'frame', 'header', 'close']);
    });

    it('reports the mistakes, with their fixes', () => {
      assert.deepEqual(found('property-binding'), [
        ['?heading', ['Use the attribute binding heading=']],
        ['size', ['Use the property binding .size=']],
        ['dismissLabel', ["Use 'dismiss-label'"]],
      ]);
      assert.deepEqual(found('non-bubbling-event'), [['@dialog-opened', ["Add 'bubbles: true' to the event"]]]);
      assert.deepEqual(found('unknown-slot'), [['heading', []]]);
      assert.deepEqual(
        f.diagnostics(p.path(file)).filter((d) => d.code === 'scoped-elements-declaration').map((d) => d.message),
        [
          'ScopedElementsMixin is not applied to WithoutMixin: its scopedElements are ignored',
          'scopedElements must be static: an instance member is ignored',
          "'ui-badge' is registered again later in this object: this entry is ignored",
          "Formatter is not a custom element class: <ui-formatter> can't be registered with it",
        ],
      );
    });

    it('lists the component in the components view', () => {
      const editor = f.components().find((c) => c.name === 'ProductEditor')!;
      assert.deepEqual(editor.elements.map((e) => `${e.tagName}:${e.className}`), ['ui-button:UiButton', 'ui-dialog:UiDialog']);
      assert.deepEqual(editor.listens, ['dialog-closed', 'dialog-opened']);
    });

    it('reports nothing new in the other files', () => {
      const others = ['src/my-app.js', 'src/features/notifications.js', 'src/features/team-panel.js', 'src/components/ui-dialog.js'];
      const newCodes = ['property-binding', 'scoped-elements-declaration', 'non-bubbling-event', 'unknown-slot'];
      for (const other of others) assert.deepEqual(f.diagnostics(p.path(other)).filter((d) => newCodes.includes(d.code)), [], other);
    });
  });
});
