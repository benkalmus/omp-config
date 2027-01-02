#!/usr/bin/env python3
"""Deterministic Python module-level analyzer matching the quality harness report schema."""

from __future__ import annotations

import argparse
import ast
import importlib
import io
import json
import os
import re
import sys
import tokenize
import time
from pathlib import Path
from typing import Any, NamedTuple

__version__ = "2.0.0"

IGNORE_DIRS = {
    ".git", "node_modules", "vendor", "testdata", "third_party",
    "site-packages", ".venv", "venv", "__pycache__", ".tox", "dist", "build", "out", ".eggs", "eggs",
}
PY_SUFFIXES = {".py", ".pyi"}
SUPPRESSION_RE = re.compile(
    r"#\s*(?:"
    r"noqa\b(?::\s*[A-Za-z0-9_,\s\-]+)?"
    r"|ruff\s*:\s*noqa\b(?::\s*[A-Za-z0-9_,\s\-]+)?"
    r"|type\s*:\s*ignore\b(?:\[[^\]]*\])?"
    r"|pyright\s*:\s*ignore\b(?:\[[^\]]*\])?"
    r"|mypy\s*:\s*ignore-errors\b"
    r"|mypy\s*:\s*disable-error-code\b(?:\[[^\]]*\]|=\s*[A-Za-z0-9_,\s\-]+)?"
    r")"
)
SKIP_DECORATOR_LEAVES = {"skip", "skipIf", "skipUnless", "skipif", "skipUnlessCase"}
PYTEST_MARK_SKIPS = {"skip", "skipif", "xfail"}
SKIP_BASES = {"BaseModel", "TypedDict", "NamedTuple", "Enum", "IntEnum", "StrEnum", "Protocol"}
BOUNDARY_DECORATOR_PARTS = (
    "dataclass", "serialize", "pydantic", "dataclass_json", "schema", "model_config",
    "route", "endpoint", "command", "fixture", "task", "shared_task",
)
BRANCH_NODES = (ast.If, ast.For, ast.AsyncFor, ast.While, ast.ExceptHandler, ast.IfExp)


def is_dunder(name: str) -> bool:
    return len(name) > 4 and name.startswith("__") and name.endswith("__")


def is_test_file(path: Path) -> bool:
    name = path.name
    return (
        name.startswith("test_")
        or name.endswith("_test.py")
        or name.endswith("_test.pyi")
        or name == "conftest.py"
        or name == "conftest.pyi"
    )


def iter_python_files(root: Path, timeout_ms: int = 0, started_at: float | None = None) -> list[Path]:
    if not root.is_dir():
        return []
    files: list[Path] = []
    started_timer = started_at if started_at is not None else time.monotonic()

    def check_deadline() -> None:
        if timeout_ms > 0 and (time.monotonic() - started_timer) * 1000 > timeout_ms:
            raise TimeoutError(f"python analyzer exceeded analysisTimeoutMs {timeout_ms}")

    for dirpath, dirnames, filenames in os.walk(root):
        check_deadline()
        base = Path(dirpath)
        dirnames[:] = [
            d for d in dirnames
            if d not in IGNORE_DIRS and not d.startswith(".git") and not (base / d / ".git").exists()
        ]
        for filename in filenames:
            check_deadline()
            path = Path(dirpath) / filename
            if path.suffix in PY_SUFFIXES:
                files.append(path)
    return sorted(files)


def module_name_for(path: Path, root: Path) -> str:
    rel = path.relative_to(root).with_suffix("")
    parts = list(rel.parts)
    if parts[-1] == "__init__":
        parts.pop()
    return ".".join(parts)


def package_of(module: str, path: Path) -> str:
    if path.name.startswith("__init__."):
        return module
    if "." in module:
        return module.rsplit(".", 1)[0]
    return ""


def dotted_name(node: ast.AST | None) -> str | None:
    if node is None:
        return None
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        prefix = dotted_name(node.value)
        return f"{prefix}.{node.attr}" if prefix else node.attr
    if isinstance(node, ast.Call):
        return dotted_name(node.func)
    if isinstance(node, ast.Subscript):
        return dotted_name(node.value)
    return None


def line_count(source: str) -> int:
    if not source:
        return 0
    lines = source.split("\n")
    return len(lines) - 1 if source.endswith("\n") else len(lines)


def is_private(name: str) -> bool:
    return name.startswith("_") and not is_dunder(name)


def collect_annotation_names(node: ast.AST | None, names: set[str]) -> None:
    if node is None:
        return
    for child in ast.walk(node):
        if isinstance(child, ast.Name):
            names.add(child.id)
        elif isinstance(child, ast.Attribute):
            names.add(child.attr)


def direct_annotation_name(node: ast.AST | None) -> str | None:
    if node is None:
        return None
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        try:
            parsed = ast.parse(node.value, mode="eval")
        except SyntaxError:
            return None
        return direct_annotation_name(parsed.body)
    if isinstance(node, ast.Attribute):
        return node.attr
    if isinstance(node, ast.Subscript):
        return direct_annotation_name(node.value)
    if isinstance(node, ast.BinOp):  # X | Y unions: first operand only for directness
        return direct_annotation_name(node.left)
    return None


def function_params(args: ast.arguments, first_is_receiver: bool) -> int:
    params = list(args.posonlyargs) + list(args.args) + list(args.kwonlyargs)
    if args.vararg is not None:
        params.append(args.vararg)
    if args.kwarg is not None:
        params.append(args.kwarg)
    if first_is_receiver and params and params[0].arg in {"self", "cls"}:
        params = params[1:]
    return len(params)


def _cyclomatic_increment(current: ast.AST) -> int:
    if isinstance(current, BRANCH_NODES):
        return 1
    if isinstance(current, ast.BoolOp):
        return len(current.values) - 1
    if isinstance(current, ast.Match):
        return len(current.cases)
    if isinstance(current, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
        return sum(1 + len(generator.ifs) for generator in current.generators)
    return 0


def _cyclomatic_walk(current: ast.AST, root: ast.AST) -> int:
    if isinstance(current, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)) and current is not root:
        return 0
    score = _cyclomatic_increment(current)
    for child in ast.iter_child_nodes(current):
        score += _cyclomatic_walk(child, root)
    return score


def cyclomatic_of(node: ast.AST) -> int:
    if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
        return 1
    body = [ast.Expr(node.body)] if isinstance(node, ast.Lambda) else getattr(node, "body", [])
    return 1 + sum(_cyclomatic_walk(stmt, node) for stmt in body)


def _cognitive_expr(expr: ast.AST | None, nesting: int) -> int:
    if expr is None:
        return 0
    cost = 0
    if isinstance(expr, ast.BoolOp):
        cost += len(expr.values) - 1
        for value in expr.values:
            cost += _cognitive_expr(value, nesting)
        return cost
    if isinstance(expr, ast.IfExp):
        cost += 1 + nesting
        cost += _cognitive_expr(expr.test, nesting)
        cost += _cognitive_expr(expr.body, nesting + 1)
        cost += _cognitive_expr(expr.orelse, nesting + 1)
        return cost
    if isinstance(expr, ast.Lambda):
        return _cognitive_expr(expr.body, nesting + 1)
    for child in ast.iter_child_nodes(expr):
        if isinstance(child, ast.expr):
            cost += _cognitive_expr(child, nesting)
    return cost


def _cognitive_stmts(stmts: list[ast.stmt], nesting: int) -> int:
    return sum(_cognitive_stmt(stmt, nesting) for stmt in stmts)


def _cognitive_if(stmt: ast.If, nesting: int) -> int:
    cost = 1 + nesting + _cognitive_expr(stmt.test, nesting)
    cost += _cognitive_stmts(stmt.body, nesting + 1)
    orelse = stmt.orelse
    if len(orelse) == 1 and isinstance(orelse[0], ast.If):
        return cost + _cognitive_stmt(orelse[0], nesting)
    if orelse:
        cost += 1 + _cognitive_stmts(orelse, nesting + 1)
    return cost


def _cognitive_loop(stmt: ast.For | ast.AsyncFor | ast.While, nesting: int) -> int:
    test = stmt.iter if not isinstance(stmt, ast.While) else stmt.test
    cost = 1 + nesting + _cognitive_expr(test, nesting)
    cost += _cognitive_stmts(stmt.body, nesting + 1)
    if stmt.orelse:
        cost += 1 + _cognitive_stmts(stmt.orelse, nesting + 1)
    return cost


def _cognitive_try(stmt: ast.Try, nesting: int) -> int:
    cost = _cognitive_stmts(stmt.body, nesting + 1)
    for handler in stmt.handlers:
        cost += 1 + nesting + _cognitive_expr(handler.type, nesting)
        cost += _cognitive_stmts(handler.body, nesting + 1)
    if stmt.orelse:
        cost += _cognitive_stmts(stmt.orelse, nesting)
    if stmt.finalbody:
        cost += _cognitive_stmts(stmt.finalbody, nesting)
    return cost


def _cognitive_match(stmt: ast.Match, nesting: int) -> int:
    cost = _cognitive_expr(stmt.subject, nesting)
    for case in stmt.cases:
        cost += 1 + nesting + _cognitive_expr(case.guard, nesting)
        cost += _cognitive_stmts(case.body, nesting + 1)
    return cost


def _cognitive_with(stmt: ast.With | ast.AsyncWith, nesting: int) -> int:
    cost = sum(_cognitive_expr(item.context_expr, nesting) for item in stmt.items)
    return cost + _cognitive_stmts(stmt.body, nesting)


def _cognitive_raise_assert(stmt: ast.Raise | ast.Assert, nesting: int) -> int:
    cost = 0
    for child in ast.iter_child_nodes(stmt):
        if isinstance(child, ast.expr):
            cost += _cognitive_expr(child, nesting)
    return cost


def _cognitive_fallback(stmt: ast.stmt, nesting: int) -> int:
    cost = 0
    for child in ast.iter_child_nodes(stmt):
        if isinstance(child, ast.stmt):
            cost += _cognitive_stmt(child, nesting)
        elif isinstance(child, ast.expr):
            cost += _cognitive_expr(child, nesting)
    return cost


def _cognitive_stmt(stmt: ast.stmt, nesting: int) -> int:
    if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
        return _cognitive_stmts(stmt.body, nesting + 1)
    if isinstance(stmt, ast.If):
        return _cognitive_if(stmt, nesting)
    if isinstance(stmt, (ast.For, ast.AsyncFor, ast.While)):
        return _cognitive_loop(stmt, nesting)
    if isinstance(stmt, ast.Try):
        return _cognitive_try(stmt, nesting)
    if isinstance(stmt, ast.Match):
        return _cognitive_match(stmt, nesting)
    if isinstance(stmt, (ast.With, ast.AsyncWith)):
        return _cognitive_with(stmt, nesting)
    if isinstance(stmt, (ast.Raise, ast.Assert)):
        return _cognitive_raise_assert(stmt, nesting)
    return _cognitive_fallback(stmt, nesting)


def cognitive_of(node: ast.AST) -> int:
    return _cognitive_stmts(getattr(node, "body", []), 0)


def _max_depth_stmts(stmts: list[ast.stmt], depth: int) -> int:
    return max((_max_depth_stmt(stmt, depth) for stmt in stmts), default=depth)


def _max_depth_if(stmt: ast.If, depth: int) -> int:
    best = _max_depth_stmts(stmt.body, depth + 1)
    if not stmt.orelse:
        return best
    if len(stmt.orelse) == 1 and isinstance(stmt.orelse[0], ast.If):
        return max(best, _max_depth_stmt(stmt.orelse[0], depth))
    return max(best, _max_depth_stmts(stmt.orelse, depth + 1))


def _max_depth_loop(stmt: ast.For | ast.AsyncFor | ast.While, depth: int) -> int:
    best = _max_depth_stmts(stmt.body, depth + 1)
    if stmt.orelse:
        best = max(best, _max_depth_stmts(stmt.orelse, depth + 1))
    return best


def _max_depth_try(stmt: ast.Try, depth: int) -> int:
    best = _max_depth_stmts(stmt.body, depth + 1)
    for handler in stmt.handlers:
        best = max(best, _max_depth_stmts(handler.body, depth + 1))
    if stmt.orelse:
        best = max(best, _max_depth_stmts(stmt.orelse, depth))
    if stmt.finalbody:
        best = max(best, _max_depth_stmts(stmt.finalbody, depth))
    return best


def _max_depth_nested_func(stmt: ast.FunctionDef | ast.AsyncFunctionDef | ast.Lambda, depth: int) -> int:
    if isinstance(stmt, ast.Lambda):
        return depth + 1
    return _max_depth_stmts(getattr(stmt, "body", []), depth + 1)


def _max_depth_fallback(stmt: ast.stmt, depth: int) -> int:
    best = depth
    for child in ast.iter_child_nodes(stmt):
        if isinstance(child, ast.stmt):
            best = max(best, _max_depth_stmt(child, depth))
        elif isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
            best = max(best, depth + 1)
    return best


def _max_depth_stmt(stmt: ast.stmt, depth: int) -> int:
    if isinstance(stmt, ast.If):
        return _max_depth_if(stmt, depth)
    if isinstance(stmt, ast.Match):
        return max((_max_depth_stmts(case.body, depth + 1) for case in stmt.cases), default=depth + 1)
    if isinstance(stmt, (ast.For, ast.AsyncFor, ast.While)):
        return _max_depth_loop(stmt, depth)
    if isinstance(stmt, ast.Try):
        return _max_depth_try(stmt, depth)
    if isinstance(stmt, (ast.With, ast.AsyncWith)):
        return _max_depth_stmts(stmt.body, depth)
    if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
        return _max_depth_nested_func(stmt, depth)
    return _max_depth_fallback(stmt, depth)


def max_depth_of(node: ast.AST) -> int:
    if isinstance(node, ast.Lambda):
        return 1
    return _max_depth_stmts(getattr(node, "body", []), 0)


def is_single_call_body(body: list[ast.stmt]) -> bool:
    statements = [
        stmt
        for stmt in body
        if not (
            isinstance(stmt, ast.Expr)
            and isinstance(stmt.value, ast.Constant)
            and isinstance(stmt.value.value, str)
        )
    ]
    if len(statements) != 1:
        return False
    stmt = statements[0]
    if isinstance(stmt, ast.Return):
        return isinstance(stmt.value, ast.Call)
    if isinstance(stmt, ast.Expr):
        return isinstance(stmt.value, ast.Call)
    return False


def count_closures(body: list[ast.stmt]) -> int:
    closures = 0
    for stmt in body:
        for child in ast.walk(stmt):
            if isinstance(child, (ast.Lambda, ast.FunctionDef, ast.AsyncFunctionDef)):
                closures += 1
    return closures


def _all_target_value(node: ast.stmt) -> tuple[str, ast.expr | None] | None:
    if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
        return node.targets[0].id, node.value
    if isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
        return node.target.id, node.value
    return None


def module_all_names(tree: ast.Module) -> set[str] | None:
    for node in tree.body:
        target_value = _all_target_value(node)
        if target_value is None:
            continue
        target, value = target_value
        if target != "__all__" or value is None:
            continue
        if not isinstance(value, (ast.List, ast.Tuple, ast.Set)):
            return None
        return {element.value for element in value.elts
                if isinstance(element, ast.Constant) and isinstance(element.value, str)}
    return None


def class_base_names(node: ast.ClassDef) -> list[str]:
    names: list[str] = []
    for base in node.bases:
        dotted = dotted_name(base)
        if dotted:
            names.append(dotted)
    return names


def decorator_names(node: ast.FunctionDef | ast.AsyncFunctionDef | ast.ClassDef) -> list[str]:
    names: list[str] = []
    for decorator in node.decorator_list:
        target = decorator.func if isinstance(decorator, ast.Call) else decorator
        dotted = dotted_name(target)
        if dotted:
            names.append(dotted)
    return names


def is_boundary_class(node: ast.ClassDef) -> bool:
    for base in class_base_names(node):
        if base.rsplit(".", 1)[-1] in SKIP_BASES:
            return True
    for dec in decorator_names(node):
        lowered = dec.lower()
        if any(part in lowered for part in BOUNDARY_DECORATOR_PARTS):
            return True
    return False


def class_field_names(node: ast.ClassDef) -> bool:
    for child in node.body:
        if isinstance(child, (ast.AnnAssign, ast.Assign)):
            return True
    return False


def class_has_methods(node: ast.ClassDef) -> bool:
    return any(isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)) for child in node.body)


def _absolute_import_from(level: int, module_part: str, base_parts: list[str]) -> str:
    if not level:
        return module_part
    up = level - 1
    if up > len(base_parts):
        parts: list[str] = []
    elif up:
        parts = base_parts[: len(base_parts) - up]
    else:
        parts = list(base_parts)
    tail = [module_part] if module_part else []
    return ".".join(p for p in parts + tail if p)


class FunctionInfo:
    def __init__(self, index: int, path: Path, module: str, rel_unit: str, node: ast.FunctionDef | ast.AsyncFunctionDef,
                 qualified: str, bare: str, in_class: str | None, is_method: bool) -> None:
        self.index = index
        self.path = path
        self.module = module
        self.rel_unit = rel_unit
        self.node = node
        self.qualified = qualified
        self.bare = bare
        self.in_class = in_class
        self.is_method = is_method
        self.calls: list[tuple[str, str]] = []  # ("name", bare) or ("module", "mod.attr") resolved later
        self.resolved: list[int] = []


