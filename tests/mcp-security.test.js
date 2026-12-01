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
const { createApp, mcpGuard, isLoopback, stopPythonEngine } = require('../server');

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
