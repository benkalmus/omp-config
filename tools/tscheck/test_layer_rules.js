"use strict";
/** Iter2 cross-language test-layer and hardcoded-path rules for tscheck. */
const ts = require("typescript");

const LABEL_FIELDS = new Set(["name", "desc", "description", "id", "label", "title"]);
const MOCK_METHOD_NAMES = new Set([
  "mockReturnValue", "mockReturnValueOnce",
  "mockResolvedValue", "mockResolvedValueOnce",
  "mockRejectedValue", "mockRejectedValueOnce",
]);
const MOCK_FACTORY_BASES = new Set(["vi", "jest"]);
const E2E_ERR_CODES = new Set([400, 401, 403, 404, 409, 422]);
const E2E_ERR_IDENTS = new Set([
  "StatusBadRequest", "StatusUnprocessableEntity",
  "StatusForbidden", "StatusUnauthorized", "InvalidArgument",
]);
const E2E_BOOL_ERR_KEYS = new Set(["wantErr", "expectErr", "expectError"]);
const E2E_STR_ERR_KEYS = new Set(["expectedError", "expectedErr", "wantErr", "expectErr"]);
const BUILTIN_METHODS = new Set([
  "match", "exec", "split", "slice", "all", "race", "allSettled",
  "entries", "keys", "values", "from", "map", "filter", "reduce",
]);
const STANDALONE_CMP_OPS = new Set([
  ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.LessThanToken, ts.SyntaxKind.LessThanEqualsToken,
  ts.SyntaxKind.GreaterThanToken, ts.SyntaxKind.GreaterThanEqualsToken,
]);
const DUP_NOISE = new Set([
  "log", "warn", "error", "push", "map", "filter", "join", "trim", "slice",
  "includes", "startsWith", "endsWith", "toLowerCase", "toUpperCase", "keys", "values", "entries", "from",
]);

const MAC_HOME_RE = /(?:^|[=:])\/Users\/[A-Za-z0-9._-]+\//;
const LINUX_HOME_RE = /(?:^|[=:])\/home\/[a-z_][a-z0-9._-]*\//;
const WIN_HOME_RE = /(?:^|[=:])[A-Za-z]:[\\/]Users[\\/][A-Za-z0-9._-]+[\\/]/i;
const TILDE_HOME_RE = /^~\/[A-Za-z0-9._/-]+$/;
const E2E_PATH_RE = /\.e2e\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)e2e\//i;

function lineOf(node, sf) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function propKeyName(nameNode) {
  if (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode) || ts.isNumericLiteral(nameNode)) {
    return nameNode.text;
  }
  return "";
}

const KEYWORD_LITERALS = new Map([
  [ts.SyntaxKind.TrueKeyword, "true"],
  [ts.SyntaxKind.FalseKeyword, "false"],
  [ts.SyntaxKind.NullKeyword, "null"],
]);

function normalizeLiteral(node, sf, unwrap) {
  const expr = unwrap(node);
  if (!expr) return null;
  if (KEYWORD_LITERALS.has(expr.kind)) return KEYWORD_LITERALS.get(expr.kind);
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return JSON.stringify(expr.text);
  if (ts.isNumericLiteral(expr)) return String(Number(expr.text));
  if (ts.isBigIntLiteral(expr) || ts.isRegularExpressionLiteral(expr)) return expr.getText(sf);
  if (ts.isIdentifier(expr) && expr.text === "undefined") return "undefined";
  return normalizeCompoundLiteral(expr, sf, unwrap);
}

function normalizeCompoundLiteral(expr, sf, unwrap) {
  if (ts.isPrefixUnaryExpression(expr)) {
    const inner = normalizeLiteral(expr.operand, sf, unwrap);
    return inner === null ? null : `${ts.tokenToString(expr.operator)}${inner}`;
  }
  if (ts.isArrayLiteralExpression(expr)) {
    const parts = [];
    for (const el of expr.elements) {
      if (ts.isSpreadElement(el) || ts.isOmittedExpression(el)) return null;
      const v = normalizeLiteral(el, sf, unwrap);
      if (v === null) return null;
      parts.push(v);
    }
    return `[${parts.join(",")}]`;
  }
  if (ts.isObjectLiteralExpression(expr)) return normalizeObjectExpr(expr, sf, unwrap, false);
  return null;
}

