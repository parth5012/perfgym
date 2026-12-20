import path from "node:path";

/**
 * Minimal POSIX-style glob matcher for rule allowlists.
 *
 * Supports `*` (one path segment), `**` (any number of segments, including
 * none) and `?` (one non-separator character).
 */
export function globToRegExp(glob: string): RegExp {
  let source = "";
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index];
    if (char === "*") {
      if (glob[index + 1] === "*") {
        index += 1;
        if (glob[index + 1] === "/") {
          index += 1;
          source += "(?:.*/)?";
        } else {
          source += ".*";
        }
      } else {
        source += "[^/]*";
      }
    } else if (char === "?") {
      source += "[^/]";
    } else if ("\\^$.|+()[]{}".includes(char)) {
      source += `\\${char}`;
    } else {
      source += char;
    }
  }
  return new RegExp(`^${source}$`);
}

export function toPosixPath(filePath: string): string {
  return filePath.replace(/\\/g, "/");
}

/**
 * Resolves `filePath` against `root` and returns the POSIX path relative to
 * the project root, or an empty string when the file lives outside it.
 * Anchoring to the root keeps an ancestor directory named `config`, `env`,
 * `api`, `client` or `transport` from disabling a rule project-wide.
 */
export function toProjectRelativePath(filePath: string, root?: string): string {
  if (!root) {
    return toPosixPath(filePath);
  }
  const absolute = path.isAbsolute(filePath) ? filePath : path.resolve(root, filePath);
  const relative = path.relative(root, absolute);
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
    return "";
  }
  return toPosixPath(relative);
}

export function matchesAnyPath(filePath: string, patterns: readonly string[], root?: string): boolean {
  if (!filePath || filePath === "<text>" || filePath === "<input>") {
    return false;
  }
  const relative = toProjectRelativePath(filePath, root);
  if (!relative) {
    return false;
  }
  return patterns.some((pattern) => globToRegExp(pattern).test(relative));
}