class Corpus:
    def __init__(self, root: Path, unit: str, reference_roots: list[str] | None, files: list[Path] | None = None, timeout_ms: int = 0, started_at: float | None = None) -> None:
        self.root = root
        self.unit = unit.strip("./") or "."
        self.timeout_ms = timeout_ms
        self.started_at = started_at if started_at is not None else time.monotonic()
        self.unit_path = root if self.unit == "." else root / self.unit
        self.files = self._select_files(files, reference_roots)
        self.unit_files = [f for f in self.files if self._in_unit(f)]
        self.trees: dict[Path, ast.Module] = {}
        self.sources: dict[Path, str] = {}
        self.modules: dict[Path, str] = {}
        self.packages: dict[Path, str] = {}
        self.module_map: dict[str, Path] = {}
        self.class_map: dict[tuple[str, str], Path] = {}  # (module, class) -> file
        self.all_markers: dict[Path, set[str] | None] = {}
        self.functions: list[FunctionInfo] = []
        self.top_level: dict[tuple[str, str], int] = {}
        self.class_methods: dict[tuple[str, str, str], int] = {}  # (module, class, method)
        self.bare_methods: dict[str, list[int]] = {}
        self.import_map: dict[Path, dict[str, str]] = {}  # alias -> absolute dotted target
        self.parse_errors: list[str] = []

    def _select_files(self, files: list[Path] | None, reference_roots: list[str] | None) -> list[Path]:
        all_files = files if files is not None else iter_python_files(self.root)
        if reference_roots is None:
            return all_files
        prefixes = [r.strip("./") for r in reference_roots]
        if self.unit != ".":
            prefixes.insert(0, self.unit)
        return [f for f in all_files if self._under_any(f, prefixes)]

    def _check_deadline(self) -> None:
        if self.timeout_ms > 0 and (time.monotonic() - self.started_at) * 1000 > self.timeout_ms:
            raise TimeoutError(f"python analyzer exceeded analysisTimeoutMs {self.timeout_ms}")

    def _in_unit(self, path: Path) -> bool:
        if self.unit == ".":
            return True
        try:
            path.relative_to(self.unit_path)
            return True
        except ValueError:
            return False

    def _under_any(self, path: Path, prefixes: list[str]) -> bool:
        rel = path.relative_to(self.root).as_posix()
        for prefix in prefixes:
            if prefix in ("", ".") or rel == prefix or rel.startswith(prefix.rstrip("/") + "/"):
                return True
        return False

    def rel_to_unit(self, path: Path) -> str:
        base = self.unit_path if self.unit != "." else self.root
        return path.relative_to(base).as_posix()

    def load(self) -> None:
        for path in self.files:
            self._check_deadline()
            try:
                source = path.read_text(encoding="utf-8")
            except (OSError, UnicodeDecodeError) as err:
                self.parse_errors.append(f"{path.name}: {err}")
                continue
            try:
                self._check_deadline()
                tree = ast.parse(source, filename=str(path))
            except (SyntaxError, ValueError) as err:
                self.parse_errors.append(f"{path.name}: {err}")
                continue
            self.sources[path] = source
            self.trees[path] = tree
            module = module_name_for(path, self.root)
            self.modules[path] = module
            self.packages[path] = package_of(module, path)
            self.module_map[module] = path
            self.all_markers[path] = module_all_names(tree)
        self._build_symbols()

    def _build_symbols(self) -> None:
        for path, tree in self.trees.items():
            self._check_deadline()
            module = self.modules[path]
            self.import_map[path] = self._resolve_imports(path, tree)
            for node in tree.body:
                self._build_top_level_node(path, module, node)

    def _build_top_level_node(self, path: Path, module: str, node: ast.stmt) -> None:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            index = self._append_function(path, node, node.name, None)
            self.top_level[(module, node.name)] = index
            return
        if isinstance(node, ast.ClassDef):
            self._build_class_symbols(path, module, node, node.name, node.name, 1)

    def _build_class_symbols(self, path: Path, module: str, node: ast.ClassDef,
                             qualified_prefix: str, in_class: str, depth: int) -> None:
        self.class_map[(module, qualified_prefix)] = path
        for child in node.body:
            if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)):
                qualified = f"{qualified_prefix}.{child.name}"
                index = self._append_function(path, child, qualified, in_class)
                self.class_methods[(module, in_class, child.name)] = index
                self.bare_methods.setdefault(child.name, []).append(index)
            elif isinstance(child, ast.ClassDef) and depth < 2:
                nested_prefix = f"{qualified_prefix}.{child.name}"
                self._build_class_symbols(path, module, child, nested_prefix, nested_prefix, depth + 1)

    def _append_function(self, path: Path, node: ast.FunctionDef | ast.AsyncFunctionDef,
                         qualified: str, in_class: str | None) -> int:
        index = len(self.functions)
        rel = self.rel_to_unit(path) if self._in_unit(path) else ""
        info = FunctionInfo(index, path, self.modules[path], rel,
                            node, qualified, node.name, in_class, in_class is not None)
        self.functions.append(info)
        return index

    def _resolve_imports(self, path: Path, tree: ast.Module) -> dict[str, str]:
        mapping: dict[str, str] = {}
        package = self.packages[path]
        base_parts = package.split(".") if package else []
        for node in tree.body:
            if isinstance(node, ast.Import):
                self._resolve_plain_import(node, mapping)
            elif isinstance(node, ast.ImportFrom):
                self._resolve_import_from(node, base_parts, mapping)
        return mapping

    def _resolve_plain_import(self, node: ast.Import, mapping: dict[str, str]) -> None:
        for alias in node.names:
            head = alias.name.split(".")[0]
            name = alias.asname or head
            target = alias.name if alias.asname else head
            mapping[name] = target

    def _resolve_import_from(self, node: ast.ImportFrom, base_parts: list[str], mapping: dict[str, str]) -> None:
        absolute = _absolute_import_from(node.level or 0, node.module or "", base_parts)
        for alias in node.names:
            if alias.name == "*":
                continue
            name = alias.asname or alias.name
            mapping[name] = self._import_from_target(absolute, alias.name)

    def _import_from_target(self, absolute: str, alias_name: str) -> str:
        candidate_module = f"{absolute}.{alias_name}" if absolute else alias_name
        if candidate_module in self.module_map or self._module_known(candidate_module):
            return f"module:{candidate_module}"
        return f"symbol:{absolute}:{alias_name}" if absolute else f"symbol::{alias_name}"

    def _module_known(self, module: str) -> bool:
        if module in self.module_map:
            return True
        # package import: module.__init__ maps to module name itself
        return any(m == module for m in self.module_map)

    def resolve_name(self, path: Path, name: str) -> tuple[str, str] | None:
        """Resolve a bare name in the given module. Returns ('module', module) or ('func'|'class', f'{module}:{name}')."""
        mapping = self.import_map.get(path, {})
        target = mapping.get(name)
        if target:
            if target.startswith("module:"):
                return ("module", target[len("module:"):])
            if target.startswith("symbol:"):
                rest = target[len("symbol:"):]
                module, _, symbol = rest.partition(":")
                if (module, symbol) in self.top_level or (module, symbol) in self.class_map:
                    return ("symbol", f"{module}:{symbol}")
                return ("symbol", f"{module}:{symbol}")
            return ("module", target)
        module = self.modules[path]
        if (module, name) in self.top_level:
            return ("symbol", f"{module}:{name}")
        if (module, name) in self.class_map:
            return ("class", f"{module}:{name}")
        return None

class _DupOpts(NamedTuple):
    dup_interfaces: bool = True
    dup_configs: bool = False
    dup_iface_exclude: tuple[str, ...] = ()
    min_file_cog: int = 12
    split_file_cog: int = 60


_DEFAULT_DUP_OPTS = _DupOpts()


def _collect_test_functions(corpus: Corpus, selected_set: set[Path]) -> list[dict[str, object]]:
    out: list[dict[str, object]] = []
    for info in corpus.functions:
        if info.path not in selected_set or not info.rel_unit:
            continue
        if is_test_file(info.path) and info.bare.startswith("test_"):
            out.append({"file": info.rel_unit, "line": info.node.lineno, "name": info.qualified})
    return out


def build_report(corpus: Corpus, file_filter: str, dup_opts: _DupOpts = _DEFAULT_DUP_OPTS) -> dict[str, Any]:
    corpus.load()
    if corpus.parse_errors:
        message = "; ".join(corpus.parse_errors)
        raise ValueError(message)

    unit_paths = corpus.unit_files
    selected = _select_unit_files(corpus, file_filter)
    selected_set = set(selected)

    production_lines = sum(line_count(corpus.sources[path]) for path in unit_paths if not is_test_file(path))

    corpus._check_deadline()
    # Reference counters for functions use the module/symbol resolver.
    reference_counts = _reference_key_counts(corpus)
    corpus._check_deadline()
    # Parameter-bag collection still uses direct class-name occurrence counts.
    bare_ref_counts = _bare_reference_counts(corpus)
    _resolve_corpus_calls(corpus)
    callers = _caller_counts(corpus)

    outputs = _gather_outputs(corpus, selected_set, callers, reference_counts)
    functions_out = outputs["functions"]
    single_use_candidates = outputs["single_use_candidates"]
    dead_private = outputs["dead_private"]
    suppressions = outputs["suppressions"]
    test_skips = outputs["test_skips"]
    spaced_subtests = outputs["spaced_subtests"]

    corpus._check_deadline()
    single_use = collect_single_use(corpus, single_use_candidates, bare_ref_counts)
    corpus._check_deadline()

    # Filter single_use to selected files
    if file_filter:
        single_use = [item for item in single_use if _single_use_in_selected(item, corpus, selected_set)]

    rule_findings = _collect_design_rule_findings(corpus, selected_set, dup_opts)
    summary = _build_summary(production_lines, outputs, single_use)
    test_functions = _collect_test_functions(corpus, selected_set)
    prod_types = _py_collect_unit_prod_types(corpus)
    symbol_refs = _load_sibling_module("_pycheck_fallback_rules").collect_symbol_refs(corpus, selected_set)
    return {
        "summary": summary,
        "prodTypes": prod_types,
        "symbolRefs": symbol_refs,
        "functions": functions_out,
        "singleUse": single_use,
        "spacedSubtests": spaced_subtests,
        "suppressions": suppressions,
        "testSkips": test_skips,
        "deadPrivate": dead_private,
        "testFunctions": test_functions,
        "ruleFindings": rule_findings,
    }


_PY_EAGER_ERR_CTORS = frozenset({"ValueError", "RuntimeError", "TypeError", "KeyError", "Exception"})
_PY_PRIVATE_AMBER_FIELDS = 9
_PY_PRIVATE_RED_FIELDS = 10
_PY_PUBLIC_AMBER_FIELDS = 13
_PY_PUBLIC_RED_FIELDS = 15
_PY_PROD_STR_RED_LINES = 10
_PY_PROD_STR_RED_CHARS = 500
_PY_PROD_STR_AMBER_LINES = 9
_PY_PROD_STR_AMBER_CHARS = 400
_PY_TEST_STR_RED_LINES = 12
_PY_TEST_STR_RED_CHARS = 625
_PY_TEST_STR_AMBER_LINES = 10
_PY_TEST_STR_AMBER_CHARS = 500


def _py_is_private_name(name: str) -> bool:
    return name.startswith("_") and not (name.startswith("__") and name.endswith("__"))


def _py_literal_key(node: ast.AST) -> str | None:
    if isinstance(node, ast.Constant):
        if isinstance(node.value, bool):
            return f"bool:{node.value}"
        if isinstance(node.value, (str, int)):
            return f"{type(node.value).__name__}:{node.value!r}"
    return None


def _py_collect_names(expr: ast.AST, out: set[str]) -> None:
    for sub in ast.walk(expr):
        if isinstance(sub, ast.Name):
            out.add(sub.id)


def _py_branch_idents(fn: ast.FunctionDef | ast.AsyncFunctionDef) -> set[str]:
    used: set[str] = set()
    for node in ast.walk(fn):
        if isinstance(node, ast.If):
            _py_collect_names(node.test, used)
        elif hasattr(ast, "Match") and isinstance(node, ast.Match):
            _py_collect_names(node.subject, used)
    return used


def _py_param_kind(arg: ast.arg) -> str:
    if isinstance(arg.annotation, ast.Name) and arg.annotation.id in ("bool", "str", "int"):
        return arg.annotation.id
    return ""


def _py_callee_name(call: ast.Call) -> str:
    if isinstance(call.func, ast.Name):
        return call.func.id
    if isinstance(call.func, ast.Attribute):
        return call.func.attr
    return ""


def _py_mode_params_of(node: ast.FunctionDef | ast.AsyncFunctionDef) -> list[tuple[int | None, str, str]]:
    pos_args = [a for a in node.args.args if a.arg not in ("self", "cls")]
    params: list[tuple[int | None, str, str]] = []
    for pos_idx, arg in enumerate(pos_args):
        if kind := _py_param_kind(arg):
            params.append((pos_idx, arg.arg, kind))
    for arg in node.args.kwonlyargs:
        if kind := _py_param_kind(arg):
            params.append((None, arg.arg, kind))
    return params


def _py_index_mode_targets(prod_trees: list[tuple[str, ast.AST]]) -> dict[str, tuple[str, int, list[tuple[int | None, str, str]], set[str]]]:
    targets: dict[str, tuple[str, int, list[tuple[int | None, str, str]], set[str]]] = {}
    for rel, tree in prod_trees:
        for node in ast.walk(tree):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and _py_is_private_name(node.name):
                if params := _py_mode_params_of(node):
                    targets[node.name] = (rel, node.lineno, params, _py_branch_idents(node))
    return targets


def _py_call_arg(call: ast.Call, pos_idx: int | None, pname: str) -> ast.AST | None:
    if pos_idx is not None and pos_idx < len(call.args):
        return call.args[pos_idx]
    return next((kw.value for kw in call.keywords if kw.arg == pname), None)


def _py_record_call_evidence(
    call: ast.Call,
    cname: str,
    params: list[tuple[int | None, str, str]],
    caller_params: set[str],
    lits: dict[tuple[str, str], set[str]],
    computed_bool: set[tuple[str, str]],
) -> None:
    for pos_idx, pname, kind in params:
        arg_node = _py_call_arg(call, pos_idx, pname)
        if arg_node is None:
            continue
        key = (cname, pname)
        lk = _py_literal_key(arg_node)
        if lk is not None:
            lits.setdefault(key, set()).add(lk)
            continue
        if kind != "bool":
            continue
        root = arg_node
        while isinstance(root, ast.Attribute):
            root = root.value
        if not (isinstance(root, ast.Name) and (root.id in caller_params or root.id in ("self", "cls"))):
            computed_bool.add(key)


def _py_scan_mode_calls(
    prod_trees: list[tuple[str, ast.AST]],
    targets: dict[str, tuple[str, int, list[tuple[int | None, str, str]], set[str]]],
) -> tuple[dict[tuple[str, str], set[str]], set[tuple[str, str]]]:
    lits: dict[tuple[str, str], set[str]] = {}
    computed_bool: set[tuple[str, str]] = set()
    for _, tree in prod_trees:
        for fn in ast.walk(tree):
            if not isinstance(fn, (ast.FunctionDef, ast.AsyncFunctionDef)):
                continue
            caller_params = {a.arg for a in fn.args.args} | {a.arg for a in fn.args.kwonlyargs}
            for sub in ast.walk(fn):
                if isinstance(sub, ast.Call) and (cname := _py_callee_name(sub)) in targets:
                    _py_record_call_evidence(sub, cname, targets[cname][2], caller_params, lits, computed_bool)
    return lits, computed_bool


def _py_eval_mode_target(
    cname: str,
    entry: tuple[str, int, list[tuple[int | None, str, str]], set[str]],
    lits: dict[tuple[str, str], set[str]],
    computed_bool: set[tuple[str, str]],
) -> list[dict[str, object]]:
    rel, line, params, bvars = entry
    out: list[dict[str, object]] = []
    for _, pname, kind in params:
        if pname not in bvars:
            continue
        key = (cname, pname)
        lit_count = len(lits.get(key, ()))
        if lit_count >= 2 or (kind == "bool" and lit_count >= 1):
            out.append({"file": rel, "line": line, "rule": "mode-param", "message": f"{cname} branches on {kind} param {pname!r} (literal call args); split into focused helpers", "source": "pycheck:mode-param", "severity": "error", "symbol": cname, "value": 1})
        elif kind == "bool" and key in computed_bool:
            out.append({"file": rel, "line": line, "rule": "mode-param", "message": f"{cname} branches on bool param {pname!r} (caller-computed); double-check whether two focused entrypoints are clearer than a boolean mode flag", "source": "pycheck:mode-param", "severity": "advisory", "symbol": cname, "value": 1})
    return out


def _py_collect_mode_params(prod_trees: list[tuple[str, ast.AST]], selected_rels: set[str]) -> list[dict[str, object]]:
    targets = _py_index_mode_targets(prod_trees)
    if not targets:
        return []
    lits, local_bool = _py_scan_mode_calls(prod_trees, targets)
    findings: list[dict[str, object]] = []
    for cname, entry in targets.items():
        if entry[0] in selected_rels:
            findings.extend(_py_eval_mode_target(cname, entry, lits, local_bool))
    return findings


def _py_eager_ctor_in_call(call: ast.Call) -> str | None:
    for arg in list(call.args) + [kw.value for kw in call.keywords]:
        if isinstance(arg, ast.Call) and isinstance(arg.func, ast.Name) and arg.func.id in _PY_EAGER_ERR_CTORS:
            return arg.func.id
    return None


