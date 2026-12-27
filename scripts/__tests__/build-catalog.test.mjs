// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 OpenMasjid-Solutions
/**
 * End-to-end tests for scripts/build-catalog.mjs.
 *
 * Importing that script runs the whole build, so these run the real thing in a child
 * process: a temp folder holds registry.yaml, and `fetch` is replaced by a lookup table,
 * so nothing touches the network or this repo's catalog.json.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../build-catalog.mjs', import.meta.url));
const PIN = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const DIGEST = `sha256:${'c'.repeat(64)}`;
const RAW = `https://raw.githubusercontent.com/o/app/${PIN}/`;
const TAG = 'https://api.github.com/repos/o/app/commits/v1.0.0';
const IMAGE = `https://ghcr.io/v2/o/app/manifests/${encodeURIComponent(DIGEST)}`;

const MOCK = `data:text/javascript,${encodeURIComponent(`
  const table = JSON.parse(process.env.MOCK_FETCH);
  globalThis.fetch = async (url) => {
    const [status, body] = table[String(url)] ?? [500, ''];
    return new Response(body, { status });
  };`)}`;

/** Build with a healthy app, plus whatever `over` changes. Returns { status, out, apps }. */
function build({ channel = 'main', over = {}, manifest = '', compose = '', registry = '' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'omos-build-'));
  try {
    writeFileSync(
      join(dir, 'registry.yaml'),
      `apps:\n  - id: app\n    repo: o/app\n    ref: v1.0.0\n    commit: ${PIN}\n${registry}`,
    );
    const table = {
      [TAG]: [200, PIN],
      [`${RAW}manifest.yaml`]: [200, `id: app\nname: App\nversion: 1.0.0\n${manifest}`],
      [`${RAW}docker-compose.yml`]: [200, compose || `services:\n  app:\n    image: ghcr.io/o/app:1.0.0@${DIGEST}\n    ports: ["8080:80"]\n`],
      [IMAGE]: [200, ''],
      'https://raw.githubusercontent.com/OpenMasjid-Solutions/OpenMasjidAPPS/main/catalog.json': [200, '{"apps":[]}'],
      ...over,
    };
    const r = spawnSync(process.execPath, ['--import', MOCK, SCRIPT, '--channel', channel], {
      cwd: dir, encoding: 'utf8', timeout: 30_000, env: { ...process.env, MOCK_FETCH: JSON.stringify(table) },
    });
    const file = join(dir, 'catalog.json');
    return { status: r.status, out: r.stdout + r.stderr, apps: existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).apps : null };
  } finally {
    rmSync(dir, { recursive: true });
  }
}
const fails = (r, needle) => {
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, needle);
  assert.equal(r.apps, null, 'a failed build must not write catalog.json');
};

test('a healthy app builds with no warnings', () => {
  const r = build();
  assert.equal(r.status, 0, r.out);
  assert.equal(r.apps[0].version, '1.0.0');
  assert.doesNotMatch(r.out, /⚠/);
});

// --- commit must match ref ---------------------------------------------------
test('a commit that is not the one the tag points at fails the build', () =>
  fails(build({ over: { [TAG]: [200, OTHER] } }), /they must be the same release/));
test('a tag that does not exist fails the build', () =>
  fails(build({ over: { [TAG]: [422, ''] } }), /"ref" v1\.0\.0 does not exist in o\/app/));
test('the check also runs on the dev channel', () =>
  fails(build({ channel: 'dev', over: { [TAG]: [200, OTHER] } }), /they must be the same release/));
test('GitHub being rate-limited warns instead of blocking the rebuild', () => {
  const r = build({ over: { [TAG]: [403, ''] } });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /⚠ app: could not check that "commit"/);
});

// --- stable images must exist ------------------------------------------------
test('a stable image that is not in its registry fails the build', () =>
  fails(build({ over: { [IMAGE]: [404, ''] } }), /does not exist in its registry/));
test('a registry that cannot be reached does not fail the build', () =>
  assert.equal(build({ over: { [IMAGE]: [503, ''] } }).status, 0));
test('on dev, a stable fallback with a missing image warns: one app must not take the channel down', () => {
  const r = build({ channel: 'dev', over: { [IMAGE]: [404, ''] } });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /⚠ app: image .* does not exist in its registry/);
});

