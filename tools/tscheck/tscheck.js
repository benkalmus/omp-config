#!/usr/bin/env node
"use strict";
/** Deterministic TypeScript/JavaScript analyzer matching the quality harness report schema. */
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const ts = require("typescript");
const { collectIter2RuleFindings } = require("./test_layer_rules");

const VERSION = "1.0.0";
const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const commandStarted = Date.now()
const elapsedMs = () => Date.now() - commandStarted;
const IGNORE_DIRS = new Set([
  ".git", "node_modules", "vendor", "dist", "build", "out", ".next", "coverage",
  ".cache", ".turbo", ".parcel-cache", ".vercel", ".svelte-kit", "testdata", "__pycache__",
]);
const RESOLVE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const TEST_FILE_RE = /(^|[/.])(test|spec|__tests__)([/.]|$)|\.(test|spec)\.[cm]?[jt]sx?$/i;
const DI_DECORATORS = new Set([
  "Injectable", "Inject", "Optional", "Host", "Self", "SkipSelf", "Component", "Service", "Module",
  "Directive", "Pipe", "NgModule", "Entity", "Schema", "Table", "Column", "ObjectType", "Field",
  "Serialize", "Serializable", "JsonObject", "JsonProperty", "Type", "Expose", "Transform",
  "ApiModel", "ApiProperty", "Decorator", "Singleton", "Transient", "Scoped",
]);

function isTestFile(relPath) {
  const normalized = relPath.replace(/\\/g, "/");
  const base = normalized.split("/").pop() || "";
  return TEST_FILE_RE.test(normalized) || /^(test|spec)[-.]/i.test(base) || /\.(test|spec)\./.test(base);
}

function parseScriptKind(fileName) {
  const ext = path.extname(fileName).toLowerCase();
  switch (ext) {
    case ".tsx": return ts.ScriptKind.TSX;
    case ".jsx": return ts.ScriptKind.JSX;
    case ".js": case ".mjs": case ".cjs": return ts.ScriptKind.JS;
    default: return ts.ScriptKind.TS;
  }
}

function isGeneratedDeclaration(fileName, sourceText) {
  if (!fileName.endsWith(".d.ts")) return false;
  const head = sourceText.slice(0, 2048);
  return /@generated|@automatically generated|auto-generated|Code generated .* DO NOT EDIT/i.test(head);
}

function readDirEntries(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function isSkippableDir(name) {
  return IGNORE_DIRS.has(name) || name.startsWith(".");
}

function isSourceFileEntry(entry) {
  if (!entry.isFile()) return false;
  return SOURCE_EXTENSIONS.includes(path.extname(entry.name).toLowerCase());
}

function walkSourceFiles(rootDir, timeoutMs = 0) {
  const files = [];
  const stack = [rootDir];
  while (stack.length) {
    checkAnalysisTimeout(timeoutMs);
    const current = stack.pop();
    for (const entry of readDirEntries(current)) {
      checkAnalysisTimeout(timeoutMs);
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (!isSkippableDir(entry.name)) stack.push(full);
        continue;
      }
      if (isSourceFileEntry(entry)) files.push(full);
    }
  }
  return files.sort();
}

function loadProjectConfig(dir) {
  for (const name of ["tsconfig.json", "jsconfig.json"]) {
    const full = path.join(dir, name);
    if (!fs.existsSync(full)) continue;
    try {
      const raw = fs.readFileSync(full, "utf8");
      const parsed = ts.parseConfigFileTextToJson(full, raw);
      const config = parsed.config || {};
      const options = config.compilerOptions || {};
      return {
        configFile: full,
        baseUrl: options.baseUrl ? path.resolve(dir, options.baseUrl) : null,
        paths: options.paths || {},
      };
    } catch {
      return { configFile: full, baseUrl: null, paths: {} };
    }
  }
  return { configFile: null, baseUrl: null, paths: {} };
}

function toPosix(p) {
  return p.replace(/\\/g, "/");
}

function relativeSpecifierTries(specifier, fromFile) {
  const base = path.resolve(path.dirname(fromFile), specifier);
  const tries = [base];
  for (const ext of RESOLVE_EXTENSIONS) tries.push(base + ext);
  for (const ext of RESOLVE_EXTENSIONS) tries.push(path.join(base, "index" + ext));
  return tries;
}

function exactPathPatternTries(dir, baseUrl, targets) {
  const tries = [];
  for (const target of targets) {
    tries.push(baseUrl ? path.resolve(baseUrl, target) : path.resolve(dir, target));
  }
  return tries;
}

function starPathPatternTries(specifier, dir, baseUrl, pattern, star, targets) {
  const prefix = pattern.slice(0, star);
  const suffix = pattern.slice(star + 1);
  if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix)) return [];
  const captured = specifier.slice(prefix.length, specifier.length - suffix.length);
  const tries = [];
  for (const target of targets) {
    tries.push(path.resolve(baseUrl || dir, target.replace("*", captured)));
  }
  return tries;
}

function pathsPatternTries(specifier, dir, config) {
  const paths = config.paths || {};
  const baseUrl = config.baseUrl;
  const tries = [];
  for (const pattern of Object.keys(paths)) {
    const star = pattern.indexOf("*");
    const targets = paths[pattern] || [];
    if (star === -1) {
      if (specifier === pattern) tries.push(...exactPathPatternTries(dir, baseUrl, targets));
      continue;
    }
    tries.push(...starPathPatternTries(specifier, dir, baseUrl, pattern, star, targets));
  }
  return tries;
}

function baseUrlTries(specifier, config) {
  if (!config.baseUrl) return [];
  const tries = [path.resolve(config.baseUrl, specifier)];
  for (const ext of RESOLVE_EXTENSIONS) tries.push(path.resolve(config.baseUrl, specifier) + ext);
  return tries;
}

function specifierTries(specifier, fromFile, dir, config) {
  if (specifier.startsWith(".")) return relativeSpecifierTries(specifier, fromFile);
  return [...pathsPatternTries(specifier, dir, config), ...baseUrlTries(specifier, config)];
}

function fileVariants(candidate) {
  const variants = [candidate];
  for (const ext of RESOLVE_EXTENSIONS) variants.push(candidate + ext);
  for (const ext of RESOLVE_EXTENSIONS) variants.push(path.join(candidate, "index" + ext));
  return variants;
}

function resolveModuleSpecifier(specifier, fromFile, dir, fileSet, config) {
  for (const candidate of specifierTries(specifier, fromFile, dir, config)) {
    for (const variant of fileVariants(candidate)) {
      const normalized = toPosix(path.normalize(variant));
      if (fileSet.has(normalized)) return normalized;
    }
  }
  return null;
}

function createModuleInfo(file, relFile, sourceText, sourceFile) {
  return {
    file,
    relFile,
    sourceText,
    sourceFile,
    declarations: [], // { name, kind, node, qualified, exported }
    exportNames: new Set(), // exported external names
    localToExported: new Map(), // local name -> exported name
    exportStars: [], // module specifiers
    exportEquals: null,
    imports: [], // { local, specifier, imported, namespace, isDefault, isNamespace }
    moduleExportsObject: false,
    issuesGenerated: false,
  };
}

function hasExportBoundary(mod) {
  return mod.exportNames.size > 0 || mod.moduleExportsObject ||
    mod.exportStars.length > 0 || mod.localToExported.size > 0;
}

function isFunctionLike(node) {
  return ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) || ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node) ||
    ts.isConstructorDeclaration(node);
}

function functionName(node) {
  if (node.name && ts.isIdentifier(node.name)) return node.name.text;
  return null;
}

function scriptKindOf(relFile) {
  const ext = path.extname(relFile).toLowerCase();
  if (ext === ".tsx" || ext === ".jsx") return "jsx";
  return "ts";
}

function isDeclarationExported(node) {
  if (!node.modifiers) return false;
  return node.modifiers.some((m) => m.kind === ts.SyntaxKind.ExportKeyword || m.kind === ts.SyntaxKind.DefaultKeyword);
}

function hasDefaultModifier(node) {
  return !!node.modifiers && node.modifiers.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
}

function decoratorNames(node) {
  const names = [];
  const modifiers = ts.canHaveDecorators(node) ? ts.getDecorators(node) : undefined;
  if (!modifiers) return names;
  for (const dec of modifiers) {
    let expr = dec.expression;
    if (ts.isCallExpression(expr)) expr = expr.expression;
    if (ts.isIdentifier(expr)) names.push(expr.text);
    else if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.name)) names.push(expr.name.text);
  }
  return names;
}

function dottedName(node) {
  if (!node) return null;
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) {
    const prefix = dottedName(node.expression);
    return prefix ? `${prefix}.${node.name.text}` : node.name.text;
  }
  if (ts.isCallExpression(node)) return dottedName(node.expression);
  return null;
}

function addModuleDecl(mod, name, kind, node, qualified) {
  if (!name) return;
  mod.declarations.push({ name, kind, node, qualified: qualified || name, exported: isDeclarationExported(node) });
}

function isClassMemberFunctionLike(member) {
  return ts.isMethodDeclaration(member) || ts.isGetAccessorDeclaration(member) ||
    ts.isSetAccessorDeclaration(member) || ts.isConstructorDeclaration(member);
}

function addClassMemberDecls(mod, node) {
  for (const member of node.members) {
    if (!isClassMemberFunctionLike(member)) continue;
    const mname = member.kind === ts.SyntaxKind.Constructor ? "constructor" : functionName(member);
    const cls = functionName(node) || "default";
    addModuleDecl(mod, mname, "method", member, `${cls}.${mname}`);
  }
}

function isFunctionInitializer(init) {
  return !!init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init));
}

function addObjectBindingDecls(mod, node, pattern) {
  for (const el of pattern.elements) {
    if (ts.isIdentifier(el.name)) addModuleDecl(mod, el.name.text, "const", node);
  }
}

function addVariableStatementDecls(mod, node) {
  for (const decl of node.declarationList.declarations) {
    if (ts.isIdentifier(decl.name)) {
      addModuleDecl(mod, decl.name.text, isFunctionInitializer(decl.initializer) ? "function" : "const", node);
      continue;
    }
    if (ts.isObjectBindingPattern(decl.name)) addObjectBindingDecls(mod, node, decl.name);
  }
}

function addImportDeclaration(mod, node) {
  if (!ts.isStringLiteral(node.moduleSpecifier) || !node.importClause) return;
  const specifier = node.moduleSpecifier.text;
  const clause = node.importClause;
  if (clause.name) mod.imports.push({ local: clause.name.text, specifier, imported: "default", isDefault: true, isNamespace: false });
  const nb = clause.namedBindings;
  if (!nb) return;
  if (ts.isNamespaceImport(nb)) {
    mod.imports.push({ local: nb.name.text, specifier, imported: "*", isDefault: false, isNamespace: true });
    return;
  }
  if (ts.isNamedImports(nb)) {
    for (const el of nb.elements) {
      mod.imports.push({ local: el.name.text, specifier, imported: el.propertyName ? el.propertyName.text : el.name.text, isDefault: false, isNamespace: false });
    }
  }
}

function addNamedExports(mod, clause, specifier) {
  for (const el of clause.elements) {
    const exported = el.name.text;
    const local = el.propertyName ? el.propertyName.text : el.name.text;
    mod.exportNames.add(exported);
    if (!specifier) mod.localToExported.set(local, exported);
    else mod.exportNames.add(exported);
  }
}

function addExportDeclaration(mod, node) {
  const specifier = node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier) ? node.moduleSpecifier.text : null;
  const clause = node.exportClause;
  if (clause && ts.isNamedExports(clause)) {
    addNamedExports(mod, clause, specifier);
    return;
  }
  if (!clause && specifier) {
    mod.exportStars.push(specifier);
    return;
  }
  if (clause && ts.isNamespaceExport(clause)) mod.exportNames.add(clause.name.text);
}

function collectObjectExportLiteral(mod, target) {
  for (const prop of target.properties) {
    if (ts.isShorthandPropertyAssignment(prop) && ts.isIdentifier(prop.name)) mod.localToExported.set(prop.name.text, prop.name.text);
    else if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name)) {
      mod.exportNames.add(prop.name.text);
      if (ts.isIdentifier(prop.initializer)) mod.localToExported.set(prop.initializer.text, prop.name.text);
    }
  }
}

function addExportEquals(mod, target) {
  mod.exportEquals = target;
  mod.exportNames.add("export=");
  if (ts.isIdentifier(target)) {
    mod.localToExported.set(target.text, "export=");
    return;
  }
  if (ts.isObjectLiteralExpression(target)) collectObjectExportLiteral(mod, target);
}

function addDefaultExport(mod, target) {
  mod.exportNames.add("default");
  if (ts.isIdentifier(target)) mod.localToExported.set(target.text, "default");
}

function addExportAssignment(mod, node) {
  if (node.isExportEquals) {
    addExportEquals(mod, node.expression);
    return;
  }
  addDefaultExport(mod, node.expression);
}

function addWholeCjsExport(mod, rhs) {
  if (ts.isIdentifier(rhs)) {
    mod.localToExported.set(rhs.text, "export=");
    return;
  }
  if (ts.isFunctionExpression(rhs) || ts.isClassExpression(rhs)) {
    if (rhs.name) mod.localToExported.set(rhs.name.text, "export=");
    return;
  }
  if (ts.isObjectLiteralExpression(rhs)) collectObjectExportLiteral(mod, rhs);
}

// CommonJS: exports.foo = ..., module.exports = ..., module.exports.foo = ...
function addCommonJsExport(mod, node) {
  const expr = node.expression;
  if (!ts.isBinaryExpression(expr) || expr.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return;
  const target = cjsExportTarget(expr.left);
  if (!target) return;
  mod.moduleExportsObject = true;
  if (target.kind === "whole") {
    mod.exportNames.add("export=");
    addWholeCjsExport(mod, expr.right);
    return;
  }
  mod.exportNames.add(target.name);
  if (ts.isIdentifier(expr.right)) mod.localToExported.set(expr.right.text, target.name);
}

const TOP_DECL_KINDS = new Map([
  [ts.SyntaxKind.FunctionDeclaration, "function"],
  [ts.SyntaxKind.InterfaceDeclaration, "interface"],
  [ts.SyntaxKind.TypeAliasDeclaration, "type"],
  [ts.SyntaxKind.EnumDeclaration, "enum"],
  [ts.SyntaxKind.ModuleDeclaration, "namespace"],
]);

function visitTopStatement(mod, node) {
  const declKind = TOP_DECL_KINDS.get(node.kind);
  if (declKind) {
    addModuleDecl(mod, functionName(node), declKind, node);
    return;
  }
  if (ts.isClassDeclaration(node)) {
    addModuleDecl(mod, functionName(node), "class", node);
    addClassMemberDecls(mod, node);
    return;
  }
  if (ts.isVariableStatement(node)) { addVariableStatementDecls(mod, node); return; }
  if (ts.isImportDeclaration(node)) { addImportDeclaration(mod, node); return; }
  if (ts.isExportDeclaration(node)) { addExportDeclaration(mod, node); return; }
  if (ts.isExportAssignment(node)) { addExportAssignment(mod, node); return; }
  if (ts.isExpressionStatement(node)) addCommonJsExport(mod, node);
}

function requireSpecifier(initializer) {
  if (!initializer || !ts.isCallExpression(initializer)) return null;
  const callee = initializer.expression;
  if (!ts.isIdentifier(callee) || callee.text !== "require") return null;
  const arg = initializer.arguments[0];
  return arg && ts.isStringLiteral(arg) ? arg.text : null;
}

function addRequireImport(mod, decl) {
  const specifier = requireSpecifier(decl.initializer);
  if (!specifier) return;
  if (ts.isIdentifier(decl.name)) {
    mod.imports.push({ local: decl.name.text, specifier, imported: "*", isDefault: false, isNamespace: true });
    return;
  }
  if (!ts.isObjectBindingPattern(decl.name)) return;
  for (const el of decl.name.elements) {
    if (!ts.isIdentifier(el.name)) continue;
    const imported = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text;
    mod.imports.push({ local: el.name.text, specifier, imported, isDefault: false, isNamespace: false });
  }
}

function addRequireImports(mod, sf) {
  for (const statement of sf.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const decl of statement.declarationList.declarations) addRequireImport(mod, decl);
  }
}

// declarations marked exported by modifiers land in exportNames via localToExported
function markModifierExports(mod) {
  for (const decl of mod.declarations) {
    if (decl.exported && decl.kind !== "method") {
      const external = hasDefaultModifier(decl.node) ? "default" : decl.name;
      mod.localToExported.set(decl.name, external);
    }
  }
  for (const external of mod.localToExported.values()) mod.exportNames.add(external);
}

function collectModule(file, relFile, sourceText, sourceFile) {
  const mod = createModuleInfo(file, relFile, sourceText, sourceFile);
  const sf = sourceFile;
  for (const statement of sf.statements) visitTopStatement(mod, statement);
  addRequireImports(mod, sf);
  markModifierExports(mod);
  return mod;
}

function isModuleExportsExpr(expr) {
  return ts.isPropertyAccessExpression(expr) &&
    ts.isIdentifier(expr.expression) && expr.expression.text === "module" &&
    ts.isIdentifier(expr.name) && expr.name.text === "exports";
}

function cjsExportTarget(lhs) {
  if (ts.isIdentifier(lhs) && lhs.text === "exports") return { kind: "whole" };
  if (isModuleExportsExpr(lhs)) return { kind: "whole" };
  if (!ts.isPropertyAccessExpression(lhs)) return null;
  const inner = lhs.expression;
  if ((ts.isIdentifier(inner) && inner.text === "exports") || isModuleExportsExpr(inner)) {
    return { kind: "named", name: lhs.name.text };
  }
  return null;
}

function mergeExportStars(mod, targetMod) {
  let changed = false;
  for (const name of targetMod.exportNames) {
    if (name === "default") continue;
    if (!mod.exportNames.has(name)) {
      mod.exportNames.add(name);
      changed = true;
    }
  }
  return changed;
}

function resolveExportStarsForModule(mod, modules, dir, fileSet, config) {
  let changed = true;
  let guard = 0;
  while (changed && guard++ < 10) {
    changed = false;
    for (const specifier of mod.exportStars) {
      const target = resolveModuleSpecifier(specifier, mod.file, dir, fileSet, config);
      if (!target) continue;
      const targetMod = modules.find((m) => toPosix(m.file) === target);
      if (!targetMod) continue;
      if (mergeExportStars(mod, targetMod)) changed = true;
    }
  }
}

function resolveExportStars(modules, dir, fileSet, config) {
  for (const mod of modules) resolveExportStarsForModule(mod, modules, dir, fileSet, config);
}

function walkChildren(node, fn) {
  node.forEachChild((child) => {
    fn(child);
    walkChildren(child, fn);
  });
}

