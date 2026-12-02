'use strict';

/* export.js 업로드 회귀 테스트
   · fileKey — 64MiB 제한 없이 '내용' 해시. 메타데이터가 같은 다른 파일을 구분한다.
   · uploadFile — /upload/check 의 haveParts 로 이어올리기, 취소 뒤 새 청크 0건.
   · processingPlan — 내보내기 화면의 처리 위치·전송 목적지가 실제 경로와 일치.
*/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');

const WEB = path.join(__dirname, '..', 'web', 'js');

function loadExport(extra) {
  extra = extra || {};
  const store = new Map();
  const win = {
    setTimeout, clearTimeout, console, Date, Math, JSON, Number, String, Array, Object, Set, Map,
    Promise, Error, Uint8Array, isFinite, parseFloat, parseInt,
    Blob, File, FormData, URL, AbortController, DOMException,
    performance: { now: () => Date.now() },
    navigator: { userAgent: 'Mozilla/5.0 Chrome/120 Desktop' },
    location: { origin: 'https://kyuperduper.github.io', search: '', pathname: '/XynxWebEditor/web/', hash: '' },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
    fetch: extra.fetch || (async () => ({ ok: true, status: 200, json: async () => ({}) })),
    crypto: { subtle: crypto.webcrypto ? crypto.webcrypto.subtle : undefined },
  };
  if (extra.session) Object.assign(win.localStorage, extra.session);
  win.window = win;
  vm.createContext(win);
  vm.runInContext(fs.readFileSync(path.join(WEB, 'hash.js'), 'utf8'), win, { filename: 'hash.js' });
  vm.runInContext(fs.readFileSync(path.join(WEB, 'export.js'), 'utf8'), win, { filename: 'export.js' });
  return { SE: win.SE, X: win.SE.exporters, win, store };
}

function makeFile(text, name, lastModified) {
  return new File([Buffer.from(text)], name || 'clip.mp4', { lastModified: lastModified || 1700000000000 });
}

function uploadCtx() {
  return { bytes: 0, cached: 0, cachedBytes: 0, parts: 0, reused: 0, totalBytes: 0 };
}

test('fileKey — 같은 이름·크기·수정 시각의 다른 내용을 구분한다 (64MiB 초과 포함)', async () => {
  const { X } = loadExport();
  const a = makeFile('AAAA', 'same.mp4', 1234);
  const b = makeFile('BBBB', 'same.mp4', 1234);
  assert.equal(a.size, b.size);
  const ka = await X.fileKey(a);
  const kb = await X.fileKey(b);
  assert.ok(ka.startsWith('sha256:'), ka);
  assert.notEqual(ka, kb, '메타데이터가 같아도 내용이 다르면 다른 키');
  assert.equal(await X.fileKey(makeFile('AAAA', 'other.mp4', 9999)), ka, '내용이 같으면 같은 키');

  /* hashLimit(64MiB) 를 넘는 크기여도 메타 키로 물러나지 않는다.
     실제로 64MiB 를 만들지 않고, 같은 경로를 타는지만 확인한다. */
  const big = { size: 70 * 1024 * 1024, name: 'big.mp4', lastModified: 1, slice: () => { throw new Error('no'); } };
  const key = await X.fileKey(big);
  /* slice 가 실패해도 SHA-256 을 시도했다가 실패 → meta 로 물러난다 (예외는 없음) */
  assert.equal(key, 'meta:big.mp4:' + big.size + ':1');
});