function normalizeObjectExpr(obj, sf, unwrap, stripLabels) {
  const entries = [];
  for (const prop of obj.properties) {
    if (!ts.isPropertyAssignment(prop)) return null;
    const key = propKeyName(prop.name);
    if (!key) return null;
    if (stripLabels && LABEL_FIELDS.has(key)) continue;
    const val = normalizeLiteral(prop.initializer, sf, unwrap);
    if (val === null) return null;
    entries.push(`${key}=${val}`);
  }
  if (stripLabels && entries.length < 2) return null;
  entries.sort();
  return `{${entries.join(",")}}`;
}

function normalizeTupleRow(elems, sf, unwrap) {
  const first = elems[0];
  const dropFirst = elems.length >= 3 && (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first));
  const start = dropFirst ? 1 : 0;
  if (elems.length - start < 2) return null;
  const parts = [];
  for (let i = start; i < elems.length; i++) {
    const v = ts.isSpreadElement(elems[i]) || ts.isOmittedExpression(elems[i]) ? null : normalizeLiteral(elems[i], sf, unwrap);
    if (v === null) return null;
    parts.push(v);
  }
  return `[${parts.join(",")}]`;
}

function normalizeTableRow(el, sf, unwrap) {
  const expr = unwrap(el);
  if (!expr) return null;
  if (ts.isObjectLiteralExpression(expr)) return normalizeObjectExpr(expr, sf, unwrap, true);
  if (ts.isArrayLiteralExpression(expr)) return normalizeTupleRow(expr.elements, sf, unwrap);
  return null;
}

function collectArrayVars(node, map, unwrap) {
  const walk = (n) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      const init = unwrap(n.initializer);
      if (init && ts.isArrayLiteralExpression(init)) map.set(n.name.text, init);
    }
    ts.forEachChild(n, walk);
  };
  walk(node);
}

function resolveArrayExpr(expr, arrayVars, unwrap) {
  const inner = unwrap(expr);
  if (!inner) return null;
  if (ts.isArrayLiteralExpression(inner)) return inner;
  if (ts.isIdentifier(inner)) return arrayVars.get(inner.text) || null;
  return null;
}

function collectTestTables(tf, fileArrayVars, unwrap) {
  const tables = [];
  const seenPos = new Set();
  const addTable = (arr, loopBody) => {
    if (!arr || seenPos.has(arr.pos)) return;
    seenPos.add(arr.pos);
    tables.push({ arr, loopBody });
  };
  if (tf.isEach && tf.callNode && ts.isCallExpression(tf.callNode.expression) && tf.callNode.expression.arguments.length > 0) {
    addTable(resolveArrayExpr(tf.callNode.expression.arguments[0], fileArrayVars, unwrap), tf.fnNode.body);
  }
  const localVars = new Map(fileArrayVars);
  if (tf.fnNode.body) collectArrayVars(tf.fnNode.body, localVars, unwrap);
  const walk = (n) => {
    if (ts.isForOfStatement(n)) addTable(resolveArrayExpr(n.expression, localVars, unwrap), n.statement);
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "forEach") {
      const cb = n.arguments[0];
      const cbBody = cb && (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) ? cb.body : null;
      addTable(resolveArrayExpr(n.expression.expression, localVars, unwrap), cbBody);
    }
    ts.forEachChild(n, walk);
  };
  if (tf.fnNode.body) walk(tf.fnNode.body);
  return tables;
}

const STANDALONE_KIND_TOKENS = new Map([
  [ts.SyntaxKind.TryStatement, "TRY"],
  [ts.SyntaxKind.VariableDeclaration, "DECL"],
  [ts.SyntaxKind.NewExpression, "NEW"],
  [ts.SyntaxKind.AwaitExpression, "AWAIT"],
  [ts.SyntaxKind.ObjectLiteralExpression, "OBJ"],
  [ts.SyntaxKind.ArrayLiteralExpression, "ARR"],
]);

function standaloneTokenOf(n, prodNames, deps) {
  const ct = deps.tsDupControlToken(n);
  if (ct) return ct;
  if (STANDALONE_KIND_TOKENS.has(n.kind)) return STANDALONE_KIND_TOKENS.get(n.kind);
  if (ts.isBinaryExpression(n) && STANDALONE_CMP_OPS.has(n.operatorToken.kind)) return "CMP";
  if (!ts.isCallExpression(n)) return "";
  const c = deps.tsCalleeName(n.expression);
  if (!c || DUP_NOISE.has(c)) return "";
  return prodNames.has(c) ? `CALL:PROD:${c}` : `CALL:${c}`;
}

