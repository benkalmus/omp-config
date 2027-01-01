"""Hardcoded endpoint, path, credential, port, and test-sleep rules for pycheck."""

from __future__ import annotations

import ast
import ipaddress
import json
import re
from collections.abc import Callable
from pathlib import Path
from typing import Any
from urllib.parse import urlparse


def _dotted_name(expr: ast.expr) -> str:
    parts: list[str] = []
    cur: ast.expr = expr
    while isinstance(cur, ast.Attribute):
        parts.append(cur.attr)
        cur = cur.value
    if isinstance(cur, ast.Name):
        parts.append(cur.id)
        return ".".join(reversed(parts))
    return ""

_UNIX_HOME_RE = re.compile(r"""(?:^|[\s=:"'`])(/(?:Users|home)/([A-Za-z0-9._-]+)/[^\s"'`<>|*?${}]+)""")
_WIN_HOME_RE = re.compile(r"""(?i:(?:^|[\s=:"'`])([A-Za-z]:[/\\]{1,2}Users[/\\]{1,2}[A-Za-z0-9._-]+[/\\]{1,2}[^\s"'`<>|*?${}]+))""")
_PRIVATE_TMP_RE = re.compile(r"""(?:^|[\s=:"'`])(/private/(?:var/folders|tmp)/[^\s"'`<>|*?${}]+)""")
_TILDE_PATH_RE = re.compile(r"""(?:^|[\s=:"'`])(~/([A-Za-z0-9._][^\s"'`<>|*?${}]*))""")
_SYSTEM_PATH_RE = re.compile(r"""(?:^|[\s=:"'`])(/(?:var|opt|srv|mnt|Volumes|etc)/[^\s"'`<>|*?${}]+)""")

_URI_CRED_RE = re.compile(r"""([a-z][a-z0-9+.-]*)://([^/\s:@"'`$]+):([^/\s@"'`$]+)@([^/\s"'`]+)""")
_AWS_ARN_RE = re.compile(r"""arn:aws[a-z-]*:[a-z0-9-]+:[a-z0-9-]*:(\d{12}):""")

_IPV4_RE = re.compile(r"""(?:^|[^0-9A-Za-z._-])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:$|[^0-9A-Za-z._-])""")
_BRACKET_IPV6_RE = re.compile(r"""\[([0-9a-fA-F:]+)\]""")
_HOST_PORT_RE = re.compile(
    r"""(?i:(?:^|[\s=:"'`])([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+):(\d{1,5})(?:$|[\s/"'`,;)]))"""
)
_BARE_HOST_RE = re.compile(r"""(?i:^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$)""")
_ENDPOINT_URL_RE = re.compile(r"""(?i:\b(?:https?|wss?|postgres(?:ql)?|mysql|rediss?|mongodb|amqp)://[^\s"'`<>]+)""")
_HARDCODED_PORT_RE = re.compile(r"""^(?:0\.0\.0\.0|localhost)?:(\d{2,5})$""")

_EXEMPT_SYSTEM_EXACT = frozenset({
    "/etc/os-release",
    "/etc/hosts",
    "/etc/ssl",
    "/etc/resolv.conf",
    "/etc/passwd",
    "/var/run/docker.sock",
})
_RFC5737_PREFIXES = frozenset({(192, 0, 2), (198, 51, 100), (203, 0, 113)})
_RFC2606_EXACT = frozenset({"example.com", "example.org", "example.net"})
_INTERNAL_SUFFIXES = (
    ".svc.cluster.local",
    ".cluster.local",
    ".home.arpa",
    ".ngrok-free.app",
    ".ngrok.io",
    ".ngrok.app",
    ".trycloudflare.com",
    ".loca.lt",
    ".ts.net",
    ".internal",
    ".local",
    ".lan",
    ".corp",
)
_DOC_DOMAINS = (
    "w3.org",
    "json-schema.org",
    "schema.org",
    "github.com",
    "golang.org",
    "go.dev",
    "python.org",
    "npmjs.com",
    "mozilla.org",
    "ietf.org",
    "apache.org",
    "spdx.org",
)
_DEFAULT_CALL_SUFFIXES = frozenset({
    "add_argument",
    "getenv",
    "environ.get",
    "option",
    "Option",
    "setdefault",
})
_PLACEHOLDER_TOKENS = ("<", ">", "{", "}", "$", "%s", "%v", "%q", "%d")
_RE_DOTTED_FUNCS = frozenset({
    "re.compile", "re.match", "re.search", "re.fullmatch",
    "re.sub", "re.subn", "re.findall", "re.finditer", "re.split",
})


def _is_default_name(name: str) -> bool:
    return name.startswith(("Default", "DEFAULT_")) or name in {"default", "DEFAULT"}


