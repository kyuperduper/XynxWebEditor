/* ============================================================
   ai.js — 로컬 엔진의 AI 기능 호출 (자동 자막 · 누끼 마스크)
   · /auto-captions : faster-whisper/whisper 로 타임코드 자막
   · /remove-bg     : rembg 로 누끼 마스크(MP4) 또는 PNG
   엔진이 없거나 패키지가 없으면 → {ok:false, hint:...} 를 그대로 돌려준다.
   (서버가 '미설치' 를 200 + ok:false 로 답하므로 UI 가 안내를 보여 준다)
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});

  const LANGUAGES = [
    { id: 'auto', label: '자동' },
    { id: 'ko', label: '한국어' },
    { id: 'en', label: '영어' },
  ];

  function base() {
    return SE.exporters ? SE.exporters.engineBase() : 'http://127.0.0.1:4789';
  }

  /* 터널 엔진(--auth-token)이면 X-Xynx-Token 을 함께 보낸다 — 토큰이 없으면 빈 객체 */
  function engineHeaders(extra) {
    if (SE.exporters && typeof SE.exporters.engineHeaders === 'function') return SE.exporters.engineHeaders(extra);
    return Object.assign({}, extra || {});
  }

  async function features() {
    const res = await fetch(`${base()}/health`, { cache: 'no-store', mode: 'cors', headers: engineHeaders() });
    if (!res.ok) throw new Error(`엔진 응답 HTTP ${res.status}`);
    const info = await res.json();
    const f = info.features || {};
    return {
      url: base(), info,
      autoCaptions: f.autoCaptions || { installed: false, engine: 'unknown' },
      backgroundRemoval: f.backgroundRemoval || { installed: false, engine: 'unknown' },
      autoCut: f.autoCut || { installed: false, engine: 'unknown' },
    };
  }

  async function uploadIfNeeded(file, mediaId) {
    if (mediaId) return mediaId;
    if (!file) throw new Error('클립 원본 파일이 없습니다 — 미디어를 다시 추가해 주세요.');
    if (!SE.exporters || !SE.exporters.uploadFile) throw new Error('업로드 모듈을 찾지 못했습니다.');
    const ctx = { bytes: 0, cached: 0, cachedBytes: 0, parts: 0, totalBytes: file.size || 0 };
    return SE.exporters.uploadFile(base(), file, ctx);
  }

  async function postJson(path, payload, signal) {
    const res = await fetch(`${base()}${path}`, {
      method: 'POST',
      headers: engineHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload),
      signal,
    });
    let data = {};
    try { data = await res.json(); } catch (e) { data = { ok: false, error: `엔진 응답 ${res.status}` }; }
    data.statusCode = res.status;
    if (!res.ok && data.ok !== false) data = { ok: false, error: `엔진 응답 ${res.status}` };
    return data;
  }

  /* 자동 자막 — 파일 또는 엔진 mediaId */
  async function autoCaptions(opts) {
    opts = opts || {};
    const mediaId = await uploadIfNeeded(opts.file, opts.mediaId);
    return postJson('/auto-captions', {
      mediaId,
      language: opts.language || 'auto',
      model: opts.model || null,
    }, opts.signal);
  }

  /* 무음 구간 감지 (자동 컷) — 파일 또는 엔진 mediaId. FFmpeg silencedetect 만 쓴다. */
  async function autoCut(opts) {
    opts = opts || {};
    const mediaId = await uploadIfNeeded(opts.file, opts.mediaId);
    const payload = { mediaId };
    if (opts.noiseDb !== undefined) payload.noiseDb = Number(opts.noiseDb);
    if (opts.minSilenceSec !== undefined) payload.minSilenceSec = Number(opts.minSilenceSec);
    if (opts.padSec !== undefined) payload.padSec = Number(opts.padSec);
    return postJson('/auto-cut', payload, opts.signal);
  }

  /* 누끼 마스크 — 영상이면 MP4 경로, 이미지면 PNG 경로 */
  async function removeBackground(opts) {
    opts = opts || {};
    const mediaId = await uploadIfNeeded(opts.file, opts.mediaId);
    return postJson('/remove-bg', {
      mediaId,
      fps: opts.fps || 10,
      format: 'json',
    }, opts.signal);
  }

  /* 프로젝트의 누끼 클립/PIP 중 마스크가 없는 것만 엔진에서 만들어 채운다.
     ids: {원본 mediaId → 엔진 mediaId} */
  async function ensureMasks(project, ids, onStatus) {
    const warnings = [];
    const jobs = [];
    (project.clips || []).forEach((c, i) => {
      const bg = c.bgRemove;
      if (bg && bg.enabled && bg.mode !== 'original' && !bg.maskPath) jobs.push({ kind: 'clip', item: c, index: i });
    });
    (project.pips || []).forEach((p, i) => {
      const bg = p.bgRemove;
      if (bg && bg.enabled && bg.mode !== 'original' && !bg.maskPath) jobs.push({ kind: 'pip', item: p, index: i });
    });
    for (const job of jobs) {
      const mediaId = ids[job.item.mediaId];
      if (!mediaId) {
        warnings.push(`${job.kind === 'pip' ? 'PIP' : '클립'} ${job.index + 1}: 엔진에 올린 미디어가 없어 누끼를 건너뛰었습니다.`);
        continue;
      }
      try {
        if (onStatus) onStatus(`${job.kind === 'pip' ? 'PIP' : '클립'} ${job.index + 1} 누끼 마스크 생성 중…`);
        const res = await removeBackground({ mediaId, fps: 10 });
        if (res && res.ok && res.maskPath) {
          job.item.bgRemove.maskPath = res.maskPath;
        } else {
          warnings.push(`${job.kind === 'pip' ? 'PIP' : '클립'} ${job.index + 1}: ${(res && (res.error || res.hint)) || '누끼를 만들지 못했습니다.'}`);
        }
      } catch (e) {
        warnings.push(`${job.kind === 'pip' ? 'PIP' : '클립'} ${job.index + 1}: ${e.message || e}`);
      }
    }
    return warnings;
  }

  /* 세그먼트(원본 시간) → 결과 타임라인 자막 */
  function segmentsToSubtitles(project, clip, segments, opts) {
    const S = SE.state;
    const start = S.clipStart(project, clip.id);
    const cs = clip.start || 0;
    const ce = clip.end || 0;
    const speed = Math.max(0.01, clip.speed || 1);
    const total = S.duration(project);
    const out = [];
    for (const seg of segments || []) {
      const s = Math.max(Number(seg.start) || 0, cs);
      const e = Math.min(Number(seg.end) || 0, ce);
      if (e - s < 0.12) continue;
      const outStart = Math.round((start + (s - cs) / speed) * 100) / 100;
      const outEnd = Math.min(total, Math.round((start + (e - cs) / speed) * 100) / 100);
      if (outEnd - outStart < 0.1) continue;
      const text = String(seg.text || '').trim();
      if (!text) continue;
      /* v69 — 단어 시간(소스 초) → 자막 시작에서 잰 초. 클립 밖 단어는 버린다. */
      const words = [];
      for (const w of seg.words || []) {
        const ws = Number(w.start), we = Number(w.end);
        const word = String(w.word !== undefined ? w.word : (w.w || '')).trim();
        if (!word || !Number.isFinite(ws) || ws < cs - 0.05 || ws > ce) continue;
        const rel = start + (Math.max(ws, cs) - cs) / speed - outStart;
        const relEnd = start + (Math.min(Number.isFinite(we) ? we : ws + 0.2, ce) - cs) / speed - outStart;
        words.push({ w: word, s: Math.max(0, rel), e: Math.max(0, relEnd) });
      }
      const style = Object.assign({
        x: 0.5, y: 0.82, fontSize: 64, color: '#FFFFFF', bold: true,
        background: 'box', bgColor: '#000000', bgOpacity: 0.55, anim: 'pop',
      }, (opts && opts.style) || {});
      out.push(S.normalizeSubtitle(Object.assign({}, style, {
        start: outStart, end: outEnd, text, words,
      }), project));
    }
    return out;
  }

  SE.ai = { LANGUAGES, features, autoCaptions, autoCut, removeBackground, ensureMasks, segmentsToSubtitles };
})(window);
