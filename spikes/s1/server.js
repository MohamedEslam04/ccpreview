#!/usr/bin/env node
'use strict';
// S1 browser test, local half: a tiny server on 127.0.0.1 standing in for the ccpreview helper app.
// It answers the requests the hosted test page makes (iframe, fetch, preflight, EventSource, image) and logs
// each one, so a result on the page can be matched to what actually reached this machine.
//
//   node spikes/s1/server.js [--port 4848] [--origin https://mohamedeslam04.github.io]
//
// Only the listed origins may frame /frame or read the CORS endpoints. Nothing here reads any file.
const http = require('node:http');

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(name); return i >= 0 && args[i + 1] ? args[i + 1] : dflt; };
const PORT = Number(opt('--port', 4848));
const ORIGINS = opt('--origin', 'https://mohamedeslam04.github.io,http://ccpreview.localhost:8765').split(',').map((s) => s.trim()).filter(Boolean);
const HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);

// 1x1 PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

function cors(req, res) {
  const o = req.headers.origin;
  if (!o || !ORIGINS.includes(o)) return false;
  res.setHeader('Access-Control-Allow-Origin', o);
  res.setHeader('Vary', 'Origin');
  return true;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const pna = req.headers['access-control-request-private-network'] || req.headers['access-control-request-local-network'];
  console.log(new Date().toISOString(), req.method, url.pathname, 'origin=' + (req.headers.origin || '-'), pna ? 'private-network-preflight' : '');
  // DNS-rebinding guard, like the real server
  if (!HOSTS.has(req.headers.host)) { res.writeHead(403); return res.end('forbidden host'); }

  if (req.method === 'OPTIONS') {
    if (!cors(req, res)) { res.writeHead(403); return res.end(); }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (pna) { res.setHeader('Access-Control-Allow-Private-Network', 'true'); res.setHeader('Access-Control-Allow-Local-Network', 'true'); }
    res.setHeader('Access-Control-Max-Age', '0');
    res.writeHead(204);
    return res.end();
  }

  switch (url.pathname) {
    case '/frame': {
      // what the helper's UI would be: only the listed origins may embed it
      res.setHeader('Content-Security-Policy', `frame-ancestors ${ORIGINS.join(' ')}`);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.writeHead(200);
      // tells the parent it loaded; the parent cannot read a cross-origin frame any other way
      return res.end(`<!DOCTYPE html><meta charset="utf-8"><body style="font:14px system-ui;margin:0;padding:12px;background:#e8f5e9">
<b>Helper frame loaded</b> from 127.0.0.1:${PORT}
<script>
  const allowed = ${JSON.stringify(ORIGINS)};
  for (const o of allowed) { try { parent.postMessage({ s1: 'frame-ok' }, o); } catch (e) {} }
  // inside the frame: can it fetch its own API (same origin, so no CORS needed)?
  fetch('/ping').then((r) => r.json()).then((j) => { for (const o of allowed) parent.postMessage({ s1: 'frame-fetch-ok', j }, o); })
    .catch((e) => { for (const o of allowed) parent.postMessage({ s1: 'frame-fetch-fail', e: String(e) }, o); });
</script>`);
    }
    case '/ping': {
      cors(req, res);
      res.setHeader('Content-Type', 'application/json');
      res.writeHead(200);
      return res.end(JSON.stringify({ ok: true, at: Date.now() }));
    }
    case '/echo': {
      if (req.method !== 'POST') { res.writeHead(405); return res.end(); }
      cors(req, res);
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, got: body.slice(0, 200) }));
      });
      return;
    }
    case '/sse': {
      cors(req, res);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
      let n = 0;
      const t = setInterval(() => {
        res.write(`data: ${JSON.stringify({ n: ++n })}\n\n`);
        if (n >= 3) { clearInterval(t); res.end(); }
      }, 300);
      req.on('close', () => clearInterval(t));
      return;
    }
    case '/img.png': {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
      return res.end(PNG);
    }
    default:
      res.writeHead(404);
      return res.end('not found');
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`S1 helper stand-in on http://127.0.0.1:${PORT}/  allowed origins: ${ORIGINS.join(', ')}`);
  console.log('Leave this running, then open the test page in each browser.');
});
