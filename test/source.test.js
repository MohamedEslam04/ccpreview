'use strict';
// web/source.js is a browser script: it is loaded into a vm context with a fake window, and the folder
// it reads is made of fake File System Access handles.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const core = require('../web/core.js');

function loadSource(extra = {}, location = { protocol: 'https:', hostname: 'example.github.io', port: '' }) {
  const window = { CCPreviewCore: core, showDirectoryPicker: async () => { throw new Error('no picker in tests'); } };
  const ctx = { window, location, TextDecoder, Uint8Array, URL, Blob, atob, setTimeout, setInterval, clearInterval, Promise, Map, Set, ...extra };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'web', 'source.js'), 'utf8'), ctx);
  return window.CCPreviewSource;
}

const securityError = () => Object.assign(new Error('An attempt was made to break through the security policy of the user agent.'), { name: 'SecurityError' });
const notFound = () => Object.assign(new Error('not found'), { name: 'NotFoundError' });

// tree: { name: string (file text) | object (sub folder) }; blocked: file reads throw SecurityError,
// the way Chromium answers once it treats the folder as system files (listing the folder still works)
function dirHandle(name, tree, blocked) {
  return {
    kind: 'directory',
    name,
    async *entries() {
      for (const [n, v] of Object.entries(tree)) yield [n, typeof v === 'string' ? fileHandle(n, v, blocked) : dirHandle(n, v, blocked)];
    },
    async getDirectoryHandle(n) {
      if (!tree[n] || typeof tree[n] === 'string') throw notFound();
      return dirHandle(n, tree[n], blocked);
    },
    async getFileHandle(n) {
      if (typeof tree[n] !== 'string') throw notFound();
      if (blocked) throw securityError();
      return fileHandle(n, tree[n], blocked);
    },
  };
}
function fileHandle(name, text, blocked) {
  return {
    kind: 'file',
    name,
    async getFile() {
      if (blocked) throw securityError();
      const blob = new Blob([text]);
      blob.lastModified = Date.now();
      return blob;
    },
  };
}

const line = (o) => JSON.stringify(o) + '\n';
const transcript = line({ type: 'user', sessionId: 'abc', cwd: '/data/app', timestamp: '2026-12-01T10:00:00Z', message: { role: 'user', content: 'fix the login page' } });
const tree = { '-data-app': { 'abc.jsonl': transcript } };

test('folder source: a folder whose files the browser refuses to read rejects with "blocked"', async () => {
  const src = loadSource().create();
  src.use(dirHandle('projects', tree, true));
  await assert.rejects(src.list(), (e) => e.message === 'blocked');
  assert.strictEqual(src.blocked, true);
});

test('folder source: a readable folder lists its sessions and is not blocked', async () => {
  const src = loadSource().create();
  src.use(dirHandle('projects', tree, false));
  const list = await src.list();
  assert.strictEqual(list.length, 1);
  assert.strictEqual(list[0].sessions[0].id, 'abc');
  assert.strictEqual(src.blocked, false);
});

test('folder source: an empty folder that can be read is not reported as blocked', async () => {
  const src = loadSource().create();
  src.use(dirHandle('projects', {}, false));
  assert.deepStrictEqual(Array.from(await src.list()), []);
});

// ---------- a session that no longer exists: the pane is told (handlers.missing) instead of loading forever ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('folder source: opening a session whose file is gone calls missing() and never ready()', async () => {
  const src = loadSource().create();
  src.use(dirHandle('projects', tree, false));
  const calls = [];
  const sub = src.open({ dir: '-data-app', id: 'gone' }, { reset: () => {}, events: () => calls.push('events'), ready: () => calls.push('ready'), missing: () => calls.push('missing') });
  await sleep(50);
  sub.close();
  assert.deepStrictEqual(calls, ['missing']);
});

test('folder source: an existing session still becomes ready, not missing', async () => {
  const src = loadSource().create();
  src.use(dirHandle('projects', tree, false));
  const calls = [];
  const sub = src.open({ dir: '-data-app', id: 'abc' }, { reset: () => {}, events: () => {}, ready: () => calls.push('ready'), missing: () => calls.push('missing') });
  await sleep(50);
  sub.close();
  assert.deepStrictEqual(calls, ['ready']);
});

// a fake /api/mux: hello gives a cid, and the sub POST answers with the given status and body
function serverSource(subReply) {
  let es;
  class EventSource {
    constructor() { es = this; this.listeners = {}; }
    addEventListener(n, f) { this.listeners[n] = f; }
    close() {}
  }
  const fetch = async (url) => (url === '/api/mux/sub' ? subReply : { ok: true, status: 200, text: async () => '{"ok":true}' });
  const src = loadSource({ EventSource, fetch }, { protocol: 'http:', hostname: '127.0.0.1', port: '4810' }).create();
  return { src, hello: () => es.listeners.hello({ data: '{"cid":"c1"}' }) };
}

test('server source: a 404 "no session" on the subscribe calls missing()', async () => {
  const { src, hello } = serverSource({ ok: false, status: 404, text: async () => 'no session' });
  const calls = [];
  src.open({ dir: '-home-me-shop', id: 'sess-1' }, { reset: () => {}, events: () => {}, ready: () => {}, missing: () => calls.push('missing') });
  hello();
  await sleep(20);
  assert.deepStrictEqual(calls, ['missing']);
});

test('server source: a 404 for another reason ("no connection") is not "missing"', async () => {
  const { src, hello } = serverSource({ ok: false, status: 404, text: async () => 'no connection' });
  const calls = [];
  src.open({ dir: '-home-me-shop', id: 'sess-1' }, { reset: () => {}, events: () => {}, ready: () => {}, missing: () => calls.push('missing') });
  hello();
  await sleep(20);
  assert.deepStrictEqual(calls, []);
});
