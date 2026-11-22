import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEFAULT_DIAGNOSTIC_OPTIONS } from '../src/core/features';
import { applyEdits, sampleProject } from './helpers';

// The expectations of sample-project/README.md.
describe('sample project', () => {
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
});