const CYCLOMATIC_BRANCH_KINDS = new Set([
  ts.SyntaxKind.IfStatement,
  ts.SyntaxKind.ForStatement,
  ts.SyntaxKind.ForOfStatement,
  ts.SyntaxKind.ForInStatement,
  ts.SyntaxKind.WhileStatement,
  ts.SyntaxKind.DoStatement,
  ts.SyntaxKind.ConditionalExpression,
  ts.SyntaxKind.CaseClause,
  ts.SyntaxKind.CatchClause,
]);

function cyclomaticIncrement(node) {
  if (CYCLOMATIC_BRANCH_KINDS.has(node.kind)) return 1;
  if (node.kind !== ts.SyntaxKind.BinaryExpression) return 0;
  const op = node.operatorToken.kind;
  if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) return 1;
  return 0;
}

function countCyclomatic(fnNode) {
  let score = 1;
  const visit = (node) => {
    if (isFunctionLike(node) && node !== fnNode) return;
    score += cyclomaticIncrement(node);
    node.forEachChild(visit);
  };
  fnNode.forEachChild(visit);
  return score;
}

function cognitiveExprCost(expr, nesting) {
  if (!expr) return 0;
  if (ts.isBinaryExpression(expr)) {
    const op = expr.operatorToken.kind;
    if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
      return 1 + cognitiveExprCost(expr.left, nesting) + cognitiveExprCost(expr.right, nesting);
    }
  }
  if (ts.isConditionalExpression(expr)) {
    let cost = 1 + nesting + cognitiveExprCost(expr.condition, nesting);
    cost += cognitiveExprCost(expr.whenTrue, nesting + 1);
    cost += cognitiveExprCost(expr.whenFalse, nesting + 1);
    return cost;
  }
  if (isFunctionLike(expr)) return 0;
  let cost = 0;
  expr.forEachChild((child) => {
    if (child && child.kind !== undefined) cost += cognitiveExprCost(child, nesting);
  });
  return cost;
}

function cognitiveIfCost(stmt, nesting) {
  let cost = 1 + nesting + cognitiveExprCost(stmt.expression, nesting);
  cost += cognitiveStmtCost(stmt.thenStatement, nesting + 1);
  const elseStmt = stmt.elseStatement;
  if (elseStmt && ts.isIfStatement(elseStmt)) return cost + cognitiveStmtCost(elseStmt, nesting);
  if (elseStmt) return cost + 1 + cognitiveStmtCost(elseStmt, nesting + 1);
  return cost;
}

function isLoopStatement(stmt) {
  return ts.isForStatement(stmt) || ts.isForOfStatement(stmt) || ts.isForInStatement(stmt) ||
    ts.isWhileStatement(stmt) || ts.isDoStatement(stmt);
}

function cognitiveLoopCost(stmt, nesting) {
  let cost = 1 + nesting;
  if (ts.isWhileStatement(stmt) || ts.isDoStatement(stmt)) cost += cognitiveExprCost(stmt.expression, nesting);
  else if (stmt.expression) cost += cognitiveExprCost(stmt.expression, nesting);
  else if (stmt.initializer) cost += cognitiveExprCost(stmt.initializer, nesting);
  cost += cognitiveStmtCost(stmt.statement, nesting + 1);
  return cost;
}

function cognitiveSwitchCost(stmt, nesting) {
  let cost = cognitiveExprCost(stmt.expression, nesting);
  for (const clause of stmt.caseBlock.clauses) {
    if (ts.isCaseClause(clause)) cost += 1 + nesting;
    for (const child of clause.statements) cost += cognitiveStmtCost(child, nesting + 1);
  }
  return cost;
}

function cognitiveTryCost(stmt, nesting) {
  let cost = cognitiveStmtCost(stmt.tryBlock, nesting + 1);
  if (stmt.catchClause) cost += 1 + nesting + cognitiveStmtCost(stmt.catchClause.block, nesting + 1);
  if (stmt.finallyBlock) cost += cognitiveStmtCost(stmt.finallyBlock, nesting);
  return cost;
}

const COGNITIVE_STMT_COST = new Map([
  [ts.SyntaxKind.IfStatement, cognitiveIfCost],
  [ts.SyntaxKind.ForStatement, cognitiveLoopCost],
  [ts.SyntaxKind.ForInStatement, cognitiveLoopCost],
  [ts.SyntaxKind.ForOfStatement, cognitiveLoopCost],
  [ts.SyntaxKind.WhileStatement, cognitiveLoopCost],
  [ts.SyntaxKind.DoStatement, cognitiveLoopCost],
  [ts.SyntaxKind.SwitchStatement, cognitiveSwitchCost],
  [ts.SyntaxKind.TryStatement, cognitiveTryCost],
  [ts.SyntaxKind.WithStatement, (stmt, nesting) => cognitiveStmtCost(stmt.statement, nesting)],
]);

function cognitiveStmtCost(stmt, nesting) {
  if (!stmt || isFunctionLike(stmt)) return 0;
  if (ts.isBlock(stmt) || ts.isModuleBlock(stmt)) {
    let total = 0;
    for (const child of stmt.statements) total += cognitiveStmtCost(child, nesting);
    return total;
  }
  const handler = COGNITIVE_STMT_COST.get(stmt.kind);
  if (handler) return handler(stmt, nesting);
  let cost = 0;
  stmt.forEachChild((child) => {
    if (!child) return;
    if (ts.isStatement(child) || ts.isBlock(child)) cost += cognitiveStmtCost(child, nesting);
    else cost += cognitiveExprCost(child, nesting);
  });
  return cost;
}

function isNestingStatement(node) {
  return ts.isIfStatement(node) || isLoopStatement(node) ||
    ts.isSwitchStatement(node) || ts.isCatchClause(node);
}

function measureCognitiveDepth(node, fnNode, state, depth) {
  if (isFunctionLike(node) && node !== fnNode) return;
  if (isNestingStatement(node)) {
    depth += 1;
    if (depth > state.maxNesting) state.maxNesting = depth;
  }
  node.forEachChild((child) => {
    if (child) measureCognitiveDepth(child, fnNode, state, depth);
  });
}

function countCognitive(fnNode) {
  if (!fnNode.body) return { total: 0, maxNesting: 0 };
  const state = { maxNesting: 0 };
  fnNode.forEachChild((child) => {
    if (child) measureCognitiveDepth(child, fnNode, state, 0);
  });
  const body = ts.isBlock(fnNode.body) || ts.isModuleBlock(fnNode.body) ? fnNode.body : fnNode;
  const total = cognitiveStmtCost(body, 0);
  return { total, maxNesting: state.maxNesting };
}

function countParams(fnNode) {
  const params = fnNode.parameters || [];
  let count = 0;
  for (const param of params) {
    if (ts.isObjectBindingPattern(param.name) || ts.isArrayBindingPattern(param.name)) {
      count += param.name.elements ? param.name.elements.length : 1;
    } else {
      count += 1;
    }
  }
  // constructor(private x: T) parameter properties still count once each
  return count;
}

function countClosures(fnNode) {
  let count = 0;
  const visit = (node) => {
    if (isFunctionLike(node) && node !== fnNode) {
      count += 1;
      return;
    }
    node.forEachChild(visit);
  };
  fnNode.forEachChild(visit);
  return count;
}

function buildQualified(mod, decl) {
  return `${mod.relFile}#${decl.qualified}`;
}

function collectNameOccurrences(modules) {
  const counts = new Map();
  const byName = new Map();
  const bump = (name, node, mod) => {
    counts.set(name, (counts.get(name) || 0) + 1);
    const list = byName.get(name) || [];
    list.push({ mod, node });
    byName.set(name, list);
  };
  for (const mod of modules) {
    const visit = (node) => {
      if (ts.isIdentifier(node)) {
        bump(node.text, node, mod);
      } else if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.name)) {
        bump(node.name.text, node.name, mod);
      }
      node.forEachChild(visit);
    };
    visit(mod.sourceFile);
  }
  return { counts, byName };
}

function declarationNameNode(fnNode) {
  if (fnNode.name) return fnNode.name;
  const parent = fnNode.parent;
  if (parent && (ts.isVariableDeclaration(parent) || ts.isPropertyDeclaration(parent) || ts.isBindingElement(parent))) {
    return parent.name;
  }
  return null;
}

function countWrapperRefs(mod, name, fnNode, occurrences) {
  let count = 0;
  const declNode = declarationNameNode(fnNode);
  const start = fnNode.getStart();
  const end = fnNode.getEnd();
  for (const occ of occurrences.get(name) || []) {
    if (occ.node === declNode && occ.mod === mod) continue;
    if (occ.mod === mod) {
      const occStart = occ.node.getStart();
      const occEnd = occ.node.getEnd();
      if (occStart >= start && occEnd <= end) continue;
    }
    count += 1;
  }
  return count;
}

function buildCorpusIndex(modules) {
  const byName = new Map(); // bare name -> [qualifiedIds]
  const uniqueQualified = new Set();
  for (const mod of modules) {
    for (const decl of mod.declarations) {
      const q = buildQualified(mod, decl);
      uniqueQualified.add(q);
      const list = byName.get(decl.name) || [];
      list.push({ qualified: q, mod, decl });
      byName.set(decl.name, list);
    }
  }
  return { byName, uniqueQualified };
}

function moduleExportsSymbol(mod, localName) {
  if (mod.localToExported.has(localName)) return mod.localToExported.get(localName);
  return null;
}

function resolveModuleSymbol(targetMod, exportedName) {
  // find declaration in targetMod exported as exportedName
  for (const decl of targetMod.declarations) {
    const external = hasDefaultModifier(decl.node) ? "default" : decl.name;
    if (external === exportedName) return { mod: targetMod, decl };
    if (decl.qualified.includes(".")) continue; // methods resolved by class path only
  }
  // re-export through exportNames with direct declarations (e.g. export { x as y })
  for (const decl of targetMod.declarations) {
    const mapped = targetMod.localToExported.get(decl.name);
    if (mapped === exportedName) return { mod: targetMod, decl };
  }
  return null;
}

function findModule(modules, dir, targetRel) {
  const target = toPosix(targetRel);
  return modules.find((mod) => toPosix(mod.file) === target) || null;
}

function resolveImportReference(mod, localName, modules, dir, fileSet, config) {
  const imp = mod.imports.find((item) => item.local === localName);
  if (!imp) return null;
  const targetRel = resolveModuleSpecifier(imp.specifier, mod.file, dir, fileSet, config);
  if (!targetRel) return null;
  const targetMod = findModule(modules, dir, targetRel);
  if (!targetMod) return null;
  if (imp.isNamespace) return { mod: targetMod, namespace: true };
  const found = resolveModuleSymbol(targetMod, imp.imported);
  if (!found) return null;
  return { mod: found.mod, decl: found.decl };
}

function enclosingClass(node) {
  let current = node.parent;
  while (current) {
    if (ts.isClassDeclaration(current) || ts.isClassExpression(current)) return current;
    current = current.parent;
  }
  return null;
}

function resolveIdentifierCallee(callee, mod, corpus) {
  const local = mod.declarations.find((decl) => decl.name === callee.text && decl.kind !== "method");
  if (local) return buildQualified(mod, local);
  const imported = resolveImportReference(mod, callee.text, corpus.modules, corpus.dir, corpus.fileSet, corpus.config);
  if (imported && imported.decl) return buildQualified(imported.mod, imported.decl);
  const candidates = corpus.index.byName.get(callee.text) || [];
  const callable = candidates.filter((c) => c.decl.kind === "function" || c.decl.kind === "class");
  return callable.length === 1 ? callable[0].qualified : null;
}

// namespace import: ns.foo(); returns undefined when callee is not a namespace import
function resolveNamespaceCallee(callee, mod, corpus) {
  const nsName = callee.expression.text;
  const imp = mod.imports.find((item) => item.local === nsName);
  if (!imp || !imp.isNamespace) return undefined;
  const targetRel = resolveModuleSpecifier(imp.specifier, mod.file, corpus.dir, corpus.fileSet, corpus.config);
  const targetMod = targetRel ? findModule(corpus.modules, corpus.dir, targetRel) : null;
  if (!targetMod) return null;
  const found = resolveModuleSymbol(targetMod, callee.name.text);
  return found ? buildQualified(found.mod, found.decl) : null;
}

function resolveThisMethodCallee(callee, mod) {
  const cls = enclosingClass(callee);
  if (!cls) return null;
  const clsName = functionName(cls) || "default";
  const sibling = mod.declarations.find((decl) => decl.kind === "method" && decl.qualified === `${clsName}.${callee.name.text}`);
  return sibling ? buildQualified(mod, sibling) : null;
}

function resolvePropertyAccessCallee(callee, mod, corpus) {
  if (ts.isIdentifier(callee.expression)) {
    if (callee.expression.text === "this") return resolveThisMethodCallee(callee, mod);
    const ns = resolveNamespaceCallee(callee, mod, corpus);
    if (ns !== undefined) return ns;
    const candidates = corpus.index.byName.get(callee.name.text) || [];
    const methods = candidates.filter((c) => c.decl.kind === "method");
    return methods.length === 1 ? methods[0].qualified : null;
  }
  if (callee.expression.kind === ts.SyntaxKind.ThisKeyword) return resolveThisMethodCallee(callee, mod);
  return null;
}

function resolveCallee(callee, mod, corpus) {
  if (ts.isIdentifier(callee)) return resolveIdentifierCallee(callee, mod, corpus);
  if (ts.isPropertyAccessExpression(callee)) return resolvePropertyAccessCallee(callee, mod, corpus);
  return null;
}

function collectResolvedCallees(fnNode, mod, corpus) {
  const callees = new Set();
  const visit = (node) => {
    if (isFunctionLike(node) && node !== fnNode) return;
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const resolved = resolveCallee(node.expression, mod, corpus);
      if (resolved) callees.add(resolved);
    }
    node.forEachChild(visit);
  };
  fnNode.forEachChild(visit);
  return [...callees];
}

function computeCallDepths(functions) {
  const byId = new Map();
  for (const fn of functions) byId.set(fn.id, fn);
  const memo = new Map();
  const depth = (fn, stack) => {
    if (memo.has(fn.id)) return memo.get(fn.id);
    if (stack.has(fn.id)) return 0;
    stack.add(fn.id);
    let max = 0;
    for (const callee of fn.resolvedCallees) {
      const target = byId.get(callee);
      if (target) max = Math.max(max, depth(target, stack) + 1);
    }
    stack.delete(fn.id);
    memo.set(fn.id, max);
    return max;
  };
  for (const fn of functions) fn.callDepth = depth(fn, new Set());
}

function isJsFile(relFile) {
  const ext = path.extname(relFile).toLowerCase();
  return ext === ".js" || ext === ".jsx" || ext === ".mjs" || ext === ".cjs";
}

function isMethodPrivateInClass(memberNode) {
  if (ts.isPrivateIdentifier && memberNode.name && ts.isPrivateIdentifier(memberNode.name)) return true;
  const modifiers = memberNode.modifiers ? Array.from(memberNode.modifiers) : [];
  return modifiers.some((m) => m.kind === ts.SyntaxKind.PrivateKeyword || m.kind === ts.SyntaxKind.ProtectedKeyword);
}

function classIsExported(mod, cls) {
  const clsName = functionName(cls) || "default";
  if (isDeclarationExported(cls) || mod.localToExported.has(clsName)) return true;
  return false;
}

function declarationIsExported(mod, decl, opts) {
  const name = decl.name;
  if (decl.kind === "method") {
    if (isMethodPrivateInClass(decl.node)) return false;
    const cls = enclosingClass(decl.node);
    return cls ? classIsExported(mod, cls) : false;
  }
  if (isDeclarationExported(decl.node)) return true;
  if (mod.localToExported.has(name)) return true;
  if (!hasExportBoundary(mod) && (isJsFile(mod.relFile) || opts.underscorePrivate)) {
    return !name.startsWith("_");
  }
  return false;
}

function isConciseBodySingleCall(body, depth) {
  if (ts.isCallExpression(body)) return true;
  if (ts.isAwaitExpression(body) && body.expression && ts.isCallExpression(body.expression)) return true;
  if (isFunctionLike(body)) return isSingleCallBody(body, depth + 1);
  return false;
}

