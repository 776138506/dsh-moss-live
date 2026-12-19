import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = path => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'));

test('package version, lockfile and changelog identify the same release', () => {
  const manifest = read('package.json');
  const lock = read('package-lock.json');
  const changelog = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8');
  assert.match(manifest.version, /^0\.\d+\.\d+$/);
  assert.equal(lock.version, manifest.version);
  assert.equal(lock.packages[''].version, manifest.version);
  assert.ok(changelog.includes(`## [${manifest.version}]`));
  assert.ok(manifest.files.includes('CHANGELOG.md'));
});
