"""Fallback elimination rules, symbol reference partitioning, and shim metadata for pycheck."""

from __future__ import annotations

import ast
from pathlib import Path
from typing import Any

_PY_DYNAMIC_CALLS = frozenset({"getattr", "globals", "locals", "eval", "exec", "__import__"})
_PY_LOGGING_ROOTS = frozenset({"log", "logger", "logging", "warnings"})
_PY_NON_FALLBACK_CALLS = frozenset({
    "print", "len", "str", "int", "float", "bool", "list", "dict", "set", "tuple", "frozenset", "min", "max",
})


def _is_dunder_symbol(name: str) -> bool:
    return name.startswith("__") and name.endswith("__") and len(name) > 4


def _is_test_path(path: Path) -> bool:
    name = path.name
    return name.startswith("test_") or name.endswith("_test.py") or "tests" in path.parts


def _is_exported_symbol(name: str, all_names: set[str] | None) -> bool:
    if all_names is not None:
        return name in all_names
    return not name.startswith("_")


def _strip_docstring(body: list[ast.stmt]) -> list[ast.stmt]:
    if body and isinstance(body[0], ast.Expr):
        val = body[0].value
        if isinstance(val, ast.Constant) and isinstance(val.value, str):
            return body[1:]
    return body


def _dotted(expr: ast.AST | None) -> str:
    if isinstance(expr, ast.Name):
        return expr.id
    if isinstance(expr, ast.Attribute):
        prefix = _dotted(expr.value)
        return f"{prefix}.{expr.attr}" if prefix else expr.attr
    return ""


def _callee_bare(expr: ast.AST) -> str:
    if isinstance(expr, ast.Name):
        return expr.id
    if isinstance(expr, ast.Attribute):
        return expr.attr
    return ""


# --- 1.1 Symbol Reference Partitioning ---

def _unit_has_dynamic_escape(corpus: Any) -> bool:
    for path in corpus.unit_files:
        tree = corpus.trees.get(path)
        if tree is None:
            continue
        if _tree_has_dynamic_escape(tree):
            return True
    return False


def _tree_has_dynamic_escape(tree: ast.AST) -> bool:
    for node in ast.walk(tree):
        if isinstance(node, ast.Import) and any(alias.name == "importlib" for alias in node.names):
            return True
        if isinstance(node, ast.ImportFrom) and node.module == "importlib":
            return True
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id in _PY_DYNAMIC_CALLS:
            return True
    return False


def _collect_file_symbol_decls(rel: str, tree: ast.Module, all_names: set[str] | None) -> list[dict[str, Any]]:
    decls: list[dict[str, Any]] = []
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if _is_dunder_symbol(node.name):
                continue
            decls.append({
                "file": rel,
                "line": node.lineno,
                "name": node.name,
                "bare": node.name,
                "kind": "func",
                "exported": _is_exported_symbol(node.name, all_names),
            })
        elif isinstance(node, ast.ClassDef):
            cls_exported = _is_exported_symbol(node.name, all_names)
            decls.append({
                "file": rel,
                "line": node.lineno,
                "name": node.name,
                "bare": node.name,
                "kind": "type",
                "exported": cls_exported,
            })
            _collect_class_method_decls(rel, node, cls_exported, decls)
    return decls


def _collect_class_method_decls(
    rel: str, cls_node: ast.ClassDef, cls_exported: bool, out: list[dict[str, Any]]
) -> None:
    for item in cls_node.body:
        if not isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        if _is_dunder_symbol(item.name):
            continue
        out.append({
            "file": rel,
            "line": item.lineno,
            "name": f"{cls_node.name}.{item.name}",
            "bare": item.name,
            "kind": "method",
            "exported": cls_exported and not item.name.startswith("_"),
        })


def _ref_ident_name(node: ast.AST) -> str:
    if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load):
        return node.id
    if isinstance(node, ast.Attribute) and isinstance(node.ctx, ast.Load):
        return node.attr
    return ""