function isDirectiveStatement(stmt) {
  if (!ts.isExpressionStatement(stmt)) return false;
  if (ts.isStringLiteral(stmt.expression)) return true; // directive prologue
  if (ts.isTemplateExpression(stmt.expression)) {
    return /^[`'"]use strict[`'"]$/.test(stmt.expression.getText().trim());
  }
  return false;
}

function significantStatements(body) {
  return body.statements.filter((stmt) => !ts.isEmptyStatement(stmt) && !isDirectiveStatement(stmt));
}

function isCallOrNew(expr) {
  return ts.isCallExpression(expr) || ts.isNewExpression(expr);
}

function isReturnSingleCall(expr, depth) {
  const inner = ts.isAwaitExpression(expr) && expr.expression ? expr.expression : expr;
  if (isCallOrNew(inner)) return true;
  if (ts.isYieldExpression(expr) && expr.expression && ts.isCallExpression(expr.expression)) return true;
  if (isFunctionLike(expr)) return isSingleCallBody(expr, depth + 1);
  return false;
}

function isSingleCallBody(fnNode, depth) {
  depth = depth || 0;
  if (depth > 2) return false;
  const body = fnNode.body;
  if (!body) return false;
  if (!ts.isBlock(body)) return isConciseBodySingleCall(body, depth);
  const statements = significantStatements(body);
  if (statements.length !== 1) return false;
  const only = statements[0];
  if (ts.isReturnStatement(only) && only.expression) return isReturnSingleCall(only.expression, depth);
  if (ts.isExpressionStatement(only)) return isCallOrNew(only.expression);
  return false;
}

function collectFunctions(mod, refCounts, occurrences, opts) {
  const functions = [];
  const addFunction = (fnNode, qualified, decl, isNested) => {
    const bare = functionName(fnNode) || (fnNode.kind === ts.SyntaxKind.Constructor ? "constructor" : "default");
    const exported = decl ? declarationIsExported(mod, decl, opts) : false;
    const cognitive = countCognitive(fnNode);
    const metrics = {
      file: mod.relFile,
      name: qualified,
      line: fnNode.getSourceFile().getLineAndCharacterOfPosition(fnNode.getStart()).line + 1,
      cyclomatic: countCyclomatic(fnNode),
      cognitive: cognitive.total,
      maxDepth: cognitive.maxNesting,
      paramCount: countParams(fnNode),
      closures: countClosures(fnNode),
      exported,
      passThrough: !exported && !isNested && isSingleCallBody(fnNode, 0) && countWrapperRefs(mod, bare, fnNode, occurrences) <= 1,
    };
    functions.push({ ...metrics, id: `${mod.relFile}#${qualified}`, node: fnNode, resolvedCallees: [] });
    // nested functions
    const nestedStack = [fnNode];
    while (nestedStack.length > 0) {
      const current = nestedStack.pop();
      current.forEachChild((child) => {
        if (child !== fnNode && isFunctionLike(child)) {
          const nestedName = functionName(child) || "<anonymous>";
          addFunction(child, `${qualified}.${nestedName}`, null, true);
          return;
        }
        nestedStack.push(child);
      });
    }
  };

  const unwrap = (node) => {
    if (isFunctionLike(node)) return node;
    if (ts.isVariableStatement(node)) {
      for (const declStmt of node.declarationList.declarations) {
        if (declStmt.initializer && isFunctionLike(declStmt.initializer)) return declStmt.initializer;
      }
    }
    return null;
  };
  for (const decl of mod.declarations) {
    const fnNode = unwrap(decl.node);
    if (!fnNode) continue;
    addFunction(fnNode, decl.qualified, decl, false);
  }
  return functions;
}

function isDeadPrivateCandidate(mod, decl, opts) {
  if (decl.kind !== "function" && decl.kind !== "class" && decl.kind !== "const" && decl.kind !== "method") return false;
  if (decl.name === "constructor") return false;
  if (declarationIsExported(mod, decl, opts)) return false;
  if (decl.node.decorators && decl.node.decorators.length) return false;
  if (decl.name.startsWith("#")) return false;
  return true;
}

function collectDeadPrivate(mod, refCounts, declarationCounts, opts) {
  const dead = [];
  for (const decl of mod.declarations) {
    if (!isDeadPrivateCandidate(mod, decl, opts)) continue;
    const localCount = declarationCounts.get(decl.name) || 1;
    const total = refCounts.get(decl.name) || 0;
    if (total <= localCount) {
      dead.push({ file: mod.relFile, line: mod.sourceFile.getLineAndCharacterOfPosition(decl.node.getStart()).line + 1, name: decl.qualified });
    }
  }
  return dead;
}

function collectAnnotationTypeNames(node, names) {
  if (!node) return;
  const visit = (current) => {
    if (ts.isTypeReferenceNode(current)) {
      const leaf = current.typeName;
      let text = null;
      if (ts.isIdentifier(leaf)) text = leaf.text;
      else if (ts.isQualifiedName(leaf)) {
        let tail = leaf;
        while (ts.isQualifiedName(tail.right)) tail = tail.right;
        text = tail.right.text;
      }
      if (text) names.add(text);
    }
    ts.forEachChild(current, visit);
  };
  visit(node);
}

const SINGLE_USE_SKIP_BASES = new Set(["BaseModel", "Schema", "Entity", "Component", "Injectable", "Serializable", "Enum"]);

function singleUseInterfaceCandidate(mod, decl) {
  const iface = decl.node;
  if (iface.members.length === 0) return null;
  const hasMethods = iface.members.some((m) => ts.isMethodSignature(m) || ts.isCallSignatureDeclaration(m) || ts.isConstructSignatureDeclaration(m));
  if (hasMethods) return null;
  return { mod, decl };
}

function singleUseTypeCandidate(mod, decl) {
  const alias = decl.node;
  if (!ts.isTypeAliasDeclaration(alias)) return null;
  const t = alias.type;
  if (!ts.isTypeLiteralNode(t)) return null;
  const hasMethods = t.members.some((m) => ts.isMethodSignature(m) || ts.isCallSignatureDeclaration(m));
  if (hasMethods || t.members.length === 0) return null;
  return { mod, decl };
}

function classExtendsSkippedBase(cls) {
  if (!cls.heritageClauses || cls.heritageClauses.length === 0) return false;
  for (const clause of cls.heritageClauses) {
    for (const type of clause.types) {
      const leaf = type.expression && ts.isIdentifier(type.expression) ? type.expression.text : null;
      if (leaf && SINGLE_USE_SKIP_BASES.has(leaf)) return true;
    }
  }
  return false;
}

const CLASS_BEHAVIOR_MEMBER_KINDS = new Set([
  ts.SyntaxKind.MethodDeclaration,
  ts.SyntaxKind.GetAccessor,
  ts.SyntaxKind.SetAccessor,
  ts.SyntaxKind.CallSignature,
]);

function singleUseClassCandidate(mod, decl) {
  const cls = decl.node;
  if (classExtendsSkippedBase(cls)) return null;
  if (cls.members.some((m) => CLASS_BEHAVIOR_MEMBER_KINDS.has(m.kind))) return null;
  if (!cls.members.some((m) => ts.isPropertyDeclaration(m))) return null;
  if (decoratorNames(cls).some((name) => DI_DECORATORS.has(name))) return null;
  return { mod, decl };
}

function singleUseCandidate(mod, decl) {
  if (declarationIsExported(mod, decl, {})) return null;
  if (decl.kind === "interface") return singleUseInterfaceCandidate(mod, decl);
  if (decl.kind === "type") return singleUseTypeCandidate(mod, decl);
  if (decl.kind === "class") return singleUseClassCandidate(mod, decl);
  return null;
}

function collectSingleUseCandidates(productionMods) {
  const candidates = [];
  for (const mod of productionMods) {
    for (const decl of mod.declarations) {
      const candidate = singleUseCandidate(mod, decl);
      if (candidate) candidates.push(candidate);
    }
  }
  return candidates;
}

function annotationRefsFor(typeNode, name) {
  const names = new Set();
  collectAnnotationTypeNames(typeNode, names);
  return names.has(name) ? 1 : 0;
}

function isResultPositionFunction(node) {
  return (ts.isMethodSignature(node) || ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) || ts.isArrowFunction(node)) && !!node.type;
}

function propertyOwnerName(node) {
  const owner = node.parent;
  if (!owner) return null;
  if (!ts.isInterfaceDeclaration(owner) && !ts.isClassDeclaration(owner) && !ts.isTypeAliasDeclaration(owner) && !ts.isTypeLiteralNode(owner)) return null;
  return functionName(owner);
}

const SINGLE_USE_TYPE_REF_FIELDS = new Map([
  [ts.SyntaxKind.Parameter, "sigRefs"],
  [ts.SyntaxKind.VariableDeclaration, "annotationRefs"],
]);
const SINGLE_USE_PROP_KINDS = new Set([ts.SyntaxKind.PropertySignature, ts.SyntaxKind.PropertyDeclaration]);

function countSingleUseRefsInNode(node, name, counts) {
  if (ts.isNewExpression(node)) {
    if (ts.isIdentifier(node.expression) && node.expression.text === name) counts.constructions += 1;
    return;
  }
  if (!node.type) return;
  const field = SINGLE_USE_TYPE_REF_FIELDS.get(node.kind);
  if (field) {
    counts[field] += annotationRefsFor(node.type, name);
    return;
  }
  if (isResultPositionFunction(node)) {
    counts.resultRefs += annotationRefsFor(node.type, name);
    return;
  }
  if (SINGLE_USE_PROP_KINDS.has(node.kind) && propertyOwnerName(node) !== name) {
    counts.propRefs += annotationRefsFor(node.type, name);
  }
}

function countSingleUseRefs(corpusMod, name, counts) {
  const visit = (node) => {
    countSingleUseRefsInNode(node, name, counts);
    node.forEachChild(visit);
  };
  visit(corpusMod.sourceFile);
}

function collectSingleUse(modules, productionMods) {
  const single = [];
  for (const { mod, decl } of collectSingleUseCandidates(productionMods)) {
    const name = decl.name;
    const counts = { sigRefs: 0, resultRefs: 0, propRefs: 0, constructions: 0, annotationRefs: 0 };
    for (const corpusMod of modules) countSingleUseRefs(corpusMod, name, counts);
    if (counts.sigRefs === 1 && counts.resultRefs === 0 && counts.propRefs === 0 && counts.constructions <= 1 && counts.annotationRefs <= 1) {
      single.push({ file: mod.relFile, line: mod.sourceFile.getLineAndCharacterOfPosition(decl.node.getStart()).line + 1, name, refs: counts.sigRefs });
    }
  }
  return single;
}

const SUPPRESSION_PATTERNS = [
  { re: /eslint-disable(?!-line|$)/, source: "tscheck:eslint-disable" },
  { re: /eslint-disable-(line|next-line|file)/, source: "tscheck:eslint-disable" },
  { re: /\/\*\s*eslint-disable/, source: "tscheck:eslint-disable-block" },
  { re: /biome-ignore/, source: "tscheck:biome-ignore" },
  { re: /@ts-ignore/, source: "tscheck:ts-ignore" },
  { re: /@ts-expect-error/, source: "tscheck:ts-expect-error" },
  { re: /@ts-nocheck/, source: "tscheck:ts-nocheck" },
];

function collectSuppressions(relFile, sourceText) {
  const hits = [];
  const lines = sourceText.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.includes("//") && !line.includes("/*")) continue;
    const sources = [];
    for (const pattern of SUPPRESSION_PATTERNS) {
      if (pattern.re.test(line)) sources.push(pattern.source);
    }
    if (sources.length) {
      hits.push({ file: relFile, line: index + 1, text: line.trim(), source: [...new Set(sources)].join("+") });
    }
  }
  return hits;
}

const SKIP_LEAVES = new Set(["skip", "todo", "only"]);
const SKIP_CALLS_ID = new Set(["xit", "xdescribe", "xtest"]);
const SKIP_BASE_NAMES = new Set(["it", "test", "describe", "specify", "context"]);
// leaf -> skipped-when-condition predicate; conditions are statically evaluated booleans
const CONDITIONAL_LEAVES = {
  skipIf: (v) => v === true,
  runUnless: (v) => v === true,
  runIf: (v) => v === false,
  onlyIf: (v) => v === false,
  if: (v) => v === false,
  when: (v) => v === false,
};

const STATIC_BOOL_KEYWORDS = new Map([
  [ts.SyntaxKind.TrueKeyword, true],
  [ts.SyntaxKind.FalseKeyword, false],
]);

function staticBooleanCall(expr) {
  if (!ts.isCallExpression(expr) || expr.arguments.length !== 1) return undefined;
  if (!ts.isIdentifier(expr.expression) || expr.expression.text !== "Boolean") return undefined;
  return staticBoolean(expr.arguments[0]);
}

function staticBoolean(expr) {
  if (!expr) return undefined;
  if (STATIC_BOOL_KEYWORDS.has(expr.kind)) return STATIC_BOOL_KEYWORDS.get(expr.kind);
  if (ts.isParenthesizedExpression(expr)) return staticBoolean(expr.expression);
  if (ts.isPrefixUnaryExpression(expr) && expr.operator === ts.SyntaxKind.ExclamationToken) {
    const v = staticBoolean(expr.operand);
    return v === undefined ? undefined : !v;
  }
  return staticBooleanCall(expr);
}

function conditionalSkipHit(node, sf) {
  if (!ts.isPropertyAccessExpression(node.expression)) return null;
  const leaf = node.expression.name.text;
  const skippedWhen = CONDITIONAL_LEAVES[leaf];
  if (!skippedWhen) return null;
  const name = dottedName(node.expression) || "";
  const parts = name.split(".");
  if (parts.length < 2 || !SKIP_BASE_NAMES.has(parts[0])) return null;
  const value = staticBoolean(node.arguments[0]);
  if (value === undefined) return null;
  if (!skippedWhen(value)) return null;
  const line = sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
  return { file: "", line, text: `${name}()`, source: "tscheck:test-skip" };
}

function collectTestSkips(mod, wrappers) {
  const hits = [];
  const sf = mod.sourceFile;
  const wrapperSet = new Set(wrappers || []);
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const name = dottedName(node.expression) || "";
      const leaf = name.split(".").pop();
      const line = sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
      if (SKIP_LEAVES.has(leaf) && /^(it|test|describe|specify|context)(\.|$)/.test(name.split(".")[0])) {
        hits.push({ file: mod.relFile, line, text: `${name}()`, source: "tscheck:test-skip" });
      } else if (ts.isIdentifier(node.expression) && SKIP_CALLS_ID.has(node.expression.text)) {
        hits.push({ file: mod.relFile, line, text: `${node.expression.text}()`, source: "tscheck:test-skip" });
      } else if (wrapperSet.has(leaf)) {
        hits.push({ file: mod.relFile, line, text: `${name}()`, source: "tscheck:custom-skip" });
      } else {
        const conditional = conditionalSkipHit(node, sf);
        if (conditional) hits.push({ ...conditional, file: mod.relFile });
      }
    }
    node.forEachChild(visit);
  };
  visit(sf);
  return hits;
}

function countDeclarations(modules) {
  const counts = new Map();
  for (const mod of modules) {
    for (const decl of mod.declarations) {
      counts.set(decl.name, (counts.get(decl.name) || 0) + 1);
    }
  }
  return counts;
}

function productionLinesOf(sourceText) {
  if (!sourceText) return 0;
  const lines = sourceText.split("\n");
  return sourceText.endsWith("\n") ? lines.length - 1 : lines.length;
}

function gitChangedFiles(dir, staged) {
  const args = staged ? ["-C", dir, "diff", "--cached", "--name-only"] : ["-C", dir, "diff", "--name-only", "HEAD"];
  let prefix = "";
  try {
    prefix = execFileSync("git", ["-C", dir, "rev-parse", "--show-prefix"], { encoding: "utf8" }).trim();
  } catch {
    throw new Error("git rev-parse failed; run tscheck inside a git repository or drop -diff/-staged");
  }
  let out;
  try {
    out = execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  } catch (err) {
    throw new Error(`git diff failed: ${err.message}`);
  }
  const files = [];
  for (const line of out.split("\n")) {
    const repoRel = line.trim();
    if (!repoRel) continue;
    const joined = toPosix(path.normalize(path.join(prefix, repoRel)));
    const absolute = path.resolve(dir, joined);
    files.push(toPosix(path.relative(path.resolve(dir), absolute)));
  }
  return new Set(files);
}

function checkAnalysisTimeout(timeoutMs) {
  if (timeoutMs > 0 && elapsedMs() >= timeoutMs) {
    throw new Error(`analyzer exceeded analysisTimeoutMs ${timeoutMs}`);
  }
}

function loadSourceFile(file) {
  const sourceText = fs.readFileSync(file, "utf8");
  const sourceFile = ts.createSourceFile(file, sourceText, ts.ScriptTarget.Latest, true, parseScriptKind(file));
  return { sourceText, sourceFile };
}

function selectCorpusIndices(allFiles, allRels, options, unit, unitPrefix) {
  const corpusIndices = allFiles.map((_, i) => i);
  const roots = options.referenceRoots && options.referenceRoots.length ? options.referenceRoots : null;
  const reference = options.reference || "unit";
  if (roots) {
    const normalized = [];
    for (const root of roots) normalized.push(toPosix(root).replace(/\/$/, ""));
    return corpusIndices.filter((i) => {
      const relative = allRels[i];
      return normalized.some((root) => relative === root || relative.startsWith(root + "/"));
    });
  }
  if (reference === "unit" && unitPrefix) {
    return corpusIndices.filter((i) => {
      const relative = allRels[i];
      return relative.startsWith(unitPrefix) || relative === unit;
    });
  }
  return corpusIndices;
}

function loadModules(allFiles, allRels, corpusIndices, dir, timeoutMs) {
  const modules = [];
  for (const i of corpusIndices) {
    checkAnalysisTimeout(timeoutMs);
    const file = allFiles[i];
    const { sourceText, sourceFile } = loadSourceFile(file);
    modules.push(collectModule(toPosix(path.normalize(file)), allRels[i], sourceText, sourceFile));
  }
  return modules;
}

function listedIndices(allFiles, allRels, unit, unitPrefix) {
  const reportedIndices = [];
  for (let i = 0; i < allFiles.length; i += 1) {
    const relative = allRels[i];
    if (!unitPrefix || relative.startsWith(unitPrefix) || relative === unit) reportedIndices.push(i);
  }
  return reportedIndices;
}

function filterCorpusIndices(allRels, modules, reportedIndices) {
  const corpusRelSet = new Set();
  for (const mod of modules) corpusRelSet.add(mod.relFile);
  const filtered = [];
  for (const i of reportedIndices) if (corpusRelSet.has(allRels[i])) filtered.push(i);
  return filtered;
}

function filterDiffIndices(allFiles, allRels, reportedIndices, options, dir) {
  if (!options.diff && !options.staged) return reportedIndices;
  const changed = gitChangedFiles(dir, !!options.staged);
  const filtered = [];
  for (const i of reportedIndices) if (changed.has(allRels[i])) filtered.push(i);
  return filtered;
}

function selectReportedIndices(scope, modules, options) {
  const { allFiles, allRels, unit, unitPrefix, dir } = scope;
  let reportedIndices = listedIndices(allFiles, allRels, unit, unitPrefix);
  reportedIndices = filterCorpusIndices(allRels, modules, reportedIndices);
  reportedIndices = filterDiffIndices(allFiles, allRels, reportedIndices, options, dir);
  if (options.file) {
    const wanted = options.file.replace(/\\/g, "/");
    const matched = [];
    for (const i of reportedIndices) {
      const relative = allRels[i];
      if (relative === wanted || relative.endsWith("/" + wanted) || path.basename(relative) === wanted) matched.push(i);
    }
    if (matched.length === 0) {
      throw new Error(`file filter "${options.file}" matched no source files in scope`);
    }
    reportedIndices = matched;
  }
  return reportedIndices;
}

function collectAllFunctions(corpus, refCounts, occurrences, options) {
  const allFunctions = [];
  const timeoutMs = options.timeoutMs || 0;
  for (const mod of corpus.modules) {
    checkAnalysisTimeout(timeoutMs);
    if (isTestFile(mod.relFile)) continue;
    for (const fn of collectFunctions(mod, refCounts, occurrences, options)) {
      fn.resolvedCallees = collectResolvedCallees(fn.node, mod, corpus);
      fn.returnsConstructed = fn.cognitive === 0 && returnsTsConstructedInstance(fn.node);
      delete fn.node;
      allFunctions.push(fn);
    }
  }
  return allFunctions;
}

function collectReportedData(reportedModules, allFunctions, options, stripUnit, refCounts, declarationCounts) {
  const functions = [];
  const suppressions = [];
  const testSkips = [];
  const deadPrivate = [];
  let productionLines = 0;
  const productionModules = [];
  const reportedRelSet = new Set(reportedModules.map((mod) => mod.relFile));
  for (const fn of allFunctions) {
    if (!reportedRelSet.has(fn.id.split("#")[0])) continue;
    fn.file = stripUnit(fn.file);
    functions.push(fn);
  }
  for (const mod of reportedModules) {
    const relUnit = stripUnit(mod.relFile);
    suppressions.push(...collectSuppressions(relUnit, mod.sourceText).map((hit) => ({ ...hit, file: relUnit })));
    if (isTestFile(mod.relFile)) {
      testSkips.push(...collectTestSkips(mod, options.testSkipWrappers).map((hit) => ({ ...hit, file: relUnit })));
      continue;
    }
    productionLines += productionLinesOf(mod.sourceText);
    productionModules.push(mod);
    deadPrivate.push(...collectDeadPrivate(mod, refCounts, declarationCounts, options).map((hit) => ({ ...hit, file: relUnit })));
  }
  return { functions, suppressions, testSkips, deadPrivate, productionLines, productionModules };
}

