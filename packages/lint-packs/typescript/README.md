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

| Rule ID | Severity | Language | What it catches | Source pattern |
|---------|----------|----------|-----------------|----------------|
| `ts-single-owner` | `error` | TypeScript | `export let` / `export var` mutable module bindings | Vela `single-owner` |
| `ts-env-read` | `warning` | TypeScript | Direct `process.env.*` outside `**/config/**` and `**/env/**` | Vela `env-read` |
| `ts-hooks-in-callback` | `error` | Tsx | React `use*` hooks inside callbacks, `if`, or loops | Vela `hooks-in-callback` |
| `ts-empty-catch` | `error` | TypeScript | Empty `catch` blocks swallowing errors | Vela `empty-catch` |
| `ts-raw-fetch` | `warning` | TypeScript | Raw `fetch(...)` outside `**/api/**`, `**/client/**`, `**/transport/**` | Vela `raw-fetch` |

## Copy-paste usage

```bash
# 1. Copy the pack files into your repo
cp -r packages/lint-packs/typescript/sgconfig.yml packages/lint-packs/typescript/rules .
cp packages/lint-packs/typescript/eslint.config.mjs .
cp packages/lint-packs/typescript/.dependency-cruiser.cjs .

# 2. Run the three checks
ast-grep scan -c sgconfig.yml src
npx eslint src
npx dependency-cruiser src --config .dependency-cruiser.cjs
```
