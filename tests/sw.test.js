'use strict';

/* 서비스 워커 회귀 테스트 — web/sw.js 를 실제로 실행해 검사한다.

   고친 결함: activate 와 CLEAR_CACHE 가 같은 오리진의 '모든' 캐시를 지워
   같은 도메인에 있는 다른 앱의 캐시까지 날렸다. 이제 이 제품 접두사(xynx-)만 지운다.

   버전 문자열 고정 단언(v28 등)은 모듈 값(CACHE_NAME)과 프리캐시 목록·API 예외의
   실제 동작을 검사하는 방식으로 바꿨다 — 버전을 올려도 오경보가 나지 않는다. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { loadSW, WEB_DIR } = require('./sw-harness');

test('캐시 이름은 제품 접두사 + 셸 버전 형식이다', () => {
  const sw = loadSW();
  const name = sw.cacheName();
  assert.match(name, /^xynx-studio-shell-v\d+$/);
  const version = Number(name.split('-v').pop());
  assert.ok(version >= 30, `캐시 삭제 범위를 바꿨으니 버전을 올린다 (현재 v${version})`);
});

test('프리캐시 목록 — index.html 이 로드하는 모든 모듈이 들어 있고 파일이 실제로 있다', () => {
  const sw = loadSW();
  const shell = new Set(sw.shell());
  const html = fs.readFileSync(path.join(WEB_DIR, 'index.html'), 'utf8');
  const scripts = [...html.matchAll(/src="(js\/[^"]+\.js)"/g)].map((m) => './' + m[1]);
  assert.ok(scripts.length > 10, 'index.html 의 스크립트 목록을 읽지 못했다');
  const missing = scripts.filter((src) => !shell.has(src));
  assert.deepEqual(missing, [], 'index.html 이 로드하는 모듈이 프리캐시에 없다');

  for (const url of sw.shell()) {
    const clean = url.split('?')[0].replace(/^\.\//, '');
    if (!clean || clean === '') continue;
    assert.ok(fs.existsSync(path.join(WEB_DIR, clean)), `프리캐시 대상이 없다: ${url}`);
  }
});

test('API 경로는 서비스 워커가 가로채지 않는다', () => {
  const sw = loadSW();
  for (const url of [
    'https://editor.test/XynxWebEditor/health',
    'https://editor.test/XynxWebEditor/render',
    'https://editor.test/XynxWebEditor/extract-audio',
    'https://editor.test/XynxWebEditor/auto-captions',
    'https://editor.test/XynxWebEditor/auto-cut',
    'https://editor.test/XynxWebEditor/remove-bg',
    'https://editor.test/XynxWebEditor/preview/heic?name=a.heic',
    'https://editor.test/XynxWebEditor/ai/chat',
    'https://editor.test/XynxWebEditor/suno/status',
    'https://editor.test/XynxWebEditor/suno/auth/callback?code=x',
  ]) {
    assert.equal(sw.isApi(url), true, `API 인데 캐시 대상으로 판정: ${url}`);
  }
  for (const url of [
    'https://editor.test/XynxWebEditor/',
    'https://editor.test/XynxWebEditor/js/suno.js',
    'https://editor.test/XynxWebEditor/js/ai-editor.js',
    'https://editor.test/XynxWebEditor/css/style.css',
    'https://editor.test/XynxWebEditor/manifest.webmanifest',
  ]) {
    assert.equal(sw.isApi(url), false, `셸 자산인데 API 로 판정: ${url}`);
  }
});

test('activate — 이 제품 캐시만 정리하고 이웃 앱 캐시는 남긴다', async () => {
  const seed = loadSW();
  const current = seed.cacheName();
  const sw = loadSW([
    'xynx-studio-shell-v28',
    'xynx-studio-shell-v29',
    current,
    'xynx-audio-cache',
    'unrelated-app-cache',
    'other-product-v1',
  ]);
  assert.equal(sw.cacheName(), current, '테스트 기준 캐시 이름이 실제 상수와 다르다');

  await sw.dispatch('activate');

  assert.deepEqual(sw.deleted().sort(), ['xynx-audio-cache', 'xynx-studio-shell-v28', 'xynx-studio-shell-v29'].sort(),
    '이 제품의 구버전·보조 캐시만 지운다');
  const left = sw.keys().sort();
  assert.ok(left.includes(current), '현재 버전 캐시는 남는다');
  assert.ok(left.includes('unrelated-app-cache'), '같은 오리진의 다른 앱 캐시는 보존된다');
  assert.ok(left.includes('other-product-v1'), '다른 제품 캐시도 보존된다');
});

test('CLEAR_CACHE 메시지 — 이 제품 캐시만 지우고 이웃 앱 캐시는 남긴다', async () => {
  const current = loadSW().cacheName();
  const sw = loadSW([
    current,
    'xynx-audio-cache',
    'unrelated-app-cache',
  ]);
  await sw.dispatch('message', { data: { type: 'CLEAR_CACHE' } });

  assert.deepEqual(sw.deleted().sort(), ['xynx-audio-cache', current].sort());
  assert.deepEqual(sw.keys(), ['unrelated-app-cache']);
});

test('알 수 없는 메시지는 캐시를 건드리지 않는다', async () => {
  const current = loadSW().cacheName();
  const sw = loadSW([current, 'unrelated-app-cache']);
  await sw.dispatch('message', { data: { type: 'SOMETHING_ELSE' } });
  assert.deepEqual(sw.deleted(), []);
});