function buildSummary(reported, singleUse, modules) {
  let totalCognitive = 0;
  let totalCyclomatic = 0;
  let maxCyclomatic = 0;
  let maxCognitive = 0;
  let passThroughCount = 0;
  let hotspotCount = 0;
  for (const fn of reported.functions) {
    totalCognitive += fn.cognitive;
    totalCyclomatic += fn.cyclomatic;
    if (fn.cyclomatic > maxCyclomatic) maxCyclomatic = fn.cyclomatic;
    if (fn.cognitive > maxCognitive) maxCognitive = fn.cognitive;
    if (fn.passThrough) passThroughCount += 1;
    if (fn.cognitive >= 15 || fn.cyclomatic >= 15) hotspotCount += 1;
  }
  return {
    productionLines: reported.productionLines,
    totalCognitive,
    totalCyclomatic,
    funcCount: reported.functions.length,
    maxCyclomatic,
    maxCognitive,
    passThroughCount,
    singleUseCount: singleUse.length,
    spacedSubtestCount: 0,
    elapsedMs: elapsedMs(),
    filesLoaded: modules.length,
    suppressionCount: reported.suppressions.length,
    testSkipCount: reported.testSkips.length,
    deadPrivateCount: reported.deadPrivate.length,
    hotspotCount,
  };
}

function discoverSourceFiles(dir, timeoutMs) {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    throw new Error(`directory not found: ${dir}`);
  }
  const allFiles = walkSourceFiles(dir, timeoutMs).filter((file) => {
    checkAnalysisTimeout(timeoutMs);
    const text = fs.readFileSync(file, "utf8");
    return !isGeneratedDeclaration(file, text);
  });
  const allRels = [];
  const fileSet = new Set();
  for (const file of allFiles) {
    allRels.push(toPosix(path.relative(dir, file)));
    fileSet.add(toPosix(path.normalize(file)));
  }
  return { allFiles, allRels, fileSet };
}

function buildReport(options) {
  const dir = path.resolve(options.dir);
  const timeoutMs = options.timeoutMs || 0;
  const unit = (options.unit || ".").replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/$/, "");
  const unitPrefix = unit === "." ? "" : unit + "/";
  const reference = options.reference || "unit";
  const config = loadProjectConfig(dir);
  const { allFiles, allRels, fileSet } = discoverSourceFiles(dir, timeoutMs);

  // reference corpus selection
  const corpusIndices = selectCorpusIndices(allFiles, allRels, options, unit, unitPrefix);
  const modules = loadModules(allFiles, allRels, corpusIndices, dir, timeoutMs);
  resolveExportStars(modules, dir, fileSet, config);

  checkAnalysisTimeout(timeoutMs);
  // reported files: -unit prefix, plus optional -diff/-staged/-file filters
  const reportedIndices = selectReportedIndices({ allFiles, allRels, unit, unitPrefix, dir }, modules, options);
  const reportedModules = [];
  for (const i of reportedIndices) {
    const reported = modules.find((mod) => mod.relFile === toPosix(path.relative(dir, allFiles[i])));
    if (reported) reportedModules.push(reported);
  }

  // reference counts across loaded corpus
  checkAnalysisTimeout(timeoutMs);
  const { counts: refCounts, byName: occurrences } = collectNameOccurrences(modules);
  const declarationCounts = countDeclarations(modules);
  const corpus = { modules, index: buildCorpusIndex(modules), dir, fileSet, config };

  const stripUnit = (rel) => (unitPrefix && rel.startsWith(unitPrefix) ? rel.slice(unitPrefix.length) : rel);

  // gather functions across the whole loaded corpus so call depth works across unit boundaries
  const allFunctions = collectAllFunctions(corpus, refCounts, occurrences, options);
  computeCallDepths(allFunctions);

  const reported = collectReportedData(reportedModules, allFunctions, options, stripUnit, refCounts, declarationCounts);

  checkAnalysisTimeout(timeoutMs);
  const singleUse = collectSingleUse(modules, reported.productionModules).map((hit) => ({ ...hit, file: stripUnit(hit.file) }));

  const ruleFindings = collectDesignRuleFindings({ modules, productionModules: reported.productionModules, reportedModules, allFunctions, corpus, stripUnit }, options);
  const testFunctions = collectReportedTestFunctions(reportedModules, corpus, stripUnit);
  const prodTypes = collectUnitProdTypes(modules, unit, unitPrefix, stripUnit);
  const summary = buildSummary(reported, singleUse, modules);
  return {
    summary,
    prodTypes,
    functions: reported.functions.map(({ id, resolvedCallees, returnsConstructed, ...rest }) => ({ ...rest, callees: resolvedCallees.length, callDepth: rest.callDepth })),
    singleUse,
    spacedSubtests: [],
    suppressions: reported.suppressions,
    testSkips: reported.testSkips,
    deadPrivate: reported.deadPrivate,
    testFunctions,
    ruleFindings,
    reference,
    elapsedMs: elapsedMs(),
    filesLoaded: modules.length,
  };
}

const TS_EAGER_ERR_CTORS = new Set(["Error", "TypeError", "RangeError", "SyntaxError"]);
const TS_PRIVATE_AMBER_PROPS = 9;
const TS_PRIVATE_RED_PROPS = 10;
const TS_PUBLIC_AMBER_PROPS = 13;
const TS_PUBLIC_RED_PROPS = 15;
const TS_PROD_STR_RED_LINES = 10;
const TS_PROD_STR_RED_CHARS = 500;
const TS_PROD_STR_AMBER_LINES = 9;
const TS_PROD_STR_AMBER_CHARS = 400;
const TS_TEST_STR_RED_LINES = 12;
const TS_TEST_STR_RED_CHARS = 625;
const TS_TEST_STR_AMBER_LINES = 10;
const TS_TEST_STR_AMBER_CHARS = 500;

function tsHasExportModifier(node) {
  return Boolean(node.modifiers && node.modifiers.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
}

function tsLiteralKey(node) {
  if (!node) return null;
  if (node.kind === ts.SyntaxKind.TrueKeyword) return "bool:true";
  if (node.kind === ts.SyntaxKind.FalseKeyword) return "bool:false";
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return `string:${node.text}`;
  if (ts.isNumericLiteral(node)) return `number:${node.text}`;
  return null;
}

function tsParamKind(param) {
  if (!param.type) return "";
  if (param.type.kind === ts.SyntaxKind.BooleanKeyword) return "boolean";
  if (param.type.kind === ts.SyntaxKind.StringKeyword) return "string";
  if (param.type.kind === ts.SyntaxKind.NumberKeyword) return "number";
  return "";
}

function tsCollectBranchIdents(body) {
  const used = new Set();
  const record = (expr) => {
    if (!expr) return;
    const visit = (n) => {
      if (ts.isIdentifier(n)) used.add(n.text);
      ts.forEachChild(n, visit);
    };
    visit(expr);
  };
  const walk = (n) => {
    if (ts.isIfStatement(n)) record(n.expression);
    else if (ts.isSwitchStatement(n)) record(n.expression);
    else if (ts.isConditionalExpression(n)) record(n.condition);
    ts.forEachChild(n, walk);
  };
  if (body) walk(body);
  return used;
}

function tsCalleeName(expr) {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  return "";
}

function indexTsModeTargets(prodMods, stripUnit) {
  const targets = new Map();
  for (const mod of prodMods) {
    const sf = mod.sourceFile;
    const walk = (n) => {
      if (ts.isFunctionDeclaration(n) && n.name && n.body && !tsHasExportModifier(n)) {
        const params = [];
        n.parameters.forEach((p, idx) => {
          const kind = tsParamKind(p);
          if (kind && ts.isIdentifier(p.name)) params.push({ idx, name: p.name.text, kind });
        });
        if (params.length > 0) {
          const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
          targets.set(n.name.text, { file: stripUnit(mod.relFile), line, params, bvars: tsCollectBranchIdents(n.body) });
        }
      }
      ts.forEachChild(n, walk);
    };
    walk(sf);
  }
  return targets;
}

function isTsForwardedModeArg(arg, callerParams) {
  let expr = arg;
  while (ts.isParenthesizedExpression(expr)) expr = expr.expression;
  if (ts.isIdentifier(expr)) return callerParams.has(expr.text);
  if (!ts.isPropertyAccessExpression(expr)) return false;
  let root = expr.expression;
  while (ts.isPropertyAccessExpression(root)) root = root.expression;
  return root.kind === ts.SyntaxKind.ThisKeyword || (ts.isIdentifier(root) && callerParams.has(root.text));
}

function recordTsModeCallArgs(cname, info, call, callerParams, state) {
  for (const p of info.params) {
    const arg = call.arguments[p.idx];
    if (!arg) continue;
    const key = `${cname}:${p.idx}`;
    const lk = tsLiteralKey(arg);
    if (lk !== null) {
      if (!state.lits.has(key)) state.lits.set(key, new Set());
      state.lits.get(key).add(lk);
    } else if (p.kind === "boolean" && !isTsForwardedModeArg(arg, callerParams)) {
      state.computedBool.add(key);
    }
  }
}

function scanTsModeCalls(prodMods, targets) {
  const state = { lits: new Map(), computedBool: new Set() };
  for (const mod of prodMods) {
    const walk = (n, callerParams) => {
      let nextParams = callerParams;
      if (isFunctionLike(n) && n.parameters) {
        nextParams = new Set(callerParams);
        for (const p of n.parameters) if (ts.isIdentifier(p.name)) nextParams.add(p.name.text);
      }
      if (ts.isCallExpression(n)) {
        const cname = tsCalleeName(n.expression);
        const info = targets.get(cname);
        if (info) recordTsModeCallArgs(cname, info, n, nextParams, state);
      }
      ts.forEachChild(n, (c) => walk(c, nextParams));
    };
    walk(mod.sourceFile, new Set());
  }
  return state;
}

function evalTsModeTarget(cname, info, lits, computedBool) {
  const out = [];
  for (const p of info.params) {
    if (!info.bvars.has(p.name)) continue;
    const key = `${cname}:${p.idx}`;
    const litCount = lits.get(key)?.size ?? 0;
    if (litCount >= 2 || (p.kind === "boolean" && litCount >= 1)) {
      out.push({ file: info.file, line: info.line, rule: "mode-param", message: `${cname} branches on ${p.kind} param '${p.name}' (literal call args); split into focused helpers`, source: "tscheck:mode-param", severity: "error", symbol: cname, value: 1 });
    } else if (p.kind === "boolean" && computedBool.has(key)) {
      out.push({ file: info.file, line: info.line, rule: "mode-param", message: `${cname} branches on bool param '${p.name}' (caller-computed); double-check whether two focused entrypoints are clearer than a boolean mode flag`, source: "tscheck:mode-param", severity: "advisory", symbol: cname, value: 1 });
    }
  }
  return out;
}

function collectTsModeParamFindings(prodMods, reportedSet, stripUnit) {
  const targets = indexTsModeTargets(prodMods, stripUnit);
  if (targets.size === 0) return [];
  const { lits, computedBool } = scanTsModeCalls(prodMods, targets);
  const findings = [];
  for (const [cname, info] of targets) {
    if (reportedSet.has(info.file)) findings.push(...evalTsModeTarget(cname, info, lits, computedBool));
  }
  return findings;
}

function tsHasHappyPathGuard(body) {
  if (!body || !body.statements || body.statements.length === 0) return false;
  const first = body.statements[0];
  if (!ts.isIfStatement(first)) return false;
  const stmt = ts.isBlock(first.thenStatement) ? first.thenStatement.statements[0] : first.thenStatement;
  return Boolean(stmt && ts.isReturnStatement(stmt) && (!stmt.expression || stmt.expression.kind === ts.SyntaxKind.NullKeyword || stmt.expression.kind === ts.SyntaxKind.UndefinedKeyword));
}

function tsEagerCtorInCall(call) {
  for (const arg of call.arguments) {
    if (ts.isNewExpression(arg) && ts.isIdentifier(arg.expression) && TS_EAGER_ERR_CTORS.has(arg.expression.text)) {
      return arg.expression.text;
    }
  }
  return "";
}

function isTsLoopNode(n) {
  return ts.isForStatement(n) || ts.isForOfStatement(n) || ts.isForInStatement(n) || ts.isWhileStatement(n);
}

function collectTsEagerErrorFindings(prodMods, reportedSet, stripUnit) {
  const localPrivate = new Set();
  const happyCallees = new Set();
  for (const mod of prodMods) {
    const walk = (n) => {
      if (ts.isFunctionDeclaration(n) && n.name && !tsHasExportModifier(n)) {
        localPrivate.add(n.name.text);
        if (tsHasHappyPathGuard(n.body)) happyCallees.add(n.name.text);
      }
      ts.forEachChild(n, walk);
    };
    walk(mod.sourceFile);
  }
  const findings = [];
  for (const mod of prodMods) {
    const file = stripUnit(mod.relFile);
    if (!reportedSet.has(file)) continue;
    const sf = mod.sourceFile;
    const walk = (n, flagged) => {
      if (isTsLoopNode(n)) {
        ts.forEachChild(n, (c) => walk(c, localPrivate));
        return;
      }
      if (ts.isReturnStatement(n) && n.expression && ts.isCallExpression(n.expression) && !happyCallees.has(tsCalleeName(n.expression.expression))) return;
      const cname = ts.isCallExpression(n) ? tsCalleeName(n.expression) : "";
      const ctor = cname && flagged.has(cname) ? tsEagerCtorInCall(n) : "";
      if (ctor) {
        findings.push({ file, line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1, rule: "eager-error-arg", message: `call to ${cname} eagerly constructs new ${ctor}(...) on happy path; pass structured context and build errors lazily`, source: "tscheck:eager-error-arg", severity: "commit-hint" });
      }
      ts.forEachChild(n, (c) => walk(c, flagged));
    };
    walk(sf, happyCallees);
  }
  return findings;
}

function collectTsImplMethodSets(modules) {
  const sets = [];
  const isFnProp = (p) => ts.isPropertyAssignment(p) && (ts.isArrowFunction(p.initializer) || ts.isFunctionExpression(p.initializer));
  for (const mod of modules) {
    const walk = (n) => {
      if (ts.isClassDeclaration(n) && n.name) {
        sets.push(new Set(n.members.filter((m) => ts.isMethodDeclaration(m) && ts.isIdentifier(m.name)).map((m) => m.name.text)));
      } else if (ts.isObjectLiteralExpression(n) && n.properties.length > 0) {
        const names = n.properties.filter((p) => (ts.isMethodDeclaration(p) || isFnProp(p)) && ts.isIdentifier(p.name)).map((p) => p.name.text);
        if (names.length > 0) sets.push(new Set(names));
      }
      ts.forEachChild(n, walk);
    };
    walk(mod.sourceFile);
  }
  return sets;
}

function evalTsPropCap(file, line, name, exported, props) {
  const amber = exported ? TS_PUBLIC_AMBER_PROPS : TS_PRIVATE_AMBER_PROPS;
  const red = exported ? TS_PUBLIC_RED_PROPS : TS_PRIVATE_RED_PROPS;
  const scope = exported ? "exported" : "unexported";
  if (props > red) {
    return { file, line, rule: "type-lifetime", message: `${scope} type ${name} has ${props} properties (max ${red}); keep only shared client/config properties and pass per-call inputs as parameters`, source: "tscheck:type-lifetime", severity: "error", symbol: name, value: props };
  }
  if (props >= amber) {
    return { file, line, rule: "type-lifetime", message: `${scope} type ${name} has ${props} properties (approaching limit ${red})`, source: "tscheck:type-lifetime", severity: "advisory", symbol: name, value: props };
  }
  return null;
}

function evalTsInterfaceNode(n, sf, file, implMethodSets) {
  const name = n.name.text;
  if (/(?:Options|Config|Props|State)$/.test(name)) return null;
  const exported = tsHasExportModifier(n);
  const methods = n.members.filter((m) => ts.isMethodSignature(m) && ts.isIdentifier(m.name)).map((m) => m.name.text);
  const props = n.members.filter((m) => ts.isPropertySignature(m)).length;
  const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  if (!exported && methods.length > 0 && props === 0) {
    const impls = implMethodSets.filter((mset) => methods.every((m) => mset.has(m))).length;
    if (impls < 2) {
      return { file, line, rule: "type-lifetime", message: `unexported interface ${name} has ${impls} in-unit implementation(s) (prod+tests); verify external impls or use the concrete type directly`, source: "tscheck:type-lifetime", severity: "advisory", symbol: name };
    }
    return null;
  }
  return evalTsPropCap(file, line, name, exported, props);
}

function evalTsTypeAliasNode(n, sf, file) {
  if (!ts.isTypeLiteralNode(n.type) || /(?:Options|Config|Props|State)$/.test(n.name.text)) return null;
  const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const props = n.type.members.filter((m) => ts.isPropertySignature(m)).length;
  const exported = tsHasExportModifier(n);
  return evalTsPropCap(file, line, n.name.text, exported, props);
}

const TS_PARAM_BAG_MIN_FIELDS = 4;
const TS_UNPACK_BAG_MIN_FIELDS = 3;
const TS_CONTAINER_TYPES = new Set([
  "Array", "ReadonlyArray", "Set", "ReadonlySet", "Map", "ReadonlyMap",
  "Record", "WeakMap", "WeakSet", "Iterable", "Iterator", "AsyncIterable", "AsyncIterator",
]);

function scanTsTypeRef(typeNode, inContainer, scalarOut, containerOut) {
  const tname = typeNode.typeName.text;
  const nextContainer = inContainer || TS_CONTAINER_TYPES.has(tname);
  if (!TS_CONTAINER_TYPES.has(tname) && tname !== "Promise") {
    (inContainer ? containerOut : scalarOut).add(tname);
  }
  for (const arg of typeNode.typeArguments || []) {
    scanTsReturnTypeNode(arg, nextContainer, scalarOut, containerOut);
  }
}

function scanTsReturnTypeNode(typeNode, inContainer, scalarOut, containerOut) {
  if (!typeNode) return;
  if (ts.isArrayTypeNode(typeNode)) {
    scanTsReturnTypeNode(typeNode.elementType, true, scalarOut, containerOut);
    return;
  }
  if (ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName)) {
    scanTsTypeRef(typeNode, inContainer, scalarOut, containerOut);
    return;
  }
  ts.forEachChild(typeNode, (c) => scanTsReturnTypeNode(c, inContainer, scalarOut, containerOut));
}