def _scan_prod_tree_refs(tree: ast.AST, by_bare: dict[str, list[dict[str, Any]]]) -> None:
    for node in ast.walk(tree):
        name = _ref_ident_name(node)
        if not name or name not in by_bare:
            continue
        for decl in by_bare[name]:
            decl["prodRefs"] += 1


def _scan_test_tree_refs(tree: ast.AST, rel: str, by_bare: dict[str, list[dict[str, Any]]]) -> None:
    for node in ast.walk(tree):
        name = _ref_ident_name(node)
        if not name or name not in by_bare:
            continue
        line = getattr(node, "lineno", 1)
        for decl in by_bare[name]:
            decl["testRefs"] += 1
            if not decl["testRefSite"]:
                decl["testRefSite"] = f"{rel}:{line}"


def _collect_unit_symbol_decls(corpus: Any, sorted_paths: list[Path]) -> list[dict[str, Any]]:
    decls: list[dict[str, Any]] = []
    for path in sorted_paths:
        if _is_test_path(path):
            continue
        tree = corpus.trees.get(path)
        if tree is None:
            continue
        rel = corpus.rel_to_unit(path)
        for item in _collect_file_symbol_decls(rel, tree, corpus.all_markers.get(path)):
            item["prodRefs"] = 0
            item["testRefs"] = 0
            item["testRefSite"] = ""
            decls.append(item)
    return decls


def _format_symbol_ref_items(
    decls: list[dict[str, Any]], selected_rels: set[str], has_dynamic: bool
) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for item in decls:
        if item["file"] not in selected_rels:
            continue
        entry: dict[str, Any] = {
            "file": item["file"],
            "line": item["line"],
            "name": item["name"],
            "kind": item["kind"],
            "exported": item["exported"],
            "prodRefs": item["prodRefs"],
            "testRefs": item["testRefs"],
            "completeness": "open" if (item["exported"] or has_dynamic) else "exact",
        }
        if item["testRefSite"]:
            entry["testRefSite"] = item["testRefSite"]
        out.append(entry)
    out.sort(key=lambda x: (str(x["file"]), int(x["line"]), str(x["name"])))
    return out


def collect_symbol_refs(corpus: Any, selected_set: set[Path]) -> list[dict[str, Any]]:
    sorted_paths = sorted(corpus.unit_files, key=lambda p: corpus.rel_to_unit(p))
    decls = _collect_unit_symbol_decls(corpus, sorted_paths)
    if not decls:
        return []
    by_bare: dict[str, list[dict[str, Any]]] = {}
    for item in decls:
        by_bare.setdefault(item["bare"], []).append(item)
    for path in sorted_paths:
        tree = corpus.trees.get(path)
        if tree is None:
            continue
        if _is_test_path(path):
            _scan_test_tree_refs(tree, corpus.rel_to_unit(path), by_bare)
        else:
            _scan_prod_tree_refs(tree, by_bare)
    selected_rels = {corpus.rel_to_unit(p) for p in selected_set}
    return _format_symbol_ref_items(decls, selected_rels, _unit_has_dynamic_escape(corpus))


# --- 1.2 Compatibility Shim Metadata (delegatesTo) ---

def _fn_param_names(args: ast.arguments) -> list[str]:
    all_args = list(args.posonlyargs) + list(args.args) + list(args.kwonlyargs)
    names = [a.arg for a in all_args]
    if names and names[0] in ("self", "cls"):
        return names[1:]
    return names


def _extract_assigned_delegate_call(prev: ast.stmt, ret_name: str) -> ast.Call | None:
    if not isinstance(prev, ast.Assign) or len(prev.targets) != 1:
        return None
    tgt = prev.targets[0]
    if isinstance(tgt, ast.Name) and tgt.id == ret_name and isinstance(prev.value, ast.Call):
        return prev.value
    return None


