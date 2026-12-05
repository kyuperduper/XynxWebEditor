/* ============================================================
   motion.js — 모션 그래픽 카드 + Motion.md (v63)

   두 가지를 담는다.

   1) 모션 카드 그리기 (배경 그라데이션·단색 + 그리드 패턴 + 키커/제목/부제/포인트 바/버튼,
      등장 애니메이션 페이드업·슬라이드·줌인·타이핑).
      · 프리뷰와 브라우저 내보내기는 render-core.drawFrame → SE.motion.drawCard 로 그린다.
      · FFmpeg 렌더는 local/motion.py 가 **같은 기하식**으로 프레임을 만든다.
      두 구현의 숫자는 여기(CARD_GEO)와 local/motion.py(CARD_GEO)가 같아야 한다.

   2) Motion.md — 타임라인을 샷 명세 마크다운으로 내보내고, 붙여넣은 명세로 타임라인을 만든다.
      포맷은 openmotion 의 Motion.md 문서 구조(브랜드 → 스토리/타이밍 표 → 자막 → 미디어/사운드)를
      따르되, XynxWebEditor 가 실제로 복원할 수 있는 값만 적는다(왕복이 정확해야 한다).

   이 파일은 DOM 없이도 돌아간다 — 노드 테스트(tests/motion-*.test.js)가 그대로 부른다.
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});
  const S = SE.state;

  /* ---------------------------------------------------------------- 기하 상수
     local/motion.py 의 CARD_GEO 와 반드시 같아야 한다 (테스트가 두 값을 비교한다). */
  const CARD_GEO = {
    titleSizes: [92, 80, 68, 58],   /* * s — 줄 수가 3 이하가 되는 첫 크기 */
    titleMaxLines: 3,
    titleLH: 1.18,
    subSize: 40,
    subLH: 1.36,
    eyebrowSize: 30,
    eyebrowLH: 1.4,
    eyebrowGap: 20,
    eyebrowSpace: 0.18,             /* 키커 글자 사이 여백 (em) */
    accentW: 132,
    accentH: 8,
    accentGap: 24,
    accentRadius: 4,
    subGap: 26,
    pillPadX: 34,
    pillPadY: 18,
    maxWidth: 0.82,                 /* 화면 폭 대비 글자 최대 폭 */
    sideMargin: 0.09,               /* 왼쪽 정렬일 때 여백 */
    centerY: 0.5,
    lowerY: 0.68,
    gridStep: 96,
    gridWidth: 1.5,
    gridAlpha: 0.05,
  };

  const FONT_STACK = '"Pretendard","Apple SD Gothic Neo","Malgun Gothic","Noto Sans KR",sans-serif';

  function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }
  function num(v, def) {
    const n = typeof v === 'number' ? v : parseFloat(v);
    return Number.isFinite(n) ? n : def;
  }
  function rnd(n) { return Math.round(n); }
  function designScale(W, H) {
    const short = Math.min(W || 0, H || 0);
    return short > 0 ? short / 1080 : 1;
  }
  function fontCss(weight, size) { return `${weight} ${size}px ${FONT_STACK}`; }
  function easeOutCubic(p) { const u = clamp(p, 0, 1); return 1 - Math.pow(1 - u, 3); }

  /* ---------------------------------------------------------------- 줄바꿈
     글자 단위 그리디 — 캔버스(measureText)와 Pillow(getlength)가 같은 폭을 재면 같은 줄이 나온다.
     명시적 줄바꿈(\n)은 그대로 존중한다. */
  function wrapLines(text, maxWidth, measure) {
    const out = [];
    const paragraphs = String(text === undefined || text === null ? '' : text).split('\n');
    for (const para of paragraphs) {
      const chars = Array.from(para);
      if (!chars.length) { out.push(''); continue; }
      let line = '';
      for (const ch of chars) {
        const test = line + ch;
        if (line && measure(test) > maxWidth) { out.push(line); line = ch; }
        else line = test;
      }
      out.push(line);
    }
    /* 마지막 빈 줄은 지운다 (문장 끝 \n) */
    while (out.length > 1 && out[out.length - 1] === '') out.pop();
    return out;
  }

  /* ---------------------------------------------------------------- 레이아웃
     카드 명세 → 절대 좌표 블록. 그리기(캔버스·Pillow)는 이 결과만 보고 그린다. */
  function computeLayout(card, W, H, measure) {
    const s = designScale(W, H);
    const layout = card.layout || 'title';
    const align = card.align || (layout === 'lower' ? 'left' : 'center');
    const maxW = W * CARD_GEO.maxWidth;
    const eyebrow = String(card.eyebrow || '').trim().toUpperCase();
    const title = String(card.title || '').trim();
    const subtitle = String(card.subtitle || '').trim();
    const geo = {
      s, W, H, layout, align, maxW, x: align === 'left' ? rnd(W * CARD_GEO.sideMargin) : rnd(W / 2),
    };

    /* 제목 — 큰 크기부터 재서 3줄 이내로 들어가는 첫 크기 */
    let titleSize = rnd(CARD_GEO.titleSizes[CARD_GEO.titleSizes.length - 1] * s);
    let titleLines = [];
    if (title && layout !== 'color') {
      for (const base of CARD_GEO.titleSizes) {
        const size = rnd(base * s);
        const lines = wrapLines(title, maxW, (t) => measure(t, size, 800));
        if (lines.length <= CARD_GEO.titleMaxLines) { titleSize = size; titleLines = lines; break; }
      }
      if (!titleLines.length) titleLines = wrapLines(title, maxW, (t) => measure(t, titleSize, 800));
    }
    const titleLH = rnd(titleSize * CARD_GEO.titleLH);

    const subSize = rnd(CARD_GEO.subSize * s);
    const subLH = rnd(subSize * CARD_GEO.subLH);
    const pill = layout === 'cta' && !!subtitle;
    const subMaxW = pill ? Math.max(40, maxW - 2 * rnd(CARD_GEO.pillPadX * s)) : maxW;
    const subLines = (subtitle && layout !== 'color')
      ? wrapLines(subtitle, subMaxW, (t) => measure(t, subSize, 500)) : [];

    const eyebrowSize = rnd(CARD_GEO.eyebrowSize * s);
    const eyebrowGap = rnd(CARD_GEO.eyebrowGap * s);
    const accentGap = rnd(CARD_GEO.accentGap * s);
    const accentH = rnd(CARD_GEO.accentH * s);
    const accentW = rnd(CARD_GEO.accentW * s);
    const subGap = rnd(CARD_GEO.subGap * s);
    const pillPadX = rnd(CARD_GEO.pillPadX * s);
    const pillPadY = rnd(CARD_GEO.pillPadY * s);

    /* 세로 쌓기 */
    let y = 0;
    const blocks = [];
    if (eyebrow && layout !== 'color') {
      const h = rnd(eyebrowSize * CARD_GEO.eyebrowLH);
      blocks.push({ kind: 'eyebrow', text: eyebrow, y, h, size: eyebrowSize, lh: h, gap: rnd(eyebrowSize * CARD_GEO.eyebrowSpace) });
      y += h + eyebrowGap;
    }
    if (titleLines.length) {
      const h = titleLines.length * titleLH;
      blocks.push({ kind: 'title', text: title, lines: titleLines, y, h, size: titleSize, lh: titleLH });
      y += h;
    }
    const showAccent = !!titleLines.length && (layout === 'title' || layout === 'lower' || layout === 'center');
    let accent = null;
    if (showAccent) {
      accent = { x: align === 'left' ? 0 : -accentW / 2, y: y + accentGap, w: accentW, h: accentH, r: rnd(CARD_GEO.accentRadius * s) };
      y += accentGap + accentH;
    }
    let pillBox = null;
    if (subLines.length) {
      const textW = Math.max.apply(null, subLines.map((l) => measure(l, subSize, 500)));
      if (pill) {
        const h = subLines.length * subLH + 2 * pillPadY;
        const w = Math.min(maxW, textW + 2 * pillPadX);
        pillBox = { x: align === 'left' ? 0 : -w / 2, y: y + subGap, w, h, r: rnd(h / 2) };
        blocks.push({ kind: 'pill', box: pillBox, color: card.accent });
        blocks.push({ kind: 'sub', lines: subLines, y: y + subGap + pillPadY, h: subLines.length * subLH, size: subSize, lh: subLH });
        y += subGap + h;
      } else {
        blocks.push({ kind: 'sub', lines: subLines, y: y + subGap, h: subLines.length * subLH, size: subSize, lh: subLH });
        y += subGap + subLines.length * subLH;
      }
    } else if (layout === 'cta' && titleLines.length) {
      /* 부제가 없으면 제목만 (버튼 없음) */
    }

    const total = y;
    const cy = layout === 'lower' ? H * CARD_GEO.lowerY : H * (layout === 'center' ? 0.48 : CARD_GEO.centerY);
    const top = rnd(cy - total / 2);
    /* 블록 y 를 화면 절대 좌표로 올린다 */
    for (const b of blocks) {
      if (typeof b.y === 'number') b.y += top;
      if (b.box) b.box.y += top;
    }
    if (accent) accent.y += top;
    return Object.assign(geo, {
      blocks, accent, pillBox, top, total,
      titleSize, titleLH, subSize, subLH, eyebrowSize,
      colors: {
        text: card.textColor, sub: card.subColor, accent: card.accent, bg: card.bgColor, bg2: card.bgColor2,
      },
    });
  }

  /* ---------------------------------------------------------------- 애니메이션
     local(카드 로컬 초) → 등장 상태. 프리뷰와 FFmpeg 프레임(RGBA 렌더)이 같은 식을 쓴다. */
  function animState(card, local) {
    const anim = card.anim || 'none';
    const intro = Math.max(0.1, num(card.intro, 0.7));
    const dur = Math.max(0.2, num(card.duration, 3));
    const t = clamp(num(local, 0), 0, dur);
    const p = clamp(t / intro, 0, 1);
    const e = easeOutCubic(p);
    const out = { alpha: 1, dx: 0, dy: 0, scale: 1, reveal: -1, caret: false, anim };
    if (anim === 'fadeUp') {
      out.alpha = e;
      out.dy = (1 - e) * 0.055;
    } else if (anim === 'slideLeft') {
      out.alpha = e;
      out.dx = (1 - e) * 0.10;
    } else if (anim === 'zoomIn') {
      out.alpha = e;
      out.scale = 0.86 + 0.14 * e;
    } else if (anim === 'typewriter') {
      const len = Array.from(String(card.title || '')).length;
      out.reveal = p >= 0.999 ? len : Math.floor(p * len);
      out.caret = out.reveal < len;
      out.subAlpha = clamp((t - intro * 0.55) / Math.max(0.12, intro * 0.45), 0, 1);
    }
    return out;
  }

  /* ---------------------------------------------------------------- 그리기 */
  function gradientLine(W, H, angleDeg) {
    const a = (num(angleDeg, 160) * Math.PI) / 180;
    const dx = Math.cos(a), dy = Math.sin(a);
    const half = (Math.abs(W * dx) + Math.abs(H * dy)) / 2;
    const cx = W / 2, cy = H / 2;
    return { x0: cx - dx * half, y0: cy - dy * half, x1: cx + dx * half, y1: cy + dy * half };
  }

  function roundRectPath(ctx, x, y, w, h, r) {
    const rr = Math.max(0, Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2));
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.lineTo(x + w - rr, y);
    ctx.arcTo(x + w, y, x + w, y + rr, rr);
    ctx.lineTo(x + w, y + h - rr);
    ctx.arcTo(x + w, y + h, x + w - rr, y + h, rr);
    ctx.lineTo(x + rr, y + h);
    ctx.arcTo(x, y + h, x, y + h - rr, rr);
    ctx.lineTo(x, y + rr);
    ctx.arcTo(x, y, x + rr, y, rr);
    ctx.closePath();
  }

  function drawBackground(ctx, card, W, H, alpha) {
    ctx.save();
    ctx.globalAlpha = clamp(alpha === undefined ? 1 : alpha, 0, 1);
    ctx.globalCompositeOperation = 'source-over';
    ctx.filter = 'none';
    if (card.bg === 'solid') {
      ctx.fillStyle = card.bgColor;
    } else {
      const g = gradientLine(W, H, card.angle);
      const grad = ctx.createLinearGradient(g.x0, g.y0, g.x1, g.y1);
      grad.addColorStop(0, card.bgColor);
      grad.addColorStop(1, card.bgColor2);
      ctx.fillStyle = grad;
    }
    ctx.fillRect(0, 0, W, H);
    if (card.pattern === 'grid') {
      const s = designScale(W, H);
      const step = Math.max(8, rnd(CARD_GEO.gridStep * s));
      ctx.strokeStyle = `rgba(255,255,255,${CARD_GEO.gridAlpha})`;
      ctx.lineWidth = Math.max(1, CARD_GEO.gridWidth * s);
      ctx.beginPath();
      for (let x = step; x < W; x += step) { ctx.moveTo(x, 0); ctx.lineTo(x, H); }
      for (let y = step; y < H; y += step) { ctx.moveTo(0, y); ctx.lineTo(W, y); }
      ctx.stroke();
    }
    ctx.restore();
  }

  /* 글자 사이를 띄운 한 줄 (키커) — 캔버스는 글자마다 그린다(Pillow 구현과 같은 방식) */
  function drawSpaced(ctx, text, x, y, gap, align) {
    const chars = Array.from(text);
    if (!chars.length) return;
    const widths = chars.map((ch) => ctx.measureText(ch).width);
    const total = widths.reduce((a, b) => a + b, 0) + gap * Math.max(0, chars.length - 1);
    let cur = align === 'center' ? x - total / 2 : x;
    const prevAlign = ctx.textAlign;
    ctx.textAlign = 'left';
    for (let i = 0; i < chars.length; i++) {
      ctx.fillText(chars[i], cur, y);
      cur += widths[i] + gap;
    }
    ctx.textAlign = prevAlign;
  }

  function measureWith(ctx) {
    return function (text, size, weight) {
      const prev = ctx.font;
      ctx.font = fontCss(weight, size);
      const w = ctx.measureText(String(text)).width;
      ctx.font = prev;
      return w;
    };
  }

  /* 카드 한 프레임을 ctx 에 그린다.
     opts.alpha: 클립 페이드(0~1) — 화면 전체 알파에 곱한다.
     opts.measure: 테스트용 폭 측정 함수 (없으면 ctx.measureText) */
  function drawCard(ctx, card, W, H, local, opts) {
    if (!ctx || !card) return false;
    opts = opts || {};
    const outer = clamp(opts.alpha === undefined ? 1 : opts.alpha, 0, 1);
    if (outer <= 0) return false;
    const measure = opts.measure || measureWith(ctx);
    const L = computeLayout(card, W, H, measure);
    const st = animState(Object.assign({ duration: opts.duration }, card), local);

    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    drawBackground(ctx, card, W, H, outer);

    /* 글자 블록 전체에 등장 변형을 건다 */
    ctx.save();
    ctx.globalAlpha = outer * st.alpha;
    ctx.textBaseline = 'middle';
    const bx = L.x + st.dx * W;
    if (st.scale !== 1) {
      const cy = L.top + L.total / 2;
      ctx.translate(bx, cy);
      ctx.scale(st.scale, st.scale);
      ctx.translate(-bx, -cy);
    }
    if (st.dy) ctx.translate(0, st.dy * H);

    for (const b of L.blocks) {
      if (b.kind === 'eyebrow') {
        ctx.fillStyle = card.accent;
        ctx.font = fontCss(800, b.size);
        drawSpaced(ctx, b.text, bx, b.y + b.h / 2, b.gap, L.align);
      } else if (b.kind === 'title') {
        ctx.fillStyle = card.textColor;
        ctx.font = fontCss(800, b.size);
        ctx.textAlign = L.align === 'left' ? 'left' : 'center';
        let lines = b.lines;
        if (st.anim === 'typewriter' && st.reveal >= 0) {
          const chars = Array.from(String(b.text || ''));
          const shownText = chars.slice(0, Math.max(0, st.reveal)).join('');
          lines = wrapLines(shownText, L.maxW, (t) => measure(t, b.size, 800));
          if (st.caret && lines.length) lines[lines.length - 1] += '▌';
        }
        lines.forEach((line, i) => {
          ctx.fillText(line, bx, b.y + b.lh * i + b.lh / 2);
        });
      } else if (b.kind === 'pill') {
        ctx.fillStyle = b.color;
        roundRectPath(ctx, bx + b.box.x, b.box.y, b.box.w, b.box.h, b.box.r);
        ctx.fill();
      } else if (b.kind === 'sub') {
        /* 버튼(cta) 안 글자는 배경색으로 — 대비 확보 */
        ctx.fillStyle = L.pillBox ? card.bgColor : card.subColor;
        ctx.font = fontCss(500, b.size);
        ctx.textAlign = L.align === 'left' ? 'left' : 'center';
        const a = st.anim === 'typewriter' ? clamp(st.subAlpha === undefined ? 1 : st.subAlpha, 0, 1) : 1;
        ctx.save();
        ctx.globalAlpha = outer * st.alpha * a;
        b.lines.forEach((line, i) => {
          const yy = b.y + b.lh * i + b.lh / 2;
          if (L.pillBox) {
            ctx.textAlign = 'center';
            ctx.fillText(line, bx + L.pillBox.x + L.pillBox.w / 2, yy);
          } else {
            ctx.fillText(line, bx, yy);
          }
        });
        ctx.restore();
      }
    }
    if (L.accent) {
      ctx.fillStyle = card.accent;
      roundRectPath(ctx, bx + L.accent.x, L.accent.y, L.accent.w, L.accent.h, L.accent.r);
      ctx.fill();
    }
    ctx.restore();  /* 글자 변형 */
    ctx.restore();
    return true;
  }

  /* 카드 프리셋 — '모션' 시트의 [카드 추가] 버튼이 쓴다 */
  const PRESETS = {
    title: {
      layout: 'title', eyebrow: 'XYNX STUDIO', title: '여름의 끝', subtitle: '3일간의 기록',
      anim: 'fadeUp', intro: 0.7,
    },
    hook: {
      layout: 'center', eyebrow: '', title: '이거 하나면\n끝납니다', subtitle: '',
      anim: 'zoomIn', intro: 0.6,
    },
    cta: {
      layout: 'cta', eyebrow: '지금 확인하세요', title: '구독과 좋아요', subtitle: '매주 새 영상',
      anim: 'fadeUp', intro: 0.7,
    },
    quote: {
      layout: 'lower', eyebrow: '', title: '“기억은 사라져도\n장면은 남는다”', subtitle: '',
      anim: 'slideLeft', intro: 0.6, align: 'left',
    },
    color: {
      layout: 'color', eyebrow: '', title: '', subtitle: '', anim: 'none', pattern: 'none',
    },
  };

  function cardFromPreset(id, base) {
    const p = PRESETS[id] || PRESETS.title;
    const merged = Object.assign({}, S ? S.DEFAULT_MOTION : {}, p, base || {});
    return S ? S.normalizeMotion(merged) : merged;
  }

  const LAYOUT_LABEL = {
    title: '오프닝 타이틀', center: '핵심 문구', cta: 'CTA 엔드카드', lower: '하단 자막 카드', color: '단색 카드',
  };
  const ANIM_LABEL = { fadeUp: '페이드 업', slideLeft: '슬라이드', zoomIn: '줌 인', typewriter: '타이핑', none: '정지' };
  const TRANSITION_LABEL = { none: '없음', fade: '페이드', dissolve: '디졸브', wipeleft: '와이프' };

  /* ================================================================ Motion.md
     내보내기 형식 (예)

       # Motion.md — 여름 브이로그
       - Aspect: 9:16 · 1080×1920 · 30fps
       - Duration: 12.4s
       ## Brand & assets
       - Accent: #FFD34E
       - Background: #0B0F18 → #23324A
       ## Story & timing
       | Time | Purpose | Picture & copy | Transition |
       | --- | --- | --- | --- |
       | 0–3s | 오프닝 타이틀 | [card] 「여름의 끝」 『3일간의 기록』 · eyebrow=「XYNX STUDIO」 · fadeUp | fade 0.3s |
       | 3–8s | 클립 | [clip] clip_landscape.mp4 · 0–5s · 1× | dissolve 0.4s |
       ## Captions
       | Time | Copy |
       ...
       ## Media & sound
       ...
  */
  function fmtTime(v) {
    const t = Math.max(0, num(v, 0));
    const r = Math.round(t * 1000) / 1000;
    return String(r % 1 === 0 ? r.toFixed(0) : String(r));
  }
  function fmtRange(a, b) { return `${fmtTime(a)}–${fmtTime(b)}s`; }
  function cellText(s) { return String(s || '').replace(/\r?\n/g, ' / ').replace(/\|/g, '/'); }

  function clipLabelOf(c) {
    if (!c) return '';
    if (c.kind === 'motion') return LAYOUT_LABEL[(c.motion || {}).layout] || '모션 카드';
    if (c.kind === 'image') return '사진';
    if (c.kind === 'freeze') return '프리즈';
    return '클립';
  }

  function shotCell(c, project, brand) {
    if (!c) return '';
    if (c.kind === 'motion') {
      const m = S.normalizeMotion(c.motion);
      const parts = ['[card]'];
      parts.push(`「${cellText(m.title)}」`);
      if (m.subtitle) parts.push(`『${cellText(m.subtitle)}』`);
      parts.push(`layout=${m.layout}`);
      parts.push(`anim=${m.anim}`);
      if (m.eyebrow) parts.push(`eyebrow=「${cellText(m.eyebrow)}」`);
      if (m.bg === 'solid') parts.push('bg=solid');
      /* 브랜드 색과 다른 카드만 색을 적는다 — 같은 색이면 Brand 섹션 값을 쓴다 */
      const b = brand || S.DEFAULT_MOTION;
      if (m.bgColor !== b.bgColor) parts.push(`bgColor=${m.bgColor}`);
      if (m.bgColor2 !== b.bgColor2) parts.push(`bgColor2=${m.bgColor2}`);
      if (m.accent !== b.accent) parts.push(`accent=${m.accent}`);
      if (m.textColor !== b.textColor) parts.push(`textColor=${m.textColor}`);
      if (m.subColor !== b.subColor) parts.push(`subColor=${m.subColor}`);
      if (m.angle !== (S.DEFAULT_MOTION.angle)) parts.push(`angle=${m.angle}`);
      if (m.align !== (S.DEFAULT_MOTION.align) && m.layout !== 'lower') parts.push(`align=${m.align}`);
      if (Math.abs(m.intro - S.DEFAULT_MOTION.intro) > 0.001) parts.push(`intro=${m.intro}`);
      if (m.pattern !== S.DEFAULT_MOTION.pattern) parts.push(`pattern=${m.pattern}`);
      return parts.join(' · ');
    }
    const kind = c.kind === 'image' ? 'photo' : 'clip';
    if (c.kind === 'image') {
      return `[${kind}] ${cellText(c.name || '사진')} · ${fmtTime(S.clipDuration(c))}s`;
    }
    return `[${kind}] ${cellText(c.name || '영상')} · ${fmtRange(c.start, c.end)} · ${fmtTime(c.speed || 1)}×`
      + (c.reverse ? ' · reverse' : '');
  }

  function transitionCell(c) {
    const tr = (c && c.transition) || { type: 'none', duration: 0 };
    const type = tr.type || 'none';
    if (type === 'none') return 'none';
    return `${type} ${fmtTime(tr.duration)}s`;
  }

  function exportMarkdown(project, opts) {
    opts = opts || {};
    const st = S || {};
    const clips = (project && project.clips) || [];
    const out = project && project.output ? project.output : { width: 1080, height: 1920, fps: 30 };
    const total = st.duration ? st.duration(project) : 0;
    const tl = st.timeline ? st.timeline(project) : { items: [] };
    const firstCard = clips.find((c) => c && c.kind === 'motion');
    const brand = st.normalizeMotion ? st.normalizeMotion(firstCard ? firstCard.motion : null) : { accent: '#FFD34E', bgColor: '#0B0F18', bgColor2: '#23324A' };
    const name = String(opts.title || (project && project.title) || (clips[0] && clips[0].name) || 'Untitled').trim();
    const lines = [];

    lines.push(`# Motion.md — ${name}`);
    lines.push('');
    lines.push('- Format: Motion.md (XynxWebEditor v63)');
    lines.push(`- Version: 1.0`);
    lines.push(`- Aspect: ${(project && project.aspect) || ''} · ${out.width}×${out.height} · ${out.fps}fps`);
    lines.push(`- Duration: ${fmtTime(total)}s`);
    lines.push(`- Clips: ${clips.length}`);
    lines.push('');
    lines.push('## Brand & assets');
    lines.push('');
    lines.push(`- Accent: ${brand.accent}`);
    lines.push(`- Background: ${brand.bgColor} → ${brand.bgColor2}`);
    lines.push(`- Subtitle color: ${brand.subColor}`);
    if ((project && project.bgm && project.bgm.mediaId) || (project && project.bgm && project.bgm.name)) {
      lines.push(`- Music: ${cellText(project.bgm.name || 'BGM')} · ${Math.round((project.bgm.volume || 0) * 100)}%`
        + (project.bgm.loop ? ' · loop' : ''));
    }
    lines.push('');
    lines.push('## Story & timing');
    lines.push('');
    lines.push('| Time | Purpose | Picture & copy | Transition |');
    lines.push('| --- | --- | --- | --- |');
    for (const it of (tl.items || [])) {
      lines.push(`| ${fmtRange(it.outStart, it.outEnd)} | ${clipLabelOf(it.clip)} | ${shotCell(it.clip, project, brand)} | ${transitionCell(it.clip)} |`);
    }
    if (!(tl.items || []).length) lines.push('| — | — | (V1 클립 없음) | none |');
    lines.push('');
    lines.push('## Motion & composition');
    lines.push('');
    lines.push('- 전환은 클립 경계에 걸치고 타임라인 길이를 바꾸지 않는다 (길이 불변).');
    lines.push('- 카드 글자는 화면 폭의 82% 안에서 자동으로 줄바꿈되고, 등장 애니메이션은 카드 앞부분에서 끝난다.');
    lines.push('- 프리뷰·브라우저 내보내기·FFmpeg 렌더가 같은 값(색·좌표·타이밍)을 쓴다.');
    lines.push('');
    const subs = (project && project.subtitles) || [];
    lines.push('## Captions');
    lines.push('');
    if (subs.length) {
      lines.push('| Time | Copy |');
      lines.push('| --- | --- |');
      for (const s of subs) lines.push(`| ${fmtRange(s.start, s.end)} | ${cellText(s.text)} |`);
    } else {
      lines.push('(없음)');
    }
    lines.push('');
    lines.push('## Media & sound');
    lines.push('');
    const assets = [];
    const seen = new Set();
    for (const c of clips) {
      if (!c || !c.name || c.kind === 'motion' || seen.has(c.name)) continue;
      seen.add(c.name);
      const kind = c.kind === 'image' ? '사진' : '영상';
      assets.push(`- ${cellText(c.name)} (${kind} · ${c.width || '?'}×${c.height || '?'})`);
    }
    if (assets.length) lines.push(...assets); else lines.push('- (미디어 없음 — 카드만으로 구성)');
    lines.push('');
    lines.push('## Editable choices');
    lines.push('');
    lines.push('| Replace or adjust | Preserve |');
    lines.push('| --- | --- |');
    lines.push('| 카드 문구·색·애니메이션 | 샷 순서와 타이밍, 전환 길이 |');
    lines.push('| 미디어 파일(같은 이름) | 카드가 놓인 위치와 길이 |');
    lines.push('');
    lines.push('## Review & evidence');
    lines.push('');
    lines.push('- XynxWebEditor 에서 「Motion.md 적용」으로 이 문서를 붙여넣으면 같은 타임라인이 만들어진다.');
    lines.push('');
    return lines.join('\n');
  }

  /* ---------- 파싱 ---------- */
  function splitRow(line) {
    const s = String(line || '').trim();
    if (!s.startsWith('|')) return null;
    const cells = [];
    let cur = '';
    for (let i = 1; i < s.length; i++) {
      const ch = s[i];
      if (ch === '|' && s[i - 1] !== '\\') { cells.push(cur.trim()); cur = ''; continue; }
      cur += ch;
    }
    if (cur.trim()) cells.push(cur.trim());
    return cells;
  }
  function isSeparator(cells) {
    return !!cells && cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(String(c).replace(/\s/g, '')));
  }
  /* "0–3s" · "0-3 s" · "00:00.0–00:03.0" · "3s" */
  function parseTimes(text) {
    const s = String(text || '');
    const clock = s.match(/(\d{1,2}:\d{2}(?:\.\d+)?)\s*[–\-~]\s*(\d{1,2}:\d{2}(?:\.\d+)?)/);
    if (clock) return { start: clockToSec(clock[1]), end: clockToSec(clock[2]) };
    const m = s.match(/(-?\d+(?:\.\d+)?)\s*(?:s|초)?\s*[–\-~]\s*(-?\d+(?:\.\d+)?)/);
    if (m) return { start: num(m[1], 0), end: num(m[2], 0) };
    const one = s.match(/(-?\d+(?:\.\d+)?)\s*(?:s|초)/);
    if (one) return { start: 0, end: num(one[1], 0) };
    return null;
  }
  function clockToSec(v) {
    const parts = String(v).split(':');
    return num(parts[0], 0) * 60 + num(parts[1], 0);
  }
  function quoted(text, open, close) {
    const m = String(text || '').match(new RegExp(open + '([\\s\\S]*?)' + close));
    return m ? m[1].trim() : '';
  }
  function tokensOf(s) {
    return String(s || '').split('·').map((x) => x.trim()).filter(Boolean);
  }

  function parseCard(cell, brand) {
    const text = String(cell || '');
    const title = quoted(text, '「', '」');
    const sub = quoted(text, '『', '』');
    const eyebrowRaw = text.match(/eyebrow\s*=\s*(?:「([^」]*)」|([^·\n]+))/i);
    const eyebrow = eyebrowRaw ? String(eyebrowRaw[1] !== undefined ? eyebrowRaw[1] : eyebrowRaw[2] || '').trim() : '';
    const m = Object.assign({}, (S ? S.DEFAULT_MOTION : {}), {
      layout: 'title', anim: 'fadeUp', title, subtitle: sub,
      eyebrow: String(eyebrow).trim(),
      bgColor: brand.bgColor, bgColor2: brand.bgColor2, accent: brand.accent, subColor: brand.subColor,
    });
    /* 따옴표 안 글자(제목·부제·키커)는 지우고 남은 부분에서만 지시자를 읽는다 */
    const rest = text
      .replace(/「[^」]*」/g, ' ')
      .replace(/『[^』]*』/g, ' ')
      .replace(eyebrowRaw ? eyebrowRaw[0] : /$^/, ' ')
      .replace(/^\s*\[[a-z]+\]/i, ' ');
    const kv = /([A-Za-z][A-Za-z0-9_]*)\s*=\s*([^\s·]+)/g;
    let hit;
    while ((hit = kv.exec(rest)) !== null) {
      const key = hit[1];
      const val = hit[2];
      if (key === 'layout' || key === 'anim' || key === 'bg' || key === 'pattern' || key === 'align') m[key] = val;
      else if (key === 'intro' || key === 'angle') m[key] = num(val, m[key]);
      else if (/^(bgColor|bgColor2|accent|textColor|subColor)$/.test(key)) m[key] = val.toUpperCase();
    }
    const layoutWord = rest.match(/\b(title|center|cta|lower|color)\b/i);
    if (layoutWord) m.layout = layoutWord[1].toLowerCase();
    const animWord = rest.match(/\b(fadeup|slideleft|zoomin|typewriter|none)\b/i);
    if (animWord) {
      m.anim = { fadeup: 'fadeUp', slideleft: 'slideLeft', zoomin: 'zoomIn', typewriter: 'typewriter', none: 'none' }[animWord[1].toLowerCase()];
    }
    return m;
  }

  function parseClipCell(cell) {
    const text = String(cell || '');
    const isPhoto = /\[(photo|image)\]/i.test(text);
    const rest = text.replace(/^\s*\[[a-z]+\]\s*/i, '');
    /* 이름 — 첫 조각(· 앞). 이름에 공백이 있어도 된다 */
    const name = (rest.split('·')[0] || '').replace(/[「」『』]/g, '').trim();
    let srcStart = 0, srcEnd = 0, speed = 1, reverse = false, dur = 0;
    const rng = rest.match(/(\d+(?:\.\d+)?)\s*(?:s|초)?\s*[–\-~]\s*(\d+(?:\.\d+)?)\s*(?:s|초)?/);
    if (rng) { srcStart = num(rng[1], 0); srcEnd = num(rng[2], 0); }
    const sp = rest.match(/(\d+(?:\.\d+)?)\s*[×x]\b/);
    if (sp) speed = num(sp[1], 1) || 1;
    if (!rng) {
      const one = rest.match(/(?:^|[·\s])(\d+(?:\.\d+)?)\s*(?:s|초)(?![\d.])/);
      if (one) dur = num(one[1], 0);
    }
    if (/\breverse\b/i.test(rest)) reverse = true;
    return { name, isPhoto, srcStart, srcEnd, speed, reverse, dur };
  }

  function parseTransition(cell) {
    const s = String(cell || '').trim().toLowerCase();
    if (!s || s === 'none' || s === '없음' || s === '—' || s === '-') return { type: 'none', duration: 0.4 };
    const type = /dissolve|디졸브/.test(s) ? 'dissolve'
      : (/wipe|와이프/.test(s) ? 'wipeleft' : (/fade|페이드/.test(s) ? 'fade' : 'none'));
    const m = s.match(/(\d+(?:\.\d+)?)\s*s?/);
    return { type, duration: m ? num(m[1], 0.4) : 0.4 };
  }

  function parseMarkdown(text) {
    const doc = {
      title: '', brand: { accent: '#FFD34E', bgColor: '#0B0F18', bgColor2: '#23324A', subColor: '#C9D2E0' },
      shots: [], captions: [], warnings: [], aspect: '',
    };
    const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
    let section = '';
    let inStory = false, inCaptions = false;
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) { continue; }
      if (/^#\s+/.test(line) && !doc.title) {
        doc.title = line.replace(/^#\s+/, '').replace(/^Motion\.md\s*[—–-]\s*/i, '').trim();
        continue;
      }
      if (/^##\s+/.test(line)) {
        const head = line.replace(/^##\s+/, '').toLowerCase();
        section = head;
        inStory = /story|timing|샷|타임/.test(head);
        inCaptions = /caption|자막/.test(head);
        continue;
      }
      if (/^-\s+/.test(line)) {
        const bullet = line.replace(/^-\s+/, '');
        const kv = bullet.match(/^([^:]+):\s*(.+)$/);
        if (!kv) continue;
        const key = kv[1].toLowerCase();
        const val = kv[2].trim();
        if (/^aspect/.test(key)) {
          doc.aspect = (val.match(/(\d+:\d+)/) || [])[1] || '';
        } else if (/^accent/.test(key)) {
          const c = val.match(/#[0-9a-f]{6}/i); if (c) doc.brand.accent = c[0].toUpperCase();
        } else if (/^background/.test(key)) {
          const cs = val.match(/#[0-9a-f]{6}/ig) || [];
          if (cs[0]) doc.brand.bgColor = cs[0].toUpperCase();
          if (cs[1]) doc.brand.bgColor2 = cs[1].toUpperCase();
        } else if (/^subtitle color/.test(key)) {
          const c = val.match(/#[0-9a-f]{6}/i); if (c) doc.brand.subColor = c[0].toUpperCase();
        }
        continue;
      }
      const cells = splitRow(line);
      if (!cells || isSeparator(cells)) continue;
      if (inStory) {
        if (/^time$/i.test(cells[0]) || /purpose/i.test(cells[1] || '')) continue;
        const times = parseTimes(cells[0]);
        if (!times) continue;
        const cell = cells[2] || '';
        const tr = parseTransition(cells[3] || '');
        const start = Math.max(0, times.start);
        const end = Math.max(start + 0.2, times.end);
        if (/\[(card|color|motion)\]/i.test(cell) || /\[card\]/i.test(cell)) {
          doc.shots.push({ kind: 'motion', start, end, card: parseCard(cell, doc.brand), transition: tr, label: cells[1] || '' });
        } else if (/\[(clip|video|photo|image)\]/i.test(cell)) {
          const info = parseClipCell(cell);
          doc.shots.push({
            kind: info.isPhoto ? 'image' : 'video', start, end,
            name: info.name, srcStart: info.srcStart, srcEnd: info.srcEnd,
            speed: info.speed, reverse: info.reverse, durationHint: info.dur,
            transition: tr, label: cells[1] || '',
          });
        } else if (cell && !/^\(.*\)$/.test(cell)) {
          doc.warnings.push(`샷 행을 해석하지 못했습니다: ${cell.slice(0, 60)}`);
        }
        continue;
      }
      if (inCaptions) {
        if (/^time$/i.test(cells[0]) || /^copy$/i.test(cells[1] || '')) continue;
        const times = parseTimes(cells[0]);
        if (!times) continue;
        const copy = cells[1] || '';
        if (!copy || /^\(.*\)$/.test(copy)) continue;
        doc.captions.push({ start: Math.max(0, times.start), end: Math.max(times.start + 0.2, times.end), text: copy });
      }
    }
    if (!doc.shots.length) doc.warnings.push('샷 표(## Story & timing)에서 [card]·[clip] 행을 찾지 못했습니다.');
    void section;
    return doc;
  }

  /* 파싱한 문서 → 타임라인에 넣을 클립/자막.
     opts.library: [{id,name,kind,duration,width,height}] · opts.toJSON/clipJSON 없이 순수 객체만 만든다. */
  function docToTimeline(doc, opts) {
    opts = opts || {};
    const lib = Array.isArray(opts.library) ? opts.library : [];
    const findMedia = (name) => {
      const want = String(name || '').toLowerCase().trim();
      if (!want) return null;
      const base = (n) => String(n || '').toLowerCase().split('/').pop();
      return lib.find((it) => String(it.name || '').toLowerCase().trim() === want)
        || lib.find((it) => base(it.name) === base(want))
        || lib.find((it) => base(it.name).replace(/\.[a-z0-9]+$/, '') === base(want).replace(/\.[a-z0-9]+$/, ''))
        || null;
    };
    const clips = [];
    const warnings = [];
    for (const shot of doc.shots || []) {
      const dur = Math.max(0.2, shot.end - shot.start);
      if (shot.kind === 'motion') {
        const card = (S ? S.normalizeMotion(shot.card) : shot.card);
        clips.push({
          kind: 'motion', name: card.title || LAYOUT_LABEL[card.layout] || '모션 카드',
          start: 0, end: Math.round(dur * 1000) / 1000, speed: 1, volume: 1, muted: true,
          motion: card,
        });
        continue;
      }
      const item = findMedia(shot.name);
      if (!item) {
        warnings.push(`미디어를 찾지 못해 건너뛰었습니다: ${shot.name || '(이름 없음)'}`);
        continue;
      }
      if (shot.kind === 'image' || item.kind === 'image') {
        clips.push({
          kind: 'image', mediaId: item.id, name: item.name,
          width: item.width || 0, height: item.height || 0,
          start: 0, end: Math.round(dur * 1000) / 1000, speed: 1, volume: 0, muted: true,
        });
      } else {
        const srcEnd = shot.srcEnd > shot.srcStart ? shot.srcEnd : Math.min(item.duration || dur, shot.srcStart + dur);
        clips.push({
          kind: 'video', mediaId: item.id, name: item.name,
          width: item.width || 0, height: item.height || 0,
          sourceDuration: item.duration || srcEnd,
          start: shot.srcStart || 0, end: srcEnd,
          speed: shot.speed || 1, volume: 1, muted: false,
          reverse: !!shot.reverse,
        });
      }
    }
    /* 전환 — 각 클립의 transition 은 '다음 경계'에 걸린다 (state.js 규칙) */
    for (let i = 0; i < clips.length; i++) {
      const tr = (doc.shots[i] && doc.shots[i].transition) || { type: 'none', duration: 0.4 };
      clips[i].transition = i === clips.length - 1 ? { type: 'none', duration: 0.4 } : { type: tr.type, duration: tr.duration };
    }
    const subtitles = (doc.captions || []).map((c) => ({ start: c.start, end: c.end, text: c.text }));
    return { clips, subtitles, warnings, brand: doc.brand, title: doc.title };
  }

  SE.motion = {
    CARD_GEO, FONT_STACK, PRESETS, LAYOUT_LABEL, ANIM_LABEL, TRANSITION_LABEL,
    designScale, fontCss, easeOutCubic, wrapLines, computeLayout, animState,
    gradientLine, drawCard, cardFromPreset,
    exportMarkdown, parseMarkdown, docToTimeline, parseCard, parseTransition, parseTimes,
    fmtTime,
  };
})(typeof window !== 'undefined' ? window : globalThis);
