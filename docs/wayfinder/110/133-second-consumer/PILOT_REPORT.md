# #133 - Second-consumer pilot: adopt packs end-to-end

**Type:** [TASK:AFK] programme exit gate
**Date:** 2026-12-20
**Host:** Windows 11 (win32), Git Bash (MSYS), Node v26.7.0, pnpm 11.15.0, Python 3.13.9, uv 0.9.11, Ruff 0.14.4, ast-grep 0.51.4, git 2.51.0
**Branch:** `wf/110-133-second-consumer`
**Status:** Done (pilot reproduced 2026-12-20; packages released 2026-12-23 — see [section 9](#9-post-publish-close-out-addendum-2026-12-31))

## 1. Pilot project

| Field | Value |
| --- | --- |
| Name | `orderdesk` |
| Path | `C:/Users/DELL/AppData/Local/Temp/opencode/pilot-133/orderdesk` |
| Description | Tiny order-management API: TypeScript admin client (`frontend/src`) plus a Python service (`backend/src`). |
| Why this shape | It is a plausible small product, it lives outside `examples/`, and it has both a `package.json` and a `pyproject.toml`, so one `perfgym init --stack auto` exercises the `fullstack` path (TypeScript pack + Python pack + gate). |
| Stack detected | `fullstack` |
| Git | `git init`, two commits: `001aad8` clean scaffold, `56f5786` pin bump |

The consumer source is ordinary application code, not fixtures:

- `frontend/src/domain/order.ts` - order totals and money formatting.
- `frontend/src/api/client.ts` - typed HTTP client (inside the `api/` boundary).
- `frontend/src/index.ts` - console entry point.
- `backend/src/config.py` - environment boundary.
- `backend/src/db/session.py` - the single session owner (the only module allowed to commit).
- `backend/src/service.py`, `backend/src/app.py` - query helpers and request handlers.

## 2. Registry substitution and limitations

At pilot time (2026-12-20), the npm/PyPI packages had not yet been released, so the initial pilot run installed local artifacts built from this worktree. All three programme packages (`@perfgym/eslint-config@0.1.0`, `@perfgym/eslint-plugin-perfgym@0.1.0`, `perfgym-py==0.1.0`) went live on 2026-12-23 — see [section 9](#9-post-publish-close-out-addendum-2026-12-31) for registry-install evidence and accepted deviations. Bare `perfgym` remains intentionally reserved per `#129`.

| Package | Artifact | Built with |
| --- | --- | --- |
| `perfgym` (CLI) | `perfgym-0.1.0.tgz` | `pnpm pack` |
| `@perfgym/eslint-config` | `perfgym-eslint-config-0.1.0.tgz` | `pnpm --dir packages/eslint-config pack` |
| `@perfgym/eslint-plugin-perfgym` | `perfgym-eslint-plugin-perfgym-0.1.0.tgz` | `pnpm --dir packages/eslint-plugin-perfgym pack` |
| `perfgym-py` | `perfgym_py-0.1.0-py3-none-any.whl` (+ sdist) | `uv build` in `packages/lint-packs/python` |
| simulated newer release | `perfgym-0.2.0.tgz` | copy of `bin/` + `dist/` + `package.json` (version `0.2.0`), TS pack version `0.2.0` with one new rule `ts-no-console`, Python pack version `0.2.0` |

Artifact directory: `C:/Users/DELL/AppData/Local/Temp/opencode/pilot-133/artifacts`.

Limitations recorded explicitly:

- The "new release" `0.2.0` is synthesised from the current build. It is a realistic pin/content bump, not a historical release.
- A real registry install of `@perfgym/eslint-config@0.1.0` and `@perfgym/eslint-plugin-perfgym@0.1.0` does not need the pnpm override described in section 3 (confirmed in `#130` live-npm smoke on 2026-12-23).
- One host (Windows), one pilot project, one update cycle.

## 3. Commands and exit codes

### 3.1 Build the artifacts (worktree)

| Command | Exit |
| --- | --- |
| `pnpm install` | 0 |
| `pnpm build` | 0 |
| `pnpm pack --pack-destination <artifacts>` | 0 |
| `pnpm --dir packages/eslint-plugin-perfgym pack --pack-destination <artifacts>` | 0 |
| `pnpm --dir packages/eslint-config pack --pack-destination <artifacts>` | 0 |
| `uv build --out-dir <artifacts>` (in `packages/lint-packs/python`) | 0 |

### 3.2 Install into the consumer

| Command | Exit | Note |
| --- | --- | --- |
| `pnpm add -D ../artifacts/perfgym-0.1.0.tgz ../artifacts/perfgym-eslint-config-0.1.0.tgz ../artifacts/perfgym-eslint-plugin-perfgym-0.1.0.tgz` | 1 | `ERR_PNPM_FETCH_404` for `@perfgym/eslint-plugin-perfgym`: the packed config depends on `^0.1.0`, which is not in the registry. |
| added `overrides` to `pnpm-workspace.yaml` | - | pnpm 11 ignores the `pnpm` field in `package.json`. |
| same `pnpm add` with `--offline` | 1 | `ERR_PNPM_NO_OFFLINE_META` for `@vercel/cli-exec` (not cached). |
| same `pnpm add` online | 0 | 180 packages installed. |
| `pnpm add -D eslint typescript typescript-eslint @eslint/js globals @ast-grep/cli @types/node` | 0 | postinstall of `@ast-grep/cli` was blocked by pnpm 11. |
| `pnpm add -D @ast-grep/cli-win32-x64-msvc@0.51.4` | 0 | the platform binary package was not linked. |
| `allowBuilds: {'@ast-grep/cli': true}` + `pnpm rebuild @ast-grep/cli` | 0 | `node_modules/@ast-grep/cli/ast-grep.exe` exists afterwards. |
| `uv venv --python 3.13` | 0 | `D:\Python\python.exe` |
| `uv pip install --python .venv/Scripts/python.exe ../artifacts/perfgym_py-0.1.0-py3-none-any.whl` | 0 | `perfgym-py==0.1.0` |

### 3.2 Init and gate

```text
$ pnpm exec perfgym init --stack auto
- **Stack:** `fullstack`
- **Manifest:** `.perfgym/manifest.toml`
Initialized the fullstack scaffold: 18 file(s) written, 0 unchanged, manifest `.perfgym/manifest.toml`.
exit 0

$ pnpm exec perfgym doctor
- **Problems:** 0
Pins, checksums and floors all match the pack sources this perfgym ships.
exit 0

$ export PATH="$(cygpath -u '<consumer>/node_modules/@ast-grep/cli'):$PATH"
$ bash scripts/gate.sh
PerfGym Gate (PASSED) - perfgym.toml
  [PASS] frontend-ast-grep (ast-grep): 0 findings
  [PASS] backend-ruff (ruff): 0 findings (full)
  [PASS] backend-ast-guards (python-ast): 0 blocking findings (0 warning(s))
exit 0
```

The gate is the scaffolded `perfgym.toml` (ast-grep on `frontend/src`, Ruff and Python AST guards on `backend/src`). It was **not edited**, so doctor stays clean.

### 3.3 Seeded-bad run (red)

Seeded: `export let cachedOrders: string[] = [];` in `frontend/src/index.ts`, `session.execute(order_id)` inside a loop in `backend/src/service.py`, unused `import json` in `backend/src/app.py`.

```text
$ bash scripts/gate.sh
PerfGym Gate (FAILED) - perfgym.toml
  [FAIL] frontend-ast-grep (ast-grep): 1 finding(s): ts-single-owner@6
  [FAIL] backend-ruff (ruff): 1 ruff finding(s): F401@3
  [FAIL] backend-ast-guards (python-ast): 1 error(s): py-db-call-in-loop@16
exit 1
```

Restored with `git checkout -- .`; gate returned to `PASSED` (exit 0).

`perfgym lint` on the same scratch file (built-in `perfgym:typescript-perf` preset).
Re-run on 2026-12-20 at `a427cbe` with the worktree CLI, exact commands and output:

```text
$ node <perfgym-worktree>/bin/perfgym.js lint --files frontend/src/scratch-lint-original.ts --format json
{
  "passed": false,
  "totalPenalty": 50,
  "matches": [
    {
      "ruleId": "no-any-cast",
      "file": "frontend/src/scratch-lint-original.ts",
      "line": 3,
      "column": null,
      "message": "Unsafe cast to 'any' detected",
      "penalty": 0,
      "action": "disqualify",
      "codeSnippet": null
    },
    {
      "ruleId": "no-any-cast",
      "file": "frontend/src/scratch-lint-original.ts",
      "line": 3,
      "column": null,
      "message": "Explicit `any` cast detected; type weakening is not allowed",
      "penalty": 0,
      "action": "disqualify",
      "codeSnippet": null
    },
    {
      "ruleId": "no-await-in-loops",
      "file": "frontend/src/scratch-lint-original.ts",
      "line": 6,
      "column": null,
      "message": "Avoid serial awaits inside loops; use Promise.all or chunking",
      "penalty": 50,
      "action": "penalize",
      "codeSnippet": null
    }
  ]
}
exit 1
```

The minimal loop shape on its own (`scratch-lint-exact.ts`, exactly
`for (const row of rows) { await handle(row); }`) also matches:

```text
$ node <perfgym-worktree>/bin/perfgym.js lint --files frontend/src/scratch-lint-exact.ts --format json
{
  "passed": false,
  "totalPenalty": 50,
  "matches": [
    {
      "ruleId": "no-await-in-loops",
      "file": "frontend/src/scratch-lint-exact.ts",
      "line": 1,
      "column": null,
      "message": "Avoid serial awaits inside loops; use Promise.all or chunking",
      "penalty": 50,
      "action": "penalize",
      "codeSnippet": null
    }
  ]
}
exit 1
```

The shipped pattern is `for (const $VAR of $ARR) { await $FUNC($$$ARGS); }`
(`packages/linter/src/defaults/rules.yaml`), so the loop body must be exactly
one `await` statement; extra statements in the body make it miss.

Observation: the typed `export let typedCounter: number = 0;` line was **not** matched by the built-in preset, while the ast-grep pack catches it. The pack's `preset.yaml` is not scaffolded and `extends:` only accepts built-in preset names (see follow-up F5).

### 3.4 ESLint packages

`eslint.packages.config.mjs` imports `@perfgym/eslint-config/node` (installed from the tarball).

| Command | Exit |
| --- | --- |
| `pnpm exec eslint --config eslint.packages.config.mjs frontend/src` | 0 |
| same on a seeded `frontend/src/scratch-bad.ts` | 1 |

Seeded output:

```text
1:8   error    Avoid exported mutable module bindings ...        perfgym/single-owner
3:51  warning  Avoid direct process.env reads ...                perfgym/env-read
8:5   error    Empty catch block swallows errors silently. ...   perfgym/empty-catch
8:11  error    Empty block statement                            no-empty
4 problems (3 errors, 1 warning)
```

The scratch file was deleted afterwards.

### 3.5 Python package (`perfgym-py` wheel)

```text
$ .venv/Scripts/perfgym-py-guards.exe --help
usage: perfgym-py-guards [-h] [--format {json,text}] paths [paths ...]
exit 0

$ .venv/Scripts/perfgym-py-guards.exe --format json backend/src
[]
exit 0

$ uv pip show --python .venv/Scripts/python.exe perfgym-py
Name: perfgym-py
Version: 0.1.0
Location: ...\orderdesk\.venv\Lib\site-packages
exit 0
```

The gate's `python-ast` step uses the scaffolded `ast_guards.py`; the wheel proves the same guards are installable and runnable from the package.

### 3.6 Pin bump (Phase 3 protocol)

Dependabot-style pin edit (the local-tarball form of a version bump):

```diff
-    "perfgym": "file:..\\artifacts\\perfgym-0.1.0.tgz",
+    "perfgym": "file:..\\artifacts\\perfgym-0.2.0.tgz",
```

| Command | Exit | Result |
| --- | --- | --- |
| `pnpm install` | 0 | `- perfgym 0.1.0` / `+ perfgym 0.2.0` |
| `pnpm exec perfgym --version` | 0 | printed `0.1.0` - **wrong**, the CLI version was hardcoded (fixed in this ticket, see section 5) |
| `pnpm exec perfgym doctor` | 1 | 4 problems: 3 stale pins (`perfgym:gate`, `perfgym:python-lint`, `perfgym:typescript-lint`) + `missing checksum rules/ts-no-console.yml` |
| `pnpm exec perfgym update` | 0 | preview: version `0.1.0` -> `0.2.0`; 3 pack pin changes; `0 update, 1 create, 0 re-pin, 13 unchanged`; 7-line diff for `rules/ts-no-console.yml` |
| `pnpm exec perfgym update --yes` | 0 | `Applied: 1 file(s) written, 0 deleted, 0 conflict(s), manifest updated.` |
| `pnpm exec perfgym doctor` | 0 | `Problems: 0` |
| `bash scripts/gate.sh` | 0 | all three steps PASS |
| `pnpm exec perfgym update` (second run) | 0 | `no pin changes`, `14 unchanged` (idempotent) |

Manifest diff after the bump (consumer commit `56f5786`):

```diff
-perfgym_version = "0.1.0"
+perfgym_version = "0.2.0"
-"perfgym:gate" = "0.1.0"
-"perfgym:python-lint" = "0.1.0"
-"perfgym:typescript-lint" = "0.1.0"
+"perfgym:gate" = "0.2.0"
+"perfgym:python-lint" = "0.2.0"
+"perfgym:typescript-lint" = "0.2.0"
+"rules/ts-no-console.yml" = "sha256:940cae45..."
```

### 3.7 Fresh-clone regression check (CRLF)

The #126 friction log reported 11 false `modified-file` problems after a Windows clone (`core.autocrlf=true`). Re-tested here:

```text
$ git clone . ../clone-check      # files check out with CRLF
$ file frontend/src/index.ts
frontend/src/index.ts: JavaScript source, ASCII text, with CRLF line terminators
$ node ../orderdesk/node_modules/perfgym/bin/perfgym.js doctor
- **Problems:** 0
exit 0
```

The CRLF false positive is fixed in the current code.

## 4. Friction log

| # | Friction | Impact | Disposition |
| --- | --- | --- | --- |
| 1 | At pilot time (2026-12-20), registry packages were not yet released; local tarballs were used for the initial run | Blocked a registry install on 2026-12-20 | **Resolved 2026-12-23** (`#130`, `#131`; see section 9) |
| 2 | `@perfgym/eslint-config` tarball depends on the plugin by semver, so a local install needs a pnpm override | Local-only | **Resolved 2026-12-23** for registry installs (`#130`) |
| 3 | pnpm 11 ignores `pnpm.overrides` in `package.json`; settings live in `pnpm-workspace.yaml` | Setup confusion | Follow-up F6 (docs) |
| 4 | pnpm 11 blocks `@ast-grep/cli` postinstall; the platform binary package was not linked | Gate cannot find ast-grep | Fixed by the TS pack README note (section 5) |
| 5 | On Windows the Python gate cannot execute pnpm `.bin` shims; `ast-grep.exe` must be on `PATH` | Gate exits 2 with a raw WinError | Documented in the TS pack README; better error is follow-up F4 |
| 6 | Gate headline is mojibake on the Windows console (`PerfGym Gate (PASSED) ? perfgym.toml`) | Cosmetic | Follow-up F3 |
| 7 | `perfgym --version` was hardcoded `"0.1.0"` and lied after the 0.2.0 bump | Confusing during a pin bump | **Fixed in this ticket** |
| 8 | After a pin bump, `doctor` only suggests the destructive `perfgym init --stack <stack> --force`, never `perfgym update --yes` | Risky advice (clobbers local edits) | Follow-up F1 |
| 9 | `update` prints `0 re-pin` while the pack pins actually advance | Misleading summary | Follow-up F2 |
| 10 | The TS pack's `preset.yaml` is not scaffolded and `extends:` accepts only built-in preset names, so `perfgym lint` never sees the pack's `ts-*` rules (typed `export let` missed) | Partially unadopted linter pack | Follow-up F5 |
| 11 | `perfgym.toml` is checksum-tracked, so adding a gate step (ESLint, `perfgym-lint`) makes doctor report `modified-file` | Blocks natural gate customisation | Follow-up F7; worked around by keeping scaffold files untouched |
| 12 | Optional `@ast-grep/cli-win32-x64-msvc` not linked in this install (had to add it explicitly) | Related to #4 | Covered by the README note |

## 5. In-pack fixes made in this ticket

1. `packages/cli/src/index.ts` - `.version(readPerfgymVersion())` instead of the hardcoded `"0.1.0"`. `readPerfgymVersion()` already resolves the nearest perfgym `package.json` in both the source and packed layouts, so `--version`, the manifest pins and doctor now agree.
   Evidence: built worktree prints `0.1.0` (root package version); a scratch install of the same `bin/` + `dist/` with `package.json` version `9.9.9` prints `9.9.9` (exit 0).
2. `packages/lint-packs/typescript/README.md` - new "ast-grep binary notes (pnpm 11, Windows)" section: approve `@ast-grep/cli` (`allowBuilds` or `pnpm approve-builds`), run `pnpm rebuild`, and put the directory holding `ast-grep.exe` on `PATH` because the gate runs it via `subprocess`.

Verification of the worktree after the fixes:

| Check | Result |
| --- | --- |
| `pnpm build` | exit 0 |
| `pnpm typecheck` | exit 0 |
| `pnpm lint` | exit 0 (0 errors, 48 pre-existing warnings) |
| `pnpm exec vitest run tests/cli/init-scaffold.test.ts tests/cli/doctor.test.ts tests/cli/update.test.ts` | 65 passed, 2 skipped |

## 6. Follow-ups

All seven follow-ups were filed as GitHub issues on `parth5012/perfgym` and merged/closed via PRs `#169`–`#175` (2026-12-22): F1 `#161` (PR `#171`), F2 `#162` (PR `#172`), F3 `#163` (PR `#170`), F4 `#164` (PR `#174`), F5 `#165` (PR `#173`), F6 `#166` (PR `#169`), F7 `#167` (PR `#175`).

- **F1 - doctor: suggest `perfgym update --yes` for stale pins/checksums.** Today every stale problem says `run perfgym init --stack <stack> --force`, which overwrites local edits. Update is the safe path for `stale-pack`, `stale-gate-engine`, `missing-pin` and `missing-checksum`; keep the force hint only for `modified-file` / `missing-file` / `lowered-floor`.
- **F2 - update: count pack pin advances in the plan summary.** A pin-only bump prints "3 packs changed" in the header but `0 re-pin` in the plan line.
- **F3 - gate: emit UTF-8 on Windows.** The em dash in the headline is rendered as `?` / `�` in the Windows console.
- **F4 - gate: name the missing binary and the PATH fix.** `_run_argv` turns a missing `ast-grep` into `Failed to execute 'ast-grep'` with exit 2; it should suggest installing `@ast-grep/cli` and adding its directory to `PATH`.
- **F5 - packs: make the TS preset adoptable.** `perfgym init --stack` does not scaffold `preset.yaml`, and `extends:` only resolves built-in preset names, so the pack's `ts-*` PerfGym rules are never used by `perfgym lint`. Either register the pack presets or support local preset files.
- **F6 - eslint-config README: document pnpm 11 settings location.** Overrides now live in `pnpm-workspace.yaml`, not `package.json`.
- **F7 - doctor: stop checksum-tracking `perfgym.toml`.** The gate config is meant to be customised (add ESLint / `perfgym-lint` steps); tracking it turns a normal edit into drift.

## 7. Programme close criteria

| Criterion | Assessment |
| --- | --- |
| A fresh project outside `examples/` adopts the packs with `perfgym init` | Met - `orderdesk`, `fullstack`, 18 files, doctor 0 |
| The gate is wired and green | Met - 3 steps PASS, exit 0 |
| A seeded violation turns it red with rule ids | Met - `ts-single-owner@6`, `F401@3`, `py-db-call-in-loop@16`, exit 1 |
| One pin-bump update applies through the Phase 3 protocol | Met - pin edit, doctor red (4), `update --yes`, doctor green, gate green, idempotent second run |
| The update mechanism survives a real consumer layout | Met - 13 unchanged + 1 create, no conflicts, manifest rewritten |
| Registry install (npm + PyPI) | **Met (2026-12-23)** - `@perfgym/eslint-config@0.1.0` + `@perfgym/eslint-plugin-perfgym@0.1.0` live-npm smoke in `#130` (`7985822123`); `perfgym-py==0.1.0` clean `uv venv` smoke in `#131` (`7985503965`); bare `perfgym` intentionally reserved per `#129` |
| Retrospective on Map 17 | **Met (2026-12-20)** - posted on `#106` (`#issuecomment-7886085137`); close-out comment `#8248378224` (2026-12-31) |

**Verdict:** all Map 17 / `#133` programme exit criteria are met as of 2026-12-23 (verified 2026-12-31). Repeat command for the published packages (bare `perfgym` stays reserved per `#129`): `npm install --save-dev @perfgym/eslint-config@0.1.0 eslint@10 typescript` and `uv pip install perfgym-py==0.1.0`. See [section 9](#9-post-publish-close-out-addendum-2026-12-31) for accepted deviations.

## 8. Limitations

- One pilot project, one stack (`fullstack`), one host (Windows), one bump cycle.
- `0.2.0` is a constructed release, not a real historical one.
- Gate timings and the "minutes" adoption claim are not measured with a stopwatch; the friction log is qualitative.

## 9. Post-publish close-out addendum (2026-12-31)

- **Packages live at `0.1.0` (verified 2026-12-31):**
  - `@perfgym/eslint-config@0.1.0` (`latest`, dependency `@perfgym/eslint-plugin-perfgym: ^0.1.0`, no `workspace:` leak) — live-npm consumer smoke in `#130` (`#issuecomment-7985822123`: `npm install --save-dev @perfgym/eslint-config@0.1.0 eslint@10 typescript`, `base`/`node`/`expo` loaded, clean TS 0 errors, seeded TS flagged `perfgym/no-comments`, `perfgym/single-owner`, `perfgym/empty-catch`, and `@perfgym/eslint-config/depcruise/base.json` resolved).
  - `@perfgym/eslint-plugin-perfgym@0.1.0` (`latest`) — live on npm.
  - `perfgym-py==0.1.0` (wheel + sdist) — published via `.github/workflows/release.yml` OIDC run `51281325686` (`success`) on tag `v0.1.0` (`fb228ef2a22ee7353e19502ca35d8cf6e8952d91`). Clean `uv venv` + `uv pip install perfgym-py==0.1.0` + `perfgym-py-guards --help` (exit 0) recorded in `#131` (`#issuecomment-7985503965`).
  - Bare `perfgym` returns 404 on npm and PyPI by design (reserved under `#129` publishing policy).
- **Follow-ups closed:** F1–F7 (`#161`–`#167`) all merged via PRs `#169`–`#175` and closed on 2026-12-22.
- **Map #106 close-out:** all 4 child maps (`#107`–`#110`), all 28 child/flow tickets (`#111`–`#138`), and all 7 follow-ups (`#161`–`#167`) are `closed/completed`; all 27 programme PR merge commits are ancestors of `origin/main` (`b325df7`). `CI` (`51619521533`) and `Gym` (`51619521519`) are `success` on `b325df7`.
- **Accepted deviations / deferred human evidence (non-blocking for `0.1.0`):**
  - npm `0.1.0` packages carry npm registry `dist.signatures` but no `dist.attestations` (one-time manual bootstrap documented in `#130`; `0.1.1+` will use `release.yml` OIDC `--provenance`). Placeholder version `0.0.0-stage` also remains listed on both npm packages (consider deprecating in a future cleanup).
  - PyPI `perfgym-py==0.1.0` serves PEP 740 provenance (HTTP 200 for both `.whl` and `.tar.gz`); `.github/workflows/release.yml` does not explicitly pass `attestations: true` (verify on `0.1.1`).
  - `@perfgym/eslint-config@0.1.0` published tarball predates PR `#169`'s 4-line README edit (`pnpm-workspace.yaml` note); runtime JS, `.d.ts`, and `depcruise/base.json` are identical and README picks up in `0.1.1`.
  - `#128` real GitHub reusable-workflow caller run remains marked `pending human evidence` in `packages/lint-packs/README.md`.
  - `#132` real Dependabot PR is naturally deferred to a consumer repo (simulated bump passed).
