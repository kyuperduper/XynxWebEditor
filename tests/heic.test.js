'use strict';

/* HEIC / HEIF 지원 회귀 테스트 (web/js/media.js · web/index.html · web/sw.js)
   · .heic · .heif · image/heic · image/heif 를 사진(image)으로 판별한다
   · 사진첩·파일 입력 accept 에 HEIC/HEIF 가 들어 있다
   · 아이폰 Safari 처럼 <img> 가 HEIC 을 직접 그리면 그대로 쓴다 (엔진 호출 없음)
   · 크롬·윈도우·안드로이드처럼 네이티브 디코딩이 실패하면 POST /preview/heic 로
     고화질 JPEG 을 받아 미리보기·썸네일·캔버스에 쓴다 (원본 파일은 그대로 보존)
   · 엔진이 없거나 변환이 실패하면 파일명 플레이스홀더 + "렌더 엔진 연결이 필요합니다" 안내
   · HEIC 이 아닌 깨진 사진은 엔진으로 보내지 않는다
   · 고르면 바로 타임라인(중간 대기열 없음) 배선과 서비스 워커 캐시
*/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const WEB = path.join(__dirname, '..', 'web');
const INDEX_HTML = fs.readFileSync(path.join(WEB, 'index.html'), 'utf8');
const { loadSW } = require('./sw-harness');

/* ---------------------------------------------------------------- 가짜 브라우저 */
function makeEnv(opts) {
  opts = opts || {};
  const state = { fetchCalls: [], toasts: [], formEntries: [] };

  class FakeImage {
    constructor() {
      this.naturalWidth = 0;
      this.naturalHeight = 0;
      this._ls = {};
      this._src = '';
    }
    set src(value) {
      this._src = String(value);
      Promise.resolve().then(() => {
        const heic = /heic/i.test(this._src);
        if (heic && !opts.nativeHeic) { this._fire('error'); return; }
        if (opts.brokenJpeg && !heic) { this._fire('error'); return; }
        this.naturalWidth = 640;
        this.naturalHeight = 360;
        this._fire('load');
      });
    }
    get src() { return this._src; }
    addEventListener(type, fn) { (this._ls[type] = this._ls[type] || []).push(fn); }
    removeEventListener(type, fn) {
      const list = this._ls[type] || [];
      const at = list.indexOf(fn);
      if (at >= 0) list.splice(at, 1);
    }
    _fire(type) {
      (this._ls[type] || []).slice().forEach((fn) => { try { fn(); } catch (e) { /* ignore */ } });
    }
  }

  class FakeFormData {
    append(key, value, name) { state.formEntries.push({ key, value, name }); }
  }

  const ctx2d = {
    fillStyle: '', strokeStyle: '', lineWidth: 1, font: '', textAlign: '',
    fillRect() {}, strokeRect() {}, fillText() {}, drawImage() {},
  };
  const doc = {
    body: { appendChild() {} },
    createElement(tag) {
      if (tag === 'canvas') {
        return {
          width: 0, height: 0,
          getContext: () => ctx2d,
          toDataURL: () => 'data:image/jpeg;base64,thumb',
        };
      }
      return {
        style: {}, dataset: {}, readyState: 0,
        setAttribute() {}, removeAttribute() {}, remove() {}, appendChild() {},
        addEventListener() {}, removeEventListener() {},
        load() {}, play() {}, pause() {},
      };
    },
  };

  const win = {
    document: doc,
    Image: FakeImage,
    FormData: FakeFormData,
    URL: {
      createObjectURL: (blob) => 'blob:' + ((blob && blob.__kind) || 'obj'),
      revokeObjectURL() {},
    },
    setTimeout: () => 0,     /* 12초 가드 타이머는 테스트에서 흐르지 않게 */
    clearTimeout: () => {},
    AbortController: undefined,
    fetch: async (url, init) => {
      state.fetchCalls.push({ url: String(url), init: init || {} });
      if (opts.fetchFail) throw new Error('Failed to fetch');
      if (opts.httpError) {
        return {
          ok: false, status: 500,
          headers: { get: () => 'application/json' },
          json: async () => ({ error: 'HEIC 변환 실패 (HTTP 500)' }),
          blob: async () => ({ size: 0 }),
        };
      }
      return {
        ok: true, status: 200,
        headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? 'image/jpeg' : null) },
        blob: async () => ({ size: 4096, __kind: 'jpeg' }),
      };
    },
    SE: {
      exporters: { engineBase: () => (opts.base === undefined ? 'http://127.0.0.1:4789' : opts.base) },
      ui: { toast: (message) => state.toasts.push(String(message)) },
    },
  };

  const code = fs.readFileSync(path.join(WEB, 'js', 'media.js'), 'utf8');
  const sandbox = {
    window: win, console, Date, Math, JSON, Number, String, Array, Object, Set, Map,
    Boolean, Promise, Error, URL: win.URL, Blob, FormData, Uint8Array, isFinite, parseInt, parseFloat,
  };
  vm.runInNewContext(code, sandbox, { filename: 'media.js' });
  return { SE: win.SE, state, win };
}

