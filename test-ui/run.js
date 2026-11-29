// UI tests: drives a real VS Code window (WebDriver, vscode-extension-tester) opened on a temporary copy of
// ../../sample-project, with this extension loaded from dist/ (run `npm run build` first; `npm run test:ui` does).
// VS Code and ChromeDriver are downloaded once into <system temp dir>/lit-extest, or $TEST_RESOURCES (a short path:
// VS Code's IPC socket path under it must stay below 104 bytes).
// Set LIT_UI_VISIBLE=1 to show the window (it is hidden by default).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ExTester, ReleaseQuality } = require('vscode-extension-tester');

const root = path.resolve(__dirname, '..');
const sample = path.resolve(root, '../sample-project');
const storage = process.env.TEST_RESOURCES || path.join(os.tmpdir(), 'lit-extest');
const version = process.env.CODE_VERSION || 'max';

/** Copies sample-project to the system temp dir (outside any git repo); node_modules is symlinked, not copied. */
function copySample() {
  const project = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lit-ui-')), 'sample-project');
  fs.cpSync(sample, project, { recursive: true, filter: (src) => path.relative(sample, src) !== 'node_modules' });
  if (fs.existsSync(path.join(sample, 'node_modules'))) fs.symlinkSync(path.join(sample, 'node_modules'), path.join(project, 'node_modules'), 'dir');
  return project;
}

async function main() {
  if (!fs.existsSync(sample)) {
    console.log(`skipped: ${sample} not found`);
    return 0;
  }
  if (!fs.existsSync(path.join(root, 'dist/extension.js'))) throw new Error('dist/extension.js missing: run `npm run build`');
  const project = copySample();
  process.env.LIT_UI_PROJECT = project;
  process.env.EXTENSION_DEV_PATH = root; // load the extension from source instead of installing a .vsix
  try {
    const tester = new ExTester(storage, ReleaseQuality.Stable, path.join(storage, 'extensions'));
    await tester.downloadCode(version);
    await tester.downloadChromeDriver(version);
    return await tester.runTests([path.join(__dirname, '*.test.js')], {
      vscodeVersion: version,
      settings: path.join(__dirname, 'settings.json'),
      config: path.join(__dirname, '.mocharc.js'),
      resources: [project],
      hiddenWindow: !process.env.LIT_UI_VISIBLE,
    });
  } finally {
    fs.rmSync(path.dirname(project), { recursive: true, force: true });
  }
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
