'use strict';

const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const crypto = require('crypto');
const express = require('express');
const { resolvePython } = require('./python-cmd');

const WEB_DIR = path.join(__dirname, 'web');
const LOCAL_SERVER_PY = path.join(__dirname, 'local', 'server.py');
const DEFAULT_ENGINE_PORT = 4789;
const ENGINE_HOST = '127.0.0.1';

/* 엔진 포트는 호출 시점에 읽는다 — 테스트가 다른 프로세스(스텁 엔진)를 가리키게 할 수 있다. */
function enginePort() {
  const raw = Number(process.env.XYNX_ENGINE_PORT);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_ENGINE_PORT;
}

let engineProc = null;
let pythonPromise = null;      /* 실행 가능한 Python 커맨드 탐색(PYTHON → OS 별 후보) 결과 */
let engineGen = 0;             /* stopPythonEngine 이 탐색 중인 기동을 취소할 수 있게 */

/* 이 기기에서 실제로 실행되는 Python 커맨드 — 한 번만 찾고 재사용한다.
   Windows 는 `python`·`py -3` 만 있고 `python3` 가 없는 경우가 흔해서 고정 문자열을 쓰지 않는다. */
function pythonCommand() {
  if (!pythonPromise) {
    pythonPromise = resolvePython().then((info) => {
      if (info) {
        const line = [info.command].concat(info.args).join(' ');
        console.log(`[xynx] 동봉 엔진 Python: ${line}${info.source === 'PYTHON' ? ' (PYTHON 환경변수)' : ''}`);
      }
      return info;
    }).catch(() => null);
  }
  return pythonPromise;
}

function ensurePythonEngine() {
  if (engineProc || process.env.XYNX_DISABLE_ENGINE === '1') return;
  /* 탐색은 비동기(프로세스를 실제로 띄워 확인) — 첫 요청은 프록시가 502 로 먼저 돌아갈 수 있고,
     그 사이 엔진이 뜨면 다음 요청부터 정상 응답한다 (웹 UI 는 /health 를 재시도한다). */
  const gen = engineGen;
  pythonCommand().then((info) => {
    if (!info || !info.command) return;
    if (gen !== engineGen) return;                 /* 그 사이 stopPythonEngine 이 불렸다 */
    if (engineProc || process.env.XYNX_DISABLE_ENGINE === '1') return;
    try {
      engineProc = spawn(
        info.command,
        [...(info.args || []), LOCAL_SERVER_PY, '--host', ENGINE_HOST, '--port', String(enginePort())],
        {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env },
        }
      );
      engineProc.on('exit', () => {
        engineProc = null;
      });
      engineProc.on('error', () => {
        engineProc = null;
      });
    } catch (_err) {
      engineProc = null;
    }
  }).catch(() => { /* Python 없음 — 엔진 없이 편집기만 뜬다 */ });
}

function isLoopback(addr) {
  const raw = String(addr || '').split('%')[0];
  if (!raw) return false;
  if (raw === '::1' || raw === '127.0.0.1') return true;
  if (raw.startsWith('::ffff:')) return raw.slice(7) === '127.0.0.1' || raw.slice(7).startsWith('127.');
  return raw.startsWith('127.');
}

/* /mcp 는 편집 권한(프로젝트 읽기·쓰기·렌더)을 그대로 넘긴다.
   · XYNX_MCP_TOKEN 이 있으면 Authorization: Bearer <토큰> 필수
   · 없으면 루프백 요청만 허용 — 0.0.0.0 등으로 열어도 원격에서 MCP 가 열리지 않는다 */
/* 토큰 비교 — 길이·내용에 따라 걸리는 시간이 달라지지 않게 고정 길이 해시를 timingSafeEqual 로 비교 */
function tokenEquals(given, expected) {
  const a = crypto.createHash('sha256').update(String(given || ''), 'utf8').digest();
  const b = crypto.createHash('sha256').update(String(expected || ''), 'utf8').digest();
  return crypto.timingSafeEqual(a, b) && String(expected || '').length > 0;
}

