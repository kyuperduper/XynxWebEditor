/* ============================================================
   reframe.js — 자동 리프레임: 피사체를 따라가는 화면 맞춤 (v69)

   · 가로 영상(16:9)을 세로(9:16)로 바꾸면 가운데만 잘려 사람이 화면 밖으로 나가곤 한다.
     클립을 몇 장씩 뽑아 피사체(얼굴, 없으면 움직임·윤곽이 몰린 곳) 위치를 찾고,
     그 위치를 따라가는 팬 키프레임(x·y)을 만든다.
   · 키프레임은 기존 키프레임 경로를 그대로 쓰므로 프리뷰·브라우저 내보내기·FFmpeg 렌더가
     같은 화면을 낸다 (렌더 엔진은 손대지 않음).
   · 카메라 감독처럼 움직인다: 작은 흔들림은 무시(데드존), 천천히 따라가고(평활),
     너무 빨리 휙 돌지 않는다(최대 속도). 키프레임은 24개 한도에 맞춰 줄인다.
   · 얼굴 찾기는 브라우저의 FaceDetector(있을 때만)를 쓰고, 없으면 움직임·윤곽으로 찾는다.
     영상은 이 기기 안에서만 읽는다.
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});
  const S = SE.state;

  const MAX_KF = 24;
  const DEFAULTS = { deadZone: 0.06, smooth: 0.6, maxSpeed: 0.45, tolerance: 0.03 };

  function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }

  /* ---------- 한 장에서 피사체 중심 찾기 ---------- */

  /* 얼굴 상자(0~1 정규화)들의 중심 — 큰 얼굴이 더 끌어당긴다 */
  function faceCenter(faces) {
    let sw = 0, sx = 0, sy = 0;
    for (const f of faces || []) {
      const a = Math.max(1e-6, f.w * f.h);
      const w = Math.pow(a, 1.5);
      sx += (f.x + f.w / 2) * w;
      /* 얼굴은 위쪽 1/3 에 오도록 — 얼굴 중심보다 조금 아래를 화면 가운데로 */
      sy += (f.y + f.h * 0.9) * w;
      sw += w;
    }
    if (!sw) return null;
    return { cx: sx / sw, cy: sy / sw, conf: 1, by: 'face' };
  }

  /* 회색조 작은 그림(gray, w×h)과 이전 장(prev)으로 '볼 만한 곳'의 무게 중심을 낸다.
     움직임(이전 장과의 차이)과 윤곽(밝기 변화)을 합쳐 제곱으로 강조한다. */
  function saliencyCenter(gray, w, h, prev) {
    const n = w * h;
    const edge = new Float32Array(n);
    const motion = new Float32Array(n);
    let eSum = 0, mSum = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        const gx = x + 1 < w ? Math.abs(gray[i + 1] - gray[i]) : 0;
        const gy = y + 1 < h ? Math.abs(gray[i + w] - gray[i]) : 0;
        edge[i] = gx + gy;
        eSum += edge[i];
        if (prev) { motion[i] = Math.abs(gray[i] - prev[i]); mSum += motion[i]; }
      }
    }
    const eMean = eSum / n || 1;
    const mMean = mSum / n;
    const useMotion = prev && mMean > 1.5;      /* 카메라·피사체가 거의 안 움직이면 윤곽만 */
    let sw = 0, sx = 0, sy = 0, peak = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        let v = edge[i] / eMean;
        if (useMotion) v = v * 0.4 + (motion[i] / (mMean || 1)) * 1.6;
        v = v * v;
        sw += v; sx += (x + 0.5) * v; sy += (y + 0.5) * v;
        if (v > peak) peak = v;
      }
    }
    if (!sw) return { cx: 0.5, cy: 0.5, conf: 0, by: 'none' };
    /* 확신: 무게가 한곳에 몰릴수록 크다 (고르게 퍼진 화면은 0 에 가깝다) */
    const conf = clamp((peak / (sw / n)) / 40, 0, 1);
    return { cx: sx / sw / w, cy: sy / sw / h, conf, by: useMotion ? 'motion' : 'edge' };
  }

  /* samples: [{ t, gray, w, h, faces? }] (t 는 클립 로컬 초) → [{ t, cx, cy, conf, by }] */
  function analyze(samples) {
    const out = [];
    let prev = null;
    for (const s of samples || []) {
      const fc = s.faces && s.faces.length ? faceCenter(s.faces) : null;
      const c = fc || (s.gray ? saliencyCenter(s.gray, s.w, s.h, prev && prev.w === s.w ? prev.gray : null) : { cx: 0.5, cy: 0.5, conf: 0, by: 'none' });
      out.push({ t: s.t, cx: c.cx, cy: c.cy, conf: c.conf, by: c.by });
      if (s.gray) prev = s;
    }
    return out;
  }

  /* ---------- 경로 다듬기 ---------- */

  function median3(arr) {
    if (arr.length < 3) return arr.slice();
    return arr.map((v, i) => {
      if (i === 0 || i === arr.length - 1) return v;
      const w = [arr[i - 1], v, arr[i + 1]].sort((a, b) => a - b);
      return w[1];
    });
  }

  /* 데드존 + 평활 + 최대 속도. pts: [{t, v}] (v 는 0~1 화면 비율) */
  function camera(pts, opts) {
    const o = Object.assign({}, DEFAULTS, opts || {});
    if (!pts.length) return [];
    const vals = median3(pts.map(p => p.v));
    let pos = vals[0];
    let target = vals[0];
    const out = [{ t: pts[0].t, v: pos }];
    for (let i = 1; i < pts.length; i++) {
      const dt = Math.max(1e-3, pts[i].t - pts[i - 1].t);
      if (Math.abs(vals[i] - target) > o.deadZone) target = vals[i];
      const k = 1 - Math.exp(-dt / Math.max(0.05, o.smooth));
      let step = (target - pos) * k;
      const lim = o.maxSpeed * dt;
      step = clamp(step, -lim, lim);
      pos += step;
      out.push({ t: pts[i].t, v: pos });
    }
    return out;
  }

  /* Ramer–Douglas–Peucker — 모양을 지키며 점을 줄인다 */
  function rdp(pts, eps) {
    if (pts.length <= 2) return pts.slice();
    let idx = -1, dmax = 0;
    const a = pts[0], b = pts[pts.length - 1];
    for (let i = 1; i < pts.length - 1; i++) {
      const u = (pts[i].t - a.t) / Math.max(1e-9, b.t - a.t);
      const d = Math.abs(pts[i].v - (a.v + (b.v - a.v) * u));
      if (d > dmax) { dmax = d; idx = i; }
    }
    if (dmax <= eps) return [a, b];
    const left = rdp(pts.slice(0, idx + 1), eps);
    const right = rdp(pts.slice(idx), eps);
    return left.slice(0, -1).concat(right);
  }

  /* 두 축(x·y)을 함께 줄여 MAX_KF 개 안에 넣는다 */
  function simplify(px, py, tol) {
    let eps = tol;
    for (let tries = 0; tries < 12; tries++) {
      const keepT = new Set(rdp(px, eps).map(p => p.t).concat(rdp(py, eps).map(p => p.t)));
      if (keepT.size <= MAX_KF) {
        return px.map((p, i) => ({ t: p.t, x: p.v, y: py[i].v })).filter(p => keepT.has(p.t));
      }
      eps *= 1.6;
    }
    return [px[0], px[px.length - 1]].map((p, k) => ({ t: p.t, x: p.v, y: (k ? py[py.length - 1] : py[0]).v }));
  }

  /* ---------- 화면 비율 → 팬 값 ---------- */

  /* 원본 vw×vh 를 출력 ow×oh 에 cover+zoom 으로 채웠을 때, 원본의 cx(0~1)를 화면 가운데에 두는 panX.
     render-core computeCrop 의 ox = (ow-dw)/2 + panX·(dw-ow)/2 를 거꾸로 푼 식이다. */
  function panFor(center, vSize, oSize, zoom) {
    const base = Math.max(oSize.w / vSize.w, oSize.h / vSize.h) * (zoom || 1);
    const dw = vSize.w * base;
    const dh = vSize.h * base;
    const x = dw - oSize.w > 1 ? clamp(dw * (1 - 2 * center.cx) / (dw - oSize.w), -1, 1) : 0;
    const y = dh - oSize.h > 1 ? clamp(dh * (1 - 2 * center.cy) / (dh - oSize.h), -1, 1) : 0;
    return { x, y };
  }

  /* 움직일 여유가 있는지 (원본과 출력 비율이 같으면 리프레임할 것이 없다) */
  function hasSlack(vSize, oSize, zoom) {
    const base = Math.max(oSize.w / vSize.w, oSize.h / vSize.h) * (zoom || 1);
    return vSize.w * base - oSize.w > 2 || vSize.h * base - oSize.h > 2;
  }

  /* 분석 결과 → 키프레임. 확신이 낮은 장은 앞 위치를 이어 쓴다. */
  function plan(centers, vSize, oSize, clip, opts) {
    const o = Object.assign({}, DEFAULTS, opts || {});
    const zoom = (clip && clip.crop && clip.crop.zoom) || 1;
    const keepY = !!o.horizontalOnly;
    const list = (centers || []).filter(c => Number.isFinite(c.t)).sort((a, b) => a.t - b.t);
    if (!list.length) return [];
    let lastX = 0.5, lastY = 0.5;
    const xs = [], ys = [];
    for (const c of list) {
      if (c.conf >= 0.15 || c.by === 'face') { lastX = c.cx; lastY = c.cy; }
      xs.push({ t: c.t, v: lastX });
      ys.push({ t: c.t, v: lastY });
    }
    const camX = camera(xs, o);
    const camY = camera(ys, Object.assign({}, o, { deadZone: o.deadZone * 1.5 }));
    const panX = camX.map(p => ({ t: p.t, v: panFor({ cx: p.v, cy: 0.5 }, vSize, oSize, zoom).x }));
    const panY = camY.map(p => ({ t: p.t, v: keepY ? ((clip && clip.crop && clip.crop.panY) || 0) : panFor({ cx: 0.5, cy: p.v }, vSize, oSize, zoom).y }));
    const pts = simplify(panX, panY, o.tolerance);
    const opacity = 1;
    const kfs = pts.map(p => ({ t: p.t, x: p.x, y: p.y, scale: zoom, opacity }));
    const dur = S && S.clipDuration && clip ? S.clipDuration(clip) : (list[list.length - 1].t || 1);
    return S && S.normalizeKeyframes ? S.normalizeKeyframes(kfs, dur) : kfs;
  }

  /* ---------- 브라우저: 클립에서 그림 뽑기 ---------- */

  function waitEvent(el, name, ms) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { cleanup(); reject(new Error('영상을 읽는 데 시간이 너무 걸립니다')); }, ms || 8000);
      const ok = () => { cleanup(); resolve(); };
      const bad = () => { cleanup(); reject(new Error('영상을 열 수 없습니다')); };
      function cleanup() { clearTimeout(timer); el.removeEventListener(name, ok); el.removeEventListener('error', bad); }
      el.addEventListener(name, ok);
      el.addEventListener('error', bad);
    });
  }

  async function sampleClip(clip, opts) {
    const o = Object.assign({ every: 0.5, maxSamples: 48, width: 64, signal: null, onProgress: null }, opts || {});
    const lib = SE.library && SE.library.get(clip.mediaId);
    if (!lib || !lib.file) throw new Error('원본 파일이 없습니다 — 미디어를 다시 추가해 주세요.');
    const url = URL.createObjectURL(lib.file);
    const doc = global.document;
    const v = doc.createElement('video');
    v.muted = true; v.playsInline = true; v.preload = 'auto'; v.src = url;
    const detector = (typeof global.FaceDetector === 'function')
      ? (() => { try { return new global.FaceDetector({ fastMode: true, maxDetectedFaces: 4 }); } catch (e) { return null; } })()
      : null;
    try {
      await waitEvent(v, 'loadeddata', 10000);
      const vw = v.videoWidth || lib.width || 1920;
      const vh = v.videoHeight || lib.height || 1080;
      const w = o.width;
      const h = Math.max(8, Math.round(w * vh / vw));
      const small = doc.createElement('canvas');
      small.width = w; small.height = h;
      const sctx = small.getContext('2d', { willReadFrequently: true });
      const big = detector ? doc.createElement('canvas') : null;
      if (big) { big.width = 320; big.height = Math.round(320 * vh / vw); }
      const dur = S.clipDuration(clip);
      const step = Math.max(o.every, dur / o.maxSamples);
      const speed = clip.speed || 1;
      const samples = [];
      for (let t = 0; t <= dur + 1e-6; t += step) {
        if (o.signal && o.signal.aborted) throw new DOMException('canceled', 'AbortError');
        const src = Math.min(Math.max(0, clip.start + t * speed), Math.max(0, (v.duration || dur) - 0.05));
        if (Math.abs(v.currentTime - src) > 0.01) { v.currentTime = src; await waitEvent(v, 'seeked', 8000); }
        sctx.drawImage(v, 0, 0, w, h);
        const px = sctx.getImageData(0, 0, w, h).data;
        const gray = new Uint8Array(w * h);
        for (let i = 0, j = 0; j < gray.length; i += 4, j++) gray[j] = (px[i] * 77 + px[i + 1] * 150 + px[i + 2] * 29) >> 8;
        let faces = null;
        if (detector) {
          try {
            big.getContext('2d').drawImage(v, 0, 0, big.width, big.height);
            const found = await detector.detect(big);
            faces = found.map(f => ({ x: f.boundingBox.x / big.width, y: f.boundingBox.y / big.height, w: f.boundingBox.width / big.width, h: f.boundingBox.height / big.height }));
          } catch (e) { faces = null; }
        }
        samples.push({ t: Math.min(dur, t), gray, w, h, faces });
        if (o.onProgress) o.onProgress(Math.min(1, t / Math.max(0.01, dur)));
      }
      return { samples, vSize: { w: vw, h: vh }, faceApi: !!detector };
    } finally {
      try { v.removeAttribute('src'); v.load(); } catch (e) { /* ignore */ }
      URL.revokeObjectURL(url);
    }
  }

  /* 한 클립을 분석해 키프레임을 만든다 (적용은 부르는 쪽이 history 와 함께) */
  async function reframeClip(project, clip, opts) {
    if (!clip || clip.kind !== 'video') throw new Error('영상 클립만 자동 리프레임할 수 있습니다.');
    const oSize = { w: project.output.width, h: project.output.height };
    const lib = SE.library && SE.library.get(clip.mediaId);
    const guess = { w: (lib && lib.width) || 0, h: (lib && lib.height) || 0 };
    if (guess.w && guess.h && !hasSlack(guess, oSize, (clip.crop && clip.crop.zoom) || 1)) {
      return { keyframes: null, reason: '원본과 화면 비율이 같아 움직일 여유가 없습니다.' };
    }
    const got = await sampleClip(clip, opts);
    if (!hasSlack(got.vSize, oSize, (clip.crop && clip.crop.zoom) || 1)) {
      return { keyframes: null, reason: '원본과 화면 비율이 같아 움직일 여유가 없습니다.' };
    }
    const centers = analyze(got.samples);
    const keyframes = plan(centers, got.vSize, oSize, clip, opts);
    return { keyframes, faceApi: got.faceApi, samples: got.samples.length, by: centers.some(c => c.by === 'face') ? 'face' : 'motion' };
  }

  SE.reframe = {
    DEFAULTS, MAX_KF,
    faceCenter, saliencyCenter, analyze, camera, rdp, simplify, panFor, hasSlack, plan,
    sampleClip, reframeClip,
  };
})(window);