function collectStandaloneTokens(body, prodNames, deps) {
  if (!body) return [];
  const toks = [];
  const walk = (n) => {
    const tk = standaloneTokenOf(n, prodNames, deps);
    if (tk) toks.push(tk);
    ts.forEachChild(n, walk);
  };
  walk(body);
  return toks;
}

function hasSharedCallee(a, b) {
  for (const id of a) if (b.has(id)) return true;
  return false;
}

function evalStandalonePair(c1, c2, reportedAll, deps) {
  if (!reportedAll.has(c1.tf.file) && !reportedAll.has(c2.tf.file)) return null;
  if (!hasSharedCallee(c1.tf.prodCallees, c2.tf.prodCallees)) return null;
  const st = deps.tsSetStats(c1.grams, c2.grams);
  if (st.jaccard < 0.72) return null;
  const [a, b] = deps.compareTestRefs(c1.tf, c2.tf) <= 0 ? [c1.tf, c2.tf] : [c2.tf, c1.tf];
  return {
    file: a.file,
    line: a.line,
    rule: "duplicate-standalone-test",
    message: `standalone tests ${a.name} (${a.file}) and ${b.name} (${b.file}) replay the same setup and assertion skeleton (jaccard=${st.jaccard.toFixed(2)}); double-check whether they should be consolidated into one table-driven test`,
    source: "tscheck:duplicate-standalone-test",
    severity: "advisory",
    symbol: `standalone-test:${a.file}:${a.name}|${b.file}:${b.name}`,
    value: 1,
  };
}

function collectDuplicateStandaloneTests(testFuncs, prodById, reportedAll, deps) {
  const prodNames = new Set();
  for (const fn of prodById.values()) prodNames.add(fn.name.split(".").pop());
  const candidates = [];
  for (const tf of testFuncs) {
    if (tf.prodCallees.size === 0 || deps.hasTsTestMatrixConstruct(tf.fnNode.body, tf.isEach)) continue;
    const toks = collectStandaloneTokens(tf.fnNode.body, prodNames, deps);
    if (toks.length >= 10) candidates.push({ tf, grams: deps.tsNgrams(toks, 3) });
  }
  const findings = [];
  for (let i = 0; i < candidates.length; i++) {
    for (let j = i + 1; j < candidates.length; j++) {
      const hit = evalStandalonePair(candidates[i], candidates[j], reportedAll, deps);
      if (hit) findings.push(hit);
    }
  }
  return findings;
}

function findDuplicateRowsInTable(tf, arr, unwrap) {
  const sf = tf.mod.sourceFile;
  const seen = new Map();
  const hits = [];
  for (const el of arr.elements) {
    const sig = normalizeTableRow(el, sf, unwrap);
    if (!sig) continue;
    const rowLine = lineOf(el, sf);
    if (!seen.has(sig)) { seen.set(sig, rowLine); continue; }
    const lineA = seen.get(sig);
    hits.push({
      file: tf.file,
      line: rowLine,
      rule: "intra-table-duplicate-row",
      message: `table test ${tf.name} (${tf.file}) has duplicate row payload at line ${rowLine} matching line ${lineA}; double-check whether these rows exercise distinct inputs or assertions`,
      source: "tscheck:intra-table-duplicate-row",
      severity: "advisory",
      symbol: `table-row:${tf.file}:${tf.name}:${sig}`,
      value: 1,
    });
  }
  return hits;
}

function collectIntraTableDuplicateRows(testFuncs, fileArrayVarsByMod, reportedAll, unwrap) {
  const findings = [];
  for (const tf of testFuncs) {
    if (!reportedAll.has(tf.file)) continue;
    const tables = collectTestTables(tf, fileArrayVarsByMod.get(tf.mod) || new Map(), unwrap);
    for (const { arr } of tables) findings.push(...findDuplicateRowsInTable(tf, arr, unwrap));
  }
  return findings;
}

function unwrapAwaitCall(expr, unwrap) {
  let cur = unwrap(expr);
  while (cur && ts.isAwaitExpression(cur)) cur = unwrap(cur.expression);
  return cur && (ts.isCallExpression(cur) || ts.isNewExpression(cur)) ? cur : null;
}

