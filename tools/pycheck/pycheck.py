#!/usr/bin/env python3
"""Deterministic Python AST metrics matching the quality harness report schema."""

from __future__ import annotations

import argparse
import ast
import io
import json
import re
import sys
import tokenize
from pathlib import Path
from typing import Any

IGNORE_DIRS = {".git", "node_modules", "vendor", "testdata", ".venv", "venv", "__pycache__", ".tox"}
SUPPRESSION_RE = re.compile(r"#\s*(?:noqa|type:\s*ignore|pyright:\s*ignore)")
SKIP_DECORATORS = {
    "skip",
    "skipif",
    "skipIf",
    "skipUnless",
    "xfail",
    "expectedFailure",
}
SKIP_CALLS = {"skip", "skipTest", "xfail"}
SKIP_BASES = {"BaseModel", "TypedDict", "NamedTuple", "Enum", "IntEnum", "StrEnum"}
BRANCH_NODES = (ast.If, ast.For, ast.AsyncFor, ast.While, ast.ExceptHandler, ast.IfExp)


def is_test_file(path: Path) -> bool:
    name = path.name
    return name.startswith("test_") or name.endswith("_test.py") or name == "conftest.py"


def iter_python_files(root: Path, file_filter: str | None) -> list[Path]:
    if not root.is_dir():
        return []
    files = sorted(
        path
        for path in root.iterdir()
        if path.is_file()
        and path.suffix == ".py"
        and not any(part in IGNORE_DIRS for part in path.parts)
    )
    if file_filter:
        files = [path for path in files if path.name == file_filter]
    return files


def dotted_name(node: ast.AST) -> str | None:
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        prefix = dotted_name(node.value)
        return f"{prefix}.{node.attr}" if prefix else node.attr
    return None


def line_count(source: str) -> int:
    if not source:
        return 0
    lines = source.split("\n")
    return len(lines) - 1 if source.endswith("\n") else len(lines)


def collect_annotation_names(node: ast.AST | None, names: set[str]) -> None:
    if node is None:
        return
    for child in ast.walk(node):
        if isinstance(child, ast.Name):
            names.add(child.id)


def count_names(tree: ast.AST) -> dict[str, int]:
    counts: dict[str, int] = {}
    for node in ast.walk(tree):
        if isinstance(node, ast.Name):
            counts[node.id] = counts.get(node.id, 0) + 1
        elif isinstance(node, ast.Attribute):
            counts[node.attr] = counts.get(node.attr, 0) + 1
    return counts


def is_dunder(name: str) -> bool:
    return len(name) > 4 and name.startswith("__") and name.endswith("__")


def function_params(args: ast.arguments, first_is_receiver: bool) -> int:
    params = list(args.posonlyargs) + list(args.args) + list(args.kwonlyargs)
    if args.vararg is not None:
        params.append(args.vararg)
    if args.kwarg is not None:
        params.append(args.kwarg)
    if first_is_receiver and params and params[0].arg in {"self", "cls"}:
        params = params[1:]
    return len(params)


