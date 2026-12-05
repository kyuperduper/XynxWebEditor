'use strict';

/* 렌더 엔진 모드(로컬 우선 · 외부 서버 원클릭 전환 · 자동 폴백) 회귀 테스트
   · auto + 데스크톱: 로컬(127.0.0.1:4789)이 살아 있으면 로컬만 프로브하고 로컬로 확정
   · auto + 데스크톱: 외부 주소를 저장해 둔 사용자도 로컬이 1순위 (v59 — 예전엔 외부 우선)
   · auto + 데스크톱: 로컬이 죽어 있고 외부 주소·폴백이 있으면 외부 서버로 자동 연결
   · auto + 데스크톱: 폴백이 꺼져 있으면 외부 서버를 건드리지 않는다
   · 'local' 강제: 외부 주소가 있어도 로컬만 본다
   · 'remote' 강제: 로컬이 살아 있어도 외부 서버만 본다 (주소가 없으면 연결 실패 안내)
   · 모바일(iPhone UA): auto 에서 외부 서버를 먼저 쓴다
   · ?engine= 호환: xynx_engine_url 저장 + remote/mode 저장 + 주소창 정리
   · 예전 저장값(xynx_engine_url 에 외부 주소만) → 외부 서버 주소로 이어받기
   · 기본값: xynx_engine_url 없음 → LOCAL_BASE, fallback 기본 켜짐
*/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const EXPORT_JS = path.join(__dirname, '..', 'web', 'js', 'export.js');
const LOCAL = 'http://127.0.0.1:4789';
const REMOTE = 'https://tx2.tailnet.ts.net';

const UA_DESKTOP = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const UA_IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';

/* localStorage 대역 */
function makeStorage(initial) {
  const map = new Map(Object.entries(initial || {}));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    _map: map,
  };
}

/* live: 살아 있는 엔진 주소 목록. 프로브 기록도 남긴다. */
function loadExport(opts) {
  opts = opts || {};
  const storage = makeStorage(opts.storage);
  const probes = [];
  const live = (opts.live instanceof Set) ? opts.live : new Set(opts.live || []);
  const sandbox = {
    console,
    setTimeout: (fn) => setTimeout(fn, 0),
    clearTimeout: (id) => clearTimeout(id),
    AbortController,
    URL,
    URLSearchParams,
    Promise,
    Object,
    JSON,
    Math,
    Number,
    String,
    Array,
    Set,
    Map,
    Date,
    Error,
    isFinite,
    parseFloat,
    parseInt,
    performance: { now: () => Date.now() },
    fetch: async (url) => {
      const target = String(url).replace(/\/health$/, '');
      probes.push(target);
      if (live.has(target)) {
        return {
          ok: true, status: 200,
          json: async () => ({ status: 'ok', service: 'xynx-editor-renderer', ffmpegVersion: 'ffmpeg version 6.1',
            font: { family: 'sans-serif' }, upload: true, features: { subtitlesAss: true } }),
        };
      }
      throw new TypeError('Failed to fetch');
    },
    location: { origin: opts.origin || 'https://kyuperduper.github.io', search: opts.search || '',
      pathname: '/XynxWebEditor/', hash: '', protocol: 'https:' },
    history: { replaced: [], replaceState(_s, _t, url) { this.replaced.push(url); } },
    navigator: { userAgent: opts.ua || UA_DESKTOP, maxTouchPoints: 0 },
    localStorage: storage,
    document: { createElement: () => ({ style: {} }) },
  };
  sandbox.window = sandbox;
  sandbox.global = sandbox;
  sandbox.window.localStorage = storage;
  if (opts.embedded) sandbox.XYNX_EMBEDDED_ENGINE = true;
  const code = fs.readFileSync(EXPORT_JS, 'utf8');
  vm.runInNewContext(code, sandbox, { filename: 'export.js' });
  return { X: sandbox.SE.exporters, probes, storage, sandbox };
}

test('아무 설정도 없으면 기본 엔진은 로컬 주소이고 자동 폴백은 켜져 있다', () => {
  const { X } = loadExport();
  assert.equal(X.engineBase(), LOCAL);
  assert.equal(X.engineMode(), 'auto');
  assert.equal(X.fallbackRemote(), true);
  assert.equal(X.remoteEngineUrl(), '');
});