function mcpGuard(req, res, next) {
  /* CORS 프리플라이트에는 자격 증명이 실리지 않는다 → 그대로 통과시킨다 */
  if (req.method === 'OPTIONS') return next();
  const token = String(process.env.XYNX_MCP_TOKEN || '').trim();
  if (token) {
    const auth = String(req.headers.authorization || '');
    const given = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
    if (!given || !tokenEquals(given, token)) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="xynx-mcp"');
      return res.status(401).json({
        ok: false,
        error: 'MCP 인증이 필요합니다 — Authorization: Bearer <XYNX_MCP_TOKEN>',
      });
    }
    return next();
  }
  const remote = (req.socket && req.socket.remoteAddress) || '';
  if (!isLoopback(remote)) {
    return res.status(403).json({
      ok: false,
      error: '원격 MCP 접근은 XYNX_MCP_TOKEN 을 설정해야 합니다 (미설정 시 루프백만 허용).',
    });
  }
  /* 루프백이라도 브라우저의 다른 사이트(교차 오리진·DNS 리바인딩)가 부르는 것은 막는다 */
  const headers = req.headers || {};
  if (!originAllowedForRequest(headers.origin, splitHost(headers.host))) {
    return res.status(403).json({
      ok: false,
      error: '허용되지 않은 Origin 입니다 — 다른 사이트에서는 MCP 를 부를 수 없습니다 (XYNX_ALLOWED_ORIGINS 로 허용).',
    });
  }
  return next();
}

/* /render · /extract-audio · /auto-captions · /remove-bg 는 서버 파일을 읽고 FFmpeg·AI 를
   돌리는 권한이다. 그런데 편집기를 0.0.0.0 등으로 열어 두면 같은 LAN·인터넷의 아무나
   이 경로를 그대로 쓸 수 있었다(교차 사이트 페이지의 127.0.0.1 호출 포함).
   · 열린 편집기(같은 오리진 브라우저)는 그대로 동작한다 — 요청 Host 가 소켓 주소와 같고
     Origin 이 그 오리진이면 통과.
   · 다른 오리진(교차 사이트·DNS 리바인딩)과 위조된 Host 는 403.
   · XYNX_RENDER_TOKEN 을 설정하면 Authorization: Bearer <토큰> 으로 어디서든 통과한다
     (원격 자동화·CI 용). 토큰이 있어도 브라우저 동봉 편집기는 종전처럼 쓸 수 있다. */
function splitHost(hostHeader) {
  const raw = String(hostHeader || '').trim().toLowerCase();
  if (!raw) return { name: '', port: '' };
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    if (end < 0) return { name: raw, port: '' };
    const port = raw.slice(end + 1);
    return { name: raw.slice(0, end + 1), port: port.startsWith(':') ? port.slice(1) : '' };
  }
  const i = raw.indexOf(':');
  if (i < 0) return { name: raw, port: '' };
  return { name: raw.slice(0, i), port: raw.slice(i + 1) };
}

function normalizeIp(raw) {
  let v = String(raw || '').trim().toLowerCase();
  v = v.split('%')[0];
  if (v.startsWith('::ffff:')) v = v.slice(7);
  return v;
}