def _format_path_msg(path: str) -> str:
    return (
        f"hardcoded path {json.dumps(path)}; inject paths via environment variables, config, "
        "or CLI/function arguments instead of hardcoding user or system paths (/Users, /home, ~/, /var, /opt, /srv, /etc)"
    )


def _has_placeholder(text: str) -> bool:
    return any(tok in text for tok in _PLACEHOLDER_TOKENS)


def _is_rfc2606_host(host: str) -> bool:
    h = host.lower().rstrip(".")
    if h in _RFC2606_EXACT or h.endswith((".invalid", ".test")):
        return True
    return any(h.endswith(f".{d}") for d in _RFC2606_EXACT)


def _is_doc_domain(host: str) -> bool:
    h = host.lower().rstrip(".")
    return any(h == d or h.endswith(f".{d}") for d in _DOC_DOMAINS)


def _is_internal_host(host: str) -> bool:
    h = host.lower().rstrip(".")
    if not h or h in {"localhost", "env.local", "rc.local"} or _is_rfc2606_host(h):
        return False
    return any(h.endswith(suf) and len(h) > len(suf) for suf in _INTERNAL_SUFFIXES)


def _find_user_home_path(text: str) -> str | None:
    if not text or "://" in text:
        return None
    for m in _UNIX_HOME_RE.finditer(text):
        if m.group(2) != "linuxbrew":
            return m.group(1)
    for regex in (_WIN_HOME_RE, _PRIVATE_TMP_RE):
        m = regex.search(text)
        if m is not None:
            return m.group(1)
    for m in _TILDE_PATH_RE.finditer(text):
        if m.group(2) != "...":
            return m.group(1)
    return None


def _is_exempt_system_path(path: str) -> bool:
    clean = path.rstrip("/")
    if clean in _EXEMPT_SYSTEM_EXACT or clean.startswith("/etc/ssl/"):
        return True
    return clean.startswith(("/dev/", "/proc/", "/sys/"))


def _find_system_path(text: str) -> str | None:
    if not text or "://" in text or text.lstrip().startswith("#!"):
        return None
    for m in _SYSTEM_PATH_RE.finditer(text):
        if not _is_exempt_system_path(m.group(1)):
            return m.group(1)
    return None


def _check_credential(text: str) -> str | None:
    if not text:
        return None
    m = _URI_CRED_RE.search(text)
    if m is not None:
        user, pwd, host_port = m.group(2), m.group(3), m.group(4)
        host = host_port.split(":")[0].lower()
        if not _has_placeholder(user) and not _has_placeholder(pwd) and not _is_rfc2606_host(host):
            return "hardcoded credential in URI; inject credentials via environment variables or a secret manager instead of embedding user:password@ in URLs"
    for arn in _AWS_ARN_RE.finditer(text):
        acct = arn.group(1)
        if acct not in {"000000000000", "123456789012"}:
            return f"hardcoded AWS account ID {json.dumps(acct)} in ARN; inject account IDs or ARNs via environment variables or config"
    return None


def _check_hardcoded_port(text: str) -> str | None:
    trimmed = text.strip()
    m = _HARDCODED_PORT_RE.match(trimmed)
    if m is None:
        return None
    port = int(m.group(1))
    if not 1 <= port <= 65535:
        return None
    return f"hardcoded listen/bind port {json.dumps(trimmed)}; inject port or listen address via environment variables, config, or CLI flags instead of hardcoding it in function logic"


def _parse_ipv4(m: re.Match[str]) -> tuple[int, int, int, int] | None:
    octets = (int(m.group(1)), int(m.group(2)), int(m.group(3)), int(m.group(4)))
    if any(o < 0 or o > 255 for o in octets):
        return None
    return octets


def _is_exempt_ipv4(octets: tuple[int, int, int, int]) -> bool:
    if octets[0] == 127 or octets in {(0, 0, 0, 0), (255, 255, 255, 255)}:
        return True
    return octets[:3] in _RFC5737_PREFIXES


def _is_private_ipv4(octets: tuple[int, int, int, int]) -> bool:
    a, b = octets[0], octets[1]
    return a == 10 or (a == 192 and b == 168) or (a == 169 and b == 254) or (a == 172 and 16 <= b <= 31) or (a == 100 and 64 <= b <= 127)


def _is_public_ip_context(text: str, ip: str, start: int, end: int) -> bool:
    if text.strip() == ip:
        return True
    if start >= 3 and "://" in text[:start]:
        return True
    return end + 1 < len(text) and text[end] == ":" and text[end + 1].isdigit()