test('auto + 데스크톱 — 로컬이 살아 있으면 로컬만 확인하고 로컬로 확정한다', async () => {
  const { X, probes } = loadExport({ live: [LOCAL], storage: { xynx_remote_engine_url: REMOTE } });
  const res = await X.checkEngine();
  assert.equal(res.ok, true);
  assert.equal(res.activeSource, 'local');
  assert.equal(res.url, LOCAL);
  assert.deepEqual(probes, [LOCAL], '로컬이 되면 외부 서버는 프로브하지 않는다');
  assert.equal(X.engineBase(), LOCAL);
  assert.equal(X.activeEngine().source, 'local');
});

test('auto + 데스크톱 — 로컬이 꺼져 있으면 저장된 외부 서버로 자동 전환한다', async () => {
  const { X, probes, storage } = loadExport({ live: [REMOTE], storage: { xynx_remote_engine_url: REMOTE, xynx_engine_fallback: '1' } });
  const res = await X.checkEngine();
  assert.equal(res.ok, true);
  assert.equal(res.activeSource, 'remote');
  assert.equal(res.url, REMOTE);
  assert.equal(res.switched, true);
  assert.deepEqual(probes, [LOCAL, REMOTE]);
  assert.equal(X.engineBase(), REMOTE, '렌더·업로드는 자동 전환된 외부 서버로 간다');
  assert.equal(X.engineMode(), 'auto', '자동 폴백은 모드를 바꾸지 않는다');
  assert.equal(storage.getItem('xynx_engine_url'), null, '자동 전환이 저장 주소를 덮어쓰지 않는다');
});

test('auto + 데스크톱 — 로컬이 돌아오면 다시 로컬로 복귀한다', async () => {
  const live = new Set([REMOTE]);
  const { X } = loadExport({ live, storage: { xynx_remote_engine_url: REMOTE } });
  /* 첫 확인: 로컬이 없다 → 외부 서버 */
  const first = await X.checkEngine();
  assert.equal(first.activeSource, 'remote');
  live.add(LOCAL);
  const res = await X.checkEngine();
  assert.equal(res.activeSource, 'local');
  assert.equal(res.url, LOCAL);
});

test('auto + 데스크톱 — 자동 폴백이 꺼져 있으면 외부 서버를 보지 않는다', async () => {
  const { X, probes } = loadExport({ live: [REMOTE], storage: { xynx_remote_engine_url: REMOTE, xynx_engine_fallback: '0' } });
  const res = await X.checkEngine();
  assert.equal(res.ok, false);
  assert.deepEqual(probes, [LOCAL]);
  assert.equal(res.url, LOCAL);
});

test('auto + 데스크톱 — 외부 주소가 없으면 로컬만 확인한다 (기존 동작과 같다)', async () => {
  const { X, probes } = loadExport({ live: [] });
  const res = await X.checkEngine();
  assert.equal(res.ok, false);
  assert.deepEqual(probes, [LOCAL]);
  assert.equal(res.error, 'Failed to fetch');
});

test("'local' 강제 — 외부 주소가 저장돼 있어도 로컬만 본다", async () => {
  const { X, probes } = loadExport({ live: [REMOTE], storage: { xynx_remote_engine_url: REMOTE, xynx_engine_mode: 'local' } });
  const res = await X.checkEngine();
  assert.equal(res.ok, false);
  assert.deepEqual(probes, [LOCAL]);
  assert.equal(X.engineMode(), 'local');
});

test("'remote' 강제 — 로컬이 살아 있어도 외부 서버만 본다", async () => {
  const { X, probes } = loadExport({ live: [LOCAL, REMOTE], storage: { xynx_remote_engine_url: REMOTE, xynx_engine_mode: 'remote' } });
  const res = await X.checkEngine();
  assert.equal(res.ok, true);
  assert.equal(res.activeSource, 'remote');
  assert.equal(res.url, REMOTE);
  assert.deepEqual(probes, [REMOTE]);
});

