/* ============================================================
   state.js — 프로젝트 상태(project.json) 모델
   모든 편집 값은 이 객체 하나에 모여 있고, 그대로 JSON으로 내보낸다.
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});

  /* ---------- 출력 비율 프리셋 ----------
     9:16(세로·기본) / 4:5(인스타 피드) / 1:1(정사각) / 16:9(가로)
     output.width·height 는 항상 선택한 비율의 해상도와 같게 유지한다. */
  const ASPECTS = [
    { id: '9:16', label: '9:16', name: '세로', note: '쇼츠 · 릴스', width: 1080, height: 1920 },
    { id: '4:5', label: '4:5', name: '피드', note: '인스타 피드', width: 1080, height: 1350 },
    { id: '1:1', label: '1:1', name: '정사각', note: '정사각형', width: 1080, height: 1080 },
    { id: '16:9', label: '16:9', name: '가로', note: '유튜브 · 가로', width: 1920, height: 1080 },
  ];
  const DEFAULT_ASPECT = '9:16';

  const DEFAULT_OUTPUT = ASPECTS[0];
  const OUT_W = DEFAULT_OUTPUT.width;
  const OUT_H = DEFAULT_OUTPUT.height;

  /* ---------- 트랜지션 (컷 사이 전환) ----------
     type     none · fade(검정 경유) · dissolve · wipeleft
     duration 초 (0.1~1.0). 두 구간 중 짧은 쪽의 절반을 넘지 않게 자동 클램프한다.
     트랜지션이 있으면 결과 타임라인에서 앞 구간의 꼬리와 다음 구간의 머리가
     duration 만큼 겹친다 (FFmpeg xfade/acrossfade 와 같은 규칙). */
  const TRANSITION_TYPES = ['none', 'fade', 'dissolve', 'wipeleft'];
  const TRANSITION_LABELS = {
    none: '없음', fade: '페이드(검정)', dissolve: '디졸브', wipeleft: '와이프 ←',
  };
  const DEFAULT_TRANSITION = { type: 'none', duration: 0.5 };
  const TRANSITION_MIN = 0.1;
  const TRANSITION_MAX = 1.0;

  /* ---------- BGM(배경음) ----------
     파일 자체는 IndexedDB(current-bgm)에, 설정은 프로젝트에 저장한다. */
  const DEFAULT_BGM = { volume: 0.35, loop: true, muted: false, name: '' };

  const DEFAULT_SUBTITLE = {
    text: '',
    position: 'bottom',
    fontSize: 64,
    color: '#FFFFFF',
    bold: true,
    background: 'box',
    bgColor: '#000000',
    bgOpacity: 0.55,
  };

  function uid(prefix) {
    return (prefix || 'id') + '_' + Math.random().toString(36).slice(2, 9);
  }

  function createProject() {
    return {
      app: 'shorts-editor',
      version: 1,
      aspect: DEFAULT_ASPECT,
      source: { name: '', width: 0, height: 0, duration: 0, fps: 30 },
      output: { width: OUT_W, height: OUT_H, fps: 30, crf: 18, preset: 'medium' },
      crop: { zoom: 1, panX: 0, panY: 0 },
      segments: [],
      transitions: [],
      audio: { volume: 1, muted: false },
      bgm: { ...DEFAULT_BGM },
      subtitles: [],
    };
  }

  /* ---------- 비율 ---------- */
  function aspectById(id) {
    const s = String(id || '').trim();
    return ASPECTS.find(a => a.id === s) || null;
  }

  /* 해상도 -> 비율 id (프리셋과 같은 비율이면 id, 아니면 '') */
  function aspectByRatio(w, h) {
    const width = num(w, 0), height = num(h, 0);
    if (width <= 0 || height <= 0) return '';
    const r = width / height;
    const hit = ASPECTS.find(a => Math.abs(a.width / a.height - r) < 0.005);
    return hit ? hit.id : '';
  }

  /* 프로젝트에 비율을 적용한다 (해상도까지 함께 맞춘다) */
  function applyAspect(project, id) {
    const a = aspectById(id) || aspectById(DEFAULT_ASPECT);
    project.aspect = a.id;
    project.output.width = a.width;
    project.output.height = a.height;
    return a;
  }

  /* ---------- 숫자 유틸 ---------- */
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

  /* ---------- 파생 값 ---------- */
  function segmentDuration(seg) {
    return Math.max(0, (seg.end - seg.start) / Math.max(0.01, seg.speed || 1));
  }

  /* 한 트랜지션의 실제 길이(초). 안전 클램프 결과가 0.1초보다 짧으면 효과를 쓰지 않는다. */
  function transitionDuration(segA, segB, tr) {
    if (!segA || !segB || !tr) return 0;
    const type = TRANSITION_TYPES.includes(tr.type) ? tr.type : 'none';
    if (type === 'none') return 0;
    const max = Math.min(TRANSITION_MAX, segmentDuration(segA) * 0.5, segmentDuration(segB) * 0.5);
    if (max < TRANSITION_MIN) return 0;            /* 너무 짧은 구간: 그냥 붙인다 */
    const want = clamp(num(tr.duration, DEFAULT_TRANSITION.duration), TRANSITION_MIN, max);
    return round(want, 3);
  }

  function transitionLabel(type) {
    return TRANSITION_LABELS[type] || TRANSITION_LABELS.none;
  }

  /* 결과 타임라인 배치.
     트랜지션이 있으면 outStart(i+1) = outEnd(i) - td 이고,
     전체 길이 = Σ 구간 길이 - Σ 트랜지션 길이. */
  function timeline(project) {
    const segs = (project && project.segments) || [];
    const trs = (project && project.transitions) || [];
    const items = [];
    let total = 0;
    for (let i = 0; i < segs.length; i++) {
      const dur = segmentDuration(segs[i]);
      const tdIn = i > 0 ? transitionDuration(segs[i - 1], segs[i], trs[i - 1]) : 0;
      const outStart = i === 0 ? 0 : Math.max(0, total - tdIn);
      const outEnd = outStart + dur;
      items.push({ index: i, seg: segs[i], dur, tdIn, outStart, outEnd });
      total = outEnd;
    }
    return { items, total };
  }

  function duration(project) {
    return timeline(project).total;
  }

  /* 결과 타임라인 시각(out) -> 원본 타임라인 매핑.
     겹치는 구간(트랜지션)에서는 나가는 컷을 기준으로 하고,
     transition = { type, duration, progress(0~1), nextIndex, nextLocal, nextSrcTime } 을 함께 준다. */
  function mapOutputTime(project, tOut) {
    const tl = timeline(project);
    if (!tl.items.length) return { index: 0, seg: null, local: 0, srcTime: 0, transition: null };
    const t = clamp(tOut, 0, tl.total);
    let item = tl.items[tl.items.length - 1];
    for (const it of tl.items) {
      if (t < it.outEnd - 1e-6) { item = it; break; }
    }
    const local = clamp(t - item.outStart, 0, item.dur);
    const speed = item.seg.speed || 1;
    const map = {
      index: item.index, seg: item.seg, local,
      srcTime: item.seg.start + local * speed,
      outStart: item.outStart, transition: null,
    };
    const next = tl.items[item.index + 1];
    if (next && next.tdIn > 0) {
      const td = next.tdIn;
      const startTrans = item.dur - td;
      if (local >= startTrans - 1e-6) {
        const nextLocal = clamp(t - next.outStart, 0, next.dur);
        map.transition = {
          type: ((project.transitions || [])[item.index] || DEFAULT_TRANSITION).type || 'none',
          duration: td,
          progress: clamp((local - startTrans) / td, 0, 1),
          nextIndex: next.index,
          nextSeg: next.seg,
          nextLocal,
          nextSrcTime: next.seg.start + nextLocal * (next.seg.speed || 1),
        };
      }
    }
    return map;
  }

  /* 원본 시각 -> 결과 타임라인 시각 (자막 '현재 위치' 버튼 등) */
  function outputTimeOfSegment(project, index, offsetInSeg) {
    const it = timeline(project).items[index];
    if (!it) return 0;
    return it.outStart + Math.max(0, offsetInSeg || 0);
  }

  /* ---------- 정규화 ---------- */
  function normalizeSegment(raw, sourceDuration) {
    const start = clamp(num(raw.start, 0), 0, Math.max(0, sourceDuration - 0.05));
    let end = clamp(num(raw.end, sourceDuration), 0, sourceDuration);
    if (end <= start) end = Math.min(sourceDuration, start + 0.5);
    const speed = clamp(num(raw.speed, 1), 0.5, 2);
    return { id: raw.id || uid('seg'), start: round(start, 3), end: round(end, 3), speed: round(speed, 2) };
  }

  function normalizeTransition(raw, segA, segB) {
    const type = raw && TRANSITION_TYPES.includes(raw.type) ? raw.type : DEFAULT_TRANSITION.type;
    let d = clamp(num(raw && raw.duration, DEFAULT_TRANSITION.duration), TRANSITION_MIN, TRANSITION_MAX);
    if (segA && segB) {
      const max = Math.min(TRANSITION_MAX, segmentDuration(segA) * 0.5, segmentDuration(segB) * 0.5);
      d = Math.min(d, Math.max(TRANSITION_MIN, max));
    }
    return { type, duration: round(d, 3) };
  }

  /* 구간 수(segments-1)에 맞춰 트랜지션 배열을 정리한다. 기존 값은 순서대로 유지. */
  function syncTransitions(project) {
    const n = Math.max(0, (project.segments || []).length - 1);
    const list = Array.isArray(project.transitions) ? project.transitions.slice(0, n) : [];
    for (let i = list.length; i < n; i++) list.push({ ...DEFAULT_TRANSITION });
    project.transitions = list.map((tr, i) =>
      normalizeTransition(tr, project.segments[i], project.segments[i + 1]));
    return project.transitions;
  }

  function normalizeBgm(raw) {
    const b = raw && typeof raw === 'object' ? raw : {};
    return {
      volume: clamp(num(b.volume, DEFAULT_BGM.volume), 0, 1),
      loop: b.loop !== false,
      muted: !!b.muted,
      name: String(b.name || '').slice(0, 120),
    };
  }

  function normalizeSubtitle(raw, project) {
    const total = Math.max(0.1, duration(project) || num(raw.end, 2));
    let start = clamp(num(raw.start, 0), 0, total);
    let end = clamp(num(raw.end, start + 2), 0, total);
    if (end - start < 0.1) end = Math.min(total, start + 0.5);
    const bg = ['box', 'outline', 'none'].includes(raw.background) ? raw.background : 'box';
    const pos = ['top', 'middle', 'bottom'].includes(raw.position) ? raw.position : 'bottom';
    return {
      id: raw.id || uid('sub'),
      start: round(start, 2),
      end: round(end, 2),
      text: String(raw.text || '').slice(0, 200),
      position: pos,
      fontSize: Math.round(clamp(num(raw.fontSize, 64), 24, 140)),
      color: hex(raw.color, '#FFFFFF'),
      bold: raw.bold !== false,
      background: bg,
      bgColor: hex(raw.bgColor, '#000000'),
      bgOpacity: clamp(num(raw.bgOpacity, 0.55), 0, 1),
    };
  }

  /* 외부 JSON(불러오기/로컬 엔진 전송)을 안전한 프로젝트로 변환 */
  function fromJSON(raw) {
    const base = createProject();
    if (!raw || typeof raw !== 'object') return base;

    const src = raw.source || {};
    base.source = {
      name: String(src.name || ''),
      width: Math.max(0, Math.round(num(src.width, 0))),
      height: Math.max(0, Math.round(num(src.height, 0))),
      duration: Math.max(0, num(src.duration, 0)),
      fps: clamp(num(src.fps, 30), 1, 120),
    };

    const out = raw.output || {};
    /* 비율(aspect) 우선, 없으면 outputWidth/outputHeight, 그다음 output.*
       어디에도 비율 정보가 없는 예전 project.json 은 9:16 으로 폴백한다. */
    let width = Math.round(clamp(num(raw.outputWidth, num(out.width, OUT_W)), 16, 7680));
    let height = Math.round(clamp(num(raw.outputHeight, num(out.height, OUT_H)), 16, 7680));
    let aspect = aspectById(raw.aspect) || aspectById(out.aspect);
    if (aspect) {
      width = aspect.width;
      height = aspect.height;
    } else {
      const ratioId = aspectByRatio(width, height);
      if (ratioId) aspect = aspectById(ratioId);
      else if (!out.width && !raw.outputWidth && !out.height && !raw.outputHeight) {
        aspect = aspectById(DEFAULT_ASPECT);      /* 아무 정보도 없으면 기본값 */
        width = aspect.width;
        height = aspect.height;
      }
    }
    base.aspect = aspect ? aspect.id : '';
    base.output = {
      width: width,
      height: height,
      fps: clamp(num(out.fps, 30), 1, 120),
      crf: Math.round(clamp(num(out.crf, 18), 0, 51)),
      preset: String(out.preset || 'medium'),
    };

    const crop = raw.crop || {};
    base.crop = {
      zoom: clamp(num(crop.zoom, 1), 1, 3),
      panX: clamp(num(crop.panX, 0), -1, 1),
      panY: clamp(num(crop.panY, 0), -1, 1),
    };

    const sd = base.source.duration;
    const segs = Array.isArray(raw.segments) ? raw.segments : [];
    base.segments = segs
      .filter(s => s && num(s.end, 0) > num(s.start, 0))
      .map(s => normalizeSegment(s, sd || num(s.end, 1)));
    if (!base.segments.length && sd > 0) {
      base.segments = [normalizeSegment({ start: 0, end: sd, speed: 1 }, sd)];
    }

    const audio = raw.audio || {};
    base.audio = {
      volume: clamp(num(audio.volume, 1), 0, 1),
      muted: !!audio.muted,
    };

    /* 트랜지션: 구간 사이 전환 (없는 예전 project.json 은 '없음'으로 채운다) */
    base.transitions = Array.isArray(raw.transitions) ? raw.transitions.map(t => t && typeof t === 'object' ? t : null) : [];
    syncTransitions(base);

    base.bgm = normalizeBgm(raw.bgm);

    base.subtitles = (Array.isArray(raw.subtitles) ? raw.subtitles : [])
      .filter(s => s && String(s.text || '').trim())
      .map(s => normalizeSubtitle(s, base));

    return base;
  }

  /* 내보내기용: 화면에 필요한 정보만 담는다 */
  function toJSON(project) {
    const width = project.output.width;
    const height = project.output.height;
    return {
      app: 'shorts-editor',
      version: 1,
      exportedAt: new Date().toISOString(),
      aspect: project.aspect || aspectByRatio(width, height),
      source: { ...project.source },
      /* output.width/height 가 정본이고, 외부 도구가 바로 읽기 쉽도록 같은 값을 최상위에도 둔다 */
      outputWidth: width,
      outputHeight: height,
      output: { ...project.output },
      crop: { ...project.crop },
      segments: project.segments.map(s => ({ start: s.start, end: s.end, speed: s.speed })),
      /* 트랜지션 i = 구간 i 와 구간 i+1 사이 (길이 = 구간 수 - 1) */
      transitions: project.segments.slice(1).map((seg, i) => {
        const tr = normalizeTransition((project.transitions || [])[i], project.segments[i], seg);
        return { type: tr.type, duration: tr.duration };
      }),
      audio: { ...project.audio },
      bgm: normalizeBgm(project.bgm),
      subtitles: project.subtitles.map(s => ({
        id: s.id, start: s.start, end: s.end, text: s.text,
        position: s.position, fontSize: s.fontSize, color: s.color, bold: s.bold,
        background: s.background, bgColor: s.bgColor, bgOpacity: s.bgOpacity,
      })),
    };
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
    OUT_W, OUT_H, DEFAULT_SUBTITLE,
    ASPECTS, DEFAULT_ASPECT,
    TRANSITION_TYPES, TRANSITION_LABELS, DEFAULT_TRANSITION, TRANSITION_MIN, TRANSITION_MAX,
    DEFAULT_BGM,
    createProject, fromJSON, toJSON,
    aspectById, aspectByRatio, applyAspect,
    duration, segmentDuration, mapOutputTime, outputTimeOfSegment, timeline,
    transitionDuration, transitionLabel, normalizeTransition, syncTransitions, normalizeBgm,
    normalizeSegment, normalizeSubtitle,
    clamp, num, round, uid, fmtTime,
  };
})(window);
