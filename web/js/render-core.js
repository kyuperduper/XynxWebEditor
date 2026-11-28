/* ============================================================
   render-core.js — 출력 비율별 프레임 그리기 (크롭 계산 / 자막 / 안전영역)
   프리뷰와 내보내기가 같은 함수를 쓴다.
   local/render.py 의 compute_crop · margins 와 같은 규칙을 사용한다.

   모든 길이값의 기준은 1080px(짧은 변): s = min(W,H) / 1080
   1080×1920 / 1080×1350 / 1080×1080 / 1920×1080 네 비율 모두 짧은 변이 1080 이므로
   자막 크기와 여백이 같은 '디자인 단위'로 유지된다.
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});

  /* 쇼츠/릴스 UI가 가리는 영역 (1080×1920 기준 px) — 9:16 기본값 */
  const SAFE_ZONE = { top: 150, bottom: 420, left: 48, right: 180 };

  /* 비율별 안전영역(1080px 짧은 변 기준 px)과 라벨 */
  const SAFE_ZONES = {
    '9:16': {
      top: 150, bottom: 420, left: 48, right: 180,
      labels: { top: '상단 UI', bottom: '하단 캡션 · UI', side: '우측 버튼' },
    },
    '4:5': {
      top: 110, bottom: 210, left: 48, right: 48,
      labels: { top: '상단 여백', bottom: '하단 캡션 영역', side: '우측 여백' },
    },
    '1:1': {
      top: 100, bottom: 170, left: 48, right: 48,
      labels: { top: '상단 여백', bottom: '하단 캡션 영역', side: '우측 여백' },
    },
    '16:9': {
      top: 80, bottom: 150, left: 60, right: 60,
      labels: { top: '상단 여백', bottom: '하단 자막 · UI', side: '우측 여백' },
    },
  };

  /* 1080px 짧은 변 기준 스케일 (모든 비율에서 자막·여백 비율을 같게) */
  function designScale(W, H) {
    const short = Math.min(W || 0, H || 0);
    return short > 0 ? short / 1080 : 1;
  }

  function aspectIdOf(W, H) {
    if (SE.state && SE.state.aspectByRatio) return SE.state.aspectByRatio(W, H);
    return '';
  }

  function safeZoneFor(W, H) {
    const id = aspectIdOf(W, H);
    if (SAFE_ZONES[id]) return { id: id, ...SAFE_ZONES[id] };
    /* 프리셋이 아닌 임의 해상도: 9:16 기준을 비례 축소해 쓴다 */
    const s = designScale(W, H);
    return {
      id: '',
      top: Math.round(SAFE_ZONE.top * s), bottom: Math.round(SAFE_ZONE.bottom * s),
      left: Math.round(SAFE_ZONE.left * s), right: Math.round(SAFE_ZONE.right * s),
      labels: SAFE_ZONES['9:16'].labels,
    };
  }

  function even(n) {
    const r = Math.round(n);
    return r % 2 === 0 ? r : r + 1;
  }

  function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

  /* cover 로 채운 뒤 zoom/pan 을 적용한 결과 (스케일된 크기 + 크롭 오프셋) */
  function computeCrop(vw, vh, ow, oh, zoom, panX, panY) {
    if (!vw || !vh) return { dw: ow, dh: oh, cx: 0, cy: 0 };
    const base = Math.max(ow / vw, oh / vh);
    const scale = base * clamp(zoom || 1, 1, 8);
    let dw = Math.max(ow, even(vw * scale));
    let dh = Math.max(oh, even(vh * scale));
    const overX = dw - ow;
    const overY = dh - oh;
    let cx = even(overX / 2 - (panX || 0) * overX / 2);
    let cy = even(overY / 2 - (panY || 0) * overY / 2);
    cx = clamp(cx, 0, overX);
    cy = clamp(cy, 0, overY);
    return { dw: dw, dh: dh, cx: cx, cy: cy };
  }

  /* 원본 영상에서 잘라낼 소스 사각형 */
  function sourceRect(vw, vh, ow, oh, crop) {
    return {
      sx: crop.cx * vw / crop.dw,
      sy: crop.cy * vh / crop.dh,
      sw: ow * vw / crop.dw,
      sh: oh * vh / crop.dh,
    };
  }

  /* ---------- 자막 ---------- */
  function fontStack(bold) {
    return (bold ? '800 ' : '500 ') +
      'var(--se-font, "Pretendard","Apple SD Gothic Neo","Malgun Gothic","Noto Sans KR",sans-serif)';
  }

  function wrapLines(ctx, text, maxWidth) {
    const out = [];
    for (const paragraph of String(text).split('\n')) {
      if (!paragraph) { out.push(''); continue; }
      let line = '';
      for (const ch of paragraph) {
        const test = line + ch;
        if (ctx.measureText(test).width > maxWidth && line) {
          out.push(line);
          line = ch;
        } else {
          line = test;
        }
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

  function drawSubtitle(ctx, sub, W, H) {
    const scale = designScale(W, H);
    const size = sub.fontSize * scale;
    const lineHeight = size * 1.28;
    const maxWidth = W * 0.84;

    ctx.save();
    ctx.font = (sub.bold ? '800 ' : '500 ') + `${size}px "Pretendard","Apple SD Gothic Neo","Malgun Gothic","Noto Sans KR",sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    const lines = wrapLines(ctx, sub.text, maxWidth);
    const blockH = lines.length * lineHeight;
    const padX = size * 0.34;
    const padY = size * 0.16;

    let top;
    if (sub.position === 'top') top = 220 * scale;
    else if (sub.position === 'middle') top = (H - blockH) / 2;
    else top = H - 260 * scale - blockH;

    const centerX = W / 2;

    if (sub.background === 'box') {
      let widest = 0;
      for (const l of lines) widest = Math.max(widest, ctx.measureText(l).width);
      const boxW = Math.min(W - 24 * scale, widest + padX * 2);
      const boxH = blockH + padY * 2;
      ctx.fillStyle = hexToRgba(sub.bgColor, sub.bgOpacity);
      roundRect(ctx, centerX - boxW / 2, top - padY, boxW, boxH, size * 0.18);
      ctx.fill();
    }

    lines.forEach((line, i) => {
      const y = top + lineHeight * i + lineHeight / 2;
      if (sub.background === 'outline') {
        ctx.lineWidth = Math.max(2, size * 0.12);
        ctx.strokeStyle = hexToRgba(sub.bgColor, 0.9);
        ctx.lineJoin = 'round';
        ctx.miterLimit = 2;
        ctx.strokeText(line, centerX, y);
      }
      ctx.fillStyle = sub.color;
      ctx.fillText(line, centerX, y);
    });
    ctx.restore();
  }

  /* 현재 재생 시각에 보이는 자막들 */
  function activeSubtitles(project, t) {
    return project.subtitles.filter(s => t >= s.start - 0.001 && t <= s.end + 0.001 && s.text.trim());
  }

  /* ---------- 안전영역 가이드 ---------- */
  function drawSafeZone(ctx, W, H) {
    const s = designScale(W, H);
    const zone = safeZoneFor(W, H);
    const z = {
      top: zone.top * s,
      bottom: zone.bottom * s,
      left: zone.left * s,
      right: zone.right * s,
    };
    const x = z.left, y = z.top;
    const w = W - z.left - z.right;
    const h = H - z.top - z.bottom;

    ctx.save();
    /* 안전영역 바깥 어둡게 */
    ctx.fillStyle = 'rgba(0,0,0,0.32)';
    ctx.fillRect(0, 0, W, z.top);
    ctx.fillRect(0, H - z.bottom, W, z.bottom);
    ctx.fillRect(0, z.top, z.left, h);
    ctx.fillRect(W - z.right, z.top, z.right, h);

    /* 안전영역 테두리 */
    ctx.strokeStyle = 'rgba(93,255,196,0.9)';
    ctx.lineWidth = 3 * s;
    ctx.setLineDash([14 * s, 10 * s]);
    ctx.strokeRect(x, y, w, h);
    ctx.setLineDash([]);

    ctx.fillStyle = 'rgba(93,255,196,0.95)';
    ctx.font = `700 ${20 * s}px "Pretendard","Apple SD Gothic Neo","Malgun Gothic",sans-serif`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText('안전 영역 ' + W + '×' + H + (zone.id ? ' · ' + zone.id : ''), x + 12 * s, y + 10 * s);

    /* 라벨 */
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

    /* 중앙 십자 */
    ctx.strokeStyle = 'rgba(255,255,255,0.28)';
    ctx.lineWidth = 2 * s;
    ctx.beginPath();
    ctx.moveTo(W / 2 - 22 * s, H / 2); ctx.lineTo(W / 2 + 22 * s, H / 2);
    ctx.moveTo(W / 2, H / 2 - 22 * s); ctx.lineTo(W / 2, H / 2 + 22 * s);
    ctx.stroke();
    ctx.restore();
  }

  /* ---------- 프레임 ---------- */
  /* 한 비디오 요소의 현재 프레임을 출력 캔버스에 꽉 차게 그린다 (크롭 동일 규칙) */
  function drawVideoFrame(ctx, video, project, W, H) {
    if (!video || !video.videoWidth || video.readyState < 1) return false;
    const vw = video.videoWidth, vh = video.videoHeight;
    const crop = computeCrop(vw, vh, W, H, project.crop.zoom, project.crop.panX, project.crop.panY);
    const r = sourceRect(vw, vh, W, H, crop);
    try {
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(video, r.sx, r.sy, r.sw, r.sh, 0, 0, W, H);
      return true;
    } catch (e) {
      if (!drawVideoFrame._warned) { drawVideoFrame._warned = true; console.warn('frame draw skipped:', e.message); }
      return false;
    }
  }

  function fillBlack(ctx, W, H, alpha) {
    if (alpha <= 0) return;
    ctx.save();
    ctx.globalAlpha = clamp(alpha, 0, 1);
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, W, H);
    ctx.restore();
  }

  /* 트랜지션 프레임: 나가는 컷(a)과 들어오는 컷(b)을 progress 만큼 섞는다.
     fade     = 검정을 거치는 페이드 (앞 절반 나가는 컷 ↓, 뒤 절반 들어오는 컷 ↑)
     dissolve = 들어오는 컷을 progress 알파로 겹친다
     wipeleft = 오른쪽에서 왼쪽으로 들어오는 컷이 드러난다 */
  function drawTransitionFrame(ctx, videoA, videoB, project, map) {
    const W = ctx.canvas.width, H = ctx.canvas.height;
    const tr = map.transition;
    const p = clamp(tr.progress, 0, 1);
    const hasB = !!(videoB && videoB.videoWidth && videoB.readyState >= 1);

    if (tr.type === 'fade') {
      if (p < 0.5 || !hasB) {
        drawVideoFrame(ctx, videoA, project, W, H);
        fillBlack(ctx, W, H, p * 2);
      } else {
        drawVideoFrame(ctx, videoB, project, W, H);
        fillBlack(ctx, W, H, (1 - p) * 2);
      }
      return;
    }

    drawVideoFrame(ctx, videoA, project, W, H);
    if (!hasB) return;

    if (tr.type === 'wipeleft') {
      const w = Math.round(W * p);
      if (w <= 0) return;
      ctx.save();
      ctx.beginPath();
      ctx.rect(W - w, 0, w, H);
      ctx.clip();
      drawVideoFrame(ctx, videoB, project, W, H);
      ctx.restore();
      return;
    }

    /* dissolve (기본) */
    ctx.save();
    ctx.globalAlpha = p;
    drawVideoFrame(ctx, videoB, project, W, H);
    ctx.restore();
  }

  function drawFrame(ctx, video, project, tOut, opts) {
    opts = opts || {};
    const W = ctx.canvas.width;
    const H = ctx.canvas.height;

    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#05070b';
    ctx.fillRect(0, 0, W, H);
    ctx.restore();

    const map = SE.state && SE.state.mapOutputTime
      ? SE.state.mapOutputTime(project, tOut)
      : { transition: null };
    const overlay = opts.overlayVideo;

    /* display:none 인 비디오는 브라우저에 따라 프레임을 그리지 못하므로
       화면 밖으로 옮겨 두고 여기서는 readyState 1 이상이면 시도한다. */
    const ready = video && video.videoWidth > 0 && video.readyState >= 1;
    if (map.transition && map.transition.type !== 'none') {
      drawTransitionFrame(ctx, ready ? video : null, overlay, project, map);
    } else if (ready) {
      drawVideoFrame(ctx, video, project, W, H);
    } else {
      const g = ctx.createLinearGradient(0, 0, W, H);
      g.addColorStop(0, '#111827');
      g.addColorStop(1, '#0b0f18');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, W, H);
      ctx.fillStyle = 'rgba(255,255,255,0.28)';
      ctx.font = `600 ${Math.round(48 * designScale(W, H))}px "Pretendard","Apple SD Gothic Neo",sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('영상을 불러오세요', W / 2, H / 2);
    }

    if (!opts.hideSubtitles) {
      for (const sub of activeSubtitles(project, tOut)) drawSubtitle(ctx, sub, W, H);
    }
    if (opts.guides) drawSafeZone(ctx, W, H);
    return map;
  }

  SE.render = {
    SAFE_ZONE, SAFE_ZONES, safeZoneFor, designScale,
    computeCrop, sourceRect, drawFrame, drawVideoFrame, drawTransitionFrame,
    drawSubtitle, drawSafeZone,
    activeSubtitles, wrapLines, hexToRgba,
  };
})(window);
