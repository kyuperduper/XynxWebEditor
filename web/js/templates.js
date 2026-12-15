/* ============================================================
   templates.js — 텍스트 템플릿 · 스티커 (v69)

   · 텍스트 템플릿: 모션 카드(motion.js · motion.py)의 레이아웃·색·애니메이션·문구를
     미리 짜 둔 묶음. 새 렌더 규칙 없이 기존 카드 필드만 써서 프리뷰와 FFmpeg 가 같다.
     「템플릿 적용」은 지금 문구를 지키고 모양만 바꾼다.
   · 스티커: 앱에 든 SVG 그림(화살표·별·말풍선·구독 버튼 …)을 원하는 색으로 PNG 로 굽고,
     보관함에 넣어 PIP 오버레이로 얹는다(투명 배경 유지 — render.py 의 format=rgba 경로).
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});
  const S = SE.state;

  /* ---------------------------------------------------------------- 텍스트 템플릿 */
  const TEXT_TEMPLATES = [
    { id: 'vlogOpen', label: '브이로그 오프닝', motion: {
      layout: 'title', eyebrow: 'VLOG · DAY 1', title: '오늘의 기록', subtitle: '천천히 걷는 하루',
      bg: 'gradient', bgColor: '#1B1430', bgColor2: '#5B3A72', angle: 160, accent: '#FFB38A',
      textColor: '#FFFFFF', subColor: '#E6D9F2', anim: 'fadeUp', intro: 0.8, pattern: 'none', align: 'center' } },
    { id: 'newsFlash', label: '속보 하단', motion: {
      layout: 'lower', eyebrow: 'BREAKING', title: '지금 바로 확인하세요', subtitle: '',
      bg: 'solid', bgColor: '#101418', bgColor2: '#101418', accent: '#FF3B3B',
      textColor: '#FFFFFF', subColor: '#C9D2E0', anim: 'slideLeft', intro: 0.45, pattern: 'none', align: 'left' } },
    { id: 'bigHook', label: '강한 후킹', motion: {
      layout: 'center', eyebrow: '', title: '이거 모르면\n손해입니다', subtitle: '',
      bg: 'solid', bgColor: '#FFE14D', bgColor2: '#FFE14D', accent: '#111111',
      textColor: '#111111', subColor: '#333333', anim: 'zoomIn', intro: 0.5, pattern: 'none', align: 'center' } },
    { id: 'chapter', label: '챕터 제목', motion: {
      layout: 'title', eyebrow: 'CHAPTER 01', title: '시작', subtitle: '',
      bg: 'gradient', bgColor: '#0B0F18', bgColor2: '#1E2A3A', angle: 180, accent: '#7CE0C3',
      textColor: '#FFFFFF', subColor: '#9FB0C6', anim: 'typewriter', intro: 0.9, pattern: 'grid', align: 'center' } },
    { id: 'quoteSerif', label: '인용구', motion: {
      layout: 'center', eyebrow: '', title: '“좋은 장면은\n기다린 사람의 것”', subtitle: '— 감독 노트',
      bg: 'solid', bgColor: '#F4EFE6', bgColor2: '#F4EFE6', accent: '#B5835A',
      textColor: '#2A2420', subColor: '#7A6A5C', anim: 'fadeUp', intro: 0.9, pattern: 'none', align: 'center' } },
    { id: 'neon', label: '네온', motion: {
      layout: 'center', eyebrow: 'TONIGHT', title: 'NIGHT\nDRIVE', subtitle: '',
      bg: 'gradient', bgColor: '#05010F', bgColor2: '#1A0B3A', angle: 200, accent: '#FF2BD6',
      textColor: '#8CF7FF', subColor: '#FFB8F2', anim: 'zoomIn', intro: 0.6, pattern: 'grid', align: 'center' } },
    { id: 'minimal', label: '미니멀 화이트', motion: {
      layout: 'title', eyebrow: '', title: 'Less, but better', subtitle: '작업 기록',
      bg: 'solid', bgColor: '#FFFFFF', bgColor2: '#FFFFFF', accent: '#111111',
      textColor: '#111111', subColor: '#666666', anim: 'fadeUp', intro: 0.7, pattern: 'none', align: 'center' } },
    { id: 'recipe', label: '레시피 단계', motion: {
      layout: 'lower', eyebrow: 'STEP 2', title: '양파를 갈색이 될 때까지 볶기', subtitle: '',
      bg: 'gradient', bgColor: '#2B1A0E', bgColor2: '#5A3417', angle: 150, accent: '#FFC15E',
      textColor: '#FFFFFF', subColor: '#F2DCC2', anim: 'slideLeft', intro: 0.5, pattern: 'none', align: 'left' } },
    { id: 'subscribe', label: '구독 엔드카드', motion: {
      layout: 'cta', eyebrow: '도움이 됐다면', title: '구독하고\n다음 편 받기', subtitle: '구독 · 좋아요',
      bg: 'gradient', bgColor: '#140B0B', bgColor2: '#3A1212', angle: 160, accent: '#FF3B3B',
      textColor: '#FFFFFF', subColor: '#F1C9C9', anim: 'fadeUp', intro: 0.7, pattern: 'none', align: 'center' } },
    { id: 'sale', label: '할인 안내', motion: {
      layout: 'cta', eyebrow: '이번 주만', title: '전 품목\n30% 할인', subtitle: '프로필 링크에서',
      bg: 'solid', bgColor: '#0F3D2E', bgColor2: '#0F3D2E', accent: '#C6FF4D',
      textColor: '#FFFFFF', subColor: '#BFE8D4', anim: 'zoomIn', intro: 0.5, pattern: 'grid', align: 'center' } },
  ];
  const TEXT_KEYS = ['eyebrow', 'title', 'subtitle'];

  function textTemplate(id) { return TEXT_TEMPLATES.find(t => t.id === id) || null; }

  /* 새 카드용 전체 모양 (문구 포함) */
  function templateMotion(id) {
    const t = textTemplate(id);
    if (!t) return null;
    return S.normalizeMotion(Object.assign({}, S.DEFAULT_MOTION, t.motion));
  }

  /* 지금 카드에 모양만 입힌다 — keepText 면 문구(키커·제목·부제)는 그대로 */
  function applyTemplate(motion, id, opts) {
    const t = textTemplate(id);
    if (!t) return S.normalizeMotion(motion);
    const keepText = !opts || opts.keepText !== false;
    const cur = Object.assign({}, S.DEFAULT_MOTION, motion || {});
    const next = Object.assign({}, cur, t.motion);
    /* 문구가 하나라도 있으면 그대로 두고, 셋 다 비어 있으면 템플릿 문구로 채워 모양이 보이게 한다 */
    const hasText = TEXT_KEYS.some(k => String(cur[k] || '').trim());
    if (keepText && hasText) for (const k of TEXT_KEYS) next[k] = cur[k];
    return S.normalizeMotion(next);
  }

  /* ---------------------------------------------------------------- 스티커 */
  const STICKER_COLORS = ['#FFD34E', '#FF3B3B', '#FFFFFF', '#111111', '#3BA7FF', '#7CE0C3', '#FF2BD6'];
  const FONT = 'Pretendard, Apple SD Gothic Neo, Malgun Gothic, Noto Sans KR, sans-serif';

  function hexColor(c, def) {
    const v = String(c || '').trim();
    return /^#[0-9a-fA-F]{6}$/.test(v) ? v.toUpperCase() : def;
  }
  /* 글자색 — 밝은 바탕엔 검정, 어두운 바탕엔 흰색 */
  function inkOn(hex) {
    const n = parseInt(hex.slice(1), 16);
    const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
    return (0.299 * r + 0.587 * g + 0.114 * b) > 150 ? '#111111' : '#FFFFFF';
  }
  function escXml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  const OUT = 'stroke="#000000" stroke-opacity="0.35" stroke-width="10" stroke-linejoin="round"';

  /* 각 스티커: 512×512 viewBox, c = 주 색, ink = 그 위 글자색 */
  const STICKERS = [
    { id: 'arrow', label: '화살표', draw: (c) =>
      `<path d="M60 216h250v-96l152 136-152 136v-96H60z" fill="${c}" ${OUT}/>` },
    { id: 'arrowDown', label: '아래 화살표', draw: (c) =>
      `<path d="M216 52h80v240h96L256 452 120 292h96z" fill="${c}" ${OUT}/>` },
    { id: 'curve', label: '굽은 화살표', draw: (c) =>
      `<path d="M96 400C96 230 210 140 360 150" fill="none" stroke="${c}" stroke-width="46" stroke-linecap="round"/>` +
      `<path d="M330 80l120 76-120 80z" fill="${c}" stroke="${c}" stroke-width="18" stroke-linejoin="round"/>` },
    { id: 'circle', label: '동그라미', draw: (c) =>
      `<ellipse cx="256" cy="256" rx="200" ry="170" fill="none" stroke="${c}" stroke-width="28" transform="rotate(-8 256 256)"/>` },
    { id: 'star', label: '별', draw: (c) =>
      `<path d="M256 40l62 136 148 16-110 100 32 146-132-76-132 76 32-146L46 192l148-16z" fill="${c}" ${OUT}/>` },
    { id: 'heart', label: '하트', draw: (c) =>
      `<path d="M256 452C120 360 44 284 44 186c0-70 54-122 118-122 44 0 76 22 94 56 18-34 50-56 94-56 64 0 118 52 118 122 0 98-76 174-212 266z" fill="${c}" ${OUT}/>` },
    { id: 'sparkle', label: '반짝', draw: (c) =>
      `<path d="M200 60c14 96 44 126 140 140-96 14-126 44-140 140-14-96-44-126-140-140 96-14 126-44 140-140z" fill="${c}"/>` +
      `<path d="M380 280c8 52 24 68 76 76-52 8-68 24-76 76-8-52-24-68-76-76 52-8 68-24 76-76z" fill="${c}"/>` },
    { id: 'check', label: '체크', draw: (c) =>
      `<path d="M70 270l110 110 262-262" fill="none" stroke="${c}" stroke-width="64" stroke-linecap="round" stroke-linejoin="round"/>` },
    { id: 'cross', label: '엑스', draw: (c) =>
      `<path d="M110 110l292 292M402 110L110 402" fill="none" stroke="${c}" stroke-width="64" stroke-linecap="round"/>` },
    { id: 'bubble', label: '말풍선', text: '...', draw: (c, ink, t) =>
      `<path d="M96 80h320a56 56 0 0 1 56 56v170a56 56 0 0 1-56 56H236l-96 82 18-82h-62a56 56 0 0 1-56-56V136a56 56 0 0 1 56-56z" fill="${c}" ${OUT}/>` +
      `<text x="256" y="252" font-family="${FONT}" font-size="96" font-weight="800" fill="${ink}" text-anchor="middle" dominant-baseline="middle">${escXml(t)}</text>` },
    { id: 'burst', label: '터짐 배지', text: 'NEW', draw: (c, ink, t) => {
      const pts = [];
      for (let i = 0; i < 24; i++) {
        const r = i % 2 ? 168 : 228;
        const a = Math.PI * 2 * i / 24 - Math.PI / 2;
        pts.push(`${(256 + r * Math.cos(a)).toFixed(1)},${(256 + r * Math.sin(a)).toFixed(1)}`);
      }
      return `<polygon points="${pts.join(' ')}" fill="${c}" ${OUT}/>` +
        `<text x="256" y="262" font-family="${FONT}" font-size="${t.length > 3 ? 84 : 108}" font-weight="900" fill="${ink}" text-anchor="middle" dominant-baseline="middle">${escXml(t)}</text>`;
    } },
    { id: 'subscribe', label: '구독 버튼', text: '구독', draw: (c, ink, t) =>
      `<rect x="36" y="176" width="440" height="160" rx="40" fill="${c}" ${OUT}/>` +
      `<path d="M96 206h70a22 22 0 0 1 22 22v56a22 22 0 0 1-22 22H96a22 22 0 0 1-22-22v-56a22 22 0 0 1 22-22z" fill="${ink}" fill-opacity="0.92"/>` +
      `<path d="M118 232l36 24-36 24z" fill="${c}"/>` +
      `<text x="330" y="262" font-family="${FONT}" font-size="92" font-weight="900" fill="${ink}" text-anchor="middle" dominant-baseline="middle">${escXml(t)}</text>` },
    { id: 'tag', label: '라벨', text: 'TIP', draw: (c, ink, t) =>
      `<rect x="40" y="186" width="432" height="140" rx="70" fill="${c}" ${OUT}/>` +
      `<text x="256" y="262" font-family="${FONT}" font-size="${t.length > 4 ? 70 : 88}" font-weight="900" fill="${ink}" text-anchor="middle" dominant-baseline="middle">${escXml(t)}</text>` },
  ];
  function sticker(id) { return STICKERS.find(s => s.id === id) || null; }

  /* 스티커 SVG 문자열 — opts: { color, text } */
  function stickerSvg(id, opts) {
    const s = sticker(id);
    if (!s) return '';
    const o = opts || {};
    const c = hexColor(o.color, STICKER_COLORS[0]);
    const ink = inkOn(c);
    const text = s.text !== undefined ? String(o.text === undefined || o.text === '' ? s.text : o.text).slice(0, 8) : '';
    return `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">${s.draw(c, ink, text)}</svg>`;
  }

  function fileName(id, opts) {
    const c = hexColor((opts || {}).color, STICKER_COLORS[0]).slice(1).toLowerCase();
    return `sticker-${id}-${c}.png`;
  }

  /* 브라우저: SVG → PNG File (글꼴이 늦게 실리면 글자 스티커가 기본 글꼴로 구워지므로 먼저 기다린다) */
  async function rasterize(id, opts, size) {
    const svg = stickerSvg(id, opts);
    if (!svg) throw new Error('알 수 없는 스티커입니다.');
    const doc = global.document;
    if (doc && doc.fonts && doc.fonts.ready) { try { await doc.fonts.ready; } catch (e) { /* 무시 */ } }
    const px = Math.max(64, Math.min(1024, size || 512));
    const url = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    const img = new global.Image();
    img.decoding = 'async';
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = () => reject(new Error('스티커 그림을 만들지 못했습니다.'));
      img.src = url;
    });
    const canvas = doc.createElement('canvas');
    canvas.width = px; canvas.height = px;
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, px, px);
    ctx.drawImage(img, 0, 0, px, px);
    const blob = await new Promise((resolve, reject) => canvas.toBlob(b => (b ? resolve(b) : reject(new Error('PNG 를 만들지 못했습니다.'))), 'image/png'));
    return new global.File([blob], fileName(id, opts), { type: 'image/png', lastModified: Date.now() });
  }

  function previewUrl(id, opts) {
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(stickerSvg(id, opts));
  }

  SE.templates = {
    TEXT_TEMPLATES, textTemplate, templateMotion, applyTemplate,
    STICKERS, STICKER_COLORS, sticker, stickerSvg, fileName, rasterize, previewUrl, inkOn,
  };
})(window);