def _py_walk_eager_calls(
    node: ast.AST,
    rel: str,
    flagged: set[str],
    local_private: set[str],
    happy_callees: set[str],
    out: list[dict[str, object]],
) -> None:
    if isinstance(node, (ast.For, ast.AsyncFor, ast.While)):
        flagged = local_private
    elif isinstance(node, ast.Return) and isinstance(node.value, ast.Call) and _py_callee_name(node.value) not in happy_callees:
        return
    elif isinstance(node, ast.Call):
        cname = _py_callee_name(node)
        ctor = _py_eager_ctor_in_call(node) if cname in flagged else None
        if ctor is not None:
            out.append({"file": rel, "line": node.lineno, "rule": "eager-error-arg", "message": f"call to {cname} eagerly constructs {ctor}(...) on happy path; pass structured context and build errors lazily", "source": "pycheck:eager-error-arg", "severity": "commit-hint"})
    for child in ast.iter_child_nodes(node):
        _py_walk_eager_calls(child, rel, flagged, local_private, happy_callees, out)


def _py_index_file_eager_callees(tree: ast.AST, local_private: set[str], happy_callees: set[str]) -> None:
    for node in ast.walk(tree):
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) or not _py_is_private_name(node.name):
            continue
        local_private.add(node.name)
        if not node.body or not isinstance(node.body[0], ast.If) or not node.body[0].body:
            continue
        first = node.body[0].body[0]
        if isinstance(first, ast.Return) and getattr(first.value, "value", first.value) is None:
            happy_callees.add(node.name)


def _py_collect_eager_error_args(prod_trees: list[tuple[str, ast.AST]], selected_rels: set[str]) -> list[dict[str, object]]:
    local_private: set[str] = set()
    happy_callees: set[str] = set()
    for _, tree in prod_trees:
        _py_index_file_eager_callees(tree, local_private, happy_callees)
    findings: list[dict[str, object]] = []
    for rel, tree in prod_trees:
        if rel in selected_rels:
            _py_walk_eager_calls(tree, rel, happy_callees, local_private, happy_callees, findings)
    return findings


def _py_eval_protocol_lifetime(rel: str, node: ast.ClassDef, methods_by_class: dict[str, set[str]]) -> dict[str, object] | None:
    req = methods_by_class.get(node.name, set())
    if not req:
        return None
    impls = sum(1 for c, m in methods_by_class.items() if c != node.name and req.issubset(m))
    if impls >= 2:
        return None
    return {"file": rel, "line": node.lineno, "rule": "type-lifetime", "message": f"private Protocol {node.name} has < 2 in-unit implementations (prod+tests); verify external impls or use the concrete type directly", "source": "pycheck:type-lifetime", "severity": "advisory", "symbol": node.name}


def _py_base_name(base: ast.expr) -> str:
    if isinstance(base, ast.Name):
        return base.id
    return base.attr if isinstance(base, ast.Attribute) else ""


def _py_ann_assign_fields(node: ast.ClassDef) -> list[tuple[str, ast.expr]]:
    return [
        (item.target.id, item.annotation)
        for item in node.body
        if isinstance(item, ast.AnnAssign) and isinstance(item.target, ast.Name)
    ]


_PY_PARAM_BAG_MIN_FIELDS = 4
_PY_UNPACK_BAG_MIN_FIELDS = 3
_PY_CONTAINER_TYPES = frozenset({
    "list", "List", "set", "Set", "frozenset", "FrozenSet",
    "dict", "Dict", "Sequence", "MutableSequence", "Mapping", "MutableMapping",
    "Iterable", "Iterator", "Collection", "AbstractSet", "Generator",
    "AsyncGenerator", "AsyncIterator", "AsyncIterable", "deque", "Deque",
})
_PY_EXEMPT_BAG_BASES = frozenset({
    "Enum", "IntEnum", "StrEnum", "Flag", "IntFlag", "Protocol", "Exception", "BaseException",
})


def _py_init_self_fields(fn: ast.FunctionDef) -> set[str]:
    fields: set[str] = set()
    for sub in ast.walk(fn):
        targets = sub.targets if isinstance(sub, ast.Assign) else ([sub.target] if isinstance(sub, ast.AnnAssign) else [])
        for tgt in targets:
            if attr := _py_self_attr_name(tgt):
                fields.add(attr)
    return fields


def _py_class_all_fields(node: ast.ClassDef) -> set[str]:
    fields = {name for name, _ in _py_ann_assign_fields(node)}
    for item in node.body:
        if isinstance(item, ast.FunctionDef) and item.name == "__init__":
            fields.update(_py_init_self_fields(item))
    return fields


def _py_class_non_dunder_methods(node: ast.ClassDef) -> set[str]:
    return {
        item.name
        for item in node.body
        if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef))
        and not (item.name.startswith("__") and item.name.endswith("__"))
    }


def _py_fn_sig_type_names(node: ast.FunctionDef | ast.AsyncFunctionDef) -> set[str]:
    names: set[str] = set()
    args = node.args
    all_args = [*args.posonlyargs, *args.args, *args.kwonlyargs]
    for extra in (args.vararg, args.kwarg):
        if extra is not None:
            all_args.append(extra)
    for arg in all_args:
        if arg.annotation is not None:
            collect_annotation_names(arg.annotation, names)
    if node.returns is not None:
        collect_annotation_names(node.returns, names)
    return names


def _py_record_class_field_refs(node: ast.ClassDef, refs_by_owner: dict[str, set[str]]) -> None:
    for _, ann in _py_ann_assign_fields(node):
        names: set[str] = set()
        collect_annotation_names(ann, names)
        for name in names:
            if name != node.name:
                refs_by_owner.setdefault(name, set()).add(f"cls:{node.name}:{node.lineno}")


def _py_collect_sig_type_refs(prod_trees: list[tuple[str, ast.AST]]) -> dict[str, set[str]]:
    refs_by_owner: dict[str, set[str]] = {}
    for _, tree in prod_trees:
        for node in ast.walk(tree):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                for name in _py_fn_sig_type_names(node):
                    refs_by_owner.setdefault(name, set()).add(f"fn:{node.name}:{node.lineno}")
            elif isinstance(node, ast.ClassDef):
                _py_record_class_field_refs(node, refs_by_owner)
    return refs_by_owner


def _py_walk_ext_calls(
    node: ast.AST,
    enclosing_cls: str,
    classes_by_method: dict[str, list[str]],
    out: dict[str, set[str]],
) -> None:
    if isinstance(node, ast.ClassDef):
        for child in node.body:
            _py_walk_ext_calls(child, node.name, classes_by_method, out)
        return
    if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
        for cname in classes_by_method.get(node.func.attr, ()):
            if cname != enclosing_cls:
                out.setdefault(cname, set()).add(node.func.attr)
    for child in ast.iter_child_nodes(node):
        _py_walk_ext_calls(child, enclosing_cls, classes_by_method, out)


def _py_collect_ext_method_calls(
    prod_trees: list[tuple[str, ast.AST]],
    methods_by_class: dict[str, set[str]],
) -> dict[str, set[str]]:
    classes_by_method: dict[str, list[str]] = {}
    for cname, mset in methods_by_class.items():
        for mname in mset:
            classes_by_method.setdefault(mname, []).append(cname)
    out: dict[str, set[str]] = {}
    for _, tree in prod_trees:
        _py_walk_ext_calls(tree, "", classes_by_method, out)
    return out


def _py_scan_return_ann(
    ann: ast.AST, in_container: bool, scalar_out: set[str], container_out: set[str]
) -> None:
    if isinstance(ann, ast.Name):
        (container_out if in_container else scalar_out).add(ann.id)
        return
    if isinstance(ann, ast.Attribute):
        (container_out if in_container else scalar_out).add(ann.attr)
        return
    if isinstance(ann, ast.Subscript):
        nested = in_container or _py_base_name(ann.value) in _PY_CONTAINER_TYPES
        _py_scan_return_ann(ann.slice, nested, scalar_out, container_out)
        return
    for child in ast.iter_child_nodes(ann):
        _py_scan_return_ann(child, in_container, scalar_out, container_out)


def _py_is_unpack_bag_class(node: ast.ClassDef, fields: int) -> bool:
    if not _py_is_private_name(node.name) or node.name.endswith(("Options", "Config")):
        return False
    if fields < _PY_UNPACK_BAG_MIN_FIELDS or _py_class_non_dunder_methods(node):
        return False
    return not any(
        _py_base_name(b) in _PY_EXEMPT_BAG_BASES or _py_base_name(b).endswith(("Enum", "Error", "Exception", "Protocol"))
        for b in node.bases
    )


class _PyReturnBagIndex:
    def __init__(self, prod_trees: list[tuple[str, ast.AST]]) -> None:
        self.ctor_fns: dict[str, set[str]] = {}
        self.scalar_ret_fns: dict[str, set[str]] = {}
        self.disqualified: set[str] = set()
        self.ref_files: dict[str, set[str]] = {}
        for rel, tree in prod_trees:
            self._scan_tree(rel, tree)

    def _scan_tree(self, rel: str, tree: ast.AST) -> None:
        for node in ast.walk(tree):
            if isinstance(node, ast.Name):
                self.ref_files.setdefault(node.id, set()).add(rel)
            elif isinstance(node, ast.Attribute):
                self.ref_files.setdefault(node.attr, set()).add(rel)
            elif isinstance(node, ast.ClassDef):
                self.ref_files.setdefault(node.name, set()).add(rel)
            elif isinstance(node, ast.AnnAssign):
                names: set[str] = set()
                collect_annotation_names(node.annotation, names)
                self.disqualified.update(names)
            elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                self._scan_func(rel, node)

    def _scan_func(self, rel: str, node: ast.FunctionDef | ast.AsyncFunctionDef) -> None:
        fn_key = f"{rel}:{node.name}:{node.lineno}"
        args = node.args
        all_args = [*args.posonlyargs, *args.args, *args.kwonlyargs, *(a for a in (args.vararg, args.kwarg) if a is not None)]
        for arg in all_args:
            if arg.annotation is not None:
                collect_annotation_names(arg.annotation, self.disqualified)
        if node.returns is not None:
            scalar: set[str] = set()
            container: set[str] = set()
            _py_scan_return_ann(node.returns, False, scalar, container)
            self.disqualified.update(container)
            for name in scalar:
                self.scalar_ret_fns.setdefault(name, set()).add(fn_key)
        for sub in ast.walk(node):
            if isinstance(sub, ast.Call) and (cname := _py_base_name(sub.func)):
                self.ctor_fns.setdefault(cname, set()).add(fn_key)

    def eval_unpack_only(self, rel: str, node: ast.ClassDef, fields: int) -> dict[str, object] | None:
        if not _py_is_unpack_bag_class(node, fields) or node.name in self.disqualified:
            return None
        if len(self.ctor_fns.get(node.name, ())) != 1 or len(self.scalar_ret_fns.get(node.name, ())) != 1:
            return None
        breadth = max(1, len(self.ref_files.get(node.name, ())))
        remedy = (
            f"put cohesive methods on {node.name} or on a shared scope class instead of returning a 0-method value bag"
            if fields >= 4
            else f"return the {fields} values directly or put cohesive methods on {node.name}"
        )
        return {
            "file": rel,
            "line": node.lineno,
            "rule": "type-lifetime",
            "message": f"private 0-method class {node.name} ({fields} fields) is only returned by 1 helper and unpacked by callers (0 param/field refs); {remedy}",
            "source": "pycheck:type-lifetime:unpack-return-bag",
            "severity": "error",
            "symbol": node.name,
            "value": breadth,
        }


_PY_STATUS_FIELD_NAMES = frozenset({"found", "matched", "exists", "valid", "ok", "handled"})
_PY_ABSTRACT_BASES = frozenset({"Protocol", "ABC", "Enum", "IntEnum", "StrEnum", "TypedDict"})


def _py_status_fields(node: ast.ClassDef) -> list[str]:
    out: list[str] = []
    for stmt in node.body:
        if not isinstance(stmt, ast.AnnAssign) or not isinstance(stmt.target, ast.Name):
            continue
        if _py_base_name(stmt.annotation) == "bool" and stmt.target.id.lower() in _PY_STATUS_FIELD_NAMES:
            out.append(stmt.target.id)
    return out


def _py_unit_protocol_methods(corpus: Corpus) -> dict[str, set[str]]:
    protos: dict[str, set[str]] = {}
    for path in corpus.unit_files:
        if is_test_file(path):
            continue
        for node in corpus.trees[path].body:
            if not isinstance(node, ast.ClassDef):
                continue
            if not ({_py_base_name(b) for b in node.bases} & {"Protocol", "ABC"}):
                continue
            if mset := _py_class_non_dunder_methods(node):
                protos[node.name] = mset
    return protos


def _py_class_poly_bases(node: ast.ClassDef, mset: set[str], protos: dict[str, set[str]]) -> list[str]:
    bases = [bname for b in node.bases if (bname := _py_base_name(b)) and bname not in _PY_ABSTRACT_BASES]
    for pname, req in protos.items():
        if req <= mset:
            bases.append(f"iface:{pname}")
    return sorted(set(bases))


def _py_to_prod_type_entry(rel: str, node: ast.ClassDef, protos: dict[str, set[str]]) -> dict[str, object] | None:
    if any(_py_base_name(b) in _PY_ABSTRACT_BASES for b in node.bases):
        return None
    mset = _py_class_non_dunder_methods(node)
    status = _py_status_fields(node)
    bases = _py_class_poly_bases(node, mset, protos)
    entry: dict[str, object] = {
        "file": rel,
        "line": node.lineno,
        "name": node.name,
        "exported": not _py_is_private_name(node.name),
        "fields": len(_py_class_all_fields(node)),
        "methods": sorted(mset),
    }
    if status:
        entry["statusFields"] = status
    if bases:
        entry["bases"] = bases
    return entry


def _py_collect_unit_prod_types(corpus: Corpus) -> list[dict[str, object]]:
    protos = _py_unit_protocol_methods(corpus)
    keyed: list[tuple[tuple[str, int, str], dict[str, object]]] = []
    for path in corpus.unit_files:
        if is_test_file(path):
            continue
        rel = corpus.rel_to_unit(path)
        for node in corpus.trees[path].body:
            if isinstance(node, ast.ClassDef) and (entry := _py_to_prod_type_entry(rel, node, protos)):
                keyed.append(((rel, node.lineno, node.name), entry))
    keyed.sort(key=lambda pair: pair[0])
    return [entry for _, entry in keyed]


def _py_is_one_method_param_bag(
    node: ast.ClassDef,
    field_count: int,
    sig_refs: dict[str, set[str]],
    ext_calls: dict[str, set[str]],
) -> bool:
    if not _py_is_private_name(node.name) or node.bases or field_count < _PY_PARAM_BAG_MIN_FIELDS:
        return False
    if sig_refs.get(node.name):
        return False
    methods = _py_class_non_dunder_methods(node)
    if not (1 <= len(methods) <= 2):
        return False
    return len(ext_calls.get(node.name, set())) <= 1


def _py_eval_class_lifetime(
    rel: str,
    node: ast.ClassDef,
    methods_by_class: dict[str, set[str]],
    sig_refs: dict[str, set[str]],
    ext_calls: dict[str, set[str]],
    bag_index: _PyReturnBagIndex,
) -> dict[str, object] | None:
    all_fields = len(_py_class_all_fields(node))
    if _py_is_one_method_param_bag(node, all_fields, sig_refs, ext_calls):
        return {"file": rel, "line": node.lineno, "rule": "type-lifetime", "message": f"private class {node.name} has {all_fields} fields, 0 signature refs, and only 1 externally-called method; replace one-shot builder/parameter bag with a shared multi-method scope class (>= 3 methods) or direct parameters", "source": "pycheck:type-lifetime", "severity": "error", "symbol": node.name, "value": 1}
    if hit := bag_index.eval_unpack_only(rel, node, all_fields):
        return hit
    if node.name.endswith(("Options", "Config")):
        return None
    is_private = _py_is_private_name(node.name)
    if any(_py_base_name(b) == "Protocol" for b in node.bases):
        return _py_eval_protocol_lifetime(rel, node, methods_by_class) if is_private else None
    fields = len(_py_ann_assign_fields(node))
    amber, red, scope = (
        (_PY_PRIVATE_AMBER_FIELDS, _PY_PRIVATE_RED_FIELDS, "private")
        if is_private
        else (_PY_PUBLIC_AMBER_FIELDS, _PY_PUBLIC_RED_FIELDS, "public")
    )
    if fields > red:
        return {"file": rel, "line": node.lineno, "rule": "type-lifetime", "message": f"{scope} class {node.name} has {fields} fields (max {red}); keep only shared client/config fields on the class and pass per-call inputs as method parameters", "source": "pycheck:type-lifetime", "severity": "error", "symbol": node.name, "value": fields}
    if fields >= amber:
        return {"file": rel, "line": node.lineno, "rule": "type-lifetime", "message": f"{scope} class {node.name} has {fields} fields (approaching limit {red})", "source": "pycheck:type-lifetime", "severity": "advisory", "symbol": node.name, "value": fields}
    return None


def _py_index_class_methods(all_trees: list[tuple[str, ast.AST]]) -> dict[str, set[str]]:
    return {
        node.name: _py_class_non_dunder_methods(node)
        for _, tree in all_trees
        for node in ast.walk(tree)
        if isinstance(node, ast.ClassDef)
    }