// --- alert descriptions ------------------------------------------------------
const alert = (n) => `alerts:\n  - id: a\n    label: A\n    description: ${'x'.repeat(n)}\n`;
test('an alert description over 600 characters warns', () => {
  const r = build({ manifest: alert(601) });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /⚠ app: alert "a" has a 601-character description — admins see only the first 600/);
  assert.equal(r.apps[0].alerts[0].description, `${'x'.repeat(599)}…`);
});
test('an alert description of exactly 600 characters is kept whole and does not warn', () => {
  const r = build({ manifest: alert(600) });
  assert.doesNotMatch(r.out, /⚠/);
  assert.equal(r.apps[0].alerts[0].description, 'x'.repeat(600));
});

// --- app-to-app grants --------------------------------------------------------
// `fabric` reaches catalog.json in the manifest's own shape. OpenMasjidOS flattens it into
// `fabricProvides`/`fabricConsumes` in its install record; those are not catalog keys.
for (const [name, fabric] of [
  ['display: timetable and topology, reads appeals', { provides: [{ capability: 'timetable' }, { capability: 'topology' }], consumes: ['donations/appeals'] }],
  ['donations: appeals, reads billing', { provides: [{ capability: 'appeals' }], consumes: ['students/billing'] }],
  ['kiosk: topology beside an existing consumes', { provides: [{ capability: 'topology' }], consumes: ['students/billing'] }],
  ['students: billing only', { provides: [{ capability: 'billing' }] }],
  ['companion: consumes only', { consumes: ['display/timetable', 'donations/appeals'] }],
]) {
  test(`fabric grants reach the catalog unchanged — ${name}`, () => {
    const r = build({ manifest: `fabric: ${JSON.stringify(fabric)}\n` });
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.apps[0].fabric, fabric);
    assert.equal('fabricProvides' in r.apps[0] || 'fabricConsumes' in r.apps[0], false);
  });
}
// Each of these is refused by the platform's parseFabric at install too.
for (const [fabric, needle] of [
  ['{provides: [topology]}', /needs a kebab-case "capability"/],
  ['{provides: [{capability: Topology}]}', /needs a kebab-case "capability"/],
  ['{provides: {capability: topology}}', /fabric\.provides must be a list/],
  ['{provides: [{capability: commands}]}', /"commands" is reserved/],
  ['{consumes: [appeals]}', /must be "<app-id>\/<capability>"/],
  ['{consumes: [{capability: donations/appeals}]}', /must be "<app-id>\/<capability>"/],
]) {
  test(`fabric ${fabric} fails the build`, () => fails(build({ manifest: `fabric: ${fabric}\n` }), needle));
}

// --- the validators are wired in ---------------------------------------------
test('an unsafe compose fails the build', () =>
  fails(build({ compose: `services:\n  app:\n    image: ghcr.io/o/app:1.0.0@${DIGEST}\n    use_api_socket: true\n` }), /use_api_socket/));
test('a system host port fails the build', () =>
  fails(build({ compose: `services:\n  app:\n    image: ghcr.io/o/app:1.0.0@${DIGEST}\n    ports: ["22:22"]\n` }), /host port 22/));

// --- dev-only entries (dev_ref and no stable pin) ------------------------------
// Built beside the healthy app, so each test also proves the other app is unaffected.
const NEW_RAW = `https://raw.githubusercontent.com/o/new/${OTHER}/`;
const NEW_IMAGE = 'https://ghcr.io/v2/o/new/manifests/0.1.0-dev.1';
const PUBLISHED = 'https://raw.githubusercontent.com/OpenMasjid-Solutions/OpenMasjidAPPS/main/catalog.json';
const newApp = (fields) => `  - id: new\n    repo: o/new\n${fields}`;
const DEV_ONLY = newApp('    dev_ref: dev\n');
const newCompose = (extra = '', tag = '0.1.0-dev.1') => [200, `services:\n  new:\n    image: ghcr.io/o/new:${tag}\n${extra}`];
const NEW_OK = {
  'https://api.github.com/repos/o/new/commits/dev': [200, OTHER],
  [`${NEW_RAW}manifest.yaml`]: [200, 'id: new\nname: New\nversion: 0.1.0-dev.1\n'],
  [`${NEW_RAW}docker-compose.yml`]: newCompose(),
  [NEW_IMAGE]: [200, ''],
};
const ids = (r) => r.apps.map((a) => a.id);