def _is_exempt_ipv6(addr: str) -> bool:
    return addr in {"::1", "::"} or addr.startswith("2001:db8:")


def _is_cidr_suffix(text: str, end: int) -> bool:
    if end >= len(text) or text[end] != "/":
        return False
    m = re.match(r"/(\d{1,2})(?:$|[^0-9])", text[end:])
    return m is not None and 0 <= int(m.group(1)) <= 32


def _parse_valid_ipv6(raw: str) -> str | None:
    try:
        addr = ipaddress.ip_address(raw)
    except ValueError:
        return None
    return str(addr).lower() if addr.version == 6 else None


def _find_blocking_ipv4(text: str) -> str | None:
    for m in _IPV4_RE.finditer(text):
        octets = _parse_ipv4(m)
        if octets is None or _is_exempt_ipv4(octets) or _is_cidr_suffix(text, m.end(4)):
            continue
        start, end = m.start(1), m.end(4)
        ip = text[start:end]
        if _is_private_ipv4(octets) or (octets[0] > 0 and _is_public_ip_context(text, ip, start, end)):
            return ip
    return None


def _find_blocking_ip(text: str) -> str | None:
    ip = _find_blocking_ipv4(text)
    if ip is not None:
        return ip
    for m in _BRACKET_IPV6_RE.finditer(text.strip()):
        parsed = _parse_valid_ipv6(m.group(1))
        if parsed is not None and not _is_exempt_ipv6(parsed):
            return m.group(0)
    return None


def _find_blocking_host(text: str) -> str | None:
    for m in _ENDPOINT_URL_RE.finditer(text):
        host = urlparse(m.group(0)).hostname or ""
        if _is_internal_host(host):
            return host
    for m in _HOST_PORT_RE.finditer(text):
        if _is_internal_host(m.group(1)):
            return m.group(1)
    return None


def _is_exempt_advisory_host(host: str) -> bool:
    h = host.lower().strip("[]")
    if not h or h == "localhost" or _is_exempt_ipv6(h) or _is_rfc2606_host(h) or _is_doc_domain(h):
        return True
    m = _IPV4_RE.match(h)
    if m is None:
        return False
    octets = _parse_ipv4(m)
    return octets is not None and _is_exempt_ipv4(octets)


def _check_blocking_endpoint(text: str) -> str | None:
    ip = _find_blocking_ip(text)
    if ip is not None:
        return f"hardcoded IP endpoint {json.dumps(ip)}; inject host/endpoint addresses via environment variables, config, or CLI flags"
    host = _find_blocking_host(text)
    if host is not None:
        return f"hardcoded internal/ephemeral host {json.dumps(host)}; inject service endpoints via environment variables, config, or service discovery"
    return None


def _check_advisory_endpoint(text: str) -> str | None:
    trimmed = text.strip()
    if any(ch.isspace() for ch in trimmed) or _has_placeholder(trimmed):
        return None
    if _BARE_HOST_RE.match(trimmed) and _is_internal_host(trimmed):
        return f"possible hardcoded internal hostname {json.dumps(trimmed)}; inject service hostnames via environment variables, config, or service discovery"
    m = _ENDPOINT_URL_RE.search(trimmed)
    if m is None:
        return None
    host = urlparse(m.group(0)).hostname or ""
    if _is_exempt_advisory_host(host):
        return None
    return f"hardcoded endpoint URL {json.dumps(m.group(0))} in function logic; inject base URLs via environment variables, config, or top-level Default* constants"


def _is_default_lookup_call(node: ast.Call) -> bool:
    name = _dotted_name(node.func)
    if not name:
        return False
    if any(name == s or name.endswith(f".{s}") for s in _DEFAULT_CALL_SUFFIXES):
        return True
    low = name.lower()
    return "default" in low or "getenv" in low


def _record_regex_arg_ids(call: ast.Call, skip: set[int]) -> None:
    if _dotted_name(call.func) not in _RE_DOTTED_FUNCS:
        return
    if call.args:
        skip.add(id(call.args[0]))
    for kw in call.keywords:
        if kw.arg == "pattern":
            skip.add(id(kw.value))


def _docstring_and_regex_ids(tree: ast.Module) -> set[int]:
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


