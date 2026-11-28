/* ============================================================
   player.js — 컷 구간 + 배속을 반영한 재생 엔진
   결과 타임라인(out) 시각과 원본 영상 시각을 서로 변환한다.
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});

  class Player {
    constructor(video, getProject, onChange) {
      this.video = video;
      this.getProject = getProject;
      this.onChange = onChange || function () {};
      this.segIndex = 0;
      this.playing = false;
      this.loop = false;
      this._raf = null;
      this._advancing = false;

      this.video.addEventListener('ended', () => this._onEnded());
      this.video.addEventListener('seeked', () => {
        if (this.playing && this.video.paused) this.video.play().catch(() => {});
      });
      this._loop = this._loop.bind(this);
    }

    /* ---------- 상태 ---------- */
    duration() {
      return SE.state.duration(this.getProject());
    }

    segments() {
      return this.getProject().segments;
    }

    /* 결과 타임라인 기준 현재 시각 */
    currentTime() {
      const segs = this.segments();
      if (!segs.length) return 0;
      const idx = Math.min(this.segIndex, segs.length - 1);
      let acc = 0;
      for (let i = 0; i < idx; i++) acc += SE.state.segmentDuration(segs[i]);
      const seg = segs[idx];
      const local = SE.state.clamp((this.video.currentTime - seg.start) / (seg.speed || 1),
        0, SE.state.segmentDuration(seg));
      return SE.state.clamp(acc + local, 0, this.duration());
    }

    currentSegmentLabel() {
      const segs = this.segments();
      return { index: Math.min(this.segIndex, Math.max(0, segs.length - 1)) + 1, total: segs.length };
    }

    /* ---------- 이동 ---------- */
    seek(tOut) {
      const segs = this.segments();
      if (!segs.length) return;
      const t = SE.state.clamp(tOut, 0, Math.max(0, this.duration() - 0.01));
      const map = SE.state.mapOutputTime(this.getProject(), t);
      this.segIndex = map.index;
      this._applySegment(map.seg, map.seg.start + map.local * (map.seg.speed || 1), false);
      this.onChange(t);
    }

    seekToSource(srcTime) {
      const segs = this.segments();
      if (!segs.length) return;
      const idx = Math.max(0, segs.findIndex(s => srcTime >= s.start && srcTime <= s.end));
      const seg = segs[idx === -1 ? 0 : idx];
      this.segIndex = segs.indexOf(seg);
      this._applySegment(seg, SE.state.clamp(srcTime, seg.start, seg.end), false);
      this.onChange(this.currentTime());
    }

    _applySegment(seg, srcTime, keepPlaying) {
      this.video.playbackRate = SE.state.clamp(seg.speed || 1, 0.25, 4);
      if (Math.abs(this.video.currentTime - srcTime) > 0.02) {
        try { this.video.currentTime = srcTime; } catch (e) { /* ignore */ }
      }
      this._applyAudio();
      if (keepPlaying && this.playing) this.video.play().catch(() => {});
    }

    _applyAudio() {
      const p = this.getProject();
      this.video.volume = p.audio.muted ? 0 : SE.state.clamp(p.audio.volume, 0, 1);
      this.video.muted = !!p.audio.muted;
    }

    /* ---------- 재생 ---------- */
    play() {
      const segs = this.segments();
      if (!segs.length) return;
      if (this.currentTime() >= this.duration() - 0.05) this.seek(0);
      this.playing = true;
      this._applyAudio();
      const seg = segs[Math.min(this.segIndex, segs.length - 1)];
      this.video.playbackRate = SE.state.clamp(seg.speed || 1, 0.25, 4);
      const p = this.video.play();
      if (p && p.catch) p.catch(() => { this._setPlaying(false); });
      this._startLoop();
      this.onChange(this.currentTime());
    }

    pause() {
      this.playing = false;
      this.video.pause();
      this._stopLoop();
      this.onChange(this.currentTime());
    }

    toggle() { this.playing ? this.pause() : this.play(); }

    _setPlaying(v) {
      this.playing = v;
      this.onChange(this.currentTime());
    }

    _startLoop() {
      if (this._raf) return;
      this._raf = requestAnimationFrame(this._loop);
    }

    _stopLoop() {
      if (this._raf) cancelAnimationFrame(this._raf);
      this._raf = null;
    }

    _loop() {
      this._raf = null;
      if (!this.playing) return;
      const segs = this.segments();
      if (!segs.length) return;
      const seg = segs[Math.min(this.segIndex, segs.length - 1)];
      const rate = Math.abs(this.video.playbackRate - (seg.speed || 1)) > 0.01;
      if (rate) this.video.playbackRate = seg.speed || 1;

      if (this.video.currentTime >= seg.end - 0.02 && !this._advancing) {
        this._advance();
      } else if (this.video.ended) {
        this._onEnded();
        return;
      }
      this.onChange(this.currentTime());
      this._raf = requestAnimationFrame(this._loop);
    }

    _advance() {
      this._advancing = true;
      const segs = this.segments();
      const next = this.segIndex + 1;
      if (next < segs.length) {
        this.segIndex = next;
        this._applySegment(segs[next], segs[next].start, true);
        this._advancing = false;
      } else {
        this._advancing = false;
        if (this.loop) {
          this.seek(0);
          this.video.play().catch(() => {});
        } else {
          this.pause();
          this.seek(Math.max(0, this.duration() - 0.02));
          this.pause();
        }
      }
    }

    _onEnded() {
      const segs = this.segments();
      if (!segs.length) return;
      if (this.segIndex < segs.length - 1) {
        this._advance();
        return;
      }
      if (this.loop) { this.seek(0); this.play(); return; }
      this.pause();
    }

    destroy() {
      this._stopLoop();
    }
  }

  SE.Player = Player;
})(window);
