import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { readGitChanges } from '../src/git-changes.ts';
import * as policy from '../src/sensitive.ts';

const TOKEN = 'ghp_' + 'a1B2'.repeat(9);
const RAW = ['env-value-123', 'key-material-456', 'tracked-env-789', TOKEN, 'hunter2hunter2'];
let repository: string;
let sibling: string;

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, stdio: 'pipe' });
const write = (name: string, text: string) => writeFileSync(join(repository, name), text);

before(() => {
  repository = mkdtempSync(join(tmpdir(), 'pi-sensitive-'));
  sibling = repository + '-sibling';
  git(repository, 'init', '-q', '-b', 'main');
  write('.env.production', 'A=old\n');
  write('config.ts', 'export const port = 1;\n');
  write('notes.txt', 'one\n');
  git(repository, 'add', '-f', '.');
  git(repository, 'commit', '-qm', 'base');
  git(repository, 'worktree', 'add', '-q', sibling);
  writeFileSync(join(sibling, '.env'), 'KEY=env-value-123\n');
  write('.env.production', 'A=tracked-env-789\n');
  write('config.ts', `export const token = '${TOKEN}';\n`);
  write('notes.txt', 'one\ntwo\n');
  write('.env', 'KEY=env-value-123\n');
  write('server.pem', 'key-material-456\n');
  write('password-reset.ts', 'export const reset = 1;\n');
  write('fixture.ts', "const password = 'hunter2hunter2';\n");
  write('blob.bin', '\u0000\u0001');
  write('large.txt', 'x'.repeat(300 * 1024));
  symlinkSync('.env', join(repository, 'link'));
});
after(() => {
  rmSync(repository, { recursive: true, force: true });
  rmSync(sibling, { recursive: true, force: true });
});

test('credential files and secret-looking changes are listed but their content is not sent', async () => {
  const changes = await readGitChanges(repository, false);
  for (const raw of RAW) assert.equal(changes.diff.includes(raw), false, raw.slice(0, 6));
  assert.match(changes.diff, /\+two/);
  const omitted = Object.fromEntries(changes.files.map(file => [file.path, file.omitted]));
  assert.deepEqual(omitted, {
    '.env.production': 'blocked', 'config.ts': 'confirm', 'notes.txt': undefined, '.env': 'blocked',
    'server.pem': 'blocked', 'password-reset.ts': 'confirm', 'fixture.ts': 'confirm', 'blob.bin': undefined,
    'large.txt': undefined, link: undefined
  });
});

test('a sibling worktree follows the same policy', async () => {
  const changes = await readGitChanges(repository, false, sibling);
  assert.equal(changes.diff.includes('env-value-123'), false);
  assert.deepEqual(changes.files, [{ path: '.env', untracked: true, omitted: 'blocked' }]);
});

test('asking for one file reveals only a heuristic match, never a credential file', async () => {
  const revealed = await readGitChanges(repository, false, undefined, undefined, { reveal: 'config.ts' });
  assert.ok(revealed.diff.includes(TOKEN));
  assert.equal(revealed.diff.includes('hunter2hunter2'), false);
  const blocked = await readGitChanges(repository, false, undefined, undefined, { reveal: '.env' });
  assert.equal(blocked.diff.includes('env-value-123'), false);
});

test('the preview lists match the file bridge lists', () => {
  const rust = readFileSync(new URL('../server/src/bridge.rs', import.meta.url), 'utf8');
  for (const name of ['SENSITIVE_FOLDERS', 'SENSITIVE_NAME_PREFIXES', 'SENSITIVE_EXTENSIONS', 'SENSITIVE_NAME_FRAGMENTS'] as const) {
    const source = rust.slice(rust.indexOf(`const ${name}`));
    const values = [...source.slice(source.indexOf('= [') + 3, source.indexOf('];')).matchAll(/"([^"]*)"/g)].map(match => match[1]);
    assert.deepEqual(policy[name], values, name);
  }
});
