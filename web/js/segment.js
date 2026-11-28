/* ============================================================
   segment.js — 브라우저 AI 누끼(사람 분리) 마스크
   MediaPipe Selfie Segmentation 을 CDN 에서 한 번만 불러와
   프리뷰 프레임의 전경 마스크(알파)를 만든다.

   · 네트워크/차단/미지원 환경: status='unavailable' + 안내 문구
     (편집은 계속되고, 내보내기는 로컬 엔진 rembg 로 처리)
   · 마스크는 120ms 간격으로만 새로 계산하고, 그 사이 프레임은
     최근 마스크를 재사용한다 (30fps 전체 추론은 너무 무겁다)
   · 이미지는 한 번만 계산해 캐시한다
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});

  const CDN = 'https://cdn.jsdelivr.net/npm/@mediapipe/selfie_segmentation@0.1.1675465747';
  const SCRIPT_SRC = CDN + '/selfie_segmentation.js';
  const MIN_INTERVAL = 120;   /* ms — 마스크 갱신 최소 간격 */
  const CACHE_LIMIT = 12;

  const state = {
    status: 'idle',        /* idle | loading | ready | unavailable */
    error: '',
    seg: null,
    loading: null,
    busy: false,
    lastAt: 0,
    pendingKey: '',
    maskCanvas: null,
    cache: new Map(),      /* key → {canvas, w, h, at} */
  };

  function sleep(ms) { return new Promise(r => global.setTimeout(r, ms)); }
  void sleep;

  function message() {
    if (state.status === 'ready') return '브라우저 AI 누끼 준비됨 (MediaPipe Selfie Segmentation)';
    if (state.status === 'loading') return 'AI 누끼 모델을 불러오는 중…';
    if (state.status === 'unavailable') {
      return state.error || '브라우저 AI 누끼를 불러오지 못했습니다 — 오프라인이거나 차단된 환경입니다. 내보낼 때는 로컬 엔진(rembg)이 처리합니다.';
    }
    return 'AI 누끼는 처음 켤 때 모델을 내려받습니다 (약 250KB).';
  }

  function ensure() {
    if (state.status === 'ready') return Promise.resolve(true);
    if (state.loading) return state.loading;
    state.status = 'loading';
    state.error = '';
    state.loading = new Promise((resolve) => {
      let settled = false;
      const done = (ok, err) => {
        if (settled) return;
        settled = true;
        state.loading = null;
        state.status = ok ? 'ready' : 'unavailable';
        state.error = ok ? '' : (err || '');
        resolve(ok);
        if (SE.ui && SE.ui.requestDraw) SE.ui.requestDraw();
      };
      const timer = global.setTimeout(() => {
        done(false, 'AI 누끼 모델 응답이 없습니다 (10초) — 네트워크를 확인하거나 로컬 엔진 rembg 를 쓰세요.');
      }, 10000);

      const boot = () => {
        try {
          const Seg = global.SelfieSegmentation;
          if (!Seg) { global.clearTimeout(timer); done(false, 'AI 누끼 스크립트를 읽지 못했습니다.'); return; }
          const seg = new Seg({ locateFile: (f) => CDN + '/' + f });
          seg.setOptions({ modelSelection: 1, selfieMode: false });
          seg.onResults((res) => { onResults(res); });
          state.seg = seg;
          Promise.resolve(seg.initialize()).then(() => {
            global.clearTimeout(timer);
            done(true, '');
          }).catch(() => {
            global.clearTimeout(timer);
            done(false, 'AI 누끼 모델 초기화에 실패했습니다.');
          });
        } catch (e) {
          global.clearTimeout(timer);
          done(false, 'AI 누끼 초기화 오류: ' + (e && e.message ? e.message : e));
        }
      };

      if (global.SelfieSegmentation) { boot(); return; }
      const existing = document.querySelector('script[data-seg]');
      if (existing) { existing.addEventListener('load', boot, { once: true }); return; }
      const s = document.createElement('script');
      s.src = SCRIPT_SRC;
      s.async = true;
      s.crossOrigin = 'anonymous';
      s.dataset.seg = '1';
      s.addEventListener('load', boot, { once: true });
      s.addEventListener('error', () => {
        global.clearTimeout(timer);
        done(false, 'AI 누끼 스크립트를 내려받지 못했습니다 (오프라인/차단). 내보낼 때는 로컬 엔진 rembg 가 처리합니다.');
      }, { once: true });
      document.head.appendChild(s);
    });
    return state.loading;
  }

  let resolvePending = null;

  function onResults(res) {
    try {
      const src = res && res.segmentationMask;
      if (!src) return;
      let c = state.maskCanvas;
      if (!c) { c = document.createElement('canvas'); state.maskCanvas = c; }
      const w = src.width || src.videoWidth || 256;
      const h = src.height || src.videoHeight || 256;
      if (c.width !== w) c.width = w;
      if (c.height !== h) c.height = h;
      const g = c.getContext('2d');
      g.clearRect(0, 0, w, h);
      g.drawImage(src, 0, 0, w, h);
      const key = state.pendingKey;
      if (key) {
        /* 캐시용 사본은 마스크 해상도 그대로 (작아서 저렴하다).
           밝기를 알파로 옮겨 어떤 브라우저에서도 destination-in 이 동작하게 한다. */
        const snap = document.createElement('canvas');
        snap.width = w; snap.height = h;
        const sg = snap.getContext('2d', { willReadFrequently: true });
        sg.drawImage(c, 0, 0);
        try {
          const im = sg.getImageData(0, 0, w, h);
          const d = im.data;
          for (let i = 0; i < d.length; i += 4) {
            const v = Math.max(d[i], d[i + 1], d[i + 2]);
            d[i] = 255; d[i + 1] = 255; d[i + 2] = 255; d[i + 3] = v;
          }
          sg.putImageData(im, 0, 0);
        } catch (e) { /* 픽셀 접근 불가 → 원본 마스크 사용 */ }
        state.cache.set(key, { canvas: snap, w, h, at: Date.now() });
        while (state.cache.size > CACHE_LIMIT) {
          const first = state.cache.keys().next().value;
          state.cache.delete(first);
        }
      }
    } catch (e) { /* ignore */ }
    state.busy = false;
    if (resolvePending) { const r = resolvePending; resolvePending = null; r(); }
    if (SE.ui && SE.ui.requestDraw) SE.ui.requestDraw();
  }

  function analyze(src, key) {
    if (state.status !== 'ready' || state.busy || !state.seg) return;
    const now = Date.now();
    if (now - state.lastAt < MIN_INTERVAL) return;
    state.lastAt = now;
    state.busy = true;
    state.pendingKey = key;
    try {
      const p = state.seg.send({ image: src });
      if (p && p.catch) p.catch(() => { state.busy = false; });
    } catch (e) {
      state.busy = false;
    }
  }

  function bucket(local) {
    return Math.round((local || 0) / 0.25); /* 0.25초 단위로 재사용 */
  }

  /* 클립/PIP 의 현재 프레임에 맞는 마스크. 없으면 null (그 프레임은 원본으로 그린다). */
  function maskFor(mediaId, src, local, opts) {
    if (!src) return null;
    const isImage = !!(opts && opts.image) || src.tagName === 'IMG';
    const key = String(mediaId || 'src') + '|' + (isImage ? 'img' : 'v' + bucket(local));
    const hit = state.cache.get(key);
    if (hit) return hit;
    if (isImage) {
      /* 이미지는 한 번만: 같은 mediaId 의 아무 캐시나 재사용 */
      const any = Array.from(state.cache.entries()).find(([k]) => k.startsWith(String(mediaId) + '|img'));
      if (any) return any[1];
    }
    if (state.status === 'idle') ensure();
    if (state.status === 'ready') analyze(src, key);
    return hit || null;
  }

  function status() { return state.status; }
  function info() {
    return { status: state.status, ready: state.status === 'ready', message: message() };
  }
  function debug() {
    return { status: state.status, busy: state.busy, masks: state.cache.size,
             keys: Array.from(state.cache.keys()).slice(0, 6), ready: state.status === 'ready' };
  }
  function reset() {
    state.cache.clear();
    state.lastAt = 0;
    state.pendingKey = '';
  }

  SE.segment = { ensure, maskFor, status, info, debug, reset, MIN_INTERVAL };
})(window);