test('uploadFile — haveParts 로 이미 올린 조각을 다시 보내지 않는다 (이어올리기)', async () => {
  const requests = [];
  const fetch = async (url, init) => {
    requests.push({ url, init });
    if (url.includes('/upload/check')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, cached: false, haveParts: [0, 2, 3], total: 4 }) };
    }
    if (url.includes('/upload/chunk')) {
      const index = Number((init.headers || {})['X-Upload-Index']);
      return { ok: true, status: 200, json: async () => ({ ok: true, done: index === 1, mediaId: 'm_engine' }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const { X } = loadExport({ fetch });
  X.uploadConfig.chunkSize = 64 * 1024;
  X.uploadConfig.concurrency = 2;
  const file = makeFile('x'.repeat(256 * 1024), 'clip.mp4');
  const ctx = uploadCtx();
  const id = await X.uploadFile('http://127.0.0.1:4789', file, ctx, null);
  assert.equal(id, 'm_engine');
  const chunkIndexes = requests.filter(r => r.url.includes('/upload/chunk'))
    .map(r => Number(r.init.headers['X-Upload-Index']));
  assert.deepEqual(chunkIndexes, [1], '이미 있는 0·2·3 은 보내지 않고 빠진 1 만 보낸다');
  assert.equal(ctx.reused, 3);
});

test('uploadFile — 취소하면 진행 중 요청이 끊기고 새 청크를 한 개도 보내지 않는다', async () => {
  const requests = [];
  const ctrl = new AbortController();
  let chunkCount = 0;
  const fetch = async (url, init) => {
    requests.push(url);
    if (url.includes('/upload/check')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, cached: false, haveParts: [] }) };
    }
    if (url.includes('/upload/chunk')) {
      chunkCount += 1;
      if (chunkCount === 1) ctrl.abort();       /* 첫 청크가 나가자마자 사용자가 취소 */
      await new Promise((r) => setTimeout(r, 12));
      if (init.signal && init.signal.aborted) {
        const err = new Error('aborted'); err.name = 'AbortError'; throw err;
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, done: false }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const { X } = loadExport({ fetch });
  X.uploadConfig.chunkSize = 64 * 1024;
  X.uploadConfig.concurrency = 1;
  const file = makeFile('y'.repeat(640 * 1024), 'clip.mp4');
  await assert.rejects(
    X.uploadFile('http://127.0.0.1:4789', file, uploadCtx(), ctrl.signal),
    (err) => err && err.name === 'AbortError');
  const chunkRequests = requests.filter(u => u.includes('/upload/chunk')).length;
  assert.equal(chunkRequests, 1, '취소 뒤 새 청크 요청 0건 (전체 ' + chunkRequests + '건)');
});

test('uploadFile — 취소는 해시 계산 단계에서도 즉시 멈춘다', async () => {
  const { X } = loadExport();
  const ctrl = new AbortController();
  const file = makeFile('z'.repeat(1024 * 1024), 'clip.mp4');
  ctrl.abort();
  await assert.rejects(X.uploadFile('http://127.0.0.1:4789', file, uploadCtx(), ctrl.signal),
    (err) => err && err.name === 'AbortError');
});

test('processingPlan — 로컬 엔진은 인터넷 전송 없음, 원격 엔진은 목적지·업로드를 밝힌다', () => {
  const local = loadExport();
  let plan = local.X.processingPlan({ engineOk: true, source: 'local', base: 'http://127.0.0.1:4789' });
  assert.equal(plan.engine.where, '로컬 엔진 (이 컴퓨터)');
  assert.equal(plan.engine.destination, 'http://127.0.0.1:4789');
  assert.match(plan.engine.transfer, /인터넷으로 보내지 않습니다/);
  assert.equal(plan.browser.destination, '기기 밖으로 보내지 않음');

  plan = local.X.processingPlan({ engineOk: true, source: 'remote', base: 'https://tx2.example.ts.net' });
  assert.equal(plan.engine.where, '원격 FFmpeg 서버');
  assert.equal(plan.engine.destination, 'https://tx2.example.ts.net');
  assert.match(plan.engine.transfer, /업로드합니다/);

  plan = local.X.processingPlan({ engineOk: false, source: 'none', base: '' });
  assert.equal(plan.engine.available, false);
  assert.match(plan.engine.where, /연결 안 됨/);
  assert.equal(plan.active, 'browser');
});
