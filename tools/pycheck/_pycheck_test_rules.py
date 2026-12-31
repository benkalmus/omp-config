"""Iter2/Iter3 deterministic test-quality and hardcoded-path rules for pycheck."""

from __future__ import annotations

import ast
import builtins
import json
import re
from pathlib import Path

from pycheck import (
    Corpus,
    FunctionInfo,
    _py_callee_name,
    _py_control_token,
    _py_is_matrix_test,
    _py_is_private_name,
    _py_jaccard,
    _py_ngrams,
    _py_preorder_nodes,
    decorator_names,
    dotted_name,
    is_test_file,
)

_BUILTIN_NAMES = frozenset(dir(builtins))
_CASE_LABEL_KEYS = frozenset({"name", "desc", "description", "id", "label", "title"})
_DUP_TOKEN_NOISE = frozenset({
    "len", "str", "int", "float", "bool", "list", "dict", "set", "tuple",
    "range", "isinstance", "print", "sorted", "enumerate", "zip", "min", "max", "sum", "any", "all",
})
_MOCK_DIRECT_NAMES = frozenset({"MagicMock", "AsyncMock", "Mock", "NonCallableMock", "create_autospec", "patch"})
_MOCK_DOTTED_SUFFIXES = ("patch.object", "patch.dict", "mocker.patch", "monkeypatch.setattr", "monkeypatch.setitem")
_MOCK_ATTR_TARGETS = frozenset({"return_value", "side_effect"})
_ERROR_STATUS_INTS = frozenset({400, 401, 403, 404, 409, 422})
_ERROR_STATUS_NAMES = frozenset({
    "BAD_REQUEST", "UNAUTHORIZED", "FORBIDDEN", "NOT_FOUND", "CONFLICT", "UNPROCESSABLE_ENTITY",
    "StatusBadRequest", "StatusUnprocessableEntity", "StatusForbidden", "StatusUnauthorized", "InvalidArgument",
})
_ERR_BOOL_KEYS = frozenset({"wanterr", "expecterr", "expect_err", "want_err"})
_ERR_STR_KEYS = frozenset({"expectederror", "expected_error", "want_error", "err_msg"})
_RE_DOTTED_FUNCS = frozenset({
    "re.compile", "re.match", "re.search", "re.fullmatch",
    "re.sub", "re.subn", "re.findall", "re.finditer", "re.split",
})

_UNIX_HOME_RE = re.compile(r"""(?:^|[\s=:"'`])(/(?:Users|home)/([A-Za-z0-9._-]+)/[^\s"'`<>|*?$}{]+)""")
_WIN_HOME_RE = re.compile(r"""(?i:(?:^|[\s=:"'`])([A-Za-z]:[/\\]Users[/\\][A-Za-z0-9._-]+[/\\][^\s"'`<>|*?$}{]+))""")
_PRIVATE_TMP_RE = re.compile(r"""(?:^|[\s=:"'`])(/private/(?:var/folders|tmp)/[^\s"'`<>|*?$}{]+)""")
_TILDE_PATH_RE = re.compile(r"""(?:^|[\s=:"'`])(~/([A-Za-z0-9._][^\s"'`<>|*?${}]*))""")

_StandaloneEntry = tuple[FunctionInfo, set[str], set[str]]


def _dotted(node: ast.AST | None) -> str:
    return dotted_name(node) or ""


def _const_token(val: object) -> str:
    if isinstance(val, bool):
        return "LIT:bool"
    if val is None:
        return "LIT:none"
    if isinstance(val, str):
        return "LIT:str"
    return "LIT:num" if isinstance(val, (int, float, complex)) else "LIT:other"


def _standalone_call_or_expr_token(node: ast.AST, prod_names: set[str], call_func_ids: set[int]) -> str:
    if isinstance(node, ast.Call):
        cname = _py_callee_name(node)
        if cname and cname not in _DUP_TOKEN_NOISE:
            return "CALL:PROD" if cname in prod_names else f"CALL:{cname}"
        return ""
    if isinstance(node, ast.Attribute) and id(node) not in call_func_ids:
        return f"ATTR:{node.attr}"
    if isinstance(node, ast.Subscript):
        return "SUB"
    if isinstance(node, (ast.BinOp, ast.BoolOp)):
        return "OP"
    return _const_token(node.value) if isinstance(node, ast.Constant) else ""


def _standalone_node_token(node: ast.AST, prod_names: set[str], call_func_ids: set[int]) -> str:
    if tok := _py_control_token(node):
        return tok
    if isinstance(node, (ast.Assign, ast.AnnAssign, ast.AugAssign)):
        return "ASSIGN"
    if isinstance(node, ast.Assert):
        return "ASSERT"
    if isinstance(node, ast.Compare):
        return "CMP"
    if isinstance(node, (ast.With, ast.AsyncWith)):
        return "WITH"
    return _standalone_call_or_expr_token(node, prod_names, call_func_ids)


def _body_without_docstring(stmts: list[ast.stmt]) -> list[ast.stmt]:
    if not stmts or not isinstance(stmts[0], ast.Expr):
        return stmts
    val = stmts[0].value
    return stmts[1:] if isinstance(val, ast.Constant) and isinstance(val.value, str) else stmts