def cyclomatic_of(node: ast.AST) -> int:
    score = 1

    def visit(current: ast.AST) -> None:
        nonlocal score
        if isinstance(current, (ast.FunctionDef, ast.AsyncFunctionDef)) and current is not node:
            return
        if isinstance(current, BRANCH_NODES):
            score += 1
        if isinstance(current, ast.ExceptHandler):
            score += 0
        if isinstance(current, ast.BoolOp):
            score += len(current.values) - 1
        if isinstance(current, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
            for generator in current.generators:
                score += 1
                score += len(generator.ifs)
        if isinstance(current, ast.Match):
            score += len(current.cases)
        for child in ast.iter_child_nodes(current):
            visit(child)

    for stmt in getattr(node, "body", []):
        visit(stmt)
    return score


def cognitive_of(node: ast.AST) -> int:
    total = 0

    def visit_expr(expr: ast.AST | None, nesting: int) -> int:
        if expr is None:
            return 0
        cost = 0
        if isinstance(expr, ast.BoolOp):
            cost += len(expr.values) - 1
            for value in expr.values:
                cost += visit_expr(value, nesting)
            return cost
        if isinstance(expr, ast.IfExp):
            cost += 1 + nesting
            cost += visit_expr(expr.test, nesting)
            cost += visit_expr(expr.body, nesting + 1)
            cost += visit_expr(expr.orelse, nesting + 1)
            return cost
        if isinstance(expr, (ast.Lambda,)):
            return 0
        for child in ast.iter_child_nodes(expr):
            if isinstance(child, ast.expr):
                cost += visit_expr(child, nesting)
        return cost

    def visit_stmts(stmts: list[ast.stmt], nesting: int) -> int:
        cost = 0
        for stmt in stmts:
            cost += visit_stmt(stmt, nesting)
        return cost

    def visit_stmt(stmt: ast.stmt, nesting: int) -> int:
        if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
            return 0
        if isinstance(stmt, ast.If):
            cost = 1 + nesting + visit_expr(stmt.test, nesting)
            cost += visit_stmts(stmt.body, nesting + 1)
            orelse = stmt.orelse
            if len(orelse) == 1 and isinstance(orelse[0], ast.If):
                cost += visit_stmt(orelse[0], nesting)
            elif orelse:
                cost += 1 + visit_stmts(orelse, nesting + 1)
            return cost
        if isinstance(stmt, (ast.For, ast.AsyncFor, ast.While)):
            cost = 1 + nesting + visit_expr(getattr(stmt, "iter", None) or getattr(stmt, "test", None), nesting)
            cost += visit_stmts(stmt.body, nesting + 1)
            if stmt.orelse:
                cost += 1 + visit_stmts(stmt.orelse, nesting + 1)
            return cost
        if isinstance(stmt, ast.Try):
            cost = visit_stmts(stmt.body, nesting + 1)
            for handler in stmt.handlers:
                cost += 1 + nesting
                cost += visit_stmts(handler.body, nesting + 1)
            if stmt.orelse:
                cost += visit_stmts(stmt.orelse, nesting)
            if stmt.finalbody:
                cost += visit_stmts(stmt.finalbody, nesting)
            return cost
        if isinstance(stmt, ast.Match):
            cost = visit_expr(stmt.subject, nesting)
            for case in stmt.cases:
                cost += 1 + nesting
                cost += visit_stmts(case.body, nesting + 1)
            return cost
        if isinstance(stmt, (ast.With, ast.AsyncWith)):
            return visit_stmts(stmt.body, nesting)
        cost = 0
        for child in ast.iter_child_nodes(stmt):
            if isinstance(child, ast.stmt):
                cost += visit_stmt(child, nesting)
            elif isinstance(child, ast.expr):
                cost += visit_expr(child, nesting)
        return cost

    for stmt in getattr(node, "body", []):
        total += visit_stmt(stmt, 0)
    return total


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


def collect_classes(tree: ast.Module) -> list[ast.ClassDef]:
    classes: list[ast.ClassDef] = []
    for node in tree.body:
        if isinstance(node, ast.ClassDef):
            classes.append(node)
    return classes


def class_has_methods(node: ast.ClassDef) -> bool:
    return any(isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)) for child in node.body)


def class_has_fields(node: ast.ClassDef) -> bool:
    return any(isinstance(child, (ast.AnnAssign, ast.Assign)) for child in node.body)


def class_skipped(node: ast.ClassDef) -> bool:
    for base in node.bases:
        name = dotted_name(base)
        if name and name.split(".")[-1] in SKIP_BASES:
            return True
    return False


def count_sig_refs(trees: list[ast.Module], name: str) -> int:
    refs = 0
    for tree in trees:
        for node in ast.walk(tree):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                annotations: list[ast.AST] = [node.returns] if node.returns else []
                annotations.extend(arg.annotation for arg in node.args.args if arg.annotation)
                annotations.extend(arg.annotation for arg in node.args.posonlyargs if arg.annotation)
                annotations.extend(arg.annotation for arg in node.args.kwonlyargs if arg.annotation)
                if node.args.vararg and node.args.vararg.annotation:
                    annotations.append(node.args.vararg.annotation)
                if node.args.kwarg and node.args.kwarg.annotation:
                    annotations.append(node.args.kwarg.annotation)
                for annotation in annotations:
                    names: set[str] = set()
                    collect_annotation_names(annotation, names)
                    if name in names:
                        refs += 1
            elif isinstance(node, ast.AnnAssign):
                names: set[str] = set()
                collect_annotation_names(node.annotation, names)
                if name in names:
                    refs += 1
    return refs


def nested_functions(node: ast.AST):
    for child in ast.iter_child_nodes(node):
        if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)):
            yield child
        else:
            yield from nested_functions(child)


