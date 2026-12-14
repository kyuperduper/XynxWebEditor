'use strict';

/* v69 — 내레이션 녹음: 트랙 고르기 · 블록 만들기 · 배경음 자동 줄이기 연동 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadWeb, plain, fakeStorage } = require('./v69-helpers');

const near = (a, b, tol, m) => assert.ok(Math.abs(a - b) <= (tol || 1e-3), `${m || ''} ${a} ≈ ${b}`);
function load(lib) {
  return loadWeb(['state.js', 'ducking.js', 'voiceover.js'], {
    localStorage: fakeStorage(),
    window: { SE: { library: lib || { get: () => null } } },
  });
}

test('buildItem — 지연만큼 앞을 잘라 말과 화면을 맞추고 말소리로 표시한다', () => {
  const SE = load();
  const it = SE.voiceover.buildItem({ mediaId: 'm', start: 3, duration: 5, latency: 0.12, trackId: 't' });
  near(it.start, 3); near(it.trimStart, 0.12); near(it.trimEnd, 5); near(it.duration, 4.88);
  assert.equal(it.speech, true);
  assert.equal(it.volume, 1);
  const json = plain(SE.state.toJSON ? SE.state.toJSON((() => { const p = SE.state.createProject('9:16'); SE.state.syncTracks(p); const tr = SE.state.addTrack(p, 'audio'); it.trackId = tr.id; tr.items.push(it); return p; })()) : {});
  const saved = (json.tracks || []).flatMap(t => t.items || []).find(x => x.mediaId === 'm');
  assert.ok(saved && saved.speech === true, '저장해도 말소리 표시가 남는다');
});

test('pickTrack — 내레이션 트랙의 빈 자리 → 다른 트랙 → 새 트랙', () => {
  const SE = load();
  const S = SE.state;
  const p = S.createProject('9:16');
  S.syncTracks(p);
  assert.equal(SE.voiceover.pickTrack(p, 0, 5).create, true, '오디오 트랙이 없으면 새로');
  const a2 = S.addTrack(p, 'audio');
  a2.items.push(S.normalizeAudioItem({ mediaId: 'x', start: 0, duration: 4, trimStart: 0, trimEnd: 4, sourceDuration: 4, trackId: a2.id }));
  assert.equal(SE.voiceover.pickTrack(p, 2, 3).create, true, '겹치면 새 트랙');
  assert.equal(SE.voiceover.pickTrack(p, 4, 3).track.id, a2.id, '끝난 뒤는 같은 트랙');
  const nar = S.addTrack(p, 'audio');
  nar.name = '내레이션';
  assert.equal(SE.voiceover.pickTrack(p, 4, 3).track.id, nar.id, '내레이션 트랙이 먼저');
});

test('place — 보관함에 넣고 트랙에 놓는다 (트랙이 없으면 내레이션 트랙을 만든다)', async () => {
  const SE = load();
  const S = SE.state;
  const p = S.createProject('9:16');
  S.syncTracks(p);
  const res = await SE.voiceover.place(p, { file: { name: 'n.webm' }, duration: 6.2, startAt: 1.5, latency: 0.1 },
    async () => ({ id: 'rec1', name: 'n.webm', duration: 6 }));
  assert.equal(res.track.name, '내레이션');
  near(res.audio.start, 1.5); near(res.audio.duration, 5.9);
  assert.equal(S.trackItems(p, res.track)[0].mediaId, 'rec1');
  await assert.rejects(SE.voiceover.place(p, { file: {}, duration: 1, startAt: 0 }, async () => ({ error: '용량 부족' })), /용량 부족/);
});

test('fileName · prefs', () => {
  const SE = load();
  assert.equal(SE.voiceover.fileName(new Date(2026, 11, 14, 9, 5, 7), 'audio/webm;codecs=opus'), 'narration-20261214-090507.webm');
  assert.equal(SE.voiceover.fileName(new Date(2026, 0, 1, 0, 0, 0), 'audio/mp4'), 'narration-20260101-000000.m4a');
  assert.deepEqual(plain(SE.voiceover.prefs()), { countIn: true, mutePreview: false, latencyMs: 0 });
  assert.equal(SE.voiceover.setPrefs({ latencyMs: 9999 }).latencyMs, 500);
});

test('배경음 자동 줄이기 — 말소리로 표시한 내레이션 구간도 줄인다', () => {
  const peaks = new Float32Array(100);
  for (let i = 10; i < 30; i++) peaks[i] = 0.7;      /* 10초 원본의 1~3초에 말 */
  const SE = load({ get: (id) => (id === 'rec' ? { peaks, duration: 10 } : null) });
  const S = SE.state;
  const p = S.createProject('9:16');
  S.syncTracks(p);
  const tr = S.addTrack(p, 'audio');
  tr.items.push(SE.voiceover.buildItem({ mediaId: 'rec', start: 5, duration: 10, latency: 0.5, trackId: tr.id }));
  p.ducking = SE.ducking.normalize({ enabled: true });
  SE.ducking.ensure(p);
  const iv = plain(p.ducking.intervals);
  assert.equal(iv.length, 1);
  near(iv[0].start, 5.5, 0.12, '타임라인 5초 + (1 - 0.5)');
  near(iv[0].end, 7.5, 0.12);
  assert.ok(SE.ducking.gainAt(p.ducking, 6.5) < 0.5);
  tr.items[0].muted = true;
  SE.ducking.ensure(p);
  assert.equal(p.ducking.intervals.length, 0, '음소거한 내레이션은 뺀다');
});
