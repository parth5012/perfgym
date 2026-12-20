/**
 * Minimal POSIX-style glob matcher for rule allowlists.
 *
 * Supports `*` (one path segment), `**` (any number of segments, including
 * none) and `?` (one non-separator character). Patterns match against the
 * whole path or any suffix that starts at a segment boundary, so
 * `**\/config/**` matches `/app/src/config/env.ts`.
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
  return new RegExp(`(?:^|/)${source}$`);
}

export function toPosixPath(filePath: string): string {
  return filePath.replace(/\\/g, "/");
}

export function matchesAnyPath(filePath: string, patterns: readonly string[]): boolean {
  if (!filePath || filePath === "<text>" || filePath === "<input>") {
    return false;
  }
  const normalized = toPosixPath(filePath);
  return patterns.some((pattern) => globToRegExp(pattern).test(normalized));
}
