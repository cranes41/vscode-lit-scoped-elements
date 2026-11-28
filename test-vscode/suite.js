// Smoke test of the VS Code glue: activation, providers, diagnostics and quick fixes on sample-project.
const assert = require('assert');
const path = require('path');
const vscode = require('vscode');

const root = vscode.workspace.workspaceFolders[0].uri.fsPath;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function open(file) {
  const document = await vscode.workspace.openTextDocument(path.join(root, file));
  await vscode.window.showTextDocument(document);
  return document;
}

function at(document, search, delta) {
  return document.positionAt(document.getText().indexOf(search) + delta);
}

async function waitFor(compute, what) {
  for (let i = 0; i < 100; i++) {
    const value = await compute();
    if (value) return value;
    await sleep(100);
  }
  throw new Error(`timed out: ${what}`);
}

exports.run = async function () {
  const results = [];
  const check = async (name, fn) => {
    try {
      await fn();
      results.push(`ok   ${name}`);
    } catch (error) {
      results.push(`FAIL ${name}: ${error.message}`);
    }
  };
  const app = await open('src/my-app.js');
  await vscode.extensions.getExtension('lit-scoped-elements.lit-scoped-elements').activate();

  await check('diagnostics', async () => {
    const diagnostics = await waitFor(() => {
      const list = vscode.languages.getDiagnostics(app.uri).filter((d) => d.source === 'lit-scoped-elements');
      return list.length >= 2 && list;
    }, 'diagnostics');
    assert.deepStrictEqual(diagnostics.map((d) => app.getText(d.range)).sort(), ['ui-avatar', 'ui-tooltip']);
  });

  await check('definition of a tag', async () => {
    const locations = await vscode.commands.executeCommand('vscode.executeDefinitionProvider', app.uri, at(app, '<ui-button @click', 3));
    assert.ok(locations.some((l) => (l.uri || l.targetUri).fsPath.endsWith('ui-button.js')), JSON.stringify(locations));
  });

  await check('definition of an event binding', async () => {
    const locations = await vscode.commands.executeCommand('vscode.executeDefinitionProvider', app.uri, at(app, '@user-selected=${this', 3));
    assert.ok(locations.some((l) => (l.uri || l.targetUri).fsPath.endsWith('user-card.js')), JSON.stringify(locations));
  });

  await check('references of a key', async () => {
    const locations = await vscode.commands.executeCommand('vscode.executeReferenceProvider', app.uri, at(app, "'ui-button'", 3));
    const files = locations.map((l) => path.basename(l.uri.fsPath));
    assert.ok(files.includes('renderers.js') && files.includes('my-app.js'), files.join(','));
  });

  await check('quick fix adds the entry and import', async () => {
    const position = at(app, '<ui-avatar initials', 3);
    const actions = await vscode.commands.executeCommand('vscode.executeCodeActionProvider', app.uri, new vscode.Range(position, position));
    const fix = actions.find((a) => a.title === "Add 'ui-avatar' to scopedElements");
    assert.ok(fix, actions.map((a) => a.title).join(' | '));
    const edits = fix.edit.entries().flatMap(([, list]) => list.map((e) => e.newText));
    assert.ok(edits.some((t) => t.includes("'ui-avatar': UiAvatar")) && edits.some((t) => t.includes("import { UiAvatar } from './components/ui-avatar.js';")), JSON.stringify(edits));
  });

  await check('completion of tags', async () => {
    const notifications = await open('src/features/notifications.js');
    const list = await vscode.commands.executeCommand('vscode.executeCompletionItemProvider', notifications.uri, at(notifications, '<ui-badge>2', 1), '<');
    const labels = list.items.map((i) => (typeof i.label === 'string' ? i.label : i.label.label));
    assert.ok(labels.includes('ui-badge') && labels.includes('ui-icon'), labels.slice(0, 20).join(','));
  });

  await check('rename of a key renames the tags', async () => {
    const notifications = await open('src/features/notifications.js');
    const edit = await vscode.commands.executeCommand('vscode.executeDocumentRenameProvider', notifications.uri, at(notifications, "'ui-badge': UiBadge", 3), 'ui-counter');
    const count = edit.entries().reduce((n, [, list]) => n + list.length, 0);
    assert.strictEqual(count, 3, JSON.stringify(edit.entries()));
  });

  await check('rename to an invalid name changes nothing', async () => {
    // From a tag and from a key: TypeScript's rename must not take over and rename the key alone.
    const notifications = await open('src/features/notifications.js');
    for (const search of ['<ui-badge>2', "'ui-badge': UiBadge"]) {
      const edit = await vscode.commands.executeCommand('vscode.executeDocumentRenameProvider', notifications.uri, at(notifications, search, 3), 'Bad');
      assert.equal(edit ? edit.size : 0, 0, `edits from ${search}`);
    }
  });

  await check('hover', async () => {
    const notifications = await open('src/features/notifications.js');
    const hovers = await vscode.commands.executeCommand('vscode.executeHoverProvider', notifications.uri, at(notifications, '<ui-badge>2', 3));
    const text = hovers.flatMap((h) => h.contents.map((c) => c.value || c)).join('\n');
    assert.ok(text.includes('UiBadge'), text);
  });

  await check('code lenses', async () => {
    const lenses = await vscode.commands.executeCommand('vscode.executeCodeLensProvider', app.uri);
    const titles = lenses.map((l) => l.command && l.command.title).filter(Boolean);
    assert.ok(titles.includes('Used in 2 templates'), titles.join(' | '));
  });

  await check('definition and hover of a property binding', async () => {
    const panel = await open('src/features/base-panel.js');
    const position = at(panel, 'name="panel"', 1);
    const locations = await vscode.commands.executeCommand('vscode.executeDefinitionProvider', panel.uri, position);
    assert.ok(locations.some((l) => (l.uri || l.targetUri).fsPath.endsWith('ui-icon.js')), JSON.stringify(locations));
    const hovers = await vscode.commands.executeCommand('vscode.executeHoverProvider', panel.uri, position);
    const text = hovers.flatMap((h) => h.contents.map((c) => c.value || c)).join('\n');
    assert.ok(text.includes('UiIcon.name: String'), text);
  });

  await check('rename of a property renames its bindings', async () => {
    const icon = await open('src/components/ui-icon.js');
    const edit = await vscode.commands.executeCommand('vscode.executeDocumentRenameProvider', icon.uri, at(icon, 'name: {', 1), 'glyph');
    const files = edit.entries().filter(([, list]) => list.some((e) => e.newText === 'glyph')).map(([uri]) => path.basename(uri.fsPath));
    assert.ok(files.includes('ui-icon.js') && files.includes('base-panel.js'), files.join(','));
  });

  await check('components view', async () => {
    await vscode.commands.executeCommand('litScopedElements.refreshComponents');
    await vscode.commands.executeCommand('litScopedElements.components.focus');
  });

  console.log(results.join('\n'));
  if (results.some((r) => r.startsWith('FAIL'))) throw new Error('smoke test failed');
};
