# @perfgym/eslint-plugin-perfgym

PerfGym's ESLint rules. They translate the `perfgym:typescript-lint` pack patterns
into native ESLint rules and add the `no-comments` style rule from the Vela
Batch 1+2 pattern set.

## Install

```bash
pnpm add -D eslint @perfgym/eslint-plugin-perfgym
```

## Usage

Flat config:

```js
import perfgym from "@perfgym/eslint-plugin-perfgym";

export default [
  perfgym.configs.recommended,
  {
    rules: {
      "perfgym/no-comments": ["error", { allow: ["^eslint-", "^@ts-"] }],
    },
  },
];
```

## Rules

| Rule | Pack rule | Default | What it flags |
|------|-----------|---------|---------------|
| `perfgym/no-comments` | Vela Batch 1+2 | `error` | Any comment, except allowed tooling pragmas |
| `perfgym/empty-catch` | `ts-empty-catch` | `error` | Empty `catch` blocks |
| `perfgym/single-owner` | `ts-single-owner` | `error` | `export let` / `export var` mutable bindings |
| `perfgym/env-read` | `ts-env-read` | `warn` | Direct `process.env` reads outside config boundaries |
| `perfgym/raw-fetch` | `ts-raw-fetch` | `warn` | Raw `fetch()` outside API/client/transport boundaries |

`ts-hooks-in-callback` is not duplicated here: the `expo` preset wires
`eslint-plugin-react-hooks` (`rules-of-hooks`) instead.

### Options

- `no-comments`: `{ allow?: string[] }` - regular expressions tested against the
  trimmed comment text (after `//`, `/* */` or `#!`). Defaults allow ESLint
  directives, `@ts-*` pragmas, prettier/coverage ignores, `@perfgym` pragmas,
  `global(s)` directives, reference directives and shebangs.
- `env-read`: `{ allowPaths?: string[] }` - path globs. Default:
  `["**/config/**", "**/env/**"]`.
- `raw-fetch`: `{ allowPaths?: string[] }` - path globs. Default:
  `["**/api/**", "**/client/**", "**/transport/**"]`.

## License

MIT