def _extract_delegate_call(stmts: list[ast.stmt]) -> ast.Call | None:
    last = stmts[-1]
    if isinstance(last, ast.Return):
        if isinstance(last.value, ast.Call):
            return last.value
        if len(stmts) >= 2 and isinstance(last.value, ast.Name):
            return _extract_assigned_delegate_call(stmts[-2], last.value.id)
        return None
    if len(stmts) == 1 and isinstance(last, ast.Expr) and isinstance(last.value, ast.Call):
        return last.value
    return None


def _is_default_arg_expr(expr: ast.AST) -> bool:
    if isinstance(expr, ast.Constant):
        return True
    if isinstance(expr, (ast.List, ast.Dict, ast.Set, ast.Tuple)):
        return len(getattr(expr, "elts", getattr(expr, "keys", []))) == 0
    if isinstance(expr, ast.Call):
        return len(expr.args) == 0 and len(expr.keywords) == 0
    return False


def _has_injected_default_arg(exprs: list[ast.expr], param_set: set[str]) -> bool:
    for expr in exprs:
        if isinstance(expr, ast.Name) and expr.id in param_set:
            continue
        if _is_default_arg_expr(expr):
            return True
    return False


def _call_forwards_and_injects(call: ast.Call, params: list[str]) -> bool:
    all_exprs = list(call.args) + [kw.value for kw in call.keywords]
    if len(all_exprs) <= len(params):
        return False
    forwarded = {e.id for e in all_exprs if isinstance(e, ast.Name)}
    if not set(params).issubset(forwarded):
        return False
    return _has_injected_default_arg(all_exprs, set(params))


def detect_delegates_to(
    node: ast.FunctionDef | ast.AsyncFunctionDef, cognitive: int
) -> dict[str, Any] | None:
    if cognitive > 1:
        return None
    stmts = _strip_docstring(node.body)
    if not stmts or len(stmts) > 4:
        return None
    call = _extract_delegate_call(stmts)
    if call is None:
        return None
    target = _callee_bare(call.func)
    if not target:
        return None
    if not _call_forwards_and_injects(call, _fn_param_names(node.args)):
        return None
    return {"target": target, "injectsDefaults": True}


# --- 1.3 Fallback RuleFindings ---

def _node_span(rel: str, node: ast.AST) -> dict[str, Any]:
    start = getattr(node, "lineno", 1)
    end = getattr(node, "end_lineno", start) or start
    return {"file": rel, "startLine": start, "endLine": end}


def _clamped_span(rel: str, node: ast.AST, file_lines: int) -> dict[str, Any]:
    span = _node_span(rel, node)
    end = int(span["endLine"])
    if file_lines > 0:
        span["endLine"] = min(file_lines, end + 4)
    return span


def _match_compare_empty(test: ast.Compare, param_set: set[str]) -> str:
    if len(test.ops) != 1 or len(test.comparators) != 1:
        return ""
    left = test.left
    if not isinstance(left, ast.Name) or left.id not in param_set:
        return ""
    rhs = test.comparators[0]
    if isinstance(test.ops[0], (ast.Is, ast.Eq)) and isinstance(rhs, ast.Constant) and rhs.value in (None, "", 0, False):
        return left.id
    return ""


def _match_empty_test(test: ast.AST, param_set: set[str]) -> str:
    if isinstance(test, ast.UnaryOp) and isinstance(test.op, ast.Not):
        if isinstance(test.operand, ast.Name) and test.operand.id in param_set:
            return test.operand.id
        return ""
    if isinstance(test, ast.Compare):
        return _match_compare_empty(test, param_set)
    return ""


def _match_if_param_fallback(stmt: ast.If, param_set: set[str]) -> str:
    if stmt.orelse or len(stmt.body) != 1:
        return ""
    pname = _match_empty_test(stmt.test, param_set)
    body_stmt = stmt.body[0]
    if not pname or not isinstance(body_stmt, ast.Assign) or len(body_stmt.targets) != 1:
        return ""
    tgt = body_stmt.targets[0]
    return pname if isinstance(tgt, ast.Name) and tgt.id == pname else ""


