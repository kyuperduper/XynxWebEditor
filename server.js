'use strict';

const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const express = require('express');

const WEB_DIR = path.join(__dirname, 'web');
const LOCAL_SERVER_PY = path.join(__dirname, 'local', 'server.py');
const ENGINE_PORT = Number(process.env.XYNX_ENGINE_PORT) || 4789;
const ENGINE_HOST = '127.0.0.1';

let engineProc = null;

function ensurePythonEngine() {
  if (engineProc || process.env.XYNX_DISABLE_ENGINE === '1') return;
  try {
    engineProc = spawn(
      'python3',
      [LOCAL_SERVER_PY, '--host', ENGINE_HOST, '--port', String(ENGINE_PORT)],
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
}

function proxyToEngine(req, res) {
  ensurePythonEngine();
  const options = {
    hostname: ENGINE_HOST,
    port: ENGINE_PORT,
    path: req.originalUrl,
    method: req.method,
    headers: {
      ...req.headers,
      host: `${ENGINE_HOST}:${ENGINE_PORT}`,
    },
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
    '/auto-captions',
    '/api/auto-captions',
    '/remove-bg',
    '/api/remove-bg',
    '/mcp',
    '/api/mcp',
  ];
  for (const route of engineRoutes) {
    app.all(route, proxyToEngine);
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
  const host = '0.0.0.0';
  const app = createApp({ startEngine: true });
  const srv = app.listen(port, host, () => {
    console.log(`XynxWebEditor server listening on http://${host}:${port} (FFmpeg engine on ${ENGINE_HOST}:${ENGINE_PORT})`);
  });
  const shutdown = () => {
    stopPythonEngine();
    srv.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('exit', stopPythonEngine);
}

module.exports = { createApp, WEB_DIR, ensurePythonEngine, stopPythonEngine };