def collect_functions(
    tree: ast.Module,
    rel_file: str,
    ref_counts: dict[str, int],
) -> list[dict[str, Any]]:
    functions: list[dict[str, Any]] = []

    def add_function(node: ast.FunctionDef | ast.AsyncFunctionDef, qualified: str, in_class: bool) -> None:
        bare = node.name
        exported = not bare.startswith("_") or is_dunder(bare)
        metrics = {
            "file": rel_file,
            "name": qualified,
            "line": node.lineno,
            "cyclomatic": cyclomatic_of(node),
            "cognitive": cognitive_of(node),
            "paramCount": function_params(node.args, in_class),
            "exported": exported,
            "passThrough": (
                bare.startswith("_")
                and not is_dunder(bare)
                and is_single_call_body(node.body)
                and ref_counts.get(bare, 0) <= 1
            ),
        }
        functions.append(metrics)
        for child in nested_functions(node):
            add_function(child, f"{qualified}.{child.name}", in_class)

    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            add_function(node, node.name, False)
        elif isinstance(node, ast.ClassDef):
            for child in node.body:
                if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    add_function(child, f"{node.name}.{child.name}", True)
    return functions


def collect_dead_private(
    tree: ast.Module,
    rel_file: str,
    ref_counts: dict[str, int],
) -> list[dict[str, Any]]:
    dead: list[dict[str, Any]] = []

    def consider(node: ast.FunctionDef | ast.AsyncFunctionDef, qualified: str) -> None:
        bare = node.name
        if not bare.startswith("_") or is_dunder(bare):
            return
        if node.decorator_list:
            return
        if ref_counts.get(bare, 0) > 0:
            return
        dead.append({"file": rel_file, "line": node.lineno, "name": qualified})

    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            consider(node, node.name)
        elif isinstance(node, ast.ClassDef):
            for child in node.body:
                if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    consider(child, f"{node.name}.{child.name}")
    return dead


def collect_single_use(
    all_trees: list[ast.Module],
    production_trees: list[tuple[ast.Module, str]],
) -> list[dict[str, Any]]:
    single: list[dict[str, Any]] = []
    for tree, rel_file in production_trees:
        for node in collect_classes(tree):
            if class_has_methods(node) or class_skipped(node) or not class_has_fields(node):
                continue
            refs = count_sig_refs(all_trees, node.name)
            if refs == 1:
                single.append({"file": rel_file, "line": node.lineno, "name": node.name, "refs": refs})
    return single


def collect_suppressions(rel_file: str, source: str) -> list[dict[str, Any]]:
    hits: list[dict[str, Any]] = []
    try:
        tokens = tokenize.generate_tokens(io.StringIO(source).readline)
        for token in tokens:
            if token.type == tokenize.COMMENT:
                comment = token.string.strip()
                if SUPPRESSION_RE.search(comment):
                    hits.append({"file": rel_file, "line": token.start[0], "text": comment})
    except tokenize.TokenError:
        pass
    return hits


def collect_test_skips(tree: ast.Module, rel_file: str) -> list[dict[str, Any]]:
    hits: list[dict[str, Any]] = []
    decorator_calls: set[int] = set()

    def add(node: ast.AST, text: str) -> None:
        hits.append({"file": rel_file, "line": getattr(node, "lineno", 1), "text": text})

    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            for decorator in node.decorator_list:
                if isinstance(decorator, ast.Call):
                    decorator_calls.add(id(decorator))
                target = decorator.func if isinstance(decorator, ast.Call) else decorator
                name = dotted_name(target) or ""
                leaf = name.split(".")[-1]
                if leaf in SKIP_DECORATORS:
                    add(decorator, name or leaf)
    for node in ast.walk(tree):
        if isinstance(node, ast.Call) and id(node) not in decorator_calls:
            name = dotted_name(node.func) or ""
            leaf = name.split(".")[-1]
            if leaf in SKIP_CALLS and (
                name.startswith("pytest.") or name.startswith("self.") or name.startswith("unittest.") or "." not in name
            ):
                add(node, f"{name}()")
    return hits


