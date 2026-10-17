import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { connectProject } from '../src/project.ts';

function project(git: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), 'ov-project-'));
  if (git) mkdirSync(join(dir, '.git'));
  return dir;
}

test('writes a normalized instance.json and adds the cache to .gitignore once', () => {
  const dir = project(true);
  writeFileSync(join(dir, '.gitignore'), 'node_modules/');
  const r = connectProject(dir, 'https://Demo.OneVizion.test/x/');
  assert.equal(r.url, 'https://demo.onevizion.test');
  assert.equal(r.gitignore, 'added');
  assert.deepEqual(JSON.parse(readFileSync(join(dir, '.onevizion', 'instance.json'), 'utf8')), { url: 'https://demo.onevizion.test' });
  assert.equal(readFileSync(join(dir, '.gitignore'), 'utf8'), 'node_modules/\n# OneVizion artifact cache (onevizion Claude plugin)\n.onevizion/cache/\n');

  assert.equal(connectProject(dir, 'https://demo.onevizion.test').gitignore, 'present');
});

test('outside a git repo it still self-ignores the cache', () => {
  const dir = project(false);
  const r = connectProject(dir, 'https://demo.onevizion.test');
  assert.equal(r.gitignore, 'no-git-repo');
  assert.match(readFileSync(join(dir, '.onevizion', 'cache', '.gitignore'), 'utf8'), /^\*$/m);
});

test('protected flag is kept for the same host and dropped when the host changes', () => {
  const dir = project(false);
  connectProject(dir, 'https://prod.onevizion.test', true);
  assert.equal(connectProject(dir, 'https://prod.onevizion.test').protected, true);
  const moved = connectProject(dir, 'https://dev.onevizion.test');
  assert.equal(moved.protected, false);
  assert.equal(moved.previous_url, 'https://prod.onevizion.test');
});

test('a pasted token is rejected without being echoed', () => {
  assert.throws(
    () => connectProject(project(false), 'pubKey123:secretKey456'),
    (e: Error) => !e.message.includes('pubKey123') && /https:\/\//.test(e.message),
  );
});
