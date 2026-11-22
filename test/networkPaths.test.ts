import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import * as ts from 'typescript';
import { compilerOptionsFor, folderEnvironment, isNetworkPath, LitService, localSys } from '../src/core/service';
import { LIT_PRELUDE, ROOT } from './helpers';

/** Records the paths `ts.sys` is asked about while [run] runs. */
function sysCalls(run: () => void): string[] {
  const sys = ts.sys as unknown as Record<string, unknown>;
  const names = ['fileExists', 'readFile', 'directoryExists', 'getDirectories', 'readDirectory', 'realpath'];
  const originals = names.map((n) => sys[n]);
  const calls: string[] = [];
  names.forEach((name, i) => {
    const original = originals[i] as ((...args: unknown[]) => unknown) | undefined;
    if (original) sys[name] = (...args: unknown[]) => (calls.push(String(args[0])), original(...args));
  });
  try {
    run();
  } finally {
    names.forEach((name, i) => (sys[name] = originals[i]));
  }
  return calls;
}

describe('network paths', () => {
  it('recognizes UNC paths and file URLs naming a host', () => {
    for (const p of ['//server/share/x.js', '\\\\server\\share\\x.js', 'file://server/share', 'file:////server/share']) assert.ok(isNetworkPath(p), p);
    for (const p of ['/local/x.js', 'C:\\x.js', 'file:///local/x.js', 'x.js']) assert.ok(!isNetworkPath(p), p);
  });

  it('are refused by the host', () => {
    const calls = sysCalls(() => {
      assert.equal(localSys.readFile('//server/share/x.js'), undefined);
      assert.equal(localSys.fileExists('\\\\server\\share\\x.js'), false);
      assert.equal(localSys.directoryExists('//server/share'), false);
      assert.deepEqual(localSys.getDirectories('//server/share'), []);
      assert.deepEqual(localSys.readDirectory('//server/share', ['.js']), []);
      assert.equal(localSys.realpath('//server/share/x.js'), '//server/share/x.js');
    });
    assert.deepEqual(calls, []);
  });

  it('are not read for an import', () => {
    const fileName = path.join(ROOT, 'el.js');
    const text = `${LIT_PRELUDE}
import { A } from '//server/share/a.js';
import { B } from '\\\\\\\\server\\\\share\\\\b.js';
export class El extends ScopedElementsMixin(LitElement) {
  static scopedElements = { 'x-a': A, 'x-b': B };
  render() { return html\`<x-a></x-a><x-b></x-b>\`; }
}`;
    // The paths the project files are asked about.
    const reads: string[] = [];
    const service = new LitService({
      files: {
        fileNames: () => [fileName],
        version: () => '1',
        read: (f) => (reads.push(f), f === fileName ? text : undefined),
        // Claims every folder, so that nothing stops the lookup before the files are asked.
        directoryExists: (d) => (reads.push(d), true),
      },
      compilerOptions: compilerOptionsFor(undefined, false),
      currentDirectory: ROOT,
      environment: folderEnvironment([ROOT]),
    });
    const calls = sysCalls(() => {
      const features = service.features()!;
      features.definitions(fileName, text.indexOf('<x-a>') + 2);
      features.diagnostics(fileName);
    });
    assert.ok(reads.includes(fileName));
    assert.deepEqual([...reads, ...calls].filter(isNetworkPath), []);
  });

  it('are not read for a tsconfig extends', () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'lit-network-'));
    try {
      fs.writeFileSync(path.join(folder, 'tsconfig.json'), JSON.stringify({ extends: '//server/share/base.json', compilerOptions: { baseUrl: '.' } }));
      let options: ts.CompilerOptions = {};
      const calls = sysCalls(() => (options = compilerOptionsFor(folder, false)));
      assert.deepEqual(calls.filter(isNetworkPath), []);
      assert.equal(options.baseUrl, folder);
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });
});
