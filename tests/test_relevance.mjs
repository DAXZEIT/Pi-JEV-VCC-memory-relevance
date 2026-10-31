// Node >=22.18 (native TypeScript loading). No GPU, API key or external network.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, statSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const originalEnv = { ...process.env };
const originalFetch = globalThis.fetch;
async function fixture({ backend = 'local', saved, cli = true } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'relevance-test-'));
  process.env.HOME = root;
  process.env.PI_CODING_AGENT_DIR = path.join(root, 'agent');
  process.env.PI_JEV_BACKEND = backend;
  process.env.JEV_MEMORY_INDEX = path.join(root, 'index.json');
  process.env.JEV_CMD = path.join(root, 'fake-jev');
  process.env.OPENROUTER_API_KEY = 'test-only-not-a-real-key';
  delete process.env.PI_JEV_ENDPOINT;
  mkdirSync(process.env.PI_CODING_AGENT_DIR);
  const file = path.join(process.env.PI_CODING_AGENT_DIR, 'relevance.json');
  if (saved !== undefined) writeFileSync(file, typeof saved === 'string' ? saved : JSON.stringify(saved));
  const memories = Array.from({ length: 12 }, (_, i) => ({ id: `memory-${i}`, path: `/memory-${i}.md`, desc_en: `topic ${i}` }));
  writeFileSync(process.env.JEV_MEMORY_INDEX, JSON.stringify({ memories }));
  if (cli) writeFileSync(process.env.JEV_CMD, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(path.join(root, 'cli-calls'))}, JSON.stringify(args)+'\\n');
