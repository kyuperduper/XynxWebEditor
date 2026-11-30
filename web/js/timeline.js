/* ============================================================
   timeline.js — 캡컷 스타일 멀티트랙 타임라인
   · 눈금자 + 스크럽 플레이헤드 + 줌 슬라이더 + 핀치/Ctrl+휠 줌
   · 영상/사진 트랙: 클립 블록 · 필름스트립 · 좌우 핸들 트림 · 클립 이동(순서) · 전환
   · PIP 트랙: 오버레이 블록 이동/트림
   · 자막 트랙: 블록 이동 + 좌우 핸들로 시작/끝 조절
   · 오디오(BGM) · 효과음(SFX) 트랙
   · 자석 스냅: 플레이헤드·인접 경계에 붙는다 (토글)
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});
  const S = SE.state;
  const BASE_PPS = 60;      /* 줌 1.0 일 때 1초 = 60px */
  const SNAP_PX = 9;

  const STEP_CANDIDATES = [0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300];

  function el(tag, cls, html) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (html !== undefined) n.innerHTML = html;
    return n;
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

  class TimelineView {
    constructor(opts) {
      this.opts = opts;
      this.pps = BASE_PPS;
      this.zoom = 1;
      this.snap = true;
      this.tool = 'select';
      this.scroll = document.getElementById('tlScroll');
      this.content = document.getElementById('tlContent');
      this.ruler = document.getElementById('tlRuler');
      this.video = document.getElementById('laneVideo');
      this.pips = document.getElementById('lanePip');
      this.subs = document.getElementById('laneSubs');
      this.audio = document.getElementById('laneAudio');
      this.sfxLane = document.getElementById('laneSfx');
      this.playhead = document.getElementById('playhead');
      this.snapLine = document.getElementById('snapLine');
      this.razorLine = document.getElementById('razorLine');
      this.zoomInput = document.getElementById('tlZoom');
      this.snapBtn = document.getElementById('btnSnap');
      this.toolSelectBtn = document.getElementById('btnToolSelect');
      this.toolRazorBtn = document.getElementById('btnToolRazor');
      this.fitBtn = document.getElementById('btnZoomFit');
      this._drag = null;
      this._raf = 0;
      this._pinch = null;
      this._pointers = new Map();
      this._bind();
    }

    get total() { return Math.max(0.4, S.duration(this.opts.getProject())); }

    /* ------------------------------------------------------------ 이벤트 */
    _bind() {
      this.content.addEventListener('pointerdown', (e) => this._onDown(e));
      document.addEventListener('pointermove', (e) => this._onMove(e));
      document.addEventListener('pointerup', (e) => this._onUp(e));
      document.addEventListener('pointercancel', (e) => this._onUp(e, true));
      this.content.addEventListener('dblclick', (e) => {
        const b = e.target.closest('[data-block]');
        if (!b) return;
        if (b.dataset.block === 'sub') this.opts.openSub(b.dataset.id);
        else if (b.dataset.block === 'clip') this.opts.openClip(b.dataset.id);
        else if (b.dataset.block === 'bgm') this.opts.openAudio();
        else if (b.dataset.block === 'pip') this.opts.openPip && this.opts.openPip(b.dataset.id);
        else if (b.dataset.block === 'sfx') this.opts.openSfx && this.opts.openSfx();
      });
      if (this.zoomInput) {
        this.zoomInput.addEventListener('input', (e) => {
          this.setZoom(S.num(e.target.value, 1), true, this.opts.getTime ? this.opts.getTime() : undefined);
        });
      }
      if (this.snapBtn) {
        this.snapBtn.addEventListener('click', () => this.toggleSnap());
      }
      if (this.toolSelectBtn) {
        this.toolSelectBtn.addEventListener('click', () => this.setTool('select', true));
      }
      if (this.toolRazorBtn) {
        this.toolRazorBtn.addEventListener('click', () => this.setTool('razor', true));
      }
      if (this.fitBtn) {
        this.fitBtn.addEventListener('click', () => this.fitToView(true));
      }
      this._paintSnapBtn();
      this._paintToolBtns();
      this.content.addEventListener('pointermove', (e) => this._onHover(e));
      this.content.addEventListener('pointerleave', () => this._hideRazorLine());
      this.scroll.addEventListener('scroll', () => this._scrollLeftCache = this.scroll.scrollLeft);
      this._scrollLeftCache = 0;

      /* Ctrl(⌘)+휠 → 줄임/늘임 · 트랙패드 핀치(Ctrl+휠)도 같은 길 */
      this.scroll.addEventListener('wheel', (e) => {
        if (!(e.ctrlKey || e.metaKey)) return;
        e.preventDefault();
        const factor = Math.exp(-e.deltaY * 0.0022);
        this.setZoom(this.zoom * factor, true, this.timeAt(e.clientX));
      }, { passive: false });

      /* 두 손가락 핀치 줌 */
      this.scroll.addEventListener('pointerdown', (e) => {
        this._pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (this._pointers.size === 2) {
          const [a, b] = Array.from(this._pointers.values());
          this._pinch = { dist: Math.hypot(a.x - b.x, a.y - b.y) || 1, zoom: this.zoom };
        }
      });
      const drop = (e) => {
        this._pointers.delete(e.pointerId);
        if (this._pointers.size < 2) this._pinch = null;
      };
      this.scroll.addEventListener('pointerup', drop);
      this.scroll.addEventListener('pointercancel', drop);
      this.scroll.addEventListener('pointermove', (e) => {
        if (!this._pointers.has(e.pointerId)) return;
        this._pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (this._pointers.size === 2 && this._pinch) {
          const [a, b] = Array.from(this._pointers.values());
          const d = Math.hypot(a.x - b.x, a.y - b.y) || 1;
          const next = this._pinch.zoom * (d / this._pinch.dist);
          if (Math.abs(next - this.zoom) > 0.02) this.setZoom(next);
        }
      });
    }

    _paintSnapBtn() {
      if (!this.snapBtn) return;
      this.snapBtn.classList.toggle('on', !!this.snap);
      this.snapBtn.setAttribute('aria-pressed', this.snap ? 'true' : 'false');
      this.snapBtn.title = this.snap ? '자석 스냅 켜짐 (S) — 눌러서 끄기' : '자석 스냅 꺼짐 (S) — 눌러서 켜기';
    }

    toggleSnap(silent) {
      this.snap = !this.snap;
      this._paintSnapBtn();
      if (!silent && this.opts.toast) {
        this.opts.toast(this.snap ? '자석 스냅 켜짐 (S) — 플레이헤드·경계에 붙습니다.' : '자석 스냅 꺼짐 (S).', '', 1600);
      }
      return this.snap;
    }

    _paintToolBtns() {
      const razor = this.tool === 'razor';
      if (this.content) this.content.classList.toggle('tool-razor', razor);
      if (this.toolSelectBtn) {
        this.toolSelectBtn.classList.toggle('on', !razor);
        this.toolSelectBtn.setAttribute('aria-pressed', !razor ? 'true' : 'false');
      }
      if (this.toolRazorBtn) {
        this.toolRazorBtn.classList.toggle('on', razor);
        this.toolRazorBtn.setAttribute('aria-pressed', razor ? 'true' : 'false');
      }
      if (!razor) this._hideRazorLine();
    }

    setTool(mode, announce) {
      const next = mode === 'razor' ? 'razor' : 'select';
      this.tool = next;
      this._paintToolBtns();
      if (announce && this.opts.toast) {
        this.opts.toast(
          next === 'razor'
            ? '자르기 도구 (C) — 타임라인 클립을 클릭해 분할 · Ctrl+K 즉시 분할'
            : '선택 도구 (V)',
          '',
          1800
        );
      }
      return this.tool;
    }

    _onHover(e) {
      if (this.tool !== 'razor' || this._drag) { this._hideRazorLine(); return; }
      const rawT = this.timeAt(e.clientX);
      const t = this.snap ? this.snapTime(rawT, '__razor__') : rawT;
      if (this.razorLine) {
        this.razorLine.hidden = false;
        this.razorLine.style.left = (t * this.pps).toFixed(1) + 'px';
      }
    }

    _hideRazorLine() {
      if (this.razorLine) this.razorLine.hidden = true;
      this._hideSnapLine();
    }

    setZoom(z, rerender, anchorTime) {
      const prevPps = this.pps;
      const anchor = Number.isFinite(anchorTime) ? anchorTime : null;
      const prevOffset = anchor !== null && this.scroll ? (anchor * prevPps - this.scroll.scrollLeft) : null;
      this.zoom = clamp(S.num(z, 1), 0.08, 8);
      this.pps = BASE_PPS * this.zoom;
      if (this.zoomInput && Math.abs(S.num(this.zoomInput.value, 1) - this.zoom) > 0.001) {
        this.zoomInput.value = String(Math.round(this.zoom * 100) / 100);
      }
      if (rerender !== false) {
        this.render();
        this.updatePlayhead();
        if (anchor !== null && prevOffset !== null && this.scroll) {
          const maxScroll = Math.max(0, this.scroll.scrollWidth - this.scroll.clientWidth);
          this.scroll.scrollLeft = clamp(anchor * this.pps - prevOffset, 0, maxScroll);
        }
      }
    }

    zoomBy(factor, announce) {
      const t = this.opts.getTime ? this.opts.getTime() : 0;
      this.setZoom(this.zoom * factor, true, t);
      if (announce && this.opts.toast) {
        this.opts.toast(`타임라인 줌 ${Math.round(this.zoom * 100)}%`, '', 1000);
      }
    }

    fitToView(announce) {
      const vw = this.scroll ? this.scroll.clientWidth : 640;
      const fit = SE.shortcuts
        ? SE.shortcuts.computeFitZoom(this.total, vw, BASE_PPS, 0.08, 8)
        : clamp((Math.max(120, vw - 36)) / (Math.max(0.4, this.total) * BASE_PPS), 0.08, 8);
      this.setZoom(fit, true);
      if (this.scroll) this.scroll.scrollLeft = 0;
      if (announce && this.opts.toast) {
        this.opts.toast(`전체 타임라인 맞춤 (${Math.round(this.zoom * 100)}%)`, '', 1200);
      }
      return this.zoom;
    }

    /* 타임라인 x 좌표(콘텐츠 기준) → 시각 */
    timeAt(clientX) {
      const rect = this.content.getBoundingClientRect();
      return clamp((clientX - rect.left) / this.pps, 0, this.total);
    }

    /* ---------- 자석 스냅 ---------- */
    _snapPoints(ignoreId) {
      const p = this.opts.getProject();
      const pts = [0, this.opts.getTime ? this.opts.getTime() : 0];
      const tl = S.timeline(p);
      for (const it of tl.items) {
        if (it.clip.id === ignoreId) continue;
        pts.push(it.outStart, it.outEnd);
      }
      for (const s of p.subtitles || []) pts.push(s.start, s.end);
      for (const pip of p.pips || []) { if (pip.id === ignoreId) continue; pts.push(pip.start, pip.start + pip.duration); }
      for (const b of p.sfx || []) { if (b.id === ignoreId) continue; pts.push(b.start, b.start + b.duration); }
      if (p.bgm && p.bgm.mediaId) pts.push(p.bgm.trackStart || 0, (p.bgm.trackStart || 0) + S.bgmLength(p.bgm));
      return pts;
    }

    snapTime(t, ignoreId) {
      if (!this.snap) { this._hideSnapLine(); return t; }
      const thr = SNAP_PX / this.pps;
      let best = t;
      let bestD = thr;
      let snapped = false;
      for (const c of this._snapPoints(ignoreId)) {
        const d = Math.abs(c - t);
        if (d <= bestD) { bestD = d; best = c; snapped = true; }
      }
      if (snapped) {
        const total = S.duration(this.opts.getProject());
        best = clamp(best, 0, Math.max(0, total));
        this._showSnapLine(best);
        return best;
      }
      this._hideSnapLine();
      return t;
    }

    _showSnapLine(t) {
      if (!this.snapLine) return;
      this.snapLine.hidden = false;
      this.snapLine.style.left = (t * this.pps).toFixed(1) + 'px';
    }
    _hideSnapLine() { if (this.snapLine) this.snapLine.hidden = true; }

    /* ------------------------------------------------------------ 드래그 */
    _onDown(e) {
      const tr = e.target.closest('.tr-btn');
      if (tr) {
        e.preventDefault();
        this.opts.openTransition(Number(tr.dataset.i));
        return;
      }
      const addBtn = e.target.closest('[data-add]');
      if (addBtn) {
        e.preventDefault();
        if (addBtn.dataset.add === 'pip' && this.opts.addPip) this.opts.addPip();
        if (addBtn.dataset.add === 'sfx' && this.opts.openSfx) this.opts.openSfx();
        return;
      }
      const block = e.target.closest('[data-block]');
      if (!block) { this._startScrub(e); return; }

      e.preventDefault();
      const kind = block.dataset.block;
      const id = block.dataset.id;
      const handle = e.target.closest('.h');
      const p = this.opts.getProject();

      if (kind === 'clip') {
        const clip = (p.clips || []).find(c => c.id === id);
        if (!clip) return;
        if (this.tool === 'razor' && !handle && this.opts.splitAtTime) {
          const rawT = this.timeAt(e.clientX);
          const cutT = this.snap ? this.snapTime(rawT, '__razor__') : rawT;
          this._hideSnapLine();
          this.opts.seek(cutT);
          this.opts.splitAtTime(cutT);
          return;
        }
        this.opts.select('clip', id);
        if (this.opts.onSelect) this.opts.onSelect();
        const mode = handle ? (handle.dataset.h === 'l' ? 'trim-l' : 'trim-r') : 'move';
        this._beginDrag(e, { kind, id, mode, block, orig: { start: clip.start, end: clip.end } });
        return;
      }
      if (kind === 'pip') {
        const pip = (p.pips || []).find(x => x.id === id);
        if (!pip) return;
        this.opts.select('pip', id);
        if (this.opts.onSelect) this.opts.onSelect();
        const mode = handle ? (handle.dataset.h === 'l' ? 'trim-l' : 'trim-r') : 'move';
        this._beginDrag(e, { kind, id, mode, block, orig: { start: pip.start, duration: pip.duration } });
        return;
      }
      if (kind === 'sub') {
        const sub = (p.subtitles || []).find(s => s.id === id);
        if (!sub) return;
        this.opts.select('sub', id);
        if (this.opts.onSelect) this.opts.onSelect();
        const mode = handle ? (handle.dataset.h === 'l' ? 'trim-l' : 'trim-r') : 'move';
        this._beginDrag(e, { kind, id, mode, block, orig: { start: sub.start, end: sub.end } });
        return;
      }
      if (kind === 'sfx') {
        const b = (p.sfx || []).find(x => x.id === id);
        if (!b) return;
        this.opts.select('sfx', id);
        if (this.opts.onSelect) this.opts.onSelect();
        const mode = handle ? (handle.dataset.h === 'l' ? 'trim-l' : 'trim-r') : 'move';
        this._beginDrag(e, { kind, id, mode, block, orig: { start: b.start, duration: b.duration } });
        return;
      }
      if (kind === 'bgm') {
        const bgm = p.bgm;
        this.opts.select('bgm', 'bgm');
        if (this.opts.onSelect) this.opts.onSelect();
        const mode = handle ? (handle.dataset.h === 'l' ? 'trim-l' : 'trim-r') : 'move';
        this._beginDrag(e, { kind, id, mode, block, orig: { trackStart: bgm.trackStart, trimStart: bgm.trimStart, trimEnd: bgm.trimEnd } });
      }
    }

    _beginDrag(e, drag) {
      drag.startX = e.clientX;
      drag.moved = false;
      drag.pps = this.pps;
      drag.label = drag.kind + ':' + drag.mode;
      this._drag = drag;
      const names = { clip: '클립 편집', sub: '자막 편집', bgm: 'BGM 편집', pip: 'PIP 편집', sfx: '효과음 편집' };
      SE.history.begin(names[drag.kind] || '편집');
    }

    _onMove(e) {
      const d = this._drag;
      if (!d) return;
      const dx = e.clientX - d.startX;
      if (!d.moved && Math.abs(dx) < 3) return;
      d.moved = true;
      const dt = dx / d.pps;
      const p = this.opts.getProject();

      if (d.kind === 'clip') {
        const clip = (p.clips || []).find(c => c.id === d.id);
        if (!clip) return;
        if (d.mode === 'trim-l') {
          if (clip.kind === 'image' || clip.kind === 'freeze') {
            const dur = clamp((d.orig.end - d.orig.start) - dt, S.CLIP_MIN, S.IMAGE_MAX_DURATION);
            clip.start = 0;
            clip.end = S.round(dur, 3);
          } else {
            const ds = dt * (clip.speed || 1);
            clip.start = S.round(clamp(d.orig.start + ds, 0, d.orig.end - S.CLIP_MIN * (clip.speed || 1)), 3);
          }
        } else if (d.mode === 'trim-r') {
          if (clip.kind === 'image' || clip.kind === 'freeze') {
            clip.end = S.round(clamp((d.orig.end - d.orig.start) + dt, S.CLIP_MIN, S.IMAGE_MAX_DURATION), 3);
          } else {
            const ds = dt * (clip.speed || 1);
            const max = clip.sourceDuration || d.orig.end;
            clip.end = S.round(clamp(d.orig.end + ds, d.orig.start + S.CLIP_MIN * (clip.speed || 1), max), 3);
          }
        } else {
          d.targetIndex = this._reorderTarget(d, e.clientX);
        }
      } else if (d.kind === 'pip') {
        const pip = (p.pips || []).find(x => x.id === d.id);
        if (!pip) return;
        const total = S.duration(p);
        if (d.mode === 'move') {
          const start = this.snapTime(clamp(d.orig.start + dt, 0, Math.max(0, total - d.orig.duration)), d.id);
          pip.start = S.round(clamp(start, 0, Math.max(0, total - 0.1)), 3);
        } else if (d.mode === 'trim-l') {
          const start = this.snapTime(clamp(d.orig.start + dt, 0, d.orig.start + d.orig.duration - S.PIP_MIN), d.id);
          const dur = d.orig.start + d.orig.duration - start;
          pip.start = S.round(start, 3);
          pip.duration = S.round(clamp(dur, S.PIP_MIN, S.PIP_MAX), 3);
        } else {
          const end = this.snapTime(d.orig.start + d.orig.duration + dt, d.id);
          pip.duration = S.round(clamp(end - pip.start, S.PIP_MIN, Math.min(S.PIP_MAX, total - pip.start)), 3);
        }
      } else if (d.kind === 'sub') {
        const sub = (p.subtitles || []).find(s => s.id === d.id);
        if (!sub) return;
        const total = S.duration(p);
        if (d.mode === 'move') {
          const len = d.orig.end - d.orig.start;
          const start = this.snapTime(clamp(d.orig.start + dt, 0, Math.max(0, total - len)), d.id);
          sub.start = S.round(clamp(start, 0, Math.max(0, total - len)), 2);
          sub.end = S.round(sub.start + len, 2);
        } else if (d.mode === 'trim-l') {
          const start = this.snapTime(clamp(d.orig.start + dt, 0, d.orig.end - 0.2), d.id);
          sub.start = S.round(start, 2);
        } else {
          const end = this.snapTime(clamp(d.orig.end + dt, d.orig.start + 0.2, total), d.id);
          sub.end = S.round(end, 2);
        }
      } else if (d.kind === 'sfx') {
        const b = (p.sfx || []).find(x => x.id === d.id);
        if (!b) return;
        const total = S.duration(p);
        if (d.mode === 'move') {
          const start = this.snapTime(clamp(d.orig.start + dt, 0, Math.max(0, total - 0.1)), d.id);
          b.start = S.round(clamp(start, 0, Math.max(0, total - 0.1)), 3);
        } else if (d.mode === 'trim-l') {
          const start = this.snapTime(clamp(d.orig.start + dt, 0, d.orig.start + d.orig.duration - 0.05), d.id);
          const dur = d.orig.start + d.orig.duration - start;
          b.start = S.round(start, 3);
          b.duration = S.round(clamp(dur, 0.05, S.sfxKind(b.kind).duration), 3);
        } else {
          const end = this.snapTime(d.orig.start + d.orig.duration + dt, d.id);
          b.duration = S.round(clamp(end - b.start, 0.05, S.sfxKind(b.kind).duration), 3);
        }
      } else if (d.kind === 'bgm') {
        const bgm = p.bgm;
        if (!bgm || !bgm.mediaId) return;
        if (d.mode === 'move') {
          const start = this.snapTime(Math.max(0, d.orig.trackStart + dt), 'bgm');
          bgm.trackStart = S.round(Math.max(0, start), 3);
        } else if (d.mode === 'trim-l') {
          const len = d.orig.trimEnd - d.orig.trimStart;
          const dts = clamp(dt, -d.orig.trimStart, len - 0.2);
          bgm.trimStart = S.round(d.orig.trimStart + dts, 3);
          bgm.trackStart = S.round(Math.max(0, d.orig.trackStart + dts), 3);
        } else {
          const dur = bgm.duration || d.orig.trimEnd;
          bgm.trimEnd = S.round(clamp(d.orig.trimEnd + dt, bgm.trimStart + 0.2, dur), 3);
        }
      }
      this.opts.touch();
      this._schedule();
    }

    _onUp(e, cancelled) {
      const d = this._drag;
      this._hideSnapLine();
      if (!d) return;
      this._drag = null;
      if (!d.moved) {
        SE.history.abort();
        if (d.kind === 'clip' && d.mode === 'move') this.opts.select('clip', d.id);
        return;
      }
      if (!cancelled && d.kind === 'clip' && d.mode === 'move' && d.targetIndex !== undefined) {
        this._moveClipTo(d.id, d.targetIndex);
      }
      SE.history.end();
      this.render();
      this.updatePlayhead();
      this.opts.commit();
    }

    /* 드래그 중 클립이 놓일 자리(인덱스) */
    _reorderTarget(d, clientX) {
      const p = this.opts.getProject();
      const tl = S.timeline(p);
      const rect = this.content.getBoundingClientRect();
      const x = clientX - rect.left;
      let idx = tl.items.length - 1;
      for (const it of tl.items) {
        const mid = (it.outStart + it.dur / 2) * this.pps;
        if (x < mid) { idx = it.index; break; }
      }
      return idx;
    }

    _moveClipTo(id, targetIndex) {
      const p = this.opts.getProject();
      const from = (p.clips || []).findIndex(c => c.id === id);
      if (from < 0) return;
      const to = clamp(targetIndex, 0, p.clips.length - 1);
      if (from === to) return;
      const [clip] = p.clips.splice(from, 1);
      p.clips.splice(to, 0, clip);
      const last = p.clips[p.clips.length - 1];
      if (last) last.transition = { type: 'none', duration: S.DEFAULT_TRANSITION.duration };
      this.opts.toast(`클립 순서를 ${to + 1}번째로 옮겼습니다.`);
    }

    /* ------------------------------------------------------------ 스크럽 */
    _startScrub(e) {
      if (!(this.opts.getProject().clips || []).length) return;
      e.preventDefault();
      const t = this.snapTime(this.timeAt(e.clientX), null);
      this.opts.seek(t);
      this._scrub = true;
      const move = (ev) => { this.opts.seek(this.snapTime(this.timeAt(ev.clientX), null)); };
      const up = () => {
        this._scrub = false;
        this._hideSnapLine();
        document.removeEventListener('pointermove', move);
        document.removeEventListener('pointerup', up);
      };
      document.addEventListener('pointermove', move);
      document.addEventListener('pointerup', up);
    }

    /* ------------------------------------------------------------ 렌더 */
    _schedule() {
      if (this._raf) return;
      this._raf = requestAnimationFrame(() => { this._raf = 0; this.render(); this.updatePlayhead(); });
    }

    render() {
      const p = this.opts.getProject();
      const sel = this.opts.getSelection();
      const total = S.duration(p);
      const viewW = this.scroll.clientWidth || 320;
      const contentW = Math.max(viewW - 2, total * this.pps + 2);
      this.content.style.width = Math.round(contentW) + 'px';

      /* 눈금 */
      const step = STEP_CANDIDATES.find(s => s * this.pps >= 54) || 600;
      let ruler = '';
      for (let t = 0; t <= Math.max(total, 0) + 1e-6; t += step) {
        if (t > total - step * 0.12 && t > 0) break;
        const label = step < 1 ? S.fmtTime(t, true) : S.fmtTime(t);
        ruler += `<div class="tl-tick" style="left:${(t * this.pps).toFixed(1)}px">${label}</div>`;
      }
      this.ruler.innerHTML = ruler;

      /* 영상/사진 트랙 */
      const tl = S.timeline(p);
      let vh = '';
      tl.items.forEach((it, i) => {
        const item = SE.library.get(it.clip.mediaId);
        const x = it.outStart * this.pps;
        const w = Math.max(16, it.dur * this.pps);
        const isSel = sel.kind === 'clip' && sel.id === it.clip.id;
        const strip = item && item.strip ? `background-image:url('${item.strip}')` : '';
        const name = it.clip.name || (it.clip.kind === 'image' ? '사진' : (it.clip.kind === 'freeze' ? '프리즈' : '영상'));
        const missing = !item ? ' · 미디어 필요' : '';
        const badges = [];
        if (it.clip.speed !== 1) badges.push(it.clip.speed + '×');
        if (it.clip.visual && it.clip.visual.effect !== 'none') badges.push(SE.icons.icon('fx', 'mini', 8));
        if (it.clip.chroma && it.clip.chroma.enabled) badges.push(SE.icons.icon('key', 'mini', 8));
        if (it.clip.reverse) badges.push(SE.icons.icon('reverse', 'mini', 8));
        if ((it.clip.keyframes || []).length) badges.push(SE.icons.icon('keyframe', 'mini', 8));
        if (it.clip.kind === 'freeze') badges.push(SE.icons.icon('freeze', 'mini', 8));
        vh += `<div class="clip-block${isSel ? ' sel' : ''}" data-block="clip" data-id="${esc(it.clip.id)}" data-i="${i}"
            style="left:${x.toFixed(1)}px;width:${w.toFixed(1)}px" title="${esc(name)} · ${it.dur.toFixed(2)}초${missing}">
            <div class="clip-strip" style="${strip}"></div>
            <span class="clip-kind">${SE.icons.icon(it.clip.kind === 'image' ? 'image' : 'film', '', 11)}</span>
            <div class="clip-meta"><span class="nm">${i + 1}·${esc(name)}</span><span class="badge">${it.dur.toFixed(1)}s${badges.length ? ' ' + badges.join('') : ''}</span></div>
            <div class="h l" data-h="l"></div><div class="h r" data-h="r"></div>
          </div>`;
        if (i < tl.items.length - 1) {
          const tr = it.clip.transition || S.DEFAULT_TRANSITION;
          const on = tr.type !== 'none' && S.transitionDuration(it.clip, tl.items[i + 1].clip, tr) > 0;
          const bx = tl.items[i + 1].outStart * this.pps;
          vh += `<button class="tr-btn${on ? ' on' : ''}" type="button" data-i="${i}"
            style="left:${bx.toFixed(1)}px" title="전환: ${S.transitionLabel(tr.type)} — 눌러서 변경">${SE.icons.icon('transition', '', 11)}</button>`;
        }
      });
      if (!tl.items.length) vh = `<div class="lane-empty">${SE.icons.icon('plus', '', 12)}<span>클립을 추가해 영상·사진을 올려놓으세요</span></div>`;
      this.video.innerHTML = vh;

      /* PIP 트랙 */
      let ph = '';
      (p.pips || []).slice().sort((a, b) => a.start - b.start).forEach(pip => {
        const x = pip.start * this.pps;
        const w = Math.max(16, pip.duration * this.pps);
        const isSel = sel.kind === 'pip' && sel.id === pip.id;
        const item = SE.library.get(pip.mediaId);
        const thumb = item && item.thumb ? `background-image:url('${item.thumb}')` : '';
        ph += `<div class="pip-block${isSel ? ' sel' : ''}" data-block="pip" data-id="${esc(pip.id)}"
          style="left:${x.toFixed(1)}px;width:${w.toFixed(1)}px" title="${esc(pip.name || '오버레이')} · ${pip.duration.toFixed(1)}초">
          <div class="pip-thumb" style="${thumb}"></div>
          <span class="pip-lbl">${SE.icons.icon('pip', '', 9)} ${esc(pip.name || 'PIP')}</span>
          <div class="h l" data-h="l"></div><div class="h r" data-h="r"></div>
        </div>`;
      });
      if (!ph) ph = `<div class="lane-empty as-btn" data-add="pip">${SE.icons.icon('pip', '', 11)}<span>＋ PIP 오버레이 추가</span></div>`;
      this.pips.innerHTML = ph;

      /* 자막 트랙 */
      let sh = '';
      (p.subtitles || []).slice().sort((a, b) => a.start - b.start).forEach(sub => {
        const x = sub.start * this.pps;
        const w = Math.max(14, (sub.end - sub.start) * this.pps);
        const isSel = sel.kind === 'sub' && sel.id === sub.id;
        const anim = sub.anim && sub.anim !== 'none' ? ` ${SE.icons.icon('anim', 'mini', 8)}` : '';
        sh += `<div class="sub-block${isSel ? ' sel' : ''}" data-block="sub" data-id="${esc(sub.id)}"
          style="left:${x.toFixed(1)}px;width:${w.toFixed(1)}px" title="${esc(sub.text)}">
          <span class="txt">${esc(sub.text || '자막')}${anim}</span>
          <div class="h l" data-h="l"></div><div class="h r" data-h="r"></div>
        </div>`;
      });
      if (!sh) sh = `<div class="lane-empty">${SE.icons.icon('captions', '', 11)}<span>자막 추가</span></div>`;
      this.subs.innerHTML = sh;

      /* 오디오 트랙 */
      const bgm = p.bgm || {};
      let ah = '';
      if (bgm.mediaId && S.bgmLength(bgm) > 0) {
        const x = Math.max(0, bgm.trackStart) * this.pps;
        const w = Math.max(18, S.bgmLength(bgm) * this.pps);
        const isSel = sel.kind === 'bgm';
        ah += `<div class="audio-block${isSel ? ' sel' : ''}" data-block="bgm" data-id="bgm"
          style="left:${x.toFixed(1)}px;width:${w.toFixed(1)}px" title="${esc(bgm.name || 'BGM')}">
          <canvas></canvas>
          <span class="lbl">${SE.icons.icon('music', '', 9)} ${esc(bgm.name || 'BGM')}${bgm.loop ? ' ' + SE.icons.icon('repeat', '', 9) : ''}</span>
          <div class="h l" data-h="l"></div><div class="h r" data-h="r"></div>
        </div>`;
      } else {
        ah = `<div class="lane-empty">${SE.icons.icon('music', '', 11)}<span>오디오 · BGM 추가</span></div>`;
      }
      this.audio.innerHTML = ah;
      const cv = this.audio.querySelector('canvas');
      const item = bgm.mediaId ? SE.library.get(bgm.mediaId) : null;
      if (cv && item) this._drawWave(cv, item, bgm);

      /* 효과음 트랙 */
      let fh = '';
      (p.sfx || []).slice().sort((a, b) => a.start - b.start).forEach(b => {
        const x = b.start * this.pps;
        const w = Math.max(16, b.duration * this.pps);
        const isSel = sel.kind === 'sfx' && sel.id === b.id;
        fh += `<div class="sfx-block${isSel ? ' sel' : ''}" data-block="sfx" data-id="${esc(b.id)}"
          style="left:${x.toFixed(1)}px;width:${w.toFixed(1)}px" title="${esc(b.name)} · ${b.duration.toFixed(2)}초">
          <span class="sfx-lbl">${SE.icons.icon('sparkle', '', 9)} ${esc(b.name)}</span>
          <div class="h l" data-h="l"></div><div class="h r" data-h="r"></div>
        </div>`;
      });
      if (!fh) fh = `<div class="lane-empty as-btn" data-add="sfx">${SE.icons.icon('sparkle', '', 11)}<span>＋ 효과음 추가</span></div>`;
      this.sfxLane.innerHTML = fh;

      this.updatePlayhead();
    }

    _drawWave(canvas, item, bgm) {
      const w = Math.max(6, Math.round(canvas.clientWidth || 60));
      const h = Math.max(6, Math.round(canvas.clientHeight || 26));
      const dpr = Math.min(2, global.devicePixelRatio || 1);
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      const ctx = canvas.getContext('2d');
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      const peaks = item.peaks;
      if (!peaks || !peaks.length) {
        ctx.strokeStyle = 'rgba(160,255,220,.45)';
        ctx.beginPath(); ctx.moveTo(0, h / 2); ctx.lineTo(w, h / 2); ctx.stroke();
        return;
      }
      const dur = item.duration || bgm.duration || 1;
      const from = clamp(bgm.trimStart / dur, 0, 1);
      const to = clamp(bgm.trimEnd / dur, from + 1e-6, 1);
      ctx.fillStyle = 'rgba(150,232,203,.78)';
      for (let x = 0; x < w; x++) {
        const t0 = from + (to - from) * (x / w);
        const t1 = from + (to - from) * ((x + 1) / w);
        const i0 = Math.floor(t0 * peaks.length);
        const i1 = Math.max(i0 + 1, Math.floor(t1 * peaks.length));
        let peak = 0;
        for (let i = i0; i < i1 && i < peaks.length; i++) if (peaks[i] > peak) peak = peaks[i];
        const bh = Math.max(1, peak * (h - 3));
        ctx.fillRect(x, (h - bh) / 2, 1, bh);
      }
    }

    updatePlayhead() {
      const t = this.opts.getTime();
      const x = t * this.pps;
      this.playhead.style.left = x.toFixed(1) + 'px';
      if (this.opts.isPlaying && this.opts.isPlaying()) {
        const left = this.scroll.scrollLeft;
        const view = this.scroll.clientWidth;
        if (x < left + 10 || x > left + view - 30) {
          this.scroll.scrollLeft = Math.max(0, x - view * 0.35);
        }
      }
    }
  }

  SE.TimelineView = TimelineView;
})(window);
