/*
 * Where ccpreview gets sessions from.
 *
 *  - ServerSource: the page is served by `npx ccpreview` on 127.0.0.1; sessions come from its API.
 *  - FolderSource: the page is on the web (e.g. GitHub Pages); you pick ~/.claude/projects once and
 *    the browser reads it directly (File System Access API, Chrome / Edge). Nothing is uploaded.
 *
 * Both expose the same interface to app.js:
 *   source.mode                 'server' | 'folder'
 *   source.ready                true when sessions can be listed
 *   source.list({ all, more })  -> Promise<projects>
 *   source.open(ref, handlers)  -> { close() }   handlers: reset(), events(list), ready(), missing()  (missing: the session no longer exists)
 *   source.git(ref)             -> Promise<git status of the session's folder | { unsupported: true } | null on failure>
 *   source.usage()              -> Promise<plan usage recorded by the statusline tap | null>   (folder mode: needs dataState 'ready')
 *   source.task(ref, task, since) -> Promise<output file of a background command | { unsupported: true, need } | null on failure>
 *                                 folder mode: needs the temp folder connected (tmpState, pickTmp, reconnectTmp)
 *   source.images(ref, since)   -> Promise<{ sig, items } | { same: true } | null on failure>   every image of the session
 *                                 and its subagents, oldest first (see core.scanImages); `since` is the last `sig`
 */
