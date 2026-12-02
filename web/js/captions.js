/* ============================================================
   captions.js — 자막 목록·교정의 순수 모델 + SRT

   프로젝트의 모든 자막(S1 + S2·S3…)을 타임라인 순서로 모아
   목록 패널과 SRT 내보내기가 같은 규칙을 쓰게 한다. DOM 을 건드리지 않는다.
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});

  function num(v, d) {
    const n = Number(v);
    return Number.isFinite(n) ? n : (d === undefined ? 0 : d);
  }

  /* 프로젝트의 자막 전체 — 시작 시각 → 트랙 순서 → 원래 순서로 정렬.
     항목의 sub 는 프로젝트 안의 실제 객체라 여기서 고치면 타임라인에도 반영된다. */
  function collect(project) {
    if (!project) return [];
    const S = SE.state;
    const out = [];
    const push = (sub, trackId, trackName, order) => {
      if (!sub || !String(sub.text || '').trim()) return;
      out.push({
        id: sub.id,
        sub,
        start: num(sub.start, 0),
        end: Math.max(num(sub.start, 0) + 0.1, num(sub.end, num(sub.start, 0))),
        text: String(sub.text || ''),
        trackId: trackId || '',
        trackName: trackName || 'S1',
        order: order || 0,
      });
    };
    (project.subtitles || []).forEach((s, i) => push(s, 's1', 'S1', i));
    if (S && S.tracksOf) {
      for (const track of S.tracksOf(project, 'subtitle')) {
        if (track.legacy === 'subtitles') continue;
        const items = S.trackItems(project, track);
        items.forEach((s, i) => push(s, track.id, track.name || 'S', i));
      }
    }
    out.sort((a, b) => (a.start - b.start) || (a.order - b.order) || String(a.id).localeCompare(String(b.id)));
    return out;
  }

  function srtStamp(sec) {
    const t = Math.max(0, num(sec, 0));
    const ms = Math.round(t * 1000);
    const h = Math.floor(ms / 3600000);
    const m = Math.floor((ms % 3600000) / 60000);
    const s = Math.floor((ms % 60000) / 1000);
    const f = ms % 1000;
    const pad = (n, w) => String(n).padStart(w || 2, '0');
    return pad(h) + ':' + pad(m) + ':' + pad(s) + ',' + pad(f, 3);
  }

  /* SRT — 자막이 하나도 없으면 '' */
  function toSRT(list) {
    const rows = (list || []).filter(s => String(s && s.text || '').trim());
    if (!rows.length) return '';
    return rows.map((s, i) => {
      const text = String(s.text || '').replace(/\r\n?/g, '\n').trim();
      return (i + 1) + '\n'
        + srtStamp(s.start) + ' --> ' + srtStamp(Math.max(s.start + 0.1, s.end)) + '\n'
        + text + '\n';
    }).join('\n');
  }

  /* 자막 한 줄의 글만 바꾼다 (시간·위치는 그대로) */
  function setText(sub, text) {
    if (!sub) return false;
    const next = String(text == null ? '' : text).replace(/\r\n?/g, '\n').slice(0, 240);
    if (sub.text === next) return false;
    sub.text = next;
    return true;
  }

  /* 자막의 트랙 이름 — 목록에서 'S1 · 00:01.2' 처럼 쓴다 */
  function label(entry) {
    return (entry.trackName || 'S') + ' · ' + fmtClock(entry.start);
  }

  function fmtClock(sec) {
    const t = Math.max(0, num(sec, 0));
    const m = Math.floor(t / 60);
    const s = t - m * 60;
    return m + ':' + (s < 10 ? '0' : '') + s.toFixed(1);
  }

  /* 목록에서 이전/다음 자막 위치 — index 가 범위를 벗어나면 -1 */
  function step(list, index, dir) {
    const n = (list || []).length;
    if (!n) return -1;
    const cur = num(index, -1);
    if (cur < 0) return dir < 0 ? n - 1 : 0;
    const next = cur + (dir < 0 ? -1 : 1);
    return next >= 0 && next < n ? next : -1;
  }

  SE.captions = { collect, toSRT, srtStamp, setText, label, fmtClock, step };
})(typeof window !== 'undefined' ? window : globalThis);