def _standalone_tokens(fn: ast.FunctionDef | ast.AsyncFunctionDef, prod_names: set[str]) -> list[str]:
    nodes = [n for stmt in _body_without_docstring(fn.body) for n in _py_preorder_nodes(stmt)]
    call_func_ids = {id(n.func) for n in nodes if isinstance(n, ast.Call)}
    return [tok for n in nodes if (tok := _standalone_node_token(n, prod_names, call_func_ids))]


def _unit_prod_names(corpus: Corpus) -> tuple[set[str], set[str]]:
    func_names = {f.bare for f in corpus.functions if f.rel_unit and not is_test_file(f.path)}
    cls_names = {cls for (_, cls), path in corpus.class_map.items() if corpus._in_unit(path) and not is_test_file(path)}
    return func_names, cls_names


def _test_prod_callees(corpus: Corpus, info: FunctionInfo, prod_funcs: set[str], prod_classes: set[str]) -> set[str]:
    callees = {f"fn:{t}" for t in info.resolved if corpus.functions[t].rel_unit and not is_test_file(corpus.functions[t].path)}
    for node in ast.walk(info.node):
        if not isinstance(node, ast.Call):
            continue
        cname = _py_callee_name(node)
        if cname in prod_classes:
            callees.add(f"cls:{cname}")
        elif cname in prod_funcs and isinstance(node.func, ast.Attribute):
            callees.add(f"meth:{cname}")
    return callees


def _build_standalone_profiles(corpus: Corpus) -> list[_StandaloneEntry]:
    prod_funcs, prod_classes = _unit_prod_names(corpus)
    all_prod = prod_funcs | prod_classes
    profiles: list[_StandaloneEntry] = []
    for info in corpus.functions:
        if not info.rel_unit or not is_test_file(info.path) or not info.bare.startswith("test_"):
            continue
        if _py_is_matrix_test(info.node):
            continue
        pcallees = _test_prod_callees(corpus, info, prod_funcs, prod_classes)
        toks = _standalone_tokens(info.node, all_prod) if pcallees else []
        if len(toks) >= 10:
            profiles.append((info, _py_ngrams(toks, 3), pcallees))
    profiles.sort(key=lambda p: (p[0].rel_unit, p[0].qualified, p[0].node.lineno))
    return profiles


def _eval_standalone_pair(a: _StandaloneEntry, b: _StandaloneEntry) -> dict[str, object] | None:
    info_a, grams_a, callees_a = a
    info_b, grams_b, callees_b = b
    if not (callees_a & callees_b):
        return None
    jf = _py_jaccard(grams_a, grams_b)
    if jf < 0.72:
        return None
    sym = f"standalone-test:{info_a.rel_unit}:{info_a.qualified}|{info_b.rel_unit}:{info_b.qualified}"
    msg = (
        f"standalone tests {info_a.qualified} ({info_a.rel_unit}) and {info_b.qualified} ({info_b.rel_unit}) "
        f"replay the same setup and assertion skeleton (jaccard={jf:.2f}); "
        f"double-check whether they should be consolidated into one table-driven test"
    )
    return {
        "file": info_a.rel_unit,
        "line": info_a.node.lineno,
        "rule": "duplicate-standalone-test",
        "message": msg,
        "source": "pycheck:duplicate-standalone-test",
        "severity": "advisory",
        "symbol": sym,
        "value": 1,
    }


def _collect_duplicate_standalone_tests(corpus: Corpus, selected_rels: set[str]) -> list[dict[str, object]]:
    profiles = _build_standalone_profiles(corpus)
    out: list[dict[str, object]] = []
    for i, a in enumerate(profiles):
        for b in profiles[i + 1 :]:
            if a[0].rel_unit not in selected_rels and b[0].rel_unit not in selected_rels:
                continue
            if hit := _eval_standalone_pair(a, b):
                out.append(hit)
    return out


def _parse_parametrize_names(node: ast.expr | None) -> list[str]:
    if node is None:
        return []
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return [part.strip() for part in node.value.split(",") if part.strip()]
    if isinstance(node, (ast.List, ast.Tuple)):
        return [e.value.strip() for e in node.elts if isinstance(e, ast.Constant) and isinstance(e.value, str)]
    return []


def _parametrize_tables(decorators: list[ast.expr]) -> list[tuple[list[str], list[ast.expr]]]:
    tables: list[tuple[list[str], list[ast.expr]]] = []
    for dec in decorators:
        if not isinstance(dec, ast.Call) or "parametrize" not in _dotted(dec.func):
            continue
        kw_map = {kw.arg: kw.value for kw in dec.keywords if kw.arg is not None}
        argnames_node = dec.args[0] if len(dec.args) >= 1 else kw_map.get("argnames")
        argvals_node = dec.args[1] if len(dec.args) >= 2 else kw_map.get("argvalues")
        if isinstance(argvals_node, (ast.List, ast.Tuple)):
            tables.append((_parse_parametrize_names(argnames_node), list(argvals_node.elts)))
    return tables


def _assigned_seq_vars(fn: ast.FunctionDef | ast.AsyncFunctionDef) -> dict[str, list[ast.expr]]:
    assigned: dict[str, list[ast.expr]] = {}
    for node in ast.walk(fn):
        if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
            if isinstance(node.value, (ast.List, ast.Tuple)):
                assigned[node.targets[0].id] = list(node.value.elts)
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name) and isinstance(node.value, (ast.List, ast.Tuple)):
            assigned[node.target.id] = list(node.value.elts)
    return assigned