(function () {
  'use strict';
  const core = window.CCPreviewCore;
  const MAX_IMG_BYTES = 400e6; // decoded images kept as blob URLs (folder mode)
  const MAX_REPLAY_EVENTS = 300e3; // converted events kept for reopening sessions (folder mode)
  const isLocalServer = location.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(location.hostname) && !!location.port;

  // ---------------------------------------------------------------- server
  class ServerSource {
    constructor() {
      this.mode = 'server';
      this.ready = true;
      this.info = null;
    }
    async init() {
      try { this.info = await (await fetch('/api/info')).json(); } catch (e) { this.info = null; }
      this.ready = !!this.info;
      return this.info ? 'ready' : 'offline';
    }
    async list({ all, more } = {}) {
      const qs = all ? '?all=1' : more && more.length ? '?more=' + encodeURIComponent(more.join(',')) : '';
      const r = await fetch('/api/sessions' + qs);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }
    // git status of the folder named in the transcript (the server never takes a folder from the page)
    async git(ref) {
      const qs = `dir=${encodeURIComponent(ref.dir)}&id=${encodeURIComponent(ref.id)}` + (ref.agent ? `&agent=${encodeURIComponent(ref.agent)}` : '');
      try {
        const r = await fetch('/api/git?' + qs);
        return r.ok ? await r.json() : null;
      } catch (e) { return null; }
    }
    async usage() {
      try { return await (await fetch('/api/usage')).json(); } catch (e) { return null; }
    }
    // What a background command (or monitor) has printed so far: the tail of its output file, found by the server
    // from the session id and task id. `since` is the `sig` of the last answer; { found, same: true } means unchanged.
    async task(ref, task, since) {
      const qs = `id=${encodeURIComponent(ref.id)}&task=${encodeURIComponent(task)}` + (since ? `&since=${encodeURIComponent(since)}` : '');
      try {
        const r = await fetch('/api/task?' + qs);
        return r.ok ? await r.json() : null;
      } catch (e) { return null; }
    }
    async images(ref, since) {
      const qs = `dir=${encodeURIComponent(ref.dir)}&id=${encodeURIComponent(ref.id)}` + (since ? `&since=${encodeURIComponent(since)}` : '');
      try {
        const r = await fetch('/api/images?' + qs);
        return r.ok ? await r.json() : null;
      } catch (e) { return null; }
    }
    // All live views share ONE EventSource (/api/mux): browsers allow ~6 connections per host, and a
    // stream per pane would starve the sidebar's fetches. The server tags every message with our sid.
    open(ref, h) {
      const sid = 's' + (this.nextSid = (this.nextSid || 0) + 1).toString(36);
      if (!this.subs) this.subs = new Map();
      this.subs.set(sid, { ref, h });
      this.muxOpen();
      if (this.cid) { h.reset(); this.muxSub(sid); } // else the pending hello resets and subscribes it
      return {
        close: () => {
          if (!this.subs.delete(sid)) return;
          if (this.cid && this.es) this.muxPost('unsub', { cid: this.cid, sid });
          if (!this.subs.size && this.es) { this.es.close(); this.es = null; this.cid = null; }
        },
      };
    }
    muxOpen() {
      if (this.es) return;
      const es = (this.es = new EventSource('/api/mux'));
      es.addEventListener('hello', (e) => {
        if (this.es !== es) return;
        this.cid = JSON.parse(e.data).cid;
        // first connect, or the browser reconnected (new cid): the server replays the whole file per sub
        for (const [sid, s] of [...this.subs]) { s.h.reset(); this.muxSub(sid); }
      });
      es.onmessage = (e) => {
        const m = JSON.parse(e.data);
        const s = this.subs.get(m.s);
        if (!s) return;
        if (m.t === 'events') s.h.events(m.d);
        else if (m.t === 'reset') s.h.reset();
        else if (m.t === 'ready') s.h.ready();
      };
      es.onerror = () => { if (this.es === es) this.cid = null; }; // subs wait for the next hello
    }
    muxSub(sid) {
      const s = this.subs.get(sid);
      if (!s) return;
      this.muxPost('sub', { cid: this.cid, sid, dir: s.ref.dir, id: s.ref.id, agent: s.ref.agent || '' }).then(async (r) => {
        // the server answers 404 "no session" when the transcript is gone ("no connection" is a stale cid: a hello retries it)
        if (r && r.status === 404 && (await r.text()) === 'no session' && this.subs.get(sid) === s && s.h.missing) s.h.missing();
      });
    }
    muxPost(kind, body) {
      return fetch('/api/mux/' + kind, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null);
    }
  }

  // ---------------------------------------------------------------- folder (File System Access API)
  // The picked folder's handle lives in its own database; the session-meta cache in another one, so adding
  // it never needs a version upgrade of the first (an upgrade waits for every other open tab to let go).
  const DBS = { handles: ['ccpreview', 'handles'], meta: ['ccpreview-meta', 'meta'], tmp: ['ccpreview-tmp', 'handles'], data: ['ccpreview-data', 'handles'] };
  function idb(which, mode, fn) {
    const [name, store] = DBS[which];
    return new Promise((resolve, reject) => {
      const open = indexedDB.open(name, 1);
      open.onupgradeneeded = () => open.result.createObjectStore(store);
      open.onerror = () => reject(open.error);
      open.onblocked = () => reject(new Error('blocked'));
      open.onsuccess = () => {
        const db = open.result;
        db.onversionchange = () => db.close();
        const tx = db.transaction(store, mode);
        const req = fn(tx.objectStore(store));
        tx.oncomplete = () => { db.close(); resolve(req && req.result); };
        tx.onerror = () => { db.close(); reject(tx.error); };
      };
    });
  }
  const saveHandle = (h) => idb('handles', 'readwrite', (s) => s.put(h, 'projects'));
  const loadHandle = () => idb('handles', 'readonly', (s) => s.get('projects')).catch(() => null);
  const forgetHandle = () => idb('handles', 'readwrite', (s) => s.delete('projects'));
  const saveMeta = (d) => idb('meta', 'readwrite', (s) => s.put(d, 'projects'));
  const loadMeta = () => idb('meta', 'readonly', (s) => s.get('projects')).catch(() => null);
  // the temp folder holding background-command output (see FolderSource.task), remembered like the projects folder
const saveTmp = (h) => idb('tmp', 'readwrite', (s) => s.put(h, 'tmp'));
const loadTmp = () => idb('tmp', 'readonly', (s) => s.get('tmp')).catch(() => null);
const forgetTmp = () => idb('tmp', 'readwrite', (s) => s.delete('tmp')).catch(() => {});
// ~/.ccpreview (usage numbers from the statusline tap, questions from the hook), remembered the same way
const saveData = (h) => idb('data', 'readwrite', (s) => s.put(h, 'data'));
const loadData = () => idb('data', 'readonly', (s) => s.get('data')).catch(() => null);
const forgetData = () => idb('data', 'readwrite', (s) => s.delete('data')).catch(() => {});
const forgetMeta = () => idb('meta', 'readwrite', (s) => s.delete('projects')).catch(() => {});

  async function* dirEntries(dirHandle) {
    for await (const [name, handle] of dirHandle.entries()) yield [name, handle];
  }
  async function hasJsonlChild(dirHandle) {
    for await (const [name, h] of dirEntries(dirHandle)) {
      if (h.kind === 'directory') {
        for await (const [n2, h2] of dirEntries(h)) if (h2.kind === 'file' && n2.endsWith('.jsonl')) return true;
      }
    }
    return false;
  }

  class FolderSource {
    constructor() {
      this.mode = 'folder';
      this.supported = typeof window.showDirectoryPicker === 'function';
      this.root = null;      // FileSystemDirectoryHandle of ~/.claude/projects
      this.pending = null;   // a remembered handle that needs a click to re-grant access
      this.ready = false;
      this.blocked = false;  // the browser refused to read a file in the folder (see noteBlocked)
      this.metaCache = new Map();
      this.imgs = new Map(); // image key -> { url, bytes }, least recently used first (see storeImage)
      this.imgBytes = 0;
      this.replays = new Map(); // transcript -> { off, evs, n }: events already converted, so reopening reads only what's new
      this.replayN = 0;
      this.imgScans = new Map(); // transcript -> { off, st }: the Gallery's scan, continued from where it stopped
      this.agentBorn = new Map();
      this.bgScans = new Map(); // subagent -> { sig, open }: what its transcript started and never saw end
      this.bgEnded = new Set();
      this.chain = Promise.resolve();
      this.adapter = this.makeAdapter();
    }
    // The titles / state found by earlier visits, so a reload only reads what was added since (a speed-up only:
    // anything unreadable or from another version is ignored and the sessions are scanned again).
    async restoreMeta() {
      try { this.savedSig = ''; core.unpackMeta(this.metaCache, await loadMeta()); this.savedSig = this.metaSig(); } catch (e) { /* start cold */ }
    }
    metaSig() {
      let n = 0;
      for (const m of this.metaCache.values()) n += m.offset;
      return `${this.metaCache.size}:${n}`;
    }
    get folderName() { return (this.root || this.pending || {}).name || ''; }

    // On load: reuse the folder picked last time if the browser still lets us read it.
    async init() {
      if (!this.supported) return 'unsupported';
      const h = await loadHandle();
      if (!h) return 'needs-folder';
      const perm = await h.queryPermission({ mode: 'read' });
      this.loadTmpHandle(); // not awaited: only the Background view needs it
      this.loadDataHandle(); // likewise: only usage and waiting questions
      if (perm === 'granted') { this.use(h); await this.restoreMeta(); return 'ready'; }
      this.pending = h;
      return 'needs-permission';
    }
    async loadDataHandle() {
      const h = await loadData();
      if (!h) return;
      try {
        if ((await h.queryPermission({ mode: 'read' })) === 'granted') this.dataRoot = h; else this.dataPending = h;
      } catch (e) { /* handle no longer valid */ }
    }
    async loadTmpHandle() {
      const h = await loadTmp();
      if (!h) return;
      try {
        if ((await h.queryPermission({ mode: 'read' })) === 'granted') this.tmpRoot = h; else this.tmpPending = h;
      } catch (e) { /* handle no longer valid */ }
    }
    use(h) {
      this.root = h;
      this.pending = null;
      this.ready = true;
      this.blocked = false;
      this.metaCache.clear();
    }
    // Chromium (Brave 1.101 among others) now treats ~/.claude as system files: a folder picked before keeps
    // its permission and can still be listed, but every file read throws SecurityError. Remembered so list()
    // can say so instead of showing an empty list.
    noteBlocked(e) { if (e && e.name === 'SecurityError') this.blocked = true; }
    // Needs a user gesture (button click).
    async reconnect() {
      if (!this.pending) return this.pick();
      const perm = await this.pending.requestPermission({ mode: 'read' });
      if (perm !== 'granted') throw new Error('permission-denied');
      this.use(this.pending);
      await this.restoreMeta();
    }
    async pick() {
      let h = await window.showDirectoryPicker({ id: 'ccpreview-projects', mode: 'read' });
      // picked ~/.claude (or anything holding a "projects" folder): step into it
      // picked ~/.claude (or anything holding "projects"), or the home folder holding .claude: step into it
      for (const sub of [['projects'], ['.claude', 'projects']]) {
        if (await hasJsonlChild(h)) break;
        try {
          let p = h;
          for (const name of sub) p = await p.getDirectoryHandle(name);
          if (await hasJsonlChild(p)) h = p;
        } catch (e) { /* not there */ }
      }
      if (!(await hasJsonlChild(h))) throw new Error('not-projects');
      await saveHandle(h);
      await forgetMeta(); // it described another folder
      this.use(h);
    }
    async disconnect() {
      await forgetHandle();
      await forgetMeta();
      await this.forgetTmpFolder();
      await this.forgetDataFolder();
      this.root = null;
      this.pending = null;
      this.ready = false;
    }

    makeAdapter() {
      const self = this;
      const fileHandle = async (ref) => {
        const dir = await self.root.getDirectoryHandle(ref.dir);
        if (!ref.agent) return dir.getFileHandle(ref.id + '.jsonl');
        const sub = await (await dir.getDirectoryHandle(ref.id)).getDirectoryHandle('subagents');
        return sub.getFileHandle(`agent-${ref.agent}.jsonl`);
      };
      return {
        async listProjects() {
          const out = [];
          for await (const [name, h] of dirEntries(self.root)) if (h.kind === 'directory' && core.safeDir(name)) out.push(name);
          return out;
        },
        async listSessionFiles(dir) {
          let dh;
          try { dh = await self.root.getDirectoryHandle(dir); } catch (e) { return []; }
          const handles = [];
          for await (const [name, h] of dirEntries(dh)) if (h.kind === 'file' && name.endsWith('.jsonl')) handles.push([name, h]);
          // getFile() is an async round trip per file: a few at once instead of one after the other
          const rows = await core.mapLimit(handles, core.META_CONCURRENCY * 2, async ([name, h]) => {
            try {
              const f = await h.getFile();
              return { id: name.slice(0, -6), size: f.size, mtime: f.lastModified };
            } catch (e) { self.noteBlocked(e); return null; /* vanished, or the browser refuses it */ }
          });
          return rows.filter(Boolean);
        },
        async listSubagents(dir, id) {
          const out = [];
          let sub;
          try { sub = await (await (await self.root.getDirectoryHandle(dir)).getDirectoryHandle(id)).getDirectoryHandle('subagents'); }
          catch (e) { return out; }
          const metas = new Map();
          const files = [];
          for await (const [name, h] of dirEntries(sub)) {
            const m = name.match(/^agent-([\w-]+)\.(jsonl|meta\.json)$/);
            if (!m || h.kind !== 'file') continue;
            if (m[2] === 'jsonl') files.push([m[1], h]); else metas.set(m[1], h);
          }
          await core.mapLimit(files, core.META_CONCURRENCY, async ([aid, h]) => {
            const f = await h.getFile();
            let info = {};
            if (metas.has(aid)) { try { info = JSON.parse(await (await metas.get(aid).getFile()).text()); } catch (e) { /* partial */ } }
            // browsers don't expose creation time: use the transcript's first timestamp
            let born = self.agentBorn.get(`${dir}/${id}/${aid}`);
            if (born == null) {
              try {
                const head = await f.slice(0, 8192).text();
                const t = (head.match(/"timestamp":"([^"]+)"/) || [])[1];
                born = t ? Date.parse(t) : f.lastModified;
              } catch (e) { born = f.lastModified; }
              self.agentBorn.set(`${dir}/${id}/${aid}`, born);
            }
            // a finished subagent may have left background commands running (see core.openBg)
            const bgRunning = info.finished ? await self.bgRunningOf(`${dir}/${id}/${aid}`, f) : 0;
            out.push({ id: aid, mtime: f.lastModified, born, info, bgRunning });
          });
          return out;
        },
        async readLines(ref, offset) {
          let f;
          try { f = await (await fileHandle(ref)).getFile(); } catch (e) {
            self.noteBlocked(e);
            return { lines: [], offset, reset: false, missing: !!e && e.name === 'NotFoundError' }; // the file (or its folder) is gone
          }
          let reset = false;
          if (f.size < offset) { offset = 0; reset = true; }
          if (f.size === offset) return { lines: [], offset, reset };
          const bytes = new Uint8Array(await f.slice(offset).arrayBuffer());
          const r = core.splitLines(bytes, new TextDecoder());
          return { lines: r.lines, offset: offset + r.used, reset };
        },
        // first and last bytes of a big transcript for a cheap first scan; null = read it whole (see core.updateMeta)
        async readEdges(ref, bytes) {
          try {
            const f = await (await fileHandle(ref)).getFile();
            if (f.size <= bytes * 2) return null;
            const head = new Uint8Array(await f.slice(0, bytes).arrayBuffer());
            const tail = new Uint8Array(await f.slice(f.size - bytes).arrayBuffer());
            return core.edgeLines(head, tail, f.size);
          } catch (e) { self.noteBlocked(e); return null; }
        },
        storeImage(src) {
          // decode once per image; the same screenshot shows up on every replay. The key samples the whole string
          // (two screenshots of one size share their start and end, so those alone would mix them up).
          const d = src.data, step = Math.max(1, Math.floor(d.length / 32));
          let key = d.length + ':';
          for (let i = 0; i < d.length; i += step) key += d.slice(i, i + 12);
          key += d.slice(-48);
          const hit = self.imgs.get(key);
          if (hit) { self.imgs.delete(key); self.imgs.set(key, hit); return hit.url; }
          const bin = atob(d);
          const buf = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
          const url = URL.createObjectURL(new Blob([buf], { type: src.media_type }));
          self.imgs.set(key, { url, bytes: buf.length });
          self.imgBytes += buf.length;
          // over the cap: free the oldest. Cached replays and scans may still point at them, so drop those too:
          // they are rebuilt from the files (and the images decoded again) the next time they are needed.
          if (self.imgBytes > MAX_IMG_BYTES) {
            for (const [k, v] of self.imgs) {
              if (self.imgBytes <= MAX_IMG_BYTES * 0.8) break;
              self.imgs.delete(k);
              URL.revokeObjectURL(v.url);
              self.imgBytes -= v.bytes;
            }
            self.replays.clear();
            self.replayN = 0;
            self.imgScans.clear();
          }
          return url;
        },
      };
    }

    // a web page cannot run git: that needs `npx ccpreview`
    async git() { return { unsupported: true }; }

    // Background-command output lives in the temp folder (<tmp>/claude-<uid>/<project>/<session>/tasks), outside
    // the projects folder. The page can read it once the user connects that folder, read-only, like the projects one.
    get tmpState() { return this.tmpRoot ? 'ready' : this.tmpPending ? 'needs-permission' : 'needs-folder'; }
    async pickTmp() {
      const h = await window.showDirectoryPicker({ id: 'ccpreview-tmp', mode: 'read' });
      await saveTmp(h);
      this.tmpRoot = h;
      this.tmpPending = null;
      this.tasksDirs = new Map();
    }
    async reconnectTmp() {
      if (!this.tmpPending) return this.pickTmp();
      if ((await this.tmpPending.requestPermission({ mode: 'read' })) !== 'granted') throw new Error('permission-denied');
      this.tmpRoot = this.tmpPending;
      this.tmpPending = null;
    }
    // ~/.ccpreview: what the optional statusline tap (usage) and hook (waiting questions) record. Read-only.
    get dataState() { return this.dataRoot ? 'ready' : this.dataPending ? 'needs-permission' : 'needs-folder'; }
    async pickData() {
      let h = await window.showDirectoryPicker({ id: 'ccpreview-data', mode: 'read' });
      if (h.name !== '.ccpreview') { try { h = await h.getDirectoryHandle('.ccpreview'); } catch (e) { /* picked it directly, or it is not there yet */ } }
      await saveData(h);
      this.dataRoot = h;
      this.dataPending = null;
    }
    async reconnectData() {
      if (!this.dataPending) return this.pickData();
      if ((await this.dataPending.requestPermission({ mode: 'read' })) !== 'granted') throw new Error('permission-denied');
      this.dataRoot = this.dataPending;
      this.dataPending = null;
    }
    async readJson(dir, name) {
      const f = await (await dir.getFileHandle(name)).getFile();
      return JSON.parse(await f.text());
    }
    async usage() {
      if (!this.dataRoot) return null;
      try { return core.parseUsage(await this.readJson(this.dataRoot, 'usage.json')); } catch (e) { return null; }
    }
    async pendingDir() {
      if (!this.dataRoot) return null;
      try { return await this.dataRoot.getDirectoryHandle('pending'); } catch (e) { return null; }
    }
    async pendingOf(id) {
      const dir = await this.pendingDir();
      if (!dir || !core.safeId(id)) return null;
      try { return core.parsePending(await this.readJson(dir, id + '.json'), Date.now()); } catch (e) { return null; }
    }
    async askingIds() {
      const ids = new Set();
      const dir = await this.pendingDir();
      if (!dir) return ids;
      for await (const [name, h] of dirEntries(dir)) {
        const m = h.kind === 'file' && name.match(/^([\w-]+)\.json$/);
        if (m && (await this.pendingOf(m[1]))) ids.add(m[1]);
      }
      return ids;
    }
    async forgetDataFolder() { await forgetData(); this.dataRoot = this.dataPending = null; }
    async forgetTmpFolder() { await forgetTmp(); this.tmpRoot = this.tmpPending = null; this.tasksDirs = new Map(); }
    // How many background commands a finished subagent left still running; same rules as the server. Without the
    // temp folder connected the output files can't be read, so only notifications, stops and timeouts end one.
    async bgRunningOf(key, f) {
      const sig = `${f.size}:${f.lastModified}`;
      let c = this.bgScans.get(key);
      if (!c || c.sig !== sig) {
        let text = '';
        try { text = await f.text(); } catch (e) { /* vanished */ }
        c = { sig, open: core.openBg(text) };
        this.bgScans.set(key, c);
      }
      return core.bgRunning(c.open, Date.now(), async (o) => {
        if (!o.sid || !this.tmpRoot) return null;
        const k = `${o.sid}/${o.task}`;
        if (this.bgEnded.has(k)) return true;
        try {
          const dirs = this.tasksDirs || (this.tasksDirs = new Map());
          let dir = dirs.get(o.sid);
          if (!dir) { dir = await core.locateTasks(this.tmpRoot, o.sid); if (dir) dirs.set(o.sid, dir); }
          if (!dir) return null;
          const out = await (await dir.getFileHandle(o.task + '.output')).getFile();
          const ended = core.exitedText(await out.slice(Math.max(0, out.size - 256)).text());
          if (ended) this.bgEnded.add(k);
          return ended;
        } catch (e) { return e && e.name === 'NotFoundError' ? true : null; }
      });
    }
    // same answer as the server's /api/task; { unsupported, need } until the temp folder is connected
    async task(ref, task, since) {
      if (!this.tmpRoot) return { unsupported: true, need: this.tmpState };
      try {
        const dirs = this.tasksDirs || (this.tasksDirs = new Map());
        let dir = dirs.get(ref.id);
        if (!dir) { dir = await core.locateTasks(this.tmpRoot, ref.id); if (dir) dirs.set(ref.id, dir); }
        if (!dir) return { found: false };
        const f = await (await dir.getFileHandle(task + '.output')).getFile();
        const sig = `${f.size}:${f.lastModified}`;
        if (since === sig) return { found: true, same: true };
        const len = Math.min(f.size, 64 * 1024);
        const buf = new Uint8Array(await f.slice(f.size - len).arrayBuffer());
        let start = 0;
        if (f.size > len) while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++; // began inside a character
        const text = new TextDecoder().decode(buf.subarray(start));
        return { found: true, file: `${this.tmpRoot.name}/…/${ref.id}/tasks/${task}.output`, size: f.size, mtime: f.lastModified, sig, cut: f.size - (buf.length - start), text };
      } catch (e) {
        this.tasksDirs && this.tasksDirs.delete(ref.id);
        return e && e.name === 'NotFoundError' ? { found: false } : null; // other errors: try again next time
      }
    }

    // list scans never overlap (the meta cache is not re-entrant). `onProgress(projects)`: the list so far.
    list({ all, more, onProgress } = {}) {
      if (!this.ready) return Promise.reject(new Error('not-connected'));
      const job = this.chain.then(async () => {
        this.blocked = false;
        const list = await core.listSessions(this.adapter, this.metaCache, all ? new Set(['*']) : new Set(more || []), onProgress);
        if (this.blocked && !list.length) throw new Error('blocked');
        const sig = this.metaSig();
        if (sig !== this.savedSig) { this.savedSig = sig; saveMeta(core.packMeta(this.metaCache)).catch(() => {}); }
        const asking = await this.askingIds();
        return asking.size ? list.map((pr) => ({ ...pr, sessions: pr.sessions.map((x) => (asking.has(x.id) ? { ...x, state: 'asking' } : x)) })) : list;
      });
      this.chain = job.catch(() => {});
      return job;
    }

    // Live view: re-read the file every second and pass on what was appended. What was converted before is kept
    // (bounded, least recently used dropped first), so reopening a session or a second pane on it replays from
    // memory and reads only the bytes added since.
    open(ref, h) {
      const rkey = `${ref.dir}/${ref.id}/${ref.agent || ''}`;
      let offset = 0, closed = false, busy = false, first = true, pendingSig = '';
      const cached = this.replays.get(rkey);
      const pump = async () => {
        if (closed || busy || !this.ready) return;
        busy = true;
        try {
          if (first && cached && this.replays.get(rkey) === cached) {
            this.replays.delete(rkey); this.replays.set(rkey, cached); // most recently used
            const at = cached.off, n = cached.evs.length; // another view may append while this one replays
            for (let i = 0; i < n && !closed; i += 2000) {
              h.events(cached.evs.slice(i, Math.min(n, i + 2000)));
              await new Promise((res) => setTimeout(res, 0));
            }
            offset = at;
          }
          const start = offset;
          const r = await this.adapter.readLines(ref, offset);
          if (closed) return;
          if (r.missing && first) { // nothing to show: say so once and stop polling
            closed = true;
            clearInterval(iv);
            if (h.missing) h.missing();
            return;
          }
          if (r.reset) { h.reset(); pendingSig = ''; this.dropReplay(rkey); }
          offset = r.offset;
          if (!ref.agent && this.dataRoot) {
            // the question the hook reports as waiting: sent when it appears, changes or goes away
            const p = await this.pendingOf(ref.id);
            const sig = p ? `${p.id}:${p.at}` : '';
            if (sig !== pendingSig && !closed) { pendingSig = sig; h.events([{ k: 'pending', p }]); }
          }
          const fresh = [];
          for (let i = 0; i < r.lines.length && !closed; i += 400) {
            const ev = r.lines.slice(i, i + 400).flatMap((l) => core.convert(l, !!ref.agent, this.adapter.storeImage));
            if (ev.length) { h.events(ev); fresh.push(ev); }
            await new Promise((res) => setTimeout(res, 0));
          }
          if (!closed) this.keepReplay(rkey, r.reset ? 0 : start, r.offset, [].concat(...fresh));
          if (first && !closed) { first = false; h.ready(); }
        } finally {
          busy = false;
        }
      };
      h.reset();
      pump();
      const iv = setInterval(pump, 1000);
      return { close() { closed = true; clearInterval(iv); } };
    }
    // add events converted from bytes [from, to) to the cache, only if they continue it exactly
    keepReplay(rkey, from, to, evs) {
      let c = this.replays.get(rkey);
      if (!c) { if (from !== 0) return; c = { off: 0, evs: [] }; this.replays.set(rkey, c); }
      if (c.off !== from) return; // another view got there first
      c.off = to;
      if (!evs.length) return;
      for (const e of evs) c.evs.push(e);
      this.replayN += evs.length;
      if (c.evs.length > MAX_REPLAY_EVENTS / 4) this.dropReplay(rkey); // too big to be worth keeping
      for (const k of this.replays.keys()) {
        if (this.replayN <= MAX_REPLAY_EVENTS) break;
        this.dropReplay(k);
      }
    }
    dropReplay(rkey) {
      const c = this.replays.get(rkey);
      if (!c) return;
      this.replayN -= c.evs.length;
      this.replays.delete(rkey);
    }

    // Every image of a session and its subagents (the Gallery). Each transcript's scan continues from where it
    // stopped; `sig` is every file's size, so an unchanged session costs only a directory listing.
    async images(ref, since) {
      if (!this.ready) return null;
      try {
        const refs = [{ dir: ref.dir, id: ref.id, agent: '' }];
        const sizes = [];
        try {
          sizes.push((await (await (await this.root.getDirectoryHandle(ref.dir)).getFileHandle(ref.id + '.jsonl')).getFile()).size);
        } catch (e) { return null; }
        try {
          const sub = await (await (await this.root.getDirectoryHandle(ref.dir)).getDirectoryHandle(ref.id)).getDirectoryHandle('subagents');
          const files = [];
          for await (const [name, fh] of dirEntries(sub)) {
            const m = name.match(/^agent-([\w-]+)\.jsonl$/);
            if (m && fh.kind === 'file') files.push([m[1], fh]);
          }
          files.sort((a, b) => (a[0] < b[0] ? -1 : 1));
          await core.mapLimit(files, core.META_CONCURRENCY, async ([aid, fh]) => { files.find((x) => x[0] === aid)[2] = (await fh.getFile()).size; });
          for (const [aid, , size] of files) { refs.push({ dir: ref.dir, id: ref.id, agent: aid }); sizes.push(size); }
        } catch (e) { /* no subagents */ }
        const sig = refs.map((r, i) => `${r.agent}:${sizes[i]}`).join(',');
        if (since && since === sig) return { same: true };
        const lists = [];
        for (const r of refs) {
          const k = `${r.dir}/${r.id}/${r.agent}`;
          let c = this.imgScans.get(k);
          if (!c) { c = { off: 0, st: core.imageState() }; this.imgScans.set(k, c); }
          const got = await this.adapter.readLines(r, c.off);
          if (got.reset) c.st = core.imageState();
          c.off = got.offset;
          core.scanImages(c.st, got.lines, r.agent, this.adapter.storeImage);
          lists.push(c.st.items);
        }
        return { sig, items: core.mergeImages(lists) };
      } catch (e) { return null; }
    }
  }

  window.CCPreviewSource = {
    isLocalServer,
    create: () => (isLocalServer ? new ServerSource() : new FolderSource()),
  };
})();
