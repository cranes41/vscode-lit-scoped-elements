import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { globExcluder } from '../src/core/glob';

describe('files.exclude globs', () => {
  const excluded = globExcluder(['**/node_modules/**', '**/dist', '**/.git', 'build/**', '**/*.{gen,tmp}.js', 'out/[ab]?.js']);

  it('excludes the matching files and everything in matching folders', () => {
    for (const p of [
      'node_modules/lit/index.js',
      'packages/a/node_modules/x.js',
      'dist/el.js',
      'packages/a/dist/deep/el.js',
      '.git/hooks/x.js',
      'build/el.js',
      'src/el.gen.js',
      'src/x/el.tmp.js',
      'out/a1.js',
    ]) {
      assert.ok(excluded(p), p);
    }
  });

  it('keeps the others', () => {
    for (const p of ['src/el.js', 'src/distance.js', 'distribution/el.js', 'src/build/el.js', 'src/el.gen.ts', 'out/c1.js', 'out/a12.js']) {
      assert.ok(!excluded(p), p);
    }
  });

  it('ignores broken globs', () => {
    assert.ok(!globExcluder(['{a,b'])('a'));
  });
});