/* __kind 는 가짜 URL.createObjectURL 이 붙이는 꼬리표 — 원본 HEIC 과 변환 JPEG 을 구분한다 */
const HEIC_FILE = { name: 'IMG_0001.HEIC', type: 'image/heic', size: 4096, __kind: 'heic' };

async function addHeic(opts, file) {
  const env = makeEnv(opts);
  const item = await env.SE.library.add(file || HEIC_FILE, { persist: false });
  return { item, env };
}

/* ---------------------------------------------------------------- 판별 */
test('media.js kindOf — .heic · .heif · image/heic · image/heif 를 사진으로 본다', () => {
  const { SE } = makeEnv({});
  assert.equal(SE.media.kindOf({ name: 'a.heic' }), 'image');
  assert.equal(SE.media.kindOf({ name: 'a.HEIF' }), 'image');
  assert.equal(SE.media.kindOf({ name: 'photo.HEIC' }), 'image');
  assert.equal(SE.media.kindOf({ name: 'noext', type: 'image/heic' }), 'image');
  assert.equal(SE.media.kindOf({ name: 'noext', type: 'image/heif' }), 'image');
  assert.equal(SE.media.kindOf({ name: 'clip.mp4', type: 'video/mp4' }), 'video');
  assert.equal(SE.media.kindOf({ name: 'bgm.mp3', type: 'audio/mpeg' }), 'audio');
});

test('media.js isHeic — 이름·MIME 둘 다 본다', () => {
  const { SE } = makeEnv({});
  assert.equal(SE.media.isHeic({ name: 'IMG_0001.HEIC' }), true);
  assert.equal(SE.media.isHeic({ name: 'x.heif' }), true);
  assert.equal(SE.media.isHeic({ name: 'x', type: 'image/heif' }), true);
  assert.equal(SE.media.isHeic({ name: 'x', type: 'image/heic-sequence' }), true);
  assert.equal(SE.media.isHeic({ name: 'x.jpg', type: 'image/jpeg' }), false);
  assert.equal(SE.media.isHeic(null), false);
});

/* ---------------------------------------------------------------- 네이티브 디코딩 */
test('아이폰 Safari 처럼 네이티브 디코딩이 되면 엔진을 부르지 않는다', async () => {
  const { item, env } = await addHeic({ nativeHeic: true });
  assert.equal(env.state.fetchCalls.length, 0, '엔진 호출 없음');
  assert.equal(item.previewConverted, undefined);
  assert.equal(item.width, 640);
  assert.equal(item.height, 360);
  assert.equal(item.ready, true);
  assert.ok(item.thumb.startsWith('data:image/'), item.thumb.slice(0, 24));
});

/* ---------------------------------------------------------------- 엔진 폴백 */
test('네이티브 실패 → POST /preview/heic 으로 고화질 JPEG 을 받아 그린다', async () => {
  const { item, env } = await addHeic({});
  assert.equal(env.state.fetchCalls.length, 1, '엔진을 한 번 부른다');
  const call = env.state.fetchCalls[0];
  assert.equal(call.url, 'http://127.0.0.1:4789/preview/heic');
  assert.equal(call.init.method, 'POST');
  assert.equal(env.state.formEntries.length, 1);
  assert.equal(env.state.formEntries[0].key, 'file');
  assert.equal(env.state.formEntries[0].name, 'IMG_0001.HEIC');
  assert.equal(env.state.formEntries[0].value, HEIC_FILE);

  assert.equal(item.previewConverted, true);
  assert.equal(item.url, 'blob:jpeg', '미리보기·캔버스는 변환된 JPEG 을 쓴다');
  assert.equal(item.sourceUrl, 'blob:heic', '원본 Blob URL 은 보존');
  assert.equal(item.file, HEIC_FILE, '업로드·프로젝트에는 원본 HEIC 파일을 그대로 둔다');
  assert.equal(item.width, 640);
  assert.equal(item.height, 360);
  assert.equal(item.ready, true);
  assert.equal(item.error, '');
  assert.ok(item.thumb.startsWith('data:image/'), item.thumb.slice(0, 24));
  assert.equal(env.state.toasts.length, 0, '변환에 성공하면 안내 토스트는 없다');
});

test('엔진 주소가 없으면(오프라인) 플레이스홀더 + 렌더 엔진 안내', async () => {
  const { item, env } = await addHeic({ base: '' });
  assert.equal(env.state.fetchCalls.length, 0);
  assert.equal(item.placeholder, true);
  assert.equal(item.previewConverted, undefined);
  assert.equal(item.error, '', 'error 로 막지 않고 클립으로 넣을 수 있게 둔다');
  assert.ok(item.thumb.startsWith('data:image/'), '빈 화면 대신 파일명 카드');
  assert.equal(env.state.toasts.length, 1);
  assert.match(env.state.toasts[0], /HEIC/);
  assert.match(env.state.toasts[0], /렌더 엔진 연결이 필요합니다/);
  assert.match(env.state.toasts[0], /IMG_0001\.HEIC/);
});

