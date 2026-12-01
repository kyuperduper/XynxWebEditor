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

  /* 페이드 인/아웃 계수 (로컬 시간 기준) */
  function fadeFactor(clip, local) {
    if (!clip) return 1;
    const dur = S.clipDuration(clip);
    let g = 1;
    if (clip.fadeIn > 0) g = Math.min(g, clamp(local / clip.fadeIn, 0, 1));
    if (clip.fadeOut > 0) g = Math.min(g, clamp((dur - local) / clip.fadeOut, 0, 1));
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
      this._loop = this._loop.bind(this);
    }

    setBgm(ctrl) { this.bgm = ctrl || null; }
    setSfx(ctrl) { this.sfx = ctrl || null; }
    setMixer(ctrl) { this.mixer = ctrl || null; }
    setPipSource(fn) { this.getPipSource = fn || this.getSource; }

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
      const master = p.audio.muted ? 0 : clamp(p.audio.volume, 0, 1);
      const out = new Map();
      if (!map || !map.clip) return out;
      const v1 = S.tracksOf ? S.tracksOf(p, 'video').find(tr => tr.legacy === 'clips') : null;
      const trackGain = (S.videoTrackGain && v1) ? S.videoTrackGain(p, v1) : 1;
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
      const map = this.map(this.t);
      const playing = this.playing;
      const gains = this.gains(map);

      const used = new Set();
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
        if (map.clip.kind === 'freeze') this._applyFreeze(el, map.clip, g);
        else this._apply(el, map.clip, this._sourceAt(map.clip, map.srcTime), playing, g, scrubbing);
      }
      /* 들어오는 클립 (전환) */
      if (nextEl && map.transition) {
        const nc = map.transition.nextClip;
        const g = gains.has(clipKey(nc)) ? gains.get(clipKey(nc)) : 0;
        if (nc.kind === 'freeze') this._applyFreeze(nextEl, nc, g);
        else this._apply(nextEl, nc, this._sourceAt(nc, map.transition.nextSrcTime), playing, g, scrubbing);
      }
      /* 자유 비디오 트랙(V2, V3…) — 활성 레이어만 재생하고 나머지는 멈춘다 */
      const layers = S.videoLayers ? S.videoLayers(p, this.t) : [];
      const layerEls = new Set();
      for (const layer of layers) {
        const item = layer.item;
        if (!item || !item.mediaId) continue;
        const el = this.getSource(item);
        if (!el) continue;
        if (item.kind !== 'image') layerEls.add(el);
        used.add(el);
        const trackGain = S.videoTrackGain ? S.videoTrackGain(p, layer.track) : 1;
        const g = clamp(item.volume, 0, 1) * fadeFactor(item, layer.local) * trackGain * (item.muted ? 0 : 1)
          * (p.audio.muted ? 0 : clamp(p.audio.volume, 0, 1));
        if (item.kind === 'freeze') this._applyFreeze(el, item, g);
        else this._apply(el, item, this._sourceAt(item, item.start + layer.local * (item.speed || 1)), playing, g, scrubbing);
      }

      /* 안 쓰는 요소는 멈춘다 */
      const allVideos = (p.clips || []).slice();
      for (const track of (S.tracksOf ? S.tracksOf(p, 'video') : [])) {
        if (track.legacy === 'clips') continue;
        for (const item of S.trackItems(p, track)) allVideos.push(item);
      }
      for (const clip of allVideos) {
        if (clip.kind === 'image') continue;
        const el = this.getSource(clip);
        if (!el || used.has(el)) continue;
        try {
          el.volume = 0;
          el.muted = true;
          if (!el.paused) el.pause();
        } catch (e) { /* ignore */ }
      }
      void freezeEl; void layerEls; void layers;

      /* PIP 영상 오버레이 */
      const pips = S.activePips ? S.activePips(p, this.t) : [];
      for (const pip of pips) {
        if (pip.kind !== 'video') continue;
        const el = this.getPipSource(pip);
        if (!el) continue;
        this._bind(el);
        el.volume = 0;
        el.muted = true;
        el.playbackRate = 1;
        const at = clamp(this.t - pip.start, 0, Math.max(0, (el.duration || pip.duration) - 0.05));
        if (Math.abs((el.currentTime || 0) - at) > (playing ? 0.22 : 0.05)) {
          try { el.currentTime = at; } catch (e) { /* ignore */ }
        }
        if (playing) {
          if (el.paused) { const pr = el.play(); if (pr && pr.catch) pr.catch(() => {}); }
        } else if (!el.paused) el.pause();
      }

      if (this.bgm) {
        this.bgm.apply(p);
        this.bgm.syncTo(this.t, playing);
      }
      if (this.mixer) this.mixer.sync(p, this.t, playing);
      if (this.sfx) this.sfx.sync(p, this.t, playing);
      return map;
    }

    /* 프리즈 프레임: 원본의 한 프레임에 멈춘다 */
    _applyFreeze(el, clip, gain) {
      if (!el) return;
      this._bind(el);
      el.volume = clamp(gain, 0, 1);
      el.muted = clamp(gain, 0, 1) <= 0.001;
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

    _apply(el, clip, srcTime, playing, gain, scrubbing) {
      if (!el) return;
      this._bind(el);
      const revShuttle = playing && this.shuttleRate < 0;
      const rate = clamp((clip.speed || 1) * Math.abs(this.shuttleRate || 1), 0.25, 4);
      if (Math.abs((el.playbackRate || 1) - rate) > 0.005) {
        try { el.playbackRate = rate; } catch (e) { /* ignore */ }
      }
      const g = revShuttle ? 0 : clamp(gain, 0, 1);
      el.volume = g;
      el.muted = g <= 0.001;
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
        if (el.paused) { const p = el.play(); if (p && p.catch) p.catch(() => {}); }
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