def _py_collect_type_lifetime(
    prod_trees: list[tuple[str, ast.AST]],
    all_trees: list[tuple[str, ast.AST]],
    selected_rels: set[str],
) -> list[dict[str, object]]:
    methods_by_class = _py_index_class_methods(all_trees)
    prod_methods = _py_index_class_methods(prod_trees)
    sig_refs = _py_collect_sig_type_refs(prod_trees)
    ext_calls = _py_collect_ext_method_calls(prod_trees, prod_methods)
    bag_index = _PyReturnBagIndex(prod_trees)
    findings: list[dict[str, object]] = []
    for rel, tree in prod_trees:
        if rel not in selected_rels:
            continue
        for node in ast.walk(tree):
            if isinstance(node, ast.ClassDef) and (hit := _py_eval_class_lifetime(rel, node, methods_by_class, sig_refs, ext_calls, bag_index)):
                findings.append(hit)
    return findings


def _py_tuple_return_width(node: ast.FunctionDef | ast.AsyncFunctionDef) -> int:
    ann = node.returns
    if isinstance(ann, ast.Subscript) and _py_base_name(ann.value) in ("tuple", "Tuple") and isinstance(ann.slice, ast.Tuple):
        elts = ann.slice.elts
        if not (len(elts) == 2 and isinstance(elts[1], ast.Constant) and elts[1].value is Ellipsis):
            return len(elts)
    max_width = 0
    for stmt in node.body:
        if isinstance(stmt, ast.Return) and isinstance(stmt.value, ast.Tuple):
            max_width = max(max_width, len(stmt.value.elts))
    return max_width


def _py_collect_wide_return_tuples(prod_trees: list[tuple[str, ast.AST]], selected_rels: set[str]) -> list[dict[str, object]]:
    findings: list[dict[str, object]] = []
    for rel, tree in prod_trees:
        if rel not in selected_rels:
            continue
        for node in ast.walk(tree):
            if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) or not _py_is_private_name(node.name):
                continue
            width = _py_tuple_return_width(node)
            if width >= 4:
                findings.append({
                    "file": rel,
                    "line": node.lineno,
                    "rule": "wide-return-tuple",
                    "message": f"private {node.name} returns {width} positional values (max 3); put cohesive methods on a shared scope class instead of returning a wide positional tuple",
                    "source": "pycheck:wide-return-tuple",
                    "severity": "advisory",
                    "symbol": node.name,
                    "value": width,
                })
    return findings


def _collect_design_rule_findings(corpus: Corpus, selected_set: set[Path], dup_opts: _DupOpts = _DEFAULT_DUP_OPTS) -> list[dict[str, object]]:
    selected_rels = {corpus.rel_to_unit(p) for p in selected_set}
    prod_trees: list[tuple[str, ast.AST]] = []
    all_trees: list[tuple[str, ast.AST]] = []
    for path in corpus.unit_files:
        tree = corpus.trees.get(path)
        if tree is None:
            continue
        rel = corpus.rel_to_unit(path)
        all_trees.append((rel, tree))
        if not is_test_file(path):
            prod_trees.append((rel, tree))
    findings = (
        _py_collect_mode_params(prod_trees, selected_rels)
        + _py_collect_eager_error_args(prod_trees, selected_rels)
        + _py_collect_type_lifetime(prod_trees, all_trees, selected_rels)
        + _py_collect_wide_return_tuples(prod_trees, selected_rels)
        + _py_collect_redundant_receiver_params(prod_trees, selected_rels)
        + _py_collect_single_caller_leaves(corpus, selected_rels)
        + _py_collect_single_use_globals(prod_trees, selected_rels)
        + _py_collect_large_string_literals(corpus, selected_set)
        + _py_collect_dup_code(corpus, prod_trees, selected_rels, dup_opts)
        + _py_collect_file_budget(corpus, selected_rels, dup_opts)
        + _py_collect_redundant_tests(corpus, selected_rels)
        + _load_sibling_module("_pycheck_test_rules").collect_iter2_rule_findings(corpus, selected_set, selected_rels)
        + _load_sibling_module("_pycheck_fallback_rules").collect_fallback_rule_findings(corpus, selected_rels)
    )
    findings.sort(key=lambda item: (str(item["file"]), int(str(item["line"])), str(item["rule"])))
    return findings


def _load_sibling_module(module_name: str) -> Any:
    sys.modules.setdefault("pycheck", sys.modules[__name__])
    tool_dir = str(Path(__file__).resolve().parent)
    if tool_dir not in sys.path:
        sys.path.insert(0, tool_dir)
    return importlib.import_module(module_name)


def _py_assigned_self_attrs(fn: ast.FunctionDef | ast.AsyncFunctionDef) -> set[str]:
    assigned: set[str] = set()
    for sub in ast.walk(fn):
        if isinstance(sub, ast.Assign):
            for tgt in sub.targets:
                if isinstance(tgt, ast.Attribute) and isinstance(tgt.value, ast.Name) and tgt.value.id == "self":
                    assigned.add(tgt.attr)
    return assigned


def _py_class_attrs(cls: ast.ClassDef) -> set[str]:
    attrs = {name for name, _ in _py_ann_assign_fields(cls)}
    for item in cls.body:
        if isinstance(item, ast.Assign):
            attrs.update(t.id for t in item.targets if isinstance(t, ast.Name))
        elif isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
            attrs.update(_py_assigned_self_attrs(item))
    return attrs


def _py_index_method_calls(prod_trees: list[tuple[str, ast.AST]]) -> dict[str, list[ast.Call]]:
    by_name: dict[str, list[ast.Call]] = {}
    for _, tree in prod_trees:
        for sub in ast.walk(tree):
            if isinstance(sub, ast.Call) and isinstance(sub.func, ast.Attribute):
                by_name.setdefault(sub.func.attr, []).append(sub)
    return by_name


def _py_same_recv_attr(calls: list[ast.Call], pos_idx: int | None, pname: str) -> str:
    if not calls:
        return ""
    matched: set[str] = set()
    for call in calls:
        arg_node = _py_call_arg(call, pos_idx, pname)
        if not isinstance(arg_node, ast.Attribute) or not isinstance(call.func, ast.Attribute):
            return ""
        if ast.unparse(arg_node.value) != ast.unparse(call.func.value):
            return ""
        matched.add(arg_node.attr)
    return next(iter(matched)) if len(matched) == 1 else ""


def _py_redundant_method_params(
    rel: str,
    cls_name: str,
    method: ast.FunctionDef | ast.AsyncFunctionDef,
    cls_attrs: set[str],
    calls: list[ast.Call],
) -> list[dict[str, object]]:
    assigned = _py_assigned_self_attrs(method)
    pos = [a.arg for a in method.args.args if a.arg not in ("self", "cls")]
    slots: list[tuple[int | None, str]] = [(i, name) for i, name in enumerate(pos)]
    slots.extend((None, a.arg) for a in method.args.kwonlyargs)
    out: list[dict[str, object]] = []
    for pos_idx, pname in slots:
        same_attr = _py_same_recv_attr(calls, pos_idx, pname)
        if not same_attr or same_attr in assigned or (cls_attrs and same_attr not in cls_attrs):
            continue
        out.append({"file": rel, "line": method.lineno, "rule": "redundant-receiver-param", "message": f"method {cls_name}.{method.name} takes param {pname!r} always passed as receiver.{same_attr}; read self.{same_attr} directly", "source": "pycheck:redundant-receiver-param", "severity": "error", "symbol": f"{cls_name}.{method.name}", "value": 1})
    return out


def _py_eval_class_redundant_params(
    rel: str, cls: ast.ClassDef, calls_by_name: dict[str, list[ast.Call]]
) -> list[dict[str, object]]:
    cls_attrs = _py_class_attrs(cls)
    out: list[dict[str, object]] = []
    for item in cls.body:
        if not isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)) or item.name.startswith("__"):
            continue
        if not item.args.args or item.args.args[0].arg != "self":
            continue
        if method_calls := calls_by_name.get(item.name):
            out.extend(_py_redundant_method_params(rel, cls.name, item, cls_attrs, method_calls))
    return out


def _py_collect_redundant_receiver_params(prod_trees: list[tuple[str, ast.AST]], selected_rels: set[str]) -> list[dict[str, object]]:
    calls_by_name = _py_index_method_calls(prod_trees)
    findings: list[dict[str, object]] = []
    for rel, tree in prod_trees:
        if rel not in selected_rels:
            continue
        for cls in ast.walk(tree):
            if isinstance(cls, ast.ClassDef):
                findings.extend(_py_eval_class_redundant_params(rel, cls, calls_by_name))
    return findings


def _py_record_fn_callees(
    info: FunctionInfo, callers: dict[str, set[str]], callees_of: dict[str, set[str]]
) -> None:
    for sub in ast.walk(info.node):
        if isinstance(sub, ast.Call) and (cname := _py_callee_name(sub)) and cname != info.bare:
            callers.setdefault(cname, set()).add(info.qualified)
            callees_of.setdefault(info.qualified, set()).add(cname)


def _py_eval_leaf_fn(rel: str, fn: ast.FunctionDef | ast.AsyncFunctionDef, callers: dict[str, set[str]]) -> dict[str, object] | None:
    fn_callers = callers.get(fn.name, ())
    if not _py_is_private_name(fn.name) or len(fn_callers) != 1:
        return None
    lines = (fn.end_lineno or fn.lineno) - fn.lineno + 1
    branches = sum(1 for sub in ast.walk(fn) if isinstance(sub, (ast.If, ast.For, ast.AsyncFor, ast.While)))
    if lines > 6 or branches > 1:
        return None
    sole_caller = next(iter(fn_callers))
    return {"file": rel, "line": fn.lineno, "rule": "single-caller-leaf", "message": f"private {fn.name} has 1 caller, {lines} lines, <= 1 branch; consider inlining instead of micro-slicing", "source": "pycheck:single-caller-leaf", "severity": "commit-hint", "symbol": fn.name, "caller": sole_caller, "value": 1}


def _py_shared_private_callees(prod_funcs: list[FunctionInfo], callers: dict[str, set[str]]) -> set[str]:
    return {info.bare for info in prod_funcs if _py_is_private_name(info.bare) and len(callers.get(info.bare, ())) >= 2}


def _py_collect_single_caller_leaves(corpus: Corpus, selected_rels: set[str]) -> list[dict[str, object]]:
    prod_funcs = [info for info in corpus.functions if info.rel_unit and not is_test_file(info.path)]
    callers: dict[str, set[str]] = {}
    callees_of: dict[str, set[str]] = {}
    for info in prod_funcs:
        _py_record_fn_callees(info, callers, callees_of)
    shared_priv = _py_shared_private_callees(prod_funcs, callers)
    findings: list[dict[str, object]] = []
    for info in prod_funcs:
        if info.rel_unit not in selected_rels or (callees_of.get(info.qualified, set()) & shared_priv):
            continue
        if hit := _py_eval_leaf_fn(info.rel_unit, info.node, callers):
            findings.append(hit)
    return findings


def _py_func_ident_sets(prod_trees: list[tuple[str, ast.AST]]) -> dict[str, set[str]]:
    refs: dict[str, set[str]] = {}
    for _, tree in prod_trees:
        for fn in ast.walk(tree):
            if not isinstance(fn, (ast.FunctionDef, ast.AsyncFunctionDef)):
                continue
            for sub in ast.walk(fn):
                if isinstance(sub, ast.Name):
                    refs.setdefault(sub.id, set()).add(fn.name)
    return refs


def _py_single_use_global_in_stmt(rel: str, stmt: ast.stmt, func_refs: dict[str, set[str]]) -> dict[str, object] | None:
    if not isinstance(stmt, ast.Assign) or len(stmt.targets) != 1 or not isinstance(stmt.targets[0], ast.Name):
        return None
    name = stmt.targets[0].id
    if not _py_is_private_name(name) or name.isupper() or not isinstance(stmt.value, ast.Constant):
        return None
    if len(func_refs.get(name, ())) != 1:
        return None
    return {"file": rel, "line": stmt.lineno, "rule": "single-use-global", "message": f"private module var {name} is used in only 1 function; scope it locally", "source": "pycheck:single-use-global", "severity": "advisory"}


def _py_collect_single_use_globals(prod_trees: list[tuple[str, ast.AST]], selected_rels: set[str]) -> list[dict[str, object]]:
    func_refs = _py_func_ident_sets(prod_trees)
    findings: list[dict[str, object]] = []
    for rel, tree in prod_trees:
        if rel not in selected_rels or not isinstance(tree, ast.Module):
            continue
        for stmt in tree.body:
            if hit := _py_single_use_global_in_stmt(rel, stmt, func_refs):
                findings.append(hit)
    return findings


def _py_docstring_ids(tree: ast.AST) -> set[int]:
    ids: set[int] = set()
    for node in ast.walk(tree):
        if isinstance(node, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)) and node.body:
            first = node.body[0]
            if isinstance(first, ast.Expr) and isinstance(first.value, ast.Constant) and isinstance(first.value.value, str):
                ids.add(id(first.value))
    return ids


_PY_PROD_STR_LIMITS = (_PY_PROD_STR_RED_LINES, _PY_PROD_STR_RED_CHARS, _PY_PROD_STR_AMBER_LINES, _PY_PROD_STR_AMBER_CHARS)
_PY_TEST_STR_LIMITS = (_PY_TEST_STR_RED_LINES, _PY_TEST_STR_RED_CHARS, _PY_TEST_STR_AMBER_LINES, _PY_TEST_STR_AMBER_CHARS)


def _py_eval_str_size(rel: str, line: int, symbol: str, text: str, limits: tuple[int, int, int, int]) -> dict[str, object] | None:
    lines = text.count("\n") + 1
    chars = len(text)
    red_l, red_c, amb_l, amb_c = limits
    if lines > red_l and chars > red_c:
        return {"file": rel, "line": line, "rule": "large-string-literal", "message": f"string literal is {lines} lines / {chars} chars (max {red_l} lines / {red_c} chars); extract to a fixture file with the proper extension", "source": "pycheck:large-string-literal", "severity": "error", "symbol": symbol, "value": chars}
    if lines >= amb_l and chars >= amb_c:
        return {"file": rel, "line": line, "rule": "large-string-literal", "message": f"string literal is {lines} lines / {chars} chars (approaching limit {red_l} lines / {red_c} chars); consider extracting to a fixture file", "source": "pycheck:large-string-literal", "severity": "advisory", "symbol": symbol, "value": chars}
    return None


def _py_stmt_owner(stmt: ast.stmt) -> str:
    if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
        return stmt.name
    if isinstance(stmt, ast.Assign) and stmt.targets and isinstance(stmt.targets[0], ast.Name):
        return stmt.targets[0].id
    if isinstance(stmt, ast.AnnAssign) and isinstance(stmt.target, ast.Name):
        return stmt.target.id
    return "module"


def _py_walk_file_strings(
    node: ast.AST,
    owner: str,
    rel: str,
    source: str,
    doc_ids: set[int],
    limits: tuple[int, int, int, int],
) -> list[dict[str, object]]:
    if isinstance(node, ast.JoinedStr):
        seg = ast.get_source_segment(source, node) or ""
        hit = _py_eval_str_size(rel, node.lineno, owner, seg, limits)
        return [hit] if hit else []
    if isinstance(node, ast.Constant) and isinstance(node.value, str) and id(node) not in doc_ids:
        hit = _py_eval_str_size(rel, node.lineno, owner, node.value, limits)
        return [hit] if hit else []
    out: list[dict[str, object]] = []
    for child in ast.iter_child_nodes(node):
        out.extend(_py_walk_file_strings(child, owner, rel, source, doc_ids, limits))
    return out


def _py_scan_file_strings(rel: str, tree: ast.AST, source: str, limits: tuple[int, int, int, int]) -> list[dict[str, object]]:
    doc_ids = _py_docstring_ids(tree)
    stmts = tree.body if isinstance(tree, ast.Module) else [tree]
    out: list[dict[str, object]] = []
    for stmt in stmts:
        owner = _py_stmt_owner(stmt) if isinstance(stmt, ast.stmt) else "module"
        out.extend(_py_walk_file_strings(stmt, owner, rel, source, doc_ids, limits))
    return out


def _py_collect_large_string_literals(corpus: Corpus, selected_set: set[Path]) -> list[dict[str, object]]:
    findings: list[dict[str, object]] = []
    for path in corpus.unit_files:
        tree = corpus.trees.get(path) if path in selected_set else None
        if tree is None:
            continue
        source = corpus.sources.get(path, "")
        head = source[:200]
        if "Code generated" in head and "DO NOT EDIT" in head:
            continue
        limits = _PY_TEST_STR_LIMITS if is_test_file(path) else _PY_PROD_STR_LIMITS
        findings.extend(_py_scan_file_strings(corpus.rel_to_unit(path), tree, source, limits))
    return findings


_PY_DUP_NOISE = {"len", "str", "int", "float", "bool", "list", "dict", "set", "tuple", "range", "isinstance", "print", "sorted", "enumerate", "zip", "min", "max", "sum", "any", "all", "walk", "iter_child_nodes", "get", "add", "append", "extend", "items", "keys", "values", "id"}
_PY_META_FIELDS = {"name", "file", "line", "id"}
_PY_DUP_SIGNALS = {
    "iface": "error:duplicate-interface",
    "mock": "error:duplicate-mock",
    "enum": "error:duplicate-enum",
    "error": "error:duplicate-error",
    "struct": "error:duplicate-struct",
}