function countDiscardedBindingSlots(elements) {
  let discarded = 0;
  for (const el of elements) {
    if (ts.isOmittedExpression(el)) { discarded++; continue; }
    if (ts.isBindingElement(el) && ts.isIdentifier(el.name) && el.name.text.startsWith("_")) discarded++;
    if (ts.isIdentifier(el) && el.text.startsWith("_")) discarded++;
  }
  return discarded;
}

function isProdCallTarget(call, mod, corpus, prodById, prodMethodNames, deps) {
  const resolved = deps.resolveCallee(call.expression, mod, corpus);
  if (resolved && prodById.has(resolved)) return true;
  if (ts.isPropertyAccessExpression(call.expression)) {
    const m = call.expression.name.text;
    if (prodMethodNames.has(m) && !BUILTIN_METHODS.has(m)) return true;
  }
  return false;
}

function evalWeakDestructuring(node, elements, rhs, ctx) {
  if (elements.length < 3) return null;
  const discarded = countDiscardedBindingSlots(elements);
  if (discarded < 2) return null;
  const call = unwrapAwaitCall(rhs, ctx.deps.unwrapTsExpr);
  if (!call || !isProdCallTarget(call, ctx.tf.mod, ctx.corpus, ctx.prodById, ctx.prodMethodNames, ctx.deps)) return null;
  const calleeName = ctx.deps.tsCalleeName(call.expression) || "call";
  return {
    file: ctx.tf.file,
    line: lineOf(node, ctx.tf.mod.sourceFile),
    rule: "weak-test-assertion",
    message: `test ${ctx.tf.name} discards ${discarded} return values of ${calleeName} with blank identifiers; assert observable outputs or use a focused helper`,
    source: "tscheck:weak-test-assertion",
    severity: "error",
    symbol: `${ctx.tf.name}:${calleeName}`,
    value: 1,
  };
}

function collectWeakTestAssertions(testFuncs, prodById, prodMethodNames, corpus, reportedAll, deps) {
  const findings = [];
  for (const tf of testFuncs) {
    if (!reportedAll.has(tf.file) || !tf.fnNode.body) continue;
    const ctx = { tf, corpus, prodById, prodMethodNames, deps };
    const walk = (n) => {
      if (ts.isVariableDeclaration(n) && ts.isArrayBindingPattern(n.name) && n.initializer) {
        const hit = evalWeakDestructuring(n, n.name.elements, n.initializer, ctx);
        if (hit) findings.push(hit);
      } else if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isArrayLiteralExpression(n.left)) {
        const hit = evalWeakDestructuring(n, n.left.elements, n.right, ctx);
        if (hit) findings.push(hit);
      }
      ts.forEachChild(n, walk);
    };
    walk(tf.fnNode.body);
  }
  return findings;
}

function isMockSetupCall(call) {
  if (!ts.isPropertyAccessExpression(call.expression)) return false;
  const prop = call.expression.name.text;
  if (MOCK_METHOD_NAMES.has(prop)) return true;
  if (prop === "fn" && ts.isIdentifier(call.expression.expression) && MOCK_FACTORY_BASES.has(call.expression.expression.text)) {
    return true;
  }
  return false;
}

function testCallsProdClassOrMethod(tf, prodClassIds, prodMethodNames, corpus, deps) {
  let found = false;
  const walk = (n) => {
    if (found) return;
    if (ts.isNewExpression(n)) {
      const resolved = deps.resolveCallee(n.expression, tf.mod, corpus);
      if (resolved && prodClassIds.has(resolved)) { found = true; return; }
    }
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const m = n.expression.name.text;
      if (prodMethodNames.has(m) && !BUILTIN_METHODS.has(m) && !MOCK_METHOD_NAMES.has(m)) { found = true; return; }
    }
    ts.forEachChild(n, walk);
  };
  if (tf.fnNode.body) walk(tf.fnNode.body);
  return found;
}

