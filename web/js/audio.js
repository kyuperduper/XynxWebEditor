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
  /* BGM 은 프로젝트의 트랙 설정(trackStart/trimStart/trimEnd/loop/volume)을 따라간다. */
  class BgmController {
    constructor() {
      this.el = global.document ? global.document.createElement('audio') : null;
      this.url = '';
      this.name = '';
      this.file = null;
      this.duration = 0;
      this.mediaId = '';
      this.project = null;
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
      const vol = clamp(num(b.volume, 0.35), 0, 1);
      this.name = String(b.name || this.name || '');
      if (this.el) this.el.volume = b.muted ? 0 : vol;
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
    }

    clear() {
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
      if (bgm.muted || num(bgm.volume, 0) <= 0) { this.pause(); return; }
      const target = this._target(t, bgm);
      if (target.paused) { this.pause(); return; }
      const dur = this.el.duration > 0 ? this.el.duration : this.duration;
      const at = dur > 0 ? Math.min(target.time, Math.max(0, dur - 0.05)) : target.time;
      if (Math.abs((this.el.currentTime || 0) - at) > 0.25) {
        try { this.el.currentTime = at; } catch (e) { /* 메타데이터 전 */ }
      }
      if (playing) {
        if (this.el.paused) this.el.play().catch(() => { /* 자동재생 정책 */ });
      } else if (!this.el.paused) {
        this.el.pause();
      }
    }

    playFrom(t) { this.syncTo(t, true); }
    pause() { if (this.el && !this.el.paused) this.el.pause(); }
  }

  /* ---------------------------------------------------------------- 자유 오디오 트랙 */
  /* A2, A3… 트랙의 오디오 아이템을 재생한다. BGM(A1)은 BgmController 가 맡는다.
     같은 mediaId 는 오디오 요소 하나를 함께 쓴다 — 아이템마다 시작·트림·볼륨·반복을 계산한다.
     비디오 파일에서 분리한 오디오(오디오 분리 / J·L 컷)는 그 원본이 video 이므로 <video> 요소로 연다
     (<audio> 로 mp4 를 열지 못하는 브라우저가 있다). 그림은 싱싱 않고 소리만 쓴다. */
  class TrackMixer {
    constructor() {
      this.els = new Map();   /* mediaId → HTMLAudioElement | HTMLVideoElement */
      this.project = null;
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
      const active = (SE.state && SE.state.activeAudioItems) ? SE.state.activeAudioItems(project, t) : [];
      const master = project && project.audio && project.audio.muted ? 0 : clamp(num(project && project.audio && project.audio.volume, 1), 0, 1);
      const used = new Set();
      for (const entry of active) {
        const item = entry.item;
        const el = this._el(item.mediaId, item.sourceKind === 'video');
        if (!el) continue;
        used.add(item.mediaId);
        const url = this.urlFor(item.mediaId);
        if (!url) continue;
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
    }

    pause() {
      for (const el of this.els.values()) {
        if (!el.paused) { try { el.pause(); } catch (e) { /* ignore */ } }
      }
    }

    stopAll() { this.pause(); }

    element(mediaId) { return this.els.get(mediaId) || null; }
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
    audioContext, encodeWav, decodeFile, extractRangeToWav, computePeaks,
    BgmController, TrackMixer, createExportMix, voiceApply, ensureGainChain, setElementGain, elementContextState,
  };
})(window);
