// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Hasan Ismail
/**
 * validate-compose.mjs — the catalog's compose-safety check.
 *
 * The catalog VOUCHES for every app it lists: the platform installs whatever
 * compose ends up in catalog.json. A compromised or careless app repo must not be
 * able to put an over-privileged stack in front of every OpenMasjidOS user, so we
 * reject dangerous composes at build time. Same rules as the platform's install-
 * time risk check (OpenMasjidOS apps/compose-validate.ts) so that
 * "passes the catalog build" === "installs on the platform".
 *
 * validateCompose(text) -> { errors: string[], warnings: string[] }
 *   errors   → the build must FAIL (a dangerous, host-reaching directive).
 *   warnings → surfaced but non-fatal (a bind mount of a folder inside the app folder).
 *
 * It parses the YAML for structured checks and also scans the raw text, so it
 * still catches the worst directives even if the document fails to parse.
 */
import { parse } from 'yaml';

// THE ALLOWLIST. A service may use these keys and nothing else. It replaced a list of
// known-bad keys, which passed every escape hatch nobody had thought of yet:
// `use_api_socket`, `provider`, `gpus`, `runtime`, and `post_start` hooks that run
// privileged all went through with no error. Kept identical to OpenMasjidOS
// apps/compose-validate.ts: add a key in both repos or in neither.
export const ALLOWED_SERVICE_KEYS = new Set([
  'image', 'restart', 'ports', 'expose', 'environment', 'env_file',
  'volumes', 'networks', 'depends_on', 'healthcheck', 'command', 'entrypoint',
  'working_dir', 'user', 'labels', 'logging', 'stop_grace_period', 'stop_signal', 'init',
  'read_only', 'tmpfs', 'shm_size', 'mem_limit', 'cpus', 'pids_limit', 'cap_drop',
  'security_opt', 'deploy',
]);

// Why a refused key is refused, for the ones an app author is most likely to try.
// Messages only: a key missing from here is refused just the same.
const REFUSED_KEY_REASONS = {
  container_name: "could take a platform container's name",
  privileged: 'full host access',
  network_mode: "can join the host's or another app's network",
  pid: "host/other-container namespace",
  ipc: "host/other-container namespace",
  userns_mode: 'host namespace',
  cgroup: 'host namespace',
  uts: 'host namespace',
  cgroup_parent: "escapes the platform's cgroup limits",
  cap_add: 'extra kernel capabilities',
  devices: 'host device passthrough',
  device_cgroup_rules: 'host device access',
  gpus: 'host device passthrough',
  group_add: 'can join a privileged group (root/docker)',
  volumes_from: "copies another container's mounts, which can include the Docker socket",
  use_api_socket: 'hands the container the Docker socket',
  provider: 'runs a program on the host',
  post_start: 'hooks can run privileged',
  pre_stop: 'hooks can run privileged',
  build: 'apps must reference a pre-built, published image, not build on the host',
  extends: 'merges config the safety check cannot see',
};

// Returns 'named' | 'sock' | 'escape' | 'sensitive' | 'relative'.
// EVERY absolute path is refused, so spellings such as `//etc` and `/./etc`, which used
// to slip past a list of sensitive roots, need no normalising to be caught.
function classifyVolumeSource(src) {
  const p = String(src).trim();
  if (p.includes('docker.sock')) return 'sock';
  if (p.includes('..')) return 'escape';
  if (p.startsWith('/') || p.startsWith('~') || /^[A-Za-z]:[\\/]/.test(p)) return 'sensitive';
  return p.includes('/') || p.startsWith('.') ? 'relative' : 'named';
}

// Names every part of `v` that is not one of `keys`. A scalar or a list where a map
// belongs is wrong as a whole, so `at` itself is named.
function extraKeys(v, keys, at) {
  if (v == null) return [];
  if (typeof v !== 'object' || Array.isArray(v)) return [at];
  return Object.keys(v).filter((k) => !keys.includes(k)).map((k) => `${at}.${k}`);
}

// Compose takes a scalar or a list for several keys; a check must not depend on which. (APPS-012)
const toList = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);