def _match_assign_param_fallback(stmt: ast.Assign, param_set: set[str]) -> str:
    if len(stmt.targets) != 1 or not isinstance(stmt.targets[0], ast.Name):
        return ""
    pname = stmt.targets[0].id
    if pname not in param_set:
        return ""
    if isinstance(stmt.value, ast.BoolOp) and isinstance(stmt.value.op, ast.Or):
        first = stmt.value.values[0]
        return pname if isinstance(first, ast.Name) and first.id == pname else ""
    if isinstance(stmt.value, ast.IfExp) and _match_empty_test(stmt.value.test, {pname}):
        return pname
    return ""


def _match_prologue_fallback_stmt(stmt: ast.stmt, param_set: set[str]) -> str:
    if isinstance(stmt, ast.If):
        return _match_if_param_fallback(stmt, param_set)
    if isinstance(stmt, ast.Assign):
        return _match_assign_param_fallback(stmt, param_set)
    return ""


def _is_explicit_non_empty_arg(expr: ast.AST) -> bool:
    if isinstance(expr, ast.Constant):
        return expr.value not in (None, "", 0, False)
    if isinstance(expr, (ast.Call, ast.List, ast.Dict, ast.Set, ast.Tuple)):
        return True
    return False


def _call_arg_for_param(call: ast.Call, idx: int, pname: str) -> ast.AST | None:
    if idx < len(call.args):
        return call.args[idx]
    for kw in call.keywords:
        if kw.arg == pname:
            return kw.value
    return None


def _index_prod_calls(prod_trees: list[tuple[str, ast.Module]]) -> dict[str, list[ast.Call]]:
    calls: dict[str, list[ast.Call]] = {}
    for _, tree in prod_trees:
        for node in ast.walk(tree):
            if isinstance(node, ast.Call):
                name = _callee_bare(node.func)
                if name:
                    calls.setdefault(name, []).append(node)
    return calls


def _index_fn_spans(prod_trees: list[tuple[str, ast.Module]]) -> dict[str, dict[str, Any]]:
    spans: dict[str, dict[str, Any]] = {}
    for rel, tree in prod_trees:
        for node in ast.walk(tree):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                spans[node.name] = _node_span(rel, node)
    return spans


def _unexported_dead_param_sev(calls: list[ast.Call], idx: int, pname: str) -> str:
    if not calls:
        return "advisory"
    for call in calls:
        if any(isinstance(a, ast.Starred) for a in call.args) or any(kw.arg is None for kw in call.keywords):
            return "advisory"
        arg = _call_arg_for_param(call, idx, pname)
        if arg is None or not _is_explicit_non_empty_arg(arg):
            return "advisory"
    return "error"


def _scan_dead_param_fallbacks(
    rel: str,
    fn: ast.FunctionDef | ast.AsyncFunctionDef,
    fn_name: str,
    exported: bool,
    calls_by_name: dict[str, list[ast.Call]],
) -> list[dict[str, Any]]:
    params = _fn_param_names(fn.args)
    if not params:
        return []
    param_idx = {p: i for i, p in enumerate(params)}
    stmts = _strip_docstring(fn.body)[:3]
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for stmt in stmts:
        pname = _match_prologue_fallback_stmt(stmt, set(params))
        if not pname or pname in seen:
            continue
        seen.add(pname)
        sev = "advisory" if exported else _unexported_dead_param_sev(calls_by_name.get(fn.name, []), param_idx[pname], pname)
        span = _node_span(rel, stmt)
        out.append({
            "file": rel,
            "line": span["startLine"],
            "rule": "dead-param-fallback",
            "source": "pycheck:dead-param-fallback",
            "severity": sev,
            "symbol": f"{fn_name}:{pname}",
            "value": 1,
            "message": f"prologue fallback assigns default to parameter {pname!r} in {fn_name}",
            "spanA": span,
            "spanB": span,
        })
    return out


