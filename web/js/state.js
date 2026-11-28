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

  /* ---------- 클립 ---------- */
  const CLIP_MIN = 0.2;              /* 클립 최소 길이(초) */
  const IMAGE_DEFAULT_DURATION = 3;  /* 사진 클립 기본 길이 */
  const IMAGE_MAX_DURATION = 60;
  const SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];

  /* ---------- 자막 ---------- */
  /* x, y 는 화면 기준 정규화 좌표(0~1)로, 자막 블록의 '중심'이다.
     position(top/middle/bottom)은 예전 프로젝트 호환용이며 y 로 변환된다. */
  const POSITION_Y = { top: 0.16, middle: 0.5, bottom: 0.82 };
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
  };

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
    { id: 'high', label: '높은톤' },
    { id: 'low', label: '저음' },
    { id: 'robot', label: '로봇' },
  ];
  const VOICE_IDS = VOICE_PRESETS.map(v => v.id);

  /* ---------- 자막 애니메이션 ---------- */
  const SUB_ANIMS = [
    { id: 'none', label: '없음' },
    { id: 'fade', label: '페이드' },
    { id: 'pop', label: '팝' },
    { id: 'slideUp', label: '슬라이드' },
    { id: 'typewriter', label: '타이핑' },
  ];
  const SUB_ANIM_IDS = SUB_ANIMS.map(s => s.id);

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
  const PIP_MIN = 0.3;
  const PIP_MAX = 60;

  /* ---------- BGM ---------- */
  /* trackStart: 타임라인에서 BGM 블록이 시작하는 시각(초)
     trimStart / trimEnd: 오디오 파일 안에서 쓰는 구간(초)
     duration: 오디오 파일 전체 길이 */
  const DEFAULT_BGM = {
    volume: 0.35, loop: true, muted: false, name: '',
    mediaId: '', duration: 0, trackStart: 0, trimStart: 0, trimEnd: 0,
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
    return {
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
      createdAt: new Date().toISOString(),
    };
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

  /* ---------------------------------------------------------------- 클립 */
  function normalizeClip(raw) {
    const rawKind = String((raw && raw.kind) || 'video');
    const kind = rawKind === 'image' ? 'image' : (rawKind === 'freeze' ? 'freeze' : 'video');
    const srcDur = Math.max(0, num(raw && raw.sourceDuration, 0));
    let start = Math.max(0, num(raw && raw.start, 0));
    const stillKind = kind === 'image' || kind === 'freeze';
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
    const durForClip = kind === 'image' || kind === 'freeze' ? end : Math.max(0.01, (end - start) / speed);
    return {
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
      volume: clamp(num(raw && raw.volume, 1), 0, 1),
      muted: !!(raw && raw.muted),
      crop: {
        zoom: clamp(num(crop.zoom, 1), 1, 4),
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
    };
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
        scale: round(clamp(num(k.scale, 1), 1, 4), 3),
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
    return Math.max(0, (clip.end - clip.start) / Math.max(0.01, clip.speed || 1));
  }

  function normalizeTransition(raw) {
    const t = raw && typeof raw === 'object' ? raw : {};
    const type = TRANSITION_TYPES.includes(t.type) ? t.type : 'none';
    const duration = clamp(num(t.duration, DEFAULT_TRANSITION.duration), TRANSITION_MIN, TRANSITION_MAX);
    return { type, duration: round(duration, 3) };
  }

  /* 클립 A→B 전환의 실제 길이. 짧은 클립의 절반을 넘지 않고, 0.1초 미만이면 쓰지 않는다. */
  function transitionDuration(clipA, clipB, tr) {
    if (!clipA || !clipB || !tr) return 0;
    const type = TRANSITION_TYPES.includes(tr.type) ? tr.type : 'none';
    if (type === 'none') return 0;
    const limit = Math.min(TRANSITION_MAX, clipDuration(clipA) * 0.5, clipDuration(clipB) * 0.5);
    if (limit < TRANSITION_MIN) return 0;
    return round(clamp(num(tr.duration, DEFAULT_TRANSITION.duration), TRANSITION_MIN, limit), 3);
  }
  function transitionLabel(type) { return TRANSITION_LABELS[type] || TRANSITION_LABELS.none; }

  /* ---------------------------------------------------------------- 타임라인 */
  /* 클립을 순서대로 배치한다. 전환이 있으면 앞 클립 꼬리와 다음 클립 머리가
     전환 길이만큼 겹친다 (FFmpeg xfade 와 같은 규칙). */
  function timeline(project) {
    const clips = (project && project.clips) || [];
    const items = [];
    let total = 0;
    for (let i = 0; i < clips.length; i++) {
      const clip = clips[i];
      const dur = clipDuration(clip);
      const tdIn = i > 0 ? transitionDuration(clips[i - 1], clip, clips[i - 1].transition) : 0;
      const outStart = i === 0 ? 0 : Math.max(0, total - tdIn);
      const outEnd = outStart + dur;
      items.push({ index: i, clip, dur, tdIn, outStart, outEnd });
      total = outEnd;
    }
    return { items, total };
  }

  function duration(project) { return timeline(project).total; }

  function mapOutputTime(project, tOut) {
    const tl = timeline(project);
    if (!tl.items.length) return { index: 0, clip: null, local: 0, srcTime: 0, transition: null };
    const t = clamp(tOut, 0, tl.total);
    let item = tl.items[tl.items.length - 1];
    for (const it of tl.items) {
      if (t < it.outEnd - 1e-6) { item = it; break; }
    }
    const local = clamp(t - item.outStart, 0, item.dur);
    const speed = item.clip.speed || 1;
    const map = {
      index: item.index, clip: item.clip, local,
      srcTime: item.clip.start + local * speed,
      outStart: item.outStart, transition: null,
    };
    const next = tl.items[item.index + 1];
    if (next && next.tdIn > 0) {
      const td = next.tdIn;
      const startTrans = item.dur - td;
      if (local >= startTrans - 1e-6) {
        const nextLocal = clamp(t - next.outStart, 0, next.dur);
        map.transition = {
          type: (item.clip.transition && item.clip.transition.type) || 'none',
          duration: td,
          progress: clamp((local - startTrans) / td, 0, 1),
          nextIndex: next.index,
          nextClip: next.clip,
          nextLocal,
          nextSrcTime: next.clip.start + nextLocal * (next.clip.speed || 1),
        };
      }
    }
    return map;
  }

  /* 클립 하나가 타임라인에서 시작하는 시각 */
  function clipStart(project, clipId) {
    const it = timeline(project).items.find(x => x.clip.id === clipId);
    return it ? it.outStart : 0;
  }

  /* ---------------------------------------------------------------- 자막 */
  function normalizeSubtitle(raw, project) {
    const total = Math.max(0.1, duration(project) || num(raw && raw.end, 2));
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
    };
  }

  function prepareSubtitles(project) {
    const total = duration(project);
    const kept = [];
    for (const s of project.subtitles || []) {
      if (total <= 0.05 || s.start >= total - 0.05 || !String(s.text || '').trim()) continue;
      s.start = clamp(s.start, 0, Math.max(0, total - 0.1));
      s.end = clamp(Math.max(s.end, s.start + 0.2), 0, total);
      kept.push(s);
    }
    project.subtitles = kept;
    return kept;
  }

  function activeSubtitles(project, t) {
    return (project.subtitles || []).filter(s => t >= s.start - 0.001 && t <= s.end + 0.001 && String(s.text || '').trim());
  }

  /* ---------------------------------------------------------------- BGM / 오디오 */
  function normalizeBgm(raw) {
    const b = raw && typeof raw === 'object' ? raw : {};
    const duration = Math.max(0, num(b.duration, 0));
    let trimStart = clamp(num(b.trimStart, 0), 0, Math.max(0, duration - 0.1));
    let trimEnd = clamp(num(b.trimEnd, duration), 0, duration || 0);
    if (duration > 0 && trimEnd - trimStart < 0.1) { trimStart = 0; trimEnd = duration; }
    return {
      volume: clamp(num(b.volume, DEFAULT_BGM.volume), 0, 1),
      loop: b.loop !== false,
      muted: !!b.muted,
      name: String(b.name || '').slice(0, 160),
      mediaId: String(b.mediaId || ''),
      duration: round(duration, 3),
      trackStart: Math.max(0, num(b.trackStart, 0)),
      trimStart: round(trimStart, 3),
      trimEnd: round(trimEnd, 3),
    };
  }

  function bgmLength(bgm) {
    return Math.max(0, (bgm.trimEnd || 0) - (bgm.trimStart || 0));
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
      volume: round(clamp(num(s.volume, 0.8), 0, 1), 3),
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

    const bgm = normalizeBgm(raw.bgm);
    /* 예전 v1 저장본은 BGM 파일만 있고 mediaId 가 없다 → 관례 키 'bgm' 으로 연결 */
    if (!bgm.mediaId && (raw.bgm && (raw.bgm.name || raw.bgm.volume !== undefined))) bgm.mediaId = 'bgm';
    base.bgm = bgm;

    base.subtitles = (Array.isArray(raw.subtitles) ? raw.subtitles : [])
      .filter(s => s && typeof s === 'object')
      .map(s => normalizeSubtitle(s, base));
    base.pips = (Array.isArray(raw.pips) ? raw.pips : [])
      .filter(p => p && typeof p === 'object' && p.mediaId)
      .map(p => normalizePip(p));
    base.sfx = (Array.isArray(raw.sfx) ? raw.sfx : [])
      .filter(s => s && typeof s === 'object')
      .map(s => normalizeSfx(s));
    prepareSubtitles(base);
    preparePips(base);
    prepareSfx(base);
    return base;
  }

  /* 내보내기용 JSON (IndexedDB 저장 · FFmpeg 엔진 전송 공통) */
  function toJSON(project) {
    return {
      app: 'shorts-editor',
      version: 3,
      exportedAt: new Date().toISOString(),
      aspect: project.aspect || aspectByRatio(project.output.width, project.output.height),
      outputWidth: project.output.width,
      outputHeight: project.output.height,
      output: { ...project.output },
      audio: normalizeAudio(project.audio),
      bgm: normalizeBgm(project.bgm),
      clips: (project.clips || []).map(c => ({
        id: c.id, kind: c.kind, mediaId: c.mediaId, name: c.name,
        width: c.width, height: c.height, sourceDuration: c.sourceDuration,
        start: c.start, end: c.end, speed: c.speed,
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
      })),
      pips: (project.pips || []).map(p => ({
        id: p.id, mediaId: p.mediaId, name: p.name, kind: p.kind,
        start: p.start, duration: p.duration, x: p.x, y: p.y,
        scale: p.scale, opacity: p.opacity,
        chroma: { ...(p.chroma || DEFAULT_CHROMA) },
        bgRemove: normalizeBgRemove(p.bgRemove),
        keyframes: (p.keyframes || []).map(k => ({ t: k.t, x: k.x, y: k.y, scale: k.scale, opacity: k.opacity })),
      })),
      sfx: (project.sfx || []).map(s => ({
        id: s.id, kind: s.kind, name: s.name, start: s.start, duration: s.duration, volume: s.volume,
      })),
      subtitles: (project.subtitles || []).map(s => ({
        id: s.id, start: s.start, end: s.end, text: s.text,
        x: s.x, y: s.y, position: s.position,
        fontSize: s.fontSize, color: s.color, bold: s.bold,
        background: s.background, bgColor: s.bgColor, bgOpacity: s.bgOpacity,
        anim: s.anim || 'none',
      })),
      /* 예전 도구가 읽기 쉽도록 첫 클립 정보를 source 로도 남긴다 */
      source: firstClipSource(project),
    };
  }

  function firstClipSource(project) {
    const c = (project.clips || [])[0];
    if (!c) return { name: '', width: 0, height: 0, duration: 0, fps: 30 };
    return { name: c.name, width: c.width, height: c.height, duration: c.sourceDuration, fps: 30 };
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
    VOICE_PRESETS, VOICE_IDS, SUB_ANIMS, SUB_ANIM_IDS,
    SPEED_CURVES, SPEED_CURVE_IDS,
    SFX_KINDS, SFX_IDS, sfxKind,
    DEFAULT_CHROMA, CLIP_FADE_MAX, PIP_MIN, PIP_MAX,
    BG_MODES, BG_IDS, DEFAULT_BG_REMOVE, normalizeBgRemove,
    createProject, createClip, clone,
    fromJSON, toJSON,
    aspectById, aspectByRatio, applyAspect,
    normalizeClip, clipDuration, normalizeTransition, transitionDuration, transitionLabel,
    normalizeVisual, normalizeChroma, normalizeKeyframes, normalizeSpeedCurve, keyframeAt,
    timeline, duration, mapOutputTime, clipStart,
    normalizeSubtitle, prepareSubtitles, activeSubtitles,
    normalizePip, preparePips, activePips, pipEnd,
    normalizeSfx, prepareSfx, activeSfx,
    normalizeBgm, bgmLength, normalizeAudio,
    clamp, num, round, uid, fmtTime,
  };
})(window);