def _py_control_token(node: ast.AST) -> str:
    if isinstance(node, ast.If):
        return "IF"
    if isinstance(node, (ast.For, ast.AsyncFor, ast.While)):
        return "LOOP"
    if isinstance(node, ast.Return):
        return "RET"
    return ""


def _py_preorder_nodes(root: ast.AST) -> list[ast.AST]:
    out: list[ast.AST] = []
    stack: list[ast.AST] = [root]
    while stack:
        node = stack.pop()
        out.append(node)
        stack.extend(reversed(list(ast.iter_child_nodes(node))))
    return out


def _py_dup_record_node(n: ast.AST, fn_name: str, toks: list[str], callees: set[str], selectors: set[str]) -> None:
    if tok := _py_control_token(n):
        toks.append(tok)
        return
    if isinstance(n, ast.Call):
        cname = _py_callee_name(n)
        if cname and cname not in _PY_DUP_NOISE:
            toks.append("CALL:" + cname)
            if cname != fn_name:
                callees.add(cname)
        return
    if isinstance(n, ast.Attribute) and n.attr not in _PY_DUP_NOISE and not n.attr.startswith("__"):
        selectors.add(n.attr)


def _py_dup_tokenize(fn: ast.AST) -> tuple[list[str], set[str], set[str]]:
    toks: list[str] = []
    callees: set[str] = set()
    selectors: set[str] = set()
    fn_name = fn.name if isinstance(fn, (ast.FunctionDef, ast.AsyncFunctionDef)) else ""
    for n in _py_preorder_nodes(fn):
        _py_dup_record_node(n, fn_name, toks, callees, selectors)
    return toks, callees, selectors


def _py_bigrams(toks: list[str]) -> set[str]:
    if len(toks) < 2:
        return set()
    return {f"{toks[i]}|{toks[i + 1]}" for i in range(len(toks) - 1)}


def _py_ngrams(toks: list[str], n: int) -> set[str]:
    if len(toks) < n:
        return {"|".join(toks)} if toks else set()
    return {"|".join(toks[i : i + n]) for i in range(len(toks) - n + 1)}


def _py_jaccard(a: set[str], b: set[str]) -> float:
    if not a or not b:
        return 0.0
    inter = len(a & b)
    return inter / (len(a) + len(b) - inter)


def _py_overlap(a: set[str], b: set[str]) -> tuple[float, int]:
    if not a or not b:
        return 0.0, 0
    inter = len(a & b)
    return inter / min(len(a), len(b)), inter


def _py_make_dup(
    a: _PyDupFunc | _PyDupClass,
    b: _PyDupFunc | _PyDupClass,
    sev_sig: str,
    sym_a: str,
    sym_b: str,
    msg: str,
) -> dict[str, object]:
    sev, signal = sev_sig.split(":", 1)
    pair = sorted([sym_a, sym_b])
    return {
        "file": a.file,
        "line": a.line,
        "rule": "dup-code",
        "message": msg,
        "source": f"pycheck:dup-code:{signal}",
        "severity": sev,
        "symbol": f"pair:{pair[0]}|{pair[1]}",
        "value": 1,
        "spanA": {"file": a.file, "startLine": a.line, "endLine": max(a.end_line, a.line)},
        "spanB": {"file": b.file, "startLine": b.line, "endLine": max(b.end_line, b.line)},
    }


class _PyDupFunc(NamedTuple):
    file: str
    line: int
    end_line: int
    qual: str
    bigrams: set[str]
    grams: set[str]
    callees: set[str]
    selectors: set[str]
    exact_body: str
    thin_wrapper: bool = False


def _py_is_docstring_stmt(stmt: ast.stmt) -> bool:
    return isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Constant) and isinstance(stmt.value.value, str)


def _py_body_stmts(node: ast.FunctionDef | ast.AsyncFunctionDef) -> list[ast.stmt]:
    return node.body[1:] if node.body and _py_is_docstring_stmt(node.body[0]) else node.body


def _py_exact_body(node: ast.FunctionDef | ast.AsyncFunctionDef) -> str:
    stmts = _py_body_stmts(node)
    if not stmts:
        return ""
    unparsed = "\n".join(ast.unparse(s) for s in stmts)
    norm = " ".join(unparsed.split())
    if len(stmts) < 2 and len(norm.replace(" ", "")) < 40:
        return ""
    return norm


def _py_build_dup_func(rel: str, node: ast.FunctionDef | ast.AsyncFunctionDef, cls_name: str = "") -> _PyDupFunc | None:
    toks, callees, selectors = _py_dup_tokenize(node)
    exact = _py_exact_body(node)
    bigrams = _py_bigrams(toks)
    grams = _py_ngrams(toks, 3) if len(toks) >= 4 else set()
    if not (grams or exact or (cls_name and bigrams)):
        return None
    thin = cyclomatic_of(node) <= 3 and (len(_py_body_stmts(node)) <= 6 or len(toks) <= 8)
    qual = f"{cls_name}.{node.name}" if cls_name else node.name
    end_line = getattr(node, "end_lineno", node.lineno) or node.lineno
    return _PyDupFunc(rel, node.lineno, end_line, qual, bigrams, grams, callees, selectors, exact, thin)


def _py_walk_dup_funcs(stmts: list[ast.stmt], rel: str, cls_name: str, out: list[_PyDupFunc]) -> None:
    for node in stmts:
        if isinstance(node, ast.ClassDef):
            _py_walk_dup_funcs(node.body, rel, node.name, out)
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and not node.name.startswith("__"):
            if profile := _py_build_dup_func(rel, node, cls_name):
                out.append(profile)


def _py_index_dup_funcs(prod_trees: list[tuple[str, ast.AST]]) -> list[_PyDupFunc]:
    profiles: list[_PyDupFunc] = []
    for rel, tree in prod_trees:
        if isinstance(tree, ast.Module):
            _py_walk_dup_funcs(tree.body, rel, "", profiles)
    return profiles


def _py_are_sibling_delegating_wrappers(a: _PyDupFunc, b: _PyDupFunc) -> bool:
    if not (a.thin_wrapper and b.thin_wrapper):
        return False
    bare_a = a.qual.rpartition(".")[2]
    bare_b = b.qual.rpartition(".")[2]
    return any(c != bare_a and c != bare_b for c in (a.callees & b.callees))


def _py_is_parallel_candidate(a: _PyDupFunc, b: _PyDupFunc) -> bool:
    recv_a, _, bare_a = a.qual.rpartition(".")
    recv_b, _, bare_b = b.qual.rpartition(".")
    if bare_a != bare_b or not recv_a or not recv_b or recv_a == recv_b:
        return False
    return bool(a.bigrams and b.bigrams)


def _py_parallel_advice(ov2: float, inter_call: int, ov_sel: float, inter_sel: int) -> str:
    if (ov2 >= 0.60 and (inter_call >= 1 or inter_sel >= 2)) or (ov_sel >= 0.65 and inter_sel >= 3):
        return "double-check whether shared logic can be extracted without changing error contracts or log levels"
    if ov2 >= 0.40 or (ov_sel >= 0.50 and inter_sel >= 2):
        return "double-check whether shared setup can be extracted"
    return ""


def _py_eval_parallel_method(a: _PyDupFunc, b: _PyDupFunc) -> dict[str, object] | None:
    if not _py_is_parallel_candidate(a, b) or _py_are_sibling_delegating_wrappers(a, b):
        return None
    ov2, _ = _py_overlap(a.bigrams, b.bigrams)
    _, inter_call = _py_overlap(a.callees, b.callees)
    ov_sel, inter_sel = _py_overlap(a.selectors, b.selectors)
    advice = _py_parallel_advice(ov2, inter_call, ov_sel, inter_sel)
    if not advice:
        return None
    score = max(ov2, ov_sel)
    msg = f"parallel receiver methods {a.qual} ({a.file}) and {b.qual} ({b.file}) duplicate logic (overlap={score:.2f}); {advice}"
    return _py_make_dup(a, b, "advisory:parallel-method", a.qual, b.qual, msg)


def _py_eval_func_pair(a: _PyDupFunc, b: _PyDupFunc) -> dict[str, object] | None:
    if a.exact_body and a.exact_body == b.exact_body:
        return _py_make_dup(a, b, "error:exact-body", a.qual, b.qual, f"exact duplicate function body: {a.qual} ({a.file}) and {b.qual} ({b.file})")
    if hit := _py_eval_parallel_method(a, b):
        return hit
    if not (a.grams and b.grams):
        return None
    _, shared_callees = _py_overlap(a.callees, b.callees)
    if shared_callees < 1 or _py_jaccard(a.grams, b.grams) < 0.45:
        return None
    if _py_are_sibling_delegating_wrappers(a, b):
        return None
    return _py_make_dup(a, b, "advisory:similar-function", a.qual, b.qual, f"duplicated function logic: {a.qual} ({a.file}) and {b.qual} ({b.file})")


def _py_dup_func_findings(prod_trees: list[tuple[str, ast.AST]], selected_rels: set[str]) -> list[dict[str, object]]:
    profiles = _py_index_dup_funcs(prod_trees)
    out: list[dict[str, object]] = []
    for i, a in enumerate(profiles):
        for b in profiles[i + 1 :]:
            if a.file not in selected_rels and b.file not in selected_rels:
                continue
            if hit := _py_eval_func_pair(a, b):
                out.append(hit)
    return out


def _py_is_mock_name(name: str) -> bool:
    low = name.lower()
    return "mock" in low or "fake" in low or "stub" in low


def _py_classify_prod_class(node: ast.ClassDef, rel: str) -> str:
    bases = {_py_base_name(b) for b in node.bases}
    if "Protocol" in bases:
        return "iface"
    if bases & {"Enum", "StrEnum", "IntEnum"}:
        return "enum"
    if "Exception" in bases or node.name.endswith("Error"):
        return "error"
    if _py_is_mock_name(node.name) and ("testutils" in rel or "testhelpers" in rel):
        return "mock"
    return "config" if node.name.endswith(("Config", "Options", "Request", "Response")) else "struct"


class _PyDupClass(NamedTuple):
    file: str
    line: int
    end_line: int
    name: str
    kind: str
    fields: set[str]
    typed_fields: set[str]
    methods: set[str]
    vals: set[str]


def _py_norm_type(node: ast.AST | None) -> str:
    if node is None:
        return ""
    return "".join(ast.unparse(node).split()).lower()


def _py_self_attr_name(target: ast.AST) -> str:
    if isinstance(target, ast.Attribute) and isinstance(target.value, ast.Name) and target.value.id == "self":
        return target.attr.lower()
    return ""


def _py_init_param_types(init_fn: ast.FunctionDef) -> dict[str, str]:
    params: dict[str, str] = {}
    for arg in init_fn.args.args + init_fn.args.kwonlyargs:
        if arg.arg != "self" and arg.annotation is not None:
            params[arg.arg] = _py_norm_type(arg.annotation)
    return params


def _py_record_init_stmt(stmt: ast.stmt, param_types: dict[str, str], field_map: dict[str, str]) -> None:
    if isinstance(stmt, ast.AnnAssign):
        if name := _py_self_attr_name(stmt.target):
            field_map[name] = _py_norm_type(stmt.annotation)
        return
    if not isinstance(stmt, ast.Assign):
        return
    typ = param_types.get(stmt.value.id, "") if isinstance(stmt.value, ast.Name) else ""
    for tgt in stmt.targets:
        if name := _py_self_attr_name(tgt):
            field_map.setdefault(name, typ)


def _py_record_init_fields(init_fn: ast.FunctionDef, field_map: dict[str, str]) -> None:
    param_types = _py_init_param_types(init_fn)
    for stmt in init_fn.body:
        _py_record_init_stmt(stmt, param_types, field_map)


def _py_class_field_map(node: ast.ClassDef) -> dict[str, str]:
    field_map: dict[str, str] = {}
    for it in node.body:
        if isinstance(it, ast.AnnAssign) and isinstance(it.target, ast.Name):
            field_map[it.target.id.lower()] = _py_norm_type(it.annotation)
        elif isinstance(it, ast.FunctionDef) and it.name == "__init__":
            _py_record_init_fields(it, field_map)
    return field_map


def _py_class_members(node: ast.ClassDef) -> tuple[set[str], set[str], set[str], set[str]]:
    field_map = _py_class_field_map(node)
    fields = set(field_map)
    typed_fields = {f"{name}:{typ}" if typ else name for name, typ in field_map.items()}
    methods = {it.name for it in node.body if isinstance(it, (ast.FunctionDef, ast.AsyncFunctionDef)) and not it.name.startswith("__")}
    vals = {str(it.value.value).lower() for it in node.body if isinstance(it, ast.Assign) and isinstance(it.value, ast.Constant)}
    return fields, typed_fields, methods, vals


def _py_dup_class_kind(rel: str, kind: str, opts: _DupOpts) -> str:
    if kind == "config":
        return "struct" if opts.dup_configs else ""
    if kind == "iface" and (not opts.dup_interfaces or any(rel.startswith(p) for p in opts.dup_iface_exclude)):
        return ""
    return kind


def _py_eval_overlap_pair(a: _PyDupClass, b: _PyDupClass, kind: str) -> dict[str, object] | None:
    set_a, set_b, noun = (a.vals, b.vals, "values") if kind == "enum" else (a.methods, b.methods, "methods")
    ov, inter = _py_overlap(set_a, set_b)
    if ov < 0.70 or inter < 2:
        return None
    if kind in ("iface", "enum"):
        sig = "duplicate-interface" if kind == "iface" else "duplicate-enum"
        if len(set_a) == len(set_b) and inter == len(set_a):
            msg = f"duplicated {kind}: {a.name} ({a.file}) and {b.name} ({b.file}) share {inter} {noun} (jaccard=1.00)"
            return _py_make_dup(a, b, f"error:{sig}", a.name, b.name, msg)
        msg = f"duplicated {kind}: {a.name} ({a.file}) and {b.name} ({b.file}) share {inter} {noun} (overlap={ov:.2f}); double-check whether these belong in a shared definition"
        return _py_make_dup(a, b, f"advisory:{sig}", a.name, b.name, msg)
    msg = f"duplicated {kind}: {a.name} ({a.file}) and {b.name} ({b.file}) share {inter} {noun}"
    return _py_make_dup(a, b, _PY_DUP_SIGNALS[kind], a.name, b.name, msg)


def _py_eval_struct_pair(a: _PyDupClass, b: _PyDupClass) -> dict[str, object] | None:
    shared_typed = a.typed_fields & b.typed_fields
    non_meta_typed = sum(1 for tok in shared_typed if tok.partition(":")[0] not in _PY_META_FIELDS)
    if non_meta_typed < 3:
        return None
    jf = _py_jaccard(a.typed_fields, b.typed_fields)
    if jf >= 0.65:
        msg = f"duplicated struct: {a.name} ({a.file}) and {b.name} ({b.file}) share fields (jaccard={jf:.2f}); double-check whether they share one domain lifecycle before unifying"
        return _py_make_dup(a, b, "advisory:duplicate-struct", a.name, b.name, msg)
    ov_typed, inter_typed = _py_overlap(a.typed_fields, b.typed_fields)
    if non_meta_typed >= 6 or (ov_typed >= 0.60 and inter_typed >= 4):
        msg = f"similar struct: {a.name} ({a.file}) and {b.name} ({b.file}) share {inter_typed} typed fields (overlap={ov_typed:.2f}); double-check whether they share one domain lifecycle before unifying"
        return _py_make_dup(a, b, "advisory:similar-struct", a.name, b.name, msg)
    return None


def _py_eval_class_pair(a: _PyDupClass, b: _PyDupClass, opts: _DupOpts = _DEFAULT_DUP_OPTS) -> dict[str, object] | None:
    kind = _py_dup_class_kind(a.file, a.kind, opts)
    if not kind or kind != _py_dup_class_kind(b.file, b.kind, opts):
        return None
    if kind in ("iface", "mock", "enum"):
        return _py_eval_overlap_pair(a, b, kind)
    if kind == "struct":
        return _py_eval_struct_pair(a, b)
    non_meta = len((a.fields & b.fields) - _PY_META_FIELDS)
    jf = _py_jaccard(a.fields, b.fields)
    if non_meta < 2 or jf < 0.60:
        return None
    msg = f"duplicated {kind}: {a.name} ({a.file}) and {b.name} ({b.file}) share field jaccard={jf:.2f}"
    return _py_make_dup(a, b, _PY_DUP_SIGNALS[kind], a.name, b.name, msg)


def _py_file_dup_classes(rel: str, tree: ast.AST, test_file: bool) -> list[_PyDupClass]:
    out: list[_PyDupClass] = []
    for node in ast.walk(tree):
        if not isinstance(node, ast.ClassDef):
            continue
        low = node.name.lower()
        kind = "mock" if (test_file and any(k in low for k in ("mock", "fake", "stub"))) else ("" if test_file else _py_classify_prod_class(node, rel))
        if kind:
            fields, typed_fields, methods, vals = _py_class_members(node)
            end_line = getattr(node, "end_lineno", node.lineno) or node.lineno
            out.append(_PyDupClass(rel, node.lineno, end_line, node.name, kind, fields, typed_fields, methods, vals))
    return out


def _py_index_dup_classes(corpus: Corpus) -> list[_PyDupClass]:
    classes: list[_PyDupClass] = []
    for path in corpus.unit_files:
        if tree := corpus.trees.get(path):
            classes.extend(_py_file_dup_classes(corpus.rel_to_unit(path), tree, is_test_file(path)))
    return classes


