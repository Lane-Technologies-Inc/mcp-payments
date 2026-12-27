/** @file Inspect source without importing the merchant server, loading plugins or running build scripts. */
import {createHash} from 'node:crypto';
import {existsSync, readFileSync, readdirSync} from 'node:fs';
import {join, relative, resolve} from 'node:path';
import ts from 'typescript';

const skip = new Set(['node_modules', 'dist', 'build', 'out', 'coverage', '__tests__', 'test', 'tests', 'vendor']);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name)).flatMap(entry => {
    if (entry.name.startsWith('.') || skip.has(entry.name)) return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.isFile() && /\.[cm]?[jt]sx?$/.test(path) && !/\.(test|spec|d|min)\.[cm]?[jt]sx?$/.test(path) ? [path] : [];
  });
}

function project(root: string) {
  const sources = new Map(sourceFiles(root).map(file => [file, readFileSync(file, 'utf8')]));
  const options: ts.CompilerOptions = {noLib: true, types: [], allowJs: true, moduleResolution: ts.ModuleResolutionKind.Bundler};
  const host = ts.createCompilerHost(options, true);
  host.fileExists = file => sources.has(resolve(file));
  host.readFile = file => sources.get(resolve(file));
  host.getSourceFile = file => {
    const source = host.readFile(file);
    return source === undefined ? undefined : ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  };
  return ts.createProgram([...sources.keys()], options, host);
}

const method = (node?: ts.Node) => node && ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
  ? node.expression.name.text : undefined;

/** A static catalog check can prove validity, find an error or defer a computed list to sandbox validation. */
type CatalogStatus = 'valid' | 'invalid' | 'dynamic';

