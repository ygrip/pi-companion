#!/usr/bin/env node
// Typecheck and run the extension suite against exact published Pi releases, in throwaway copies.
// Usage: npm run test:pi-matrix [-- 1.4.0 1.11.0]
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const supported = ['1.4.0', '1.8.0', '1.11.0'];
const versions = process.argv.slice(2).length ? process.argv.slice(2) : supported;
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
/** Tracked and new files only: ignored build output and captures can be gigabytes. */
function repositoryFiles() {
  const listing = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8' });
  return listing.split('\0').filter(file => file && existsSync(join(root, file)));
}

function copyRepository(destination) {
  for (const file of repositoryFiles()) {
    const target = join(destination, file);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(join(root, file), target);
  }
}

function pinPi(directory, version) {
  const file = join(directory, 'package.json');
  const manifest = JSON.parse(readFileSync(file, 'utf8'));
  manifest.devDependencies['@earendil-works/pi-coding-agent'] = version;
  writeFileSync(file, JSON.stringify(manifest, null, 2));
  rmSync(join(directory, 'package-lock.json'));
}

function run(directory, command, args) {
  execFileSync(command, args, { cwd: directory, stdio: 'inherit', shell: command.endsWith('.cmd') });
}

function installedVersion(directory) {
  const file = join(directory, 'node_modules/@earendil-works/pi-coding-agent/package.json');
  return JSON.parse(readFileSync(file, 'utf8')).version;
}

const failures = [];
for (const version of versions) {
  const directory = mkdtempSync(join(tmpdir(), `pi-matrix-${version}-`));
  try {
    copyRepository(directory);
    pinPi(directory, version);
    run(directory, npm, ['install', '--no-audit', '--no-fund', '--loglevel=error']);
    const installed = installedVersion(directory);
    if (installed !== version) throw new Error(`installed Pi ${installed}, expected ${version}`);
    run(directory, 'npx', ['tsc', '--noEmit']);
    run(directory, npm, ['run', 'test:extension']);
    console.log(`\nPi ${version}: passed`);
  } catch (error) {
    failures.push(version);
    console.error(`\nPi ${version}: FAILED (${error.message})`);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
if (failures.length) {
  console.error('Unsupported or broken Pi versions: ' + failures.join(', '));
  process.exit(1);
}
console.log('Verified Pi versions: ' + versions.join(', '));
