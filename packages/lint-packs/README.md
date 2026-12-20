# PerfGym Lint Packs

Templates `perfgym init --stack ...` scaffolds into a project, and the sources
`perfgym doctor` / `perfgym update` compare against. Nothing here is hand-copied
into a consumer repo: the CLI reads this directory at runtime (and
`dist/lint-packs/` in a packed install).

## Layout

| Path | Contents |
|------|----------|
| `typescript/` | ast-grep rules, `sgconfig.yml`, ESLint flat config, dependency-cruiser base |
| `python/` | shared Ruff base, AST guards, `perfgym-py` package metadata |
| `templates/gate/` | the generic `perfgym.toml`-driven gate engine, shims and pre-commit/CI templates |
| `templates/ci/` | reusable GitHub workflow callers and a Woodpecker caller (see below) |

## Lifecycle

```bash
perfgym init --stack auto        # scaffold packs + gate + .perfgym/manifest.toml
perfgym doctor                   # detect drift (exit 0 clean, 1 problems, 2 bad manifest)
perfgym update                   # preview what a newer perfgym would change
perfgym update --yes             # apply it
```

`.perfgym/manifest.toml` is the seam: it pins the pack versions and records one
sha256 per scaffolded file. `doctor` compares the pins/checksums with this
directory; `update` moves the project to the versions this perfgym ships.

### How `perfgym update` decides (three-way, hash based)

The manifest stores the base **hash**, not the old file contents, so update
classifies each file by comparing three hashes - base (manifest), local (disk),
source (this directory):

| base | local | source | meaning | action |
|------|-------|--------|---------|--------|
| = | = | != | upstream changed | update |
| = | != | = | local changed | keep local |
| = | != | != | both changed | conflict |
| - | - | any | new pack file | create |
| any | = | gone | upstream deleted, local clean | delete |
| any | != | gone | upstream deleted, local edited | conflict |

- Comparisons and hashes are LF-normalised, so a `core.autocrlf=true` checkout
  is not drift.
- A conflict never overwrites the local file: the upstream copy is written to
  `.perfgym/conflicts/<path>` and the manifest keeps the base pin until you
  merge by hand. There is no `--force` clobber.
- Deletions remove the file and its pin together (no orphans).
- The manifest is rewritten atomically (temp file + rename), sorted, and only
  after every managed file is on disk. A second run is a no-op.
- Exit codes: `0` clean/applied, `1` conflicts (never auto-applied), `2`
  missing or invalid manifest.

## CI caller templates

`templates/ci/manifest.json` declares the source -> destination mapping as
data. `perfgym init` writes each entry as a user-owned starter file (never
tracked in the manifest, never overwritten):

| Template | Destination | Purpose |
|----------|-------------|---------|
| `github-perfgym.yml` | `.github/workflows/perfgym.yml` | calls the reusable gate workflow |
| `woodpecker-perfgym.yml` | `.woodpecker.yml` | runs the gate as a Woodpecker step |
| `github-dependabot.yml` | `.github/dependabot.yml` | opens bump PRs for the npm + pip pins (see below) |

The reusable workflow itself is `.github/workflows/perfgym-gate.yml`
(`workflow_call`): consumers call it with `perfgym.toml` and a base ref instead
of re-inventing the wired-up job. Add a new caller by dropping the file into
`templates/ci/` and adding one mapping entry - no code or doc edit.

### Validating the GitHub caller (pending human evidence)

A real reusable-workflow run needs a pushed branch, which the shipping agent
must not create. To produce the evidence:

1. Push a branch with this caller and open a PR in a consumer repo that has
   `perfgym.toml` + `perfgym_gate.py` from `perfgym init --stack <stack>`.
2. Confirm `.github/workflows/perfgym.yml` appears in the PR checks and that
   its job is the `perfgym-gate` job of `perfgym-gate.yml` (the log shows the
   `workflow_call` inputs `base-ref` and `config`).
