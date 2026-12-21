# @perfgym/eslint-config

PerfGym's ESLint flat-config presets for TypeScript projects, plus the
dependency-cruiser base config.

## Install

```bash
pnpm add -D eslint @perfgym/eslint-config
```

pnpm 11 ignores `pnpm.overrides` in `package.json`. Put pnpm settings such as
`overrides` and `allowBuilds` in `pnpm-workspace.yaml` instead (for example,
when pointing `@perfgym/eslint-plugin-perfgym` at a local tarball).

## Presets

| Subpath | Use for | Adds |
|---------|---------|------|
| `@perfgym/eslint-config/base` (or the package root) | Any TypeScript project | `@eslint/js` recommended, `typescript-eslint` recommended, PerfGym rules |
| `@perfgym/eslint-config/node` | Node services and CLIs | `base` + Node globals |
| `@perfgym/eslint-config/expo` | Expo / React Native apps | `base` + browser globals + JSX + `react-hooks` rules |

```js
import base from "@perfgym/eslint-config/base";

export default [
  ...base,
  {
    rules: {
      "perfgym/no-comments": "warn",
    },
  },
];
```

## dependency-cruiser

The layered-boundary base config ships as JSON and is importable through its
subpath:

```js
const config = require("@perfgym/eslint-config/depcruise/base.json");
module.exports = config;
```

Or point the CLI at the installed file:

```bash
npx depcruise src --config node_modules/@perfgym/eslint-config/depcruise/base.json
```

## Release

Policy: npm `@perfgym` scope, shared X.Y.Z across the release train,
`latest` dist-tag only, `workflow_dispatch` releases with npm provenance
(OIDC). The release workflow is `.github/workflows/release.yml`
(`publish_npm=true`); `scripts/check-eslint-package-versions.mjs` enforces the
shared version and `pnpm smoke:eslint-packages` proves the tarballs in a fresh
consumer.

Manual equivalent, if the workflow is unavailable (plugin first - the config
depends on it):

```bash
pnpm install
pnpm build
pnpm smoke:eslint-packages

mkdir -p npm-dist
pnpm --dir packages/eslint-plugin-perfgym pack --pack-destination "$PWD/npm-dist"
pnpm --dir packages/eslint-config pack --pack-destination "$PWD/npm-dist"

npm publish npm-dist/perfgym-eslint-plugin-perfgym-*.tgz --provenance --access public --tag latest
npm publish npm-dist/perfgym-eslint-config-*.tgz --provenance --access public --tag latest
```

Human steps before the first publish:

1. Create the `@perfgym` npm scope (owned) and configure npm trusted publishing
   for both package names, pointing at `parth5012/perfgym` and
   `.github/workflows/release.yml`.
2. Create the `npm` environment in GitHub if the repository does not have one.
3. Bump both package versions together and push the tag/release commit.
4. Run the Release workflow with `publish_npm=true`.
5. Record the registry links:
   - https://www.npmjs.com/package/@perfgym/eslint-config
   - https://www.npmjs.com/package/@perfgym/eslint-plugin-perfgym

Rollback: `npm deprecate` the bad version and publish a patch. Never unpublish.

## License

MIT
