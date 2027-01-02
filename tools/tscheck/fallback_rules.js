"use strict";
/** Fallback elimination rules, symbol reference partitioning, and shim metadata for tscheck. */
const ts = require("typescript");

const TS_LOGGING_ROOTS = new Set(["console", "log", "logger"]);
const TS_TYPE_KINDS = new Set(["class", "interface", "type", "enum"]);
const TS_NON_FALLBACK_BUILTINS = new Set(["String", "Number", "Boolean", "Array", "Object", "JSON", "Math", "reject"]);

function tsLineOf(sf, pos) {
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

function tsNodeSpan(sf, file, node) {
  return {
    file,
    startLine: tsLineOf(sf, node.getStart(sf)),
    endLine: tsLineOf(sf, node.getEnd()),
  };
}

function tsClampedSpan(sf, file, node, fileLines) {
  const span = tsNodeSpan(sf, file, node);
  if (fileLines > 0) {
    span.endLine = Math.min(fileLines, span.endLine + 4);
  }
  return span;
}

function tsDottedExpr(expr) {
  const parts = [];
  let cur = expr;
  while (cur && ts.isPropertyAccessExpression(cur)) {
    parts.push(cur.name.text);
    cur = cur.expression;
  }
  if (cur && ts.isIdentifier(cur)) parts.push(cur.text);
  return parts.reverse().join(".");
}

function tsCalleeName(expr) {
  if (!expr) return "";
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  return "";
}

function unwrapParens(expr) {
  let cur = expr;
  while (cur && ts.isParenthesizedExpression(cur)) cur = cur.expression;
  return cur;
}

// --- 1.1 Symbol Reference Partitioning ---

function isDynamicEscapeNode(node) {
  const expr = node.expression;
  if (!expr || !ts.isIdentifier(expr)) return false;
  if (ts.isCallExpression(node)) return expr.text === "eval";
  if (ts.isNewExpression(node)) return expr.text === "Function";
  if (ts.isPropertyAccessExpression(node)) return expr.text === "Reflect";
  if (ts.isElementAccessExpression(node)) return expr.text === "globalThis";
  return false;
}

function moduleHasDynamicEscape(sf) {
  let found = false;
  const visit = (node) => {
    if (found) return;
    if (isDynamicEscapeNode(node)) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function declNameNodeOf(decl) {
  const n = decl.node;
  if (n.name && ts.isIdentifier(n.name)) return n.name;
  if (ts.isVariableStatement(n)) {
    for (const d of n.declarationList.declarations) {
      if (ts.isIdentifier(d.name) && d.name.text === decl.name) return d.name;
    }
  }
  return null;
}

function classifySymbolKind(decl) {
  if (decl.kind === "method") return "method";
  if (TS_TYPE_KINDS.has(decl.kind)) return "type";
  if (decl.kind === "function") return "func";
  if (decl.kind === "const" && unwrapFnDeclNode(decl.node)) return "func";
  return "";
}

function collectModuleSymbolDecls(mod, stripUnit, declarationIsExported, opts) {
  const out = [];
  const file = stripUnit(mod.relFile);
  for (const decl of mod.declarations) {
    if (decl.name === "constructor") continue;
    const kind = classifySymbolKind(decl);
    if (!kind) continue;
    const nameNode = declNameNodeOf(decl);
    const pos = nameNode ? nameNode.getStart(mod.sourceFile) : decl.node.getStart(mod.sourceFile);
    const isInternalUnderscore = decl.name.startsWith("_") && !/(?:^|\/)index\.[cm]?[jt]sx?$/.test(mod.relFile);
    out.push({
      file,
      line: tsLineOf(mod.sourceFile, pos),
      name: decl.qualified,
      bare: decl.name,
      kind,
      exported: !isInternalUnderscore && declarationIsExported(mod, decl, opts),
      declKey: `${mod.relFile}#${pos}`,
      prodRefs: 0,
      testRefs: 0,
      testRefSite: "",
    });
  }
  return out;
}

function scanProdModuleRefs(mod, byBare, declKeys) {
  const visit = (node) => {
    if (ts.isIdentifier(node)) {
      const key = `${mod.relFile}#${node.getStart(mod.sourceFile)}`;
      const targets = byBare.get(node.text);
      if (targets && !declKeys.has(key)) {
        for (const t of targets) t.prodRefs++;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(mod.sourceFile);
}

function scanTestModuleRefs(mod, stripUnit, byBare, declKeys) {
  const rel = stripUnit(mod.relFile);
  const visit = (node) => {
    if (ts.isIdentifier(node)) {
      const key = `${mod.relFile}#${node.getStart(mod.sourceFile)}`;
      const targets = byBare.get(node.text);
      if (targets && !declKeys.has(key)) {
        const line = tsLineOf(mod.sourceFile, node.getStart(mod.sourceFile));
        for (const t of targets) {
          t.testRefs++;
          if (!t.testRefSite) t.testRefSite = `${rel}:${line}`;
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(mod.sourceFile);
}

function buildSymbolRefIndex(sortedMods, analysis, opts) {
  const { stripUnit, isTestFile, declarationIsExported } = analysis;
  const decls = [];
  const declKeys = new Set();
  const byBare = new Map();
  let hasDynamic = false;
  for (const mod of sortedMods) {
    if (moduleHasDynamicEscape(mod.sourceFile)) hasDynamic = true;
    if (isTestFile(mod.relFile)) continue;
    for (const item of collectModuleSymbolDecls(mod, stripUnit, declarationIsExported, opts)) {
      decls.push(item);
      declKeys.add(item.declKey);
      const list = byBare.get(item.bare) || [];
      list.push(item);
      byBare.set(item.bare, list);
    }
  }
  return { decls, declKeys, byBare, hasDynamic };
}

function formatSymbolRefItems(decls, reportedFiles, hasDynamic) {
  const items = [];
  for (const d of decls) {
    if (!reportedFiles.has(d.file)) continue;
    const entry = {
      file: d.file,
      line: d.line,
      name: d.name,
      kind: d.kind,
      exported: d.exported,
      prodRefs: d.prodRefs,
      testRefs: d.testRefs,
      completeness: d.exported || hasDynamic ? "open" : "exact",
    };
    if (d.testRefSite) entry.testRefSite = d.testRefSite;
    items.push(entry);
  }
  items.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.name.localeCompare(b.name));
  return items;
}

function collectSymbolRefs(analysis, opts) {
  const { modules, reportedModules, stripUnit, isTestFile } = analysis;
  const sortedMods = [...modules].sort((a, b) => a.relFile.localeCompare(b.relFile));
  const { decls, declKeys, byBare, hasDynamic } = buildSymbolRefIndex(sortedMods, analysis, opts);
  if (decls.length === 0) return [];
  for (const mod of sortedMods) {
    if (isTestFile(mod.relFile)) {
      scanTestModuleRefs(mod, stripUnit, byBare, declKeys);
    } else {
      scanProdModuleRefs(mod, byBare, declKeys);
    }
  }
  const reportedFiles = new Set(reportedModules.map((m) => stripUnit(m.relFile)));
  return formatSymbolRefItems(decls, reportedFiles, hasDynamic);
}

// --- 1.2 Compatibility Shim Metadata (delegatesTo) ---

function tsParamNames(fnNode) {
  const names = [];
  for (const p of fnNode.parameters || []) {
    if (ts.isIdentifier(p.name) && p.name.text !== "this") {
      names.push(p.name.text);
    }
  }
  return names;
}

function extractAssignedDelegateCall(prev, retName) {
  if (!ts.isVariableStatement(prev)) return null;
  const decls = prev.declarationList.declarations;
  if (decls.length !== 1 || !ts.isIdentifier(decls[0].name) || decls[0].name.text !== retName) return null;
  const init = unwrapParens(decls[0].initializer);
  return init && ts.isCallExpression(init) ? init : null;
}

const TS_DEFAULT_LITERAL_KINDS = new Set([
  ts.SyntaxKind.StringLiteral,
  ts.SyntaxKind.NumericLiteral,
  ts.SyntaxKind.NoSubstitutionTemplateLiteral,
  ts.SyntaxKind.TrueKeyword,
  ts.SyntaxKind.FalseKeyword,
  ts.SyntaxKind.NullKeyword,
]);

function extractReturnDelegateCall(stmts, last) {
  const ret = unwrapParens(last.expression);
  if (ts.isCallExpression(ret)) return ret;
  if (stmts.length >= 2 && ts.isIdentifier(ret)) {
    return extractAssignedDelegateCall(stmts[stmts.length - 2], ret.text);
  }
  return null;
}

function extractBlockDelegateCall(stmts) {
  if (stmts.length === 0 || stmts.length > 4) return null;
  const last = stmts[stmts.length - 1];
  if (ts.isReturnStatement(last) && last.expression) {
    return extractReturnDelegateCall(stmts, last);
  }
  if (stmts.length === 1 && ts.isExpressionStatement(last)) {
    const expr = unwrapParens(last.expression);
    return ts.isCallExpression(expr) ? expr : null;
  }
  return null;
}

function extractTsDelegateCall(fnNode) {
  const body = fnNode.body;
  if (!body) return null;
  if (!ts.isBlock(body)) {
    const expr = unwrapParens(body);
    return expr && ts.isCallExpression(expr) ? expr : null;
  }
  return extractBlockDelegateCall(body.statements.filter((s) => !ts.isEmptyStatement(s)));
}

function isEmptyCompositeOrZeroArgCall(e) {
  if (ts.isObjectLiteralExpression(e)) return e.properties.length === 0;
  if (ts.isArrayLiteralExpression(e)) return e.elements.length === 0;
  if (ts.isCallExpression(e) || ts.isNewExpression(e)) return !e.arguments || e.arguments.length === 0;
  return false;
}

function isTsDefaultArgExpr(expr) {
  const e = unwrapParens(expr);
  if (!e) return false;
  if (TS_DEFAULT_LITERAL_KINDS.has(e.kind)) return true;
  if (ts.isIdentifier(e) && e.text === "undefined") return true;
  return isEmptyCompositeOrZeroArgCall(e);
}

function hasInjectedDefaultArg(args, paramSet) {
  for (const arg of args) {
    if (ts.isIdentifier(arg) && paramSet.has(arg.text)) continue;
    if (isTsDefaultArgExpr(arg)) return true;
  }
  return false;
}

function tsCallForwardsAndInjects(call, params) {
  const args = call.arguments || [];
  if (args.length <= params.length) return false;
  const forwarded = new Set(args.filter((a) => ts.isIdentifier(a)).map((a) => a.text));
  if (params.some((p) => !forwarded.has(p))) return false;
  return hasInjectedDefaultArg(args, new Set(params));
}

function detectDelegatesTo(fnNode, cognitive) {
  if (cognitive > 1) return null;
  const call = extractTsDelegateCall(fnNode);
  if (!call) return null;
  const target = tsCalleeName(call.expression);
  if (!target) return null;
  const params = tsParamNames(fnNode);
  if (!tsCallForwardsAndInjects(call, params)) return null;
  return { target, injectsDefaults: true };
}

// --- 1.3 Fallback RuleFindings ---

function isTsNullishOrEmptyExpr(expr) {
  const e = unwrapParens(expr);
  if (!e) return false;
  if (e.kind === ts.SyntaxKind.NullKeyword) return true;
  if (ts.isIdentifier(e) && e.text === "undefined") return true;
  if (ts.isStringLiteral(e) && e.text === "") return true;
  if (ts.isNumericLiteral(e) && e.text === "0") return true;
  return false;
}

function matchBinaryEmptyCond(c, nameSet) {
  const op = c.operatorToken.kind;
  if (op !== ts.SyntaxKind.EqualsEqualsToken && op !== ts.SyntaxKind.EqualsEqualsEqualsToken) return "";
  if (!ts.isIdentifier(c.left) || !nameSet.has(c.left.text)) return "";
  return isTsNullishOrEmptyExpr(c.right) ? c.left.text : "";
}

function matchTsEmptyCond(cond, nameSet) {
  const c = unwrapParens(cond);
  if (!c) return "";
  if (ts.isPrefixUnaryExpression(c) && c.operator === ts.SyntaxKind.ExclamationToken) {
    return ts.isIdentifier(c.operand) && nameSet.has(c.operand.text) ? c.operand.text : "";
  }
  return ts.isBinaryExpression(c) ? matchBinaryEmptyCond(c, nameSet) : "";
}

function singleStmtFromBranch(stmt) {
  if (ts.isBlock(stmt)) return stmt.statements.length === 1 ? stmt.statements[0] : null;
  return stmt;
}

function matchTsIfParamFallback(stmt, paramSet) {
  if (stmt.elseStatement) return "";
  const pname = matchTsEmptyCond(stmt.expression, paramSet);
  if (!pname) return "";
  const inner = singleStmtFromBranch(stmt.thenStatement);
  if (!inner || !ts.isExpressionStatement(inner)) return "";
  const expr = inner.expression;
  if (!ts.isBinaryExpression(expr) || expr.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return "";
  return ts.isIdentifier(expr.left) && expr.left.text === pname ? pname : "";
}

const TS_NULLISH_ASSIGN_OPS = new Set([
  ts.SyntaxKind.QuestionQuestionEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
]);
const TS_FALLBACK_BIN_OPS = new Set([
  ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.BarBarToken,
]);

function matchTsAssignParamFallback(stmt, paramSet) {
  const expr = stmt.expression;
  if (!ts.isBinaryExpression(expr) || !ts.isIdentifier(expr.left)) return "";
  const pname = expr.left.text;
  if (!paramSet.has(pname)) return "";
  const op = expr.operatorToken.kind;
  if (TS_NULLISH_ASSIGN_OPS.has(op)) return pname;
  const rhs = expr.right;
  if (op === ts.SyntaxKind.EqualsToken && ts.isBinaryExpression(rhs) &&
      TS_FALLBACK_BIN_OPS.has(rhs.operatorToken.kind) && ts.isIdentifier(rhs.left) && rhs.left.text === pname) {
    return pname;
  }
  return "";
}

function matchTsPrologueParamFallback(stmt, paramSet) {
  if (ts.isIfStatement(stmt)) return matchTsIfParamFallback(stmt, paramSet);
  if (ts.isExpressionStatement(stmt)) return matchTsAssignParamFallback(stmt, paramSet);
  return "";
}

const TS_EXPLICIT_ARG_KINDS = new Set([
  ts.SyntaxKind.TrueKeyword,
  ts.SyntaxKind.ObjectLiteralExpression,
  ts.SyntaxKind.ArrayLiteralExpression,
  ts.SyntaxKind.NewExpression,
  ts.SyntaxKind.CallExpression,
]);

function isTsExplicitNonEmptyArg(expr) {
  const e = unwrapParens(expr);
  if (!e || ts.isSpreadElement(e)) return false;
  if (TS_EXPLICIT_ARG_KINDS.has(e.kind)) return true;
  if (ts.isNumericLiteral(e)) return e.text !== "0";
  return (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) && e.text !== "";
}

function unexportedTsDeadParamSeverity(calls, idx) {
  if (!calls || calls.length === 0) return "advisory";
  for (const call of calls) {
    const args = call.arguments || [];
    if (args.some((a) => ts.isSpreadElement(a)) || idx >= args.length) return "advisory";
    if (!isTsExplicitNonEmptyArg(args[idx])) return "advisory";
  }
  return "error";
}

function indexTsProdCalls(prodMods) {
  const byName = new Map();
  for (const mod of prodMods) {
    const visit = (node) => {
      if (ts.isCallExpression(node)) {
        const name = tsCalleeName(node.expression);
        if (name) {
          if (!byName.has(name)) byName.set(name, []);
          byName.get(name).push(node);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(mod.sourceFile);
  }
  return byName;
}

function indexTsFnSpans(prodMods, stripUnit) {
  const spans = new Map();
  for (const mod of prodMods) {
    const file = stripUnit(mod.relFile);
    for (const decl of mod.declarations) {
      const span = tsNodeSpan(mod.sourceFile, file, decl.node);
      spans.set(decl.name, span);
      spans.set(decl.qualified, span);
    }
  }
  return spans;
}

function tsParamIndexMap(fnNode) {
  const map = new Map();
  let argIdx = 0;
  for (const p of fnNode.parameters || []) {
    if (ts.isIdentifier(p.name) && p.name.text === "this") continue;
    if (ts.isIdentifier(p.name)) map.set(p.name.text, argIdx);
    argIdx++;
  }
  return map;
}

function scanTsDeadParamFallbacks(fnInfo, callsByName) {
  const { fnNode, fnName, bareName, exported, sf, file } = fnInfo;
  if (!fnNode.body || !ts.isBlock(fnNode.body)) return [];
  const paramIdx = tsParamIndexMap(fnNode);
  if (paramIdx.size === 0) return [];
  const paramSet = new Set(paramIdx.keys());
  const stmts = fnNode.body.statements.slice(0, 3);
  const out = [];
  const seen = new Set();
  for (const stmt of stmts) {
    const pname = matchTsPrologueParamFallback(stmt, paramSet);
    if (!pname || seen.has(pname)) continue;
    seen.add(pname);
    const idx = paramIdx.get(pname);
    const sev = exported ? "advisory" : unexportedTsDeadParamSeverity(callsByName.get(bareName), idx);
    const span = tsNodeSpan(sf, file, stmt);
    out.push({
      file,
      line: span.startLine,
      rule: "dead-param-fallback",
      source: "tscheck:dead-param-fallback",
      severity: sev,
      symbol: `${fnName}:${pname}`,
      value: 1,
      message: `prologue fallback assigns default to parameter "${pname}" in ${fnName}`,
      spanA: span,
      spanB: span,
    });
  }
  return out;
}

function blockHasThrow(block) {
  let found = false;
  const visit = (node) => {
    if (found) return;
    if (ts.isThrowStatement(node)) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(block);
  return found;
}

function tsNonLoggingCallName(expr) {
  const e = unwrapParens(expr);
  if (!e || !ts.isCallExpression(e)) return "";
  const dotted = tsDottedExpr(e.expression);
  if (dotted) {
    const root = dotted.split(".")[0].toLowerCase();
    if (TS_LOGGING_ROOTS.has(root)) return "";
  }
  const bare = tsCalleeName(e.expression);
  if (!bare || TS_NON_FALLBACK_BUILTINS.has(bare)) return "";
  return bare;
}

function stmtFallbackCallName(stmt) {
  if (ts.isReturnStatement(stmt) && stmt.expression) {
    return tsNonLoggingCallName(stmt.expression);
  }
  if (ts.isExpressionStatement(stmt) && ts.isBinaryExpression(stmt.expression)) {
    if (stmt.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      return tsNonLoggingCallName(stmt.expression.right);
    }
  }
  return "";
}

function catchBlockFallbackCall(block) {
  for (const stmt of block.statements) {
    const name = stmtFallbackCallName(stmt);
    if (name) return name;
  }
  return "";
}

function scanTsErrorCatchFallbacks(fnInfo, fnSpans) {
  const { fnNode, fnName, sf, file } = fnInfo;
  if (!fnNode.body) return [];
  const out = [];
  const visit = (node) => {
    if (ts.isTryStatement(node) && node.catchClause) {
      const block = node.catchClause.block;
      if (!blockHasThrow(block)) {
        const altFn = catchBlockFallbackCall(block);
        if (altFn) {
          const spanA = tsNodeSpan(sf, file, node);
          const spanB = fnSpans.get(altFn) || spanA;
          out.push({
            file,
            line: tsLineOf(sf, node.catchClause.getStart(sf)),
            rule: "fallback-error-catch",
            source: "tscheck:fallback:error-catch",
            severity: "advisory",
            symbol: `${fnName}->${altFn}`,
            value: 1,
            message: `catch block in ${fnName} swallows error and falls back to ${altFn}`,
            spanA,
            spanB,
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(fnNode.body);
  return out;
}

function tsMapGetSource(e) {
  if (!ts.isPropertyAccessExpression(e.expression) || e.expression.name.text !== "get") return "";
  const arg0 = e.arguments && e.arguments[0];
  if (!arg0 || !ts.isStringLiteral(arg0)) return "";
  const base = tsDottedExpr(e.expression.expression) || "map";
  return `${base}.get(${JSON.stringify(arg0.text)})`;
}

function tsElementSource(e) {
  if (!e.argumentExpression || !ts.isStringLiteral(e.argumentExpression)) return "";
  const base = tsDottedExpr(e.expression) || "map";
  if (base === "process.env") return `env:${e.argumentExpression.text}`;
  return `${base}[${JSON.stringify(e.argumentExpression.text)}]`;
}

function tsFieldOrEnvSource(expr) {
  const e = unwrapParens(expr);
  if (!e) return "";
  if (ts.isPropertyAccessExpression(e)) {
    const dotted = tsDottedExpr(e);
    return dotted.startsWith("process.env.") ? `env:${dotted.slice("process.env.".length)}` : dotted;
  }
  if (ts.isElementAccessExpression(e)) return tsElementSource(e);
  if (ts.isCallExpression(e)) return tsMapGetSource(e);
  return "";
}

function tsDualFieldExprPair(expr) {
  const e = unwrapParens(expr);
  if (!e || !ts.isBinaryExpression(e)) return null;
  const op = e.operatorToken.kind;
  if (op !== ts.SyntaxKind.QuestionQuestionToken && op !== ts.SyntaxKind.BarBarToken) return null;
  const srcA = tsFieldOrEnvSource(e.left);
  const srcB = tsFieldOrEnvSource(e.right);
  if (srcA && srcB && srcA !== srcB) return [srcA, srcB];
  return tsDualFieldExprPair(e.left) || tsDualFieldExprPair(e.right);
}

function matchTsDualFieldIf(stmt, varSources) {
  const targetVar = matchTsEmptyCond(stmt.expression, new Set(varSources.keys()));
  if (!targetVar) return null;
  const inner = singleStmtFromBranch(stmt.thenStatement);
  if (!inner || !ts.isExpressionStatement(inner) || !ts.isBinaryExpression(inner.expression)) return null;
  const bin = inner.expression;
  if (bin.operatorToken.kind !== ts.SyntaxKind.EqualsToken || !ts.isIdentifier(bin.left) || bin.left.text !== targetVar) {
    return null;
  }
  const srcA = varSources.get(targetVar);
  const srcB = tsFieldOrEnvSource(bin.right);
  return srcB && srcB !== srcA ? [srcA, srcB] : null;
}

function dualFieldPairForVarStmt(stmt, varSources) {
  for (const d of stmt.declarationList.declarations) {
    if (!ts.isIdentifier(d.name) || !d.initializer) continue;
    const pair = tsDualFieldExprPair(d.initializer);
    if (pair) return pair;
    const src = tsFieldOrEnvSource(d.initializer);
    if (src) varSources.set(d.name.text, src);
  }
  return null;
}

function dualFieldPairForStmt(stmt, varSources) {
  if (ts.isVariableStatement(stmt)) return dualFieldPairForVarStmt(stmt, varSources);
  if (ts.isReturnStatement(stmt) && stmt.expression) return tsDualFieldExprPair(stmt.expression);
  if (ts.isIfStatement(stmt)) return matchTsDualFieldIf(stmt, varSources);
  return null;
}

function scanTsDualFieldFallbacks(fnInfo, fileLines) {
  const { fnNode, fnName, sf, file } = fnInfo;
  if (!fnNode.body) return [];
  const out = [];
  if (!ts.isBlock(fnNode.body)) {
    const pair = tsDualFieldExprPair(fnNode.body);
    if (pair) {
      const span = tsClampedSpan(sf, file, fnNode.body, fileLines);
      out.push(makeTsDualFieldFinding(file, fnName, pair[0], pair[1], span));
    }
    return out;
  }
  const varSources = new Map();
  for (const stmt of fnNode.body.statements) {
    const pair = dualFieldPairForStmt(stmt, varSources);
    if (!pair) continue;
    const span = tsClampedSpan(sf, file, stmt, fileLines);
    out.push(makeTsDualFieldFinding(file, fnName, pair[0], pair[1], span));
  }
  return out;
}

function makeTsDualFieldFinding(file, fnName, srcA, srcB, span) {
  return {
    file,
    line: span.startLine,
    rule: "fallback-dual-field",
    source: "tscheck:fallback:dual-field",
    severity: "advisory",
    symbol: `${fnName}:${srcA}->${srcB}`,
    value: 1,
    message: `dual-field fallback in ${fnName} between ${srcA} and ${srcB}`,
    spanA: span,
    spanB: span,
  };
}

const FN_DECL_KINDS = new Set([
  ts.SyntaxKind.FunctionDeclaration,
  ts.SyntaxKind.MethodDeclaration,
  ts.SyntaxKind.ArrowFunction,
  ts.SyntaxKind.FunctionExpression,
]);

function unwrapFnDeclNode(node) {
  if (FN_DECL_KINDS.has(node.kind)) return node;
  if (!ts.isVariableStatement(node)) return null;
  const d = node.declarationList.declarations.find(
    (x) => x.initializer && (ts.isArrowFunction(x.initializer) || ts.isFunctionExpression(x.initializer)),
  );
  return d ? d.initializer : null;
}

function collectFallbackRuleFindings(analysis, options) {
  const { modules, productionModules, stripUnit, isTestFile, declarationIsExported } = analysis;
  const prodMods = modules.filter((m) => !isTestFile(m.relFile));
  const reportedSet = new Set(productionModules.map((m) => stripUnit(m.relFile)));
  const callsByName = indexTsProdCalls(prodMods);
  const fnSpans = indexTsFnSpans(prodMods, stripUnit);
  const findings = [];

  for (const mod of prodMods) {
    const file = stripUnit(mod.relFile);
    if (!reportedSet.has(file)) continue;
    const fileLines = mod.sourceText.split(/\r?\n/).length;
    for (const decl of mod.declarations) {
      const fnNode = unwrapFnDeclNode(decl.node);
      if (!fnNode) continue;
      const fnInfo = {
        fnNode,
        fnName: decl.qualified,
        bareName: decl.name,
        exported: declarationIsExported(mod, decl, options),
        sf: mod.sourceFile,
        file,
      };
      findings.push(...scanTsDeadParamFallbacks(fnInfo, callsByName));
      findings.push(...scanTsErrorCatchFallbacks(fnInfo, fnSpans));
      findings.push(...scanTsDualFieldFallbacks(fnInfo, fileLines));
    }
  }
  return findings;
}

module.exports = {
  collectSymbolRefs,
  detectDelegatesTo,
  collectFallbackRuleFindings,
  tsCalleeName,
};
