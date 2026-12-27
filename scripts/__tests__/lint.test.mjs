// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 OpenMasjid-Solutions
/**
 * Tests for scripts/lint.mjs, run as a child process on a temp folder, and for the
 * parts of the workflows that decide when it runs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const LINT = fileURLToPath(new URL('../lint.mjs', import.meta.url));
const workflow = (name) => parse(readFileSync(new URL(`../../.github/workflows/${name}`, import.meta.url), 'utf8'));

function lint(body, channel = 'main', apps = '[]') {
  const dir = mkdtempSync(join(tmpdir(), 'omos-lint-'));
  try {
    writeFileSync(join(dir, 'registry.yaml'), `# SPDX-License-Identifier: AGPL-3.0-only\napps: ${apps}\n`);
    const compose = `services:\n  app:\n    image: ghcr.io/o/r:1.0.0@sha256:${'a'.repeat(64)}\n${body}`;
    writeFileSync(join(dir, 'catalog.json'), JSON.stringify({ apps: [{ id: 'app', name: 'App', version: '1.0.0', compose }] }));
    const r = spawnSync(process.execPath, [LINT, '--channel', channel], { cwd: dir, encoding: 'utf8', timeout: 30_000 });
    return { status: r.status, out: r.stdout + r.stderr };
  } finally {
    rmSync(dir, { recursive: true });
  }
}

test('lint accepts a safe committed catalog', () => {
  const r = lint('    ports: ["8080:80"]\n');
  assert.equal(r.status, 0, r.out);
});
for (const channel of ['main', 'dev']) {
  test(`lint refuses an unsafe compose committed to catalog.json (${channel})`, () => {
    const r = lint('    privileged: true\n', channel);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /catalog\.json\[app\]: compose: .*privileged/);
  });
}
test('lint refuses a system host port committed to catalog.json', () => {
  const r = lint('    ports: ["22:22"]\n');
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /host port 22/);
});

// --- dev-only entries (dev_ref and no stable pin) ------------------------------
for (const channel of ['main', 'dev']) {
  test(`lint accepts a dev-only registry entry (${channel})`, () => {
    const r = lint('', channel, '[{id: new, repo: o/new, dev_ref: dev}]');
    assert.equal(r.status, 0, r.out);
  });
  for (const [name, fields, needle] of [
    ['no ref, commit or dev_ref', '', /needs a "ref"/],
    ['an empty dev_ref', ', dev_ref: ""', /needs a "ref"/],
    ['an unsafe dev_ref', ', dev_ref: dev/../../other', /"dev_ref" must not contain/],
    ['a branch in ref beside a dev_ref', ', ref: dev, dev_ref: dev', /"ref" must be a release tag/],
  ]) {
    test(`lint refuses an entry with ${name} (${channel})`, () => {
      const r = lint('', channel, `[{id: new, repo: o/new${fields}}]`);
      assert.equal(r.status, 1, r.out);
      assert.match(r.out, needle);
    });
  }
}

test('CI: a change to catalog.json triggers a rebuild', () =>
  assert.ok(workflow('build-catalog.yml').on.push.paths.includes('catalog.json')));
test('CI: tests, then build, then lint on the built file, then push', () => {
  const steps = workflow('build-catalog.yml').jobs.build.steps.map((s) => s.run ?? '');
  const at = ['npm test', 'npm run build', 'npm run lint', 'git push'].map((c) => steps.findIndex((s) => s.includes(c)));
  assert.ok(!at.includes(-1), `missing step: ${at}`);
  assert.deepEqual(at, [...at].sort((a, b) => a - b));
});
test('CI: both workflows run Node 22', () => {
  for (const [file, job] of [['build-catalog.yml', 'build'], ['checks.yml', 'checks']]) {
    const setup = workflow(file).jobs[job].steps.find((s) => s.uses?.startsWith('actions/setup-node@'));
    assert.equal(setup.with['node-version'], '22', file);
  }
});
