/* ============================================================
   player.js — 컷 구간 + 배속 + 트랜지션을 반영한 재생 엔진
   결과 타임라인(out) 시각과 원본 영상 시각을 서로 변환한다.

   트랜지션이 있으면 두 구간이 duration 만큼 겹친다(결과 타임라인).
   <video> 하나로는 두 프레임을 동시에 디코딩할 수 없으므로,
   들어오는 컷은 두 번째 video(overlay)로 같은 시각에 맞춰 재생하고
   render-core 가 두 프레임을 섞어(페이드·디졸브·와이프) 그린다.
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});

  class Player {
    constructor(video, getProject, onChange) {
      this.video = video;
      this.overlay = null;          /* 트랜지션용 두 번째 <video> (ui 에서 연결) */
      this.bgm = null;              /* SE.audio.BgmController */
      this.getProject = getProject;
      this.onChange = onChange || function () {};
      this.segIndex = 0;
      this.playing = false;
      this.loop = false;
      this._raf = null;
      this._advancing = false;
      this._ovGap = -1;             /* overlay 가 물려 있는 트랜지션 인덱스 */
      this._ovProgress = 0;
      this._baseVol = 1;

      this.video.addEventListener('ended', () => this._onEnded());
      this.video.addEventListener('seeked', () => {
        if (this.playing && this.video.paused) this.video.play().catch(() => {});
      });
      this._loop = this._loop.bind(this);
    }

    setOverlay(el) {
      this.overlay = el || null;
      if (this.overlay) {
        this.overlay.addEventListener('seeked', () => {
          if (!this.playing) this.onChange(this.currentTime());
        });
      }
    }

    setBgm(ctrl) { this.bgm = ctrl || null; }

    /* ---------- 상태 ---------- */
    timeline() {
      return SE.state.timeline(this.getProject());
    }

    duration() {
      return this.timeline().total;
    }

    segments() {
      return this.getProject().segments;
    }

    item(index) {
      const items = this.timeline().items;
      return items[Math.min(Math.max(0, index), Math.max(0, items.length - 1))] || null;
    }

    /* 결과 타임라인 기준 현재 시각 */
    currentTime() {
      const tl = this.timeline();
      if (!tl.items.length) return 0;
      const it = tl.items[Math.min(this.segIndex, tl.items.length - 1)];
      const local = SE.state.clamp((this.video.currentTime - it.seg.start) / (it.seg.speed || 1),
        0, it.dur);
      return SE.state.clamp(it.outStart + local, 0, tl.total);
    }

    currentSegmentLabel() {
      const segs = this.segments();
      return { index: Math.min(this.segIndex, Math.max(0, segs.length - 1)) + 1, total: segs.length };
    }

    /* ---------- 이동 ---------- */
    seek(tOut) {
      const tl = this.timeline();
      if (!tl.items.length) return;
      const t = SE.state.clamp(tOut, 0, Math.max(0, tl.total - 0.01));
      const map = SE.state.mapOutputTime(this.getProject(), t);
      this.segIndex = map.index;
      this._stopOverlay();
      this._applySegment(map.seg, map.srcTime, false);
      this.syncOverlay(t, false);
      if (this.bgm) this.bgm.syncTo(t, this.playing);
      this.onChange(t);
    }

    seekToSource(srcTime) {
      const segs = this.segments();
      if (!segs.length) return;
      let idx = segs.findIndex(s => srcTime >= s.start && srcTime <= s.end);
      if (idx < 0) idx = 0;
      const seg = segs[idx];
      this.segIndex = idx;
      this._stopOverlay();
      this._applySegment(seg, SE.state.clamp(srcTime, seg.start, seg.end), false);
      const it = this.item(idx);
      const t = it ? it.outStart + (SE.state.clamp(srcTime, seg.start, seg.end) - seg.start) / (seg.speed || 1) : 0;
      this.syncOverlay(t, false);
      if (this.bgm) this.bgm.syncTo(t, this.playing);
      this.onChange(t);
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
      this._baseVol = p.audio.muted ? 0 : SE.state.clamp(p.audio.volume, 0, 1);
      this.video.muted = !!p.audio.muted;
      if (this._ovGap < 0) {
        this.video.volume = this._baseVol;
      } else {
        this.video.volume = this._baseVol * (1 - this._ovProgress);
      }
    }

    /* ---------- 트랜지션 overlay ---------- */
    _overlayReady() {
      return !!(this.overlay && this.overlay.src && this.overlay.videoWidth > 0);
    }

    /* tOut 위치에 맞춰 overlay(들어오는 컷)를 준비하고 두 요소의 소리를 크로스페이드한다 */
    syncOverlay(tOut, playing) {
      const ov = this.overlay;
      if (!ov) return;
      const map = SE.state.mapOutputTime(this.getProject(), tOut);
      const tr = map.transition;
      if (!tr || tr.type === 'none' || !this._overlayReady()) { this._stopOverlay(); return; }

      const first = this._ovGap !== map.index;
      const drift = Math.abs((ov.currentTime || 0) - tr.nextSrcTime);
      if (first || drift > (playing ? 0.18 : 0.05)) {
        try { ov.currentTime = tr.nextSrcTime; } catch (e) { /* 메타데이터 전 */ }
        this._ovGap = map.index;
      }
      ov.playbackRate = SE.state.clamp(tr.nextSeg.speed || 1, 0.25, 4);
      this._ovProgress = tr.progress;

      const muted = !!this.getProject().audio.muted;
      this.video.muted = muted;
      ov.muted = muted;
      this.video.volume = muted ? 0 : this._baseVol * (1 - tr.progress);
      ov.volume = muted ? 0 : this._baseVol * tr.progress;

      if (playing) {
        if (ov.paused) ov.play().catch(() => { /* 자동재생 정책 */ });
      } else if (!ov.paused) {
        ov.pause();
      }
    }

    _stopOverlay() {
      this._ovGap = -1;
      this._ovProgress = 0;
      if (this.overlay && !this.overlay.paused) {
        try { this.overlay.pause(); } catch (e) { /* ignore */ }
      }
      this.video.volume = this._baseVol;
    }

    /* ---------- 재생 ---------- */
    play() {
      const tl = this.timeline();
      if (!tl.items.length) return;
      if (this.currentTime() >= tl.total - 0.05) this.seek(0);
      this.playing = true;
      this._applyAudio();
      const it = tl.items[Math.min(this.segIndex, tl.items.length - 1)];
      this.video.playbackRate = SE.state.clamp(it.seg.speed || 1, 0.25, 4);
      const p = this.video.play();
      if (p && p.catch) p.catch(() => { this._setPlaying(false); });
      if (this.bgm) this.bgm.syncTo(this.currentTime(), true);
      this._startLoop();
      this.onChange(this.currentTime());
    }

    pause() {
      this.playing = false;
      this.video.pause();
      if (this.overlay && !this.overlay.paused) this.overlay.pause();
      if (this.bgm) this.bgm.pause();
      this._stopLoop();
      this.onChange(this.currentTime());
    }

    toggle() { this.playing ? this.pause() : this.play(); }

    _setPlaying(v) {
      this.playing = v;
      if (this.bgm) { if (v) this.bgm.syncTo(this.currentTime(), true); else this.bgm.pause(); }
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
      const tl = this.timeline();
      if (!tl.items.length) return;
      const it = tl.items[Math.min(this.segIndex, tl.items.length - 1)];
      const rate = Math.abs(this.video.playbackRate - (it.seg.speed || 1)) > 0.01;
      if (rate) this.video.playbackRate = it.seg.speed || 1;

      if (this.video.currentTime >= it.seg.end - 0.02 && !this._advancing) {
        this._advance();
      } else if (this.video.ended) {
        this._onEnded();
        return;
      }
      const t = this.currentTime();
      this.syncOverlay(t, true);
      this.onChange(t);
      this._raf = requestAnimationFrame(this._loop);
    }

    _advance() {
      this._advancing = true;
      const tl = this.timeline();
      const next = this.segIndex + 1;
      if (next < tl.items.length) {
        const it = tl.items[next];
        this.segIndex = next;
        /* 트랜지션이 있으면 겹친 길이만큼 들어와서 이어 플레이한다 */
        this._applySegment(it.seg, it.seg.start + (it.tdIn || 0) * (it.seg.speed || 1), true);
        this._stopOverlay();
        if (this.bgm) this.bgm.syncTo(this.currentTime(), true);
        this._advancing = false;
      } else {
        this._advancing = false;
        if (this.loop) {
          this.seek(0);
          this.video.play().catch(() => {});
          if (this.bgm) this.bgm.syncTo(0, true);
        } else {
          this.pause();
          this.seek(Math.max(0, tl.total - 0.02));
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
