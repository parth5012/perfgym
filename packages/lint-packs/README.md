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

