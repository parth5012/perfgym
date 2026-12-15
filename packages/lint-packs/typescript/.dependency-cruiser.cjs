/**
 * PerfGym TypeScript dependency-cruiser base config (`perfgym:typescript-lint`).
 * Enforces acyclic modules and unidirectional layered boundaries:
 *   shared/utils -> (no features/domain/infra/ui)
 *   domain/core  -> shared/utils only (no infra/adapters/ui/routes)
 *   app/features -> domain, shared, infra, ui
 */
/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "no-circular",
      severity: "error",
      comment: "Circular dependencies create hidden initialization order bugs.",
      from: {},
      to: {
        circular: true,
      },
    },
    {
      name: "domain-no-infra-or-ui",
      severity: "error",
      comment: "Domain modules must stay pure and not depend on infra, adapters, UI, routes, features, or app.",
      from: {
        path: "(^|/)domain(/|$)|(^|/)core(/|$)",
      },
      to: {
        path: "(^|/)infra(/|$)|(^|/)adapters(/|$)|(^|/)ui(/|$)|(^|/)routes(/|$)|(^|/)features(/|$)|(^|/)app(/|$)",
      },
    },
    {
      name: "shared-no-upper-layers",
      severity: "error",
      comment: "Shared/util helpers must not import domain, features, infra, UI, or app entrypoints.",
      from: {
        path: "(^|/)shared(/|$)|(^|/)utils(/|$)",
      },
      to: {
        path: "(^|/)domain(/|$)|(^|/)features(/|$)|(^|/)infra(/|$)|(^|/)ui(/|$)|(^|/)app(/|$)",
      },
    },
    {
      name: "no-orphans",
      severity: "warn",
      comment: "Orphan modules are likely dead code unless they are entrypoints or tests.",
      from: {
        orphan: true,
        pathNot: [
          "(^|/)\\.[^/]+\\.(js|cjs|mjs|ts)$",
          "\\.d\\.ts$",
          "(^|/)index\\.(ts|tsx|js|jsx)$",
          "\\.(test|spec)\\.(ts|tsx|js|jsx)$",
        ],
      },
      to: {},
    },
  ],
  options: {
    doNotFollow: {
      path: ["(^|/)(node_modules|dist|build|coverage)(/|$)"],
    },
    tsPreCompilationDeps: true,
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "require", "node", "default"],
      mainFields: ["module", "main", "types", "typings"],
    },
  },
};
