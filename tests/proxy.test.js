'use strict';

/* v69 — 프리뷰 사본(프록시): 고르는 기준 · 받아 붙이기 · 내보내기 동안 원본 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadWeb, plain, fakeStorage } = require('./v69-helpers');

/* currentTime·src·load·loadedmetadata 만 흉내 내는 <video> */
function fakeVideo(src) {
  const ls = {};
  return {
    src, currentTime: 0, paused: true, loads: 0,
    addEventListener(ev, fn) { (ls[ev] = ls[ev] || []).push(fn); },
    load() { this.loads += 1; this.currentTime = 0; const f = ls.loadedmetadata || []; ls.loadedmetadata = []; f.forEach(fn => fn()); },
    play() { this.paused = false; return Promise.resolve(); },
  };
}

function setup(opts) {
  const o = opts || {};
  const urls = [];
  const revoked = [];
  const items = new Map();
  const listeners = new Set();
  const library = {
    items, get: (id) => items.get(id),
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    emit() { listeners.forEach(fn => fn()); },
  };
  const calls = [];
  const fetch = o.fetch || (async (url, init) => {
    calls.push({ url, body: init && init.body });
    if (url.endsWith('/health')) return { ok: true, json: async () => ({ features: { proxy: { installed: true } } }) };
    const hdr = { 'content-type': 'video/mp4', 'x-proxy-width': '960', 'x-proxy-height': '540' };
    return { ok: true, status: 200, headers: { get: (k) => hdr[k.toLowerCase()] || null }, blob: async () => ({ size: 1234 }) };
  });
  const SE = loadWeb(['proxy.js'], {
    localStorage: fakeStorage(),
    fetch,
    URL: { createObjectURL: () => { const u = 'blob:proxy' + urls.length; urls.push(u); return u; }, revokeObjectURL: (u) => revoked.push(u) },
    window: { SE: {
      library,
      exporters: { engineBase: () => o.base === undefined ? 'http://engine' : o.base, engineHeaders: (x) => Object.assign({}, x),
        uploadFile: async () => 'up-1' },
    } },
  });
  return { SE, library, calls, revoked };
}

function video(id, w, h, extra) {
  return Object.assign({ id, kind: 'video', ready: true, width: w, height: h, duration: 10,
    file: { size: 20e6, name: id + '.mp4' }, url: 'blob:orig-' + id, video: fakeVideo('blob:orig-' + id) }, extra || {});
}

test('shouldProxy — QHD·4K 와 고비트레이트만, 작은 영상·사진은 아니다', () => {
  const { SE } = setup();
  const P = SE.proxy;
  assert.equal(P.shouldProxy(video('a', 3840, 2160)), true);
  assert.equal(P.shouldProxy(video('b', 2160, 3840)), true, '세로 4K');
  assert.equal(P.shouldProxy(video('c', 1920, 1080)), false, '보통 1080p');
  assert.equal(P.shouldProxy(video('d', 1920, 1080, { file: { size: 100e6 } })), true, '80Mbps 1080p');
  assert.equal(P.shouldProxy(video('e', 960, 540, { file: { size: 900e6 } })), false, '이미 작다');
  assert.equal(P.shouldProxy(Object.assign(video('f', 4000, 3000), { kind: 'image' })), false);
  assert.equal(P.shouldProxy(Object.assign(video('g', 3840, 2160), { ready: false })), false);
  assert.equal(P.shouldProxy(video('h', 1920, 1080, { file: { size: 100e6 } }), { auto: true, height: 720 }), true);
});

test('prefs — 기본값 · 잘못된 높이는 540', () => {
  const { SE } = setup();
  assert.deepEqual(plain(SE.proxy.prefs()), { auto: true, height: 540 });
  assert.deepEqual(plain(SE.proxy.setPrefs({ height: 720, auto: false })), { auto: false, height: 720 });
  assert.deepEqual(plain(SE.proxy.setPrefs({ height: 999 })), { auto: false, height: 540 });
});