def _non_logging_call_name(expr: ast.AST | None) -> str:
    if not isinstance(expr, ast.Call):
        return ""
    dotted = _dotted(expr.func)
    if dotted:
        root = dotted.split(".", 1)[0].lower()
        if root in _PY_LOGGING_ROOTS:
            return ""
    bare = _callee_bare(expr.func)
    if not bare or bare in _PY_NON_FALLBACK_CALLS:
        return ""
    return bare


def _handler_fallback_call(handler: ast.ExceptHandler) -> str:
    for stmt in handler.body:
        if isinstance(stmt, (ast.Return, ast.Assign)):
            if name := _non_logging_call_name(stmt.value):
                return name
    return ""


def _scan_error_catch_fallbacks(
    rel: str,
    fn: ast.FunctionDef | ast.AsyncFunctionDef,
    fn_name: str,
    fn_spans: dict[str, dict[str, Any]],
) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for node in ast.walk(fn):
        if not isinstance(node, ast.Try):
            continue
        for handler in node.handlers:
            if any(isinstance(n, ast.Raise) for n in ast.walk(handler)):
                continue
            alt_fn = _handler_fallback_call(handler)
            if not alt_fn:
                continue
            span_a = _node_span(rel, node)
            span_b = fn_spans.get(alt_fn, span_a)
            out.append({
                "file": rel,
                "line": handler.lineno,
                "rule": "fallback-error-catch",
                "source": "pycheck:fallback:error-catch",
                "severity": "advisory",
                "symbol": f"{fn_name}->{alt_fn}",
                "value": 1,
                "message": f"except handler in {fn_name} swallows error and falls back to {alt_fn}",
                "spanA": span_a,
                "spanB": span_b,
            })
    return out


def _field_or_env_source(expr: ast.AST | None) -> str:
    if isinstance(expr, ast.Attribute):
        return _dotted(expr)
    if isinstance(expr, ast.Subscript):
        if isinstance(expr.slice, ast.Constant) and isinstance(expr.slice.value, str):
            base = _dotted(expr.value) or "dict"
            if base == "os.environ":
                return f"env:{expr.slice.value}"
            return f"{base}[{expr.slice.value!r}]"
    if isinstance(expr, ast.Call):
        return _call_field_or_env_source(expr)
    return ""


def _call_field_or_env_source(call: ast.Call) -> str:
    if not call.args:
        return ""
    arg0 = call.args[0]
    if not isinstance(arg0, ast.Constant) or not isinstance(arg0.value, str) or not arg0.value:
        return ""
    key = arg0.value
    if _dotted(call.func) in ("os.getenv", "os.environ.get"):
        return f"env:{key}"
    if isinstance(call.func, ast.Attribute) and call.func.attr == "get":
        base = _dotted(call.func.value) or "dict"
        return f"{base}.get({key!r})"
    return ""


def _make_dual_field_finding(
    rel: str, fn_name: str, src_a: str, src_b: str, span: dict[str, Any]
) -> dict[str, Any]:
    return {
        "file": rel,
        "line": span["startLine"],
        "rule": "fallback-dual-field",
        "source": "pycheck:fallback:dual-field",
        "severity": "advisory",
        "symbol": f"{fn_name}:{src_a}->{src_b}",
        "value": 1,
        "message": f"dual-field fallback in {fn_name} between {src_a} and {src_b}",
        "spanA": span,
        "spanB": span,
    }


def _distinct_sources(left: ast.AST, right: ast.AST) -> tuple[str, str] | None:
    src_a = _field_or_env_source(left)
    src_b = _field_or_env_source(right)
    return (src_a, src_b) if src_a and src_b and src_a != src_b else None


def _expr_dual_field_pair(expr: ast.AST | None) -> tuple[str, str] | None:
    if isinstance(expr, ast.BoolOp) and isinstance(expr.op, ast.Or) and len(expr.values) >= 2:
        return _distinct_sources(expr.values[0], expr.values[1])
    if isinstance(expr, ast.IfExp):
        return _distinct_sources(expr.body, expr.orelse)
    return None


