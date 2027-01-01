"use strict";
/** Hardcoded endpoint, path, credential, port, and test-sleep rules for tscheck. */
const { isIPv6 } = require("node:net");
const ts = require("typescript");

const UNIX_HOME_RE = /(?:^|[\s=:"'`])(\/(?:Users|home)\/([A-Za-z0-9._-]+)\/[^\s"'`<>|*?${}]+)/g;
const WIN_HOME_RE = /(?:^|[\s=:"'`])([A-Za-z]:[/\\]{1,2}Users[/\\]{1,2}[A-Za-z0-9._-]+[/\\]{1,2}[^\s"'`<>|*?${}]+)/i;
const PRIVATE_TMP_RE = /(?:^|[\s=:"'`])(\/private\/(?:var\/folders|tmp)\/[^\s"'`<>|*?${}]+)/;
const TILDE_HOME_RE = /(?:^|[\s=:"'`])(~\/([A-Za-z0-9._][^\s"'`<>|*?${}]*))/g;
const SYSTEM_PATH_RE = /(?:^|[\s=:"'`])(\/(?:var|opt|srv|mnt|Volumes|etc)\/[^\s"'`<>|*?${}]+)/g;

const URI_CRED_RE = /([a-z][a-z0-9+.-]*):\/\/([^/\s:@"'`$]+):([^/\s@"'`$]+)@([^/\s"'`]+)/;
const AWS_ARN_RE = /arn:aws[a-z-]*:[a-z0-9-]+:[a-z0-9-]*:(\d{12}):/g;

const IPV4_RE = /(?:^|[^0-9A-Za-z._-])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:$|[^0-9A-Za-z._-])/g;
const BRACKET_IPV6_RE = /\[([0-9a-fA-F:]+)\]/g;
const HOST_PORT_RE = /(?:^|[\s=:"'`])([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+):(\d{1,5})(?:$|[\s/"'`,;)])/gi;
const BARE_HOST_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;
const ENDPOINT_URL_RE = /\b(?:https?|wss?|postgres(?:ql)?|mysql|rediss?|mongodb|amqp):\/\/[^\s"'`<>]+/gi;
const HARDCODED_PORT_RE = /^(?:0\.0\.0\.0|localhost)?:(\d{2,5})$/;

const EXEMPT_SYSTEM_EXACT = new Set([
  "/etc/os-release",
  "/etc/hosts",
  "/etc/ssl",
  "/etc/resolv.conf",
  "/etc/passwd",
  "/var/run/docker.sock",
]);
const RFC5737_PREFIXES = new Set(["192.0.2", "198.51.100", "203.0.113"]);
const RFC2606_EXACT = new Set(["example.com", "example.org", "example.net"]);
const INTERNAL_SUFFIXES = [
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
];
const DOC_DOMAINS = [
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
];
const PLACEHOLDER_TOKENS = ["<", ">", "{", "}", "$", "%s", "%v", "%q", "%d"];

function isDefaultName(name) {
  return name.startsWith("Default") || name.startsWith("DEFAULT_") || name === "default" || name === "DEFAULT";
}

function formatPathMsg(path) {
  return `hardcoded path ${JSON.stringify(path)}; inject paths via environment variables, config, or CLI/function arguments instead of hardcoding user or system paths (/Users, /home, ~/, /var, /opt, /srv, /etc)`;
}

function hasPlaceholder(text) {
  return PLACEHOLDER_TOKENS.some((tok) => text.includes(tok));
}

function isRfc2606Host(host) {
  const h = host.toLowerCase().replace(/\.$/, "");
  if (RFC2606_EXACT.has(h) || h.endsWith(".invalid") || h.endsWith(".test")) return true;
  for (const d of RFC2606_EXACT) {
    if (h.endsWith(`.${d}`)) return true;
  }
  return false;
}

function isDocDomain(host) {
  const h = host.toLowerCase().replace(/\.$/, "");
  return DOC_DOMAINS.some((d) => h === d || h.endsWith(`.${d}`));
}

function isInternalHost(host) {
  const h = host.toLowerCase().replace(/\.$/, "");
  if (!h || h === "localhost" || h === "env.local" || h === "rc.local" || isRfc2606Host(h)) return false;
  return INTERNAL_SUFFIXES.some((suf) => h.endsWith(suf) && h.length > suf.length);
}

function findUserHomePath(text) {
  if (!text || text.includes("://")) return null;
  for (const m of text.matchAll(UNIX_HOME_RE)) {
    if (m[2] !== "linuxbrew") return m[1];
  }
  for (const re of [WIN_HOME_RE, PRIVATE_TMP_RE]) {
    const m = re.exec(text);
    if (m) return m[1];
  }
  for (const m of text.matchAll(TILDE_HOME_RE)) {
    if (m[2] !== "...") return m[1];
  }
  return null;
}

function isExemptSystemPath(p) {
  const clean = p.replace(/\/+$/, "");
  if (EXEMPT_SYSTEM_EXACT.has(clean) || clean.startsWith("/etc/ssl/")) return true;
  return clean.startsWith("/dev/") || clean.startsWith("/proc/") || clean.startsWith("/sys/");
}

function findSystemPath(text) {
  if (!text || text.includes("://") || text.trimStart().startsWith("#!")) return null;
  for (const m of text.matchAll(SYSTEM_PATH_RE)) {
    if (!isExemptSystemPath(m[1])) return m[1];
  }
  return null;
}

function checkCredential(text) {
  if (!text) return null;
  const m = URI_CRED_RE.exec(text);
  if (m) {
    const host = m[4].split(":")[0].toLowerCase();
    if (!hasPlaceholder(m[2]) && !hasPlaceholder(m[3]) && !isRfc2606Host(host)) {
      return "hardcoded credential in URI; inject credentials via environment variables or a secret manager instead of embedding user:password@ in URLs";
    }
  }
  for (const arn of text.matchAll(AWS_ARN_RE)) {
    if (arn[1] !== "000000000000" && arn[1] !== "123456789012") {
      return `hardcoded AWS account ID ${JSON.stringify(arn[1])} in ARN; inject account IDs or ARNs via environment variables or config`;
    }
  }
  return null;
}

function checkHardcodedPort(text) {
  const trimmed = text.trim();
  const m = HARDCODED_PORT_RE.exec(trimmed);
  if (!m) return null;
  const port = Number(m[1]);
  if (port < 1 || port > 65535) return null;
  return `hardcoded listen/bind port ${JSON.stringify(trimmed)}; inject port or listen address via environment variables, config, or CLI flags instead of hardcoding it in function logic`;
}

function parseIpv4(m) {
  const oct = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  return oct.some((v) => v < 0 || v > 255) ? null : oct;
}

function isExemptIpv4(oct) {
  if (oct[0] === 127) return true;
  if (oct[0] === 0 && oct[1] === 0 && oct[2] === 0 && oct[3] === 0) return true;
  if (oct[0] === 255 && oct[1] === 255 && oct[2] === 255 && oct[3] === 255) return true;
  return RFC5737_PREFIXES.has(`${oct[0]}.${oct[1]}.${oct[2]}`);
}

function isPrivateIpv4(oct) {
  const [a, b] = oct;
  if (a === 10) return true;
  if (a === 192) return b === 168;
  if (a === 169) return b === 254;
  if (a === 172) return b >= 16 && b <= 31;
  return a === 100 && b >= 64 && b <= 127;
}

function isPublicIpContext(text, ip, start, end) {
  if (text.trim() === ip) return true;
  if (start >= 3 && text.slice(0, start).includes("://")) return true;
  return end + 1 < text.length && text[end] === ":" && /\d/.test(text[end + 1]);
}

function isExemptIpv6(addr) {
  return addr === "::1" || addr === "::" || addr.startsWith("2001:db8:");
}

function findBlockingIpv4(text) {
  for (const m of text.matchAll(IPV4_RE)) {
    const oct = parseIpv4(m);
    if (!oct || isExemptIpv4(oct)) continue;
    const ip = `${m[1]}.${m[2]}.${m[3]}.${m[4]}`;
    const start = m.index + m[0].indexOf(ip);
    const end = start + ip.length;
    const cidr = /^\/(\d{1,2})(?:$|[^0-9])/.exec(text.slice(end));
    if (cidr && Number(cidr[1]) <= 32) continue;
    if (isPrivateIpv4(oct) || (oct[0] > 0 && isPublicIpContext(text, ip, start, end))) return ip;
  }
  return null;
}

function findBlockingIp(text) {
  const ip = findBlockingIpv4(text);
  if (ip) return ip;
  for (const m of text.matchAll(BRACKET_IPV6_RE)) {
    const addr = m[1].toLowerCase();
    if (isIPv6(addr) && !isExemptIpv6(addr)) return m[0];
  }
  return null;
}

function parseUrlHost(raw) {
  try {
    return new URL(raw).hostname;
  } catch {
    return "";
  }
}

function findBlockingHost(text) {
  for (const m of text.matchAll(ENDPOINT_URL_RE)) {
    const host = parseUrlHost(m[0]);
    if (isInternalHost(host)) return host;
  }
  for (const m of text.matchAll(HOST_PORT_RE)) {
    if (isInternalHost(m[1])) return m[1];
  }
  return null;
}

function isExemptAdvisoryHost(host) {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (!h || h === "localhost" || isExemptIpv6(h) || isRfc2606Host(h) || isDocDomain(h)) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  const oct = parseIpv4(m);
  return Boolean(oct && isExemptIpv4(oct));
}

function checkBlockingEndpoint(text) {
  const ip = findBlockingIp(text);
  if (ip) return `hardcoded IP endpoint ${JSON.stringify(ip)}; inject host/endpoint addresses via environment variables, config, or CLI flags`;
  const host = findBlockingHost(text);
  if (host) return `hardcoded internal/ephemeral host ${JSON.stringify(host)}; inject service endpoints via environment variables, config, or service discovery`;
  return null;
}

function checkAdvisoryEndpoint(text) {
  const trimmed = text.trim();
  if (/\s/.test(trimmed) || hasPlaceholder(trimmed)) return null;
  if (BARE_HOST_RE.test(trimmed) && isInternalHost(trimmed)) {
    return `possible hardcoded internal hostname ${JSON.stringify(trimmed)}; inject service hostnames via environment variables, config, or service discovery`;
  }
  const m = trimmed.match(ENDPOINT_URL_RE);
  if (!m) return null;
  const host = parseUrlHost(m[0]);
  if (isExemptAdvisoryHost(host)) return null;
  return `hardcoded endpoint URL ${JSON.stringify(m[0])} in function logic; inject base URLs via environment variables, config, or top-level Default* constants`;
}

function isModuleOrRegexExpr(node) {
  if (ts.isCallExpression(node)) {
    if (ts.isIdentifier(node.expression) && (node.expression.text === "require" || node.expression.text === "RegExp")) return true;
    return node.expression.kind === ts.SyntaxKind.ImportKeyword;
  }
  return ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "RegExp";
}

function isProcessEnvExpr(node, sf) {
  const txt = node.getText(sf);
  return txt.includes("process.env");
}

function isDefaultCallExpr(call) {
  const expr = call.expression;
  const name = ts.isIdentifier(expr) ? expr.text : ts.isPropertyAccessExpression(expr) ? expr.name.text : "";
  if (!name) return false;
  const low = name.toLowerCase();
  return low === "option" || low === "flag" || low.includes("default") || low.includes("getenv");
}

class TsEndpointScanner {
  constructor(file, sf, isTest) {
    this.file = file;
    this.sf = sf;
    this.isTest = isTest;
    this.inFunc = false;
    this.inDefault = false;
    this.findings = [];
  }

  add(node, rule, severity, message, owner) {
    this.findings.push({
      file: this.file,
      line: this.sf.getLineAndCharacterOfPosition(node.getStart(this.sf)).line + 1,
      rule,
      message,
      source: `tscheck:${rule}`,
      severity,
      symbol: owner,
      value: 1,
    });
  }

  inspectProdText(node, text, owner) {
    if (!this.inDefault) {
      const sysPath = findSystemPath(text);
      if (sysPath) {
        this.add(node, "no-hardcoded-path", "error", formatPathMsg(sysPath), owner);
        return;
      }
    }
    const cred = checkCredential(text);
    if (cred) {
      this.add(node, "no-hardcoded-credential", "error", cred, owner);
      return;
    }
    const blockEp = checkBlockingEndpoint(text);
    if (blockEp) {
      this.add(node, "no-hardcoded-endpoint", "error", blockEp, owner);
      return;
    }
    if (!this.inFunc || this.inDefault) return;
    const advEp = checkAdvisoryEndpoint(text);
    if (advEp) {
      this.add(node, "no-hardcoded-endpoint", "advisory", advEp, owner);
      return;
    }
    const port = checkHardcodedPort(text);
    if (port) this.add(node, "no-hardcoded-port", "advisory", port, owner);
  }

  inspectText(node, text, owner) {
    if (!text) return;
    const home = findUserHomePath(text);
    if (home) {
      this.add(node, "no-hardcoded-path", "error", formatPathMsg(home), owner);
      return;
    }
    if (!this.isTest) this.inspectProdText(node, text, owner);
  }

  walkTemplate(node, owner) {
    const joined = node.head.text + node.templateSpans.map((s) => `\${}${s.literal.text}`).join("");
    this.inspectText(node, joined, owner);
    for (const span of node.templateSpans) this.walk(span.expression, owner);
  }

  walkBinary(node, owner) {
    const op = node.operatorToken.kind;
    const isFallback = op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken;
    this.walk(node.left, owner);
    const prev = this.inDefault;
    if (isFallback && isProcessEnvExpr(node.left, this.sf)) this.inDefault = true;
    this.walk(node.right, owner);
    this.inDefault = prev;
  }

  walk(node, owner) {
    if (isModuleOrRegexExpr(node)) return;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      this.inspectText(node, node.text, owner);
      return;
    }
    if (ts.isTemplateExpression(node)) {
      this.walkTemplate(node, owner);
      return;
    }
    if (ts.isBinaryExpression(node)) {
      this.walkBinary(node, owner);
      return;
    }
    if (ts.isCallExpression(node) && isDefaultCallExpr(node)) {
      const prev = this.inDefault;
      this.inDefault = true;
      for (const arg of node.arguments) this.walk(arg, owner);
      this.inDefault = prev;
      return;
    }
    if (ts.isFunctionLike(node)) {
      const prev = this.inFunc;
      this.inFunc = true;
      ts.forEachChild(node, (child) => this.walk(child, owner));
      this.inFunc = prev;
      return;
    }
    ts.forEachChild(node, (child) => this.walk(child, owner));
  }
}

function isZeroNumericLit(node) {
  return Boolean(node && ts.isNumericLiteral(node) && Number(node.text) === 0);
}

function isBunSleepCall(node) {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return false;
  if (!ts.isIdentifier(node.expression.expression) || node.expression.expression.text !== "Bun") return false;
  if (node.expression.name.text !== "sleep") return false;
  return node.arguments.length >= 1 && !isZeroNumericLit(node.arguments[0]);
}

function hasNonZeroSetTimeout(node) {
  let found = false;
  const visit = (n) => {
    if (found) return;
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "setTimeout") {
      if (n.arguments.length >= 2 && !isZeroNumericLit(n.arguments[1])) {
        found = true;
        return;
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
}

function isPromiseTimeoutSleep(node) {
  if (!ts.isNewExpression(node) || !ts.isIdentifier(node.expression) || node.expression.text !== "Promise") return false;
  if (!node.arguments || node.arguments.length === 0) return false;
  const exec = node.arguments[0];
  if (!ts.isArrowFunction(exec) && !ts.isFunctionExpression(exec)) return false;
  return hasNonZeroSetTimeout(exec.body);
}

function collectTsTestSleeps(file, sf) {
  const out = [];
  const visit = (n) => {
    if (isBunSleepCall(n) || isPromiseTimeoutSleep(n)) {
      out.push({
        file,
        line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1,
        rule: "no-test-sleep",
        message: "wall-clock sleep in test; synchronize concurrent or async phases with a channel, sync.WaitGroup, Event, promise barrier, wait, or fake clock instead of sleeping",
        source: "tscheck:no-test-sleep",
        severity: "advisory",
        symbol: file,
        value: 1,
      });
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

function collectEndpointAndPathFindings(reportedModules, stripUnit, deps) {
  const findings = [];
  for (const mod of reportedModules) {
    const sf = mod.sourceFile;
    if (/Code generated[\s\S]*DO NOT EDIT/.test(sf.text.slice(0, 200))) continue;
    const file = stripUnit(mod.relFile);
    const isTest = deps.isTestFile(mod.relFile);
    const scanner = new TsEndpointScanner(file, sf, isTest);
    for (const stmt of sf.statements) {
      if (ts.isImportDeclaration(stmt) || ts.isExportDeclaration(stmt)) continue;
      const rawOwner = deps.tsStmtOwner(stmt);
      const owner = rawOwner === "module" ? file : rawOwner;
      scanner.inDefault = isDefaultName(owner);
      scanner.walk(stmt, owner);
      scanner.inDefault = false;
    }
    findings.push(...scanner.findings);
    if (isTest) findings.push(...collectTsTestSleeps(file, sf));
  }
  return findings;
}

module.exports = { collectEndpointAndPathFindings };
