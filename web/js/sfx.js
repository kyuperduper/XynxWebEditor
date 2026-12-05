/* ============================================================
   sfx.js — 내장 효과음 12종 (외부 파일 없음)
   · 같은 수식으로 PCM 을 만들어 브라우저(WebAudio)에서 재생한다
   · local/sfx.py 가 같은 수식으로 WAV 를 만들어 FFmpeg amix 에 넣는다
   · 소리 목록·길이는 state.js 의 SFX_KINDS 가 유일한 기준
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});
  const SR = 48000;
  const pcmCache = new Map();
  const bufCache = new Map();

  /* 결정적 난수(LCG) — Python 쪽과 같은 수열을 만든다 */
  function makeRng(seed) {
    let s = seed >>> 0;
    return function next() {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return (s / 4294967296) * 2 - 1;
    };
  }

  /* Chamberlin 상태변수 필터 — 저역/대역/고역을 한 번에 낸다 */
  function svf() {
    let low = 0, band = 0;
    return function run(x, fc, q) {
      let f = 2 * Math.sin(Math.PI * Math.min(fc, SR * 0.45) / SR);
      if (f > 1.35) f = 1.35;
      low += f * band;
      const high = x - low - q * band;
      band += f * high;
      return { low, band, high };
    };
  }

  function durOf(kind) {
    const list = (SE.state && SE.state.SFX_KINDS) || [];
    const hit = list.find(k => k.id === kind);
    return hit ? hit.duration : 0.5;
  }

  const SEEDS = {
    whoosh: 101, pop: 202, click: 303, dingdong: 404, boing: 505, dun: 606,
    glitch: 707, sparkle: 808, ring: 909, thud: 111, swish: 222, notify: 333,
  };

  /* 효과음 한 개의 PCM(Float32Array, 모노 48kHz) */
  function pcm(kind) {
    const id = String(kind || 'pop');
    if (pcmCache.has(id)) return pcmCache.get(id);
    const dur = durOf(id);
    const n = Math.max(1, Math.round(dur * SR));
    const out = new Float32Array(n);
    const rnd = makeRng(SEEDS[id] || 999);
    const flt = svf();
    const TAU = Math.PI * 2;
    let peak = 0;

    for (let i = 0; i < n; i++) {
      const t = i / SR;
      const u = Math.min(1, t / dur);
      let v = 0;

      if (id === 'whoosh') {
        const fc = 260 + 2400 * u * u;
        const r = flt(rnd(), fc, 1.1);
        v = r.band * Math.pow(Math.sin(Math.PI * u), 1.3) * 1.8;
      } else if (id === 'pop') {
        const f = 240 + 1200 * Math.exp(-t * 26);
        const ph = TAU * (240 * t + (1200 / 26) * (1 - Math.exp(-t * 26)));
        v = Math.sin(ph) * Math.exp(-t * 24) + (t < 0.004 ? rnd() * 0.4 * (1 - t / 0.004) : 0);
        void f;
      } else if (id === 'click') {
        const j = t > 0.075 ? t - 0.075 : t;
        const env = Math.exp(-j * 90);
        v = (rnd() * 0.8 + Math.sin(TAU * 1650 * j) * 0.7) * env * (t > 0.075 || t < 0.03 ? 1 : 0.25);
      } else if (id === 'dingdong') {
        const parts = [{ at: 0, f: 784 }, { at: 0.34, f: 587 }];
        for (const p of parts) {
          if (t < p.at) continue;
          const tt = t - p.at;
          const env = Math.exp(-tt * 5.5);
          v += (Math.sin(TAU * p.f * tt) + 0.45 * Math.sin(TAU * p.f * 2 * tt) + 0.18 * Math.sin(TAU * p.f * 3 * tt)) * env * 0.42;
        }
      } else if (id === 'boing') {
        const f = 200 + 900 * Math.pow(u, 0.72) + 45 * Math.sin(TAU * 16 * t);
        const ph = TAU * (200 * t + (900 / (dur * 1.72)) * Math.pow(t, 1.72) - (45 / (TAU * 16)) * (Math.cos(TAU * 16 * t) - 1));
        v = Math.sin(ph) * Math.pow(Math.sin(Math.PI * u), 0.55) * 0.9;
        void f;
      } else if (id === 'dun') {
        const hits = [{ at: 0, f: 118 }, { at: 0.38, f: 92 }];
        for (const h of hits) {
          if (t < h.at) continue;
          const tt = t - h.at;
          const f = h.f * (1 + 0.5 * Math.exp(-tt * 18));
          const ph = TAU * h.f * tt + (TAU * h.f * 0.5 / 18) * (1 - Math.exp(-tt * 18));
          v += Math.sin(ph) * Math.exp(-tt * 6) * 0.85;
          v += flt(rnd(), 160, 1.2).low * Math.exp(-tt * 16) * 1.6;
          void f;
        }
      } else if (id === 'glitch') {
        const step = Math.floor(t / 0.028);
        const stepRnd = makeRng(SEEDS.glitch + step * 977);
        const freqs = [140, 220, 330, 92, 470, 690];
        const f = freqs[Math.floor(((stepRnd() + 1) / 2) * freqs.length) % freqs.length];
        const gate = ((stepRnd() + 1) / 2) > 0.35 ? 1 : 0.15;
        const sq = Math.sin(TAU * f * t) >= 0 ? 0.55 : -0.55;
        const crush = Math.round((sq + rnd() * 0.35) * 4) / 4;
        v = crush * gate * 0.9;
      } else if (id === 'sparkle') {
        const notes = [1046, 1318, 1568, 2093, 2637, 3136, 4186];
        for (let k = 0; k < notes.length; k++) {
          const at = k * 0.085;
          if (t < at) continue;
          const tt = t - at;
          v += (Math.sin(TAU * notes[k] * tt) + 0.3 * Math.sin(TAU * notes[k] * 2 * tt)) * Math.exp(-tt * 13) * 0.3;
        }
      } else if (id === 'ring') {
        const notes = [1046, 1318, 1568];
        for (const f of notes) v += Math.sin(TAU * f * t) * 0.26;
        v *= Math.exp(-t * 4.2) * (1 + 0.22 * Math.sin(TAU * 8 * t));
      } else if (id === 'thud') {
        const f = 45 + 90 * Math.exp(-t * 7);
        const ph = TAU * (45 * t + (90 / 7) * (1 - Math.exp(-t * 7)));
        v = Math.sin(ph) * Math.exp(-t * 10) * 0.95 + rnd() * Math.exp(-t * 45) * 0.35;
      } else if (id === 'swish') {
        const fc = 2600 - 2100 * u;
        v = flt(rnd(), fc, 0.9).band * Math.pow(Math.sin(Math.PI * u), 1.8) * 1.9;
      } else if (id === 'notify') {
        const parts = [{ at: 0, f: 1046 }, { at: 0.2, f: 1318 }];
        for (const p of parts) {
          if (t < p.at) continue;
          const tt = t - p.at;
          const atk = Math.min(1, tt / 0.012);
          v += (Math.sin(TAU * p.f * tt) + 0.25 * Math.sin(TAU * p.f * 2 * tt)) * atk * Math.exp(-tt * 4.6) * 0.4;
        }
      } else {
        v = Math.sin(TAU * 660 * t) * Math.exp(-t * 12) * 0.6;
      }

      out[i] = v;
      const a = Math.abs(v);
      if (a > peak) peak = a;
    }

    /* 클리핑 방지: 피크를 0.85 로 맞춘다 */
    if (peak > 0.85 && peak > 0) {
      const k = 0.85 / peak;
      for (let i = 0; i < n; i++) out[i] *= k;
    }
    /* 앞뒤 3ms 페이드로 딱딱한 클릭을 없앤다 */
    const fade = Math.min(Math.round(SR * 0.003), Math.floor(n / 4));
    for (let i = 0; i < fade; i++) {
      const g = i / fade;
      out[i] *= g;
      out[n - 1 - i] *= g;
    }
    pcmCache.set(id, out);
    return out;
  }

  /* ---------- WAV (내려받기 · 오프라인 검증용) ---------- */
  function wavBlob(kind) {
    const data = pcm(kind);
    const n = data.length;
    const buffer = new ArrayBuffer(44 + n * 2);
    const view = new DataView(buffer);
    const str = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
    str(0, 'RIFF'); view.setUint32(4, 36 + n * 2, true); str(8, 'WAVE');
    str(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
    view.setUint16(22, 1, true); view.setUint32(24, SR, true); view.setUint32(28, SR * 2, true);
    view.setUint16(32, 2, true); view.setUint16(34, 16, true);
    str(36, 'data'); view.setUint32(40, n * 2, true);
    let off = 44;
    for (let i = 0; i < n; i++) {
      const s = Math.max(-1, Math.min(1, data[i]));
      view.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      off += 2;
    }
    return new Blob([buffer], { type: 'audio/wav' });
  }

  function buffer(kind, ctx) {
    const c = ctx || sharedContext();
    if (!c) return null;
    const key = kind + '|' + c.sampleRate;
    if (bufCache.has(key)) return bufCache.get(key);
    const data = pcm(kind);
    const b = c.createBuffer(1, data.length, SR);
    if (b.copyToChannel) b.copyToChannel(data, 0);
    else b.getChannelData(0).set(data);
    bufCache.set(key, b);
    return b;
  }

  let shared = null;
  function sharedContext() {
    const C = global.AudioContext || global.webkitAudioContext;
    if (!C) return null;
    if (!shared) {
      try { shared = new C(); } catch (e) { shared = null; }
    }
    if (shared && shared.state === 'suspended') { try { shared.resume(); } catch (e) { /* ignore */ } }
    return shared;
  }

  /* ---------- 미리보기 재생기 ---------- */
  /* 타임라인 시각 t 에 걸린 SFX 블록을 실제로 소리로 낸다.
     플레이 중에만 울리고, 구간을 벗어나면 멈춘다. */
  class SfxController {
    constructor() {
      this.playing = new Map();   /* blockId -> { src, gain, at, offset } */
      this.project = null;
    }

    setProject(p) { this.project = p || null; }

    _stop(key) {
      const v = this.playing.get(key);
      if (!v) return;
      this.playing.delete(key);
      try { v.src.stop(); } catch (e) { /* already stopped */ }
      try { v.gain.disconnect(); } catch (e) { /* ignore */ }
    }

    stopAll() { Array.from(this.playing.keys()).forEach(k => this._stop(k)); }

    /* t: 타임라인 시각, playing: 재생 중 여부 */
    sync(project, t, playing) {
      this.project = project || this.project;
      const p = this.project;
      if (!p) return;
      const list = p.sfx || [];
      if (!playing) { if (this.playing.size) this.stopAll(); return; }
      const ctx = sharedContext();
      if (!ctx) return;
      const master = (p.audio && p.audio.muted) ? 0 : 1;

      const live = new Set();
      for (const b of list) {
        const end = b.start + b.duration;
        const active = t >= b.start - 0.02 && t < end - 0.01;
        if (!active) { this._stop(b.id); continue; }
        live.add(b.id);
        const want = Math.max(0, t - b.start);
        const cur = this.playing.get(b.id);
        if (cur) {
          /* 페이드는 매 프레임 따라가야 한다 — 볼륨만 다시 쓴다(보이스는 그대로) */
          if (SE.state && SE.state.fadeFactor) {
            const now = Math.max(0, t - b.start);
            const f = SE.state.fadeFactor(b.fadeIn, b.fadeOut, now, Math.max(0.05, b.duration));
            cur.gain.gain.value = cur.base * f;
          }
          const drift = (ctx.currentTime - cur.at) - (want - cur.offset);
          if (Math.abs(drift) < 0.2) continue;
          this._stop(b.id);
        }
        const buf = buffer(b.kind, ctx);
        if (!buf) continue;
        const src = ctx.createBufferSource();
        src.buffer = buf;
        src.loop = true;
        const gain = ctx.createGain();
        /* v61 — 효과음도 페이드 인/아웃 (블록 안 흐른 시간 기준) */
        const base = Math.max(0, Math.min(1, (b.volume === undefined ? 0.8 : b.volume) * master));
        const fade = (SE.state && SE.state.fadeFactor)
          ? SE.state.fadeFactor(b.fadeIn, b.fadeOut, want, Math.max(0.05, b.duration))
          : 1;
        gain.gain.value = base * fade;
        src.connect(gain);
        gain.connect(ctx.destination);
        try { src.start(0, want % Math.max(0.05, buf.duration)); } catch (e) { continue; }
        this.playing.set(b.id, { src, gain, at: ctx.currentTime, offset: want, block: b, base });
      }
      /* 사라진 블록 정리 */
      Array.from(this.playing.keys()).forEach(k => { if (!live.has(k)) this._stop(k); });
    }
  }

  /* ---------- 브라우저 내보내기용 예약 재생 ---------- */
  /* ctx.currentTime 기준으로 모든 SFX 를 한 번에 예약한다 (녹화 시작과 동시에) */
  function scheduleAll(ctx, dest, project, t0) {
    const nodes = [];
    for (const b of (project && project.sfx) || []) {
      const buf = buffer(b.kind, ctx);
      if (!buf) continue;
      const when = t0 + b.start;
      const dur = Math.max(0.05, b.duration);
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.loop = true;
      const gain = ctx.createGain();
      const base = Math.max(0, Math.min(1, (b.volume === undefined ? 0.8 : b.volume)));
      const fi = Math.min(dur, Math.max(0, Number(b.fadeIn) || 0));
      const fo = Math.min(dur, Math.max(0, Number(b.fadeOut) || 0));
      gain.gain.value = base;
      /* v61 — 효과음 페이드 인/아웃을 녹화 타임라인에 그대로 예약한다 */
      if (fi > 0 || fo > 0) {
        gain.gain.setValueAtTime(fi > 0 ? 0 : base, when);
        if (fi > 0) gain.gain.linearRampToValueAtTime(base, when + fi);
        if (fo > 0) {
          gain.gain.setValueAtTime(base, Math.max(when, when + dur - fo));
          gain.gain.linearRampToValueAtTime(0, when + dur);
        }
      }
      src.connect(gain);
      gain.connect(dest);
      try { src.start(when, 0, dur); } catch (e) { continue; }
      nodes.push(src, gain);
    }
    return {
      stop() { nodes.forEach(n => { try { n.stop ? n.stop() : n.disconnect(); } catch (e) { /* ignore */ } }); },
    };
  }

  SE.sfx = { SR, pcm, wavBlob, buffer, sharedContext, SfxController, scheduleAll, durOf };
})(window);
