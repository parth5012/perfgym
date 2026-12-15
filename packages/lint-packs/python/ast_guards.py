"""PerfGym Python AST guard helpers (perfgym:python-lint).

Lightweight, stdlib-only AST guards translated from Vela patterns:
  - py-commit-outside-owner: session/tx .commit() calls outside session owner modules
  - py-db-call-in-loop: DB/ORM/session I/O calls nested inside loops (N+1 hazard)
  - py-env-access: direct os.environ / os.getenv reads outside config modules
"""

from __future__ import annotations

import argparse
import ast
import errno
import json
import sys
from collections.abc import Iterable, Sequence
from dataclasses import asdict, dataclass
from pathlib import Path, PurePosixPath

DEFAULT_OWNER_PATH_PARTS: tuple[str, ...] = ("db/session.py", "session.py", "uow.py")
DEFAULT_ENV_PATH_PARTS: tuple[str, ...] = ("config.py", "settings.py", "env.py", "config/")

COMMIT_RECEIVER_HINTS: frozenset[str] = frozenset({"session", "db", "tx", "uow", "conn", "connection"})
DB_CALL_RECEIVER_HINTS: frozenset[str] = frozenset({"session", "db", "tx", "repo", "repository", "cursor", "conn"})
DB_CALL_METHODS: frozenset[str] = frozenset(
    {
        "execute",
        "scalars",
        "scalar",
        "query",
        "get",
        "find",
        "find_one",
        "fetch",
        "fetchone",
        "fetchall",
        "add",
        "flush",
        "commit",
    }
)
COMP_NODE_TYPES = (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)


@dataclass(frozen=True)
class GuardViolation:
    """Single deterministic AST guard finding."""

    rule_id: str
    severity: str
    file: str
    line: int
    column: int
    message: str

    def to_dict(self) -> dict[str, object]:
        return asdict(self)


def _normalise_path(file_path: str) -> str:
    return file_path.replace(chr(92), "/")


def _matches_boundary_pattern(file_path: str, patterns: Sequence[str]) -> bool:
    """Match file or directory boundary patterns at path-segment boundaries only."""
    norm = _normalise_path(file_path).lstrip("./")
    if not norm:
        return False
    parent_parts = PurePosixPath(norm).parts[:-1]
    for raw_pattern in patterns:
        pattern = _normalise_path(raw_pattern).lstrip("./")
        if pattern.endswith("/"):
            dir_name = pattern.strip("/")
            if dir_name and dir_name in parent_parts:
                return True
        elif norm == pattern or norm.endswith(f"/{pattern}"):
            return True
    return False


def _attr_root_name(node: ast.AST) -> str | None:
    cur = node
    while isinstance(cur, ast.Attribute):
        cur = cur.value
    if isinstance(cur, ast.Name):
        return cur.id
    return None


def _call_target_parts(call: ast.Call) -> tuple[str | None, str | None]:
    """Return (root_name, method_name) for attr calls like `session.execute(...)`."""
    func = call.func
    if isinstance(func, ast.Attribute):
        return _attr_root_name(func.value), func.attr
    if isinstance(func, ast.Name):
        return None, func.id
    return None, None


def _has_db_receiver(call: ast.Call, hints: frozenset[str]) -> bool:
    root, _ = _call_target_parts(call)
    if root is None:
        return False
    if root.lower() in hints:
        return True
    if isinstance(call.func, ast.Attribute) and isinstance(call.func.value, ast.Attribute):
        return call.func.value.attr.lower() in hints
    return False


def _is_db_call(call: ast.Call) -> bool:
    _, method = _call_target_parts(call)
    return method in DB_CALL_METHODS and _has_db_receiver(call, DB_CALL_RECEIVER_HINTS)


def _is_commit_call(call: ast.Call) -> bool:
    _, method = _call_target_parts(call)
    return method == "commit" and _has_db_receiver(call, COMMIT_RECEIVER_HINTS)


