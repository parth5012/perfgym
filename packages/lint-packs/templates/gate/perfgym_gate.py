#!/usr/bin/env python3
"""PerfGym Generic Gate Engine (parameterised by perfgym.toml).

Exit-code contract:
  0 — all gate steps passed and floors are monotonic
  1 — lint/gate findings or monotonic floor regression
  2 — misconfiguration (missing/invalid perfgym.toml, invalid step, bad CLI args)
"""

from __future__ import annotations

import argparse
import json
import re
import shlex
import shutil
import subprocess
import sys
import tomllib
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

EXIT_PASS = 0
EXIT_FINDINGS = 1
EXIT_CONFIG_ERROR = 2

VALID_STEP_KINDS = frozenset({"command", "ruff", "ast-grep", "python-ast", "perfgym-lint"})
HUNK_RE = re.compile(r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@")


class GateConfigError(Exception):
    """Raised when perfgym.toml or floors configuration is invalid (exit 2)."""


@dataclass(frozen=True)
class StepResult:
    name: str
    kind: str
    passed: bool
    exit_code: int
    findings: int
    summary: str


@dataclass(frozen=True)
class GateReport:
    passed: bool
    exit_code: int
    config_path: str
    floor_errors: list[str]
    steps: list[StepResult]


def _run_argv(argv: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
    try:
        return subprocess.run(argv, cwd=cwd, capture_output=True, text=True, check=False)  # noqa: S603
    except OSError as exc:
        if isinstance(exc, FileNotFoundError) and argv[0] == "ast-grep":
            msg = (
                "ast-grep was not found on PATH. Install @ast-grep/cli as a devDependency "
                "and put the directory holding ast-grep.exe on PATH "
                "(pnpm .bin shims are shell scripts that Python subprocess cannot execute on Windows)."
            )
            raise GateConfigError(msg) from exc
        msg = f"Failed to execute {argv[0]!r}: {exc}"
        raise GateConfigError(msg) from exc


def _load_toml(path: Path) -> dict[str, Any]:
    try:
        raw = path.read_text(encoding="utf-8")
    except OSError as exc:
        msg = f"Unable to read config file {path}: {exc}"
        raise GateConfigError(msg) from exc
    try:
        data = tomllib.loads(raw)
    except tomllib.TOMLDecodeError as exc:
        msg = f"Invalid TOML in {path}: {exc}"
        raise GateConfigError(msg) from exc
    if not isinstance(data, dict):
        msg = f"Expected TOML table at root of {path}"
        raise GateConfigError(msg)
    return data


def _extract_numeric_map(raw: Any, source_label: str) -> dict[str, float]:
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        msg = f"Invalid {source_label}: expected a table of numeric floors."
        raise GateConfigError(msg)
    out: dict[str, float] = {}
    for k, v in raw.items():
        if isinstance(v, bool) or not isinstance(v, (int, float)):
            msg = f"Invalid floor '{k}' in {source_label}: expected number, got {type(v).__name__}."
            raise GateConfigError(msg)
        out[str(k)] = float(v)
    return out


def _parse_external_floors(path: Path, rel_label: str) -> dict[str, float]:
    if path.suffix == ".json":
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            msg = f"Invalid JSON in floors_file {rel_label}: {exc}"
            raise GateConfigError(msg) from exc
        return _extract_numeric_map(raw, rel_label)
    return _extract_numeric_map(_load_toml(path), rel_label)


def _load_floors_data(project_root: Path, config: dict[str, Any]) -> tuple[dict[str, float], Path | None]:
    floors = _extract_numeric_map(config.get("floors"), "[floors]")
    gate_section = config.get("gate", {})
    if gate_section is not None and not isinstance(gate_section, dict):
        msg = "Invalid [gate]: expected a table."
        raise GateConfigError(msg)

    floors_file_rel = gate_section.get("floors_file") if isinstance(gate_section, dict) else None
    if floors_file_rel is None:
        return floors, None
    if not isinstance(floors_file_rel, str) or not floors_file_rel.strip():
        msg = "Invalid gate.floors_file: expected non-empty path string."
        raise GateConfigError(msg)

    floors_path = (project_root / floors_file_rel).resolve()
    if not floors_path.exists():
        msg = f"Missing gate.floors_file: {floors_file_rel}"
        raise GateConfigError(msg)
    floors.update(_parse_external_floors(floors_path, floors_file_rel))
    return floors, floors_path


def _git_repo_rel_prefix(project_root: Path) -> str:
    res = _run_argv(["git", "rev-parse", "--show-prefix"], project_root)
    if res.returncode != 0:
        return ""
    return res.stdout.strip()


def _git_show_file(project_root: Path, root_rel_path: str, ref: str = "HEAD") -> str | None:
    norm_rel = _rel_to_project_root(root_rel_path, project_root)
    if norm_rel is None:
        return None
    prefix = _git_repo_rel_prefix(project_root)
    repo_rel = f"{prefix}{norm_rel}"
    res = _run_argv(["git", "show", f"{ref}:{repo_rel}"], project_root)
    return res.stdout if res.returncode == 0 else None


def _parse_floors_text(raw_text: str, is_json: bool, nested_key: str | None = None) -> dict[str, float]:
    try:
        parsed = json.loads(raw_text) if is_json else tomllib.loads(raw_text)
    except (json.JSONDecodeError, tomllib.TOMLDecodeError) as exc:
        msg = f"Invalid committed floors config at base ref: {exc}"
        raise GateConfigError(msg) from exc
    if not isinstance(parsed, dict):
        return {}
    target = parsed.get(nested_key, {}) if nested_key else parsed
    if not isinstance(target, dict):
        return {}
    return {
        str(k): float(v)
        for k, v in target.items()
        if not isinstance(v, bool) and isinstance(v, (int, float))
    }


def _committed_floors_file_rel(head_toml: str) -> str | None:
    try:
        parsed = tomllib.loads(head_toml)
    except tomllib.TOMLDecodeError:
        return None
    if not isinstance(parsed, dict):
        return None
    gate = parsed.get("gate")
    if not isinstance(gate, dict):
        return None
    rel = gate.get("floors_file")
    return rel.strip() if isinstance(rel, str) and rel.strip() else None


def _resolve_floors_rel(project_root: Path, floors_file_path: Path | None) -> str | None:
    if floors_file_path is None:
        return None
    try:
        return floors_file_path.relative_to(project_root.resolve()).as_posix()
    except ValueError:
        return floors_file_path.name


def _load_committed_floors(
    project_root: Path,
    config_rel: str,
    floors_file_path: Path | None,
    base_ref: str,
) -> dict[str, float]:
    committed_floors: dict[str, float] = {}
    head_toml = _git_show_file(project_root, config_rel, base_ref)
    if head_toml is not None:
        committed_floors.update(_parse_floors_text(head_toml, is_json=False, nested_key="floors"))

    candidate_rels = [
        rel
        for rel in (
            _committed_floors_file_rel(head_toml) if head_toml is not None else None,
            _resolve_floors_rel(project_root, floors_file_path),
        )
        if rel is not None
    ]
    for rel_floors in dict.fromkeys(candidate_rels):
        head_ext = _git_show_file(project_root, rel_floors, base_ref)
        if head_ext is not None:
            committed_floors.update(_parse_floors_text(head_ext, is_json=rel_floors.endswith(".json")))
    return committed_floors


def _check_monotonic_floors(
    project_root: Path,
    config_rel: str,
    current_floors: dict[str, float],
    floors_file_path: Path | None,
    base_ref: str,
) -> list[str]:
    if not _verify_base_ref(project_root, base_ref, allow_non_git_head=True):
        return []
    committed_floors = _load_committed_floors(project_root, config_rel, floors_file_path, base_ref)
    errors: list[str] = []
    for key, prev_val in sorted(committed_floors.items()):
        if key not in current_floors:
            errors.append(f"Monotonic floor '{key}' removed (was {prev_val}).")
        elif current_floors[key] < prev_val:
            errors.append(f"Monotonic floor '{key}' lowered: {current_floors[key]} < committed {prev_val}.")
    return errors


def _parse_diff_hunks(diff_stdout: str) -> dict[str, set[int]]:
    changed: dict[str, set[int]] = {}
    current_file: str | None = None
    for line in diff_stdout.splitlines():
        if line.startswith("+++ b/"):
            current_file = line[6:].strip()
            changed.setdefault(current_file, set())
        elif line.startswith("@@ ") and current_file is not None:
            m = HUNK_RE.match(line)
            if m:
                start = int(m.group(1))
                count = int(m.group(2)) if m.group(2) is not None else 1
                if count > 0:
                    changed[current_file].update(range(start, start + count))
    return changed


def _verify_base_ref(project_root: Path, base_ref: str, *, allow_non_git_head: bool = False) -> bool:
    """Return True if base_ref resolves, False if unborn HEAD (or non-git HEAD if allowed), else raise."""
    verify = _run_argv(["git", "rev-parse", "--verify", "--quiet", f"{base_ref}^{{commit}}"], project_root)
    if verify.returncode == 0:
        return True
    if base_ref == "HEAD":
        is_git = _run_argv(["git", "rev-parse", "--is-inside-work-tree"], project_root)
        if is_git.returncode == 0 or allow_non_git_head:
            return False
    msg = f"Invalid or missing git --base-ref {base_ref!r}."
    raise GateConfigError(msg)


def _changed_lines_map(project_root: Path, base_ref: str) -> dict[str, set[int]]:
    """Collect 1-based added/modified line numbers from git diff vs base_ref + untracked."""
    has_ref = _verify_base_ref(project_root, base_ref)
    diff_args = (
        ["git", "diff", "--relative", "--unified=0", "--no-color", base_ref]
        if has_ref
        else ["git", "diff", "--relative", "--cached", "--unified=0", "--no-color"]
    )
    diff_res = _run_argv(diff_args, project_root)
    if diff_res.returncode != 0:
        msg = f"git diff failed for --base-ref {base_ref!r}: {diff_res.stderr.strip()}"
        raise GateConfigError(msg)
    changed = _parse_diff_hunks(diff_res.stdout)

    untracked = _run_argv(["git", "ls-files", "--others", "--exclude-standard"], project_root)
    for rel in untracked.stdout.splitlines():
        rel_clean = rel.strip()
        if not rel_clean:
            continue
        full = project_root / rel_clean
        if full.is_file():
            try:
                line_count = len(full.read_text(encoding="utf-8").splitlines())
            except (OSError, UnicodeDecodeError):
                continue
            changed[rel_clean] = set(range(1, max(1, line_count) + 1))
    return changed


def _validate_paths(step: dict[str, Any], name: str) -> list[str]:
    paths = step.get("paths", ["."])
    if not isinstance(paths, list) or not all(isinstance(p, str) for p in paths):
        msg = f"Step '{name}': 'paths' must be a list of strings."
        raise GateConfigError(msg)
    return paths


def _resolve_ruff_cmd(project_root: Path) -> list[str] | None:
    if shutil.which("ruff") and _run_argv(["ruff", "--version"], project_root).returncode == 0:
        return ["ruff"]
    if shutil.which("uvx") and _run_argv(["uvx", "ruff", "--version"], project_root).returncode == 0:
        return ["uvx", "ruff"]
    return None


def _rel_to_project_root(filename: str, project_root: Path) -> str | None:
    raw = Path(filename)
    abs_path = (raw if raw.is_absolute() else (project_root / raw)).resolve()
    try:
        return abs_path.relative_to(project_root.resolve()).as_posix()
    except ValueError:
        return None


def _run_ruff_step(project_root: Path, step: dict[str, Any], base_ref: str) -> StepResult:
    name = str(step.get("name", "ruff"))
    paths = _validate_paths(step, name)

    ruff_cmd = _resolve_ruff_cmd(project_root)
    if ruff_cmd is None:
        return StepResult(name, "ruff", False, EXIT_CONFIG_ERROR, 0, "ruff binary unavailable")

    args = [*ruff_cmd, "check", "--output-format", "json"]
    cfg = step.get("config")
    if cfg is not None:
        if not isinstance(cfg, str) or not (project_root / cfg).exists():
            msg = f"Step '{name}': missing ruff config '{cfg}'."
            raise GateConfigError(msg)
        args.extend(["--config", cfg])
    args.extend(paths)

    res = _run_argv(args, project_root)
    if res.returncode not in (0, 1):
        return StepResult(name, "ruff", False, EXIT_CONFIG_ERROR, 0, res.stderr.strip() or "ruff error")

    diagnostics = json.loads(res.stdout or "[]")
    changed_only = bool(step.get("changed_lines_only", False))
    if changed_only:
        changed_map = _changed_lines_map(project_root, base_ref)
        filtered = []
        for diag in diagnostics:
            rel = _rel_to_project_root(str(diag["filename"]), project_root)
            if rel is not None and int(diag["location"]["row"]) in changed_map.get(rel, set()):
                filtered.append(diag)
        diagnostics = filtered

    count = len(diagnostics)
    passed = count == 0
    summary = (
        f"0 findings ({'changed-lines' if changed_only else 'full'})"
        if passed
        else f"{count} ruff finding(s): " + ", ".join(f"{d['code']}@{d['location']['row']}" for d in diagnostics[:5])
    )
    return StepResult(name, "ruff", passed, EXIT_PASS if passed else EXIT_FINDINGS, count, summary)


def _run_python_ast_step(project_root: Path, step: dict[str, Any]) -> StepResult:
    name = str(step.get("name", "python-ast"))
    script = step.get("script")
    paths = _validate_paths(step, name)
    if not isinstance(script, str) or not (project_root / script).exists():
        msg = f"Step '{name}': missing python-ast script '{script}'."
        raise GateConfigError(msg)

    res = _run_argv([sys.executable, script, "--format", "json", *paths], project_root)
    if res.returncode == EXIT_CONFIG_ERROR:
        return StepResult(name, "python-ast", False, EXIT_CONFIG_ERROR, 0, res.stderr.strip() or res.stdout.strip())
    if res.returncode not in (0, 1):
        return StepResult(name, "python-ast", False, EXIT_CONFIG_ERROR, 0, res.stderr.strip() or "python-ast error")

    findings = json.loads(res.stdout or "[]")
    errors = [f for f in findings if f.get("severity") == "error"]
    passed = len(errors) == 0 and res.returncode == 0
    summary = (
        f"0 blocking findings ({len(findings)} warning(s))"
        if passed
        else f"{len(errors)} error(s): " + ", ".join(f"{e['rule_id']}@{e['line']}" for e in errors[:5])
    )
    return StepResult(name, "python-ast", passed, EXIT_PASS if passed else EXIT_FINDINGS, len(errors), summary)


def _run_ast_grep_step(project_root: Path, step: dict[str, Any]) -> StepResult:
    name = str(step.get("name", "ast-grep"))
    cfg = step.get("config", "sgconfig.yml")
    paths = _validate_paths(step, name)
    if not isinstance(cfg, str) or not (project_root / cfg).exists():
        msg = f"Step '{name}': missing ast-grep config '{cfg}'."
        raise GateConfigError(msg)

    res = _run_argv(["ast-grep", "scan", "--config", cfg, "--json", *paths], project_root)
    if res.returncode not in (0, 1):
        return StepResult(name, "ast-grep", False, EXIT_CONFIG_ERROR, 0, res.stderr.strip() or "ast-grep error")

    matches = json.loads(res.stdout or "[]")
    count = len(matches)
    passed = count == 0
    summary = (
        "0 findings"
        if passed
        else f"{count} finding(s): " + ", ".join(f"{m['ruleId']}@{m['range']['start']['line'] + 1}" for m in matches[:5])
    )
    return StepResult(name, "ast-grep", passed, EXIT_PASS if passed else EXIT_FINDINGS, count, summary)


def _run_perfgym_lint_step(project_root: Path, step: dict[str, Any]) -> StepResult:
    name = str(step.get("name", "perfgym-lint"))
    cmd_str = step.get("command", "perfgym lint --format json")
    if not isinstance(cmd_str, str) or not cmd_str.strip():
        msg = f"Step '{name}': 'command' must be a non-empty string."
        raise GateConfigError(msg)
    argv = shlex.split(cmd_str)
    if "files" in step:
        files = step.get("files")
        if not isinstance(files, list) or not all(isinstance(f, str) for f in files):
            msg = f"Step '{name}': 'files' must be a list of strings."
            raise GateConfigError(msg)
        if files:
            argv.extend(["--files", *files])
    res = _run_argv(argv, project_root)
    if res.returncode == EXIT_CONFIG_ERROR:
        return StepResult(name, "perfgym-lint", False, EXIT_CONFIG_ERROR, 0, res.stderr.strip() or res.stdout.strip())
    passed = res.returncode == 0
    detail = (res.stdout.strip() or res.stderr.strip() or f"exit {res.returncode}")[:240]
    return StepResult(name, "perfgym-lint", passed, EXIT_PASS if passed else EXIT_FINDINGS, 0 if passed else 1, detail)


def _run_command_step(project_root: Path, step: dict[str, Any]) -> StepResult:
    name = str(step.get("name", "command"))
    command = step.get("command")
    if not isinstance(command, str) or not command.strip():
        msg = f"Step '{name}': 'command' must be a non-empty string."
        raise GateConfigError(msg)
    argv = shlex.split(command)
    res = _run_argv(argv, project_root)
    passed = res.returncode == 0
    detail = (res.stdout.strip() or res.stderr.strip() or f"exit {res.returncode}")[:240]
    return StepResult(
        name,
        "command",
        passed,
        EXIT_PASS if passed else EXIT_FINDINGS,
        0 if passed else 1,
        detail,
    )


def _execute_step(project_root: Path, step: Any, base_ref: str) -> StepResult | None:
    if not isinstance(step, dict):
        msg = "Each [[steps]] entry must be a TOML table."
        raise GateConfigError(msg)
    if step.get("enabled", True) is False:
        return None
    kind = step.get("kind")
    if not isinstance(kind, str) or kind not in VALID_STEP_KINDS:
        msg = f"Invalid step kind {kind!r}; expected one of {sorted(VALID_STEP_KINDS)}."
        raise GateConfigError(msg)

    if kind == "ruff":
        return _run_ruff_step(project_root, step, base_ref)
    if kind == "python-ast":
        return _run_python_ast_step(project_root, step)
    if kind == "ast-grep":
        return _run_ast_grep_step(project_root, step)
    if kind == "perfgym-lint":
        return _run_perfgym_lint_step(project_root, step)
    return _run_command_step(project_root, step)


def run_gate(
    project_root: Path,
    config_file: str = "perfgym.toml",
    base_ref: str = "HEAD",
) -> GateReport:
    root = project_root.resolve()
    cfg_path = (root / config_file).resolve()
    if not cfg_path.exists():
        msg = f"Missing gate config file: {config_file}"
        raise GateConfigError(msg)
    try:
        config_rel = cfg_path.relative_to(root).as_posix()
    except ValueError as exc:
        msg = f"Gate config {config_file} must reside inside project root {root}."
        raise GateConfigError(msg) from exc

    config = _load_toml(cfg_path)
    steps_raw = config.get("steps")
    if not isinstance(steps_raw, list) or len(steps_raw) == 0:
        msg = "Invalid perfgym.toml: at least one [[steps]] entry is required."
        raise GateConfigError(msg)

    floors, floors_file = _load_floors_data(root, config)
    floor_errors = _check_monotonic_floors(root, config_rel, floors, floors_file, base_ref)

    results: list[StepResult] = []
    for raw_step in steps_raw:
        outcome = _execute_step(root, raw_step, base_ref)
        if outcome is not None:
            results.append(outcome)

    if any(r.exit_code == EXIT_CONFIG_ERROR for r in results):
        exit_code = EXIT_CONFIG_ERROR
    elif floor_errors or any(not r.passed for r in results):
        exit_code = EXIT_FINDINGS
    else:
        exit_code = EXIT_PASS

    return GateReport(
        passed=(exit_code == EXIT_PASS),
        exit_code=exit_code,
        config_path=config_rel,
        floor_errors=floor_errors,
        steps=results,
    )


def _configure_stdio_utf8() -> None:
    """Force UTF-8 output on stdout/stderr when streams support reconfigure()."""
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            reconfigure(encoding="utf-8", errors="replace")


def _format_text(report: GateReport) -> str:
    lines = [f"PerfGym Gate ({'PASSED' if report.passed else 'FAILED'}) - {report.config_path}"]
    for err in report.floor_errors:
        lines.append(f"  [FLOOR FAIL] {err}")
    for s in report.steps:
        mark = "PASS" if s.passed else "FAIL"
        lines.append(f"  [{mark}] {s.name} ({s.kind}): {s.summary}")
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    _configure_stdio_utf8()
    parser = argparse.ArgumentParser(description="PerfGym generic perfgym.toml gate engine")
    parser.add_argument("--config", default="perfgym.toml", help="Path to perfgym.toml relative to project root")
    parser.add_argument("--root", default=".", help="Project root directory")
    parser.add_argument("--base-ref", default="HEAD", help="Git ref for changed-lines & monotonic floor checks")
    parser.add_argument("--format", choices=["text", "json"], default="text")
    args = parser.parse_args(argv)

    try:
        report = run_gate(Path(args.root), config_file=args.config, base_ref=args.base_ref)
    except GateConfigError as exc:
        if args.format == "json":
            print(json.dumps({"passed": False, "exit_code": EXIT_CONFIG_ERROR, "error": str(exc)}, indent=2))
        else:
            print(f"config error: {exc}", file=sys.stderr)
        return EXIT_CONFIG_ERROR

    if args.format == "json":
        payload = {
            "passed": report.passed,
            "exit_code": report.exit_code,
            "config_path": report.config_path,
            "floor_errors": report.floor_errors,
            "steps": [asdict(s) for s in report.steps],
        }
        print(json.dumps(payload, indent=2))
    else:
        print(_format_text(report))
    return report.exit_code


if __name__ == "__main__":
    raise SystemExit(main())
