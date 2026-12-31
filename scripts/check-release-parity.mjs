#!/usr/bin/env node
/**
 * Release parity checks for Pennant Social.
 *
 * Compares local version files, the latest stable GitHub Release, git drift
 * from that tag, live /download redirects, SHA256SUMS.txt, and landing HTML.
 * Network checks run by default. Pass --skip-network to skip remote calls.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKIP_NETWORK = process.argv.includes('--skip-network');
const GITHUB_LATEST_URL = 'https://api.github.com/repos/Layline-Digital/pennant-social/releases/latest';
const LANDING_ORIGIN = 'https://pennant.laylinedigital.com';
const MAX_DRIFT_COMMITS = 30;
const MAX_DRIFT_DAYS = 7;
const USER_AGENT = 'pennant-social-release-parity';

const VERSION_FILES = [
  { relative: 'package.json', kind: 'json' },
  { relative: 'apps/hoist-desktop/src-tauri/tauri.conf.json', kind: 'json' },
  { relative: 'apps/hoist-desktop/src-tauri/Cargo.toml', kind: 'cargo' },
  { relative: 'apps/hoist-web/package.json', kind: 'json' },
  { relative: 'packages/core/package.json', kind: 'json' },
  { relative: 'apps/hoist-cli/package.json', kind: 'json' },
  { relative: 'workers/pennant-mcp/package.json', kind: 'json' },
  { relative: 'registry/com.laylinedigital.pennant-mcp/server.json', kind: 'json' },
  { relative: 'sites/pennant-landing/_redirects', kind: 'text' },
  { relative: 'sites/pennant-landing/dist/_redirects', kind: 'text' },
  { relative: 'docs/Quickstart.md', kind: 'text' },
  { relative: '.github/workflows/desktop-release.yml', kind: 'text' },
  { relative: '.github/workflows/verify-binaries.yml', kind: 'text' },
];

const DOWNLOAD_SLUGS = [
  { slug: 'windows-exe', file: (version) => `Pennant.Social_${version}_x64-setup.exe` },
  { slug: 'windows-msi', file: (version) => `Pennant.Social_${version}_x64_en-US.msi` },
  { slug: 'mac', file: (version) => `Pennant.Social_${version}_universal.dmg` },
  { slug: 'linux-appimage', file: (version) => `Pennant.Social_${version}_amd64.AppImage` },
  { slug: 'linux-deb', file: (version) => `Pennant.Social_${version}_amd64.deb` },
  { slug: 'linux-rpm', file: (version) => `Pennant.Social-${version}-1.x86_64.rpm` },
  { slug: 'cli', file: (version) => `pennant-cli-v${version}-portable.zip` },
  { slug: 'npm', file: (version) => `pennant-social-${version}.tgz` },
];

const HTML_LEAKS = ['social.pennant.laylinedigital.com', 'Alan Woodyard'];

const results = [];

function repoPath(relative) {
  return path.join(ROOT, ...relative.split('/'));
}

function record(name, ok, detail) {
  results.push({ name, ok, detail });
  const mark = ok ? 'PASS' : 'FAIL';
  console.log(`${mark}  ${name}  ${detail}`);
}

function readText(relative) {
  return fs.readFileSync(repoPath(relative), 'utf8');
}

function readJsonVersion(relative) {
  const parsed = JSON.parse(readText(relative));
  return typeof parsed.version === 'string' ? parsed.version : '';
}

function readCargoPackageVersion(text) {
  let inPackage = false;
  for (const line of text.split(/\r?\n/)) {
    const section = line.match(/^\s*\[([^\]]+)\]\s*$/);
    if (section) {
      inPackage = section[1] === 'package';
      continue;
    }
    if (inPackage) {
      const match = line.match(/^\s*version\s*=\s*"([^"]+)"\s*$/);
      if (match) return match[1];
    }
  }
  return '';
}

function collectSemverTokens(text) {
  const tokens = new Set();
  const pattern = /(?<![\w.])v?(\d+\.\d+\.\d+)(?![\w.])/g;
  for (const match of text.matchAll(pattern)) {
    tokens.add(match[1]);
  }
  return tokens;
}

function git(args) {
  return execFileSync('git', args, {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function githubHeaders() {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': USER_AGENT,
    'X-GitHub-Api-Version': '2022-11-28',
  };
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

async function fetchJson(url) {
  const response = await fetch(url, { headers: githubHeaders() });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} from ${url}`);
  }
  return response.json();
}

async function fetchText(url) {
  const response = await fetch(url, {
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'text/plain, application/octet-stream, */*',
    },
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} from ${url}`);
  }
  return response.text();
}

function expectedLocalVersion() {
  return readJsonVersion('package.json');
}

function checkLocalVersions() {
  console.log('Check: local version files');
  const expected = expectedLocalVersion();
  if (!/^\d+\.\d+\.\d+$/.test(expected)) {
    record('local-versions', false, `package.json version is not strict semver: ${expected || '(missing)'}`);
    return expected;
  }

  let agreed = true;
  for (const file of VERSION_FILES) {
    const full = repoPath(file.relative);
    if (!fs.existsSync(full)) {
      agreed = false;
      record(file.relative, false, 'file missing');
      continue;
    }
    try {
      if (file.kind === 'json') {
        const found = readJsonVersion(file.relative);
        if (found === expected) {
          record(file.relative, true, `version ${found}`);
        } else {
          agreed = false;
          record(file.relative, false, `version ${found || '(missing)'} != ${expected}`);
        }
        continue;
      }
      if (file.kind === 'cargo') {
        const found = readCargoPackageVersion(readText(file.relative));
        if (found === expected) {
          record(file.relative, true, `version ${found}`);
        } else {
          agreed = false;
          record(file.relative, false, `version ${found || '(missing)'} != ${expected}`);
        }
        continue;
      }
      const tokens = collectSemverTokens(readText(file.relative));
      const others = [...tokens].filter((token) => token !== expected);
      if (!tokens.has(expected)) {
        agreed = false;
        record(file.relative, false, `missing version ${expected}`);
      } else if (others.length > 0) {
        agreed = false;
        record(file.relative, false, `other versions: ${others.join(', ')}`);
      } else {
        record(file.relative, true, `version ${expected}`);
      }
    } catch (error) {
      agreed = false;
      record(file.relative, false, error instanceof Error ? error.message : String(error));
    }
  }

  record('local-versions', agreed, agreed ? `all 13 files report ${expected}` : 'one or more files disagree');
  return expected;
}

function walkHtmlFiles(dir, found) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkHtmlFiles(full, found);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.html')) {
      found.push(full);
    }
  }
}

function checkLandingHtml() {
  console.log('Check: landing HTML leak scan');
  const landingRoot = repoPath('sites/pennant-landing');
  const files = [];
  walkHtmlFiles(landingRoot, files);
  if (files.length === 0) {
    record('landing-html', false, 'no .html files found under sites/pennant-landing');
    return;
  }

  let clean = true;
  for (const full of files) {
    const relative = path.relative(ROOT, full).split(path.sep).join('/');
    const text = fs.readFileSync(full, 'utf8');
    const hits = HTML_LEAKS.filter((needle) => text.includes(needle));
    if (hits.length > 0) {
      clean = false;
      record(relative, false, `contains ${hits.join(', ')}`);
    } else {
      record(relative, true, 'no blocked strings');
    }
  }
  record('landing-html', clean, clean ? `${files.length} HTML files clean` : 'blocked strings found');
}

function stripTagPrefix(tag) {
  return String(tag || '').replace(/^v/, '');
}

function parseSha256Sums(text) {
  if (text.charCodeAt(0) === 0xfeff) {
    throw new Error('SHA256SUMS.txt starts with a UTF-8 BOM');
  }
  const entries = new Map();
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === '') continue;
    const match = line.match(/^([0-9a-fA-F]{64})  (.+)$/);
    if (!match) {
      throw new Error(`SHA256SUMS.txt line ${index + 1} is not "digest  filename"`);
    }
    entries.set(match[2], match[1].toLowerCase());
  }
  if (entries.size === 0) {
    throw new Error('SHA256SUMS.txt has no digest lines');
  }
  return entries;
}

function digestHex(digest) {
  const value = String(digest || '');
  if (value.toLowerCase().startsWith('sha256:')) return value.slice(7).toLowerCase();
  return '';
}

function locationPointsAtReleaseAsset(location, tag, filename) {
  if (!location) return false;
  let resolved = location;
  try {
    resolved = new URL(location, LANDING_ORIGIN).href;
  } catch {
    resolved = location;
  }
  const hasFile = resolved.includes(filename);
  const latestPath = resolved.includes('/releases/latest/download/');
  const tagPath = resolved.includes(`/releases/download/${tag}/`);
  return hasFile && (latestPath || tagPath);
}

async function checkLatestRelease(localVersion) {
  console.log('Check: latest stable GitHub Release');
  const release = await fetchJson(GITHUB_LATEST_URL);
  if (release.draft || release.prerelease) {
    record('github-latest', false, `latest release ${release.tag_name} is a draft or prerelease`);
    return release;
  }
  const remoteVersion = stripTagPrefix(release.tag_name);
  if (remoteVersion === localVersion) {
    record('github-latest', true, `tag ${release.tag_name} matches local ${localVersion}`);
  } else {
    record(
      'github-latest',
      false,
      `tag ${release.tag_name} version ${remoteVersion} != local ${localVersion}`,
    );
  }
  return release;
}

function checkGitDrift(release) {
  console.log('Check: git drift from latest stable tag');
  const tag = release.tag_name;
  let tagCommit = '';
  try {
    tagCommit = git(['rev-parse', `${tag}^{commit}`]);
  } catch {
    record('git-drift', false, `local tag ${tag} is missing; fetch tags before this check`);
    return;
  }

  const head = git(['rev-parse', 'HEAD']);
  const commitCount = Number(git(['rev-list', '--count', `${tag}..HEAD`]));
  const tagUnix = Number(git(['log', '-1', '--format=%ct', tagCommit]));
  const ageDays = Math.floor((Date.now() / 1000 - tagUnix) / 86400);
  const detail = `HEAD is ${commitCount} commits ahead of ${tag}; tag age is ${ageDays} days`;
  console.log(detail);

  const tooManyCommits = commitCount > MAX_DRIFT_COMMITS;
  const tooOld = ageDays > MAX_DRIFT_DAYS;
  if (tooManyCommits || tooOld) {
    const reasons = [];
    if (tooManyCommits) reasons.push(`${commitCount} commits > ${MAX_DRIFT_COMMITS}`);
    if (tooOld) reasons.push(`${ageDays} days > ${MAX_DRIFT_DAYS}`);
    record('git-drift', false, `${detail}; ${reasons.join('; ')}`);
  } else {
    record('git-drift', true, `${detail}; HEAD ${head.slice(0, 7)}`);
  }
}

async function checkLiveRedirects(release) {
  console.log('Check: live /download redirects');
  const tag = release.tag_name;
  const version = stripTagPrefix(tag);
  let allOk = true;

  for (const item of DOWNLOAD_SLUGS) {
    const filename = item.file(version);
    const url = `${LANDING_ORIGIN}/download/${item.slug}`;
    try {
      const response = await fetch(url, {
        method: 'GET',
        redirect: 'manual',
        headers: { 'User-Agent': USER_AGENT },
      });
      const location = response.headers.get('location') || '';
      if (response.status !== 302) {
        allOk = false;
        record(`download/${item.slug}`, false, `HTTP ${response.status}, expected 302`);
        continue;
      }
      if (!locationPointsAtReleaseAsset(location, tag, filename)) {
        allOk = false;
        record(
          `download/${item.slug}`,
          false,
          `Location ${location || '(missing)'} does not point at ${tag} asset ${filename}`,
        );
        continue;
      }
      record(`download/${item.slug}`, true, `302 -> ${location}`);
    } catch (error) {
      allOk = false;
      record(`download/${item.slug}`, false, error instanceof Error ? error.message : String(error));
    }
  }

  record('live-redirects', allOk, allOk ? `all ${DOWNLOAD_SLUGS.length} slugs point at ${tag}` : 'one or more redirects failed');
}

async function checkSha256Sums(release) {
  console.log('Check: SHA256SUMS.txt on latest GitHub Release');
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const sumsAsset = assets.find((asset) => asset.name === 'SHA256SUMS.txt');
  if (!sumsAsset || !sumsAsset.browser_download_url) {
    record('sha256sums', false, 'latest release has no SHA256SUMS.txt asset');
    return;
  }

  let parsed;
  try {
    const text = await fetchText(sumsAsset.browser_download_url);
    parsed = parseSha256Sums(text);
    record('sha256sums-parse', true, `${parsed.size} digest lines`);
  } catch (error) {
    record('sha256sums', false, error instanceof Error ? error.message : String(error));
    return;
  }

  const version = stripTagPrefix(release.tag_name);
  let allOk = true;
  for (const item of DOWNLOAD_SLUGS) {
    const filename = item.file(version);
    if (!parsed.has(filename)) {
      allOk = false;
      record(`sha256sums/${filename}`, false, 'filename missing from SHA256SUMS.txt');
      continue;
    }
    const listed = parsed.get(filename);
    const asset = assets.find((entry) => entry.name === filename);
    const remoteDigest = digestHex(asset && asset.digest);
    if (remoteDigest && remoteDigest !== listed) {
      allOk = false;
      record(
        `sha256sums/${filename}`,
        false,
        `listed ${listed} != GitHub digest ${remoteDigest}`,
      );
      continue;
    }
    const digestNote = remoteDigest ? `matches GitHub digest ${remoteDigest}` : 'listed, no GitHub digest field';
    record(`sha256sums/${filename}`, true, digestNote);
  }

  record('sha256sums', allOk, allOk ? 'redirected assets are listed and digests match' : 'checksum listing failed');
}

async function main() {
  console.log('Pennant Social release parity');
  console.log(SKIP_NETWORK ? 'Network checks: skipped' : 'Network checks: on');

  const localVersion = checkLocalVersions();
  checkLandingHtml();

  if (SKIP_NETWORK) {
    record('github-latest', true, 'skipped by --skip-network');
    record('live-redirects', true, 'skipped by --skip-network');
    record('sha256sums', true, 'skipped by --skip-network');
    let driftTag = `v${localVersion}`;
    try {
      git(['rev-parse', '--verify', `refs/tags/${driftTag}`]);
    } catch {
      driftTag = git(['describe', '--tags', '--abbrev=0']);
    }
    checkGitDrift({ tag_name: driftTag });
  } else {
    try {
      const release = await checkLatestRelease(localVersion);
      checkGitDrift(release);
      await checkLiveRedirects(release);
      await checkSha256Sums(release);
    } catch (error) {
      record('network', false, error instanceof Error ? error.message : String(error));
    }
  }

  const failed = results.filter((item) => !item.ok);
  console.log('');
  if (failed.length > 0) {
    console.log(`Result: FAIL (${failed.length} failed)`);
    process.exit(1);
  }
  console.log('Result: PASS');
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