test('엔진이 꺼져 있으면(fetch 실패) 플레이스홀더 + 안내', async () => {
  const { item, env } = await addHeic({ fetchFail: true });
  assert.equal(item.placeholder, true);
  assert.match(item.previewError || '', /Failed to fetch/);
  assert.equal(env.state.toasts.length, 1);
  assert.match(env.state.toasts[0], /렌더 엔진 연결이 필요합니다/);
});

test('엔진이 오류(HTTP 500)를 주면 서버 메시지를 담아 안내한다', async () => {
  const { item, env } = await addHeic({ httpError: true });
  assert.equal(item.placeholder, true);
  assert.match(item.previewError || '', /HTTP 500/);
  assert.equal(env.state.toasts.length, 1);
});

test('HEIC 이 아닌 깨진 사진은 엔진으로 보내지 않고 기존처럼 실패로 남긴다', async () => {
  const { item, env } = await addHeic({ brokenJpeg: true }, { name: 'broken.jpg', type: 'image/jpeg', size: 100 });
  assert.equal(env.state.fetchCalls.length, 0);
  assert.equal(item.placeholder, undefined);
  assert.notEqual(item.error, '', '열지 못한 이유가 item.error 에 남는다');
});

/* ---------------------------------------------------------------- 배선 */
test('index.html — 사진첩·파일 입력 accept 에 HEIC/HEIF 가 들어 있다', () => {
  const grab = (id) => {
    const m = INDEX_HTML.match(new RegExp('id="' + id + '"[^>]*accept="([^"]*)"'));
    return m ? m[1] : '';
  };
  for (const id of ['fileMedia', 'fileMediaFile']) {
    const accept = grab(id);
    for (const token of ['.heic', '.heif', 'image/heic', 'image/heif']) {
      assert.ok(accept.includes(token), `${id} accept 에 ${token} 가 없다: ${accept}`);
    }
  }
});

test('index.html — 순서 지정 대기열 없이 고르면 바로 타임라인 (ui-import.js 배선)', () => {
  /* 중간 대기열 패널은 없어졌다 — 파일을 고르면 로딩 즉시 타임라인으로 들어간다 */
  for (const id of ['miStage', 'miGrid', 'miInsert', 'miSelectAll', 'miResetOrder', 'miStageCount']) {
    assert.ok(!INDEX_HTML.includes('id="' + id + '"'), '#' + id + ' 가 아직 남아 있다');
  }
  assert.ok(!INDEX_HTML.includes('js/import-order.js'), 'import-order.js 스크립트가 아직 남아 있다');
  /* 기존 카드 → 파일 입력 연결은 그대로 유지 */
  for (const pair of [['miLibrary', 'fileMedia'], ['miFiles', 'fileMediaFile'], ['miProject', 'fileProject']]) {
    assert.ok(INDEX_HTML.includes('for="' + pair[1] + '" id="' + pair[0] + '"'),
      `label[for=${pair[1]}] 연결이 바뀌었다`);
  }
  /* 샘플 시작 버튼도 그대로 */
  assert.ok(INDEX_HTML.includes('id="miSample"'), '샘플 시작 버튼이 없다');
  const importAt = INDEX_HTML.indexOf('js/ui-import.js');
  const uiAt = INDEX_HTML.indexOf('js/ui.js');
  assert.ok(importAt > 0 && uiAt > 0, 'ui.js·ui-import.js 가 배선되어야 한다');
  assert.ok(uiAt > importAt, 'ui-import.js 는 SE.uiImport 를 먼저 등록해야 한다 (ui.js 보다 앞에 로드)');
});

test('sw.js — 셸 등록(autocut·ai-editor)과 HEIC·AI API 예외', () => {
  /* 버전 문자열(v28 …)을 소스에서 찾지 않고 모듈 값을 읽어 검사한다 */
  const sw = loadSW();
  assert.match(sw.cacheName(), /^xynx-studio-shell-v\d+$/, '캐시 이름이 제품 접두사 + 버전 형식이 아니다');
  for (const mod of ['./js/autocut.js', './js/ai-editor.js']) {
    assert.ok(sw.shell().includes(mod), `셸 목록에 ${mod} 가 없다`);
  }
  assert.ok(!sw.shell().includes('./js/import-order.js'), '지운 import-order.js 가 셸에 남아 있다');
  assert.equal(sw.isApi('https://editor.test/XynxWebEditor/preview/heic?name=a.heic'), true,
    'HEIC 변환 요청은 캐시하지 않는다');
  assert.equal(sw.isApi('https://editor.test/XynxWebEditor/ai/chat'), true,
    'AI 프록시는 캐시하지 않는다');
});