function envList(name) {
  /* 쉼표·공백 구분 — Origin 의 ':'(스킴)·IPv6 주소를 쪼개지 않는다 */
  return String(process.env[name] || '')
    .split(/[,\s]+/)
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

/* Host 가 이 서버에 실제로 도착한 주소(소켓) 또는 루프백·허용 목록인지 */
function hostAllowedForSocket(host, socket) {
  const name = normalizeIp(String(host.name || '').replace(/^\[|\]$/g, ''));
  if (!name) return false;
  const allowed = envList('XYNX_ALLOWED_HOSTS');
  const rawHost = (String(host.name || '') + (host.port ? ':' + host.port : '')).toLowerCase();
  if (allowed.includes(rawHost) || allowed.includes(String(host.name || '').toLowerCase())
      || allowed.includes(name)) return true;
  const local = normalizeIp(socket && socket.localAddress);
  const socketPort = Number(socket && socket.localPort) || 0;
  const hostPort = Number(host.port) || 0;
  if (hostPort && socketPort && hostPort !== socketPort) return false; /* 다른 포트로 위장 */
  if (!local) return false;
  if (name === local) return true;
  if ((name === 'localhost') && isLoopback(local)) return true;
  return false;
}

/* Origin 이 있으면 요청 자기 오리진이거나 허용 목록이어야 한다 (교차 사이트 차단) */
function originAllowedForRequest(origin, host) {
  const raw = String(origin || '').trim().toLowerCase();
  if (!raw) return true;                     /* 비브라우저 클라이언트 (curl·MCP) */
  if (raw === 'null') return false;          /* file:// · 샌드박스 iframe */
  let parsed = null;
  try { parsed = new URL(raw); } catch (_err) { return false; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const allowed = envList('XYNX_ALLOWED_ORIGINS');
  const originHost = parsed.host.toLowerCase();
  const originName = String(parsed.hostname || '').toLowerCase();
  if (allowed.includes(raw) || allowed.includes(originHost) || allowed.includes(originName)) return true;
  const want = (host.name || '') + (host.port ? ':' + host.port : '');
  return originHost === want.toLowerCase();
}

function renderGuard(req, res, next) {
  if (req.method === 'OPTIONS') return next();
  const host = splitHost(req.headers && req.headers.host);
  const socket = req.socket || {};
  const token = String(process.env.XYNX_RENDER_TOKEN || '').trim();
  if (token) {
    const auth = String((req.headers && req.headers.authorization) || '');
    const given = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
    if (given) {
      if (tokenEquals(given, token)) return next();
      res.setHeader('WWW-Authenticate', 'Bearer realm="xynx-render"');
      return res.status(401).json({
        ok: false,
        error: '렌더 인증이 필요합니다 — Authorization: Bearer <XYNX_RENDER_TOKEN>',
      });
    }
  }
  if (!hostAllowedForSocket(host, socket)) {
    return res.status(403).json({
      ok: false,
      error: '허용되지 않은 Host 입니다 — 이 서버 주소로 직접 접속하거나 XYNX_ALLOWED_HOSTS 를 설정하세요.',
    });
  }
  if (!originAllowedForRequest(req.headers && req.headers.origin, host)) {
    return res.status(403).json({
      ok: false,
      error: '허용되지 않은 Origin 입니다 — 이 편집기와 같은 오리진에서만 렌더 API 를 호출할 수 있습니다.',
    });
  }
  return next();
}

/* 엔진에 넘길 요청 헤더.
   엔진(local/server.py)은 루프백·배포 편집기·허용 목록 밖의 Origin 을 403 으로 막는다.
   이 서버를 LAN 주소(XYNX_BIND_HOST=0.0.0.0)로 연 편집기처럼 이 서버와 같은 오리진에서 온
   요청은 여기서 Host·Origin 을 확인한 뒤 Origin 을 떼고 넘긴다. 다른 사이트의 Origin 은
   그대로 넘겨 엔진이 거부하게 한다. */
function engineProxyHeaders(req) {
  const headers = { ...req.headers, host: `${ENGINE_HOST}:${enginePort()}` };
  if (headers.origin) {
    const host = splitHost(req.headers && req.headers.host);
    if (hostAllowedForSocket(host, req.socket || {}) && originAllowedForRequest(headers.origin, host)) {
      delete headers.origin;
    }
  }
  return headers;
}

function proxyToEngine(req, res) {
  ensurePythonEngine();
  const options = {
    hostname: ENGINE_HOST,
    port: enginePort(),
    path: req.originalUrl,
    method: req.method,
    headers: engineProxyHeaders(req),
  };

  const proxyReq = http.request(options, (proxyRes) => {
    res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
    proxyRes.pipe(res);
  });

  proxyReq.on('error', (err) => {
    if (!res.headersSent) {
      res.status(502).json({
        ok: false,
        error: `FFmpeg 엔진 프록시 오류: ${err.message}`,
      });
    }
  });

  req.pipe(proxyReq);
}

function createApp({ startEngine = true } = {}) {
  if (startEngine) ensurePythonEngine();

  const app = express();

  const staticOptions = {
    etag: true,
    setHeaders(res, filePath) {
      if (filePath.endsWith('.webmanifest')) {
        res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
      }
      if (filePath.endsWith('sw.js')) {
        res.setHeader('Cache-Control', 'no-cache');
      }
    },
  };

  /* FFmpeg 로컬 엔진 API 프록시 (같은 오리진 및 /api/* 모두 지원) */
  const engineRoutes = [
    '/health',
    '/api/health',
    '/upload/check',
    '/upload/chunk',
    '/upload/stats',
    '/render',
    '/api/render',
    '/extract-audio',
    '/api/extract-audio',
    '/auto-cut',
    '/detect-silence',
    '/preview/heic',
    '/auto-captions',
    '/api/auto-captions',
    '/remove-bg',
    '/api/remove-bg',
  ];
  /* 상태·업로드 경로는 읽기/캐시 전용이라 종전처럼 그대로 프록시한다 */
  const openRoutes = ['/health', '/api/health', '/upload/check', '/upload/chunk', '/upload/stats'];
  const guardedRoutes = engineRoutes.filter((route) => !openRoutes.includes(route));
  for (const route of openRoutes) {
    if (!engineRoutes.includes(route)) continue;
    app.all(route, proxyToEngine);
  }
  for (const route of guardedRoutes) {
    app.all(route, renderGuard, proxyToEngine);
  }
  for (const route of ['/mcp', '/api/mcp']) {
    app.all(route, mcpGuard, proxyToEngine);
  }
  for (const route of ['/ai/chat', '/api/ai/chat']) {
    app.all(route, renderGuard, mcpGuard, proxyToEngine);
  }
  /* Suno MCP — 로그인(OAuth PKCE)·곡 생성·오디오 캐시는 엔진이 처리하고, 여기서는
     같은 오리진 경로(/suno/*)만 그대로 넘긴다. 곡 생성은 Suno 크레딧을 쓰므로
     렌더 가드(같은 오리진·허용 Host)를 적용하고, MCP 토큰 가드는 걸지 않는다
     (원격 편집기에서도 자기 계정으로 Suno 를 쓸 수 있어야 한다). */
  /* Express 5 는 path-to-regexp v8 을 써서 '/suno/*' 같은 정규식 표기가 아니라 오류다
     (Missing parameter name …). app.use 는 '/suno' 와 그 하위 경로를 모두 받고,
     프록시는 req.originalUrl 을 그대로 쓰므로 마운트 경로가 잘리지 않는다. */
  app.use('/suno', renderGuard, proxyToEngine);

  /* 같은 오리진 동봉 엔진 표시 — 정적 호스팅은 web/js/engine-config.js(false)를 그대로 쓴다.
     서버가 편집기를 직접 서빙할 때는 같은 경로를 true 로 내려 /health 자동 탐색을 켠다. */
  const engineConfigJs = '/* XynxWebEditor 동봉 엔진 — 같은 오리진 /health 확인 허용 */\n' +
    'window.XYNX_EMBEDDED_ENGINE = true;\n';
  for (const configPath of ['/js/engine-config.js', '/app/js/engine-config.js', '/web/js/engine-config.js']) {
    app.get(configPath, (_req, res) => {
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.send(engineConfigJs);
    });
  }

  app.use('/app', express.static(WEB_DIR, staticOptions));
  app.use('/web', express.static(WEB_DIR, staticOptions));
  app.use('/', express.static(WEB_DIR, staticOptions));

  app.get('/app', (_req, res) => {
    res.redirect(302, '/app/');
  });

  app.get('/web', (_req, res) => {
    res.redirect(302, '/web/');
  });

  app.get('/healthz', (_req, res) => {
    res.json({ status: 'ok' });
  });

  return app;
}

function stopPythonEngine() {
  engineGen += 1;               /* 아직 시작하지 않은 기동도 취소 */
  if (engineProc) {
    try {
      engineProc.kill('SIGTERM');
    } catch (_err) {
      /* ignore */
    }
    engineProc = null;
  }
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  /* 기본은 로컬만 — 외부에 열려면 XYNX_BIND_HOST(또는 HOST)를 직접 지정한다.
     그때도 /mcp 는 XYNX_MCP_TOKEN 없이는 원격에서 열리지 않는다. */
  const host = process.env.XYNX_BIND_HOST || process.env.HOST || '127.0.0.1';
  const app = createApp({ startEngine: true });
  const srv = app.listen(port, host, () => {
    console.log(`XynxWebEditor server listening on http://${host}:${port} (FFmpeg engine on ${ENGINE_HOST}:${enginePort()})`);
  });
  const shutdown = () => {
    stopPythonEngine();
    srv.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('exit', stopPythonEngine);
}

module.exports = {
  createApp, WEB_DIR, DEFAULT_ENGINE_PORT, ENGINE_HOST, enginePort, ensurePythonEngine, stopPythonEngine,
  pythonCommand,
  mcpGuard, isLoopback, renderGuard, tokenEquals, splitHost, hostAllowedForSocket, originAllowedForRequest, engineProxyHeaders,
};
