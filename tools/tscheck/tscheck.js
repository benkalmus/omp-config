#!/usr/bin/env node
"use strict";
/** Deterministic TypeScript/JavaScript analyzer matching the quality harness report schema. */
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const ts = require("typescript");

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

class ModuleInfo {
  constructor(file, relFile, sourceText, sourceFile) {
    this.file = file;
    this.relFile = relFile;
    this.sourceText = sourceText;
    this.sourceFile = sourceFile;
    this.declarations = []; // { name, kind, node, qualified, exported }
    this.exportNames = new Set(); // exported external names
    this.localToExported = new Map(); // local name -> exported name
    this.exportStars = []; // module specifiers
    this.exportEquals = null;
    this.imports = []; // { local, specifier, imported, namespace, isDefault, isNamespace }
    this.moduleExportsObject = false;
    this.issuesGenerated = false;
  }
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
  const specifier = ts.isStringLiteral(node.moduleSpecifier) ? node.moduleSpecifier.text : null;
  if (!specifier) return;
  const clause = node.importClause;
  if (!clause) return;
  if (clause.name) mod.imports.push({ local: clause.name.text, specifier, imported: "default", isDefault: true, isNamespace: false });
  const nb = clause.namedBindings;
  if (nb && ts.isNamespaceImport(nb)) {
    mod.imports.push({ local: nb.name.text, specifier, imported: "*", isDefault: false, isNamespace: true });
    return;
  }
  if (nb && ts.isNamedImports(nb)) {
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

function visitTopStatement(mod, node) {
  if (ts.isFunctionDeclaration(node)) {
    addModuleDecl(mod, functionName(node), "function", node);
    return;
  }
  if (ts.isClassDeclaration(node)) {
    addModuleDecl(mod, functionName(node), "class", node);
    addClassMemberDecls(mod, node);
    return;
  }
  if (ts.isInterfaceDeclaration(node)) {
    addModuleDecl(mod, functionName(node), "interface", node);
    return;
  }
  if (ts.isTypeAliasDeclaration(node)) {
    addModuleDecl(mod, functionName(node), "type", node);
    return;
  }
  if (ts.isEnumDeclaration(node)) {
    addModuleDecl(mod, functionName(node), "enum", node);
    return;
  }
  if (ts.isModuleDeclaration(node)) {
    addModuleDecl(mod, functionName(node), "namespace", node);
    return;
  }
  if (ts.isVariableStatement(node)) {
    addVariableStatementDecls(mod, node);
    return;
  }
  if (ts.isImportDeclaration(node)) {
    addImportDeclaration(mod, node);
    return;
  }
  if (ts.isExportDeclaration(node)) {
    addExportDeclaration(mod, node);
    return;
  }
  if (ts.isExportAssignment(node)) {
    addExportAssignment(mod, node);
    return;
  }
  if (ts.isExpressionStatement(node)) addCommonJsExport(mod, node);
}

function addRequireImport(mod, decl) {
  if (!decl.initializer || !ts.isCallExpression(decl.initializer)) return;
  const callee = decl.initializer.expression;
  if (!ts.isIdentifier(callee) || callee.text !== "require") return;
  const arg = decl.initializer.arguments[0];
  if (!arg || !ts.isStringLiteral(arg)) return;
  if (ts.isIdentifier(decl.name)) {
    mod.imports.push({ local: decl.name.text, specifier: arg.text, imported: "*", isDefault: false, isNamespace: true });
    return;
  }
  if (!ts.isObjectBindingPattern(decl.name)) return;
  for (const el of decl.name.elements) {
    if (!ts.isIdentifier(el.name)) continue;
    const imported = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text;
    mod.imports.push({ local: el.name.text, specifier: arg.text, imported, isDefault: false, isNamespace: false });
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
  const mod = new ModuleInfo(file, relFile, sourceText, sourceFile);
  const sf = sourceFile;
  for (const statement of sf.statements) visitTopStatement(mod, statement);
  addRequireImports(mod, sf);
  markModifierExports(mod);
  return mod;
}

function cjsExportTarget(lhs) {
  // module.exports | exports
  if (ts.isIdentifier(lhs) && lhs.text === "exports") return { kind: "whole" };
  if (!ts.isPropertyAccessExpression(lhs)) return null;
  // module.exports.foo / exports.foo
  const inner = lhs.expression;
  if (ts.isIdentifier(inner) && inner.text === "exports") return { kind: "named", name: lhs.name.text };
  if (ts.isPropertyAccessExpression(inner) && ts.isIdentifier(inner.name) && inner.name.text === "exports" && ts.isIdentifier(inner.expression) && inner.expression.text === "module") {
    return { kind: "named", name: lhs.name.text };
  }
  // module.exports
  if (ts.isIdentifier(inner) && inner.text === "module" && lhs.name.text === "exports") return { kind: "whole" };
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

function cognitiveStmtCost(stmt, nesting) {
  if (!stmt) return 0;
  if (isFunctionLike(stmt)) return 0;
  if (ts.isBlock(stmt) || ts.isModuleBlock(stmt)) {
    let total = 0;
    for (const child of stmt.statements) total += cognitiveStmtCost(child, nesting);
    return total;
  }
  if (ts.isIfStatement(stmt)) return cognitiveIfCost(stmt, nesting);
  if (isLoopStatement(stmt)) return cognitiveLoopCost(stmt, nesting);
  if (ts.isSwitchStatement(stmt)) return cognitiveSwitchCost(stmt, nesting);
  if (ts.isTryStatement(stmt)) return cognitiveTryCost(stmt, nesting);
  if (ts.isWithStatement(stmt)) return cognitiveStmtCost(stmt.statement, nesting);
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

function resolveIdentifierCallee(callee, mod, modules, index, dir, fileSet, config) {
  const local = mod.declarations.find((decl) => decl.name === callee.text && decl.kind !== "method");
  if (local) return buildQualified(mod, local);
  const imported = resolveImportReference(mod, callee.text, modules, dir, fileSet, config);
  if (imported && imported.decl) return buildQualified(imported.mod, imported.decl);
  const candidates = index.byName.get(callee.text) || [];
  const callable = candidates.filter((c) => c.decl.kind === "function" || c.decl.kind === "class");
  return callable.length === 1 ? callable[0].qualified : null;
}

// namespace import: ns.foo(); returns undefined when callee is not a namespace import
function resolveNamespaceCallee(callee, mod, modules, dir, fileSet, config) {
  const nsName = callee.expression.text;
  const imp = mod.imports.find((item) => item.local === nsName);
  if (!imp || !imp.isNamespace) return undefined;
  const targetRel = resolveModuleSpecifier(imp.specifier, mod.file, dir, fileSet, config);
  const targetMod = targetRel ? findModule(modules, dir, targetRel) : null;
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

function resolvePropertyAccessCallee(callee, mod, modules, index, dir, fileSet, config) {
  if (ts.isIdentifier(callee.expression)) {
    if (callee.expression.text === "this") return resolveThisMethodCallee(callee, mod);
    const ns = resolveNamespaceCallee(callee, mod, modules, dir, fileSet, config);
    if (ns !== undefined) return ns;
    const candidates = index.byName.get(callee.name.text) || [];
    const methods = candidates.filter((c) => c.decl.kind === "method");
    return methods.length === 1 ? methods[0].qualified : null;
  }
  if (callee.expression.kind === ts.SyntaxKind.ThisKeyword) return resolveThisMethodCallee(callee, mod);
  return null;
}

function resolveCallee(callee, mod, modules, index, dir, fileSet, config) {
  if (ts.isIdentifier(callee)) return resolveIdentifierCallee(callee, mod, modules, index, dir, fileSet, config);
  if (ts.isPropertyAccessExpression(callee)) return resolvePropertyAccessCallee(callee, mod, modules, index, dir, fileSet, config);
  return null;
}

function collectResolvedCallees(fnNode, mod, modules, index, dir, fileSet, config) {
  const callees = new Set();
  const visit = (node) => {
    if (isFunctionLike(node) && node !== fnNode) return;
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const resolved = resolveCallee(node.expression, mod, modules, index, dir, fileSet, config);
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

function enclosingClassOf(declNode) {
  let current = declNode.parent;
  while (current) {
    if (ts.isClassDeclaration(current) || ts.isClassExpression(current)) return current;
    current = current.parent;
  }
  return null;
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
    const cls = enclosingClassOf(decl.node);
    return cls ? classIsExported(mod, cls) : false;
  }
  if (isDeclarationExported(decl.node)) return true;
  if (mod.localToExported.has(name)) return true;
  const hasBoundary = mod.exportNames.size > 0 || mod.moduleExportsObject || mod.exportStars.length > 0 || mod.localToExported.size > 0;
  if (!hasBoundary && (isJsFile(mod.relFile) || opts.underscorePrivate)) {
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

function isReturnSingleCall(expr, depth) {
  if (ts.isCallExpression(expr) || ts.isNewExpression(expr)) return true;
  if (ts.isAwaitExpression(expr) && expr.expression && (ts.isCallExpression(expr.expression) || ts.isNewExpression(expr.expression))) return true;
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
  if (ts.isExpressionStatement(only)) {
    const expr = only.expression;
    return ts.isCallExpression(expr) || ts.isNewExpression(expr);
  }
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

function singleUseClassCandidate(mod, decl) {
  const cls = decl.node;
  if (classExtendsSkippedBase(cls)) return null;
  for (const member of cls.members) {
    if (ts.isMethodDeclaration(member) || ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member) || ts.isCallSignatureDeclaration(member)) return null;
  }
  let hasFields = false;
  for (const member of cls.members) {
    if (ts.isPropertyDeclaration(member)) { hasFields = true; break; }
  }
  if (!hasFields) return null;
  for (const name of decoratorNames(cls)) {
    if (DI_DECORATORS.has(name)) return null;
  }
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

function countSingleUseRefsInNode(node, name, counts) {
  if (ts.isParameter(node) && node.type) {
    counts.sigRefs += annotationRefsFor(node.type, name);
    return;
  }
  if (isResultPositionFunction(node)) {
    counts.resultRefs += annotationRefsFor(node.type, name);
    return;
  }
  if ((ts.isPropertySignature(node) || ts.isPropertyDeclaration(node)) && node.type) {
    // property typed with the bag counts as external field use unless it's the declaring class itself
    if (propertyOwnerName(node) !== name) counts.propRefs += annotationRefsFor(node.type, name);
    return;
  }
  if (ts.isVariableDeclaration(node) && node.type) {
    // annotated variable initializers are body/type uses of the bag
    counts.annotationRefs += annotationRefsFor(node.type, name);
    return;
  }
  if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name) {
    counts.constructions += 1;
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

function staticBoolean(expr) {
  if (!expr) return undefined;
  if (expr.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (expr.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (ts.isParenthesizedExpression(expr)) return staticBoolean(expr.expression);
  if (ts.isPrefixUnaryExpression(expr) && expr.operator === ts.SyntaxKind.ExclamationToken) {
    const v = staticBoolean(expr.operand);
    return v === undefined ? undefined : !v;
  }
  if (ts.isCallExpression(expr) && ts.isIdentifier(expr.expression) && expr.expression.text === "Boolean" && expr.arguments.length === 1) {
    return staticBoolean(expr.arguments[0]);
  }
  return undefined;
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

function selectReportedIndices(allFiles, allRels, modules, options, unit, unitPrefix, dir) {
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

function collectAllFunctions(modules, refCounts, occurrences, options, index, dir, fileSet, config) {
  const allFunctions = [];
  for (const mod of modules) {
    checkAnalysisTimeout(options.timeoutMs || 0);
    if (isTestFile(mod.relFile)) continue;
    for (const fn of collectFunctions(mod, refCounts, occurrences, options)) {
      fn.resolvedCallees = collectResolvedCallees(fn.node, mod, modules, index, dir, fileSet, config);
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

function buildSummary(functions, singleUse, productionLines, suppressions, testSkips, deadPrivate, modules) {
  let totalCognitive = 0;
  let totalCyclomatic = 0;
  let maxCyclomatic = 0;
  let maxCognitive = 0;
  let passThroughCount = 0;
  let hotspotCount = 0;
  for (const fn of functions) {
    totalCognitive += fn.cognitive;
    totalCyclomatic += fn.cyclomatic;
    if (fn.cyclomatic > maxCyclomatic) maxCyclomatic = fn.cyclomatic;
    if (fn.cognitive > maxCognitive) maxCognitive = fn.cognitive;
    if (fn.passThrough) passThroughCount += 1;
    if (fn.cognitive >= 15 || fn.cyclomatic >= 15) hotspotCount += 1;
  }
  return {
    productionLines,
    totalCognitive,
    totalCyclomatic,
    funcCount: functions.length,
    maxCyclomatic,
    maxCognitive,
    passThroughCount,
    singleUseCount: singleUse.length,
    spacedSubtestCount: 0,
    elapsedMs: elapsedMs(),
    filesLoaded: modules.length,
    suppressionCount: suppressions.length,
    testSkipCount: testSkips.length,
    deadPrivateCount: deadPrivate.length,
    hotspotCount,
  };
}

function buildReport(options) {
  const dir = path.resolve(options.dir);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    throw new Error(`directory not found: ${dir}`);
  }
  const unit = (options.unit || ".").replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/$/, "");
  const unitPrefix = unit === "." ? "" : unit + "/";
  const reference = options.reference || "unit";
  const config = loadProjectConfig(dir);
  const allFiles = walkSourceFiles(dir, options.timeoutMs || 0).filter((file) => {
    checkAnalysisTimeout(options.timeoutMs || 0);
    const text = fs.readFileSync(file, "utf8");
    return !isGeneratedDeclaration(file, text);
  });
  const allRels = [];
  const fileSet = new Set();
  for (const file of allFiles) {
    allRels.push(toPosix(path.relative(dir, file)));
    fileSet.add(toPosix(path.normalize(file)));
  }

  // reference corpus selection
  const corpusIndices = selectCorpusIndices(allFiles, allRels, options, unit, unitPrefix);
  const modules = loadModules(allFiles, allRels, corpusIndices, dir, options.timeoutMs || 0);
  resolveExportStars(modules, dir, fileSet, config);

  checkAnalysisTimeout(options.timeoutMs || 0);
  // reported files: -unit prefix, plus optional -diff/-staged/-file filters
  const reportedIndices = selectReportedIndices(allFiles, allRels, modules, options, unit, unitPrefix, dir);
  const reportedModules = [];
  for (const i of reportedIndices) {
    const reported = modules.find((mod) => mod.relFile === toPosix(path.relative(dir, allFiles[i])));
    if (reported) reportedModules.push(reported);
  }

  // reference counts across loaded corpus
  checkAnalysisTimeout(options.timeoutMs || 0);
  const { counts: refCounts, byName: occurrences } = collectNameOccurrences(modules);
  const declarationCounts = countDeclarations(modules);
  const index = buildCorpusIndex(modules);

  const stripUnit = (rel) => (unitPrefix && rel.startsWith(unitPrefix) ? rel.slice(unitPrefix.length) : rel);

  // gather functions across the whole loaded corpus so call depth works across unit boundaries
  const allFunctions = collectAllFunctions(modules, refCounts, occurrences, options, index, dir, fileSet, config);
  computeCallDepths(allFunctions);

  const { functions, suppressions, testSkips, deadPrivate, productionLines, productionModules } =
    collectReportedData(reportedModules, allFunctions, options, stripUnit, refCounts, declarationCounts);

  checkAnalysisTimeout(options.timeoutMs || 0);
  const singleUse = collectSingleUse(modules, productionModules).map((hit) => ({ ...hit, file: stripUnit(hit.file) }));

  const ruleFindings = collectDesignRuleFindings(modules, productionModules, reportedModules, stripUnit, options);
  const summary = buildSummary(functions, singleUse, productionLines, suppressions, testSkips, deadPrivate, modules);
  return {
    summary,
    functions: functions.map(({ id, resolvedCallees, ...rest }) => ({ ...rest, callees: resolvedCallees.length, callDepth: rest.callDepth })),
    singleUse,
    spacedSubtests: [],
    suppressions,
    testSkips,
    deadPrivate,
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

function recordTsModeArg(key, kind, arg, callerParams, lits, localBool) {
  const lk = tsLiteralKey(arg);
  if (lk !== null) {
    if (!lits.has(key)) lits.set(key, new Set());
    lits.get(key).add(lk);
    if (kind === "boolean") localBool.add(key);
    return;
  }
  if (kind === "boolean" && !(ts.isIdentifier(arg) && callerParams.has(arg.text))) localBool.add(key);
}

function scanTsModeCalls(prodMods, targets) {
  const lits = new Map();
  const localBool = new Set();
  for (const mod of prodMods) {
    const visitTop = (n) => {
      if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isArrowFunction(n)) && n.body) {
        const callerParams = new Set(n.parameters.filter((p) => ts.isIdentifier(p.name)).map((p) => p.name.text));
        const walkBody = (c) => {
          const info = ts.isCallExpression(c) ? targets.get(tsCalleeName(c.expression)) : null;
          if (info) {
            const cname = tsCalleeName(c.expression);
            for (const p of info.params) {
              if (c.arguments[p.idx]) recordTsModeArg(`${cname}:${p.idx}`, p.kind, c.arguments[p.idx], callerParams, lits, localBool);
            }
          }
          ts.forEachChild(c, walkBody);
        };
        walkBody(n.body);
      }
      ts.forEachChild(n, visitTop);
    };
    visitTop(mod.sourceFile);
  }
  return { lits, localBool };
}

function evalTsModeTarget(cname, info, lits, localBool) {
  const out = [];
  for (const p of info.params) {
    if (!info.bvars.has(p.name)) continue;
    const key = `${cname}:${p.idx}`;
    if ((lits.get(key)?.size ?? 0) >= 2) {
      out.push({ file: info.file, line: info.line, rule: "mode-param", message: `${cname} branches on ${p.kind} param "${p.name}" called with split literals; split into focused helpers`, source: "tscheck:mode-param", severity: "error" });
    } else if (p.kind === "boolean" && localBool.has(key)) {
      out.push({ file: info.file, line: info.line, rule: "mode-param", message: `${cname} branches on boolean mode param "${p.name}" (caller-computed or literal); split into two focused helpers`, source: "tscheck:mode-param", severity: "error" });
    }
  }
  return out;
}

function collectTsModeParamFindings(prodMods, reportedSet, stripUnit) {
  const targets = indexTsModeTargets(prodMods, stripUnit);
  if (targets.size === 0) return [];
  const { lits, localBool } = scanTsModeCalls(prodMods, targets);
  const findings = [];
  for (const [cname, info] of targets) {
    if (reportedSet.has(info.file)) findings.push(...evalTsModeTarget(cname, info, lits, localBool));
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
    return { file, line, rule: "type-lifetime", message: `${scope} type ${name} has ${props} properties (max ${red}); split cohesive concerns`, source: "tscheck:type-lifetime", severity: "error", symbol: name, value: props };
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

function collectTsTypeLifetimeFindings(modules, prodMods, reportedSet, stripUnit) {
  const implMethodSets = collectTsImplMethodSets(modules);
  const findings = [];
  for (const mod of prodMods) {
    const file = stripUnit(mod.relFile);
    if (!reportedSet.has(file)) continue;
    const sf = mod.sourceFile;
    const walk = (n) => {
      if (ts.isInterfaceDeclaration(n)) {
        const hit = evalTsInterfaceNode(n, sf, file, implMethodSets);
        if (hit) findings.push(hit);
      } else if (ts.isTypeAliasDeclaration(n) && ts.isTypeLiteralNode(n.type) && !/(?:Options|Config|Props|State)$/.test(n.name.text)) {
        const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
        const hit = evalTsPropCap(file, line, n.name.text, tsHasExportModifier(n), n.type.members.filter((m) => ts.isPropertySignature(m)).length);
        if (hit) findings.push(hit);
      }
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

function evalTsMethodRedundantParams(clsName, m, fields, sf, file) {
  const assigned = collectTsAssignedThisProps(m.body);
  const line = sf.getLineAndCharacterOfPosition(m.getStart(sf)).line + 1;
  const out = [];
  for (const p of m.parameters) {
    if (ts.isIdentifier(p.name) && p.type && !assigned.has(p.name.text) && fields.get(p.name.text) === p.type.getText(sf)) {
      out.push({ file, line, rule: "redundant-receiver-param", message: `method ${clsName}.${m.name.text} takes param "${p.name.text}" already stored on this`, source: "tscheck:redundant-receiver-param", severity: "error", symbol: `${clsName}.${m.name.text}:${p.name.text}` });
    }
  }
  return out;
}

function evalTsClassRedundantParams(cls, sf, file) {
  const fields = new Map();
  for (const m of cls.members) {
    if (ts.isPropertyDeclaration(m) && ts.isIdentifier(m.name) && m.type) fields.set(m.name.text, m.type.getText(sf));
  }
  if (fields.size === 0) return [];
  const out = [];
  for (const m of cls.members) {
    const isPriv = m.modifiers?.some((mod) => mod.kind === ts.SyntaxKind.PrivateKeyword);
    if (ts.isMethodDeclaration(m) && isPriv && ts.isIdentifier(m.name) && m.body) {
      out.push(...evalTsMethodRedundantParams(cls.name.text, m, fields, sf, file));
    }
  }
  return out;
}

function collectTsRedundantReceiverParams(prodMods, reportedSet, stripUnit) {
  const findings = [];
  for (const mod of prodMods) {
    const file = stripUnit(mod.relFile);
    if (!reportedSet.has(file)) continue;
    const sf = mod.sourceFile;
    const walk = (n) => {
      if (ts.isClassDeclaration(n) && n.name) findings.push(...evalTsClassRedundantParams(n, sf, file));
      ts.forEachChild(n, walk);
    };
    walk(sf);
  }
  return findings;
}

function collectTsSingleCallerLeaves(prodMods, reportedSet, stripUnit) {
  const callers = new Map();
  for (const mod of prodMods) {
    const visit = (n, owner) => {
      const nextOwner = ts.isFunctionDeclaration(n) && n.name ? n.name.text : owner;
      if (ts.isCallExpression(n)) {
        const cname = tsCalleeName(n.expression);
        if (cname && cname !== nextOwner) {
          if (!callers.has(cname)) callers.set(cname, new Set());
          callers.get(cname).add(nextOwner);
        }
      }
      ts.forEachChild(n, (c) => visit(c, nextOwner));
    };
    visit(mod.sourceFile, "");
  }
  const findings = [];
  for (const mod of prodMods) {
    const file = stripUnit(mod.relFile);
    if (!reportedSet.has(file)) continue;
    const sf = mod.sourceFile;
    const walk = (n) => {
      if (ts.isFunctionDeclaration(n) && n.name && n.body && !tsHasExportModifier(n) && (callers.get(n.name.text)?.size ?? 0) === 1) {
        const sLine = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
        const eLine = sf.getLineAndCharacterOfPosition(n.getEnd()).line + 1;
        let branches = 0;
        const countB = (c) => {
          if (ts.isIfStatement(c) || ts.isForStatement(c) || ts.isForOfStatement(c) || ts.isWhileStatement(c)) branches++;
          ts.forEachChild(c, countB);
        };
        countB(n.body);
        if (eLine - sLine + 1 <= 6 && branches <= 1) {
          findings.push({ file, line: sLine, rule: "single-caller-leaf", message: `unexported ${n.name.text} has 1 caller, ${eLine - sLine + 1} lines, <= 1 branch; consider inlining instead of micro-slicing`, source: "tscheck:single-caller-leaf", severity: "commit-hint" });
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

function collectTsFileSingleUseGlobals(sf, file, funcRefs) {
  const out = [];
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt) || tsHasExportModifier(stmt) || !(stmt.declarationList.flags & ts.NodeFlags.Let)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.initializer && tsLiteralKey(decl.initializer) !== null && (funcRefs.get(decl.name.text)?.size ?? 0) === 1) {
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

function tsDupTokenize(body) {
  const toks = [];
  const callees = new Set();
  const walk = (n) => {
    if (ts.isIfStatement(n)) toks.push("IF");
    else if (isTsLoopNode(n)) toks.push("LOOP");
    else if (ts.isReturnStatement(n)) toks.push("RET");
    else if (ts.isCallExpression(n)) {
      const c = tsCalleeName(n.expression);
      if (c && !TS_DUP_NOISE.has(c)) {
        toks.push("CALL:" + c);
        callees.add(c);
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(body);
  return { toks, callees };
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

function makeTsDupFinding(file, line, sevSig, symA, symB, message) {
  const [severity, signal] = sevSig.split(":");
  const pair = [symA, symB].sort();
  return { file, line, rule: "dup-code", message, source: `tscheck:dup-code:${signal}`, severity, symbol: `pair:${pair[0]}|${pair[1]}`, value: severity === "error" ? 2 : 1 };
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

function buildTsDupFuncProfile(stmt, sf, file) {
  if (!ts.isFunctionDeclaration(stmt) || !stmt.name || !stmt.body) return null;
  const { toks, callees } = tsDupTokenize(stmt.body);
  const exactBody = tsExactBody(stmt.body, sf);
  if (toks.length < 4 && !exactBody) return null;
  const grams = toks.length >= 4 ? tsNgrams(toks, 3) : new Set();
  const line = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
  return { file, line, name: stmt.name.text, grams, callees, exactBody };
}

function indexTsDupFuncs(prodMods, stripUnit) {
  const profiles = [];
  for (const mod of prodMods) {
    const file = stripUnit(mod.relFile);
    const sf = mod.sourceFile;
    for (const stmt of sf.statements) {
      const profile = buildTsDupFuncProfile(stmt, sf, file);
      if (profile) profiles.push(profile);
    }
  }
  return profiles;
}

function evalTsFuncPair(a, b) {
  if (a.exactBody && a.exactBody === b.exactBody) {
    return makeTsDupFinding(a.file, a.line, "error:A-exact", a.name, b.name, `exact duplicate function body: ${a.name} (${a.file}) and ${b.name} (${b.file})`);
  }
  if (a.grams.size === 0 || b.grams.size === 0) return null;
  const tStat = tsSetStats(a.grams, b.grams);
  if (tStat.jaccard >= 0.45 && tsSetStats(a.callees, b.callees).inter >= 1) {
    return makeTsDupFinding(a.file, a.line, "advisory:A-whole", a.name, b.name, `duplicated function logic: ${a.name} (${a.file}) and ${b.name} (${b.file}) share 3-gram jaccard=${tStat.jaccard.toFixed(2)}`);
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

function classifyTsInterfaceEntry(stmt, sf, file, line) {
  const methods = new Set(), fields = new Set();
  for (const m of stmt.members) {
    if (ts.isMethodSignature(m) && ts.isIdentifier(m.name)) methods.add(m.name.text);
    else if (ts.isPropertySignature(m) && ts.isIdentifier(m.name)) fields.add(m.name.text);
  }
  const kind = methods.size >= 2 ? "iface" : /(Config|Options|Request|Response)$/.test(stmt.name.text) ? "config" : "struct";
  return { file, line, name: stmt.name.text, kind, fields, methods };
}

function collectTsClassMembers(members) {
  const fields = new Set(), methods = new Set();
  for (const m of members) {
    if (!m.name || !ts.isIdentifier(m.name)) continue;
    if (ts.isPropertyDeclaration(m)) fields.add(m.name.text);
    else if (ts.isMethodDeclaration(m)) methods.add(m.name.text);
  }
  return { fields, methods };
}

function classifyTsClassEntry(stmt, file, line, isTest, isTd) {
  const isMock = isTd && /(mock|fake|stub)/i.test(stmt.name.text);
  if (isTest && !isMock) return null;
  const { fields, methods } = collectTsClassMembers(stmt.members);
  const kind = isMock ? "mock" : stmt.name.text.endsWith("Error") ? "error" : "struct";
  return { file, line, name: stmt.name.text, kind, fields, methods };
}

function classifyTsTypeEntry(stmt, sf, file, isTest, isTd) {
  const line = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
  if (ts.isEnumDeclaration(stmt) && !isTest) {
    const vals = new Set(stmt.members.map((m) => (m.initializer && ts.isStringLiteral(m.initializer) ? m.initializer.text.toLowerCase() : m.name.getText(sf).toLowerCase())));
    return { file, line, name: stmt.name.text, kind: "enum", fields: vals, methods: new Set() };
  }
  if (ts.isInterfaceDeclaration(stmt) && !isTest) return classifyTsInterfaceEntry(stmt, sf, file, line);
  if (ts.isClassDeclaration(stmt) && stmt.name) return classifyTsClassEntry(stmt, file, line, isTest, isTd);
  return null;
}

function evalTsFieldPair(a, b) {
  const nonMeta = [...a.fields].filter((k) => b.fields.has(k) && !TS_META_FIELDS.has(k)).length;
  const st = tsSetStats(a.fields, b.fields);
  if (nonMeta < 2 || st.jaccard < 0.60) return null;
  const sig = a.kind === "error" ? "error:C-error" : "error:C-struct";
  return makeTsDupFinding(a.file, a.line, sig, a.name, b.name, `duplicated ${a.kind}: ${a.name} (${a.file}) and ${b.name} (${b.file}) share field jaccard=${st.jaccard.toFixed(2)}`);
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

function evalTsTypePair(a, b) {
  if (a.kind !== b.kind) return null;
  if (a.kind === "iface" || a.kind === "mock") {
    const st = tsSetStats(a.methods, b.methods);
    if (st.overlap < 0.70 || st.inter < 2) return null;
    return makeTsDupFinding(a.file, a.line, a.kind === "iface" ? "error:C-iface" : "error:C-mock", a.name, b.name, `duplicated ${a.kind}: ${a.name} (${a.file}) and ${b.name} (${b.file}) share ${st.inter} methods`);
  }
  if (a.kind === "enum") {
    const st = tsSetStats(a.fields, b.fields);
    if (st.overlap < 0.70 || st.inter < 2) return null;
    return makeTsDupFinding(a.file, a.line, "error:C-enum", a.name, b.name, `duplicated enum: ${a.name} (${a.file}) and ${b.name} (${b.file}) share ${st.inter} values`);
  }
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

function collectDesignRuleFindings(modules, productionModules, reportedModules, stripUnit, dupOpts) {
  const reportedSet = new Set(productionModules.map((m) => stripUnit(m.relFile)));
  const prodMods = modules.filter((m) => !isTestFile(m.relFile));
  const findings = [
    ...collectTsModeParamFindings(prodMods, reportedSet, stripUnit),
    ...collectTsEagerErrorFindings(prodMods, reportedSet, stripUnit),
    ...collectTsTypeLifetimeFindings(modules, prodMods, reportedSet, stripUnit),
    ...collectTsRedundantReceiverParams(prodMods, reportedSet, stripUnit),
    ...collectTsSingleCallerLeaves(prodMods, reportedSet, stripUnit),
    ...collectTsSingleUseGlobals(prodMods, reportedSet, stripUnit),
    ...collectTsLargeStringLiterals(modules, reportedModules, stripUnit),
    ...collectTsDupCodeFindings(modules, prodMods, reportedModules, stripUnit, dupOpts),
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
  return false;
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
  const opts = { dir: ".", unit: ".", file: "", referenceRoots: [], testSkipWrappers: [], reference: "unit", shallow: false, diff: false, staged: false, root: null, underscorePrivate: false, timeoutMs: 0, dupInterfaces: true, dupConfigs: false, dupIfaceExclude: [] };
  const args = [...argv];
  while (args.length) applyArg(args.shift(), args, opts);
  if (!["unit", "package", "repo"].includes(opts.reference)) {
    throw new Error(`-reference must be one of unit|package|repo, got "${opts.reference}"`);
  }
  return opts;
}

function printUsage() {
  console.log(`tscheck ${VERSION} - deterministic TypeScript/JavaScript quality metrics

Usage: tscheck [options]
  -dir <path>             corpus root (default .)
  -unit <relative path>   unit prefix inside -dir for reported files (default .)
  -file <path>            report only this file
  -reference-roots <p>... limit corpus scans to these prefixes
  -test-skip-wrappers <name>... treat direct calls of these wrappers as test skips
  -reference unit|package|repo  reference corpus mode (default unit)
  -shallow                accepted for compatibility, ignored
  -diff HEAD              limit reported files to git diff vs HEAD
  -staged                 limit reported files to staged changes
  -root <entry>           accepted for future reference compression
  -underscore-private     treat leading-underscore names as private (TS opt-in)
  -dup-interfaces <bool>  check duplicate interfaces (default true)
  -dup-configs <bool>     check duplicate config/options structs (default false)
  -dup-iface-exclude <p>  comma-separated dir prefixes excluded from interface dup check
  --version               print version
`);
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
