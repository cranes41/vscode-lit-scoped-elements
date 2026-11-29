// UI tests run by test-ui/run.js: keyboard and mouse in a real VS Code window on a temporary copy of sample-project.
const assert = require('assert');
const path = require('path');
const {
  ActivityBar,
  BottomBarPanel,
  By,
  EditorView,
  Key,
  MarkerType,
  TextEditor,
  VSBrowser,
  Workbench,
  until,
} = require('vscode-extension-tester');

const project = process.env.LIT_UI_PROJECT;
const MOD = process.platform === 'darwin' ? Key.META : Key.CONTROL;

/** @type {import('selenium-webdriver').WebDriver} */
let driver;

/** Polls [compute] until it returns a truthy value. */
async function waitFor(compute, what, timeout = 20000) {
  let last;
  const value = await driver.wait(async () => {
    try {
      last = await compute();
      return last;
    } catch (error) {
      last = error.message;
      return false;
    }
  }, timeout, `timed out: ${what}`).catch((error) => {
    throw new Error(`${error.message} (last: ${JSON.stringify(last)})`);
  });
  return value;
}

/**
 * Opens a file of the project in the editor through Quick Open (Cmd/Ctrl+P), like a user. (VSBrowser.openResources
 * goes through the `code` CLI, which sometimes hung or lost the request.)
 */
async function open(file) {
  const title = await activeTitle().catch(() => undefined);
  if (title !== path.basename(file)) {
    const input = await new Workbench().openCommandPrompt();
    await input.setText(file);
    await waitFor(async () => (await input.getQuickPicks()).length > 0, `quick open of ${file}`);
    await input.selectQuickPick(0);
  }
  const editor = await waitFor(async () => {
    const e = await new EditorView().openEditor(path.basename(file));
    return e instanceof TextEditor && e;
  }, `editor of ${file}`);
  return editor;
}

/** Puts the cursor on the [occurrence] of [search], [delta] characters after its start. */
async function cursorAt(editor, search, delta = 0, occurrence = 1) {
  const [line, column] = await editor.findTextOccurrence(search, occurrence);
  if (line < 1) throw new Error(`'${search}' not found`);
  await editor.setCursor(line, column + delta);
}

/** Sends keys to the focused element (the editor after cursorAt). */
async function press(...keys) {
  await driver.switchTo().activeElement().sendKeys(...keys);
}

async function activeTitle() {
  const tab = await new EditorView().getActiveTab();
  return tab && tab.getTitle();
}

/** Shows the hover at the cursor (Cmd/Ctrl+K Cmd/Ctrl+I) and returns its text. */
async function hoverText() {
  await press(Key.chord(MOD, 'k'), Key.chord(MOD, 'i'));
  return waitFor(async () => {
    const hovers = await driver.findElements(By.css('.monaco-hover:not(.hidden) .monaco-hover-content, .monaco-hover:not(.hidden) .hover-contents'));
    const texts = await Promise.all(hovers.map((h) => h.getText()));
    return texts.join('\n').trim();
  }, 'hover');
}

/** Opens the completion widget (Ctrl+Space) and returns the labels of its items. */
async function completionLabels(editor) {
  const assist = await editor.toggleContentAssist(true);
  const labels = await waitFor(async () => {
    const items = await assist.getItems();
    const result = await Promise.all(items.map((i) => i.getLabel()));
    return result.length > 0 && result;
  }, 'completion items');
  await editor.toggleContentAssist(false);
  return labels;
}

/** Opens the quick fix menu (Cmd/Ctrl+.) and returns its rows. */
async function codeActions() {
  await press(Key.chord(MOD, '.'));
  return waitFor(async () => {
    const rows = await driver.findElements(By.css('.action-widget .monaco-list-row.action'));
    const labels = await Promise.all(rows.map(async (r) => (await r.getAttribute('aria-label')) || (await r.getText())));
    return rows.length > 0 && rows.map((row, i) => ({ row, label: labels[i] }));
  }, 'quick fix menu');
}

/** Problems view messages of the markers of [file]. */
async function problems(file) {
  const view = await new BottomBarPanel().openProblemsView();
  const markers = await view.getAllVisibleMarkers(MarkerType.Any);
  const result = [];
  let current;
  for (const marker of markers) {
    const type = await marker.getType();
    const text = await marker.getText();
    if (type === MarkerType.File) current = text;
    else if (current && current.includes(file)) result.push(text);
  }
  return result;
}

/** Reverts the active editor to its saved content (tests that type text don't save). */
async function revert() {
  await new Workbench().executeCommand('File: Revert File');
}

