/* ============================================================
   export-webcodecs.js — 프레임 정확 빠른 내보내기 (v69)

   · 실시간 녹화(MediaRecorder)는 영상 길이만큼 기다려야 하고, 기기가 바쁘면
     프레임이 빠진다. 이 경로는 WebCodecs 로 프레임을 하나씩 그려 H.264 로 인코딩하고,
     소리는 원본을 디코딩해 오프라인으로 섞어 AAC 로 인코딩한 뒤 mp4mux.js 로 묶는다.
   · 기기가 빠르면 실제 길이보다 빨리 끝나고, 느려도 프레임이 빠지지 않는다.
   · 볼륨·페이드·전환·오디오 디졸브·배경음 자동 줄이기는 실시간 녹화와 같은 함수
     (export.js mixGainsAt)로 계산한다.
   · 오프라인 믹스로 아직 못 내는 것(역재생·속도 곡선·음성 변조·노이즈 감소·효과음)이
     있으면 check() 가 이유를 돌려주고, 화면은 실시간 녹화로 내보낸다.
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});
  const S = SE.state;
  const PREF_KEY = 'xynx.fastExport.v1';
  const SAMPLE_RATE = 48000;
  const BLOCK = 480;                 /* 10ms 마다 볼륨을 다시 계산한다 */
  const AAC_FRAME = 1024;
  const AVC_CODECS = ['avc1.640033', 'avc1.640028', 'avc1.4d0033', 'avc1.4d0028', 'avc1.42e033', 'avc1.42e028'];

  function lsGet(k) { try { return global.localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { global.localStorage.setItem(k, v); } catch (e) { /* ignore */ } }

  function enabled() { return lsGet(PREF_KEY) !== '0'; }
  function setEnabled(on) { lsSet(PREF_KEY, on ? '1' : '0'); }

  /* 이 브라우저가 WebCodecs 인코더를 갖췄는지 (코덱 설정까지는 run 에서 확인) */
  function support() {
    const g = global;
    const missing = [];
    if (typeof g.VideoEncoder !== 'function') missing.push('VideoEncoder');
    if (typeof g.VideoFrame !== 'function') missing.push('VideoFrame');
    if (typeof g.AudioEncoder !== 'function') missing.push('AudioEncoder');
    if (typeof g.AudioData !== 'function') missing.push('AudioData');
    if (typeof g.OfflineAudioContext !== 'function' && typeof g.AudioContext !== 'function') missing.push('AudioContext');
    return { ok: missing.length === 0, missing };
  }

  function videoItems(project) {
    const out = [];
    for (const track of (S.tracksOf ? S.tracksOf(project, 'video') : [])) {
      if (track.legacy === 'clips') continue;
      for (const it of S.trackItems(project, track)) out.push(it);
    }
    return out;
  }

  /* 오프라인 믹스로 아직 못 내는 것들 — 하나라도 있으면 실시간 녹화로 내보낸다 */
  function check(project) {
    const reasons = [];
    const all = (project.clips || []).concat(videoItems(project));
    if (all.some(c => c && c.reverse && c.kind === 'video')) reasons.push('역재생 클립');
    if (all.some(c => c && c.speedCurve)) reasons.push('속도 곡선');
    if (all.some(c => c && ((c.voice && c.voice !== 'none') || c.denoise))) reasons.push('음성 변조·노이즈 감소');
    if ((project.sfx || []).length) reasons.push('효과음');
    return { ok: reasons.length === 0, reasons };
  }

  /* ---------- 소리: 어느 원본의 몇 초를 낼지 ---------- */

  function bgmTarget(t, bgm) {
    const start = Math.max(0, S.num(bgm.trackStart, 0));
    const trimStart = S.num(bgm.trimStart, 0);
    const len = Math.max(0, S.num(bgm.trimEnd, 0) - trimStart);
    const elapsed = t - start;
    if (elapsed < -0.001 || len <= 0) return null;
    if (bgm.loop) return trimStart + (elapsed % len);
    if (elapsed >= len) return null;
    return trimStart + elapsed;
  }

  /* 소리를 내는 원본 목록. 각 항목은 { key, group, mediaId, srcAt(t) → 초|null, rate } */
  function audioSources(project, keyOf) {
    const list = [];
    const tl = S.timeline(project);
    for (const it of tl.items) {
      const clip = it.clip;
      if (!clip || clip.kind !== 'video' || !clip.mediaId) continue;
      const speed = clip.speed || 1;
      const pad = (it.tdIn || 0) + 1;
      const from = it.outStart - pad;
      const to = it.outEnd + 1 + 3;
      list.push({
        key: keyOf(clip), group: 'clips', mediaId: clip.mediaId, rate: speed,
        srcAt: (t) => (t < from || t > to ? null : clip.start + (t - it.outStart) * speed),
      });
    }
    for (const item of videoItems(project)) {
      if (!item || item.kind !== 'video' || !item.mediaId) continue;
      const speed = item.speed || 1;
      const start = S.num(item.tlStart, 0);
      const dur = S.clipDuration(item);
      list.push({
        key: keyOf(item), group: 'clips', mediaId: item.mediaId, rate: speed,
        srcAt: (t) => (t < start || t > start + dur ? null : item.start + (t - start) * speed),
      });
    }
    for (const track of (S.tracksOf ? S.tracksOf(project, 'audio') : [])) {
      if (track.legacy) continue;
      for (const item of S.trackItems(project, track)) {
        if (!item.mediaId) continue;
        const start = S.num(item.start, 0);
        const dur = S.audioItemDuration(item);
        const onePass = Math.max(0.05, S.num(item.trimEnd, 0) - S.num(item.trimStart, 0));
        list.push({
          key: item.id, group: 'audios', mediaId: item.mediaId, rate: 1,
          srcAt: (t) => {
            const local = t - start;
            if (local < -3.5 || local > dur + 3.5) return null;
            const l = item.loop && local > 0 ? (local % onePass) : local;
            return S.num(item.trimStart, 0) + l;
          },
        });
      }
    }
    const bgm = project.bgm || {};
    if (bgm.mediaId) {
      list.push({ key: 'bgm', group: 'bgm', mediaId: bgm.mediaId, rate: 1, srcAt: (t) => bgmTarget(t, bgm) });
    }
    return list;
  }

  /* 오프라인 믹스 — 브라우저 밖에서도 도는 순수 함수.
     buffers: Map(mediaId → { sampleRate, channels: Float32Array[] })
     gainsAt(t) → { clips: Map, audios: Map, bgm } (export.js mixGainsAt 과 같은 모양)
     블록(10ms)마다 볼륨을 구해 블록 안에서는 직선으로 잇는다(지퍼 소리 방지). */
  function mixOffline(opts) {
    const rate = opts.sampleRate || SAMPLE_RATE;
    const total = Math.max(0, Number(opts.total) || 0);
    const n = Math.ceil(total * rate);
    const block = opts.block || BLOCK;
    const L = new Float32Array(n);
    const R = new Float32Array(n);
    const srcs = (opts.sources || []).filter(s => opts.buffers.has(s.mediaId));
    const pick = (g, s) => {
      if (!g) return 0;
      if (s.group === 'bgm') return Number(g.bgm) || 0;
      const m = g[s.group];
      return (m && m.get(s.key)) || 0;
    };
    let gPrev = opts.gainsAt(0);
    for (let b0 = 0; b0 < n; b0 += block) {
      const b1 = Math.min(n, b0 + block);
      const t0 = b0 / rate;
      const t1 = b1 / rate;
      const gNext = opts.gainsAt(t1);
      for (const s of srcs) {
        const ga = pick(gPrev, s);
        const gb = pick(gNext, s);
        if (ga <= 1e-5 && gb <= 1e-5) continue;
        const p0 = s.srcAt(t0);
        if (p0 == null) continue;
        const buf = opts.buffers.get(s.mediaId);
        const chL = buf.channels[0];
        const chR = buf.channels[1] || chL;
        const len = chL.length;
        const step = (s.rate || 1) * buf.sampleRate / rate;
        let pos = p0 * buf.sampleRate;
        const span = b1 - b0;
        for (let i = 0; i < span; i++, pos += step) {
          if (pos < 0 || pos >= len - 1) continue;
          const i0 = pos | 0;
          const fr = pos - i0;
          const g = ga + (gb - ga) * (i / span);
          L[b0 + i] += (chL[i0] + (chL[i0 + 1] - chL[i0]) * fr) * g;
          R[b0 + i] += (chR[i0] + (chR[i0 + 1] - chR[i0]) * fr) * g;
        }
      }
      gPrev = gNext;
    }
    /* 넘침만 부드럽게 막는다 (실시간 경로의 리미터와 비슷한 귀 결과) */
    for (let i = 0; i < n; i++) {
      if (L[i] > 1) L[i] = 1; else if (L[i] < -1) L[i] = -1;
      if (R[i] > 1) R[i] = 1; else if (R[i] < -1) R[i] = -1;
    }
    return [L, R];
  }

  async function decodeMedia(mediaIds, warnings) {
    const out = new Map();
    const Ctx = global.OfflineAudioContext || global.AudioContext;
    for (const id of mediaIds) {
      const lib = SE.library && SE.library.get(id);
      const file = lib && lib.file;
      if (!file) { warnings.push('원본 파일이 없어 소리를 넣지 못한 미디어가 있습니다.'); continue; }
      try {
        const ab = await file.arrayBuffer();
        const ctx = global.OfflineAudioContext ? new global.OfflineAudioContext(2, 1, SAMPLE_RATE) : new Ctx({ sampleRate: SAMPLE_RATE });
        const buf = await ctx.decodeAudioData(ab);
        const channels = [];
        for (let c = 0; c < Math.min(2, buf.numberOfChannels); c++) channels.push(buf.getChannelData(c));
        out.set(id, { sampleRate: buf.sampleRate, channels });
        if (ctx.close) { try { ctx.close(); } catch (e) { /* ignore */ } }
      } catch (e) {
        /* 소리 트랙이 없는 영상은 여기로 온다 — 조용히 건너뛴다 */
      }
    }
    return out;
  }

  /* ---------- 영상: 프레임마다 정확히 맞춰 그린다 ---------- */

  function waitSeeked(el, ms) {
    if (!el || el.tagName !== 'VIDEO') return Promise.resolve();
    if (!el.seeking && el.readyState >= 2) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const fin = () => {
        if (done) return;
        done = true;
        el.removeEventListener('seeked', fin);
        el.removeEventListener('loadeddata', fin);
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(fin, ms || 3000);
      el.addEventListener('seeked', fin);
      el.addEventListener('loadeddata', fin);
    });
  }

  async function settle(player) {
    const els = player.liveElements ? Array.from(player.liveElements()) : [];
    await Promise.all(els.map(el => waitSeeked(el, 3000)));
  }

  async function pickVideoConfig(w, h, fps) {
    for (const codec of AVC_CODECS) {
      const cfg = {
        codec, width: w, height: h, bitrate: 9_000_000, framerate: fps,
        avc: { format: 'avc' }, latencyMode: 'quality',
      };
      try {
        const r = await global.VideoEncoder.isConfigSupported(cfg);
        if (r && r.supported) return r.config || cfg;
      } catch (e) { /* 다음 후보 */ }
    }
    return null;
  }

  async function pickAudioConfig() {
    const cfg = { codec: 'mp4a.40.2', sampleRate: SAMPLE_RATE, numberOfChannels: 2, bitrate: 192_000 };
    try {
      const r = await global.AudioEncoder.isConfigSupported(cfg);
      return r && r.supported ? cfg : null;
    } catch (e) { return null; }
  }

  function abortErr() { return new DOMException('canceled', 'AbortError'); }

  async function run({ project, player, onProgress, signal }) {
    const X = SE.exporters;
    const sup = support();
    if (!sup.ok) throw new Error('이 브라우저는 빠른 내보내기(WebCodecs)를 지원하지 않습니다: ' + sup.missing.join(', '));
    const ok = check(project);
    if (!ok.ok) throw new Error('빠른 내보내기로 낼 수 없는 항목: ' + ok.reasons.join(', '));
    const total = S.duration(project);
    if (total <= 0) throw new Error('내보낼 클립이 없습니다.');
    S.syncTracks(project);
    if (SE.ducking) { try { SE.ducking.ensure(project); } catch (e) { /* 파형 없음 */ } }

    const w = (project.output.width || 1080) & ~1;
    const h = (project.output.height || 1920) & ~1;
    const fps = Math.max(1, Math.min(60, Math.round(project.output.fps || 30)));
    const vcfg = await pickVideoConfig(w, h, fps);
    if (!vcfg) throw new Error('이 브라우저의 H.264 인코더가 ' + w + '×' + h + ' 를 지원하지 않습니다.');
    const keyOf = (clip) => (SE.clipKey ? SE.clipKey(clip) : (clip.id || clip.mediaId));
    const warnings = [];

    const prog = X.createExportProgress();
    const emit = (phase, extra) => {
      if (!onProgress) return;
      onProgress(prog.overall(), Object.assign({ phase, stage: prog.stage(), stagePct: prog.stagePct(), overall: prog.overall() }, extra || {}));
    };
    prog.update('render', 0);
    emit('record', { pct: 0 });

    /* 1) 소리 — 원본 디코딩 → 오프라인 믹스 */
    const acfg = await pickAudioConfig();
    const sources = audioSources(project, keyOf);
    let pcm = null;
    if (acfg && sources.length) {
      const ids = Array.from(new Set(sources.map(s => s.mediaId)));
      const buffers = await decodeMedia(ids, warnings);
      if (signal && signal.aborted) throw abortErr();
      if (buffers.size) {
        pcm = mixOffline({
          sources, buffers, total, sampleRate: SAMPLE_RATE,
          gainsAt: (t) => X.mixGainsAt(project, player, t, keyOf),
        });
      }
    } else if (!acfg && sources.length) {
      warnings.push('이 브라우저의 AAC 인코더를 쓸 수 없어 소리 없이 내보냈습니다.');
    }

    const mux = new SE.mp4mux.Mp4Muxer({
      video: { width: w, height: h },
      audio: pcm ? { sampleRate: SAMPLE_RATE, channels: 2, bitrate: 192000 } : null,
    });
    let encErr = null;
    let lastTs = -1;
    const venc = new global.VideoEncoder({
      output: (chunk, meta) => {
        if (chunk.timestamp < lastTs) encErr = encErr || new Error('인코더가 B 프레임을 만들었습니다 — 실시간 녹화로 내보내 주세요.');
        lastTs = chunk.timestamp;
        try { mux.addEncodedVideo(chunk, meta); } catch (e) { encErr = encErr || e; }
      },
      error: (e) => { encErr = encErr || e; },
    });
    venc.configure(vcfg);

    /* 2) 소리 인코딩 (영상보다 먼저 끝내 둔다 — 메모리를 빨리 놓아 준다) */
    if (pcm) {
      const aenc = new global.AudioEncoder({
        output: (chunk, meta) => { try { mux.addEncodedAudio(chunk, meta); } catch (e) { encErr = encErr || e; } },
        error: (e) => { encErr = encErr || e; },
      });
      aenc.configure(acfg);
      const n = pcm[0].length;
      for (let i = 0; i < n; i += AAC_FRAME * 8) {
        const len = Math.min(AAC_FRAME * 8, n - i);
        const data = new Float32Array(len * 2);
        data.set(pcm[0].subarray(i, i + len), 0);
        data.set(pcm[1].subarray(i, i + len), len);
        const ad = new global.AudioData({
          format: 'f32-planar', sampleRate: SAMPLE_RATE, numberOfFrames: len, numberOfChannels: 2,
          timestamp: Math.round(i * 1e6 / SAMPLE_RATE), data,
        });
        aenc.encode(ad);
        ad.close();
      }
      await aenc.flush();
      aenc.close();
      pcm = null;
    }
    if (encErr) throw encErr;

    /* 3) 영상 — 프레임마다 시크 → 그리기 → 인코딩 */
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { alpha: false });
    const getSource = (clip) => SE.media.sourceFor(clip, 'clip');
    const getPipSource = (pip) => SE.media.sourceFor(pip, 'pip');
    const frames = Math.max(1, Math.round(total * fps));
    const gop = fps * 2;
    const restore = [];
    if (player.setOcclusionCull) { try { player.setOcclusionCull(false); restore.push(() => player.setOcclusionCull(true)); } catch (e) { /* ignore */ } }
    player.pause();
    player.exactSeek = true;
    const t0 = (global.performance && global.performance.now) ? global.performance.now() : Date.now();
    try {
      for (let i = 0; i < frames; i++) {
        if (signal && signal.aborted) throw abortErr();
        if (encErr) throw encErr;
        const t = Math.min(total - 1e-4, i / fps);
        player.seek(t);
        await settle(player);
        SE.render.drawFrame(ctx, project, t, { getSource, getPipSource });
        const frame = new global.VideoFrame(canvas, { timestamp: Math.round(i * 1e6 / fps), duration: Math.round(1e6 / fps) });
        venc.encode(frame, { keyFrame: i % gop === 0 });
        frame.close();
        while (venc.encodeQueueSize > 4) await new Promise(r => setTimeout(r, 4));
        if (i % 3 === 0 || i === frames - 1) {
          prog.update('record', (i + 1) / frames);
          emit('record', { pct: (i + 1) / frames });
        }
      }
      await venc.flush();
    } finally {
      player.exactSeek = false;
      for (const fn of restore) { try { fn(); } catch (e) { /* ignore */ } }
      try { venc.close(); } catch (e) { /* 이미 닫힘 */ }
    }
    if (encErr) throw encErr;
    const parts = mux.finalize();
    const blob = new Blob(parts, { type: 'video/mp4' });
    const secs = (((global.performance && global.performance.now) ? global.performance.now() : Date.now()) - t0) / 1000;
    return {
      blob, mime: 'video/mp4', warnings,
      filename: `${X.baseName(project)}_${X.aspectTag(project)}.mp4`,
      stats: { frames, fps, seconds: secs, codec: vcfg.codec },
    };
  }

  SE.fastExport = { PREF_KEY, enabled, setEnabled, support, check, audioSources, mixOffline, bgmTarget, run };
})(window);
