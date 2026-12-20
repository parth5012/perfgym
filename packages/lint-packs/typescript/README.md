# PerfGym TypeScript Lint Pack (`perfgym:typescript-lint`)

Copy-paste v0 lint pack for TypeScript and React projects: ast-grep rules, a PerfGym preset extending `perfgym:typescript-perf`, an ESLint flat-config template, and a dependency-cruiser boundary base.

## Files in this pack

| File | Purpose |
|------|---------|
| `sgconfig.yml` + `rules/*.yml` | Native `ast-grep scan` preset (`perfgym:typescript-lint`) |
| `preset.yaml` | PerfGym `@perfgym/linter` preset YAML (`extends: ["perfgym:typescript-perf"]`) |
| `eslint.config.mjs` | ESLint flat-config template (ESLint 9/10 + `typescript-eslint`) |
| `.dependency-cruiser.cjs` | Layered boundary & cycle-free module rules |
| `manifest.json` | Machine-readable rule IDs and template map |

## Stable Rule IDs

Each `.yml` file defines a primary `.ts` rule ID (`ts-*`) and a `.tsx` sibling (`ts-*-tsx`):

| Rule ID | Severity | Language | ast-grep CLI (`sgconfig.yml`) | PerfGym preset (`preset.yaml`) |
|---------|----------|----------|-------------------------------|--------------------------------|
| `ts-single-owner` | `error` | TS / TSX | `export let` / `export var` mutable bindings | `export let` mutable bindings |
| `ts-env-read` | `warning` | TS / TSX | Direct `process.env.*` outside `**/config/**`, `**/env/**` | Global `process.env.*` (no path ignores in v0) |
| `ts-hooks-in-callback` | `error` | TSX / TS | `use*` hooks inside callbacks (excluding `memo`/`forwardRef` components), `if`, or loops (`for`/`while`/`do`) | `useEffect(...)` inside `if` / loops |
| `ts-empty-catch` | `error` | TS / TSX | Empty `catch` blocks (bound and optional) | `try { ... } catch (err) {}` |
| `ts-raw-fetch` | `warning` | TS / TSX | Raw `fetch(...)` outside `**/api/**`, `**/client/**`, `**/transport/**` | Global `fetch(...)` (no path ignores in v0) |

## Copy-paste usage

Install the tools expected by this pack in your consumer repository (`ast-grep`, `eslint`, `@eslint/js`, `globals`, `typescript-eslint`, `dependency-cruiser`), and inspect existing config files before copying so you do not overwrite local settings:

```bash
# 1. Point PACK_DIR at your PerfGym checkout (or node_modules/perfgym/packages/lint-packs/typescript)
PACK_DIR=/path/to/perfgym/packages/lint-packs/typescript

# 2. Copy rules (use cp -i / merge manually if eslint.config.mjs or .dependency-cruiser.cjs already exists)
cp -r "$PACK_DIR/sgconfig.yml" "$PACK_DIR/rules" .
cp -i "$PACK_DIR/eslint.config.mjs" .
cp -i "$PACK_DIR/.dependency-cruiser.cjs" .

# 3. Optional: merge rules from "$PACK_DIR/preset.yaml" into your .perfgym.yaml `rules:`
#    (built-in CLI `extends:` registers `perfgym:typescript-perf`; pass `preset.yaml` directly to `resolveRules({ presets })`).

# 4. Run the three checks
ast-grep scan -c sgconfig.yml src
npx eslint src
npx dependency-cruiser src --config .dependency-cruiser.cjs
```

### ast-grep binary notes (pnpm 11, Windows)

- pnpm 10+ blocks dependency build scripts by default. Approve `@ast-grep/cli`
  (`allowBuilds` in `pnpm-workspace.yaml`, or `pnpm approve-builds`) and run
  `pnpm rebuild @ast-grep/cli` so the native binary is linked.
- The Python gate engine executes `ast-grep` with `subprocess`. On Windows the
  pnpm `.bin` entries are shell/CMD shims that Python cannot execute: put the
  directory that holds `ast-grep.exe` (`node_modules/@ast-grep/cli`) on `PATH`
  before running `scripts/gate.sh`.

## Published ESLint packages

The ESLint flat-config template and the dependency-cruiser base are also published as npm packages (shared release train, `@perfgym` scope):

- `@perfgym/eslint-config` - flat presets `base`, `node`, `expo`, plus `@perfgym/eslint-config/depcruise/base.json`
- `@perfgym/eslint-plugin-perfgym` - native ESLint rules translated from this pack (`empty-catch`, `single-owner`, `env-read`, `raw-fetch`) and the `no-comments` style rule