def _loop_tables(fn: ast.FunctionDef | ast.AsyncFunctionDef) -> list[tuple[list[str], list[ast.expr]]]:
    assigned = _assigned_seq_vars(fn)
    tables: list[tuple[list[str], list[ast.expr]]] = []
    for node in ast.walk(fn):
        if not isinstance(node, (ast.For, ast.AsyncFor)):
            continue
        if isinstance(node.iter, (ast.List, ast.Tuple)):
            tables.append(([], list(node.iter.elts)))
        elif isinstance(node.iter, ast.Name) and node.iter.id in assigned:
            tables.append(([], assigned[node.iter.id]))
    return tables


def _const_seq_sig(node: ast.Tuple | ast.List | ast.Set) -> str | None:
    parts: list[str] = []
    for e in node.elts:
        sig = _const_sig(e)
        if sig is None:
            return None
        parts.append(sig)
    return f"{type(node).__name__}[{','.join(parts)}]"


def _const_dict_sig(node: ast.Dict) -> str | None:
    pairs: list[tuple[str, str]] = []
    for k, v in zip(node.keys, node.values):
        if k is None:
            return None
        ks = _const_sig(k)
        vs = _const_sig(v)
        if ks is None or vs is None:
            return None
        pairs.append((ks, vs))
    pairs.sort()
    return "{" + ",".join(f"{k}:{v}" for k, v in pairs) + "}"


def _const_sig(node: ast.expr) -> str | None:
    if isinstance(node, ast.Constant):
        return f"{type(node.value).__name__}:{node.value!r}"
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.UAdd, ast.USub, ast.Not, ast.Invert)):
        inner = _const_sig(node.operand)
        return f"{type(node.op).__name__}({inner})" if inner is not None else None
    if isinstance(node, (ast.Tuple, ast.List, ast.Set)):
        return _const_seq_sig(node)
    if isinstance(node, ast.Dict):
        return _const_dict_sig(node)
    return None


def _dict_row_sig(row: ast.Dict) -> str | None:
    pairs: list[tuple[str, str]] = []
    for k, v in zip(row.keys, row.values):
        if not isinstance(k, ast.Constant) or not isinstance(k.value, str):
            return None
        if k.value.lower() in _CASE_LABEL_KEYS:
            continue
        vs = _const_sig(v)
        if vs is None:
            return None
        pairs.append((k.value, vs))
    if len(pairs) < 2:
        return None
    pairs.sort()
    return "{" + ",".join(f"{k}={v}" for k, v in pairs) + "}"


def _strip_seq_label(elts: list[ast.expr], param_names: list[str]) -> list[ast.expr]:
    if param_names and len(param_names) == len(elts):
        return [e for name, e in zip(param_names, elts) if name.lower() not in _CASE_LABEL_KEYS]
    if len(elts) >= 3 and isinstance(elts[0], ast.Constant) and isinstance(elts[0].value, str):
        return elts[1:]
    return elts


def _seq_row_sig(elts: list[ast.expr], param_names: list[str]) -> str | None:
    kept = _strip_seq_label(elts, param_names)
    if len(kept) < 2:
        return None
    sigs: list[str] = []
    for e in kept:
        sig = _const_sig(e)
        if sig is None:
            return None
        sigs.append(sig)
    return "(" + ",".join(sigs) + ")"


def _norm_row_sig(row: ast.expr, param_names: list[str]) -> str | None:
    if isinstance(row, ast.Dict):
        return _dict_row_sig(row)
    if isinstance(row, (ast.Tuple, ast.List)):
        return _seq_row_sig(list(row.elts), param_names)
    if isinstance(row, ast.Call) and _dotted(row.func).endswith("param"):
        return _seq_row_sig(list(row.args), param_names)
    return None


def _table_duplicate_hits(rel: str, test_fn: str, param_names: list[str], rows: list[ast.expr]) -> list[dict[str, object]]:
    seen: dict[str, int] = {}
    hits: list[dict[str, object]] = []
    for row in rows:
        sig = _norm_row_sig(row, param_names)
        if sig is None:
            continue
        line_b = getattr(row, "lineno", 1)
        if sig not in seen:
            seen[sig] = line_b
            continue
        line_a = seen[sig]
        hits.append({
            "file": rel,
            "line": line_b,
            "rule": "intra-table-duplicate-row",
            "message": f"table test {test_fn} ({rel}) has duplicate row payload at line {line_b} matching line {line_a}; double-check whether these rows exercise distinct inputs or assertions",
            "source": "pycheck:intra-table-duplicate-row",
            "severity": "advisory",
            "symbol": f"table-row:{rel}:{test_fn}:{sig}",
            "value": 1,
        })
    return hits


def _enclosing_class_decorators(tree: ast.Module) -> dict[str, list[ast.expr]]:
    return {node.name: list(node.decorator_list) for node in ast.walk(tree) if isinstance(node, ast.ClassDef)}


def _fn_and_class_decorators(info: FunctionInfo, class_decs: dict[Path, dict[str, list[ast.expr]]]) -> list[ast.expr]:
    decs = list(info.node.decorator_list)
    if info.in_class:
        decs.extend(class_decs.get(info.path, {}).get(info.in_class.split(".")[-1], []))
    return decs


def _selected_test_funcs(corpus: Corpus, selected_rels: set[str]) -> list[FunctionInfo]:
    return [
        info for info in corpus.functions
        if info.rel_unit in selected_rels and is_test_file(info.path) and info.bare.startswith("test_")
    ]


