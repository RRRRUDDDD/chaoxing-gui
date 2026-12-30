import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const crate = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src-tauri');
const repoRoot = path.resolve(crate, '../..');
const read = (name) => fs.readFileSync(path.join(crate, name), 'utf8');
const readRepo = (name) => fs.readFileSync(path.join(repoRoot, name), 'utf8');
const sorted = (items) => [...items].sort();

const toCamelCase = (pascal) => pascal[0].toLowerCase() + pascal.slice(1);

// Backend /api/... routes intentionally NOT exposed via the renderer IPC proxy.
// Every exempted route must still exist in the backend so stale exemptions fail loudly.
const EXEMPT_BACKEND_API_ROUTES = new Map([
  // Polled directly by the Rust backend supervisor (backend.rs), not by webview JS.
  ['GET /api/health', 'host-only readiness probe'],
  // Legacy/compat REST endpoint superseded by POST /api/ai/rpc (action: platforms.discoverModels);
  // kept for backward compatibility and covered by tests/test_ai_config.py.
  ['POST /api/ai/platforms/discover-models', 'legacy REST compat endpoint superseded by /api/ai/rpc'],
  // Direct HTTP streaming / file-download endpoints consumed by mobile browsers & Android WebView DownloadListener.
  ['GET /api/task/{id}/downloads', 'mobile/browser download file listing'],
  ['GET /api/task/{id}/downloads/{id}', 'streaming binary file download'],
  ['GET /api/ai/questions/export', 'streaming question bank export'],
  ['GET /api/login/qr/{id}/image', 'mobile QR login PNG download'],
  ['GET /api/task/{id}/face-verify/image', 'mobile face-verify PNG download'],
  // Desktop LAN mobile browser authentication endpoints (not used in Tauri loopback IPC).
  ['GET /api/lan/status', 'LAN browser auth status probe'],
  ['POST /api/lan/auth', 'LAN browser passcode login'],
  ['POST /api/lan/logout', 'LAN browser passcode logout'],
]);