test('a dev-only entry is skipped on main with a notice, and nothing of it reaches the catalog', () => {
  const r = build({ registry: DEV_ONLY, over: NEW_OK });
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(ids(r), ['app']);
  assert.doesNotMatch(JSON.stringify(r.apps), /o\/new|dev\.1/);
  assert.match(r.out, /· new: only has a dev_ref .* skipped on the stable channel/);
  assert.doesNotMatch(r.out, /⚠/);
});
test('a dev-only app whose repo is broken or unreachable cannot fail the main build', () => {
  const r = build({ registry: DEV_ONLY }); // nothing mocked: any fetch of it is a 500
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(ids(r), ['app']);
});
test('main warns when a skipped entry is an app masjids can install today', () => {
  const r = build({ registry: DEV_ONLY, over: { [PUBLISHED]: [200, '{"apps":[{"id":"new","version":"1.0.0"}]}'] } });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /⚠ new: is on the stable channel today.*REMOVES it/);
});
test('a dev-only entry is built from its dev_ref on dev', () => {
  const r = build({ channel: 'dev', registry: DEV_ONLY, over: NEW_OK });
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(ids(r), ['app', 'new']);
  assert.equal(r.apps[1].version, '0.1.0-dev.1');
  assert.match(r.out, /✓ new ← o\/new@b{40} \[dev\]/);
});
for (const [name, over, needle] of [
  ['its dev_ref is a 404', { [`${NEW_RAW}manifest.yaml`]: [404, ''] }, /HTTP 404/],
  ['its version is not a prerelease', { [`${NEW_RAW}manifest.yaml`]: [200, 'id: new\nname: New\nversion: 0.1.0\n'] }, /no prerelease suffix/],
  ['its image uses a moving tag', { [`${NEW_RAW}docker-compose.yml`]: newCompose('', 'dev') }, /is tagged "dev"/],
  ['its image is not published', { [NEW_IMAGE]: [404, ''] }, /does not exist in its registry yet/],
]) {
  test(`on dev, a dev-only entry is left out with a warning when ${name}`, () => {
    const r = build({ channel: 'dev', registry: DEV_ONLY, over: { ...NEW_OK, ...over } });
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(ids(r), ['app']);
    assert.match(r.out, needle);
    assert.match(r.out, /⚠ new: .*left out of the dev catalog/);
  });
}
test('on dev, a dev-only entry still goes through the compose gate', () =>
  fails(build({ channel: 'dev', registry: DEV_ONLY, over: { ...NEW_OK, [`${NEW_RAW}docker-compose.yml`]: newCompose('    privileged: true\n') } }), /new: docker-compose\.yml has disallowed settings/));
test('on dev, a dev-only entry still goes through manifest validation', () =>
  fails(build({ channel: 'dev', registry: DEV_ONLY, over: { ...NEW_OK, [`${NEW_RAW}manifest.yaml`]: [200, 'id: new\nversion: 0.1.0-dev.1\n'] } }), /manifest "name" is required/));
test('on dev, a server error is a failure, not a reason to drop a dev-only app', () =>
  fails(build({ channel: 'dev', registry: DEV_ONLY, over: { ...NEW_OK, [`${NEW_RAW}manifest.yaml`]: [500, ''] } }), /new: could not fetch manifest\.yaml/));
for (const channel of ['main', 'dev']) {
  for (const [name, fields, needle] of [
    ['no ref, commit or dev_ref', '', /new: needs a "ref"/],
    ['an unsafe dev_ref', '    dev_ref: dev/../../other\n', /"dev_ref" must not contain/],
    ['a branch in ref beside a dev_ref', '    ref: dev\n    dev_ref: dev\n', /"ref" is the STABLE channel/],
  ]) {
    test(`an entry with ${name} fails the build (${channel})`, () =>
      fails(build({ channel, registry: newApp(fields), over: NEW_OK }), needle));
  }
}
