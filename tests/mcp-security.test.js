'use strict';

/* MCP 노출 보호 회귀 테스트 (server.js)
   · 기본 바인드는 로컬(127.0.0.1) — 외부 노출은 XYNX_BIND_HOST 로만
   · /mcp · /api/mcp 는 XYNX_MCP_TOKEN 이 있으면 Bearer 토큰 필수
   · 토큰이 없으면 루프백 요청만 통과
*/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { createApp, mcpGuard, isLoopback, stopPythonEngine, tokenEquals } = require('../server');

function fakeRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: null
  };
  res.setHeader = (k, v) => { res.headers[String(k).toLowerCase()] = v; };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (payload) => { res.body = payload; return res; };
  return res;
}

function runGuard({ remote = '127.0.0.1', headers = {} } = {}) {
  const res = fakeRes();
  let passed = false;
  mcpGuard({ socket: { remoteAddress: remote }, headers }, res, () => { passed = true; });
  return { passed, res };
}

function withToken(token, fn) {
  const prev = process.env.XYNX_MCP_TOKEN;
  if (token === undefined) delete process.env.XYNX_MCP_TOKEN;
  else process.env.XYNX_MCP_TOKEN = token;
  try { return fn(); } finally {
    if (prev === undefined) delete process.env.XYNX_MCP_TOKEN;
    else process.env.XYNX_MCP_TOKEN = prev;
  }
}

test('isLoopback 은 로컬 주소만 참으로 본다', () => {
  for (const addr of ['127.0.0.1', '127.0.0.5', '::1', '::ffff:127.0.0.1']) {
    assert.equal(isLoopback(addr), true, addr);
  }
  for (const addr of ['10.0.0.5', '203.0.113.9', '::ffff:10.0.0.5', '', undefined]) {
    assert.equal(isLoopback(addr), false, String(addr));
  }
});

test('토큰 미설정 — 루프백만 /mcp 통과, 원격은 403', () => {
  withToken(undefined, () => {
    const local = runGuard({ remote: '127.0.0.1' });
    assert.equal(local.passed, true, 'loopback passes');
    const remote = runGuard({ remote: '203.0.113.9' });
    assert.equal(remote.passed, false);
    assert.equal(remote.res.statusCode, 403);
    assert.match(remote.res.body.error, /XYNX_MCP_TOKEN/);
  });
});

test('토큰 설정 — Bearer 토큰이 맞아야 통과', () => {
  withToken('s3cret-token', () => {
    const none = runGuard({ remote: '127.0.0.1' });
    assert.equal(none.passed, false, 'loopback 이어도 토큰 필요');
    assert.equal(none.res.statusCode, 401);
    assert.equal(none.res.headers['www-authenticate'], 'Bearer realm="xynx-mcp"');

    const wrong = runGuard({ remote: '127.0.0.1', headers: { authorization: 'Bearer nope' } });
    assert.equal(wrong.passed, false);
    assert.equal(wrong.res.statusCode, 401);

    const right = runGuard({ remote: '203.0.113.9', headers: { authorization: 'Bearer s3cret-token' } });
    assert.equal(right.passed, true, '원격이라도 토큰이 맞으면 통과');
  });
});

