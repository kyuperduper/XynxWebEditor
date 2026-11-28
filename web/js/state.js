/* ============================================================
   state.js — 프로젝트 상태(project.json) 모델
   모든 편집 값은 이 객체 하나에 모여 있고, 그대로 JSON으로 내보낸다.
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});

  const OUT_W = 1080;
  const OUT_H = 1920;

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
      source: { name: '', width: 0, height: 0, duration: 0, fps: 30 },
      output: { width: OUT_W, height: OUT_H, fps: 30, crf: 18, preset: 'medium' },
      crop: { zoom: 1, panX: 0, panY: 0 },
      segments: [],
      audio: { volume: 1, muted: false },
      subtitles: [],
    };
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

  function duration(project) {
    return project.segments.reduce((sum, s) => sum + segmentDuration(s), 0);
  }

  /* 결과 타임라인 시각(out) -> 원본 타임라인 매핑 */
  function mapOutputTime(project, tOut) {
    let acc = 0;
    for (let i = 0; i < project.segments.length; i++) {
      const seg = project.segments[i];
      const d = segmentDuration(seg);
      if (tOut <= acc + d || i === project.segments.length - 1) {
        const local = clamp(tOut - acc, 0, d);
        return { index: i, seg, local, srcTime: seg.start + local * (seg.speed || 1) };
      }
      acc += d;
    }
    return { index: 0, seg: project.segments[0], local: 0, srcTime: 0 };
  }

  /* 원본 시각 -> 결과 타임라인 시각 (자막 '현재 위치' 버튼 등) */
  function outputTimeOfSegment(project, index, offsetInSeg) {
    let acc = 0;
    for (let i = 0; i < project.segments.length && i < index; i++) acc += segmentDuration(project.segments[i]);
    return acc + Math.max(0, offsetInSeg || 0);
  }

  /* ---------- 정규화 ---------- */
  function normalizeSegment(raw, sourceDuration) {
    const start = clamp(num(raw.start, 0), 0, Math.max(0, sourceDuration - 0.05));
    let end = clamp(num(raw.end, sourceDuration), 0, sourceDuration);
    if (end <= start) end = Math.min(sourceDuration, start + 0.5);
    const speed = clamp(num(raw.speed, 1), 0.5, 2);
    return { id: raw.id || uid('seg'), start: round(start, 3), end: round(end, 3), speed: round(speed, 2) };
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
    base.output = {
      width: Math.round(clamp(num(out.width, OUT_W), 16, 7680)),
      height: Math.round(clamp(num(out.height, OUT_H), 16, 7680)),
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

    base.subtitles = (Array.isArray(raw.subtitles) ? raw.subtitles : [])
      .filter(s => s && String(s.text || '').trim())
      .map(s => normalizeSubtitle(s, base));

    return base;
  }

  /* 내보내기용: 화면에 필요한 정보만 담는다 */
  function toJSON(project) {
    return {
      app: 'shorts-editor',
      version: 1,
      exportedAt: new Date().toISOString(),
      source: { ...project.source },
      output: { ...project.output },
      crop: { ...project.crop },
      segments: project.segments.map(s => ({ start: s.start, end: s.end, speed: s.speed })),
      audio: { ...project.audio },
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
    createProject, fromJSON, toJSON,
    duration, segmentDuration, mapOutputTime, outputTimeOfSegment,
    normalizeSegment, normalizeSubtitle,
    clamp, num, round, uid, fmtTime,
  };
})(window);