def _collect_intra_table_duplicates(corpus: Corpus, selected_rels: set[str]) -> list[dict[str, object]]:
    out: list[dict[str, object]] = []
    class_decs = {p: _enclosing_class_decorators(t) for p, t in corpus.trees.items() if is_test_file(p)}
    for info in _selected_test_funcs(corpus, selected_rels):
        decs = _fn_and_class_decorators(info, class_decs)
        for param_names, rows in _parametrize_tables(decs) + _loop_tables(info.node):
            out.extend(_table_duplicate_hits(info.rel_unit, info.qualified, param_names, rows))
    return out


def _blank_unpack_count(tgt: ast.expr) -> int:
    if not isinstance(tgt, (ast.Tuple, ast.List)) or len(tgt.elts) < 3:
        return 0
    return sum(1 for e in tgt.elts if isinstance(e, ast.Name) and e.id == "_")


def _weak_assign_hits(info: FunctionInfo, node: ast.Assign, test_local: set[str]) -> list[dict[str, object]]:
    val = node.value.value if isinstance(node.value, ast.Await) else node.value
    callee = _py_callee_name(val) if isinstance(val, ast.Call) else ""
    if not callee or callee in _BUILTIN_NAMES or callee in test_local:
        return []
    hits: list[dict[str, object]] = []
    for tgt in node.targets:
        blanks = _blank_unpack_count(tgt)
        if blanks >= 2:
            hits.append({
                "file": info.rel_unit,
                "line": node.lineno,
                "rule": "weak-test-assertion",
                "message": f"test {info.qualified} discards {blanks} return values of {callee} with blank identifiers; assert observable outputs or use a focused helper",
                "source": "pycheck:weak-test-assertion",
                "severity": "error",
                "symbol": f"{info.qualified}:{callee}",
                "value": 1,
            })
    return hits


def _collect_weak_test_assertions(corpus: Corpus, selected_rels: set[str]) -> list[dict[str, object]]:
    prod_funcs, prod_classes = _unit_prod_names(corpus)
    test_local = {f.bare for f in corpus.functions if is_test_file(f.path)} - (prod_funcs | prod_classes)
    out: list[dict[str, object]] = []
    for info in _selected_test_funcs(corpus, selected_rels):
        for node in ast.walk(info.node):
            if isinstance(node, ast.Assign):
                out.extend(_weak_assign_hits(info, node, test_local))
    return out


def _is_mock_setup_call(call: ast.Call) -> bool:
    leaf = _py_callee_name(call)
    if leaf in _MOCK_DIRECT_NAMES:
        return True
    return _dotted(call.func).endswith(_MOCK_DOTTED_SUFFIXES)


def _root_name(node: ast.AST) -> str:
    while isinstance(node, (ast.Attribute, ast.Subscript)):
        node = node.value
    return node.id if isinstance(node, ast.Name) else ""


def _record_mock_assign(node: ast.Assign, mock_vars: set[str]) -> int:
    if isinstance(node.value, ast.Call) and _is_mock_setup_call(node.value):
        mock_vars.update(t.id for t in node.targets if isinstance(t, ast.Name))
    return 1 if any(isinstance(t, ast.Attribute) and t.attr in _MOCK_ATTR_TARGETS for t in node.targets) else 0


def _record_mock_with(node: ast.With | ast.AsyncWith, mock_vars: set[str]) -> None:
    for item in node.items:
        if isinstance(item.context_expr, ast.Call) and _is_mock_setup_call(item.context_expr):
            if isinstance(item.optional_vars, ast.Name):
                mock_vars.add(item.optional_vars.id)


def _mock_param_names(fn: ast.FunctionDef | ast.AsyncFunctionDef) -> set[str]:
    return {a.arg for a in fn.args.args if any(k in a.arg.lower() for k in ("mock", "fake", "stub"))}


def _mock_setup_summary(fn: ast.FunctionDef | ast.AsyncFunctionDef) -> tuple[int, set[str]]:
    count = sum(1 for name in decorator_names(fn) if "patch" in name.lower())
    mock_vars = _mock_param_names(fn)
    for node in ast.walk(fn):
        if isinstance(node, ast.Call) and _is_mock_setup_call(node):
            count += 1
        elif isinstance(node, ast.Assign):
            count += _record_mock_assign(node, mock_vars)
        elif isinstance(node, (ast.With, ast.AsyncWith)):
            _record_mock_with(node, mock_vars)
    return count, mock_vars


def _has_real_prod_call(info: FunctionInfo, mock_vars: set[str], all_prod: set[str]) -> bool:
    for node in ast.walk(info.node):
        if not isinstance(node, ast.Call):
            continue
        if isinstance(node.func, ast.Name) and node.func.id in all_prod:
            return True
        if isinstance(node.func, ast.Attribute):
            if _root_name(node.func.value) not in mock_vars and node.func.attr in all_prod:
                return True
    return False


