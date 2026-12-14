/* ============================================================
   audio.js — 오디오 유틸
   1) WAV 인코더 · 구간 추출 (WebAudio decodeAudioData)
   2) 파형 peaks 계산 (타임라인 오디오 트랙)
   3) BgmController — BGM 트랙(이동·트림·반복) 재생
   4) TrackMixer — 분리 오디오 트랙(A2…) 재생
   5) 내보내기용 WebAudio 믹싱 (클립 여러 개 + BGM)

   ※ V1·V2 비디오 클립의 소리는 여기서 디코딩하지 않는다 — <video> 요소가 직접 낸다.
     비디오 파일을 통째로 decodeAudioData 하면 iOS 에서 메모리·CPU 가 폭주해 영상까지 버벅인다(v52).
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
  /* 한 프로젝트에서 버퍼로 들고 있을 오디오의 총 길이 상한 (v53) — 48kHz 스테레오 기준 약 6분 ≈ 130MB.
     일반 오디오 트랙까지 버퍼 경로로 넓히면서 여러 곡을 한꺼번에 들고 있으면 iPhone RAM 이 터진다.
     넘치면 **재생 중이 아닌 버퍼부터 오래된 것부터 버린다** (그 원본은 다음에 다시 디코딩). */
  const MAX_BUFFER_TOTAL_SEC = 360;
  /* 재생 중 재생 위치 드리프트 재시작 임계치(초) — v53 까지 0.6초였다.
     0.6초 오차마다 AudioBufferSourceNode 를 stop/start 하면 보이스가 끊겨 소리가 계곡처럼
     되감기는 '에코 루프'가 생겼다. 재생 중에는 1.0초까지 기다렸다가 한 번만 다시 건다(v54). */
  const DRIFT_RESTART_SEC = 1.0;
  /* 디코딩이 일시적으로 실패했을 때(모바일 AudioContext 개수 한도·일시적 OOM·탭 전환 등)는
     영구 포기하지 않고 몇 초 뒤 한 번 더 시도한다. 그 사이에는 요소 경로로 재생한다(v58). */
  const DECODE_RETRY_MS = 8000;
  const DECODE_MAX_TRIES = 2;
  /* 버퍼 재생을 맡았더라도 원본 버퍼가 아이템 구간을 덮지 못하면(짧은 오디오 트랙·잘린 원본)
     그 구간은 버퍼로 낼 수 없다 — 요소 경로로 넘긴다. 이 여유 안쪽까지는 버퍼로 재생한다. */
  const BUFFER_END_EPS = 0.02;
  /* v65 — 원본 구간이 끝난 '꼬리' 판정 여유(초). start·duration 이 원본 구간(trimEnd-trimStart)보다
     길게 늘어난 블록의 뒷부분이다. 여기서는 더 읽을 원본이 없으므로 요소를 계속 trimEnd 로
     되감으며 재생하지 않고 조용히 멈춘다(사용자 제보: 오디오 분리 후 왼쪽 핸들을 늘리면 소리가 튐). */
  const TAIL_EPS = 0.02;
  /* v65 — <video>/<audio> 요소 경로의 재생 중 드리프트 재시크 임계치(초).
     v54 까지 0.28초였다. 요소의 currentTime 을 다시 쓰면 iOS 는 디코더·오디오 파이프라인을 새로 세우며
     소리가 잠깐 끊기는데, 0.28초마다 덮어쓰면 미세 지터·재생 시작 직후만으로도 소리가 뚝뚝 튀었다.
     0.65초까지는 그냥 두고, 같은 원본 요소는 1.2초 쿨다운 안에서 다시 시크하지 않는다.
     (진짜 시크 — 일시정지 중이거나 1.0초 넘게 벌어짐 — 는 쿨다운을 기다리지 않는다.) */
  const SEEK_DRIFT_PLAYING = 0.65;
  const SEEK_DRIFT_PAUSED = 0.06;
  const SEEK_COOLDOWN_MS = 1200;
  const SEEK_BIG_JUMP = 1.0;

  /* 저장된 파일이 없어도(IndexedDB 복원 프로젝트처럼 lib.url 만 있는 경우) 그 URL 을 읽어
     디코딩할 수 있게 File 비슷한 객체를 만든다. 이 폴백이 없으면 페이드가 걸린 트랙이
     버퍼 경로를 못 타고 요소 경로로 떨어져 iOS 에서 무음이 된다(v54). */
  function urlFile(lib) {
    const url = lib && lib.url;
    if (!url || typeof global.fetch !== 'function') return null;
    return {
      name: String((lib && lib.name) || 'audio'),
      arrayBuffer: () => global.fetch(url).then((r) => {
        if (r && r.ok === false) throw new Error('fetch ' + (r.status || 'error'));
        return r.arrayBuffer();
      }),
    };
  }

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
    /* 디코딩용 컨텍스트는 그때그때 만들고 닫는다 — 재생용 공유 컨텍스트와 **동시에 살려 두지 않는다**.
       동시에 두 개를 들고 있으면 오디오 장치가 하나만 허용되는 환경(일부 기기·헤드리스)에서
       'AudioContext encountered an error from the audio device' 로 재생까지 죽는다(v58 실측). */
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
     v56: v50 처럼 <audio> 요소 하나로만 재생한다 — 디코딩하지 않는다.
     v51~v55 는 볼륨이 1 미만이면(iOS <audio>.volume 읽기 전용 회피) 곡 원본을 통째로
     decodeAudioData 해 AudioBufferSourceNode → GainNode 로 울렸다. BGM 기본 볼륨이 0.35 라서
     프로젝트를 열 때마다 곡 전체(수 분)를 32bit float 로 풀어 들었고, 그 CPU·메모리 폭주가
     재생·스크럽·터치 반응을 v50 보다 무겁게 만든 주범이었다. 요소 재생은 디코딩이 없어 가볍다.
     볼륨은 el.volume 으로 준다(iOS 는 1.0 으로 고정될 수 있지만 끊김 없는 가벼운 재생을 택한다). */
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
      this.bufferPathEnabled = true;  /* 내보내기(요소 탭) 중에는 끈다 — BGM 은 늘 요소 경로다 */
      this.mixControlled = false;     /* true 면 요소 volume 대신 믹서 GainNode 가 볼륨·페이드를 맡는다(내보내기) */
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
      /* apply() 는 player.sync 에서 매 프레임 불린다 — 같은 값을 다시 쓰지 않는다(불필요한 요소 쓰기 방지) */
      if (this.el && !this.mixControlled && Math.abs((Number(this.el.volume) || 0) - this.volume) > 0.001) this.el.volume = this.volume;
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

    /* 플레이어가 내보내기 전후로 부르는 자리 — 이제 BGM 은 늘 요소 경로라 상태만 기억한다.
       내보내기는 bgm.el 을 요소 탭으로 섞으므로 음소거·볼륨을 요소 그대로 되돌려 둔다. */
    setBufferPath(on) {
      this.bufferPathEnabled = on !== false;
      if (!this.bufferPathEnabled && this.el) {
        try { this.el.muted = false; this.el.volume = this.mixControlled ? 1 : this.volume; } catch (e) { /* ignore */ }
      }
      return this.bufferPathEnabled;
    }

    /* v61 — 브라우저 내보내기는 BGM 요소를 GainNode 로 섞으면서 volume·페이드를 그쪽에서 준다.
       그때는 요소 자체 볼륨을 1 로 고정해 같은 값을 두 번 곱하지 않게 한다(페이드가 제곱이 되어
       들리는 곡선이 어긋나던 문제). 프리뷰는 종전처럼 요소 volume 으로 직접 준다. */
    setMixControlled(on) {
      this.mixControlled = on !== false;
      if (this.el) {
        try { this.el.volume = this.mixControlled ? 1 : this.volume; } catch (e) { /* ignore */ }
      }
      return this.mixControlled;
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

      /* v61 — BGM 페이드 인/아웃. 블록 안에서 흐른 시간 기준으로 볼륨을 깎는다:
         페이드 인은 블록 시작부터, 페이드 아웃은 블록 끝(bgmLength)에서 뒤로. */
      const start = Math.max(0, num(bgm.trackStart, 0));
      const len = Math.max(0, num(bgm.trimEnd, 0) - num(bgm.trimStart, 0));
      const local = (t || 0) - start;
      const fade = (SE.state && SE.state.fadeFactor)
        ? SE.state.fadeFactor(bgm.fadeIn, bgm.fadeOut, local, len)
        : 1;
      /* v69 — 배경음 자동 줄이기 (말소리 구간에서 BGM 을 줄인다) */
      const duck = SE.ducking ? SE.ducking.gainAt(SE.ducking.ensure(this.project), t || 0) : 1;
      const shown = clamp(gain * fade * duck, 0, 1);

      /* 요소 경로 하나 — 볼륨은 el.volume 으로 (iOS 는 1.0 으로 고정될 수 있다).
         매 프레임 불리므로 같은 값은 다시 쓰지 않는다. */
      try {
        if (this.el.muted) this.el.muted = false;
        if (!this.mixControlled && Math.abs((Number(this.el.volume) || 0) - shown) > 0.001) this.el.volume = shown;
      } catch (e) { /* ignore */ }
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
    pause() { if (this.el && !this.el.paused) this.el.pause(); }
    /* 진단·테스트용 — v56 부터 BGM 은 버퍼를 쓰지 않는다(요소 재생). 호출부 호환 형태만 남긴다. */
    bufferState() { return { enabled: false, hasBuffer: false, failed: false, voices: 0 }; }
  }

  /* ---------------------------------------------------------------- 자유 오디오 트랙 */
  /* A2, A3… 트랙의 오디오 아이템을 재생한다. BGM(A1)은 BgmController 가 맡는다.
     같은 mediaId 는 오디오 요소 하나를 함께 쓴다 — 아이템마다 시작·트림·볼륨·반복을 계산한다.
     비디오 파일에서 분리한 오디오(오디오 분리 / J·L 컷)는 그 원본이 video 이므로 <video> 요소로 연다
     (<audio> 로 mp4 를 열지 못하는 브라우저가 있다). 그림은 싱싱 않고 소리만 쓴다.

     페이드가 걸린 순수 오디오(분리 오디오·일반 오디오 파일)는 다른 길을 쓴다 — iOS Safari 는
     <audio>.volume 도 읽기 전용(1.0)이라 요소 볼륨으로 페이드를 만들 수 없고, <audio src="blob:"> 에
     createMediaElementSource 를 걸면 소리가 통째로 무음이 된다(v53). WAV 로 인코딩해 <audio src="blob:">
     로 트는 것도 iOS 에서 불안정하다. 그래서 원본 파일의 오디오를 decodeFile 로 한 번만 디코딩해
     AudioBuffer 로 들고 있다가 AudioBufferSourceNode → GainNode → destination 으로 직접 재생하며
     페이드를 건다 (v53: sourceKind='video' 제한을 없애 일반 오디오 트랙도 같은 길을 쓴다).
     v56: 페이드가 없는 아이템은 볼륨이 1 미만이어도 요소로 재생한다 — 디코딩을 크게 줄인다.
     디코딩이 끝나기 전에는 요소로 먼저 재생해 두고(무음으로 기다리지 않는다), 끝난 뒤에만 요소를 세운다. */
  class TrackMixer {
    constructor() {
      this.els = new Map();   /* mediaId → HTMLAudioElement | HTMLVideoElement */
      this.project = null;
      this._playing = false;
      this.audioBuffers = new Map();   /* mediaId → AudioBuffer (페이드가 걸린 순수 오디오) */
      this.bufferPending = new Map();  /* mediaId → 진행 중인 디코딩 Promise (중복 방지) */
      this.bufferFailed = new Set();   /* 디코딩 실패한 mediaId — <video> 폴백 유지 */
      this.bufferRetry = new Map();    /* mediaId → { at, tries } — 일시 실패는 나중에 다시 시도(v58) */
      this.bufSources = new Map();     /* item.id → { src, gain, mediaId, startedAt, offset, rate, loop, loopStart, loopEnd, ended } */
      this.bufferGen = 0;              /* 캐시를 비운 세대 — 늦게 끝난 디코딩이 되살리지 않게 */
      this.bufferPathEnabled = true;   /* 내보내기(요소 탭 믹싱) 중에는 끈다 */
      this.mixControlled = false;      /* 내보내기 — 볼륨·페이드·디졸브를 아래 믹서 GainNode 가 맡는다(v66) */
      this.lastSeekAt = new Map();     /* mediaId → 마지막으로 currentTime 을 다시 쓴 시각(ms) — 재시크 쿨다운(v65) */
    }

    /* 쿨다운용 시계 — performance.now 가 있으면 그걸, 없으면 Date.now */
    _now() {
      try {
        const perf = global.performance;
        if (perf && typeof perf.now === 'function') return perf.now();
      } catch (e) { /* ignore */ }
      return Date.now();
    }

    /* 원본 구간이 이미 끝난 꼬리인가 — start·duration 이 원본 구간(trimEnd-trimStart)보다 길게 늘어난 블록의
       뒷부분. 여기에선 원본에서 더 읽을 것이 없으므로 소리를 내지 않는다. 반복(loop) 블록은 구간을 돌려
       쓰므로 꼬리가 없다(재생 위치 계산이 modulo 로 감싼다). */
    _inTail(item, local) {
      if (!item || item.loop) return false;
      const trimStart = num(item.trimStart, 0);
      const len = Math.max(0.05, num(item.trimEnd, trimStart) - trimStart);
      return num(local, 0) >= len - TAIL_EPS;
    }

    /* 아이템의 타임라인 길이 (state 가 없으면 duration) */
    _itemDur(item) {
      const S = SE.state || {};
      return Math.max(0.05, S.audioItemDuration ? S.audioItemDuration(item) : num(item && item.duration, 0));
    }

    /* 내보내기(MediaRecorder 요소 탭) 중에는 요소 volume 을 1 로 두고 아래 믹서 GainNode 만 쓴다 —
       같은 곡선을 요소와 GainNode 에서 두 번 곱하면 cos 가 cos² 이 되어 크로스페이드 가운데가 꺼진다. */
    setMixControlled(on) {
      this.mixControlled = on !== false;
      return this.mixControlled;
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
       페이드 인/아웃이 걸린 순수 오디오(일반 오디오 파일·영상에서 분리한 소리)만.
       v56: '볼륨 < 100%' 조건을 걷어냈다. 가져온 오디오의 기본 볼륨이 0.8 이라 볼륨 조건만으로
       모든 오디오 아이템이 decodeAudioData 로 빠졌고, 프로젝트를 열 때마다 원본 전체를 32bit float 로
       풀어 들이느라 재생·스크럽이 v50 보다 무거웠다. 페이드가 없으면 요소로 재생하고 볼륨은 요소 값으로 준다
       (iOS 는 <audio>.volume 이 1.0 으로 고정될 수 있지만, 페이드가 없으면 들리는 차이가 작고 가벼운 쪽을 택한다).
       V1·V2 비디오 클립 본체(kind='video')는 v52 처럼 <video> 요소가 직접 낸다. */
    _needsBuffer(item) {
      if (!item || !item.mediaId) return false;
      if (item.kind && item.kind !== 'audio') return false;
      /* v61 — 100% 초과 증폭은 <audio>.volume 으로 낼 수 없다(최대 1). 버퍼+GainNode 로 보낸다. */
      if (num(item.volume, 0.8) > 1.001) return true;
      /* v66 — 오디오 디졸브는 cos/sin 곡선을 표본 단위로 정확히 곱해야 한다. 요소 volume 은
         iOS 에서 1.0 으로 고정되므로 크로스페이드가 아예 안 먹는다 → 버퍼+GainNode 경로. */
      if (item.transition && item.transition.type === 'dissolve') return true;
      return num(item.fadeIn, 0) > 0 || num(item.fadeOut, 0) > 0;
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

    /* 진단 — 아이템별로 지금 어느 경로(버퍼 보이스·요소)가 소리를 내는지 돌려준다(v58).
       기기에서 '페이드 트랙이 무음' 제보가 올 때 어느 쪽이 막혔는지 바로 볼 수 있다. */
    state(items) {
      const list = Array.isArray(items) ? items : [];
      return list.map((item) => {
        const id = String((item && item.id) || '');
        const mediaId = String((item && item.mediaId) || '');
        const cur = this.bufSources.get(id);
        const el = this.els.get(mediaId) || null;
        return {
          id, mediaId,
          buffer: this.audioBuffers.has(mediaId),
          failed: this.bufferFailed.has(mediaId),
          pending: this.bufferPending.has(mediaId),
          voice: cur ? {
            offset: num(cur.offset, 0), startedAt: num(cur.startedAt, 0), rate: num(cur.rate, 1),
            ended: !!cur.ended, loop: !!cur.loop,
            gain: cur.gain && cur.gain.gain ? Number(cur.gain.gain.value) : null,
          } : null,
          element: el ? {
            tag: el.tagName, muted: !!el.muted, volume: Number(el.volume),
            paused: !!el.paused, at: Number(el.currentTime || 0), readyState: el.readyState,
          } : null,
        };
      });
    }

    /* 최근에 쓴 버퍼를 Map 뒤로 옮긴다 — 앞쪽부터가 가장 오래 안 쓴 버퍼다 */
    _touchBuffer(id) {
      const buf = this.audioBuffers.get(id);
      if (!buf) return;
      this.audioBuffers.delete(id);
      this.audioBuffers.set(id, buf);
    }

    /* 디코딩해 둔 오디오의 총 길이가 상한을 넘지 않게 자리를 만든다.
       재생 중인(보이스가 있는) 원본과 방금 디코딩한 원본은건드리지 않는다 — 소리가 끊긴다. */
    _makeRoom(needSecs, keepId) {
      let total = 0;
      for (const b of this.audioBuffers.values()) total += num(b && b.duration, 0);
      if (total + needSecs <= MAX_BUFFER_TOTAL_SEC) return true;
      const busy = new Set();
      for (const cur of this.bufSources.values()) if (cur && cur.mediaId) busy.add(cur.mediaId);
      for (const id of Array.from(this.audioBuffers.keys())) {
        if (total + needSecs <= MAX_BUFFER_TOTAL_SEC) return true;
        if (id === keepId || busy.has(id)) continue;
        const buf = this.audioBuffers.get(id);
        total -= num(buf && buf.duration, 0);
        this.audioBuffers.delete(id);      /* 다음에 그 원본이 재생되면 다시 디코딩한다 */
      }
      return total + needSecs <= MAX_BUFFER_TOTAL_SEC;
    }

    /* 디코딩 실패 기록 — 일시적 실패(개수 한도·탭 전환)는 몇 초 뒤 한 번 더 시도한다(v58).
       영구 실패(240초 초과·해석 불가)는 두 번 시도한 뒤에는 포기하고 요소 경로로 둔다. */
    _markDecodeFailed(id) {
      const key = String(id || '');
      if (!key) return;
      const rec = this.bufferRetry.get(key) || { at: 0, tries: 0 };
      this.bufferRetry.set(key, { at: Date.now(), tries: num(rec.tries, 0) + 1 });
      this.bufferFailed.add(key);
    }

    /* 이 원본을 지금 다시 디코딩해도 되는가 — 실패 뒤 일정 시간이 지났고 시도 횟수가 남았을 때 */
    _retryDecode(id) {
      const rec = this.bufferRetry.get(id);
      if (!rec) return false;
      if (num(rec.tries, 0) >= DECODE_MAX_TRIES) return false;
      if (Date.now() - num(rec.at, 0) < DECODE_RETRY_MS) return false;
      this.bufferFailed.delete(id);
      return true;
    }

    /* 원본 파일의 오디오를 한 번만 디코딩해 둔다 (진행 중이면 같은 Promise, 실패는 기록) */
    _decodeBuffer(item) {
      const id = String((item && item.mediaId) || '');
      if (!id || this.audioBuffers.has(id)) return null;
      if (this.bufferFailed.has(id) && !this._retryDecode(id)) return null;
      if (this.bufferPending.has(id)) return this.bufferPending.get(id);
      const lib = SE.library && SE.library.get ? SE.library.get(id) : null;
      /* 저장된 파일이 없으면(IndexedDB 복원 프로젝트 등 lib.url 만) 그 URL 을 읽어 디코딩한다(v54) */
      const file = (lib && lib.file) || urlFile(lib);
      if (!file) return null;
      /* 아주 긴 파일은 RAM 을 지키려고 요소 경로로 둔다 (BGM 과 같은 규칙) —
         페이드는 요소 볼륨으로 근사하고, 소리가 통째로 비지는 않는다. */
      const secs = Math.max(num(item.sourceDuration, 0), num(lib && lib.duration, 0));
      if (secs > MAX_BUFFER_SEC) { this._markDecodeFailed(id); return null; }
      const gen = this.bufferGen;
      const job = decodeFile(file).then((buf) => {
        if (gen !== this.bufferGen) return null;      /* 캐시를 비운 뒤 늦게 끝난 결과는 버린다 */
        if (buf && buf.length && buf.duration <= MAX_BUFFER_SEC) {
          if (!this._makeRoom(num(buf.duration, 0), id)) { this._markDecodeFailed(id); return null; }
          this.audioBuffers.set(id, buf);
          this.bufferFailed.delete(id);
          this.bufferRetry.delete(id);
          return buf;
        }
        this._markDecodeFailed(id);
        return null;
      }).catch(() => {
        if (gen === this.bufferGen) this._markDecodeFailed(id);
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
        const list = SE.state.sortedAudioItems
          ? SE.state.sortedAudioItems(project, track)
          : SE.state.trackItems(project, track);
        for (let i = 0; i < list.length; i++) {
          const item = list[i];
          /* v66 — 디졸브 짝(앞·뒤)은 한 번만 계산해 쓴다 (매 프레임 정렬 반복 방지) */
          const nextGeo = (i + 1 < list.length && SE.state.audioDissolvePair)
            ? SE.state.audioDissolvePair(item, list[i + 1]) : null;
          const prevGeo = (i > 0 && SE.state.audioDissolvePair)
            ? SE.state.audioDissolvePair(list[i - 1], item) : null;
          const nb = (nextGeo || prevGeo) ? { next: nextGeo, prev: prevGeo } : null;
          if (!this._needsBuffer(item) && !nb) continue;
          const start = num(item.start, 0);
          const dur = SE.state.audioItemDuration ? SE.state.audioItemDuration(item) : num(item.duration, 0);
          /* 디졸브는 경계 앞뒤로 조금 더 일찍·늦게 울린다 */
          const lead = nb && nb.prev ? num(nb.prev.left, 0) : 0;
          const tail = nb && nb.next ? num(nb.next.right, 0) : 0;
          if (start - lead > t + 4 || start + dur + tail < t - 0.5) continue;
          this._decodeBuffer(item);
        }
      }
    }

    _stopBuffer(itemId) {
      const key = String(itemId || '');
      const cur = this.bufSources.get(key);
      if (!cur) return;
      this.bufSources.delete(key);
      try { cur.src.onended = null; } catch (e) { /* ignore */ }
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

       v58 반환값의 뜻을 바꿨다: **이번 프레임에 그 아이템의 소리를 버퍼 보이스가 실제로 내고
       있을 때만 true**. 예전에는 소리를 내지 못해도(보이스 생성 실패·이미 끝난 보이스·원본이
       짧아 커버하지 못하는 구간) true 를 돌려주었고, 호출한 쪽이 그 true 를 믿고 요소를 음소거해
       버려서 페이드가 걸린 아이템만 통째로 무음이 됐다. false 를 돌려주면 그 프레임은 요소 경로가
       소리를 낸다 — 페이드가 조금 둔해질지언정 무음이 되지는 않는다. */
    _syncBuffer(entry, ctx, master) {
      const item = entry.item;
      const mediaId = String(item.mediaId || '');
      const buf = this.audioBuffers.get(mediaId);
      if (!buf || !num(buf.duration, 0)) { this._stopBuffer(item.id); return false; }
      this._touchBuffer(mediaId);   /* 지금 쓰는 원본은 LRU 뒤로 */
      const S = SE.state || {};
      const trimStart = num(item.trimStart, 0);
      const itemDur = Math.max(0.05, S.audioItemDuration ? S.audioItemDuration(item) : num(item.duration, 0));
      const trimEnd = Math.max(trimStart + 0.05, num(item.trimEnd, trimStart + itemDur));
      /* v66 — 디졸브 크로스페이드 창에서는 블록 밖(앞머리·꼬리)도 원본 여유만큼 읽는다 */
      const srcOpts = entry.sourceOpts || null;
      const want = S.audioItemSourceAt ? S.audioItemSourceAt(item, entry.local, srcOpts) : trimStart + num(entry.local, 0);
      const rate = clamp(num(item.speed, 1), 0.25, 4);   /* 클립 속도(playbackRate) 반영 */
      const audible = S.trackAudible ? S.trackAudible(this.project, entry.track) : true;
      /* 페이드 인/아웃은 블록 안 시간으로 계산한다 — 디졸브로 블록을 벗어난 구간은 1 */
      const localForFade = clamp(num(entry.local, 0), 0, itemDur);
      const dg = entry.dissolve ? clamp(num(entry.dissolve.gain, 1), 0, 1) : 1;
      const gain = clamp(master * clamp(num(item.volume, 0.8), 0, 3) * this.fade(item, localForFade)
        * dg * (item.muted ? 0 : 1) * (audible ? 1 : 0), 0, 1);
      const loop = !!(item.loop && itemDur > (trimEnd - trimStart) + 0.05);
      const bufDur = Math.max(0, num(buf.duration, 0));
      const now = Number(ctx.currentTime) || 0;
      /* v65 — 원본 구간이 끝난 꼬리에서는 버퍼 보이스를 계속 걸지 않는다. 전에는 재생 위치가
         trimEnd 에 묶인 채 보이스만 계속 흘러 1초마다 trimEnd 로 되감기는 소리가 났다.
         v66 — 디졸브 크로스페이드를 위해 꼬리 여유를 더는 읽는 구간(entry.local > 블록 길이)은 예외. */
      const outsideBlock = num(entry.local, 0) > itemDur - 1e-6 || num(entry.local, 0) < 0;
      if (!(outsideBlock && srcOpts) && this._inTail(item, entry.local)) { this._stopBuffer(item.id); return false; }
      /* 소리를 내야 하는 상태인가 — 페이드 인 시작(gain 0)과 음소거를 구분한다.
         페이드 인 시작에도 보이스를 걸어 두어야 GainNode 가 0 에서 올라오며 소리가 이어진다. */
      const intent = !item.muted && audible && master > 0.0001 && clamp(num(item.volume, 0.8), 0, 3) > 0.0001;
      /* v66 — 디졸브 창의 0 게인(앞 블록 끝·뒤 블록 시작)도 '소리 낼 의도'다. 보이스를 걸어 두지
         않으면 그 프레임에 요소 경로로 빠져 크로스페이드가 끊긴다. */
      const keepVoice = intent && (dg > 0.0001 || !!(entry.dissolve && entry.dissolve.role));
      /* 원본 버퍼가 요구 위치를 덮지 못한다(짧은 오디오 트랙·잘린 원본·원본보다 길게 늘인 블록).
         예전에는 at 을 버퍼 끝으로 잘라 걸어 두고 '재생 중'으로 간주해, 걸자마자 끝난 보이스를
         계속 살아 있는 것으로 보고 요소까지 세워 그 아이템이 통째로 무음이 됐다(v58).
         이 구간은 버퍼로 낼 수 없으니 요소 경로에 맡긴다 — 요소가 없으면 그냥 무음이 아니라
         아래 sync() 의 요소 경로가 원본을 직접 재생한다. */
      if (!loop && want > bufDur - BUFFER_END_EPS) { this._stopBuffer(item.id); return false; }
      let cur = this.bufSources.get(item.id);
      let fresh = false;   /* 이번 프레임에 새로 건 보이스인가 — 0→gain 마이크로 페이드(v65) */
      if (cur && (cur.mediaId !== mediaId || Math.abs((cur.rate || 1) - rate) > 0.001)) { this._stopBuffer(item.id); cur = null; }
      /* 보이스를 걸어 두었지만 이미 끝났다(짧은 원본·반복 아님) → 없는 것으로 보고 다시 건다 */
      if (cur && !cur.loop) {
        const playedEnd = num(cur.offset, 0) + ((now - num(cur.startedAt, 0)) * (cur.rate || 1));
        if (cur.ended || playedEnd > bufDur + 0.05) { this._stopBuffer(item.id); cur = null; }
      }
      /* 일시정지 중에는 보이스를 들고 있지 않는다 — 요소 경로가 멈춰 선 상태로 남아야
         다음 재생에서 소리가 바로 나는 경로(요소)를 막지 않는다. */
      if (!this._playing) { this._stopBuffer(item.id); return false; }
      if (cur) {
        /* 지금 흘러야 할 위치와 실제 재생 위치의 차이 — 크게 벌어졌으면 다시 건다.
           재생 중 임계치 1.0초 — 0.1~0.3초 수준의 잔차로 stop/start 를 반복하면 소리가 끊긴다. */
        const mod = (v, m) => ((v % m) + m) % m;
        let played = cur.offset + (now - cur.startedAt) * (cur.rate || 1);
        let target = want;
        if (cur.loop) {
          const len = Math.max(0.05, cur.loopEnd - cur.loopStart);
          played = cur.loopStart + mod(played - cur.loopStart, len);
          target = cur.loopStart + mod(target - cur.loopStart, len);
        }
        const drift = played - target;
        if (Math.abs(drift) > DRIFT_RESTART_SEC) {
          this._stopBuffer(item.id);
          cur = null;
        }
      }
      if (!cur) {
        /* 음소거·볼륨 0 처럼 '소리를 낼 의도가 없는' 아이템은 보이스를 걸지 않는다 */
        if (!(gain > 0.0001 || keepVoice)) { this._stopBuffer(item.id); return false; }
        let src = null;
        let node = null;
        try {
          src = ctx.createBufferSource();
          src.buffer = buf;
          if (src.playbackRate) src.playbackRate.value = rate;
          if (loop) { src.loop = true; src.loopStart = trimStart; src.loopEnd = trimEnd; }
          node = ctx.createGain();
          /* v65 — 새 보이스는 0 에서 시작해 시작 시각부터 8ms 마이크로 페이드로 gain 까지 올라간다.
             전에는 보이스가 걸리는 순간 gain 이 곧바로 목표값이라 파형이 0→gain 으로 튀어 '툭' 소리가 났다
             (특히 페이드 없는 블록을 시크·반복 재생할 때). */
          node.gain.value = 0;
          src.connect(node);
          node.connect(ctx.destination);
          const at = clamp(want, 0, Math.max(0, bufDur - 0.01));
          const when = now + 0.01;
          /* 재생이 끝난 것을 보이스 스스로 알려 준다 — 짧은 원본이면 다음 프레임에 다시 건다 */
          src.onended = () => {
            const live = this.bufSources.get(item.id);
            if (live && live.src === src) live.ended = true;
          };
          src.start(when, at);
          cur = { src, gain: node, mediaId, startedAt: when, offset: want, rate, loop, loopStart: trimStart, loopEnd: trimEnd, ended: false };
          this.bufSources.set(item.id, cur);
          fresh = true;
        } catch (e) {
          /* 보이스를 걸지 못했다 — 이 원본은 다시 시도하지 않고 요소 경로로 소리를 낸다.
             여기서 true 를 돌려주면 요소까지 세워져 그 아이템이 통째로 무음이 된다(v58). */
          try { if (src) src.disconnect(); } catch (e2) { /* ignore */ }
          try { if (node) node.disconnect(); } catch (e2) { /* ignore */ }
          this._markDecodeFailed(mediaId);
          this._stopBuffer(item.id);
          return false;
        }
      }
      if (!cur) return false;
      try {
        const g = cur.gain.gain;
        /* 새 보이스는 시작 시각(when)부터, 이미 달리고 있던 보이스는 지금부터 목표 gain 으로 부드럽게 */
        const at2 = fresh ? cur.startedAt : now;
        if (g.setTargetAtTime) g.setTargetAtTime(gain, at2, 0.008);
        else g.value = gain;
      } catch (e) { /* ignore */ }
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
        this.bufferRetry.delete(id);
        this.bufferPending.delete(id);
        this.lastSeekAt.delete(id);   /* 재시크 쿨다운 기록도 같이 비운다 */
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
      /* v69 — '더킹' 을 켠 오디오 블록은 말소리 구간에서 줄인다 */
      if (item && item.duck && SE.ducking && this.project) {
        g *= SE.ducking.gainAt(SE.ducking.ensure(this.project), num(item.start, 0) + num(local, 0));
      }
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
        /* v66 — 디졸브가 걸린 블록(앞·뒤 어느 쪽이든)은 버퍼 경로로 통일한다 */
        const needsBuf = this._needsBuffer(entry.item) || !!entry.dissolve;
        if (!bctx || !needsBuf || this.bufferFailed.has(id)) elementIds.add(id);
        /* 지금 이 프레임의 위치가 버퍼 밖이면(짧은 원본·잘린 원본의 꼬리) 이 원본은 요소가 내야 한다.
           그때는 공용 요소를 세우지 않아야 다른 블록·같은 블록의 꼬리 소리가 함께 죽지 않는다(v58). */
        const buf = bctx && needsBuf ? this.audioBuffers.get(id) : null;
        if (buf && !this.bufferFailed.has(id)) {
          const trimStart = num(entry.item.trimStart, 0);
          const trimEnd = num(entry.item.trimEnd, trimStart);
          const itemDur = (SE.state && SE.state.audioItemDuration)
            ? SE.state.audioItemDuration(entry.item) : num(entry.item.duration, 0);
          const loop = !!(entry.item.loop && (trimEnd - trimStart) > 0 && itemDur > (trimEnd - trimStart) + 0.05);
          const want = (SE.state && SE.state.audioItemSourceAt)
            ? SE.state.audioItemSourceAt(entry.item, entry.local, entry.sourceOpts) : trimStart + num(entry.local, 0);
          const outside = num(entry.local, 0) > itemDur - 1e-6 || num(entry.local, 0) < 0;
          if ((!loop && want > num(buf.duration, 0) - BUFFER_END_EPS) && !(outside && entry.sourceOpts)) elementIds.add(id);
        }
      }
      for (const entry of active) {
        const item = entry.item;
        const mediaKey = String(item.mediaId || '');
        /* v65 — 원본 구간이 끝난 꼬리(원본보다 길게 늘어진 블록의 뒷부분)에서는 소리를 내지 않는다.
           여기서 continue 하면 보이스는 아래 정리 루프가 멈추고, 이 원본을 이 프레임에 쓰는 다른 블록이
           없으면 요소도 마지막 정리 루프가 조용히 세운다. 같은 원본을 쓰는 다른 블록이 있으면 건드리지 않는다.
           v66 — 디졸브로 블록 앞·뒤 여유를 읽는 프레임(entry.local 이 블록 밖)은 예외. */
        const outsideBlock = num(entry.local, 0) > this._itemDur(entry.item) - 1e-6 || num(entry.local, 0) < 0;
        if (!(outsideBlock && entry.sourceOpts) && this._inTail(item, entry.local)) continue;
        const needsBuf = this._needsBuffer(item) || !!entry.dissolve;
        /* 페이드가 걸린 순수 오디오 — 원본 AudioBuffer 를 WebAudio 로 직접 재생 (iOS 볼륨 제약 회피) */
        if (bctx && needsBuf && !elementIds.has(mediaKey)) {
          if (this.audioBuffers.has(mediaKey)) {
            if (this._syncBuffer(entry, bctx, master)) {
              buffered.add(item.id);
              this._silenceElement(item.mediaId);
              continue;
            }
          } else {
            /* 디코딩 중 — 요소를 끄지 말고 <video>/<audio> 로 먼저 재생한다.
               디코딩이 끝나 audioBuffers 에 들어오고 _syncBuffer 가 성공한 뒤에만 요소를 세운다
               (예전에는 디코딩하는 동안 요소를 세워 두어 그 사이 소리가 통째로 비었다). */
            this._decodeBuffer(item);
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
        const localForFade = clamp(num(entry.local, 0), 0, this._itemDur(item));
        const dg = entry.dissolve ? clamp(num(entry.dissolve.gain, 1), 0, 1) : 1;
        const gain = master * clamp(num(item.volume, 0.8), 0, 3) * this.fade(item, localForFade) * dg
          * (item.muted ? 0 : 1) * (audible ? 1 : 0);
        /* 소리 낼 '의도' — 페이드 인 시작(gain 0)은 무음이 아니라 작은 소리다.
           muted 는 의도(음소거·볼륨 0·트랙/마스터 음소거)로만 정하고, 페이드는 volume 으로 만든다
           (플레이어의 _audible 과 같은 규칙). */
        const intent = !item.muted && audible && master > 0.0001
          && clamp(num(item.volume, 0.8), 0, 3) > 0.001;
        const at = SE.state.audioItemSourceAt(item, entry.local, entry.sourceOpts);
        const dur = Number.isFinite(el.duration) ? el.duration : 0;
        const target = dur > 0 ? Math.min(at, Math.max(0, dur - 0.03)) : at;
        const drift = Math.abs((el.currentTime || 0) - target);
        /* v65 — 재생 중 드리프트 임계치 0.28 → 0.65초, 같은 원본 요소에 1.2초 재시크 쿨다운.
           디코딩 중인 요소의 currentTime 을 0.28초마다 덮어쓰면 iOS 가 디코더·오디오 파이프라인을
           계속 새로 세워 소리가 뚝뚝 끊긴다.
           · 방금 멈춰 있던 요소(el.paused)는 시작 위치부터 0.03초 안으로 맞춘다 — 재생을 다시 걸 때는
             어긋남의 크기와 상관없이 자리를 잡아야 한다(이미 맞아 있으면 쓰지 않는다).
           · 1초 넘게 벌어진 진짜 시크와 일시정지·스크럽 중(!playing)도 쿨다운을 기다리지 않는다. */
        const pausedBefore = !!el.paused;
        const limit = pausedBefore ? 0.03 : (playing ? SEEK_DRIFT_PLAYING : SEEK_DRIFT_PAUSED);
        if (drift > limit) {
          const stamped = this.lastSeekAt.get(mediaKey) || 0;
          const urgent = !playing || pausedBefore || drift > SEEK_BIG_JUMP;
          if (urgent || this._now() - stamped >= SEEK_COOLDOWN_MS) {
            try {
              el.currentTime = target;
              this.lastSeekAt.set(mediaKey, this._now());
            } catch (e) { /* 메타데이터 전 */ }
          }
        }
        /* 요소 경로에는 WebAudio 라우팅(createMediaElementSource)을 걸지 않는다 —
           iOS Safari 에서 <audio src="blob:"> 를 라우팅하면 소리가 통째로 무음이 된다(v53).
           페이드가 필요한 아이템은 위 _needsBuffer 가 버퍼+GainNode 로 맡고, 여기 남는
           요소 경로는 디코딩 전·디코딩 실패·아주 긴 파일·내보내기뿐이다(볼륨은 요소 값으로 근사).

           시작 순서: muted 는 의도로만 정한다. 예전에는 gain 이 0 인 페이드 인 시작을 muted 로
           띄운 뒤 풀었는데, iOS 는 재생 중 unmute 를 늦게 먹거나 무시해 페이드 구간이 통째로
           무음이 됐다. 지금은 의도가 있으면 처음부터 unmuted 로 재생하고 volume 만 0 에서 올린다. */
        /* 요소 경로 폴백 — 페이드 인 시작에도 volume 을 0 으로 먼저 쓰지 않는다(v54).
           intent(소리 낼 의도)가 있으면 처음부터 unmuted 로, 페이드 곡선 값 그대로 재생을 건다.
           0 을 먼저 쓰고 play() 뒤에 되돌리면 그 되돌림이 늦게/무시되는 기기에서 페이드 구간이
           통째로 무음이된다 — 버퍼+GainNode 로 갈아탈 때까지 소리를 유지한다. */
        const g = clamp(gain, 0, 1);
        const elemGain = this.mixControlled ? 1 : g;
        try { setElementGain(el, intent ? elemGain : 0); } catch (e) { /* ignore */ }
        el.volume = intent ? elemGain : 0;
        el.muted = !intent;
        if (Math.abs((el.playbackRate || 1) - 1) > 0.005) el.playbackRate = 1;
        if (playing) {
          if (el.paused) {
            const pr = el.play();
            if (pr && pr.catch) pr.catch(() => {
              /* 자동재생 정책이 막았다 — 무음 재생으로 깨우고 다음 프레임에 언뮤트한다 */
              try { el.muted = true; el.play(); } catch (e) { /* ignore */ }
            });
          } else if (el.muted && intent) {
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

  /* v53: createMediaElementSource 로 요소를 WebAudio 에 붙이던 '간단 GainNode' 경로는 없앴다.
     iOS Safari 는 <audio src="blob:"> 를 라우팅하면 소리가 통째로 무음이 되고(페이드 트랙 무음의
     원인), <video> 는 버벅인다. 페이드는 TrackMixer._needsBuffer → AudioBuffer + GainNode 가
     맡고, 요소 경로에는 그래프를 걸지 않는다. 음성 변조·노이즈 감소(ensureGainChain)만 남는다. */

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

  /* ---------------------------------------------------------------- v62 비디오 클립 목소리 */
  /* V1·V2 비디오 클립에 붙은 소리를 WebAudio 버퍼로 낸다 — **볼륨 100% 초과(최대 300% = +9.5dB)나
     음성 보정(speech)** 일 때만 쓴다.

     <video>/<audio>.volume 은 1.0 이 상한이라 요소 경로로는 100% 를 넘는 증폭을 낼 수 없다
     (사용자 제보: "볼륨 키우는 게 프리뷰에선 확인이 안 돼"). 그런 클립만 원본 오디오를 한 번 디코딩해
     AudioBufferSourceNode → GainNode(→ highpass+compressor) 로 재생하고 <video> 는 무음으로 둔다.
     createMediaElementSource 는 쓰지 않는다 — iOS Safari 에서 버벅임·무음의 원인이었다(v53).
     모든 클립을 디코딩하지 않는다(그 경로는 iPhone 메모리를 폭주시켰다, v51→v52). */
  const CLIP_VOICE_MAX_SEC = 180;   /* 이보다 긴 원본은 요소 경로로 둔다 (RAM 보호 — 볼륨은 100% 로) */
  /* v66 — 페이드가 걸린 V1·V2 클립도 버퍼 목소리를 쓰게 되면서 동시에 풀어 두는 원본이 늘었다.
     디코딩해 둔 총 길이가 이 상한을 넘으면 지금 울리지 않는 오래된 원본부터 걷어낸다(iPhone RAM 보호). */
  const CLIP_VOICE_TOTAL_SEC = 300;

  class ClipVoiceMixer {
    constructor() {
      this.voices = new Map();    /* key → { src, gain, hp, comp, mediaId, startedAt, offset, rate } */
      this.buffers = new Map();   /* mediaId → AudioBuffer */
      this.pending = new Map();
      this.failed = new Set();
      this.gen = 0;
    }

    ctx() {
      if (!SE.sfx || typeof SE.sfx.sharedContext !== 'function') return null;
      let c = null;
      try { c = SE.sfx.sharedContext(); } catch (e) { c = null; }
      return (c && c.state === 'running') ? c : null;
    }

    /* 이 원본을 버퍼 목소리로 낼 수 있는가. 준비 중이면 디코딩을 걸어 두고 false 를 돌려준다
       (호출하는 쪽은 false 면 <video> 요소로 소리를 낸다 — 무음이 되지 않는다). */
    ready(mediaId, sourceDuration) {
      const id = String(mediaId || '');
      if (!id) return false;
      if (!this.ctx()) return false;
      if (this.buffers.has(id)) return true;
      if (this.failed.has(id)) return false;
      this._decode(id, sourceDuration);
      return false;
    }

    /* 디코딩해 둔 총 길이 상한 — 넘치면 지금 울리지 않는 가장 오래된 원본부터 버린다 */
    _makeRoom(needSecs, keepId) {
      let total = 0;
      for (const b of this.buffers.values()) total += num(b && b.duration, 0);
      if (total + needSecs <= CLIP_VOICE_TOTAL_SEC) return true;
      const busy = new Set();
      for (const v of this.voices.values()) if (v && v.mediaId) busy.add(v.mediaId);
      for (const id of Array.from(this.buffers.keys())) {
        if (total + needSecs <= CLIP_VOICE_TOTAL_SEC) return true;
        if (id === keepId || busy.has(id)) continue;
        const buf = this.buffers.get(id);
        total -= num(buf && buf.duration, 0);
        this.buffers.delete(id);      /* 다음에 그 클립이 울리면 다시 디코딩한다 */
      }
      return total + needSecs <= CLIP_VOICE_TOTAL_SEC;
    }

    _decode(id, sourceDuration) {
      if (this.pending.has(id) || this.buffers.has(id) || this.failed.has(id)) return;
      const ctx = this.ctx();
      if (!ctx || !SE.library || !SE.library.get) return;
      const lib = SE.library.get(id);
      const file = (lib && lib.file) || urlFile(lib);
      if (!file) return;
      const secs = Math.max(num(sourceDuration, 0), num(lib && lib.duration, 0));
      if (secs > CLIP_VOICE_MAX_SEC) { this.failed.add(id); return; }
      const gen = this.gen;
      const job = decodeFile(file).then((buf) => {
        if (gen !== this.gen) return null;
        if (buf && buf.length && num(buf.duration, 0) > 0.02) {
          if (!this._makeRoom(num(buf.duration, 0), id)) { this.failed.add(id); return null; }
          this.buffers.set(id, buf);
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
    }

    stop(key) {
      const cur = this.voices.get(String(key || ''));
      if (!cur) return;
      this.voices.delete(String(key || ''));
      try { cur.src.onended = null; } catch (e) { /* ignore */ }
      try { cur.src.stop(); } catch (e) { /* 이미 끝났다 */ }
      [cur.src, cur.hp, cur.comp, cur.gain].forEach((n) => { try { if (n) n.disconnect(); } catch (e) { /* ignore */ } });
    }

    stopAll() { Array.from(this.voices.keys()).forEach((k) => this.stop(k)); }

    /* 원본이 바뀌었을 때 — 디코딩해 둔 버퍼를 걷어낸다 */
    clearBuffers(mediaId) {
      if (mediaId === undefined) {
        this.gen += 1;
        this.buffers.clear(); this.pending.clear(); this.failed.clear();
        this.stopAll();
        return;
      }
      const id = String(mediaId || '');
      this.buffers.delete(id); this.failed.delete(id); this.pending.delete(id);
      Array.from(this.voices.entries()).forEach(([k, v]) => { if (v.mediaId === id) this.stop(k); });
    }

    /* 이번 프레임에 소리를 내야 하는 클립들 → 실제로 소리를 내고 있는 key 의 Set
       list: [{ key, mediaId, at(미디어 시각), rate, gain, speech, intent }]
       intent — 소리를 낼 의도(음소거 아님). 페이드 인 시작처럼 gain 이 0 이어도 의도가 있으면
       보이스를 0 에서 걸어 두고 부드럽게 올린다(v66). 아니면 그 프레임에 요소 경로로 빠져
       <video> 가 잠깐 풀볼륨으로 새어 나온다. */
    syncAll(list, playing) {
      const live = new Set();
      const items = Array.isArray(list) ? list : [];
      const ctx = this.ctx();
      if (!ctx || !playing) { this.stopAll(); return live; }
      const now = Number(ctx.currentTime) || 0;
      for (const it of items) {
        const key = String(it.key || '');
        const id = String(it.mediaId || '');
        const buf = this.buffers.get(id);
        if (!key || !buf || !num(buf.duration, 0)) continue;
        const dur = num(buf.duration, 0);
        const rate = clamp(num(it.rate, 1), 0.25, 4);
        const want = clamp(num(it.at, 0), 0, Math.max(0, dur - 0.01));
        const gain = clamp(num(it.gain, 0), 0, 4);
        const intent = it.intent === undefined ? true : !!it.intent;
        let cur = this.voices.get(key);
        if (cur && (cur.mediaId !== id || Math.abs(cur.rate - rate) > 0.001)) { this.stop(key); cur = null; }
        if (cur) {
          const played = cur.offset + (now - cur.startedAt) * cur.rate;
          /* v66 — 재시크 임계치 0.25 → 0.65초. 페이드 인·디졸브 중 0.25초 오차마다 보이스를
             다시 걸면 매번 파형이 0 에서 다시 시작해 튄다. */
          if (played > dur + 0.02 || Math.abs(played - want) > 0.65) { this.stop(key); cur = null; }
        }
        if (!cur) {
          if (!(gain > 0.0001 || intent)) continue;   /* 소리를 낼 의도가 없다 — 보이스를 걸지 않는다 */
          let src = null, node = null, hp = null, comp = null;
          try {
            src = ctx.createBufferSource();
            src.buffer = buf;
            if (src.playbackRate) src.playbackRate.value = rate;
            node = ctx.createGain();
            /* v66 — 새 보이스는 0 에서 시작해 setTargetAtTime 으로 목표 gain 까지 올라간다.
               페이드 인 시작(gain 0)도 이 경로로 걸어 두어야 <video> 가 풀볼륨으로 새지 않는다. */
            node.gain.value = 0;
            if (it.speech) {
              /* 음성 보정 — 저역 웅웅(highpass 90Hz) 컷 + 컴프레서로 작은 말소리를 끌어올린다
                 (FFmpeg 쪽 highpass=f=90 + acompressor 와 같은 방향) */
              hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 90;
              comp = ctx.createDynamicsCompressor();
              comp.threshold.value = -20; comp.knee.value = 12; comp.ratio.value = 3;
              comp.attack.value = 0.01; comp.release.value = 0.2;
              src.connect(hp); hp.connect(comp); comp.connect(node);
            } else {
              src.connect(node);
            }
            node.connect(ctx.destination);
            const when = now + 0.008;
            src.start(when, want);
            cur = { src, gain: node, hp, comp, mediaId: id, startedAt: when, offset: want, rate };
            this.voices.set(key, cur);
          } catch (e) {
            try { if (src) src.disconnect(); } catch (e2) { /* ignore */ }
            try { if (node) node.disconnect(); } catch (e2) { /* ignore */ }
            this.failed.add(id);
            continue;
          }
        }
        try {
          const g = cur.gain.gain;
          if (g.setTargetAtTime) g.setTargetAtTime(gain, now, 0.008);
          else g.value = gain;
        } catch (e) { /* ignore */ }
        live.add(key);
      }
      Array.from(this.voices.keys()).forEach((k) => { if (!live.has(k)) this.stop(k); });
      return live;
    }

    /* 진단 — 지금 살아 있는 보이스의 GainNode 값(테스트·기기 확인용) */
    state() {
      return Array.from(this.voices.entries()).map(([key, v]) => ({
        key, mediaId: v.mediaId,
        gain: v.gain && v.gain.gain ? Number(v.gain.gain.value) : null,
        rate: v.rate, offset: v.offset,
      }));
    }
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
        if (g) g.gain.value = clamp(value, 0, 4);
      },
      setAudioGain(id, value) {
        const g = audioGains.get(id);
        if (g) g.gain.value = clamp(value, 0, 4);
      },
      setBgmGain(value) { if (bgmGain) bgmGain.gain.value = clamp(value, 0, 4); },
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
    BgmController, TrackMixer, ClipVoiceMixer, createExportMix, voiceApply, ensureGainChain,
    setElementGain, elementContextState,
  };
})(window);
