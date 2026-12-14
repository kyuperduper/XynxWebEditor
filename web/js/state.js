/* ============================================================
   state.js — 프로젝트(project.json) 모델 · v2 멀티 클립
   하나의 프로젝트에 여러 영상/사진 클립 + 전환 + 자유 위치 자막 +
   BGM 트랙을 담는다. 모든 편집 값은 이 객체 하나에 모여 있고,
   그대로 JSON 으로 내보내 로컬 FFmpeg 엔진에 보낸다.

   v1(단일 영상 + segments) 프로젝트도 그대로 읽는다:
   segments 하나하나가 같은 원본을 쓰는 클립으로 변환된다.
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});

  /* ---------- 출력 비율 프리셋 ---------- */
  const ASPECTS = [
    { id: '9:16', label: '9:16', name: '세로', note: '쇼츠 · 릴스', width: 1080, height: 1920 },
    { id: '4:5', label: '4:5', name: '피드', note: '인스타 피드', width: 1080, height: 1350 },
    { id: '1:1', label: '1:1', name: '정사각', note: '정사각형', width: 1080, height: 1080 },
    { id: '16:9', label: '16:9', name: '가로', note: '유튜브 · 가로', width: 1920, height: 1080 },
  ];
  const DEFAULT_ASPECT = '9:16';

  /* ---------- 전환(클립 사이) ---------- */
  const TRANSITION_TYPES = ['none', 'fade', 'dissolve', 'wipeleft'];
  const TRANSITION_LABELS = {
    none: '없음', fade: '페이드', dissolve: '디졸브', wipeleft: '와이프',
  };
  const TRANSITION_MIN = 0.1;
  const TRANSITION_MAX = 1.0;
  const DEFAULT_TRANSITION = { type: 'none', duration: 0.4 };

  /* ---------- 오디오 간 디졸브 (A1·A2… 같은 트랙에서 이어지는 두 블록) ----------
     V1 클립 전환과 달리 '영상'이 아니라 소리만 겹친다. 앞 블록(a)의 transition 에 담는다.
       · 두 블록이 맞닿아 있으면(간격 ≤ 0.08초) 경계 중심으로 최대 d/2 씩, 원본에 여유(핸들)가
         있는 만큼 겹쳐 등출력(cos/sin)으로 넘긴다 — 타임라인 길이는 그대로다.
       · 겹칠 여유가 전혀 없으면 경계 앞 d/2 페이드아웃 + 뒤 d/2 페이드인(같은 곡선)으로
         부드럽게 넘긴다(이때만 경계에서 잠깐 작아진다).
       · 이미 타임라인에서 겹쳐 놓은 두 블록도 그 겹침을 크로스페이드 구간으로 쓴다. */
  const AUDIO_DISSOLVE_MIN = 0.1;
  const AUDIO_DISSOLVE_MAX = 3.0;
  const AUDIO_DISSOLVE_EPS = 0.08;   /* 맞닿음 허용 오차(초) */
  const DEFAULT_AUDIO_TRANSITION = { type: 'none', duration: 0 };

  /* ---------- 클립 ---------- */
  const CLIP_MIN = 0.2;              /* 클립 최소 길이(초) */
  const IMAGE_DEFAULT_DURATION = 3;  /* 사진 클립 기본 길이 */
  const IMAGE_MAX_DURATION = 60;
  const SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];

  /* ---------- 자막 ---------- */
  /* x, y 는 화면 기준 정규화 좌표(0~1)로, 자막 블록의 '중심'이다.
     position(top/middle/bottom)은 예전 프로젝트 호환용이며 y 로 변환된다. */
  const POSITION_Y = { top: 0.16, middle: 0.5, bottom: 0.82 };
  /* fadeIn / fadeOut: 자막이 나타나고(초) 사라지는(초) 시간. 0 이면 즉시.
     애니메이션(anim)과 별개로 곱해진다 — v61 은 프리뷰(render-core)와 FFmpeg(ASS \fad)에 같은 값을 쓴다. */
  const DEFAULT_SUBTITLE = {
    text: '',
    position: 'bottom',
    x: 0.5,
    y: 0.82,
    fontSize: 64,
    color: '#FFFFFF',
    bold: true,
    background: 'box',
    bgColor: '#000000',
    bgOpacity: 0.55,
    fadeIn: 0,
    fadeOut: 0,
  };
  const SUB_FADE_MAX = 5;

  /* ---------- 색감(필터) ----------
     프리셋은 밝기·대비·채도 세 값의 묶음이다. 프리뷰는 Canvas ctx.filter,
     FFmpeg 는 eq=brightness:contrast:saturation 으로 같은 값을 적용한다. */
  const FILTER_PRESETS = [
    { id: 'none', label: '기본', brightness: 0, contrast: 1, saturation: 1 },
    { id: 'vivid', label: '선명', brightness: 0.02, contrast: 1.10, saturation: 1.30 },
    { id: 'cinema', label: '시네마', brightness: -0.03, contrast: 1.16, saturation: 0.90 },
    { id: 'mono', label: '흑백', brightness: 0, contrast: 1.08, saturation: 0 },
    { id: 'soft', label: '소프트', brightness: 0.04, contrast: 0.95, saturation: 0.92 },
    { id: 'punch', label: '강렬', brightness: 0, contrast: 1.25, saturation: 1.18 },
  ];
  const DEFAULT_FILTER = { preset: 'none', brightness: 0, contrast: 1, saturation: 1 };

  /* ---------- 비주얼 이펙트 ----------
     캔버스(render-core.js)와 FFmpeg(local/render.py)가 같은 이름을 같은 뜻으로 적용한다. */
  const VISUAL_EFFECTS = [
    { id: 'none', label: '없음' },
    { id: 'vignette', label: '비네트' },
    { id: 'blur', label: '블러' },
    { id: 'glitch', label: '글리치' },
    { id: 'grain', label: '그레인' },
    { id: 'shake', label: '흔들림' },
    { id: 'retro', label: '레트로' },
    { id: 'mirror', label: '거울' },
  ];
  const VISUAL_IDS = VISUAL_EFFECTS.map(v => v.id);

  /* ---------- 음성 변조 프리셋 (웹 필터 + FFmpeg equalizer/tremolo) ---------- */
  const VOICE_PRESETS = [
    { id: 'none', label: '기본' },
    /* v61 — 작은 말소리를 또렷하게: 고역 노이즈 억제(highpass) + FFT 노이즈 감쇄(afftdn)
       + 자동 레벨(dynaudnorm) + 컴프레서로 작은 소리만 올린다(노이즈를 함께 키우지 않는다). */
    { id: 'speech', label: '음성 보정' },
    { id: 'high', label: '높은톤' },
    { id: 'low', label: '저음' },
    { id: 'robot', label: '로봇' },
  ];
  /* 볼륨 상한 — 작은 말소리를 키울 수 있게 300%(약 +9.5dB)까지 */
  const VOLUME_MAX = 3;
  const VOICE_IDS = VOICE_PRESETS.map(v => v.id);

  /* ---------- 모션 그래픽 카드 (v63) ----------
     오프닝 타이틀·핵심 문구·CTA 엔드카드처럼 미디어 없이 배경과 글자만으로 만드는 장면.
     클립 종류 kind:'motion' 으로 V1 시퀀스에 들어가 전환·길이 규칙을 그대로 따른다.
     그리는 규칙은 web/js/motion.js(프리뷰·브라우저 내보내기)와 local/motion.py(FFmpeg)가
     같은 값·같은 식을 쓴다 — 두 곳의 숫자를 바꾸면 반드시 함께 바꾼다. */
  const MOTION_LAYOUTS = [
    { id: 'title', label: '오프닝 타이틀', note: '작은 키커 + 큰 제목 + 포인트 라인 + 부제' },
    { id: 'center', label: '핵심 문구', note: '화면 가운데 큰 문장' },
    { id: 'cta', label: 'CTA 엔드카드', note: '제목 + 포인트 색 버튼' },
    { id: 'lower', label: '하단 자막 카드', note: '왼쪽 정렬 · 화면 아래쪽' },
    { id: 'color', label: '단색 카드', note: '글자 없이 색만 (내용은 직접 입력)' },
  ];
  const MOTION_LAYOUT_IDS = MOTION_LAYOUTS.map(m => m.id);
  const MOTION_ANIMS = [
    { id: 'fadeUp', label: '페이드 업' },
    { id: 'slideLeft', label: '슬라이드' },
    { id: 'zoomIn', label: '줌 인' },
    { id: 'typewriter', label: '타이핑' },
    { id: 'none', label: '없음(정지)' },
  ];
  const MOTION_ANIM_IDS = MOTION_ANIMS.map(m => m.id);
  const MOTION_BGS = ['gradient', 'solid'];
  const MOTION_PATTERNS = ['grid', 'none'];
  const MOTION_MIN = 0.5;
  const MOTION_MAX = 30;
  const DEFAULT_MOTION = {
    layout: 'title',
    eyebrow: '',
    title: '',
    subtitle: '',
    bg: 'gradient',
    bgColor: '#0B0F18',
    bgColor2: '#23324A',
    angle: 160,
    accent: '#FFD34E',
    textColor: '#FFFFFF',
    subColor: '#C9D2E0',
    align: 'center',
    anim: 'fadeUp',
    intro: 0.7,
    pattern: 'grid',
  };
  const MOTION_TEXT_MAX = 240;

  /* ---------- 자막 애니메이션 ---------- */
  const SUB_ANIMS = [
    { id: 'none', label: '없음' },
    { id: 'fade', label: '페이드' },
    { id: 'pop', label: '팝' },
    { id: 'slideUp', label: '슬라이드' },
    { id: 'typewriter', label: '타이핑' },
  ];
  const SUB_ANIM_IDS = SUB_ANIMS.map(s => s.id);

  /* v69 — 자막 글꼴. css 는 캔버스 프리뷰, ass 는 FFmpeg(libass) 가 찾을 글꼴 이름.
     Pretendard 만 앱에 들어 있고, 나머지는 기기·엔진 컴퓨터에 깔린 글꼴을 쓴다(없으면 기본 글꼴). */
  const SUB_FONTS = [
    { id: 'pretendard', label: 'Pretendard', css: '"Pretendard","Apple SD Gothic Neo","Malgun Gothic","Noto Sans KR",sans-serif', ass: 'Pretendard' },
    { id: 'serif', label: '명조', css: '"Noto Serif KR","Nanum Myeongjo","AppleMyungjo","Batang",serif', ass: 'Noto Serif KR' },
    { id: 'round', label: '둥근 고딕', css: '"NanumSquareRound","Jua","Apple SD Gothic Neo",sans-serif', ass: 'NanumSquareRound' },
    { id: 'hand', label: '손글씨', css: '"Nanum Pen Script","Gaegu","Apple SD Gothic Neo",cursive', ass: 'Nanum Pen Script' },
    { id: 'mono', label: '고정폭', css: '"D2Coding","Menlo","Consolas",monospace', ass: 'D2Coding' },
  ];
  const SUB_FONT_IDS = SUB_FONTS.map(f => f.id);
  function subFont(id) { return SUB_FONTS.find(f => f.id === id) || SUB_FONTS[0]; }

  /* v69 — 말하는 단어 강조. none: 끔, color: 지금 단어 글자색, box: 지금 단어 뒤에 색 상자 */
  const SUB_HIGHLIGHTS = [
    { id: 'none', label: '끔' },
    { id: 'color', label: '글자색' },
    { id: 'box', label: '상자' },
  ];
  const SUB_HL_IDS = SUB_HIGHLIGHTS.map(h => h.id);
  const SUB_WORDS_MAX = 120;

  /* v69 — 자막 스타일 프리셋 (모양만 바꾸고 글·시간은 그대로 둔다) */
  const SUB_PRESETS = [
    { id: 'classic', label: '기본 상자', style: { fontFamily: 'pretendard', fontSize: 64, color: '#FFFFFF', bold: true, background: 'box', bgColor: '#000000', bgOpacity: 0.55, anim: 'none', hl: 'none' } },
    { id: 'shorts', label: '쇼츠 강조', style: { fontFamily: 'pretendard', fontSize: 78, color: '#FFFFFF', bold: true, background: 'outline', bgColor: '#000000', bgOpacity: 0.9, anim: 'pop', hl: 'color', hlColor: '#FFE14D' } },
    { id: 'karaoke', label: '노래방', style: { fontFamily: 'round', fontSize: 70, color: '#FFFFFF', bold: true, background: 'outline', bgColor: '#1B1B1B', bgOpacity: 0.9, anim: 'fade', hl: 'color', hlColor: '#4DD2FF' } },
    { id: 'boxword', label: '단어 상자', style: { fontFamily: 'pretendard', fontSize: 72, color: '#FFFFFF', bold: true, background: 'none', bgColor: '#000000', bgOpacity: 0, anim: 'none', hl: 'box', hlColor: '#7C4DFF' } },
    { id: 'news', label: '뉴스 하단', style: { fontFamily: 'pretendard', fontSize: 54, color: '#FFFFFF', bold: false, background: 'box', bgColor: '#0B2A5B', bgOpacity: 0.85, anim: 'slideUp', hl: 'none' } },
    { id: 'movie', label: '영화 자막', style: { fontFamily: 'serif', fontSize: 56, color: '#FFF7E0', bold: false, background: 'outline', bgColor: '#000000', bgOpacity: 0.9, anim: 'fade', hl: 'none' } },
    { id: 'diary', label: '손글씨 일기', style: { fontFamily: 'hand', fontSize: 84, color: '#2B2B2B', bold: false, background: 'box', bgColor: '#FFFFFF', bgOpacity: 0.8, anim: 'typewriter', hl: 'none' } },
  ];
  const SUB_STYLE_KEYS = ['fontFamily', 'fontSize', 'color', 'bold', 'background', 'bgColor', 'bgOpacity', 'anim', 'hl', 'hlColor'];

  /* 단어 시간 목록 정리 — 자막 시작에서 잰 초(상대 시각). 자막을 옮겨도 단어가 따라간다.
     s<e, 시간순, 자막 길이 안. */
  function normalizeWords(list, start, end) {
    if (!Array.isArray(list) || !list.length) return [];
    const out = [];
    let last = start;
    for (const w of list) {
      if (!w) continue;
      const text = String(w.w !== undefined ? w.w : (w.word !== undefined ? w.word : '')).trim().slice(0, 40);
      if (!text) continue;
      let s = clamp(num(w.s !== undefined ? w.s : w.start, last), start, end);
      let e = clamp(num(w.e !== undefined ? w.e : w.end, s + 0.2), start, end);
      if (s < last) s = last;
      if (e < s + 0.02) e = Math.min(end, s + 0.02);
      out.push({ w: text, s: round(s, 3), e: round(e, 3) });
      last = s;
      if (out.length >= SUB_WORDS_MAX) break;
    }
    return out;
  }

  /* 자막 글을 공백 단위 낱말로 나눈다. 각 낱말의 글자 위치 [a, b) 도 준다. */
  function subtitleTokens(text) {
    const str = String(text || '');
    const out = [];
    const re = /\S+/g;
    let m;
    while ((m = re.exec(str))) out.push({ w: m[0], a: m.index, b: m.index + m[0].length });
    return out;
  }

  /* 낱말마다 언제 강조할지 [{w, a, b, s, e}]. 받아쓰기 단어 수와 낱말 수가 같으면 그 시간을 쓰고,
     아니면(글을 고쳤거나 단어 정보가 없으면) 자막 길이를 글자 수 비율로 나눈다.
     웹 프리뷰와 FFmpeg(render.py word_timings)이 같은 규칙을 쓴다. */
  function wordTimings(sub) {
    const toks = subtitleTokens(sub && sub.text);
    if (!toks.length) return [];
    const start = num(sub.start, 0);
    const end = Math.max(start + 0.05, num(sub.end, start + 1));
    const words = Array.isArray(sub.words) ? sub.words : [];
    if (words.length === toks.length) {
      return toks.map((t, i) => {
        const s = clamp(start + num(words[i].s, 0), start, end);
        const next = i + 1 < toks.length ? clamp(start + num(words[i + 1].s, end - start), start, end) : end;
        return Object.assign({}, t, { s: round(s, 3), e: round(Math.max(s, next), 3) });
      });
    }
    const total = toks.reduce((n, t) => n + t.w.length, 0) || 1;
    let at = start;
    return toks.map((t, i) => {
      const len = (end - start) * (t.w.length / total);
      const s = at;
      const e = i === toks.length - 1 ? end : at + len;
      at = e;
      return Object.assign({}, t, { s: round(s, 3), e: round(e, 3) });
    });
  }

  /* t 시각에 강조할 낱말 순번(없으면 -1) */
  function activeWordIndex(sub, t) {
    if (!sub || !SUB_HL_IDS.includes(sub.hl) || sub.hl === 'none') return -1;
    const list = wordTimings(sub);
    for (let i = 0; i < list.length; i += 1) {
      if (t >= list[i].s - 1e-6 && t < list[i].e - 1e-6) return i;
    }
    return -1;
  }

  /* 프리셋의 모양만 자막에 입힌다 (글·시간·위치·단어 정보는 그대로) */
  function applySubPreset(sub, presetId) {
    const preset = SUB_PRESETS.find(p => p.id === presetId);
    if (!sub || !preset) return sub;
    for (const k of SUB_STYLE_KEYS) {
      if (preset.style[k] !== undefined) sub[k] = preset.style[k];
    }
    return sub;
  }

  /* 사용자가 만든 프리셋 — 지금 자막의 모양만 뽑는다 */
  function subStyleOf(sub) {
    const out = {};
    for (const k of SUB_STYLE_KEYS) if (sub && sub[k] !== undefined) out[k] = sub[k];
    return out;
  }

  /* ---------- 속도 커브 ----------
     커브는 같은 원본 구간을 여러 조각(클립)으로 나눠 각기 다른 배속을 주는 방식이다.
     웹 재생·브라우저 내보내기·FFmpeg 렌더가 모두 '상수 배속 클립'만 다루므로 결과가 같다. */
  const SPEED_CURVES = [
    { id: 'none', label: '기본', steps: [1] },
    { id: 'accel', label: '가속', steps: [0.55, 1.0, 1.75] },
    { id: 'decel', label: '감속', steps: [1.75, 1.0, 0.55] },
    { id: 'jump', label: '점프', steps: [2.6, 0.55] },
  ];
  const SPEED_CURVE_IDS = SPEED_CURVES.map(c => c.id);

  /* ---------- 효과음(SFX) 12종 ----------
     외부 파일 없이 브라우저(WebAudio PCM)와 FFmpeg(local/sfx.py)가 같은 수식으로 만든다. */
  const SFX_KINDS = [
    { id: 'whoosh', label: '슈웅', duration: 0.55 },
    { id: 'pop', label: '팝', duration: 0.16 },
    { id: 'click', label: '찰칵', duration: 0.18 },
    { id: 'dingdong', label: '딩동', duration: 0.85 },
    { id: 'boing', label: '뿅', duration: 0.42 },
    { id: 'dun', label: '두둥', duration: 1.1 },
    { id: 'glitch', label: '글리치', duration: 0.45 },
    { id: 'sparkle', label: '반짝', duration: 0.8 },
    { id: 'ring', label: '띠링', duration: 0.6 },
    { id: 'thud', label: '쿵', duration: 0.3 },
    { id: 'swish', label: '스위시', duration: 0.34 },
    { id: 'notify', label: '알림', duration: 0.9 },
  ];
  const SFX_IDS = SFX_KINDS.map(s => s.id);
  function sfxKind(id) { return SFX_KINDS.find(s => s.id === id) || SFX_KINDS[0]; }

  const DEFAULT_CHROMA = { enabled: false, color: '#00FF00', similarity: 0.32, blend: 0.12 };

  /* ---------- AI 누끼(배경 제거) ----------
     enabled + mode(원본/단색/블러). maskPath 는 FFmpeg 엔진이 만든 마스크 파일 경로다.
     웹 프리뷰는 브라우저 AI(Selfie Segmentation) 마스크를 실시간으로 쓴다. */
  const BG_MODES = [
    { id: 'original', label: '원본' },
    { id: 'solid', label: '단색' },
    { id: 'blur', label: '블러' },
  ];
  const BG_IDS = BG_MODES.map(b => b.id);
  const DEFAULT_BG_REMOVE = { enabled: false, mode: 'blur', color: '#101014', feather: 0.35, maskPath: '' };
  const DEFAULT_VISUAL = { effect: 'none', intensity: 1 };
  const CLIP_FADE_MAX = 5;
  /* 화면 맞춤 줌(크롭) 허용 범위 — 1 미만 = 화면보다 작게 축소 (render-core.js · local/render.py 동일) */
  const CROP_ZOOM_MIN = 0.2;
  const CROP_ZOOM_MAX = 4;
  const PIP_MIN = 0.3;
  const PIP_MAX = 60;

  /* ---------- BGM ---------- */
  /* trackStart: 타임라인에서 BGM 블록이 시작하는 시각(초)
     trimStart / trimEnd: 오디오 파일 안에서 쓰는 구간(초)
     duration: 오디오 파일 전체 길이 */
  const DEFAULT_BGM = {
    volume: 0.35, loop: true, muted: false, name: '',
    mediaId: '', duration: 0, trackStart: 0, trimStart: 0, trimEnd: 0,
    fadeIn: 0, fadeOut: 0,
  };

  const DEFAULT_AUDIO = { volume: 1, muted: false };

  /* ---------------------------------------------------------------- 유틸 */
  function uid(prefix) {
    return (prefix || 'id') + '_' + Math.random().toString(36).slice(2, 9);
  }
  function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }
  function num(v, def) {
    const n = typeof v === 'number' ? v : parseFloat(v);
    return Number.isFinite(n) ? n : def;
  }
  function round(v, d) {
    const p = Math.pow(10, d || 0);
    return Math.round(v * p) / p;
  }
  function hex(v, def) {
    const s = String(v || '').trim();
    if (/^#[0-9a-f]{6}$/i.test(s)) return s.toUpperCase();
    if (/^#[0-9a-f]{3}$/i.test(s)) return ('#' + s.slice(1).split('').map(c => c + c).join('')).toUpperCase();
    return def;
  }

  /* ---------------------------------------------------------------- 생성 */
  function createProject() {
    const a = aspectById(DEFAULT_ASPECT);
    const p = {
      app: 'shorts-editor',
      version: 3,
      aspect: a.id,
      output: { width: a.width, height: a.height, fps: 30, crf: 18, preset: 'medium' },
      clips: [],
      audio: { ...DEFAULT_AUDIO },
      bgm: { ...DEFAULT_BGM },
      subtitles: [],
      pips: [],
      sfx: [],
      tracks: [],
      /* v64 — 자석 붙이기(자동 붙임). OFF = 자유 배치(빈 공간 허용), ON = 캡컷식으로 빈틈 없이 이어 붙임 */
      magnet: false,
      createdAt: new Date().toISOString(),
      ducking: normalizeDucking(null),
    };
    syncTracks(p);
    return p;
  }

  function createClip(raw) {
    return normalizeClip(raw);
  }

  /* ---------------------------------------------------------------- 비율 */
  function aspectById(id) {
    const s = String(id || '').trim();
    return ASPECTS.find(a => a.id === s) || null;
  }
  function aspectByRatio(w, h) {
    const width = num(w, 0), height = num(h, 0);
    if (width <= 0 || height <= 0) return '';
    const r = width / height;
    const hit = ASPECTS.find(a => Math.abs(a.width / a.height - r) < 0.005);
    return hit ? hit.id : '';
  }
  function applyAspect(project, id) {
    const a = aspectById(id) || aspectById(DEFAULT_ASPECT);
    project.aspect = a.id;
    project.output.width = a.width;
    project.output.height = a.height;
    return a;
  }

  /* 첫 미디어의 실제 해상도로 고를 비율 — 가로는 16:9 · 세로는 9:16 · 정사각은 1:1.
     프리셋과 정확히 맞는 비율(4:5 등)이면 그 프리셋을 그대로 쓴다. */
  function aspectForMedia(w, h) {
    const width = num(w, 0), height = num(h, 0);
    if (width <= 0 || height <= 0) return '';
    const exact = aspectByRatio(width, height);
    if (exact) return exact;
    if (width > height) return '16:9';
    if (height > width) return '9:16';
    return '1:1';
  }

  /* 화면에 그릴 미디어(클립·레이어·PIP)가 하나라도 있는지 —
     빈 캔버스에서는 안전영역 가이드를 그리지 않는다. */
  function hasVisualMedia(project) {
    if (!project) return false;
    if ((project.clips || []).some(c => c && (c.mediaId || c.kind === 'freeze' || c.kind === 'motion'))) return true;
    if ((project.pips || []).length) return true;
    for (const tr of (project.tracks || [])) {
      if (!tr || tr.type !== 'video' || tr.legacy) continue;
      if (Array.isArray(tr.items) && tr.items.length) return true;
    }
    return false;
  }

  /* ================================================================ V1 자유 배치 (v64)
     V1 클립은 각자 타임라인 시작 시각 `tlStart`(초)를 들고 있다.
       · tlStart 가 없는 예전 저장본·외부 JSON 은 앞 클립이 끝나는 자리에서 이어 붙인다(하위 호환).
       · 클립 배열 순서 = 타임라인 순서다(겹치지 않게 유지).
       · 클립 길이를 줄이거나 제자리 삭제해도 뒤 클립은 제자리에 남는다 → 빈 공간(갭)이 생긴다.
       · 자석 붙이기(project.magnet)가 켜져 있으면 조작 뒤 빈 공간을 닫아 캡컷처럼 이어 붙인다.
     ================================================================ */
  const GAP_EPS = 0.01;          /* 이보다 작은 틈은 '맞붙은 경계'로 본다 (전환·연속 컷 판정) */

  function clipHasTLStart(clip) {
    return !!clip && Number.isFinite(Number(clip.tlStart));
  }

  /* 예전 저장본 마이그레이션 — tlStart 가 없는 V1 클립에 순차 누적 위치를 박아 넣는다.
     이미 있으면 손대지 않는다(자유 배치 유지). */
  function migrateClips(project) {
    const clips = (project && project.clips) || [];
    let prevEnd = 0;
    for (const clip of clips) {
      if (!clip) continue;
      if (!clipHasTLStart(clip)) clip.tlStart = round(prevEnd, 3);
      clip.tlStart = round(Math.max(0, num(clip.tlStart, prevEnd)), 3);
      prevEnd = clip.tlStart + clipDuration(clip);
    }
    return prevEnd;
  }

  /* V1 마지막 클립이 끝나는 시각 — 새 클립을 이어 붙일 자리 */
  function v1Tail(project) {
    let end = 0;
    for (const clip of ((project && project.clips) || [])) {
      if (!clip) continue;
      end = Math.max(end, num(clip.tlStart, end) + clipDuration(clip));
    }
    return end;
  }

  /* 배치 정리 — 배열을 타임라인 순서로 세우고, 겹친 클립을 앞 클립 끝으로 밀어 낸다.
     opts.close = true 면 빈 공간까지 모두 닫는다(자석 붙이기). */
  function normalizeClipLayout(project, opts) {
    const o = opts || {};
    const clips = (project && project.clips) || [];
    if (!clips.length) return;
    const before = new Map();
    clips.forEach((c, i) => { if (c) before.set(c, i); });
    clips.sort((a, b) => {
      const d = num(a && a.tlStart, 0) - num(b && b.tlStart, 0);
      if (Math.abs(d) > 1e-6) return d;
      return (before.get(a) || 0) - (before.get(b) || 0);
    });
    let prevEnd = 0;
    for (let i = 0; i < clips.length; i++) {
      const clip = clips[i];
      if (!clip) continue;
      let start = num(clip.tlStart, prevEnd);
      if (!Number.isFinite(start)) start = prevEnd;
      if (i === 0) start = Math.max(0, start);
      else if (o.close) start = prevEnd;
      else if (start < prevEnd - 0.0005) start = prevEnd;   /* 겹침 → 앞 클립 끝으로 */
      clip.tlStart = round(Math.max(0, start), 3);
      prevEnd = clip.tlStart + clipDuration(clip);
    }
  }

  /* 빈 공간(갭) 목록 — [{ index: 이 갭 뒤에 오는 클립 인덱스, start, duration }]
     index === 0 이면 첫 클립 앞의 빈 공간이다. */
  function v1Gaps(project) {
    const out = [];
    let prevEnd = 0;
    const clips = (project && project.clips) || [];
    for (let i = 0; i < clips.length; i++) {
      const clip = clips[i];
      if (!clip) continue;
      const start = num(clip.tlStart, prevEnd);
      if (start - prevEnd > GAP_EPS) out.push({ index: i, start: round(prevEnd, 3), duration: round(start - prevEnd, 3) });
      prevEnd = start + clipDuration(clip);
    }
    return out;
  }

  function hasV1Gaps(project) {
    return v1Gaps(project).length > 0;
  }

  /* 갭이 있는가 / 그 앞 클립이 무엇인가 — 타임라인·메뉴가 '빈 공간 당기기'를 보여 줄지 판단한다 */
  function gapBeforeClip(project, clipId) {
    const clips = (project && project.clips) || [];
    const i = clips.findIndex(c => c && c.id === clipId);
    if (i < 0) return 0;
    const prevEnd = i > 0 ? num(clips[i - 1].tlStart, 0) + clipDuration(clips[i - 1]) : 0;
    return Math.max(0, num(clips[i].tlStart, 0) - prevEnd);
  }

  /* 이 클립 앞의 빈 공간을 닫는다 — 클립을 앞 클립 끝(첫 클립이면 0초)으로 당긴다.
     뒤 클립은 그대로 — 그래서 클립 뒤에 빈 공간이 생긴다. */
  function closeGapBefore(project, clipId) {
    const clips = (project && project.clips) || [];
    const i = clips.findIndex(c => c && c.id === clipId);
    if (i < 0) return 0;
    const clip = clips[i];
    const prevEnd = i > 0 ? num(clips[i - 1].tlStart, 0) + clipDuration(clips[i - 1]) : 0;
    const moved = num(clip.tlStart, 0) - prevEnd;
    if (moved <= GAP_EPS) return 0;
    clip.tlStart = round(prevEnd, 3);
    return moved;
  }

  /* V2·V3·글자·오디오는 그대로 두고, 이 클립 뒤(배열상 뒤) V1 클립만 delta 만큼 민다 */
  function shiftClipsAfter(project, clipId, delta, opts) {
    const o = opts || {};
    const clips = (project && project.clips) || [];
    const i = clips.findIndex(c => c && c.id === clipId);
    if (i < 0 || !delta) return;
    const from = o.includeSelf ? i : i + 1;
    for (let k = from; k < clips.length; k++) {
      const c = clips[k];
      if (!c) continue;
      c.tlStart = round(Math.max(0, num(c.tlStart, 0) + delta), 3);
    }
  }

  /* 리플 삭제 — 클립을 지우고, 뒤 클립을 그 길이만큼 당겨 빈 공간을 남기지 않는다.
     (겹치게 당겨지면 normalizeClipLayout 이 앞 클립 끝으로 정리한다) */
  function rippleDeleteClip(project, clipId) {
    const clips = (project && project.clips) || [];
    const i = clips.findIndex(c => c && c.id === clipId);
    if (i < 0) return null;
    const dur = clipDuration(clips[i]);
    clips.splice(i, 1);
    for (let k = i; k < clips.length; k++) {
      if (!clips[k]) continue;
      clips[k].tlStart = round(Math.max(0, num(clips[k].tlStart, 0) - dur), 3);
    }
    normalizeClipLayout(project);
    return { duration: dur };
  }

  /* 제자리 삭제 — 클립만 지우고 뒤 클립은 그 자리에 둔다(빈 공간 유지) */
  function deleteClipInPlace(project, clipId) {
    const clips = (project && project.clips) || [];
    const i = clips.findIndex(c => c && c.id === clipId);
    if (i < 0) return null;
    const dur = clipDuration(clips[i]);
    const start = num(clips[i].tlStart, 0);
    clips.splice(i, 1);
    return { duration: dur, start };
  }

  /* 자석 붙이기 — 모든 빈 공간을 닫아 0초부터 빈틈 없이 잇는다 */
  function closeAllGaps(project) {
    const had = v1Gaps(project);
    normalizeClipLayout(project, { close: true });
    return had.length;
  }

  /* 자석 붙이기 설정 — 켜면 곧바로 빈 공간을 닫는다 */
  function setMagnet(project, on) {
    if (!project) return false;
    project.magnet = !!on;
    if (project.magnet) closeAllGaps(project);
    return project.magnet;
  }

  /* ---------------------------------------------------------------- 클립 */
  function normalizeClip(raw) {
    const rawKind = String((raw && raw.kind) || 'video');
    const kind = rawKind === 'image' ? 'image'
      : (rawKind === 'freeze' ? 'freeze' : (rawKind === 'motion' ? 'motion' : 'video'));
    const srcDur = Math.max(0, num(raw && raw.sourceDuration, 0));
    let start = Math.max(0, num(raw && raw.start, 0));
    const stillKind = kind === 'image' || kind === 'freeze' || kind === 'motion';
    let end = num(raw && raw.end, stillKind ? (kind === 'freeze' ? 1.5 : IMAGE_DEFAULT_DURATION) : (srcDur || 1));
    if (kind === 'video') {
      if (srcDur > 0) {
        start = clamp(start, 0, Math.max(0, srcDur - CLIP_MIN));
        end = clamp(end, 0, srcDur);
      }
      if (end - start < CLIP_MIN) end = Math.min(srcDur || start + IMAGE_DEFAULT_DURATION, start + IMAGE_DEFAULT_DURATION);
    } else {
      start = 0;
      end = clamp(end, CLIP_MIN, IMAGE_MAX_DURATION);
      if (!(end >= CLIP_MIN)) end = IMAGE_DEFAULT_DURATION;
    }
    const speed = clamp(num(raw && raw.speed, 1), 0.25, 4);
    const crop = (raw && raw.crop) || {};
    const f = (raw && raw.filter) || {};
    const preset = FILTER_PRESETS.some(x => x.id === f.preset) ? f.preset : 'none';
    const durForClip = stillKind ? end : Math.max(0.01, (end - start) / speed);
    const out = {
      id: (raw && raw.id) || uid('clip'),
      kind,
      mediaId: String((raw && raw.mediaId) || ''),
      name: String((raw && raw.name) || '').slice(0, 160),
      width: Math.max(0, Math.round(num(raw && raw.width, 0))),
      height: Math.max(0, Math.round(num(raw && raw.height, 0))),
      sourceDuration: round(srcDur, 3),
      start: round(start, 3),
      end: round(end, 3),
      speed: round(speed, 3),
      volume: clamp(num(raw && raw.volume, 1), 0, VOLUME_MAX),
      muted: !!(raw && raw.muted),
      crop: {
        /* 1 미만도 허용 — 화면보다 작게 줄여 자유롭게 배치(핀치 축소). render-core.js·render.py 와 같은 범위 */
        zoom: clamp(num(crop.zoom, 1), CROP_ZOOM_MIN, CROP_ZOOM_MAX),
        panX: clamp(num(crop.panX, 0), -1, 1),
        panY: clamp(num(crop.panY, 0), -1, 1),
      },
      filter: {
        preset,
        brightness: round(clamp(num(f.brightness, 0), -0.5, 0.5), 3),
        contrast: round(clamp(num(f.contrast, 1), 0.4, 2), 3),
        saturation: round(clamp(num(f.saturation, 1), 0, 3), 3),
      },
      transition: normalizeTransition(raw && raw.transition),
      visual: normalizeVisual(raw && raw.visual),
      chroma: normalizeChroma(raw && raw.chroma),
      bgRemove: normalizeBgRemove(raw && raw.bgRemove),
      fadeIn: round(clamp(num(raw && raw.fadeIn, 0), 0, CLIP_FADE_MAX), 2),
      fadeOut: round(clamp(num(raw && raw.fadeOut, 0), 0, CLIP_FADE_MAX), 2),
      voice: VOICE_IDS.includes(raw && raw.voice) ? raw.voice : 'none',
      denoise: !!(raw && raw.denoise),
      reverse: !!(raw && raw.reverse),
      freezeAt: round(Math.max(0, num(raw && raw.freezeAt, start)), 3),
      opacity: round(clamp(num(raw && raw.opacity, 1), 0, 1), 3),
      keyframes: normalizeKeyframes(raw && raw.keyframes, durForClip),
      speedCurve: normalizeSpeedCurve(raw && raw.speedCurve),
      /* 화면 회전 각도(도) — 시계 방향이 +. 중심(프레임/레이어) 기준으로 돌린다 (v60) */
      rotation: round(normalizeRotation(raw && raw.rotation), 2),
    };
    /* 모션 카드만 카드 명세를 들고 다닌다 — 다른 클립 JSON 에 빈 객체를 남기지 않는다 */
    if (kind === 'motion') out.motion = normalizeMotion(raw && raw.motion);
    /* v64 — V1 클립의 타임라인 자리(초). 없으면 읽는 쪽(migrateClips·timeline)이 순차 누적으로 정한다 */
    if (raw && raw.tlStart !== undefined && raw.tlStart !== null && Number.isFinite(Number(raw.tlStart))) {
      out.tlStart = round(Math.max(0, num(raw.tlStart, 0)), 3);
    }
    return out;
  }

  /* 모션 카드 명세 정규화 — 모든 값은 이 함수를 거쳐야 프리뷰·FFmpeg 가 같은 것을 그린다 */
  function normalizeMotion(raw) {
    const m = raw && typeof raw === 'object' ? raw : {};
    const layout = MOTION_LAYOUT_IDS.includes(m.layout) ? m.layout : DEFAULT_MOTION.layout;
    const anim = MOTION_ANIM_IDS.includes(m.anim) ? m.anim : DEFAULT_MOTION.anim;
    const bg = MOTION_BGS.includes(m.bg) ? m.bg : DEFAULT_MOTION.bg;
    const pattern = MOTION_PATTERNS.includes(m.pattern) ? m.pattern : DEFAULT_MOTION.pattern;
    /* 배경색은 카드의 '브랜드 색'이다 — #RRGGBB 만 받는다 */
    return {
      layout,
      eyebrow: String(m.eyebrow || '').replace(/\s+/g, ' ').trim().slice(0, 60),
      title: String(m.title || '').slice(0, MOTION_TEXT_MAX),
      subtitle: String(m.subtitle || '').slice(0, MOTION_TEXT_MAX),
      bg,
      bgColor: hex(m.bgColor, DEFAULT_MOTION.bgColor),
      bgColor2: hex(m.bgColor2, DEFAULT_MOTION.bgColor2),
      angle: ((Math.round(num(m.angle, DEFAULT_MOTION.angle)) % 360) + 360) % 360,
      accent: hex(m.accent, DEFAULT_MOTION.accent),
      textColor: hex(m.textColor, DEFAULT_MOTION.textColor),
      subColor: hex(m.subColor, DEFAULT_MOTION.subColor),
      align: m.align === 'left' ? 'left' : (m.align === 'center' ? 'center' : (layout === 'lower' ? 'left' : 'center')),
      anim,
      intro: round(clamp(num(m.intro, DEFAULT_MOTION.intro), 0.1, 3), 2),
      pattern,
    };
  }

  function motionOf(clip) {
    if (!clip || clip.kind !== 'motion') return null;
    if (!clip.motion) clip.motion = normalizeMotion(null);
    return clip.motion;
  }
  function isMotion(clip) { return !!(clip && clip.kind === 'motion'); }
  /* 타임라인·시트에 보이는 클립 종류 이름 */
  function clipKindLabel(clip) {
    const k = (clip && clip.kind) || 'video';
    if (k === 'image') return '사진';
    if (k === 'freeze') return '프리즈';
    if (k === 'motion') return '모션';
    return '영상';
  }
  /* 시간축이 없는(정지) 클립 — 다듬기·분할·길이 규칙이 영상과 다르다 */
  function isStill(clip) {
    if (!clip) return false;
    const k = clip.kind || 'video';
    return k === 'image' || k === 'freeze' || k === 'motion';
  }

  /* ---------- 이펙트 · 크로마키 · 키프레임 ---------- */
  function normalizeVisual(raw) {
    const v = raw && typeof raw === 'object' ? raw : {};
    const effect = VISUAL_IDS.includes(v.effect) ? v.effect : 'none';
    return { effect, intensity: round(clamp(num(v.intensity, 1), 0, 2), 2) };
  }

  function normalizeBgRemove(raw) {
    const b = raw && typeof raw === 'object' ? raw : {};
    const mode = BG_IDS.includes(b.mode) ? b.mode : DEFAULT_BG_REMOVE.mode;
    return {
      enabled: !!b.enabled,
      mode,
      color: hex(b.color, DEFAULT_BG_REMOVE.color),
      feather: round(clamp(num(b.feather, DEFAULT_BG_REMOVE.feather), 0, 1), 3),
      maskPath: String(b.maskPath || b.matte || ''),
    };
  }

  function normalizeChroma(raw) {
    const c = raw && typeof raw === 'object' ? raw : {};
    return {
      enabled: !!c.enabled,
      color: hex(c.color, DEFAULT_CHROMA.color),
      similarity: round(clamp(num(c.similarity, DEFAULT_CHROMA.similarity), 0.01, 1), 3),
      blend: round(clamp(num(c.blend, DEFAULT_CHROMA.blend), 0, 1), 3),
    };
  }

  /* 키프레임: t 는 클립 로컬(결과) 시간(초), x·y 는 팬(-1~1), scale 은 줌(1~4), opacity 0~1 */
  function normalizeKeyframes(raw, dur) {
    if (!Array.isArray(raw)) return [];
    const limit = Math.max(0.1, num(dur, 1));
    const list = raw
      .filter(k => k && typeof k === 'object')
      .map(k => ({
        t: round(clamp(num(k.t, 0), 0, limit), 3),
        x: round(clamp(num(k.x, 0), -1, 1), 3),
        y: round(clamp(num(k.y, 0), -1, 1), 3),
        scale: round(clamp(num(k.scale, 1), CROP_ZOOM_MIN, CROP_ZOOM_MAX), 3),
        opacity: round(clamp(num(k.opacity, 1), 0, 1), 3),
      }))
      .sort((a, b) => a.t - b.t);
    return list.slice(0, 24);
  }

  function normalizeSpeedCurve(raw) {
    const c = raw && typeof raw === 'object' ? raw : null;
    if (!c || !SPEED_CURVE_IDS.includes(c.preset) || c.preset === 'none') return null;
    return {
      preset: c.preset,
      group: String(c.group || ''),
      index: Math.max(0, Math.round(num(c.index, 0))),
      count: Math.max(1, Math.round(num(c.count, 1))),
      srcStart: round(num(c.srcStart, 0), 3),
      srcEnd: round(num(c.srcEnd, 0), 3),
      base: round(clamp(num(c.base, 1), 0.25, 4), 3),
    };
  }

  /* 시간 t 에서의 키프레임 보간값 (없으면 null) */
  function keyframeAt(list, t) {
    if (!list || !list.length) return null;
    if (t <= list[0].t) return { ...list[0] };
    const last = list[list.length - 1];
    if (t >= last.t) return { ...last };
    for (let i = 1; i < list.length; i++) {
      const a = list[i - 1], b = list[i];
      if (t <= b.t) {
        const u = (t - a.t) / Math.max(1e-6, b.t - a.t);
        return {
          t,
          x: a.x + (b.x - a.x) * u,
          y: a.y + (b.y - a.y) * u,
          scale: a.scale + (b.scale - a.scale) * u,
          opacity: a.opacity + (b.opacity - a.opacity) * u,
        };
      }
    }
    return { ...last };
  }

  /* 클립을 local(클립 로컬 초)에서 나눌 때 키프레임을 두 조각으로 나눈다.
     경계에서의 보간값(mid)을 앞 클립의 끝점(t=local)과 뒤 클립의 시작점(t=0)에 같이 넣어
     확대(scale)·위치(x,y)·불투명도(opacity)가 경계에서 100%로 풀리지 않고 그대로 이어지게 한다.
     · firstDur·secondDur: 각 조각의 길이(초) — normalizeKeyframes 의 t 상한
     돌려주는 값: { first, second } 또는 키프레임이 없으면 null */
  function splitClipKeyframes(raw, local, firstDur, secondDur) {
    const list = Array.isArray(raw) ? raw : [];
    if (!list.length) return null;
    const at = clamp(num(local, 0), 0, Math.max(0, num(firstDur, list[list.length - 1].t)));
    const mid = keyframeAt(list, at);
    if (!mid) return null;
    const ESP = 1e-6;
    const firstRaw = list.filter(k => k && k.t < at - ESP).map(k => ({ ...k }));
    /* 자를 지점 앞에 키프레임이 하나도 없으면 시작(t=0) 값도 넣어 앞 클립의 모양을 지킨다 */
    if (!firstRaw.length) firstRaw.push({ ...(keyframeAt(list, 0) || mid), t: 0 });
    firstRaw.push({ ...mid, t: round(at, 3) });
    const secondRaw = list.filter(k => k && k.t > at + ESP)
      .map(k => ({ ...k, t: round(k.t - at, 3) }));
    secondRaw.unshift({ ...mid, t: 0 });
    return {
      first: normalizeKeyframes(firstRaw, firstDur),
      second: normalizeKeyframes(secondRaw, secondDur),
    };
  }

  function filterPreset(id) {
    return FILTER_PRESETS.find(f => f.id === id) || FILTER_PRESETS[0];
  }

  /* 캔버스(ctx.filter) 와 FFmpeg(eq) 에 함께 쓰는 값 */
  function filterValues(clip) {
    const f = (clip && clip.filter) || DEFAULT_FILTER;
    return {
      brightness: clamp(num(f.brightness, 0), -0.5, 0.5),
      contrast: clamp(num(f.contrast, 1), 0.4, 2),
      saturation: clamp(num(f.saturation, 1), 0, 3),
    };
  }

  function clipDuration(clip) {
    if (!clip) return 0;
    /* 정지 클립(사진·프리즈·모션 카드)은 시간축이 없어 배속이 길이를 바꾸지 않는다 (v63) */
    if (isStill(clip)) return Math.max(0, clip.end - clip.start);
    return Math.max(0, (clip.end - clip.start) / Math.max(0.01, clip.speed || 1));
  }

  /* 오디오 디졸브 값 — 꺼짐은 { type:'none', duration:0 }, 켜짐은 0.1~3.0초 */
  function normalizeAudioTransition(raw) {
    const t = raw && typeof raw === 'object' ? raw : {};
    if (t.type !== 'dissolve') return { type: 'none', duration: 0 };
    return { type: 'dissolve', duration: round(clamp(num(t.duration, 0.5), AUDIO_DISSOLVE_MIN, AUDIO_DISSOLVE_MAX), 3) };
  }

  function normalizeTransition(raw) {
    const t = raw && typeof raw === 'object' ? raw : {};
    const type = TRANSITION_TYPES.includes(t.type) ? t.type : 'none';
    const duration = clamp(num(t.duration, DEFAULT_TRANSITION.duration), TRANSITION_MIN, TRANSITION_MAX);
    return { type, duration: round(duration, 3) };
  }

  /* 클립 A→B 전환의 실제 길이. 짧은 클립의 절반을 넘지 않고, 0.1초 미만이면 쓰지 않는다.
     v62 — 전환은 경계 '양쪽으로 td/2 씩' 걸치므로, 두 클립의 앞/뒤 절반 안에서만 움직인다.
     이 클램핑 덕분에 인접한 두 전환이 서로 겹치지 않는다. */
  function transitionDuration(clipA, clipB, tr) {
    if (!clipA || !clipB || !tr) return 0;
    const type = TRANSITION_TYPES.includes(tr.type) ? tr.type : 'none';
    if (type === 'none') return 0;
    const limit = Math.min(TRANSITION_MAX, clipDuration(clipA) * 0.5, clipDuration(clipB) * 0.5);
    if (limit < TRANSITION_MIN) return 0;
    return round(clamp(num(tr.duration, DEFAULT_TRANSITION.duration), TRANSITION_MIN, limit), 3);
  }
  function transitionLabel(type) { return TRANSITION_LABELS[type] || TRANSITION_LABELS.none; }

  /* ---------------------------------------------------------------- 전환의 두 가지 특별한 경계
     seamlessJoin 과 전환 처리에서 함께 쓴다. */
  /* 같은 원본을 이어 붙인 경계 — 화면·소리가 '같은 소스 시각'을 가리킨다. */
  function boundaryContiguous(clipA, clipB) {
    if (!isPlainVideoClip(clipA) || !isPlainVideoClip(clipB)) return false;
    if (clipA.reverse || clipB.reverse) return false;
    if (!clipA.mediaId || clipA.mediaId !== clipB.mediaId) return false;
    if (Math.abs(num(clipA.speed, 1) - num(clipB.speed, 1)) > 1e-6) return false;
    return Math.abs(num(clipA.end, 0) - num(clipB.start, 0)) <= 0.05;
  }

  /* 화면에 보이는 결과가 같은지 — 커팅한 두 클립이 같은 색감·이펙트·구도로 이어지는가 */
  function lookSig(clip) {
    const f = (clip && clip.filter) || {};
    const v = (clip && clip.visual) || {};
    const ch = (clip && clip.chroma) || {};
    const bg = (clip && clip.bgRemove) || {};
    const cr = (clip && clip.crop) || {};
    return [
      f.preset, num(f.brightness, 0), num(f.contrast, 1), num(f.saturation, 1),
      v.effect || 'none', num(v.intensity, 1),
      ch.enabled ? 1 : 0, ch.color || '', num(ch.similarity, 0), num(ch.blend, 0),
      bg.enabled ? 1 : 0, bg.mode || '', bg.color || '', num(bg.feather, 0),
      num(cr.zoom, 1), num(cr.panX, 0), num(cr.panY, 0),
      num(clip && clip.opacity, 1), num(clip && clip.rotation, 0),
      num(clip && clip.fadeIn, 0), num(clip && clip.fadeOut, 0),
    ].join('|');
  }

  /* '같은 그림이 이어지는' 경계 — 커팅한 두 클립에 전환을 넣어도 화면이 한 프레임도 튀지 않는다.
     이 경우 두 클립은 같은 <video> 를 이어 쓰고(연속 컷 체인), 전환은 화면·소리를 건드리지 않는다. */
  function identityBoundary(clipA, clipB) {
    if (!boundaryContiguous(clipA, clipB)) return false;
    if (num(clipA.fadeIn, 0) > 0.01 || num(clipA.fadeOut, 0) > 0.01) return false;
    if (num(clipB.fadeIn, 0) > 0.01 || num(clipB.fadeOut, 0) > 0.01) return false;
    if (((clipA.keyframes || []).length) || ((clipB.keyframes || []).length)) return false;
    return lookSig(clipA) === lookSig(clipB);
  }

  /* ================================================================ 연속 컷 체인
     하나의 클립을 커팅하면 V1 에 같은 원본·이어진 시점의 클립 두 개가 나란히 선다.
     이런 경계에서는 <video> 를 갈아타지 않고 한 요소를 이어 쓰면(Seamless Handover)
     디코딩·오디오 스타트 지연과 그로 인한 화면·소리 튐이 사라진다.

     A→B 가 '연속 컷 경계' 인 조건 (모두 만족):
       · 둘 다 일반 비디오 클립 (image·freeze 아님, reverse 아님)
       · 같은 원본 (mediaId 가 있고 서로 같다)
       · A→B 전환 효과가 없다 (전환은 A.transition 에 담긴다)
       · 원본 시점이 이어진다 |A.end - B.start| <= 0.03
     같은 체인은 첫 클립의 슬롯(= 같은 <video>)을 함께 쓴다. */
  const SEAMLESS_EPS = 0.03;
  let seamlessCache = { project: null, sig: null, info: null };
  const seamlessFlags = new WeakMap();   /* clip → { start, end } */
  const seamlessHeads = new WeakMap();   /* V1 clip → 체인 첫 클립 id */
  const seamlessV1 = new WeakSet();      /* V1(project.clips) 클립 — 나머지는 자기 슬롯 */
  const NO_EDGE = { start: false, end: false };

  function isPlainVideoClip(clip) {
    return !!clip && !clip.reverse && (clip.kind || 'video') === 'video';
  }

  /* A 바로 뒤에 B 가 이어져 한 <video> 로 재생될 수 있는가.
     v62 — 같은 그림이 이어지는 경계에 전환을 넣은 경우(identityBoundary)도 한 요소로 이어 쓴다.
     두 클립이 같은 소스 시각을 가리키므로 전환을 넣어도 화면이 튀지 않는다. */
  function seamlessJoin(clipA, clipB) {
    if (!isPlainVideoClip(clipA) || !isPlainVideoClip(clipB)) return false;
    if (!clipA.mediaId || clipA.mediaId !== clipB.mediaId) return false;
    if (transitionDuration(clipA, clipB, clipA.transition) > 0 && !identityBoundary(clipA, clipB)) return false;
    /* v64 — 타임라인에서 떨어져 있으면(빈 공간) 한 요소를 이어 쓸 수 없다 */
    if (clipHasTLStart(clipA) && clipHasTLStart(clipB)) {
      const aEnd = num(clipA.tlStart, 0) + clipDuration(clipA);
      if (Math.abs(num(clipB.tlStart, aEnd) - aEnd) > SEAMLESS_EPS) return false;
    }
    return Math.abs(num(clipA.end, 0) - num(clipB.start, 0)) <= SEAMLESS_EPS;
  }

  /* V1 클립 배열 → { headOf: Map<clipId, headClipId>, chains: [{ head, ids }] }
     클립 객체마다 앞/뒤가 이어졌는지(seamlessFlags)도 함께 기록한다. */
  function seamlessChains(project) {
    const clips = (project && project.clips) || [];
    const headOf = new Map();      /* clipId → 체인 첫 클립 id */
    const chains = [];             /* [{ head, ids: [...] }] */
    let cur = null;
    for (let i = 0; i < clips.length; i++) {
      const clip = clips[i];
      if (!clip) continue;
      const id = clip.id || clip.mediaId || ('#' + i);
      const joined = i > 0 && seamlessJoin(clips[i - 1], clip);
      if (joined && cur) {
        cur.ids.push(id);
        headOf.set(id, cur.head);
        if (clips[i - 1]) seamlessFlags.set(clips[i - 1], { start: seamlessEdge(clips[i - 1]).start, end: true });
        seamlessFlags.set(clip, { start: true, end: false });
        seamlessHeads.set(clip, cur.head);
      } else {
        cur = { head: id, ids: [id] };
        chains.push(cur);
        headOf.set(id, id);
        seamlessFlags.set(clip, NO_EDGE);
        seamlessHeads.set(clip, id);
      }
      seamlessV1.add(clip);
    }
    return { headOf, chains };
  }

  /* 프로젝트·클립이 바뀌면 체인을 다시 계산한다. 클립 배열은 커팅·트림 때 제자리에서
     바뀌므로(같은 project 객체) 필드 서명으로도 본다 — 매 프레임 불러도 되도록 숫자 해시만 돈다. */
  function seamlessSigStr(s, h) {
    for (let i = 0; i < s.length; i++) h = (Math.imul(h, 31) + s.charCodeAt(i)) | 0;
    return h;
  }
  function seamlessSigNum(v, h) {
    return (Math.imul(h, 31) + (Math.round((Number(v) || 0) * 1000) | 0)) | 0;
  }
  function seamlessSignature(clips) {
    let h = clips.length | 0;
    for (const c of clips) {
      if (!c) { h = (Math.imul(h, 31) + 7) | 0; continue; }
      h = seamlessSigStr(c.id || '', h);
      h = seamlessSigStr(c.mediaId || '', h);
      h = seamlessSigStr(c.kind || 'v', h);
      h = seamlessSigStr(c.reverse ? 'r' : '-', h);
      h = seamlessSigNum(c.start, h);
      h = seamlessSigNum(c.end, h);
      h = seamlessSigNum(c.speed, h);
      h = seamlessSigNum(c.tlStart, h);
      h = seamlessSigStr((c.transition && c.transition.type) || 'none', h);
      h = seamlessSigNum(c.transition && c.transition.duration, h);
    }
    return h;
  }

  function seamlessInfo(project) {
    const clips = (project && project.clips) || [];
    const sig = seamlessSignature(clips);
    if (seamlessCache.project === project && seamlessCache.sig === sig && seamlessCache.info) {
      return seamlessCache.info;
    }
    seamlessCache = { project, sig, info: seamlessChains(project) };
    return seamlessCache.info;
  }

  /* 이 클립이 함께 쓸 <video> 슬롯의 주인(체인 첫 클립) id.
     프레임당 수백 번(일괄 pause 루프) 불리므로 WeakMap 에서 O(1) 로 읽고,
     체인 계산은 player.sync 가 프레임마다 한 번(seamlessInfo) 갱신한다. */
  function seamlessHeadId(project, clip) {
    if (!clip) return '';
    if (seamlessV1.has(clip)) {
      const head = seamlessHeads.get(clip);
      if (head) return head;
    } else {
      /* 처음 보는 클립(새 프로젝트·새 V1 클립) — 한 번 계산해 보고 판단한다 */
      seamlessInfo(project);
      if (!seamlessV1.has(clip)) return clip.id || clip.mediaId || '';
      const head = seamlessHeads.get(clip);
      if (head) return head;
    }
    return clip.id || clip.mediaId || '';
  }

  /* 클립의 앞/뒤가 연속 컷 체인 내부 경계인가 — 그 쪽 10ms 마이크로 페이드는 생략한다.
     fadeFactor(clip, local) 이 프로젝트 없이 판단할 수 있도록 마지막 계산 결과를 본다. */
  function seamlessEdge(clip) {
    if (!clip) return NO_EDGE;
    return seamlessFlags.get(clip) || NO_EDGE;
  }

  /* ================================================================ v3 자유 멀티트랙
     tracks: [{ id, type:'video'|'audio'|'subtitle', name:'V1', order, muted, solo,
                hidden, locked, items:[...] }]

     레거시 배열은 코어 트랙의 items 그대로 이어진다(같은 배열/객체 참조):
       V1  ← project.clips          S1 ← project.subtitles
       A1  ← [project.bgm]          SFX ← project.sfx
     새로 추가한 트랙의 items 는 트랙이 직접 들고 있다.
     · video 트랙 아이템 = 클립 모양 + tlStart(타임라인 위치) + x·y·scale(화면 배치)
     · audio 트랙 아이템 = start·duration·trimStart·trimEnd·volume·muted·loop
     · subtitle 트랙 아이템 = 자막 모양 그대로
     ================================================================ */
  const TRACK_TYPES = ['video', 'audio', 'subtitle'];
  const TRACK_PREFIX = { video: 'V', audio: 'A', subtitle: 'S' };
  const TRACK_NAMES = { video: '비디오', audio: '오디오', subtitle: '자막' };
  const MAX_TRACKS = 12;

  function trackLabel(type, order) {
    return (TRACK_PREFIX[type] || 'T') + Math.max(1, Math.round(num(order, 1)));
  }

  function createTrack(type, order, extra) {
    const t = {
      id: uid('trk'),
      type: TRACK_TYPES.includes(type) ? type : 'video',
      name: '',
      order: Math.max(1, Math.round(num(order, 1))),
      muted: false,
      solo: false,
      hidden: false,
      locked: false,
      legacy: '',
      items: [],
    };
    if (extra && typeof extra === 'object') Object.assign(t, extra);
    t.name = t.name || trackLabel(t.type, t.order);
    return t;
  }

  /* 코어 트랙(레거시 배열과 이어진 트랙)을 보장하고 이름/순서를 정리한다. */
  function syncTracks(project) {
    if (!project) return [];
    if (!Array.isArray(project.tracks)) project.tracks = [];
    if (!Array.isArray(project.clips)) project.clips = [];
    if (!Array.isArray(project.subtitles)) project.subtitles = [];
    if (!Array.isArray(project.sfx)) project.sfx = [];
    if (!project.bgm || typeof project.bgm !== 'object') project.bgm = { ...DEFAULT_BGM };

    const list = project.tracks.filter(t => t && typeof t === 'object' && TRACK_TYPES.includes(t.type));
    project.tracks = list;
    const ensure = (marker, type) => {
      let t = list.find(x => x.legacy === marker);
      if (!t) { t = createTrack(type, 1, { legacy: marker }); list.push(t); }
      t.type = type;
      return t;
    };
    const v1 = ensure('clips', 'video');
    const s1 = ensure('subtitles', 'subtitle');
    const a1 = ensure('bgm', 'audio');
    const a2 = ensure('sfx', 'audio');
    if (a1 === a2) { /* 같은 객체면 하나 더 만든다 */ }

    v1.items = project.clips;
    s1.items = project.subtitles;
    a1.items = (project.bgm.mediaId || project.bgm.name) ? [project.bgm] : [];
    a2.items = project.sfx;

    /* 코어 트랙은 항상 맨 아래(1번) — 나머지는 입력된 순서를 이어받는다 */
    const core = { video: v1, subtitle: s1, audio: a1 };
    for (const type of TRACK_TYPES) {
      const group = list.filter(t => t.type === type);
      const pinned = core[type];
      const rest = group.filter(t => t !== pinned && !(type === 'audio' && t === a2));
      rest.sort((a, b) => num(a.order, 1) - num(b.order, 1));
      /* 오디오: A1(BGM) → 자유 오디오 트랙 → SFX 레인 순 */
      const ordered = type === 'audio' ? [pinned, ...rest, a2] : [pinned, ...rest];
      ordered.forEach((t, i) => {
        t.order = i + 1;
        t.id = t.id || uid('trk');
        t.muted = !!t.muted;
        t.solo = !!t.solo;
        t.hidden = !!t.hidden;
        t.locked = !!t.locked;
        t.items = Array.isArray(t.items) ? t.items : [];
        if (t.legacy !== 'clips' && t.legacy !== 'subtitles' && t.legacy !== 'bgm' && t.legacy !== 'sfx') {
          t.name = trackLabel(type, t.order);
        } else {
          t.name = t.legacy === 'sfx' ? 'SFX' : trackLabel(type, t.order);
        }
      });
    }
    /* 타입 순서: 비디오 → 자막 → 오디오 (+ PIP/SFX 는 레인으로 따로 그린다) */
    const vids = list.filter(t => t.type === 'video');
    const subs = list.filter(t => t.type === 'subtitle');
    const auds = list.filter(t => t.type === 'audio');
    project.tracks = [...vids, ...subs, ...auds];
    return project.tracks;
  }

  function trackById(project, id) {
    return ((project && project.tracks) || []).find(t => t.id === id) || null;
  }

  /* 트랙이 실제로 담고 있는 아이템 배열 (레거시 배열 포함) */
  function trackItems(project, track) {
    if (!project || !track) return [];
    if (track.legacy === 'clips') return project.clips || [];
    if (track.legacy === 'subtitles') return project.subtitles || [];
    if (track.legacy === 'sfx') return project.sfx || [];
    if (track.legacy === 'bgm') return (project.bgm && (project.bgm.mediaId || project.bgm.name)) ? [project.bgm] : [];
    return Array.isArray(track.items) ? track.items : (track.items = []);
  }

  function tracksOf(project, type) {
    return ((project && project.tracks) || []).filter(t => t.type === type);
  }

  /* 새 트랙 추가 (video · audio · subtitle) */
  function addTrack(project, type) {
    syncTracks(project);
    const kind = TRACK_TYPES.includes(type) ? type : 'video';
    const group = tracksOf(project, kind);
    if (group.length >= MAX_TRACKS) return null;
    let order = 1;
    for (const t of group) order = Math.max(order, num(t.order, 1) + 1);
    const track = createTrack(kind, order);
    project.tracks.push(track);
    syncTracks(project);
    return trackById(project, track.id);
  }

  /* 트랙 삭제 — 코어 트랙은 지우지 못하고, 아이템이 있으면 비우기만 한다 */
  function removeTrack(project, trackId) {
    syncTracks(project);
    const idx = project.tracks.findIndex(t => t.id === trackId);
    if (idx < 0) return { ok: false, reason: 'not-found' };
    const track = project.tracks[idx];
    if (track.legacy) return { ok: false, reason: 'core', track };
    const items = trackItems(project, track);
    if (items.length) return { ok: false, reason: 'not-empty', track };
    project.tracks.splice(idx, 1);
    syncTracks(project);
    return { ok: true, track };
  }

  /* ---------- 비디오 레이어 ---------- */
  function normalizeLayerItem(raw) {
    const r = raw && typeof raw === 'object' ? raw : {};
    /* 외부 JSON 은 start/duration 을 타임라인 위치로 쓰기도 한다 → tlStart 로 옮겨 읽는다 */
    const src = (r.tlStart === undefined && r.duration !== undefined && r.start !== undefined)
      ? Object.assign({}, r, { tlStart: r.start, start: 0, end: r.duration })
      : r;
    const clip = normalizeClip(src);
    return Object.assign({}, clip, {
      tlStart: round(Math.max(0, num(src.tlStart, 0)), 3),
      trackId: String(src.trackId || ''),
      x: round(clamp(num(src.x, 0.5), -0.5, 1.5), 4),
      y: round(clamp(num(src.y, 0.5), -0.5, 1.5), 4),
      scale: round(clamp(num(src.scale, 1), 0.05, 2), 3),
    });
  }

  function layerEnd(item) {
    return num(item && item.tlStart, 0) + clipDuration(item);
  }

  /* 아래(V1)에서 위로 그리는 순서의 비디오 레이어 목록 (숨김 트랙 제외) */
  function videoLayers(project, t) {
    const out = [];
    for (const track of tracksOf(project, 'video')) {
      if (track.legacy === 'clips') continue;
      if (track.hidden) continue;
      for (const item of trackItems(project, track)) {
        const start = num(item.tlStart, 0);
        const dur = clipDuration(item);
        if (dur <= 0.001) continue;
        if (t < start - 0.0005 || t > start + dur + 0.0005) continue;
        out.push({ track, item, local: clamp(t - start, 0, dur) });
      }
    }
    return out;
  }

  /* ---------- 오디오 아이템 ---------- */
  function normalizeAudioItem(raw) {
    const a = raw && typeof raw === 'object' ? raw : {};
    const sourceDuration = Math.max(0, num(a.sourceDuration, 0));
    const fallback = Math.max(0, num(a.duration, 0));
    const srcDur = sourceDuration || Math.max(fallback, num(a.trimEnd, 0));
    let trimStart = clamp(num(a.trimStart, 0), 0, Math.max(0, srcDur - 0.05));
    let trimEnd = clamp(num(a.trimEnd, srcDur || trimStart + fallback), trimStart + 0.05, srcDur || trimStart + 600);
    if (trimEnd - trimStart < 0.05) { trimStart = 0; trimEnd = Math.max(0.05, srcDur || fallback); }
    const onePass = Math.max(0.05, trimEnd - trimStart);
    const duration = clamp(num(a.duration, onePass), 0.05, 3600);
    return {
      id: a.id || uid('aitem'),
      kind: 'audio',
      mediaId: String(a.mediaId || ''),
      name: String(a.name || '').slice(0, 160),
      start: round(Math.max(0, num(a.start, 0)), 3),
      duration: round(duration, 3),
      trimStart: round(trimStart, 3),
      trimEnd: round(trimEnd, 3),
      sourceDuration: round(srcDur, 3),
      sourceKind: a.sourceKind === 'video' ? 'video' : String(a.sourceKind || ''),
      loop: !!a.loop && duration > onePass + 0.05,
      volume: round(clamp(num(a.volume, 0.8), 0, VOLUME_MAX), 3),
      muted: !!a.muted,
      fadeIn: round(clamp(num(a.fadeIn, 0), 0, 5), 2),
      fadeOut: round(clamp(num(a.fadeOut, 0), 0, 5), 2),
      /* v66 — 다음 블록과의 오디오 디졸브 (저장·불러오기·복제·undo 모두 이 값을 그대로 쓴다) */
      transition: normalizeAudioTransition(a.transition || a.transitionOut),
      trackId: String(a.trackId || ''),
      /* v69 — 말소리가 나올 때 자동으로 줄일지 (배경음 자동 줄이기 대상) */
      duck: !!a.duck,
      /* v69 — 말소리(내레이션) 블록: 배경음 자동 줄이기가 이 구간도 말소리로 본다 */
      speech: !!a.speech,
    };
  }

  function audioItemDuration(item) {
    return Math.max(0, num(item && item.duration, Math.max(0, num(item && item.trimEnd, 0) - num(item && item.trimStart, 0))));
  }

  /* 타임라인 로컬 시간 → 오디오 파일 안의 위치.
     opts.head / opts.tail (초) — 디졸브 크로스페이드에서 블록 앞·뒤로 원본 여유를 더 읽을 때.
     예전 호출(인자 2개)은 trim 창 안으로 자르는 종전 동작 그대로다. */
  function audioItemSourceAt(item, local, opts) {
    const from = num(item && item.trimStart, 0);
    const len = Math.max(0.05, num(item && item.trimEnd, from + 1) - from);
    const l = Math.max(0, num(local, 0));
    if (item && item.loop) return from + (l % len);
    const o = opts || {};
    const head = Math.max(0, num(o.head, 0));
    const tail = Math.max(0, num(o.tail, 0));
    const lo = -Math.min(head, from);                       /* 원본 선두(0초)까지만 */
    return from + Math.max(lo, Math.min(num(local, 0), len + tail));
  }

  /* ---------- 오디오 디졸브 기하 ---------- */
  /* 블록 끝 너머로 더 읽을 수 있는 원본 여유(초) — 잘라 둔 꼬리 + 원본 끝까지 */
  function audioTailRoom(item) {
    if (!item || item.loop) return 0;
    const from = num(item.trimStart, 0);
    const trimEnd = Math.max(from, num(item.trimEnd, from));
    const dur = audioItemDuration(item);
    const src = Math.max(trimEnd, num(item.sourceDuration, 0));
    const blockEnd = from + Math.min(dur, trimEnd - from);
    return Math.max(0, src - blockEnd);
  }

  /* 블록 시작 앞으로 미리 들을 수 있는 원본 여유(초) — trimStart 앞부분 */
  function audioHeadRoom(item) {
    if (!item || item.loop) return 0;
    return Math.max(0, num(item.trimStart, 0));
  }

  /* 두 오디오 블록이 '이어지는' 경계인가 — 맞닿음(≤0.08초) 또는 살짝 겹친 배치 */
  function audioDissolveBoundary(a, b) {
    if (!a || !b || !a.mediaId) return null;
    const durA = audioItemDuration(a);
    if (durA <= 0.01) return null;
    const boundary = num(a.start, 0) + durA;
    const gap = num(b.start, 0) - boundary;
    if (gap > AUDIO_DISSOLVE_EPS) return null;          /* 떨어져 있다 — 디졸브 없음 */
    if (gap < -AUDIO_DISSOLVE_MAX) return null;         /* 크게 겹친 중복 배치 — 디졸브 대상 아님 */
    return { boundary, gap, over: Math.max(0, -gap) };
  }

  /* a → b 오디오 디졸브 기하. a.transition 이 dissolve 가 아니면 null.
     돌려주는 값:
       mode   'cross' (두 블록이 실제로 겹쳐 등출력 크로스페이드) | 'fade' (여유 없음 — 앞/뒤 페이드)
       boundary 기준 경계 시각, start·end·length 크로스페이드 창(결과 타임라인 기준)
       left  = 경계 앞으로 당겨 들을 길이(B 가 미리 시작), right = 경계 뒤로 더 들을 길이(A 가 늘어남) */
  function audioDissolvePair(a, b) {
    const bd = audioDissolveBoundary(a, b);
    if (!bd) return null;
    const tr = a.transition || {};
    if (tr.type !== 'dissolve') return null;
    const durA = audioItemDuration(a);
    const durB = audioItemDuration(b);
    let d = clamp(num(tr.duration, 0.5), AUDIO_DISSOLVE_MIN, AUDIO_DISSOLVE_MAX);
    d = Math.min(d, durA, durB);                        /* 짧은 블록보다 길 수 없다 */
    if (d < AUDIO_DISSOLVE_MIN - 1e-6) return null;
    const boundary = bd.boundary;
    const tail = audioTailRoom(a);
    const head = audioHeadRoom(b);
    const left = Math.min(d / 2, bd.over + head);       /* B 가 경계 앞으로 당겨질 수 있는 만큼 */
    const right = Math.min(d / 2, tail);                /* A 가 경계 뒤로 늘어날 수 있는 만큼 */
    const W = left + right;
    const base = {
      a, b, boundary, d, over: bd.over, tail, head, requested: d,
      left: 0, right: 0, mode: 'fade',
      start: boundary - d / 2, end: boundary + d / 2, length: d,
    };
    if (W <= 0.02) return base;                          /* 원본 여유가 없다 — 앞/뒤 페이드 */
    return Object.assign(base, {
      mode: 'cross', left, right,
      start: boundary - left, end: boundary + right, length: W,
    });
  }

  /* 디졸브 창에서의 등출력 게인. role 'out' = 앞 블록(cos), 'in' = 뒤 블록(sin).
     창 밖은 앞 블록 1 → 0, 뒤 블록 0 → 1 로 이어져 섞어도 파워가 1 로 유지된다. */
  function audioDissolveGain(geo, role, t) {
    if (!geo) return 1;
    const out = role === 'out';
    if (geo.mode === 'fade') {
      const half = geo.d / 2;
      const s = out ? geo.boundary - half : geo.boundary;
      const e = out ? geo.boundary : geo.boundary + half;
      if (t <= s) return out ? 1 : 0;
      if (t >= e) return out ? 0 : 1;
      const pr = (t - s) / Math.max(1e-6, e - s);
      return out ? Math.cos(pr * Math.PI / 2) : Math.sin(pr * Math.PI / 2);
    }
    if (t <= geo.start) return out ? 1 : 0;
    if (t >= geo.end) return out ? 0 : 1;
    const pr = (t - geo.start) / Math.max(1e-6, geo.length);
    return out ? Math.cos(pr * Math.PI / 2) : Math.sin(pr * Math.PI / 2);
  }

  /* 한 트랙의 오디오 블록을 시간순으로 돌려준다 */
  function sortedAudioItems(project, track) {
    return trackItems(project, track).slice().sort((x, y) => num(x.start, 0) - num(y.start, 0));
  }

  /* 이 아이템이 앞(prev)·뒤(next) 블록과 맺은 디졸브 기하 */
  function audioDissolveNeighbors(project, item) {
    if (!project || !item) return null;
    for (const track of audioTrackList(project)) {
      const items = sortedAudioItems(project, track);
      const i = items.findIndex(it => it && it.id === item.id);
      if (i < 0) continue;
      const prev = i > 0 ? audioDissolvePair(items[i - 1], item) : null;
      const next = i + 1 < items.length ? audioDissolvePair(item, items[i + 1]) : null;
      return (prev || next) ? { prev, next, track } : null;
    }
    return null;
  }

  /* ================================================================ 오디오 분리 (J·L 컷)
     비디오 클립의 소리만 떼어 내 자유 오디오 트랙(A1·A2…) 블록으로 만든다.
       · 떼어 낸 블록은 원본 영상 전체 길이(sourceDuration)까지 양끝을 늘일 수 있다 → 영상보다 긴 J 컷
       · 원본 클립은 음소거된다 (소리가 두 번 나지 않게)
       · 이후 비디오를 커팅·삭제해도 오디오 블록은 트랙에 그대로 남아 재생·렌더된다 */
  function audioTrackList(project) {
    return tracksOf(project, 'audio').filter(t => t && !t.legacy);
  }

  /* 클립이 타임라인에서 시작하는 시각 (V1 클립은 전환 겹침 반영, 레이어는 tlStart) */
  function clipTimelineStart(project, clip) {
    if (!clip) return 0;
    const inV1 = ((project && project.clips) || []).indexOf(clip) >= 0
      || ((project && project.clips) || []).some(c => c && c.id === clip.id);
    if (inV1) return clipStart(project, clip.id);
    return Math.max(0, num(clip.tlStart, 0));
  }

  function findLayerItem(project, id) {
    for (const track of tracksOf(project, 'video')) {
      if (track.legacy === 'clips') continue;
      const hit = trackItems(project, track).find(it => it && it.id === id);
      if (hit) return hit;
    }
    return null;
  }

  /* 이 클립의 소리가 이미 분리되어 있는가 (같은 원본·같은 구간의 오디오 아이템) */
  function detachedItemFor(project, clip) {
    if (!project || !clip || !clip.mediaId) return null;
    const at = clipTimelineStart(project, clip);
    for (const track of audioTrackList(project)) {
      for (const item of trackItems(project, track)) {
        if (!item || item.mediaId !== clip.mediaId) continue;
        if (Math.abs(num(item.start, 0) - at) > 0.06) continue;
        if (Math.abs(num(item.trimStart, 0) - num(clip.start, 0)) > 0.06) continue;
        return item;
      }
    }
    return null;
  }

  /* 그 시각에 비어 있는 오디오 레인(A1·A2…). 없으면 새 트랙을 만든다 */
  function freeAudioTrack(project, at, len) {
    for (const track of audioTrackList(project)) {
      if (track.locked) continue;
      const busy = trackItems(project, track).some(it => {
        const s = num(it.start, 0);
        const e = s + audioItemDuration(it);
        return at < e - 0.001 && at + len > s + 0.001;
      });
      if (!busy) return track;
    }
    return addTrack(project, 'audio');
  }

  /* clipId 의 소리를 오디오 트랙으로 분리한다. opts.allowDuplicate 면 이미 분리된 경우에도 또 만든다. */
  function detachClipAudio(project, clipId, opts) {
    const options = opts || {};
    if (!project || !clipId) return { ok: false, reason: 'missing' };
    const clip = (project.clips || []).find(c => c && c.id === clipId) || findLayerItem(project, clipId);
    if (!clip) return { ok: false, reason: 'missing' };
    const kind = clip.kind || 'video';
    if (kind === 'image') return { ok: false, reason: 'image', clip };
    if (kind === 'freeze') return { ok: false, reason: 'freeze', clip };
    if (!clip.mediaId) return { ok: false, reason: 'no-media', clip };
    const already = detachedItemFor(project, clip);
    if (already && !options.allowDuplicate) return { ok: false, reason: 'detached', clip, item: already };

    const lib = (SE.library && SE.library.get) ? SE.library.get(clip.mediaId) : null;
    const srcDur = Math.max(num(clip.sourceDuration, 0), lib ? num(lib.duration, 0) : 0, num(clip.end, 0));
    const len = Math.max(0.05, clipDuration(clip));
    const at = round(clipTimelineStart(project, clip), 3);
    const track = freeAudioTrack(project, at, len);
    if (!track) return { ok: false, reason: 'no-track', clip };
    const trackId = track.id;
    const aitem = normalizeAudioItem({
      mediaId: clip.mediaId,
      name: clip.name || (lib && lib.name) || '',
      sourceKind: 'video',
      start: at, duration: len,
      trimStart: num(clip.start, 0), trimEnd: num(clip.end, len),
      sourceDuration: srcDur, loop: false,
      volume: num(clip.volume, 1), muted: false,
      fadeIn: num(clip.fadeIn, 0), fadeOut: num(clip.fadeOut, 0),
      trackId,
    });
    const live = trackById(project, trackId);
    if (!live) return { ok: false, reason: 'no-track', clip };
    if (!Array.isArray(live.items)) live.items = [];
    live.items.push(aitem);
    const before = { muted: !!clip.muted, volume: num(clip.volume, 1) };
    clip.muted = true;
    syncTracks(project);
    return { ok: true, item: aitem, track: live, clip, previous: before };
  }

  /* 그 시각에 소리를 내야 하는 오디오 블록들.
     v66 — 디졸브가 걸린 경계는 크로스페이드 창만큼 양쪽 블록을 함께 돌려준다.
       · local 이 블록 길이를 넘거나(앞 블록이 꼬리를 더 읽음) 음수일 수 있다(뒤 블록이 앞머리를 미리 읽음)
       · dissolve.gain (0~1) 을 블록 볼륨에 곱한다 — 프리뷰(TrackMixer)·내보내기·FFmpeg 가 같은 값
       · sourceOpts { head, tail } 로 원본 여유를 얼마나 더 읽을지 알려 준다 */
  function activeAudioItems(project, t) {
    const out = [];
    for (const track of tracksOf(project, 'audio')) {
      if (track.legacy === 'bgm' || track.legacy === 'sfx') continue;
      const items = sortedAudioItems(project, track);
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const dur = audioItemDuration(item);
        if (dur <= 0.01 || !item.mediaId) continue;
        const next = i + 1 < items.length ? audioDissolvePair(item, items[i + 1]) : null;
        const prev = i > 0 ? audioDissolvePair(items[i - 1], item) : null;
        const extLeft = prev ? prev.left : 0;
        const extRight = next ? next.right : 0;
        const start = num(item.start, 0);
        if (t < start - extLeft - 0.0005 || t > start + dur + extRight + 0.0005) continue;
        const local = t - start;
        let dissolve = null;
        if (prev && t < prev.end - 1e-6) {
          dissolve = { role: 'in', gain: audioDissolveGain(prev, 'in', t), geo: prev };
        } else if (next && t > next.start + 1e-6) {
          dissolve = { role: 'out', gain: audioDissolveGain(next, 'out', t), geo: next };
        }
        out.push({
          track, item, local,
          start: start - extLeft, end: start + dur + extRight,
          dissolve,
          sourceOpts: { head: extLeft, tail: extRight },
        });
      }
    }
    return out;
  }

  /* 솔로가 하나라도 켜져 있으면 솔로 트랙만 들린다 */
  function soloActive(project) {
    return ((project && project.tracks) || []).some(t => t.type === 'audio' && t.solo);
  }
  /* 비디오 트랙 솔로 — 영상 트랙 하나를 솔로로 두면 다른 영상 트랙의 소리는 빠진다(v61:
     트랙 헤더의 '솔로 — 이 트랙만 듣기' 가 영상 트랙에서도 약속대로 동작하게). */
  function videoSoloActive(project) {
    return ((project && project.tracks) || []).some(t => t.type === 'video' && t.solo);
  }

  function trackAudible(project, track) {
    if (!track || track.muted) return false;
    return !soloActive(project) || !!track.solo;
  }

  /* 비디오 트랙 하나의 오디오 계수 (음소거·솔로 반영) */
  function videoTrackGain(project, track) {
    if (!track || track.muted) return 0;
    if (videoSoloActive(project) && !track.solo) return 0;
    return (!soloActive(project) || track.solo) ? 1 : 0;
  }

  /* ---------- 자막 (여러 자막 트랙) ---------- */
  function allSubtitles(project) {
    const out = [];
    for (const track of tracksOf(project, 'subtitle')) {
      if (track.hidden) continue;
      for (const s of trackItems(project, track)) out.push(s);
    }
    return out;
  }

  /* ---------------------------------------------------------------- 타임라인 */
  /* 클립을 순서대로 배치한다. 클립은 서로 겹치지 않는다 — 결과 길이는 언제나 Σ 클립 길이이고,
     전환은 경계(boundary = 앞 클립의 outEnd) 양쪽 td/2 씩에 걸쳐 놓인다 (v62).
     전환을 넣고 빼고 길이를 바꿔도 후속 클립·자막·오디오의 타임라인 위치는 그대로다. */
  /* timeline() 은 재생 루프에서 프레임마다 여러 번(플레이어 동기화·프리롤·전송 표시·그리기) 불린다.
     클립 수가 많은 2분+ 프로젝트에서는 매번 아이템 객체를 새로 만들며 GC 압력을 키웠으므로,
     타이밍에 영향을 주는 필드만 해시한 서명으로 결과를 재사용한다 (같은 서명 = 같은 배치).
     돌려주는 items 는 읽기 전용으로 다룬다 — 배치를 바꾸려면 클립 필드를 고친 뒤 다시 부른다. */
  let timelineCache = { project: null, sig: null, value: null };

  function timeline(project) {
    const clips = (project && project.clips) || [];
    const sig = seamlessSignature(clips);
    if (timelineCache.project === project && timelineCache.sig === sig && timelineCache.value) {
      return timelineCache.value;
    }
    const items = [];
    let total = 0;
    let prevEnd = 0;
    for (let i = 0; i < clips.length; i++) {
      const clip = clips[i];
      const dur = clipDuration(clip);
      /* v64 — 클립은 자기 자리(tlStart)에 선다. 예전 저장본처럼 tlStart 가 없으면 앞 클립 끝에 잇는다. */
      let start = clipHasTLStart(clip) ? num(clip.tlStart, prevEnd) : prevEnd;
      start = Math.max(0, start);
      const prev = i > 0 ? clips[i - 1] : null;
      /* 전환은 두 클립이 실제로 맞붙어 있을 때만 (갭이 생기면 표시·적용하지 않는다) */
      const abuts = !!prev && Math.abs(start - prevEnd) <= GAP_EPS;
      const tdIn = abuts ? transitionDuration(prev, clip, prev.transition) : 0;
      const outStart = start;
      const outEnd = outStart + dur;
      items.push({
        index: i, clip, dur, tdIn, outStart, outEnd,
        gapBefore: Math.max(0, outStart - prevEnd), abuts,
      });
      prevEnd = outEnd;
      if (outEnd > total) total = outEnd;
    }
    timelineCache = { project, sig, value: { items, total } };
    return timelineCache.value;
  }

  /* 프로젝트 종료 시각 — 화면에 보이는 모든 것이 끝나는 마지막 시각.
     local/render.py 의 project 총 길이(total)와 같은 규칙이다:
       V1 클립(전환 겹침 반영) · V2·V3 레이어 · A2·A3 오디오 · PIP · 효과음 · BGM · 자막(S1·S2…)
     자막이 영상보다 길면 결과도 자막 끝까지다 — 프리뷰와 FFmpeg 결과 길이가 같아진다. */
  function duration(project) {
    let total = timeline(project).total;
    for (const track of (project && project.tracks) || []) {
      if (track.type === 'subtitle') {
        for (const item of trackItems(project, track)) {
          total = Math.max(total, num(item.end, 0), num(item.start, 0));
        }
        continue;
      }
      if (track.type === 'video' && track.legacy === 'clips') continue;
      if (track.type === 'audio' && track.legacy === 'bgm') {
        const b = project.bgm || {};
        if (b.mediaId) total = Math.max(total, Math.max(0, num(b.trackStart, 0)) + bgmLength(b));
        continue;
      }
      if (track.type === 'audio' && track.legacy === 'sfx') {
        for (const s of trackItems(project, track)) total = Math.max(total, num(s.start, 0) + num(s.duration, 0));
        continue;
      }
      for (const item of trackItems(project, track)) {
        const end = track.type === 'video'
          ? layerEnd(item)
          : num(item.start, 0) + audioItemDuration(item);
        if (end > total) total = end;
      }
    }
    for (const p of project.pips || []) total = Math.max(total, pipEnd(p));
    for (const s of project.sfx || []) total = Math.max(total, num(s.start, 0) + num(s.duration, 0));
    /* S1 자막은 legacy 트랙 항목과 같은 객체라 위 루프에서 이미 셌을 수 있다 — max 라 중복 없음 */
    for (const s of project.subtitles || []) total = Math.max(total, num(s.end, 0), num(s.start, 0));
    return total;
  }

  /* ---------------------------------------------------------------- 경계 중심 전환 (v62)
     전환 구간 [boundary - td/2, boundary + td/2] 에서 양쪽 클립이 '각자의 소스 시각'을 가리킨다.
     · 나가는 클립 A — 자기 끝을 지나서도 소스 여유 핸들을 계속 재생하고, 소스 끝에 닿으면 마지막
       프레임을 붙잡는다(fromHold).
     · 들어오는 클립 B — 자기 시작보다 앞선 소스 여유 핸들을 미리 재생하고, 소스 선두(0초)에 닿으면
       첫 프레임을 붙잡는다(toHold).
     이 덕분에 커팅한 경계(같은 원본)에서는 A·B 가 같은 소스 시각을 가리켜 화면이 한 프레임도 튀지 않고,
     서로 다른 클립이면 여유분만큼 자연스럽게 녹아든다. 타임라인 길이는 변하지 않는다.
     side.elTime 은 <video> 요소에 그대로 넣을 미디어 시각(역재생 반영), side.hold 는 정지 여부다. */
  function sideAt(item, t) {
    const clip = item.clip;
    const speed = clip.speed || 1;
    const local = t - item.outStart;          /* 들어오는 쪽이면 음수일 수 있다 */
    const srcTime = clip.start + local * speed;
    const srcDur = num(clip.sourceDuration, 0);
    let elTime = srcTime;
    let hold = false;
    if (clip.kind !== 'video') {
      /* 사진·프리즈 — 시간축이 없는 정지 화면이라 붙잡아 둔다 */
      hold = true;
      elTime = 0;
    } else if (clip.reverse) {
      /* 역재생: 결과 시각이 늘면 소스는 뒤로 간다 (player._sourceAt 과 같은 식) */
      elTime = num(clip.end, 0) - (srcTime - num(clip.start, 0));
      if (elTime < 0) { elTime = 0; hold = true; }
      else if (srcDur > 0 && elTime > srcDur) { elTime = srcDur; hold = true; }
    } else {
      if (elTime < 0) { elTime = 0; hold = true; }
      else if (srcDur > 0 && elTime > srcDur - 0.02) { elTime = Math.max(0, srcDur - 0.02); hold = true; }
    }
    return {
      item, clip, index: item.index, local, srcTime,
      elTime: round(elTime, 4), hold,
    };
  }

  /* from→to 경계에 t 가 걸쳐 있으면 전환 정보를, 아니면 null 을 준다. */
  function transitionAt(fromItem, toItem, t) {
    const td = toItem ? toItem.tdIn : 0;
    if (!(td > 0)) return null;
    const type = (fromItem.clip.transition && fromItem.clip.transition.type) || 'none';
    if (type === 'none') return null;
    const boundary = toItem.outStart;
    const half = td / 2;
    if (t < boundary - half - 1e-6 || t > boundary + half + 1e-6) return null;
    const from = sideAt(fromItem, t);
    const to = sideAt(toItem, t);
    return {
      type, duration: td, half, boundary,
      progress: clamp((t - (boundary - half)) / td, 0, 1),
      /* 커팅한 경계 — 양쪽이 같은 그림·같은 소리를 가리킨다 (화면·소리를 섞지 않아도 된다) */
      identity: identityBoundary(fromItem.clip, toItem.clip),
      contiguous: boundaryContiguous(fromItem.clip, toItem.clip),
      from, to,
      fromIndex: fromItem.index, fromClip: fromItem.clip, fromLocal: from.local,
      fromSrcTime: from.srcTime, fromElTime: from.elTime,
      toIndex: toItem.index, toClip: toItem.clip, toLocal: to.local,
      toSrcTime: to.srcTime, toElTime: to.elTime,
      /* 예전 이름(플레이어·렌더러의 기존 호출부) — 들어오는 클립을 가리킨다 */
      nextIndex: toItem.index, nextClip: toItem.clip, nextLocal: to.local, nextSrcTime: to.srcTime,
    };
  }

  /* 출력 시각 → V1 클립 매핑.
     v59 — `pastEnd`: V1 이 이미 끝나고(V1 클립 합 tl.total 뒤) 오디오·BGM·V2·자막만 남은 구간.
     이 구간에서 예전에는 `clamp` 때문에 마지막 클립이 그대로 활성으로 남아, 프리뷰·내보내기가
     마지막 영상 프레임을 계속 보여 주고 <video> 도 끝에서 되감기며 재생됐다.
     `clip`(마지막 클립)은 기존 호출부(split/trim/자막 얹기) 호환을 위해 그대로 두고,
     그리는 쪽(render-core)과 재생하는 쪽(player)만 `pastEnd` 를 보고 V1 을 비운다.
     끝점 정각(t === tl.total)은 기존 동작 그대로 — pastEnd 가 아니다. */
  function mapOutputTime(project, tOut) {
    const tl = timeline(project);
    if (!tl.items.length) {
      return { index: 0, clip: null, local: 0, srcTime: 0, transition: null, pastEnd: false, gap: false };
    }
    const t = clamp(tOut, 0, tl.total);
    /* 끝점 정각(t === total)은 마지막 클립의 끝 프레임 — pastEnd 가 아니다 (기존 동작 유지) */
    if (tOut >= tl.total - 1e-9) {
      const last = tl.items[tl.items.length - 1];
      return {
        index: last.index, clip: last.clip, local: last.dur,
        srcTime: last.clip.start + last.dur * (last.clip.speed || 1),
        outStart: last.outStart, transition: null,
        pastEnd: Number(tOut) > tl.total + 1e-4, gap: false,
      };
    }
    let item = null;
    for (const it of tl.items) {
      if (t >= it.outStart - 1e-6 && t < it.outEnd - 1e-6) { item = it; break; }
    }
    /* v64 — 빈 공간(갭): V1 에 아무 클립도 없다. 그리는 쪽은 검정, 소리는 무음. */
    if (!item) {
      let index = -1;
      for (const it of tl.items) {
        if (it.outEnd <= t + 1e-6) index = it.index;
      }
      return {
        index: Math.max(0, index), clip: null, local: 0, srcTime: 0,
        outStart: t, transition: null, pastEnd: Number(tOut) > tl.total + 1e-4,
        gap: true, gapIndex: index,
      };
    }
    const local = clamp(t - item.outStart, 0, item.dur);
    const speed = item.clip.speed || 1;
    const map = {
      index: item.index, clip: item.clip, local,
      srcTime: item.clip.start + local * speed,
      outStart: item.outStart, transition: null,
      pastEnd: Number(tOut) > tl.total + 1e-4,
      gap: false,
    };
    /* 경계 중심 전환 — 이 클립의 앞 경계와 뒤 경계 두 곳만 본다.
       앞 경계가 우선이다 (경계 정각은 앞 전환의 50% 지점). */
    let tr = null;
    if (item.index > 0) tr = transitionAt(tl.items[item.index - 1], item, t);
    if (!tr) {
      const next = tl.items[item.index + 1];
      if (next) tr = transitionAt(item, next, t);
    }
    if (tr) map.transition = tr;
    return map;
  }

  /* 클립 하나가 타임라인에서 시작하는 시각 */
  function clipStart(project, clipId) {
    const it = timeline(project).items.find(x => x.clip.id === clipId);
    return it ? it.outStart : 0;
  }

  /* 클립 하나가 타임라인에서 끝나는 시각 (전환 겹침까지 반영한 결과 시각).
     플레이헤드 이동 규칙(클립 삭제 후 앞 클립 끝으로)이 이 값을 쓴다. */
  function clipEnd(project, clip) {
    if (!clip) return 0;
    const tl = timeline(project);
    for (const it of tl.items) {
      if (it.clip === clip || (it.clip && it.clip.id && it.clip.id === clip.id)) return it.outEnd;
    }
    return clipStart(project, clip.id) + clipDuration(clip);
  }

  /* ---------------------------------------------------------------- 자막 */
  /* clampTo:false — 복원 중(V1 보다 긴 트랙이 아직 붙기 전)에는 자막 시간을 프로젝트
     길이로 자르지 않는다. 트랙을 모두 합친 뒤 prepareSubtitles 가 전체 길이로 정리한다. */
  function normalizeSubtitle(raw, project, opts) {
    const clampTo = !(opts && opts.clampTo === false);
    const fallback = num(raw && raw.end, 2);
    const total = clampTo
      ? Math.max(0.1, duration(project) || fallback)
      : Math.max(0.1, fallback + 3600);
    let start = clamp(num(raw && raw.start, 0), 0, total);
    let end = clamp(num(raw && raw.end, start + 2), 0, total);
    if (end - start < 0.1) end = Math.min(total, start + 0.5);
    const bg = ['box', 'outline', 'none'].includes(raw && raw.background) ? raw.background : 'box';
    const pos = ['top', 'middle', 'bottom'].includes(raw && raw.position) ? raw.position : 'bottom';
    let x = num(raw && raw.x, 0.5);
    let y = num(raw && raw.y, POSITION_Y[pos]);
    return {
      id: (raw && raw.id) || uid('sub'),
      start: round(start, 2),
      end: round(end, 2),
      text: String((raw && raw.text) || '').slice(0, 240),
      position: pos,
      x: round(clamp(x, 0.02, 0.98), 4),
      y: round(clamp(y, 0.02, 0.98), 4),
      fontSize: Math.round(clamp(num(raw && raw.fontSize, 64), 20, 180)),
      color: hex(raw && raw.color, '#FFFFFF'),
      bold: !(raw && raw.bold === false),
      background: bg,
      bgColor: hex(raw && raw.bgColor, '#000000'),
      bgOpacity: clamp(num(raw && raw.bgOpacity, 0.55), 0, 1),
      anim: SUB_ANIM_IDS.includes(raw && raw.anim) ? raw.anim : 'none',
      fadeIn: round(clamp(num(raw && raw.fadeIn, 0), 0, SUB_FADE_MAX), 2),
      fadeOut: round(clamp(num(raw && raw.fadeOut, 0), 0, SUB_FADE_MAX), 2),
      fontFamily: SUB_FONT_IDS.includes(raw && raw.fontFamily) ? raw.fontFamily : 'pretendard',
      hl: SUB_HL_IDS.includes(raw && raw.hl) ? raw.hl : 'none',
      hlColor: hex(raw && raw.hlColor, '#FFE14D'),
      words: normalizeWords(raw && raw.words, 0, Math.max(0.05, round(end, 2) - round(start, 2))),
    };
  }

  /* 모든 트랙을 합친 뒤 자막 시간을 전체 타임라인 길이 안으로 맞춘다 */
  function fitSubtitles(project) {
    const total = Math.max(0.1, duration(project) || 0.1);
    const fit = (list) => {
      for (const s of list || []) {
        if (!s) continue;
        s.start = round(clamp(num(s.start, 0), 0, Math.max(0, total - 0.05)), 2);
        s.end = round(clamp(Math.max(num(s.end, s.start + 0.5), s.start + 0.1),
                          s.start + 0.05, Math.max(total, s.start + 0.1)), 2);
      }
      return list;
    };
    fit(project.subtitles);
    for (const track of tracksOf(project, 'subtitle')) {
      if (track.legacy === 'subtitles') continue;
      fit(trackItems(project, track));
    }
    return project.subtitles;
  }

  function prepareSubtitles(project) {
    const total = duration(project);
    const trimAll = (list) => {
      const kept = [];
      for (const s of list || []) {
        if (total <= 0.05 || s.start >= total - 0.05 || !String(s.text || '').trim()) continue;
        s.start = clamp(s.start, 0, Math.max(0, total - 0.1));
        s.end = clamp(Math.max(s.end, s.start + 0.2), 0, total);
        kept.push(s);
      }
      return kept;
    };
    project.subtitles = trimAll(project.subtitles);
    for (const track of tracksOf(project, 'subtitle')) {
      if (track.legacy === 'subtitles') continue;
      track.items = trimAll(trackItems(project, track));
    }
    return project.subtitles;
  }

  function activeSubtitles(project, t) {
    return allSubtitles(project)
      .filter(s => t >= s.start - 0.001 && t <= s.end + 0.001 && String(s.text || '').trim())
      .sort((a, b) => a.start - b.start);
  }

  /* ---------------------------------------------------------------- BGM / 오디오 */
  function normalizeBgm(raw) {
    const b = raw && typeof raw === 'object' ? raw : {};
    const duration = Math.max(0, num(b.duration, 0));
    let trimStart = clamp(num(b.trimStart, 0), 0, Math.max(0, duration - 0.1));
    let trimEnd = clamp(num(b.trimEnd, duration), 0, duration || 0);
    if (duration > 0 && trimEnd - trimStart < 0.1) { trimStart = 0; trimEnd = duration; }
    return {
      volume: clamp(num(b.volume, DEFAULT_BGM.volume), 0, VOLUME_MAX),
      loop: b.loop !== false,
      muted: !!b.muted,
      name: String(b.name || '').slice(0, 160),
      mediaId: String(b.mediaId || ''),
      duration: round(duration, 3),
      trackStart: Math.max(0, num(b.trackStart, 0)),
      trimStart: round(trimStart, 3),
      trimEnd: round(trimEnd, 3),
      fadeIn: round(clamp(num(b.fadeIn, 0), 0, CLIP_FADE_MAX), 2),
      fadeOut: round(clamp(num(b.fadeOut, 0), 0, CLIP_FADE_MAX), 2),
    };
  }

  function bgmLength(bgm) {
    return Math.max(0, (bgm.trimEnd || 0) - (bgm.trimStart || 0));
  }

  /* 페이드 곡선 — 프리뷰(audio.js) · 브라우저 내보내기(export.js) · FFmpeg(local/render.py afade)가
     같은 값을 쓴다. local: 블록 안에서 흐른 시간(초), dur: 블록 길이(초).
     페이드 인과 아웃이 겹치면 작은 쪽을 쓴다(양끝에서 서로 깎지 않게). */
  function fadeFactor(fadeIn, fadeOut, local, dur) {
    const d = Math.max(0.001, num(dur, 0));
    const l = clamp(num(local, 0), 0, d);
    let g = 1;
    const fi = Math.max(0, num(fadeIn, 0));
    const fo = Math.max(0, num(fadeOut, 0));
    if (fi > 0) g = Math.min(g, clamp(l / fi, 0, 1));
    if (fo > 0) g = Math.min(g, clamp((d - l) / fo, 0, 1));
    return clamp(g, 0, 1);
  }

  /* v69 — 배경음 자동 줄이기 설정. 계산은 ducking.js (나중에 실리므로 부를 때 찾는다). */
  function normalizeDucking(raw) {
    if (SE.ducking && SE.ducking.normalize) return SE.ducking.normalize(raw);
    const r = raw && typeof raw === 'object' ? raw : {};
    return {
      enabled: !!r.enabled, amount: clamp(num(r.amount, 0.6), 0, 0.95),
      attack: clamp(num(r.attack, 0.12), 0.02, 2), release: clamp(num(r.release, 0.45), 0.02, 3),
      sensitivity: clamp(num(r.sensitivity, 0.18), 0.02, 0.8), hold: clamp(num(r.hold, 0.25), 0, 2),
      intervals: (Array.isArray(r.intervals) ? r.intervals : []).filter(x => x && num(x.end, 0) > num(x.start, 0))
        .map(x => ({ start: round(num(x.start, 0), 3), end: round(num(x.end, 0), 3) })),
      sig: String(r.sig || ''),
    };
  }

  function normalizeAudio(raw) {
    const a = raw && typeof raw === 'object' ? raw : {};
    return { volume: clamp(num(a.volume, 1), 0, 1), muted: !!a.muted };
  }

  /* ---------------------------------------------------------------- PIP 오버레이 */
  /* start: 타임라인 시작 시각(초) · duration: 길이(초)
     x·y: 화면 중심(0~1) · scale: 화면 가로 대비 폭(0.05~1.5) · opacity 0~1 */
  function normalizePip(raw) {
    const p = raw && typeof raw === 'object' ? raw : {};
    const duration = clamp(num(p.duration, 3), PIP_MIN, PIP_MAX);
    return {
      id: (p.id) || uid('pip'),
      mediaId: String(p.mediaId || ''),
      name: String(p.name || '').slice(0, 160),
      kind: p.kind === 'video' ? 'video' : 'image',
      start: round(Math.max(0, num(p.start, 0)), 3),
      duration: round(duration, 3),
      x: round(clamp(num(p.x, 0.72), 0, 1), 4),
      y: round(clamp(num(p.y, 0.28), 0, 1), 4),
      scale: round(clamp(num(p.scale, 0.3), 0.05, 1.5), 3),
      opacity: round(clamp(num(p.opacity, 1), 0, 1), 3),
      chroma: normalizeChroma(p.chroma),
      bgRemove: normalizeBgRemove(p.bgRemove),
      keyframes: normalizeKeyframes(p.keyframes, duration),
      rotation: round(normalizeRotation(p.rotation), 2),
    };
  }

  function pipEnd(pip) { return (pip.start || 0) + (pip.duration || 0); }

  function activePips(project, t) {
    return (project.pips || []).filter(p => p.mediaId && t >= p.start - 0.001 && t <= pipEnd(p) + 0.001);
  }

  function preparePips(project) {
    const total = duration(project);
    const kept = [];
    for (const p of project.pips || []) {
      if (total <= 0.05 || !p.mediaId) continue;
      if (p.start >= total - 0.05) continue;
      p.duration = clamp(p.duration, PIP_MIN, Math.max(PIP_MIN, total - p.start));
      kept.push(p);
    }
    project.pips = kept;
    return kept;
  }

  /* ---------------------------------------------------------------- 효과음(SFX) */
  /* start: 타임라인 시작 시각(초) · duration: 소리 길이(초, 최대 그 효과음 길이) */
  function normalizeSfx(raw) {
    const s = raw && typeof raw === 'object' ? raw : {};
    const kind = sfxKind(s.kind);
    const duration = clamp(num(s.duration, kind.duration), 0.05, kind.duration);
    return {
      id: (s.id) || uid('sfx'),
      kind: kind.id,
      name: String(s.name || kind.label).slice(0, 60),
      start: round(Math.max(0, num(s.start, 0)), 3),
      duration: round(duration, 3),
      volume: round(clamp(num(s.volume, 0.8), 0, VOLUME_MAX), 3),
      fadeIn: round(clamp(num(s.fadeIn, 0), 0, CLIP_FADE_MAX), 2),
      fadeOut: round(clamp(num(s.fadeOut, 0), 0, CLIP_FADE_MAX), 2),
    };
  }

  function activeSfx(project, t) {
    return (project.sfx || []).filter(s => t >= s.start - 0.001 && t < s.start + s.duration - 0.001);
  }

  function prepareSfx(project) {
    const total = duration(project);
    project.sfx = (project.sfx || []).filter(s => s && total > 0.05 && s.start < total - 0.02);
    return project.sfx;
  }

  /* ---------------------------------------------------------------- 변환 */
  /* 외부 JSON → v2 프로젝트. v1(segments)도 클립 배열로 옮겨 읽는다. */
  function fromJSON(raw) {
    const base = createProject();
    if (!raw || typeof raw !== 'object') return base;

    const out = raw.output || {};
    let aspect = aspectById(raw.aspect) || aspectById(out.aspect);
    let width = Math.round(clamp(num(raw.outputWidth, num(out.width, 0)), 0, 7680));
    let height = Math.round(clamp(num(raw.outputHeight, num(out.height, 0)), 0, 7680));
    if (aspect) {
      width = aspect.width;
      height = aspect.height;
    } else if (width > 0 && height > 0) {
      const id = aspectByRatio(width, height);
      if (id) aspect = aspectById(id);
    } else {
      aspect = aspectById(DEFAULT_ASPECT);
      width = aspect.width;
      height = aspect.height;
    }
    base.aspect = aspect ? aspect.id : '';
    base.output = {
      width: width || ASPECTS[0].width,
      height: height || ASPECTS[0].height,
      fps: clamp(num(out.fps, 30), 1, 120),
      crf: Math.round(clamp(num(out.crf, 18), 0, 51)),
      preset: String(out.preset || 'medium'),
      /* v69 — 내보낼 때 음량 맞추기(EBU R128, -14 LUFS) — FFmpeg 렌더 전용 */
      loudnorm: !!out.loudnorm,
    };

    const rawClips = Array.isArray(raw.clips) ? raw.clips : null;
    if (rawClips && rawClips.length) {
      base.clips = rawClips.filter(c => c && typeof c === 'object').map(c => normalizeClip(c));
    } else if (Array.isArray(raw.segments) && raw.segments.length) {
      /* v1: 한 원본의 구간들 → 같은 원본을 쓰는 클립들 */
      const src = raw.source || {};
      const srcDur = Math.max(0, num(src.duration, 0));
      const crop = raw.crop || {};
      const trs = Array.isArray(raw.transitions) ? raw.transitions : [];
      const mediaId = String(raw.mediaId || '');
      base.clips = raw.segments
        .filter(s => s && num(s.end, 0) > num(s.start, 0))
        .map((s, i) => normalizeClip({
          kind: 'video',
          mediaId,
          name: String(src.name || ''),
          width: Math.round(num(src.width, 0)),
          height: Math.round(num(src.height, 0)),
          sourceDuration: srcDur,
          start: num(s.start, 0),
          end: num(s.end, srcDur),
          speed: num(s.speed, 1),
          crop: { zoom: crop.zoom, panX: crop.panX, panY: crop.panY },
          transition: trs[i] || null,
        }));
      if (base.clips.length) base.clips[base.clips.length - 1].transition = normalizeTransition(null);
    }

    base.audio = normalizeAudio(raw.audio);
    base.ducking = normalizeDucking(raw.ducking);
    /* v69 — BGM 비트 (beats.js 가 나중에 실리므로 부를 때 찾는다) */
    const beats = SE.beats && SE.beats.normalize ? SE.beats.normalize(raw.beats) : null;
    if (beats) base.beats = beats;

    const bgm = normalizeBgm(raw.bgm);
    /* 예전 v1 저장본은 BGM 파일만 있고 mediaId 가 없다 → 관례 키 'bgm' 으로 연결 */
    const legacyBgm = (!raw.version || raw.version < 2) && raw.bgm && raw.bgm.volume !== undefined;
    if (!bgm.mediaId && (bgm.name || legacyBgm)) bgm.mediaId = 'bgm';
    base.bgm = bgm;

    base.subtitles = (Array.isArray(raw.subtitles) ? raw.subtitles : [])
      .filter(s => s && typeof s === 'object')
      .map(s => normalizeSubtitle(s, base, { clampTo: false }));
    base.pips = (Array.isArray(raw.pips) ? raw.pips : [])
      .filter(p => p && typeof p === 'object' && p.mediaId)
      .map(p => normalizePip(p));
    base.sfx = (Array.isArray(raw.sfx) ? raw.sfx : [])
      .filter(s => s && typeof s === 'object')
      .map(s => normalizeSfx(s));

    /* ---------- v3 tracks (있으면 코어 트랙은 레거시 배열로, 나머지는 트랙으로) ---------- */
    distributeTracks(base, raw.tracks);
    /* 레거시 배열을 새로 만들었어도 코어 트랙 items 가 같은 배열을 가리키게 한다 */
    syncTracks(base);
    /* v64 — V1 자유 배치: tlStart 가 없는 예전 저장본은 순차 누적으로 마이그레이션하고,
       겹치게 저장된 클립은 앞 클립 끝으로 정리한다 (자유 배치·빈 공간은 그대로 유지). */
    base.magnet = !!raw.magnet;
    migrateClips(base);
    normalizeClipLayout(base);

    /* 모든 트랙을 합친 뒤에 자막 시간을 전체 타임라인 기준으로 정리한다 —
       V1 보다 긴 V2·A2 가 있는 프로젝트에서 V1 이후 자막이 잘리지 않도록 */
    fitSubtitles(base);
    prepareSubtitles(base);
    preparePips(base);
    prepareSfx(base);
    return base;
  }

  /* ---------- v3 직렬화 ---------- */
  function clipJSON(c) {
    return {
      id: c.id, kind: c.kind, mediaId: c.mediaId, name: c.name,
      width: c.width, height: c.height, sourceDuration: c.sourceDuration,
      start: c.start, end: c.end, speed: c.speed,
      /* v64 — V1 클립의 타임라인 자리 (없으면 읽는 쪽에서 순차 누적으로 마이그레이션) */
      tlStart: num(c.tlStart, 0),
      volume: c.volume, muted: c.muted,
      crop: { zoom: c.crop.zoom, panX: c.crop.panX, panY: c.crop.panY },
      filter: { ...(c.filter || DEFAULT_FILTER) },
      transition: normalizeTransition(c.transition),
      visual: { ...(c.visual || DEFAULT_VISUAL) },
      chroma: { ...(c.chroma || DEFAULT_CHROMA) },
      bgRemove: normalizeBgRemove(c.bgRemove),
      fadeIn: c.fadeIn || 0,
      fadeOut: c.fadeOut || 0,
      voice: c.voice || 'none',
      denoise: !!c.denoise,
      reverse: !!c.reverse,
      freezeAt: c.freezeAt || 0,
      opacity: c.opacity === undefined ? 1 : c.opacity,
      keyframes: (c.keyframes || []).map(k => ({ t: k.t, x: k.x, y: k.y, scale: k.scale, opacity: k.opacity })),
      speedCurve: c.speedCurve ? { ...c.speedCurve } : null,
      rotation: round(normalizeRotation(c.rotation), 2),
      /* v63 — 모션 카드 명세 (kind:'motion' 일 때만) */
      ...(c.kind === 'motion' ? { motion: { ...normalizeMotion(c.motion) } } : {}),
    };
  }

  /* 회전 각도 정규화 — -180 ~ +180 도, 숫자가 아니면 0 */
  function normalizeRotation(raw) {
    const v = num(raw, 0);
    if (!Number.isFinite(v)) return 0;
    /* 360 이 넘는 값도 한 바퀴로 접어 넣는다 (−270 → 90) */
    let a = ((v + 180) % 360 + 360) % 360 - 180;
    if (Math.abs(a + 180) < 1e-9) a = 180;
    return round(clamp(a, -180, 180), 2);
  }

  /* 항목(클립·레이어·PIP)의 회전 각도 — 없으면 0 */
  function rotationOf(item) {
    return normalizeRotation(item && item.rotation);
  }

  function layerJSON(c) {
    return Object.assign(clipJSON(c), {
      tlStart: round(num(c.tlStart, 0), 3),
      trackId: c.trackId || '',
      x: num(c.x, 0.5), y: num(c.y, 0.5), scale: num(c.scale, 1),
    });
  }

  function subtitleJSON(s) {
    return {
      id: s.id, start: s.start, end: s.end, text: s.text,
      x: s.x, y: s.y, position: s.position,
      fontSize: s.fontSize, color: s.color, bold: s.bold,
      background: s.background, bgColor: s.bgColor, bgOpacity: s.bgOpacity,
      anim: s.anim || 'none',
      fadeIn: num(s.fadeIn, 0), fadeOut: num(s.fadeOut, 0),
      fontFamily: s.fontFamily || 'pretendard',
      hl: s.hl || 'none', hlColor: s.hlColor || '#FFE14D',
      words: Array.isArray(s.words) ? s.words.map(w => ({ w: w.w, s: w.s, e: w.e })) : [],
    };
  }

  function audioItemJSON(a) {
    return {
      id: a.id, kind: 'audio', mediaId: a.mediaId, name: a.name,
      start: round(num(a.start, 0), 3), duration: round(audioItemDuration(a), 3),
      trimStart: num(a.trimStart, 0), trimEnd: num(a.trimEnd, 0),
      sourceDuration: num(a.sourceDuration, 0),
      /* 영상에서 분리한 소리(J·L 컷) — 원본이 video 임을 저장해 다시 열 때도 <video> 로 연다 */
      sourceKind: a.sourceKind === 'video' ? 'video' : '',
      loop: !!a.loop, volume: num(a.volume, 0.8), muted: !!a.muted,
      fadeIn: num(a.fadeIn, 0), fadeOut: num(a.fadeOut, 0),
      transition: normalizeAudioTransition(a.transition),
      trackId: a.trackId || '',
      duck: !!a.duck,
      speech: !!a.speech,
    };
  }

  function bgmItemJSON(b) {
    return {
      id: 'bgm', kind: 'audio', mediaId: b.mediaId, name: b.name,
      start: round(num(b.trackStart, 0), 3), duration: round(bgmLength(b), 3),
      trimStart: num(b.trimStart, 0), trimEnd: num(b.trimEnd, 0),
      sourceDuration: num(b.duration, 0),
      loop: !!b.loop, volume: num(b.volume, DEFAULT_BGM.volume), muted: !!b.muted,
      fadeIn: num(b.fadeIn, 0), fadeOut: num(b.fadeOut, 0), trackId: '',
    };
  }

  function serializeTrack(project, track) {
    let items;
    if (track.legacy === 'clips') items = (project.clips || []).map(clipJSON);
    else if (track.legacy === 'subtitles') items = (project.subtitles || []).map(subtitleJSON);
    else if (track.legacy === 'bgm') items = (project.bgm && project.bgm.mediaId) ? [bgmItemJSON(project.bgm)] : [];
    else if (track.legacy === 'sfx') items = (project.sfx || []).map(s => ({
      id: s.id, kind: s.kind, name: s.name, start: s.start, duration: s.duration, volume: s.volume,
      fadeIn: num(s.fadeIn, 0), fadeOut: num(s.fadeOut, 0),
    }));
    else if (track.type === 'video') items = trackItems(project, track).map(layerJSON);
    else if (track.type === 'audio') items = trackItems(project, track).map(audioItemJSON);
    else items = trackItems(project, track).map(subtitleJSON);
    return {
      id: track.id, type: track.type, name: track.name, order: track.order,
      muted: !!track.muted, solo: !!track.solo, hidden: !!track.hidden, locked: !!track.locked,
      legacy: track.legacy || null,
      items,
    };
  }

  /* tracks 배열을 프로젝트의 레거시 배열/트랙으로 나눠 담는다 */
  function distributeTracks(base, rawTracks) {
    const list = Array.isArray(rawTracks) ? rawTracks.filter(t => t && typeof t === 'object') : [];
    if (!list.length) return base;
    const extras = [];
    const coreOf = (legacy) => (base.tracks || []).find(t => t.legacy === legacy) || null;
    const flagsOf = (rt) => ({ muted: !!rt.muted, solo: !!rt.solo, hidden: !!rt.hidden, locked: !!rt.locked });
    let videoFilled = !!(base.clips && base.clips.length);
    let subFilled = !!(base.subtitles && base.subtitles.length);
    let audioFilled = !!(base.bgm && base.bgm.mediaId);
    /* v3 JSON 은 코어 트랙(V1·S1·A1)을 legacy 로 표시한다. legacy 코어가 이미 있는데
       빈 V1 을 이유로 V2 레이어를 V1 으로 승격하면 위치·크기·타임라인 좌표가 사라진다. */
    const hasCore = (marker) => list.some(t => t && t.legacy === marker);
    const explicitLayer = (rt) => num(rt.order, 0) >= 2;

    for (const rt of list) {
      const type = TRACK_TYPES.includes(rt.type) ? rt.type : '';
      if (!type) continue;
      const legacy = ['clips', 'subtitles', 'bgm', 'sfx'].includes(rt.legacy) ? rt.legacy : '';
      const items = Array.isArray(rt.items) ? rt.items.filter(x => x && typeof x === 'object') : [];
      if (legacy) {
        const core = coreOf(legacy);
        if (core) Object.assign(core, flagsOf(rt));
        /* 코어 트랙 items 만 있고 레거시 배열이 없는 JSON(예: clips 없이 tracks 만)도 살린다 */
        if (items.length) {
          if (legacy === 'clips' && !base.clips.length) {
            base.clips = items.map(it => normalizeClip(it));
            videoFilled = true;
          } else if (legacy === 'subtitles' && !base.subtitles.length) {
            base.subtitles = items.map(s => normalizeSubtitle(s, base, { clampTo: false }));
            subFilled = true;
          } else if (legacy === 'sfx' && !base.sfx.length) {
            base.sfx = items.map(s => normalizeSfx(s));
          } else if (legacy === 'bgm' && !audioFilled) {
            /* v61 — tracks 에만 A1 항목이 있는 JSON 도 project.bgm 으로 살린다(페이드 포함). */
            const first = items[0];
            base.bgm = normalizeBgm({
              volume: num(first.volume, DEFAULT_BGM.volume), loop: first.loop !== false,
              muted: !!first.muted, name: first.name, mediaId: first.mediaId,
              duration: num(first.sourceDuration, num(first.trimEnd, 0)),
              trackStart: num(first.start, 0), trimStart: num(first.trimStart, 0), trimEnd: num(first.trimEnd, 0),
              fadeIn: num(first.fadeIn, 0), fadeOut: num(first.fadeOut, 0),
            });
            audioFilled = true;
          }
        }
        continue;
      }
      const order = Math.max(2, Math.round(num(rt.order, 2)));

      if (type === 'video') {
        /* legacy 없는 아주 오래된 JSON 호환: V1 표시가 없고 order 도 없는 첫 비디오 트랙만
           V1 으로 읽는다. order >= 2 로 표시된 레이어 트랙은 V1 이 비어 있어도 승격하지 않는다. */
        if (!videoFilled && items.length && !hasCore('clips') && !explicitLayer(rt)) {
          base.clips = items.map(it => normalizeClip(it));
          videoFilled = true;
          const v1 = coreOf('clips'); if (v1) Object.assign(v1, flagsOf(rt));
          continue;
        }
        const track = createTrack('video', order, { ...flagsOf(rt), name: String(rt.name || ''), id: rt.id || '' });
        track.items = items.map(it => normalizeLayerItem(it));
        extras.push(track);
        continue;
      }

      if (type === 'audio') {
        if (!audioFilled && items.length && !hasCore('bgm') && !explicitLayer(rt)) {
          const first = items[0];
          base.bgm = normalizeBgm({
            volume: num(first.volume, DEFAULT_BGM.volume), loop: first.loop !== false,
            muted: !!first.muted, name: first.name, mediaId: first.mediaId,
            duration: num(first.sourceDuration, num(first.trimEnd, 0)),
            trackStart: num(first.start, 0), trimStart: num(first.trimStart, 0), trimEnd: num(first.trimEnd, 0),
            fadeIn: num(first.fadeIn, 0), fadeOut: num(first.fadeOut, 0),
          });
          audioFilled = true;
          const a1 = coreOf('bgm'); if (a1) Object.assign(a1, flagsOf(rt));
          const rest = items.slice(1).map(it => normalizeAudioItem(it));
          if (rest.length) {
            const track = createTrack('audio', order, { ...flagsOf(rt), name: String(rt.name || ''), id: rt.id || '' });
            track.items = rest;
            extras.push(track);
          }
          continue;
        }
        const track = createTrack('audio', order, { ...flagsOf(rt), name: String(rt.name || ''), id: rt.id || '' });
        track.items = items.filter(it => it.kind !== 'sfx').map(it => normalizeAudioItem(it));
        extras.push(track);
        continue;
      }

      /* subtitle */
      if (!subFilled && items.length && !hasCore('subtitles') && !explicitLayer(rt)) {
        base.subtitles = items.map(s => normalizeSubtitle(s, base, { clampTo: false }));
        subFilled = true;
        const s1 = coreOf('subtitles'); if (s1) Object.assign(s1, flagsOf(rt));
        continue;
      }
      const track = createTrack('subtitle', order, { ...flagsOf(rt), name: String(rt.name || ''), id: rt.id || '' });
      track.items = items.map(s => normalizeSubtitle(s, base, { clampTo: false }));
      extras.push(track);
    }
    base.tracks.push(...extras);
    syncTracks(base);
    return base;
  }

  /* 내보내기용 JSON (IndexedDB 저장 · FFmpeg 엔진 전송 공통) */
  function toJSON(project) {
    syncTracks(project);
    /* v64 — 저장·히스토리·엔진 전송 전에 V1 클립마다 자리(tlStart)를 확정한다.
       예전 저장본을 읽었거나 새 클립이 아직 자리를 받지 않았으면 여기서 순차 누적으로 채운다. */
    migrateClips(project);
    return {
      app: 'shorts-editor',
      version: 3,
      exportedAt: new Date().toISOString(),
      aspect: project.aspect || aspectByRatio(project.output.width, project.output.height),
      outputWidth: project.output.width,
      outputHeight: project.output.height,
      output: { ...project.output },
      /* v64 — 자석 붙이기(자동 붙임) 상태도 프로젝트와 함께 저장한다 */
      magnet: !!project.magnet,
      audio: normalizeAudio(project.audio),
      bgm: normalizeBgm(project.bgm),
      /* v69 — 배경음 자동 줄이기 (켜져 있으면 저장 직전에 말소리 구간을 최신으로) */
      ducking: (() => {
        if (project.ducking && project.ducking.enabled && SE.ducking && SE.ducking.ensure) {
          try { SE.ducking.ensure(project); } catch (e) { /* 파형 없음 — 저장된 구간 유지 */ }
        }
        return normalizeDucking(project.ducking);
      })(),
      ...(project.beats && SE.beats && SE.beats.normalize && SE.beats.normalize(project.beats)
        ? { beats: SE.beats.normalize(project.beats) } : {}),
      clips: (project.clips || []).map(clipJSON),
      tracks: project.tracks.map(t => serializeTrack(project, t)),
      pips: (project.pips || []).map(p => ({
        id: p.id, mediaId: p.mediaId, name: p.name, kind: p.kind,
        start: p.start, duration: p.duration, x: p.x, y: p.y,
        scale: p.scale, opacity: p.opacity,
        rotation: round(normalizeRotation(p.rotation), 2),
        chroma: { ...(p.chroma || DEFAULT_CHROMA) },
        bgRemove: normalizeBgRemove(p.bgRemove),
        keyframes: (p.keyframes || []).map(k => ({ t: k.t, x: k.x, y: k.y, scale: k.scale, opacity: k.opacity })),
      })),
      sfx: (project.sfx || []).map(s => ({
        id: s.id, kind: s.kind, name: s.name, start: s.start, duration: s.duration, volume: s.volume,
        fadeIn: num(s.fadeIn, 0), fadeOut: num(s.fadeOut, 0),
      })),
      subtitles: (project.subtitles || []).map(subtitleJSON),
      /* 예전 도구가 읽기 쉽도록 첫 클립 정보를 source 로도 남긴다 */
      source: firstClipSource(project),
    };
  }

  function firstClipSource(project) {
    const c = (project.clips || [])[0];
    if (!c) return { name: '', width: 0, height: 0, duration: 0, fps: 30 };
    return { name: c.name, width: c.width, height: c.height, duration: c.sourceDuration, fps: 30 };
  }

  /* 프로젝트에 실제 내용이 있는지 — V1 클립이 비어도 V2 레이어·자막·오디오가 있으면 살아 있는 프로젝트다.
     자동 저장본을 지울지 판단할 때 clips 길이만 보면 V2 만 있는 v3 프로젝트가 사라진다. */
  function hasContent(project) {
    if (!project) return false;
    if ((project.clips || []).length) return true;
    if ((project.subtitles || []).length) return true;
    if ((project.pips || []).length) return true;
    if ((project.sfx || []).length) return true;
    const bgm = project.bgm || {};
    if (bgm.mediaId || bgm.name) return true;
    for (const track of project.tracks || []) {
      if (!track || track.legacy) continue;
      if (Array.isArray(track.items) && track.items.length) return true;
    }
    return false;
  }

  /* 저장/히스토리용 깊은 복사 */
  function clone(project) {
    return JSON.parse(JSON.stringify(toJSON(project)));
  }

  /* ---------- 포매터 ---------- */
  function fmtTime(t, withTenths) {
    t = Math.max(0, t || 0);
    const m = Math.floor(t / 60);
    const s = Math.floor(t % 60);
    const d = Math.floor((t * 10) % 10);
    const base = String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
    return withTenths ? base + '.' + d : base;
  }

  SE.state = {
    ASPECTS, DEFAULT_ASPECT,
    TRANSITION_TYPES, TRANSITION_LABELS, DEFAULT_TRANSITION, TRANSITION_MIN, TRANSITION_MAX,
    CLIP_MIN, IMAGE_DEFAULT_DURATION, IMAGE_MAX_DURATION, SPEEDS,
    FILTER_PRESETS, DEFAULT_FILTER, filterPreset, filterValues,
    POSITION_Y, DEFAULT_SUBTITLE, DEFAULT_BGM, DEFAULT_AUDIO,
    VISUAL_EFFECTS, VISUAL_IDS, DEFAULT_VISUAL,
    VOICE_PRESETS, VOICE_IDS, VOLUME_MAX, SUB_ANIMS, SUB_ANIM_IDS,
    /* v69 — 자막 글꼴·단어 강조·프리셋 */
    SUB_FONTS, SUB_FONT_IDS, subFont, SUB_HIGHLIGHTS, SUB_HL_IDS, SUB_PRESETS, SUB_STYLE_KEYS,
    normalizeWords, subtitleTokens, wordTimings, activeWordIndex, applySubPreset, subStyleOf,
    SPEED_CURVES, SPEED_CURVE_IDS,
    MOTION_LAYOUTS, MOTION_LAYOUT_IDS, MOTION_ANIMS, MOTION_ANIM_IDS, MOTION_BGS,
    MOTION_PATTERNS, DEFAULT_MOTION, MOTION_MIN, MOTION_MAX, MOTION_TEXT_MAX,
    normalizeMotion, motionOf, isMotion, isStill, clipKindLabel,
    SFX_KINDS, SFX_IDS, sfxKind,
    DEFAULT_CHROMA, CLIP_FADE_MAX, CROP_ZOOM_MIN, CROP_ZOOM_MAX, PIP_MIN, PIP_MAX,
    BG_MODES, BG_IDS, DEFAULT_BG_REMOVE, normalizeBgRemove,
    createProject, createClip, clone,
    fromJSON, toJSON,
    aspectById, aspectByRatio, applyAspect, aspectForMedia, hasVisualMedia,
    normalizeClip, clipDuration, normalizeTransition, transitionDuration, transitionLabel,
    boundaryContiguous, identityBoundary, sideAt, transitionAt,
    SEAMLESS_EPS, seamlessJoin, seamlessChains, seamlessInfo, seamlessHeadId, seamlessEdge,
    normalizeVisual, normalizeChroma, normalizeKeyframes, normalizeSpeedCurve, keyframeAt, splitClipKeyframes,
    timeline, duration, mapOutputTime, clipStart, clipEnd,
    /* v64 — V1 자유 배치·빈 공간·자석 붙이기 */
    GAP_EPS, clipHasTLStart, migrateClips, v1Tail, normalizeClipLayout, v1Gaps, hasV1Gaps,
    gapBeforeClip, closeGapBefore, shiftClipsAfter, rippleDeleteClip, deleteClipInPlace,
    closeAllGaps, setMagnet,
    normalizeSubtitle, fitSubtitles, prepareSubtitles, activeSubtitles, hasContent,
    normalizePip, preparePips, activePips, pipEnd,
    normalizeSfx, prepareSfx, activeSfx,
    normalizeBgm, bgmLength, normalizeAudio, normalizeDucking, fadeFactor, SUB_FADE_MAX,
    /* v3 트랙 */
    TRACK_TYPES, TRACK_PREFIX, TRACK_NAMES, MAX_TRACKS, trackLabel,
    createTrack, syncTracks, trackById, trackItems, tracksOf, addTrack, removeTrack,
    normalizeLayerItem, layerEnd, videoLayers,
    normalizeRotation, rotationOf,
    normalizeAudioItem, audioItemDuration, audioItemSourceAt, activeAudioItems,
    /* v66 — 오디오 간 디졸브 */
    AUDIO_DISSOLVE_MIN, AUDIO_DISSOLVE_MAX, AUDIO_DISSOLVE_EPS, DEFAULT_AUDIO_TRANSITION,
    normalizeAudioTransition, audioTailRoom, audioHeadRoom, audioDissolveBoundary,
    audioDissolvePair, audioDissolveGain, audioDissolveNeighbors, sortedAudioItems,
    detachedItemFor, detachClipAudio, freeAudioTrack, clipTimelineStart, findLayerItem, audioTrackList,
    soloActive, videoSoloActive, trackAudible, videoTrackGain, allSubtitles, distributeTracks,
    bgmItemJSON, audioItemJSON, layerJSON, clipJSON, subtitleJSON, serializeTrack,
    clamp, num, round, uid, fmtTime,
  };
})(window);