test('토큰 미설정 — 루프백이라도 다른 사이트 Origin 은 /mcp 403', () => {
  withToken(undefined, () => {
    const cross = runGuard({ remote: '127.0.0.1',
      headers: { host: '127.0.0.1:3000', origin: 'https://evil.example' } });
    assert.equal(cross.passed, false);
    assert.equal(cross.res.statusCode, 403);
    assert.match(cross.res.body.error, /Origin/);
    const nul = runGuard({ remote: '127.0.0.1', headers: { host: '127.0.0.1:3000', origin: 'null' } });
    assert.equal(nul.passed, false, 'file:// · 샌드박스 iframe 도 막는다');
    const same = runGuard({ remote: '127.0.0.1',
      headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' } });
    assert.equal(same.passed, true, '같은 오리진 편집기는 통과');
    const cli = runGuard({ remote: '127.0.0.1', headers: { host: '127.0.0.1:3000' } });
    assert.equal(cli.passed, true, 'Origin 없는 MCP 클라이언트는 통과');
  });
});

test('tokenEquals — 같은 토큰만 참, 빈 토큰은 언제나 거짓', () => {
  assert.equal(tokenEquals('s3cret', 's3cret'), true);
  assert.equal(tokenEquals('s3cret', 's3cret2'), false);
  assert.equal(tokenEquals('s3cre', 's3cret'), false);
  assert.equal(tokenEquals('', ''), false);
  assert.equal(tokenEquals(undefined, ''), false);
});

test('createApp — /mcp · /api/mcp 에 토큰 없이 접근하면 401', async () => {
  const prev = process.env.XYNX_MCP_TOKEN;
  process.env.XYNX_MCP_TOKEN = 'app-token';
  const app = createApp({ startEngine: false });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;
    for (const route of ['/mcp', '/api/mcp']) {
      const res = await fetch(`${base}${route}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      });
      assert.equal(res.status, 401, route);
      const body = await res.json();
      assert.equal(body.ok, false);
    }
  } finally {
    delete process.env.XYNX_MCP_TOKEN;
    if (prev !== undefined) process.env.XYNX_MCP_TOKEN = prev;
    await new Promise((resolve) => server.close(resolve));
    if (typeof stopPythonEngine === 'function') stopPythonEngine();
  }
});

test('기본 바인드 호스트는 127.0.0.1 (0.0.0.0 하드코딩 없음)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(src, /process\.env\.XYNX_BIND_HOST\s*\|\|\s*process\.env\.HOST\s*\|\|\s*'127\.0\.0\.1'/);
  assert.doesNotMatch(src, /const host = '0\.0\.0\.0'/);
});

/* ------------------------------------------------------------------
   /render 계열 원격 렌더 API 접근 제어 (renderGuard)
   · 원격 무인증 서버 파일 읽기·렌더 실행 차단
   · 브라우저 동봉 편집기(같은 오리진)는 종전처럼 동작
------------------------------------------------------------------ */
const { createApp: createAppGuarded, renderGuard } = require('../server');

function runRenderGuard({ method = 'POST', headers = {}, remote = '127.0.0.1',
  local = '127.0.0.1', port = 3000 } = {}) {
  const res = fakeRes();
  let passed = false;
  renderGuard({ method, headers, socket: { remoteAddress: remote, localAddress: local, localPort: port } },
    res, () => { passed = true; });
  return { passed, res };
}

test('renderGuard — 같은 오리진 브라우저(루프백)는 그대로 통과', () => {
  withToken(undefined, () => {
    const noOrigin = runRenderGuard({ headers: { host: '127.0.0.1:3000' } });
    assert.equal(noOrigin.passed, true, '비브라우저 클라이언트(Origin 없음)');
    const sameOrigin = runRenderGuard({
      headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' },
    });
    assert.equal(sameOrigin.passed, true, '동봉 편집기(같은 오리진)');
    const localhost = runRenderGuard({
      headers: { host: 'localhost:3000', origin: 'http://localhost:3000' },
    });
    assert.equal(localhost.passed, true, 'localhost 이름');
  });
});

test('renderGuard — 교차 사이트 Origin 은 403', () => {
  withToken(undefined, () => {
    for (const origin of ['https://evil.example', 'http://attacker.test:8080', 'null']) {
      const r = runRenderGuard({ headers: { host: '127.0.0.1:3000', origin } });
      assert.equal(r.passed, false, origin);
      assert.equal(r.res.statusCode, 403);
      assert.match(r.res.body.error, /Origin/);
    }
  });
});

test('renderGuard — 위조 Host · 다른 포트는 403', () => {
  withToken(undefined, () => {
    const forged = runRenderGuard({ headers: { host: 'evil.example.com' } });
    assert.equal(forged.passed, false);
    assert.equal(forged.res.statusCode, 403);
    assert.match(forged.res.body.error, /Host/);

    const otherPort = runRenderGuard({ headers: { host: '127.0.0.1:4789' } });
    assert.equal(otherPort.passed, false, '소켓 포트와 다른 Host 는 위장');
    assert.equal(otherPort.res.statusCode, 403);

    const emptyHost = runRenderGuard({ headers: {} });
    assert.equal(emptyHost.passed, false);
  });
});

test('renderGuard — LAN 으로 연 편집기(자기 주소와 같은 Host/Origin)는 통과', () => {
  withToken(undefined, () => {
    const r = runRenderGuard({
      remote: '192.168.0.7', local: '192.168.0.5', port: 3000,
      headers: { host: '192.168.0.5:3000', origin: 'http://192.168.0.5:3000' },
    });
    assert.equal(r.passed, true);
    const wrongOrigin = runRenderGuard({
      remote: '192.168.0.7', local: '192.168.0.5', port: 3000,
      headers: { host: '192.168.0.5:3000', origin: 'https://evil.example' },
    });
    assert.equal(wrongOrigin.passed, false);
  });
});

test('renderGuard — XYNX_ALLOWED_ORIGINS · HOSTS 로 다른 오리진·호스트 허용', () => {
  withToken(undefined, () => {
    const prevO = process.env.XYNX_ALLOWED_ORIGINS;
    const prevH = process.env.XYNX_ALLOWED_HOSTS;
    process.env.XYNX_ALLOWED_ORIGINS = 'https://kyuperduper.github.io, https://app.example';
    process.env.XYNX_ALLOWED_HOSTS = 'xynx.tailnet.ts.net';
    try {
      const okOrigin = runRenderGuard({
        headers: { host: '127.0.0.1:3000', origin: 'https://kyuperduper.github.io' },
      });
      assert.equal(okOrigin.passed, true, '허용 목록 오리진');
      const okHost = runRenderGuard({
        remote: '100.64.0.9', local: '100.64.0.5', port: 4789,
        headers: { host: 'xynx.tailnet.ts.net', origin: 'https://xynx.tailnet.ts.net' },
      });
      assert.equal(okHost.passed, true, '허용 목록 호스트');
      const notAllowed = runRenderGuard({
        headers: { host: '127.0.0.1:3000', origin: 'https://other.example' },
      });
      assert.equal(notAllowed.passed, false);
    } finally {
      if (prevO === undefined) delete process.env.XYNX_ALLOWED_ORIGINS;
      else process.env.XYNX_ALLOWED_ORIGINS = prevO;
      if (prevH === undefined) delete process.env.XYNX_ALLOWED_HOSTS;
      else process.env.XYNX_ALLOWED_HOSTS = prevH;
    }
  });
});

test('renderGuard — XYNX_RENDER_TOKEN Bearer 로 원격 자동화 통과, 틀리면 401', () => {
  withToken(undefined, () => {
    const prev = process.env.XYNX_RENDER_TOKEN;
    process.env.XYNX_RENDER_TOKEN = 'render-token';
    try {
      const ok = runRenderGuard({
        remote: '203.0.113.9', local: '0.0.0.0', port: 4789,
        headers: { host: 'render.example.com', authorization: 'Bearer render-token' },
      });
      assert.equal(ok.passed, true);
      const wrong = runRenderGuard({
        remote: '203.0.113.9', local: '0.0.0.0', port: 4789,
        headers: { host: 'render.example.com', authorization: 'Bearer nope' },
      });
      assert.equal(wrong.passed, false);
      assert.equal(wrong.res.statusCode, 401);
      assert.equal(wrong.res.headers['www-authenticate'], 'Bearer realm="xynx-render"');
      /* 토큰이 있어도 동봉 편집기는 종전처럼 (토큰 헤더 없이) 쓸 수 있다 */
      const browser = runRenderGuard({
        headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' },
      });
      assert.equal(browser.passed, true);
    } finally {
      if (prev === undefined) delete process.env.XYNX_RENDER_TOKEN;
      else process.env.XYNX_RENDER_TOKEN = prev;
    }
  });
});

test('createApp — 렌더 API 는 교차 사이트 Origin 을 403, /health 는 그대로', async () => {
  const app = createAppGuarded({ startEngine: false });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;
    for (const route of ['/render', '/api/render', '/extract-audio',
      '/auto-captions', '/remove-bg', '/api/remove-bg']) {
      const res = await fetch(`${base}${route}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
        body: JSON.stringify({ project: {} }),
      });
      assert.equal(res.status, 403, route);
      const body = await res.json();
      assert.equal(body.ok, false);
    }
    /* 같은 오리진(Origin 없음)은 guard 를 통과한다 — 엔진이 없어 프록시가 502 */
    const same = await fetch(`${base}/render`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project: {} }),
    });
    assert.notEqual(same.status, 403, '동봉 편집기 요청은 막지 않는다');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (typeof stopPythonEngine === 'function') stopPythonEngine();
  }
});
