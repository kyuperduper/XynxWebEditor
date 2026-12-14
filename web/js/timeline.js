/* ============================================================
   timeline.js — 자유 멀티트랙 타임라인 (v3)
   · 눈금자 + 스크럽 플레이헤드 + 줌 슬라이더 + 핀치/Ctrl+휠 줌
   · 트랙 헤더: V1·V2·A1·A2·S1… 이름 + Mute(Solo) / Solo / 눈(숨김) / 잠금 토글
   · 비디오 트랙(V1 베이스 + V2·V3 자유 레이어) · 자막 트랙(S1·S2)
     · 오디오 트랙(A1 BGM · A2·A3 자유 오디오) · PIP · SFX 레인
   · 같은 타입의 위아래 트랙으로 블록 드래그 이동 (V1 ↔ V2, A1 ↔ A2, S1 ↔ S2)
   · 잠긴 트랙은 이동·트림·자르기 모두 차단
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});
  const S = SE.state;
  const BASE_PPS = 60;      /* 줌 1.0 일 때 1초 = 60px */
  const SNAP_PX = 9;
  const RULER_H = 18;
  const RULER_H_M = 26;     /* 모바일: 눈금 글자가 읽히고 손가락으로 잡기 좋은 높이 (CSS --ruler-h 와 같다) */
  const ROW_GAP = 2;
  const ROW_H = { video: 40, audio: 38, subtitle: 26, pip: 24, sfx: 22 };
  /* 모바일(iPhone 세로) — 트랙 이름 + 4개 토글이 손가락 크기(22px)로 들어가는 높이 */
  const ROW_H_M = { video: 44, audio: 44, subtitle: 44, pip: 30, sfx: 30 };
  const MOBILE_MQ = '(max-width:820px)';
  const isMobile = () => !!(global.matchMedia && global.matchMedia(MOBILE_MQ).matches);
  let mobileRows = isMobile();
  const rowH = (type) => (mobileRows ? ROW_H_M : ROW_H)[type] || ROW_H[type];
  const rulerH = () => (mobileRows ? RULER_H_M : RULER_H);

  const STEP_CANDIDATES = [0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300];
  const LONG_PRESS_MS = 380;   /* 손가락으로 클립을 길게 누르면 순서 바꾸기 드래그로 넘어간다 */
  /* 드래그·다듬기 중 가장자리 자동 스크롤 — 손가락을 타임라인 좌/우 끝에 대고 있으면
     그 방향으로 뷰포트가 흘러가며 블록이 계속 늘어나거나 뒤쪽 클립 사이로 이동한다. */
  const EDGE_PX = 44;          /* 뷰포트 가장자리에서 이만큼 안쪽이면 자동 스크롤 시작 */
  const EDGE_MAX_STEP = 16;    /* 프레임당 최대 스크롤 픽셀 (빠르게 흘러도 놓치지 않게) */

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
      this.heads = document.getElementById('trackHeads');
      this.lanes = document.getElementById('tlLanes');
      this.playhead = document.getElementById('playhead');
      this.dockBody = document.querySelector('.dock-body');   /* 모바일 고정 플레이헤드가 붙는 곳 */
      this.emptyLayer = document.getElementById('tlEmptyLayer'); /* 빈 레인 안내 문구 고정 오버레이 */
      this.snapLine = document.getElementById('snapLine');
      this.razorLine = document.getElementById('razorLine');
      this.zoomInput = document.getElementById('tlZoom');
      this.snapBtn = document.getElementById('btnSnap');
      this.toolSelectBtn = document.getElementById('btnToolSelect');
      this.toolRazorBtn = document.getElementById('btnToolRazor');
      this.fitBtn = document.getElementById('btnZoomFit');
      this._drag = null;
      this._reorderTouchBlock = null;   /* 길게 눌러 순서를 바꾸는 동안 손가락 스크롤을 막는 리스너 */
      this._edgeRaf = 0;            /* 가장자리 자동 스크롤 루프 */
      this._edgePoint = null;       /* 그 루프가 쓰는 마지막 포인터 위치 */
      this._edgeBusy = false;       /* 루프가 _onMove 를 부르는 중 — 새 루프를 만들지 않는다 */
      this._raf = 0;
      this._pinch = null;
      this._scrub = false;
      this._scrubDrag = false;      /* 스크럽(플레이헤드 드래그) 중인가 — 이 때만 핀치 줌을 막는다 */
      this._scrubPid = null;        /* 스크럽 중인 포인터 id — 같은 포인터가 또 눌리면 남은 스크럽을 정리한다 */
      this._resumeAfterScrub = false; /* 재생 중 드래그여서 먼저 멈췄다면 손을 띄울 때 다시 재생한다 */
      this._scrubTapCancel = null;  /* 톡 스크럽 대기 중에 핀치가 시작되면 톡을 취소한다 */
      this._scrubReset = null;      /* 블러·백그라운드로 pointerup 을 놓쳤을 때 스크럽 상태를 푼다 */
      /* 중앙 고정 플레이헤드(모바일) — 스크롤 ↔ 시간 동기화 상태 */
      this._centerRaf = 0;          /* 스크롤 → seek 을 프레임당 1회로 합치는 rAF */
      this._centerSyncUntil = 0;    /* 프로그램이 scrollLeft 를 옮기는 동안 스크롤 이벤트를 무시 */
      this._centerSmooth = 0;       /* seek(t) → scrollLeft 부드러운 이동 rAF */
      this._centerRetry = 0;        /* 손가락이 미는 동안 미뤄 둔 동기화 타이머 */
      this._userScrollUntil = 0;    /* 손가락으로 미는 동안에는 seek 가 scrollLeft 를 되돌리지 않는다 */
      this._fromCenterScroll = false; /* 스크롤→seek 로 생긴 시간 변경 — scrollLeft 를 되돌리지 않는다 */
      this._pointers = new Map();
      this._rows = [];
      this.laneEls = new Map();
      this._emptyTop = 0;           /* .tl-scroll 세로 스크롤 위치(가로 스크롤과 무관 — 보통 0) */
      this._bind();
      /* 화면 폭이 820px 경계를 넘나들 때(회전·창 크기) 트랙 높이를 다시 계산한다 */
      if (global.matchMedia) {
        const mq = global.matchMedia(MOBILE_MQ);
        const onMq = (e) => { mobileRows = e.matches; this._schedule(); };
        if (mq.addEventListener) mq.addEventListener('change', onMq);
        else if (mq.addListener) mq.addListener(onMq);
      }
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
        const kind = b.dataset.block;
        if (kind === 'sub') this.opts.openSub(b.dataset.id);
        else if (kind === 'clip' || kind === 'layer') this.opts.openClip(b.dataset.id);
        else if (kind === 'bgm') this.opts.openAudio();
        else if (kind === 'aitem') this.opts.openAudioItem && this.opts.openAudioItem(b.dataset.id);
        else if (kind === 'pip') this.opts.openPip && this.opts.openPip(b.dataset.id);
        else if (kind === 'sfx') this.opts.openSfx && this.opts.openSfx();
      });
      if (this.zoomInput) {
        this.zoomInput.addEventListener('input', (e) => {
          this.setZoom(S.num(e.target.value, 1), true, this.opts.getTime ? this.opts.getTime() : undefined);
        });
      }
      /* 마우스 우클릭 — 타임라인 요소별 컨텍스트 메뉴 (v64) */
      this.scroll.addEventListener('contextmenu', (e) => this._onContextMenu(e));
      if (this.snapBtn) this.snapBtn.addEventListener('click', () => this.toggleSnap());
      if (this.toolSelectBtn) this.toolSelectBtn.addEventListener('click', () => this.setTool('select', true));
      if (this.toolRazorBtn) this.toolRazorBtn.addEventListener('click', () => this.setTool('razor', true));
      if (this.fitBtn) this.fitBtn.addEventListener('click', () => this.fitToView(true));
      this._paintSnapBtn();
      this._paintToolBtns();
      this.content.addEventListener('pointermove', (e) => this._onHover(e));
      this.content.addEventListener('pointerleave', () => this._hideRazorLine());
      this.scroll.addEventListener('scroll', () => {
        this._scrollLeftCache = this.scroll.scrollLeft;
        /* 모바일(<=820px): 중앙 고정 플레이헤드 — 스크롤 위치가 곧 재생 시간 */
        if (this._centerOn()) {
          /* 손가락·iOS 관성 스크롤이 이어지는 동안에는 프로그램 스크롤이 끼어들지 못하게
             스크롤 이벤트마다 만료 시각을 연장한다. 우리가 옮긴 스크롤은 _centerSyncUntil
             구간이라 여기에 해당하지 않는다(재생 중 자동 스크롤이 스스로를 막지 않게). */
          if (!this._centerSmooth && Date.now() >= this._centerSyncUntil) {
            this._userScrollUntil = Math.max(this._userScrollUntil, Date.now() + 280);
          }
          this._onCenterScroll();
        }
        /* 빈 레인 안내 문구는 스크롤 컨테이너 밖 고정 오버레이라 가로 스크롤에 아무것도 하지 않는다.
           (.tl-scroll 이 세로로 스크롤되는 경우에만 오버레이를 세로로 같이 밀어 준다 — 보통 0) */
        const st = this.scroll.scrollTop;
        if (st !== this._emptyTop) { this._emptyTop = st; this._syncEmptyY(); }
      });
      this._scrollLeftCache = 0;
      /* 회전·창 크기 변화로 스크롤 창 폭이 바뀌면 안내 문구 폭도 다시 맞춘다 */
      global.addEventListener('resize', () => this._syncViewW());
      if (global.ResizeObserver) {
        try {
          new global.ResizeObserver(() => this._syncViewW()).observe(this.scroll);
        } catch (_e) { /* ignore */ }
      }

      /* Ctrl(⌘)+휠 → 줄임/늘임 · 트랙패드 핀치(Ctrl+휠)도 같은 길 */
      this.scroll.addEventListener('wheel', (e) => {
        if (!(e.ctrlKey || e.metaKey)) return;
        e.preventDefault();
        const factor = Math.exp(-e.deltaY * 0.0022);
        this.setZoom(this.zoom * factor, true, this.timeAt(e.clientX));
      }, { passive: false });

      /* 두 손가락 핀치 줌 — 플레이헤드를 끌고 있는(스크럽) 중에는 절대 발동하지 않는다.
         (스크럽 도중 두 번째 손가락이 룰러에 닿으면 종전에는 setZoom + scrollLeft 보정이
          같이 튀어 줌 배율이 변했다 — 사용자 피드백의 핵심 원인 중 하나)
         빈 레인을 잠시 눌렀을 때(톡 스크럽 대기)는 핀치를 허용하고, 그 톡은 취소한다. */
      this.scroll.addEventListener('pointerdown', (e) => {
        if (this._scrubDrag || this._drag) return;
        /* 손가락으로 타임라인을 미는 동안에는 seek 가 scrollLeft 를 되돌리지 않게 표시한다 */
        if (e.pointerType === 'touch') this._userScrollUntil = Number.MAX_SAFE_INTEGER;
        this._pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (this._pointers.size === 2) {
          const [a, b] = Array.from(this._pointers.values());
          if (this._scrubTapCancel) { const c = this._scrubTapCancel; this._scrubTapCancel = null; c(); }
          this._pinch = { dist: Math.hypot(a.x - b.x, a.y - b.y) || 1, zoom: this.zoom };
        }
      });
      /* 손가락이 스크롤 영역 밖에서 떨어져도(pointercancel · 요소 밖 pointerup) 추적이 남지 않게 */
      const drop = (e) => {
        this._pointers.delete(e.pointerId);
        if (this._pointers.size < 2) this._pinch = null;
        /* 손을 떼면 자동 스크롤도 즉시 멈춘다(드래그가 끝났거나 취소됐다) */
        if (!this._drag) this._stopEdgeScroll();
        /* 손을 떼면 잠시(320ms) 뒤에 seek 동기화를 다시 허용한다 — 미는 도중의 되돌림 방지 */
        if (this._userScrollUntil === Number.MAX_SAFE_INTEGER) {
          this._userScrollUntil = Date.now() + 320;
        }
      };
      global.addEventListener('pointerup', drop);
      global.addEventListener('pointercancel', drop);
      global.addEventListener('blur', () => {
        this._pointers.clear();
        this._pinch = null;
        this._userScrollUntil = 0;
        this._stopEdgeScroll();
        /* 앱이 백그라운드로 가면 pointerup 을 못 받을 수 있다 — 스크럽 상태가 굳지 않게 푼다 */
        if (this._scrubTapCancel) { const c = this._scrubTapCancel; this._scrubTapCancel = null; c(); }
        if (this._scrubReset) {
          const f = this._scrubReset; this._scrubReset = null;
          f({ type: 'blur' });
        }
        /* 재생 중 드래그로 멈춘 상태라면 다시 재생한다 */
        if (this._resumeAfterScrub) {
          this._resumeAfterScrub = false;
          try { if (this.opts.resumeAfterScrub) this.opts.resumeAfterScrub(); } catch (err) { /* ignore */ }
        }
      });
      this.scroll.addEventListener('pointermove', (e) => {
        if (this._scrubDrag || this._drag) return;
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
        this.opts.toast(this.snap ? '자석 스냅 켜짐 (S) — 플레이헤드·경계에 붙습니다.' : '자석 스냅 꺼짐 (S).', '', 1600, { key: 'snap' });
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
            ? '자르기 도구 (C) — 타임라인 블록을 클릭해 분할 · Ctrl+K 즉시 분할'
            : '선택 도구 (V)',
          '', 1800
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

    /* ================================================================ 마우스 우클릭 (v64)
       타임라인 요소(클립·레이어·PIP·오디오·자막·효과음·BGM·전환 아이콘·빈 레인)에서
       문맥에 맞는 메뉴를 띄운다. 메뉴 구성·실행은 ui.js(openTimelineContextMenu)가 맡는다. */
    _onContextMenu(e) {
      if (!this.opts.contextMenu) return;
      /* 드래그·스크럽 중에는 띄우지 않는다 (놓은 뒤에 다시 우클릭) */
      if (this._drag || this._scrub) return;
      const target = e.target;
      const trBtn = target.closest ? target.closest('.tr-btn') : null;
      const atrBtn = target.closest ? target.closest('.atr-btn') : null;
      const block = target.closest ? target.closest('[data-block]') : null;
      const lane = target.closest ? target.closest('[data-lane]') : null;
      const head = target.closest ? target.closest('[data-track-id]') : null;
      const t = Math.max(0, this.timeAt(e.clientX));
      e.preventDefault();
      e.stopPropagation();
      if (atrBtn) {
        const a = atrBtn.dataset.atrA;
        const b = atrBtn.dataset.atrB;
        if (this.opts.select) this.opts.select('aitem', a);
        this.opts.contextMenu({ kind: 'adissolve', aId: a, bId: b, time: t, x: e.clientX, y: e.clientY }, e.clientX, e.clientY);
        return;
      }
      if (trBtn) {
        const i = Number(trBtn.dataset.i);
        if (this.opts.select) this.opts.select('clip', ((this.opts.getProject().clips || [])[i] || {}).id || null);
        this.opts.contextMenu({
          kind: 'transition', index: i, time: t, x: e.clientX, y: e.clientY,
        }, e.clientX, e.clientY);
        return;
      }
      if (block) {
        const kind = block.dataset.block;
        const id = block.dataset.id;
        const trackId = block.dataset.track || '';
        /* 우클릭한 요소를 먼저 선택해 둔다 — 메뉴 동작이 ‘선택’ 기준으로 안전하게 돈다 */
        if (this.opts.select) this.opts.select(kind, id);
        this.opts.contextMenu({ kind, id, trackId, time: t }, e.clientX, e.clientY);
        return;
      }
      this.opts.contextMenu({
        kind: 'empty', time: t,
        trackId: (head && head.dataset.trackId) || (lane && lane.dataset.trackId) || '',
        lane: (lane && lane.dataset.lane) || '',
      }, e.clientX, e.clientY);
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
        /* 중앙 고정 플레이헤드: 줌을 바꿔도 지금 시간이 중앙에 그대로 머문다 */
        if (this._centerOn()) {
          this._setScroll(clamp((this.opts.getTime ? this.opts.getTime() : 0) * this.pps, 0, this._maxScroll()));
        } else if (anchor !== null && prevOffset !== null && this.scroll) {
          const maxScroll = Math.max(0, this.scroll.scrollWidth - this.scroll.clientWidth);
          this.scroll.scrollLeft = clamp(anchor * this.pps - prevOffset, 0, maxScroll);
        }
      }
    }

    zoomBy(factor, announce) {
      const t = this.opts.getTime ? this.opts.getTime() : 0;
      this.setZoom(this.zoom * factor, true, t);
      if (announce && this.opts.toast) {
        this.opts.toast(`타임라인 줌 ${Math.round(this.zoom * 100)}%`, '', 1000, { key: 'zoom' });
      }
    }

    fitToView(announce) {
      const vw = this.scroll ? this.scroll.clientWidth : 640;
      /* 중앙 고정 플레이헤드에서는 트랙 헤더를 뺀 래인 폭이 타임라인을 보여 주는 폭이다 */
      const headW = this._centerOn() && this.heads ? this.heads.getBoundingClientRect().width : 0;
      const avail = Math.max(120, vw - headW);
      const fit = SE.shortcuts
        ? SE.shortcuts.computeFitZoom(this.total, avail, BASE_PPS, 0.08, 8)
        : clamp((Math.max(120, avail - 36)) / (Math.max(0.4, this.total) * BASE_PPS), 0.08, 8);
      this.setZoom(fit, true);
      if (this.scroll) {
        if (this._centerOn()) this._setScroll(clamp((this.opts.getTime ? this.opts.getTime() : 0) * this.pps, 0, this._maxScroll()));
        else this.scroll.scrollLeft = 0;
      }
      if (announce && this.opts.toast) {
        this.opts.toast(`전체 타임라인 맞춤 (${Math.round(this.zoom * 100)}%)`, '', 1200, { key: 'zoom' });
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
      for (const track of S.tracksOf(p, 'video')) {
        if (track.legacy === 'clips') continue;
        for (const item of S.trackItems(p, track)) {
          if (item.id === ignoreId) continue;
          pts.push(item.tlStart, S.layerEnd(item));
        }
      }
      for (const s of S.allSubtitles(p)) pts.push(s.start, s.end);
      for (const pip of p.pips || []) { if (pip.id === ignoreId) continue; pts.push(pip.start, pip.start + pip.duration); }
      for (const b of p.sfx || []) { if (b.id === ignoreId) continue; pts.push(b.start, b.start + b.duration); }
      for (const track of S.tracksOf(p, 'audio')) {
        if (track.legacy === 'bgm' || track.legacy === 'sfx') continue;
        for (const item of S.trackItems(p, track)) {
          if (item.id === ignoreId) continue;
          pts.push(item.start, item.start + S.audioItemDuration(item));
        }
      }
      if (p.bgm && p.bgm.mediaId) pts.push(p.bgm.trackStart || 0, (p.bgm.trackStart || 0) + S.bgmLength(p.bgm));
      return pts;
    }

    snapTime(t, ignoreId) {
      if (!this.snap) { this._hideSnapLine(); return t; }
      const thr = this.snapPx() / this.pps;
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

    /* 이동 중인 블록의 **양끝**(시작점·오른쪽 끝)을 모두 스냅 후보로 본다.
       오디오 블록만 시작점만 보면, 앞 클립 끝에 오른쪽 끝을 맞추고 싶을 때 붙지 않는다.
       두 후보 중 더 가까운 경계를 잡고, 스냅 선은 실제로 붙은 지점에 그린다. */
    snapSpan(start, dur, ignoreId) {
      if (!this.snap) { this._hideSnapLine(); return start; }
      const thr = this.snapPx() / this.pps;
      const end = start + dur;
      let bestD = thr;
      let bestStart = null;
      let bestLine = 0;
      for (const c of this._snapPoints(ignoreId)) {
        const dS = Math.abs(c - start);
        if (dS <= bestD) { bestD = dS; bestStart = c; bestLine = c; }
        const dE = Math.abs(c - end);
        if (dE < bestD) { bestD = dE; bestStart = c - dur; bestLine = c; }
      }
      if (bestStart === null) { this._hideSnapLine(); return start; }
      const total = S.duration(this.opts.getProject());
      const at = clamp(bestStart, 0, Math.max(0, total));
      this._showSnapLine(bestLine + (at - bestStart));
      return at;
    }

    /* 스냅 반경 — 손가락 터치는 9px 로는 잘 안 붙어 보여 조금 넓힌다 (데스크톱은 그대로) */
    snapPx() { return mobileRows ? 13 : SNAP_PX; }

    _showSnapLine(t) {
      if (!this.snapLine) return;
      this.snapLine.hidden = false;
      this.snapLine.style.left = (t * this.pps).toFixed(1) + 'px';
    }
    _hideSnapLine() { if (this.snapLine) this.snapLine.hidden = true; }

    /* ------------------------------------------------------------ 드래그 */
    _onDown(e) {
      /* v64 — 우클릭(보조 버튼)은 드래그·스크럽을 시작하지 않는다. 컨텍스트 메뉴가 맡는다. */
      if (e.button !== undefined && e.button !== 0) return;
      /* 스크럽 중 들어온 두 번째 손가락은 무시 — 핀치 줌·블록 드래그로 번지지 않게 */
      if (this._scrub) return;
      const trBtn = e.target.closest('.tr-btn');
      if (trBtn) {
        e.preventDefault();
        this.opts.openTransition(Number(trBtn.dataset.i));
        return;
      }
      /* v66 — 오디오 디졸브 버튼(⋈): 두 오디오 블록 경계. 탭하면 디졸브 시트를 연다 */
      const atrBtn = e.target.closest('.atr-btn');
      if (atrBtn) {
        e.preventDefault();
        if (this.opts.openAudioDissolve) this.opts.openAudioDissolve(atrBtn.dataset.atrA, atrBtn.dataset.atrB);
        return;
      }
      /* 페이드 핸들(◐) — 첫 클립 왼쪽 끝·마지막 클립 오른쪽 끝. 탭하면 0.8초 토글 */
      const fadeBtn = e.target.closest('[data-fade]');
      if (fadeBtn) {
        const act = () => { if (this.opts.toggleFade) this.opts.toggleFade(fadeBtn.dataset.id, fadeBtn.dataset.fade); };
        /* 손가락은 톡(=편집)만 — 그 자리에서 밀기 시작하면 타임라인 스크롤에 양보한다 */
        if (e.pointerType === 'touch') { this._armTap(e, act); return; }
        e.preventDefault();
        act();
        return;
      }
      const tbtn = e.target.closest('.tbtn');
      if (tbtn) {
        e.preventDefault();
        if (this.opts.toggleTrack) this.opts.toggleTrack(tbtn.dataset.track, tbtn.dataset.tt);
        return;
      }
      const delBtn = e.target.closest('[data-track-del]');
      if (delBtn) {
        e.preventDefault();
        if (this.opts.removeTrack) this.opts.removeTrack(delBtn.dataset.trackDel);
        return;
      }
      const addBtn = e.target.closest('[data-add]');
      if (addBtn) {
        const act = () => {
          if (addBtn.dataset.add === 'pip' && this.opts.addPip) this.opts.addPip();
          if (addBtn.dataset.add === 'sfx' && this.opts.openSfx) this.opts.openSfx();
          if (addBtn.dataset.add === 'track-media' && this.opts.addTrackMedia) this.opts.addTrackMedia(addBtn.dataset.track || addBtn.dataset.trackId);
          if (addBtn.dataset.add === 'track-audio' && this.opts.addTrackAudio) this.opts.addTrackAudio(addBtn.dataset.track || addBtn.dataset.trackId);
        };
        /* 빈 레인 안내 버튼은 레인 가운데 넓게 놓인다 — 손가락으로 밀 때는 스크롤을 막지 않게 톡만 받는다 */
        if (e.pointerType === 'touch') { this._armTap(e, act); return; }
        e.preventDefault();
        act();
        return;
      }
      const block = e.target.closest('[data-block]');
      if (!block) {
        /* 모바일 중앙 고정 플레이헤드: 빈 레인·눈금자의 스와이프는 타임라인 가로 스크롤로 넘긴다 */
        if (this._centerOn()) return;
        /* 눈금자·플레이헤드 ▼ 손잡이에서 잡았을 때는 손가락도 바로 드래그 스크럽.
           그 밖의 빈 레인은 종전처럼 톡(tap)으로만 스크럽하고 스와이프는 가로 스크롤에 양보한다. */
        const scrubZone = e.target.closest('.tl-ruler, .tl-playhead');
        this._startScrub(e, { drag: !!scrubZone });
        return;
      }

      const kind = block.dataset.block;
      const id = block.dataset.id;
      const trackId = block.dataset.track || '';
      const handle = e.target.closest('.h');
      const p = this.opts.getProject();
      const track = trackId ? S.trackById(p, trackId) : null;

      /* 손가락(touch): 아직 선택되지 않은 블록은 '톡 = 선택'만 한다.
         블록이 touch-action:pan-x 라서 스와이프는 그대로 타임라인 가로 스크롤로 넘어가고,
         선택된 블록을 다시 잡으면(그때는 touch-action:none) 종전처럼 드래그·트림한다. */
      if (e.pointerType === 'touch' && !handle && this.tool !== 'razor'
          && !block.classList.contains('sel')) {
        if (track && track.locked) {
          if (this.opts.toast) this.opts.toast(`${track.name} 트랙은 잠겨 있습니다 — 헤더의 자물쇠를 먼저 풀어 주세요.`, '', 2200);
          this.opts.select(null, null);
          return;
        }
        /* 비디오 클립은 길게 누르면(V1 클립) 또는 선택된 상태에서 바로 끌면 순서 바꾸기.
           길게 누르는 동안 움직이지 않았으면 종전처럼 톡 = 선택이다. */
        if (kind === 'clip') { this._armLongPress(e, block, id, trackId); return; }
        this._armTapSelect(e, kind === 'bgm' ? 'bgm' : kind, kind === 'bgm' ? 'bgm' : id);
        return;
      }

      e.preventDefault();
      if (track && track.locked) {
        if (this.opts.toast) this.opts.toast(`${track.name} 트랙은 잠겨 있습니다 — 헤더의 자물쇠를 먼저 풀어 주세요.`, '', 2200);
        this.opts.select(null, null);
        return;
      }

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
        this._beginDrag(e, {
          kind, id, mode, block, trackId,
          orig: { start: clip.start, end: clip.end, tlStart: S.clipStart(p, clip.id), dur: S.clipDuration(clip) },
        });
        return;
      }
      if (kind === 'layer') {
        const item = this._findLayer(p, id);
        if (!item) return;
        if (this.tool === 'razor' && !handle && this.opts.splitItemAtTime) {
          const rawT = this.timeAt(e.clientX);
          const cutT = this.snap ? this.snapTime(rawT, '__razor__') : rawT;
          this._hideSnapLine();
          this.opts.seek(cutT);
          this.opts.splitItemAtTime('layer', id, cutT);
          return;
        }
        this.opts.select('layer', id);
        if (this.opts.onSelect) this.opts.onSelect();
        const mode = handle ? (handle.dataset.h === 'l' ? 'trim-l' : 'trim-r') : 'move';
        this._beginDrag(e, {
          kind, id, mode, block, trackId,
          orig: { tlStart: item.tlStart, start: item.start, end: item.end },
        });
        return;
      }
      if (kind === 'pip') {
        const pip = (p.pips || []).find(x => x.id === id);
        if (!pip) return;
        this.opts.select('pip', id);
        if (this.opts.onSelect) this.opts.onSelect();
        const mode = handle ? (handle.dataset.h === 'l' ? 'trim-l' : 'trim-r') : 'move';
        this._beginDrag(e, { kind, id, mode, block, trackId, orig: { start: pip.start, duration: pip.duration } });
        return;
      }
      if (kind === 'sub') {
        const sub = this._findSub(p, id);
        if (!sub) return;
        this.opts.select('sub', id);
        if (this.opts.onSelect) this.opts.onSelect();
        const mode = handle ? (handle.dataset.h === 'l' ? 'trim-l' : 'trim-r') : 'move';
        this._beginDrag(e, { kind, id, mode, block, trackId, orig: { start: sub.start, end: sub.end } });
        return;
      }
      if (kind === 'aitem') {
        const item = this._findAudioItem(p, id);
        if (!item) return;
        if (this.tool === 'razor' && !handle && this.opts.splitItemAtTime) {
          const rawT = this.timeAt(e.clientX);
          const cutT = this.snap ? this.snapTime(rawT, '__razor__') : rawT;
          this._hideSnapLine();
          this.opts.seek(cutT);
          this.opts.splitItemAtTime('aitem', id, cutT);
          return;
        }
        const wasSelected = block.classList.contains('sel');
        this.opts.select('aitem', id);
        if (this.opts.onSelect) this.opts.onSelect();
        const mode = handle ? (handle.dataset.h === 'l' ? 'trim-l' : 'trim-r') : 'move';
        this._beginDrag(e, {
          kind, id, mode, block, trackId, wasSelected,
          orig: { start: item.start, duration: item.duration, trimStart: item.trimStart, trimEnd: item.trimEnd },
        });
        return;
      }
      if (kind === 'sfx') {
        const b = (p.sfx || []).find(x => x.id === id);
        if (!b) return;
        this.opts.select('sfx', id);
        if (this.opts.onSelect) this.opts.onSelect();
        const mode = handle ? (handle.dataset.h === 'l' ? 'trim-l' : 'trim-r') : 'move';
        this._beginDrag(e, {
          kind, id, mode, block, trackId, wasSelected: block.classList.contains('sel'),
          orig: { start: b.start, duration: b.duration },
        });
        return;
      }
      if (kind === 'bgm') {
        const bgm = p.bgm;
        this.opts.select('bgm', 'bgm');
        if (this.opts.onSelect) this.opts.onSelect();
        const mode = handle ? (handle.dataset.h === 'l' ? 'trim-l' : 'trim-r') : 'move';
        this._beginDrag(e, {
          kind, id, mode, block, trackId, wasSelected: block.classList.contains('sel'),
          orig: { trackStart: bgm.trackStart, trimStart: bgm.trimStart, trimEnd: bgm.trimEnd },
        });
      }
    }

    /* ------------------------------------------------ 가장자리 자동 스크롤 */
    /* 제스처(_drag) 중에만 돈다 — 플레이헤드 스크럽은 _scrub 쪽 규칙을 그대로 쓴다.
       지금 포인터가 좌(-1)/우(+1) 자동 스크롤 구간에 있는가 (뷰포트 밖이면 0) */
    _edgeDir(x, y) {
      const sc = this.scroll;
      if (!sc) return 0;
      const r = sc.getBoundingClientRect();
      if (!r.width) return 0;
      /* 타임라인 뷰포트 밖으로 세로로 벗어나면(다른 패널 위) 흘리지 않는다 */
      if (y < r.top - 12 || y > r.bottom + 12) return 0;
      if (x <= r.left + EDGE_PX) return -1;
      if (x >= r.right - EDGE_PX) return 1;
      return 0;
    }

    _edgeScrollUpdate(x, y, pointerId) {
      if (!this._drag) { this._stopEdgeScroll(); return; }
      this._edgePoint = { x, y, pointerId };
      /* 가장자리가 아니면 루프를 만들지도, 돌리지도 않는다 */
      if (!this._edgeDir(x, y)) { this._stopEdgeScroll(); return; }
      /* 이미 도는 루프(또는 루프가 부른 _onMove)가 새 위치를 그대로 쓴다 */
      if (this._edgeBusy || this._edgeRaf) return;
      this._edgeRaf = requestAnimationFrame(() => this._edgeTick());
    }

    _stopEdgeScroll() {
      if (this._edgeRaf) {
        cancelAnimationFrame(this._edgeRaf);
        this._edgeRaf = 0;
      }
      this._edgePoint = null;
    }

    /* 한 프레임 분량만큼 스크롤한다. 실제로 움직였으면 true. */
    _edgeScrollStep(x, y) {
      const sc = this.scroll;
      const d = this._drag;
      if (!sc || !d) return false;
      const dir = this._edgeDir(x, y);
      if (!dir) return false;
      const r = sc.getBoundingClientRect();
      /* 가장자리에 깊이 들어갈수록 빠르게 (44px → 3px, 0px → 16px) */
      const depth = dir < 0 ? (r.left + EDGE_PX - x) : (x - (r.right - EDGE_PX));
      const step = Math.min(EDGE_MAX_STEP, Math.max(3, depth * 0.36)) * dir;
      const max = Math.max(0, sc.scrollWidth - sc.clientWidth);
      const before = sc.scrollLeft;
      /* 자동 스크롤이 모바일 중앙 플레이헤드를 통해 seek 를 부르지 않게 잠깐 가드한다 */
      this._centerSyncUntil = Math.max(this._centerSyncUntil || 0, Date.now() + 140);
      sc.scrollLeft = clamp(before + step, 0, max);
      const moved = sc.scrollLeft - before;
      if (!moved) return false;                       /* 이미 끝에 닿았다 */
      d.autoScroll = (d.autoScroll || 0) + moved;
      this._scrollLeftCache = sc.scrollLeft;
      return true;
    }

    _edgeTick() {
      this._edgeRaf = 0;
      const d = this._drag;
      const pt = this._edgePoint;
      if (!d || !pt) return;
      if (!this._edgeScrollStep(pt.x, pt.y)) return;    /* 가장자리 밖·끝 → 루프 정지 */
      /* 스크롤된 만큼 같은 손가락 위치로 드래그 계산을 다시 한다 —
         다듬기 길이·이동 위치·순서 삽입 자리·제스처 토스트가 계속 갱신된다 */
      this._edgeBusy = true;
      try {
        this._onMove({ clientX: pt.x, clientY: pt.y, pointerId: pt.pointerId });
      } finally {
        this._edgeBusy = false;
      }
      if (!this._drag) return;
      this._edgeRaf = requestAnimationFrame(() => this._edgeTick());
    }

    _findLayer(project, id) {
      for (const track of S.tracksOf(project, 'video')) {
        if (track.legacy === 'clips') continue;
        const hit = S.trackItems(project, track).find(it => it.id === id);
        if (hit) return hit;
      }
      return null;
    }

    _findSub(project, id) {
      const hit = (project.subtitles || []).find(s => s.id === id);
      if (hit) return hit;
      for (const track of S.tracksOf(project, 'subtitle')) {
        if (track.legacy === 'subtitles') continue;
        const it = S.trackItems(project, track).find(s => s.id === id);
        if (it) return it;
      }
      return null;
    }

    _findAudioItem(project, id) {
      for (const track of S.tracksOf(project, 'audio')) {
        if (track.legacy) continue;
        const hit = S.trackItems(project, track).find(it => it.id === id);
        if (hit) return hit;
      }
      return null;
    }

    /* 손가락 '톡'만 실행으로 인정한다 — 그 자리에서 밀기 시작하면(스크롤) 실행하지 않는다 */
    _armTap(e, fn) {
      const sx = e.clientX;
      const sy = e.clientY;
      const cleanup = () => {
        document.removeEventListener('pointerup', onUp);
        document.removeEventListener('pointercancel', onCancel);
      };
      const onUp = (ev) => {
        cleanup();
        const dx = Math.abs((ev && ev.clientX != null ? ev.clientX : sx) - sx);
        const dy = Math.abs((ev && ev.clientY != null ? ev.clientY : sy) - sy);
        if (dx >= 8 || dy >= 8) return;
        fn();
      };
      const onCancel = () => cleanup();
      document.addEventListener('pointerup', onUp);
      document.addEventListener('pointercancel', onCancel);
    }

    /* 손가락 '톡'만 선택으로 인정한다 — 스와이프(가로 스크롤)와 겹치지 않게 */
    _armTapSelect(e, kind, id) {
      const startX = e.clientX;
      const startY = e.clientY;
      const cleanup = () => {
        document.removeEventListener('pointerup', onUp);
        document.removeEventListener('pointercancel', onCancel);
      };
      const onUp = (ev) => {
        cleanup();
        const dx = Math.abs((ev && ev.clientX != null ? ev.clientX : startX) - startX);
        const dy = Math.abs((ev && ev.clientY != null ? ev.clientY : startY) - startY);
        if (dx >= 8 || dy >= 8) return;
        this.opts.select(kind, id);
        /* 선택 표시(.sel)·트림 핸들을 바로 보여 준다 — 그래야 다음 손가락에 touch-action:none 이 걸려 드래그된다 */
        this.render();
        this.updatePlayhead();
        if (this.opts.onSelect) this.opts.onSelect();
      };
      const onCancel = () => cleanup();
      document.addEventListener('pointerup', onUp);
      document.addEventListener('pointercancel', onCancel);
    }

    _beginDrag(e, drag) {
      drag.startX = e.clientX;
      drag.startY = e.clientY;
      drag.moved = false;
      drag.pps = this.pps;
      drag.grab = Math.max(0, (this.opts.getTime ? this.opts.getTime() : 0) - 0);
      drag.label = drag.kind + ':' + drag.mode;
      this._drag = drag;
      const names = { clip: '클립 편집', layer: '레이어 편집', sub: '자막 편집', bgm: 'BGM 편집', pip: 'PIP 편집', sfx: '효과음 편집', aitem: '오디오 편집' };
      SE.history.begin(names[drag.kind] || '편집');
    }

    /* ------------------------------------------------------ 드래그·다듬기 실시간 안내 */
    /* 손가락이 움직이는 동안 "지금 무엇을 얼마나 옮기고 있는지"를 한 자리에서 보여 준다.
       반드시 같은 키('tl-gesture')의 제자리 교체 토스트를 쓴다 — 이동·다듬기마다 새 토스트가
       위아래로 쌓이면 화면이 가득 차고 지금 값이 무엇인지 읽을 수 없다. */
    _gesture(text) {
      if (!text || !this.opts.toast) return;
      this.opts.toast(text, '', 1500, { key: 'tl-gesture' });
    }

    /* 3.25s 처럼 소수 둘째 자리까지 — 다듬기 값이 0.01초 단위로 바뀌는 것을 그대로 보여 준다 */
    _gSec(v) { return Math.max(0, S.num(v, 0)).toFixed(2) + 's'; }

    _gSpan(start, dur) {
      const a = Math.max(0, S.num(start, 0));
      return this._gSec(a) + '~' + this._gSec(a + Math.max(0, S.num(dur, 0)));
    }

    /* 블록 라벨이 길면 토스트가 한 줄을 넘긴다 — 12자까지만 */
    _gName(raw, fallback) {
      const t = String(raw == null ? '' : raw).trim() || String(fallback || '');
      return t.length > 12 ? t.slice(0, 12) + '…' : t;
    }

    _gMoveTrim(label, d, start, dur) {
      const len = Math.max(0, S.num(dur, 0));
      if (d.mode === 'move') return `${label} 이동 · ${this._gSpan(start, len)}`;
      return `${label} 다듬기 · ${this._gSpan(start, len)} (길이 ${len.toFixed(1)}s)`;
    }

    /* 지금 조작 중인 항목의 안내 문구 — 값은 매번 프로젝트에서 새로 읽는다(제자리 갱신) */
    _gestureFor(d, p) {
      if (!d || !p) return '';
      const track = d.trackId ? S.trackById(p, d.trackId) : null;
      const tname = track && track.name ? track.name : '';
      if (d.kind === 'clip') {
        const clip = (p.clips || []).find(c => c.id === d.id);
        if (!clip) return '';
        const name = this._gName(clip.name, S.clipKindLabel(clip));
        const dur = S.clipDuration(clip);
        if (d.mode === 'move') {
          if (d.dropTrackId) {
            const to = S.trackById(p, d.dropTrackId);
            return `${name} 이동 · ${to ? to.name : ''} 트랙`;
          }
          /* v64 — 자유 배치: 자리(초)와 앞 빈 공간을 그대로 보여 준다 */
          const gap = S.gapBeforeClip(p, clip.id);
          return `${name} 이동 · ${S.num(clip.tlStart, 0).toFixed(2)}초`
            + (gap > S.GAP_EPS ? ` (앞 빈 공간 ${gap.toFixed(2)}s)` : '');
        }
        /* 사진·프리즈는 원본 인점이 없다 — 앞을 당겨도 길이만 줄어든다 */
        if (S.isStill(clip)) {
          const idx = (p.clips || []).indexOf(clip);
          const after = S.v1Gaps(p).find(g => g.index === idx + 1);
          return `${d.mode === 'trim-l' ? '앞' : '뒤'} 다듬기 · 길이 ${dur.toFixed(1)}s`
            + (after ? ` · 뒤 빈 공간 ${after.duration.toFixed(1)}s` : '');
        }
        return d.mode === 'trim-l'
          ? `앞 다듬기 · ${this._gSec(clip.start)} (길이 ${dur.toFixed(1)}s)`
          : `뒤 다듬기 · ${this._gSec(clip.end)} (길이 ${dur.toFixed(1)}s)`;
      }
      if (d.kind === 'layer') {
        const item = this._findLayer(p, d.id);
        if (!item) return '';
        const dur = S.clipDuration(item);
        const label = (tname ? tname + ' ' : '') + this._gName(item.name, '레이어');
        return this._gMoveTrim(label, d, S.num(item.tlStart, 0), dur);
      }
      if (d.kind === 'sub') {
        const sub = this._findSub(p, d.id);
        if (!sub) return '';
        return this._gMoveTrim(tname || '자막', d, sub.start, Math.max(0, sub.end - sub.start));
      }
      if (d.kind === 'aitem') {
        const item = this._findAudioItem(p, d.id);
        if (!item) return '';
        const text = this._gMoveTrim(tname || '오디오', d, item.start, S.audioItemDuration(item));
        /* 원본 선두까지 다 늘렸으면 더 왼쪽으로 늘어나지 않는다(v65) — 왜 멈칫는지 한 줄로 알려 준다.
           막힌 하한은 드래그를 시작할 때의 원본 상태로 계산한다(원본 선두 = start - trimStart). */
        if (d.mode === 'trim-l' && !item.loop && item.trimStart <= 0.001) {
          const floor = d.orig ? Math.max(0, S.num(d.orig.start, 0) - S.num(d.orig.trimStart, 0))
            : Math.max(0, S.num(item.start, 0) - S.num(item.trimStart, 0));
          if (Math.abs(S.num(item.start, 0) - floor) < 0.02) return text + ' · 원본 앞머리까지';
        }
        return text;
      }
      if (d.kind === 'pip') {
        const pip = (p.pips || []).find(x => x.id === d.id);
        if (!pip) return '';
        return this._gMoveTrim(this._gName(pip.name, 'PIP'), d, pip.start, pip.duration);
      }
      if (d.kind === 'sfx') {
        const b = (p.sfx || []).find(x => x.id === d.id);
        if (!b) return '';
        return this._gMoveTrim(this._gName(b.name, '효과음'), d, b.start, b.duration);
      }
      if (d.kind === 'bgm') {
        const bgm = p.bgm;
        if (!bgm) return '';
        return this._gMoveTrim('BGM', d, bgm.trackStart, S.bgmLength(bgm));
      }
      return '';
    }

    /* 손가락으로 길게 누르기 — 380ms 동안 거의 움직이지 않으면 클립 순서 바꾸기 드래그를 연다.
       그 전에 밀기 시작하면 종전처럼 타임라인 가로 스크롤에 양보한다(아무 일도 하지 않는다). */
    _armLongPress(e, block, id, trackId) {
      const startX = e.clientX;
      const startY = e.clientY;
      const pid = e.pointerId;
      let done = false;
      const cleanup = () => {
        global.clearTimeout(timer);
        document.removeEventListener('pointermove', onMove);
        document.removeEventListener('pointerup', onUp);
        document.removeEventListener('pointercancel', onUp);
      };
      const activate = () => {
        if (done) return;
        done = true;
        cleanup();
        const p = this.opts.getProject();
        const clip = (p.clips || []).find(c => c.id === id);
        if (!clip) return;
        const track = trackId ? S.trackById(p, trackId) : null;
        if (track && track.locked) {
          if (this.opts.toast) this.opts.toast(`${track.name} 트랙은 잠겨 있습니다 — 헤더의 자물쇠를 먼저 풀어 주세요.`, '', 2200);
          return;
        }
        block.classList.add('reorder-hint');
        this._blockTouchScroll();
        SE.history.begin('클립 이동');
        const d = {
          kind: 'clip', id, mode: 'move', block, trackId, longPress: true,
          startX, startY, pps: this.pps, moved: false,
          orig: { start: clip.start, end: clip.end, tlStart: S.clipStart(p, clip.id), dur: S.clipDuration(clip) },
        };
        this._drag = d;
        /* v64 — V1 은 자유 배치다. 손가락으로 끌면 클립이 시간축에서 그대로 움직인다
           (삽입 바·고스트 없이 타임라인 블록 자체가 따라온다). */
        /* 길게 눌러 잡은 자리가 가장자리라면 바로 자동 스크롤을 건다 */
        this._edgeScrollUpdate(startX, startY, pid);
        try { if (global.navigator && global.navigator.vibrate) global.navigator.vibrate(12); } catch (err) { /* 무진동 기기 */ }
      };
      const timer = global.setTimeout(activate, LONG_PRESS_MS);
      const onMove = (ev) => {
        if (ev.pointerId !== pid) return;
        if (Math.abs(ev.clientX - startX) > 8 || Math.abs(ev.clientY - startY) > 8) { done = true; cleanup(); }
      };
      const onUp = (ev) => {
        if (ev && ev.pointerId !== undefined && ev.pointerId !== pid) return;
        done = true;
        cleanup();
        if (this._drag) return;      /* 길게 누르기가 발동됐으면 _onUp 이 마무리한다 */
        /* 짧은 톡 = 선택 (종전 동작) */
        this.opts.select('clip', id);
        this.render();
        this.updatePlayhead();
        if (this.opts.onSelect) this.opts.onSelect();
      };
      document.addEventListener('pointermove', onMove);
      document.addEventListener('pointerup', onUp);
      document.addEventListener('pointercancel', onUp);
    }

    /* 순서 바꾸기 중에는 손가락이 타임라인을 스크롤하지 못하게 한다 (길게 눌러 잡은 뒤에 붙이므로
       이 시점에는 아직 스크롤이 시작되지 않았다 — preventDefault 가 먹는다) */
    _blockTouchScroll() {
      if (this._reorderTouchBlock) return;
      this._reorderTouchBlock = (ev) => {
        if (!this._drag || !this._drag.longPress) return;
        if (ev.cancelable) ev.preventDefault();
      };
      document.addEventListener('touchmove', this._reorderTouchBlock, { passive: false });
    }

    _unblockTouchScroll() {
      if (!this._reorderTouchBlock) return;
      document.removeEventListener('touchmove', this._reorderTouchBlock);
      this._reorderTouchBlock = null;
    }

    /* V1 클립 레인 요소 (삽입 바를 그릴 ) */
    _v1Lane() {
      const p = this.opts.getProject();
      const v1 = S.tracksOf(p, 'video').find(tr => tr.legacy === 'clips');
      return (v1 && this.laneEls.get(v1.id)) || null;
    }

    /* 끌고 있는 클립의 짧은 썸네일 카드 + 놓일 자리 삽입 바.
       원래 길이가 60초짜리 긴 클립이어도 카드는 같은 크기로 손가락을 따라온다. */
    _ensureGhost(d) {
      if (d.ghost) return d.ghost;
      const p = this.opts.getProject();
      const idx = (p.clips || []).findIndex(c => c.id === d.id);
      const clip = idx >= 0 ? p.clips[idx] : null;
      if (!clip) return null;
      const item = (SE.library && SE.library.get) ? SE.library.get(clip.mediaId) : null;
      const thumb = item ? (item.thumb || item.strip || '') : '';
      const name = clip.name || S.clipKindLabel(clip);
      const layer = document.createElement('div');
      layer.className = 'tl-drag-layer';
      const ghost = document.createElement('div');
      ghost.className = 'tl-ghost';
      ghost.dataset.clipId = clip.id;
      ghost.innerHTML = `<span class="g-num">${idx + 1}</span>`
        + `<span class="g-thumb"${thumb ? ` style="background-image:url('${thumb}')"` : ''}></span>`
        + `<span class="g-meta"><b class="g-name">${esc(name)}</b><em class="g-dur">${S.clipDuration(clip).toFixed(1)}s</em></span>`;
      const bar = document.createElement('div');
      bar.className = 'tl-drop-bar';
      bar.hidden = true;
      const lab = document.createElement('div');
      lab.className = 'tl-drop-lab';
      lab.hidden = true;
      layer.appendChild(ghost);
      layer.appendChild(bar);
      layer.appendChild(lab);
      global.document.body.appendChild(layer);
      d.ghost = ghost; d.bar = bar; d.lab = lab; d.layer = layer;
      if (d.block) d.block.classList.add('dragging');
      return ghost;
    }

    /* 순서 바꾸기 드래그의 실시간 그림 — 카드 위치 · 삽입 바 · "n번째로" 라벨 */
    _paintReorder(d, clientX, clientY) {
      if (!this._ensureGhost(d)) return;
      d.ghost.style.left = clientX.toFixed(1) + 'px';
      /* 카드는 손가락(포인터) 위쪽에 띄워 삽입 바를 가리지 않는다 */
      d.ghost.style.top = Math.max(22, clientY - 62).toFixed(1) + 'px';
      d.pointerY = clientY;
      const to = d.targetIndex === undefined ? this._reorderTarget(d, clientX) : d.targetIndex;
      const p = this.opts.getProject();
      const tl = S.timeline(p);
      const lane = this._v1Lane();
      if (!lane) { d.bar.hidden = true; d.lab.hidden = true; return; }
      const others = tl.items.filter(it => it.clip.id !== d.id);
      const boundary = to < others.length ? others[to].outStart
        : (others.length ? others[others.length - 1].outEnd : 0);
      const contentRect = this.content.getBoundingClientRect();
      const laneRect = lane.getBoundingClientRect();
      const x = contentRect.left + boundary * this.pps;
      d.bar.hidden = false;
      d.bar.style.left = (x - 2).toFixed(1) + 'px';
      d.bar.style.top = (laneRect.top - 1).toFixed(1) + 'px';
      d.bar.style.height = Math.max(12, laneRect.height + 2).toFixed(1) + 'px';
      d.lab.hidden = false;
      d.lab.textContent = `${to + 1}번째로`;
      /* 토스트도 같은 자리에서 "순서 이동 · 이름 → n번째" 로 갱신된다 */
      this._gesture(this._gestureFor(Object.assign({}, d, { targetIndex: to }), p));
      /* 라벨은 삽입 바 오른쪽에 — 카드·바를 가리지 않는다 */
      const labX = x + 9;
      d.lab.style.left = clamp(labX, laneRect.left + 4, Math.max(laneRect.left + 4, laneRect.right - 64)).toFixed(1) + 'px';
      d.lab.style.top = (laneRect.top + 12).toFixed(1) + 'px';
    }

    _endReorder(d) {
      this._unblockTouchScroll();
      if (!d) return;
      if (d.layer && d.layer.remove) d.layer.remove();
      if (d.block) {
        d.block.classList.remove('dragging');
        d.block.classList.remove('reorder-hint');
      }
      d.ghost = null; d.bar = null; d.lab = null; d.layer = null;
    }

    /* 드래그 위치의 트랙 (같은 타입만) */
    _trackAtPoint(clientX, clientY, kind) {
      let node = null;
      try {
        const list = document.elementsFromPoint(clientX, clientY) || [];
        node = list.find(n => n.closest && n.closest('[data-track-id]')) || null;
      } catch (e) { node = null; }
      const host = node && node.closest('[data-track-id]');
      if (!host) return null;
      const track = S.trackById(this.opts.getProject(), host.dataset.trackId);
      if (!track) return null;
      const want = this._trackTypeFor(kind);
      if (want && track.type !== want) return null;
      if (track.locked) return null;
      return track;
    }

    _trackTypeFor(kind) {
      if (kind === 'clip' || kind === 'layer') return 'video';
      if (kind === 'sub') return 'subtitle';
      if (kind === 'aitem' || kind === 'bgm') return 'audio';
      return '';
    }

    _paintDropTarget(trackId) {
      for (const [id, lane] of this.laneEls) lane.classList.toggle('drop-target', !!trackId && id === trackId);
    }

    _onMove(e) {
      const d = this._drag;
      if (!d) return;
      /* dx 에 자동 스크롤로 흐른 양을 더한다 — 손가락이 가장자리에 멈춰 있어도
         타임라인이 흘러간 만큼 블록이 계속 늘어나고 이동한다(캡컷과 같은 감각) */
      const dx = e.clientX - d.startX + (d.autoScroll || 0);
      const dy = e.clientY - d.startY;
      if (!d.moved && Math.abs(dx) < 3 && Math.abs(dy) < 6) return;
      d.moved = true;
      /* 클립 순서 바꾸기 — 프로젝트를 아직 건드리지 않고 카드·삽입 바만 움직인다.
         (매 이동마다 타임라인 전체를 다시 그리던 것을 없애 긴 프로젝트에서도 부드럽다)
         단, 다른 트랙(V2·V3) 위로 끌면 종전처럼 레인을 강조하고 삽입 바는 감춘다. */
      /* 포인터가 타임라인 가장자리에 머무르면 다음 프레임부터 자동 스크롤을 시작한다 */
      this._edgeScrollUpdate(e.clientX, e.clientY, e.pointerId);
      if (d.kind === 'clip' && d.mode === 'move') {
        const target = this._trackAtPoint(e.clientX, e.clientY, d.kind);
        /* d.trackId 가 비어 있는 옛 블록(트랙 표시 없는 V1 클립)은 같은 트랙으로 본다 */
        d.dropTrackId = (target && d.trackId && target.id !== d.trackId) ? target.id : '';
        if (d.dropTrackId) {
          /* V2·V3 같은 다른 비디오 트랙 위로 끌면 그 트랙으로 옮긴다 (놓을 때 적용) */
          this._paintDropTarget(d.dropTrackId);
          return;
        }
        this._paintDropTarget('');
      }
      const dt = dx / d.pps;
      const p = this.opts.getProject();

      /* 다른 트랙으로 넘어갈 자리 표시 */
      const target = this._trackAtPoint(e.clientX, e.clientY, d.kind);
      d.dropTrackId = (target && target.id !== d.trackId) ? target.id : '';
      this._paintDropTarget(d.dropTrackId);

      if (d.kind === 'clip') {
        const clip = (p.clips || []).find(c => c.id === d.id);
        if (!clip) return;
        const clips = p.clips || [];
        const ci = clips.indexOf(clip);
        const prevClip = ci > 0 ? clips[ci - 1] : null;
        const nextClip = ci >= 0 && ci < clips.length - 1 ? clips[ci + 1] : null;
        /* orig 는 드래그 시작 시점의 값 — 오래된 호출(테스트·옛 코드)이 tlStart·dur 를 안 넘기면 지금 값으로 채운다 */
        const tlItems = S.timeline(p).items;
        const ti = tlItems.findIndex(x => x.clip.id === clip.id);
        const oTl = S.num(d.orig.tlStart, ti >= 0 ? tlItems[ti].outStart : 0);
        const oDur = S.num(d.orig.dur, S.clipDuration(clip));
        const prevEnd = ti > 0 ? tlItems[ti - 1].outEnd : 0;
        /* 뒤 클립이 자기 자리(tlStart)를 가진 경우에만 그 앞에서 멈춘다 — 예전 저장본(순차 누적)은
           자리가 정의되지 않으므로 늘릴 수 있게 두고, 놓을 때 normalizeClipLayout 이 정리한다 */
        const nextStart = (nextClip && Number.isFinite(Number(nextClip.tlStart)))
          ? Number(nextClip.tlStart) : Infinity;
        const speed = clip.speed || 1;
        if (d.mode === 'move') {
          /* v64 — V1 클립을 타임라인에서 좌우로 밀어 자리를 옮긴다 (빈 공간 만들기·갭 줄이기).
             다른 클립과 겹치면 뒤 클립이 최소한으로 밀려나고, 자석 붙이기가 켜져 있으면 빈틈을 닫는다. */
          const at = this.snapTime(Math.max(0, oTl + dt), d.id);
          clip.tlStart = S.round(Math.max(0, at), 3);
          S.normalizeClipLayout(p);
          if (p.magnet) S.closeAllGaps(p);
        } else if (d.mode === 'trim-l') {
          /* 앞을 다듬을 때는 클립의 '끝'이 타임라인에 고정된다 — 뒤 클립은 움직이지 않는다 */
          const origEndTL = oTl + oDur;
          /* 왼쪽으로 늘릴 수 있는 최대 = 앞 클립 끝까지의 여유 (끝은 고정이므로 겹치지 않는다) */
          const maxDur = Math.max(S.CLIP_MIN, origEndTL - prevEnd);
          if (S.isStill(clip)) {
            const rawDur = clamp(oDur - dt, S.CLIP_MIN, Math.min(S.IMAGE_MAX_DURATION, maxDur));
            const edge = this.snapTime(origEndTL - rawDur, d.id);
            const dur = clamp(origEndTL - edge, S.CLIP_MIN, Math.min(S.IMAGE_MAX_DURATION, maxDur));
            clip.start = 0;
            clip.end = S.round(dur, 3);
            clip.tlStart = S.round(Math.max(prevEnd, origEndTL - dur), 3);
          } else {
            const maxSrc = d.orig.end - S.CLIP_MIN * speed;
            let newStart = clamp(d.orig.start + dt * speed, 0, maxSrc);
            let dur = clamp((d.orig.end - newStart) / speed, S.CLIP_MIN, maxDur);
            const edge = this.snapTime(origEndTL - dur, d.id);
            const snappedDur = origEndTL - edge;
            if (snappedDur >= S.CLIP_MIN && snappedDur <= maxDur) dur = snappedDur;
            newStart = d.orig.end - dur * speed;
            clip.start = S.round(newStart, 3);
            clip.tlStart = S.round(Math.max(prevEnd, origEndTL - dur), 3);
          }
        } else if (d.mode === 'trim-r') {
          /* 뒤를 다듬으면 시작 자리는 그대로 — 줄이면 뒤에 빈 공간이 생긴다 (뒤 클립 고정) */
          const startTL = S.num(clip.tlStart, oTl);
          if (S.isStill(clip)) {
            const rawDur = clamp(oDur + dt, S.CLIP_MIN, S.IMAGE_MAX_DURATION);
            const snapped = this.snapTime(startTL + rawDur, d.id) - startTL;
            const dur = clamp(clamp(snapped, S.CLIP_MIN, S.IMAGE_MAX_DURATION), S.CLIP_MIN, nextStart - startTL);
            clip.end = S.round(dur, 3);
          } else {
            const max = clip.sourceDuration || d.orig.end;
            let newEnd = clamp(d.orig.end + dt * speed, d.orig.start + S.CLIP_MIN * speed, max);
            let dur = (newEnd - d.orig.start) / speed;
            const snapped = this.snapTime(startTL + dur, d.id) - startTL;
            if (snapped >= S.CLIP_MIN) dur = snapped;
            if (nextClip) dur = Math.min(dur, nextStart - startTL);
            dur = Math.max(S.CLIP_MIN, dur);
            newEnd = d.orig.start + dur * speed;
            clip.end = S.round(Math.min(newEnd, max), 3);
          }
          clip.tlStart = S.round(startTL, 3);
        }
      } else if (d.kind === 'layer') {
        const item = this._findLayer(p, d.id);
        if (!item) return;
        if (d.mode === 'move') {
          const at = this.snapTime(Math.max(0, oTl + dt), d.id);
          item.tlStart = S.round(Math.max(0, at), 3);
        } else if (d.mode === 'trim-l') {
          const ds = dt * (item.speed || 1);
          const newStart = clamp(d.orig.start + ds, 0, d.orig.end - S.CLIP_MIN * (item.speed || 1));
          const shift = (newStart - d.orig.start) / (item.speed || 1);
          item.start = S.round(newStart, 3);
          item.tlStart = S.round(Math.max(0, d.orig.tlStart + shift), 3);
        } else {
          const ds = dt * (item.speed || 1);
          const max = item.sourceDuration || d.orig.end;
          item.end = S.round(clamp(d.orig.end + ds, d.orig.start + S.CLIP_MIN * (item.speed || 1), max), 3);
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
        const sub = this._findSub(p, d.id);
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
      } else if (d.kind === 'aitem') {
        const item = this._findAudioItem(p, d.id);
        if (!item) return;
        if (d.mode === 'move') {
          /* 시작점만 보던 것을 시작·끝 양끝 스냅으로 — 비디오 클립 사이에 정확히 끼워 넣는다 (v57) */
          const at = this.snapSpan(Math.max(0, d.orig.start + dt), d.orig.duration, d.id);
          item.start = S.round(Math.max(0, at), 3);
        } else if (d.mode === 'trim-l') {
          /* 왼쪽 다듬기도 자석에 붙는다 — 예전에는 스냅이 아예 없었다.
             v65 — 원본에 실제로 남아 있는 앞부분까지만 왼쪽으로 늘린다.
             하한이 0 이던 때는 분리한 오디오(trimStart 0)나 앞을 잘라 둔 블록을 계속 왼쪽으로 당기면
             trimStart 가 0 에 묶인 채 start 만 앞으로 가고 duration 만 커져, 블록 뒷부분이 원본 구간
             (trimEnd)을 넘어섰다. 그 블록은 꼬리에서 소리가 밀리고 0.28초마다 되감기며 튀었다(사용자 제보).
             하한을 start - trimStart 로 두면 왼쪽으로 늘어나는 양이 원본 선두까지로 정확히 막힌다
             (앞을 자른 블록이면 잘린 그만큼만 J 컷으로 늘어난다). 반복(loop) 블록도 같은 하한을 쓴다 —
             길이는 늘되 시작 위치가 원본 선두를 벗어나지 않아 반복 구간·동기화가 그대로 유지된다. */
          const maxStart = d.orig.start + d.orig.duration - 0.05;
          const minStart = Math.max(0, d.orig.start - S.num(d.orig.trimStart, 0));
          const rawStart = clamp(d.orig.start + dt, minStart, maxStart);
          const snapped = this.snapTime(rawStart, d.id);
          const newStart = clamp(snapped, minStart, maxStart);
          const shift = newStart - d.orig.start;
          item.start = S.round(Math.max(0, newStart), 3);
          item.trimStart = S.round(clamp(d.orig.trimStart + shift, 0, d.orig.trimEnd - 0.05), 3);
          item.duration = S.round(Math.max(0.05, d.orig.duration - shift), 3);
          /* 끝(원본 안 끝 지점)은 앞 핸들을 잡아도 그대로 둔다 — 앞 핸들은 끝 고정(v64 규칙).
             예전 버그로 꼬리가 남은 저장본은 여기서 억지로 줄이지 않고, 재생 쪽(audio.js)이
             원본 구간이 끝난 꼬리를 조용히 멈춰 소리가 튀지 않게 한다. */
        } else {
          /* 오른쪽 핸들 — 원본에 남은 길이까지만 늘린다(영상에서 분리한 소리도 원본 전체 길이까지).
             오른쪽 끝도 앞뒤 클립 경계·플레이헤드에 스냅된다 (v57 — 예전에는 스냅 없음). */
          const srcDur = S.num(item.sourceDuration, 0);
          const maxDur = item.loop ? d.orig.duration + 3600
            : (srcDur > 0 ? Math.max(0.05, srcDur - d.orig.trimStart) : d.orig.duration + 600);
          const rawDur = clamp(d.orig.duration + dt, 0.05, maxDur);
          const snappedEnd = this.snapTime(d.orig.start + rawDur, d.id);
          const dur = clamp(snappedEnd - d.orig.start, 0.05, maxDur);
          const effDt = dur - d.orig.duration;
          item.duration = S.round(dur, 3);
          item.trimEnd = S.round(clamp(d.orig.trimEnd + effDt, item.trimStart + 0.05, item.sourceDuration || (item.trimStart + item.duration + 1)), 3);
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
      this._gesture(this._gestureFor(d, p));
    }

    _onUp(e, cancelled) {
      const d = this._drag;
      this._stopEdgeScroll();
      this._hideSnapLine();
      this._paintDropTarget('');
      if (!d) return;
      this._drag = null;
      this._endReorder(d);
      if (!d.moved) {
        SE.history.abort();
        /* 어떤 종류를 클릭했든 선택 표시(.sel)를 새로 그린다 —
           v59 까지는 clip·layer 만 다시 그려서 오디오·자막·효과음·BGM·PIP 을 클릭하면
           app.selection 만 바뀌고 이전 블록의 .sel 이 그대로 남았다(오디오 B 를 눌러도 A 가
           선택된 것처럼 보이던 데스크톱 제어 — v60). */
        const repaint = () => { this.render(); this.updatePlayhead(); };
        /* 이미 선택된 블록을 한 번 더 누르면 그 대상을 편집하는 시트를 연다.
           v61 — 오디오 클립 말고 효과음·BGM 도 같게 (맨 끝에 놓인 블록의 페이드를 바로 찾는다). */
        if (d.mode === 'move' && d.wasSelected) {
          const open = d.kind === 'aitem' ? this.opts.openAudioItem
            : (d.kind === 'sfx' ? this.opts.openSfx : (d.kind === 'bgm' ? this.opts.openBgm : null));
          if (open) {
            repaint();
            if (this.opts.onSelect) this.opts.onSelect();
            open(d.kind === 'bgm' ? undefined : d.id);
            return;
          }
        }
        repaint();
        if (this.opts.onSelect) this.opts.onSelect();
        return;
      }
      const p = this.opts.getProject();
      if (!cancelled && d.dropTrackId && this.opts.moveItemToTrack) {
        const dropT = this.timeAt(e.clientX);
        this.opts.moveItemToTrack(d.kind, d.id, d.dropTrackId, S.round(Math.max(0, dropT), 3));
      }
      /* v64 — V1 배치가 바뀌었으면 자석 붙이기(켜져 있을 때)를 적용하고 배열을 정리한다 */
      if (!cancelled && d.kind === 'clip') {
        S.normalizeClipLayout(p);
        if (p.magnet) S.closeAllGaps(p);
        if (this.opts.afterLayoutChange) this.opts.afterLayoutChange();
      }
      void p;
      SE.history.end();
      this.render();
      this.updatePlayhead();
      this.opts.commit();
    }

    /* 드래그 중 클립이 놓일 자리(인덱스) — '지운 뒤 배열' 기준.
       포인터가 지나간 클립 수 = 삽입 위치. 삽입 바가 보여 주는 자리와 정확히 같다. */
    _reorderTarget(d, clientX) {
      const p = this.opts.getProject();
      const tl = S.timeline(p);
      const rect = this.content.getBoundingClientRect();
      const x = clientX - rect.left;
      let to = 0;
      for (const it of tl.items) {
        if (it.clip.id === d.id) continue;
        const mid = (it.outStart + it.dur / 2) * this.pps;
        if (x < mid) break;
        to += 1;
      }
      return to;
    }

    _moveClipTo(id, targetIndex) {
      const p = this.opts.getProject();
      const from = (p.clips || []).findIndex(c => c.id === id);
      if (from < 0) return;
      const [clip] = p.clips.splice(from, 1);
      /* targetIndex 는 '지운 뒤 배열' 기준 삽입 위치 (0 ~ length) — 맨 끝으로도 놓을 수 있다 */
      const to = clamp(targetIndex, 0, p.clips.length);
      if (from === to) { p.clips.splice(from, 0, clip); this.render(); this.updatePlayhead(); return; }
      p.clips.splice(to, 0, clip);
      const last = p.clips[p.clips.length - 1];
      if (last) last.transition = { type: 'none', duration: S.DEFAULT_TRANSITION.duration };
      /* 같은 제스처 토스트 자리를 그대로 쓴다 — 놓는 순간 확인 문구로 교체(쌓이지 않는다) */
      if (this.opts.toast) this.opts.toast(`클립 순서를 ${to + 1}번째로 옮겼습니다.`, 'ok', 2400, { key: 'tl-gesture' });
    }

    /* ------------------------------------------------------------ 스크럽 */
    /* 눈금자·플레이헤드 손잡이 손가락 드래그 스크럽.
       · 플레이헤드(▼)는 pointermove 마다 손가락 위치에 즉시 1:1 로 따라온다
       · 무거운 탐색(seek → <video>.currentTime · 프리뷰 재렌더)은 requestAnimationFrame 으로
         프레임당 1회만 — iOS Safari 에서 이동마다 currentTime 을 바꿔 뚝뚝 끊기던 문제를 없앤다
       · 스크럽 중에는 두 손가락 핀치 줌(setZoom)이 끼어들지 못한다
       · 손가락 드래그는 자석(snapTime)에 끌리지 않고 연속 시간을 쓴다 — 캡컷처럼 부드럽게.
         손을 뗄 때 아주 가까운(≤5px) 경계에만 얇게 붙이고, 마우스는 종전처럼 스냅한다 */
    _startScrub(e, opts) {
      const o = opts || {};
      /* 이미 스크럽 중일 때 같은 포인터가 pointerup 없이 다시 눌렸다 (아주 짧은 간격 2연속 조작).
         남아 있던 스크럽을 정리하고 새로 시작한다 — 아니면 그 포인터는 영영 무시된다. */
      if (this._scrub) {
        if (this._scrubPid != null && this._scrubPid === e.pointerId && this._scrubReset) {
          const reset = this._scrubReset;
          this._scrubReset = null;
          try { reset({ type: 'pointercancel' }); } catch (err) { /* ignore */ }
        } else {
          return;         /* 두 번째 손가락은 이 스크럽에 합류시키지 않는다 */
        }
      }
      const touch = e.pointerType === 'touch';
      /* drag: 눈금자·플레이헤드 손잡이에서 시작한 드래그 — 손가락도 플레이헤드가 따라온다.
         (그 밖의 빈 레인은 톡으로만 스크럽하고, 스와이프는 타임라인 가로 스크롤에 양보한다) */
      const drag = !touch || !!o.drag;
      if (!drag && !(this.opts.getProject().clips || []).length) return;
      if (drag) e.preventDefault();
      const startX = e.clientX;
      const startY = e.clientY;
      const pid = e.pointerId;
      const softSnap = touch && drag;
      let moved = false;
      let pending = 0;       /* 대기 중인 rAF id (0 = 없음) */
      let pendingT = 0;
      let lastT = null;

      /* 스크럽 동안 핀치 줌 차단 — 플레이헤드를 끄는 동안 남아 있던 두 손가락 추적을 비운다 */
      this._scrub = true;
      this._scrubDrag = drag;
      this._scrubTapCancel = null;
      this._scrubPid = pid != null ? pid : null;
      this._resumeAfterScrub = false;
      /* 재생 중에 플레이헤드·눈금자를 끌면 먼저 깨끗하게 멈춘다 — 재생 루프가 드래그 위치를
         다시 밀어 버리면 미리보기 프레임이 멈춘 화면·끊긴 소리로 보인다(그리고 경계에서 색색 깨진다).
         손을 띄울 때 다시 재생해서, 사용자가 누른 적 없는 동작을 만들지 않는다. */
      if (drag && this.opts.isPlaying && this.opts.isPlaying() && this.opts.pauseForScrub) {
        try { this.opts.pauseForScrub(); this._resumeAfterScrub = true; } catch (err) { /* ignore */ }
      }
      if (drag) {
        this._pointers.clear();
        this._pinch = null;
        this._hideSnapLine();
      }

      /* 손가락이 눈금자 높이를 살짝 벗어나도 드래그가 끊기지 않게 포인터 캡처 */
      if (drag && pid != null) {
        const cap = (e.currentTarget && e.currentTarget.setPointerCapture) ? e.currentTarget : e.target;
        try { if (cap && cap.setPointerCapture) cap.setPointerCapture(pid); } catch (err) { /* 캡처 미지원 · 이미 해제된 포인터 */ }
      }

      const paint = (t) => {
        if (this._centerOn()) return;   /* 중앙 고정 모드 — 선은 CSS 가 잡고 있다 */
        if (this.playhead) this.playhead.style.left = (t * this.pps).toFixed(1) + 'px';
      };
      const timeFor = (x) => {
        const raw = this.timeAt(x);
        return softSnap ? raw : this.snapTime(raw, null);
      };
      const flush = () => { pending = 0; this.opts.seek(pendingT); };
      const apply = (x) => {
        lastT = timeFor(x);
        paint(lastT);            /* 플레이헤드는 손가락에 즉시 1:1 */
        pendingT = lastT;
        if (!pending) pending = requestAnimationFrame(flush);   /* 비디오 탐색은 프레임당 1회 */
      };
      if (drag) apply(e.clientX);

      const move = (ev) => {
        if (pid != null && ev.pointerId != null && ev.pointerId !== pid) return;   /* 다른 손가락은 무시 */
        if (Math.abs(ev.clientX - startX) > 2 || Math.abs(ev.clientY - startY) > 2) moved = true;
        if (drag) apply(ev.clientX);
      };
      const up = (ev) => {
        this._scrub = false;
        this._scrubDrag = false;
        this._scrubTapCancel = null;
        this._scrubPid = null;
        if (this._scrubReset === up) this._scrubReset = null;
        if (pending) { cancelAnimationFrame(pending); pending = 0; }
        document.removeEventListener('pointermove', move);
        document.removeEventListener('pointerup', up);
        document.removeEventListener('pointercancel', up);
        const cancelled = !!(ev && ev.type === 'pointercancel');
        const x = (!cancelled && ev && typeof ev.clientX === 'number') ? ev.clientX : null;
        const resume = this._resumeAfterScrub;
        this._resumeAfterScrub = false;
        const resumeNow = () => {
          if (!resume) return;
          try { if (this.opts.resumeAfterScrub) this.opts.resumeAfterScrub(); } catch (err) { /* ignore */ }
        };

        /* 빈 레인 톡 스크럽 (손가락, 움직이지 않음) — 예전처럼 그 자리로 이동 */
        if (!drag) {
          if (touch && !moved && x !== null) {
            const t = this.snapTime(this.timeAt(x), null);
            this._hideSnapLine();
            this.opts.seek(t);
            paint(t);
            return;
          }
          this._hideSnapLine();
          return;
        }
        /* 마지막 위치 확정 — 손가락 드래그는 아주 가까운 경계에만 얇게 자석으로 붙인다 */
        let t = x !== null ? this.timeAt(x)
          : (lastT !== null ? lastT : (this.opts.getTime ? this.opts.getTime() : 0));
        if (this.snap) {
          const snapped = this.snapTime(t, null);
          if (!softSnap || Math.abs(snapped - t) * this.pps <= 5) t = snapped;
        }
        this._hideSnapLine();
        this.opts.seek(t);
        paint(t);
        resumeNow();
      };
      document.addEventListener('pointermove', move);
      document.addEventListener('pointerup', up);
      document.addEventListener('pointercancel', up);
      this._scrubReset = up;

      /* 빈 레인 톡 스크럽 대기 — 두 손가락 핀치가 시작되면 톡은 취소한다 (재생 위치를 건드리지 않게) */
      if (!drag) {
        this._scrubTapCancel = () => {
          this._scrub = false;
          this._scrubDrag = false;
          this._scrubPid = null;
          document.removeEventListener('pointermove', move);
          document.removeEventListener('pointerup', up);
          document.removeEventListener('pointercancel', up);
        };
      }
    }

    /* ------------------------------------------------------------ 렌더 */
    _schedule() {
      if (this._raf) return;
      this._raf = requestAnimationFrame(() => { this._raf = 0; this.render(); this.updatePlayhead(); });
    }

    _rowsOf(project) {
      /* v64 — 레이어 위계와 같은 순서로 위에서 아래에 놓는다:
         자막(S2·S1) → 오버레이(PIP → V2·V3…) → 메인 비디오(V1) → 오디오(A1·A2…) → 효과음(SFX)
         화면에서 위에 얹히는 것이 타임라인에서도 위에 있다. */
      const vids = S.tracksOf(project, 'video').slice().sort((a, b) => b.order - a.order);
      const subs = S.tracksOf(project, 'subtitle').slice().sort((a, b) => b.order - a.order);
      const auds = S.tracksOf(project, 'audio').filter(t => t.legacy !== 'sfx').sort((a, b) => a.order - b.order);
      const rows = [];
      for (const track of subs) rows.push({ type: 'track', track, rowH: rowH('subtitle') });
      rows.push({ type: 'pip', rowH: rowH('pip') });
      for (const track of vids) rows.push({ type: 'track', track, rowH: rowH('video') });
      for (const track of auds) rows.push({ type: 'track', track, rowH: rowH('audio') });
      rows.push({ type: 'sfx', rowH: rowH('sfx') });
      return rows;
    }

    _trackHead(track) {
      const on = (k) => track[k] ? ' on' : '';
      const icon = track.type === 'video' ? 'film' : (track.type === 'audio' ? 'music' : 'captions');
      const canDelete = !track.legacy;
      return `<div class="head head-${track.type}${track.hidden ? ' is-hidden' : ''}${track.locked ? ' is-locked' : ''}${rowH(track.type) < 32 ? ' compact' : ''}"
        data-track-id="${esc(track.id)}" data-track-type="${track.type}"
        style="height:${rowH(track.type)}px;margin-bottom:${ROW_GAP}px">
        <div class="head-line">
          <span class="track-dot t-${track.type}"></span>
          <span class="track-name" title="${esc(track.name)} · ${SE.state.TRACK_NAMES[track.type]} 트랙">${esc(track.name)}</span>
          ${canDelete ? `<button class="track-del" type="button" data-track-del="${esc(track.id)}" title="이 트랙 삭제" aria-label="${esc(track.name)} 트랙 삭제">${SE.icons.icon('close', '', 9)}</button>` : ''}
        </div>
        <div class="track-btns">
          <button class="tbtn${on('muted')}" type="button" data-track="${esc(track.id)}" data-tt="muted" title="${esc(track.name)} 음소거" aria-pressed="${track.muted ? 'true' : 'false'}">${SE.icons.icon('mute', '', 11)}</button>
          <button class="tbtn solo${on('solo')}" type="button" data-track="${esc(track.id)}" data-tt="solo" title="${esc(track.name)} 솔로 — 이 트랙만 듣기" aria-pressed="${track.solo ? 'true' : 'false'}">${SE.icons.icon('solo', '', 11)}</button>
          <button class="tbtn${on('hidden')}" type="button" data-track="${esc(track.id)}" data-tt="hidden" title="${esc(track.name)} 숨김" aria-pressed="${track.hidden ? 'true' : 'false'}">${SE.icons.icon(track.hidden ? 'eye-off' : 'eye', '', 11)}</button>
          <button class="tbtn${on('locked')}" type="button" data-track="${esc(track.id)}" data-tt="locked" title="${esc(track.name)} 잠금" aria-pressed="${track.locked ? 'true' : 'false'}">${SE.icons.icon(track.locked ? 'lock' : 'unlock', '', 11)}</button>
        </div>
        <span class="track-ico" aria-hidden="true">${SE.icons.icon(icon, '', 9)}</span>
      </div>`;
    }

    /* 빈 레인 안내 — 글자는 고정 오버레이(.tl-empty-layer)에, 톡 영역은 레인(.tl-lane[data-add])에.
       반환: {add, cls, icon, size, text} — add 가 있으면 그 레인 전체가 톡 = 추가 버튼이다. */
    _emptyLane(project, row) {
      if (row.type === 'pip') return { add: 'pip', cls: 'as-btn', icon: 'pip', text: '＋ PIP 오버레이' };
      if (row.type === 'sfx') return { add: 'sfx', cls: 'as-btn', icon: 'sparkle', text: '＋ 효과음' };
      const track = row.track;
      if (track.type === 'video') {
        return track.legacy === 'clips'
          ? { icon: 'plus', size: 12, text: '클립을 올려놓으세요' }
          : { add: 'track-media', cls: 'as-btn', icon: 'plus', text: `${track.name} — 클립 추가 · V1 클립을 끌어다 놓아도 됩니다` };
      }
      if (track.type === 'audio') {
        return track.legacy === 'bgm'
          ? { icon: 'music', text: 'BGM 추가' }
          : { add: 'track-audio', cls: 'as-btn', icon: 'plus', text: `${track.name} — 오디오 클립 추가` };
      }
      return { icon: 'captions', text: '자막 추가' };
    }

    /* 빈 레인이 톡 = 추가 버튼이면 레인 자체에 data-add · role · aria-label 을 준다
       (글자는 순수 CSS 오버레이라 손가락이 닿지 않는다 — 스크린리더에는 레인 이름으로 읽힌다) */
    _addAttrs(empty) {
      if (!empty.add) return '';
      return ` data-add="${empty.add}" role="button" aria-label="${esc(empty.text)}"`;
    }

    /* 고정 오버레이의 한 줄 HTML — data-row 는 레인 순서(render 가 top·height 를 맞출 때 쓴다) */
    _emptyHtml(empty, rowIdx, dim) {
      const cls = 'lane-empty' + (empty.cls ? ' ' + empty.cls : '') + (dim ? ' hidden-track' : '');
      return `<div class="${cls}" data-row="${rowIdx}">${SE.icons.icon(empty.icon, '', empty.size || 11)}`
        + `<span>${esc(empty.text)}</span></div>`;
    }

    _clipBlockHtml(project, track, it, i, sel, count) {
      const item = SE.library.get(it.clip.mediaId);
      const x = it.outStart * this.pps;
      const w = Math.max(16, it.dur * this.pps);
      const isSel = (sel.kind === 'clip' || sel.kind === 'layer') && sel.id === it.clip.id;
      const strip = item && item.strip ? `background-image:url('${item.strip}')` : '';
      const name = it.clip.name || S.clipKindLabel(it.clip);
      const missing = !item ? ' · 미디어 필요' : '';
      const badges = [];
      if (it.clip.speed !== 1) badges.push(it.clip.speed + '×');
      if (it.clip.visual && it.clip.visual.effect !== 'none') badges.push(SE.icons.icon('fx', 'mini', 8));
      if (it.clip.chroma && it.clip.chroma.enabled) badges.push(SE.icons.icon('key', 'mini', 8));
      if (it.clip.reverse) badges.push(SE.icons.icon('reverse', 'mini', 8));
      if ((it.clip.keyframes || []).length) badges.push(SE.icons.icon('keyframe', 'mini', 8));
      if (it.clip.kind === 'freeze') badges.push(SE.icons.icon('freeze', 'mini', 8));
      if (it.clip.kind === 'motion') badges.push(SE.icons.icon('sparkle', 'mini', 8));
      /* 타임라인 맨 앞·맨 뒤 입구 — 첫 클립 왼쪽 끝의 페이드 인, 마지막 클립 오른쪽 끝의 페이드 아웃 */
      const n = count || 1;
      const fi = Number(it.clip.fadeIn) || 0;
      const fo = Number(it.clip.fadeOut) || 0;
      const fadeInBtn = i === 0
        ? `<button class="fade-btn in${fi > 0 ? ' on' : ''}" type="button" data-fade="in" data-id="${esc(it.clip.id)}"
            title="페이드 인 ${fi > 0 ? fi.toFixed(1) + '초' : '없음'} — 탭하면 ${fi > 0 ? '끄기' : '0.8초'}"
            aria-label="페이드 인 ${fi > 0 ? '끄기' : '0.8초'}" aria-pressed="${fi > 0 ? 'true' : 'false'}">◐</button>`
        : '';
      const fadeOutBtn = i === n - 1
        ? `<button class="fade-btn out${fo > 0 ? ' on' : ''}" type="button" data-fade="out" data-id="${esc(it.clip.id)}"
            title="페이드 아웃 ${fo > 0 ? fo.toFixed(1) + '초' : '없음'} — 탭하면 ${fo > 0 ? '끄기' : '0.8초'}"
            aria-label="페이드 아웃 ${fo > 0 ? '끄기' : '0.8초'}" aria-pressed="${fo > 0 ? 'true' : 'false'}">◑</button>`
        : '';
      return `<div class="clip-block${isSel ? ' sel' : ''}" data-block="clip" data-id="${esc(it.clip.id)}" data-i="${i}"
          data-track="${esc(track ? track.id : '')}"
          style="left:${x.toFixed(1)}px;width:${w.toFixed(1)}px" title="${esc(name)} · ${it.dur.toFixed(2)}초${missing}">
          <div class="clip-strip" style="${strip}"></div>
          <span class="clip-kind">${SE.icons.icon(it.clip.kind === 'image' ? 'image' : (it.clip.kind === 'motion' ? 'sparkle' : 'film'), '', 11)}</span>
          <div class="clip-meta"><span class="nm">${i + 1}·${esc(name)}</span><span class="badge">${it.dur.toFixed(1)}s${badges.length ? ' ' + badges.join('') : ''}</span></div>
          <div class="h l" data-h="l"></div><div class="h r" data-h="r"></div>
          ${fadeInBtn}${fadeOutBtn}
        </div>`;
    }

    _layerBlockHtml(project, track, item, sel) {
      const lib = SE.library.get(item.mediaId);
      const x = S.num(item.tlStart, 0) * this.pps;
      const dur = S.clipDuration(item);
      const w = Math.max(16, dur * this.pps);
      const isSel = sel.kind === 'layer' && sel.id === item.id;
      const strip = lib && lib.strip ? `background-image:url('${lib.strip}')` : '';
      const name = item.name || S.clipKindLabel(item);
      const badges = [];
      if (item.opacity !== undefined && item.opacity < 0.999) badges.push('α' + Math.round(item.opacity * 100));
      if (item.scale !== undefined && Math.abs(item.scale - 1) > 0.001) badges.push(Math.round(item.scale * 100) + '%');
      if (item.chroma && item.chroma.enabled) badges.push(SE.icons.icon('key', 'mini', 8));
      if (item.visual && item.visual.effect !== 'none') badges.push(SE.icons.icon('fx', 'mini', 8));
      return `<div class="clip-block layer-block${isSel ? ' sel' : ''}" data-block="layer" data-id="${esc(item.id)}" data-track="${esc(track.id)}"
          style="left:${x.toFixed(1)}px;width:${w.toFixed(1)}px" title="${esc(name)} · ${dur.toFixed(2)}초 · ${esc(track.name)}">
          <div class="clip-strip" style="${strip}"></div>
          <span class="clip-kind">${SE.icons.icon(item.kind === 'image' ? 'image' : (item.kind === 'motion' ? 'sparkle' : 'film'), '', 11)}</span>
          <div class="clip-meta"><span class="nm">${esc(track.name)}·${esc(name)}</span><span class="badge">${dur.toFixed(1)}s${badges.length ? ' ' + badges.join('') : ''}</span></div>
          <div class="h l" data-h="l"></div><div class="h r" data-h="r"></div>
        </div>`;
    }

    _subBlockHtml(track, sub, sel) {
      const x = sub.start * this.pps;
      const w = Math.max(14, (sub.end - sub.start) * this.pps);
      const isSel = sel.kind === 'sub' && sel.id === sub.id;
      const anim = sub.anim && sub.anim !== 'none' ? ` ${SE.icons.icon('anim', 'mini', 8)}` : '';
      return `<div class="sub-block${isSel ? ' sel' : ''}" data-block="sub" data-id="${esc(sub.id)}" data-track="${esc(track ? track.id : '')}"
          style="left:${x.toFixed(1)}px;width:${w.toFixed(1)}px" title="${esc(sub.text)}">
          <span class="txt">${esc(sub.text || '자막')}${anim}</span>
          <div class="h l" data-h="l"></div><div class="h r" data-h="r"></div>
        </div>`;
    }

    _fadeSlopes(fadeIn, fadeOut, w, dur) {
      const fi = Math.min(dur, Math.max(0, Number(fadeIn) || 0));
      const fo = Math.min(dur, Math.max(0, Number(fadeOut) || 0));
      const fiW = Math.min(w, fi * this.pps);
      const foW = Math.min(w, fo * this.pps);
      const inSvg = fiW > 1
        ? `<svg class="fade-slope in" style="width:${fiW.toFixed(1)}px" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><polygon points="0,0 100,0 0,100"/><line x1="0" y1="100" x2="100" y2="0"/></svg>`
        : '';
      const outSvg = foW > 1
        ? `<svg class="fade-slope out" style="width:${foW.toFixed(1)}px" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><polygon points="0,0 100,0 100,100"/><line x1="0" y1="0" x2="100" y2="100"/></svg>`
        : '';
      return { html: inSvg + outSvg, fi, fo };
    }

    _bgmBlockHtml(project, track, sel) {
      const bgm = project.bgm || {};
      if (!bgm.mediaId || S.bgmLength(bgm) <= 0) return '';
      const x = Math.max(0, bgm.trackStart) * this.pps;
      const len = S.bgmLength(bgm);
      const w = Math.max(18, len * this.pps);
      const isSel = sel.kind === 'bgm';
      const sl = this._fadeSlopes(bgm.fadeIn, bgm.fadeOut, w, len);
      const fadeTitle = (sl.fi > 0 || sl.fo > 0) ? ` · 페이드 ${sl.fi > 0 ? '인 ' + sl.fi.toFixed(1) + 's' : ''}${sl.fi > 0 && sl.fo > 0 ? '/' : ''}${sl.fo > 0 ? '아웃 ' + sl.fo.toFixed(1) + 's' : ''}` : '';
      return `<div class="audio-block${isSel ? ' sel' : ''}" data-block="bgm" data-id="bgm" data-track="${esc(track ? track.id : '')}"
          style="left:${x.toFixed(1)}px;width:${w.toFixed(1)}px" title="${esc(bgm.name || 'BGM')} · ${len.toFixed(2)}초${fadeTitle}">
          <canvas></canvas>
          ${sl.html}
          <span class="lbl">${SE.icons.icon('music', '', 9)} ${esc(bgm.name || 'BGM')}${bgm.loop ? ' ' + SE.icons.icon('repeat', '', 9) : ''}</span>
          <div class="h l" data-h="l"></div><div class="h r" data-h="r"></div>
        </div>`;
    }

    _audioItemBlockHtml(track, item, sel) {
      const lib = SE.library.get(item.mediaId);
      const x = Math.max(0, item.start) * this.pps;
      const dur = S.audioItemDuration(item);
      const w = Math.max(16, dur * this.pps);
      const isSel = sel.kind === 'aitem' && sel.id === item.id;
      const sl = this._fadeSlopes(item.fadeIn, item.fadeOut, w, dur);
      const fi = sl.fi, fo = sl.fo;
      const fadeTitle = (fi > 0 || fo > 0) ? ` · 페이드 ${fi > 0 ? '인 ' + fi.toFixed(1) + 's' : ''}${fi > 0 && fo > 0 ? '/' : ''}${fo > 0 ? '아웃 ' + fo.toFixed(1) + 's' : ''}` : '';
      return `<div class="audio-block aitem-block${isSel ? ' sel' : ''}" data-block="aitem" data-id="${esc(item.id)}" data-track="${esc(track.id)}"
          style="left:${x.toFixed(1)}px;width:${w.toFixed(1)}px" title="${esc(item.name || '오디오')} · ${dur.toFixed(2)}초${fadeTitle}">
          <canvas data-trim-start="${item.trimStart}" data-trim-end="${item.trimEnd}"></canvas>
          ${sl.html}
          <span class="lbl">${SE.icons.icon('music', '', 9)} ${esc(item.name || track.name)}${item.loop ? ' ' + SE.icons.icon('repeat', '', 9) : ''}</span>
          <div class="h l" data-h="l"></div><div class="h r" data-h="r"></div>
        </div>`;
    }

    /* v66 — 오디오 블록 사이 디졸브: 경계 버튼(⋈)과 크로스페이드 시각 표시.
       블록 드래그·트림과 부딪지지 않게 버튼은 경계 위 작은 원(히트 영역 분리), 시각 표시는
       pointer-events:none 이라 손가락은 블록으로 그대로 내려간다. */
    _audioDissolveHtml(items) {
      let out = '';
      for (let i = 0; i + 1 < items.length; i++) {
        const a = items[i], b = items[i + 1];
        const bd = S.audioDissolveBoundary(a, b);
        if (!bd) continue;
        const geo = S.audioDissolvePair(a, b);
        const bx = bd.boundary * this.pps;
        if (geo) {
          const x = geo.start * this.pps;
          const w = Math.max(6, (geo.end - geo.start) * this.pps);
          const label = geo.mode === 'fade'
            ? `오디오 디졸브 ${geo.d.toFixed(1)}초 · 원본 여유가 없어 경계 앞/뒤 페이드`
            : `오디오 디졸브 ${geo.length.toFixed(1)}초 · 경계 겹침 ${geo.left.toFixed(2)}+${geo.right.toFixed(2)}초`;
          out += `<div class="aitem-dissolve ${geo.mode}" style="left:${x.toFixed(1)}px;width:${w.toFixed(1)}px" title="${esc(label)}">`
            + '<svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">'
            + '<line x1="0" y1="100" x2="100" y2="0"/><line x1="0" y1="0" x2="100" y2="100"/></svg></div>';
        }
        const title = geo
          ? `오디오 디졸브 ${geo.length.toFixed(2)}초 — 눌러서 길이 조절 · 우클릭으로 끄기`
          : '오디오 디졸브 — 이 경계에서 두 오디오를 겹쳐 넘깁니다';
        out += `<button class="atr-btn${geo ? ' on' : ''}" type="button" data-atr-a="${esc(a.id)}" data-atr-b="${esc(b.id)}"`
          + ` style="left:${bx.toFixed(1)}px" title="${esc(title)}">${SE.icons.icon('transition', '', 11)}</button>`;
      }
      return out;
    }

    _pipBlockHtml(project, pip, sel) {
      const x = pip.start * this.pps;
      const w = Math.max(16, pip.duration * this.pps);
      const isSel = sel.kind === 'pip' && sel.id === pip.id;
      const item = SE.library.get(pip.mediaId);
      const thumb = item && item.thumb ? `background-image:url('${item.thumb}')` : '';
      return `<div class="pip-block${isSel ? ' sel' : ''}" data-block="pip" data-id="${esc(pip.id)}"
          style="left:${x.toFixed(1)}px;width:${w.toFixed(1)}px" title="${esc(pip.name || '오버레이')} · ${pip.duration.toFixed(1)}초">
          <div class="pip-thumb" style="${thumb}"></div>
          <span class="pip-lbl">${SE.icons.icon('pip', '', 9)} ${esc(pip.name || 'PIP')}</span>
          <div class="h l" data-h="l"></div><div class="h r" data-h="r"></div>
        </div>`;
    }

    _sfxBlockHtml(b, sel) {
      const x = b.start * this.pps;
      const w = Math.max(16, b.duration * this.pps);
      const isSel = sel.kind === 'sfx' && sel.id === b.id;
      const sl = this._fadeSlopes(b.fadeIn, b.fadeOut, w, b.duration);
      const fadeTitle = (sl.fi > 0 || sl.fo > 0) ? ` · 페이드 ${sl.fi > 0 ? '인 ' + sl.fi.toFixed(1) + 's' : ''}${sl.fi > 0 && sl.fo > 0 ? '/' : ''}${sl.fo > 0 ? '아웃 ' + sl.fo.toFixed(1) + 's' : ''}` : '';
      return `<div class="sfx-block${isSel ? ' sel' : ''}" data-block="sfx" data-id="${esc(b.id)}"
          style="left:${x.toFixed(1)}px;width:${w.toFixed(1)}px" title="${esc(b.name)} · ${b.duration.toFixed(2)}초${fadeTitle}">
          ${sl.html}
          <span class="sfx-lbl">${SE.icons.icon('sparkle', '', 9)} ${esc(b.name)}</span>
          <div class="h l" data-h="l"></div><div class="h r" data-h="r"></div>
        </div>`;
    }

    /* ---------- 모바일 중앙 고정 플레이헤드 (캡컷식) ----------
       <=820px 화면에서는 플레이헤드 세로선이 래인 영역의 가로 중앙에 고정되고,
       타임라인을 좌우로 밀면(scrollLeft) 재생 시간이 따라온다.
       · 좌우 패딩(--tl-pad)을 두어 0.00초와 총 길이 끝도 중앙에 정확히 올 수 있다
       · seek(t) 가 들어오면 scrollLeft 를 부드럽게 그 t 로 맞춘다
       · 손가락으로 미는 도중(_userScrollUntil)에는 seek가 scrollLeft 를 되돌리지 않는다 */
    _centerOn() { return isMobile(); }

    /* 래인 영역(스크롤 창 − 고정 트랙 헤더)의 가로 절반 — 좌우 패딩 값 */
    _centerPad() {
      const vw = this.scroll ? this.scroll.clientWidth : 0;
      const headW = this.heads ? this.heads.getBoundingClientRect().width : 0;
      return Math.max(0, Math.round((vw - headW) / 2));
    }

    _maxScroll() {
      if (!this.scroll) return 0;
      return Math.max(0, this.scroll.scrollWidth - this.scroll.clientWidth);
    }

    /* 스크롤 → 시간 (손가락으로 민 만큼 바로 재생 위치가 바뀐다) */
    _onCenterScroll() {
      if (Date.now() < this._centerSyncUntil) return;   /* 프로그램이 옮긴 스크롤 — 되먹임 금지 */
      if (this._centerSmooth) return;
      /* 플레이헤드는 여기서 그리지 않는다 — .dock-body 위 고정 오버레이라 CSS 가 자리를 잡는다.
         (스크롤 이벤트마다 style.left 를 다시 쓰면 iOS 관성 스크롤에서 좌우로 떨린다) */
      if (this._centerRaf) return;
      this._centerRaf = requestAnimationFrame(() => {
        this._centerRaf = 0;
        if (!this._centerOn() || !this.scroll) return;
        if (Date.now() < this._centerSyncUntil) return;
        const t = clamp(this.scroll.scrollLeft / this.pps, 0, this.total);
        const cur = this.opts.getTime ? this.opts.getTime() : 0;
        if (Math.abs(t - cur) < 0.004) return;
        /* 이 seek 로 생긴 시간 변경이 다시 scrollLeft 를 옮기지 못하게 가드한다 */
        this._fromCenterScroll = true;
        try { this.opts.seek(t); } finally { this._fromCenterScroll = false; }
      });
    }

    /* 시간 → 스크롤 (재생·탭 이동·외부 seek). 평소에는 즉시, 큰 점프는 부드럽게 */
    _centerScrollTo(t) {
      if (!this.scroll) return;
      if (this._fromCenterScroll) return;   /* 스크롤이 만든 시간 변경 — 되먹임 금지 */
      const target = clamp((t || 0) * this.pps, 0, this._maxScroll());
      const from = this.scroll.scrollLeft;
      if (Math.abs(target - from) < 0.9) return;
      /* 손가락이 타임라인을 미는 중이면 그 자리를 존중한다 — 손을 뗀 뒤(320ms) 한 번만 맞춘다 */
      const wait = this._userScrollUntil - Date.now();
      if (wait > 0) {
        if (this._centerRetry) clearTimeout(this._centerRetry);
        this._centerRetry = setTimeout(() => {
          this._centerRetry = 0;
          if (!this._centerOn()) return;
          this._centerScrollTo(this.opts.getTime ? this.opts.getTime() : t);
        }, Math.min(400, wait + 20));
        return;
      }
      if (this.opts.isPlaying && this.opts.isPlaying()) { this._setScroll(target); return; }
      this._smoothScroll(target);
    }

    /* ---------- 플레이헤드가 화면 밖이면 가로 스크롤을 따라가게 (v60) ----------
       사용자 제보: "클립을 삭제하고 아무것도 없을 때 플레이헤드를 따라가줘야지",
       "상하방향키로 클립사이를 오갈 때도 보이는 영역을 넘으면 따라가야지".
       · 화면에 보이면 아무것도 하지 않는다(사용자가 맞춘 스크롤을 건드리지 않는다)
       · opts.onlyWhenEmpty — 보이는 구간에 블록이 하나도 없을 때만 움직인다.
         (오디오·자막 삭제처럼 플레이헤드가 그대로일 때 다른 자리를 보고 있었다면 뺏지 않는다)
       · 모바일 중앙 고정 모드는 _centerScrollTo 가 같은 일을 한다 */
    ensurePlayheadVisible(opts) {
      const o = opts || {};
      if (!this.scroll) return false;
      if (this._drag || this._scrub) return false;    /* 손가락 제스처 중에는 끼어들지 않는다 */
      const t = this.opts.getTime ? this.opts.getTime() : 0;
      if (this._centerOn()) { this._centerScrollTo(t); return true; }
      const sc = this.scroll;
      const view = sc.clientWidth || 0;
      if (view <= 0) return false;
      const sr = sc.getBoundingClientRect();
      const left = sc.scrollLeft;
      const x = t * this.pps;
      /* 지금 플레이헤드가 화면에서 어디에 있는가 — 왼쪽은 고정 트랙 헤더가 덮는다 */
      const phX = sr.left + (x - left);
      const headR = this.heads ? this.heads.getBoundingClientRect().right : sr.left;
      const laneL = Math.max(sr.left, headR);
      const laneR = sr.right - 14;
      if (phX >= laneL && phX <= laneR) return false;   /* 이미 보인다 */
      if (o.onlyWhenEmpty && this._hasVisibleBlocks(laneL, laneR)) return false;
      const lane = Math.max(80, laneR - laneL);
      const wantX = laneL + lane * 0.42;               /* 헤더 바로 오른쪽 ~ 가운데 사이에 놓는다 */
      const target = clamp(x - (wantX - sr.left), 0, this._maxScroll());
      if (Math.abs(target - left) < 1) return false;   /* 끝·처음에 붙어 더 못 움직인다 */
      this._setScroll(target);
      return true;
    }

    /* 지금 보이는 레인 구간(화면 좌표)에 블록(클립·오디오·자막…)이 하나라도 걸려 있는가 */
    _hasVisibleBlocks(laneL, laneR) {
      if (!this.lanes) return false;
      const blocks = this.lanes.querySelectorAll('[data-block]');
      for (const b of blocks) {
        const br = b.getBoundingClientRect();
        if (br.width > 0 && br.right > laneL && br.left < laneR) return true;
      }
      return false;
    }

    _setScroll(x) {
      if (!this.scroll) return;
      this._centerSyncUntil = Date.now() + 90;
      this.scroll.scrollLeft = x;
    }

    _smoothScroll(target) {
      if (this._centerSmooth) cancelAnimationFrame(this._centerSmooth);
      const from = this.scroll.scrollLeft;
      const dist = target - from;
      if (Math.abs(dist) < 1) { this._setScroll(target); return; }
      const dur = clamp(Math.abs(dist) * 0.55, 90, 240);
      const t0 = (global.performance && global.performance.now) ? global.performance.now() : Date.now();
      const step = () => {
        const now = (global.performance && global.performance.now) ? global.performance.now() : Date.now();
        const u = clamp((now - t0) / dur, 0, 1);
        const e = u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2;
        this._setScroll(from + dist * e);
        if (u < 1) this._centerSmooth = requestAnimationFrame(step);
        else { this._centerSmooth = 0; this._setScroll(target); }
      };
      this._centerSmooth = requestAnimationFrame(step);
    }

    /* ---------- 빈 레인 안내 문구: 스크롤 창 가운데 고정 (순수 CSS) ---------- */
    /* 폭이 바뀌면(render · 리사이즈 · ResizeObserver) 트랙 헤더 폭만 다시 맞춘다.
       안내 문구 X 는 .tl-empty-layer 의 좌우 0(순수 CSS)이라 스크롤·줌·리사이즈에 손댈 것이 없다. */
    _syncViewW() {
      if (!this.content) return;
      this._syncHeadW();
      this._placeEmpty();   /* 리사이즈·패널 열림으로 레인 좌표가 밑렸을 때 오버레이도 따라간다 */
    }

    /* 안내 문구 오버레이의 세로 위치 — .tl-scroll 이 세로로 스크롤될 때만(보통 0) */
    _syncEmptyY() {
      if (!this.emptyLayer) return;
      this.emptyLayer.style.transform = this._emptyTop ? `translateY(${-this._emptyTop}px)` : '';
    }

    /* 레인들의 실제 좌표를 재서(top·height) 오버레이의 각 줄을 같은 자리에 놓는다.
       render() 에서만 호출된다 — 가로 스크롤 중에는 아무것도 다시 쓰지 않는다. */
    _placeEmpty() {
      const layer = this.emptyLayer;
      if (!layer) return;
      const sr = this.scroll.getBoundingClientRect();
      const db = this.dockBody ? this.dockBody.getBoundingClientRect() : null;
      if (db) {   /* 오버레이는 스크롤 창(.tl-scroll)과 정확히 같은 상자 — 넘치지 않게 자른다 */
        layer.style.left = (sr.left - db.left).toFixed(2) + 'px';
        layer.style.top = (sr.top - db.top).toFixed(2) + 'px';
        layer.style.width = sr.width.toFixed(2) + 'px';
        layer.style.height = sr.height.toFixed(2) + 'px';
      }
      const lanes = this.lanes.querySelectorAll('.tl-lane');
      if (!lanes.length || !layer.children.length) return;
      const originTop = sr.top - this.scroll.scrollTop;   /* 스크롤 내용의 맨 위(클라이언트 좌표) */
      for (const node of layer.children) {
        const lane = lanes[Number(node.dataset.row)];
        if (!lane) continue;
        const r = lane.getBoundingClientRect();
        node.style.top = (r.top - originTop).toFixed(2) + 'px';
        node.style.height = r.height.toFixed(2) + 'px';
      }
      this._syncEmptyY();
      this._placePadHits();
    }

    /* 모바일 중앙 고정 모드의 왼쪽 여백(--tl-pad, 0초 앞)은 레인 박스 바깥이라 톡이 비는 자리다.
       스크롤 컨테이너 안(.tl-content 의 자식)에 투명 톡 영역을 세워 손가락 가로 스크롤과
       레인 톡(= 추가)을 그대로 살린다. 패딩이 없으면(데스크톱) 만들지 않는다. */
    _placePadHits() {
      const host = this.lanes ? this.lanes.querySelector('.tl-lanes-inner') : null;
      if (!host) return;
      host.querySelectorAll('.tl-pad-hit').forEach(n => n.remove());
      const pad = this._centerOn() ? this._centerPad() : 0;
      if (!(pad > 4) || !this.emptyLayer) return;
      const lanes = this.lanes.querySelectorAll('.tl-lane');
      const origin = this.lanes.getBoundingClientRect().top;   /* 절대 위치 기준 = 가장 가까운 position:relative(.tl-lanes) */
      for (const node of this.emptyLayer.children) {
        const lane = lanes[Number(node.dataset.row)];
        if (!lane || !lane.dataset.add) continue;
        const lr = lane.getBoundingClientRect();
        const hit = document.createElement('div');
        hit.className = 'tl-pad-hit';
        hit.dataset.add = lane.dataset.add;
        if (lane.dataset.trackId) hit.dataset.track = lane.dataset.trackId;
        hit.style.top = (lr.top - origin).toFixed(2) + 'px';
        hit.style.height = lr.height.toFixed(2) + 'px';
        host.appendChild(hit);
      }
    }

    render() {
      const p = this.opts.getProject();
      S.syncTracks(p);
      const sel = this.opts.getSelection();
      const total = S.duration(p);
      const viewW = this.scroll.clientWidth || 320;
      /* 모바일: 좌우에 레인 절반 폭의 패딩을 두어 0초·마지막 초도 중앙 고정 플레이헤드가 가리킨다.
         폭 = 총 길이*pps + 패딩 → scrollLeft 최대값이 정확하게 '총 길이' 시점이 된다. */
      const center = this._centerOn();
      const pad = center ? this._centerPad() : 0;
      const contentW = center
        ? Math.ceil(total * this.pps + pad)
        : Math.max(viewW - 2, total * this.pps + 2);
      this.content.classList.toggle('center-head', center);
      this._mountCenterHead(center);
      this.content.style.minWidth = center ? '0' : '';
      this.content.style.marginLeft = center ? pad + 'px' : '';
      this.content.style.setProperty('--tl-pad', center ? pad + 'px' : '0px');
      this.content.style.width = Math.round(contentW) + 'px';
      this._syncViewW(viewW);

      /* 눈금 */
      const step = STEP_CANDIDATES.find(s => s * this.pps >= 54) || 600;
      let ruler = '';
      for (let t = 0; t <= Math.max(total, 0) + 1e-6; t += step) {
        if (t > total - step * 0.12 && t > 0) break;
        const label = step < 1 ? S.fmtTime(t, true) : S.fmtTime(t);
        ruler += `<div class="tl-tick" style="left:${(t * this.pps).toFixed(1)}px">${label}</div>`;
      }
      /* v69 — BGM 비트 표시 (분석해 두었고 BGM 이 같을 때). 촘촘하면 건너뛴다. */
      if (SE.beats && p.beats && p.beats.show !== false) {
        const bt = SE.beats.timelineBeats(p);
        const minGap = 5 / Math.max(1e-6, this.pps);
        let last = -Infinity, drawn = 0;
        for (const t of bt) {
          if (t - last < minGap) continue;
          last = t;
          ruler += `<i class="tl-beat" style="left:${(t * this.pps).toFixed(1)}px"></i>`;
          if (++drawn >= 2000) break;
        }
      }
      /* 스크롤해도 눈금자 위에 남는 플레이헤드 ▼ (v59) — 위치는 updatePlayhead 가 시간으로 쓴다 */
      ruler += '<div class="tl-ph-mark" id="tlPhMark" aria-hidden="true"></div>';
      this.ruler.innerHTML = ruler;
      this.phMark = this.ruler.querySelector('.tl-ph-mark');

      const rows = this._rowsOf(p);
      this._rows = rows;
      const tl = S.timeline(p);
      const layerTracks = S.tracksOf(p, 'video').filter(t => t.legacy !== 'clips');
      let heads = `<div class="head ruler-head" style="height:${rulerH()}px;margin-bottom:${ROW_GAP}px">
        ${SE.icons.icon('ruler', '', 12)}</div>`;
      let lanes = '';
      const empties = [];       /* 고정 오버레이(.tl-empty-layer)에 올릴 빈 레인 안내 줄 */
      let laneIdx = 0;          /* 레인 순서 — 오버레이 줄과 .tl-lane 을 짝지을 때 쓴다 */
      this.laneEls = new Map();

      for (const row of rows) {
        const h = row.rowH;
        if (row.type === 'pip') {
          heads += `<div class="head head-pip" style="height:${h}px;margin-bottom:${ROW_GAP}px" title="PIP 오버레이 (레거시 레인)">
            <div class="head-line"><span class="track-name">PIP</span><span class="track-ico">${SE.icons.icon('pip', '', 9)}</span></div>
          </div>`;
          let ph = '';
          (p.pips || []).slice().sort((a, b) => a.start - b.start).forEach(pip => { ph += this._pipBlockHtml(p, pip, sel); });
          const empty = ph ? null : this._emptyLane(p, row);
          lanes += `<div class="tl-lane lane-pip" data-lane="pip"${empty ? this._addAttrs(empty) : ''} style="height:${h}px;margin-bottom:${ROW_GAP}px">${ph}</div>`;
          if (empty) empties.push(this._emptyHtml(empty, laneIdx));
          laneIdx++;
          continue;
        }
        if (row.type === 'sfx') {
          heads += `<div class="head head-sfx" style="height:${h}px;margin-bottom:${ROW_GAP}px" title="효과음 (레거시 레인)">
            <div class="head-line"><span class="track-name">SFX</span><span class="track-ico">${SE.icons.icon('sparkle', '', 9)}</span></div>
          </div>`;
          let fh = '';
          (p.sfx || []).slice().sort((a, b) => a.start - b.start).forEach(b => { fh += this._sfxBlockHtml(b, sel); });
          const empty = fh ? null : this._emptyLane(p, row);
          lanes += `<div class="tl-lane lane-sfx" data-lane="sfx"${empty ? this._addAttrs(empty) : ''} style="height:${h}px;margin-bottom:${ROW_GAP}px">${fh}</div>`;
          if (empty) empties.push(this._emptyHtml(empty, laneIdx));
          laneIdx++;
          continue;
        }

        const track = row.track;
        heads += this._trackHead(track);
        let body = '';
        if (track.type === 'video' && track.legacy === 'clips') {
          /* v64 — 빈 공간(갭) 표시 — 클립 사이가 비어 있으면 점선 자리와 길이를 보여 준다 */
          for (const g of S.v1Gaps(p)) {
            const gx = g.start * this.pps;
            const gw = Math.max(4, g.duration * this.pps);
            body += `<div class="tl-gap" style="left:${gx.toFixed(1)}px;width:${gw.toFixed(1)}px"
              title="빈 공간 ${g.duration.toFixed(2)}초 — 우클릭으로 당겨 붙이거나 클립을 끌어 채우세요">`
              + (gw > 34 ? `<span>${g.duration.toFixed(1)}s</span>` : '') + '</div>';
          }
          tl.items.forEach((it, i) => { body += this._clipBlockHtml(p, track, it, i, sel, tl.items.length); });
          tl.items.forEach((it, i) => {
            if (i >= tl.items.length - 1) return;
            const next = tl.items[i + 1];
            /* v64 — 전환은 두 클립이 실제로 맞붙어 있을 때만 (빈 공간이 끼면 표시하지 않는다) */
            if (!next.abuts) return;
            const tr = it.clip.transition || S.DEFAULT_TRANSITION;
            const on = tr.type !== 'none' && S.transitionDuration(it.clip, next.clip, tr) > 0;
            const bx = next.outStart * this.pps;
            body += `<button class="tr-btn${on ? ' on' : ''}" type="button" data-i="${i}"
              style="left:${bx.toFixed(1)}px" title="전환: ${S.transitionLabel(tr.type)} — 눌러서 변경 · 우클릭으로 0.5초 디졸브/제거">${SE.icons.icon('transition', '', 11)}</button>`;
          });
        } else if (track.type === 'video') {
          const items = S.trackItems(p, track).slice().sort((a, b) => S.num(a.tlStart, 0) - S.num(b.tlStart, 0));
          for (const item of items) body += this._layerBlockHtml(p, track, item, sel);
        } else if (track.type === 'audio') {
          if (track.legacy === 'bgm') body += this._bgmBlockHtml(p, track, sel);
          else {
            const items = S.trackItems(p, track).slice().sort((a, b) => S.num(a.start, 0) - S.num(b.start, 0));
            for (const item of items) body += this._audioItemBlockHtml(track, item, sel);
            body += this._audioDissolveHtml(items);
          }
        } else {
          const list = S.trackItems(p, track).slice().sort((a, b) => a.start - b.start);
          for (const sub of list) body += this._subBlockHtml(track, sub, sel);
        }
        if (!body) body = '';
        const empty = body ? null : this._emptyLane(p, row);
        lanes += `<div class="tl-lane lane-${track.type}${track.locked ? ' locked' : ''}${track.hidden ? ' hidden-track' : ''}"
          data-lane="${track.type}" data-track-id="${esc(track.id)}" data-track-type="${track.type}"${empty ? this._addAttrs(empty) : ''}
          style="height:${h}px;margin-bottom:${ROW_GAP}px">${body}</div>`;
        if (empty) empties.push(this._emptyHtml(empty, laneIdx, track.hidden));
        laneIdx++;
      }

      this.heads.innerHTML = heads;
      this.lanes.innerHTML = `<div class="tl-lanes-inner" style="margin-top:${rulerH() + ROW_GAP}px">${lanes}</div>`;
      this._syncHeadW();
      this.lanes.style.setProperty('--lane-total', String(rows.reduce((n, r) => n + r.rowH + ROW_GAP, 0)));
      this.content.style.height = (rulerH() + ROW_GAP + rows.reduce((n, r) => n + r.rowH + ROW_GAP, 0)) + 'px';

      this.laneEls = new Map();
      this.lanes.querySelectorAll('[data-track-id]').forEach(node => this.laneEls.set(node.dataset.trackId, node));
      /* 빈 레인 안내 문구 — 스크롤 컨테이너 밖 고정 오버레이에 같은 세로 위치로 올린다.
         가로 좌표는 CSS 좌우 0 이라 스크롤·줌과 무관하게 고정(스크롤 중 JS 쓰기 없음). */
      if (this.emptyLayer) {
        this.emptyLayer.innerHTML = empties.join('');
        this.emptyLayer.classList.toggle('center-head', center);
      }
      this._placeEmpty();
      this.heads.querySelectorAll('[data-track-id]').forEach(node => {
        node.addEventListener('contextmenu', (ev) => { ev.preventDefault(); });
      });

      /* 파형 캔버스 */
      const bgm = p.bgm || {};
      const bgmCanvas = this.lanes.querySelector('.lane-audio .audio-block canvas');
      const bgmItem = bgm.mediaId ? SE.library.get(bgm.mediaId) : null;
      if (bgmCanvas && bgmItem) this._drawWave(bgmCanvas, bgmItem, bgm.trimStart, bgm.trimEnd, 1);
      this.lanes.querySelectorAll('.aitem-block canvas').forEach(cv => {
        const block = cv.closest('[data-block]');
        const item = block ? this._findAudioItem(p, block.dataset.id) : null;
        const lib = item ? SE.library.get(item.mediaId) : null;
        if (item && lib) this._drawWave(cv, lib, item.trimStart, item.trimEnd, item.loop ? item.duration : 1);
      });

      void layerTracks;
      this.updatePlayhead();
    }

    _drawWave(canvas, item, trimStart, trimEnd, loops) {
      const w = Math.max(6, Math.round(canvas.clientWidth || 60));
      const h = Math.max(6, Math.round(canvas.clientHeight || 22));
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
      const dur = item.duration || 1;
      const from = clamp((trimStart || 0) / dur, 0, 1);
      const to = clamp((trimEnd || dur) / dur, from + 1e-6, 1);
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
      void loops;
    }

    updatePlayhead() {
      const t = this.opts.getTime();
      if (this._centerOn()) {
        /* 중앙 고정 플레이헤드 — 선 자리는 CSS(.dock-body > .tl-playhead)가 잡고 있으므로
           스크롤·재생 중에 style.left 를 다시 쓰지 않는다(떨림 없음).
           재생·외부 seek 로 시간이 바뀌면 scrollLeft 만 그 시간으로 맞춘다.
           v55: 데스크톱에서 넘어온 인라인 left(t×pps)가 남아 있으면 CSS 중앙 정렬을 덮어써
           선이 화면 밖으로 밀려난다 → 이 경우만 한 번 지운다. */
        if (this.playhead && !this.playhead.isConnected) this._mountCenterHead(true);
        else if (this.playhead && this.playhead.style.left) this.playhead.style.left = '';
        const busy = this._fromCenterScroll || this._centerSmooth || this._drag
          || this._userScrollUntil > Date.now();
        if (!busy) this._centerScrollTo(t);
        return;
      }
      const x = t * this.pps;
      this.playhead.style.left = x.toFixed(1) + 'px';
      if (this.phMark) this.phMark.style.left = x.toFixed(1) + 'px';
      if (this.opts.isPlaying && this.opts.isPlaying()) {
        const left = this.scroll.scrollLeft;
        const view = this.scroll.clientWidth;
        if (x < left + 10 || x > left + view - 30) {
          this.scroll.scrollLeft = Math.max(0, x - view * 0.35);
        }
      }
    }

    /* 모바일: 플레이헤드를 스크롤 컨테이너(.tl-content) 밖 .dock-body 로 옮겨
       순수 CSS 로 레인 가로 중앙에 고정한다. DOM 이동은 render(모드 전환)에서만 일어나고
       스크롤 중에는 아무것도 건드리지 않는다. */
    _mountCenterHead(on) {
      const ph = this.playhead;
      if (!ph) return;
      const target = (on && this.dockBody) ? this.dockBody : this.content;
      if (target && ph.parentElement !== target) target.appendChild(ph);
      ph.classList.toggle('center-fixed', !!(on && this.dockBody));
      /* v55 — 모드가 바뀔 때는 두 방향 모두 인라인 left 를 지운다.
         데스크톱에서 적힌 left(수백~수천 px)를 달고 .dock-body 로 옮겨오면 인라인 스타일이
         CSS 의 left:calc(50% …) 를 이겨 선이 화면 밖에 서고, 사용자에게는 '플레이헤드가 사라진'
         것으로 보였다(데스크톱→모바일 폭 전환·회전·PWA 시작 시 첫 레이아웃에서 재현).
         데스크톱으로 돌아오면 위치는 updatePlayhead 가 시간으로 다시 그린다. */
      ph.style.left = '';
      /* 헤더 폭이 바뀐 직후 바로 맞춘다 — 이전 폭(96px 기본값/데스크톱 폭)으로 그리면
         선이 레인 중앙에서 몇 px 옆에 서고, 헤더가 넓어지면 헤더 밑으로 들어가 가려질 수 있다 */
      if (on) this._syncHeadW();
    }

    /* CSS 가 중앙을 계산할 때 쓰는 트랙 헤더 폭 (--tl-head-w) — render·리사이즈·모드 전환에서만 갱신 */
    _syncHeadW() {
      if (!this.dockBody || !this.heads) return;
      /* offsetWidth 는 sticky·스크롤 위치와 무관한 layout 폭 — rect 가 0(아직 미배치)일 때 대비 */
      const rect = this.heads.getBoundingClientRect().width;
      const w = this.heads.offsetWidth || rect;
      if (w > 0) this.dockBody.style.setProperty('--tl-head-w', Math.round(w) + 'px');
    }
  }

  /* 행 높이 상수 (CSS·테스트에서 참고) */
  TimelineView.ROW_H = ROW_H;
  TimelineView.RULER_H = RULER_H;
  SE.TimelineView = TimelineView;
})(window);