def _collect_tautological_mock_matrices(corpus: Corpus, selected_rels: set[str]) -> list[dict[str, object]]:
    prod_funcs, prod_classes = _unit_prod_names(corpus)
    all_prod = prod_funcs | prod_classes
    out: list[dict[str, object]] = []
    for info in _selected_test_funcs(corpus, selected_rels):
        mock_count, mock_vars = _mock_setup_summary(info.node)
        if mock_count < 3 or _has_real_prod_call(info, mock_vars, all_prod):
            continue
        out.append({
            "file": info.rel_unit,
            "line": info.node.lineno,
            "rule": "tautological-mock-matrix",
            "message": f"test {info.qualified} ({info.rel_unit}) configures {mock_count} mock expectations without calling real in-unit production logic; double-check whether this test only echoes mock setup",
            "source": "pycheck:tautological-mock-matrix",
            "severity": "advisory",
            "symbol": f"{info.rel_unit}:{info.qualified}",
            "value": 1,
        })
    return out


def _has_e2e_marker(expr: ast.AST) -> bool:
    return any(
        isinstance(n, ast.Attribute) and n.attr == "e2e" and "mark" in _dotted(n.value)
        for n in ast.walk(expr)
    )


def _is_e2e_file(path: Path, tree: ast.Module) -> bool:
    if "e2e" in path.parts or "e2e" in path.name.lower():
        return True
    for stmt in tree.body:
        if isinstance(stmt, ast.Assign) and any(isinstance(t, ast.Name) and t.id == "pytestmark" for t in stmt.targets):
            if _has_e2e_marker(stmt.value):
                return True
    return False


def _kv_is_error_flag(k: ast.expr | None, v: ast.expr) -> bool:
    if not isinstance(k, ast.Constant) or not isinstance(k.value, str) or not isinstance(v, ast.Constant):
        return False
    kl = k.value.lower()
    if kl in _ERR_BOOL_KEYS:
        return v.value is True
    return kl in _ERR_STR_KEYS and isinstance(v.value, str) and bool(v.value.strip())


def _node_signals_error(node: ast.AST) -> bool:
    if isinstance(node, ast.Constant):
        return type(node.value) is int and node.value in _ERROR_STATUS_INTS
    if isinstance(node, ast.Name):
        return node.id in _ERROR_STATUS_NAMES or node.id.endswith(("Error", "Exception"))
    if isinstance(node, ast.Attribute):
        return node.attr in _ERROR_STATUS_NAMES or node.attr.endswith(("Error", "Exception"))
    return isinstance(node, ast.Call) and _dotted(node.func).endswith("raises")


def _row_is_error_case(row: ast.expr) -> bool:
    if isinstance(row, ast.Dict) and any(_kv_is_error_flag(k, v) for k, v in zip(row.keys, row.values)):
        return True
    return any(_node_signals_error(node) for node in ast.walk(row))


def _fn_has_unguarded_raises(fn: ast.FunctionDef | ast.AsyncFunctionDef) -> bool:
    for stmt in fn.body:
        if isinstance(stmt, (ast.With, ast.AsyncWith)):
            if any(isinstance(item.context_expr, ast.Call) and _dotted(item.context_expr.func).endswith("raises") for item in stmt.items):
                return True
    return False


def _max_table_errors(info: FunctionInfo, decs: list[ast.expr]) -> int:
    unguarded = _fn_has_unguarded_raises(info.node)
    best = 0
    for _, rows in _parametrize_tables(decs) + _loop_tables(info.node):
        err_count = sum(1 for r in rows if _row_is_error_case(r))
        if err_count == 0 and unguarded:
            err_count = len(rows)
        best = max(best, err_count)
    return best


def _e2e_error_finding(info: FunctionInfo, e2e_files: set[Path], class_decs: dict[Path, dict[str, list[ast.expr]]]) -> dict[str, object] | None:
    decs = _fn_and_class_decorators(info, class_decs)
    if info.path not in e2e_files and not any(_has_e2e_marker(d) for d in decs):
        return None
    best_err = _max_table_errors(info, decs)
    if best_err < 4:
        return None
    return {
        "file": info.rel_unit,
        "line": info.node.lineno,
        "rule": "e2e-error-matrix",
        "message": f"E2E test {info.qualified} ({info.rel_unit}) sweeps {best_err} error/4xx cases (max 3 representative E2E failure modes); double-check whether exhaustive validation matrices belong in unit or integration tests",
        "source": "pycheck:e2e-error-matrix",
        "severity": "advisory",
        "symbol": f"{info.rel_unit}:{info.qualified}",
        "value": 1,
    }


def _collect_e2e_error_matrices(corpus: Corpus, selected_rels: set[str]) -> list[dict[str, object]]:
    e2e_files = {p for p, t in corpus.trees.items() if is_test_file(p) and _is_e2e_file(p, t)}
    class_decs = {p: _enclosing_class_decorators(t) for p, t in corpus.trees.items() if is_test_file(p)}
    out: list[dict[str, object]] = []
    for info in _selected_test_funcs(corpus, selected_rels):
        if hit := _e2e_error_finding(info, e2e_files, class_decs):
            out.append(hit)
    return out


def _record_regex_arg_ids(call: ast.Call, skip: set[int]) -> None:
    if _dotted(call.func) not in _RE_DOTTED_FUNCS:
        return
    if call.args:
        skip.add(id(call.args[0]))
    for kw in call.keywords:
        if kw.arg == "pattern":
            skip.add(id(kw.value))


def _docstring_and_regex_ids(tree: ast.AST) -> set[int]:
    skip: set[int] = set()
    for node in ast.walk(tree):
        if isinstance(node, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)) and node.body:
            first = node.body[0]
            if isinstance(first, ast.Expr) and isinstance(first.value, ast.Constant) and isinstance(first.value.value, str):
                skip.add(id(first.value))
        elif isinstance(node, ast.Call):
            _record_regex_arg_ids(node, skip)
    return skip


