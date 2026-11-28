/* ============================================================
   audio.js — 오디오 추출(WAV) · BGM 재생 · 내보내기용 믹싱
   1) WAV 인코더 / 구간 오디오 추출 (WebAudio decodeAudioData)
   2) BgmController — BGM <audio> 요소 재생·볼륨·반복 동기화
   3) createExportMix — 원본 + BGM 을 WebAudio 로 섞어 MediaRecorder 에 넣을 트랙 생성

   원본 영상과 BGM 은 이 브라우저 안에서만 처리되고 어디로도 업로드되지 않는다.
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});

  function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }
  function num(v, def) {
    const n = typeof v === 'number' ? v : parseFloat(v);
    return Number.isFinite(n) ? n : def;
  }

  /* ---------------------------------------------------------------- WebAudio */
  function audioContext() {
    const C = global.AudioContext || global.webkitAudioContext;
    if (!C) throw new Error('이 브라우저는 WebAudio 를 지원하지 않습니다. FFmpeg 엔진을 사용하세요.');
    return new C();
  }

  /* ---------------------------------------------------------------- WAV */
  /* Float32 채널 배열 → 16bit PCM WAV Blob */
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
    view.setUint32(16, 16, true);              /* PCM 청크 크기 */
    view.setUint16(20, 1, true);               /* format = PCM */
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

  /* 파일(영상/오디오)을 디코딩한다. 브라우저가 컨테이너를 못 읽으면 명확한 오류를 준다. */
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

  /* start~end 초 구간을 WAV 로 추출 (start/end 생략 시 전체) */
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

  /* ---------------------------------------------------------------- BGM 재생 */
  class BgmController {
    constructor() {
      this.el = global.document ? global.document.createElement('audio') : null;
      this.url = '';
      this.name = '';
      this.file = null;
      this.duration = 0;
      this.volume = SE.state ? SE.state.DEFAULT_BGM.volume : 0.35;
      this.loop = true;
      this.muted = false;
      if (this.el) {
        this.el.preload = 'auto';
        this.el.loop = true;
        this.el.style.cssText = 'position:fixed;left:-4px;top:-4px;width:1px;height:1px;opacity:0;pointer-events:none;z-index:-1';
        this.el.addEventListener('loadedmetadata', () => {
          this.duration = Number.isFinite(this.el.duration) ? this.el.duration : 0;
        });
      }
    }

    get active() { return !!(this.el && this.el.src); }

    /* 프로젝트의 bgm 설정을 요소에 반영 */
    apply(project) {
      const b = (project && project.bgm) || {};
      this.volume = clamp(num(b.volume, 0.35), 0, 1);
      this.loop = b.loop !== false;
      this.muted = !!b.muted;
      this.name = String(b.name || this.name || '');
      if (this.el) {
        this.el.loop = this.loop;
        this.el.volume = this.muted ? 0 : this.volume;
      }
    }

    load(file) {
      if (!this.el || !file) return;
      if (this.url) { try { URL.revokeObjectURL(this.url); } catch (e) { /* ignore */ } }
      this.file = file;
      this.name = file.name || 'bgm';
      this.url = URL.createObjectURL(file);
      this.el.src = this.url;
      this.el.load();
      this.duration = 0;
    }

    clear() {
      if (!this.el) return;
      try { this.el.pause(); } catch (e) { /* ignore */ }
      this.el.removeAttribute('src');
      try { this.el.load(); } catch (e) { /* ignore */ }
      if (this.url) { try { URL.revokeObjectURL(this.url); } catch (e) { /* ignore */ } }
      this.url = '';
      this.file = null;
      this.name = '';
      this.duration = 0;
    }

    /* 결과 타임라인 시각 t 에 맞춰 BGM 위치를 맞춘다 (반복이면 나머지, 아니면 범위 밖은 정지) */
    syncTo(t, playing) {
      if (!this.active || !this.el) return;
      const dur = this.el.duration > 0 ? this.el.duration : this.duration;
      let target = Math.max(0, t || 0);
      if (dur > 0) {
        if (this.loop) target = target % dur;
        else if (target > dur - 0.05) { this.el.pause(); return; }
      }
      if (Math.abs((this.el.currentTime || 0) - target) > 0.25) {
        try { this.el.currentTime = target; } catch (e) { /* 시킹 전 메타데이터 없음 */ }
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
  /* 원본 오디오(요소 captureStream 탭)와 BGM 을 WebAudio 로 섞어
     MediaRecorder 에 넣을 단일 오디오 트랙을 만든다. */
  async function createExportMix({ video, bgmEl, originalVolume, bgmVolume, bgmActive }) {
    const ctx = audioContext();
    if (ctx.state === 'suspended') { try { await ctx.resume(); } catch (e) { /* ignore */ } }
    const dest = ctx.createMediaStreamDestination();
    const nodes = [];
    const taps = [];

    const tapElement = (el) => {
      try {
        if (!el) return null;
        if (el.captureStream) return el.captureStream();
        if (el.mozCaptureStream) return el.mozCaptureStream();
      } catch (e) { /* 아래에서 폴백 */ }
      return null;
    };

    const videoStream = tapElement(video);
    if (videoStream && videoStream.getAudioTracks().length) {
      const src = ctx.createMediaStreamSource(videoStream);
      const gain = ctx.createGain();
      gain.gain.value = clamp(num(originalVolume, 1), 0, 1);
      src.connect(gain);
      gain.connect(dest);
      nodes.push(src, gain);
      taps.push(videoStream);
    }

    if (bgmActive && bgmEl) {
      const bgmStream = tapElement(bgmEl);
      if (bgmStream && bgmStream.getAudioTracks().length) {
        const src = ctx.createMediaStreamSource(bgmStream);
        const gain = ctx.createGain();
        gain.gain.value = clamp(num(bgmVolume, 0.35), 0, 1);
        src.connect(gain);
        gain.connect(dest);
        nodes.push(src, gain);
        taps.push(bgmStream);
      }
    }

    return {
      ctx,
      dest,
      stream: dest.stream,
      hasAudio: dest.stream.getAudioTracks().length > 0,
      stop() {
        nodes.forEach(n => { try { n.disconnect(); } catch (e) { /* ignore */ } });
        taps.forEach(s => { try { s.getTracks().forEach(t => t.stop()); } catch (e) { /* ignore */ } });
        try { ctx.close(); } catch (e) { /* ignore */ }
      },
    };
  }

  SE.audio = {
    audioContext, encodeWav, decodeFile, extractRangeToWav,
    BgmController, createExportMix,
  };
})(window);