function isTsUnpackClassCandidate(n, fields) {
  if (!n.name || tsHasExportModifier(n) || (n.heritageClauses && n.heritageClauses.length > 0)) return false;
  if (/(?:Options|Config|Props|State|Error)$/.test(n.name.text)) return false;
  return fields >= TS_UNPACK_BAG_MIN_FIELDS && !n.members.some((m) => ts.isMethodDeclaration(m));
}

class TsReturnBagIndex {
  constructor(prodMods, stripUnit) {
    this.ctorFns = new Map();
    this.scalarRetFns = new Map();
    this.disqualified = new Set();
    this.refFiles = new Map();
    for (const mod of prodMods) this.scanMod(mod, stripUnit(mod.relFile));
  }

  scanMod(mod, file) {
    const sf = mod.sourceFile;
    const walk = (n, fnKey) => {
      if (ts.isIdentifier(n)) addCallGraphEdge(this.refFiles, n.text, file);
      let nextFn = fnKey;
      if (ts.isFunctionLike(n)) {
        nextFn = `${file}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`;
        this.recordFunc(n, nextFn);
      } else if (ts.isNewExpression(n) && ts.isIdentifier(n.expression) && fnKey) {
        addCallGraphEdge(this.ctorFns, n.expression.text, fnKey);
      } else if (ts.isPropertyDeclaration(n) || ts.isPropertySignature(n) || ts.isVariableDeclaration(n)) {
        collectTypeRefNamesInNode(n.type, this.disqualified);
      }
      ts.forEachChild(n, (c) => walk(c, nextFn));
    };
    walk(sf, "");
  }

  recordFunc(fn, fnKey) {
    for (const p of fn.parameters) collectTypeRefNamesInNode(p.type, this.disqualified);
    if (!fn.type) return;
    const scalar = new Set();
    const container = new Set();
    scanTsReturnTypeNode(fn.type, false, scalar, container);
    for (const name of container) this.disqualified.add(name);
    for (const name of scalar) addCallGraphEdge(this.scalarRetFns, name, fnKey);
  }

  evalClass(n, sf, file) {
    const fields = collectClassFieldNames(n).size;
    if (!isTsUnpackClassCandidate(n, fields)) return null;
    const name = n.name.text;
    if (this.disqualified.has(name)) return null;
    if ((this.ctorFns.get(name)?.size ?? 0) !== 1 || (this.scalarRetFns.get(name)?.size ?? 0) !== 1) return null;
    const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
    const breadth = Math.max(1, this.refFiles.get(name)?.size ?? 0);
    const remedy = fields >= 4
      ? `put cohesive methods on ${name} or on a shared scope class instead of returning a 0-method value bag`
      : `return a small object/tuple directly or put cohesive methods on ${name}`;
    return {
      file, line, rule: "type-lifetime",
      message: `unexported 0-method class ${name} (${fields} fields) is only returned by 1 helper and unpacked by callers (0 param/field refs); ${remedy}`,
      source: "tscheck:type-lifetime:unpack-return-bag", severity: "error", symbol: name, value: breadth,
    };
  }

}

const TS_STATUS_FIELD_NAMES = new Set(["found", "matched", "exists", "valid", "ok", "handled"]);

function collectTsMemberStatusFields(members) {
  const out = [];
  for (const m of members) {
    if ((!ts.isPropertyDeclaration(m) && !ts.isPropertySignature(m)) || !ts.isIdentifier(m.name)) continue;
    if (m.type && m.type.kind === ts.SyntaxKind.BooleanKeyword && TS_STATUS_FIELD_NAMES.has(m.name.text.toLowerCase())) {
      out.push(m.name.text);
    }
  }
  return out;
}

function collectUnitTsInterfaceMethods(unitMods) {
  const ifaces = new Map();
  for (const mod of unitMods) {
    for (const stmt of mod.sourceFile.statements) {
      if (!ts.isInterfaceDeclaration(stmt)) continue;
      const methods = stmt.members.filter((m) => ts.isMethodSignature(m) && ts.isIdentifier(m.name)).map((m) => m.name.text);
      if (methods.length > 0) ifaces.set(stmt.name.text, methods);
    }
  }
  return ifaces;
}

function collectTsClassBases(node, methodSet, ifaces) {
  const bases = new Set();
  for (const hc of node.heritageClauses || []) {
    const prefix = hc.token === ts.SyntaxKind.ImplementsKeyword ? "iface:" : "";
    for (const t of hc.types) {
      if (ts.isIdentifier(t.expression)) bases.add(`${prefix}${t.expression.text}`);
    }
  }
  for (const [iname, req] of ifaces) {
    if (req.every((m) => methodSet.has(m))) bases.add(`iface:${iname}`);
  }
  return [...bases].sort();
}

function toTsProdTypeEntry(node, sf, file, ifaces) {
  if (!ts.isClassDeclaration(node) || !node.name) return null;
  const methods = node.members.filter((m) => ts.isMethodDeclaration(m) && ts.isIdentifier(m.name)).map((m) => m.name.text).sort();
  const statusFields = collectTsMemberStatusFields(node.members);
  const bases = collectTsClassBases(node, new Set(methods), ifaces);
  const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  return {
    file,
    line,
    name: node.name.text,
    exported: tsHasExportModifier(node),
    fields: collectClassFieldNames(node).size,
    methods,
    ...(statusFields.length > 0 ? { statusFields } : {}),
    ...(bases.length > 0 ? { bases } : {}),
  };
}

function collectUnitProdTypes(modules, unit, unitPrefix, stripUnit) {
  const unitMods = modules.filter((mod) => !mod.isTest && (unit === "." || mod.relFile === unit || mod.relFile.startsWith(unitPrefix)));
  const ifaces = collectUnitTsInterfaceMethods(unitMods);
  const out = [];
  for (const mod of unitMods) {
    const file = stripUnit(mod.relFile);
    for (const stmt of mod.sourceFile.statements) {
      const entry = toTsProdTypeEntry(stmt, mod.sourceFile, file, ifaces);
      if (entry) out.push(entry);
    }
  }
  out.sort((a, b) => (a.file !== b.file ? (a.file < b.file ? -1 : 1) : a.line - b.line || (a.name < b.name ? -1 : 1)));
  return out;
}

function collectTypeRefNamesInNode(typeNode, out) {
  if (!typeNode) return;
  const walk = (n) => {
    if (ts.isTypeReferenceNode(n) && ts.isIdentifier(n.typeName)) out.add(n.typeName.text);
    ts.forEachChild(n, walk);
  };
  walk(typeNode);
}

function collectTsSigTypeRefs(prodMods) {
  const refs = new Set();
  for (const mod of prodMods) {
    const walk = (n) => {
      if (ts.isFunctionLike(n)) {
        for (const p of n.parameters) collectTypeRefNamesInNode(p.type, refs);
        collectTypeRefNamesInNode(n.type, refs);
      } else if (ts.isPropertyDeclaration(n) || ts.isPropertySignature(n)) {
        collectTypeRefNamesInNode(n.type, refs);
      }
      ts.forEachChild(n, walk);
    };
    walk(mod.sourceFile);
  }
  return refs;
}

function collectTsClassMethodMap(prodMods) {
  const methodsByClass = new Map();
  for (const mod of prodMods) {
    const walk = (n) => {
      if (ts.isClassDeclaration(n) && n.name) {
        const mset = new Set();
        for (const m of n.members) {
          if (ts.isMethodDeclaration(m) && ts.isIdentifier(m.name)) mset.add(m.name.text);
        }
        methodsByClass.set(n.name.text, mset);
      }
      ts.forEachChild(n, walk);
    };
    walk(mod.sourceFile);
  }
  return methodsByClass;
}

function collectTsExtMethodCalls(prodMods, methodsByClass) {
  const classesByMethod = new Map();
  for (const [cname, mset] of methodsByClass) {
    for (const mname of mset) {
      if (!classesByMethod.has(mname)) classesByMethod.set(mname, []);
      classesByMethod.get(mname).push(cname);
    }
  }
  const out = new Map();
  for (const mod of prodMods) {
    const walk = (n, enclosingCls) => {
      const nextCls = ts.isClassDeclaration(n) && n.name ? n.name.text : enclosingCls;
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
        const mname = n.expression.name.text;
        for (const cname of classesByMethod.get(mname) || []) {
          if (cname !== nextCls) {
            if (!out.has(cname)) out.set(cname, new Set());
            out.get(cname).add(mname);
          }
        }
      }
      ts.forEachChild(n, (c) => walk(c, nextCls));
    };
    walk(mod.sourceFile, "");
  }
  return out;
}

function isTsParamBagCandidate(n, sigRefs) {
  if (!n.name || tsHasExportModifier(n) || (n.heritageClauses && n.heritageClauses.length > 0)) return false;
  return !sigRefs.has(n.name.text);
}

function evalTsClassParamBag(n, sf, file, sigRefs, extCalls) {
  if (!isTsParamBagCandidate(n, sigRefs)) return null;
  const name = n.name.text;
  const fieldCount = collectClassFieldNames(n).size;
  if (fieldCount < TS_PARAM_BAG_MIN_FIELDS) return null;
  const methods = n.members.filter((m) => ts.isMethodDeclaration(m) && ts.isIdentifier(m.name));
  if (methods.length < 1 || methods.length > 2) return null;
  if ((extCalls.get(name)?.size ?? 0) > 1) return null;
  const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  return {
    file,
    line,
    rule: "type-lifetime",
    message: `unexported class ${name} has ${fieldCount} fields, 0 signature refs, and only 1 externally-called method; replace one-shot builder/parameter bag with a shared multi-method scope class (>= 3 methods) or direct parameters`,
    source: "tscheck:type-lifetime",
    severity: "error",
    symbol: name,
    value: 1,
  };
}

function tsUnwrapPromiseType(typeNode) {
  if (!typeNode) return null;
  if (ts.isTypeOperatorNode(typeNode) && typeNode.operator === ts.SyntaxKind.ReadonlyKeyword) {
    return tsUnwrapPromiseType(typeNode.type);
  }
  if (ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName) && typeNode.typeName.text === "Promise" && typeNode.typeArguments?.length === 1) {
    return tsUnwrapPromiseType(typeNode.typeArguments[0]);
  }
  return typeNode;
}

function collectTsWideReturnTuples(prodMods, reportedSet, stripUnit) {
  const findings = [];
  for (const mod of prodMods) {
    const file = stripUnit(mod.relFile);
    if (!reportedSet.has(file)) continue;
    const sf = mod.sourceFile;
    const walk = (n) => {
      if (ts.isFunctionDeclaration(n) && n.name && !tsHasExportModifier(n) && n.type) {
        const ret = tsUnwrapPromiseType(n.type);
        if (ret && ts.isTupleTypeNode(ret) && ret.elements.length >= 4) {
          const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
          findings.push({
            file, line, rule: "wide-return-tuple",
            message: `unexported ${n.name.text} returns a ${ret.elements.length}-element tuple (max 3); put cohesive methods on a shared scope class or return a cohesive named type`,
            source: "tscheck:wide-return-tuple", severity: "advisory", symbol: n.name.text, value: ret.elements.length,
          });
        }
      }
      ts.forEachChild(n, walk);
    };
    walk(sf);
  }
  return findings;
}

function collectTsTypeLifetimeFindings(modules, prodMods, reportedSet, stripUnit) {
  const implMethodSets = collectTsImplMethodSets(modules);
  const sigRefs = collectTsSigTypeRefs(prodMods);
  const extCalls = collectTsExtMethodCalls(prodMods, collectTsClassMethodMap(prodMods));
  const bagIndex = new TsReturnBagIndex(prodMods, stripUnit);
  const findings = [];
  for (const mod of prodMods) {
    const file = stripUnit(mod.relFile);
    if (!reportedSet.has(file)) continue;
    const sf = mod.sourceFile;
    const walk = (n) => {
      let hit = null;
      if (ts.isInterfaceDeclaration(n)) hit = evalTsInterfaceNode(n, sf, file, implMethodSets);
      else if (ts.isClassDeclaration(n)) hit = evalTsClassParamBag(n, sf, file, sigRefs, extCalls) || bagIndex.evalClass(n, sf, file);
      else if (ts.isTypeAliasDeclaration(n)) hit = evalTsTypeAliasNode(n, sf, file);
      if (hit) findings.push(hit);
      ts.forEachChild(n, walk);
    };
    walk(sf);
  }
  return findings;
}

function collectTsAssignedThisProps(body) {
  const assigned = new Set();
  const walk = (c) => {
    if (ts.isBinaryExpression(c) && c.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(c.left) && c.left.expression.kind === ts.SyntaxKind.ThisKeyword) {
      assigned.add(c.left.name.text);
    }
    ts.forEachChild(c, walk);
  };
  walk(body);
  return assigned;
}

function addCtorFieldNames(ctor, fields) {
  for (const p of ctor.parameters) {
    if (ts.isIdentifier(p.name) && p.modifiers && p.modifiers.length > 0) fields.add(p.name.text);
  }
  if (!ctor.body) return;
  for (const prop of collectTsAssignedThisProps(ctor.body)) fields.add(prop);
}

function collectClassFieldNames(cls) {
  const fields = new Set();
  for (const m of cls.members) {
    if (ts.isPropertyDeclaration(m) && ts.isIdentifier(m.name)) fields.add(m.name.text);
    else if (ts.isConstructorDeclaration(m)) addCtorFieldNames(m, fields);
  }
  return fields;
}

function indexTsClassMethods(prodMods, stripUnit) {
  const methods = new Map();
  const byMethodName = new Map();
  for (const mod of prodMods) {
    const file = stripUnit(mod.relFile);
    const sf = mod.sourceFile;
    const walk = (n) => {
      if (ts.isClassDeclaration(n) && n.name) {
        const clsName = n.name.text;
        const fields = collectClassFieldNames(n);
        for (const m of n.members) {
          if (!ts.isMethodDeclaration(m) || !ts.isIdentifier(m.name) || !m.body || m.parameters.length === 0) continue;
          const mname = m.name.text;
          const key = `${clsName}.${mname}`;
          const line = sf.getLineAndCharacterOfPosition(m.getStart(sf)).line + 1;
          const params = m.parameters.map((p, idx) => ({ idx, name: ts.isIdentifier(p.name) ? p.name.text : "" }));
          methods.set(key, { file, line, clsName, mname, fields, assigned: collectTsAssignedThisProps(m.body), params });
          if (!byMethodName.has(mname)) byMethodName.set(mname, new Set());
          byMethodName.get(mname).add(clsName);
        }
      }
      ts.forEachChild(n, walk);
    };
    walk(sf);
  }
  return { methods, byMethodName };
}

function sameReceiverPropArg(call, idx, sf) {
  let arg = call.arguments[idx];
  if (!arg) return "";
  while (ts.isParenthesizedExpression(arg)) arg = arg.expression;
  if (!ts.isPropertyAccessExpression(arg)) return "";
  const recvText = call.expression.expression.getText(sf).replace(/\s+/g, "");
  const argRecvText = arg.expression.getText(sf).replace(/\s+/g, "");
  return argRecvText === recvText ? arg.name.text : "";
}

function resolveCallTargetClass(recv, mname, enclosingCls, byMethodName, varTypes) {
  const candidates = byMethodName.get(mname);
  if (!candidates || candidates.size === 0) return "";
  if (recv.kind === ts.SyntaxKind.ThisKeyword) return candidates.has(enclosingCls) ? enclosingCls : "";
  if (candidates.size === 1) return [...candidates][0];
  if (ts.isIdentifier(recv)) {
    const t = varTypes.get(recv.text);
    if (t && candidates.has(t)) return t;
  }
  return "";
}

function typeRefName(typeNode) {
  if (!typeNode || !ts.isTypeReferenceNode(typeNode) || !ts.isIdentifier(typeNode.typeName)) return "";
  return typeNode.typeName.text;
}

function recordVarTypeHint(n, varTypes) {
  if (!ts.isVariableDeclaration(n) && !ts.isParameter(n)) return;
  if (!ts.isIdentifier(n.name)) return;
  const fromType = typeRefName(n.type);
  if (fromType) {
    varTypes.set(n.name.text, fromType);
    return;
  }
  if (ts.isVariableDeclaration(n) && n.initializer && ts.isNewExpression(n.initializer) && ts.isIdentifier(n.initializer.expression)) {
    varTypes.set(n.name.text, n.initializer.expression.text);
  }
}

function updateRecvParamStat(stats, key, prop) {
  let st = stats.get(key);
  if (!st) {
    st = { calls: 0, field: prop, ok: prop !== "" };
    stats.set(key, st);
  }
  st.calls++;
  if (!prop || st.field !== prop) st.ok = false;
}

function recordReceiverCall(call, enclosingCls, varTypes, ctx) {
  if (!ts.isCallExpression(call) || !ts.isPropertyAccessExpression(call.expression)) return;
  const mname = call.expression.name.text;
  const clsName = resolveCallTargetClass(call.expression.expression, mname, enclosingCls, ctx.index.byMethodName, varTypes);
  const info = clsName ? ctx.index.methods.get(`${clsName}.${mname}`) : null;
  if (!info) return;
  for (const p of info.params) {
    if (p.name) updateRecvParamStat(ctx.stats, `${clsName}.${mname}:${p.idx}`, sameReceiverPropArg(call, p.idx, ctx.sf));
  }
}

function scanTsReceiverParamCalls(prodMods, index) {
  const stats = new Map();
  for (const mod of prodMods) {
    const ctx = { index, stats, sf: mod.sourceFile };
    const walk = (n, enclosingCls, varTypes) => {
      const nextCls = ts.isClassDeclaration(n) && n.name ? n.name.text : enclosingCls;
      const nextTypes = isFunctionLike(n) ? new Map(varTypes) : varTypes;
      recordVarTypeHint(n, nextTypes);
      recordReceiverCall(n, nextCls, nextTypes, ctx);
      ts.forEachChild(n, (c) => walk(c, nextCls, nextTypes));
    };
    walk(mod.sourceFile, "", new Map());
  }
  return stats;
}

function evalMethodRecvParams(mkey, info, stats) {
  const out = [];
  for (const p of info.params) {
    const st = stats.get(`${mkey}:${p.idx}`);
    if (!st || st.calls < 1 || !st.ok || !info.fields.has(st.field) || info.assigned.has(st.field)) continue;
    out.push({ file: info.file, line: info.line, rule: "redundant-receiver-param", message: `method ${mkey} takes param "${p.name}" always passed as receiver.${st.field}`, source: "tscheck:redundant-receiver-param", severity: "error", symbol: mkey, value: 1 });
  }
  return out;
}