test("'remote' 강제 — 주소가 비어 있으면 연결하지 않고 안내한다", async () => {
  const { X, probes } = loadExport({ live: [LOCAL], storage: { xynx_engine_mode: 'remote' } });
  const res = await X.checkEngine();
  assert.equal(res.ok, false);
  assert.equal(res.activeSource, 'none');
  assert.match(res.error, /외부 서버 주소/);
  assert.deepEqual(probes, [], '로컬로 몰래 붙지 않는다');
});

test('모바일(iPhone) auto — 외부 서버를 먼저 쓰고 로컬은 마지막에 본다', async () => {
  const { X, probes } = loadExport({ ua: UA_IPHONE, live: [REMOTE], storage: { xynx_remote_engine_url: REMOTE } });
  const res = await X.checkEngine();
  assert.equal(res.ok, true);
  assert.equal(res.activeSource, 'remote');
  assert.deepEqual(probes, [REMOTE]);
  assert.equal(X.isMobileDevice(), true);
});

test('데스크톱은 모바일로 보지 않는다', () => {
  const { X } = loadExport({ ua: UA_DESKTOP });
  assert.equal(X.isMobileDevice(), false);
});

test('?engine= 호환 — 주소를 저장하고 외부 주소·모드도 함께 남긴다', async () => {
  const { X, storage, sandbox } = loadExport({ search: '?engine=' + encodeURIComponent(REMOTE) });
  const out = X.applyEngineQueryParam();
  assert.equal(out.changed, true);
  assert.equal(storage.getItem('xynx_engine_url'), REMOTE, '?engine= 은 기존 키에 그대로 저장된다');
  assert.equal(storage.getItem('xynx_remote_engine_url'), REMOTE, '외부 서버 주소로도 저장된다');
  assert.equal(storage.getItem('xynx_engine_mode'), 'remote', '모드가 외부 서버로 고정된다');
  assert.deepEqual(sandbox.history.replaced, ['/XynxWebEditor/'], '주소창에서 engine 파라미터를 지운다');
});

test('?engine=http://127.0.0.1:4789 — 로컬 모드로 저장한다', () => {
  const { X, storage } = loadExport({ search: '?engine=' + encodeURIComponent(LOCAL) });
  X.applyEngineQueryParam();
  assert.equal(storage.getItem('xynx_engine_url'), LOCAL);
  assert.equal(storage.getItem('xynx_engine_mode'), 'local');
});

test('예전 저장값(엔진 키에 외부 주소만)은 외부 서버 주소로 이어받는다', async () => {
  const { X, probes } = loadExport({ storage: { xynx_engine_url: REMOTE } });
  assert.equal(X.remoteEngineUrl(), REMOTE);
  assert.equal(X.resolveEngineBase().savedExternal, true);
  const res = await X.checkEngine();
  assert.equal(res.ok, false, '이 주소는 살아 있지 않다');
  /* v59 — 외부 주소를 저장해 둔 사용자라도 데스크톱 auto 는 로컬을 먼저 보고,
     로컬이 죽어 있을 때만(폴백 켜짐) 그 저장 주소로 간다 */
  assert.deepEqual(probes, [LOCAL, REMOTE]);
  assert.equal(X.resolveEngineBase().candidates[0].url, LOCAL, '1순위는 언제나 로컬');
});

test('auto + 데스크톱 — 외부 주소를 저장해 둔 사용자도 로컬이 살아 있으면 로컬로 간다 (v59)', async () => {
  const { X, probes, storage } = loadExport({
    live: [LOCAL, REMOTE],
    storage: { xynx_engine_url: REMOTE, xynx_remote_engine_url: REMOTE },
  });
  const res = await X.checkEngine();
  assert.equal(res.ok, true);
  assert.equal(res.activeSource, 'local');
  assert.equal(res.url, LOCAL);
  assert.deepEqual(probes, [LOCAL], '로컬이 되면 외부 서버는 프로브하지 않는다');
  assert.equal(storage.getItem('xynx_engine_url'), REMOTE, '저장 주소는 건드리지 않는다');
});

