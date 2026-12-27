# Contributing to OpenMasjidAPPS

Thanks for helping build the masjid app catalog. Please read [CLAUDE.md](./CLAUDE.md) (the
authoritative contract) and [docs/BUILDING_AN_APP.md](./docs/BUILDING_AN_APP.md) before opening a PR.

## What this repo accepts

- **Listing an app:** a PR adding an entry to [`registry.yaml`](./registry.yaml), **opened against
  `dev`** — never `main`. Your app lives in its **own** public repo and must meet the requirements
  in CLAUDE.md §4 and the **Security requirements** in docs/BUILDING_AN_APP.md §2b (digest-pinned
  image, least-privilege compose, etc.). One entry carries both channels: `ref`/`commit` is the
  stable release tag, `dev_ref` an optional branch for the development channel. An app
  with no release yet may have `dev_ref` alone, and is then listed on the development channel only.
- **Tooling/docs/examples:** improvements to the build script, docs, or the reference apps under
  `examples/`.

The catalog build (`npm run build`) and CI **reject** any app whose compose requests host-level
privilege (privileged, host namespaces, `cap_add`, Docker-socket or sensitive host bind-mounts,
`build`/`extends`/`include`, etc.). "Passes the catalog build" is meant to equal "installs on the
platform" — don't weaken these checks.

## Licensing, the CLA & sign-off (DCO)

- This repository is **AGPL-3.0-only** (© 2026 OpenMasjid-Solutions). Contributions to **this repo**
  — tooling, docs, and the `examples/` reference apps — are accepted under **AGPL-3.0-only** and
  governed by the **Contributor License Agreement** ([`CLA.md`](./CLA.md), the canonical text). Add
  an SPDX header to new source files:
  - `.js` / `.mjs` / `.ts`: `// SPDX-License-Identifier: AGPL-3.0-only`
  - `.yml` / `.yaml` / `Dockerfile` / `.sh`: `# SPDX-License-Identifier: AGPL-3.0-only`
  - `.md` / `.html`: `<!-- SPDX-License-Identifier: AGPL-3.0-only -->`

  `npm run lint` checks this, so a missing header fails CI rather than review.
- **The CLA covers contributions to *this* repo only.** Apps in their **own** repos — including any
  app merely **listed** in `registry.yaml` — keep **their own** license (the manifest `license`
  field). The CLA does **not** reach across the arm's-length container boundary, so listing your app
  does **not** place it under this CLA.
- **Signing the CLA:** on your first PR the CLA bot comments with a link to [`CLA.md`](./CLA.md);
  sign once by replying with the exact sentence *"I have read the CLA Document and I hereby sign the
  CLA"*. The CLA keeps the public tree AGPL-3.0 while letting OpenMasjid-Solutions also offer
  commercial/dual licenses; you keep your copyright.
- Sign off your commits (Developer Certificate of Origin): `git commit -s`. By signing off you
  certify you wrote the change or have the right to submit it under the project license.

## Ground rules

- **Never** copy app manifests, compose files, icons, or assets from umbrelOS / `umbrel-apps`
  (PolyForm Noncommercial) or CasaOS stores. Author originals.
- Keep `catalog.json` **generated** — edit `registry.yaml` (or your app repo) and run `npm run build`;
  never hand-edit `catalog.json`. It is one channel per branch, so a `dev` → `main` conflict in it is
  resolved by **rebuilding** with `--channel main`, never by choosing a side.
- Run `npm run check` (lint + tests) before every commit; CI runs the same thing on every PR.
- Be calm, dignified, and plain-spoken in user-facing text (see CLAUDE.md §11).