function collectTsRedundantReceiverParams(prodMods, reportedSet, stripUnit) {
  const index = indexTsClassMethods(prodMods, stripUnit);
  if (index.methods.size === 0) return [];
  const stats = scanTsReceiverParamCalls(prodMods, index);
  const findings = [];
  for (const [mkey, info] of index.methods) {
    if (!reportedSet.has(info.file) || info.fields.size === 0) continue;
    findings.push(...evalMethodRecvParams(mkey, info, stats));
  }
  return findings;
}

function tsCallerOwner(n, owner) {
  const name = functionName(n);
  if (!name) return owner;
  if (ts.isFunctionDeclaration(n)) return name;
  if (ts.isMethodDeclaration(n) && ts.isClassDeclaration(n.parent)) {
    return `${functionName(n.parent) || "default"}.${name}`;
  }
  if (ts.isVariableDeclaration(n) && isFunctionInitializer(n.initializer)) {
    const stmt = n.parent.parent;
    if (ts.isVariableStatement(stmt) && ts.isSourceFile(stmt.parent)) return name;
  }
  return owner;
}

function addCallGraphEdge(map, key, val) {
  if (!map.has(key)) map.set(key, new Set());
  map.get(key).add(val);
}

function recordLeafCallEdge(call, owner, callers, callees) {
  const cname = tsCalleeName(call.expression);
  if (!cname || cname === owner) return;
  addCallGraphEdge(callers, cname, owner);
  if (owner) addCallGraphEdge(callees, owner, cname);
}

function buildTsLeafCallGraph(prodMods) {
  const callers = new Map();
  const callees = new Map();
  const unexportedFuncs = new Set();
  for (const mod of prodMods) {
    const visit = (n, owner) => {
      if (ts.isFunctionDeclaration(n) && n.name && !tsHasExportModifier(n)) unexportedFuncs.add(n.name.text);
      const nextOwner = tsCallerOwner(n, owner);
      if (ts.isCallExpression(n)) recordLeafCallEdge(n, nextOwner, callers, callees);
      ts.forEachChild(n, (c) => visit(c, nextOwner));
    };
    visit(mod.sourceFile, "");
  }
  return { callers, callees, unexportedFuncs };
}

function callsSharedUnexportedCore(fnName, graph) {
  const called = graph.callees.get(fnName);
  if (!called) return false;
  for (const target of called) {
    if (graph.unexportedFuncs.has(target) && (graph.callers.get(target)?.size ?? 0) >= 2) return true;
  }
  return false;
}

function countSimpleBranches(body) {
  let branches = 0;
  const countB = (c) => {
    if (ts.isIfStatement(c) || ts.isForStatement(c) || ts.isForOfStatement(c) || ts.isWhileStatement(c)) branches++;
    ts.forEachChild(c, countB);
  };
  countB(body);
  return branches;
}

function collectTsSingleCallerLeaves(prodMods, reportedSet, stripUnit) {
  const graph = buildTsLeafCallGraph(prodMods);
  const findings = [];
  for (const mod of prodMods) {
    const file = stripUnit(mod.relFile);
    if (!reportedSet.has(file)) continue;
    const sf = mod.sourceFile;
    const walk = (n) => {
      if (ts.isFunctionDeclaration(n) && n.name && n.body && !tsHasExportModifier(n) && (graph.callers.get(n.name.text)?.size ?? 0) === 1 && !callsSharedUnexportedCore(n.name.text, graph)) {
        const sLine = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
        const eLine = sf.getLineAndCharacterOfPosition(n.getEnd()).line + 1;
        if (eLine - sLine + 1 <= 6 && countSimpleBranches(n.body) <= 1) {
          const [caller] = graph.callers.get(n.name.text);
          findings.push({ file, line: sLine, rule: "single-caller-leaf", message: `unexported ${n.name.text} has 1 caller, ${eLine - sLine + 1} lines, <= 1 branch; consider inlining instead of micro-slicing`, source: "tscheck:single-caller-leaf", severity: "commit-hint", symbol: n.name.text, caller, value: 1 });
        }
      }
      ts.forEachChild(n, walk);
    };
    walk(sf);
  }
  return findings;
}

function collectTsFuncIdentRefs(prodMods) {
  const funcRefs = new Map();
  for (const mod of prodMods) {
    const visit = (n, owner) => {
      const nextOwner = ts.isFunctionDeclaration(n) && n.name ? n.name.text : owner;
      if (nextOwner && ts.isIdentifier(n)) {
        if (!funcRefs.has(n.text)) funcRefs.set(n.text, new Set());
        funcRefs.get(n.text).add(nextOwner);
      }
      ts.forEachChild(n, (c) => visit(c, nextOwner));
    };
    visit(mod.sourceFile, "");
  }
  return funcRefs;
}

function isSingleUseLiteralDecl(decl, funcRefs) {
  if (!ts.isIdentifier(decl.name) || !decl.initializer) return false;
  if (tsLiteralKey(decl.initializer) === null) return false;
  const refs = funcRefs.get(decl.name.text);
  return !!refs && refs.size === 1;
}

function collectTsFileSingleUseGlobals(sf, file, funcRefs) {
  const out = [];
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt) || tsHasExportModifier(stmt) || !(stmt.declarationList.flags & ts.NodeFlags.Let)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (isSingleUseLiteralDecl(decl, funcRefs)) {
        out.push({ file, line: sf.getLineAndCharacterOfPosition(decl.getStart(sf)).line + 1, rule: "single-use-global", message: `module-level let ${decl.name.text} is used in only 1 function; scope it locally`, source: "tscheck:single-use-global", severity: "advisory" });
      }
    }
  }
  return out;
}

function collectTsSingleUseGlobals(prodMods, reportedSet, stripUnit) {
  const funcRefs = collectTsFuncIdentRefs(prodMods);
  const findings = [];
  for (const mod of prodMods) {
    const file = stripUnit(mod.relFile);
    if (reportedSet.has(file)) findings.push(...collectTsFileSingleUseGlobals(mod.sourceFile, file, funcRefs));
  }
  return findings;
}

const TS_PROD_STR_LIMITS = { redL: TS_PROD_STR_RED_LINES, redC: TS_PROD_STR_RED_CHARS, ambL: TS_PROD_STR_AMBER_LINES, ambC: TS_PROD_STR_AMBER_CHARS };
const TS_TEST_STR_LIMITS = { redL: TS_TEST_STR_RED_LINES, redC: TS_TEST_STR_RED_CHARS, ambL: TS_TEST_STR_AMBER_LINES, ambC: TS_TEST_STR_AMBER_CHARS };

function evalTsStringSize(file, line, symbol, text, lim) {
  const lines = text.split("\n").length;
  const chars = text.length;
  if (lines > lim.redL && chars > lim.redC) {
    return { file, line, rule: "large-string-literal", message: `string literal is ${lines} lines / ${chars} chars (max ${lim.redL} lines / ${lim.redC} chars); extract to a fixture file with the proper extension`, source: "tscheck:large-string-literal", severity: "error", symbol, value: chars };
  }
  if (lines >= lim.ambL && chars >= lim.ambC) {
    return { file, line, rule: "large-string-literal", message: `string literal is ${lines} lines / ${chars} chars (approaching limit ${lim.redL} lines / ${lim.redC} chars); consider extracting to a fixture file`, source: "tscheck:large-string-literal", severity: "advisory", symbol, value: chars };
  }
  return null;
}

function tsStmtOwner(stmt) {
  if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) && stmt.name) return stmt.name.text;
  if (ts.isVariableStatement(stmt) && stmt.declarationList.declarations.length > 0 && ts.isIdentifier(stmt.declarationList.declarations[0].name)) {
    return stmt.declarationList.declarations[0].name.text;
  }
  return "module";
}

function collectTsLargeStringLiterals(modules, reportedMods, stripUnit) {
  const reportedAll = new Set(reportedMods.map((m) => stripUnit(m.relFile)));
  const findings = [];
  for (const mod of modules) {
    const file = stripUnit(mod.relFile);
    if (!reportedAll.has(file)) continue;
    const sf = mod.sourceFile;
    if (/Code generated[\s\S]*DO NOT EDIT/.test(sf.text.slice(0, 200))) continue;
    const lim = isTestFile(mod.relFile) ? TS_TEST_STR_LIMITS : TS_PROD_STR_LIMITS;
    for (const stmt of sf.statements) {
      const owner = tsStmtOwner(stmt);
      const walk = (n) => {
        if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) {
          const hit = evalTsStringSize(file, sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1, owner, n.text, lim);
          if (hit) findings.push(hit);
          return;
        }
        if (ts.isTemplateExpression(n)) {
          const hit = evalTsStringSize(file, sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1, owner, n.getText(sf).slice(1, -1), lim);
          if (hit) findings.push(hit);
          return;
        }
        ts.forEachChild(n, walk);
      };
      walk(stmt);
    }
  }
  return findings;
}

const TS_DUP_NOISE = new Set(["log", "warn", "error", "push", "map", "filter", "join", "trim", "slice", "includes", "startsWith", "endsWith", "toLowerCase", "toUpperCase", "keys", "values", "entries", "from"]);
const TS_META_FIELDS = new Set(["name", "file", "line", "id"]);
const TS_STD_METHODS = new Set(["constructor", "toString", "valueOf", "toJSON", "equals", "hashCode", "dispose", "close"]);

function tsDupControlToken(n) {
  if (ts.isIfStatement(n)) return "IF";
  if (isTsLoopNode(n)) return "LOOP";
  if (ts.isReturnStatement(n)) return "RET";
  if (ts.isThrowStatement(n)) return "THROW";
  return "";
}

function tsDupTokenize(body) {
  const toks = [];
  const callees = new Set();
  const selectors = new Set();
  const walk = (n) => {
    const ct = tsDupControlToken(n);
    if (ct) toks.push(ct);
    else if (ts.isCallExpression(n)) {
      const c = tsCalleeName(n.expression);
      if (c && !TS_DUP_NOISE.has(c)) {
        toks.push("CALL:" + c);
        callees.add(c);
      }
    }
    if (ts.isPropertyAccessExpression(n) && !TS_DUP_NOISE.has(n.name.text)) selectors.add(n.name.text);
    ts.forEachChild(n, walk);
  };
  walk(body);
  return { toks, callees, selectors };
}

function tsNgrams(toks, n) {
  const out = new Set();
  if (toks.length < n) {
    if (toks.length > 0) out.add(toks.join("|"));
    return out;
  }
  for (let i = 0; i <= toks.length - n; i++) out.add(toks.slice(i, i + n).join("|"));
  return out;
}

function tsSetStats(a, b) {
  if (a.size === 0 || b.size === 0) return { jaccard: 0, overlap: 0, inter: 0 };
  let inter = 0;
  for (const k of a) if (b.has(k)) inter++;
  return { jaccard: inter / (a.size + b.size - inter), overlap: inter / Math.min(a.size, b.size), inter };
}

const TS_BODY_PRINTER = ts.createPrinter({ removeComments: true });

function makeTsDupFinding(a, b, sevSig, symA, symB, message) {
  const [severity, signal] = sevSig.split(":");
  const pair = [symA, symB].sort();
  const spanA = { file: a.file, startLine: a.line, endLine: Math.max(a.endLine || a.line, a.line) };
  const spanB = { file: b.file, startLine: b.line, endLine: Math.max(b.endLine || b.line, b.line) };
  return { file: a.file, line: a.line, rule: "dup-code", message, source: `tscheck:dup-code:${signal}`, severity, symbol: `pair:${pair[0]}|${pair[1]}`, value: 1, spanA, spanB };
}

function tsExactBody(body, sf) {
  const stmts = body.statements;
  if (!stmts || stmts.length === 0) return "";
  const printed = TS_BODY_PRINTER.printNode(ts.EmitHint.Unspecified, body, sf);
  const norm = printed.replace(/\s+/g, " ").trim();
  const nonWs = norm.replace(/ /g, "").length;
  if (stmts.length < 2 && nonWs < 40) return "";
  return norm;
}

function buildTsDupProfile(node, meta, sf) {
  const { toks, callees, selectors } = tsDupTokenize(node.body);
  callees.delete(meta.bare);
  const exactBody = tsExactBody(node.body, sf);
  const minToks = meta.recv ? 2 : 4;
  if (toks.length < minToks && !exactBody) return null;
  const grams = toks.length >= 4 ? tsNgrams(toks, 3) : new Set();
  const bigrams = toks.length >= 2 ? tsNgrams(toks, 2) : new Set();
  const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const endLine = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
  const stmtCount = significantStatements(node.body).length;
  const cyclomatic = countCyclomatic(node);
  return { file: meta.file, line, endLine, name: meta.name, bare: meta.bare, recv: meta.recv, grams, bigrams, callees, selectors, exactBody, stmtCount, tokCount: toks.length, cyclomatic };
}

function collectClassDupProfiles(cls, sf, file, profiles) {
  const clsName = cls.name.text;
  for (const m of cls.members) {
    if (!ts.isMethodDeclaration(m) || !ts.isIdentifier(m.name) || !m.body) continue;
    const p = buildTsDupProfile(m, { file, name: `${clsName}.${m.name.text}`, bare: m.name.text, recv: clsName }, sf);
    if (p) profiles.push(p);
  }
}

function collectStmtDupProfiles(stmt, sf, file, profiles) {
  if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
    const p = buildTsDupProfile(stmt, { file, name: stmt.name.text, bare: stmt.name.text, recv: "" }, sf);
    if (p) profiles.push(p);
    return;
  }
  if (ts.isClassDeclaration(stmt) && stmt.name) collectClassDupProfiles(stmt, sf, file, profiles);
}

function indexTsDupFuncs(prodMods, stripUnit) {
  const profiles = [];
  for (const mod of prodMods) {
    const file = stripUnit(mod.relFile);
    const sf = mod.sourceFile;
    for (const stmt of sf.statements) collectStmtDupProfiles(stmt, sf, file, profiles);
  }
  return profiles;
}

function isThinDelegatingWrapper(p) {
  return (p.stmtCount <= 6 || p.tokCount <= 8) && p.cyclomatic <= 3;
}

function areTsSiblingDelegatingWrappers(a, b) {
  if (!isThinDelegatingWrapper(a) || !isThinDelegatingWrapper(b)) return false;
  for (const c of a.callees) {
    if (b.callees.has(c) && c !== a.bare && c !== b.bare) return true;
  }
  return false;
}

function isTsParallelCandidate(a, b) {
  return Boolean(a.recv && b.recv && a.recv !== b.recv && a.bare === b.bare && !TS_STD_METHODS.has(a.bare) && a.tokCount >= 2 && b.tokCount >= 2);
}

function parallelMethodTier(ov2, interCall, selSt) {
  if (ov2 >= 0.60 && (interCall >= 1 || selSt.inter >= 2)) return "high";
  if (selSt.overlap >= 0.65 && selSt.inter >= 3) return "high";
  if (ov2 >= 0.40 || (selSt.overlap >= 0.50 && selSt.inter >= 2)) return "moderate";
  return "";
}

function evalTsParallelMethod(a, b) {
  if (!isTsParallelCandidate(a, b) || areTsSiblingDelegatingWrappers(a, b)) return null;
  const ov2 = tsSetStats(a.bigrams, b.bigrams).overlap;
  const interCall = tsSetStats(a.callees, b.callees).inter;
  const selSt = tsSetStats(a.selectors, b.selectors);
  const tier = parallelMethodTier(ov2, interCall, selSt);
  if (!tier) return null;
  const selScore = selSt.inter >= 2 ? selSt.overlap : 0;
  const score = Math.max(ov2, selScore).toFixed(2);
  const suffix = tier === "high"
    ? "double-check whether shared logic can be extracted without changing error contracts or log levels"
    : "double-check whether shared setup can be extracted";
  const msg = `parallel receiver methods ${a.name} (${a.file}) and ${b.name} (${b.file}) duplicate logic (overlap=${score}); ${suffix}`;
  return makeTsDupFinding(a, b, "advisory:parallel-method", a.name, b.name, msg);
}

function evalTsFuncPair(a, b) {
  if (a.exactBody && a.exactBody === b.exactBody) {
    return makeTsDupFinding(a, b, "error:exact-body", a.name, b.name, `exact duplicate function body: ${a.name} (${a.file}) and ${b.name} (${b.file})`);
  }
  const parallel = evalTsParallelMethod(a, b);
  if (parallel) return parallel;
  if (a.grams.size === 0 || b.grams.size === 0) return null;
  if (tsSetStats(a.callees, b.callees).inter < 1) return null;
  if (areTsSiblingDelegatingWrappers(a, b)) return null;
  const tStat = tsSetStats(a.grams, b.grams);
  if (tStat.jaccard >= 0.45) {
    return makeTsDupFinding(a, b, "advisory:similar-function", a.name, b.name, `duplicated function logic: ${a.name} (${a.file}) and ${b.name} (${b.file}) share 3-gram jaccard=${tStat.jaccard.toFixed(2)}`);
  }
  return null;
}

function collectTsDupFuncs(prodMods, reportedAll, stripUnit) {
  const profiles = indexTsDupFuncs(prodMods, stripUnit);
  const out = [];
  for (let i = 0; i < profiles.length; i++) {
    for (let j = i + 1; j < profiles.length; j++) {
      const a = profiles[i], b = profiles[j];
      if (!reportedAll.has(a.file) && !reportedAll.has(b.file)) continue;
      const hit = evalTsFuncPair(a, b);
      if (hit) out.push(hit);
    }
  }
  return out;
}

function tsTypedFieldToken(name, typeNode, sf) {
  const normName = name.toLowerCase();
  if (!typeNode) return normName;
  const normType = typeNode.getText(sf).replace(/\s+/g, "").toLowerCase();
  return normType ? `${normName}:${normType}` : normName;
}

function classifyTsInterfaceEntry(stmt, sf, file, line) {
  const methods = new Set(), fields = new Set(), typedFields = new Set();
  for (const m of stmt.members) {
    if (ts.isMethodSignature(m) && ts.isIdentifier(m.name)) methods.add(`${m.name.text}/${m.parameters.length}`);
    else if (ts.isPropertySignature(m) && ts.isIdentifier(m.name)) {
      fields.add(m.name.text);
      typedFields.add(tsTypedFieldToken(m.name.text, m.type, sf));
    }
  }
  const kind = methods.size >= 2 ? "iface" : /(Config|Options|Request|Response)$/.test(stmt.name.text) ? "config" : "struct";
  return { file, line, name: stmt.name.text, kind, fields, typedFields, methods };
}