def _stmt_owner(stmt: ast.stmt, rel: str) -> str:
    if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
        return stmt.name
    if isinstance(stmt, ast.Assign) and stmt.targets and isinstance(stmt.targets[0], ast.Name):
        return stmt.targets[0].id
    if isinstance(stmt, ast.AnnAssign) and isinstance(stmt.target, ast.Name):
        return stmt.target.id
    return rel


def _is_hardcoded_path(text: str) -> bool:
    if not text or "://" in text:
        return False
    if any(m.group(2) != "linuxbrew" for m in _UNIX_HOME_RE.finditer(text)):
        return True
    if _WIN_HOME_RE.search(text) or _PRIVATE_TMP_RE.search(text):
        return True
    return any(m.group(2) != "..." for m in _TILDE_PATH_RE.finditer(text))


class _PathScanner:
    def __init__(self, rel: str, skip_ids: set[int]) -> None:
        self.rel = rel
        self.skip_ids = skip_ids
        self.out: list[dict[str, object]] = []

    def _record(self, line: int, text: str, owner: str) -> None:
        if not _is_hardcoded_path(text):
            return
        self.out.append({
            "file": self.rel,
            "line": line,
            "rule": "no-hardcoded-path",
            "message": f"hardcoded user/home path {json.dumps(text)} in {owner}; use $HOME / os.UserHomeDir / Path.home() / os.homedir(), config/env variables, temp dirs, or relative paths",
            "source": "pycheck:no-hardcoded-path",
            "severity": "error",
            "symbol": owner,
            "value": 1,
        })

    def _walk_joined(self, node: ast.JoinedStr, owner: str) -> None:
        parts = [v.value if isinstance(v, ast.Constant) and isinstance(v.value, str) else "{}" for v in node.values]
        self._record(node.lineno, "".join(parts), owner)
        for v in node.values:
            if isinstance(v, ast.FormattedValue):
                self.walk(v.value, owner)

    def walk(self, node: ast.AST, owner: str) -> None:
        if id(node) in self.skip_ids:
            return
        if isinstance(node, ast.JoinedStr):
            self._walk_joined(node, owner)
            return
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            self._record(node.lineno, node.value, owner)
            return
        next_owner = node.name if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) else owner
        for child in ast.iter_child_nodes(node):
            self.walk(child, next_owner)


def _collect_hardcoded_paths(corpus: Corpus, selected_set: set[Path]) -> list[dict[str, object]]:
    out: list[dict[str, object]] = []
    for path in corpus.unit_files:
        if path not in selected_set or path not in corpus.trees:
            continue
        head = corpus.sources.get(path, "")[:200]
        if "Code generated" in head and "DO NOT EDIT" in head:
            continue
        rel = corpus.rel_to_unit(path)
        tree = corpus.trees[path]
        scanner = _PathScanner(rel, _docstring_and_regex_ids(tree))
        for stmt in tree.body:
            scanner.walk(stmt, _stmt_owner(stmt, rel))
        out.extend(scanner.out)
    return out




def _non_docstring_stmts(body: list[ast.stmt]) -> list[ast.stmt]:
    if body and isinstance(body[0], ast.Expr) and isinstance(body[0].value, ast.Constant) and isinstance(body[0].value.value, str):
        return body[1:]
    return body


def _first_param_name(fn: ast.FunctionDef | ast.AsyncFunctionDef) -> str:
    params = fn.args.posonlyargs or fn.args.args
    return params[0].arg if params else ""


def _body_mentions_name(body: list[ast.stmt], target: str) -> bool:
    for stmt in body:
        for node in ast.walk(stmt):
            if isinstance(node, ast.Name) and node.id == target:
                return True
    return False


def _collect_unused_receivers(corpus: Corpus, selected_set: set[Path]) -> list[dict[str, object]]:
    out: list[dict[str, object]] = []
    for path in corpus.unit_files:
        if path not in selected_set or is_test_file(path) or path not in corpus.trees:
            continue
        rel = corpus.rel_to_unit(path)
        for node in ast.walk(corpus.trees[path]):
            if isinstance(node, ast.ClassDef) and not node.bases:
                out.extend(_eval_class_unused_receivers(rel, node))
    return out


def _eval_class_unused_receivers(rel: str, cls: ast.ClassDef) -> list[dict[str, object]]:
    out: list[dict[str, object]] = []
    for item in cls.body:
        if not isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        if item.decorator_list or not _py_is_private_name(item.name):
            continue
        recv = _first_param_name(item)
        if recv != "self" or len(_non_docstring_stmts(item.body)) < 2:
            continue
        if _body_mentions_name(item.body, recv):
            continue
        sym = f"{cls.name}.{item.name}"
        out.append({
            "file": rel,
            "line": item.lineno,
            "rule": "unused-receiver",
            "message": f"method {sym} never uses receiver {recv}; make it a plain function",
            "source": "pycheck:unused-receiver",
            "severity": "error",
            "symbol": sym,
            "value": 1,
        })
    return out


