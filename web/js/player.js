/* ============================================================
   player.js — 멀티 클립 재생 엔진
   결과 타임라인(out) 시각을 기준으로 재생한다.
     · 마스터 클록: requestAnimationFrame + performance.now (사진 클립도 자연스럽게)
     · 활성 클립의 <video> 는 playbackRate(클립 속도)·currentTime 으로 동기화
     · 전환 구간에서는 두 클립을 동시에 재생하고 소리를 크로스페이드
     · 페이드 인/아웃 · 음성 프리셋 · 노이즈 감소 · 효과음 재생
     · 프리즈 프레임(정지 클립) · PIP 영상 오버레이 동기화
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});
  const S = SE.state;

  function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

  /* 볼륨·요소 키: 클립마다 고유한 아이디(같은 원본을 여러 번 써도 구분) */
  function clipKey(clip) { return (clip && (clip.id || clip.mediaId)) || ''; }

  /* 경계 10ms 마이크로 페이드 — 클립 시작·끝에서 volume 이 0↔1 로 직각 점프하며
     나는 '틱/팝' 을 막는다. 단, 연속 컷 체인 내부 경계(같은 <video> 를 이어 쓰는 곳)는
     소리가 끊기지 않게 감쇠를 생략한다. */
  const MICRO_FADE = 0.01;
  const PREROLL_WINDOW = 1.0;   /* 다음 클립을 미리 준비하기 시작하는 남은 재생 시간 */
  const PREROLL_WARM = 0.12;    /* 이만큼 남으면 muted 로 미리 재생해 디코딩·오디오 스타트를 데운다 */

  /* 페이드 인/아웃 계수 (로컬 시간 기준) */
  function fadeFactor(clip, local) {
    if (!clip) return 1;
    const dur = S.clipDuration(clip);
    let g = 1;
    if (clip.fadeIn > 0) g = Math.min(g, clamp(local / clip.fadeIn, 0, 1));
    if (clip.fadeOut > 0) g = Math.min(g, clamp((dur - local) / clip.fadeOut, 0, 1));
    const edge = S.seamlessEdge ? S.seamlessEdge(clip) : null;
    if (!(edge && edge.start) && local < MICRO_FADE) {
      g = Math.min(g, clamp(local / MICRO_FADE, 0, 1));
    }
    if (!(edge && edge.end) && dur - local < MICRO_FADE) {
      g = Math.min(g, clamp((dur - local) / MICRO_FADE, 0, 1));
    }
    return g;
  }

  class Player {
    constructor(getProject, getSource, onChange) {
      this.getProject = getProject;
      this.getSource = getSource || function () { return null; };
      this.getPipSource = getSource;
      this.onChange = onChange || function () {};
      this.t = 0;
      this.playing = false;
      this.shuttleRate = 1;
      this.loop = false;
      this.bgm = null;
      this.sfx = null;
      this.mixer = null;
      this._raf = null;
      this._last = 0;
      this._bound = new WeakSet();
      /* 지금 이 플레이어가 붙잡고 있는 <video> — 활성·전환·프리롤·레이어·PIP 만.
         (예전에는 매 프레임 프로젝트의 모든 클립 요소를 훑어 pause 했는데, 그것이
          클립마다 <video> 를 만들어 2분+ 프로젝트에서 디코더를 수십 개 띄웠다) */
      this._live = new Set();
      this._used = new Set();
      this._gainCtx = { master: 1, trackGain: 1 };
      this._lastClipIndex = -1;
      this.onClipIndex = null;      /* 활성 V1 클립이 바뀔 때 ui 가 붙잡는 콜백(요소 정리) */
      this.playBlocked = '';        /* 마지막 play() 거부 사유(자동재생 정책 등) */
      this._loop = this._loop.bind(this);
    }

    setBgm(ctrl) { this.bgm = ctrl || null; }
    setSfx(ctrl) { this.sfx = ctrl || null; }
    setMixer(ctrl) { this.mixer = ctrl || null; }
    setPipSource(fn) { this.getPipSource = fn || this.getSource; }
    /* 지금 플레이어가 붙잡고 있는 요소들 — 미디어 라이브러리가 슬롯을 정리할 때 보호한다 */
    liveElements() { return this._live; }

    duration() { return S.duration(this.getProject()); }
    currentTime() { return this.t; }
    segments() { return this.getProject().clips || []; }

    _project() { return this.getProject(); }

    map(t) { return S.mapOutputTime(this.getProject(), t); }

    /* ---------- 이동 ---------- */
    seek(t) {
      const total = this.duration();
      this.t = clamp(t, 0, Math.max(0, total));
      this.sync(true);
      this.onChange(this.t);
    }

    seekClipLocal(index, local) {
      const tl = S.timeline(this.getProject());
      const it = tl.items[clamp(index, 0, tl.items.length - 1)];
      if (!it) return;
      this.seek(it.outStart + clamp(local, 0, it.dur));
    }

    /* ---------- 재생 ---------- */
    play() {
      const total = this.duration();
      if (!total) return;
      this.shuttleRate = 1;
      if (this.t >= total - 0.03) this.seek(0);
      this.playing = true;
      this._last = 0;
      this.sync(false);
      this._startLoop();
      this.onChange(this.t);
    }

    setShuttle(rate) {
      const total = this.duration();
      if (!total || !rate) { this.pause(); return; }
      this.shuttleRate = clamp(Number(rate) || 1, -4, 4);
      if (this.shuttleRate > 0 && this.t >= total - 0.03) this.t = 0;
      if (this.shuttleRate < 0 && this.t <= 0.03) this.t = total;
      this.playing = true;
      this._last = 0;
      this.sync(false);
      this._startLoop();
      this.onChange(this.t);
    }

    pause() {
      this.playing = false;
      this.shuttleRate = 1;
      this._stopLoop();
      this.sync(true);
      if (this.bgm) this.bgm.pause();
      if (this.mixer) this.mixer.pause();
      if (this.sfx) this.sfx.stopAll();
      this.onChange(this.t);
    }

    toggle() { this.playing ? this.pause() : this.play(); }

    /* ---------- 클립 요소 동기화 ---------- */
    _bind(el) {
      if (!el || this._bound.has(el)) return;
      this._bound.add(el);
      const redraw = () => { if (!this.playing) this.onChange(this.t); };
      ['seeked', 'loadeddata', 'canplay', 'pause'].forEach(ev => el.addEventListener(ev, redraw));
    }

    /* 클립별 소리 크기: 마스터 × 클립 볼륨 × 페이드 (전환 중이면 크로스페이드)
       키는 클립 아이디 — 같은 원본(mediaId)을 쓰는 두 클립이 서로의 볼륨을 덮어쓰지 않는다. */
    gains(map) {
      const p = this._project();
      /* 마이크로 페이드가 연속 컷 경계를 알 수 있도록 체인 판단을 최신으로 둔다 */
      if (S.seamlessInfo) S.seamlessInfo(p);
      const master = p.audio.muted ? 0 : clamp(p.audio.volume, 0, 1);
      const out = new Map();
      if (!map || !map.clip) { this._gainCtx = { master, trackGain: 1 }; return out; }
      const v1 = S.tracksOf ? S.tracksOf(p, 'video').find(tr => tr.legacy === 'clips') : null;
      const trackGain = (S.videoTrackGain && v1) ? S.videoTrackGain(p, v1) : 1;
      this._gainCtx = { master, trackGain };
      const fadeA = fadeFactor(map.clip, map.local) * trackGain;
      const baseA = map.clip.muted ? 0 : clamp(map.clip.volume, 0, 1);
      if (map.transition && map.transition.type !== 'none') {
        const pr = clamp(map.transition.progress, 0, 1);
        out.set(clipKey(map.clip), master * baseA * (1 - pr) * fadeA);
        const nb = map.transition.nextClip;
        out.set(clipKey(nb), master * trackGain * (nb.muted ? 0 : clamp(nb.volume, 0, 1)) * pr * fadeFactor(nb, map.transition.nextLocal));
      } else {
        out.set(clipKey(map.clip), master * baseA * fadeA);
      }
      return out;
    }

    /* t 위치의 재생 상태를 모든 요소에 반영한다 */
    sync(scrubbing) {
      const p = this._project();
      /* 연속 컷 체인·마이크로 페이드 판단을 먼저 갱신한다 (fadeFactor 가 같은 프레임에서 읽는다) */
      if (S.seamlessInfo) S.seamlessInfo(p);
      const map = this.map(this.t);
      const playing = this.playing;
      const gains = this.gains(map);

      const used = this._used;
      used.clear();
      const ctx = this._gainCtx || { master: 1, trackGain: 1 };
      let freezeEl = null;
      if (map.clip && map.clip.mediaId) {
        const el = this.getSource(map.clip);
        if (el && map.clip.kind !== 'image') used.add(el);
        if (el && map.clip.kind === 'freeze') freezeEl = el;
      }
      let nextEl = null;
      if (map.transition && map.transition.type !== 'none' && map.transition.nextClip.mediaId
        && map.transition.nextClip.kind !== 'image') {
        nextEl = this.getSource(map.transition.nextClip);
        if (nextEl) used.add(nextEl);
      }

      /* 활성 클립 */
      if (map.clip && map.clip.mediaId && map.clip.kind !== 'image') {
        const el = this.getSource(map.clip);
        const g = gains.has(clipKey(map.clip)) ? gains.get(clipKey(map.clip)) : 0;
        const hear = this._audible(map.clip, ctx.trackGain);
        if (map.clip.kind === 'freeze') this._applyFreeze(el, map.clip, g, hear);
        else this._apply(el, map.clip, this._sourceAt(map.clip, map.srcTime), playing, g, scrubbing, hear);
      }
      /* 들어오는 클립 (전환) */
      if (nextEl && map.transition) {
        const nc = map.transition.nextClip;
        const g = gains.has(clipKey(nc)) ? gains.get(clipKey(nc)) : 0;
        const hear = this._audible(nc, ctx.trackGain);
        if (nc.kind === 'freeze') this._applyFreeze(nextEl, nc, g, hear);
        else this._apply(nextEl, nc, this._sourceAt(nc, map.transition.nextSrcTime), playing, g, scrubbing, hear);
      }
      /* 다음 V1 클립 프리롤 — 비연속 경계에서 <video> 를 갈아타기 전에 시점·속도를 맞춰 둔다 */
      this._prerollNext(p, map, playing, used);

      /* 자유 비디오 트랙(V2, V3…) — 활성 레이어만 재생하고 나머지는 멈춘다 */
      const layers = S.videoLayers ? S.videoLayers(p, this.t) : [];
      for (const layer of layers) {
        const item = layer.item;
        if (!item || !item.mediaId) continue;
        const el = this.getSource(item);
        if (!el) continue;
        used.add(el);
        const trackGain = S.videoTrackGain ? S.videoTrackGain(p, layer.track) : 1;
        const hear = this._audible(item, trackGain);
        const g = clamp(item.volume, 0, 1) * fadeFactor(item, layer.local) * trackGain
          * (p.audio.muted ? 0 : clamp(p.audio.volume, 0, 1));
        if (item.kind === 'freeze') this._applyFreeze(el, item, g, hear);
        else this._apply(el, item, this._sourceAt(item, item.start + layer.local * (item.speed || 1)), playing, g, scrubbing, hear);
      }

      /* 붙잡고 있던 요소 중 이번 프레임에 쓰지 않는 것만 멈춘다 (없는 요소는 건드리지 않는다) */
      this._stopStale(used);
      void freezeEl;

      /* PIP 영상 오버레이 */
      const pips = S.activePips ? S.activePips(p, this.t) : [];
      for (const pip of pips) {
        if (pip.kind !== 'video') continue;
        const el = this.getPipSource(pip);
        if (!el) continue;
        this._bind(el);
        used.add(el);
        el.volume = 0;
        el.muted = true;
        el.playbackRate = 1;
        const at = clamp(this.t - pip.start, 0, Math.max(0, (el.duration || pip.duration) - 0.05));
        if (Math.abs((el.currentTime || 0) - at) > (playing ? 0.22 : 0.05)) {
          try { el.currentTime = at; } catch (e) { /* ignore */ }
        }
        if (playing) {
          if (el.paused) this._play(el);
        } else if (!el.paused) el.pause();
      }

      if (this.bgm) {
        this.bgm.apply(p);
        this.bgm.syncTo(this.t, playing);
      }
      if (this.mixer) this.mixer.sync(p, this.t, playing);
      if (this.sfx) this.sfx.sync(p, this.t, playing);
      /* 활성 V1 클립이 바뀌었다 — ui 가 쓰지 않는 슬롯 <video> 를 정리할 수 있게 알린다 */
      if (map.index !== this._lastClipIndex) {
        this._lastClipIndex = map.index;
        if (this.onClipIndex) { try { this.onClipIndex(map); } catch (e) { /* ignore */ } }
      }
      return map;
    }

    /* 지금 소리 상태를 한 번에 읽는다 — 기기별 '소리가 안 난다' 를 확인·회귀 테스트하기 위한 창구.
       audible 의 의미: 그 클립이 사용자 의도상 들려야 하는데, 실제 요소가 playing·unmuted·volume>0 인가. */
    audioState() {
      const p = this._project();
      const map = this.map(this.t);
      const ctx = this._gainCtx || { master: 1, trackGain: 1 };
      const clips = [];
      const el = map.clip ? this.getSource(map.clip) : null;
      if (map.clip && el) {
        const gain = clamp(map.clip.volume, 0, 1) * (p.audio.muted ? 0 : clamp(p.audio.volume, 0, 1)) * ctx.trackGain;
        clips.push({
          id: map.clip.id, local: map.local,
          want: this._audible(map.clip, ctx.trackGain),
          muted: !!el.muted, volume: Number(el.volume), paused: !!el.paused,
          readyState: el.readyState, gain: Number(gain.toFixed(3)),
        });
      }
      return {
        playing: this.playing, t: this.t,
        master: { muted: !!p.audio.muted, volume: Number(p.audio.volume) },
        clips,
        live: this._live.size,
        playBlocked: this.playBlocked || '',
        context: (SE.sfx && SE.sfx.sharedContext) ? (SE.sfx.sharedContext() || {}).state || 'none' : 'none',
      };
    }

    /* <video>/<audio> 재생 시작 — 브라우저가 거부하면 조용히 넘기지 않고 기록해 둔다.
       모바일의 자동재생 정책은 사용자 제스처 없이 소리 있는 재생을 막는다. 다음 제스처에서
       다시 시도하도록 playBlocked 를 남기고, 성공하면 지운다. */
    _play(el) {
      if (!el) return;
      let pr = null;
      try { pr = el.play(); } catch (e) { this.playBlocked = (e && e.name) || 'blocked'; return; }
      this.playBlocked = '';
      if (pr && pr.catch) {
        pr.catch((err) => { this.playBlocked = (err && err.name) || 'blocked'; });
      }
    }

    /* 이 클립이 사용자 의도상 소리를 내야 하는가 — 페이드(volume 0)와 구분한다.
       muted 플래그는 '변이 아니라 의도'를 따른다: 클립 음소거·전체 음소거·트랙 음소거·볼륨 0 일 때만 true.
       경계 직전 프리롤로 muted 가 켜둔 요소를 경계에서 확실히 풀어 주기 위해서다(모바일 브라우저의
       늦은 unmute 로 소리가 남아 있던 문제를 없앤다) — 페이드는 volume 으로만 한다. */
    _audible(clip, trackGain) {
      if (!clip || clip.muted) return false;
      const p = this._project();
      if (p.audio.muted) return false;
      if (clamp(p.audio.volume, 0, 1) <= 0.001) return false;
      if (clamp(clip.volume, 0, 1) <= 0.001) return false;
      if (trackGain !== undefined && !(trackGain > 0.0001)) return false;
      return true;
    }

    /* 요소 볼륨·음소거를 한 곳에서 맞춘다 (프레임마다 같은 값을 다시 쓰지 않는다) */
    _setGain(el, gain, hear) {
      const g = hear ? clamp(gain, 0, 1) : 0;
      if (Math.abs((el.volume === undefined ? 0 : el.volume) - g) > 0.0005) el.volume = g;
      const mute = !hear;
      if (el.muted !== mute) el.muted = mute;
      return g;
    }

    /* 이번 프레임에 쓰지 않는, 붙잡고 있던 요소만 멈춘다 */
    _stopStale(used) {
      for (const el of this._live) {
        if (used.has(el)) continue;
        this._live.delete(el);
        try {
          el.volume = 0;
          el.muted = true;
          if (!el.paused) el.pause();
        } catch (e) { /* ignore */ }
      }
    }

    /* 프리즈 프레임: 원본의 한 프레임에 멈춘다 */
    _applyFreeze(el, clip, gain, hear) {
      if (!el) return;
      this._bind(el);
      this._live.add(el);
      this._setGain(el, gain, hear === undefined ? clamp(gain, 0, 1) > 0.001 : hear);
      const at = clamp(clip.freezeAt || clip.start || 0, 0, Math.max(0, (el.duration || clip.sourceDuration || 0) - 0.03));
      if (Math.abs((el.currentTime || 0) - at) > 0.02) {
        try { el.currentTime = at; } catch (e) { /* ignore */ }
      }
      if (!el.paused) el.pause();
    }

    /* 역재생 클립: 결과 시간 → 원본 시간을 뒤에서부터 (FFmpeg reverse 와 같은 방향) */
    _sourceAt(clip, srcTime) {
      if (!clip || !clip.reverse) return srcTime;
      const rev = (clip.end || 0) - (srcTime - (clip.start || 0));
      return clamp(rev, clip.start || 0, clip.end || rev);
    }

    /* 다음 V1 클립 프리롤 (Pre-seek & Warmup).
       현재 클립이 끝나기 1초 전부터, 전환 없이 뒤따르는 다음 비디오 클립의 <video> 에
       재생 속도와 시작 시점을 미리 맞춰 디코딩 대기(readyState>=2) 상태로 두고,
       0.12초 전부터는 muted 로 미리 play() 해 경계 순간의 화면·소리 지연(튕김)을 없앤다.
       일시정지·스크러빙 중에는 play() 하지 않고 seek 만 한다.
       같은 <video> 를 이어 쓰는 연속 컷 체인은 준비할 것이 없다. */
    _prerollNext(p, map, playing, used) {
      if (!map || !map.clip || map.transition) return;
      const remaining = S.clipDuration(map.clip) - (map.local || 0);
      if (remaining > PREROLL_WINDOW) return;
      const items = S.timeline(p).items;
      const nextItem = items[map.index + 1];
      const nc = nextItem && nextItem.clip;
      if (!nc || nc.kind === 'image' || nc.kind === 'freeze') return;
      if (nextItem.tdIn > 0) return;                 /* 전환 경계는 두 요소를 동시에 돌린다 */
      const cur = this.getSource(map.clip);
      const el = this.getSource(nc);
      if (!el || el === cur) return;                 /* 연속 컷 체인: 같은 <video> 를 이어 쓴다 */
      used.add(el);                                  /* 아래 일괄 pause 에서 살려 둔다 */
      this._live.add(el);
      this._bind(el);
      const speed = Math.abs(nc.speed || 1);
      const rate = clamp(speed * Math.abs(this.shuttleRate || 1), 0.25, 4);
      if (Math.abs((el.playbackRate || 1) - rate) > 0.005) {
        try { el.playbackRate = rate; } catch (e) { /* ignore */ }
      }
      const startAt = nc.reverse ? (nc.end || 0) : (nc.start || 0);
      const warm = playing && !nc.reverse && (this.shuttleRate || 1) > 0 && remaining <= PREROLL_WARM;
      let at = startAt;
      if (warm) {
        /* 워밍업 동안 요소는 speed×남은시간 만큼 앞으로 나아간다 → 그만큼 앞에서 굴려
           경계 도달 순간에 정확히 시작 시점에 닿게 한다 (클립 앞부분이 건너뛰지 않게). */
        at = startAt - speed * Math.max(0, remaining);
      }
      const maxAt = Math.max(0, (el.duration || nc.sourceDuration || startAt) - 0.02);
      at = clamp(at, 0, maxAt);
      /* 워밍업 중에 재생을 멈췄다면 붙잡아 둔다 (소리 없이 계속 디코딩하지 않게) */
      if (!playing && !el.paused) {
        try { el.pause(); } catch (e) { /* ignore */ }
      }
      if (el.paused) {
        const limit = warm ? 0.02 : (nc.reverse ? 0.06 : 0.25);
        if (!Number.isFinite(el.currentTime) || Math.abs((el.currentTime || 0) - at) > limit) {
          try { el.currentTime = at; } catch (e) { /* ignore */ }
        }
        if (warm && playing) {
          el.volume = 0;
          el.muted = true;
          this._play(el);
        }
      }
    }

    _apply(el, clip, srcTime, playing, gain, scrubbing, hear) {
      if (!el) return;
      this._bind(el);
      this._live.add(el);
      const revShuttle = playing && this.shuttleRate < 0;
      const rate = clamp((clip.speed || 1) * Math.abs(this.shuttleRate || 1), 0.25, 4);
      if (Math.abs((el.playbackRate || 1) - rate) > 0.005) {
        try { el.playbackRate = rate; } catch (e) { /* ignore */ }
      }
      const canHear = hear === undefined ? clamp(gain, 0, 1) > 0.001 : hear;
      this._setGain(el, revShuttle ? 0 : gain, canHear && !revShuttle);
      /* 음성 변조 · 노이즈 감소 (WebAudio 필터) */
      if ((clip.voice && clip.voice !== 'none') || clip.denoise) {
        try { SE.audio.voiceApply(el, clip.voice, clip.denoise); } catch (e) { /* ignore */ }
      }
      if (!Number.isFinite(el.duration) && el.readyState < 1) return;
      const at = clamp(srcTime, 0, Math.max(0, (el.duration || clip.sourceDuration || srcTime) - 0.02));
      const drift = Math.abs((el.currentTime || 0) - at);
      /* 역재생·역방향 셔틀은 매 프레임 뒤로 가므로 더 자주 맞춰 준다 */
      const limit = (clip.reverse || revShuttle) ? (playing ? 0.05 : 0.04) : (playing ? (scrubbing ? 0.06 : 0.22) : 0.04);
      if (drift > limit) {
        try { el.currentTime = at; } catch (e) { /* seek 불가 */ }
      }
      if (playing && !revShuttle) {
        if (el.paused) this._play(el);
      } else if (!el.paused) {
        el.pause();
      }
    }

    /* ---------- 루프 ---------- */
    _startLoop() {
      if (this._raf) return;
      this._last = 0;
      this._raf = global.requestAnimationFrame(this._loop);
    }
    _stopLoop() {
      if (this._raf) global.cancelAnimationFrame(this._raf);
      this._raf = null;
      this._last = 0;
    }

    _loop(now) {
      this._raf = null;
      if (!this.playing) return;
      const total = this.duration();
      const rate = this.shuttleRate || 1;
      if (this._last) {
        const dt = Math.max(0, (now - this._last) / 1000);
        this.t = clamp(this.t + dt * rate, 0, total);
      }
      this._last = now;

      this.sync(false);
      this.onChange(this.t);

      if (rate < 0 && this.t <= 0.001) {
        this.playing = false;
        this.shuttleRate = 1;
        this._raf = null;
        this.sync(true);
        if (this.bgm) this.bgm.pause();
        if (this.sfx) this.sfx.stopAll();
        this.onChange(this.t);
        return;
      }

      if (rate > 0 && this.t >= total - 0.001) {
        if (this.loop && total > 0.1) {
          this.t = 0;
          this.sync(false);
        } else {
          this.playing = false;
          this.shuttleRate = 1;
          this._raf = null;
          this.sync(true);
          if (this.bgm) this.bgm.pause();
          if (this.sfx) this.sfx.stopAll();
          this.onChange(this.t);
          return;
        }
      }
      this._raf = global.requestAnimationFrame(this._loop);
    }

    destroy() { this._stopLoop(); this.playing = false; }
  }

  SE.Player = Player;
  SE.clipKey = clipKey;
  SE.playerFade = fadeFactor;
})(window);
