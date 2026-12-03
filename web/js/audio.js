/* ============================================================
   audio.js — 오디오 유틸
   1) WAV 인코더 · 구간 추출 (WebAudio decodeAudioData)
   2) 파형 peaks 계산 (타임라인 오디오 트랙)
   3) BgmController — BGM 트랙(이동·트림·반복) 재생
   4) 내보내기용 WebAudio 믹싱 (클립 여러 개 + BGM)
   원본과 BGM 은 이 브라우저 안에서만 처리되고 어디로도 업로드되지 않는다.
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});

  function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }
  function num(v, def) {
    const n = typeof v === 'number' ? v : parseFloat(v);
    return Number.isFinite(n) ? n : def;
  }

  /* AudioBuffer 로 소리를 내면 원본 전체를 32bit float 로 풀어 들고 있게 된다
     (48kHz 스테레오 기준 1분 ≈ 23MB). 아주 긴 파일은 메모리를 지키려고 요소 경로로 둔다. */
  const MAX_BUFFER_SEC = 240;
  /* 동시에 들고 있을 클립 AudioBuffer 수 — iPhone 메모리를 지키기 위해 오래된 원본부터 버린다 */
  const MAX_BUFFER_CACHE = 4;

  /* 사용자 제스처 안에서 부른다 — iOS 는 제스처 밖의 resume() 을 무시한다.
     재생 시작·스크럽·재생/정지 버튼에서 한 번씩 깨워 두면 이후 자동 재생이 정상 동작한다. */
  function ensureRunning() {
    const ctx = (SE.sfx && typeof SE.sfx.sharedContext === 'function') ? SE.sfx.sharedContext() : null;
    if (!ctx) return Promise.resolve(null);
    if (ctx.state === 'running') return Promise.resolve(ctx);
    try {
      const p = ctx.resume();
      if (p && p.then) return p.then(() => ctx).catch(() => ctx);
    } catch (e) { /* ignore */ }
    return Promise.resolve(ctx);
  }

  function audioContext() {
    const C = global.AudioContext || global.webkitAudioContext;
    if (!C) throw new Error('이 브라우저는 WebAudio 를 지원하지 않습니다. FFmpeg 엔진을 사용하세요.');
    return new C();
  }

  /* ---------------------------------------------------------------- WAV */
  function encodeWav(channels, sampleRate) {
    const numCh = channels.length;
    const length = numCh ? channels[0].length : 0;
    const dataBytes = length * numCh * 2;
    const buffer = new ArrayBuffer(44 + dataBytes);
    const view = new DataView(buffer);
    const writeStr = (offset, text) => {
      for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
    };
    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + dataBytes, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, numCh, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * numCh * 2, true);
    view.setUint16(32, numCh * 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, 'data');
    view.setUint32(40, dataBytes, true);
    let offset = 44;
    for (let i = 0; i < length; i++) {
      for (let c = 0; c < numCh; c++) {
        const s = clamp(channels[c][i], -1, 1);
        view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
        offset += 2;
      }
    }
    return new Blob([buffer], { type: 'audio/wav' });
  }

  async function decodeFile(file) {
    if (!file) throw new Error('오디오를 추출할 파일이 없습니다.');
    const ctx = audioContext();
    let buf;
    try {
      const raw = await file.arrayBuffer();
      buf = await ctx.decodeAudioData(raw);
    } catch (e) {
      throw new Error('이 브라우저가 파일의 오디오를 해석하지 못했습니다. FFmpeg 엔진(M4A)으로 추출해 보세요.');
    } finally {
      try { ctx.close(); } catch (e) { /* ignore */ }
    }
    if (!buf || !buf.length) throw new Error('오디오 트랙이 비어 있습니다.');
    return buf;
  }

  async function extractRangeToWav(file, start, end) {
    const buf = await decodeFile(file);
    const sr = buf.sampleRate;
    const from = Math.max(0, Math.floor(num(start, 0) * sr));
    const to = Math.min(buf.length, Math.ceil(num(end, buf.duration) * sr));
    if (to - from < 1) throw new Error('추출할 구간이 없습니다.');
    const chCount = Math.min(2, buf.numberOfChannels);
    const channels = [];
    for (let c = 0; c < chCount; c++) channels.push(buf.getChannelData(c).subarray(from, to));
    return {
      blob: encodeWav(channels, sr),
      duration: (to - from) / sr,
      sampleRate: sr,
      channels: chCount,
      sourceDuration: buf.duration,
    };
  }

  /* 파형: 전체 길이를 buckets 개로 나눠 구간별 최대 진폭(0~1)을 구한다 */
  function computePeaks(buffer, buckets) {
    const n = Math.max(1, buckets | 0);
    const out = new Float32Array(n);
    const len = buffer.length;
    const ch = Math.min(2, buffer.numberOfChannels);
    const chans = [];
    for (let c = 0; c < ch; c++) chans.push(buffer.getChannelData(c));
    const step = Math.max(1, Math.floor(len / n));
    for (let b = 0; b < n; b++) {
      const from = b * step;
      const to = Math.min(len, from + step);
      let peak = 0;
      for (let c = 0; c < chans.length; c++) {
        const data = chans[c];
        for (let i = from; i < to; i += 2) {
          const v = data[i] < 0 ? -data[i] : data[i];
          if (v > peak) peak = v;
        }
      }
      out[b] = peak;
    }
    return out;
  }

  /* ---------------------------------------------------------------- BGM */
  /* BGM 은 프로젝트의 트랙 설정(trackStart/trimStart/trimEnd/loop/volume)을 따라간다.
     iOS Safari 는 <audio>.volume 이 읽기 전용(1.0)이라 볼륨·페이드를 요소로 만들 수 없다.
     그래서 볼륨이 1 미만이면 원본을 한 번 디코딩해 AudioBufferSourceNode → GainNode 로 소리를 내고
     <audio> 요소는 세워 둔다. 내보내기(setBufferPath(false))에서는 요소 경로로 돌아간다. */
  class BgmController {
    constructor() {
      this.el = global.document ? global.document.createElement('audio') : null;
      this.url = '';
      this.name = '';
      this.file = null;
      this.duration = 0;
      this.mediaId = '';
      this.project = null;
      this.volume = 0.35;
      this.buffer = null;             /* 원본 AudioBuffer (볼륨 1 미만일 때) */
      this.bufferPending = null;
      this.bufferFailed = false;      /* 디코딩 실패 — 요소 경로 유지 */
      this.bufferGen = 0;             /* 곡이 바뀐 세대 — 늦게 끝난 디코딩을 버린다 */
      this.voice = null;              /* 지금 울리는 { src, gain, startedAt, offset, loop… } */
      this.bufferPathEnabled = true;  /* 내보내기(요소 탭) 중에는 끈다 */
      if (this.el) {
        this.el.preload = 'auto';
        this.el.loop = false;                 /* 트림 구간 반복은 직접 계산한다 */
        this.el.style.cssText = 'position:fixed;left:-4px;top:-4px;width:1px;height:1px;opacity:0;pointer-events:none;z-index:-1';
        global.document.body.appendChild(this.el);
        this.el.addEventListener('loadedmetadata', () => {
          this.duration = Number.isFinite(this.el.duration) ? this.el.duration : this.duration;
        });
      }
    }

    get active() { return !!(this.el && this.el.src); }

    apply(project) {
      this.project = project || null;
      const b = (project && project.bgm) || {};
      this.volume = b.muted ? 0 : clamp(num(b.volume, 0.35), 0, 1);
      this.name = String(b.name || this.name || '');
      /* 버퍼 경로일 때는 GainNode 가 출력을 쥐므로 요소 음량은 쓰이지 않는다 */
      if (this.el && !this.voice) this.el.volume = this.volume;
    }

    load(file, mediaId) {
      if (!this.el || !file) return;
      if (this.url) { try { URL.revokeObjectURL(this.url); } catch (e) { /* ignore */ } }
      this.file = file;
      this.name = file.name || 'bgm';
      this.mediaId = mediaId || '';
      this.url = URL.createObjectURL(file);
      this.el.src = this.url;
      this.el.load();
      this.duration = 0;
      this._resetBuffer();
    }

    loadUrl(url, name, mediaId) {
      if (!this.el || !url) return;
      this.file = null;
      this.name = name || '';
      this.mediaId = mediaId || '';
      this.url = url;              /* 라이브러리 URL 을 그대로 쓴다 (revoke 는 라이브러리 담당) */
      this.el.src = url;
      this.el.load();
      this.duration = 0;
      this._resetBuffer();
    }

    clear() {
      this._resetBuffer();
      if (!this.el) return;
      try { this.el.pause(); } catch (e) { /* ignore */ }
      this.el.removeAttribute('src');
      try { this.el.load(); } catch (e) { /* ignore */ }
      if (this.url && this.file) { try { URL.revokeObjectURL(this.url); } catch (e) { /* ignore */ } }
      this.url = '';
      this.file = null;
      this.name = '';
      this.mediaId = '';
      this.duration = 0;
    }

    /* ---------- 버퍼(WebAudio) 경로 ---------- */
    setBufferPath(on) {
      this.bufferPathEnabled = on !== false;
      if (!this.bufferPathEnabled) {
        this._stopVoice();
        /* 내보내기는 요소를 탭해 섞는다 — 음소거로 남으면 무음이 된다 */
        if (this.el) {
          try { this.el.muted = false; this.el.volume = this.volume; } catch (e) { /* ignore */ }
        }
      }
      return this.bufferPathEnabled;
    }

    _resetBuffer() {
      this._stopVoice();
      this.buffer = null;
      this.bufferPending = null;
      this.bufferFailed = false;
      this.bufferGen += 1;
    }

    _bufferCtx() {
      if (!this.bufferPathEnabled) return null;
      if (!SE.sfx || typeof SE.sfx.sharedContext !== 'function') return null;
      let ctx = null;
      try { ctx = SE.sfx.sharedContext(); } catch (e) { ctx = null; }
      if (!ctx || ctx.state !== 'running') return null;
      return ctx;
    }

    _decodeBuffer() {
      if (this.buffer || this.bufferFailed || this.bufferPending) return this.bufferPending;
      const url = this.url;
      if (!url && !this.file) return null;
      const gen = this.bufferGen;
      /* 저장된 파일이 없으면(라이브러리 URL 만) 그 URL 을 읽어 디코딩한다 */
      const file = this.file || {
        name: this.name || 'bgm',
        arrayBuffer: () => global.fetch(url).then((r) => r.arrayBuffer()),
      };
      const job = decodeFile(file).then((buf) => {
        if (gen !== this.bufferGen) return null;      /* 그 사이 다른 곡으로 바뀌었다 */
        if (buf && buf.length && buf.duration <= MAX_BUFFER_SEC) { this.buffer = buf; return buf; }
        this.bufferFailed = true;
        return null;
      }).catch(() => {
        if (gen === this.bufferGen) this.bufferFailed = true;
        return null;
      }).then((buf) => {
        if (gen === this.bufferGen) this.bufferPending = null;
        return buf;
      });
      this.bufferPending = job;
      return job;
    }

    _stopVoice() {
      const v = this.voice;
      if (!v) return;
      this.voice = null;
      try { v.src.stop(); } catch (e) { /* 이미 끝났다 */ }
      try { v.src.disconnect(); } catch (e) { /* ignore */ }
      try { v.gain.disconnect(); } catch (e) { /* ignore */ }
    }

    /* 버퍼 재생 — target.time(파일 안 위치)·볼륨·반복을 GainNode 와 loopStart/End 로 맞춘다 */
    _syncBuffer(ctx, target, playing, gain, bgm) {
      const buf = this.buffer;
      if (!buf) return false;
      const trimStart = Math.max(0, num(bgm.trimStart, 0));
      const trimEnd = Math.max(trimStart + 0.05, num(bgm.trimEnd, buf.duration || trimStart + 0.05));
      const len = Math.max(0.05, trimEnd - trimStart);
      const loop = !!bgm.loop;
      const now = Number(ctx.currentTime) || 0;
      const mod = (v, m) => ((v % m) + m) % m;
      const want = loop ? trimStart + mod(target.time - trimStart, len) : target.time;
      let v = this.voice;
      if (v && (v.loop !== loop
        || Math.abs((v.loopStart || 0) - trimStart) > 0.01
        || Math.abs((v.loopEnd || 0) - trimEnd) > 0.01)) {
        this._stopVoice();
        v = null;
      }
      if (v) {
        let played = v.offset + (now - v.startedAt);
        if (v.loop) played = trimStart + mod(played - trimStart, len);
        if (!playing || Math.abs(played - want) > 0.25) {
          this._stopVoice();
          v = null;
        }
      }
      if (!v && playing) {
        try {
          const src = ctx.createBufferSource();
          src.buffer = buf;
          if (loop) {
            src.loop = true;
            src.loopStart = trimStart;
            src.loopEnd = Math.min(trimEnd, Number(buf.duration) || trimEnd);
          }
          const node = ctx.createGain();
          node.gain.value = clamp(gain, 0, 1);
          src.connect(node);
          node.connect(ctx.destination);
          const at = clamp(want, 0, Math.max(0, (Number(buf.duration) || 0) - 0.01));
          const when = now + 0.01;
          src.start(when, at);
          v = { src, gain: node, startedAt: when, offset: at, loop, loopStart: trimStart, loopEnd: trimEnd };
          this.voice = v;
        } catch (e) { v = null; }
      }
      if (v) {
        try {
          const g = v.gain.gain;
          if (g.setTargetAtTime) g.setTargetAtTime(clamp(gain, 0, 1), now, 0.008);
          else g.value = clamp(gain, 0, 1);
        } catch (e) { /* ignore */ }
      }
      return true;
    }

    /* 타임라인 시각 t 에 맞춰 BGM 위치를 계산한다 */
    _target(t, bgm) {
      const start = Math.max(0, num(bgm.trackStart, 0));
      const trimStart = num(bgm.trimStart, 0);
      const len = Math.max(0, num(bgm.trimEnd, 0) - trimStart);
      const elapsed = (t || 0) - start;
      if (elapsed < -0.001) return { paused: true };
      if (len <= 0) return { paused: true };
      if (bgm.loop) return { time: trimStart + (elapsed % len), paused: false };
      if (elapsed >= len) return { paused: true, ended: true };
      return { time: trimStart + elapsed, paused: false };
    }

    syncTo(t, playing) {
      if (!this.active || !this.el) return;
      const bgm = (this.project && this.project.bgm) || {};
      const gain = clamp(num(bgm.volume, 0.35), 0, 1);
      if (bgm.muted || gain <= 0) { this.pause(); return; }
      const target = this._target(t, bgm);
      if (target.paused) { this.pause(); return; }

      /* 볼륨이 1 미만이면 iOS 에서 요소로는 만들 수 없다 → 원본 AudioBuffer 재생 */
      const ctx = (gain < 0.999 && !this.bufferFailed) ? this._bufferCtx() : null;
      if (ctx) {
        if (!this.buffer) this._decodeBuffer();
        if (this.buffer && this._syncBuffer(ctx, target, !!playing, gain, bgm)) {
          /* 요소는 화면·내보내기용으로만 두고 소리는 버퍼가 낸다 */
          try { this.el.muted = true; this.el.volume = 0; } catch (e) { /* ignore */ }
          if (!this.el.paused) { try { this.el.pause(); } catch (e) { /* ignore */ } }
          return;
        }
        /* 디코딩 중 — 볼륨 1 로 터지지 않게 요소를 세워 두고 기다린다 */
        try { this.el.muted = true; this.el.volume = 0; } catch (e) { /* ignore */ }
        if (!this.el.paused) { try { this.el.pause(); } catch (e) { /* ignore */ } }
        return;
      }

      /* 요소 경로 (내보내기·디코딩 실패·볼륨 1) */
      this._stopVoice();
      try { this.el.muted = false; this.el.volume = clamp(gain, 0, 1); } catch (e) { /* ignore */ }
      const dur = this.el.duration > 0 ? this.el.duration : this.duration;
      const at = dur > 0 ? Math.min(target.time, Math.max(0, dur - 0.05)) : target.time;
      if (Math.abs((this.el.currentTime || 0) - at) > 0.25) {
        try { this.el.currentTime = at; } catch (e) { /* 메타데이터 전 */ }
      }
      if (playing) {
        if (this.el.paused) {
          const pr = this.el.play();
          if (pr && pr.catch) pr.catch(() => { /* 자동재생 정책 */ });
        }
      } else if (!this.el.paused) {
        this.el.pause();
      }
    }

    playFrom(t) { this.syncTo(t, true); }
    pause() { this._stopVoice(); if (this.el && !this.el.paused) this.el.pause(); }
    /* 지금 버퍼로 울리고 있는가 — 진단·테스트용 */
    bufferState() { return { enabled: this.bufferPathEnabled, hasBuffer: !!this.buffer, failed: this.bufferFailed, voices: this.voice ? 1 : 0 }; }
  }

  /* ---------------------------------------------------------------- 자유 오디오 트랙 */
  /* A2, A3… 트랙의 오디오 아이템을 재생한다. BGM(A1)은 BgmController 가 맡는다.
     같은 mediaId 는 오디오 요소 하나를 함께 쓴다 — 아이템마다 시작·트림·볼륨·반복을 계산한다.
     비디오 파일에서 분리한 오디오(오디오 분리 / J·L 컷)는 그 원본이 video 이므로 <video> 요소로 연다
     (<audio> 로 mp4 를 열지 못하는 브라우저가 있다). 그림은 싱싱 않고 소리만 쓴다.

     페이드가 걸린 분리 오디오는 다른 길을 쓴다 — iOS Safari 는 <video>.volume 이 읽기 전용이라
     요소 볼륨으로 페이드를 만들 수 없고, <video> 에 createMediaElementSource 를 걸면 버벅이거나
     무음이 된다. WAV 로 인코딩해 <audio src="blob:"> 로 트는 것도 iOS 에서 불안정하다.
     그래서 원본 파일의 오디오를 decodeFile 로 한 번만 디코딩해 AudioBuffer 로 들고 있다가
     AudioBufferSourceNode → GainNode → destination 으로 직접 재생하며 페이드·볼륨을 건다. */
  class TrackMixer {
    constructor() {
      this.els = new Map();   /* mediaId → HTMLAudioElement | HTMLVideoElement */
      this.project = null;
      this._playing = false;
      this.audioBuffers = new Map();   /* mediaId → AudioBuffer (영상에서 분리한 오디오) */
      this.bufferPending = new Map();  /* mediaId → 진행 중인 디코딩 Promise (중복 방지) */
      this.bufferFailed = new Set();   /* 디코딩 실패한 mediaId — <video> 폴백 유지 */
      this.bufSources = new Map();     /* item.id → { src, gain, mediaId, startedAt, offset, loop, loopStart, loopEnd } */
      this.bufferGen = 0;              /* 캐시를 비운 세대 — 늦게 끝난 디코딩이 되살리지 않게 */
      this.bufferPathEnabled = true;   /* 내보내기(요소 탭 믹싱) 중에는 끈다 */
    }

    _el(mediaId, preferVideo) {
      let el = this.els.get(mediaId);
      if (el) return el;
      if (!global.document) return null;
      const item = SE.library && SE.library.get ? SE.library.get(mediaId) : null;
      const asVideo = !!(preferVideo || (item && item.kind === 'video'));
      el = global.document.createElement(asVideo ? 'video' : 'audio');
      el.preload = 'auto';
      el.loop = false;
      if (asVideo) el.playsInline = true;
      el.style.cssText = 'position:fixed;left:-4px;top:-4px;width:1px;height:1px;opacity:0.001;pointer-events:none;z-index:-1';
      global.document.body.appendChild(el);
      this.els.set(mediaId, el);
      return el;
    }

    /* 이 아이템이 '원본 오디오를 디코딩해 WebAudio 로 직접 재생'해야 하는가 —
       영상에서 분리한 소리(sourceKind='video')이면서 페이드 인/아웃이 걸린 경우만. */
    _needsBuffer(item) {
      return !!(item && item.mediaId && item.sourceKind === 'video'
        && (num(item.fadeIn, 0) > 0 || num(item.fadeOut, 0) > 0));
    }

    /* 공유 AudioContext — running 일 때만 버퍼 재생을 맡는다 (아니면 <video> 로 폴백) */
    _bufferCtx() {
      if (!this.bufferPathEnabled) return null;
      if (!SE.sfx || typeof SE.sfx.sharedContext !== 'function') return null;
      let ctx = null;
      try { ctx = SE.sfx.sharedContext(); } catch (e) { ctx = null; }
      if (!ctx || ctx.state !== 'running') return null;
      return ctx;
    }

    bufferFor(mediaId) { return this.audioBuffers.get(String(mediaId || '')) || null; }

    /* 원본 파일의 오디오를 한 번만 디코딩해 둔다 (진행 중이면 같은 Promise, 실패는 기록해 재시도 금지) */
    _decodeBuffer(item) {
      const id = String((item && item.mediaId) || '');
      if (!id || this.audioBuffers.has(id) || this.bufferFailed.has(id)) return null;
      if (this.bufferPending.has(id)) return this.bufferPending.get(id);
      const lib = SE.library && SE.library.get ? SE.library.get(id) : null;
      const file = lib && lib.file;
      if (!file) return null;
      const gen = this.bufferGen;
      const job = decodeFile(file).then((buf) => {
        if (gen !== this.bufferGen) return null;      /* 캐시를 비운 뒤 늦게 끝난 결과는 버린다 */
        if (buf && buf.length) { this.audioBuffers.set(id, buf); return buf; }
        this.bufferFailed.add(id);
        return null;
      }).catch(() => {
        if (gen === this.bufferGen) this.bufferFailed.add(id);
        return null;
      }).then((buf) => {
        this.bufferPending.delete(id);
        return buf;
      });
      this.bufferPending.set(id, job);
      return job;
    }

    /* 곧 재생될 페이드 아이템을 미리 디코딩해 둔다 — 재생이 그 아이템에 닿을 때 바로 소리가 나게 */
    _warm(project, t) {
      if (!this.bufferPathEnabled) return;
      if (!project || !SE.state || !SE.state.tracksOf) return;
      for (const track of SE.state.tracksOf(project, 'audio')) {
        if (!track || track.legacy) continue;
        for (const item of SE.state.trackItems(project, track)) {
          if (!this._needsBuffer(item)) continue;
          const start = num(item.start, 0);
          const dur = SE.state.audioItemDuration ? SE.state.audioItemDuration(item) : num(item.duration, 0);
          if (start > t + 4 || start + dur < t - 0.5) continue;
          this._decodeBuffer(item);
        }
      }
    }

    _stopBuffer(itemId) {
      const key = String(itemId || '');
      const cur = this.bufSources.get(key);
      if (!cur) return;
      this.bufSources.delete(key);
      try { cur.src.stop(); } catch (e) { /* 이미 끝났다 */ }
      try { cur.src.disconnect(); } catch (e) { /* ignore */ }
      try { cur.gain.disconnect(); } catch (e) { /* ignore */ }
    }

    stopAllBuffers() {
      Array.from(this.bufSources.keys()).forEach((id) => this._stopBuffer(id));
    }

    /* 버퍼 재생이 맡은 아이템의 <video>/<audio> 요소는 조용히 세워 둔다 (소리가 두 번 나지 않게) */
    _silenceElement(mediaId) {
      const el = this.els.get(String(mediaId || ''));
      if (!el) return;
      try { setElementGain(el, 0); } catch (e) { /* ignore */ }
      el.muted = true;
      if (!el.paused) { try { el.pause(); } catch (e) { /* ignore */ } }
    }

    /* 오디오 원본 버퍼 재생 — 재생·시크·페이드/볼륨을 GainNode 로 실시간 제어한다.
       이번 프레임의 소리를 버퍼가 맡았으면 true (호출한 쪽은 <video> 를 쓰지 않는다). */
    _syncBuffer(entry, ctx, master) {
      const item = entry.item;
      const buf = this.audioBuffers.get(String(item.mediaId || ''));
      if (!buf) { this._stopBuffer(item.id); return false; }
      const S = SE.state || {};
      const trimStart = num(item.trimStart, 0);
      const itemDur = Math.max(0.05, S.audioItemDuration ? S.audioItemDuration(item) : num(item.duration, 0));
      const trimEnd = Math.max(trimStart + 0.05, num(item.trimEnd, trimStart + itemDur));
      const want = S.audioItemSourceAt ? S.audioItemSourceAt(item, entry.local) : trimStart + num(entry.local, 0);
      const rate = clamp(num(item.speed, 1), 0.25, 4);   /* 클립 속도(playbackRate) 반영 */
      const audible = S.trackAudible ? S.trackAudible(this.project, entry.track) : true;
      const gain = clamp(master * clamp(num(item.volume, 0.8), 0, 1) * this.fade(item, entry.local)
        * (item.muted ? 0 : 1) * (audible ? 1 : 0), 0, 1);
      const loop = !!(item.loop && itemDur > (trimEnd - trimStart) + 0.05);
      const now = Number(ctx.currentTime) || 0;
      let cur = this.bufSources.get(item.id);
      if (cur && (cur.mediaId !== item.mediaId || Math.abs((cur.rate || 1) - rate) > 0.001)) { this._stopBuffer(item.id); cur = null; }
      if (cur) {
        /* 지금 흘러야 할 위치와 실제 재생 위치의 차이 — 크게 벌어졌으면 다시 건다 */
        const mod = (v, m) => ((v % m) + m) % m;
        let played = cur.offset + (now - cur.startedAt) * (cur.rate || 1);
        let target = want;
        if (cur.loop) {
          const len = Math.max(0.05, cur.loopEnd - cur.loopStart);
          played = cur.loopStart + mod(played - cur.loopStart, len);
          target = cur.loopStart + mod(target - cur.loopStart, len);
        }
        const drift = played - target;
        if (!this._playing || Math.abs(drift) > (this._playing ? 0.28 : 0.06)) {
          this._stopBuffer(item.id);
          cur = null;
        }
      }
      if (!cur && this._playing && gain > 0.0001) {
        try {
          const src = ctx.createBufferSource();
          src.buffer = buf;
          if (src.playbackRate) src.playbackRate.value = rate;
          if (loop) { src.loop = true; src.loopStart = trimStart; src.loopEnd = trimEnd; }
          const node = ctx.createGain();
          node.gain.value = gain;
          src.connect(node);
          node.connect(ctx.destination);
          const at = clamp(want, 0, Math.max(0, (Number(buf.duration) || 0) - 0.01));
          const when = now + 0.01;
          src.start(when, at);
          /* offset 은 '있어야 할 위치(want)' 로 둔다 — 원본이 짧아 잘린 경우에도 매 프레임 다시 걸지 않게 */
          cur = { src, gain: node, mediaId: item.mediaId, startedAt: when, offset: want, rate, loop, loopStart: trimStart, loopEnd: trimEnd };
          this.bufSources.set(item.id, cur);
        } catch (e) { cur = null; }
      }
      if (cur) {
        try {
          const g = cur.gain.gain;
          if (g.setTargetAtTime) g.setTargetAtTime(gain, now, 0.008);
          else g.value = gain;
        } catch (e) { /* ignore */ }
      }
      return true;
    }

    /* 내보내기(MediaRecorder 요소 탭) 중에는 버퍼 재생을 끈다 — 요소의 소리를 그대로 섞는다 */
    setBufferPath(on) {
      this.bufferPathEnabled = on !== false;
      if (!this.bufferPathEnabled) this.stopAllBuffers();
      return this.bufferPathEnabled;
    }

    /* 디코딩해 둔 오디오 버퍼 캐시 비우기 (mediaId 없이 부르면 전부) */
    clearAudioBufferCache(mediaId) {
      const drop = (id) => {
        for (const [itemId, cur] of Array.from(this.bufSources.entries())) {
          if (cur && cur.mediaId === id) this._stopBuffer(itemId);
        }
        this.audioBuffers.delete(id);
        this.bufferFailed.delete(id);
        this.bufferPending.delete(id);
        return 1;
      };
      this.bufferGen += 1;   /* 진행 중이던 디코딩 결과는 버린다 */
      if (mediaId) return drop(String(mediaId));
      const ids = new Set(this.audioBuffers.keys());
      for (const id of Array.from(this.bufferFailed)) ids.add(id);
      for (const id of Array.from(this.bufferPending.keys())) ids.add(id);
      let n = 0;
      for (const id of ids) n += drop(id);
      return n;
    }

    /* 원본이 사라졌을 때(캐시 비우기·다시 연결) 그 원본의 요소·버퍼를 함께 걷어낸다 */
    dropMedia(mediaId) {
      const id = String(mediaId || '');
      if (!id) return false;
      this.clearAudioBufferCache(id);
      const el = this.els.get(id);
      if (el) {
        this.els.delete(id);
        try { setElementGain(el, 0); } catch (e) { /* ignore */ }
        try { el.pause(); } catch (e) { /* ignore */ }
        try { el.removeAttribute('src'); el.load(); } catch (e) { /* ignore */ }
        try { el.remove(); } catch (e) { /* ignore */ }
      }
      return true;
    }

    /* 내보내기 전에 모든 오디오 아이템의 요소를 미리 만들어 둔다 — 0초에 걸리지 않은 아이템도
       MediaRecorder 믹스에 들어가게(예전에는 재생 중 만들어진 요소만 섞둔). */
    prepare(project) {
      const p = project || this.project;
      if (!p || !SE.state || !SE.state.tracksOf) return 0;
      let n = 0;
      for (const track of SE.state.tracksOf(p, 'audio')) {
        if (track.legacy) continue;
        for (const item of SE.state.trackItems(p, track)) {
          if (item && item.mediaId && this._el(item.mediaId, item.sourceKind === 'video')) n += 1;
        }
      }
      return n;
    }

    urlFor(mediaId) {
      const item = SE.library && SE.library.get ? SE.library.get(mediaId) : null;
      return (item && item.url) || '';
    }

    fade(item, local) {
      const dur = Math.max(0.05, (SE.state && SE.state.audioItemDuration) ? SE.state.audioItemDuration(item) : num(item.duration, 0));
      let g = 1;
      if (num(item.fadeIn, 0) > 0) g = Math.min(g, clamp(local / num(item.fadeIn, 0), 0, 1));
      if (num(item.fadeOut, 0) > 0) g = Math.min(g, clamp((dur - local) / num(item.fadeOut, 0), 0, 1));
      return clamp(g, 0, 1);
    }

    sync(project, t, playing) {
      this.project = project || null;
      this._playing = !!playing;
      const active = (SE.state && SE.state.activeAudioItems) ? SE.state.activeAudioItems(project, t) : [];
      const master = project && project.audio && project.audio.muted ? 0 : clamp(num(project && project.audio && project.audio.volume, 1), 0, 1);
      const used = new Set();
      const buffered = new Set();
      /* AudioContext 가 running 이 아니면 버퍼 재생을 맡지 않는다 — 요소로 폴백 */
      const bctx = this._bufferCtx();
      if (!bctx) this.stopAllBuffers();
      this._warm(project, t);
      /* 같은 원본(mediaId)을 쓰는 블록 중 하나라도 요소로 울려야 한다면(페이드 없음·디코딩 실패·
         AudioContext 정지) 버퍼 경로를 쓸 수 없다 — 공용 요소를 세우면 그 블록의 소리까지 죽는다.
         그런 원본은 모든 블록을 요소로 통일한다(소리는 살고, 페이드는 요소 볼륨으로 근사). */
      const elementIds = new Set();
      for (const entry of active) {
        const id = String((entry.item && entry.item.mediaId) || '');
        if (!id) continue;
        if (!bctx || !this._needsBuffer(entry.item) || this.bufferFailed.has(id)) elementIds.add(id);
      }
      for (const entry of active) {
        const item = entry.item;
        const mediaKey = String(item.mediaId || '');
        /* 페이드가 걸린 분리 오디오 — 원본 AudioBuffer 를 WebAudio 로 직접 재생 (iOS 볼륨 제약 회피) */
        if (bctx && this._needsBuffer(item) && !elementIds.has(mediaKey)) {
          if (this.audioBuffers.has(mediaKey)) {
            if (this._syncBuffer(entry, bctx, master)) {
              buffered.add(item.id);
              this._silenceElement(item.mediaId);
              continue;
            }
          } else if (this._decodeBuffer(item)) {
            /* 디코딩 중 — 페이드가 걸린 소리가 볼륨 1 로 터지지 않게 요소는 세워 두고 기다린다 */
            this._silenceElement(item.mediaId);
            continue;
          }
        }
        const url = this.urlFor(item.mediaId);
        if (!url) continue;   /* 원본이 없다(캐시를 비움) — 빈 요소를 만들지 않는다 */
        const el = this._el(item.mediaId, item.sourceKind === 'video');
        if (!el) continue;
        used.add(item.mediaId);
        if (el.dataset.src !== url) {
          el.dataset.src = url;
          el.src = url;
          try { el.load(); } catch (e) { /* ignore */ }
        }
        const audible = SE.state.trackAudible ? SE.state.trackAudible(project, entry.track) : true;
        const gain = master * clamp(num(item.volume, 0.8), 0, 1) * this.fade(item, entry.local) * (item.muted ? 0 : 1) * (audible ? 1 : 0);
        const at = SE.state.audioItemSourceAt(item, entry.local);
        const dur = Number.isFinite(el.duration) ? el.duration : 0;
        const target = dur > 0 ? Math.min(at, Math.max(0, dur - 0.03)) : at;
        const drift = Math.abs((el.currentTime || 0) - target);
        if (drift > (playing ? 0.28 : 0.06)) {
          try { el.currentTime = target; } catch (e) { /* 메타데이터 전 */ }
        }
        /* <video> 요소에 createMediaElementSource 를 걸면 iOS Safari 에서 재생이 버벅이거나 무음이 된다.
           <audio> 요소이면서 AudioContext 가 running 일 때만 가벼운 단일 GainNode 로 페이드·볼륨을 제어한다. */
        if (playing && el.tagName === 'AUDIO' && (num(item.fadeIn, 0) > 0 || num(item.fadeOut, 0) > 0 || gain < 0.999)) {
          ensureSimpleGain(el);
        }
        /* 소리 있는 요소를 곧바로 play() 하면 모바일 자동재생 정책이 막을 수 있다.
           새로 시작할 때는 '무음 → 재생 → 볼륨·언뮤트' 순서로 건다 (플레이어와 같은 규칙). */
        const starting = playing && el.paused && gain > 0.001;
        const appliedGain = starting ? 0 : clamp(gain, 0, 1);
        try { setElementGain(el, appliedGain); } catch (e) { /* ignore */ }
        el.volume = appliedGain;
        el.muted = gain <= 0.001 || starting;
        el.playbackRate = 1;
        if (playing) {
          if (el.paused) {
            const pr = el.play();
            if (starting) {
              try { setElementGain(el, clamp(gain, 0, 1)); el.volume = clamp(gain, 0, 1); el.muted = false; } catch (e) { /* ignore */ }
            }
            if (pr && pr.catch) pr.catch(() => { /* 자동재생 정책 — 다음 프레임에 다시 */ });
          } else if (el.muted && gain > 0.001) {
            try { el.muted = false; } catch (e) { /* ignore */ }
          }
        } else if (!el.paused) {
          el.pause();
        }
      }
      for (const [id, el] of this.els) {
        if (used.has(id)) continue;
        try { setElementGain(el, 0); } catch (e) { /* ignore */ }
        el.muted = true;
        if (!el.paused) { try { el.pause(); } catch (e) { /* ignore */ } }
      }
      /* 이번 프레임에 소리를 맡지 않은 버퍼 재생은 멈춘다 (아이템이 사라졌거나 구간을 벗어남) */
      for (const id of Array.from(this.bufSources.keys())) {
        if (!buffered.has(id)) this._stopBuffer(id);
      }
    }

    pause() {
      this.stopAllBuffers();
      for (const el of this.els.values()) {
        if (!el.paused) { try { el.pause(); } catch (e) { /* ignore */ } }
      }
    }

    stopAll() { this.pause(); }

    element(mediaId) { return this.els.get(mediaId) || null; }
  }

  /* ---------------------------------------------------------------- V1·V2 클립 소리용 버퍼 재생 */
  /* 비디오 클립의 소리를 원본 AudioBuffer 로 직접 낸다 — iOS Safari 의 <video>.volume 읽기 전용을 피해
     페이드 인/아웃과 볼륨을 GainNode 로 만든다. <video> 는 화면만 그리게 muted 로 두고,
     오클루전으로 화면 요소를 멈춰 놓았을 때도 소리는 이 경로가 계속 낸다.
     내보내기(setBufferPath(false))에서는 기존 요소 경로로 돌아간다(요소를 탭해 섞는다). */
  class ClipAudioRouter {
    constructor() {
      this.buffers = new Map();    /* mediaId → AudioBuffer */
      this.pending = new Map();    /* mediaId → 진행 중인 디코딩 Promise */
      this.failed = new Set();     /* 디코딩 실패· 너무 긴 원본 — 요소 경로 유지 */
      this.voices = new Map();     /* key → { src, gain, mediaId, startedAt, offset, rate } */
      this.gen = 0;
      this.enabled = true;
    }

    /* 지금 버퍼로 낼 수 있는 상태인가 (AudioContext running) */
    canBuffer() { return !!this._ctx(); }
    hasFailed(mediaId) { return this.failed.has(String(mediaId || '')); }
    bufferFor(mediaId) { return this.buffers.get(String(mediaId || '')) || null; }
    voiceKeys() { return Array.from(this.voices.keys()); }

    _ctx() {
      if (!this.enabled) return null;
      if (!SE.sfx || typeof SE.sfx.sharedContext !== 'function') return null;
      let ctx = null;
      try { ctx = SE.sfx.sharedContext(); } catch (e) { ctx = null; }
      if (!ctx || ctx.state !== 'running') return null;
      return ctx;
    }

    _fileFor(mediaId) {
      const lib = SE.library && SE.library.get ? SE.library.get(mediaId) : null;
      if (!lib) return null;
      if (lib.file) return lib.file;
      if (lib.url) return { name: lib.name || 'media', arrayBuffer: () => global.fetch(lib.url).then((r) => r.arrayBuffer()) };
      return null;
    }

    _decode(mediaId) {
      const id = String(mediaId || '');
      if (!id || this.buffers.has(id) || this.failed.has(id)) return null;
      if (this.pending.has(id)) return this.pending.get(id);
      const file = this._fileFor(id);
      if (!file) { this.failed.add(id); return null; }
      const gen = this.gen;
      const job = decodeFile(file).then((buf) => {
        if (gen !== this.gen) return null;
        if (buf && buf.length && buf.duration <= MAX_BUFFER_SEC) {
          this.buffers.set(id, buf);
          this._trim(id);
          return buf;
        }
        this.failed.add(id);
        return null;
      }).catch(() => {
        if (gen === this.gen) this.failed.add(id);
        return null;
      }).then((buf) => {
        this.pending.delete(id);
        return buf;
      });
      this.pending.set(id, job);
      return job;
    }

    /* 캐시 상한 — 지금 울리는 보이스와 방금 디코딩한 원본은 남긴다 */
    _trim(keepId) {
      if (this.buffers.size <= MAX_BUFFER_CACHE) return;
      const voiced = new Set(Array.from(this.voices.values()).map((v) => v && v.mediaId));
      for (const id of Array.from(this.buffers.keys())) {
        if (this.buffers.size <= MAX_BUFFER_CACHE) break;
        if (id === keepId || voiced.has(id)) continue;
        this.buffers.delete(id);
      }
    }

    _stop(key) {
      const cur = this.voices.get(String(key));
      if (!cur) return;
      this.voices.delete(String(key));
      try { cur.src.stop(); } catch (e) { /* 이미 끝났다 */ }
      try { cur.src.disconnect(); } catch (e) { /* ignore */ }
      try { cur.gain.disconnect(); } catch (e) { /* ignore */ }
    }

    stopAll() {
      for (const key of Array.from(this.voices.keys())) this._stop(key);
    }

    setBufferPath(on) {
      this.enabled = on !== false;
      if (!this.enabled) this.stopAll();
      return this.enabled;
    }

    clearAudioBufferCache(mediaId) {
      this.gen += 1;
      const drop = (id) => {
        for (const [key, cur] of Array.from(this.voices.entries())) {
          if (cur && cur.mediaId === id) this._stop(key);
        }
        this.buffers.delete(id);
        this.failed.delete(id);
        this.pending.delete(id);
      };
      if (mediaId) { drop(String(mediaId)); return 1; }
      const ids = new Set([...this.buffers.keys(), ...this.failed, ...this.pending.keys()]);
      for (const id of ids) drop(id);
      return ids.size;
    }

    /* 이번 프레임에 들어야 하는 클립들 — entries: [{ key, clip, srcTime, gain, rate }]
       key 는 클립마다 고유(클립 id) · srcTime 은 원본 파일 안 위치(초) · rate 는 speed
       돌려주는 값: 지금 버퍼로 울리는 보이스 수 */
    sync(entries, playing) {
      const list = entries || [];
      const ctx = this._ctx();
      if (!ctx) { this.stopAll(); return 0; }
      const now = Number(ctx.currentTime) || 0;
      const keep = new Set();
      for (const e of list) {
        const clip = e && e.clip;
        const id = String((clip && clip.mediaId) || '');
        if (!id) continue;
        const key = String(e.key || clip.id || id);
        keep.add(key);
        const buf = this.buffers.get(id);
        if (!buf) { this._decode(id); continue; }            /* 디코딩 중 — 이번 프레임은 조용히 */
        if (!playing || !(e.gain > 0.0001)) { this._stop(key); continue; }
        const rate = clamp(num(e.rate, 1) || 1, 0.25, 4);
        const want = clamp(num(e.srcTime, 0), 0, Math.max(0, (Number(buf.duration) || 0) - 0.01));
        let cur = this.voices.get(key);
        if (cur && (cur.mediaId !== id || Math.abs((cur.rate || 1) - rate) > 0.001)) { this._stop(key); cur = null; }
        if (cur) {
          const played = cur.offset + (now - cur.startedAt) * (cur.rate || 1);
          if (Math.abs(played - want) > 0.25) { this._stop(key); cur = null; }
        }
        if (!cur) {
          try {
            const src = ctx.createBufferSource();
            src.buffer = buf;
            if (src.playbackRate) src.playbackRate.value = rate;
            const gain = ctx.createGain();
            gain.gain.value = clamp(e.gain, 0, 1);
            src.connect(gain);
            gain.connect(ctx.destination);
            const when = now + 0.01;
            src.start(when, want);
            cur = { src, gain, mediaId: id, startedAt: when, offset: want, rate };
            this.voices.set(key, cur);
          } catch (err) { cur = null; }
        }
        if (cur) {
          try {
            const g = cur.gain.gain;
            if (g.setTargetAtTime) g.setTargetAtTime(clamp(e.gain, 0, 1), now, 0.008);
            else g.value = clamp(e.gain, 0, 1);
          } catch (err) { /* ignore */ }
        }
      }
      for (const key of Array.from(this.voices.keys())) if (!keep.has(key)) this._stop(key);
      return this.voices.size;
    }
  }

  /* ---------------------------------------------------------------- 음성 변조 */
  /* 미리보기에서 클립 소리를 WebAudio 필터 그래프로 보낸다.
     높은톤/저음은 톤(필터)로, 로봇은 45Hz 진폭 변조로 만든다.
     FFmpeg 쪽은 equalizer/lowshelf/tremolo 로 같은 느낌을 낸다. */
  const voiceChains = new WeakMap();

  function buildVoiceChain(ctx, el) {
    const src = ctx.createMediaElementSource(el);
    const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 30; hp.Q.value = 0.7;
    const ls = ctx.createBiquadFilter(); ls.type = 'lowshelf'; ls.frequency.value = 160; ls.gain.value = 0;
    const pk = ctx.createBiquadFilter(); pk.type = 'peaking'; pk.frequency.value = 2800; pk.Q.value = 1.1; pk.gain.value = 0;
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 18000; lp.Q.value = 0.7;
    const out = ctx.createGain(); out.gain.value = 1;
    const osc = ctx.createOscillator(); osc.type = 'sine'; osc.frequency.value = 45;
    const depth = ctx.createGain(); depth.gain.value = 0;
    /* 마지막 단 — 클립 볼륨·페이드·음소거는 이 GainNode 가 확실하게 쥔다.
       WebAudio 로 라우팅된 요소는 브라우저에 따라 요소 volume·muted 가 그래프에 반영되지 않는다. */
    const clipGain = ctx.createGain(); clipGain.gain.value = 1;
    src.connect(hp); hp.connect(ls); ls.connect(pk); pk.connect(lp); lp.connect(out);
    out.connect(clipGain); clipGain.connect(ctx.destination);
    osc.connect(depth); depth.connect(out.gain);
    try { osc.start(); } catch (e) { /* ignore */ }
    return {
      ctx, clipGain,
      setGain(g) {
        const v = clamp(g, 0, 1);
        try {
          /* 갑자기 바뀌는 볼륨은 티끄를 낸다 → 6ms 로 짧게 이어 준다 */
          if (clipGain.gain.cancelScheduledValues) clipGain.gain.cancelScheduledValues(ctx.currentTime);
          if (clipGain.gain.setTargetAtTime) clipGain.gain.setTargetAtTime(v, ctx.currentTime, 0.006);
          else clipGain.gain.value = v;
        } catch (e) { clipGain.gain.value = v; }
      },
      apply(voice, denoise) {
        const v = voice || 'none';
        hp.frequency.value = 30;
        ls.gain.value = 0;
        pk.gain.value = 0;
        pk.frequency.value = 2800;
        lp.frequency.value = 18000;
        out.gain.value = 1;
        depth.gain.value = 0;
        osc.frequency.value = 45;
        if (denoise) { hp.frequency.value = 120; lp.frequency.value = 7600; }
        if (v === 'high') {
          hp.frequency.value = Math.max(hp.frequency.value, 260);
          pk.frequency.value = 3000; pk.gain.value = 7;
          lp.frequency.value = Math.min(lp.frequency.value, 12000);
        } else if (v === 'low') {
          ls.frequency.value = 150; ls.gain.value = 8;
          lp.frequency.value = Math.min(lp.frequency.value, 2600);
        } else if (v === 'robot') {
          hp.frequency.value = Math.max(hp.frequency.value, 200);
          lp.frequency.value = Math.min(lp.frequency.value, 3200);
          out.gain.value = 0.5;
          depth.gain.value = 0.5;
          osc.frequency.value = 45;
        }
      },
    };
  }

  function ensureSimpleGain(el) {
    if (!el) return null;
    let chain = voiceChains.get(el);
    if (!chain) {
      const ctx = (SE.sfx && SE.sfx.sharedContext) ? SE.sfx.sharedContext() : null;
      if (!ctx || ctx.state !== 'running') return null;
      try {
        const src = ctx.createMediaElementSource(el);
        const clipGain = ctx.createGain();
        clipGain.gain.value = 1;
        src.connect(clipGain);
        clipGain.connect(ctx.destination);
        chain = {
          ctx, clipGain,
          setGain(g) {
            const v = clamp(g, 0, 1);
            try {
              if (clipGain.gain.cancelScheduledValues) clipGain.gain.cancelScheduledValues(ctx.currentTime);
              if (clipGain.gain.setTargetAtTime) clipGain.gain.setTargetAtTime(v, ctx.currentTime, 0.006);
              else clipGain.gain.value = v;
            } catch (e) { clipGain.gain.value = v; }
          },
          apply() {},
        };
        voiceChains.set(el, chain);
      } catch (e) { return null; }
    }
    return chain;
  }

  function ensureGainChain(el) {
    if (!el) return null;
    let chain = voiceChains.get(el);
    if (!chain) {
      const ctx = (SE.sfx && SE.sfx.sharedContext) ? SE.sfx.sharedContext() : null;
      if (!ctx) return null;
      if (ctx.state === 'suspended') { try { ctx.resume(); } catch (e) { /* ignore */ } }
      try { chain = buildVoiceChain(ctx, el); } catch (e) { return null; }
      voiceChains.set(el, chain);
    }
    return chain;
  }

  function voiceApply(el, voice, denoise) {
    if (!el) return;
    if (!voice || voice === 'none') {
      if (!denoise) {
        const c = voiceChains.get(el);
        if (c) c.apply('none', false);
        return;
      }
    }
    const chain = ensureGainChain(el);
    if (chain) chain.apply(voice || 'none', !!denoise);
  }

  /* ---------------------------------------------------------------- 내보내기 믹싱 */
  /* 영상 요소 여러 개 + BGM 을 WebAudio 로 섞어 MediaRecorder 용 트랙 하나를 만든다.
     클립 볼륨·전환 크로스페이드는 export 루프가 setClipGain 으로 매 프레임 갱신한다. */
  async function createExportMix({ videos, bgmEl, audios }) {    const ctx = audioContext();
    if (ctx.state === 'suspended') { try { await ctx.resume(); } catch (e) { /* ignore */ } }
    const dest = ctx.createMediaStreamDestination();
    const nodes = [];
    const taps = [];
    const gains = new Map();     /* mediaId -> GainNode */

    const tap = (el) => {
      try {
        if (!el) return null;
        if (el.captureStream) return el.captureStream();
        if (el.mozCaptureStream) return el.mozCaptureStream();
      } catch (e) { /* 무음 */ }
      return null;
    };

    for (const { id, el } of videos) {
      const stream = tap(el);
      if (!stream || !stream.getAudioTracks().length) continue;
      const src = ctx.createMediaStreamSource(stream);
      const gain = ctx.createGain();
      gain.gain.value = 0;
      src.connect(gain);
      gain.connect(dest);
      nodes.push(src, gain);
      taps.push(stream);
      gains.set(id, gain);
    }

    const audioGains = new Map();  /* item.id → GainNode */
    for (const { id, el } of audios || []) {
      const stream = tap(el);
      if (!stream || !stream.getAudioTracks().length) continue;
      const src = ctx.createMediaStreamSource(stream);
      const gain = ctx.createGain();
      gain.gain.value = 0;
      src.connect(gain);
      gain.connect(dest);
      nodes.push(src, gain);
      taps.push(stream);
      audioGains.set(id, gain);
    }

    let bgmGain = null;
    if (bgmEl) {
      const stream = tap(bgmEl);
      if (stream && stream.getAudioTracks().length) {
        const src = ctx.createMediaStreamSource(stream);
        bgmGain = ctx.createGain();
        bgmGain.gain.value = 1;
        src.connect(bgmGain);
        bgmGain.connect(dest);
        nodes.push(src, bgmGain);
        taps.push(stream);
      }
    }

    return {
      ctx, dest, stream: dest.stream,
      hasAudio: dest.stream.getAudioTracks().length > 0,
      setClipGain(id, value) {
        const g = gains.get(id);
        if (g) g.gain.value = clamp(value, 0, 1);
      },
      setAudioGain(id, value) {
        const g = audioGains.get(id);
        if (g) g.gain.value = clamp(value, 0, 1);
      },
      setBgmGain(value) { if (bgmGain) bgmGain.gain.value = clamp(value, 0, 1); },
      /* 효과음은 녹화 시작 시점의 ctx 시간을 기준으로 한 번에 예약한다 */
      scheduleSfx(project, at) {
        if (!SE.sfx || !project) return { stop() {} };
        const when = (at === undefined ? ctx.currentTime + 0.04 : at);
        return SE.sfx.scheduleAll(ctx, dest, project, when);
      },
      stop() {
        nodes.forEach(n => { try { n.disconnect(); } catch (e) { /* ignore */ } });
        taps.forEach(s => { try { s.getTracks().forEach(t => t.stop()); } catch (e) { /* ignore */ } });
        try { ctx.close(); } catch (e) { /* ignore */ }
      },
    };
  }

  /* WebAudio 그래프를 타는 요소의 출력 GainNode 를 맞춘다 (음성 변조·노이즈 감소 클립).
     그래프가 없는 요소는 아무 일도 하지 않는다 — 요소 volume·muted 가 그대로 쓰인다. */
  function setElementGain(el, g) {
    const chain = el ? voiceChains.get(el) : null;
    if (chain && chain.setGain) chain.setGain(g);
    return !!(chain && chain.setGain);
  }

  /* WebAudio 로 라우팅된 요소가 붙잡은 AudioContext 상태 — suspended 면 소리가 나지 않는다 */
  function elementContextState(el) {
    const chain = el ? voiceChains.get(el) : null;
    return chain && chain.ctx ? chain.ctx.state : 'none';
  }

  SE.audio = {
    audioContext, encodeWav, decodeFile, extractRangeToWav, computePeaks, ensureRunning,
    MAX_BUFFER_SEC,
    BgmController, TrackMixer, ClipAudioRouter, createExportMix, voiceApply, ensureGainChain, setElementGain, elementContextState,
  };
})(window);