class _EndpointScanner:
    def __init__(self, rel: str, skip_ids: set[int], is_test: bool) -> None:
        self.rel = rel
        self.skip_ids = skip_ids
        self.is_test = is_test
        self.in_func = False
        self.in_default = False
        self.out: list[dict[str, object]] = []

    def _add(self, line: int, rule: str, severity: str, msg: str, owner: str) -> None:
        self.out.append({
            "file": self.rel,
            "line": line,
            "rule": rule,
            "message": msg,
            "source": f"pycheck:{rule}",
            "severity": severity,
            "symbol": owner,
            "value": 1,
        })

    def _inspect_prod_str(self, line: int, text: str, owner: str) -> None:
        if not self.in_default:
            sys_path = _find_system_path(text)
            if sys_path is not None:
                self._add(line, "no-hardcoded-path", "error", _format_path_msg(sys_path), owner)
                return
        cred = _check_credential(text)
        if cred is not None:
            self._add(line, "no-hardcoded-credential", "error", cred, owner)
            return
        block_ep = _check_blocking_endpoint(text)
        if block_ep is not None:
            self._add(line, "no-hardcoded-endpoint", "error", block_ep, owner)
            return
        if not self.in_func or self.in_default:
            return
        adv_ep = _check_advisory_endpoint(text)
        if adv_ep is not None:
            self._add(line, "no-hardcoded-endpoint", "advisory", adv_ep, owner)
            return
        port = _check_hardcoded_port(text)
        if port is not None:
            self._add(line, "no-hardcoded-port", "advisory", port, owner)

    def _record_str(self, line: int, text: str, owner: str) -> None:
        if not text:
            return
        home = _find_user_home_path(text)
        if home is not None:
            self._add(line, "no-hardcoded-path", "error", _format_path_msg(home), owner)
            return
        if not self.is_test:
            self._inspect_prod_str(line, text, owner)

    def _walk_call(self, node: ast.Call, owner: str) -> None:
        prev = self.in_default
        if _is_default_lookup_call(node):
            self.in_default = True
        self.walk(node.func, owner)
        for arg in node.args:
            self.walk(arg, owner)
        for kw in node.keywords:
            kw_prev = self.in_default
            if kw.arg == "default":
                self.in_default = True
            self.walk(kw.value, owner)
            self.in_default = kw_prev
        self.in_default = prev

    def _walk_joined(self, node: ast.JoinedStr, owner: str) -> None:
        parts = [v.value if isinstance(v, ast.Constant) and isinstance(v.value, str) else "{}" for v in node.values]
        self._record_str(node.lineno, "".join(parts), owner)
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
            self._record_str(node.lineno, node.value, owner)
            return
        if isinstance(node, ast.Call):
            self._walk_call(node, owner)
            return
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            prev_func = self.in_func
            self.in_func = True
            for child in ast.iter_child_nodes(node):
                self.walk(child, node.name)
            self.in_func = prev_func
            return
        next_owner = node.name if isinstance(node, ast.ClassDef) else owner
        for child in ast.iter_child_nodes(node):
            self.walk(child, next_owner)


def _is_zero_sleep_arg(node: ast.Call) -> bool:
    if len(node.args) != 1 or node.keywords:
        return False
    arg = node.args[0]
    return isinstance(arg, ast.Constant) and isinstance(arg.value, (int, float)) and not isinstance(arg.value, bool) and arg.value == 0


def _collect_py_test_sleeps(rel: str, tree: ast.Module) -> list[dict[str, object]]:
    out: list[dict[str, object]] = []
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        name = _dotted_name(node.func)
        if name not in {"time.sleep", "asyncio.sleep"} or _is_zero_sleep_arg(node):
            continue
        out.append({
            "file": rel,
            "line": node.lineno,
            "rule": "no-test-sleep",
            "message": "wall-clock sleep in test; synchronize concurrent or async phases with a channel, sync.WaitGroup, Event, promise barrier, wait, or fake clock instead of sleeping",
            "source": "pycheck:no-test-sleep",
            "severity": "advisory",
            "symbol": name,
            "value": 1,
        })
    return out


def collect_endpoint_and_path_findings(
    corpus: Any,
    selected_set: set[Path],
    is_test_fn: Callable[[Path], bool],
) -> list[dict[str, object]]:
    """Collect hardcoded path, endpoint, credential, port, and test-sleep findings."""
    out: list[dict[str, object]] = []
    for path in corpus.unit_files:
        if path not in selected_set or path not in corpus.trees:
            continue
        head = corpus.sources.get(path, "")[:200]
        if "Code generated" in head and "DO NOT EDIT" in head:
            continue
        rel = corpus.rel_to_unit(path)
        tree = corpus.trees[path]
        is_test = is_test_fn(path)
        scanner = _EndpointScanner(rel, _docstring_and_regex_ids(tree), is_test)
        for stmt in tree.body:
            owner = _stmt_owner(stmt, rel)
            scanner.in_default = _is_default_name(owner)
            scanner.walk(stmt, owner)
            scanner.in_default = False
        out.extend(scanner.out)
        if is_test:
            out.extend(_collect_py_test_sleeps(rel, tree))
    return out