describe('Lit Scoped Elements UI', function () {
  before(async function () {
    assert.ok(project, 'LIT_UI_PROJECT is not set: run through test-ui/run.js');
    driver = VSBrowser.instance.driver;
    await VSBrowser.instance.waitForWorkbench();
    // Activation (onLanguage:javascript) and the first analysis: wait for the my-app.js diagnostics.
    await open('src/my-app.js');
    await waitFor(async () => (await problems('my-app.js')).some((t) => t.includes('<ui-avatar>')), 'first diagnostics', 60000);
    await new BottomBarPanel().toggle(false);
  });

  afterEach(async function () {
    await press(Key.ESCAPE).catch(() => {});
  });

  describe('my-app.js', function () {
    it('Go to Definition (F12) on <ui-button> opens ui-button.js', async function () {
      const editor = await open('src/my-app.js');
      await cursorAt(editor, '<ui-button @click', 3);
      await press(Key.F12);
      await waitFor(async () => (await activeTitle()) === 'ui-button.js', 'ui-button.js active');
      const target = await new EditorView().openEditor('ui-button.js');
      assert.ok((await target.getText()).includes('class UiButton'));
    });

    it('Go to Definition (F12) on @user-selected opens the dispatch in user-card.js', async function () {
      const editor = await open('src/my-app.js');
      await cursorAt(editor, '@user-selected=', 3);
      await press(Key.F12);
      await waitFor(async () => (await activeTitle()) === 'user-card.js', 'user-card.js active');
      const target = await new EditorView().openEditor('user-card.js');
      const line = await target.getTextAtLine((await target.getCoordinates())[0]);
      assert.ok(line.includes('user-selected'), line);
    });

    it('Problems view lists <ui-avatar> and <ui-tooltip> missing from scopedElements', async function () {
      await open('src/my-app.js');
      const messages = await problems('my-app.js');
      assert.ok(messages.some((t) => t.includes('Custom element <ui-avatar> is not declared in MyApp.scopedElements')), messages.join('\n'));
      assert.ok(messages.some((t) => t.includes('Custom element <ui-tooltip> is not declared in MyApp.scopedElements')), messages.join('\n'));
      await new BottomBarPanel().toggle(false);
    });

    it("quick fix (Cmd/Ctrl+.) \"Add 'ui-avatar' to scopedElements\" adds the entry and the import", async function () {
      const editor = await open('src/my-app.js');
      await cursorAt(editor, '<ui-avatar initials', 3);
      const actions = await codeActions();
      const fix = actions.find((a) => a.label.includes("Add 'ui-avatar' to scopedElements"));
      assert.ok(fix, actions.map((a) => a.label).join(' | '));
      await fix.row.click();
      const text = await waitFor(async () => {
        const t = await editor.getText();
        return t.includes("'ui-avatar': UiAvatar") && t;
      }, 'entry added');
      assert.ok(text.includes("import { UiAvatar } from './components/ui-avatar.js';"), text.slice(0, 400));
      await editor.save();
      await waitFor(async () => {
        const messages = await problems('my-app.js');
        return !messages.some((t) => t.includes('<ui-avatar>')) && messages.some((t) => t.includes('<ui-tooltip>'));
      }, 'ui-avatar no longer reported');
      await new BottomBarPanel().toggle(false);
    });
  });

  describe('notifications.js', function () {
    it('completion after < suggests the scoped elements', async function () {
      const editor = await open('src/features/notifications.js');
      await cursorAt(editor, '<ui-badge>2', 1);
      const labels = await completionLabels(editor);
      assert.ok(labels.includes('ui-badge') && labels.includes('ui-icon'), labels.join(','));
    });

    it('completion on <app-toast> suggests its events after @ and its properties after .', async function () {
      const editor = await open('src/features/notifications.js');
      await cursorAt(editor, 'message="Saved"', 0);
      await editor.typeText('@');
      const events = await completionLabels(editor);
      assert.ok(events.some((l) => l.includes('toast-shown')) && events.some((l) => l.includes('toast-closed')), events.join(','));
      await press(Key.BACK_SPACE, '.');
      const properties = await completionLabels(editor);
      assert.ok(properties.some((l) => l.includes('message')), properties.join(','));
      await revert();
      await waitFor(async () => !(await editor.isDirty()), 'notifications.js reverted');
    });

    it('rename (F2) of the ui-badge key renames the tags', async function () {
      const editor = await open('src/features/notifications.js');
      await cursorAt(editor, "'ui-badge': UiBadge", 3);
      await press(Key.F2);
      const input = await driver.wait(until.elementLocated(By.css('.rename-box input')), 10000);
      await driver.wait(until.elementIsVisible(input), 5000);
      await input.sendKeys(Key.chord(MOD, 'a'), 'ui-counter', Key.ENTER);
      const text = await waitFor(async () => {
        const t = await editor.getText();
        return t.includes('<ui-counter>2</ui-counter>') && t;
      }, 'tags renamed');
      assert.ok(text.includes("'ui-counter': UiBadge"), text);
      const code = text.slice(text.indexOf('export class')); // the doc comment above mentions the old name
      assert.ok(!code.includes('<ui-badge') && !code.includes("'ui-badge'"), code);
      await editor.save();
    });
  });

  describe('product-editor.js (1.2.0)', function () {
    it('hover over a property binding shows the UiDialog property', async function () {
      const editor = await open('src/features/product-editor.js');
      await cursorAt(editor, 'heading="Edit product"', 2);
      const text = await hoverText();
      assert.ok(text.includes('UiDialog.heading'), text);
    });

    it('hover over @dialog-closed shows who fires it and its detail', async function () {
      const editor = await open('src/features/product-editor.js');
      await cursorAt(editor, '@dialog-closed=${', 3);
      const text = await hoverText();
      assert.ok(text.includes('UiDialog') && text.includes('reason') && /bubbles/.test(text), text);
    });

    it('completion of slot names, ::part() names and event.detail keys', async function () {
      const editor = await open('src/features/product-editor.js');
      await cursorAt(editor, 'slot="footer"', 'slot="'.length);
      const slots = await completionLabels(editor);
      assert.ok(slots.includes('header') && slots.includes('footer'), slots.join(','));

      await cursorAt(editor, '::part(frame)', '::part('.length);
      const parts = await completionLabels(editor);
      for (const part of ['backdrop', 'frame', 'header', 'close']) assert.ok(parts.includes(part), parts.join(','));

      await cursorAt(editor, 'event.detail.reason', 'event.detail.'.length);
      const keys = await completionLabels(editor);
      assert.ok(keys.some((l) => l.includes('reason')) && keys.some((l) => l.includes('heading')), keys.join(','));
    });

    it('Problems view lists the binding, event, slot and scopedElements problems', async function () {
      await open('src/features/product-editor.js');
      await new BottomBarPanel().maximize();
      const expected = [
        "'heading' of UiDialog has type String, not Boolean",
        "Property 'size' of UiDialog is declared with attribute: false",
        "whose attribute is 'dismiss-label'",
        "'dialog-opened' is fired without bubbles: true and <section> doesn't fire it itself",
        "<ui-dialog> has no slot named 'heading'",
        'ScopedElementsMixin is not applied to WithoutMixin',
        'scopedElements must be static',
        'Formatter is not a custom element class',
        "'ui-badge' is registered again later in this object",
      ];
      const messages = await waitFor(async () => {
        const list = await problems('product-editor.js');
        return expected.every((e) => list.some((t) => t.includes(e))) && list;
      }, 'product-editor.js problems');
      assert.ok(messages.length >= expected.length);
      await new BottomBarPanel().restore();
      await new BottomBarPanel().toggle(false);
    });
  });

  describe('Lit Components view', function () {
    it('lists ProductEditor with its elements, and clicking an element opens its class', async function () {
      const explorer = await new ActivityBar().getViewControl('Explorer');
      const sidebar = await explorer.openView();
      // Collapse the folder tree so that the Lit Components section gets the room to show its items.
      const folders = await sidebar.getContent().getSection('sample-project');
      await folders.collapse();
      const section = await waitFor(() => sidebar.getContent().getSection('Lit Components'), 'Lit Components section');
      await section.expand();
      const editorItem = await waitFor(() => section.findItem('ProductEditor'), 'ProductEditor item');
      await editorItem.expand();
      const children = await waitFor(async () => {
        const list = await editorItem.getChildren();
        const labels = await Promise.all(list.map((c) => c.getLabel()));
        return labels.length > 0 && labels.map((label, i) => ({ label, item: list[i] }));
      }, 'ProductEditor children');
      const labels = children.map((c) => c.label);
      assert.ok(labels.includes('<ui-dialog>') && labels.includes('<ui-button>'), labels.join(','));
      assert.ok(labels.some((l) => l.includes('dialog-closed')), labels.join(','));

      await children.find((c) => c.label === '<ui-dialog>').item.click();
      await waitFor(async () => (await activeTitle()) === 'ui-dialog.js', 'ui-dialog.js active');
    });
  });
});