const questions = JSON.parse(fs.readFileSync(args[args.indexOf('--questions')+1], 'utf8'));
process.stdout.write(JSON.stringify({ok:true, results:Object.fromEntries(Object.keys(questions).map((id,i)=>[id,{probs:{yes:0.9-i/100}}]))}));
`, { mode: 0o700 });
  const mod = await import(`../jev-relevance.ts?test=${randomUUID()}`);
  function runtime() {
    const events = new Map(), commands = new Map(), tools = new Map(), notices = [], messages = [], statuses = [];
    const pi = {
      on: (name, fn) => events.set(name, fn),
      registerCommand: (name, command) => commands.set(name, command),
      registerTool: (tool) => tools.set(tool.name, tool),
      sendMessage: (...args) => messages.push(args),
    };
    const ctx = {
      ui: { notify: (...args) => notices.push(args), setStatus: (...args) => statuses.push(args) },
      sessionManager: { getEntries: () => [], getSessionFile: () => 'session-one' },
    };
    mod.default(pi);
    return {
      events, commands, tools, notices, messages, statuses, ctx,
      command: (args = '') => commands.get('relevance').handler(args, ctx),
      cold: () => events.get('before_agent_start')({ prompt: 'A sufficiently long user request about the project' }, ctx),
      compact: () => events.get('session_compact')({ compactionEntry: { summary: 'Active task summary', details: { compactor: 'pi-vcc' } } }, ctx),
      query: () => tools.get('memory_relevance').execute('test-call', { question: 'Which memory is useful?' }),
      status: () => notices.at(-1)?.[0],
    };
  }
  return { root, file, mod, runtime, read: () => JSON.parse(readFileSync(file, 'utf8')), cleanup() {
    process.env = { ...originalEnv };
    globalThis.fetch = originalFetch;
    rmSync(root, { recursive: true, force: true });
  } };
}

async function withFixture(options, fn) {
  const f = await fixture(options);
  try { await fn(f); } finally { f.cleanup(); }
}

test('status/completion are non-scoring; case-insensitive commands; invalid args leave state alone', async () => {
  await withFixture({}, async (f) => {
    globalThis.fetch = () => { throw new Error('unexpected HTTP'); };
    const r = f.runtime();
    await r.command();
    assert.match(r.status(), /Relevance ON · local · configured.*endpoint not probed/);
    assert.deepEqual(r.commands.get('relevance').getArgumentCompletions('O').map(x => x.value), ['on', 'off']);
    assert.equal(r.commands.get('relevance').getArgumentCompletions('garbage'), null);
    await r.command(' OFF ');
    assert.deepEqual(f.read(), { version: 1, enabled: false, backend: 'local' });
    assert.equal(statSync(f.file).mode & 0o777, 0o600);
    await r.command('local extra');
    assert.match(r.status(), /Usage:/);
    assert.equal(f.read().enabled, false);
    assert.deepEqual(readdirSync(path.dirname(f.file)), ['relevance.json']);
  });
});

test('OFF skips all three triggers before scorer probes, index or cold marker; ON rearms', async () => {
  await withFixture({}, async (f) => {
    const r = f.runtime();
    await r.command('off');
    let probes = 0, scores = 0;
    f.mod.LocalCliScorer.prototype.usable = () => { probes++; return { ok: true, why: '' }; };
    f.mod.LocalCliScorer.prototype.score = async () => { scores++; return { rows: [{ id: 'known', path: '/known', score: 0.9 }], wallS: 0 }; };
    rmSync(process.env.JEV_MEMORY_INDEX);
    await r.command();
    assert.match(r.status(), /OFF.*not checked while OFF/);
    assert.equal(await r.cold(), undefined);
    await r.compact();
    await assert.rejects(r.query(), /disabled/);
    assert.equal(probes, 0); assert.equal(scores, 0);
    assert.equal(r.messages.length, 0); assert.equal(r.statuses.length, 0);
    assert.match(r.tools.get('memory_relevance').description, /currently OFF/);
    writeFileSync(process.env.JEV_MEMORY_INDEX, JSON.stringify([{ id: 'known' }]));
    await r.command('ON');
    assert.match((await r.cold()).message.content, /local scorer/);
    assert.equal(await r.cold(), undefined); // exactly once while enabled
    assert.equal(scores, 1);
  });
});

test('real local subprocess and hosted transport double switch all triggers and model-facing wording', async () => {
  await withFixture({}, async (f) => {
    const r = f.runtime();
    const requests = [];
    globalThis.fetch = async (url, opts) => {
      const body = JSON.parse(opts.body); requests.push({ url, body });
      return new Response(JSON.stringify({ answers: Object.fromEntries(Object.keys(body.questions).map(id => [id, { noul: 0.8 }])), usage: { cost: 0.001 } }), { status: 200 });
    };
    const local = await r.query();
    assert.match(local.content[0].text, /local scorer.*0.000-0.001/);
    assert.equal((local.content[0].text.match(/memory-\d+.md:/g) ?? []).length, 12);
    assert.equal(requests.length, 0);
    const cliCalls = () => readFileSync(path.join(f.root, 'cli-calls'), 'utf8').trim().split('\n').length;
    assert.equal(cliCalls(), 1);
    await r.command('CLOUD');
    assert.match(r.tools.get('memory_relevance').description, /state is sent to the hosted/);
    assert.equal(requests.length, 0); // command does not score
    assert.match((await r.cold()).message.content, /hosted JEV scorer.*0.00-0.01/);
    await r.compact();
    assert.equal(r.messages.length, 1);
    assert.equal(r.messages[0][1].deliverAs, 'steer');
    assert.equal(r.messages[0][0].display, false);
    assert.equal((r.messages[0][0].content.match(/memory-\d+.md:/g) ?? []).length, 10);
    assert.match((await r.query()).content[0].text, /hosted JEV/);
    assert.equal(requests.length, 3);
    assert.match(requests[0].url, /openrouter.ai\/api\/alpha\/decisions/);
    assert.equal(Object.keys(requests[0].body.questions).length, 12);
    assert.equal(cliCalls(), 1);
    await r.command('off'); await r.command('on');
    assert.equal(f.read().backend, 'jev');
    await r.command('local');
    assert.match(r.tools.get('memory_relevance').description, /no third-party egress/);
    await r.compact(); await r.query();
    assert.equal(cliCalls(), 3); assert.equal(requests.length, 3);
  });
});

test('persisted selection beats env; other factories stay unchanged; new factory sees saved OFF', async () => {
  await withFixture({}, async (f) => {
    const a = f.runtime(), b = f.runtime();
    await a.command('cloud');
    await b.command(); assert.match(b.status(), /ON · local/);
    const c = f.runtime();
    await c.command(); assert.match(c.status(), /ON · cloud/);
    await a.command('off');
    const d = f.runtime();
    await d.command(); assert.match(d.status(), /OFF · cloud/);
    await assert.rejects(d.query(), /disabled/);
    await b.command(); assert.match(b.status(), /ON · local/);
  });
});

test('corrupt/unreadable settings fail closed without fallback; explicit backend recovers', async () => {
  for (const saved of ['{broken', { version: 1, enabled: true, backend: 'typo' }, { enabled: 'yes', backend: 'jev' }]) {
    await withFixture({ backend: 'jev', saved }, async (f) => {
      const r = f.runtime();
      await r.command(); assert.match(r.status(), /OFF · none/);
      assert.match(r.status(), /Invalid or unreadable/);
      await assert.rejects(r.query(), /disabled/);
      await r.command('on'); assert.match(r.status(), /No valid backend/);
      await r.command('local'); assert.equal(f.read().backend, 'local');
    });
  }
  await withFixture({}, async (f) => {
    mkdirSync(f.file); // EISDIR, not absence
    const r = f.runtime(); await r.command(); assert.match(r.status(), /OFF · none/);
  });
});

test('invalid env disables unless valid saved settings supersede it', async () => {
  await withFixture({ backend: 'typo' }, async (f) => {
    const r = f.runtime(); await r.command(); assert.match(r.status(), /Invalid PI_JEV_BACKEND/);
    await assert.rejects(r.query(), /disabled/);
    await r.command('off');
    assert.deepEqual(f.read(), { version: 1, enabled: false, backend: null });
    await r.command('on'); assert.match(r.status(), /No valid backend/);
  });
  await withFixture({ backend: 'typo', saved: { version: 1, enabled: true, backend: 'local' } }, async (f) => {
    const r = f.runtime(); await r.command(); assert.match(r.status(), /ON · local/);
  });
});

test('save failure leaves runtime and persisted state unchanged', async () => {
  await withFixture({}, async (f) => {
    const r = f.runtime();
    await r.command('local');
    rmSync(f.file); mkdirSync(f.file); // atomic rename must fail deterministically, even as root
    await r.command('cloud'); assert.match(r.status(), /Cannot save.*unchanged/);
    await r.command(); assert.match(r.status(), /ON · local/);
    assert.deepEqual(readdirSync(path.dirname(f.file)), ['relevance.json']);
  });
});

test('busy refuses every mutation, permits status, and releases on scorer failure', async () => {
  await withFixture({}, async (f) => {
    let reject;
    f.mod.LocalCliScorer.prototype.score = () => new Promise((_, no) => { reject = no; });
    const r = f.runtime(); await r.command('local');
    const pending = r.query();
    for (const action of ['off', 'on', 'cloud', 'local']) {
      await r.command(action); assert.match(r.status(), /scoring is running/);
      assert.deepEqual(f.read(), { version: 1, enabled: true, backend: 'local' });
    }
    await r.command(); assert.match(r.status(), /scoring in progress/);
    reject(new Error('test scorer failure'));
    await assert.rejects(pending, /test scorer failure/);
    await r.command('off'); assert.equal(f.read().enabled, false);
  });
});

test('missing cloud key or HTTP error never falls back to local; CLI readiness can recover', async () => {
  await withFixture({ cli: false }, async (f) => {
    const r = f.runtime(); await r.command(); assert.match(r.status(), /unavailable/);
    writeFileSync(process.env.JEV_CMD, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
    await r.command(); assert.match(r.status(), /configured/);
    f.mod.LocalCliScorer.prototype.score = () => { throw new Error('must never use local'); };
    delete process.env.OPENROUTER_API_KEY;
    await r.command('cloud'); assert.match(r.status(), /OPENROUTER_API_KEY not set/);
    await assert.rejects(r.query(), /OPENROUTER_API_KEY/);
    process.env.OPENROUTER_API_KEY = 'test-key';
    globalThis.fetch = async () => new Response('test error', { status: 503 });
    await assert.rejects(r.query(), /HTTP 503/);
    assert.equal(f.read().backend, 'jev');
  });
});

test('shutdown while scoring suppresses old-runtime hints for cold/compaction/tool', async () => {
  await withFixture({}, async (f) => {
    let resolve;
    f.mod.LocalCliScorer.prototype.score = () => new Promise(yes => { resolve = yes; });
    const result = { rows: [{ id: 'known', path: '/known', score: 0.9 }], wallS: 0 };
    for (const trigger of ['cold', 'compact', 'query']) {
      const r = f.runtime();
      const pending = r[trigger]();
      r.events.get('session_shutdown')();
      resolve(result);
      if (trigger === 'query') await assert.rejects(pending, /runtime closed/);
      else assert.equal(await pending, undefined);
      assert.equal(r.messages.length, 0);
    }
  });
});