function collectTsClassMembers(members, sf) {
  const fields = new Set(), typedFields = new Set(), methods = new Set();
  for (const m of members) {
    if (!m.name || !ts.isIdentifier(m.name)) continue;
    if (ts.isPropertyDeclaration(m)) {
      fields.add(m.name.text);
      typedFields.add(tsTypedFieldToken(m.name.text, m.type, sf));
    } else if (ts.isMethodDeclaration(m)) {
      methods.add(`${m.name.text}/${m.parameters.length}`);
    }
  }
  return { fields, typedFields, methods };
}

function classifyTsClassEntry(stmt, sf, file, line, isTest, isTd) {
  const isMock = isTd && /(mock|fake|stub)/i.test(stmt.name.text);
  if (isTest && !isMock) return null;
  const { fields, typedFields, methods } = collectTsClassMembers(stmt.members, sf);
  const kind = isMock ? "mock" : stmt.name.text.endsWith("Error") ? "error" : "struct";
  return { file, line, name: stmt.name.text, kind, fields, typedFields, methods };
}

function classifyTsTypeEntry(stmt, sf, file, isTest, isTd) {
  const line = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
  const endLine = sf.getLineAndCharacterOfPosition(stmt.getEnd()).line + 1;
  if (ts.isEnumDeclaration(stmt) && !isTest) {
    const vals = new Set(stmt.members.map((m) => (m.initializer && ts.isStringLiteral(m.initializer) ? m.initializer.text.toLowerCase() : m.name.getText(sf).toLowerCase())));
    return { file, line, endLine, name: stmt.name.text, kind: "enum", fields: vals, typedFields: vals, methods: new Set() };
  }
  if (ts.isInterfaceDeclaration(stmt) && !isTest) return { ...classifyTsInterfaceEntry(stmt, sf, file, line), endLine };
  if (ts.isClassDeclaration(stmt) && stmt.name) {
    const entry = classifyTsClassEntry(stmt, sf, file, line, isTest, isTd);
    return entry ? { ...entry, endLine } : null;
  }
  return null;
}

function evalTsFieldPair(a, b) {
  if (a.kind === "error") {
    const nonMeta = [...a.fields].filter((k) => b.fields.has(k) && !TS_META_FIELDS.has(k)).length;
    const st = tsSetStats(a.fields, b.fields);
    if (nonMeta < 2 || st.jaccard < 0.60) return null;
    return makeTsDupFinding(a, b, "error:duplicate-error", a.name, b.name, `duplicated error: ${a.name} (${a.file}) and ${b.name} (${b.file}) share field jaccard=${st.jaccard.toFixed(2)}`);
  }
  const nonMetaTyped = [...a.typedFields].filter((k) => b.typedFields.has(k) && !TS_META_FIELDS.has(k.split(":")[0])).length;
  const st = tsSetStats(a.typedFields, b.typedFields);
  if (nonMetaTyped < 3 || st.jaccard < 0.65) return null;
  return makeTsDupFinding(a, b, "advisory:duplicate-struct", a.name, b.name, `duplicated ${a.kind}: ${a.name} (${a.file}) and ${b.name} (${b.file}) share fields (jaccard=${st.jaccard.toFixed(2)}); double-check whether they share one domain lifecycle before unifying`);
}

function isTsIfaceExcluded(file, relFile, prefixes) {
  for (const p of prefixes) {
    if (file === p || file.startsWith(`${p}/`) || relFile === p || relFile.startsWith(`${p}/`)) return true;
  }
  return false;
}

function filterTsDupTypeEntries(entries, dupOpts) {
  const out = [];
  for (const e of entries) {
    if (e.kind === "config" && !dupOpts.dupConfigs) continue;
    if (e.kind === "iface" && (!dupOpts.dupInterfaces || isTsIfaceExcluded(e.file, e.relFile, dupOpts.dupIfaceExclude))) continue;
    out.push(e.kind === "config" ? { ...e, kind: "struct" } : e);
  }
  return out;
}

function evalTsExactOrPartialSet(a, b, setA, setB, sigName) {
  const st = tsSetStats(setA, setB);
  if (st.overlap < 0.70 || st.inter < 2) return null;
  const itemWord = sigName === "duplicate-enum" ? "values" : "methods";
  if (setA.size === setB.size && st.inter === setA.size) {
    return makeTsDupFinding(a, b, `error:${sigName}`, a.name, b.name, `exact duplicated ${a.kind}: ${a.name} (${a.file}) and ${b.name} (${b.file}) share all ${st.inter} ${itemWord} (jaccard=1.00)`);
  }
  return makeTsDupFinding(a, b, `advisory:${sigName}`, a.name, b.name, `duplicated ${a.kind}: ${a.name} (${a.file}) and ${b.name} (${b.file}) share ${st.inter} ${itemWord} (overlap=${st.overlap.toFixed(2)}); double-check whether these belong in a shared definition`);
}

function evalTsTypePair(a, b) {
  if (a.kind !== b.kind) return null;
  if (a.kind === "iface" || a.kind === "mock") {
    return evalTsExactOrPartialSet(a, b, a.methods, b.methods, a.kind === "iface" ? "duplicate-interface" : "duplicate-mock");
  }
  if (a.kind === "enum") return evalTsExactOrPartialSet(a, b, a.fields, b.fields, "duplicate-enum");
  return evalTsFieldPair(a, b);
}

function indexTsDupTypes(modules, stripUnit) {
  const entries = [];
  for (const mod of modules) {
    const file = stripUnit(mod.relFile);
    const isTest = isTestFile(mod.relFile);
    const isTd = isTest || file.includes("testutils") || file.includes("testhelpers");
    for (const stmt of mod.sourceFile.statements) {
      const entry = classifyTsTypeEntry(stmt, mod.sourceFile, file, isTest, isTd);
      if (entry) entries.push({ ...entry, relFile: mod.relFile });
    }
  }
  return entries;
}

function collectTsDupTypes(modules, reportedAll, stripUnit, dupOpts) {
  const entries = filterTsDupTypeEntries(indexTsDupTypes(modules, stripUnit), dupOpts);
  const out = [];
  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      if (!reportedAll.has(entries[i].file) && !reportedAll.has(entries[j].file)) continue;
      const hit = evalTsTypePair(entries[i], entries[j]);
      if (hit) out.push(hit);
    }
  }
  return out;
}

function collectTsDupCodeFindings(modules, prodMods, reportedMods, stripUnit, dupOpts) {
  const reportedAll = new Set(reportedMods.map((m) => stripUnit(m.relFile)));
  return [...collectTsDupFuncs(prodMods, reportedAll, stripUnit), ...collectTsDupTypes(modules, reportedAll, stripUnit, dupOpts)];
}

const TS_TYPE_DECL_KINDS = new Set(["class", "interface", "enum", "type"]);
const TS_INDEX_FILE_RE = /^index\.[cm]?[jt]sx?$/i;
const TS_TEST_SUITE_NAMES = new Set(["describe", "context", "suite"]);
const TS_TEST_CASE_NAMES = new Set(["test", "it"]);

function indexModReExportsTarget(indexMod, targetFile, corpus) {
  for (const stmt of indexMod.sourceFile.statements) {
    if (!ts.isExportDeclaration(stmt) || !stmt.moduleSpecifier || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const resolved = resolveModuleSpecifier(stmt.moduleSpecifier.text, indexMod.file, corpus.dir, corpus.fileSet, corpus.config);
    if (resolved === targetFile) return true;
  }
  for (const imp of indexMod.imports) {
    if (!indexMod.localToExported.has(imp.local)) continue;
    const resolved = resolveModuleSpecifier(imp.specifier, indexMod.file, corpus.dir, corpus.fileSet, corpus.config);
    if (resolved === targetFile) return true;
  }
  return false;
}

function isTsPrivateOnlyFile(mod, indexByDir, corpus) {
  if (mod.declarations.some((d) => TS_TYPE_DECL_KINDS.has(d.kind))) return false;
  if (!hasExportBoundary(mod)) return true;
  if (mod.exportNames.size > 0 && [...mod.exportNames].every((n) => n.startsWith("_"))) return true;
  const dirKey = path.posix.dirname(mod.relFile);
  const idxMod = indexByDir.get(dirKey) || indexByDir.get(".");
  if (!idxMod || idxMod === mod) return false;
  return !indexModReExportsTarget(idxMod, toPosix(mod.file), corpus);
}

function buildTsFileMetrics(prodMods, allFunctions) {
  const metrics = new Map();
  for (const mod of prodMods) {
    metrics.set(mod.relFile, { totalCognitive: 0, funcCount: 0, lines: productionLinesOf(mod.sourceText) });
  }
  for (const fn of allFunctions) {
    const rel = fn.id.split("#")[0];
    const entry = metrics.get(rel);
    if (!entry) continue;
    entry.totalCognitive += fn.cognitive;
    entry.funcCount += 1;
  }
  return metrics;
}

function addExternalCaller(callerMap, targetRel, callerRel) {
  if (targetRel === callerRel) return;
  if (!callerMap.has(targetRel)) callerMap.set(targetRel, new Set());
  callerMap.get(targetRel).add(callerRel);
}

function recordTsModImportCallers(callerMap, mod, prodRelByFile, funcNamesByRel, corpus) {
  for (const imp of mod.imports) {
    const resolved = resolveModuleSpecifier(imp.specifier, mod.file, corpus.dir, corpus.fileSet, corpus.config);
    const targetRel = resolved ? prodRelByFile.get(resolved) : null;
    if (!targetRel) continue;
    const targetFuncs = funcNamesByRel.get(targetRel);
    if (imp.isNamespace || targetFuncs.has(imp.imported) || imp.imported === "default") {
      addExternalCaller(callerMap, targetRel, mod.relFile);
    }
  }
}

function buildTsExternalCallerFiles(prodMods, allFunctions, corpus) {
  const callerMap = new Map();
  const prodRelByFile = new Map();
  const funcNamesByRel = new Map();
  for (const mod of prodMods) {
    prodRelByFile.set(toPosix(mod.file), mod.relFile);
    funcNamesByRel.set(mod.relFile, new Set(mod.declarations.filter((d) => d.kind === "function").map((d) => d.name)));
  }
  for (const fn of allFunctions) {
    const callerRel = fn.id.split("#")[0];
    for (const calleeId of fn.resolvedCallees) {
      const targetRel = calleeId.split("#")[0];
      if (funcNamesByRel.has(targetRel)) addExternalCaller(callerMap, targetRel, callerRel);
    }
  }
  for (const mod of prodMods) recordTsModImportCallers(callerMap, mod, prodRelByFile, funcNamesByRel, corpus);
  return callerMap;
}

function isTsSharedHelperFile(stats, callerCount) {
  return callerCount >= 2 && (stats.funcCount >= 2 || stats.lines >= 35);
}

function isTsFragmentFile(stats, minFileCog) {
  return stats.totalCognitive < minFileCog && !(stats.funcCount >= 3 && stats.lines >= 60);
}

function evalTsFileBudget(mod, file, state, opts) {
  if (!isTsPrivateOnlyFile(mod, state.indexByDir, state.corpus)) return null;
  const stats = state.metrics.get(mod.relFile);
  if (!stats || stats.funcCount < 1) return null;
  const rawCallers = state.callerMap.get(mod.relFile);
  if (!rawCallers || rawCallers.size < 1) return null;
  if (isTsSharedHelperFile(stats, rawCallers.size)) return null;
  const callers = [...rawCallers].map(state.stripUnit).sort();
  if (isTsFragmentFile(stats, opts.minFileCog)) {
    return {
      file,
      line: 1,
      rule: "fragment-file",
      message: `private-only file ${file} has total_cognitive=${stats.totalCognitive} (min ${opts.minFileCog}) and 0 types/exports; inline into caller file(s) ${callers.join(", ")}`,
      source: "tscheck:fragment-file",
      severity: "error",
      symbol: file,
      value: 1,
    };
  }
  const calm = [...rawCallers]
    .filter((c) => {
      const cs = state.metrics.get(c);
      return cs && cs.totalCognitive < opts.splitFileCog && cs.lines < 450;
    })
    .map(state.stripUnit)
    .sort();
  if (calm.length === 0) return null;
  return {
    file,
    line: 1,
    rule: "premature-file-split",
    message: `private-only file ${file} split prematurely while caller file(s) ${calm.join(", ")} are below split budget (cognitive < ${opts.splitFileCog}, lines < 450); keep helpers in ${calm.join(", ")}`,
    source: "tscheck:premature-file-split",
    severity: "error",
    symbol: file,
    value: 1,
  };
}

function collectTsFileBudgetFindings(prodMods, reportedSet, allFunctions, corpus, stripUnit, opts) {
  const indexByDir = new Map();
  for (const mod of prodMods) {
    if (TS_INDEX_FILE_RE.test(path.posix.basename(mod.relFile))) {
      indexByDir.set(path.posix.dirname(mod.relFile), mod);
    }
  }
  const state = {
    indexByDir,
    corpus,
    stripUnit,
    metrics: buildTsFileMetrics(prodMods, allFunctions),
    callerMap: buildTsExternalCallerFiles(prodMods, allFunctions, corpus),
  };
  const findings = [];
  for (const mod of prodMods) {
    const file = stripUnit(mod.relFile);
    if (!reportedSet.has(file)) continue;
    const hit = evalTsFileBudget(mod, file, state, opts);
    if (hit) findings.push(hit);
  }
  return findings;
}

function buildTsProdCallGraph(allFunctions) {
  const prodById = new Map();
  const prodCallees = new Map();
  const prodCallers = new Map();
  for (const fn of allFunctions) {
    prodById.set(fn.id, fn);
    prodCallees.set(fn.id, new Set());
    prodCallers.set(fn.id, new Set());
  }
  for (const fn of allFunctions) {
    for (const calleeId of fn.resolvedCallees) {
      if (calleeId === fn.id || !prodById.has(calleeId)) continue;
      prodCallees.get(fn.id).add(calleeId);
      prodCallers.get(calleeId).add(fn.id);
    }
  }
  return { prodById, prodCallees, prodCallers };
}

function isTsPrivateProdFunc(fn) {
  if (!fn.exported) return true;
  const bare = fn.name.includes(".") ? fn.name.split(".").pop() : fn.name;
  return bare.startsWith("_");
}

function collectTsSingleCallerAncestors(gId, graph) {
  const ancestors = [];
  const visited = new Set([gId]);
  let currId = gId;
  while (true) {
    const callers = graph.prodCallers.get(currId);
    if (!callers || callers.size !== 1) break;
    const [nextId] = callers;
    if (visited.has(nextId)) break;
    visited.add(nextId);
    const anc = graph.prodById.get(nextId);
    if (!anc) break;
    ancestors.push(anc);
    if (!isTsPrivateProdFunc(anc)) break;
    currId = nextId;
  }
  return ancestors;
}

function collectTestProdCallees(fnNode, mod, corpus, prodById) {
  const callees = new Set();
  const walk = (n) => {
    if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
      const resolved = resolveCallee(n.expression, mod, corpus);
      if (resolved && prodById.has(resolved)) callees.add(resolved);
    }
    ts.forEachChild(n, walk);
  };
  if (fnNode.body) walk(fnNode.body);
  return callees;
}

function hasTsTestMatrixConstruct(body, isEachCall) {
  if (isEachCall) return true;
  let found = false;
  const walk = (n) => {
    if (found) return;
    if (isTsLoopNode(n)) { found = true; return; }
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "forEach") {
      found = true;
      return;
    }
    ts.forEachChild(n, walk);
  };
  if (body) walk(body);
  return found;
}

function testCallBaseInfo(expr) {
  if (ts.isIdentifier(expr)) return { base: expr.text, isEach: false };
  if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression)) {
    return { base: expr.expression.text, isEach: expr.name.text === "each" };
  }
  if (ts.isCallExpression(expr)) {
    const inner = testCallBaseInfo(expr.expression);
    return inner ? { base: inner.base, isEach: inner.isEach } : null;
  }
  return null;
}

function extractTsTestCallInfo(call, sf) {
  const info = testCallBaseInfo(call.expression);
  if (!info) return null;
  const isSuite = TS_TEST_SUITE_NAMES.has(info.base);
  const isCase = TS_TEST_CASE_NAMES.has(info.base);
  if (!isSuite && !isCase) return null;
  const fnNode = call.arguments.find((a) => isFunctionLike(a));
  if (!fnNode || !fnNode.body) return null;
  const first = call.arguments[0];
  const line = sf.getLineAndCharacterOfPosition(call.getStart(sf)).line + 1;
  const title = first && (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first)) ? first.text : `${info.base}@L${line}`;
  return { kind: isSuite ? "suite" : "test", name: title, fnNode, line, isEach: info.isEach };
}

const TS_CMP_OPS = new Set([
  ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.LessThanToken, ts.SyntaxKind.LessThanEqualsToken,
  ts.SyntaxKind.GreaterThanToken, ts.SyntaxKind.GreaterThanEqualsToken,
]);

function tsMatrixNodeToken(n, prodNames) {
  const ct = tsDupControlToken(n);
  if (ct) return ct;
  if (ts.isBinaryExpression(n) && TS_CMP_OPS.has(n.operatorToken.kind)) return "CMP";
  if (ts.isCallExpression(n)) {
    const c = tsCalleeName(n.expression);
    if (c && !TS_DUP_NOISE.has(c)) return prodNames.has(c) ? "CALL:PROD" : `CALL:${c}`;
  }
  return "";
}

function collectTsMatrixTokens(body, prodById) {
  if (!body) return [];
  const prodNames = new Set();
  for (const fn of prodById.values()) prodNames.add(fn.name.split(".").pop());
  const toks = [];
  const walk = (n) => {
    const tk = tsMatrixNodeToken(n, prodNames);
    if (tk) toks.push(tk);
    ts.forEachChild(n, walk);
  };
  walk(body);
  return toks;
}

function buildTsTestFuncRecord(meta, mod, corpus, prodById) {
  const prodCallees = collectTestProdCallees(meta.fnNode, mod, corpus, prodById);
  const toks = collectTsMatrixTokens(meta.fnNode.body, prodById);
  const isMatrix = toks.length >= 5 && hasTsTestMatrixConstruct(meta.fnNode.body, meta.isEach);
  const grams = isMatrix ? tsNgrams(toks, 3) : new Set();
  return { id: `${meta.file}:${meta.line}:${meta.name}`, file: meta.file, line: meta.line, name: meta.name, prodCallees, isMatrix, grams, fnNode: meta.fnNode, isEach: meta.isEach, callNode: meta.callNode || null, mod };
}

function isNamedTestVarDecl(decl) {
  return ts.isIdentifier(decl.name) && /^test/i.test(decl.name.text) && isFunctionInitializer(decl.initializer) && Boolean(decl.initializer.body);
}

function namedTestFnDecl(stmt, sf, file) {
  if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body && /^test/i.test(stmt.name.text)) {
    return { name: stmt.name.text, fnNode: stmt, file, line: sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1, isEach: false };
  }
  if (!ts.isVariableStatement(stmt)) return null;
  const hit = stmt.declarationList.declarations.find(isNamedTestVarDecl);
  if (!hit) return null;
  return { name: hit.name.text, fnNode: hit.initializer, file, line: sf.getLineAndCharacterOfPosition(hit.getStart(sf)).line + 1, isEach: false };
}

