#!/usr/bin/env node
/**
 * Automated release script for dsh-ava-bridge.
 *
 * Usage:
 *   node scripts/release.mjs              # bump patch, test, pack, tag, push, release
 *   node scripts/release.mjs 0.2.0        # release a specific version
 *   node scripts/release.mjs --dry-run    # print the plan without executing
 *
 * Pipeline:
 *   1. resolve next version (from arg, or bump patch of package.json)
 *   2. run tests (test/smoke.mjs, test/load.mjs)
 *   3. npm pack -> <name>-<version>.tgz
 *   4. commit package.json bump + tgz artifact
 *   5. tag v<version> and push branch + tag
 *   6. gh release create v<version> <tgz> --repo <origin>
 *
 * Requires: git (SSH remote), gh CLI authenticated, npm.
 */

import { execSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const pkgPath = join(root, '..', 'package.json');
const isDryRun = process.argv.includes('--dry-run');
const explicitVersion = process.argv.slice(2).find((a) => a !== '--dry-run');

function run(cmd, opts = {}) {
  const label = cmd;
  if (isDryRun) {
    console.log(`[dry-run] would run: ${label}`);
    return '';
  }
  console.log(`> ${label}`);
  return execSync(cmd, { stdio: 'inherit', ...opts });
}

function runCapture(cmd) {
  return execSync(cmd, { encoding: 'utf8' }).toString().trim();
}

function fail(msg) {
  console.error(`\nrelease aborted: ${msg}`);
  process.exit(1);
}

function readPkg() {
  return JSON.parse(readFileSync(pkgPath, 'utf8'));
}

function writePkg(pkg) {
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
}

function bumpPatch(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/.exec(version);
  if (!m) fail(`cannot auto-bump version "${version}"; pass an explicit version`);
  const [, maj, min, patch] = m;
  return `${maj}.${min}.${Number(patch) + 1}`;
}

function git(cmd, opts = {}) {
  return run(`git ${cmd}`, opts);
}

function remoteRepo() {
  const url = runCapture('git config --get remote.origin.url');
  const m = /(?:github\.com[:/])([^/]+\/[^/.]+?)(?:\.git)?$/.exec(url);
  if (!m) fail(`cannot parse repo from remote "${url}"`);
  return m[1];
}

// ---- 0. sanity checks ----
for (const bin of ['git', 'npm']) {
  try {
    runCapture(`${bin} --version`);
  } catch {
    fail(`required command not found: ${bin}`);
  }
}
if (!isDryRun) {
  try {
    runCapture('gh --version');
  } catch {
    fail('gh CLI not found; install and authenticate it first');
  }
  if (runCapture('git status --porcelain') !== '') {
    fail('working tree is not clean; commit or stash changes first');
  }
}

const pkg = readPkg();
const currentVersion = pkg.version;
const nextVersion = explicitVersion || bumpPatch(currentVersion);
if (!/^\d+\.\d+\.\d+$/.test(nextVersion)) {
  fail(`invalid version "${nextVersion}"; expected semver like 0.2.0`);
}
if (nextVersion === currentVersion) {
  fail(`version ${nextVersion} already exists in package.json`);
}

const tgz = `${pkg.name}-${nextVersion}.tgz`;
const repo = remoteRepo();
const tag = `v${nextVersion}`;

console.log('\n=== release plan ===');
console.log(`  package : ${pkg.name}`);
console.log(`  version : ${currentVersion} -> ${nextVersion}`);
console.log(`  tag     : ${tag}`);
console.log(`  repo    : ${repo}`);
console.log(`  asset   : ${tgz}`);
console.log('=====================\n');

// ---- 1. tests ----
run(`node test/smoke.mjs`);
run(`node test/load.mjs`);

// ---- 2. bump version ----
if (isDryRun) {
  console.log(`[dry-run] would set package.json version -> ${nextVersion}`);
} else {
  pkg.version = nextVersion;
  writePkg(pkg);
}

// ---- 3. pack ----
run(`npm pack`);

// ---- 4. commit ----
git(`add package.json ${tgz}`);
git(`commit -m "release: dsh-ava-bridge v${nextVersion}"`);

// ---- 5. tag + push ----
git(`tag -a ${tag} -m "dsh-ava-bridge v${nextVersion}"`);
git(`push origin HEAD`);
git(`push origin ${tag}`);

// ---- 6. release ----
run(`gh release create ${tag} ${tgz} --repo ${repo} --title "dsh-ava-bridge v${nextVersion}" --notes "DeepSeek Harness plugin: control Chrome via the Ava browser-bridge extension. Includes 12 browser_* tools and the packaged ava-chrome-extension."`);

console.log(`\nreleased v${nextVersion}: https://github.com/${repo}/releases/tag/${tag}`);
