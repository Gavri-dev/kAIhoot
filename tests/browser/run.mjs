#!/usr/bin/env node
// Browser-level check of the answer paths. Serves the repo, opens tests/browser/
// in headless Chromium, and waits for the page to post its results. No dependencies.
//
//   node tests/browser/run.mjs                  run headless; exit 1 if any case fails
//   node tests/browser/run.mjs --serve          only serve; open the printed URL yourself
//   node tests/browser/run.mjs --scripts DIR    test another checkout's scripts/ directory
//   node tests/browser/run.mjs --only jumble    one group, or cases whose name contains the text
//   node tests/browser/run.mjs --real-model     also run the "real" cases: every question goes through
//                                               the real autoresponder.js + openai.js to the OpenAI API
//                                               (needs $OPENAI_API_KEY; about 15 calls)
//
// Browser: $CHROME_BIN, else the first Chromium / Chrome / Brave found.

import { createServer } from 'node:http';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const option = name => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const root = fileURLToPath(new URL('../..', import.meta.url));
const scriptsDir = resolve(option('--scripts') || join(root, 'scripts'));
const realModel = args.includes('--real-model');
if (realModel && !process.env.OPENAI_API_KEY) { console.error('--real-model needs $OPENAI_API_KEY'); process.exit(2); }
const { ask } = realModel ? await import('./real-model.mjs') : {};
const TYPES = { '.png': 'image/png', '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8' };

let finish;
const finished = new Promise(done => { finish = done; });

const server = createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  if (req.method === 'POST' && pathname === '/__results') {
    let body = '';
    for await (const chunk of req) body += chunk;
    res.end('ok');
    try { finish(JSON.parse(body)); } catch (_) { finish(null); }
    return;
  }
  if (req.method === 'POST' && pathname === '/__ask' && realModel) {
    try {
      let body = '';
      for await (const chunk of req) body += chunk;
      const { question, settings } = JSON.parse(body);
      const result = await ask(scriptsDir, question, settings);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result));
    } catch (error) {
      console.error('__ask failed:', error);
      res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: String(error?.message || error) }));
    }
    return;
  }
  const base = pathname.startsWith('/scripts/') ? scriptsDir : root;
  const file = resolve(base, `.${pathname.startsWith('/scripts/') ? pathname.slice('/scripts'.length) : pathname}`);
  if (file !== base && !file.startsWith(base.endsWith(sep) ? base : base + sep)) { res.writeHead(403).end(); return; }
  try {
    const data = await readFile(file);
    res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' }).end(data);
  } catch {
    res.writeHead(404).end('not found');
  }
});

await new Promise(done => server.listen(Number(option('--port')) || 0, '127.0.0.1', done));
const query = new URLSearchParams({ ...(option('--only') ? { only: option('--only') } : {}), ...(realModel ? { real: '1' } : {}) });
const url = `http://127.0.0.1:${server.address().port}/tests/browser/index.html${query.size ? `?${query}` : ''}`;
console.log(`Serving ${url}\nscripts from ${scriptsDir}`);

if (!args.includes('--serve')) {
  const browser = [
    process.env.CHROME_BIN,
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'
  ].find(candidate => candidate && existsSync(candidate));
  if (!browser) { console.error('No Chromium-based browser found. Set CHROME_BIN, or use --serve.'); process.exit(2); }

  const profile = await mkdtemp(join(tmpdir(), 'kaihoot-harness-'));
  const child = spawn(browser, ['--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--window-size=1400,1000', `--user-data-dir=${profile}`, url], { stdio: 'ignore' });
  child.on('error', error => { console.error(`Could not start ${browser}: ${error.message}`); finish(null); });
  const timeout = setTimeout(() => finish(null), 180000);
  const results = await finished;
  clearTimeout(timeout);
  child.kill();
  server.close();
  await rm(profile, { recursive: true, force: true }).catch(() => {});

  if (!results?.length) { console.error(results ? 'No cases matched; nothing was verified.' : 'The browser did not report results.'); process.exit(2); }
  for (const r of results) {
    console.log(`${r.pass ? 'pass' : 'FAIL'}  ${r.group} · ${r.name}`);
    for (const c of r.checks.filter(c => !c.ok)) console.log(`        ✗ ${c.label}\n          observed: ${c.observed}`);
  }
  const calls = results.filter(r => r.model);
  if (calls.length) {
    const cell = value => String(typeof value === 'string' ? value : JSON.stringify(value)).replace(/\|/g, '\\|').replace(/\n/g, ' ⏎ ');
    console.log(`\nReal model calls (${calls.reduce((n, r) => n + r.model.raw.length, 0)} API replies, model ${calls[0].model.model}):\n`);
    console.log('| Case | Model reply (verbatim) | Extension mapped it to | Packet on the wire | Page showed | ms |\n|---|---|---|---|---|---|');
    for (const r of calls) console.log(`| ${r.name} | ${r.model.raw.map(cell).join(' ; ')} | ${cell(r.model.mapped)} | ${cell(r.model.packets)} | ${cell(r.model.shown)} | ${r.model.ms} |`);
  }
  const passed = results.filter(r => r.pass).length;
  console.log(`\n${passed}/${results.length} cases passed`);
  process.exit(passed === results.length ? 0 : 1);
}
