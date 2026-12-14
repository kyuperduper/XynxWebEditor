/* ============================================================
   voiceover.js — 내레이션 녹음 (v69)

   · 플레이헤드에서 타임라인을 재생하면서 마이크 소리를 녹음하고,
     끝나면 그 자리(오디오 트랙)에 오디오 블록으로 바로 넣는다.
   · 넣은 블록은 '말소리'로 표시되어(speech) 배경음 자동 줄이기가
     내레이션 구간에서도 BGM 을 줄인다.
   · 녹음은 이 기기 안에서만 한다 (마이크 권한은 브라우저가 묻는다).
   · 계산 부분(트랙 고르기·블록 만들기·지연 보정)은 순수 함수라 Node 에서 시험한다.
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});
  const S = SE.state;
  const TRACK_NAME = '내레이션';
  const MIMES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
  const PREF_KEY = 'xynx.voiceover.v1';
  const DEFAULT_PREFS = { countIn: true, mutePreview: false, latencyMs: 0 };

  function lsGet(k) { try { return global.localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { global.localStorage.setItem(k, v); } catch (e) { /* ignore */ } }

  function prefs() {
    let p = {};
    try { p = JSON.parse(lsGet(PREF_KEY) || '{}') || {}; } catch (e) { p = {}; }
    return {
      countIn: p.countIn === undefined ? DEFAULT_PREFS.countIn : !!p.countIn,
      mutePreview: !!p.mutePreview,
      latencyMs: Math.max(0, Math.min(500, Math.round(Number(p.latencyMs) || 0))),
    };
  }
  function setPrefs(patch) { lsSet(PREF_KEY, JSON.stringify(Object.assign(prefs(), patch || {}))); return prefs(); }

  function overlaps(items, start, end) {
    return items.some(it => {
      const a = S.num(it.start, 0);
      const b = a + S.audioItemDuration(it);
      return a < end - 1e-3 && b > start + 1e-3;
    });
  }

  /* 녹음을 놓을 트랙: 이름이 '내레이션'인 빈 자리 → 다른 오디오 트랙의 빈 자리 → 없으면 새 트랙 */
  function pickTrack(project, start, duration) {
    const end = start + Math.max(0.05, duration);
    const tracks = (S.tracksOf(project, 'audio') || []).filter(t => !t.legacy && !t.locked);
    const named = tracks.filter(t => t.name === TRACK_NAME);
    for (const t of named.concat(tracks.filter(t => t.name !== TRACK_NAME))) {
      if (!overlaps(S.trackItems(project, t), start, end)) return { track: t, create: false };
    }
    return { track: null, create: true };
  }

  /* 녹음 파일 → 오디오 블록. latency(초)만큼 앞을 잘라 말과 화면을 맞춘다. */
  function buildItem(opts) {
    const o = opts || {};
    const total = Math.max(0.05, S.num(o.duration, 0));
    const lat = Math.max(0, Math.min(total - 0.05, S.num(o.latency, 0)));
    return S.normalizeAudioItem({
      mediaId: o.mediaId, name: o.name || TRACK_NAME, start: Math.max(0, S.num(o.start, 0)),
      duration: total - lat, trimStart: lat, trimEnd: total, sourceDuration: total,
      loop: false, volume: 1, muted: false, trackId: o.trackId || '',
      fadeIn: 0.03, fadeOut: 0.05, speech: true,
    });
  }

  function pad(n) { return String(n).padStart(2, '0'); }
  function fileName(date, mime) {
    const d = date || new Date();
    const ext = /mp4/.test(mime || '') ? 'm4a' : (/ogg/.test(mime || '') ? 'ogg' : 'webm');
    return `narration-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.${ext}`;
  }

  function pickMime() {
    const MR = global.MediaRecorder;
    if (!MR) return '';
    for (const m of MIMES) { try { if (MR.isTypeSupported(m)) return m; } catch (e) { /* ignore */ } }
    return '';
  }

  function support() {
    const md = global.navigator && global.navigator.mediaDevices;
    return { ok: !!(md && md.getUserMedia && global.MediaRecorder), secure: global.isSecureContext !== false };
  }

  /* 기기가 알려 주는 입력·출력 지연(초) — 사용자가 정한 값이 있으면 그것을 쓴다 */
  function estimateLatency(audioCtx, track, userMs) {
    if (userMs > 0) return userMs / 1000;
    let s = 0;
    try { const st = track && track.getSettings ? track.getSettings() : null; if (st && st.latency) s += Number(st.latency) || 0; } catch (e) { /* ignore */ }
    if (audioCtx) s += (Number(audioCtx.baseLatency) || 0) + (Number(audioCtx.outputLatency) || 0);
    return Math.max(0, Math.min(0.4, s));
  }

  /* ---------- 녹음기 ---------- */

  function createRecorder(deps) {
    const { app, player, onState, onLevel, onTick } = deps;
    const st = { phase: 'idle', startAt: 0, began: 0, stream: null, rec: null, chunks: [], audioCtx: null, raf: 0, mime: '', latency: 0, restoreMute: null, timer: 0 };

    function setPhase(p, extra) { st.phase = p; if (onState) onState(p, extra || {}); }

    function meter() {
      if (!st.analyser) return;
      const buf = new Float32Array(st.analyser.fftSize);
      st.analyser.getFloatTimeDomainData(buf);
      let peak = 0;
      for (const v of buf) peak = Math.max(peak, Math.abs(v));
      if (onLevel) onLevel(peak);
      if (st.phase === 'recording' && onTick) onTick((performance.now() - st.began) / 1000);
      st.raf = requestAnimationFrame(meter);
    }

    function cleanup() {
      cancelAnimationFrame(st.raf);
      clearTimeout(st.timer);
      if (st.stream) st.stream.getTracks().forEach(t => t.stop());
      st.stream = null;
      if (st.audioCtx) { try { st.audioCtx.close(); } catch (e) { /* ignore */ } }
      st.audioCtx = null; st.analyser = null;
      if (st.restoreMute) { st.restoreMute(); st.restoreMute = null; }
    }

    async function start(opts) {
      if (st.phase !== 'idle') return;
      const pr = prefs();
      const sup = support();
      if (!sup.ok) throw new Error(sup.secure ? '이 브라우저는 마이크 녹음을 지원하지 않습니다.' : '마이크는 https 주소에서만 쓸 수 있습니다.');
      st.mime = pickMime();
      if (!st.mime) throw new Error('이 브라우저는 소리 녹음 형식을 지원하지 않습니다.');
      setPhase('arming');
      st.stream = await global.navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      const AC = global.AudioContext || global.webkitAudioContext;
      if (AC) {
        st.audioCtx = new AC();
        const srcNode = st.audioCtx.createMediaStreamSource(st.stream);
        st.analyser = st.audioCtx.createAnalyser();
        st.analyser.fftSize = 1024;
        srcNode.connect(st.analyser);
        meter();
      }
      st.latency = estimateLatency(st.audioCtx, st.stream.getAudioTracks()[0], pr.latencyMs);
      st.startAt = Math.max(0, Number(opts && opts.startAt) || 0);
      if (pr.mutePreview && app.project && app.project.audio) {
        const was = !!app.project.audio.muted;
        app.project.audio.muted = true;
        st.restoreMute = () => { app.project.audio.muted = was; };
      }
      if (pr.countIn) {
        for (let n = 3; n >= 1; n--) {
          if (st.phase === 'idle') return;
          setPhase('countdown', { n });
          await new Promise(r => { st.timer = setTimeout(r, 1000); });
        }
        if (st.phase === 'idle') return;
      }
      st.chunks = [];
      st.rec = new global.MediaRecorder(st.stream, { mimeType: st.mime, audioBitsPerSecond: 128000 });
      st.rec.ondataavailable = (e) => { if (e.data && e.data.size) st.chunks.push(e.data); };
      player.pause();
      player.seek(st.startAt);
      st.rec.start(250);
      st.began = performance.now();
      player.play();
      setPhase('recording', { startAt: st.startAt });
    }

    /* 녹음을 멈추고 { file, duration, startAt, latency } 를 돌려준다 (취소면 null) */
    function stop(cancel) {
      if (st.phase === 'countdown' || st.phase === 'arming') { st.phase = 'idle'; cleanup(); setPhase('idle'); return Promise.resolve(null); }
      if (st.phase !== 'recording' || !st.rec) return Promise.resolve(null);
      setPhase('saving');
      const duration = (performance.now() - st.began) / 1000;
      return new Promise((resolve) => {
        st.rec.onstop = () => {
          player.pause();
          cleanup();
          const blob = new Blob(st.chunks, { type: st.mime.split(';')[0] });
          st.chunks = [];
          setPhase('idle');
          if (cancel || !blob.size) { resolve(null); return; }
          const name = fileName(new Date(), st.mime);
          let file;
          try { file = new File([blob], name, { type: blob.type, lastModified: Date.now() }); }
          catch (e) { file = blob; try { Object.defineProperty(file, 'name', { value: name }); } catch (e2) { /* ignore */ } }
          resolve({ file, duration, startAt: st.startAt, latency: st.latency });
        };
        try { st.rec.stop(); } catch (e) { st.rec.onstop(); }
      });
    }

    return { start, stop, phase: () => st.phase };
  }

  /* 녹음 결과를 보관함에 넣고 트랙에 놓는다. 넣은 블록을 돌려준다. */
  async function place(project, result, libraryAdd) {
    const item = await libraryAdd(result.file, { persist: true });
    if (!item || item.error) throw new Error((item && item.error) || '녹음 파일을 보관하지 못했습니다.');
    const dur = Math.max(0.1, Number(item.duration) || result.duration);
    const lat = Math.min(result.latency || 0, dur / 2);
    const where = pickTrack(project, result.startAt, dur - lat);
    let track = where.track;
    if (!track) {
      track = S.addTrack(project, 'audio');
      if (!track) throw new Error('오디오 트랙을 더 만들 수 없습니다 (트랙 수 한도).');
      track.name = TRACK_NAME;
    }
    const audio = buildItem({ mediaId: item.id, name: item.name || TRACK_NAME, start: result.startAt, duration: dur, latency: lat, trackId: track.id });
    track.items.push(audio);
    return { audio, track };
  }

  SE.voiceover = { TRACK_NAME, PREF_KEY, prefs, setPrefs, pickTrack, buildItem, fileName, pickMime, support, estimateLatency, createRecorder, place };
})(window);
