/* ============================================================
   beats.js — 비트에 맞춘 자동 컷 (v69)

   · 배경음(BGM)을 디코딩해 박자(BPM)와 비트 시각을 찾는다.
     에너지 변화(온셋) → 자기상관으로 템포 → 동적 계획법으로 비트를 고른다.
   · 「비트에 컷 맞추기」: V1 클립의 경계가 가장 가까운 비트(또는 N 비트마다)에
     떨어지도록 클립 끝을 조금 늘이거나 줄인다. 원본이 모자라면 그 클립은 그대로 둔다.
   · 비트 시각은 project.beats 에 저장해 타임라인 눈금자에 작은 표시로 보여 준다.
   · 계산은 순수 함수라 Node 에서 시험하고, 디코딩만 브라우저(WebAudio)가 한다.
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});
  const S = SE.state;

  const FRAME = 1024;
  const HOP = 512;
  const MIN_BPM = 60;
  const MAX_BPM = 180;
  const MAX_BEATS = 4000;

  function num(v, d) { const n = Number(v); return Number.isFinite(n) ? n : d; }
  function round(v, d) { const k = Math.pow(10, d == null ? 3 : d); return Math.round(v * k) / k; }

  /* 에너지 온셋 곡선: 프레임 로그 에너지의 증가분만 (반파 정류) */
  function onsetEnvelope(mono, sampleRate) {
    const n = Math.max(0, Math.floor((mono.length - FRAME) / HOP) + 1);
    const energy = new Float32Array(n);
    for (let f = 0; f < n; f++) {
      let e = 0;
      const o = f * HOP;
      /* 고역을 조금 살리는 1차 차분 — 킥·스네어·하이햇의 어택이 잘 보인다 */
      for (let i = 1; i < FRAME; i++) { const d = mono[o + i] - 0.9 * mono[o + i - 1]; e += d * d; }
      energy[f] = Math.log(1e-6 + e);
    }
    const env = new Float32Array(n);
    for (let f = 1; f < n; f++) env[f] = Math.max(0, energy[f] - energy[f - 1]);
    /* 평균을 빼고 표준편차로 나눈다 */
    let m = 0;
    for (const v of env) m += v;
    m /= Math.max(1, n);
    let sd = 0;
    for (const v of env) sd += (v - m) * (v - m);
    sd = Math.sqrt(sd / Math.max(1, n)) || 1;
    for (let f = 0; f < n; f++) env[f] = Math.max(0, (env[f] - m) / sd);
    return { env, fps: sampleRate / HOP };
  }

  /* 자기상관으로 템포(프레임 단위 주기) — 120 BPM 근처를 조금 더 믿는다 */
  function estimatePeriod(env, fps, opts) {
    const o = opts || {};
    const minLag = Math.max(1, Math.floor(fps * 60 / (o.maxBpm || MAX_BPM)));
    const maxLag = Math.min(env.length - 1, Math.ceil(fps * 60 / (o.minBpm || MIN_BPM)));
    let best = minLag, bestScore = -Infinity;
    const scores = [];
    for (let lag = minLag; lag <= maxLag; lag++) {
      let s = 0;
      for (let i = lag; i < env.length; i++) s += env[i] * env[i - lag];
      s /= (env.length - lag);
      const bpm = 60 * fps / lag;
      const w = Math.exp(-0.5 * Math.pow(Math.log2(bpm / 120) / 1.0, 2));
      const score = s * w;
      scores.push(score);
      if (score > bestScore) { bestScore = score; best = lag; }
    }
    /* 포물선 보간으로 소수 프레임 주기 */
    const k = best - minLag;
    let period = best;
    if (k > 0 && k < scores.length - 1) {
      const a = scores[k - 1], b = scores[k], c = scores[k + 1];
      const den = a - 2 * b + c;
      if (den < 0) period = best + 0.5 * (a - c) / den;
    }
    return period;
  }

  /* 동적 계획법 비트 추적 (Ellis 2007): 온셋이 크고 간격이 주기에 가까운 비트열 */
  function trackBeats(env, period, tightness) {
    const n = env.length;
    if (!n) return [];
    const tight = tightness || 100;
    const score = new Float32Array(n);
    const back = new Int32Array(n).fill(-1);
    const lo = Math.round(period / 2);
    const hi = Math.round(period * 2);
    for (let i = 0; i < n; i++) {
      let best = 0, arg = -1;
      for (let p = i - hi; p <= i - lo; p++) {
        if (p < 0) continue;
        const r = Math.log((i - p) / period);
        const s = score[p] - tight * r * r;
        if (arg < 0 || s > best) { best = s; arg = p; }
      }
      score[i] = env[i] + (arg >= 0 ? Math.max(0, best) : 0);
      back[i] = arg >= 0 && best > 0 ? arg : -1;
    }
    /* 끝 근처에서 가장 높은 점수에서 거꾸로 따라간다 */
    let end = n - 1;
    let top = -Infinity;
    for (let i = Math.max(0, n - Math.ceil(period)); i < n; i++) if (score[i] > top) { top = score[i]; end = i; }
    const beats = [];
    for (let i = end; i >= 0; i = back[i]) { beats.push(i); if (back[i] < 0) break; }
    return beats.reverse();
  }

  /* mono: Float32Array, sampleRate → { bpm, beats: [초…] } */
  function detectBeats(mono, sampleRate, opts) {
    const { env, fps } = onsetEnvelope(mono, sampleRate);
    if (env.length < 16) return { bpm: 0, beats: [] };
    const period = estimatePeriod(env, fps, opts);
    const frames = trackBeats(env, period, opts && opts.tightness);
    /* 온셋 프레임 → 초 (프레임 가운데) */
    const beats = frames.map(f => round((f * HOP + FRAME / 2) / sampleRate, 3)).slice(0, MAX_BEATS);
    return { bpm: round(60 * fps / period, 1), beats };
  }

  /* BGM 의 원본 비트 → 타임라인 시각 (trimStart·trackStart·반복 반영) */
  function beatsOnTimeline(srcBeats, bgm, total) {
    const start = Math.max(0, num(bgm.trackStart, 0));
    const a = num(bgm.trimStart, 0);
    const b = num(bgm.trimEnd, 0);
    const len = Math.max(0, b - a);
    if (!(len > 0)) return [];
    const inside = srcBeats.filter(t => t >= a - 1e-6 && t < b - 1e-6).map(t => t - a);
    const out = [];
    const end = Math.max(0, total);
    for (let k = 0; ; k++) {
      const off = start + k * len;
      if (off > end) break;
      for (const t of inside) { const x = off + t; if (x <= end + 1e-6) out.push(round(x, 3)); }
      if (!bgm.loop) break;
      if (out.length > MAX_BEATS) break;
    }
    return out.slice(0, MAX_BEATS);
  }

  /* 클립 경계를 비트에 맞추는 계획 — 클립을 고치지 않고 [{ id, end, tlStart, shift }] 만 낸다.
     every: N 비트마다만 컷 후보, maxShift: 한 경계를 옮길 수 있는 최대 초 */
  function snapPlan(project, beats, opts) {
    const o = Object.assign({ every: 1, maxShift: 0.6, minDur: 0.3 }, opts || {});
    const tl = S.timeline(project);
    const grid = beats.filter((_, i) => i % Math.max(1, o.every) === 0);
    const plan = [];
    let offset = 0; /* 앞 클립 끝이 옮겨진 만큼 뒤 클립이 따라간다 (빈 공간은 그대로) */
    for (const it of tl.items) {
      const clip = it.clip;
      const start = it.outStart + offset;
      const natural = start + it.dur;
      const speed = clip.speed || 1;
      const still = S.isStill(clip);
      const srcMax = num(clip.sourceDuration, 0);
      let best = null;
      for (const b of grid) {
        if (b > natural + o.maxShift) break;
        if (b < start + o.minDur || Math.abs(b - natural) > o.maxShift) continue;
        if (!still && srcMax > 0 && clip.start + (b - start) * speed > srcMax + 1e-6) continue;
        if (best == null || Math.abs(b - natural) < Math.abs(best - natural)) best = b;
      }
      const end = best != null ? best : natural;
      const newDur = end - start;
      plan.push({
        id: clip.id, tlStart: round(start, 3),
        end: round(still ? clip.start + newDur : clip.start + newDur * speed, 3),
        shift: round(end - natural, 3), snapped: best != null,
      });
      offset += end - natural;
    }
    return plan;
  }

  function applySnap(project, plan) {
    let changed = 0;
    for (const p of plan) {
      const clip = project.clips.find(c => c.id === p.id);
      if (!clip) continue;
      if (Math.abs(clip.end - p.end) > 1e-3 || Math.abs(num(clip.tlStart, 0) - p.tlStart) > 1e-3) changed += 1;
      clip.end = p.end;
      clip.tlStart = p.tlStart;
      if (Array.isArray(clip.keyframes) && clip.keyframes.length) clip.keyframes = S.normalizeKeyframes(clip.keyframes, S.clipDuration(clip));
    }
    return changed;
  }

  /* 브라우저: BGM 을 디코딩해 비트를 찾는다 */
  async function analyzeBgm(project) {
    const bgm = project.bgm || {};
    if (!bgm.mediaId) throw new Error('배경음(BGM)이 없습니다 — 먼저 A1 에 음악을 넣어 주세요.');
    const lib = SE.library && SE.library.get(bgm.mediaId);
    if (!lib || !lib.file) throw new Error('배경음 원본 파일이 없습니다 — 다시 추가해 주세요.');
    const Ctx = global.OfflineAudioContext;
    if (!Ctx) throw new Error('이 브라우저는 오디오 분석(OfflineAudioContext)을 지원하지 않습니다.');
    const rate = 22050;
    const buf = await new Ctx(1, 1, rate).decodeAudioData(await lib.file.arrayBuffer());
    const n = buf.length;
    const mono = new Float32Array(n);
    for (let c = 0; c < buf.numberOfChannels; c++) {
      const ch = buf.getChannelData(c);
      for (let i = 0; i < n; i++) mono[i] += ch[i] / buf.numberOfChannels;
    }
    const res = detectBeats(mono, buf.sampleRate);
    return { mediaId: bgm.mediaId, bpm: res.bpm, source: res.beats };
  }

  /* 저장 모양: { mediaId, bpm, source:[원본 초], show } — 타임라인 비트는 그때그때 계산 */
  function normalize(raw) {
    const r = raw && typeof raw === 'object' ? raw : null;
    if (!r || !r.mediaId || !Array.isArray(r.source)) return null;
    return {
      mediaId: String(r.mediaId),
      bpm: round(Math.max(0, Math.min(400, Number(r.bpm) || 0)), 1),
      source: r.source.map(Number).filter(Number.isFinite).slice(0, MAX_BEATS).map(t => round(t, 3)),
      show: r.show !== false,
    };
  }

  function timelineBeats(project) {
    const b = project && project.beats;
    if (!b || !project.bgm || b.mediaId !== project.bgm.mediaId) return [];
    return beatsOnTimeline(b.source, project.bgm, S.duration(project) + 30);
  }

  SE.beats = { FRAME, HOP, onsetEnvelope, estimatePeriod, trackBeats, detectBeats, beatsOnTimeline, snapPlan, applySnap, analyzeBgm, normalize, timelineBeats };
})(window);