def _match_dual_field_if(stmt: ast.stmt, var_sources: dict[str, str]) -> tuple[str, str] | None:
    if not isinstance(stmt, ast.If) or len(stmt.body) != 1:
        return None
    target_var = _match_empty_test(stmt.test, set(var_sources))
    if not target_var:
        return None
    body_stmt = stmt.body[0]
    if isinstance(body_stmt, ast.Assign) and len(body_stmt.targets) == 1:
        tgt = body_stmt.targets[0]
        if isinstance(tgt, ast.Name) and tgt.id == target_var:
            src_b = _field_or_env_source(body_stmt.value)
            src_a = var_sources[target_var]
            if src_b and src_b != src_a:
                return src_a, src_b
    return None


def _dual_field_stmt_pair(stmt: ast.stmt, var_sources: dict[str, str]) -> tuple[str, str] | None:
    if isinstance(stmt, ast.Assign) and len(stmt.targets) == 1 and isinstance(stmt.targets[0], ast.Name):
        if pair := _expr_dual_field_pair(stmt.value):
            return pair
        if src := _field_or_env_source(stmt.value):
            var_sources[stmt.targets[0].id] = src
        return None
    if isinstance(stmt, ast.Return):
        return _expr_dual_field_pair(stmt.value)
    return _match_dual_field_if(stmt, var_sources)


def _scan_dual_field_fallbacks(
    rel: str, fn: ast.FunctionDef | ast.AsyncFunctionDef, fn_name: str, file_lines: int
) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    var_sources: dict[str, str] = {}
    for stmt in fn.body:
        pair = _dual_field_stmt_pair(stmt, var_sources)
        if pair is not None:
            out.append(_make_dual_field_finding(rel, fn_name, pair[0], pair[1], _clamped_span(rel, stmt, file_lines)))
    return out


def _iter_file_funcs(tree: ast.Module, all_names: set[str] | None) -> list[tuple[ast.FunctionDef | ast.AsyncFunctionDef, str, bool]]:
    items: list[tuple[ast.FunctionDef | ast.AsyncFunctionDef, str, bool]] = []
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            items.append((node, node.name, _is_exported_symbol(node.name, all_names)))
        elif isinstance(node, ast.ClassDef):
            cls_exp = _is_exported_symbol(node.name, all_names)
            for item in node.body:
                if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    items.append((item, f"{node.name}.{item.name}", cls_exp and not item.name.startswith("_")))
    return items


def collect_fallback_rule_findings(corpus: Any, selected_rels: set[str]) -> list[dict[str, Any]]:
    prod_trees: list[tuple[str, ast.Module]] = []
    file_lines: dict[str, int] = {}
    all_markers: dict[str, set[str] | None] = {}
    for path in corpus.unit_files:
        if _is_test_path(path):
            continue
        tree = corpus.trees.get(path)
        if tree is None:
            continue
        rel = corpus.rel_to_unit(path)
        prod_trees.append((rel, tree))
        file_lines[rel] = len(corpus.sources.get(path, "").splitlines())
        all_markers[rel] = corpus.all_markers.get(path)

    calls_by_name = _index_prod_calls(prod_trees)
    fn_spans = _index_fn_spans(prod_trees)
    findings: list[dict[str, Any]] = []
    for rel, tree in prod_trees:
        if rel not in selected_rels:
            continue
        for fn, fn_name, exported in _iter_file_funcs(tree, all_markers.get(rel)):
            findings.extend(_scan_dead_param_fallbacks(rel, fn, fn_name, exported, calls_by_name))
            findings.extend(_scan_error_catch_fallbacks(rel, fn, fn_name, fn_spans))
            findings.extend(_scan_dual_field_fallbacks(rel, fn, fn_name, file_lines.get(rel, 0)))
    return findings