def check_commit_outside_owner(
    tree: ast.AST,
    file_path: str,
    owner_paths: Sequence[str] = DEFAULT_OWNER_PATH_PARTS,
) -> list[GuardViolation]:
    """Flag `.commit()` calls on DB/session handles outside owner modules."""
    if _matches_boundary_pattern(file_path, owner_paths):
        return []
    violations: list[GuardViolation] = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Call) and _is_commit_call(node):
            violations.append(
                GuardViolation(
                    rule_id="py-commit-outside-owner",
                    severity="error",
                    file=file_path,
                    line=node.lineno,
                    column=node.col_offset + 1,
                    message="Database commit() called outside session owner module (e.g. db/session.py).",
                )
            )
    return violations


class _DbLoopVisitor:
    """Walk AST scopes while distinguishing loop-evaluated vs pre-loop iterables."""

    def __init__(self, file_path: str) -> None:
        self.file_path = file_path
        self.violations: list[GuardViolation] = []
        self._seen: set[tuple[int, int]] = set()

    def _record_call(self, node: ast.Call) -> None:
        if not _is_db_call(node):
            return
        pos = (node.lineno, node.col_offset)
        if pos in self._seen:
            return
        self._seen.add(pos)
        self.violations.append(
            GuardViolation(
                rule_id="py-db-call-in-loop",
                severity="error",
                file=self.file_path,
                line=node.lineno,
                column=node.col_offset + 1,
                message="Database call inside loop causes N+1 queries; batch outside the loop.",
            )
        )

    def _visit_comprehension(
        self,
        node: ast.ListComp | ast.SetComp | ast.DictComp | ast.GeneratorExp,
        in_loop: bool,
    ) -> None:
        for idx, gen in enumerate(node.generators):
            self.visit(gen.iter, in_loop if idx == 0 else True)
            self.visit(gen.target, True)
            for cond in gen.ifs:
                self.visit(cond, True)
        if isinstance(node, ast.DictComp):
            self.visit(node.key, True)
            self.visit(node.value, True)
        else:
            self.visit(node.elt, True)

    def visit(self, node: ast.AST, in_loop: bool) -> None:
        if isinstance(node, (ast.For, ast.AsyncFor)):
            self.visit(node.iter, in_loop)
            self.visit(node.target, True)
            for stmt in (*node.body, *node.orelse):
                self.visit(stmt, True)
            return
        if isinstance(node, ast.While):
            self.visit(node.test, True)
            for stmt in (*node.body, *node.orelse):
                self.visit(stmt, True)
            return
        if isinstance(node, COMP_NODE_TYPES):
            self._visit_comprehension(node, in_loop)
            return
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            for child in ast.iter_child_nodes(node):
                self.visit(child, False)
            return
        if in_loop and isinstance(node, ast.Call):
            self._record_call(node)
        for child in ast.iter_child_nodes(node):
            self.visit(child, in_loop)


def check_db_call_in_loop(tree: ast.AST, file_path: str) -> list[GuardViolation]:
    """Flag DB/session I/O calls executed inside loops and comprehensions."""
    visitor = _DbLoopVisitor(file_path)
    visitor.visit(tree, False)
    return visitor.violations


def _collect_env_aliases(tree: ast.AST) -> tuple[set[str], set[str], set[str]]:
    os_aliases: set[str] = {"os"}
    environ_aliases: set[str] = set()
    getenv_aliases: set[str] = {"getenv"}

    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name == "os":
                    os_aliases.add(alias.asname or "os")
        elif isinstance(node, ast.ImportFrom) and node.module == "os":
            for alias in node.names:
                local = alias.asname or alias.name
                if alias.name == "environ":
                    environ_aliases.add(local)
                elif alias.name == "getenv":
                    getenv_aliases.add(local)
    return os_aliases, environ_aliases, getenv_aliases


def _is_env_node(
    node: ast.AST,
    os_aliases: set[str],
    environ_aliases: set[str],
    getenv_aliases: set[str],
) -> bool:
    if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name):
        return node.value.id in os_aliases and node.attr in {"environ", "getenv"}
    if isinstance(node, ast.Call) and isinstance(node.func, ast.Name):
        return node.func.id in getenv_aliases
    if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load):
        return node.id in environ_aliases
    return False


