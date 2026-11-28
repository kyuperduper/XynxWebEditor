/* ============================================================
   player.js — 멀티 클립 재생 엔진
   결과 타임라인(out) 시각을 기준으로 재생한다.
     · 마스터 클록: requestAnimationFrame + performance.now (사진 클립도 자연스럽게)
     · 활성 클립의 <video> 는 playbackRate(클립 속도)·currentTime 으로 동기화
     · 전환 구간에서는 두 클립을 동시에 재생하고 소리를 크로스페이드
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});
  const S = SE.state;

  function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

  class Player {
    constructor(getProject, getSource, onChange) {
      this.getProject = getProject;
      this.getSource = getSource || function () { return null; };
      this.onChange = onChange || function () {};
      this.t = 0;
      this.playing = false;
      this.loop = false;
      this.bgm = null;
      this._raf = null;
      this._last = 0;
      this._bound = new WeakSet();
      this._loop = this._loop.bind(this);
    }

    setBgm(ctrl) { this.bgm = ctrl || null; }

    duration() { return S.duration(this.getProject()); }
    currentTime() { return this.t; }
    segments() { return this.getProject().clips || []; }

    _project() { return this.getProject(); }

    /* 결과 타임라인 시각 t 에 해당하는 클립/원본 시각 */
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
      if (this.t >= total - 0.03) this.seek(0);
      this.playing = true;
      this._last = 0;
      this.sync(false);
      this._startLoop();
      this.onChange(this.t);
    }

    pause() {
      this.playing = false;
      this._stopLoop();
      this.sync(true);
      if (this.bgm) this.bgm.pause();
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

    /* 클립별 소리 크기: 마스터 × 클립 볼륨 (전환 중이면 크로스페이드) */
    gains(map) {
      const p = this._project();
      const master = p.audio.muted ? 0 : clamp(p.audio.volume, 0, 1);
      const out = new Map();
      if (!map || !map.clip) return out;
      const baseA = map.clip.muted ? 0 : clamp(map.clip.volume, 0, 1);
      if (map.transition && map.transition.type !== 'none') {
        const pr = clamp(map.transition.progress, 0, 1);
        out.set(map.clip.mediaId, master * baseA * (1 - pr));
        const nb = map.transition.nextClip;
        out.set(nb.mediaId, master * (nb.muted ? 0 : clamp(nb.volume, 0, 1)) * pr);
      } else {
        out.set(map.clip.mediaId, master * baseA);
      }
      return out;
    }

    /* t 위치의 재생 상태를 모든 요소에 반영한다 */
    sync(scrubbing) {
      const p = this._project();
      const map = this.map(this.t);
      const playing = this.playing;
      const gains = this.gains(map);

      /* 이번 프레임에 쓰는 요소 */
      const used = new Set();
      if (map.clip && map.clip.kind === 'video') {
        const el = this.getSource(map.clip);
        if (el) used.add(el);
      }
      let nextEl = null;
      if (map.transition && map.transition.type !== 'none' && map.transition.nextClip.kind === 'video') {
        nextEl = this.getSource(map.transition.nextClip);
        if (nextEl) used.add(nextEl);
      }

      /* 활성 클립 */
      if (map.clip && map.clip.kind === 'video') {
        const el = this.getSource(map.clip);
        const g = gains.has(map.clip.mediaId) ? gains.get(map.clip.mediaId) : 0;
        this._apply(el, map.clip, map.srcTime, playing, g, scrubbing);
      }
      /* 들어오는 클립 (전환) */
      if (nextEl && map.transition) {
        const nc = map.transition.nextClip;
        const g = gains.has(nc.mediaId) ? gains.get(nc.mediaId) : 0;
        this._apply(nextEl, nc, map.transition.nextSrcTime, playing, g, scrubbing);
      }
      /* 안 쓰는 요소는 멈춘다 */
      for (const clip of p.clips || []) {
        if (clip.kind !== 'video') continue;
        const el = this.getSource(clip);
        if (!el || used.has(el)) continue;
        try {
          el.volume = 0;
          el.muted = true;
          if (!el.paused) el.pause();
        } catch (e) { /* ignore */ }
      }

      if (this.bgm) {
        this.bgm.apply(p);
        this.bgm.syncTo(this.t, playing);
      }
      return map;
    }

    _apply(el, clip, srcTime, playing, gain, scrubbing) {
      if (!el) return;
      this._bind(el);
      const rate = clamp(clip.speed || 1, 0.25, 4);
      if (Math.abs((el.playbackRate || 1) - rate) > 0.005) {
        try { el.playbackRate = rate; } catch (e) { /* ignore */ }
      }
      const g = clamp(gain, 0, 1);
      el.volume = g;
      el.muted = g <= 0.001;
      if (!Number.isFinite(el.duration) && el.readyState < 1) return;
      const at = clamp(srcTime, 0, Math.max(0, (el.duration || clip.sourceDuration || srcTime) - 0.02));
      const drift = Math.abs((el.currentTime || 0) - at);
      const limit = playing ? (scrubbing ? 0.06 : 0.22) : 0.04;
      if (drift > limit) {
        try { el.currentTime = at; } catch (e) { /* seek 불가 */ }
      }
      if (playing) {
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
      if (this._last) {
        const dt = Math.max(0, (now - this._last) / 1000);
        this.t = Math.min(total, this.t + dt);
      }
      this._last = now;

      this.sync(false);
      this.onChange(this.t);

      if (this.t >= total - 0.001) {
        if (this.loop && total > 0.1) {
          this.t = 0;
          this.sync(false);
        } else {
          this.playing = false;
          this._raf = null;
          this.sync(true);
          if (this.bgm) this.bgm.pause();
          this.onChange(this.t);
          return;
        }
      }
      this._raf = global.requestAnimationFrame(this._loop);
    }

    destroy() { this._stopLoop(); this.playing = false; }
  }

  SE.Player = Player;
})(window);