def collect_spaced_subtests(tree: ast.Module, rel_file: str) -> list[dict[str, Any]]:
    hits: list[dict[str, Any]] = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "subTest":
            if node.args and isinstance(node.args[0], ast.Constant) and isinstance(node.args[0].value, str):
                if " " in node.args[0].value:
                    hits.append({"file": rel_file, "line": node.lineno, "name": node.args[0].value})
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            for decorator in node.decorator_list:
                if not isinstance(decorator, ast.Call):
                    continue
                name = dotted_name(decorator.func) or ""
                if not name.endswith("parametrize") and name != "parametrize":
                    continue
                for keyword in decorator.keywords:
                    if keyword.arg != "ids":
                        continue
                    if not isinstance(keyword.value, (ast.List, ast.Tuple)):
                        continue
                    for element in keyword.value.elts:
                        if isinstance(element, ast.Constant) and isinstance(element.value, str) and " " in element.value:
                            hits.append({
                                "file": rel_file,
                                "line": getattr(element, "lineno", decorator.lineno),
                                "name": element.value,
                            })
    return hits


def build_report(
    root: Path,
    source_files: list[Path],
    file_filter: str | None,
) -> dict[str, Any]:
    rel_files: list[str] = []
    sources: list[str] = []
    trees: list[ast.Module] = []
    production_lines = 0
    for path in source_files:
        source = path.read_text(encoding="utf-8")
        try:
            tree = ast.parse(source, filename=str(path))
        except SyntaxError as err:
            raise ValueError(f"parse {path.name}: {err.msg}") from err
        rel = path.relative_to(root).as_posix()
        rel_files.append(rel)
        sources.append(source)
        trees.append(tree)
        if not is_test_file(path):
            production_lines += line_count(source)

    if file_filter:
        selected = [index for index, rel in enumerate(rel_files) if Path(rel).name == file_filter or rel == file_filter]
    else:
        selected = list(range(len(rel_files)))

    all_ref_counts: dict[str, int] = {}
    for tree in trees:
        for name, count in count_names(tree).items():
            all_ref_counts[name] = all_ref_counts.get(name, 0) + count

    functions: list[dict[str, Any]] = []
    suppressions: list[dict[str, Any]] = []
    test_skips: list[dict[str, Any]] = []
    spaced_subtests: list[dict[str, Any]] = []
    dead_private: list[dict[str, Any]] = []
    production_trees: list[tuple[ast.Module, str]] = []
    for index in selected:
        path = source_files[index]
        rel = rel_files[index]
        tree = trees[index]
        suppressions.extend(collect_suppressions(rel, sources[index]))
        if is_test_file(path):
            test_skips.extend(collect_test_skips(tree, rel))
            spaced_subtests.extend(collect_spaced_subtests(tree, rel))
        else:
            functions.extend(collect_functions(tree, rel, all_ref_counts))
            dead_private.extend(collect_dead_private(tree, rel, all_ref_counts))
            production_trees.append((tree, rel))

    single_use = collect_single_use(trees, production_trees)

    total_cognitive = sum(fn["cognitive"] for fn in functions)
    total_cyclomatic = sum(fn["cyclomatic"] for fn in functions)
    summary = {
        "productionLines": production_lines,
        "totalCognitive": total_cognitive,
        "totalCyclomatic": total_cyclomatic,
        "funcCount": len(functions),
        "maxCyclomatic": max((fn["cyclomatic"] for fn in functions), default=0),
        "maxCognitive": max((fn["cognitive"] for fn in functions), default=0),
        "passThroughCount": sum(1 for fn in functions if fn["passThrough"]),
        "singleUseCount": len(single_use),
        "spacedSubtestCount": len(spaced_subtests),
        "suppressionCount": len(suppressions),
        "testSkipCount": len(test_skips),
        "deadPrivateCount": len(dead_private),
        "hotspotCount": sum(
            1 for fn in functions if fn["cognitive"] >= 15 or fn["cyclomatic"] >= 15
        ),
    }
    return {
        "summary": summary,
        "functions": functions,
        "singleUse": single_use,
        "spacedSubtests": spaced_subtests,
        "suppressions": suppressions,
        "testSkips": test_skips,
        "deadPrivate": dead_private,
        "ruleFindings": [],
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Report Python AST quality metrics as JSON.")
    parser.add_argument("-dir", default=".", dest="directory")
    parser.add_argument("-file", default="", dest="file_filter")
    parser.add_argument("-shallow", action="store_true", help="accepted for adapter symmetry")
    args = parser.parse_args()

    root = Path(args.directory).resolve()
    files = iter_python_files(root, args.file_filter or None)
    if args.file_filter and not files:
        print(f'pycheck: file filter "{args.file_filter}" matched no Python files', file=sys.stderr)
        return 1
    try:
        report = build_report(root, files, args.file_filter or None)
    except ValueError as err:
        print(f"pycheck: {err}", file=sys.stderr)
        return 1
    json.dump(report, sys.stdout, indent=2)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