function collectTautologicalMockMatrices(testFuncs, prodClassIds, prodMethodNames, corpus, reportedAll, deps) {
  const findings = [];
  for (const tf of testFuncs) {
    if (!reportedAll.has(tf.file) || !tf.fnNode.body || tf.prodCallees.size > 0) continue;
    if (testCallsProdClassOrMethod(tf, prodClassIds, prodMethodNames, corpus, deps)) continue;
    let mockCount = 0;
    const walk = (n) => {
      if (ts.isCallExpression(n) && isMockSetupCall(n)) mockCount++;
      ts.forEachChild(n, walk);
    };
    walk(tf.fnNode.body);
    if (mockCount >= 3) {
      findings.push({
        file: tf.file,
        line: tf.line,
        rule: "tautological-mock-matrix",
        message: `test ${tf.name} (${tf.file}) configures ${mockCount} mock expectations without calling real in-unit production logic; double-check whether this test only echoes mock setup`,
        source: "tscheck:tautological-mock-matrix",
        severity: "advisory",
        symbol: `${tf.file}:${tf.name}`,
        value: 1,
      });
    }
  }
  return findings;
}

function isErrorPropAssignment(prop, unwrap) {
  const key = propKeyName(prop.name);
  if (!key) return false;
  const val = unwrap(prop.initializer);
  if (!val) return false;
  if (E2E_BOOL_ERR_KEYS.has(key) && val.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (E2E_STR_ERR_KEYS.has(key) && (ts.isStringLiteral(val) || ts.isNoSubstitutionTemplateLiteral(val)) && val.text.length > 0) {
    return true;
  }
  return false;
}

function isRejectsToThrowCall(call) {
  if (!ts.isPropertyAccessExpression(call.expression)) return false;
  const name = call.expression.name.text;
  if (name !== "toThrow" && name !== "toThrowError") return false;
  const recv = call.expression.expression;
  return ts.isPropertyAccessExpression(recv) && recv.name.text === "rejects";
}

function isErrorTableRow(el, unwrap) {
  let hit = false;
  const walk = (n) => {
    if (hit) return;
    if (ts.isNumericLiteral(n) && E2E_ERR_CODES.has(Number(n.text))) { hit = true; return; }
    if (ts.isIdentifier(n) && E2E_ERR_IDENTS.has(n.text)) { hit = true; return; }
    if (ts.isPropertyAssignment(n) && isErrorPropAssignment(n, unwrap)) { hit = true; return; }
    if (ts.isCallExpression(n) && isRejectsToThrowCall(n)) { hit = true; return; }
    ts.forEachChild(n, walk);
  };
  walk(el);
  return hit;
}

function hasUnconditionalThrowAssert(body) {
  if (!body) return false;
  let found = false;
  const walk = (n) => {
    if (found || ts.isIfStatement(n) || ts.isConditionalExpression(n)) return;
    if (ts.isCallExpression(n) && isRejectsToThrowCall(n)) { found = true; return; }
    ts.forEachChild(n, walk);
  };
  walk(body);
  return found;
}

function countE2eTableErrorRows(arr, loopBody, unwrap) {
  if (hasUnconditionalThrowAssert(loopBody)) return arr.elements.length;
  let errRows = 0;
  for (const el of arr.elements) if (isErrorTableRow(el, unwrap)) errRows++;
  return errRows;
}

function collectE2eErrorMatrices(testFuncs, fileArrayVarsByMod, reportedAll, unwrap) {
  const findings = [];
  for (const tf of testFuncs) {
    if (!reportedAll.has(tf.file) || !E2E_PATH_RE.test(tf.mod.relFile.replace(/\\/g, "/"))) continue;
    const tables = collectTestTables(tf, fileArrayVarsByMod.get(tf.mod) || new Map(), unwrap);
    let maxErrRows = 0;
    for (const { arr, loopBody } of tables) {
      const errRows = countE2eTableErrorRows(arr, loopBody, unwrap);
      if (errRows > maxErrRows) maxErrRows = errRows;
    }
    if (maxErrRows >= 4) {
      findings.push({
        file: tf.file,
        line: tf.line,
        rule: "e2e-error-matrix",
        message: `E2E test ${tf.name} (${tf.file}) sweeps ${maxErrRows} error/4xx cases (max 3 representative E2E failure modes); double-check whether exhaustive validation matrices belong in unit or integration tests`,
        source: "tscheck:e2e-error-matrix",
        severity: "advisory",
        symbol: `${tf.file}:${tf.name}`,
        value: 1,
      });
    }
  }
  return findings;
}

function isHardcodedUserPath(text, isTest, isWholeLiteral) {
  if (!text || text.includes("://")) return false;
  if (MAC_HOME_RE.test(text) || LINUX_HOME_RE.test(text) || WIN_HOME_RE.test(text)) return true;
  if (!isTest && isWholeLiteral && TILDE_HOME_RE.test(text)) return true;
  return false;
}

function isModuleSpecifierCall(call) {
  if (ts.isIdentifier(call.expression) && call.expression.text === "require") return true;
  return call.expression.kind === ts.SyntaxKind.ImportKeyword;
}

function collectHardcodedPaths(reportedModules, stripUnit, deps) {
  const findings = [];
  for (const mod of reportedModules) {
    const sf = mod.sourceFile;
    if (/Code generated[\s\S]*DO NOT EDIT/.test(sf.text.slice(0, 200))) continue;
    const file = stripUnit(mod.relFile);
    const isTest = deps.isTestFile(mod.relFile);
    for (const stmt of sf.statements) {
      if (ts.isImportDeclaration(stmt) || ts.isExportDeclaration(stmt)) continue;
      const rawOwner = deps.tsStmtOwner(stmt);
      const owner = rawOwner === "module" ? file : rawOwner;
      const walk = (n) => {
        if (ts.isCallExpression(n) && isModuleSpecifierCall(n)) return;
        const isWhole = ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n);
        const isTplPart = ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n);
        if (isWhole || isTplPart) {
          if (isHardcodedUserPath(n.text, isTest, isWhole)) {
            findings.push({
              file,
              line: lineOf(n, sf),
              rule: "no-hardcoded-path",
              message: `hardcoded user/home path ${JSON.stringify(n.text)} in ${owner}; use $HOME / os.UserHomeDir / Path.home() / os.homedir(), config/env variables, temp dirs, or relative paths`,
              source: "tscheck:no-hardcoded-path",
              severity: "error",
              symbol: owner,
              value: 1,
            });
          }
          return;
        }
        ts.forEachChild(n, walk);
      };
      walk(stmt);
    }
  }
  return findings;
}

