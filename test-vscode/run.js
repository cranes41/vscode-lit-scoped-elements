// Runs test-vscode/suite.js inside a real VS Code opened on ../sample-project (downloaded on first run).
const path = require('path');
const { runTests } = require('@vscode/test-electron');

runTests({
  extensionDevelopmentPath: path.resolve(__dirname, '..'),
  extensionTestsPath: path.resolve(__dirname, 'suite.js'),
  launchArgs: [path.resolve(__dirname, '../../sample-project'), '--disable-extensions'],
}).catch((error) => {
  console.error(error);
  process.exit(1);
});