def _py_dup_class_findings(corpus: Corpus, selected_rels: set[str], opts: _DupOpts = _DEFAULT_DUP_OPTS) -> list[dict[str, object]]:
    classes = _py_index_dup_classes(corpus)
    out: list[dict[str, object]] = []
    for i, a in enumerate(classes):
        for b in classes[i + 1 :]:
            if a.file in selected_rels or b.file in selected_rels:
                if hit := _py_eval_class_pair(a, b, opts):
                    out.append(hit)
    return out


def _py_collect_dup_code(corpus: Corpus, prod_trees: list[tuple[str, ast.AST]], selected_rels: set[str], opts: _DupOpts = _DEFAULT_DUP_OPTS) -> list[dict[str, object]]:
    return _py_dup_func_findings(prod_trees, selected_rels) + _py_dup_class_findings(corpus, selected_rels, opts)


def _py_import_node_matches(node: ast.stmt, stem: str, module: str) -> bool:
    suffix = "." + stem
    if isinstance(node, ast.Import):
        return any(a.name == module or a.name.endswith(suffix) for a in node.names)
    if not isinstance(node, ast.ImportFrom):
        return False
    mod = node.module or ""
    if mod in (stem, module) or mod.endswith(suffix):
        return True
    return any(a.name == stem for a in node.names)


def _py_all_top_funcs_private(tree: ast.Module) -> bool:
    found = False
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            found = True
            if not node.name.startswith("_"):
                return False
    return found


def _py_is_private_only_file(corpus: Corpus, path: Path) -> bool:
    if path.name == "__init__.py" or corpus.all_markers.get(path) is not None:
        return False
    tree = corpus.trees[path]
    if any(isinstance(n, ast.ClassDef) for n in tree.body):
        return False
    if path.name.startswith("_") or _py_all_top_funcs_private(tree):
        return True
    init_tree = corpus.trees.get(path.parent / "__init__.py")
    if init_tree is None:
        return False
    mod = corpus.modules[path]
    return not any(_py_import_node_matches(node, path.stem, mod) for node in init_tree.body)


def _py_record_ref_caller(
    corpus: Corpus, src_path: Path, resolved: tuple[str, str] | None, ext_callers: dict[Path, set[Path]]
) -> None:
    if resolved is None or resolved[0] != "symbol":
        return
    mod, _, sym = resolved[1].partition(":")
    tidx = corpus.top_level.get((mod, sym))
    if tidx is None:
        return
    target_path = corpus.functions[tidx].path
    if target_path != src_path and not is_test_file(target_path):
        ext_callers.setdefault(target_path, set()).add(src_path)


def _py_scan_file_ref_callers(
    corpus: Corpus, path: Path, tree: ast.Module, ext_callers: dict[Path, set[Path]]
) -> None:
    for node in ast.walk(tree):
        if isinstance(node, ast.Name):
            _py_record_ref_caller(corpus, path, corpus.resolve_name(path, node.id), ext_callers)
        elif isinstance(node, ast.Attribute):
            dotted = dotted_name(node)
            if dotted:
                _py_record_ref_caller(corpus, path, _resolve_call(corpus, path, dotted, None), ext_callers)


def _py_external_prod_callers(corpus: Corpus) -> dict[Path, set[Path]]:
    ext_callers: dict[Path, set[Path]] = {}
    for info in corpus.functions:
        if is_test_file(info.path):
            continue
        for tidx in info.resolved:
            target_path = corpus.functions[tidx].path
            if target_path != info.path and not is_test_file(target_path):
                ext_callers.setdefault(target_path, set()).add(info.path)
    for path, tree in corpus.trees.items():
        if not is_test_file(path):
            _py_scan_file_ref_callers(corpus, path, tree, ext_callers)
    return ext_callers


def _py_file_cog_and_counts(corpus: Corpus) -> tuple[dict[Path, int], dict[Path, int]]:
    file_cog: dict[Path, int] = {}
    file_func_count: dict[Path, int] = {}
    for info in corpus.functions:
        if is_test_file(info.path):
            continue
        file_cog[info.path] = file_cog.get(info.path, 0) + cognitive_of(info.node)
        file_func_count[info.path] = file_func_count.get(info.path, 0) + 1
    return file_cog, file_func_count


def _py_caller_label(corpus: Corpus, path: Path) -> str:
    return corpus.rel_to_unit(path) if corpus._in_unit(path) else path.name


def _py_is_shared_helper_file(caller_count: int, func_count: int, lines: int) -> bool:
    return caller_count >= 2 and (func_count >= 2 or lines >= 35)


def _py_is_fragment_file(cog: int, min_file_cog: int, func_count: int, lines: int) -> bool:
    return cog < min_file_cog and not (func_count >= 3 and lines >= 60)


def _py_eval_file_budget(
    corpus: Corpus,
    path: Path,
    callers: set[Path],
    file_cog: dict[Path, int],
    func_count: int,
    opts: _DupOpts,
) -> dict[str, object] | None:
    lines = line_count(corpus.sources.get(path, ""))
    if _py_is_shared_helper_file(len(callers), func_count, lines):
        return None
    rel = corpus.rel_to_unit(path)
    cog = file_cog.get(path, 0)
    if _py_is_fragment_file(cog, opts.min_file_cog, func_count, lines):
        caller_rels = sorted(_py_caller_label(corpus, c) for c in callers)
        return {
            "file": rel,
            "line": 1,
            "rule": "fragment-file",
            "message": f"private-only file {rel} has total_cognitive={cog} (min {opts.min_file_cog}) and 0 types/exports; inline into caller file(s) {', '.join(caller_rels)}",
            "source": "pycheck:fragment-file",
            "severity": "error",
            "symbol": rel,
            "value": 1,
        }
    calm_rels = sorted(
        _py_caller_label(corpus, c)
        for c in callers
        if file_cog.get(c, 0) < opts.split_file_cog and line_count(corpus.sources.get(c, "")) < 450
    )
    if calm_rels:
        joined = ", ".join(calm_rels)
        return {
            "file": rel,
            "line": 1,
            "rule": "premature-file-split",
            "message": f"private-only file {rel} split prematurely while caller file(s) {joined} are below split budget (cognitive < {opts.split_file_cog}, lines < 450); keep helpers in {joined}",
            "source": "pycheck:premature-file-split",
            "severity": "error",
            "symbol": rel,
            "value": 1,
        }
    return None


def _py_collect_file_budget(corpus: Corpus, selected_rels: set[str], opts: _DupOpts) -> list[dict[str, object]]:
    ext_callers = _py_external_prod_callers(corpus)
    file_cog, file_func_count = _py_file_cog_and_counts(corpus)
    findings: list[dict[str, object]] = []
    for path in corpus.unit_files:
        if is_test_file(path) or path not in corpus.trees or corpus.rel_to_unit(path) not in selected_rels:
            continue
        callers = ext_callers.get(path)
        func_count = file_func_count.get(path, 0)
        if not callers or func_count < 1 or not _py_is_private_only_file(corpus, path):
            continue
        if hit := _py_eval_file_budget(corpus, path, callers, file_cog, func_count, opts):
            findings.append(hit)
    return findings


def _py_record_test_callees(
    corpus: Corpus, info: FunctionInfo, direct_tests: dict[int, list[FunctionInfo]]
) -> None:
    if not info.rel_unit or not info.bare.startswith("test_"):
        return
    for tidx in info.resolved:
        if not is_test_file(corpus.functions[tidx].path):
            direct_tests.setdefault(tidx, []).append(info)


def _py_build_prod_graph(
    corpus: Corpus,
) -> tuple[dict[int, set[int]], dict[int, list[int]], dict[int, list[FunctionInfo]]]:
    prod_callees: dict[int, set[int]] = {}
    prod_callers: dict[int, list[int]] = {}
    direct_tests: dict[int, list[FunctionInfo]] = {}
    for info in corpus.functions:
        if is_test_file(info.path):
            _py_record_test_callees(corpus, info, direct_tests)
            continue
        for tidx in info.resolved:
            if tidx != info.index and not is_test_file(corpus.functions[tidx].path):
                prod_callees.setdefault(info.index, set()).add(tidx)
                prod_callers.setdefault(tidx, []).append(info.index)
    return prod_callees, prod_callers, direct_tests


def _py_single_caller_ancestors(corpus: Corpus, start_idx: int, prod_callers: dict[int, list[int]]) -> list[int]:
    ancestors: list[int] = []
    seen = {start_idx}
    curr = start_idx
    while len(prod_callers.get(curr, ())) == 1:
        parent = prod_callers[curr][0]
        if parent in seen:
            break
        seen.add(parent)
        ancestors.append(parent)
        if not is_private(corpus.functions[parent].bare):
            break
        curr = parent
    return ancestors


def _py_is_factory_name(bare: str) -> bool:
    trimmed = bare.lstrip("_")
    for prefix in ("new", "make"):
        if trimmed.startswith(prefix) and len(trimmed) > len(prefix):
            nxt = trimmed[len(prefix)]
            if nxt == "_" or nxt.isupper():
                return True
    return False


def _py_is_class_call(node: ast.AST | None) -> bool:
    if not isinstance(node, ast.Call):
        return False
    trimmed = _py_callee_name(node).lstrip("_")
    return bool(trimmed and trimmed[0].isupper())


def _py_assigned_inst_names(stmt: ast.stmt) -> list[str]:
    if isinstance(stmt, ast.Assign) and _py_is_class_call(stmt.value):
        return [tgt.id for tgt in stmt.targets if isinstance(tgt, ast.Name)]
    if isinstance(stmt, ast.AnnAssign) and isinstance(stmt.target, ast.Name) and _py_is_class_call(stmt.value):
        return [stmt.target.id]
    return []


def _py_returns_class_instance(node: ast.FunctionDef | ast.AsyncFunctionDef) -> bool:
    inst_vars: set[str] = set()
    for stmt in node.body:
        inst_vars.update(_py_assigned_inst_names(stmt))
        if not isinstance(stmt, ast.Return) or stmt.value is None:
            continue
        if _py_is_class_call(stmt.value) or (isinstance(stmt.value, ast.Name) and stmt.value.id in inst_vars):
            return True
    return False


def _py_is_factory_helper(g: FunctionInfo, g_cog: int) -> bool:
    if _py_is_factory_name(g.bare):
        return True
    return g_cog == 0 and _py_returns_class_instance(g.node)


def _py_is_exported_unit_prod(corpus: Corpus, idx: int) -> bool:
    target = corpus.functions[idx]
    return not is_test_file(target.path) and bool(target.rel_unit) and _is_exported(target.bare, corpus.all_markers.get(target.path))


def _py_test_calls_exported_prod(corpus: Corpus, test_fn: FunctionInfo) -> bool:
    if any(_py_is_exported_unit_prod(corpus, tidx) for tidx in test_fn.resolved):
        return True
    for node in ast.walk(test_fn.node):
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
            if any(_py_is_exported_unit_prod(corpus, i) for i in corpus.bare_methods.get(node.func.attr, ())):
                return True
    return False


def _py_anc_test_matches(
    corpus: Corpus,
    t1: FunctionInfo,
    ancestors: list[int],
    direct_tests: dict[int, list[FunctionInfo]],
    selected_rels: set[str],
) -> tuple[FunctionInfo, FunctionInfo, list[str]] | None:
    candidates: list[tuple[FunctionInfo, FunctionInfo]] = []
    for aidx in ancestors:
        anc = corpus.functions[aidx]
        for t2 in direct_tests.get(aidx, ()):
            if t2.index != t1.index and (t1.rel_unit in selected_rels or t2.rel_unit in selected_rels):
                candidates.append((anc, t2))
    if not candidates:
        return None
    candidates.sort(key=lambda pair: (f"{pair[1].rel_unit}:{pair[1].qualified}", pair[0].rel_unit, pair[0].qualified))
    anc, t2 = candidates[0]
    t2_ids = sorted({f"{cand_t2.rel_unit}:{cand_t2.qualified}" for _, cand_t2 in candidates})
    return anc, t2, t2_ids


def _py_layer_test_hits_for_helper(
    corpus: Corpus,
    g: FunctionInfo,
    ancestors: list[int],
    direct_tests: dict[int, list[FunctionInfo]],
    selected_rels: set[str],
    seen_syms: set[str],
) -> list[dict[str, object]]:
    g_cog = cognitive_of(g.node)
    out: list[dict[str, object]] = []
    for t1 in direct_tests.get(g.index, ()):
        if _py_test_calls_exported_prod(corpus, t1):
            continue
        match = _py_anc_test_matches(corpus, t1, ancestors, direct_tests, selected_rels)
        if match is None:
            continue
        anc, t2, t2_ids = match
        sym = f"layer-test:{t1.rel_unit}:{t1.qualified}|{','.join(t2_ids)}"
        if sym in seen_syms:
            continue
        seen_syms.add(sym)
        out.append(
            {
                "file": t1.rel_unit,
                "line": t1.node.lineno,
                "rule": "redundant-layer-test",
                "message": f"test {t1.qualified} ({t1.rel_unit}) directly tests single-caller private helper {g.qualified} (cognitive={g_cog}); double-check whether {g.qualified} is already fully exercised through {anc.qualified} ({t2.qualified}) before keeping a separate private-helper test",
                "source": "pycheck:redundant-layer-test",
                "severity": "advisory",
                "symbol": sym,
                "value": 1,
            }
        )
    return out


def _py_collect_layer_tests(
    corpus: Corpus,
    prod_callers: dict[int, list[int]],
    direct_tests: dict[int, list[FunctionInfo]],
    selected_rels: set[str],
) -> list[dict[str, object]]:
    out: list[dict[str, object]] = []
    seen_syms: set[str] = set()
    for g in corpus.functions:
        if is_test_file(g.path) or not g.rel_unit or not is_private(g.bare):
            continue
        if len(prod_callers.get(g.index, ())) != 1 or not direct_tests.get(g.index):
            continue
        g_cog = cognitive_of(g.node)
        if g_cog > 10 or _py_is_factory_helper(g, g_cog):
            continue
        ancestors = _py_single_caller_ancestors(corpus, g.index, prod_callers)
        out.extend(_py_layer_test_hits_for_helper(corpus, g, ancestors, direct_tests, selected_rels, seen_syms))
    return out


def _py_is_matrix_test(node: ast.FunctionDef | ast.AsyncFunctionDef) -> bool:
    if any("parametrize" in name for name in decorator_names(node)):
        return True
    for child in ast.walk(node):
        if isinstance(child, (ast.For, ast.AsyncFor)):
            return True
        if isinstance(child, ast.Call) and _py_callee_name(child) == "subTest":
            return True
    return False


def _py_matrix_node_token(node: ast.AST, prod_names: set[str]) -> str:
    if tok := _py_control_token(node):
        return tok
    if isinstance(node, ast.Compare):
        return "CMP"
    if isinstance(node, ast.Assert):
        return "ASSERT"
    if isinstance(node, (ast.With, ast.AsyncWith)):
        return "WITH"
    if isinstance(node, ast.Call):
        cname = _py_callee_name(node)
        if cname and cname not in _PY_DUP_NOISE:
            return "CALL:PROD" if cname in prod_names else "CALL:" + cname
    return ""


def _py_test_matrix_tokens(fn: ast.FunctionDef | ast.AsyncFunctionDef, prod_names: set[str]) -> list[str]:
    return [tok for n in _py_preorder_nodes(fn) if (tok := _py_matrix_node_token(n, prod_names))]


def _py_reaches(start: int, target: int, prod_callees: dict[int, set[int]]) -> bool:
    stack = list(prod_callees.get(start, ()))
    seen = {start}
    while stack:
        curr = stack.pop()
        if curr == target:
            return True
        if curr in seen:
            continue
        seen.add(curr)
        stack.extend(prod_callees.get(curr, ()))
    return False


def _py_is_redundant_matrix_edge(corpus: Corpus, caller_idx: int, callee_idx: int) -> bool:
    callee = corpus.functions[callee_idx]
    if not _is_exported(callee.bare, corpus.all_markers.get(callee.path)):
        return True
    caller = corpus.functions[caller_idx]
    return cognitive_of(caller.node) <= 1 and cyclomatic_of(caller.node) <= 2


def _py_match_matrix_edge(
    corpus: Corpus, f: int, g: int, prod_callees: dict[int, set[int]]
) -> tuple[int, int] | None:
    if _py_reaches(f, g, prod_callees) and _py_is_redundant_matrix_edge(corpus, f, g):
        return (f, g)
    if _py_reaches(g, f, prod_callees) and _py_is_redundant_matrix_edge(corpus, g, f):
        return (g, f)
    return None


def _py_find_callee_reaching(
    callees: list[int], target: int, exclude: int, prod_callees: dict[int, set[int]]
) -> int:
    for c in callees:
        if c == exclude:
            continue
        if c == target or _py_reaches(c, target, prod_callees):
            return c
    return -1


def _py_is_shared_private_helper(corpus: Corpus, info: FunctionInfo) -> bool:
    if is_test_file(info.path) or not info.rel_unit:
        return False
    if _is_exported(info.bare, corpus.all_markers.get(info.path)):
        return False
    cog = cognitive_of(info.node)
    return cog >= 2 and not _py_is_factory_helper(info, cog)


def _py_find_shared_private_callee(
    corpus: Corpus, callees_a: list[int], callees_b: list[int], prod_callees: dict[int, set[int]]
) -> tuple[str, str] | None:
    for h, info in enumerate(corpus.functions):
        if not _py_is_shared_private_helper(corpus, info):
            continue
        a = _py_find_callee_reaching(callees_a, h, -1, prod_callees)
        if a < 0:
            continue
        b = _py_find_callee_reaching(callees_b, h, a, prod_callees)
        if b < 0:
            a = _py_find_callee_reaching(callees_a, h, a, prod_callees)
            b = _py_find_callee_reaching(callees_b, h, a, prod_callees) if a >= 0 else -1
        if a >= 0 and b >= 0:
            return (f"{corpus.functions[a].qualified}/{corpus.functions[b].qualified}", info.qualified)
    return None