// Docker Compose coerces true/yes/on/1/y (and the number 1) to boolean true, so
// a strict `=== true` check missed `privileged: yes|on|1|"true"`.
function isTruthyFlag(v) {
  if (v === true) return true;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'string') return /^(true|yes|on|1|y)$/i.test(v.trim());
  return false;
}

// A file-based secret/config (`file:`) is bind-mounted from the host, so treat
// its source like a bind mount: socket/escape/absolute host paths are fatal.
function checkFileSource(name, file, errors, section) {
  if (typeof file !== 'string' || !file) return;
  if (hasInterp(file)) {
    errors.add(`${section} "${name}": "file" is chosen at install time with a variable ("${file}") — it could resolve to any host path`);
    return;
  }
  switch (classifyVolumeSource(file)) {
    case 'sock':
      errors.add(`${section} "${name}": file source is the Docker socket ("${file}")`);
      break;
    case 'escape':
      errors.add(`${section} "${name}": file source escapes the app folder with ".." ("${file}")`);
      break;
    case 'sensitive':
      errors.add(`${section} "${name}": file source is a sensitive host path ("${file}")`);
      break;
    default:
      break; // relative/in-folder file — fine
  }
}

function checkVolumeEntry(v, errors, warnings, where) {
  let source;
  if (typeof v === 'string') {
    const parts = v.split(':');
    if (parts.length === 1) return; // anonymous volume — fine
    source = parts[0];
  } else if (v && typeof v === 'object') {
    // `type: image` mounts a second image nobody pinned or reviewed; npipe and cluster
    // have no use here. No type at all is fine: the source is still checked below.
    if (v.type !== undefined && !['bind', 'volume', 'tmpfs'].includes(v.type)) {
      errors.add(`${where}: volume type "${v.type}" is not allowed — use bind, volume or tmpfs`);
    }
    source = v.source;
    if (!source) return;
  } else {
    return;
  }
  switch (classifyVolumeSource(source)) {
    case 'sock':
      errors.add(`${where}: mounts the Docker socket ("${source}") — grants full host control`);
      break;
    case 'escape':
      errors.add(`${where}: bind mount escapes the app folder with ".." ("${source}")`);
      break;
    case 'sensitive':
      errors.add(`${where}: bind-mounts a sensitive host path ("${source}")`);
      break;
    case 'relative':
      warnings.add(`${where}: bind-mounts a host path ("${source}") — prefer a named volume`);
      break;
    default:
      break; // named — fine
  }
}

// A merge key hides configuration the structured checks would otherwise see, which
// is why it is refused outright. Detecting it with a LINE regex only catches BLOCK
// style: written inside a flow mapping — `services: {app: {<<: *tpl}}` — the "<<"
// never starts a line. The `yaml` package parses with YAML-1.2 core-schema
// semantics, where merging is OFF by default, so "<<" survives as a LITERAL KEY in
// the parsed tree. Walking for that key catches every spelling at once.
//
// Each node is visited once. An anchor may contain itself (`x: &a [*a, *a]`), and a
// depth limit alone made that 2^100 visits: one app repo could hang the whole build.
function findsMergeKey(node, seen = new Set()) {
  if (node == null || typeof node !== 'object' || seen.has(node)) return false;
  seen.add(node);
  if (Array.isArray(node)) return node.some((v) => findsMergeKey(v, seen));
  for (const [k, v] of Object.entries(node)) {
    if (k === '<<') return true;
    if (findsMergeKey(v, seen)) return true;
  }
  return false;
}