function parseFlaskApiRoutes(source) {
  const routes = new Set();
  const routeRe = /@[a-zA-Z_]+\.route\(\s*(['"])(\/api\/[^'"]+)\1(?:\s*,\s*methods\s*=\s*\[([^\]]+)\])?\s*\)/g;
  for (const match of source.matchAll(routeRe)) {
    const normalizedPath = match[2].replace(/<[^>]+>/g, '{id}');
    const methods = match[3]
      ? [...match[3].matchAll(/['"]([A-Za-z]+)['"]/g)].map((m) => m[1].toUpperCase())
      : ['GET'];
    for (const method of methods) {
      routes.add(`${method} ${normalizedPath}`);
    }
  }
  return routes;
}

function parseTauriAdapterRoutes(source) {
  const operations = new Map();

  // 1. Static ROUTES table
  const routesBlock = source.match(/const\s+ROUTES(?:\s*:\s*[^=]+)?\s*=\s*\{([\s\S]*?)\};/);
  assert.ok(routesBlock, 'ROUTES table not found in tauriAdapter.ts');
  for (const match of routesBlock[1].matchAll(/['"]([a-z]+)\s+(\/[^'"]+)['"]\s*:\s*['"]([a-zA-Z0-9]+)['"]/g)) {
    const method = match[1].toUpperCase();
    const routePath = match[2].startsWith('/api/') ? match[2] : `/api${match[2]}`;
    operations.set(match[3], `${method} ${routePath}`);
  }

  // 2. Dynamic POST /task/{id}/<action> table + TASK_ACTION_RE sync check
  const actionReMatch = source.match(/const\s+TASK_ACTION_RE\s*=\s*new RegExp\(`\^\/task\/\(\$\{TASK_ID\}\)\/\(([^)]+)\)\$`\)/);
  assert.ok(actionReMatch, 'TASK_ACTION_RE not found in tauriAdapter.ts');
  const regexActions = actionReMatch[1].split('|').map((s) => s.trim()).filter(Boolean);

  const actionMapMatch = source.match(/operation\s*=\s*\{([\s\S]*?)\}\[task\[2\]\];/);
  assert.ok(actionMapMatch, 'TASK_ACTION_RE operation map not found in tauriAdapter.ts');
  const mappedActions = [];
  for (const match of actionMapMatch[1].matchAll(/(?:['"]([a-z0-9-]+)['"]|([a-zA-Z0-9_]+))\s*:\s*['"]([a-zA-Z0-9]+)['"]/g)) {
    const action = match[1] ?? match[2];
    const op = match[3];
    mappedActions.push(action);
    operations.set(op, `POST /api/task/{id}/${action}`);
  }
  assert.deepEqual(
    sorted(mappedActions),
    sorted(regexActions),
    'TASK_ACTION_RE alternations and task action operation map drifted in tauriAdapter.ts',
  );

  // 3. Dynamic GET task/logs regexes
  assert.match(source, /const\s+TASK_GET_RE\s*=\s*new RegExp\(`\^\/task\/\(\$\{TASK_ID\}\)\(\/\(details\|captcha\)\)\?\$`\)/);
  assert.match(source, /task\[3\]\s*===\s*'details'\s*\?\s*'taskDetails'\s*:\s*task\[3\]\s*===\s*'captcha'\s*\?\s*'taskCaptcha'\s*:\s*'taskStatus'/);
  operations.set('taskStatus', 'GET /api/task/{id}');
  operations.set('taskDetails', 'GET /api/task/{id}/details');
  operations.set('taskCaptcha', 'GET /api/task/{id}/captcha');

  assert.match(source, /const\s+TASK_LOGS_RE\s*=\s*new RegExp\(`\^\/logs\/\(\$\{TASK_ID\}\)\$`\)/);
  assert.match(source, /operation\s*=\s*'taskLogs'/);
  operations.set('taskLogs', 'GET /api/logs/{id}');

  return operations;
}

function parseRustApiProxy(source) {
  // 1. ApiOperation enum variants
  const enumMatch = source.match(/pub enum ApiOperation\s*\{([\s\S]*?)\}/);
  assert.ok(enumMatch, 'ApiOperation enum not found in api_proxy.rs');
  const variants = [...enumMatch[1].matchAll(/^\s*([A-Z][A-Za-z0-9]+)\s*,/gm)].map((m) => m[1]);
  assert.ok(variants.length > 0, 'no ApiOperation variants parsed');

  // 2. route(&self) match arms
  const routeFnMatch = source.match(/pub fn route\(&self\)[\s\S]*?match self\s*\{([\s\S]*?)\r?\n\s*\}\r?\n\s*\}/);
  assert.ok(routeFnMatch, 'ApiOperation::route() not found in api_proxy.rs');
  const routeByVariant = new Map();
  for (const match of routeFnMatch[1].matchAll(/ApiOperation::([A-Z][A-Za-z0-9]+)\s*=>\s*\(\s*"([A-Z]+)"\s*,\s*"([^"]+)"\s*\)/g)) {
    routeByVariant.set(match[1], `${match[2]} ${match[3]}`);
  }
  assert.deepEqual(
    sorted([...routeByVariant.keys()]),
    sorted(variants),
    'ApiOperation variants and route() arms drifted in api_proxy.rs',
  );

  // 3. needs_task_id(&self) matches every route containing {id}
  const needsIdMatch = source.match(/pub fn needs_task_id\(&self\)[\s\S]*?matches!\(\s*self,([\s\S]*?)\)/);
  assert.ok(needsIdMatch, 'ApiOperation::needs_task_id() not found in api_proxy.rs');
  const needsTaskId = [...needsIdMatch[1].matchAll(/ApiOperation::([A-Z][A-Za-z0-9]+)/g)].map((m) => m[1]);
  const expectedNeedsTaskId = variants.filter((v) => routeByVariant.get(v).includes('{id}'));
  assert.deepEqual(
    sorted(needsTaskId),
    sorted(expectedNeedsTaskId),
    'needs_task_id() does not match routes containing {id} in api_proxy.rs',
  );

  const operations = new Map();
  for (const [variant, route] of routeByVariant.entries()) {
    operations.set(toCamelCase(variant), route);
  }
  return operations;
}

// A command must be declared to tauri-build, granted to the main window and
// registered with the handler; missing any one of them breaks it at runtime.
test('IPC commands, capability grants and handlers stay in sync', () => {
  const manifest = read('build.rs').match(/commands\(&\[([\s\S]*?)\]\)/)[1];
  const declared = [...manifest.matchAll(/"([a-z_]+)"/g)].map((match) => match[1]);
  const handler = read('src/lib.rs').match(/generate_handler!\[([\s\S]*?)\]/)[1];
  const registered = handler.split(',').map((name) => name.trim()).filter(Boolean);
  const capability = JSON.parse(read('capabilities/main.json'));
  const granted = capability.permissions
    .filter((permission) => permission.startsWith('allow-'))
    .map((permission) => permission.slice('allow-'.length).replaceAll('-', '_'));

  assert.deepEqual(sorted(registered), sorted(declared));
  assert.deepEqual(sorted(granted), sorted(declared));
  for (const command of ['open_repository', 'open_ocs_docs', 'close_prompt_shown', 'close_choice', 'preferences_read', 'preferences_write']) {
    assert.ok(declared.includes(command), `${command} is not declared`);
  }
  assert.deepEqual(capability.windows, ['main']);
  // The page may only listen for the close prompt, never emit host events.
  const core = capability.permissions.filter((permission) => permission.startsWith('core:'));
  assert.deepEqual(sorted(core), ['core:event:allow-listen', 'core:event:allow-unlisten']);
});

test('Flask API routes, tauriAdapter.ts and api_proxy.rs stay in sync', () => {
  const backendRoutes = new Set([
    ...parseFlaskApiRoutes(readRepo('app.py')),
    ...parseFlaskApiRoutes(readRepo('api/ai/routes.py')),
    ...parseFlaskApiRoutes(readRepo('api/lan_auth.py')),
  ]);

  for (const exemptRoute of EXEMPT_BACKEND_API_ROUTES.keys()) {
    assert.ok(
      backendRoutes.has(exemptRoute),
      `Exempted route "${exemptRoute}" no longer exists in backend; update EXEMPT_BACKEND_API_ROUTES`,
    );
    backendRoutes.delete(exemptRoute);
  }

  const adapterOps = parseTauriAdapterRoutes(readRepo('web/src/api/tauriAdapter.ts'));
  const rustOps = parseRustApiProxy(read('src/api_proxy.rs'));

  // Frontend adapter and Rust proxy must agree on every operation name and method+path.
  assert.deepEqual(
    Object.fromEntries([...adapterOps.entries()].sort()),
    Object.fromEntries([...rustOps.entries()].sort()),
    'tauriAdapter.ts and api_proxy.rs operations/routes drifted',
  );

  // Every proxied route must match the non-exempt backend /api/... surface exactly.
  assert.deepEqual(
    sorted([...rustOps.values()]),
    sorted([...backendRoutes]),
    'Backend /api/... routes and Tauri proxy allowlist drifted',
  );
});

test('the tray feature is enabled for the close-to-tray action', () => {
  assert.match(read('Cargo.toml'), /^tauri = \{[^}]*features = \[[^\]]*"tray-icon"/m);
});
