'use strict';

/* 동봉 Node 서버 기동 · 정적 자산 · 엔진 프록시 회귀 테스트

   기존에는 createApp() 이 Express 5.3.0 에서 '/suno/*' 경로 등록 중 예외를 내
   서버를 만드는 테스트 2개가 요청을 처리하기 전에 죽었다(ERR_TEST_FAILURE:
   Missing parameter name …). 이제 기본 기동과 /suno 하위 경로 프록시를 함께 검사한다.

   · 정적 자산은 실제 web/ 파일을 서빙해 확인한다.
   · /suno 프록시는 스텁 엔진(127.0.0.1)을 띄워 경로·메서드·본문이 그대로 전달되는지 본다.
   · 동봉 Python 엔진 /health 는 실행 가능한 Python(python-cmd.js 탐색 — PYTHON → OS 별 후보)이
     있을 때만 실제로 띄워 확인하고, 없을 때만 skip 한다. */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { createApp, stopPythonEngine, enginePort } = require('./server');
const { resolvePython } = require('./python-cmd');

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

/* 요청을 그대로 되돌려 주는 스텁 엔진 — 프록시가 경로·메서드·본문을 보존하는지 확인용 */
async function startStubEngine() {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    const body = await readBody(req);
    seen.push({ method: req.method, url: req.url, host: req.headers.host, body });
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (req.url === '/health') {
      res.end(JSON.stringify({ status: 'ok', ffmpeg: true, stub: true }));
      return;
    }
    res.end(JSON.stringify({ status: 'ok', stub: true, method: req.method, url: req.url, body }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, seen, port: server.address().port };
}

test('createApp — 기본 서버가 뜨고 편집기 정적 자산을 서빙한다', async () => {
  process.env.XYNX_DISABLE_ENGINE = '1';
  const app = createApp({ startEngine: false });
  const server = await listen(app);

  try {
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    const rootRes = await fetch(`${base}/`);
    assert.equal(rootRes.status, 200);
    const rootHtml = await rootRes.text();
    assert.match(rootHtml, /XynxWebEditor/);
    assert.match(rootHtml, /id="preview"/);

    for (const path of ['/web/', '/app/', '/css/style.css', '/js/main.js']) {
      const res = await fetch(`${base}${path}`);
      assert.equal(res.status, 200, `${path} 는 200 이어야 한다`);
    }

    const manifestRes = await fetch(`${base}/manifest.webmanifest`);
    assert.equal(manifestRes.status, 200);
    assert.match(manifestRes.headers.get('content-type') || '', /manifest\+json/);

    const swRes = await fetch(`${base}/sw.js`);
    assert.equal(swRes.status, 200);
    assert.equal(swRes.headers.get('cache-control'), 'no-cache');

    const healthzRes = await fetch(`${base}/healthz`);
    assert.equal(healthzRes.status, 200);
    assert.deepEqual(await healthzRes.json(), { status: 'ok' });

    /* 같은 오리진 동봉 엔진 표시 — 정적 호스팅용 engine-config.js 를 덮어쓴다 */
    const configRes = await fetch(`${base}/js/engine-config.js`);
    assert.equal(configRes.status, 200);
    assert.match(await configRes.text(), /XYNX_EMBEDDED_ENGINE = true/);
  } finally {
    await close(server);
    delete process.env.XYNX_DISABLE_ENGINE;
  }
});

test('createApp — /suno 와 하위 경로를 엔진으로 그대로 프록시한다', async () => {
  const stub = await startStubEngine();
  const prevPort = process.env.XYNX_ENGINE_PORT;
  process.env.XYNX_ENGINE_PORT = String(stub.port);
  process.env.XYNX_DISABLE_ENGINE = '1';

  const app = createApp({ startEngine: false });
  const server = await listen(app);

  try {
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;
    assert.equal(enginePort(), stub.port, '테스트용 엔진 포트를 읽는다');

    for (const route of ['/auto-cut', '/detect-silence', '/preview/heic', '/render?job=abc&cancel=1']) {
      const reply = await fetch(base + route, { method: 'POST', headers: { Origin: base }, body: 'input' });
      assert.equal(reply.status, 200);
      const data = await reply.json();
      assert.equal(data.url, route);
      assert.equal(data.body, 'input');
    }
    const statusRes = await fetch(`${base}/suno/status?origin=${encodeURIComponent('https://kyuperduper.github.io')}`);
    assert.equal(statusRes.status, 200);
    const status = await statusRes.json();
    assert.equal(status.url, '/suno/status?origin=https%3A%2F%2Fkyuperduper.github.io', '쿼리까지 보존');

    const rootRes = await fetch(`${base}/suno`);
    assert.equal(rootRes.status, 200);
    assert.equal((await rootRes.json()).url, '/suno');

    const cbRes = await fetch(`${base}/suno/auth/callback?code=abc&state=xyz`);
    assert.equal(cbRes.status, 200);
    assert.equal((await cbRes.json()).url, '/suno/auth/callback?code=abc&state=xyz', '깊은 하위 경로도 전달');

    const genRes = await fetch(`${base}/suno/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({ prompt: '밤 도시 신스팝' }),
    });
    assert.equal(genRes.status, 200);
    const gen = await genRes.json();
    assert.equal(gen.method, 'POST');
    assert.deepEqual(JSON.parse(gen.body), { prompt: '밤 도시 신스팝' }, '본문이 손상 없이 전달');

    /* /suno 접두사가 아닌 경로는 프록시되지 않는다 */
    const otherRes = await fetch(`${base}/sunosomething`);
    assert.equal(otherRes.status, 404);
    assert.equal(stub.seen.some((hit) => hit.url.startsWith('/sunosomething')), false);

    assert.equal(stub.seen.filter((hit) => hit.url.startsWith('/suno')).length, 4);
    assert.ok(stub.seen.every((hit) => hit.host === `127.0.0.1:${stub.port}`), '엔진 Host 로 바꿔 보낸다');
  } finally {
    await close(server);
    await close(stub.server);
    if (prevPort === undefined) delete process.env.XYNX_ENGINE_PORT;
    else process.env.XYNX_ENGINE_PORT = prevPort;
    delete process.env.XYNX_DISABLE_ENGINE;
  }
});

test('createApp({startEngine:true}) — 동봉 Python 엔진 /health 프록시', async (t) => {
  /* 하드코딩한 'python3' 대신 공용 탐색(PYTHON → OS 별 후보)을 쓴다 — Windows 에서도 skip 되지 않는다 */
  const python = await resolvePython();
  if (!python) {
    t.skip('실행 가능한 Python 이 없음 — 동봉 엔진 기동 검사는 건너뛴다');
    return;
  }

  const prevPort = process.env.XYNX_ENGINE_PORT;
  process.env.XYNX_ENGINE_PORT = '4791';
  delete process.env.XYNX_DISABLE_ENGINE;
  const app = createApp({ startEngine: true });
  const server = await listen(app);

  try {
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;
    let health = null;
    for (let i = 0; i < 40; i++) {
      const res = await fetch(`${base}/health`).catch(() => null);
      if (res && res.status === 200) {
        health = await res.json();
        break;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.ok(health, '/health 프록시가 10초 안에 응답해야 한다');
    assert.equal(health.status, 'ok');
  } finally {
    await close(server);
    stopPythonEngine();
    if (prevPort === undefined) delete process.env.XYNX_ENGINE_PORT;
    else process.env.XYNX_ENGINE_PORT = prevPort;
  }
});