function inspect(checker: ts.TypeChecker) {
  // Resolve a reference only when it has a concrete local declaration.
  function value(node?: ts.Node, depth = 0): ts.Node | undefined {
    if (!node || depth > 16) return undefined;
    if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node)) return value(node.expression, depth + 1);
    if (!ts.isIdentifier(node) && !ts.isPropertyAccessExpression(node)) return node;
    let symbol = ts.isShorthandPropertyAssignment(node.parent)
      ? checker.getShorthandAssignmentValueSymbol(node.parent)
      : checker.getSymbolAtLocation(node);
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    const decl = symbol?.valueDeclaration;
    if (decl && ts.isFunctionDeclaration(decl)) return decl;
    if (decl && (ts.isVariableDeclaration(decl) || ts.isPropertyAssignment(decl))) return value(decl.initializer, depth + 1);
    return node;
  }

  function field(target: ts.Node | undefined, key: string) {
    const object = value(target);
    if (!object || !ts.isObjectLiteralExpression(object)) return;
    const property = object.properties.find(p => p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === key);
    if (property && ts.isShorthandPropertyAssignment(property)) return value(property.name);
    if (property && ts.isPropertyAssignment(property)) return value(property.initializer);
  }

  const literal = (node?: ts.Node) => node && ts.isStringLiteralLike(node) ? node.text : undefined;
  const number = (node?: ts.Node) => node && ts.isNumericLiteral(node) ? Number(node.text) : undefined;

  function validItem(node: ts.Node) {
    const item = value(node);
    if (!item) return false;
    if (ts.isStringLiteralLike(item)) return item.text.trim() !== '';
    const definition = ts.isCallExpression(item) && item.expression.getText() === 'defineLineItem' ? item.arguments[0] : item;
    if (definition && ts.isObjectLiteralExpression(definition)) {
      return ['id', 'title'].every(key => {
        const fieldValue = field(definition, key);
        return !!fieldValue && literal(fieldValue)?.trim() !== '';
      });
    }
    return ts.isIdentifier(item) || ts.isPropertyAccessExpression(item) || ts.isArrowFunction(item);
  }

  function priceInfo(config: ts.Node | undefined) {
    const item = field(config, 'item');
    if (item && !validItem(item)) return;
    const price = field(config, 'price');
    if (!price) return;
    if (ts.isCallExpression(price)) {
      const kind = method(price);
      if (kind === 'metered' || kind === 'variable') {
        const units = field(config, 'unitsPerCall') ?? field(config, 'maxUnitsPerCall');
        if (kind === 'metered' && (!units || !field(price.arguments[1], 'unit'))) return;
        const amount = field(price.arguments[1], kind === 'metered' ? 'unitPriceCents' : 'maxCentsPerCharge');
        if (!amount) return;
        return {kind, cents: number(amount)};
      }
      if (kind === 'fixed' || kind === 'recurring') return {kind, cents: number(value(price.arguments[0]))};
    }
    if (ts.isNumericLiteral(price)) return {kind: 'fixed', cents: number(price)};
    if (ts.isBinaryExpression(price)) return {kind: 'dynamic'};
    if (ts.isArrowFunction(price) || ts.isFunctionExpression(price) || ts.isPropertyAccessExpression(price) || ts.isIdentifier(price)) {
      return {kind: 'dynamic'};
    }
  }

  function isLane(node: ts.Expression) {
    const client = value(node);
    return client && ts.isCallExpression(client) ? client.expression.getText() === 'createLanePayments'
      : node.getText() === 'lane' || checker.typeToString(checker.getTypeAtLocation(node)).startsWith('LanePayments');
  }

  function gate(handler: ts.Node | undefined, name: string) {
    // A thin adapter may return a named paid handler after the app's existing access checks.
    if (handler && (ts.isArrowFunction(handler) || ts.isFunctionExpression(handler) || ts.isFunctionDeclaration(handler)) && handler.body) {
      const last = ts.isBlock(handler.body) ? handler.body.statements.at(-1) : handler.body;
      const returned = last && ts.isReturnStatement(last) ? last.expression : last;
      if (returned && ts.isCallExpression(returned)) handler = value(returned.expression);
    }
    if (!handler || !ts.isCallExpression(handler) || !ts.isPropertyAccessExpression(handler.expression) || !isLane(handler.expression.expression)) return;
    const definition = handler.arguments[0];
    const body = value(handler.arguments[1]);
    if (!body || literal(field(definition, 'name')) !== name) return;
    if (method(handler) === 'paidTool') return {gate: 'paidTool', line: priceInfo(definition)};
    if (method(handler) !== 'tool' || !ts.isFunctionLike(body) || !('body' in body) || !body.body || !ts.isBlock(body.body)) return;
    // Only accept an unconditional, awaited freeze and checkout on the same quote in the registered callback.
    let frozen: ts.CallExpression | undefined;
    for (const stmt of body.body.statements) {
      if (ts.isReturnStatement(stmt) || ts.isThrowStatement(stmt)) break;
      const expr = ts.isVariableStatement(stmt) ? stmt.declarationList.declarations[0]?.initializer
        : ts.isExpressionStatement(stmt) ? stmt.expression : undefined;
      if (!expr || !ts.isAwaitExpression(expr) || !ts.isCallExpression(expr.expression)) continue;
      const call = expr.expression;
      if (!ts.isPropertyAccessExpression(call.expression)) continue;
      if (method(call) === 'freeze') frozen = call;
      if (method(call) === 'checkout' && frozen && ts.isPropertyAccessExpression(frozen.expression) &&
        frozen.expression.expression.getText() === call.expression.expression.getText()) {
        return {gate: 'checkout', line: priceInfo(frozen.arguments[0])};
      }
    }
  }

  function registration(call: ts.CallExpression) {
    if (!ts.isPropertyAccessExpression(call.expression)) return;
    const receiver = call.expression.expression;
    if (method(call) !== 'registerTool' && (method(call) !== 'tool' || isLane(receiver))) return;
    const definition = value(call.arguments[0]);
    const name = literal(definition) ?? literal(field(definition, 'name'));
    if (!name || !/^[a-zA-Z0-9_.-]+$/.test(name)) return;
    const handler = value(call.arguments.at(-1));
    const digest = createHash('sha256');
    for (const node of [call, definition, handler]) if (node) digest.update(node.getText()).update('\0');
    const description = literal(field(definition, 'description')) ?? literal(field(call.arguments[1], 'description'));
    const free = /\bfree\b(?![\s-]+(?:shipping|delivery|returns?)\b)/i.test(description ?? '');
    const candidate = !free && !/^(?:list|get|view|check|help|status|health)(?:_|$)/i.test(name);
    const config = value(call.arguments[1]);
    // Without an input schema the official SDK passes the request context as the
    // first argument. A direct Lane handler then loses the retry metadata.
    const missingSchema = method(call) === 'registerTool' && !!config && ts.isObjectLiteralExpression(config)
      && !field(config, 'inputSchema') && !config.properties.some(ts.isSpreadAssignment);
    return {name, candidate, missingSchema, fingerprint: digest.digest('hex'), ...gate(handler, name)};
  }

  function computed(node: ts.Node) {
    return ts.isCallExpression(node) || ts.isAwaitExpression(node) || ts.isPropertyAccessExpression(node)
      || ts.isElementAccessExpression(node) || ts.isConditionalExpression(node) || (ts.isIdentifier(node) && node.text !== 'undefined');
  }

  function syncStatus(call: ts.CallExpression): CatalogStatus {
    const options = value(call.arguments[1]);
    if (options && !(ts.isIdentifier(options) && options.text === 'undefined')) {
      if (!ts.isObjectLiteralExpression(options) || options.properties.some(ts.isSpreadAssignment)) return 'invalid';
      const mode = field(options, 'mode');
      if (mode && literal(mode) !== 'upsert') return 'invalid';
    }
    const items = value(call.arguments[0]);
    if (!items) return 'invalid';
    if (!ts.isArrayLiteralExpression(items)) {
      if (ts.isCallExpression(items) && ts.isPropertyAccessExpression(items.expression)) {
        const source = value(items.expression.expression);
        if (source && ts.isArrayLiteralExpression(source) && !source.elements.length &&
          ['map', 'flatMap', 'filter'].includes(items.expression.name.text)) return 'invalid';
      }
      return computed(items) ? 'dynamic' : 'invalid';
    }
    if (!items.elements.length) return 'invalid';
    const ids = new Set<string>();
    let status: CatalogStatus = 'valid';
    for (const element of items.elements) {
      const item = value(element);
      if (!item) return 'invalid';
      const definition = ts.isCallExpression(item) && item.expression.getText() === 'defineLineItem' ? value(item.arguments[0]) : item;
      if (!definition) return 'invalid';
      if (!ts.isObjectLiteralExpression(definition)) {
        if (!computed(definition) && !ts.isSpreadElement(definition)) return 'invalid';
        status = 'dynamic';
        continue;
      }
      const spread = definition.properties.some(ts.isSpreadAssignment);
      if (spread) status = 'dynamic';
      for (const key of ['id', 'title']) {
        const part = field(definition, key);
        if (!part && spread) continue;
        if (!part) return 'invalid';
        const text = literal(part)?.trim();
        if (text === undefined) {
          if (!computed(part) && !ts.isTemplateExpression(part) && !ts.isBinaryExpression(part)) return 'invalid';
          status = 'dynamic';
        } else if (!text || (key === 'id' && ids.has(text))) return 'invalid';
        else if (key === 'id') ids.add(text);
      }
    }
    return status;
  }
  return {registration, priceInfo, syncStatus};
}

