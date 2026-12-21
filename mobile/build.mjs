// kAIhoot Mobile - bundler.
// Pulls the Chrome-extension source, strips ESM, shims chrome.* -> GM_*,
// swaps fetch -> gmFetch, injects the WebSocket hook into the page world,
// and emits an installable userscript (dist/kAIhoot.user.js) plus a
// metadata-only dist/kAIhoot.meta.js that managers fetch for update checks.
//
// Re-run after any change to the extension to resync:  node build.mjs

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const HERE = dirname(fileURLToPath(import.meta.url));
// Build from the repo's own extension source. In the repo this folder is /mobile,
// so the extension root is the parent dir; pass a path arg to build from elsewhere.
const EXT_ROOT = process.argv[2] ? resolve(process.argv[2]) : resolve(HERE, '..');
const EXT = resolve(EXT_ROOT, 'scripts');
const SRC = resolve(HERE, 'src');

// Keep the userscript version in step with the extension's manifest.
const VERSION = JSON.parse(readFileSync(resolve(EXT_ROOT, 'manifest.json'), 'utf8')).version + '-mobile';

const ext = (p) => readFileSync(resolve(EXT, p), 'utf8');
const src = (p) => readFileSync(resolve(SRC, p), 'utf8');

function assertChanged(before, after, what) {
  if (before === after) throw new Error(`Build patch did not apply: ${what} (source shape changed?)`);
  return after;
}

// --- ESM helpers -----------------------------------------------------------
function exportNames(code) {
  const names = new Set();
  for (const m of code.matchAll(/export\s+(?:async\s+)?function\s+(\w+)/g)) names.add(m[1]);
  for (const m of code.matchAll(/export\s+const\s+(\w+)/g)) names.add(m[1]);
  return [...names];
}
function rewriteImports(code) {
  return code.replace(
    /import\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"];?/g,
    (_, names, path) => `const {${names.trim()}} = __mods.${basename(path).replace(/\.js$/, '')};`
  );
}
function stripExports(code) {
  return code.replace(/^(\s*)export\s+/gm, '$1');
}
function buildModule(key, file, extra) {
  let code = ext(file);
  const names = exportNames(code);
  code = stripExports(rewriteImports(code));
  if (extra) code = extra(code);
  return `/* module: ${key} (${file}) */\n__mods.${key} = (function(){\n'use strict';\n${code}\nreturn { ${names.join(', ')} };\n})();\n`;
}
function buildRouter(file) {
  let code = stripExports(rewriteImports(ext(file)));
  return `/* router: ${file} */\n(function(){\n'use strict';\n${code}\n})();\n`;
}

// --- Engine block (ESM -> one IIFE with a tiny module registry) ------------
const engine =
  `/* ===== engine (OpenAI + router) ===== */\n(function(){\n'use strict';\nconst chrome = chromeForEngine;\nconst __mods = {};\n` +
  buildModule('constants', 'core/constants.js') +
  buildModule('text', 'core/text.js') +
  buildModule('matching', 'core/matching.js') +
  buildModule('storage', 'core/storage.js') +
  buildModule('openai', 'openai.js', (c) => c.replace(/fetch\(OPENAI_URL/g, 'gmFetch(OPENAI_URL')) +
  buildRouter('autoresponder.js') +
  `})();\n`;

// --- Classic (page-world) files --------------------------------------------
// The hook (injected.js) MUST run in the page's own world so it can wrap the
// real WebSocket. In the iOS Userscripts app our code runs in an ISOLATED world
// with no unsafeWindow, so we inject the hook as a <script> element (kahoot.it
// sends no CSP, so inline injection is allowed). It talks back to the content
// world over window CustomEvents, exactly like the Chrome extension does.
function patchContent(code) {
  const re = /const script = document\.createElement\('script'\);[\s\S]*?\(document\.head \|\| document\.documentElement\)\.appendChild\(script\);/;
  const replacement =
    "const script = document.createElement('script');\n" +
    "script.textContent = INJECTED_SRC;\n" +
    "(document.head || document.documentElement).appendChild(script);\n" +
    "script.remove();";
  return assertChanged(code, code.replace(re, replacement), 'content injection block');
}

// --- Assemble --------------------------------------------------------------
// The page-world hook, embedded as a string the content world injects.
const injectedSrc = `/* ===== page WebSocket hook (injected.js), injected into the page world ===== */\nconst INJECTED_SRC = ${JSON.stringify(ext('injected.js'))};`;

// The kAIhoot mascot icon, embedded as a data URI so the panel is self-contained.
const logoB64 = readFileSync(resolve(EXT_ROOT, 'icons', 'icon128.png')).toString('base64');
const logoConst = `/* ===== kAIhoot logo (from the extension's icon) ===== */\nconst KA_LOGO = "data:image/png;base64,${logoB64}";`;

const header = src('header.txt').trimEnd().replace(/(@version\s+).*/, `$1${VERSION}`);
const parts = [
  header,
  '(function () {',
  "'use strict';",
  `const KA_VERSION = ${JSON.stringify(VERSION)};`,
  src('shim.js'),
  engine,
  `/* ===== matching helpers (content-matching.js) ===== */\n${ext('content-matching.js')}`,
  `/* ===== DOM adapter (content-dom-adapter.js) ===== */\n${ext('content-dom-adapter.js')}`,
  injectedSrc,
  `/* ===== orchestrator (content.js) ===== */\n${patchContent(ext('content.js'))}`,
  logoConst,
  `/* ===== settings panel ===== */\n${src('panel.js')}`,
  '})();',
  ''
];

const outDir = resolve(HERE, 'dist');
mkdirSync(outDir, { recursive: true });
const outFile = resolve(outDir, 'kAIhoot.user.js');
const output = parts.join('\n\n');
writeFileSync(outFile, output, 'utf8');

// Fail the build loudly if the bundle isn't valid JS.
execFileSync(process.execPath, ['--check', outFile], { stdio: 'pipe' });

// Emit a metadata-only .meta.js alongside it. Userscript managers (including the
// iOS Userscripts app and Stay) fetch this small file from @updateURL, compare
// its @version, and only then pull the full script from @downloadURL. Pointing
// @updateURL at the full .user.js is why iOS did not detect updates.
const metaFile = resolve(outDir, 'kAIhoot.meta.js');
writeFileSync(metaFile, header + '\n', 'utf8');

const lines = output.split('\n').length;
console.log(`Built ${outFile} (${VERSION}, ${lines} lines, syntax OK)`);
console.log(`Built ${metaFile} (metadata only, for @updateURL)`);
