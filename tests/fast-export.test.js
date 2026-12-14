'use strict';

/* v69 — WebCodecs 빠른 내보내기: 지원 판단 · 소리 원본 위치 · 오프라인 믹스 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadWeb, plain, fakeStorage } = require('./v69-helpers');

const near = (a, b, tol, m) => assert.ok(Math.abs(a - b) <= (tol || 1e-3), `${m || ''} ${a} ≈ ${b}`);
function load() { return loadWeb(['state.js', 'ducking.js', 'export-webcodecs.js'], { localStorage: fakeStorage() }); }

function project(SE) {
  const S = SE.state;
  const p = S.createProject('9:16');
  p.clips.push(S.normalizeClip({ id: 'c1', mediaId: 'm1', kind: 'video', start: 2, end: 6, sourceDuration: 10, speed: 2, tlStart: 0 }));
  p.bgm = Object.assign({}, p.bgm, { mediaId: 'b1', trackStart: 1, trimStart: 0.5, trimEnd: 2.5, loop: true, volume: 0.5 });
  return p;
}

test('support — WebCodecs 가 없는 곳(Node)에서는 무엇이 빠졌는지 알려 준다', () => {
  const F = load().fastExport;
  const s = F.support();
  assert.equal(s.ok, false);
  assert.ok(plain(s.missing).includes('VideoEncoder'));
});

test('check — 역재생·속도 곡선·음성 변조·효과음이 있으면 실시간 녹화로', () => {
  const SE = load();
  const F = SE.fastExport;
  const p = project(SE);
  assert.equal(F.check(p).ok, true);
  p.clips[0].reverse = true;
  p.clips[0].voice = 'robot';
  p.sfx = [{ id: 's', kind: 'pop', start: 1 }];
  const r = F.check(p);
  assert.equal(r.ok, false);
  assert.deepEqual(plain(r.reasons), ['역재생 클립', '음성 변조·노이즈 감소', '효과음']);
});

test('enabled — 기본은 켜짐, 끄면 기억한다', () => {
  const F = load().fastExport;
  assert.equal(F.enabled(), true);
  F.setEnabled(false);
  assert.equal(F.enabled(), false);
});

test('audioSources — 클립은 배속을 반영한 원본 시각, BGM 은 반복 구간', () => {
  const SE = load();
  const F = SE.fastExport;
  const p = project(SE);
  const src = F.audioSources(p, c => c.id);
  const clip = src.find(s => s.key === 'c1');
  assert.equal(clip.rate, 2);
  near(clip.srcAt(0.5), 3, 1e-9, '0.5초 → 원본 2+0.5×2');
  assert.equal(clip.srcAt(30), null);
  const bgm = src.find(s => s.key === 'bgm');
  assert.equal(bgm.srcAt(0.5), null, '시작 전');
  near(bgm.srcAt(1.5), 1.0, 1e-9);
  near(bgm.srcAt(3.5), 1.0, 1e-9, '2초 길이로 반복');
});

test('mixOffline — 원본을 배속·위치대로 읽고 볼륨을 곱해 섞는다', () => {
  const F = load().fastExport;
  const rate = 1000;
  /* 원본: 1kHz 샘플, 값 = 시각(초)/10 — 어디를 읽었는지 바로 알 수 있다 */
  const ch = new Float32Array(10 * rate);
  for (let i = 0; i < ch.length; i++) ch[i] = i / rate / 10;
  const buffers = new Map([['m1', { sampleRate: rate, channels: [ch] }]]);
  const sources = [{ key: 'a', group: 'clips', mediaId: 'm1', rate: 2, srcAt: t => 1 + t * 2 }];
  const gainsAt = t => ({ clips: new Map([['a', t < 1 ? 1 : 0.5]]), audios: new Map(), bgm: 0 });
  const [L, R] = F.mixOffline({ sources, buffers, gainsAt, total: 2, sampleRate: rate, block: 10 });
  assert.equal(L.length, 2000);
  near(L[500], (1 + 0.5 * 2) / 10, 2e-3, '0.5초 → 원본 2초, 볼륨 1');
  near(L[1500], ((1 + 1.5 * 2) / 10) * 0.5, 2e-3, '1.5초 → 원본 4초, 볼륨 0.5');
  near(R[500], L[500], 1e-9, '모노 원본은 양쪽에 같게');
});

test('mixOffline — 볼륨 변화는 블록 안에서 직선으로 이어진다 (계단 없음)', () => {
  const F = load().fastExport;
  const rate = 1000;
  const ch = new Float32Array(5 * rate).fill(0.5);
  const buffers = new Map([['m', { sampleRate: rate, channels: [ch, ch] }]]);
  const sources = [{ key: 'x', group: 'audios', mediaId: 'm', rate: 1, srcAt: t => t }];
  const gainsAt = t => ({ clips: new Map(), audios: new Map([['x', Math.min(1, t)]]), bgm: 0 });
  const [L] = F.mixOffline({ sources, buffers, gainsAt, total: 2, sampleRate: rate, block: 100 });
  let maxJump = 0;
  for (let i = 1; i < 1000; i++) maxJump = Math.max(maxJump, Math.abs(L[i] - L[i - 1]));
  assert.ok(maxJump < 0.001, 'max step ' + maxJump);
  near(L[500], 0.25, 2e-3);
});

test('mixOffline — 원본이 없는 미디어·범위 밖·넘침', () => {
  const F = load().fastExport;
  const rate = 100;
  const ch = new Float32Array(100).fill(0.9);
  const buffers = new Map([['m', { sampleRate: rate, channels: [ch] }]]);
  const sources = [
    { key: 'a', group: 'clips', mediaId: 'm', rate: 1, srcAt: t => t },
    { key: 'b', group: 'clips', mediaId: 'm', rate: 1, srcAt: t => t },
    { key: 'c', group: 'clips', mediaId: 'missing', rate: 1, srcAt: t => t },
    { key: 'bgm', group: 'bgm', mediaId: 'm', rate: 1, srcAt: t => (t > 1.5 ? null : t + 0.5) },
  ];
  const gainsAt = () => ({ clips: new Map([['a', 1], ['b', 1], ['c', 1]]), audios: new Map(), bgm: 1 });
  const [L] = F.mixOffline({ sources, buffers, gainsAt, total: 3, sampleRate: rate, block: 10 });
  assert.equal(L[20], 1, '0.9×3 은 1 로 막는다');
  assert.equal(L[250], 0, '원본(1초) 밖은 조용');
});
