'use strict';

const http = require('node:http');

const { XYNX_EDITOR_ORIGIN: editorOrigin, XYNX_TAILSCALE_LOGIN: tailscaleLogin } = process.env;
if (!editorOrigin || new URL(editorOrigin).origin !== editorOrigin || !tailscaleLogin) {
  throw new Error('Set XYNX_EDITOR_ORIGIN and XYNX_TAILSCALE_LOGIN.');
}

const routes = new Map([
  ['/v1/models', 'GET'],
  ['/v1/chat/completions', 'POST'],
]);

http.createServer((req, res) => {
  const { origin } = req.headers;
  if (req.headers['tailscale-user-login'] !== tailscaleLogin || (origin && origin !== editorOrigin)) {
    return res.writeHead(403).end();
  }
  res.setHeader('Vary', 'Origin');
  if (origin === editorOrigin) {
    res.setHeader('Access-Control-Allow-Origin', editorOrigin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
  }

  const method = routes.get(req.url);
  if (!method) return res.writeHead(404).end();
  if (req.method === 'OPTIONS') return res.writeHead(204).end();
  if (req.method !== method) return res.writeHead(405).end();

  const upstream = http.request({
    hostname: '127.0.0.1',
    port: 10100,
    path: req.url,
    method,
    headers: { 'Content-Type': 'application/json' },
  }, response => {
    for (const name of ['content-type', 'retry-after']) {
      if (response.headers[name]) res.setHeader(name, response.headers[name]);
    }
    res.writeHead(response.statusCode);
    response.on('error', () => res.destroy());
    response.pipe(res);
  });
  upstream.on('error', () => {
    if (!res.headersSent) res.writeHead(502);
    res.end();
  });
  res.on('close', () => upstream.destroy());
  req.pipe(upstream);
}).listen(19443, '127.0.0.1');
