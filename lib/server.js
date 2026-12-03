'use strict';
// ccpreview local server: serves the web app and reads ~/.claude/projects for it.
// Binds to 127.0.0.1 only. Transcripts can contain secrets and code: never expose this server.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { claudeDir } = require('./paths');
const os = require('os');
const crypto = require('crypto');
const zlib = require('zlib');
const core = require('../web/core.js');
const { gitInfo } = require('./git.js');

const WEB = path.join(__dirname, '..', 'web');
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/core.js': ['core.js', 'text/javascript; charset=utf-8'],
  '/i18n.js': ['i18n.js', 'text/javascript; charset=utf-8'],
  '/source.js': ['source.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/logo.svg': ['logo.svg', 'image/svg+xml'],
  '/favicon.svg': ['logo.svg', 'image/svg+xml'],
};
const MAX_IMG_BYTES = 150e6;
const MAX_TASK_BYTES = 64 * 1024; // how much of a background command's output file goes to the page

function createServer(opts = {}) {
  const PROJECTS = opts.projects || path.join(claudeDir(), 'projects');
  const DATA = opts.dataDir || path.join(os.homedir(), '.ccpreview');
  const PAGES = path.join(DATA, 'pages.json');
  const BACKUPS = path.join(DATA, 'backups');
  const PENDING = path.join(DATA, 'pending'); // written by the optional hook (lib/hook.js)
  const version = opts.version || '0.0.0';
  let allowedHosts = new Set();

  // ---------- filesystem adapter for core ----------
  const safeReaddir = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return []; } };
  const fileOf = (ref) => (ref.agent
    ? path.join(PROJECTS, ref.dir, ref.id, 'subagents', `agent-${ref.agent}.jsonl`)
    : path.join(PROJECTS, ref.dir, ref.id + '.jsonl'));

  async function readLines(ref, offset) {
    let fh;
    try { fh = await fs.promises.open(fileOf(ref), 'r'); } catch (e) { return { lines: [], offset, reset: false }; }
    try {
      const { size } = await fh.stat();
      let reset = false;
      if (size < offset) { offset = 0; reset = true; } // file was rewritten
      const lines = [];
      const decoder = new TextDecoder();
      const buf = Buffer.alloc(1 << 20);
      let carry = Buffer.alloc(0);
      let pos = offset, first = null;
      while (pos < size) {
        const { bytesRead: n } = await fh.read(buf, 0, Math.min(buf.length, size - pos), pos);
        if (!n) break;
        if (!first) first = Buffer.from(buf.subarray(0, Math.min(n, 256))); // the replay cache's file signature
        pos += n;
        const chunk = carry.length ? Buffer.concat([carry, buf.subarray(0, n)]) : Buffer.from(buf.subarray(0, n));
        const r = core.splitLines(chunk, decoder);
        lines.push(...r.lines);
        carry = chunk.subarray(r.used);
      }
      return { lines, offset: pos - carry.length, reset, first };
    } finally {
      await fh.close();
    }
  }

  // First and last `bytes` of a big transcript, for a cheap first scan (see core.updateMeta).
  // null when the file is small, can't be read, or its tail has no line break: the caller reads it whole.
  async function readEdges(ref, bytes) {
    let fh;
    try { fh = await fs.promises.open(fileOf(ref), 'r'); } catch (e) { return null; }
    try {
      const { size } = await fh.stat();
      if (size <= bytes * 2) return null;
      const head = Buffer.alloc(bytes), tail = Buffer.alloc(bytes);
      const a = await fh.read(head, 0, bytes, 0);
      const b = await fh.read(tail, 0, bytes, size - bytes);
      if (a.bytesRead !== bytes || b.bytesRead !== bytes) return null; // short read: don't guess
      return core.edgeLines(head, tail, size);
    } catch (e) {
      return null;
    } finally {
      await fh.close();
    }
  }

  // images: in memory (LRU), plus an index of where each came from. A stream replayed from the replay cache
  // never converts its lines again, so an evicted image is looked up in its transcript when it is asked for.
  const MAX_IMG = opts.maxImgBytes || MAX_IMG_BYTES;
  const MAX_IMG_INDEX = 50000;
  const imgCache = new Map();
  let imgBytes = 0;
  const imgIndex = new Map(); // key -> { ref, probe: { len, head, tail } }, LRU
  const restoring = new Map(); // key -> the scan in flight
  const putImage = (key, mime, buf) => {
    imgCache.set(key, { mime, buf });
    imgBytes += buf.length;
    for (const [k, v] of imgCache) {
      if (imgBytes <= MAX_IMG) break;
      imgCache.delete(k);
      imgBytes -= v.buf.length;
    }
  };
  const imgKey = (data) => crypto.createHash('sha1').update(data).digest('hex').slice(0, 20);
  // `ref` is the transcript the images are found in (null: not indexed)
  function storeImageFor(ref) {
    return (src) => {
      const key = imgKey(src.data);
      if (ref) {
        imgIndex.delete(key);
        imgIndex.set(key, { ref, probe: { len: src.data.length, head: src.data.slice(0, 64), tail: src.data.slice(-64) } });
        if (imgIndex.size > MAX_IMG_INDEX) imgIndex.delete(imgIndex.keys().next().value);
      }
      const hit = imgCache.get(key);
      if (hit) { imgCache.delete(key); imgCache.set(key, hit); } else putImage(key, src.media_type, Buffer.from(src.data, 'base64'));
      return `/api/img/${key}`;
    };
  }
  const storeImage = storeImageFor(null);
  const imgOf = (v, key, p, depth = 0) => {
    if (!v || typeof v !== 'object' || depth > 8) return null;
    const s = v.type === 'image' && v.source;
    if (s && typeof s.data === 'string' && s.data.length === p.len && s.data.startsWith(p.head) && s.data.endsWith(p.tail)
      && /^image\/(png|jpeg|gif|webp)$/.test(s.media_type) && imgKey(s.data) === key) return s;
    for (const c of Array.isArray(v) ? v : Object.values(v)) {
      const r = imgOf(c, key, p, depth + 1);
      if (r) return r;
    }
    return null;
  };
  async function scanImage(key, { ref, probe }) {
    const { lines } = await readLines(ref, 0);
    for (const l of lines) {
      if (!l.includes(probe.head)) continue; // only parse the lines that can hold it
      let o;
      try { o = JSON.parse(l); } catch (e) { continue; }
      const s = imgOf(o, key, probe);
      if (s) {
        const buf = Buffer.from(s.data, 'base64');
        putImage(key, s.media_type, buf);
        return { mime: s.media_type, buf };
      }
    }
    return null;
  }
  async function imageFor(key) {
    const hit = imgCache.get(key);
    if (hit) { imgCache.delete(key); imgCache.set(key, hit); return hit; }
    const e = imgIndex.get(key);
    if (!e) return null;
    if (!restoring.has(key)) restoring.set(key, scanImage(key, e).finally(() => restoring.delete(key)));
    return restoring.get(key);
  }

  const agentInfo = new Map();
  // background commands a finished subagent started and never saw end: parsed once per transcript version, then
  // each one's output file is checked for the exit line (an ended one is remembered, its file can't un-end)
  const bgScans = new Map();
  const bgEnded = new Set();
  async function bgRunningOf(file, st) {
    const sig = `${st.size}:${st.mtimeMs}`;
    let c = bgScans.get(file);
    if (!c || c.sig !== sig) {
      let text = '';
      try { text = await fs.promises.readFile(file, 'utf8'); } catch (err) { /* vanished */ }
      c = { sig, open: core.openBg(text) };
      bgScans.set(file, c);
    }
    return core.bgRunning(c.open, Date.now(), async (o) => {
      if (!o.sid || !core.safeId(o.sid) || !core.safeId(o.task)) return null; // a watcher: no output file to read
      const key = `${o.sid}/${o.task}`;
      if (bgEnded.has(key)) return true;
      const f = taskFile(o.sid, o.task);
      if (!f) return true; // its output file is gone (temp folder cleaned, a reboot): nothing is running it
      let fh;
      try {
        fh = await fs.promises.open(f, 'r');
        const { size } = await fh.stat();
        const len = Math.min(size, 256);
        const buf = Buffer.alloc(len);
        await fh.read(buf, 0, len, size - len);
        const ended = core.exitedText(buf.toString('utf8'));
        if (ended) bgEnded.add(key);
        return ended;
      } catch (err) { return null; } finally { if (fh) await fh.close(); }
    });
  }
  const adapter = {
    async listProjects() {
      return safeReaddir(PROJECTS).filter((e) => e.isDirectory() && core.safeDir(e.name)).map((e) => e.name);
    },
    async listSessionFiles(dir) {
      const out = [];
      for (const e of safeReaddir(path.join(PROJECTS, dir))) {
        if (!e.isFile() || !e.name.endsWith('.jsonl')) continue;
        try {
          const st = fs.statSync(path.join(PROJECTS, dir, e.name));
          out.push({ id: e.name.slice(0, -6), size: st.size, mtime: st.mtimeMs });
        } catch (err) { /* vanished */ }
      }
      return out;
    },
    async listSubagents(dir, id) {
      const sub = path.join(PROJECTS, dir, id, 'subagents');
      const out = [];
      for (const e of safeReaddir(sub)) {
        const m = e.name.match(/^agent-([\w-]+)\.jsonl$/);
        if (!m) continue;
        let st;
        try { st = fs.statSync(path.join(sub, e.name)); } catch (err) { continue; }
        const metaFile = path.join(sub, `agent-${m[1]}.meta.json`);
        let info = {};
        try {
          const ms = fs.statSync(metaFile).mtimeMs;
          const c = agentInfo.get(metaFile);
          if (c && c.ms === ms) info = c.info;
          else { info = JSON.parse(fs.readFileSync(metaFile, 'utf8')); agentInfo.set(metaFile, { ms, info }); }
        } catch (err) { /* no meta yet */ }
        // a finished subagent may have left background commands running (unfinished ones count as running anyway)
        const bgRunning = info.finished ? await bgRunningOf(path.join(sub, e.name), st) : 0;
        out.push({ id: m[1], mtime: st.mtimeMs, born: st.birthtimeMs || st.ctimeMs, info, bgRunning });
      }
      return out;
    },
    readLines,
    readEdges,
    storeImage,
  };

  // identical concurrent list requests share one scan, and scans never overlap (the meta cache is not re-entrant)
  const metaCache = new Map();
  const listJobs = new Map();
  let scanChain = Promise.resolve();
  function refreshSessions(more = []) {
    const key = [...more].sort().join(',');
    if (!listJobs.has(key)) {
      const job = scanChain.then(() => core.listSessions(adapter, metaCache, new Set(more)));
      scanChain = job.catch(() => {});
      listJobs.set(key, job.finally(() => listJobs.delete(key)));
    }
    return listJobs.get(key);
  }

  // ---------- background command output ----------
  // Claude Code writes what a background command or monitor prints to <tmp>/claude-<uid>/<project>/<session>/tasks/<task>.output.
  // The page never names a path: the file is found from the session id and the task id (both checked), only as a
  // regular file (no symlinks), and only its last MAX_TASK_BYTES go out.
  const TASK_ROOTS = opts.taskRoots || [...new Set([os.tmpdir(), '/tmp'])];
  const uid = process.getuid ? process.getuid() : null;
  const taskFile = (sid, task) => {
    for (const root of TASK_ROOTS) {
      for (const e of safeReaddir(root)) {
        if (!e.isDirectory() || !(uid != null ? e.name === `claude-${uid}` : /^claude-[\w-]+$/.test(e.name))) continue;
        for (const pr of safeReaddir(path.join(root, e.name))) {
          if (!pr.isDirectory()) continue;
          const f = path.join(root, e.name, pr.name, sid, 'tasks', task + '.output');
          try { if (fs.lstatSync(f).isFile()) return f; } catch (err) { /* not in this project */ }
        }
      }
    }
    return null;
  };
  async function readTask(sid, task, since) {
    const f = taskFile(sid, task);
    if (!f) return { found: false };
    let fh;
    try { fh = await fs.promises.open(f, 'r'); } catch (e) { return { found: false }; }
    try {
      const st = await fh.stat();
      const sig = `${st.size}:${Math.round(st.mtimeMs)}`;
      if (since === sig) return { found: true, same: true };
      const len = Math.min(st.size, MAX_TASK_BYTES);
      const buf = Buffer.alloc(len);
      const { bytesRead } = await fh.read(buf, 0, len, st.size - len);
      let start = 0;
      if (st.size > len) while (start < bytesRead && (buf[start] & 0xc0) === 0x80) start++; // began inside a character
      const text = buf.subarray(start, bytesRead).toString('utf8');
      return { found: true, file: f, size: st.size, mtime: st.mtimeMs, sig, cut: st.size - (bytesRead - start), text };
    } finally {
      await fh.close();
    }
  }

  // ---------- pending question (optional hook) ----------
  // The question or plan a session is waiting on, or null. Only the hook knows about it until it is
  // answered. Stale after 12h (a hook that never got its clearing event).
  function pendingOf(id) {
    if (!core.safeId(id)) return null;
    try {
      return core.parsePending(JSON.parse(fs.readFileSync(path.join(PENDING, id + '.json'), 'utf8')), Date.now());
    } catch (e) { return null; }
  }
  // sessions that are asking right now: one directory read instead of a file read per session
  function askingIds() {
    const ids = new Set();
    for (const e of safeReaddir(PENDING)) {
      const m = e.name.match(/^([\w-]+)\.json$/);
      if (m && pendingOf(m[1])) ids.add(m[1]);
    }
    return ids;
  }
  const withAsking = (projects) => {
    const asking = askingIds();
    if (!asking.size) return projects;
    return projects.map((pr) => ({ ...pr, sessions: pr.sessions.map((s) => (asking.has(s.id) ? { ...s, state: 'asking' } : s)) }));
  };

  // Plan usage (5-hour session and weekly limits) as last recorded by the optional statusline tap
  // (lib/usage-tap.js, `ccpreview usage install`). Only numbers go out; null when nothing was recorded.
  const USAGE = path.join(DATA, 'usage.json');
  function readUsage() {
    try { return core.parseUsage(JSON.parse(fs.readFileSync(USAGE, 'utf8'))); } catch (e) { return null; }
  }

  // ---------- every image of a session and its subagents (the Gallery) ----------
  // Each transcript's scan continues from where it stopped (core.scanImages); `sig` is every file's size, so polling
  // an unchanged session costs a directory listing and a few stats.
  const imgScans = new Map(); // file -> { off, st }, least recently used first
  async function sessionImages(dir, id, since) {
    const refs = [{ dir, id, agent: '' }];
    for (const e of safeReaddir(path.join(PROJECTS, dir, id, 'subagents'))) {
      const m = e.isFile() && e.name.match(/^agent-([\w-]+)\.jsonl$/);
      if (m) refs.push({ dir, id, agent: m[1] });
    }
    refs.sort((a, b) => (a.agent < b.agent ? -1 : a.agent > b.agent ? 1 : 0));
    const sizes = refs.map((r) => { try { return fs.statSync(fileOf(r)).size; } catch (e) { return -1; } });
    const sig = refs.map((r, i) => `${r.agent}:${sizes[i]}`).join(',');
    if (since && since === sig) return { same: true };
    const lists = [];
    for (const r of refs) {
      const f = fileOf(r);
      let c = imgScans.get(f);
      if (c) imgScans.delete(f); else c = { off: 0, st: core.imageState() };
      imgScans.set(f, c);
      const got = await readLines(r, c.off);
      if (got.reset) c.st = core.imageState();
      c.off = got.offset;
      core.scanImages(c.st, got.lines, r.agent, storeImageFor(r));
      lists.push(c.st.items);
    }
    while (imgScans.size > 2000) imgScans.delete(imgScans.keys().next().value);
    return { sig, items: core.mergeImages(lists) };
  }

  // ---------- live stream (Server-Sent Events) ----------
  const tick = () => new Promise((r) => setImmediate(r));
  // Replay cache: per transcript, the converted events up to a byte offset as pre-serialized JSON batches, so a second
  // subscriber (reopened pane, mux reconnect) replays from memory and only reads what was appended. `head` is the
  // file's first min(256, offset) bytes: a replaced file no longer matches it. LRU by characters, total and per file.
  const MAX_REPLAY = opts.maxReplayChars || 100e6;
  const replay = new Map(); // file -> { offset, head, batches: string[], chars }
  let replayChars = 0;
  const replayDrop = (file) => {
    const c = replay.get(file);
    if (!c) return;
    replay.delete(file);
    replayChars -= c.chars;
  };
  // the cached prefix if the file still starts with it, as a snapshot (batches only ever grow)
  async function replayOf(file) {
    const c = replay.get(file);
    if (!c) return null;
    const snap = { offset: c.offset, n: c.batches.length, batches: c.batches };
    let ok = false, fh;
    try {
      fh = await fs.promises.open(file, 'r');
      const { size } = await fh.stat();
      const got = Buffer.alloc(c.head.length);
      await fh.read(got, 0, got.length, 0);
      ok = size >= snap.offset && got.equals(c.head);
    } catch (e) { /* gone */ } finally { if (fh) await fh.close(); }
    if (!ok) { if (replay.get(file) === c) replayDrop(file); return null; }
    if (replay.get(file) === c) { replay.delete(file); replay.set(file, c); }
    return snap;
  }
  // `began` is where the read started: only a read that starts exactly at the cache's offset extends it
  // (pumps interleave across awaits, so by now another one may have got there first)
  function replayAdd(file, began, r, jsons) {
    if (r.offset <= began) return;
    let c = replay.get(file);
    if (!c && began === 0) c = { offset: 0, head: Buffer.alloc(0), batches: [], chars: 0 };
    if (!c || c.offset !== began) return;
    const add = jsons.reduce((n, j) => n + j.length, 0);
    replayDrop(file);
    if (c.chars + add > MAX_REPLAY / 4) return; // one file must not crowd out the rest
    if (c.head.length < 256) c.head = Buffer.concat([c.head, r.first.subarray(0, Math.min(256 - c.head.length, r.offset - began))]);
    c.offset = r.offset;
    c.batches.push(...jsons);
    c.chars += add;
    replay.set(file, c);
    replayChars += c.chars;
    for (const [k, v] of replay) {
      if (replayChars <= MAX_REPLAY) break;
      replayDrop(k);
    }
  }

  // The one replay-then-follow loop behind every live view: emit('reset' | 'events' | 'ready', payload); an 'events'
  // payload is a JSON string of the event array. Returns stop(). The whole file is replayed first (from the replay
  // cache when it has it), then new lines are picked up every 700ms.
  function pumpRef(ref, emit) {
    let offset = 0, closed = false, busy = false, started = false, pendingSig = '';
    const file = fileOf(ref);
    const toImage = storeImageFor(ref);
    // send the pending question when it appears, changes or goes away (and again after a reset); never cached
    const sendPending = () => {
      if (ref.agent) return;
      const p = pendingOf(ref.id);
      const sig = p ? `${p.id}:${p.at}` : '';
      if (sig !== pendingSig) { pendingSig = sig; emit('events', JSON.stringify([{ k: 'pending', p }])); }
    };
    const pump = async () => {
      if (closed || busy) return;
      busy = true;
      try {
        if (!started) {
          started = true;
          const c = await replayOf(file);
          if (closed) return;
          if (c) {
            sendPending();
            offset = c.offset;
            for (let i = 0; i < c.n && !closed; i++) {
              emit('events', c.batches[i]);
              if (i % 20 === 19) await tick();
            }
            if (closed) return;
          }
        }
        const began = offset;
        const r = await readLines(ref, offset);
        if (closed) return;
        if (r.reset) { emit('reset'); pendingSig = ''; replayDrop(file); }
        offset = r.offset;
        sendPending();
        // convert in slices so a huge transcript does not stall other requests
        const jsons = [];
        for (let i = 0; i < r.lines.length && !closed; i += 400) {
          const ev = r.lines.slice(i, i + 400).flatMap((l) => core.convert(l, !!ref.agent, toImage));
          if (ev.length) { const j = JSON.stringify(ev); jsons.push(j); emit('events', j); }
          await tick();
        }
        if (!closed) replayAdd(file, r.reset ? 0 : began, r, jsons);
      } finally {
        busy = false;
      }
    };
    pump().then(() => { if (!closed) emit('ready'); });
    const iv = setInterval(pump, 700);
    return () => { closed = true; clearInterval(iv); };
  }

  const SSE_HEAD = { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' };
  function stream(req, res, ref) {
    res.writeHead(200, SSE_HEAD);
    const stop = pumpRef(ref, (type, payload) => {
      if (type === 'events') res.write(`data: ${payload}\n\n`);
      else res.write(`event: ${type}\ndata: {}\n\n`);
    });
    const hb = setInterval(() => res.write(': hb\n\n'), 20000);
    req.on('close', () => { stop(); clearInterval(hb); });
  }

  // One SSE connection carrying many sessions (browsers allow ~6 connections per host, so a pane each is too many).
  // GET /api/mux -> hello {cid}; POST /api/mux/sub {cid,sid,dir,id,agent} starts a pump whose messages are
  // tagged with the client's sid; POST /api/mux/unsub {cid,sid} stops it.
  const MAX_SUBS = 32;
  const muxes = new Map(); // cid -> { res, subs: Map(sid -> stop) }
  function mux(req, res) {
    const cid = crypto.randomBytes(8).toString('hex');
    const m = { res, subs: new Map() };
    muxes.set(cid, m);
    res.writeHead(200, SSE_HEAD);
    res.write(`event: hello\ndata: ${JSON.stringify({ cid })}\n\n`);
    const hb = setInterval(() => res.write(': hb\n\n'), 20000);
    req.on('close', () => {
      clearInterval(hb);
      muxes.delete(cid);
      for (const stop of m.subs.values()) stop();
      m.subs.clear();
    });
  }
  const isSid = (s) => typeof s === 'string' && /^[\w-]{1,32}$/.test(s);
  function muxPost(req, res, kind) {
    if (!sameOrigin(req)) return send(res, 403, 'text/plain', 'bad origin');
    return readBody(req, 4096).then((b) => {
      let q;
      try { q = JSON.parse(b); } catch (e) { return send(res, 400, 'text/plain', 'bad json'); }
      if (!q || typeof q !== 'object' || !isSid(q.sid)) return send(res, 400, 'text/plain', 'bad sid');
      const m = typeof q.cid === 'string' ? muxes.get(q.cid) : null;
      if (kind === 'unsub') {
        if (!m) return send(res, 404, 'text/plain', 'no connection');
        const stop = m.subs.get(q.sid);
        if (stop) { stop(); m.subs.delete(q.sid); }
        return sendJson(res, { ok: true });
      }
      const ref = { dir: q.dir, id: q.id, agent: q.agent || '' };
      if (typeof ref.dir !== 'string' || typeof ref.id !== 'string' || typeof ref.agent !== 'string'
        || !core.safeDir(ref.dir) || !core.safeId(ref.id) || (ref.agent && !core.safeId(ref.agent))) return send(res, 400, 'text/plain', 'bad id');
      if (!m) return send(res, 404, 'text/plain', 'no connection');
      if (!fs.existsSync(fileOf(ref))) return send(res, 404, 'text/plain', 'no session');
      const old = m.subs.get(q.sid);
      if (old) { old(); m.subs.delete(q.sid); }
      if (m.subs.size >= MAX_SUBS) return send(res, 429, 'text/plain', 'too many subscriptions');
      const sid = q.sid;
      const sj = JSON.stringify(sid);
      const out = (s) => { if (muxes.get(q.cid) === m) m.res.write(`data: ${s}\n\n`); };
      // the events payload is already JSON: spliced in as is, not parsed and stringified again
      m.subs.set(sid, pumpRef(ref, (type, payload) => out(type === 'events' ? `{"s":${sj},"t":"events","d":${payload}}` : `{"s":${sj},"t":${JSON.stringify(type)}}`)));
      return sendJson(res, { ok: true });
    }).catch((e) => send(res, 400, 'text/plain', e.message));
  }

  // ---------- notes pages ----------
  function readPages() {
    try { return JSON.parse(fs.readFileSync(PAGES, 'utf8')); } catch (e) { return {}; }
  }
  function writePages(body) {
    fs.mkdirSync(BACKUPS, { recursive: true });
    const day = new Date().toISOString().slice(0, 10);
    const bak = path.join(BACKUPS, `pages-${day}.json`);
    if (fs.existsSync(PAGES) && !fs.existsSync(bak)) {
      fs.copyFileSync(PAGES, bak);
      fs.readdirSync(BACKUPS).sort().slice(0, -14).forEach((f) => fs.unlinkSync(path.join(BACKUPS, f)));
    }
    const tmp = PAGES + '.tmp';
    fs.writeFileSync(tmp, body);
    fs.renameSync(tmp, PAGES);
  }
  function readBody(req, limit) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const parts = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > limit) { reject(new Error('too large')); req.destroy(); } else parts.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
      req.on('error', reject);
    });
  }

  // ---------- http ----------
  const send = (res, code, type, body) => { res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body); };
  const etagMatch = (req, etag) => (req.headers['if-none-match'] || '').split(',').some((t) => { t = t.trim().replace(/^W\//, ''); return t === etag || t === '*'; });
  const acceptsGzip = (req) => (req.headers['accept-encoding'] || '').split(',').some((t) => {
    const [name, ...params] = t.split(';').map((x) => x.trim());
    return name === 'gzip' && !params.some((x) => /^q=0(\.0*)?$/.test(x));
  });
  const staticCache = new Map(); // file -> { etag, gz }: the gzipped body for one version of the file
  function sendStatic(req, res, file) {
    const p = path.join(WEB, file[0]);
    let st;
    try { st = fs.statSync(p); } catch (e) { return send(res, 404, 'text/plain', 'not found'); }
    const etag = `"${st.size.toString(16)}-${Math.round(st.mtimeMs).toString(16)}"`;
    const head = { 'Content-Type': file[1], 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', ETag: etag, Vary: 'Accept-Encoding' };
    if (etagMatch(req, etag)) { res.writeHead(304, head); return res.end(); }
    let body = fs.readFileSync(p);
    if (acceptsGzip(req)) {
      let c = staticCache.get(file[0]);
      if (!c || c.etag !== etag) { c = { etag, gz: zlib.gzipSync(body) }; staticCache.set(file[0], c); }
      body = c.gz;
      head['Content-Encoding'] = 'gzip';
    }
    head['Content-Length'] = body.length;
    res.writeHead(200, head);
    res.end(body);
  }
  const sendJson = (res, obj) => send(res, 200, 'application/json; charset=utf-8', JSON.stringify(obj));
  const sameOrigin = (req) => req.headers.origin === `http://${req.headers.host}`;

  const server = http.createServer((req, res) => {
    // Host check blocks DNS rebinding; no CORS headers, so other sites cannot read responses.
    if (!allowedHosts.has(req.headers.host)) return send(res, 403, 'text/plain', 'forbidden host');
    const url = new URL(req.url, `http://${req.headers.host}`);
    try {
      const file = STATIC[url.pathname];
      if (req.method === 'GET' && file) return sendStatic(req, res, file);
      if (req.method === 'GET' && url.pathname === '/api/info') {
        return sendJson(res, { app: 'ccpreview', version, mode: 'server', service: !!opts.activated, projects: PROJECTS });
      }
      if (url.pathname === '/api/pages') {
        if (req.method === 'GET') return sendJson(res, readPages());
        if (req.method === 'PUT') {
          if (!sameOrigin(req)) return send(res, 403, 'text/plain', 'bad origin');
          return readBody(req, 50e6)
            .then((b) => { JSON.parse(b); writePages(b); sendJson(res, { ok: true }); })
            .catch((e) => send(res, 400, 'text/plain', e.message));
        }
      }
      if (req.method === 'POST' && url.pathname === '/api/shutdown') {
        if (!sameOrigin(req)) return send(res, 403, 'text/plain', 'bad origin');
        sendJson(res, { ok: true });
        // under systemd socket activation the socket stays open, so the next request starts us again
        setTimeout(() => process.exit(0), 150);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/mux') return mux(req, res);
      if (req.method === 'POST' && (url.pathname === '/api/mux/sub' || url.pathname === '/api/mux/unsub')) {
        return muxPost(req, res, url.pathname.slice(9));
      }
      if (req.method === 'GET' && url.pathname.startsWith('/api/img/')) {
        // content-addressed (the key is a hash of the data): never changes, so a match needs no lookup
        const key = url.pathname.slice(9), etag = `"${key}"`;
        const head = { 'Cache-Control': 'private, max-age=31536000, immutable', ETag: etag, 'X-Content-Type-Options': 'nosniff' };
        if (etagMatch(req, etag)) { res.writeHead(304, head); return res.end(); }
        return imageFor(key).then((img) => {
          if (!img) return send(res, 404, 'text/plain', 'image expired, reopen the session');
          res.writeHead(200, { ...head, 'Content-Type': img.mime, 'Content-Length': img.buf.length });
          res.end(img.buf);
        }, (e) => send(res, 500, 'text/plain', e.message));
      }
      if (req.method === 'GET' && url.pathname === '/api/task') {
        const sid = url.searchParams.get('id') || '', task = url.searchParams.get('task') || '';
        if (!core.safeId(sid) || !core.safeId(task)) return send(res, 400, 'text/plain', 'bad id');
        return readTask(sid, task, url.searchParams.get('since') || '').then((o) => sendJson(res, o), (e) => send(res, 500, 'text/plain', e.message));
      }
      if (req.method === 'GET' && url.pathname === '/api/images') {
        const dir = url.searchParams.get('dir') || '', id = url.searchParams.get('id') || '';
        if (!core.safeDir(dir) || !core.safeId(id)) return send(res, 400, 'text/plain', 'bad id');
        if (!fs.existsSync(fileOf({ dir, id }))) return send(res, 404, 'text/plain', 'no session');
        return sessionImages(dir, id, url.searchParams.get('since') || '').then((o) => sendJson(res, o), (e) => send(res, 500, 'text/plain', e.message));
      }
      if (req.method === 'GET' && url.pathname === '/api/usage') return sendJson(res, readUsage());
      if (req.method === 'GET' && url.pathname === '/api/sessions') {
        // all=1: every session of every project (the date filter and time grouping need the full list)
        const more = url.searchParams.get('all') === '1' ? ['*']
          : (url.searchParams.get('more') || '').split(',').filter(core.safeDir).slice(0, 50);
        return refreshSessions(more).then((list) => sendJson(res, withAsking(list)), (e) => send(res, 500, 'text/plain', e.message));
      }
      if (req.method === 'GET' && (url.pathname === '/api/stream' || url.pathname === '/api/git')) {
        const ref = { dir: url.searchParams.get('dir') || '', id: url.searchParams.get('id') || '', agent: url.searchParams.get('agent') || '' };
        if (!core.safeDir(ref.dir) || !core.safeId(ref.id) || (ref.agent && !core.safeId(ref.agent))) return send(res, 400, 'text/plain', 'bad id');
        if (!fs.existsSync(fileOf(ref))) return send(res, 404, 'text/plain', 'no session');
        // git status of the folder named inside the transcript (never one from the request)
        if (url.pathname === '/api/git') return gitInfo(fileOf(ref)).then((g) => sendJson(res, g), (e) => send(res, 500, 'text/plain', e.message));
        return stream(req, res, ref);
      }
      send(res, 404, 'text/plain', 'not found');
    } catch (e) {
      send(res, 500, 'text/plain', e.message);
    }
  });

  return {
    server,
    listen(port, cb) {
      const done = () => {
        const p = server.address().port;
        allowedHosts = new Set([`127.0.0.1:${p}`, `localhost:${p}`]);
        refreshSessions().catch(() => {}); // warm the session cache in the background
        if (cb) cb(p);
      };
      if (opts.activated) server.listen({ fd: 3 }, done); // systemd socket activation
      else server.listen(port, '127.0.0.1', done);
      return server;
    },
  };
}

module.exports = { createServer };