3. Seed one violation on the branch, confirm the check goes red, then remove
   it and confirm green. Link both run URLs in the PR.

## Pin bumps and rollback

PerfGym pins live in two places, and they have two different owners:

| Pin | Where | Bumped by |
|-----|-------|-----------|
| pack + gate versions | `.perfgym/manifest.toml` (`[packs]`) | `perfgym update` |
| published package versions | `package.json` (npm), `requirements.txt` / `pyproject.toml` (pip) | Dependabot (`.github/dependabot.yml`) |

`perfgym doctor` verifies both. The pack pins are compared with the pack
sources this install ships. The dependency pins are compared with the local
release-train versions (`perfgym`, `@perfgym/eslint-config`,
`@perfgym/eslint-plugin-perfgym`, `perfgym-py`) and, only with
`perfgym doctor --registry`, with the published npm/PyPI versions. The
registry lookup is best-effort: offline, a timeout or an unpublished package
is reported as unavailable, never as a problem.

### The bump loop

```bash
# 1. Dependabot (or a human) bumps a pin and opens a PR.
git checkout -b dependabot/npm_and_yarn/perfgym-eslint-config-0.2.0

# 2. Reproduce the PR locally: edit the pin exactly as the PR does.
#    npm: "^0.1.0" -> "^0.2.0" in package.json
#    pip: "perfgym-py==0.1.0" -> "perfgym-py==0.2.0" in requirements.txt

# 3. Check the pin and the packs together.
perfgym doctor                 # offline: local release-train versions
perfgym doctor --registry      # optional: also npm/PyPI (best-effort)

# 4. If the perfgym CLI itself moved, reconcile the scaffolded pack files.
perfgym update --yes
perfgym doctor                 # must be 0 problems
bash scripts/gate-ts.sh         # gate must stay green (gate-py.sh / gate.sh)
```

A pin is red when it is held back (`outdated-pin`: the newest known version
is outside the range) or cannot be satisfied (`unknown-pin`: no known version
matches). A pin newer than everything this install knows is reported as
`ahead`, not as a problem, because only a registry can prove whether it
exists.

### Rollback

Use this when a bump breaks the gate, doctor, or the build. Roll back the
pin first, then the generated manifest, then re-verify.

```bash
# 1. Restore the previous pin (the pre-bump commit is the source of truth).
git revert --no-edit <bump-commit>
#    or, file by file: only check out paths that exist in the good commit,
#    otherwise `git checkout` fails on the absent ones.
for file in package.json requirements.txt pyproject.toml; do
  git cat-file -e "<good-commit>:$file" 2>/dev/null && git checkout <good-commit> -- "$file"
done

# 2. Reinstall before regenerating: `perfgym update` re-pins to the packs of
#    the CLI that RUNS it, not to the tree it edits. If the bump included the
#    CLI, the restored pin means nothing until the CLI is restored too.
pnpm install            # or: npm ci / pip install -r requirements.txt
perfgym --version       # must be the restored version

# 3. Regenerate the manifest with the restored CLI instead of editing it.
perfgym update --yes
git diff -- .perfgym/manifest.toml

# 4. Re-run the same checks the bump PR had to pass.
perfgym doctor                        # 0 problems
bash scripts/gate-ts.sh                # green (gate-py.sh / gate.sh)
```

If the manifest still shows the bumped pins after `perfgym update --yes`,
the CLI was not reinstalled (step 2): `perfgym` is still the bumped version.
Reinstall it and repeat step 3.

If `perfgym update --yes` reports a conflict, the local pack file was edited
after scaffolding: merge the upstream copy from `.perfgym/conflicts/<path>`
by hand, then re-run doctor and the gate. Never hand-edit
`.perfgym/manifest.toml`; regenerate it with `perfgym update`.

For a bad *published* release (not a pin): deprecate the npm version or yank
the PyPI release, publish a patch, and bump the pin again. Never unpublish.

