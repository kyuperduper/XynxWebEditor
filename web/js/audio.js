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

  /* ---------------------------------------------------------------- 내보내기 믹싱 */
  /* 영상 요소 여러 개 + BGM 을 WebAudio 로 섞어 MediaRecorder 용 트랙 하나를 만든다.
     클립 볼륨·전환 크로스페이드는 export 루프가 setClipGain 으로 매 프레임 갱신한다. */
  async function createExportMix({ videos, bgmEl }) {
    const ctx = audioContext();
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
      setBgmGain(value) { if (bgmGain) bgmGain.gain.value = clamp(value, 0, 1); },
      stop() {
        nodes.forEach(n => { try { n.disconnect(); } catch (e) { /* ignore */ } });
        taps.forEach(s => { try { s.getTracks().forEach(t => t.stop()); } catch (e) { /* ignore */ } });
        try { ctx.close(); } catch (e) { /* ignore */ }
      },
    };
  }

  SE.audio = {
    audioContext, encodeWav, decodeFile, extractRangeToWav, computePeaks,
    BgmController, createExportMix,
  };
})(window);