// Positions where an install-time ${VAR} would let an app choose something the
// catalog has just promised a masjid it does not do. Compose interpolates these from
// the .env the platform writes, so `privileged: ${HW:-true}` resolves to
// `privileged: true` on the masjid's host while this validator sees only the literal
// string "${HW:-true}", and classifyVolumeSource() reads "$DIR" as a harmless named
// volume. So this runs before any of the path checks. Verified with
// `docker compose config`: the resolved stack really does get privileged: true,
// network_mode: host and a bind of "/".
//
// Interpolation stays legal where it is MEANT to be used — `environment:`, label
// values and `ports:` — because that is the whole mechanism by which a masjid's
// install-time answers reach the container.
const UNSAFE_INTERP_KEYS = [
  'privileged', 'network_mode', 'pid', 'ipc', 'userns_mode', 'cgroup', 'uts',
  'cgroup_parent', 'env_file', 'cap_add', 'devices', 'device_cgroup_rules',
  'security_opt', 'group_add', 'volumes_from', 'user', 'image',
];
// `$VAR` counts as well as `${VAR}`: Compose resolves both. `$$` is its escape for a
// literal dollar. Looks inside lists and maps, keys included, so `env_file: [{path: $P}]`
// is seen.
function hasInterp(v, seen = new Set()) {
  if (typeof v === 'string') return /\$(\{|[A-Za-z_])/.test(v.replace(/\$\$/g, ''));
  if (v == null || typeof v !== 'object' || seen.has(v)) return false;
  seen.add(v);
  return Object.entries(v).flat().some((x) => hasInterp(x, seen));
}
function interpProblems(doc, errors) {
  const services = doc.services && typeof doc.services === 'object' && !Array.isArray(doc.services) ? doc.services : {};
  for (const [name, svcRaw] of Object.entries(services)) {
    const svc = svcRaw && typeof svcRaw === 'object' && !Array.isArray(svcRaw) ? svcRaw : {};
    for (const key of UNSAFE_INTERP_KEYS) {
      const v = svc[key];
      if (v == null) continue;
      if (hasInterp(v)) {
        errors.add(
          'service "' + name + '": "' + key + '" is chosen at install time with a variable — ' +
            'the catalog cannot vouch for a value it never sees. Write the literal you mean.',
        );
      }
    }
    // A volume entry that is assembled at install time cannot be judged here at all:
    // splitting "${DATA_DIR:-/}:/hostdata" on ":" does not even recover the source,
    // because the default value contains one. So any interpolation anywhere in a
    // volumes entry is refused, and the whole entry is quoted back.
    const vols = toList(svc.volumes);
    for (const entry of vols) {
      const shown = typeof entry === 'string' ? entry : entry && typeof entry === 'object' ? String(entry.source ?? '') : '';
      if (hasInterp(entry)) {
        errors.add(
          'service "' + name + '": a volume is assembled at install time with a variable ("' +
            shown + '") — it could resolve to any host path',
        );
      }
    }
  }
  // A top-level volume or network that names or adopts something at install time
  // escapes the "a listed app owns its storage" rule the same way.
  for (const section of ['volumes', 'networks']) {
    const block = doc[section] && typeof doc[section] === 'object' && !Array.isArray(doc[section]) ? doc[section] : {};
    for (const [name, defRaw] of Object.entries(block)) {
      const def = defRaw && typeof defRaw === 'object' && !Array.isArray(defRaw) ? defRaw : {};
      // driver_opts is where a local-driver bind mount actually names its host path
      // (`type: none`, `device: /`, `o: bind`). The literal form is caught below, but an
      // interpolated one is resolved by Compose at install from the .env the platform
      // writes, so the catalog would be vouching for a path it never saw. (APPS-023)
      const dopts = def.driver_opts && typeof def.driver_opts === 'object' ? def.driver_opts : {};
      for (const [ok, ov] of Object.entries(dopts)) {
        if (hasInterp(ov)) {
          errors.add(
            (section === 'volumes' ? 'volume "' : 'network "') + name + '": driver_opts."' + ok +
              '" is chosen at install time with a variable — it could resolve to any host path',
          );
        }
      }
      for (const key of ['name', 'external', 'driver']) {
        if (hasInterp(def[key])) {
          errors.add(
            (section === 'volumes' ? 'volume "' : 'network "') + name + '": "' + key +
              '" is chosen at install time with a variable',
          );
        }
      }
    }
  }
}

export function validateCompose(text) {
  const errors = new Set();
  const warnings = new Set();

  // --- Raw-text scans (work even if YAML parsing fails) --------------------
  // The previous pattern was /(^|\n)\s*<<\s*:/. Because \s also matches \n, the
  // (^|\n) alternation and \s* overlapped: a match could start at every newline
  // and \s* then ran to end-of-input before failing, giving quadratic behaviour on
  // attacker-controlled compose text (measured: 102ms at 20 KB, 6.4s at 160 KB,
  // ~4 min at 1 MB). The anchored form below is linear and matches the same
  // directive — a merge key can only be preceded by spaces/tabs on its line. (APPS-007)
  // Kept as the PARSE-FAILURE fallback only: when the document parses, the
  // structural walk below is authoritative, because it also sees flow style.
  let mergeSeen = /^[ \t]*<<[ \t]*:/m.test(text);
  if (/\/var\/run\/docker\.sock/.test(text)) {
    errors.add('references the Docker socket (/var/run/docker.sock)');
  }

  let doc;
  try {
    doc = parse(text) ?? {};
    if (findsMergeKey(doc)) mergeSeen = true;
    interpProblems(doc, errors);
  } catch (e) {
    // Couldn't parse — fall back to coarse regexes so we still reject the worst.
    const RAW = [
      [/\bprivileged:\s*["']?(true|yes|on|1|y)\b/i, 'privileged (full host access)'],
      [/\bvolumes_from\s*:/, 'volumes_from (inherits another container\'s mounts)'],
      [/\benv_file\s*:\s*["']?(\/|[^\n]*\.\.)/, 'env_file outside the app folder'],
      [/\bnetwork_mode:\s*["']?(host|container:)/, 'host/container network_mode'],
      [/\b(pid|ipc):\s*["']?(host|container:)/, 'host/container pid or ipc namespace'],
      [/\b(userns_mode|cgroup|uts):\s*["']?host\b/, 'host namespace'],
      [/\bcap_add\s*:/, 'cap_add'],
      [/\bdevices\s*:/, 'devices (host device passthrough)'],
      [/\bdevice_cgroup_rules\s*:/, 'device_cgroup_rules'],
      [/\bunconfined\b/i, 'security_opt: unconfined'],
      [/\bextends\s*:/, 'extends'],
      [/^\s*include\s*:/m, 'include'],
      [/^\s*build\s*:/m, 'build (must ship a pre-built image)'],
    ];
    for (const [re, why] of RAW) if (re.test(text)) errors.add(why);
    // FAIL CLOSED. This used to be a warning, and warn() only increments a counter — so
    // an app repo could switch the entire structured gate off and still publish. The
    // `yaml` package refuses a document with >99 alias nodes ("Excessive alias count"),
    // while Docker Compose's Go parser reads the same file happily: ~2 KB of aliases in an
    // unused `x-` key dropped every structured check — bind mounts, group_add,
    // cgroup_parent, external volumes/networks, reserved labels, and the secrets/configs
    // `file:` rule CLAUDE.md §10 requires here BY NAME — and the build still exited 0.
    // The RAW list above is best-effort extra detail, never the gate. If the catalog
    // cannot read a file, it cannot vouch for it. (APPS-022)
    errors.add(`docker-compose.yml did not parse as YAML (${e.message}) — the catalog cannot vouch for a file it cannot read`);
    if (mergeSeen) errors.add('uses a YAML merge key ("<<:") — merges config the safety check cannot see');
    return { errors: [...errors], warnings: [...warnings] };
  }

  if (mergeSeen) errors.add('uses a YAML merge key ("<<:") — merges config the safety check cannot see');

  if (doc.include !== undefined) errors.add('top-level "include" merges config the safety check cannot see');

  const services = doc.services && typeof doc.services === 'object' ? doc.services : {};
  // The platform refuses to install a file with nothing to run.
  if (!Object.keys(services).length) errors.add('docker-compose.yml defines no services, so there is nothing to run');
  for (const [name, svc] of Object.entries(services)) {
    if (!svc || typeof svc !== 'object') continue;
    const where = `service "${name}"`;

    for (const key of Object.keys(svc)) {
      if (ALLOWED_SERVICE_KEYS.has(key)) continue;
      const why = Object.hasOwn(REFUSED_KEY_REASONS, key) ? ` (${REFUSED_KEY_REASONS[key]})` : '';
      errors.add(`${where}: "${key}" is not a setting a listed app may use${why}`);
    }

    // env_file is read relative to the compose file's folder; an absolute path or
    // one containing ".." escapes the app folder and can read other apps'/the
    // platform's secrets into this container's environment.
    for (const ef of toList(svc.env_file)) {
      const p = typeof ef === 'string' ? ef : ef && typeof ef === 'object' ? String(ef.path ?? '') : '';
      if (p && ['sock', 'escape', 'sensitive'].includes(classifyVolumeSource(p))) {
        errors.add(`${where}: env_file reads outside the app folder ("${p}")`);
      }
    }

    // Every other value of this key loosens the sandbox (unconfined, label:disable, a
    // custom seccomp profile), so the one that tightens it is the only one accepted.
    for (const opt of toList(svc.security_opt)) {
      if (opt !== 'no-new-privileges:true') {
        errors.add(`${where}: security_opt "${opt}" — only "no-new-privileges:true" is allowed`);
      }
    }

    // deploy is allowed for plain limits alone; reservations can also ask for devices, and
    // `generic_resources` is a second way to ask.
    const resources = svc.deploy?.resources;
    for (const k of [
      ...extraKeys(svc.deploy, ['resources'], 'deploy'),
      ...extraKeys(resources, ['limits', 'reservations'], 'deploy.resources'),
      ...['limits', 'reservations'].flatMap((r) => extraKeys(resources?.[r], ['cpus', 'memory', 'pids'], `deploy.resources.${r}`)),
    ]) {
      errors.add(`${where}: ${k} is not allowed — deploy may only set cpus, memory and pids under resources.limits and resources.reservations`);
    }

    for (const v of toList(svc.volumes)) checkVolumeEntry(v, errors, warnings, where);
  }

  // Top-level named volumes: only the default driver with no options, and never one
  // that attaches to an ALREADY-EXISTING Docker volume. driver_opts can make a "named"
  // volume a bind of any host path, an overlay, /proc, a raw disk or a network share,
  // and there are too many spellings of that to list, so all of them are refused.
  const topVols = doc.volumes && typeof doc.volumes === 'object' ? doc.volumes : {};
  for (const [name, def] of Object.entries(topVols)) {
    if (!def || typeof def !== 'object') continue;
    if (def.driver_opts != null) {
      errors.add(`volume "${name}": driver_opts are not allowed — they can turn it into a local-driver bind mount to the host`);
    }
    if (def.driver != null && def.driver !== 'local') {
      errors.add(`volume "${name}": driver "${def.driver}" is not allowed — use the default local driver`);
    }
    // `external: true` uses the volume name verbatim and `name:` overrides the
    // project-scoped name, so either can attach to ANOTHER app's data without
    // ever naming a host path — classifyVolumeSource() sees only "named" and
    // waves it through. Every OpenMasjid app's data lives in an `omos-*` volume.
    // Mirrors OpenMasjidOS apps/compose-validate.ts checkExternalVolumes().
    const isExternal = isTruthyFlag(def.external) || (!!def.external && typeof def.external === 'object');
    const explicit =
      typeof def.name === 'string'
        ? def.name
        : def.external && typeof def.external === 'object' && typeof def.external.name === 'string'
          ? def.external.name
          : null;
    if (!isExternal && explicit == null) continue;
    const target = String(explicit ?? name).trim();
    if (/^omos[-_]/i.test(target)) {
      errors.add(`volume "${name}": attaches to another OpenMasjid app's data volume ("${target}")`);
    } else {
      errors.add(
        `volume "${name}": attaches to a pre-existing Docker volume ("${target}") — a listed app must own its storage`,
      );
    }
  }

  // Top-level networks. This mirrors the external-volume rule above, for the same
  // reason: `external: true` uses the network name verbatim and `name:` overrides
  // the project-scoped name, so either attaches the app to a network it does not
  // own — including the platform's own internal network, where the core API and
  // other apps' containers live. classifyVolumeSource() never sees a network, so
  // nothing caught this before. A listed app must own its network exactly as it
  // must own its storage. Mirrors OpenMasjidOS apps/compose-validate.ts. (APPS-002)
  const topNets = doc.networks && typeof doc.networks === 'object' ? doc.networks : {};
  const declaredNets = new Set(Object.keys(topNets));
  for (const [name, def] of Object.entries(topNets)) {
    if (!def || typeof def !== 'object') continue; // `mynet:` with an empty body — project-scoped, fine

    // Like volumes: the default driver with no options. A plugin, or an option such as
    // `com.docker.network.bridge.name`, can put the app on the machine's own network.
    if (def.driver != null && def.driver !== 'bridge') {
      errors.add(`network "${name}": driver "${def.driver}" bypasses network isolation — use the default bridge driver`);
    }
    if (def.driver_opts != null) {
      errors.add(`network "${name}": driver_opts are not allowed — they can reach the machine's own network`);
    }

    const isExternal = isTruthyFlag(def.external) || (!!def.external && typeof def.external === 'object');
    const explicit =
      typeof def.name === 'string'
        ? def.name
        : def.external && typeof def.external === 'object' && typeof def.external.name === 'string'
          ? def.external.name
          : null;
    if (!isExternal && explicit == null) continue;
    const target = String(explicit ?? name).trim();
    if (/^omos[-_]/i.test(target)) {
      errors.add(
        `network "${name}": attaches to an OpenMasjid platform network ("${target}") — that reaches the core and other apps' containers`,
      );
    } else {
      errors.add(
        `network "${name}": attaches to a pre-existing Docker network ("${target}") — a listed app must own its network`,
      );
    }
  }

  // A service must not join a network the file never declares: compose resolves it
  // against pre-existing networks instead of creating a project-scoped one.
  for (const [name, svc] of Object.entries(services)) {
    if (!svc || typeof svc !== 'object') continue;
    const nets = Array.isArray(svc.networks)
      ? svc.networks
      : svc.networks && typeof svc.networks === 'object'
        ? Object.keys(svc.networks)
        : [];
    for (const n of nets) {
      const key = typeof n === 'string' ? n : null;
      if (key && key !== 'default' && !declaredNets.has(key)) {
        errors.add(`service "${name}": joins network "${key}" without declaring it under top-level "networks:"`);
      }
    }
  }

  // Discovery labels are platform-internal: CLAUDE.md §4C forbids them and
  // docs/BUILDING_AN_APP.md states they are "Rejected at build AND at install" —
  // but nothing here ever looked at labels, so the documented guarantee was not
  // real. An app that declares another app's compose project label can confuse
  // platform inventory, lifecycle and uninstall. (APPS-004)
  const RESERVED_LABEL = /^(com\.docker\.compose\.|com\.openmasjid\.)/i;
  const checkLabels = (labels, where) => {
    if (!labels) return;
    // Compose accepts both the map form and the list form ("k=v").
    const keys = Array.isArray(labels)
      ? labels.map((l) => String(l).split('=')[0].trim())
      : typeof labels === 'object'
        ? Object.keys(labels)
        : [];
    for (const k of keys) {
      // Values may use settings; a name may not, or it could resolve to a reserved one.
      if (hasInterp(k)) errors.add(`${where}: the label name "${k}" is chosen at install time with a variable`);
      if (RESERVED_LABEL.test(k)) {
        errors.add(`${where}: sets the platform-internal label "${k}" — these are reserved for OpenMasjidOS`);
      }
    }
  };
  for (const [name, s] of Object.entries(services)) {
    if (!s || typeof s !== 'object') continue;
    checkLabels(s.labels, `service "${name}"`);
    // build: is rejected elsewhere, but its labels would apply to the image too.
    if (s.build && typeof s.build === 'object') checkLabels(s.build.labels, `service "${name}" build`);
  }
  for (const [key, section] of [
    ['network', doc.networks],
    ['volume', doc.volumes],
    ['secret', doc.secrets],
    ['config', doc.configs],
  ]) {
    if (!section || typeof section !== 'object') continue;
    for (const [name, def] of Object.entries(section)) {
      if (def && typeof def === 'object') checkLabels(def.labels, `${key} "${name}"`);
    }
  }

  // Top-level file-based secrets/configs bind a host file into the container.
  for (const [section, key] of [['secret', 'secrets'], ['config', 'configs']]) {
    const defs = doc[key] && typeof doc[key] === 'object' ? doc[key] : {};
    for (const [name, def] of Object.entries(defs)) {
      if (def && typeof def === 'object') checkFileSource(name, def.file, errors, section);
    }
  }

  return { errors: [...errors], warnings: [...warnings] };
}