/** Find MCP registrations, matching Lane wrappers and dependencies in a local project. */
export function scan(root: string) {
  const program = project(root);
  const {registration, priceInfo, syncStatus} = inspect(program.getTypeChecker());
  const tools = [];
  const dependencies = new Set<string>();
  const manifest = join(root, 'package.json');
  if (existsSync(manifest)) {
    const {dependencies: deps, devDependencies} = JSON.parse(readFileSync(manifest, 'utf8'));
    for (const name of Object.keys({...deps, ...devDependencies})) dependencies.add(name);
  }
  const catalogs = new Set<CatalogStatus>();
  const cartLines = [];
  let guest = false;
  let verifiedCaller = false;
  for (const file of program.getSourceFiles()) {
    const foundLines: NonNullable<ReturnType<typeof priceInfo>>[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) dependencies.add(node.moduleSpecifier.text);
      if (ts.isCallExpression(node)) {
        if (method(node) === 'sync' && ts.isPropertyAccessExpression(node.expression) &&
          node.expression.expression.getText().endsWith('.lineItems')) catalogs.add(syncStatus(node));
        if (method(node) === 'add' && ts.isPropertyAccessExpression(node.expression) && /quote/i.test(node.expression.expression.getText())) {
          const line = priceInfo(node.arguments[0]);
          if (line) foundLines.push(line);
        }
        if (method(node) === 'guestCaller') guest = true;
        const callee = method(node) ?? node.expression.getText();
        if (callee === 'requireBearerAuth' || callee === 'withMcpAuth') verifiedCaller = true;
        const tool = registration(node);
        if (tool) found.push({...tool, file: relative(root, file.fileName), lineNumber: file.getLineAndCharacterOfPosition(node.getStart()).line + 1});
      }
      if (ts.isPropertyAccessExpression(node) && node.name.text === 'authInfo') verifiedCaller = true;
      if (ts.isBindingElement(node) && (node.propertyName ?? node.name).getText() === 'authInfo') verifiedCaller = true;
      ts.forEachChild(node, visit);
    };
    const found: (NonNullable<ReturnType<typeof registration>> & {file: string; lineNumber: number})[] = [];
    visit(file);
    tools.push(...found);
    cartLines.push(...foundLines);
  }
  const deps = [...dependencies];
  const framework = deps.some(d => /^agents(?:\/|$)/.test(d)) ? 'cloudflare-agents'
    : deps.some(d => /^(?:@vercel\/)?mcp-handler/.test(d)) ? 'mcp-handler'
    : deps.some(d => /^mcp-use/.test(d)) ? 'mcp-use'
    : deps.some(d => /^@modelcontextprotocol\/server(?:\/|$)/.test(d)) ? 'typescript-sdk-v2'
    : deps.some(d => /^@modelcontextprotocol\/sdk(?:\/|$)/.test(d)) ? 'typescript-sdk' : null;
  const auth = deps.some(d => d.startsWith('@clerk/')) ? 'clerk'
    : deps.some(d => /^(?:@auth0\/|auth0|express-oauth2-jwt-bearer)/.test(d)) ? 'auth0'
    : deps.some(d => d.startsWith('@workos-inc/')) ? 'workos'
    : deps.some(d => d.startsWith('@supabase/')) ? 'supabase'
    : deps.some(d => /^(?:next-auth|@auth\/)/.test(d)) ? 'nextauth'
    : deps.some(d => /^(?:jose|jsonwebtoken|passport-jwt)(?:\/|$)/.test(d)) ? 'custom-jwt'
    : verifiedCaller ? 'mcp-auth-info' : 'guest';
  const dynamicCatalog = catalogs.has('dynamic');
  const catalogValid = catalogs.has('invalid') ? false : !dynamicCatalog && catalogs.has('valid') ? true : undefined;
  return {tools, framework, auth, cartLines, guest, catalogValid, dynamicCatalog};
}
