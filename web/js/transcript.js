/* XynxWebEditor — v69 대본 편집 (텍스트로 영상 자르기) · 군말 자동 삭제
   S1 자막의 단어(받아쓰기 단어 시간, 없으면 글자 비율)를 대본처럼 늘어놓고,
   지운 단어의 시간 구간을 V1 클립에서 잘라 낸다. 자르기는 autocut.cutClip 을 그대로 쓰므로
   자막·PIP·오디오·BGM·다른 자막 트랙이 함께 당겨진다.
   순수 함수 모듈 — DOM 없음. */
(function (global) {
  'use strict';
  const SE = global.SE = global.SE || {};

  /* 군말(필러) — 낱말 전체가 이것과 같을 때만 고른다 (문장 부호·늘임표는 떼고 비교) */
  const FILLERS = {
    ko: ['음', '음음', '어', '어어', '으', '으음', '아', '에', '에에', '흠', '그니까', '뭐랄까', '어음'],
    en: ['um', 'umm', 'uh', 'uhh', 'uhm', 'erm', 'er', 'ah', 'hmm', 'mm', 'mhm'],
  };
  const MERGE_GAP = 0.15;   /* 이만큼 가까운 지울 구간은 하나로 묶는다 (초) */

  function num(v, d) { const n = Number(v); return Number.isFinite(n) ? n : (d || 0); }
  function round(v, d) { const p = Math.pow(10, d === undefined ? 3 : d); return Math.round(num(v, 0) * p) / p; }

  function bare(word) {
    return String(word || '').toLowerCase()
      .replace(/[\s.,!?…~·'"“”‘’()\[\]{}:;\-—]+/g, '')
      .replace(/(.)\1+/g, '$1');   /* 으으으음 → 으음, umm → um 처럼 늘인 글자는 하나로 */
  }

  const FILLER_SET = new Set(FILLERS.ko.concat(FILLERS.en).map(bare));
  function isFiller(word) {
    const b = bare(word);
    return !!b && FILLER_SET.has(b);
  }

  /* 대본 단어 목록 — 타임라인 순서. key 는 `${subId}:${낱말 순번}` */
  function collectWords(project) {
    const S = SE.state;
    const out = [];
    const subs = (project.subtitles || []).slice().sort((a, b) => num(a.start) - num(b.start));
    for (const sub of subs) {
      if (!sub || !String(sub.text || '').trim()) continue;
      const list = S.wordTimings(sub);
      list.forEach((w, i) => {
        out.push({
          key: `${sub.id}:${i}`, subId: sub.id, index: i, w: w.w,
          start: round(w.s, 3), end: round(w.e, 3),
          timed: Array.isArray(sub.words) && sub.words.length === list.length,
          filler: isFiller(w.w),
        });
      });
    }
    return out;
  }

  function findFillers(words) {
    return (words || []).filter(w => w.filler).map(w => w.key);
  }

  /* 고른 단어들의 타임라인 구간을 합친다 */
  function removalSpans(words, keys) {
    const pick = new Set(keys || []);
    const spans = (words || []).filter(w => pick.has(w.key))
      .map(w => ({ start: w.start, end: w.end }))
      .filter(s => s.end - s.start > 0.01)
      .sort((a, b) => a.start - b.start);
    const merged = [];
    for (const s of spans) {
      const last = merged[merged.length - 1];
      if (last && s.start - last.end <= MERGE_GAP) last.end = Math.max(last.end, s.end);
      else merged.push({ start: s.start, end: s.end });
    }
    return merged.map(s => ({ start: round(s.start, 3), end: round(s.end, 3) }));
  }

  /* 타임라인 구간 → 클립마다 남길 원본 구간(keepSegments). 역재생·사진 클립은 건너뛴다. */
  function planCuts(project, spans) {
    const S = SE.state;
    const tl = S.timeline(project);
    const plans = [];
    const skipped = [];
    for (const it of tl.items) {
      const clip = it.clip;
      const a = it.outStart;
      const b = it.outEnd;
      const hits = (spans || []).map(sp => ({ start: Math.max(a, sp.start), end: Math.min(b, sp.end) }))
        .filter(sp => sp.end - sp.start > 0.02);
      if (!hits.length) continue;
      if (S.isStill(clip) || clip.reverse || (clip.speedCurve && clip.speedCurve !== 'none')) {
        skipped.push({ clipId: clip.id, reason: clip.reverse ? 'reverse' : (S.isStill(clip) ? 'still' : 'speed-curve') });
        continue;
      }
      const speed = Math.max(0.01, num(clip.speed, 1));
      const toSrc = (t) => num(clip.start, 0) + (t - a) * speed;
      const keep = [];
      let cursor = num(clip.start, 0);
      for (const h of hits) {
        const s = toSrc(h.start);
        if (s - cursor > 1e-6) keep.push({ start: round(cursor, 3), end: round(s, 3) });
        cursor = Math.max(cursor, toSrc(h.end));
      }
      if (num(clip.end, 0) - cursor > 1e-6) keep.push({ start: round(cursor, 3), end: round(num(clip.end, 0), 3) });
      plans.push({ clipId: clip.id, outStart: a, keepSegments: keep, removedSec: round(hits.reduce((n, h) => n + h.end - h.start, 0), 3) });
    }
    return { plans, skipped };
  }

  /* 지운 단어대로 영상을 자른다. 뒤쪽 클립부터 잘라야 앞 클립의 타임라인 시각이 그대로다. */
  function applyCuts(project, keys) {
    const words = collectWords(project);
    const spans = removalSpans(words, keys);
    const { plans, skipped } = planCuts(project, spans);
    let removedSec = 0;
    let cutClips = 0;
    for (const plan of plans.slice().sort((x, y) => y.outStart - x.outStart)) {
      const res = SE.autocut.cutClip(project, plan.clipId, plan.keepSegments);
      if (res && res.changed) { cutClips += 1; removedSec += num(res.removedSec, 0); }
      else if (res && !res.ok) skipped.push({ clipId: plan.clipId, reason: res.reason || 'cut-failed' });
    }
    return { ok: cutClips > 0, cutClips, removedSec: round(removedSec, 2), spans, skipped };
  }

  SE.transcript = { FILLERS, MERGE_GAP, bare, isFiller, collectWords, findFillers, removalSpans, planCuts, applyCuts };
})(window);
