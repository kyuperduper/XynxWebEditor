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
  /* 다음 클립 준비(프리롤) 단계 — 경계에 닿기 전에 슬롯을 만들고(3초)·시크하고(1.6초)·
     소리 없이 굴려(0.18초) 두어, 1080p 키프레임 디코딩이 경계에서 터지지 않게 한다.
     같은 원본의 비연속 구간(중간 컷 삭제 뒤 [0..4s] → [9..15s])도 다른 슬롯 <video> 라
     활성 클립과 동시에 준비할 수 있다. */
  const PREROLL_WINDOW = 3.0;   /* 다음 클립 슬롯을 준비하기 시작하는 남은 재생 시간 */
  const PREROLL_SEEK = 1.6;     /* 이만큼 남으면 다음 클립을 실제 시작 시점으로 시크한다 */
  const PREROLL_WARM = 0.18;    /* 이만큼 남으면 muted 로 미리 재생해 디코딩·오디오 스타트를 데운다 */
  const UNMUTE_GUARD = 0.6;     /* 경계에서 언뮤트가 늦게 먹는 기기를 위해 다시 걸어 보는 시간(초) */
  /* 재생 중 드리프트 재시크 임계치 — v53 까지 0.22초였다. iOS 는 <video>.currentTime 을 다시
     쓰면 그 요소의 디코더·오디오 파이프라인을 새로 세우는데, 0.22초 오차마다 그 일이 벌어지면
     소리가 계곡처럼 되감기며 같은 구간이 반복되는 '에코 루프'가 생겼다(v54 는 0.85초).
     v55: 0.85초는 클립 경계 직후 싱크가 한 박자 늦게 맞아 v50(0.22초)보다 둔하게 느껴졌다.
     재생 중(스크럽·역재생·역방향 셔틀 아님)에는 0.45초까지 기다렸다가 한 번만 맞춘다 —
     계곡 루프는 요소별 쿨다운과 함께 계속 막히고, 경계 직후 반응은 v50 에 가까워진다. */
  const DRIFT_PLAY = 0.45;
  /* 같은 요소를 연달아 시크하지 않는다 — 한 번 시크한 뒤 0.8초 동안은 다시 시크하지 않고
     재생에 맡긴다(잦은 시크가 오히려 소리를 끊고 되감는다). 요소별 WeakMap 으로 기록한다.
     v55: 1.5초는 경계에서 한 번 어긋나면 오래 방치되는 느낌이라 0.8초로 줄였다. */
  const RESYNC_COOLDOWN_MS = 800;
  const nowMs = () => (global.performance && global.performance.now) ? global.performance.now() : Date.now();

  /* 페이드 인/아웃 계수 (로컬 시간 기준) */
  /* 클립 오디오 계수 — 사용자 페이드(초) + 10ms 마이크로 페이드(경계 '틱' 방지).
     skipEdge: 경계 중심 전환(디졸브 크로스페이드) 중에는 쓰지 않는다 — 전환이 이미 자기 곡선으로
     부드럽게 넘기므로, 클립 끝의 마이크로 페이드가 0 으로 떨어뜨리면 크로스페이드 한가운데가 뚝 끊긴다.
     local 이 클립 길이 밖(경계 너머 여유 핸들)이어도 마이크로 페이드는 걸지 않는다. */
  function fadeFactor(clip, local, skipEdge) {
    if (!clip) return 1;
    const dur = S.clipDuration(clip);
    let g = 1;
    if (clip.fadeIn > 0) g = Math.min(g, clamp(local / clip.fadeIn, 0, 1));
    if (clip.fadeOut > 0) g = Math.min(g, clamp((dur - local) / clip.fadeOut, 0, 1));
    if (skipEdge || local < 0 || local > dur) return g;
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
      /* V1·V2 비디오 클립의 소리는 <video> 요소가 직접 낸다.
         비디오 파일 전체를 decodeAudioData 로 풀어 AudioBuffer 로 내는 경로(v51)는 iPhone 에서
         메모리·CPU 를 폭주시켜 영상까지 버벅이고, 0.25초 오차마다 stop/start 하며 소리가 끊겼다(v52). */
      this._bufferOff = false;      /* 내보내기 등 요소 경로를 강제할 때 true */
      /* v62 — 100% 초과 볼륨·음성 보정 클립만 쓰는 WebAudio 버퍼 목소리 (audio.js ClipVoiceMixer).
         요소 volume 은 1.0 이 상한이라 프리뷰에서 300% 가 안 들리던 문제를 여기서 해결한다. */
      this.clipVoice = (SE.audio && SE.audio.ClipVoiceMixer) ? new SE.audio.ClipVoiceMixer() : null;
      this.cullOccluded = true;     /* 위 레이어가 덮은 V1/하위 레이어의 <video> 를 쉬게 한다 */
      this.onClipIndex = null;      /* 활성 V1 클립이 바뀔 때 ui 가 붙잡는 콜백(요소 정리) */
      this.playBlocked = '';        /* 마지막 play() 거부 사유(자동재생 정책 등) */
      this._preroll = null;         /* 다음 클립 준비 상태 — { key, clipId, el, seeked, ready, warm, remaining } */
      this._unmute = new Map();     /* 경계에서 언뮤트한 요소 → 다시 확인할 시각 (기기별 늦은 언뮤트 대비) */
      this._resyncFor = '';         /* 클립이 막 시작될 때 프리롤 오차를 한 번만 바로잡기 위한 키 */
      this._resyncAt = new WeakMap(); /* 요소별 마지막 재시크 시각 — 연속 시크 쿨다운(v54) */
      this._writes = { seeks: 0, rates: 0 }; /* 요소에 실제로 쓴 currentTime·playbackRate 수 (진단·회귀 테스트) */
      this._overlap = false;        /* V1 과 V2 가 동시에 <video> 를 디코딩하는 중인가 (v54) */
      this._loop = this._loop.bind(this);
    }

    setBgm(ctrl) { this.bgm = ctrl || null; }
    setSfx(ctrl) { this.sfx = ctrl || null; }
    setMixer(ctrl) { this.mixer = ctrl || null; }
    setPipSource(fn) { this.getPipSource = fn || this.getSource; }

    /* 분리 오디오·BGM 의 AudioBuffer 재생을 켜고 끈다 — 내보내기에서는 요소를 탭해 섞어야 하므로 끈다.
       (V1·V2 비디오 클립은 늘 <video> 요소 경로다) */
    setBufferPath(on) {
      this._bufferOff = on === false;
      if (this.mixer && this.mixer.setBufferPath) this.mixer.setBufferPath(on);
      if (this.bgm && this.bgm.setBufferPath) this.bgm.setBufferPath(on);
      if (on === false && this.clipVoice) this.clipVoice.stopAll();
      return !this._bufferOff;
    }

    /* 이 클립의 소리를 WebAudio 버퍼 목소리로 내야 하는가.
       요소 volume 이 1.0 상한이라 100% 초과(최대 300%)와 음성 보정(speech)은 요소로 못 낸다.
       v66 — 페이드 인/아웃이 걸린 분리 전 비디오 클립도 여기로 온다. iOS Safari 의 <video>.volume 은
       읽기 전용(1.0)이라 요소 경로에서는 페이드가 아예 먹지 않았다(사용자 제보).
       역재생·이미지·프리즈·내보내기(요소 탭)에는 쓰지 않는다. */
    _wantClipVoice(clip, gain) {
      if (!this.clipVoice || this._bufferOff) return false;
      if (!clip || !clip.mediaId || clip.kind !== 'video' || clip.reverse) return false;
      const vol = Number.isFinite(Number(clip.volume)) ? Number(clip.volume) : 1;
      const faded = (Number(clip.fadeIn) > 0 || Number(clip.fadeOut) > 0)
        && clip.kind !== 'image' && clip.kind !== 'freeze';
      if (clip.voice !== 'speech' && !(vol > 1.005) && !faded) return false;
      return this.clipVoice.ready(clip.mediaId, clip.sourceDuration);
    }

    /* 오클루전으로 가려진 V1/하위 레이어의 <video> 를 재생하지 않는다 (내보내기는 오디오 탭 때문에 끈다) */
    setOcclusionCull(on) { this.cullOccluded = on !== false; }

    /* 원본이 사라졌을 때 디코딩해 둔 클립·오디오 버퍼를 걷어낸다 */
    dropAudioCache(mediaId) {
      if (this.mixer && this.mixer.clearAudioBufferCache) this.mixer.clearAudioBufferCache(mediaId);
      if (this.clipVoice && this.clipVoice.clearBuffers) this.clipVoice.clearBuffers(mediaId);
    }
    /* 지금 플레이어가 붙잡고 있는 요소들 — 미디어 라이브러리가 슬롯을 정리할 때 보호한다 */
    liveElements() { return this._live; }

    /* 프리롤(다음 클립)로 붙잡고 있는 요소 — 재생 중 슬롯 정리에서 반드시 살아남아야 한다 */
    prerollElements() {
      const out = new Set();
      if (this._preroll && this._preroll.el) out.add(this._preroll.el);
      return out;
    }

    /* 프리롤 준비 상태 — 경계 전에 다음 클립이 디코딩 완료(readyState>=2)인지 확인·회귀 테스트용 */
    prerollState() {
      const pr = this._preroll;
      if (!pr) return null;
      const el = pr.el;
      return {
        clipId: pr.clipId, seeked: !!pr.seeked, warm: !!pr.warm, ready: !!(el && el.readyState >= 2),
        readyState: el ? el.readyState : -1, paused: el ? !!el.paused : null,
        at: el ? Number((el.currentTime || 0).toFixed(3)) : -1,
        remaining: Number((pr.remaining || 0).toFixed(3)),
      };
    }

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
      this._unmute.clear();
      this._prerollClear();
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
      const gainOf = (clip, local, skipEdge) => master * trackGain
        * (clip.muted ? 0 : clamp(clip.volume, 0, 3))      /* v61 — 300% 까지 */
        * fadeFactor(clip, local, skipEdge);
      const tr = map.transition;
      if (tr && tr.type !== 'none' && !tr.identity && tr.from && tr.to) {
        const pr = clamp(tr.progress, 0, 1);
        if (tr.contiguous) {
          /* 같은 원본이 이어지는 경계 — 두 요소가 같은 순간의 같은 소리를 낸다.
             겹치면 두 번 들리므로(에코) 경계에서 정확히 바통만 넘긴다. */
          const first = pr < 0.5;
          out.set(clipKey(tr.from.clip), first ? gainOf(tr.from.clip, tr.from.local, true) : 0);
          out.set(clipKey(tr.to.clip), first ? 0 : gainOf(tr.to.clip, tr.to.local, true));
          return out;
        }
        /* 서로 다른 클립 — 등출력(equal-power) 크로스페이드.
           서로 다른 소리는 선형으로 섞으면 가운데가 꺼져 들린다 (FFmpeg acrossfade qsin 과 같다) */
        const pf = pr * Math.PI / 2;
        out.set(clipKey(tr.from.clip), gainOf(tr.from.clip, tr.from.local, true) * Math.cos(pf));
        out.set(clipKey(tr.to.clip), gainOf(tr.to.clip, tr.to.local, true) * Math.sin(pf));
        return out;
      }
      out.set(clipKey(map.clip), gainOf(map.clip, map.local));
      return out;
    }

    /* t 위치의 재생 상태를 모든 요소에 반영한다 */
    sync(scrubbing) {
      const p = this._project();
      /* 연속 컷 체인·마이크로 페이드 판단을 먼저 갱신한다 (fadeFactor 가 같은 프레임에서 읽는다) */
      if (S.seamlessInfo) S.seamlessInfo(p);
      const map = this.map(this.t);
      const playing = this.playing;
      /* v59 — V1 이 끝난 뒤(오디오·BGM·V2·자막만 남은 구간)에는 마지막 V1 클립을 활성으로 보지 않는다.
         끝 프레임을 붙잡아 반복 재생하거나 되감지 않고, 그 <video> 는 아래 _stopStale 이 멈춘다. */
      const pastEnd = !!map.pastEnd;
      const gains = this.gains(map);

      const used = this._used;
      used.clear();
      const ctx = this._gainCtx || { master: 1, trackGain: 1 };
      /* 오클루전 컬링 — 위 V2 레이어가 화면 전체를 불투명하게 덮으면 V1·하위 레이어의 <video> 는
         그리지 않는다(디코더 동시 가동·그리기 비용을 막는다).
         단, 소리가 나야 하는 클립은 가려져 있어도 <video> 를 멈추지 않는다 —
         화면에 안 보인다고 요소를 세우면 그 클립의 소리까지 끊긴다(페이드인 곡에서 특히). */
      const out = p.output || {};
      const occl = (this.cullOccluded && SE.render && SE.render.occlusionAt && out.width > 0 && out.height > 0)
        ? SE.render.occlusionAt(p, this.t, out.width, out.height)
        : null;
      const v1Covered = !!(occl && occl.skipV1);
      const coveredItems = (occl && occl.hidden) ? occl.hidden : null;
      const v1Hear = !!(map.clip && !pastEnd && this._audible(map.clip, ctx.trackGain));
      /* 가려진 V1 이라도 들려야 하는 클립이면 계속 재생한다 */
      const keepV1 = !pastEnd && (!v1Covered || v1Hear);
      /* V2 레이어들이 지금 <video> 를 돌려야 하는지 먼저 센다 — V1 과 겹쳐 두 디코더가 동시에
         돌면 _apply 가 요소를 덜 건드리게(불필요한 시크·속도 재설정 금지) 하기 위해서다(v54). */
      const layers = S.videoLayers ? S.videoLayers(p, this.t) : [];
      let v2Decoding = 0;
      for (const layer of layers) {
        const it = layer.item;
        if (!it || !it.mediaId) continue;
        if (it.kind !== 'video' && it.kind !== 'freeze') continue;
        const hear2 = this._audible(it, S.videoTrackGain ? S.videoTrackGain(p, layer.track) : 1);
        if (coveredItems && coveredItems.has(it) && !hear2) continue;   /* 그리지도 소리도 없는 레이어 */
        v2Decoding += 1;
      }
      const v1Decoding = !!(map.clip && !pastEnd && map.clip.mediaId && map.clip.kind === 'video' && keepV1);
      this._overlap = !!(playing && !scrubbing && v1Decoding && v2Decoding > 0);
      let freezeEl = null;
      if (map.clip && !pastEnd && map.clip.mediaId && keepV1) {
        const el = this.getSource(map.clip);
        if (el && map.clip.kind !== 'image') used.add(el);
        if (el && map.clip.kind === 'freeze') freezeEl = el;
      }
      let nextEl = null;
      /* v62 — 경계 중심 전환. 두 클립이 각자의 소스 시각(여유 핸들·정지 프레임 포함)으로
         <video> 에서 돌아가고, 그리는 쪽은 그 두 프레임을 progress 만큼 섞는다.
         같은 그림이 이어지는 경계(identity)는 한 요소로 이어 쓰므로 여기로 오지 않는다. */
      const tr = (map.transition && map.transition.type !== 'none' && !map.transition.identity
        && map.transition.from && map.transition.to) ? map.transition : null;
      const curSide = tr ? (tr.from.clip === map.clip ? tr.from : (tr.to.clip === map.clip ? tr.to : null)) : null;
      const otherSide = tr ? (curSide === tr.from ? tr.to : tr.from) : null;
      if (!v1Covered && !pastEnd && otherSide && otherSide.clip.mediaId
        && otherSide.clip.kind !== 'image') {
        nextEl = this.getSource(otherSide.clip);
        if (nextEl) used.add(nextEl);
      }

      /* 이번 프레임 활성 클립의 요소 — 프리롤 정리가 이것을 멈추면 안 된다 */
      this._activeEl = (keepV1 && !pastEnd && map.clip && map.clip.mediaId && map.clip.kind !== 'image') ? this.getSource(map.clip) : null;

      /* 활성 클립 — 소리는 <video> 요소가 직접 낸다 (가려져 있어도 hear 면 계속 재생).
         단 볼륨 100% 초과·음성 보정 클립은 WebAudio 버퍼 목소리가 소리를 내고, 요소는 무음으로 둔다. */
      const voiceJobs = [];
      if (map.clip && !pastEnd && map.clip.mediaId && map.clip.kind !== 'image' && keepV1) {
        const el = this.getSource(map.clip);
        const g = gains.has(clipKey(map.clip)) ? gains.get(clipKey(map.clip)) : 0;
        const hear = this._audible(map.clip, ctx.trackGain);
        const at = curSide ? curSide.elTime : this._sourceAt(map.clip, map.srcTime);
        const vox = hear && !(curSide && curSide.hold) && this._wantClipVoice(map.clip, g);
        if (map.clip.kind === 'freeze') this._applyFreeze(el, map.clip, g, hear);
        else if (curSide && curSide.hold) this._applyFreeze(el, map.clip, g, hear, curSide.elTime);
        else if (vox) this._apply(el, map.clip, at, playing, 0, scrubbing, false);
        else this._apply(el, map.clip, at, playing, g, scrubbing, hear);
        if (vox) voiceJobs.push({ key: clipKey(map.clip), mediaId: map.clip.mediaId, at, gain: g, rate: this._voiceRate(map.clip), speech: map.clip.voice === 'speech', intent: hear });
      }
      /* 전환 반대편 클립 — 같은 요소면 건드리지 않는다 */
      if (nextEl && otherSide) {
        const oc = otherSide.clip;
        const curEl = (map.clip && keepV1 && map.clip.mediaId) ? this.getSource(map.clip) : null;
        if (nextEl !== curEl) {
          const g = gains.has(clipKey(oc)) ? gains.get(clipKey(oc)) : 0;
          const hear = this._audible(oc, ctx.trackGain);
          const vox = hear && !otherSide.hold && this._wantClipVoice(oc, g);
          if (oc.kind === 'freeze' || otherSide.hold) {
            this._applyFreeze(nextEl, oc, g, hear, otherSide.hold ? otherSide.elTime : undefined);
          } else if (vox) {
            this._apply(nextEl, oc, otherSide.elTime, playing, 0, scrubbing, false);
          } else {
            this._apply(nextEl, oc, otherSide.elTime, playing, g, scrubbing, hear);
          }
          if (vox) voiceJobs.push({ key: clipKey(oc), mediaId: oc.mediaId, at: otherSide.elTime, gain: g, rate: this._voiceRate(oc), speech: oc.voice === 'speech', intent: hear });
        }
      }
      /* 다음 V1 클립 프리롤 — 비연속 경계에서 <video> 를 갈아타기 전에 시점·속도를 맞춰 둔다.
         단, V2 가 화면 전체를 불투명하게 덮은 동안은 V1 소리가 살아 있어도 프리롤을 중단한다(v54).
         이미 V1·V2 두 <video> 가 디코딩 중인데 프리롤 세 번째 요소까지 굴리면 iPhone 하드웨어
         디코더가 감당하지 못해 화면·소리가 함께 버벅인다. 덮인 V1 은 화면에 보이지도 않는다. */
      if (v1Covered || pastEnd) this._prerollClear();
      else this._prerollNext(p, map, playing, used);

      /* 자유 비디오 트랙(V2, V3…) — 활성 레이어만 재생하고 나머지는 멈춘다 */
      for (const layer of layers) {
        const item = layer.item;
        if (!item || !item.mediaId) continue;
        const trackGain = S.videoTrackGain ? S.videoTrackGain(p, layer.track) : 1;
        const hear = this._audible(item, trackGain);
        /* 위 레이어가 완전히 가림 — 그림은 그리지 않고, 소리도 없으면 요소를 만들지도 않는다.
           가려졌어도 들려야 하는 레이어는 <video> 를 계속 재생해 소리를 살린다. */
        if (coveredItems && coveredItems.has(item) && !(hear && item.kind !== 'image')) continue;
        const el = this.getSource(item);
        if (!el) continue;
        used.add(el);
        const g = (item.volume === undefined ? 1 : clamp(item.volume, 0, 3)) * fadeFactor(item, layer.local) * trackGain
          * (p.audio.muted ? 0 : clamp(p.audio.volume, 0, 1));
        const at = this._sourceAt(item, item.start + layer.local * (item.speed || 1));
        const vox = hear && item.kind === 'video' && this._wantClipVoice(item, g);
        if (item.kind === 'image') {
          /* 정지 그림 — 맞출 재생 상태가 없다 (used 에만 넣어 슬롯이 살아 있게) */
        } else if (item.kind === 'freeze') this._applyFreeze(el, item, g, hear);
        else if (vox) {
          this._apply(el, item, at, playing, 0, scrubbing, false);
          voiceJobs.push({ key: clipKey(item), mediaId: item.mediaId, at, gain: g,
            rate: this._voiceRate(item), speech: item.voice === 'speech', intent: hear });
        } else this._apply(el, item, at, playing, g, scrubbing, hear);
      }

      /* v62 — 100% 초과 볼륨·음성 보정 클립의 WebAudio 버퍼 목소리 (프리뷰에서 실제로 더 크게 난다) */
      if (this.clipVoice) this.clipVoice.syncAll(voiceJobs, playing);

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
        const gain = clamp(map.clip.volume, 0, 3) * (p.audio.muted ? 0 : clamp(p.audio.volume, 0, 1)) * ctx.trackGain;
        clips.push({
          id: map.clip.id, local: map.local,
          want: this._audible(map.clip, ctx.trackGain),
          muted: !!el.muted, volume: Number(el.volume), paused: !!el.paused,
          readyState: el.readyState, gain: Number(gain.toFixed(3)),
        });
      }
      return {
        playing: this.playing, t: this.t,
        overlap: !!this._overlap,
        writes: { seeks: this._writes.seeks, rates: this._writes.rates },
        master: { muted: !!p.audio.muted, volume: Number(p.audio.volume) },
        clips,
        live: this._live.size,
        preroll: this.prerollState(),
        unmutePending: this._unmute.size,
        playBlocked: this.playBlocked || '',
        /* v62 — 100% 초과 볼륨·음성 보정 클립은 WebAudio 버퍼 목소리(GainNode)가 소리를 낸다.
           그 밖의 클립은 <video> 요소가 직접 낸다 (기기 메모리를 지키는 경로) */
        clipAudioPath: (this.clipVoice && this.clipVoice.state().length) ? 'buffer' : 'element',
        clipVoices: this.clipVoice ? this.clipVoice.state() : [],
        occluded: (() => {
          const o = (SE.render && SE.render.occlusionAt && p.output) ? SE.render.occlusionAt(p, this.t, p.output.width, p.output.height) : null;
          return { v1: !!(o && o.skipV1), below: o ? o.hidden.size : 0 };
        })(),
        context: (SE.sfx && SE.sfx.sharedContext) ? (SE.sfx.sharedContext() || {}).state || 'none' : 'none',
      };
    }

    /* <video>/<audio> 재생 시작 — 브라우저가 거부하면 조용히 넘기지 않고 기록해 둔다.
       모바일의 자동재생 정책은 사용자 제스처 없이 소리 있는 재생을 막는다. 다음 제스처에서
       다시 시도하도록 playBlocked 를 남기고, 성공하면 지운다.
       AbortError 는 seek·pause 가 play() 를 끊은 것일 뿐 정책 차단이 아니므로 기록하지 않는다
       (짧은 간격으로 재생·이동을 반복해도 '차단됨' 상태로 남지 않게). */
    _play(el) {
      if (!el) return;
      let pr = null;
      try { pr = el.play(); } catch (e) {
        const name = (e && e.name) || 'blocked';
        if (name !== 'AbortError') this.playBlocked = name;
        return;
      }
      this.playBlocked = '';
      if (pr && pr.catch) {
        pr.catch((err) => {
          const name = (err && err.name) || 'blocked';
          if (name !== 'AbortError') this.playBlocked = name;
        });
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

    /* 요소 볼륨·음소거를 한 곳에서 맞춘다 (같은 값을 프레임마다 다시 쓰지 않는다).
       · 볼륨을 먼저 쓴다 — 재생 중 요소의 volume 변경은 어느 브라우저에서도 막히지 않는다
       · 소리가 나야 하는데 요소가 muted 로 시작됐다면(프리롤 워밍) 여기서 확실히 폴다
       · 폴기가 늦게 먹는 기기(안드로이드 크롬·iOS 사파리)를 위해
         잠시 동안 매 프레임 다시 걸어 본다(_checkUnmute)
       · WebAudio 그래프(음성 변조·노이즈 감소)를 타는 요소는 GainNode 가 출력을 쥐므로 같은 값을 건넨다 */
    _setGain(el, gain, hear) {
      const g = hear ? clamp(gain, 0, 1) : 0;
      if (Math.abs((el.volume === undefined ? 1 : el.volume) - g) > 0.0005) {
        try { el.volume = g; } catch (e) { /* ignore */ }
      }
      if (hear) {
        if (el.muted) {
          try { el.muted = false; } catch (e) { /* ignore */ }
          this._armUnmute(el);
        }
      } else if (!el.muted) {
        try { el.muted = true; } catch (e) { /* ignore */ }
        this._unmute.delete(el);
      }
      if (SE.audio && SE.audio.setElementGain) {
        try { SE.audio.setElementGain(el, g); } catch (e) { /* ignore */ }
      }
      return g;
    }

    /* 경계에서 폴어 준 요소를 잠시 지켜본다 — 언뮤트가 늦게 먹는 기기 대비 */
    _armUnmute(el) {
      if (!el) return;
      this._unmute.set(el, { until: nowMs() + UNMUTE_GUARD * 1000, kicked: false });
    }

    /* 소리가 나야 하는 활성 요소가 정말 소리를 내고 있는지 몇 프레임 동안 확인한다.
       ① 멈춰 있으면 다시 재생을 건다 (무음 재생은 정책에 막히지 않는다)
       ② 아직 muted 면 다시 폴다
       ③ 그래도 멈춰 있으면 현재 위치를 다시 써서 오디오 파이프라인을 새로 깨운다
          — '멈췄다 다시 틀어야 소리가 나던' 상황을 저절로 되푼다 */
    _checkUnmute(el, gain) {
      const rec = this._unmute.get(el);
      if (!rec) return;
      const now = nowMs();
      const want = clamp(gain, 0, 1);
      if (el.muted) { try { el.muted = false; } catch (e) { /* ignore */ } }
      if (Math.abs((el.volume || 0) - want) > 0.0005) { try { el.volume = want; } catch (e) { /* ignore */ } }
      if (el.paused) {
        this._play(el);
        if (!rec.kicked && now > rec.until) {
          /* v54: currentTime = at 로 되감던 동작을 없앴다. 같은 위치를 다시 쓰면 iOS 가 그 요소의
             오디오 파이프라인을 새로 세우며 소리가 되감기고(에코 루프), 재생이 잠깐 끊긴다.
             소리를 깨우는 데는 play() 재시도로 충분하다. */
          rec.kicked = true;
          this._play(el);
        }
      } else if (now > rec.until) {
        this._unmute.delete(el);
        return;
      }
      if (now > rec.until + 1500) this._unmute.delete(el);
    }

    /* 이번 프레임에 쓰지 않는, 붙잡고 있던 요소만 멈춘다 */
    _stopStale(used) {
      for (const el of this._live) {
        if (used.has(el)) continue;
        this._live.delete(el);
        this._unmute.delete(el);
        try {
          el.volume = 0;
          el.muted = true;
          if (!el.paused) el.pause();
        } catch (e) { /* ignore */ }
      }
    }

    /* 프리즈 프레임 · 소스 끝/선두를 붙잡는 프레임: 원본의 한 시점에 멈춘다.
       at 이 있으면 그 미디어 시각에 세운다 (경계 중심 전환의 여유 핸들 소진 지점). */
    _applyFreeze(el, clip, gain, hear, at) {
      if (!el) return;
      this._bind(el);
      this._live.add(el);
      this._setGain(el, gain, hear === undefined ? clamp(gain, 0, 1) > 0.001 : hear);
      const want = at === undefined ? (clip.freezeAt || clip.start || 0) : at;
      const atClamped = clamp(want, 0, Math.max(0, (el.duration || clip.sourceDuration || 0) - 0.03));
      if (Math.abs((el.currentTime || 0) - atClamped) > 0.02) {
        try { el.currentTime = atClamped; } catch (e) { /* ignore */ }
      }
      if (!el.paused) el.pause();
    }

    /* 버퍼 목소리의 재생 속도 — 클립 배속 × 셔틀 속도 (요소 경로와 같은 규칙) */
    _voiceRate(clip) {
      const sp = Number.isFinite(Number(clip && clip.speed)) ? Number(clip.speed) : 1;
      return clamp(sp * Math.abs(this.shuttleRate || 1), 0.25, 4);
    }

    /* 역재생 클립: 결과 시간 → 원본 시간을 뒤에서부터 (FFmpeg reverse 와 같은 방향) */
    _sourceAt(clip, srcTime) {
      if (!clip || !clip.reverse) return srcTime;
      const rev = (clip.end || 0) - (srcTime - (clip.start || 0));
      return clamp(rev, clip.start || 0, clip.end || rev);
    }

    /* 다음 V1 클립 프리롤 (Pre-seek & Warmup) — 세 단계로 나누어 준비한다.
       ① 남은 3초: 다음 클립의 슬롯 <video> 를 만들고(같은 원본의 다른 구간도 별도 슬롯) 붙잡는다
       ② 남은 1.6초: 시작 시점으로 시크해 디코딩을 끝내 둔다 (readyState>=2)
       ③ 남은 0.18초: muted 로 미리 play() 해 프레임·오디오 스타트를 데운다
       이러게 하면 1080p 키프레임 디코딩이 컷 경계에서 터지지 않아 버벅임이 사라진다.
       일시정지·스크러빙 중에는 play() 하지 않고 시작 시점에 세워 둔다.
       같은 <video> 를 이어 쓰는 연속 컷 체인은 준비할 것이 없다. */
    _prerollNext(p, map, playing, used) {
      if (!map) { this._prerollClear(); return; }
      const items = S.timeline(p).items;
      let remaining;
      let nextItem;
      let curClip = null;
      if (map.gap) {
        /* v64 — V1 빈 공간(갭): 다음 클립이 곧 시작한다 — 미리 데워 두고, 비어 있는 동안은 아무것도 굴리지 않는다 */
        nextItem = items[map.index + 1];
        if (!nextItem) { this._prerollClear(); return; }
        remaining = nextItem.outStart - this.t;
        if (remaining > PREROLL_WINDOW) { this._prerollClear(); return; }
      } else {
        if (!map.clip || map.transition) { this._prerollClear(); return; }
        remaining = S.clipDuration(map.clip) - (map.local || 0);
        if (remaining > PREROLL_WINDOW) { this._prerollClear(); return; }
        nextItem = items[map.index + 1];
        curClip = map.clip;
      }
      const nc = nextItem && nextItem.clip;
      if (!nc || nc.kind === 'image' || nc.kind === 'freeze' || nc.kind === 'motion') { this._prerollClear(); return; }
      /* v62 — 전환 경계도 미리 데워 둔다. 전환이 시작되면 반대편 요소가 바로 필요하고,
         같은 요소를 이어 쓰는 경계(연속 컷·같은 그림 전환)는 아래 el === cur 에서 걸러진다. */
      const cur = curClip ? this.getSource(curClip) : null;
      const el = this.getSource(nc);
      if (!el || el === cur) { this._prerollClear(); return; }   /* 연속 컷 체인: 같은 <video> 를 이어 쓴다 */
      used.add(el);                                  /* 아래 일괄 pause 에서 살려 둔다 */
      this._live.add(el);
      this._bind(el);
      if (SE.library && SE.library.touch) { try { SE.library.touch(el); } catch (e) { /* ignore */ } }

      const speed = Math.abs(nc.speed || 1);
      const rate = clamp(speed * Math.abs(this.shuttleRate || 1), 0.25, 4);
      if (Math.abs((el.playbackRate || 1) - rate) > 0.005) {
        try { el.playbackRate = rate; } catch (e) { /* ignore */ }
      }
      const startAt = nc.reverse ? (nc.end || 0) : (nc.start || 0);
      const key = clipKey(nc) + '|' + startAt.toFixed(3);
      if (!this._preroll || this._preroll.key !== key || this._preroll.el !== el) {
        this._preroll = { key, clipId: clipKey(nc), el, seeked: false, ready: false, warm: false, remaining };
      }
      const pr = this._preroll;
      pr.remaining = remaining;
      const maxAt = Math.max(0, (el.duration || nc.sourceDuration || startAt) - 0.02);
      const target = clamp(startAt, 0, maxAt);

      /* ② 이른 시크 — 남은 1.6초부터 한 번만 (반복 시크는 디코더를 다시 세우므로 오히려 느려진다) */
      if (remaining <= PREROLL_SEEK && !pr.seeked && el.readyState >= 1 && (el.duration > 0 || nc.sourceDuration > 0)) {
        if (!Number.isFinite(el.currentTime) || Math.abs((el.currentTime || 0) - target) > 0.03) {
          try { el.currentTime = target; } catch (e) { /* ignore */ }
        }
        pr.seeked = true;
        pr.pending = false;
      } else if (remaining <= PREROLL_SEEK && !pr.seeked && !pr.pending && el.addEventListener) {
        /* 아직 메타데이터를 받는 중(새 슬롷) — 재생하지 않은 채로 기다리면 sync 가 다시 오지 않으므로
           로드가 끝나는 순간 한 번만 시작 시점으로 시크해 둔다. */
        pr.pending = true;
        const onMeta = () => {
          if (this._preroll !== pr) return;
          pr.pending = false;
          if (pr.seeked) return;
          const at = clamp(target, 0, Math.max(0, (el.duration || target) - 0.02));
          try { el.currentTime = at; } catch (e) { /* ignore */ }
          pr.seeked = true;
          if (this._preroll === pr) pr.ready = el.readyState >= 2;
          if (this.playing) { try { this.sync(false); } catch (e) { /* ignore */ } }
        };
        try { el.addEventListener('loadedmetadata', onMeta, { once: true }); } catch (e) { /* ignore */ }
        try { el.addEventListener('canplay', onMeta, { once: true }); } catch (e) { /* ignore */ }
      }
      if (el.readyState >= 2) pr.ready = true;

      /* 일시정지·역재생·역방향 셔틀은 굴리지 않고 시작 지점에 세워 둔다 */
      if (!playing || nc.reverse || (this.shuttleRate || 1) <= 0) {
        if (!el.paused) { try { el.pause(); } catch (e) { /* ignore */ } }
        pr.warm = false;
        return;
      }

      /* ③ 워밍 — 디코딩이 끝난(readyState>=2) 요소만 굴린다 */
      if (!pr.warm && pr.ready && remaining <= PREROLL_WARM) {
        /* 워밍업 동안 요소는 speed×남은시간 만큼 앞으로 나아간다 → 그만큼 앞에서 굴려
           경계 도달 순간에 정확히 시작 시점에 닿게 한다 (클립 앞부분이 건너뛰지 않게). */
        const from = clamp(target - speed * Math.max(0, remaining), 0, maxAt);
        if (Math.abs((el.currentTime || 0) - from) > 0.03) {
          try { el.currentTime = from; } catch (e) { /* ignore */ }
        }
        el.volume = 0;
        el.muted = true;
        pr.warm = true;
        this._play(el);
      } else if (pr.warm && el.paused) {
        this._play(el);
      }
    }

    /* 프리롤을 그만 둔다 — 굴러가던 요소는 소리 없이 멈춰 둔다.
       단, 그 요소가 지금 활성 클립이 된 경우(경계를 막 넘었을 때)는 건드리지 않는다 */
    _prerollClear() {
      const pr = this._preroll;
      if (!pr) return;
      this._preroll = null;
      const el = pr.el;
      if (!el || el === this._activeEl) return;
      if (pr.warm && !el.paused) { try { el.pause(); } catch (e) { /* ignore */ } }
    }

    _apply(el, clip, srcTime, playing, gain, scrubbing, hear) {
      if (!el) return;
      this._bind(el);
      this._live.add(el);
      const revShuttle = playing && this.shuttleRate < 0;
      const rate = clamp((clip.speed || 1) * Math.abs(this.shuttleRate || 1), 0.25, 4);
      /* v54: V1·V2 가 겹쳐 동시에 디코딩하는 중에는 playbackRate 를 조금 다르다는 이유로 다시 쓰지
         않는다 — 재생 중 속도 재설정은 디코더를 다시 세워 프레임을 밀어낸다(0.02 미만 차이는 무시). */
      const rateEps = this._overlap ? 0.02 : 0.005;
      if (Math.abs((el.playbackRate || 1) - rate) > rateEps) {
        try { el.playbackRate = rate; this._writes.rates += 1; } catch (e) { /* ignore */ }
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
      /* 재생 중에는 0.45초까지 기다렸다가 한 번만 맞춘다 — 잦은 시크가 소리를 되감는 에코 루프의 원인(v54).
         역재생·역방향 셔틀은 매 프레임 뒤로 가므로 더 자주 맞춰 준다. */
      const smooth = playing && !scrubbing && !clip.reverse && !revShuttle && (this.shuttleRate || 1) > 0;
      /* v69 — 프레임 정확 내보내기(export-webcodecs.js)는 멈춘 상태에서 프레임마다 정확히 맞춘다 */
      const limit = (!playing && this.exactSeek) ? 0.001
        : (clip.reverse || revShuttle) ? (playing ? 0.05 : 0.04) : (playing ? (scrubbing ? 0.06 : DRIFT_PLAY) : 0.04);
      /* 클립이 막 시작된 첫 프레임은 더 촘촘하게(0.05초) 맞춤다 — 프리롤 워밍이 조금 늦었어도
         컷 직후에 앞 프레임이 비치지 않는다. 이 보정은 클립당 한 번만 하고,
         V1·V2 동시 디코딩 중에는 건너뛴다(그 시크가 두 디코더를 함께 흔든다). */
      const key = clipKey(clip) + '|' + Number(clip.start || 0).toFixed(3);
      let thr = limit;
      if (playing && !scrubbing && !this._overlap && this._resyncFor !== key && el.readyState >= 2 && drift <= 0.6) {
        this._resyncFor = key;
        thr = Math.min(limit, 0.05);
      }
      if (drift > thr) {
        /* 같은 요소를 0.8초 안에 또 시크하지 않는다 — 재생 중에는 다음 프레임들이 자연히 따라온다.
           (느린 조회를 막는 것이 아니라 '연달아 되감기'를 막는 것이라 첫 보정은 그대로 즉시 한다) */
        const last = this._resyncAt.get(el) || 0;
        const now = nowMs();
        /* 2초 이상 어긋난 것은 쿨다운과 상관없이 바로 맞춘다 (멈췄다 이어진 경우 등) */
        if (!smooth || drift > 2 || last === 0 || (now - last) >= RESYNC_COOLDOWN_MS) {
          this._resyncAt.set(el, now);
          try { el.currentTime = at; this._writes.seeks += 1; } catch (e) { /* seek 불가 */ }
        }
      }
      if (playing && !revShuttle) {
        if (el.paused) {
          /* 재생 시작은 항상 '무음'으로 건다 — 음소거 재생은 자동재생 정책에 막히지 않고,
             재생이 시작된 뒤의 언뮤트는 기기에서 확실히 먹는다.
             (소리 있는 요소를 곶바로 play() 하면 모바일에서 거부·지연되어 침묵하던 문제) */
          if (canHear) {
            const g0 = el.volume;
            try { el.muted = true; el.volume = 0; } catch (e) { /* ignore */ }
            this._play(el);
            try { el.muted = false; el.volume = g0; } catch (e) { /* ignore */ }
            this._armUnmute(el);
          } else {
            this._play(el);
          }
        }
        if (canHear) this._checkUnmute(el, gain);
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

    destroy() {
      this._stopLoop();
      this.playing = false;
      this._unmute.clear();
      this._preroll = null;
      if (this.clipVoice) this.clipVoice.stopAll();
    }
  }

  SE.Player = Player;
  SE.clipKey = clipKey;
  SE.playerFade = fadeFactor;
})(window);
