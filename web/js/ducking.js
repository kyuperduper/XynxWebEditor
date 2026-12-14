/* XynxWebEditor — v69 배경음 자동 줄이기(오토 더킹)
   V1 클립의 소리 파형(peaks)에서 말소리 구간을 찾고, 그 구간 동안 BGM(과 '더킹' 을 켠 A2 오디오)
   볼륨을 줄인다. 구간은 project.ducking.intervals(타임라인 초)에 저장해 프리뷰·브라우저 내보내기·
   FFmpeg 렌더가 같은 곡선을 쓴다 (local/render.py duck_expr 와 같은 규칙).
   곡선: 구간 시작 attack 초 전부터 1 → (1-amount) 로 내려가고, 구간 끝에서 release 초 동안 올라온다.
   가까운 구간(내려갔다 다 올라오기 전에 다시 내려갈 구간)은 하나로 합쳐 곡선이 겹치지 않게 한다. */
(function (global) {
  'use strict';
  const SE = global.SE = global.SE || {};

  const DEFAULT = { enabled: false, amount: 0.6, attack: 0.12, release: 0.45, sensitivity: 0.18, hold: 0.25, intervals: [], sig: '' };
  const MAX_INTERVALS = 300;
  const MIN_SPEECH = 0.12;

  function num(v, d) { const n = Number(v); return Number.isFinite(n) ? n : (d || 0); }
  function clamp(v, a, b) { return Math.min(b, Math.max(a, v)); }
  function round(v, d) { const p = Math.pow(10, d === undefined ? 3 : d); return Math.round(num(v, 0) * p) / p; }

  function normalize(raw) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const intervals = (Array.isArray(r.intervals) ? r.intervals : [])
      .map(x => ({ start: round(Math.max(0, num(x && x.start, 0)), 3), end: round(Math.max(0, num(x && x.end, 0)), 3) }))
      .filter(x => x.end - x.start > 0.01)
      .sort((a, b) => a.start - b.start)
      .slice(0, MAX_INTERVALS);
    return {
      enabled: !!r.enabled,
      amount: round(clamp(num(r.amount, DEFAULT.amount), 0, 0.95), 3),
      attack: round(clamp(num(r.attack, DEFAULT.attack), 0.02, 2), 3),
      release: round(clamp(num(r.release, DEFAULT.release), 0.02, 3), 3),
      sensitivity: round(clamp(num(r.sensitivity, DEFAULT.sensitivity), 0.02, 0.8), 3),
      hold: round(clamp(num(r.hold, DEFAULT.hold), 0, 2), 3),
      intervals,
      sig: String(r.sig || ''),
    };
  }

  /* 구간 합치기 — 다음 구간의 내려가기(attack)가 앞 구간의 올라오기(release)와 겹치면 하나로 */
  function mergeIntervals(list, attack, release, hold) {
    const gap = num(attack, 0) + num(release, 0) + num(hold, 0);
    const sorted = (list || []).slice().sort((a, b) => a.start - b.start);
    const out = [];
    for (const it of sorted) {
      const last = out[out.length - 1];
      if (last && it.start - last.end <= gap) last.end = Math.max(last.end, it.end);
      else out.push({ start: it.start, end: it.end });
    }
    /* 너무 많으면 가장 좁은 틈부터 메워 MAX_INTERVALS 개로 (FFmpeg 식 길이 제한) */
    while (out.length > MAX_INTERVALS) {
      let best = 1;
      for (let i = 2; i < out.length; i += 1) {
        if (out[i].start - out[i - 1].end < out[best].start - out[best - 1].end) best = i;
      }
      out[best - 1].end = out[best].end;
      out.splice(best, 1);
    }
    return out.map(x => ({ start: round(x.start, 3), end: round(x.end, 3) }));
  }

  /* 파형 하나에서 말소리 구간(원본 초) — 한 미디어 최대치의 sensitivity 배 이상이면 소리 있음 */
  function speechInSource(peaks, srcDuration, from, to, sensitivity) {
    const n = peaks ? peaks.length : 0;
    const dur = num(srcDuration, 0);
    if (!n || !(dur > 0)) return [];
    let max = 0;
    for (let i = 0; i < n; i += 1) if (peaks[i] > max) max = peaks[i];
    if (max < 0.01) return [];
    const thr = Math.max(0.015, max * num(sensitivity, DEFAULT.sensitivity));
    const step = dur / n;
    const i0 = Math.max(0, Math.floor(num(from, 0) / step));
    const i1 = Math.min(n, Math.ceil(num(to, dur) / step));
    const out = [];
    let open = -1;
    for (let i = i0; i <= i1; i += 1) {
      const on = i < i1 && peaks[i] >= thr;
      if (on && open < 0) open = i;
      if (!on && open >= 0) {
        const s = Math.max(num(from, 0), open * step);
        const e = Math.min(num(to, dur), i * step);
        if (e - s >= MIN_SPEECH) out.push({ start: s, end: e });
        open = -1;
      }
    }
    return out;
  }

  /* V1 클립들의 말소리 구간(타임라인 초). peaksFor(mediaId) → {peaks, duration} */
  function detect(project, peaksFor, opts) {
    const S = SE.state;
    const d = normalize(Object.assign({}, project && project.ducking, opts || {}));
    const tl = S.timeline(project);
    const raw = [];
    for (const it of tl.items) {
      const clip = it.clip;
      if (!clip || !clip.mediaId || clip.kind !== 'video' || clip.muted || num(clip.volume, 1) <= 0.001) continue;
      const info = peaksFor(clip.mediaId);
      if (!info || !info.peaks) continue;
      const speed = Math.max(0.01, num(clip.speed, 1));
      const srcDur = num(info.duration, num(clip.sourceDuration, 0));
      const spans = speechInSource(info.peaks, srcDur, num(clip.start, 0), num(clip.end, 0), d.sensitivity);
      for (const sp of spans) {
        let a; let b;
        if (clip.reverse) {
          a = it.outStart + (num(clip.end, 0) - sp.end) / speed;
          b = it.outStart + (num(clip.end, 0) - sp.start) / speed;
        } else {
          a = it.outStart + (sp.start - num(clip.start, 0)) / speed;
          b = it.outStart + (sp.end - num(clip.start, 0)) / speed;
        }
        raw.push({ start: Math.max(it.outStart, a), end: Math.min(it.outEnd, b) });
      }
    }
    /* v69 — 내레이션(말소리로 표시한 오디오 블록)도 말소리 구간으로 센다 */
    for (const it of speechItems(project)) {
      const info = peaksFor(it.mediaId);
      if (!info || !info.peaks) continue;
      const a0 = num(it.trimStart, 0);
      const b0 = num(it.trimEnd, a0 + num(it.duration, 0));
      const srcDur = num(info.duration, num(it.sourceDuration, b0));
      const start = num(it.start, 0);
      const dur = S.audioItemDuration ? S.audioItemDuration(it) : num(it.duration, b0 - a0);
      for (const sp of speechInSource(info.peaks, srcDur, a0, b0, d.sensitivity)) {
        const a = start + (sp.start - a0);
        const b = start + (sp.end - a0);
        raw.push({ start: Math.max(start, a), end: Math.min(start + dur, b) });
      }
    }
    return mergeIntervals(raw.filter(x => x.end - x.start > 0.01), d.attack, d.release, d.hold);
  }

  /* 말소리로 표시한(speech) 오디오 블록 — 음소거·0 볼륨·숨긴 트랙은 뺀다 */
  function speechItems(project) {
    const S = SE.state;
    const out = [];
    for (const track of (S.tracksOf ? S.tracksOf(project, 'audio') : [])) {
      if (track.legacy) continue;
      if (S.trackAudible && !S.trackAudible(project, track)) continue;
      for (const it of S.trackItems(project, track)) {
        if (it && it.speech && it.mediaId && !it.muted && num(it.volume, 0.8) > 0.001) out.push(it);
      }
    }
    return out;
  }

  /* 구간이 바뀌었는지 볼 서명 — V1 배치·볼륨·설정이 같으면 다시 계산하지 않는다 */
  function signature(project) {
    const d = normalize(project && project.ducking);
    const S = SE.state;
    const tl = S.timeline(project);
    const parts = [d.sensitivity, d.attack, d.release, d.hold];
    for (const it of tl.items) {
      const c = it.clip;
      parts.push([c.mediaId, round(c.start, 3), round(c.end, 3), round(it.outStart, 3), num(c.speed, 1), c.reverse ? 1 : 0, c.muted ? 1 : 0, num(c.volume, 1) > 0.001 ? 1 : 0].join(','));
    }
    for (const it of speechItems(project)) {
      parts.push(['s', it.mediaId, round(num(it.start, 0), 3), round(num(it.trimStart, 0), 3), round(num(it.trimEnd, 0), 3)].join(','));
    }
    return parts.join('|');
  }

  function libraryPeaks(mediaId) {
    const item = SE.library && SE.library.get ? SE.library.get(mediaId) : null;
    if (!item || !item.peaks) return null;
    return { peaks: item.peaks, duration: num(item.duration, 0) };
  }

  /* 켜져 있으면 필요할 때만 다시 분석한다. 파형이 아직 없는 클립이 있으면 저장된 구간을 그대로 둔다. */
  function ensure(project, peaksFor) {
    if (!project || !project.ducking || !project.ducking.enabled) return project && project.ducking;
    const sig = signature(project);
    if (project.ducking.sig === sig && Array.isArray(project.ducking.intervals)) return project.ducking;
    const getter = peaksFor || libraryPeaks;
    const S = SE.state;
    const missing = S.timeline(project).items.some(it => it.clip.mediaId && it.clip.kind === 'video' && !getter(it.clip.mediaId))
      || speechItems(project).some(it => !getter(it.mediaId));
    if (missing && (project.ducking.intervals || []).length) return project.ducking;
    project.ducking.intervals = detect(project, getter);
    if (!missing) project.ducking.sig = sig;
    return project.ducking;
  }

  /* t 시각의 더킹 배율 (1 = 그대로) */
  function gainAt(ducking, t) {
    const d = ducking;
    if (!d || !d.enabled || !(num(d.amount, 0) > 0)) return 1;
    const low = 1 - clamp(num(d.amount, 0), 0, 0.95);
    const att = Math.max(0.02, num(d.attack, DEFAULT.attack));
    const rel = Math.max(0.02, num(d.release, DEFAULT.release));
    let g = 1;
    for (const it of d.intervals || []) {
      if (t < it.start - att) break;
      let r;
      if (t < it.start) r = (t - (it.start - att)) / att;
      else if (t <= it.end) r = 1;
      else r = 1 - (t - it.end) / rel;
      r = clamp(r, 0, 1);
      g = Math.min(g, 1 - (1 - low) * r);
    }
    return g;
  }

  /* 오디오 아이템이 더킹 대상인가 (BGM 은 늘 대상) */
  function ducks(item) { return !!(item && item.duck); }

  function gainForItem(project, item, t) {
    if (!project || !ducks(item)) return 1;
    return gainAt(project.ducking, t);
  }

  SE.ducking = { DEFAULT, MAX_INTERVALS, normalize, mergeIntervals, speechInSource, detect, speechItems, signature, ensure, gainAt, ducks, gainForItem, libraryPeaks };
})(window);