test('make — 올리고 사본을 받아 <video> 를 바꾸고, 재생 위치를 지킨다', async () => {
  const { SE, calls } = setup();
  const it = video('a', 3840, 2160);
  it.video.currentTime = 4.2;
  const surf = fakeVideo(it.url); surf.currentTime = 1.5;
  it.surfaces = new Map([['clip:x', surf]]);
  const st = await SE.proxy.make(it, { height: 540 });
  assert.equal(st.state, 'ready');
  assert.equal(st.width, 960); assert.equal(st.pxHeight, 540);
  assert.equal(it.url, 'blob:proxy0');
  assert.equal(it.originalUrl, 'blob:orig-a');
  assert.equal(it.video.src, 'blob:proxy0'); assert.equal(it.video.currentTime, 4.2);
  assert.equal(surf.src, 'blob:proxy0'); assert.equal(surf.currentTime, 1.5);
  const req = calls.find(c => c.url.endsWith('/preview/proxy'));
  assert.deepEqual(JSON.parse(req.body), { mediaId: 'up-1', height: 540 });
});

test('make — 엔진이 skipped 를 주거나 실패하면 상태에 남고 원본 그대로', async () => {
  let mode = 'skip';
  const fetch = async () => {
    const json = mode === 'skip' ? { ok: true, skipped: true } : { ok: false, error: '디스크가 꽉 찼습니다' };
    return { ok: mode === 'skip', status: mode === 'skip' ? 200 : 422,
      headers: { get: () => 'application/json' }, json: async () => json };
  };
  const { SE } = setup({ fetch });
  const it = video('a', 3840, 2160);
  assert.equal((await SE.proxy.make(it)).state, 'skipped');
  assert.equal(it.url, 'blob:orig-a');
  mode = 'fail';
  it.proxy = null;
  await assert.rejects(SE.proxy.make(it), /디스크가 꽉 찼습니다/);
  assert.equal(SE.proxy.status(it).state, 'error');
  assert.equal(it.url, 'blob:orig-a');
  const { SE: noEngine } = setup({ base: '' });
  await assert.rejects(noEngine.proxy.make(video('z', 3840, 2160)), /엔진이 없어/);
});

test('useOriginals — 내보내기 동안 원본, 끝나면 사본 · 원본으로 보기 · 지우기', async () => {
  const { SE, library, revoked } = setup();
  const a = video('a', 3840, 2160);
  const b = video('b', 1280, 720);
  library.items.set('a', a); library.items.set('b', b);
  await SE.proxy.make(a);
  const restore = await SE.proxy.useOriginals();
  assert.equal(a.url, 'blob:orig-a'); assert.equal(a.video.src, 'blob:orig-a');
  assert.equal(b.url, 'blob:orig-b');
  await restore();
  assert.equal(a.url, 'blob:proxy0');
  await SE.proxy.setActive(a, false);
  assert.equal(a.url, 'blob:orig-a');
  const r2 = await SE.proxy.useOriginals();
  await r2();
  assert.equal(a.url, 'blob:orig-a', '원본으로 보기를 고른 영상은 그대로');
  await SE.proxy.setActive(a, true);
  await SE.proxy.drop(a);
  assert.equal(a.url, 'blob:orig-a');
  assert.ok(revoked.includes('blob:proxy0'));
  assert.equal(SE.proxy.status(a).state, 'none');
});

test('watch — 자동이면 큰 영상만 한 번씩, 끄면 하지 않는다', async () => {
  const { SE, library, calls } = setup();
  SE.proxy.watch(library);
  library.items.set('big', video('big', 3840, 2160));
  library.items.set('small', video('small', 1280, 720));
  library.emit(); library.emit();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(calls.filter(c => c.url.endsWith('/preview/proxy')).length, 1);
  assert.equal(SE.proxy.status(library.items.get('big')).state, 'ready');
  assert.equal(SE.proxy.summary(library).ready, 1);
  SE.proxy.setPrefs({ auto: false });
  library.items.set('big2', video('big2', 3840, 2160));
  library.emit();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(calls.filter(c => c.url.endsWith('/preview/proxy')).length, 1);
});