def _py_find_reachable_pair(
    corpus: Corpus, callees_a: list[int], callees_b: list[int], prod_callees: dict[int, set[int]]
) -> tuple[str, str] | None:
    for f in callees_a:
        for g in callees_b:
            if f == g:
                continue
            if edge := _py_match_matrix_edge(corpus, f, g, prod_callees):
                return (corpus.functions[edge[0]].qualified, corpus.functions[edge[1]].qualified)
    return _py_find_shared_private_callee(corpus, callees_a, callees_b, prod_callees)


class _PyMatrixTest(NamedTuple):
    info: FunctionInfo
    grams: set[str]
    prod_callees: list[int]


def _py_eval_matrix_pair(
    corpus: Corpus, a: _PyMatrixTest, b: _PyMatrixTest, prod_callees: dict[int, set[int]]
) -> dict[str, object] | None:
    ov, inter = _py_overlap(a.grams, b.grams)
    jf = _py_jaccard(a.grams, b.grams)
    if jf < 0.60 and not (ov >= 0.65 and inter >= 4):
        return None
    edge = _py_find_reachable_pair(corpus, a.prod_callees, b.prod_callees, prod_callees)
    if edge is None:
        return None
    pair = sorted([f"{a.info.rel_unit}:{a.info.qualified}", f"{b.info.rel_unit}:{b.info.qualified}"])
    return {
        "file": a.info.rel_unit,
        "line": a.info.node.lineno,
        "rule": "duplicate-test-matrix",
        "message": f"duplicate test matrix: {a.info.qualified} ({a.info.rel_unit}) and {b.info.qualified} ({b.info.rel_unit}) (jaccard={jf:.2f}, overlap={ov:.2f}); double-check whether {a.info.qualified} and {b.info.qualified} replay the same table assertions across {edge[0]} -> {edge[1]}",
        "source": "pycheck:duplicate-test-matrix",
        "severity": "advisory",
        "symbol": f"test-matrix:{pair[0]}|{pair[1]}",
        "value": 1,
    }


def _py_build_matrix_test(corpus: Corpus, info: FunctionInfo, prod_names: set[str]) -> _PyMatrixTest | None:
    if not is_test_file(info.path) or not info.rel_unit or not info.bare.startswith("test_"):
        return None
    pcallees = [t for t in info.resolved if not is_test_file(corpus.functions[t].path)]
    if not pcallees or not _py_is_matrix_test(info.node):
        return None
    toks = _py_test_matrix_tokens(info.node, prod_names)
    return _PyMatrixTest(info, _py_ngrams(toks, 3), pcallees) if len(toks) >= 5 else None


def _py_index_matrix_tests(corpus: Corpus) -> list[_PyMatrixTest]:
    prod_names = {f.bare for f in corpus.functions if not is_test_file(f.path)}
    items: list[_PyMatrixTest] = []
    for info in corpus.functions:
        if item := _py_build_matrix_test(corpus, info, prod_names):
            items.append(item)
    return items


def _py_collect_matrix_tests(
    corpus: Corpus, prod_callees: dict[int, set[int]], selected_rels: set[str]
) -> list[dict[str, object]]:
    items = _py_index_matrix_tests(corpus)
    out: list[dict[str, object]] = []
    for i, a in enumerate(items):
        for b in items[i + 1 :]:
            if a.info.rel_unit not in selected_rels and b.info.rel_unit not in selected_rels:
                continue
            if hit := _py_eval_matrix_pair(corpus, a, b, prod_callees):
                out.append(hit)
    return out


def _py_collect_redundant_tests(corpus: Corpus, selected_rels: set[str]) -> list[dict[str, object]]:
    prod_callees, prod_callers, direct_tests = _py_build_prod_graph(corpus)
    return _py_collect_layer_tests(corpus, prod_callers, direct_tests, selected_rels) + _py_collect_matrix_tests(
        corpus, prod_callees, selected_rels
    )


def _select_unit_files(corpus: Corpus, file_filter: str) -> list[Path]:
    unit_paths = corpus.unit_files
    if not file_filter:
        return list(unit_paths)
    norm = file_filter.strip()

    def matches(path: Path) -> bool:
        rel = corpus.rel_to_unit(path)
        return rel == norm or norm.endswith(rel) or rel.endswith("/" + norm) or path.name == norm

    selected = [path for path in unit_paths if matches(path)]
    if not selected:
        raise ValueError(f'file filter "{file_filter}" matched no Python files in unit')
    return selected


def _bare_reference_counts(corpus: Corpus) -> dict[str, int]:
    counts: dict[str, int] = {}
    for tree in corpus.trees.values():
        corpus._check_deadline()
        for node in ast.walk(tree):
            if isinstance(node, ast.Name):
                counts[node.id] = counts.get(node.id, 0) + 1
            elif isinstance(node, ast.Attribute):
                counts[node.attr] = counts.get(node.attr, 0) + 1
    return counts


def _resolve_corpus_calls(corpus: Corpus) -> None:
    for info in corpus.functions:
        corpus._check_deadline()
        info.calls = _extract_call_refs(info.node, info.path, info, corpus)
    index_by_key = _index_functions(corpus)
    for info in corpus.functions:
        info.resolved = _resolve_info_calls(info, index_by_key)


def _resolve_info_calls(info: FunctionInfo, index_by_key: dict[tuple[str, str], int]) -> list[int]:
    resolved: list[int] = []
    for kind, key in info.calls:
        target = index_by_key.get((kind, key))
        if target is None or target == info.index or target in resolved:
            continue
        resolved.append(target)
    return resolved


def _caller_counts(corpus: Corpus) -> list[int]:
    callers = [0] * len(corpus.functions)
    for info in corpus.functions:
        for target in info.resolved:
            callers[target] += 1
    return callers


def _gather_file(corpus: Corpus, path: Path, callers: list[int], adjacency: list[list[int]],
                 reference_counts: dict[tuple[str, str], int]) -> dict[str, Any]:
    tree = corpus.trees[path]
    rel = corpus.rel_to_unit(path)
    result: dict[str, Any] = {
        "functions": [],
        "single_use_candidates": [],
        "dead_private": [],
        "suppressions": collect_suppressions(rel, corpus.sources[path]),
        "test_skips": [],
        "spaced_subtests": [],
    }
    if is_test_file(path):
        result["test_skips"] = collect_test_skips(tree, rel)
        result["spaced_subtests"] = collect_spaced_subtests(tree, rel)
        return result
    for info in corpus.functions:
        if info.path == path:
            result["functions"].append(_function_metric(corpus, info, path, rel, callers, adjacency))
    all_names = corpus.all_markers.get(path)
    result["dead_private"] = _collect_dead_private(corpus.trees[path].body, None, corpus.modules[path], rel, reference_counts, all_names)
    for node in tree.body:
        if isinstance(node, ast.ClassDef):
            result["single_use_candidates"].append((path, node))
    return result


def _gather_outputs(corpus: Corpus, selected_set: set[Path], callers: list[int],
                    reference_counts: dict[tuple[str, str], int]) -> dict[str, Any]:
    outputs: dict[str, Any] = {
        "functions": [],
        "single_use_candidates": [],
        "dead_private": [],
        "suppressions": [],
        "test_skips": [],
        "spaced_subtests": [],
    }
    adjacency = [f.resolved for f in corpus.functions]
    for path in corpus.unit_files:
        corpus._check_deadline()
        if path not in selected_set:
            continue
        part = _gather_file(corpus, path, callers, adjacency, reference_counts)
        for key, value in part.items():
            outputs[key].extend(value)
    return outputs


def _build_summary(production_lines: int, outputs: dict[str, Any], single_use: list[dict[str, Any]]) -> dict[str, Any]:
    functions_out: list[dict[str, Any]] = outputs["functions"]
    total_cyclomatic = sum(fn["cyclomatic"] for fn in functions_out)
    total_cognitive = sum(fn["cognitive"] for fn in functions_out)
    return {
        "productionLines": production_lines,
        "totalCognitive": total_cognitive,
        "totalCyclomatic": total_cyclomatic,
        "funcCount": len(functions_out),
        "maxCyclomatic": max((fn["cyclomatic"] for fn in functions_out), default=0),
        "maxCognitive": max((fn["cognitive"] for fn in functions_out), default=0),
        "passThroughCount": sum(1 for fn in functions_out if fn["passThrough"]),
        "singleUseCount": len(single_use),
        "spacedSubtestCount": len(outputs["spaced_subtests"]),
        "suppressionCount": len(outputs["suppressions"]),
        "testSkipCount": len(outputs["test_skips"]),
        "deadPrivateCount": len(outputs["dead_private"]),
        "hotspotCount": sum(1 for fn in functions_out if fn["cognitive"] >= 15 or fn["cyclomatic"] >= 15),
    }


def _index_functions(corpus: Corpus) -> dict[tuple[str, str], int]:
    index: dict[tuple[str, str], int] = {}
    for info in corpus.functions:
        if info.is_method and info.in_class:
            key = ("func", f"{info.module}:{info.in_class}:{info.bare}")
            index[key] = info.index
        else:
            key = ("symbol", f"{info.module}:{info.bare}")
            index[key] = info.index
    return index


class _ReferenceCounter:
    def __init__(self, corpus: Corpus) -> None:
        self.corpus = corpus
        self.counts: dict[tuple[str, str], int] = {}
        self.visited = 0
        self.path: Path | None = None

    def increment(self, key: tuple[str, str] | None) -> None:
        if key is None:
            return
        self.counts[key] = self.counts.get(key, 0) + 1

    def visit(self, node: ast.AST, in_class: str | None) -> None:
        self.visited += 1
        if self.visited % 512 == 0:
            self.corpus._check_deadline()
        if isinstance(node, ast.ClassDef):
            self._visit_class(node, in_class)
            return
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            self._visit_function(node, in_class)
            return
        if isinstance(node, ast.Name):
            assert self.path is not None
            self.increment(self.corpus.resolve_name(self.path, node.id))
        elif isinstance(node, ast.Attribute):
            dotted = dotted_name(node)
            if dotted:
                assert self.path is not None
                self.increment(_resolve_call(self.corpus, self.path, dotted, in_class))
        for child in ast.iter_child_nodes(node):
            self.visit(child, in_class)

    def _visit_class(self, node: ast.ClassDef, in_class: str | None) -> None:
        class_name = f"{in_class}.{node.name}" if in_class else node.name
        for decorator in node.decorator_list:
            self.visit(decorator, in_class)
        for base in node.bases:
            self.visit(base, in_class)
        for keyword in node.keywords:
            self.visit(keyword, in_class)
        for child in node.body:
            self.visit(child, class_name)

    def _visit_function(self, node: ast.FunctionDef | ast.AsyncFunctionDef, in_class: str | None) -> None:
        for decorator in node.decorator_list:
            self.visit(decorator, in_class)
        self._visit_arguments(node.args, in_class)
        if node.returns is not None:
            self.visit(node.returns, in_class)
        for child in node.body:
            self.visit(child, in_class)

    def _visit_arguments(self, args: ast.arguments, in_class: str | None) -> None:
        position_args = list(args.posonlyargs) + list(args.args)
        default_start = len(position_args) - len(args.defaults)
        for index, arg in enumerate(position_args):
            default = args.defaults[index - default_start] if index >= default_start else None
            self._visit_arg(arg, default, in_class)
        for index, arg in enumerate(args.kwonlyargs):
            default = args.kw_defaults[index] if index < len(args.kw_defaults) else None
            self._visit_arg(arg, default, in_class)
        for arg in (args.vararg, args.kwarg):
            if arg is not None and arg.annotation is not None:
                self.visit(arg.annotation, in_class)

    def _visit_arg(self, arg: ast.arg, default: ast.expr | None, in_class: str | None) -> None:
        if arg.annotation is not None:
            self.visit(arg.annotation, in_class)
        if default is not None:
            self.visit(default, in_class)


def _reference_key_counts(corpus: Corpus) -> dict[tuple[str, str], int]:
    """Count references using the module/symbol resolver rather than bare identifiers."""
    counter = _ReferenceCounter(corpus)
    for path, tree in corpus.trees.items():
        counter.path = path
        for node in tree.body:
            counter.visit(node, None)
    return counter.counts


def _resolve_single(corpus: Corpus, path: Path, name: str) -> tuple[str, str] | None:
    resolved = corpus.resolve_name(path, name)
    if resolved is None:
        return None
    kind, key = resolved
    if kind != "symbol":
        return None
    mod, _, symbol = key.partition(":")
    if (mod, symbol) in corpus.top_level:
        return ("symbol", key)
    return None  # constructor or module call: not a function callee


def _resolve_module_target(corpus: Corpus, target: str, parts: list[str]) -> tuple[str, str] | None:
    base_module = target[len("module:"):] if target.startswith("module:") else target
    full = ".".join([base_module, *parts[1:]])
    pieces = full.split(".")
    mod = ".".join(pieces[:-1])
    name = pieces[-1]
    if (mod, name) in corpus.top_level:
        return ("symbol", f"{mod}:{name}")
    return None


def _resolve_symbol_target(corpus: Corpus, target: str, attr: str) -> tuple[str, str] | None:
    rest = target[len("symbol:"):]
    mod, _, sym = rest.partition(":")
    if (mod, sym) in corpus.class_map and (mod, sym, attr) in corpus.class_methods:
        return ("func", f"{mod}:{sym}:{attr}")
    return None


def _resolve_import_target(corpus: Corpus, target: str, parts: list[str], attr: str) -> tuple[str, str] | None:
    if target.startswith("symbol:"):
        return _resolve_symbol_target(corpus, target, attr)
    return _resolve_module_target(corpus, target, parts)


def _resolve_self_attr(corpus: Corpus, module: str, in_class: str, attr: str) -> tuple[str, str] | None:
    parts_cls = in_class.split(".")
    for i in range(len(parts_cls), 0, -1):
        prefix = ".".join(parts_cls[:i])
        if (module, prefix, attr) in corpus.class_methods:
            return ("func", f"{module}:{prefix}:{attr}")
    return None


def _resolve_bare_method(corpus: Corpus, attr: str) -> tuple[str, str] | None:
    candidates = corpus.bare_methods.get(attr, [])
    if len(candidates) == 1:
        info = corpus.functions[candidates[0]]
        return ("func", f"{info.module}:{info.in_class}:{attr}")
    return None


def _resolve_call(corpus: Corpus, path: Path, dotted: str, in_class: str | None) -> tuple[str, str] | None:
    parts = dotted.split(".")
    if len(parts) == 1:
        return _resolve_single(corpus, path, parts[0])
    head = parts[0]
    attr = parts[-1]
    module = corpus.modules[path]
    target = corpus.import_map.get(path, {}).get(head)
    if target is not None:
        return _resolve_import_target(corpus, target, parts, attr)
    if head in ("self", "cls") and in_class:
        return _resolve_self_attr(corpus, module, in_class, attr)
    if (module, head) in corpus.class_map and len(parts) == 2:
        if (module, head, attr) in corpus.class_methods:
            return ("func", f"{module}:{head}:{attr}")
        return None
    return _resolve_bare_method(corpus, attr)


def _extract_call_refs(node: ast.FunctionDef | ast.AsyncFunctionDef, path: Path,
                       info: FunctionInfo, corpus: Corpus) -> list[tuple[str, str]]:
    refs: list[tuple[str, str]] = []
    for child in ast.walk(node):
        if not isinstance(child, ast.Call):
            continue
        dotted = dotted_name(child.func)
        if not dotted:
            continue
        resolved = _resolve_call(corpus, path, dotted, info.in_class)
        if resolved is not None:
            refs.append(resolved)
    # Deduplicate preserving order
    seen: set[tuple[str, str]] = set()
    unique: list[tuple[str, str]] = []
    for ref in refs:
        if ref not in seen:
            seen.add(ref)
            unique.append(ref)
    return unique


def _function_metric(corpus: Corpus, info: FunctionInfo, path: Path, rel: str,
                     callers: list[int], adjacency: list[list[int]]) -> dict[str, Any]:
    node = info.node
    bare = info.bare
    all_names = corpus.all_markers.get(path)
    exported = _is_exported(bare, all_names)
    call_depth = _max_call_depth(info.index, adjacency)
    cog = cognitive_of(node)
    metrics: dict[str, Any] = {
        "file": rel,
        "name": info.qualified,
        "line": node.lineno,
        "cyclomatic": cyclomatic_of(node),
        "cognitive": cog,
        "maxDepth": max_depth_of(node),
        "callees": len(info.resolved),
        "callDepth": call_depth,
        "paramCount": function_params(node.args, info.is_method),
        "closures": count_closures(node.body),
        "exported": exported,
        "passThrough": (
            is_private(bare)
            and not node.decorator_list
            and is_single_call_body(node.body)
            and callers[info.index] <= 1
        ),
    }
    delegates_to = _load_sibling_module("_pycheck_fallback_rules").detect_delegates_to(node, cog)
    if delegates_to is not None:
        metrics["delegatesTo"] = delegates_to
    return metrics