def check_env_access(
    tree: ast.AST,
    file_path: str,
    config_paths: Sequence[str] = DEFAULT_ENV_PATH_PARTS,
) -> list[GuardViolation]:
    """Flag direct os.environ / os.getenv access outside config/settings modules."""
    if _matches_boundary_pattern(file_path, config_paths):
        return []

    os_aliases, environ_aliases, getenv_aliases = _collect_env_aliases(tree)
    violations: list[GuardViolation] = []
    seen_positions: set[tuple[int, int]] = set()

    for node in ast.walk(tree):
        if _is_env_node(node, os_aliases, environ_aliases, getenv_aliases):
            pos = (node.lineno, node.col_offset)
            if pos not in seen_positions:
                seen_positions.add(pos)
                violations.append(
                    GuardViolation(
                        rule_id="py-env-access",
                        severity="warning",
                        file=file_path,
                        line=node.lineno,
                        column=node.col_offset + 1,
                        message="Direct environment read outside config module; inject typed settings instead.",
                    )
                )
    return violations


def scan_source(
    source: str,
    file_path: str = "<memory>",
    *,
    owner_paths: Sequence[str] = DEFAULT_OWNER_PATH_PARTS,
    config_paths: Sequence[str] = DEFAULT_ENV_PATH_PARTS,
) -> list[GuardViolation]:
    """Parse Python source and run all PerfGym Python AST guards."""
    tree = ast.parse(source, filename=file_path)
    violations = [
        *check_commit_outside_owner(tree, file_path, owner_paths=owner_paths),
        *check_db_call_in_loop(tree, file_path),
        *check_env_access(tree, file_path, config_paths=config_paths),
    ]
    violations.sort(key=lambda v: (v.file, v.line, v.column, v.rule_id))
    return violations


def scan_file(
    path: str | Path,
    *,
    owner_paths: Sequence[str] = DEFAULT_OWNER_PATH_PARTS,
    config_paths: Sequence[str] = DEFAULT_ENV_PATH_PARTS,
) -> list[GuardViolation]:
    file_path = Path(path)
    source = file_path.read_text(encoding="utf-8")
    return scan_source(
        source,
        str(file_path),
        owner_paths=owner_paths,
        config_paths=config_paths,
    )


def _iter_python_files(paths: Iterable[str | Path]) -> list[Path]:
    files: list[Path] = []
    for raw in paths:
        p = Path(raw)
        if not p.exists():
            raise FileNotFoundError(errno.ENOENT, "No such file or directory", str(p))
        if p.is_file():
            if p.suffix == ".py":
                files.append(p)
        elif p.is_dir():
            files.extend(sorted(f for f in p.rglob("*.py") if "__pycache__" not in f.parts))
    return files


def scan_paths(
    paths: Sequence[str | Path],
    *,
    owner_paths: Sequence[str] = DEFAULT_OWNER_PATH_PARTS,
    config_paths: Sequence[str] = DEFAULT_ENV_PATH_PARTS,
) -> list[GuardViolation]:
    violations: list[GuardViolation] = []
    for file_path in _iter_python_files(paths):
        violations.extend(
            scan_file(file_path, owner_paths=owner_paths, config_paths=config_paths)
        )
    violations.sort(key=lambda v: (v.file, v.line, v.column, v.rule_id))
    return violations


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="PerfGym Python AST guard scanner")
    parser.add_argument("paths", nargs="+", help="Python files or directories to scan")
    parser.add_argument("--format", choices=["json", "text"], default="text")
    args = parser.parse_args(list(argv) if argv is not None else None)

    try:
        violations = scan_paths(args.paths)
    except (OSError, SyntaxError, UnicodeDecodeError) as exc:
        if args.format == "json":
            print(json.dumps({"error": str(exc)}))
        else:
            print(f"error: {exc}", file=sys.stderr)
        return 2

    if args.format == "json":
        print(json.dumps([v.to_dict() for v in violations], indent=2))
    else:
        for v in violations:
            print(f"{v.file}:{v.line}:{v.column} [{v.severity}] {v.rule_id}: {v.message}")
    return 1 if any(v.severity == "error" for v in violations) else 0


if __name__ == "__main__":
    raise SystemExit(main())
