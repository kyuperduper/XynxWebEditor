'use strict';

/* 터널 엔진 액세스 토큰 회귀 테스트 (web/js/export.js)
   · 토큰이 없으면 헤더를 붙이지 않는다 (기존 동작 100% 유지)
   · 토큰을 저장하면 X-Xynx-Token 이 엔진 요청 헤더에 실린다
   · 토큰은 저장할 때 함께 기억한 엔진 오리진에만 보낸다 (`?engine=` 로 끼어든 주소로 새지 않음)
   · 토큰이 켜진 엔진의 최소 /health 응답은 '연결됨'이 아니라 '토큰 필요'로 읽는다
*/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const EXPORT_JS = path.join(__dirname, '..', 'web', 'js', 'export.js');
const LOCAL = 'http://127.0.0.1:4789';
const REMOTE = 'https://tx2.tailnet.ts.net';
const TOKEN = 'tok-test-123';

function makeStorage(initial) {
  const map = new Map(Object.entries(initial || {}));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    _map: map,
  };
}

/* fetch 대역 — 요청의 url·headers 를 기록하고, health 응답을 흉내 낸다 */
function loadExport(opts) {
  opts = opts || {};
  const storage = makeStorage(opts.storage);
  const calls = [];
  const sandbox = {
    console,
    setTimeout: (fn) => setTimeout(fn, 0),
    clearTimeout: (id) => clearTimeout(id),
    AbortController,
    URL,
    URLSearchParams,
    Promise, Object, JSON, Math, Number, String, Array, Set, Map, Date, Error,
    isFinite, parseFloat, parseInt,
    performance: { now: () => Date.now() },
    fetch: async (url, init) => {
      const headers = Object.assign({}, (init && init.headers) || {});
      calls.push({ url: String(url), headers });
      /* 토큰이 켜진 실제 엔진은 토큰이 붙은 요청에만 전체 /health 를 준다 */
      if (opts.minimalHealth && !headers['X-Xynx-Token']) {
        return { ok: true, status: 200,
          json: async () => ({ status: 'ok', ok: true, service: 'xynx-editor-renderer', version: '1.10.0',
            auth: { required: true, scheme: 'Bearer', header: 'X-Xynx-Token' } }) };
      }
      return { ok: true, status: 200,
        json: async () => ({ status: 'ok', service: 'xynx-editor-renderer', ffmpegVersion: 'ffmpeg version 6.1',
          font: { family: 'sans-serif' }, upload: true, features: { subtitlesAss: true } }) };
    },
    location: { origin: 'https://kyuperduper.github.io', search: opts.search || '',
      pathname: '/XynxWebEditor/', hash: '', protocol: 'https:' },
    history: { replaced: [], replaceState(_s, _t, url) { this.replaced.push(url); } },
    navigator: { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/131.0', maxTouchPoints: 0 },
    localStorage: storage,
    document: { createElement: () => ({ style: {} }) },
  };
  sandbox.window = sandbox;
  sandbox.global = sandbox;
  const code = fs.readFileSync(EXPORT_JS, 'utf8');
  vm.runInNewContext(code, sandbox, { filename: 'export.js' });
  return { X: sandbox.SE.exporters, calls, storage, sandbox };
}

test('토큰이 없으면 엔진 헤더를 건드리지 않는다', () => {
  const { X } = loadExport();
  assert.equal(X.engineToken(), '');
  assert.equal(X.hasEngineToken(), false);
  const headers = X.engineHeaders({ Accept: 'application/json' });
  assert.equal(headers.Accept, 'application/json');
  assert.equal(headers['X-Xynx-Token'], undefined);
  assert.equal(Object.keys(headers).length, 1, '토큰이 없으면 헤더를 더하지 않는다');
});

test('토큰을 저장하면 engineHeaders 에 X-Xynx-Token 이 실린다', () => {
  const { X, storage } = loadExport();
  X.setEngineToken(TOKEN);
  assert.equal(X.engineToken(), TOKEN);
  assert.equal(storage.getItem('xynx_engine_token'), TOKEN);
  assert.equal(X.engineHeaders()['X-Xynx-Token'], TOKEN);
  assert.equal(X.engineHeaders({ 'Content-Type': 'application/json' })['Content-Type'], 'application/json');
});

test('토큰은 저장할 때의 엔진 오리진에만 보낸다 — 다른 주소로는 빠진다', () => {
  const { X } = loadExport({ storage: { xynx_remote_engine_url: REMOTE } });
  X.setEngineToken(TOKEN);
  assert.equal(X.engineHeaders(null, REMOTE)['X-Xynx-Token'], TOKEN);
  assert.equal(X.engineHeaders(null, REMOTE + '/render?async=1')['X-Xynx-Token'], TOKEN,
    '같은 오리진이면 경로가 달라도 보낸다');
  assert.equal(X.engineHeaders(null, 'https://attacker.example')['X-Xynx-Token'], undefined);
  assert.equal(X.engineHeaders(null, 'http://127.0.0.1:9999')['X-Xynx-Token'], undefined);
});

test('?engine= 로 들어온 새 주소에는 저장된 토큰을 보내지 않는다', () => {
  const { X, sandbox } = loadExport({ storage: { xynx_engine_token: TOKEN,
    xynx_engine_token_origin: REMOTE } });
  sandbox.location.search = '?engine=https://attacker.example';
  X.applyEngineQueryParam();
  assert.equal(X.engineBase(), 'https://attacker.example');
  assert.equal(X.engineHeaders()['X-Xynx-Token'], undefined);
});

test('빈 값으로 저장하면 토큰과 오리진 기억을 함께 지운다', () => {
  const { X, storage } = loadExport();
  X.setEngineToken(TOKEN);
  assert.equal(storage.getItem('xynx_engine_token'), TOKEN);
  assert.ok(storage.getItem('xynx_engine_token_origin'));
  assert.equal(X.setEngineToken('   '), '');
  assert.equal(storage.getItem('xynx_engine_token'), null);
  assert.equal(storage.getItem('xynx_engine_token_origin'), null);
  assert.equal(X.hasEngineToken(), false);
});

test('엔진 확인 요청에 토큰 헤더가 실린다', async () => {
  const { X, calls } = loadExport({ storage: { xynx_engine_token: TOKEN } });
  const res = await X.checkEngine(1500, LOCAL);
  assert.equal(res.ok, true);
  const health = calls.find((c) => /\/health$/.test(c.url));
  assert.ok(health, '/health 를 불렀다');
  assert.equal(health.headers['X-Xynx-Token'], TOKEN);
});

test('토큰이 켜진 엔진의 최소 /health 응답은 "토큰 필요"로 읽는다', async () => {
  const { X } = loadExport({ minimalHealth: true });
  const res = await X.checkEngine(1500, LOCAL);
  assert.equal(res.ok, false, '토큰 없는 최소 응답을 연결됨으로 보지 않는다');
  assert.equal(res.needsToken, true);
  assert.match(String(res.error), /토큰/);
});

test('토큰이 있으면 같은 엔진이 전체 /health 를 주고 연결로 본다', async () => {
  const { X } = loadExport({ minimalHealth: true, storage: { xynx_engine_token: TOKEN } });
  const res = await X.checkEngine(1500, LOCAL);
  assert.equal(res.ok, true);
  assert.ok(!res.needsToken);
});
