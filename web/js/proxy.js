/* ============================================================
   proxy.js — 프리뷰용 저해상 사본(프록시 미디어) (v69)

   · 4K·QHD·고비트레이트 영상은 렌더 엔진(local/server.py POST /preview/proxy)이
     짧은 변 360/540/720px 사본을 만들어 주고, 프리뷰 <video> 는 사본을 읽는다.
   · 렌더는 언제나 원본이다 — 엔진 업로드는 item.file(원본)을 보내고,
     브라우저 내보내기(실시간·빠른 MP4) 동안에는 잠시 원본으로 되돌렸다가 다시 사본으로 바꾼다.
   · 사본은 메모리(Blob)에만 있다. 새로 열면 다시 받지만 엔진 캐시 덕에 금방 끝난다.
   · 엔진이 없으면 사본을 만들 수 없다 — 그때는 원본 그대로 쓴다(안내만 한다).
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});

  const PREF_KEY = 'xynx.proxy.v1';
  const HEIGHTS = [360, 540, 720];
  const DEFAULT_PREFS = { auto: true, height: 540 };
  const AUTO_SHORT_SIDE = 1440;          /* QHD·4K 이상 */
  const AUTO_BITRATE = 40e6;             /* 40Mbps 넘는 고비트레이트 1080p 도 */

  function store() { try { return global.localStorage || null; } catch (e) { return null; } }

  function prefs() {
    let raw = {};
    try { raw = JSON.parse((store() && store().getItem(PREF_KEY)) || '{}') || {}; } catch (e) { raw = {}; }
    return {
      auto: raw.auto === undefined ? DEFAULT_PREFS.auto : !!raw.auto,
      height: HEIGHTS.includes(Number(raw.height)) ? Number(raw.height) : DEFAULT_PREFS.height,
    };
  }
  function setPrefs(patch) {
    const next = Object.assign(prefs(), patch || {});
    const clean = { auto: !!next.auto, height: HEIGHTS.includes(Number(next.height)) ? Number(next.height) : DEFAULT_PREFS.height };
    try { if (store()) store().setItem(PREF_KEY, JSON.stringify(clean)); } catch (e) { /* 저장 못 해도 이번 세션은 쓴다 */ }
    return clean;
  }

  /* 사본이 도움이 되는 영상인가 — 순수 함수 */
  function shouldProxy(item, p) {
    const pr = p || prefs();
    if (!item || item.kind !== 'video' || item.error || !item.ready) return false;
    const w = Number(item.width) || 0, h = Number(item.height) || 0;
    const short = Math.min(w, h);
    if (!(short > pr.height)) return false;
    if (short >= AUTO_SHORT_SIDE) return true;
    const size = item.file && Number(item.file.size);
    const dur = Number(item.duration) || 0;
    return !!(size && dur > 0 && (size * 8) / dur > AUTO_BITRATE);
  }

  function status(item) {
    const s = item && item.proxy;
    if (!s) return { state: 'none' };
    return Object.assign({}, s);
  }

  /* <video> 들의 주소를 바꾼다. 재생 위치는 지키고, 플레이어가 다음 프레임에 다시 맞춘다. */
  function retarget(item, url) {
    if (!item || !url || item.url === url) return Promise.resolve();
    item.url = url;
    const els = [];
    if (item.video) els.push(item.video);
    if (item.surfaces) for (const el of item.surfaces.values()) els.push(el);
    return Promise.all(els.map(el => new Promise((resolve) => {
      const t = Number(el.currentTime) || 0;
      const paused = el.paused;
      let done = false;
      const finish = () => {
        if (done) return; done = true;
        try { el.currentTime = t; } catch (e) { /* ignore */ }
        if (!paused) { try { const pr = el.play(); if (pr && pr.catch) pr.catch(() => {}); } catch (e) { /* ignore */ } }
        resolve();
      };
      try { el.addEventListener('loadedmetadata', finish, { once: true }); } catch (e) { /* ignore */ }
      try { el.src = url; el.load(); } catch (e) { finish(); }
      global.setTimeout(finish, 8000);
    }))).then(() => {
      const ui = SE.ui;
      if (ui && ui.app && ui.app.player && typeof ui.app.player.seek === 'function') {
        try { ui.app.player.seek(ui.app.player.currentTime()); } catch (e) { /* ignore */ }
      }
      if (ui && ui.requestDraw) ui.requestDraw();
    });
  }

  function engineBase() {
    return SE.exporters && SE.exporters.engineBase ? String(SE.exporters.engineBase() || '').replace(/\/+$/, '') : '';
  }
  function headers(extra) {
    return SE.exporters && SE.exporters.engineHeaders ? SE.exporters.engineHeaders(extra) : Object.assign({}, extra || {});
  }

  let healthAt = 0, healthOk = false;
  async function engineReady(fetchImpl) {
    if (Date.now() - healthAt < 60000) return healthOk;
    healthAt = Date.now();
    const base = engineBase();
    const f = fetchImpl || global.fetch;
    if (!base || !f) { healthOk = false; return false; }
    try {
      const ctrl = global.AbortController ? new global.AbortController() : null;
      const timer = ctrl ? global.setTimeout(() => ctrl.abort(), 2500) : 0;
      const res = await f(base + '/health', { cache: 'no-store', headers: headers(), signal: ctrl ? ctrl.signal : undefined });
      if (timer) global.clearTimeout(timer);
      const info = res && res.ok ? await res.json() : {};
      healthOk = !!(info && info.features && info.features.proxy && info.features.proxy.installed);
    } catch (e) { healthOk = false; }
    return healthOk;
  }

  /* 사본을 받아 프리뷰에 붙인다. opts: { height, fetch } */
  async function make(item, opts) {
    const o = opts || {};
    if (!item || item.kind !== 'video') throw new Error('영상만 프리뷰 사본을 만들 수 있습니다.');
    if (!item.file) throw new Error('원본 파일이 없습니다 — 미디어를 다시 추가해 주세요.');
    if (item.proxy && item.proxy.state === 'making') return status(item);
    const base = engineBase();
    if (!base) throw new Error('렌더 엔진이 없어 프리뷰 사본을 만들 수 없습니다.');
    const height = HEIGHTS.includes(Number(o.height)) ? Number(o.height) : prefs().height;
    const f = o.fetch || global.fetch;
    item.proxy = { state: 'making', height };
    emit();
    try {
      if (!SE.exporters || !SE.exporters.uploadFile) throw new Error('업로드 모듈을 찾지 못했습니다.');
      const ctx = { bytes: 0, cached: 0, cachedBytes: 0, parts: 0, totalBytes: item.file.size || 0 };
      const mediaId = await SE.exporters.uploadFile(base, item.file, ctx);
      const res = await f(base + '/preview/proxy', {
        method: 'POST', headers: headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ mediaId, height }),
      });
      const type = String((res.headers && res.headers.get && res.headers.get('content-type')) || '');
      if (/json/i.test(type) || !res.ok) {
        let data = {};
        try { data = await res.json(); } catch (e) { data = {}; }
        if (res.ok && data.skipped) { item.proxy = { state: 'skipped', height }; emit(); return status(item); }
        throw new Error(data.error || ('프리뷰 사본 실패 (HTTP ' + res.status + ')'));
      }
      const blob = await res.blob();
      if (!blob || !blob.size) throw new Error('프리뷰 사본이 비었습니다.');
      const w = Number(res.headers.get('x-proxy-width')) || 0;
      const h = Number(res.headers.get('x-proxy-height')) || 0;
      const url = global.URL.createObjectURL(blob);
      if (item.proxyUrl && item.proxyUrl !== url) { try { global.URL.revokeObjectURL(item.proxyUrl); } catch (e) { /* ignore */ } }
      item.originalUrl = item.originalUrl || item.url;
      item.proxyUrl = url;
      item.proxy = { state: 'ready', height, width: w, pxHeight: h, bytes: blob.size, active: true };
      await retarget(item, url);
      emit();
      return status(item);
    } catch (err) {
      item.proxy = { state: 'error', height, error: (err && err.message) || String(err) };
      emit();
      throw err;
    }
  }

  /* 원본으로 보기 / 다시 사본으로 */
  async function setActive(item, on) {
    if (!item || !item.proxyUrl || !item.originalUrl) return false;
    await retarget(item, on ? item.proxyUrl : item.originalUrl);
    item.proxy = Object.assign({}, item.proxy, { active: !!on });
    emit();
    return true;
  }

  function drop(item) {
    if (!item || !item.proxyUrl) { if (item) item.proxy = null; return Promise.resolve(); }
    const url = item.proxyUrl;
    return retarget(item, item.originalUrl || item.url).then(() => {
      try { global.URL.revokeObjectURL(url); } catch (e) { /* ignore */ }
      item.proxyUrl = '';
      item.proxy = null;
      emit();
    });
  }

  function items(lib) {
    const L = lib || SE.library;
    return L && L.items ? Array.from(L.items.values()) : [];
  }

  /* 브라우저 내보내기 동안 원본으로 — 끝나면 돌려놓을 함수를 준다 */
  async function useOriginals(lib) {
    const swapped = items(lib).filter(it => it.proxyUrl && it.originalUrl && it.url === it.proxyUrl);
    await Promise.all(swapped.map(it => retarget(it, it.originalUrl)));
    return async function restore() {
      await Promise.all(swapped.filter(it => it.proxyUrl && it.proxy && it.proxy.active !== false).map(it => retarget(it, it.proxyUrl)));
    };
  }

  function summary(lib) {
    const all = items(lib).filter(it => it.kind === 'video');
    const by = s => all.filter(it => it.proxy && it.proxy.state === s).length;
    return { videos: all.length, ready: by('ready'), making: by('making'), error: by('error'),
      candidates: all.filter(it => shouldProxy(it) && !it.proxy).length };
  }

  let listeners = new Set();
  function onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }
  function emit() { listeners.forEach(fn => { try { fn(); } catch (e) { /* ignore */ } }); }

  /* 자동: 보관함에 새로 준비된 큰 영상이 보이면 한 번씩 사본을 청한다 (엔진이 있을 때만) */
  let queue = Promise.resolve();
  const tried = new Set();
  function watch(lib) {
    if (!lib || !lib.onChange) return () => {};
    return lib.onChange(() => {
      const p = prefs();
      if (!p.auto) return;
      for (const it of items(lib)) {
        if (tried.has(it.id) || it.proxy || !shouldProxy(it, p)) continue;
        tried.add(it.id);
        queue = queue.then(async () => {
          if (!(await engineReady())) return;
          try { await make(it, { height: p.height }); } catch (e) { /* 상태에 남는다 */ }
        });
      }
    });
  }

  SE.proxy = {
    HEIGHTS, PREF_KEY, AUTO_SHORT_SIDE, AUTO_BITRATE, prefs, setPrefs, shouldProxy, status,
    make, setActive, drop, useOriginals, retarget, summary, onChange, watch, engineReady,
  };

  if (global.document && SE.library) watch(SE.library);
})(window);
