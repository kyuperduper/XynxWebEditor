/* ============================================================
   render-core.js — 프레임 그리기 (프리뷰 = 내보내기 공통)
   · 클립별 cover 크롭 + 줌/팬 + 키프레임 보간
   · 클립 사이 전환(페이드·디졸브·와이프) 블렌딩
   · 비주얼 이펙트 8종 (비네트·블러·글리치·그레인·흔들림·레트로·거울)
   · 크로마키 (픽셀 키잉)
   · PIP 오버레이 (사진/영상 · 위치·크기·투명도·키프레임)
   · 자막 애니메이션 (페이드·팝·슬라이드·타이핑)
   local/render.py 의 compute_crop·자막 좌표 규칙과 같은 결과를 낸다.
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});

  const SAFE_ZONES = {
    '9:16': { top: 150, bottom: 420, left: 48, right: 180, labels: { top: '상단 UI', bottom: '하단 캡션 · UI', side: '우측 버튼' } },
    '4:5': { top: 110, bottom: 210, left: 48, right: 48, labels: { top: '상단 여백', bottom: '하단 캡션 영역', side: '우측 여백' } },
    '1:1': { top: 100, bottom: 170, left: 48, right: 48, labels: { top: '상단 여백', bottom: '하단 캡션 영역', side: '우측 여백' } },
    '16:9': { top: 80, bottom: 150, left: 60, right: 60, labels: { top: '상단 여백', bottom: '하단 자막 · UI', side: '우측 여백' } },
  };

  function designScale(W, H) {
    const short = Math.min(W || 0, H || 0);
    return short > 0 ? short / 1080 : 1;
  }
  function aspectIdOf(W, H) {
    return (SE.state && SE.state.aspectByRatio) ? SE.state.aspectByRatio(W, H) : '';
  }
  function safeZoneFor(W, H) {
    const id = aspectIdOf(W, H);
    if (SAFE_ZONES[id]) return Object.assign({ id }, SAFE_ZONES[id]);
    const s = designScale(W, H);
    return {
      id: '',
      top: Math.round(150 * s), bottom: Math.round(420 * s),
      left: Math.round(48 * s), right: Math.round(180 * s),
      labels: SAFE_ZONES['9:16'].labels,
    };
  }
  function even(n) { const r = Math.round(n); return r % 2 === 0 ? r : r + 1; }
  function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }
  function rnd(n) { return Math.round(n); }
  function num(v, def) {
    const n = typeof v === 'number' ? v : parseFloat(v);
    return Number.isFinite(n) ? n : def;
  }

  /* 화면 맞춤 줌 허용 범위 — 1 미만(축소)도 허용해 화면보다 작게 줄여 자유롭게 배치한다.
     local/render.py 의 CROP_ZOOM_MIN·CROP_ZOOM_MAX 와 같은 값이어야 한다. */
  const CROP_ZOOM_MIN = 0.2;
  const CROP_ZOOM_MAX = 4;

  /* ---------------------------------------------------------------- 보간 품질
     재생 중에는 매 프레임 1080p/4K 를 화면 크기로 줄여 그리므로 이중선형('low')이면 충분하다.
     한 장을 오래 보는 일시정지·스크럽, 그리고 결과물인 내보내기에서는 'high' 로 되돌린다.
     drawFrame({playing:true|false}) 이 모드를 정하고, drawClipFrame·drawLayerItem 이 따른다. */
  let smoothing = 'high';
  function setSmoothing(q) { smoothing = (q === 'low') ? 'low' : 'high'; return smoothing; }
  function smoothingQuality() { return smoothing; }

  /* cover 로 채운 뒤 zoom/pan 을 적용한 결과 (웹·FFmpeg 공통 규칙)
     · dw·dh: 원본을 확대/축소한 크기(출력 픽셀) — zoom<1 이면 화면보다 작아진다
     · ox·oy: 그 그림을 놓을 위치(출력 좌상단 기준, 음수면 화면 밖으로 나간 부분)
       확대(>=화면)면 남는 부분이 화면 밖으로 나가고(크롭), 축소(<화면)면 화면 가운데에 놓인다.
     · cx·cy: 확대일 때 잘라낸 기준점(축소면 0) — 예전 필드와 호환 */
  function computeCrop(vw, vh, ow, oh, zoom, panX, panY) {
    if (!vw || !vh) return { dw: ow, dh: oh, ox: 0, oy: 0, cx: 0, cy: 0 };
    const base = Math.max(ow / vw, oh / vh);
    const scale = base * clamp(zoom || 1, CROP_ZOOM_MIN, CROP_ZOOM_MAX);
    const dw = Math.max(2, even(vw * scale));
    const dh = Math.max(2, even(vh * scale));
    /* 팬으로 움직일 수 있는 최대 거리 — 확대면 잘려 나가는 쪽, 축소면 화면 안 여백 */
    const moveX = Math.abs(dw - ow) / 2;
    const moveY = Math.abs(dh - oh) / 2;
    const px = clamp(panX || 0, -1, 1);
    const py = clamp(panY || 0, -1, 1);
    const ox = rnd((ow - dw) / 2 + px * moveX);
    const oy = rnd((oh - dh) / 2 + py * moveY);
    const cx = dw > ow ? clamp(-ox, 0, dw - ow) : 0;
    const cy = dh > oh ? clamp(-oy, 0, dh - oh) : 0;
    return { dw, dh, ox, oy, cx, cy };
  }

  /* 예전 이름(호환) — 잘라 그릴 원본 영역 */
  function sourceRect(vw, vh, ow, oh, crop) {
    return {
      sx: crop.cx * vw / crop.dw,
      sy: crop.cy * vh / crop.dh,
      sw: ow * vw / crop.dw,
      sh: oh * vh / crop.dh,
    };
  }

  /* 클립이 화면에 실제로 그려지는 사각형 (선택 바운딩 박스 · 히트 테스트용) */
  function clipRect(clip, W, H, local, src) {
    const size = frameSize(src);
    if (!size.w || !size.h) return null;
    const m = clipMotion(clip, local);
    const c = computeCrop(size.w, size.h, W, H, m.zoom, m.panX, m.panY);
    return { x: c.ox, y: c.oy, w: c.dw, h: c.dh, zoom: m.zoom };
  }

  /* 페이드 인/아웃 → 화면 알파 (0~1). local 은 클립 로컬 초, dur 은 클립 길이(초) */
  function fadeAlpha(clip, local, dur) {
    if (!clip) return 1;
    const d = Math.max(0.0001, dur !== undefined
      ? dur
      : ((SE.state && SE.state.clipDuration) ? SE.state.clipDuration(clip) : 0.0001));
    const t = clamp(local || 0, 0, d);
    /* 클립보다 긴 페이드는 클립 길이로 자른다 — FFmpeg fade=d=min(fade, 길이) 와 같다 */
    const fi = Math.min(d, Math.max(0, Number(clip.fadeIn) || 0));
    const fo = Math.min(d, Math.max(0, Number(clip.fadeOut) || 0));
    let a = 1;
    if (fi > 0 && t < fi) a = Math.min(a, clamp(t / fi, 0, 1));
    if (fo > 0 && d - t < fo) a = Math.min(a, clamp((d - t) / fo, 0, 1));
    return clamp(a, 0, 1);
  }

  function frameSize(src) {
    if (!src) return { w: 0, h: 0 };
    if (src.naturalWidth !== undefined && src.tagName === 'IMG') return { w: src.naturalWidth, h: src.naturalHeight };
    return { w: src.videoWidth || 0, h: src.videoHeight || 0 };
  }

  /* ---------------------------------------------------------------- 스크래치 */
  /* 이펙트·크로마키는 한 장의 임시 캔버스를 거쳐 합성한다 (매 프레임 재사용) */
  const SC = { a: null, b: null, k: null, m: null, L: null };
  function scratch(which, W, H) {
    let c = SC[which];
    if (!c) {
      c = global.document.createElement('canvas');
      SC[which] = c;
    }
    if (c.width !== W) c.width = W;
    if (c.height !== H) c.height = H;
    return c;
  }
  function scratchCtx(which, W, H) {
    const c = scratch(which, W, H);
    /* 'k' 만 픽셀 읽기(크로마키)용 — 나머지는 GPU 가속 캔버스로 그린다 */
    const ctx = c.getContext('2d', which === 'k' ? { willReadFrequently: true } : { alpha: true });
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.filter = 'none';
    ctx.clearRect(0, 0, W, H);
    return { canvas: c, ctx };
  }

  function hexToRgb(hex) {
    const h = String(hex || '#000000').replace('#', '');
    return [parseInt(h.slice(0, 2), 16) || 0, parseInt(h.slice(2, 4), 16) || 0, parseInt(h.slice(4, 6), 16) || 0];
  }

  /* ---------------------------------------------------------------- 홀드 프레임 */
  /* 클립 경계에서 다음 <video> 가 아직 그릴 수 없는 동안(seeking·readyState<2) 미완성 프레임이나
     플레이스홀더 대신 직전에 정상으로 그려 둔 프레임을 유지한다 — 1프레임 검정/튐/비율 풀림 방지.
     정상(readyState>=2 이고 seeking 아님)으로 그린 프레임만 홀드 캔버스에 담는다. */
  const HOLD = { canvas: null, ctx: null, valid: false, project: null };

  /* 이 소스를 지금 그려도 온전한 한 장이 나오는가 (이미지는 늘 그렇다) */
  function sourceDrawable(src) {
    if (!src) return false;
    if (src.tagName === 'VIDEO') return src.readyState >= 2 && !src.seeking;
    return true;
  }

  /* 프로젝트가 비었거나 비율/해상도가 바뀌면 홀드를 버린다 */
  function resetHold() { HOLD.valid = false; HOLD.project = null; }

  function holdInfo() {
    return {
      valid: !!HOLD.valid,
      width: HOLD.canvas ? HOLD.canvas.width : 0,
      height: HOLD.canvas ? HOLD.canvas.height : 0,
    };
  }

  /* 방금 그린 한 프레임을 홀드 캔버스에 복사한다 (V1 클립을 그린 직후) */
  function captureHold(ctx, project, W, H) {
    try {
      if (!HOLD.canvas) {
        HOLD.canvas = global.document.createElement('canvas');
        HOLD.ctx = HOLD.canvas.getContext('2d');
      }
      if (HOLD.canvas.width !== W || HOLD.canvas.height !== H) {
        HOLD.canvas.width = W;
        HOLD.canvas.height = H;
        HOLD.valid = false;
      }
      const hc = HOLD.ctx;
      hc.setTransform(1, 0, 0, 1, 0, 0);
      hc.globalAlpha = 1;
      hc.globalCompositeOperation = 'source-over';
      hc.filter = 'none';
      hc.clearRect(0, 0, W, H);
      hc.drawImage(ctx.canvas, 0, 0);
      HOLD.valid = true;
      HOLD.project = project;
      return true;
    } catch (e) {
      resetHold();
      return false;
    }
  }

  /* 홀드해 둔 프레임을 화면에 그린다 — 없거나 다른 프로젝트·다른 해상도면 false */
  function drawHold(ctx, project, W, H) {
    if (!HOLD.valid || !HOLD.canvas || HOLD.project !== project) return false;
    if (HOLD.canvas.width !== W || HOLD.canvas.height !== H) return false;
    try {
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
      ctx.filter = 'none';
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(HOLD.canvas, 0, 0);
      ctx.restore();
      return true;
    } catch (e) {
      return false;
    }
  }

  /* V1 클립 한 장 — 그릴 수 없으면 홀드 프레임으로 대신한다.
     돌려주는 값: 'drawn'(정상) · 'held'(직전 프레임 유지) · 'nosrc'(미디어 없음) · 'none'(아직 준비 전)·
     미디어가 없으면 'nosrc' 에서만 플레이스홀더 안내를 띄운다 (준비 중에는 배경만 남긴다). */
  function drawMainClip(ctx, project, clip, src, W, H, local) {
    if (!src) {
      resetHold();
      return 'nosrc';
    }
    if (sourceDrawable(src) && drawClipLayer(ctx, project, clip, src, W, H, local)) {
      captureHold(ctx, project, W, H);
      return 'drawn';
    }
    return drawHold(ctx, project, W, H) ? 'held' : 'none';
  }

  /* ---------------------------------------------------------------- 클립 프레임 */
  function clipMotion(clip, local) {
    const crop = (clip && clip.crop) || { zoom: 1, panX: 0, panY: 0 };
    const kf = (SE.state && SE.state.keyframeAt) ? SE.state.keyframeAt(clip && clip.keyframes, local || 0) : null;
    const opacity = (clip && clip.opacity === undefined ? 1 : clip.opacity) * (kf ? kf.opacity : 1);
    return {
      zoom: kf ? kf.scale : crop.zoom,
      panX: kf ? kf.x : crop.panX,
      panY: kf ? kf.y : crop.panY,
      opacity: clamp(opacity, 0, 1),
      keyed: !!kf,
      /* 화면 회전(도) — 키프레임과 무관한 기본 변환. 프리뷰·브라우저 내보내기·FFmpeg 가 같은 값 */
      rotation: (SE.state && SE.state.rotationOf) ? SE.state.rotationOf(clip) : clamp(Number(clip && clip.rotation) || 0, -180, 180),
    };
  }

  /* 캔버스 filter 문자열: 색감(eq 대응) + 블러/레트로 */
  function filterCss(clip) {
    const f = (clip && clip.filter) || null;
    const v = (clip && clip.visual) || { effect: 'none', intensity: 1 };
    const parts = [];
    if (f && (f.preset !== 'none' || f.brightness !== 0 || f.contrast !== 1 || f.saturation !== 1)) {
      const b = Math.max(0.01, 1 + (f.brightness || 0));
      parts.push(`brightness(${b.toFixed(3)}) contrast(${(f.contrast || 1).toFixed(3)}) saturate(${(f.saturation === 0 ? 0 : (f.saturation || 1)).toFixed(3)})`);
    }
    const k = clamp(v.intensity || 1, 0, 2);
    if (v.effect === 'blur') parts.push(`blur(${(7 * k).toFixed(2)}px)`);
    if (v.effect === 'retro') parts.push('sepia(0.45) contrast(1.08) saturate(0.86) brightness(0.98)');
    return parts.join(' ');
  }

  function drawClipFrame(ctx, project, clip, src, W, H, local, alphaMul, noFade) {
    const size = frameSize(src);
    if (!src || !size.w || !size.h) return false;
    if (src.tagName === 'VIDEO' && src.readyState < 1) return false;
    const m = clipMotion(clip, local);
    const c = computeCrop(size.w, size.h, W, H, m.zoom, m.panX, m.panY);
    const visual = (clip && clip.visual) || { effect: 'none' };
    /* 화면 페이드 인/아웃 — 소리 afade 와 같은 곡선. 겹쳐 그리는 경로(크로마키·누끼·이펙트)는
       임시 캔버스에 알파를 굽지 않고 합성 단계(drawClipLayer)에서 곱한다(noFade). */
    const fade = noFade ? 1 : fadeAlpha(clip, local);
    /* v61 — 겹쳐 그리는 호출자(디졸브)의 globalAlpha 를 덮어쓰지 않고 '곱한다'.
       예전에는 여기서 globalAlpha = m.opacity*fade 로 값을 덮어써, dissolve 가 건
       globalAlpha=p 가 사라져 들어오는 클립이 처음부터 100% 로 그려졌다(디졸브가 안 먹었다). */
    const outer = Number.isFinite(ctx.globalAlpha) ? ctx.globalAlpha : 1;
    try {
      ctx.save();
      const css = filterCss(clip);
      if (css && 'filter' in ctx) ctx.filter = css;
      ctx.globalAlpha = clamp(outer * m.opacity * (alphaMul === undefined ? 1 : alphaMul) * fade, 0, 1);
      if (visual.effect === 'shake') {
        const k = clamp(visual.intensity || 1, 0, 2);
        const t = local || 0;
        ctx.translate(Math.sin(t * 41.3) * 9 * k, Math.cos(t * 37.7) * 9 * k);
      }
      /* 화면 회전 — 캔버스(프레임) 중심을 축으로 시계 방향 +. 남는 모서리는 배경색이 비친다.
         (FFmpeg render.py 의 rotate=...:ow=iw:oh=ih 와 같은 규칙) */
      if (m.rotation) {
        ctx.translate(W / 2, H / 2);
        ctx.rotate(m.rotation * Math.PI / 180);
        ctx.translate(-W / 2, -H / 2);
      }
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = smoothing;
      /* 원본 전체를 확대/축소한 크기로 그 자리에 그린다 — 확대면 화면 밖으로 나가고,
         축소(zoom<1)면 화면 가운데(또는 팬 위치)에 작게 놓인다 (FFmpeg pad+crop 과 동일) */
      ctx.drawImage(src, 0, 0, size.w, size.h, c.ox, c.oy, c.dw, c.dh);
      ctx.restore();
      return true;
    } catch (e) {
      try { ctx.restore(); } catch (e2) { /* ignore */ }
      return false;
    }
  }

  /* ---------- 크로마키 (픽셀 키잉) ---------- */
  /* similarity: 0.01~1 → 키 색과의 거리 허용치 · blend: 경계 부드러움 */
  function applyChromaKey(canvas, W, H, chroma) {
    if (!chroma || !chroma.enabled) return;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    let img;
    try { img = ctx.getImageData(0, 0, W, H); } catch (e) { return; }
    const d = img.data;
    const [kr, kg, kb] = hexToRgb(chroma.color);
    const thr = clamp(chroma.similarity, 0.01, 1) * 441.67;
    const outer = thr * (1 + clamp(chroma.blend, 0, 1) * 1.5);
    const t2 = thr * thr;
    const o2 = outer * outer;
    const span = Math.max(1e-3, o2 - t2);
    for (let i = 0; i < d.length; i += 4) {
      const dr = d[i] - kr, dg = d[i + 1] - kg, db = d[i + 2] - kb;
      const dist2 = dr * dr + dg * dg + db * db;
      if (dist2 <= t2) { d[i + 3] = 0; continue; }
      if (dist2 < o2) {
        const a = (dist2 - t2) / span;
        d[i + 3] = Math.round(d[i + 3] * a);
        /* 키 색 번짐(spill) 억제 */
        const spill = 1 - a;
        d[i] = Math.round(d[i] * (1 - spill * 0.35));
        d[i + 1] = Math.round(d[i + 1] * (1 - spill * 0.5));
        d[i + 2] = Math.round(d[i + 2] * (1 - spill * 0.35));
      }
    }
    ctx.putImageData(img, 0, 0);
  }

  /* ---------- 이펙트 오버레이 ---------- */
  let grainCanvas = null;
  function grainLayer(ctx, W, H, intensity) {
    if (!grainCanvas) {
      const c = global.document.createElement('canvas');
      c.width = 128; c.height = 128;
      const g = c.getContext('2d');
      const img = g.createImageData(128, 128);
      let s = 1234567;
      for (let i = 0; i < img.data.length; i += 4) {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
        const v = 96 + (s % 64);
        img.data[i] = v; img.data[i + 1] = v; img.data[i + 2] = v; img.data[i + 3] = 255;
      }
      g.putImageData(img, 0, 0);
      grainCanvas = c;
    }
    const pat = ctx.createPattern(grainCanvas, 'repeat');
    if (!pat) return;
    ctx.save();
    ctx.globalAlpha = clamp(0.22 * intensity, 0, 0.6);
    ctx.globalCompositeOperation = 'overlay';
    ctx.fillStyle = pat;
    ctx.fillRect(0, 0, W, H);
    ctx.restore();
  }

  function vignetteLayer(ctx, W, H, intensity) {
    const g = ctx.createRadialGradient(W / 2, H / 2, Math.min(W, H) * 0.32, W / 2, H / 2, Math.max(W, H) * 0.72);
    g.addColorStop(0, 'rgba(0,0,0,0)');
    g.addColorStop(0.62, `rgba(0,0,0,${(0.16 * intensity).toFixed(3)})`);
    g.addColorStop(1, `rgba(0,0,0,${Math.min(0.92, 0.78 * intensity).toFixed(3)})`);
    ctx.save();
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);
    ctx.restore();
  }

  function scanlines(ctx, W, H, intensity) {
    ctx.save();
    ctx.globalAlpha = clamp(0.10 * intensity, 0, 0.3);
    ctx.fillStyle = '#000000';
    const step = Math.max(2, Math.round(H / 360));
    for (let y = 0; y < H; y += step * 2) ctx.fillRect(0, y, W, step);
    ctx.restore();
  }

  /* RGB 시프트: 빨강은 왼쪽, 파랑은 오른쪽으로 어긋나게 겹친다 (절반 해상도로 처리해 가볍게) */
  function glitchLayer(ctx, baseCanvas, W, H, t, intensity) {
    const k = clamp(intensity, 0, 2);
    const dx = (5 + 4 * Math.sin((t || 0) * 7.3)) * k;
    const hw = Math.max(2, Math.round(W / 2));
    const hh = Math.max(2, Math.round(H / 2));
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.globalAlpha = 0.42 + 0.12 * Math.sin((t || 0) * 3.1);
    for (const [tint, ox] of [['#ff2d2d', -dx], ['#2d6bff', dx]]) {
      const { canvas, ctx: c2 } = scratchCtx('b', hw, hh);
      c2.globalCompositeOperation = 'source-over';
      c2.drawImage(baseCanvas, 0, 0, hw, hh);
      c2.globalCompositeOperation = 'multiply';
      c2.fillStyle = tint;
      c2.fillRect(0, 0, hw, hh);
      ctx.drawImage(canvas, ox, 0, W, H);
    }
    ctx.restore();
    /* 가로 조각 흔들림 (2줄만 — 캔버스 자기 복사는 비싸서 최소로) */
    ctx.save();
    for (let i = 0; i < 2; i++) {
      const y = ((Math.sin((t || 0) * 11 + i * 3.1) * 0.5 + 0.5) * (H - 20)) | 0;
      const h = Math.max(2, Math.round(H * 0.018));
      const off = Math.sin((t || 0) * 17 + i) * 26 * k;
      try { ctx.drawImage(baseCanvas, 0, y, W, h, off, y, W, h); } catch (e) { /* ignore */ }
    }
    ctx.restore();
  }

  /* 좌우 거울: 왼쪽 절반을 오른쪽에 뒤집어 그린다 */
  function mirrorCanvas(canvas, W, H) {
    const { canvas: tmp, ctx: tc } = scratchCtx('b', W, H);
    tc.drawImage(canvas, 0, 0);
    const ctx = canvas.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.filter = 'none';
    ctx.clearRect(0, 0, W, H);
    const half = Math.round(W / 2);
    ctx.drawImage(tmp, 0, 0, half, H, 0, 0, half, H);
    ctx.save();
    ctx.translate(W, 0);
    ctx.scale(-1, 1);
    ctx.drawImage(tmp, 0, 0, half, H, 0, 0, half, H);
    ctx.restore();
  }

  /* 한 클립 레이어(이펙트·크로마키·누끼 포함)를 그린다 */
  function drawClipLayer(ctx, project, clip, src, W, H, local, alphaMul) {
    if (!clip || !src) return false;
    const v = (clip.visual) || { effect: 'none', intensity: 1 };
    const needKey = !!(clip.chroma && clip.chroma.enabled);
    const bg = clip.bgRemove || null;
    const wantBg = !!(bg && bg.enabled && bg.mode !== 'original');
    const mask = wantBg && SE.segment ? SE.segment.maskFor(clip.mediaId, src, local, { image: clip.kind === 'image' }) : null;
    const needScratch = needKey || v.effect === 'glitch' || v.effect === 'mirror' || !!mask;
    /* 페이드 인/아웃(화면) — 소리 afade 와 같은 곡선. 겸쳐 그리는 경로(크로마키·누끼·이펙트)에서도
       합성 알파에 똑같이 곱해진다 (내보내기 FFmpeg fade=t=in/out 과 일치). */
    const fade = fadeAlpha(clip, local);
    const outer = Number.isFinite(ctx.globalAlpha) ? ctx.globalAlpha : 1;
    const base = (alphaMul === undefined ? 1 : alphaMul) * fade;
    if (!needScratch) {
      const ok = drawClipFrame(ctx, project, clip, src, W, H, local, alphaMul);
      if (ok) postEffects(ctx, W, H, v, local);
      return ok;
    }
    const { canvas, ctx: c2 } = scratchCtx(needKey ? 'k' : 'a', W, H);
    const ok = drawClipFrame(c2, project, clip, src, W, H, local, 1, true);
    if (!ok) return false;
    if (v.effect === 'mirror') mirrorCanvas(canvas, W, H);
    if (needKey) applyChromaKey(canvas, W, H, clip.chroma);
    const a = clamp(outer * base, 0, 1);
    if (mask) {
      drawRemovedBackground(ctx, project, clip, canvas, mask, W, H, local, a, bg);
    } else {
      ctx.save();
      ctx.globalAlpha = a;
      ctx.drawImage(canvas, 0, 0);
      ctx.restore();
    }
    if (v.effect === 'glitch') glitchLayer(ctx, canvas, W, H, local || 0, v.intensity);
    postEffects(ctx, W, H, v, local, true);
    return true;
  }

  /* 누끼: 배경(단색/블러) + 마스크로 오린 전경 */
  function drawRemovedBackground(ctx, project, clip, fgCanvas, mask, W, H, local, alphaMul, bg) {
    const m = clipMotion(clip, local);
    if (bg.mode === 'solid') {
      ctx.save();
      ctx.globalAlpha = alphaMul;
      ctx.globalCompositeOperation = 'source-over';
      ctx.filter = 'none';
      ctx.fillStyle = bg.color || '#101014';
      ctx.fillRect(0, 0, W, H);
      ctx.restore();
    } else {
      const strength = clamp(bg.feather === undefined ? 0.35 : bg.feather, 0, 1);
      const px = 8 + 46 * strength;
      ctx.save();
      ctx.globalAlpha = alphaMul;
      try { ctx.filter = `blur(${px.toFixed(1)}px) brightness(0.94)`; } catch (e) { /* ignore */ }
      const over = 1.06;
      ctx.drawImage(fgCanvas, -(W * (over - 1)) / 2, -(H * (over - 1)) / 2, W * over, H * over);
      ctx.restore();
    }
    /* 전경에 마스크를 씌운 뒤 위에 얹는다 */
    const { ctx: mc } = scratchCtx('m', W, H);
    const size = { w: mask.w || mask.canvas.width, h: mask.h || mask.canvas.height };
    const crop = computeCrop(size.w, size.h, W, H, m.zoom, m.panX, m.panY);
    mc.globalCompositeOperation = 'source-over';
    mc.drawImage(mask.canvas, 0, 0, size.w, size.h, crop.ox, crop.oy, crop.dw, crop.dh);
    const fg = fgCanvas.getContext('2d');
    fg.save();
    fg.setTransform(1, 0, 0, 1, 0, 0);
    fg.globalAlpha = 1;
    fg.filter = 'none';
    fg.globalCompositeOperation = 'destination-in';
    fg.drawImage(mc.canvas, 0, 0);
    fg.restore();
    ctx.save();
    ctx.globalAlpha = alphaMul;
    ctx.filter = 'none';
    ctx.drawImage(fgCanvas, 0, 0);
    ctx.restore();
  }

  function postEffects(ctx, W, H, v, local, skipGlitch) {
    if (!v || v.effect === 'none') return;
    const k = clamp(v.intensity || 1, 0, 2);
    if (v.effect === 'vignette') vignetteLayer(ctx, W, H, k);
    else if (v.effect === 'grain') grainLayer(ctx, W, H, k);
    else if (v.effect === 'retro') { vignetteLayer(ctx, W, H, k * 0.75); scanlines(ctx, W, H, k); }
    else if (v.effect === 'glitch' && !skipGlitch) { /* 스크래치 경로에서 처리 */ }
  }

  function fillBackground(ctx, W, H) {
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.filter = 'none';
    ctx.fillStyle = '#05070b';
    ctx.fillRect(0, 0, W, H);
    ctx.restore();
  }

  function fillBlack(ctx, W, H, alpha) {
    if (alpha <= 0) return;
    ctx.save();
    ctx.globalAlpha = clamp(alpha, 0, 1);
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, W, H);
    ctx.restore();
  }

  function drawPlaceholder(ctx, W, H, text) {
    const g = ctx.createLinearGradient(0, 0, W, H);
    g.addColorStop(0, '#151b2a');
    g.addColorStop(1, '#0b0f18');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);
    const s = designScale(W, H);
    ctx.fillStyle = 'rgba(255,255,255,0.34)';
    ctx.font = `600 ${Math.round(40 * s)}px "Pretendard","Apple SD Gothic Neo","Malgun Gothic",sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text || '미디어를 추가하세요', W / 2, H / 2);
  }

  /* ---------------------------------------------------------------- 모션 카드 (v63)
     미디어 없이 배경·글자로만 그리는 장면. 그리는 규칙은 web/js/motion.js 가 갖고 있고,
     local/motion.py(FFmpeg)가 같은 기하식으로 프레임을 만든다. */
  function isMotionClip(clip) { return !!(clip && clip.kind === 'motion'); }

  function drawMotionClip(ctx, project, clip, W, H, local, alphaMul) {
    if (!SE.motion || !SE.motion.drawCard) return false;
    const card = (SE.state && SE.state.motionOf) ? (SE.state.motionOf(clip) || clip.motion) : clip.motion;
    if (!card) return false;
    const dur = (SE.state && SE.state.clipDuration) ? SE.state.clipDuration(clip) : undefined;
    /* 클립 페이드 인/아웃은 화면 전체 알파에 곱한다 (영상 클립과 같은 곡선) */
    const fade = fadeAlpha(clip, local, dur);
    const outer = Number.isFinite(ctx.globalAlpha) ? ctx.globalAlpha : 1;
    const a = clamp(outer * fade * (alphaMul === undefined ? 1 : alphaMul), 0, 1);
    return SE.motion.drawCard(ctx, card, W, H, local, { alpha: a, duration: dur });
  }

  /* 한 쪽(나가는/들어오는) 클립 그리기 — 모션 카드는 미디어가 없어도 그린다 */
  function drawSideClip(ctx, project, clip, src, W, H, local, alphaMul) {
    if (isMotionClip(clip)) return drawMotionClip(ctx, project, clip, W, H, local, alphaMul);
    return drawClipLayer(ctx, project, clip, src, W, H, local, alphaMul);
  }

  /* 전환 프레임: 나가는 클립(from)과 들어오는 클립(to)을 progress 만큼 섞는다.
     v62 — 전환은 클립 경계 양쪽 td/2 씩에 걸친다. 두 클립은 각자의 소스 시각
     (fromElTime / toElTime, 여유 핸들·정지 프레임 포함)으로 이미 <video> 가 맞춰져 있으므로
     여기서는 그 프레임을 progress 비율로 섞기만 한다. 같은 그림이 이어지는 경계(identity)는
     섞을 것이 없어 호출되지 않는다. */
  function drawTransitionFrame(ctx, project, map, srcA, srcB, W, H) {
    const tr = map.transition;
    const p = clamp(tr.progress, 0, 1);
    const clipA = tr.fromClip || map.clip;
    const clipB = tr.toClip || tr.nextClip;
    const localA = tr.fromLocal === undefined ? tr.from && tr.from.local : tr.fromLocal;
    const localB = tr.toLocal === undefined ? tr.nextLocal : tr.toLocal;
    /* 들어오는/나가는 <video> 가 아직 준비되지 않았으면(seeking·readyState<2) 미완성 프레임을 그리지 않는다.
       모션 카드는 미디어가 필요 없다 */
    const hasA = isMotionClip(clipA) || sourceDrawable(srcA);
    const hasB = isMotionClip(clipB) || sourceDrawable(srcB);
    const drawA = () => {
      if (hasA) drawSideClip(ctx, project, clipA, srcA, W, H, localA);
      else if (!drawHold(ctx, project, W, H)) drawPlaceholder(ctx, W, H);
    };

    if (tr.type === 'fade') {
      if (p < 0.5 || !hasB) {
        drawA();
        fillBlack(ctx, W, H, Math.min(1, p * 2));
      } else {
        drawSideClip(ctx, project, clipB, srcB, W, H, localB);
        fillBlack(ctx, W, H, Math.max(0, (1 - p) * 2));
      }
      return;
    }

    drawA();
    if (!hasB) return;

    if (tr.type === 'wipeleft') {
      const w = Math.round(W * p);
      if (w <= 0) return;
      ctx.save();
      ctx.beginPath();
      ctx.rect(W - w, 0, w, H);
      ctx.clip();
      drawSideClip(ctx, project, clipB, srcB, W, H, localB);
      ctx.restore();
      return;
    }

    /* dissolve */
    ctx.save();
    ctx.globalAlpha = p;
    drawSideClip(ctx, project, clipB, srcB, W, H, localB);
    ctx.restore();
  }

  /* ---------------------------------------------------------------- v3 비디오 레이어 */
  /* 자유 비디오 트랙 아이템: scale=1·가운데면 전체 프레임, 아니면 프레임을 그 크기로 줄여 얹는다.
     색감·이펙트·크로마키·누끼는 클립과 똑같은 경로(drawClipLayer)를 쓴다. */
  /* 레이어가 화면에 놓이는 사각형 — size 는 원본 {w,h}. 모르면 출력 비율로 대신한다. */
  function layerRectOf(item, W, H, size) {
    const scale = clamp(SE.state.num(item && item.scale, 1), 0.05, 3);
    const x = SE.state.num(item && item.x, 0.5);
    const y = SE.state.num(item && item.y, 0.5);
    const ratio = (size && size.w > 0 && size.h > 0) ? size.h / size.w : (H / W);
    const w = Math.max(8, W * scale);
    const h = Math.max(8, w * ratio);
    return { x: x * W - w / 2, y: y * H - h / 2, w, h, scale, full: Math.abs(scale - 1) < 0.002 && Math.abs(x - 0.5) < 0.002 && Math.abs(y - 0.5) < 0.002 };
  }

  function layerRect(item, W, H, src) {
    return layerRectOf(item, W, H, frameSize(src));
  }

  /* ---------------------------------------------------------------- 오클루전 컬링
     '위 레이어가 아래를 완전히 가리는가'. 화면 전체를 불투명하게 덮는 레이어 뒤의
     V1 클립·하위 V2 레이어는 그리지도, <video> 를 돌리지도 않는다 (디코더·drawImage 절약).
     DOM 을 건드리지 않는 순수 판정 — 단위 테스트가 그대로 부른다.
       · 숨긴 트랙 · 미디어 없음 → 덮지 않는다
       · 크로마키 · 누끼 마스크 · 원형/모서리 마스크 · 흔들림 · 회전 → 가장자리가 비칠 수 있다
       · blendMode 가 기본(normal/source-over)이 아니면 아래가 섞인다
       · 최종 알파(불투명도 × 페이드 × 키프레임) < 0.999 → 아래가 비친다
       · 크롭 줌·키프레임 scale < 1 → 화면보다 작게 그려져 여백이 생긴다
       · layerRect 가 화면 밖으로 0.5px 도 남기지 않아야 한다 */
  function layerOpaqueCover(layer, W, H, size) {
    if (!layer || !(W > 0) || !(H > 0)) return false;
    const item = layer.item;
    const track = layer.track;
    if (!item || !item.mediaId) return false;
    if (track && track.hidden) return false;
    if (item.chroma && item.chroma.enabled) return false;
    const bg = item.bgRemove;
    if (bg && bg.enabled && bg.mode !== 'original') return false;
    const blend = String(item.blendMode || item.blend || 'normal');
    if (blend && blend !== 'normal' && blend !== 'source-over') return false;
    if (num(item.cornerRadius, 0) > 0 || num(item.roundMask, 0) > 0) return false;
    if (item.mask && item.mask.enabled) return false;
    if ((item.visual || {}).effect === 'shake') return false;
    if (Math.abs(num(item.rotation, num(item.rotate, 0))) > 0.0001) return false;
    const local = clamp(layer.local || 0, 0, 1e6);
    const motion = clipMotion(item, local);
    const dur = (SE.state && SE.state.clipDuration) ? SE.state.clipDuration(item) : undefined;
    const alpha = clamp(motion.opacity, 0, 1) * fadeAlpha(item, local, dur);
    if (alpha < 0.999) return false;
    if (motion.zoom < 0.999) return false;
    let sz = size;
    if (!(sz && sz.w > 0 && sz.h > 0)) {
      const iw = num(item.width, 0);
      const ih = num(item.height, 0);
      /* 원본 비율을 모르면 '덮는다'고 단정하지 않는다 (세로 원본이 가로 화면을 다 덮지 못할 수 있다) */
      if (!(iw > 0 && ih > 0)) return false;
      sz = { w: iw, h: ih };
    }
    const r = layerRectOf(item, W, H, sz);
    return r.x <= 0.5 && r.y <= 0.5 && r.x + r.w >= W - 0.5 && r.y + r.h >= H - 0.5;
  }

  /* 가장 위쪽의 불투명 덮음 레이어 인덱스 (없으면 -1).
     sizeOf(layer) → {w,h} · null(원본 메타로 판단) · false(지금 그릴 수 없어 덮지 않음) */
  function opaqueCoverIndex(layers, W, H, sizeOf) {
    const list = layers || [];
    for (let i = list.length - 1; i >= 0; i--) {
      let sz = null;
      if (sizeOf) {
        sz = sizeOf(list[i]);
        if (sz === false) continue;
      }
      if (layerOpaqueCover(list[i], W, H, sz)) return i;
    }
    return -1;
  }

  /* 이 시각의 오클루전 상태 — player.js 가 가려진 V1/하위 레이어의 <video> 를 쉬게 하는 데 쓴다.
     반환 { coverIndex, layers, hidden:Set(item), skipV1 } */
  function occlusionAt(project, t, W, H, sizeOf) {
    const layers = (SE.state && SE.state.videoLayers) ? SE.state.videoLayers(project, t) : [];
    const coverIndex = (W > 0 && H > 0) ? opaqueCoverIndex(layers, W, H, sizeOf) : -1;
    const hidden = new Set();
    if (coverIndex >= 0) {
      for (let i = 0; i < coverIndex; i++) hidden.add(layers[i].item);
    }
    return { coverIndex, layers, hidden, skipV1: coverIndex >= 0 };
  }

  function drawLayerItem(ctx, project, item, src, W, H, local, alphaMul) {
    if (!item || !src) return false;
    const r = layerRect(item, W, H, src);
    if (r.full) return drawClipLayer(ctx, project, item, src, W, H, local, alphaMul);
    const size = frameSize(src);
    if (!size.w || !size.h) return false;
    if (src.tagName === 'VIDEO' && src.readyState < 1) return false;
    const { canvas, ctx: c2 } = scratchCtx('L', W, H);
    const ok = drawClipLayer(c2, project, item, src, W, H, local, 1);
    if (!ok) return false;
    ctx.save();
    /* 페이드·불투명도는 drawClipLayer 가 임시 캐버스에 이미 반영했다 */
    ctx.globalAlpha = clamp(alphaMul === undefined ? 1 : alphaMul, 0, 1);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = smoothing;
    ctx.drawImage(canvas, r.x, r.y, r.w, r.h);
    ctx.restore();
    return true;
  }

  /* ---------------------------------------------------------------- PIP */
  function pipMotion(pip, local) {
    const kf = (SE.state && SE.state.keyframeAt) ? SE.state.keyframeAt(pip.keyframes, local) : null;
    return {
      scale: clamp(pip.scale * (kf ? kf.scale : 1), 0.02, 3),
      x: clamp(pip.x + (kf ? kf.x * 0.5 : 0), -0.5, 1.5),
      y: clamp(pip.y + (kf ? kf.y * 0.5 : 0), -0.5, 1.5),
      opacity: clamp(pip.opacity * (kf ? kf.opacity : 1), 0, 1),
    };
  }

  function pipRect(pip, W, H, src, t) {
    const size = frameSize(src);
    const m = pipMotion(pip, Math.max(0, (t === undefined ? pip.start : t) - pip.start));
    const w = Math.max(8, W * m.scale);
    const ratio = (size.w > 0 && size.h > 0) ? size.h / size.w : (H / W);
    const h = Math.max(8, w * ratio);
    return { x: m.x * W - w / 2, y: m.y * H - h / 2, w, h, opacity: m.opacity, scaled: m.scale };
  }

  function drawPips(ctx, project, t, getPipSource) {
    const list = (SE.state && SE.state.activePips) ? SE.state.activePips(project, t) : [];
    for (const pip of list) {
      const src = getPipSource ? getPipSource(pip) : null;
      if (!src) continue;
      const size = frameSize(src);
      if (!size.w || !size.h) continue;
      if (src.tagName === 'VIDEO' && src.readyState < 1) continue;
      const r = pipRect(pip, ctx.canvas.width, ctx.canvas.height, src, t);
      const bg = pip.bgRemove || null;
      const wantBg = !!(bg && bg.enabled && bg.mode !== 'original');
      const mask = wantBg && SE.segment
        ? SE.segment.maskFor(pip.mediaId, src, Math.max(0, t - pip.start), { image: pip.kind === 'image' })
        : null;
      ctx.save();
      ctx.globalAlpha = r.opacity;
      /* PIP 회전 — PIP 상자(pipRect)의 중심을 축으로 시계 방향 + (render.py _pip_stage 와 같다) */
      const prot = (SE.state && SE.state.rotationOf) ? SE.state.rotationOf(pip) : 0;
      if (prot) {
        ctx.translate(r.x + r.w / 2, r.y + r.h / 2);
        ctx.rotate(prot * Math.PI / 180);
        ctx.translate(-(r.x + r.w / 2), -(r.y + r.h / 2));
      }
      if (pip.chroma && pip.chroma.enabled || mask) {
        /* PIP 크로마키/누끼: PIP 크기의 임시 캔버스에서 처리한다 (최대 720px) */
        const cw = Math.round(Math.min(720, r.w));
        const chh = Math.round(cw * (r.h / Math.max(1, r.w)));
        const { canvas, ctx: c2 } = scratchCtx(mask ? 'a' : 'k', cw, chh);
        c2.drawImage(src, 0, 0, cw, chh);
        if (pip.chroma && pip.chroma.enabled) applyChromaKey(canvas, cw, chh, pip.chroma);
        if (mask) {
          if (bg.mode === 'solid') {
            ctx.fillStyle = bg.color || '#101014';
            ctx.fillRect(r.x, r.y, r.w, r.h);
          } else {
            const strength = clamp(bg.feather === undefined ? 0.35 : bg.feather, 0, 1);
            ctx.save();
            try { ctx.filter = `blur(${(6 + 26 * strength).toFixed(1)}px) brightness(0.94)`; } catch (e) { /* ignore */ }
            ctx.drawImage(src, r.x - r.w * 0.03, r.y - r.h * 0.03, r.w * 1.06, r.h * 1.06);
            ctx.restore();
          }
          const { canvas: mc, ctx: m2 } = scratchCtx('m', cw, chh);
          m2.drawImage(mask.canvas, 0, 0, cw, chh);
          c2.save();
          c2.setTransform(1, 0, 0, 1, 0, 0);
          c2.globalAlpha = 1;
          c2.filter = 'none';
          c2.globalCompositeOperation = 'destination-in';
          c2.drawImage(mc, 0, 0);
          c2.restore();
        }
        ctx.drawImage(canvas, r.x, r.y, r.w, r.h);
      } else {
        ctx.drawImage(src, r.x, r.y, r.w, r.h);
      }
      ctx.restore();
    }
  }

  /* ---------------------------------------------------------------- 자막 */
  function wrapLines(ctx, text, maxWidth) {
    const out = [];
    for (const paragraph of String(text).split('\n')) {
      if (!paragraph) { out.push(''); continue; }
      let line = '';
      for (const ch of paragraph) {
        const test = line + ch;
        if (ctx.measureText(test).width > maxWidth && line) { out.push(line); line = ch; }
        else line = test;
      }
      out.push(line);
    }
    return out;
  }

  function roundRect(ctx, x, y, w, h, r) {
    const rr = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y, x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x, y + h, rr);
    ctx.arcTo(x, y + h, x, y, rr);
    ctx.arcTo(x, y, x + w, y, rr);
    ctx.closePath();
  }

  function hexToRgba(hex, alpha) {
    const h = String(hex || '#000000').replace('#', '');
    const r = parseInt(h.slice(0, 2), 16) || 0;
    const g = parseInt(h.slice(2, 4), 16) || 0;
    const b = parseInt(h.slice(4, 6), 16) || 0;
    return `rgba(${r},${g},${b},${alpha})`;
  }

  const FONT_FALLBACK = '"Pretendard","Apple SD Gothic Neo","Malgun Gothic","Noto Sans KR",sans-serif';
  function fontFor(sub, size) {
    const fam = (SE.state && SE.state.subFont) ? SE.state.subFont(sub.fontFamily).css : FONT_FALLBACK;
    return `${sub.bold ? '800' : '500'} ${size}px ${fam}`;
  }

  /* v69 — 줄마다 원문에서 몇 번째 글자부터인지 (wrapLines 는 글자를 빼거나 더하지 않는다) */
  function lineOffsets(text, lines) {
    const out = [];
    const paras = String(text || '').split('\n');
    let li = 0;
    let base = 0;
    for (const para of paras) {
      let off = 0;
      if (!para) { if (li < lines.length) { out.push(base); li += 1; } base += 1; continue; }
      while (off < para.length && li < lines.length) {
        out.push(base + off);
        off += lines[li].length || 1;
        li += 1;
      }
      base += para.length + 1;
    }
    while (out.length < lines.length) out.push(base);
    return out;
  }

  /* 강조할 낱말이 걸친 줄 조각들 [{line, from, to}] (from/to 는 줄 안 글자 위치) */
  function highlightSpans(text, lines, word) {
    if (!word) return [];
    const offs = lineOffsets(text, lines);
    const spans = [];
    lines.forEach((line, i) => {
      const a = offs[i];
      const b = a + line.length;
      const from = Math.max(word.a, a);
      const to = Math.min(word.b, b);
      if (to > from) spans.push({ line: i, from: from - a, to: to - a });
    });
    return spans;
  }

  function layoutSubtitle(ctx, sub, W, H) {
    const scale = designScale(W, H);
    const size = sub.fontSize * scale;
    ctx.save();
    ctx.font = fontFor(sub, size);
    const maxWidth = W * 0.86;
    const lines = wrapLines(ctx, sub.text, maxWidth);
    let widest = 0;
    for (const l of lines) widest = Math.max(widest, ctx.measureText(l).width);
    ctx.restore();
    const lineHeight = size * 1.28;
    const padX = size * 0.34;
    const padY = size * 0.16;
    const blockW = widest + padX * 2;
    const blockH = lines.length * lineHeight + padY * 2;
    const cx = clamp((sub.x !== undefined ? sub.x : 0.5) * W, blockW / 2, W - blockW / 2);
    const cy = clamp((sub.y !== undefined ? sub.y : 0.82) * H, blockH / 2, H - blockH / 2);
    return {
      scale, size, lines, lineHeight, padX, padY,
      cx, cy, blockW, blockH,
      box: { x: cx - blockW / 2, y: cy - blockH / 2, w: blockW, h: blockH },
      top: cy - blockH / 2 + padY,
    };
  }

  /* 자막 애니메이션 상태 — 웹(캔버스)과 FFmpeg(ASS)가 같은 곡선을 쓴다 */
  function subtitleAnim(sub, t) {
    const anim = sub.anim || 'none';
    const dur = Math.max(0.12, (sub.end || 0) - (sub.start || 0));
    const local = clamp((t === undefined ? sub.start : t) - (sub.start || 0), 0, dur);
    const outAt = dur - local;
    const res = { alpha: 1, scale: 1, dy: 0, reveal: 1, caret: false, anim };
    if (anim === 'fade') {
      res.alpha = clamp(Math.min(local / 0.3, outAt / 0.24, 1), 0, 1);
    } else if (anim === 'pop') {
      const u = clamp(local / 0.32, 0, 1);
      res.alpha = clamp(local / 0.1, 0, 1);
      res.scale = u >= 1 ? 1 : (0.66 + 0.5 * Math.sin(Math.PI * Math.min(1, u * 1.08)));
    } else if (anim === 'slideUp') {
      const u = clamp(local / 0.3, 0, 1);
      res.alpha = clamp(Math.min(local / 0.24, outAt / 0.2, 1), 0, 1);
      res.dy = (1 - u) * 0.055;
    } else if (anim === 'typewriter') {
      const chars = String(sub.text || '').length;
      const per = Math.max(0.012, Math.min(0.055, (dur * 0.55) / Math.max(1, chars)));
      res.reveal = clamp(Math.floor(local / per) + 1, 0, chars);
      res.caret = res.reveal < chars;
    }
    return res;
  }

  function drawSubtitle(ctx, sub, W, H, layout, t) {
    if (!String(sub.text || '').trim()) return;
    const st = subtitleAnim(sub, t);
    if (st.alpha <= 0.004) return;
    /* v61 — 자막 페이드 인/아웃(초). 애니메이션 알파에 곱해 프리뷰와 내보내기가 같은 곡선을 쓴다.
       FFmpeg(local/render.py)은 ASS \fad(ms,ms) 로 같은 값을 건다. */
    const dur = Math.max(0.05, (sub.end || 0) - (sub.start || 0));
    const local = (t === undefined ? (sub.start || 0) : t) - (sub.start || 0);
    const fade = (SE.state && SE.state.fadeFactor)
      ? SE.state.fadeFactor(sub.fadeIn, sub.fadeOut, local, dur) : 1;
    const alpha = clamp(st.alpha * fade, 0, 1);
    if (alpha <= 0.004) return;
    let shown = sub;
    let L;
    if (st.anim === 'typewriter' && st.reveal < String(sub.text || '').length) {
      shown = Object.assign({}, sub, { text: String(sub.text).slice(0, st.reveal) + (st.caret ? '▌' : '') });
      L = layoutSubtitle(ctx, shown, W, H);
    } else {
      L = layout || layoutSubtitle(ctx, sub, W, H);
    }
    ctx.save();
    ctx.globalAlpha = alpha;
    const ox = L.cx, oy = L.cy + st.dy * H;
    if (st.scale !== 1) {
      ctx.translate(ox, oy);
      ctx.scale(st.scale, st.scale);
      ctx.translate(-ox, -oy);
    } else if (st.dy) {
      ctx.translate(0, st.dy * H);
    }
    ctx.font = fontFor(shown, L.size);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    if (shown.background === 'box') {
      ctx.fillStyle = hexToRgba(shown.bgColor, shown.bgOpacity);
      roundRect(ctx, L.box.x, L.box.y, L.box.w, L.box.h, L.size * 0.18);
      ctx.fill();
    }
    const lines = L.lines;
    /* v69 — 말하는 단어 강조 (타자기 효과 중에는 하지 않는다: 글이 아직 다 나오지 않았다) */
    let spans = [];
    if (shown === sub && sub.anim !== 'typewriter' && sub.hl && sub.hl !== 'none' && SE.state && SE.state.activeWordIndex) {
      const now = t === undefined ? (sub.start || 0) : t;
      const wi = SE.state.activeWordIndex(sub, now);
      if (wi >= 0) spans = highlightSpans(sub.text, lines, SE.state.wordTimings(sub)[wi]);
    }
    const spanAt = (i) => spans.filter(sp => sp.line === i);
    lines.forEach((line, i) => {
      const y = L.top + L.lineHeight * i + L.lineHeight / 2;
      const mine = spanAt(i);
      if (mine.length && sub.hl === 'box') {
        const full = ctx.measureText(line).width;
        const left = L.cx - full / 2;
        ctx.fillStyle = sub.hlColor || '#FFE14D';
        for (const sp of mine) {
          const x0 = left + ctx.measureText(line.slice(0, sp.from)).width;
          const w = ctx.measureText(line.slice(sp.from, sp.to)).width;
          const pad = L.size * 0.12;
          roundRect(ctx, x0 - pad, y - L.lineHeight / 2 + L.size * 0.06, w + pad * 2, L.lineHeight - L.size * 0.12, L.size * 0.14);
          ctx.fill();
        }
      }
      if (shown.background === 'outline') {
        ctx.lineWidth = Math.max(2, L.size * 0.12);
        ctx.strokeStyle = hexToRgba(shown.bgColor, 0.9);
        ctx.lineJoin = 'round';
        ctx.miterLimit = 2;
        ctx.strokeText(line, L.cx, y);
      }
      ctx.fillStyle = shown.color;
      ctx.fillText(line, L.cx, y);
      if (mine.length && sub.hl === 'color') {
        const full = ctx.measureText(line).width;
        const left = L.cx - full / 2;
        ctx.save();
        ctx.textAlign = 'left';
        ctx.fillStyle = sub.hlColor || '#FFE14D';
        for (const sp of mine) {
          const x0 = left + ctx.measureText(line.slice(0, sp.from)).width;
          ctx.fillText(line.slice(sp.from, sp.to), x0, y);
        }
        ctx.restore();
      }
    });
    ctx.restore();
  }

  /* ---------------------------------------------------------------- 안전영역 */
  function drawSafeZone(ctx, W, H) {
    const s = designScale(W, H);
    const zone = safeZoneFor(W, H);
    const z = { top: zone.top * s, bottom: zone.bottom * s, left: zone.left * s, right: zone.right * s };
    const x = z.left, y = z.top;
    const w = W - z.left - z.right;
    const h = H - z.top - z.bottom;
    ctx.save();
    ctx.fillStyle = 'rgba(0,0,0,0.32)';
    ctx.fillRect(0, 0, W, z.top);
    ctx.fillRect(0, H - z.bottom, W, z.bottom);
    ctx.fillRect(0, z.top, z.left, h);
    ctx.fillRect(W - z.right, z.top, z.right, h);

    ctx.strokeStyle = 'rgba(255,255,255,0.55)';
    ctx.lineWidth = 2 * s;
    ctx.setLineDash([12 * s, 9 * s]);
    ctx.strokeRect(x, y, w, h);
    ctx.setLineDash([]);

    ctx.fillStyle = 'rgba(255,255,255,0.6)';
    ctx.font = `700 ${20 * s}px "Pretendard","Apple SD Gothic Neo","Malgun Gothic",sans-serif`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText('안전 영역 ' + W + '×' + H + (zone.id ? ' · ' + zone.id : ''), x + 12 * s, y + 10 * s);

    const labels = zone.labels || SAFE_ZONES['9:16'].labels;
    ctx.font = `600 ${17 * s}px "Pretendard","Apple SD Gothic Neo","Malgun Gothic",sans-serif`;
    ctx.fillStyle = 'rgba(255,255,255,0.82)';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(labels.top, W / 2, z.top / 2);
    ctx.fillText(labels.bottom, W / 2, H - z.bottom / 2);

    ctx.save();
    ctx.translate(W - z.right / 2, H * 0.5);
    ctx.rotate(Math.PI / 2);
    ctx.fillText(labels.side, 0, 0);
    ctx.restore();

    ctx.strokeStyle = 'rgba(255,255,255,0.28)';
    ctx.lineWidth = 2 * s;
    ctx.beginPath();
    ctx.moveTo(W / 2 - 22 * s, H / 2); ctx.lineTo(W / 2 + 22 * s, H / 2);
    ctx.moveTo(W / 2, H / 2 - 22 * s); ctx.lineTo(W / 2, H / 2 + 22 * s);
    ctx.stroke();
    ctx.restore();
  }

  /* ---------------------------------------------------------------- 한 프레임 */
  function drawFrame(ctx, project, t, opts) {
    opts = opts || {};
    /* 재생 중에만 보간을 낮춘다 — 일시정지·스크럽·내보내기(playing 미지정)는 'high' */
    setSmoothing(opts.playing === true ? 'low' : 'high');
    const W = ctx.canvas.width, H = ctx.canvas.height;
    const getSource = opts.getSource || function () { return null; };
    const getPipSource = opts.getPipSource || getSource;
    fillBackground(ctx, W, H);

    const map = SE.state.mapOutputTime(project, t);
    const tracks = (SE.state.tracksOf ? SE.state.tracksOf(project, 'video') : []);
    const v1 = tracks.find(tr => tr.legacy === 'clips');
    const v1Hidden = !!(v1 && v1.hidden);
    const layers = SE.state.videoLayers ? SE.state.videoLayers(project, t) : [];
    /* 오클루전 컬링 — 위 레이어가 화면 전체를 불투명하게 덮으면 그 아래(V1·하위 V2)는 그리지 않는다.
       그릴 수 없는(원본 없음·준비 전) 레이어는 덮는 것으로 치지 않아 검은 화면이 생기지 않는다. */
    const coverIndex = opaqueCoverIndex(layers, W, H, function (layer) {
      const src = getSource(layer.item);
      const sz = frameSize(src);
      if (!src || !sz.w || !sz.h || !sourceDrawable(src)) return false;
      return sz;
    });
    if (coverIndex >= 0) {
      /* V1 이 가려졌다 — 홀드 프레임을 버려 나중에 다시 드러날 때 낡은 프레임이 새지 않게 한다 */
      resetHold();
    } else if (map.pastEnd || map.gap) {
      /* v59 — V1 이 끝나고 오디오·BGM·V2·자막만 남은 구간: 마지막 프레임을 붙잡지 않고 검은 배경만.
         v64 — V1 빈 공간(갭)도 같은 검정 + 무음. (V2 레이어·자막은 아래에서 그대로 얹힌다.
         FFmpeg 엔진과 같은 순수 검정 #000 으로 맞춘다) */
      resetHold();
      fillBlack(ctx, W, H, 1);
    } else if (!v1Hidden) {
      if (!map.clip) {
        resetHold();
        if (!layers.length) drawPlaceholder(ctx, W, H, opts.placeholder);
      } else if (map.transition && map.transition.type !== 'none' && !map.transition.identity) {
        const tr = map.transition;
        drawTransitionFrame(ctx, project, map,
          getSource(tr.fromClip || map.clip), getSource(tr.toClip || tr.nextClip), W, H);
      } else if (isMotionClip(map.clip)) {
        /* v63 — 모션 카드: 미디어 대신 배경·글자를 직접 그린다 */
        drawMotionClip(ctx, project, map.clip, W, H, map.local);
        captureHold(ctx, project, W, H);
      } else {
        const shown = drawMainClip(ctx, project, map.clip, getSource(map.clip), W, H, map.local);
        if (shown === 'nosrc' && !layers.length) {
          drawPlaceholder(ctx, W, H, '이 클립의 미디어를 다시 열 수 없습니다');
        }
      }
    } else {
      /* V1 을 숨겼으면 유지할 V1 프레임도 없다 — 다시 켰을 때 옛 프레임이 새지 않게 버린다 */
      resetHold();
    }

    /* V2, V3… — 아래에서 위로 합성 (덮는 레이어보다 아래는 건너뛴다) */
    for (let i = Math.max(0, coverIndex); i < layers.length; i++) {
      const layer = layers[i];
      drawLayerItem(ctx, project, layer.item, getSource(layer.item), W, H, layer.local);
    }

    drawPips(ctx, project, t, getPipSource);

    if (!opts.hideSubtitles) {
      for (const sub of SE.state.activeSubtitles(project, t)) drawSubtitle(ctx, sub, W, H, null, t);
    }
    if (opts.guides) drawSafeZone(ctx, W, H);
    return map;
  }

  SE.render = {
    SAFE_ZONES, safeZoneFor, designScale, CROP_ZOOM_MIN, CROP_ZOOM_MAX,
    computeCrop, sourceRect, clipRect, fadeAlpha, frameSize,
    drawFrame, drawClipFrame, drawClipLayer, drawTransitionFrame, drawSubtitle, drawSafeZone,
    drawMotionClip, drawSideClip, isMotionClip,
    layoutSubtitle, wrapLines, hexToRgba, fontFor, lineOffsets, highlightSpans, fillBackground, drawPlaceholder,
    applyChromaKey, drawPips, pipRect, pipMotion, subtitleAnim, clipMotion, filterCss,
    rotationOf: (item) => ((SE.state && SE.state.rotationOf) ? SE.state.rotationOf(item) : 0),
    drawLayerItem, layerRect, layerRectOf,
    layerOpaqueCover, opaqueCoverIndex, occlusionAt,
    setSmoothing, smoothingQuality,
    sourceDrawable, resetHold, holdInfo,
  };
})(window);