function collectModTestFuncs(mod, corpus, prodById, stripUnit) {
  const out = [];
  const file = stripUnit(mod.relFile);
  const sf = mod.sourceFile;
  const walkBlock = (node, suitePrefix) => {
    const stmts = ts.isSourceFile(node) || ts.isBlock(node) ? node.statements : [];
    for (const stmt of stmts) {
      const named = namedTestFnDecl(stmt, sf, file);
      if (named) { out.push(buildTsTestFuncRecord(named, mod, corpus, prodById)); continue; }
      if (!ts.isExpressionStatement(stmt) || !ts.isCallExpression(stmt.expression)) continue;
      const callInfo = extractTsTestCallInfo(stmt.expression, sf);
      if (!callInfo) continue;
      const fullName = suitePrefix ? `${suitePrefix} > ${callInfo.name}` : callInfo.name;
      if (callInfo.kind === "suite") { walkBlock(callInfo.fnNode.body, fullName); continue; }
      out.push(buildTsTestFuncRecord({ name: fullName, fnNode: callInfo.fnNode, file, line: callInfo.line, isEach: callInfo.isEach, callNode: stmt.expression }, mod, corpus, prodById));
    }
  };
  walkBlock(sf, "");
  return out;
}

function collectReportedTestFunctions(reportedModules, corpus, stripUnit) {
  const emptyProd = new Map();
  const out = [];
  for (const mod of reportedModules) {
    if (!isTestFile(mod.relFile)) continue;
    for (const tf of collectModTestFuncs(mod, corpus, emptyProd, stripUnit)) {
      out.push({ file: tf.file, line: tf.line, name: tf.name });
    }
  }
  return out;
}

const TS_FACTORY_NAME_RE = /^_*(?:new|make)[A-Z_]/;

function unwrapTsExpr(expr) {
  let cur = expr;
  while (cur && (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur) || ts.isSatisfiesExpression(cur))) {
    cur = cur.expression;
  }
  return cur;
}

function isTsConstructExpr(expr) {
  const e = unwrapTsExpr(expr);
  return Boolean(e && (ts.isObjectLiteralExpression(e) || ts.isNewExpression(e)));
}

function collectConstructedVarNames(body) {
  const names = new Set();
  for (const stmt of body.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const d of stmt.declarationList.declarations) {
      if (ts.isIdentifier(d.name) && isTsConstructExpr(d.initializer)) names.add(d.name.text);
    }
  }
  return names;
}

function isConstructedReturn(stmt, constructedVars) {
  if (!ts.isReturnStatement(stmt) || !stmt.expression) return false;
  const e = unwrapTsExpr(stmt.expression);
  if (isTsConstructExpr(e)) return true;
  return Boolean(e && ts.isIdentifier(e) && constructedVars.has(e.text));
}

function returnsTsConstructedInstance(fnNode) {
  const body = fnNode && fnNode.body;
  if (!body) return false;
  if (!ts.isBlock(body)) return isTsConstructExpr(body);
  const constructedVars = collectConstructedVarNames(body);
  return body.statements.some((stmt) => isConstructedReturn(stmt, constructedVars));
}

function isTsFactoryHelper(fn) {
  const bare = fn.name.includes(".") ? fn.name.split(".").pop() : fn.name;
  if (TS_FACTORY_NAME_RE.test(bare)) return true;
  return Boolean(fn.cognitive === 0 && fn.returnsConstructed);
}

function testCallsExportedProd(tf, prodById) {
  for (const cid of tf.prodCallees) {
    const fn = prodById.get(cid);
    if (fn && !isTsPrivateProdFunc(fn)) return true;
  }
  return false;
}

function compareTestRefs(a, b) {
  return a.file.localeCompare(b.file) || a.name.localeCompare(b.name);
}

function collectLayerAncCandidates(gId, state) {
  const candidates = [];
  for (const anc of collectTsSingleCallerAncestors(gId, state.graph)) {
    const ancTests = state.testsByCallee.get(anc.id);
    if (!ancTests) continue;
    for (const t2 of ancTests) candidates.push({ anc, t2 });
  }
  candidates.sort((a, b) => compareTestRefs(a.t2, b.t2) || a.anc.name.localeCompare(b.anc.name));
  return candidates;
}

function collectLayerMatchForTest(t1, candidates, reportedAll) {
  const matched = candidates.filter((c) => c.t2.id !== t1.id);
  if (matched.length === 0) return null;
  if (!reportedAll.has(t1.file) && !matched.some((c) => reportedAll.has(c.t2.file))) return null;
  const ancTestIds = [...new Set(matched.map((c) => `${c.t2.file}:${c.t2.name}`))];
  return { first: matched[0], ancTestIds };
}

function evalTsLayerHelper(gId, g, state) {
  const directTests = state.testsByCallee.get(gId);
  if (!directTests || directTests.length === 0) return [];
  const candidates = collectLayerAncCandidates(gId, state);
  if (candidates.length === 0) return [];
  const sortedDirect = [...directTests].sort(compareTestRefs);
  const out = [];
  for (const t1 of sortedDirect) {
    if (testCallsExportedProd(t1, state.graph.prodById)) continue;
    const match = collectLayerMatchForTest(t1, candidates, state.reportedAll);
    if (!match) continue;
    const sym = `layer-test:${t1.file}:${t1.name}|${match.ancTestIds.join(",")}`;
    if (state.seen.has(sym)) continue;
    state.seen.add(sym);
    out.push({
      file: t1.file,
      line: t1.line,
      rule: "redundant-layer-test",
      message: `test ${t1.name} (${t1.file}) directly tests single-caller private helper ${g.name} (cognitive=${g.cognitive}); double-check whether ${g.name} is already fully exercised through ${match.first.anc.name} (${match.first.t2.name}) before keeping a separate private-helper test`,
      source: "tscheck:redundant-layer-test",
      severity: "advisory",
      symbol: sym,
      value: 1,
    });
  }
  return out;
}

function collectTsRedundantLayerTests(testFuncs, graph, reportedAll) {
  const testsByCallee = new Map();
  for (const tf of testFuncs) {
    for (const cid of tf.prodCallees) {
      if (!testsByCallee.has(cid)) testsByCallee.set(cid, []);
      testsByCallee.get(cid).push(tf);
    }
  }
  const state = { graph, testsByCallee, reportedAll, seen: new Set() };
  const findings = [];
  for (const [gId, g] of graph.prodById) {
    if (!isTsPrivateProdFunc(g) || g.cognitive > 10 || (graph.prodCallers.get(gId)?.size ?? 0) !== 1 || isTsFactoryHelper(g)) continue;
    findings.push(...evalTsLayerHelper(gId, g, state));
  }
  return findings;
}

function tsProdReaches(startId, targetId, prodCallees) {
  const visited = new Set([startId]);
  const queue = [startId];
  while (queue.length > 0) {
    const curr = queue.shift();
    for (const next of prodCallees.get(curr) || []) {
      if (next === targetId) return true;
      if (!visited.has(next)) { visited.add(next); queue.push(next); }
    }
  }
  return false;
}

function isRedundantMatrixEdge(caller, callee) {
  if (!caller || !callee) return false;
  if (isTsPrivateProdFunc(callee)) return true;
  return caller.cognitive <= 1 && caller.cyclomatic <= 2;
}

function matchTsMatrixPair(fId, gId, graph) {
  if (fId === gId) return null;
  const f = graph.prodById.get(fId);
  const g = graph.prodById.get(gId);
  if (tsProdReaches(fId, gId, graph.prodCallees) && isRedundantMatrixEdge(f, g)) return [f.name, g.name];
  if (tsProdReaches(gId, fId, graph.prodCallees) && isRedundantMatrixEdge(g, f)) return [g.name, f.name];
  return null;
}

function findTsCalleeReaching(callees, targetId, excludeId, prodCallees) {
  for (const cid of callees) {
    if (cid === excludeId) continue;
    if (cid === targetId || tsProdReaches(cid, targetId, prodCallees)) return cid;
  }
  return "";
}

function isTsSharedPrivateHelper(h) {
  return isTsPrivateProdFunc(h) && h.cognitive >= 2 && !isTsFactoryHelper(h);
}

function findTsSharedPrivateCallee(calleesA, calleesB, graph) {
  for (const [hId, h] of graph.prodById) {
    if (!isTsSharedPrivateHelper(h)) continue;
    let aId = findTsCalleeReaching(calleesA, hId, "", graph.prodCallees);
    if (!aId) continue;
    let bId = findTsCalleeReaching(calleesB, hId, aId, graph.prodCallees);
    if (!bId) {
      aId = findTsCalleeReaching(calleesA, hId, aId, graph.prodCallees);
      bId = aId ? findTsCalleeReaching(calleesB, hId, aId, graph.prodCallees) : "";
    }
    if (aId && bId) return [`${graph.prodById.get(aId).name}/${graph.prodById.get(bId).name}`, h.name];
  }
  return null;
}

function findTsMatrixCallEdge(t1, t2, graph) {
  for (const fId of t1.prodCallees) {
    for (const gId of t2.prodCallees) {
      const edge = matchTsMatrixPair(fId, gId, graph);
      if (edge) return edge;
    }
  }
  return findTsSharedPrivateCallee(t1.prodCallees, t2.prodCallees, graph);
}

function tsMatrixGramStats(ga, gb) {
  const st = tsSetStats(ga, gb);
  return st.jaccard >= 0.60 || (st.overlap >= 0.65 && st.inter >= 4) ? st : null;
}

function collectTsDuplicateTestMatrices(testFuncs, graph, reportedAll) {
  const matrices = testFuncs.filter((tf) => tf.isMatrix && tf.grams.size > 0 && tf.prodCallees.size > 0);
  const findings = [];
  for (let i = 0; i < matrices.length; i++) {
    for (let j = i + 1; j < matrices.length; j++) {
      const t1 = matrices[i], t2 = matrices[j];
      if (!reportedAll.has(t1.file) && !reportedAll.has(t2.file)) continue;
      const st = tsMatrixGramStats(t1.grams, t2.grams);
      if (!st) continue;
      const edge = findTsMatrixCallEdge(t1, t2, graph);
      if (!edge) continue;
      const pair = [`${t1.file}:${t1.name}`, `${t2.file}:${t2.name}`].sort();
      findings.push({
        file: t1.file,
        line: t1.line,
        rule: "duplicate-test-matrix",
        message: `duplicate test matrix (jaccard=${st.jaccard.toFixed(2)}, overlap=${st.overlap.toFixed(2)}); double-check whether ${t1.name} and ${t2.name} replay the same table assertions across ${edge[0]} -> ${edge[1]}`,
        source: "tscheck:duplicate-test-matrix",
        severity: "advisory",
        symbol: `test-matrix:${pair[0]}|${pair[1]}`,
        value: 1,
      });
    }
  }
  return findings;
}

function collectTsRedundantTestFindings(modules, reportedMods, allFunctions, corpus, stripUnit) {
  const testMods = modules.filter((m) => isTestFile(m.relFile));
  if (testMods.length === 0 || allFunctions.length === 0) return [];
  const graph = buildTsProdCallGraph(allFunctions);
  const reportedAll = new Set(reportedMods.map((m) => stripUnit(m.relFile)));
  const testFuncs = [];
  for (const mod of testMods) testFuncs.push(...collectModTestFuncs(mod, corpus, graph.prodById, stripUnit));
  if (testFuncs.length < 2) return [];
  return [
    ...collectTsRedundantLayerTests(testFuncs, graph, reportedAll),
    ...collectTsDuplicateTestMatrices(testFuncs, graph, reportedAll),
  ];
}

const ITER2_RULE_DEPS = {
  isTestFile,
  resolveCallee,
  tsCalleeName,
  tsDupControlToken,
  tsNgrams,
  tsSetStats,
  hasTsTestMatrixConstruct,
  compareTestRefs,
  tsStmtOwner,
  collectModTestFuncs,
  buildTsProdCallGraph,
  unwrapTsExpr,
};

function collectDesignRuleFindings(analysis, options) {
  const { modules, productionModules, reportedModules, allFunctions, corpus, stripUnit } = analysis;
  const reportedSet = new Set(productionModules.map((m) => stripUnit(m.relFile)));
  const prodMods = modules.filter((m) => !isTestFile(m.relFile));
  const findings = [
    ...collectTsModeParamFindings(prodMods, reportedSet, stripUnit),
    ...collectTsEagerErrorFindings(prodMods, reportedSet, stripUnit),
    ...collectTsTypeLifetimeFindings(modules, prodMods, reportedSet, stripUnit),
    ...collectTsWideReturnTuples(prodMods, reportedSet, stripUnit),
    ...collectTsRedundantReceiverParams(prodMods, reportedSet, stripUnit),
    ...collectTsSingleCallerLeaves(prodMods, reportedSet, stripUnit),
    ...collectTsSingleUseGlobals(prodMods, reportedSet, stripUnit),
    ...collectTsLargeStringLiterals(modules, reportedModules, stripUnit),
    ...collectTsDupCodeFindings(modules, prodMods, reportedModules, stripUnit, options),
    ...collectTsFileBudgetFindings(prodMods, reportedSet, allFunctions, corpus, stripUnit, options),
    ...collectTsRedundantTestFindings(modules, reportedModules, allFunctions, corpus, stripUnit),
    ...collectIter2RuleFindings(analysis, ITER2_RULE_DEPS),
  ];
  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule));
  return findings;
}

const VALUE_FLAGS = { "-dir": "dir", "-unit": "unit", "-file": "file", "-reference": "reference", "-root": "root" };
const SIMPLE_FLAGS = { "-shallow": "shallow", "-staged": "staged", "-underscore-private": "underscorePrivate" };

function parseListOption(args, opts, key) {
  while (args.length && !args[0].startsWith("-")) opts[key].push(args.shift());
}

function parseDiffOption(args, opts) {
  const value = args.shift();
  if (value !== "HEAD") throw new Error("-diff only supports HEAD");
  opts.diff = true;
}

function parseTimeoutOption(args, opts) {
  const value = Number(args.shift());
  if (!Number.isInteger(value) || value < 0) throw new Error("-timeout-ms must be a non-negative integer");
  opts.timeoutMs = value;
}

function parseBoolFlag(name, raw) {
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new Error(`${name} must be true or false, got "${raw}"`);
}

function splitExcludePrefixes(raw) {
  return String(raw || "")
    .split(",")
    .map((s) => s.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/$/, ""))
    .filter(Boolean);
}

function readFlagValue(arg, args, prefix) {
  return arg.startsWith(`${prefix}=`) ? arg.slice(prefix.length + 1) : args.shift();
}

function parseNonNegIntFlag(name, raw) {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) throw new Error(`${name} must be a non-negative integer`);
  return value;
}

function matchFlag(arg, name) {
  return arg === `-${name}` || arg === `--${name}` || arg.startsWith(`-${name}=`) || arg.startsWith(`--${name}=`);
}

function readFlagVal(arg, args) {
  const eq = arg.indexOf("=");
  return eq >= 0 ? arg.slice(eq + 1) : args.shift();
}

function applyBudgetArg(arg, args, opts) {
  if (matchFlag(arg, "min-file-cog")) {
    opts.minFileCog = parseNonNegIntFlag("-min-file-cog", readFlagVal(arg, args));
    return true;
  }
  if (matchFlag(arg, "split-file-cog")) {
    opts.splitFileCog = parseNonNegIntFlag("-split-file-cog", readFlagVal(arg, args));
    return true;
  }
  return false;
}

function applyDupArg(arg, args, opts) {
  if (arg === "-dup-interfaces" || arg.startsWith("-dup-interfaces=")) {
    opts.dupInterfaces = parseBoolFlag("-dup-interfaces", readFlagValue(arg, args, "-dup-interfaces"));
    return true;
  }
  if (arg === "-dup-configs" || arg.startsWith("-dup-configs=")) {
    opts.dupConfigs = parseBoolFlag("-dup-configs", readFlagValue(arg, args, "-dup-configs"));
    return true;
  }
  if (arg === "-dup-iface-exclude" || arg.startsWith("-dup-iface-exclude=")) {
    opts.dupIfaceExclude.push(...splitExcludePrefixes(readFlagValue(arg, args, "-dup-iface-exclude")));
    return true;
  }
  return applyBudgetArg(arg, args, opts);
}

const SPECIAL_ARG_HANDLERS = {
  "-reference-roots": (args, opts) => parseListOption(args, opts, "referenceRoots"),
  "-test-skip-wrappers": (args, opts) => parseListOption(args, opts, "testSkipWrappers"),
  "-diff": (args, opts) => parseDiffOption(args, opts),
  "-timeout-ms": (args, opts) => parseTimeoutOption(args, opts),
  "--version": () => { console.log(`tscheck ${VERSION}`); process.exit(0); },
  "-version": () => { console.log(`tscheck ${VERSION}`); process.exit(0); },
  "-h": () => { printUsage(); process.exit(0); },
  "-help": () => { printUsage(); process.exit(0); },
  "--help": () => { printUsage(); process.exit(0); },
};

function applyArg(arg, args, opts) {
  if (VALUE_FLAGS[arg]) { opts[VALUE_FLAGS[arg]] = args.shift(); return; }
  if (SIMPLE_FLAGS[arg]) { opts[SIMPLE_FLAGS[arg]] = true; return; }
  if (applyDupArg(arg, args, opts)) return;
  const handler = SPECIAL_ARG_HANDLERS[arg];
  if (handler) { handler(args, opts); return; }
  throw new Error(`unknown option: ${arg}`);
}

function parseArgs(argv) {
  const opts = { dir: ".", unit: ".", file: "", referenceRoots: [], testSkipWrappers: [], reference: "unit", shallow: false, diff: false, staged: false, root: null, underscorePrivate: false, timeoutMs: 0, dupInterfaces: true, dupConfigs: false, dupIfaceExclude: [], minFileCog: 12, splitFileCog: 60 };
  const args = [...argv];
  while (args.length) applyArg(args.shift(), args, opts);
  if (!["unit", "package", "repo"].includes(opts.reference)) {
    throw new Error(`-reference must be one of unit|package|repo, got "${opts.reference}"`);
  }
  return opts;
}

function printUsage() {
  const usage = fs.readFileSync(path.join(__dirname, "usage.txt"), "utf8");
  console.log(`tscheck ${VERSION} ${usage}`);
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`tscheck: ${err.message}`);
    process.exit(2);
  }
  try {
    const report = buildReport(opts);
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } catch (err) {
    console.error(`tscheck: ${err.message}`);
    process.exit(1);
  }
}

main();
