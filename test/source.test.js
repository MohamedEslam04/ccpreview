'use strict';
// web/source.js is a browser script: it is loaded into a vm context with a fake window, and the folder
// it reads is made of fake File System Access handles.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const core = require('../web/core.js');

function loadSource() {
  const window = { CCPreviewCore: core, showDirectoryPicker: async () => { throw new Error('no picker in tests'); } };
  const ctx = { window, location: { protocol: 'https:', hostname: 'example.github.io', port: '' }, TextDecoder, Uint8Array, URL, Blob, atob, setTimeout, Promise, Map, Set };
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