def _direct_body_nodes(fn: ast.FunctionDef | ast.AsyncFunctionDef) -> list[ast.AST]:
    out: list[ast.AST] = []
    stack: list[ast.AST] = list(fn.body)
    while stack:
        cur = stack.pop()
        if isinstance(cur, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            continue
        out.append(cur)
        stack.extend(ast.iter_child_nodes(cur))
    return out


def _is_error_ctor_call(expr: ast.expr | None) -> bool:
    if not isinstance(expr, ast.Call):
        return False
    name = dotted_name(expr.func)
    if not name:
        return False
    leaf = name.rsplit(".", 1)[-1]
    return leaf in {"Exception", "ValueError", "RuntimeError"} or leaf.endswith("Error") or leaf.endswith("Exception")


def _is_none_const(expr: ast.expr | None) -> bool:
    return expr is None or (isinstance(expr, ast.Constant) and expr.value is None)


def _is_error_or_none_helper(fn: ast.FunctionDef | ast.AsyncFunctionDef) -> bool:
    returns = [n for n in _direct_body_nodes(fn) if isinstance(n, ast.Return)]
    if not returns:
        return False
    saw_err = False
    for ret in returns:
        if _is_error_ctor_call(ret.value):
            saw_err = True
        elif not _is_none_const(ret.value):
            return False
    return saw_err


def _compare_none_call_name(node: ast.Compare) -> str:
    if len(node.ops) != 1 or len(node.comparators) != 1:
        return ""
    if not isinstance(node.ops[0], (ast.Is, ast.IsNot)):
        return ""
    other: ast.expr | None = None
    if _is_none_const(node.left):
        other = node.comparators[0]
    elif _is_none_const(node.comparators[0]):
        other = node.left
    if isinstance(other, ast.Call) and isinstance(other.func, ast.Name):
        return other.func.id
    return ""


def _collect_error_as_predicate(corpus: Corpus, selected_set: set[Path]) -> list[dict[str, object]]:
    out: list[dict[str, object]] = []
    for path in corpus.unit_files:
        if path not in selected_set or is_test_file(path) or path not in corpus.trees:
            continue
        tree = corpus.trees[path]
        helpers = {
            stmt.name
            for stmt in tree.body
            if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef))
            and _py_is_private_name(stmt.name)
            and _is_error_or_none_helper(stmt)
        }
        if not helpers:
            continue
        out.extend(_scan_py_error_predicates(corpus.rel_to_unit(path), tree, helpers))
    return out


def _scan_py_error_predicates(rel: str, tree: ast.Module, helpers: set[str]) -> list[dict[str, object]]:
    out: list[dict[str, object]] = []
    for node in ast.walk(tree):
        if not isinstance(node, ast.Compare):
            continue
        name = _compare_none_call_name(node)
        if name not in helpers:
            continue
        out.append({
            "file": rel,
            "line": node.lineno,
            "rule": "error-as-predicate",
            "message": f"call to error-returning helper {name} used as boolean predicate (is/is not None), discarding constructed error; return/propagate the error or use a bool predicate",
            "source": "pycheck:error-as-predicate",
            "severity": "error",
            "symbol": name,
            "value": 1,
        })
    return out


def _returns_non_none_slot0(fn: ast.FunctionDef | ast.AsyncFunctionDef) -> bool:
    nodes = _direct_body_nodes(fn)
    if any(isinstance(n, (ast.Yield, ast.YieldFrom)) for n in nodes):
        return False
    for node in nodes:
        if not isinstance(node, ast.Return) or _is_none_const(node.value):
            continue
        if isinstance(node.value, ast.Tuple):
            if node.value.elts and not _is_none_const(node.value.elts[0]):
                return True
            continue
        return True
    return False


def _is_discard_target(target: ast.expr) -> bool:
    if isinstance(target, ast.Name) and target.id == "_":
        return True
    if isinstance(target, (ast.Tuple, ast.List)) and target.elts:
        first = target.elts[0]
        return isinstance(first, ast.Name) and first.id == "_"
    return False


def _discarded_call_id(node: ast.AST) -> int | None:
    if isinstance(node, ast.Expr) and isinstance(node.value, ast.Call):
        return id(node.value)
    if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.value, ast.Call):
        return id(node.value) if _is_discard_target(node.targets[0]) else None
    if isinstance(node, ast.AnnAssign) and isinstance(node.value, ast.Call) and _is_discard_target(node.target):
        return id(node.value)
    return None


def _collect_discarded_call_ids(tree: ast.Module) -> set[int]:
    out: set[int] = set()
    for node in ast.walk(tree):
        cid = _discarded_call_id(node)
        if cid is not None:
            out.add(cid)
    return out


def _record_prod_fn_candidates(
    rel: str,
    tree: ast.Module,
    counts: dict[str, int],
    raw: list[tuple[str, int, str]],
) -> None:
    for stmt in tree.body:
        if not isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        counts[stmt.name] = counts.get(stmt.name, 0) + 1
        if not stmt.decorator_list and _py_is_private_name(stmt.name) and _returns_non_none_slot0(stmt):
            raw.append((rel, stmt.lineno, stmt.name))


def _index_py_ignored_candidates(corpus: Corpus) -> dict[str, list[object]]:
    counts: dict[str, int] = {}
    raw: list[tuple[str, int, str]] = []
    for path in corpus.unit_files:
        if is_test_file(path) or path not in corpus.trees:
            continue
        _record_prod_fn_candidates(corpus.rel_to_unit(path), corpus.trees[path], counts, raw)
    return {name: [rel, line, False, 0, 0] for rel, line, name in raw if counts.get(name, 0) == 1}