function buildProdSymbolSets(modules, prodById, isTestFile) {
  const prodClassIds = new Set();
  const prodMethodNames = new Set();
  for (const mod of modules) {
    if (isTestFile(mod.relFile)) continue;
    for (const decl of mod.declarations) {
      if (decl.kind === "class") prodClassIds.add(`${mod.relFile}#${decl.qualified}`);
    }
  }
  for (const fn of prodById.values()) {
    if (fn.name.includes(".")) prodMethodNames.add(fn.name.split(".").pop());
  }
  return { prodClassIds, prodMethodNames };
}

function collectIter2RuleFindings(analysis, deps) {
  const { modules, reportedModules, allFunctions, corpus, stripUnit } = analysis;
  const reportedAll = new Set(reportedModules.map((m) => stripUnit(m.relFile)));
  const findings = [...collectHardcodedPaths(reportedModules, stripUnit, deps)];
  const testMods = modules.filter((m) => deps.isTestFile(m.relFile));
  if (testMods.length === 0) return findings;
  const graph = deps.buildTsProdCallGraph(allFunctions);
  const { prodClassIds, prodMethodNames } = buildProdSymbolSets(modules, graph.prodById, deps.isTestFile);
  const testFuncs = [];
  const fileArrayVarsByMod = new Map();
  for (const mod of testMods) {
    const arrVars = new Map();
    collectArrayVars(mod.sourceFile, arrVars, deps.unwrapTsExpr);
    fileArrayVarsByMod.set(mod, arrVars);
    testFuncs.push(...deps.collectModTestFuncs(mod, corpus, graph.prodById, stripUnit));
  }
  if (testFuncs.length === 0) return findings;
  findings.push(
    ...collectDuplicateStandaloneTests(testFuncs, graph.prodById, reportedAll, deps),
    ...collectIntraTableDuplicateRows(testFuncs, fileArrayVarsByMod, reportedAll, deps.unwrapTsExpr),
    ...collectWeakTestAssertions(testFuncs, graph.prodById, prodMethodNames, corpus, reportedAll, deps),
    ...collectTautologicalMockMatrices(testFuncs, prodClassIds, prodMethodNames, corpus, reportedAll, deps),
    ...collectE2eErrorMatrices(testFuncs, fileArrayVarsByMod, reportedAll, deps.unwrapTsExpr),
  );
  return findings;
}

module.exports = { collectIter2RuleFindings };