def _max_call_depth(start: int, adjacency: list[list[int]]) -> int:
    def depth(node: int, seen: frozenset[int]) -> int:
        best = 0
        for target in adjacency[node]:
            if target in seen:
                continue
            best = max(best, 1 + depth(target, seen | {target}))
        return best

    return depth(start, frozenset({start}))


def _is_exported(bare: str, all_names: set[str] | None) -> bool:
    if all_names is not None and bare in all_names:
        return True
    if is_dunder(bare):
        return True
    return not bare.startswith("_")


def _is_dead_private_func(
    node: ast.FunctionDef | ast.AsyncFunctionDef,
    module: str,
    in_class: str | None,
    reference_counts: dict[tuple[str, str], int],
    all_names: set[str] | None,
) -> bool:
    bare = node.name
    if not is_private(bare) or node.decorator_list:
        return False
    if all_names is not None and bare in all_names:
        return False
    key = ("func", f"{module}:{in_class}:{bare}") if in_class is not None else ("symbol", f"{module}:{bare}")
    return reference_counts.get(key, 0) == 0


def _collect_dead_private(
    body: list[ast.stmt],
    class_name: str | None,
    module: str,
    rel: str,
    reference_counts: dict[tuple[str, str], int],
    all_names: set[str] | None,
) -> list[dict[str, Any]]:
    dead: list[dict[str, Any]] = []
    for node in body:
        if isinstance(node, ast.ClassDef):
            scoped = f"{class_name}.{node.name}" if class_name else node.name
            dead.extend(_collect_dead_private(node.body, scoped, module, rel, reference_counts, all_names))
            continue
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        if not _is_dead_private_func(node, module, class_name, reference_counts, all_names):
            continue
        qualified = node.name if class_name is None else f"{class_name}.{node.name}"
        dead.append({"file": rel, "line": node.lineno, "name": qualified})
    return dead




class _SingleUseCounters:
    def __init__(self) -> None:
        self.method_receivers: dict[str, int] = {}
        self.field_type_refs: dict[str, int] = {}
        self.param_type_refs: dict[str, int] = {}
        self.direct_param_type_refs: dict[str, int] = {}
        self.result_type_refs: dict[str, int] = {}
        self.body_type_users: dict[str, int] = {}
        self.var_type_refs: dict[str, int] = {}

    @staticmethod
    def _bump(counts: dict[str, int], names: Any) -> None:
        for name in names:
            counts[name] = counts.get(name, 0) + 1

    def count_class(self, tree: ast.Module) -> None:
        for class_node in ast.walk(tree):
            if not isinstance(class_node, ast.ClassDef):
                continue
            method_count = sum(
                1 for child in class_node.body
                if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef))
            )
            if method_count:
                self.method_receivers[class_node.name] = self.method_receivers.get(class_node.name, 0) + method_count
            self._count_field_refs(class_node)

    def _count_field_refs(self, class_node: ast.ClassDef) -> None:
        for child in class_node.body:
            annotation = child.annotation if isinstance(child, ast.AnnAssign) else None
            if annotation is None:
                continue
            names: set[str] = set()
            collect_annotation_names(annotation, names)
            self._bump(self.field_type_refs, names)

    def count_function(self, func: ast.FunctionDef | ast.AsyncFunctionDef) -> None:
        param_names, direct_names = self._param_ref_names(func.args)
        self._bump(self.param_type_refs, param_names)
        self._bump(self.direct_param_type_refs, direct_names)
        result_names: set[str] = set()
        if func.returns is not None:
            collect_annotation_names(func.returns, result_names)
        self._bump(self.result_type_refs, result_names)
        self._bump(self.body_type_users, self._body_name_set(func))

    @staticmethod
    def _param_ref_names(args: ast.arguments) -> tuple[set[str], set[str]]:
        param_names: set[str] = set()
        direct_names: set[str] = set()
        for arg in list(args.posonlyargs) + list(args.args) + list(args.kwonlyargs):
            if arg.annotation is not None:
                collect_annotation_names(arg.annotation, param_names)
                direct = direct_annotation_name(arg.annotation)
                if direct:
                    direct_names.add(direct)
        for extra in (args.vararg, args.kwarg):
            if extra is not None and extra.annotation is not None:
                collect_annotation_names(extra.annotation, param_names)
        return param_names, direct_names

    @staticmethod
    def _body_name_set(func: ast.FunctionDef | ast.AsyncFunctionDef) -> set[str]:
        body_names: set[str] = set()
        for stmt in func.body:
            for child in ast.walk(stmt):
                if isinstance(child, ast.Name):
                    body_names.add(child.id)
        return body_names

    def count_var_refs(self, tree: ast.Module) -> None:
        for node in tree.body:
            if isinstance(node, ast.AnnAssign):
                self._count_annassign_var_ref(node)
            elif isinstance(node, ast.Assign):
                self._count_assign_var_ref(node)

    def _count_annassign_var_ref(self, node: ast.AnnAssign) -> None:
        names: set[str] = set()
        collect_annotation_names(node.annotation, names)
        if node.value is not None:
            collect_annotation_names(node.value, names)
        self._bump(self.var_type_refs, names)

    def _count_assign_var_ref(self, node: ast.Assign) -> None:
        names: set[str] = set()
        values = node.value.elts if isinstance(node.value, (ast.List, ast.Tuple)) else [node.value]
        for value in values:
            collect_annotation_names(value, names)
        self._bump(self.var_type_refs, names)

    def count_tree(self, corpus: Corpus, tree: ast.Module) -> None:
        self.count_class(tree)
        corpus._check_deadline()
        for func in ast.walk(tree):
            if isinstance(func, (ast.FunctionDef, ast.AsyncFunctionDef)):
                self.count_function(func)
        self.count_var_refs(tree)

    def is_single_use_param(self, name: str) -> bool:
        disallowed = (self.method_receivers, self.field_type_refs, self.var_type_refs, self.result_type_refs)
        if any(refs.get(name, 0) > 0 for refs in disallowed):
            return False
        return (
            self.param_type_refs.get(name, 0) == 1
            and self.direct_param_type_refs.get(name, 0) >= 1
            and self.body_type_users.get(name, 0) <= 1
        )


def _single_use_eligible(name: str, node: ast.ClassDef, counters: _SingleUseCounters) -> bool:
    if not is_private(name) or is_dunder(name):
        return False
    if is_boundary_class(node) or class_has_methods(node) or not class_field_names(node):
        return False
    return counters.is_single_use_param(name)


def collect_single_use(corpus: Corpus, candidates: list[tuple[Path, ast.ClassDef]],
                       bare_ref_counts: dict[str, int]) -> list[dict[str, Any]]:
    counters = _SingleUseCounters()
    for tree in corpus.trees.values():
        corpus._check_deadline()
        counters.count_tree(corpus, tree)

    single: list[dict[str, Any]] = []
    for path, node in candidates:
        name = node.name
        if not _single_use_eligible(name, node, counters):
            continue
        # properties: AnnAssign with value Attribute/Call? properties are methods; class has no methods, fine.
        single.append({"file": corpus.rel_to_unit(path), "line": node.lineno, "name": name,
                       "refs": counters.param_type_refs.get(name, 0)})
    return single


def _single_use_in_selected(item: dict[str, Any], corpus: Corpus, selected: set[Path]) -> bool:
    for path in selected:
        if corpus.rel_to_unit(path) == item["file"]:
            return True
    return False


def collect_suppressions(rel_file: str, source: str) -> list[dict[str, Any]]:
    hits: list[dict[str, Any]] = []
    try:
        tokens = tokenize.generate_tokens(io.StringIO(source).readline)
        for token in tokens:
            if token.type != tokenize.COMMENT:
                continue
            comment = token.string.strip()
            match = SUPPRESSION_RE.search(comment)
            if match:
                hits.append({
                    "file": rel_file,
                    "line": token.start[0],
                    "text": comment,
                    "source": f"pycheck:{_suppression_source(match.group(0))}",
                })
    except (tokenize.TokenError, IndentationError, SyntaxError):
        pass
    return hits


def _suppression_source(matched: str) -> str:
    lowered = matched.lower().lstrip("# ").strip()
    if lowered.startswith("noqa"):
        return "noqa"
    if lowered.startswith("ruff"):
        return "ruff-noqa"
    if lowered.startswith("type"):
        return "type-ignore"
    if lowered.startswith("pyright"):
        return "pyright-ignore"
    if "disable-error-code" in lowered:
        return "mypy-disable-error-code"
    return "mypy-ignore-errors"


def _decorator_skip_hit(decorator: ast.expr, rel_file: str, hits: list[dict[str, Any]]) -> None:
    target = decorator.func if isinstance(decorator, ast.Call) else decorator
    dotted = dotted_name(target) or ""
    leaf = dotted.rsplit(".", 1)[-1]
    parts = dotted.split(".")
    if len(parts) >= 2 and parts[-2] == "mark" and leaf in PYTEST_MARK_SKIPS:
        hits.append({"file": rel_file, "line": getattr(decorator, "lineno", 1), "text": dotted, "source": "pycheck:test-skip"})
        return
    if leaf in {"skip", "skipIf", "skipUnless"} and _looks_unittest(dotted):
        hits.append({"file": rel_file, "line": getattr(decorator, "lineno", 1), "text": dotted, "source": "pycheck:test-skip"})


def _call_skip_hit(node: ast.Call, rel_file: str, hits: list[dict[str, Any]]) -> None:
    dotted = dotted_name(node.func) or ""
    leaf = dotted.rsplit(".", 1)[-1]
    if leaf in {"skip", "xfail", "importorskip"} and (dotted.startswith("pytest.") or dotted == leaf):
        hits.append({"file": rel_file, "line": getattr(node, "lineno", 1), "text": f"{dotted}()", "source": "pycheck:test-skip"})


def _raise_skip_hit(node: ast.Raise, rel_file: str, hits: list[dict[str, Any]]) -> None:
    dotted = dotted_name(node.exc) or ""
    leaf = dotted.rsplit(".", 1)[-1] if dotted else ""
    if leaf == "SkipTest":
        hits.append({"file": rel_file, "line": getattr(node, "lineno", 1), "text": dotted or "SkipTest", "source": "pycheck:test-skip"})


def collect_test_skips(tree: ast.Module, rel_file: str) -> list[dict[str, Any]]:
    hits: list[dict[str, Any]] = []
    decorator_call_ids: set[int] = set()

    for node in ast.walk(tree):
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            continue
        for decorator in node.decorator_list:
            if isinstance(decorator, ast.Call):
                decorator_call_ids.add(id(decorator))
            _decorator_skip_hit(decorator, rel_file, hits)

    for node in ast.walk(tree):
        if isinstance(node, ast.Call) and id(node) not in decorator_call_ids:
            _call_skip_hit(node, rel_file, hits)
        elif isinstance(node, ast.Raise):
            _raise_skip_hit(node, rel_file, hits)
    return hits


def _looks_unittest(dotted: str) -> bool:
    parts = dotted.split(".")
    if parts[0] == "unittest":
        return True
    return len(parts) == 1  # imported directly via `from unittest import skip`


def _param_id_hits(node: ast.Call, add: Any) -> None:
    for keyword in node.keywords:
        if keyword.arg != "id":
            continue
        value = keyword.value
        if isinstance(value, ast.Constant) and isinstance(value.value, str) and " " in value.value:
            add(value.lineno, value.value)


def _subtest_msg_hits(node: ast.Call, add: Any) -> None:
    msg: ast.expr | None = None
    for keyword in node.keywords:
        if keyword.arg == "msg":
            msg = keyword.value
    if msg is None and node.args:
        msg = node.args[0]
    if isinstance(msg, ast.Constant) and isinstance(msg.value, str) and " " in msg.value:
        add(msg.lineno, msg.value)


def _parametrize_ids_node(args: list[ast.expr], keywords: list[ast.keyword]) -> ast.expr | None:
    ids_node: ast.expr | None = args[2] if len(args) >= 3 else None
    for keyword in keywords:
        if keyword.arg == "ids":
            ids_node = keyword.value
    return ids_node


def _call_subtest_hits(node: ast.Call, decorator_call_ids: set[int], add: Any) -> None:
    if id(node) in decorator_call_ids:
        return
    dotted = dotted_name(node.func) or ""
    leaf = dotted.rsplit(".", 1)[-1]
    if leaf == "param":
        _param_id_hits(node, add)
    elif leaf == "subTest":
        _subtest_msg_hits(node, add)
    elif leaf == "parametrize":
        _collect_id_strings(_parametrize_ids_node(node.args, node.keywords), add)


def _parametrize_decorator_hits(node: ast.FunctionDef | ast.AsyncFunctionDef | ast.ClassDef, add: Any) -> None:
    for decorator in node.decorator_list:
        if not isinstance(decorator, ast.Call):
            continue
        dotted = dotted_name(decorator.func) or ""
        if dotted.rsplit(".", 1)[-1] != "parametrize":
            continue
        _collect_id_strings(_parametrize_ids_node(decorator.args, decorator.keywords), add)


def _spaced_subtest_add(hits: list[dict[str, Any]], rel_file: str) -> Any:
    def add(line: int, name: str) -> None:
        hits.append({"file": rel_file, "line": line, "name": name, "source": "pycheck:spaced-subtest"})
    return add


def _decorator_call_ids(tree: ast.Module) -> set[int]:
    ids: set[int] = set()
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            for decorator in node.decorator_list:
                if isinstance(decorator, ast.Call):
                    ids.add(id(decorator))
    return ids


def collect_spaced_subtests(tree: ast.Module, rel_file: str) -> list[dict[str, Any]]:
    hits: list[dict[str, Any]] = []
    add = _spaced_subtest_add(hits, rel_file)
    decorator_call_ids = _decorator_call_ids(tree)

    for node in ast.walk(tree):
        if isinstance(node, ast.Call):
            _call_subtest_hits(node, decorator_call_ids, add)
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            _parametrize_decorator_hits(node, add)
    return hits


def _collect_id_strings(ids_node: ast.expr | None, add: Any) -> None:
    if ids_node is None:
        return
    if not isinstance(ids_node, (ast.List, ast.Tuple)):
        return
    for element in ids_node.elts:
        if isinstance(element, ast.Constant) and isinstance(element.value, str) and " " in element.value:
            add(element.lineno, element.value)


def _parse_bool_flag(raw: str) -> bool:
    norm = raw.strip().lower()
    if norm == "true":
        return True
    if norm == "false":
        return False
    raise argparse.ArgumentTypeError(f"expected 'true' or 'false', got {raw!r}")


def _parse_csv_prefixes(raw: str) -> tuple[str, ...]:
    prefixes = [part.strip() for part in raw.split(",")]
    return tuple(p for p in prefixes if p)


def main() -> int:
    parser = argparse.ArgumentParser(description="Report Python AST quality metrics as JSON.")
    parser.add_argument("--version", action="version", version=f"pycheck {__version__}")
    parser.add_argument("-dir", default=".", dest="directory")
    parser.add_argument("-unit", default=".", dest="unit")
    parser.add_argument("-file", default="", dest="file_filter")
    parser.add_argument("-timeout-ms", type=int, default=0, dest="timeout_ms")
    parser.add_argument("-reference", default="unit", dest="reference", help="accepted for adapter symmetry")
    parser.add_argument("-reference-roots", dest="reference_roots", nargs="*", default=None)
    parser.add_argument("-shallow", action="store_true", help="accepted for adapter symmetry; shallow analysis is the default")
    parser.add_argument("--dup-interfaces", "-dup-interfaces", type=_parse_bool_flag, default="true", dest="dup_interfaces")
    parser.add_argument("--dup-configs", "-dup-configs", type=_parse_bool_flag, default="false", dest="dup_configs")
    parser.add_argument("--dup-iface-exclude", "-dup-iface-exclude", type=_parse_csv_prefixes, default="", dest="dup_iface_exclude")
    parser.add_argument("--min-file-cog", "-min-file-cog", type=int, default=12, dest="min_file_cog")
    parser.add_argument("--split-file-cog", "-split-file-cog", type=int, default=60, dest="split_file_cog")
    args = parser.parse_args()
    if args.timeout_ms < 0:
        print("pycheck: timeout-ms must be zero or greater", file=sys.stderr)
        return 1

    started_at = time.monotonic()
    root = Path(args.directory).resolve()
    if not root.is_dir():
        print(f"pycheck: analysis directory not found: {root}", file=sys.stderr)
        return 1
    unit = (args.unit or ".").strip() or "."
    unit_path = root if unit == "." else (root / unit).resolve()
    if not unit_path.is_dir():
        print(f"pycheck: unit path not found under analysis directory: {unit}", file=sys.stderr)
        return 1
    try:
        corpus_files = iter_python_files(root, args.timeout_ms, started_at)
        corpus = Corpus(root, unit, args.reference_roots, corpus_files, args.timeout_ms, started_at)
        dup_opts = _DupOpts(
            args.dup_interfaces,
            args.dup_configs,
            args.dup_iface_exclude,
            args.min_file_cog,
            args.split_file_cog,
        )
        report = build_report(corpus, args.file_filter or "", dup_opts)
    except TimeoutError as err:
        print(f"pycheck: {err}", file=sys.stderr)
        return 1
    except ValueError as err:
        print(f"pycheck: {err}", file=sys.stderr)
        return 1
    elapsed_ms = int((time.monotonic() - started_at) * 1000)
    report["summary"]["elapsedMs"] = elapsed_ms
    report["summary"]["filesLoaded"] = len(corpus_files)
    report["elapsedMs"] = elapsed_ms
    report["filesLoaded"] = len(corpus_files)
    json.dump(report, sys.stdout, indent=2)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