def _record_py_ignored_node(
    node: ast.AST,
    cands: dict[str, list[object]],
    discarded: set[int],
    call_func_ids: set[int],
) -> None:
    if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id in cands:
        st = cands[node.func.id]
        st[3] = int(str(st[3])) + 1
        if id(node) in discarded:
            st[4] = int(str(st[4])) + 1
        return
    if isinstance(node, ast.Name) and node.id in cands and id(node) not in call_func_ids:
        cands[node.id][2] = True
        return
    if isinstance(node, ast.Attribute) and node.attr in cands:
        cands[node.attr][2] = True


def _scan_py_ignored_tree(tree: ast.Module, cands: dict[str, list[object]]) -> None:
    discarded = _collect_discarded_call_ids(tree)
    call_func_ids = {id(n.func) for n in ast.walk(tree) if isinstance(n, ast.Call) and isinstance(n.func, ast.Name)}
    for node in ast.walk(tree):
        _record_py_ignored_node(node, cands, discarded, call_func_ids)


def _collect_ignored_returns(corpus: Corpus, selected_rels: set[str]) -> list[dict[str, object]]:
    cands = _index_py_ignored_candidates(corpus)
    if not cands:
        return []
    for path in corpus.unit_files:
        tree = corpus.trees.get(path)
        if tree is not None:
            _scan_py_ignored_tree(tree, cands)
    out: list[dict[str, object]] = []
    for name, st in cands.items():
        rel = str(st[0])
        total = int(str(st[3]))
        disc = int(str(st[4]))
        if rel not in selected_rels or bool(st[2]) or total < 1 or disc != total:
            continue
        out.append({
            "file": rel,
            "line": int(str(st[1])),
            "rule": "ignored-return",
            "message": f"return value of {name} is discarded at all {total} call site(s); remove the unused return value",
            "source": "pycheck:ignored-return",
            "severity": "error",
            "symbol": name,
            "value": total,
        })
    return out


def _is_non_unit_test_file(path: Path, tree: ast.Module | None) -> bool:
    if "integration" in path.parts or "integration" in path.name.lower():
        return True
    return tree is not None and _is_e2e_file(path, tree)


def _canonical_prod_targets(corpus: Corpus, callees: set[str]) -> set[str]:
    targets: set[str] = set()
    bare_resolved: set[str] = set()
    for item in callees:
        kind, _, val = item.partition(":")
        if kind == "fn":
            fn = corpus.functions[int(val)]
            targets.add(fn.qualified)
            bare_resolved.add(fn.bare)
    for item in callees:
        kind, _, val = item.partition(":")
        if kind == "cls" or (kind == "meth" and val not in bare_resolved):
            targets.add(val)
    return targets


def _group_unmerged_target_tests(corpus: Corpus, selected_rels: set[str]) -> dict[tuple[str, str], list[FunctionInfo]]:
    prod_funcs, prod_classes = _unit_prod_names(corpus)
    groups: dict[tuple[str, str], list[FunctionInfo]] = {}
    for info in corpus.functions:
        if info.rel_unit not in selected_rels or not is_test_file(info.path) or not info.bare.startswith("test_"):
            continue
        if _py_is_matrix_test(info.node) or _is_non_unit_test_file(info.path, corpus.trees.get(info.path)):
            continue
        targets = _canonical_prod_targets(corpus, _test_prod_callees(corpus, info, prod_funcs, prod_classes))
        if len(targets) == 1:
            groups.setdefault((info.rel_unit, next(iter(targets))), []).append(info)
    return groups


def _collect_unmerged_target_tests(corpus: Corpus, selected_rels: set[str]) -> list[dict[str, object]]:
    out: list[dict[str, object]] = []
    for (rel, target), group in sorted(_group_unmerged_target_tests(corpus, selected_rels).items()):
        if len(group) < 3:
            continue
        group.sort(key=lambda fn: (fn.node.lineno, fn.qualified))
        first = group[0]
        names = ", ".join(fn.qualified for fn in group[:4])
        base = Path(rel).name
        out.append({
            "file": rel,
            "line": first.node.lineno,
            "rule": "unmerged-target-tests",
            "message": f"{len(group)} standalone unit tests in {base} ({names}) exercise {target} without a table; double-check whether they belong in one table-driven test",
            "source": "pycheck:unmerged-target-tests",
            "severity": "advisory",
            "symbol": f"{rel}:{target}",
            "value": len(group),
        })
    return out


def collect_iter2_rule_findings(corpus: Corpus, selected_set: set[Path], selected_rels: set[str]) -> list[dict[str, object]]:
    """Collect iter2/iter3 test-quality, hardcoded-path, and slop-precision findings."""
    return (
        _collect_duplicate_standalone_tests(corpus, selected_rels)
        + _collect_unmerged_target_tests(corpus, selected_rels)
        + _collect_intra_table_duplicates(corpus, selected_rels)
        + _collect_weak_test_assertions(corpus, selected_rels)
        + _collect_tautological_mock_matrices(corpus, selected_rels)
        + _collect_e2e_error_matrices(corpus, selected_rels)
        + _collect_hardcoded_paths(corpus, selected_set)
        + _collect_unused_receivers(corpus, selected_set)
        + _collect_error_as_predicate(corpus, selected_set)
        + _collect_ignored_returns(corpus, selected_rels)
    )
