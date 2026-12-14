/* ============================================================
   autocut.js — 무음 구간 자동 컷의 타임라인 계산 (순수 함수)

   엔진(local/server.py POST /auto-cut)이 돌려준 keepSegments(원본 시간)를
   V1 클립에 적용해
     · 클립을 남길 조각마다 분할하고
     · 무음 조각을 지우고
     · 뒤따르는 자막·레이어·PIP·효과음·오디오 트랙의 시각을 잘라낸 만큼 당긴다 (ripple delete)
   를 계산한다. DOM·IndexedDB 를 건드리지 않아 단위 테스트로 그대로 검증할 수 있다.

   · keepSegments 는 미디어 원본 시간(초) 기준 — 클립은 start~end 구간만 쓰므로 교집합만 쓴다.
   · 속도(speed)가 있는 클립은 원본 시간 → 출력 시간을 speed 로 나눠 맞춘다.
   · 남길 조각이 MIN_PIECE(0.12초) 보다 짧거나, 두 조각 사이 빈틈이 그보다 짧으면
     자르지 않고 붙여 둔다 (1~2프레임짜리 조각이 양산되지 않게).
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});

  const MIN_PIECE = 0.12;   /* 남길 조각 최소 길이 (원본 초) */

  function num(v, d) {
    const n = Number(v);
    return Number.isFinite(n) ? n : (d || 0);
  }
  function round(v, d) {
    const p = Math.pow(10, d === undefined ? 3 : d);
    return Math.round(num(v, 0) * p) / p;
  }

  /* keepSegments(원본 시간) ∩ 클립 [start, end] → [{s, e}] (원본 시간, 오름차순) */
  function planPieces(clip, keepSegments, minPiece) {
    const min = minPiece === undefined ? MIN_PIECE : Math.max(0, num(minPiece, MIN_PIECE));
    const cs = num(clip && clip.start, 0);
    const ce = num(clip && clip.end, 0);
    const pieces = [];
    if (!(ce > cs)) return pieces;
    const list = (keepSegments || []).slice().sort((a, b) => num(a.start) - num(b.start));
    for (const seg of list) {
      const s = Math.max(cs, num(seg && seg.start, 0));
      const e = Math.min(ce, num(seg && seg.end, 0));
      if (e - s < min - 1e-9) continue;
      const last = pieces[pieces.length - 1];
      /* 아주 좁은 빈틈은 남겨 자르지 않는다 */
      if (last && s - last.e < min) { last.e = Math.max(last.e, e); continue; }
      pieces.push({ s, e });
    }
    return pieces;
  }

  /* 남길 조각 → 원본 타임라인 기준으로 잘라낼 구간 (출력 시간). 클립 시작은 outStart. */
  function planRemovals(clip, pieces, outStart) {
    const speed = Math.max(0.01, num(clip && clip.speed, 1));
    const cs = num(clip && clip.start, 0);
    const ce = num(clip && clip.end, 0);
    const at = (src) => num(outStart, 0) + (src - cs) / speed;
    const removals = [];
    let cursor = cs;
    for (const p of pieces || []) {
      if (p.s - cursor > 1e-6) removals.push({ start: at(cursor), end: at(p.s) });
      cursor = Math.max(cursor, p.e);
    }
    if (ce - cursor > 1e-6) removals.push({ start: at(cursor), end: at(ce) });
    return removals;
  }

  /* 잘라낸 구간만큼 앞으로 당긴 시각 (구간 안이면 구간 시작으로 붙는다) */
  function shiftTime(t, removals) {
    const v = num(t, 0);
    let cut = 0;
    for (const r of removals || []) {
      if (v >= r.end) cut += (r.end - r.start);
      else if (v > r.start) cut += (v - r.start);
    }
    return Math.max(0, v - cut);
  }

  function totalRemoved(removals) {
    return (removals || []).reduce((sum, r) => sum + Math.max(0, r.end - r.start), 0);
  }

  /* 자막·PIP·효과음·레이어·오디오 아이템·BGM 시작점을 당긴다 (프로젝트를 직접 고친다) */
  function applyRipple(project, removals, fromT) {
    if (!project || !(removals || []).length) return 0;
    const from = num(fromT, 0) - 1e-6;
    const mapStart = (t) => (num(t, 0) >= from ? shiftTime(num(t, 0), removals) : num(t, 0));
    /* 구간 [a, b] → 잘린 뒤 [a', b'] (잘린 구간과 겹치면 짧아진다) */
    const mapSpan = (a, b) => {
      const s = num(a, 0);
      const e = Math.max(s, num(b, s));
      if (e <= from) return { start: s, end: e };
      const ns = s >= from ? shiftTime(s, removals) : s;
      const ne = shiftTime(e, removals);
      return { start: ns, end: Math.max(ns, ne) };
    };

    /* v69 — 자막은 단어 시간(자막 시작 기준 상대 초)까지 함께 옮긴다.
       잘린 구간에 절반 넘게 걸친 단어는 빼고, 단어 수와 낱말 수가 맞으면 글에서도 그 낱말을 뺀다.
       글이 모두 잘려 나간 자막은 목록에서 지운다. */
    const rippleSubs = (list) => {
      if (!Array.isArray(list)) return;
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const sub = list[i];
        if (!sub) continue;
        const oldStart = num(sub.start, 0);
        const m = mapSpan(sub.start, sub.end);
        const words = Array.isArray(sub.words) ? sub.words : [];
        if (words.length && num(sub.end, 0) > from) {
          const S2 = SE.state;
          const toks = S2 && S2.subtitleTokens ? S2.subtitleTokens(sub.text) : [];
          const aligned = toks.length === words.length;
          const keptWords = [];
          const keptToks = [];
          words.forEach((w, k) => {
            const ws = oldStart + num(w.s, 0);
            const we = Math.max(ws, oldStart + num(w.e, num(w.s, 0)));
            const len = Math.max(1e-6, we - ws);
            let cut = 0;
            for (const r of removals) cut += Math.max(0, Math.min(we, r.end) - Math.max(ws, r.start));
            if (ws >= from && cut / len > 0.5) return;
            const ns = ws >= from ? shiftTime(ws, removals) : ws;
            const ne = Math.max(ns, shiftTime(we, removals));
            keptWords.push({ w: w.w, s: ns, e: ne });
            if (aligned) keptToks.push(toks[k].w);
          });
          if (aligned && keptToks.length < toks.length) {
            if (!keptToks.length) { list.splice(i, 1); continue; }
            sub.text = keptToks.join(' ');
          }
          const newStart = round(m.start, 2);
          sub.words = keptWords.map(w => ({ w: w.w, s: round(Math.max(0, w.s - newStart), 3), e: round(Math.max(0, w.e - newStart), 3) }));
        }
        sub.start = round(m.start, 2);
        sub.end = round(Math.max(m.start + 0.1, m.end), 2);
      }
    };
    rippleSubs(project.subtitles);
    for (const pip of project.pips || []) {
      const m = mapSpan(pip.start, num(pip.start, 0) + num(pip.duration, 0));
      pip.start = round(m.start, 2);
      pip.duration = round(Math.max(0.2, m.end - m.start), 2);
    }
    for (const fx of project.sfx || []) {
      fx.start = round(mapStart(fx.start), 2);
    }
    const S = SE.state;
    if (S) {
      for (const track of project.tracks || []) {
        if (!track || !Array.isArray(track.items)) continue;
        /* legacy 트랙(clips·subtitles·bgm·sfx)의 items 는 위 배열과 같은 객체다 — 두 번 당기지 않게 건너뛴다 */
        if (track.legacy) continue;
        if (track.type === 'subtitle') {
          /* v69 — S2·S3… 자막 트랙(번역 등)도 같이 당긴다 */
          rippleSubs(track.items);
        } else if (track.type === 'video') {
          for (const item of track.items) item.tlStart = round(mapStart(item.tlStart), 2);
        } else if (track.type === 'audio') {
          for (const item of track.items) {
            const m = mapSpan(item.start, num(item.start, 0) + num(item.duration, 0));
            item.start = round(m.start, 2);
            item.duration = round(Math.max(0.2, m.end - m.start), 2);
          }
        }
      }
    }
    const bgm = project.bgm;
    if (bgm && num(bgm.trackStart, 0) >= from) bgm.trackStart = round(mapStart(bgm.trackStart), 2);
    return totalRemoved(removals);
  }

  /* 무음 후보(원본 시간)에서 남길 구간을 계산한다 — 후보를 미리 듣고 고른 뒤 자를 때 쓴다.
     silences: [{start,end}] (원본 시간) · from~to: 클립이 쓰는 원본 구간 */
  function keepSegmentsFromSilences(silences, from, to) {
    const s0 = Math.max(0, num(from, 0));
    const e0 = Math.max(s0, num(to, 0));
    if (!(e0 > s0)) return [];
    const list = (silences || []).map((s) => ({
      start: Math.max(s0, num(s && s.start, 0)),
      end: Math.min(e0, num(s && s.end, 0)),
    })).filter((s) => s.end - s.start > 1e-6).sort((a, b) => a.start - b.start);
    const keep = [];
    let cursor = s0;
    for (const s of list) {
      if (s.start > cursor + 1e-6) keep.push({ start: round(cursor, 3), end: round(s.start, 3) });
      cursor = Math.max(cursor, s.end);
    }
    if (e0 > cursor + 1e-6) keep.push({ start: round(cursor, 3), end: round(e0, 3) });
    return keep;
  }

  /* 클립 하나에 keepSegments 적용 — 프로젝트를 직접 고치고 요약을 돌려준다.
     · 한 번도 자르지 않았으면 changed:false (history 를 비울 필요 없게)
     · 전부 무음(남길 조각 없음)이면 아무것도 지우지 않고 ok:false */
  function cutClip(project, clipId, keepSegments) {
    const S = SE.state;
    const clips = (project && project.clips) || [];
    const idx = clips.findIndex(c => c && c.id === clipId);
    if (idx < 0) return { ok: false, reason: 'clip-not-found', count: 0, removedSec: 0, changed: false };
    const clip = clips[idx];
    if (S.isStill(clip)) {
      return { ok: false, reason: 'static', count: 0, removedSec: 0, changed: false };
    }
    const pieces = planPieces(clip, keepSegments);
    if (!pieces.length) {
      return { ok: false, reason: 'all-silence', count: 0, removedSec: 0, changed: false };
    }
    const outStart = S ? S.clipStart(project, clip.id) : num(clip.tlStart, 0);
    const removals = planRemovals(clip, pieces, outStart);
    if (!removals.length) {
      return { ok: true, reason: 'no-silence', count: 1, removedSec: 0, changed: false, firstId: clip.id };
    }

    const base = JSON.parse(JSON.stringify(clip));
    let cursor = outStart;
    const made = pieces.map((p, i) => {
      const raw = Object.assign({}, base, { id: null, start: p.s, end: p.e });
      raw.transition = { type: 'none', duration: (S.DEFAULT_TRANSITION || {}).duration || 0.4 };
      raw.tlStart = round(cursor, 3);
      const c = S.normalizeClip(raw);
      cursor += S.clipDuration(c);
      if (i === pieces.length - 1) c.transition = S.normalizeTransition(base.transition);
      return c;
    });
    const oldSelection = clip.id;
    // 명시적 위치를 가진 후속 클립도 당기되 기존 빈 공간은 그대로 둔다.
    for (const next of clips.slice(idx + 1)) {
      if (Number.isFinite(next.tlStart)) next.tlStart = round(shiftTime(next.tlStart, removals), 3);
    }
    clips.splice(idx, 1, ...made);
    const removed = applyRipple(project, removals, outStart);
    return {
      ok: true,
      changed: true,
      count: made.length,
      removedSec: round(removed, 3),
      beforeCount: 1,
      firstId: made[0].id,
      replacedId: oldSelection,
      removals: removals.map(r => ({ start: round(r.start, 3), end: round(r.end, 3) })),
    };
  }

  SE.autocut = { MIN_PIECE, planPieces, planRemovals, shiftTime, totalRemoved, applyRipple, cutClip, keepSegmentsFromSilences };
})(window);