test('auto + 데스크톱 — 저장한 로컬 주소(4789 아닌 포트)도 BASE 다음 2순위다', async () => {
  const custom = 'http://127.0.0.1:4790';
  const { X, probes } = loadExport({ live: [custom], storage: { xynx_engine_url: custom } });
  const res = await X.checkEngine();
  assert.equal(res.ok, true);
  assert.equal(res.url, custom);
  assert.equal(res.activeSource, 'local');
  assert.deepEqual(probes, [LOCAL, custom]);
});

test('auto + 데스크톱 — 로컬이 죽고 폴백이 꺼져 있으면 저장한 외부 주소도 보지 않는다', async () => {
  const { X, probes } = loadExport({
    live: [REMOTE],
    storage: { xynx_engine_url: REMOTE, xynx_remote_engine_url: REMOTE, xynx_engine_fallback: '0' },
  });
  const res = await X.checkEngine();
  assert.equal(res.ok, false);
  assert.deepEqual(probes, [LOCAL]);
});

test('로컬 주소를 외부 서버 주소로 저장하지 않는다', () => {
  const { X } = loadExport({ storage: { xynx_engine_url: LOCAL } });
  assert.equal(X.remoteEngineUrl(), '', '127.0.0.1 은 외부 서버가 아니다');
  assert.equal(X.resolveEngineBase().savedExternal, false);
});

test('setEngineBase / resetEngineBase 기존 동작 유지', () => {
  const { X, storage } = loadExport();
  assert.equal(X.setEngineBase('tx2.tailnet.ts.net'), REMOTE, '스킴이 없으면 https:// 를 붙인다');
  assert.equal(X.engineBase(), REMOTE);
  assert.equal(storage.getItem('xynx_engine_url'), REMOTE);
  assert.equal(X.resetEngineBase(), LOCAL);
  assert.equal(X.engineBase(), LOCAL);
  assert.equal(storage.getItem('xynx_engine_url'), null);
});

test('setEngineBase 에 죽은 주소를 넣으면 engineBase 가 그 주소를 그대로 돌려준다 (AI 자막 안내 경로)', () => {
  const { X } = loadExport();
  X.setEngineBase('http://127.0.0.1:45999');
  assert.equal(X.engineBase(), 'http://127.0.0.1:45999');
  assert.equal(X.activeEngine().source, 'local');
});

test('모드를 바꾸면 다음 확인에서 다시 계산한다 (한 번 탭으로 전환)', async () => {
  const { X } = loadExport({ live: [LOCAL, REMOTE], storage: { xynx_remote_engine_url: REMOTE } });
  assert.equal((await X.checkEngine()).activeSource, 'local');
  X.setEngineMode('remote');
  assert.equal((await X.checkEngine()).activeSource, 'remote');
  X.setEngineMode('auto');
  assert.equal((await X.checkEngine()).activeSource, 'local');
});

test('같은 오리진 동봉 엔진은 저장 주소가 없을 때 먼저 확인한다 (기존 동작)', async () => {
  const origin = 'http://127.0.0.1:4789';
  const { X, probes, storage } = loadExport({ embedded: true, origin, live: [origin] });
  const res = await X.checkEngine();
  assert.equal(res.ok, true);
  assert.equal(res.activeSource, 'embedded');
  assert.deepEqual(probes, [origin]);
  assert.equal(storage.getItem('xynx_engine_url'), origin, '동봉 엔진 주소를 저장한다');
});

test('시간 초과 인자를 넘겨도 후보 순서대로 확인한다', async () => {
  const { X, probes } = loadExport({ live: [REMOTE], storage: { xynx_remote_engine_url: REMOTE } });
  const res = await X.checkEngine(300);
  assert.equal(res.activeSource, 'remote');
  assert.deepEqual(probes, [LOCAL, REMOTE]);
});

test('주소를 직접 지정한 확인은 그 주소만 본다 (설정 창 「연결 확인」)', async () => {
  const { X, probes } = loadExport({ live: [LOCAL] });
  const res = await X.checkEngine(2500, REMOTE);
  assert.equal(res.ok, false);
  assert.deepEqual(probes, [REMOTE]);
  assert.equal(res.explicit, true);
});
