/* ============================================================
   render-core.js — 프레임 그리기 (프리뷰 = 내보내기 공통)
   · 클립별 cover 크롭 + 줌/팬
   · 클립 사이 전환(페이드·디졸브·와이프) 블렌딩
   · 자유 좌표(x, y 정규화) 자막
   · 안전영역 가이드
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

  /* cover 로 채운 뒤 zoom/pan 을 적용한 결과 (웹·FFmpeg 공통 규칙) */
  function computeCrop(vw, vh, ow, oh, zoom, panX, panY) {
    if (!vw || !vh) return { dw: ow, dh: oh, cx: 0, cy: 0 };
    const base = Math.max(ow / vw, oh / vh);
    const scale = base * clamp(zoom || 1, 1, 8);
    const dw = Math.max(ow, even(vw * scale));
    const dh = Math.max(oh, even(vh * scale));
    const overX = dw - ow;
    const overY = dh - oh;
    let cx = even(overX / 2 - (panX || 0) * overX / 2);
    let cy = even(overY / 2 - (panY || 0) * overY / 2);
    cx = clamp(cx, 0, overX);
    cy = clamp(cy, 0, overY);
    return { dw, dh, cx, cy };
  }

  function sourceRect(vw, vh, ow, oh, crop) {
    return {
      sx: crop.cx * vw / crop.dw,
      sy: crop.cy * vh / crop.dh,
      sw: ow * vw / crop.dw,
      sh: oh * vh / crop.dh,
    };
  }

  /* ---------- 클립 프레임 ---------- */
  function frameSize(src) {
    if (!src) return { w: 0, h: 0 };
    if (src.naturalWidth !== undefined && src.tagName === 'IMG') return { w: src.naturalWidth, h: src.naturalHeight };
    return { w: src.videoWidth || 0, h: src.videoHeight || 0 };
  }

  function drawClipFrame(ctx, project, clip, src, W, H) {
    const size = frameSize(src);
    if (!src || !size.w || !size.h) return false;
    if (src.tagName === 'VIDEO' && src.readyState < 1) return false;
    const crop = (clip && clip.crop) || { zoom: 1, panX: 0, panY: 0 };
    const c = computeCrop(size.w, size.h, W, H, crop.zoom, crop.panX, crop.panY);
    const r = sourceRect(size.w, size.h, W, H, c);
    const f = (clip && clip.filter) || null;
    const filtered = !!(f && (f.preset !== 'none' || f.brightness !== 0 || f.contrast !== 1 || f.saturation !== 1));
    try {
      ctx.save();
      /* 색감: FFmpeg eq(brightness·contrast·saturation)와 같은 값을 Canvas 필터로 적용한다 */
      if (filtered && 'filter' in ctx) {
        const b = Math.max(0.01, 1 + (f.brightness || 0));
        ctx.filter = `brightness(${b.toFixed(3)}) contrast(${(f.contrast || 1).toFixed(3)}) saturate(${(f.saturation === 0 ? 0 : (f.saturation || 1)).toFixed(3)})`;
      }
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(src, r.sx, r.sy, r.sw, r.sh, 0, 0, W, H);
      ctx.restore();
      return true;
    } catch (e) {
      try { ctx.restore(); } catch (e2) { /* ignore */ }
      return false;
    }
  }

  function fillBackground(ctx, W, H) {
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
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

  /* 전환 프레임: 나가는 클립(a)과 들어오는 클립(b)을 progress 만큼 섞는다 */
  function drawTransitionFrame(ctx, project, map, srcA, srcB, W, H) {
    const tr = map.transition;
    const p = clamp(tr.progress, 0, 1);
    const clipA = map.clip;
    const clipB = tr.nextClip;
    const hasA = !!srcA;
    const hasB = !!srcB;

    if (tr.type === 'fade') {
      if (p < 0.5 || !hasB) {
        if (hasA) drawClipFrame(ctx, project, clipA, srcA, W, H); else drawPlaceholder(ctx, W, H);
        fillBlack(ctx, W, H, Math.min(1, p * 2));
      } else {
        drawClipFrame(ctx, project, clipB, srcB, W, H);
        fillBlack(ctx, W, H, Math.max(0, (1 - p) * 2));
      }
      return;
    }

    if (hasA) drawClipFrame(ctx, project, clipA, srcA, W, H); else drawPlaceholder(ctx, W, H);
    if (!hasB) return;

    if (tr.type === 'wipeleft') {
      const w = Math.round(W * p);
      if (w <= 0) return;
      ctx.save();
      ctx.beginPath();
      ctx.rect(W - w, 0, w, H);
      ctx.clip();
      drawClipFrame(ctx, project, clipB, srcB, W, H);
      ctx.restore();
      return;
    }

    /* dissolve */
    ctx.save();
    ctx.globalAlpha = p;
    drawClipFrame(ctx, project, clipB, srcB, W, H);
    ctx.restore();
  }

  /* ---------- 자막 ---------- */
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

  function fontFor(sub, size) {
    return `${sub.bold ? '800' : '500'} ${size}px "Pretendard","Apple SD Gothic Neo","Malgun Gothic","Noto Sans KR",sans-serif`;
  }

  /* 자막 한 개의 배치(줄·박스)를 계산한다 — 그리기와 프리뷰 직접 조작이 함께 쓴다 */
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

  function drawSubtitle(ctx, sub, W, H, layout) {
    if (!String(sub.text || '').trim()) return;
    const L = layout || layoutSubtitle(ctx, sub, W, H);
    ctx.save();
    ctx.font = fontFor(sub, L.size);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    if (sub.background === 'box') {
      ctx.fillStyle = hexToRgba(sub.bgColor, sub.bgOpacity);
      roundRect(ctx, L.box.x, L.box.y, L.box.w, L.box.h, L.size * 0.18);
      ctx.fill();
    }

    L.lines.forEach((line, i) => {
      const y = L.top + L.lineHeight * i + L.lineHeight / 2;
      if (sub.background === 'outline') {
        ctx.lineWidth = Math.max(2, L.size * 0.12);
        ctx.strokeStyle = hexToRgba(sub.bgColor, 0.9);
        ctx.lineJoin = 'round';
        ctx.miterLimit = 2;
        ctx.strokeText(line, L.cx, y);
      }
      ctx.fillStyle = sub.color;
      ctx.fillText(line, L.cx, y);
    });
    ctx.restore();
  }

  /* ---------- 안전영역 ---------- */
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

  /* ---------- 한 프레임 ---------- */
  /* opts.getSource(clip) → <video>/<img> 또는 null
     opts.guides, opts.hideSubtitles, opts.placeholder */
  function drawFrame(ctx, project, t, opts) {
    opts = opts || {};
    const W = ctx.canvas.width, H = ctx.canvas.height;
    const getSource = opts.getSource || function () { return null; };
    fillBackground(ctx, W, H);

    const map = SE.state.mapOutputTime(project, t);
    if (!map.clip) {
      drawPlaceholder(ctx, W, H, opts.placeholder);
    } else if (map.transition && map.transition.type !== 'none') {
      drawTransitionFrame(ctx, project, map, getSource(map.clip), getSource(map.transition.nextClip), W, H);
    } else if (!drawClipFrame(ctx, project, map.clip, getSource(map.clip), W, H)) {
      drawPlaceholder(ctx, W, H, '이 클립의 미디어를 다시 열 수 없습니다');
    }

    if (!opts.hideSubtitles) {
      for (const sub of SE.state.activeSubtitles(project, t)) drawSubtitle(ctx, sub, W, H);
    }
    if (opts.guides) drawSafeZone(ctx, W, H);
    return map;
  }

  SE.render = {
    SAFE_ZONES, safeZoneFor, designScale,
    computeCrop, sourceRect, frameSize,
    drawFrame, drawClipFrame, drawTransitionFrame, drawSubtitle, drawSafeZone,
    layoutSubtitle, wrapLines, hexToRgba, fillBackground, drawPlaceholder,
  };
})(window);
