'use strict';

/* 무음 구간 자동 컷 회귀 테스트
   A. 타임라인 계산 (web/js/autocut.js — 순수 함수)
      · keepSegments ∩ 클립 구간 → 남길 조각 (좁은 틈은 붙여 1~2프레임 조각 양산 금지)
      · 남길 조각 → 출력 시간 기준 잘라낼 구간 · ripple 당김 (자막·PIP·효과음·레이어·오디오·BGM)
      · 속도(2×) 클립의 원본↔출력 시간 환산
      · 전부 무음/무음 없음/사진 클립은 안전하게 거부
   B. 엔진 POST /auto-cut (local/server.py · render.py — 실제 ffmpeg silencedetect)
      · 테스트 영상(소리 1.5s · 무음 1.5s · 소리 1.5s · 무음 1.5s)을 올려 무음/남길 구간 검증
      · /detect-silence 별칭 · /health features.autoCut · mediaId 검증 · 경로 제한
*/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { spawn, spawnSync } = require('child_process');
const { resolvePython } = require('../python-cmd');

const WEB = path.join(__dirname, '..', 'web');
const STATE_JS = fs.readFileSync(path.join(WEB, 'js', 'state.js'), 'utf8');
const AUTOCUT_JS = fs.readFileSync(path.join(WEB, 'js', 'autocut.js'), 'utf8');

function loadAutoCut() {
  const win = {};
  const sandbox = {
    window: win, console, setTimeout, clearTimeout, Date, Math, JSON, Number, String,
    Array, Object, Set, Map, Boolean, Promise, Error, isFinite, parseFloat, parseInt,
  };
  vm.createContext(sandbox);
  vm.runInContext(STATE_JS, sandbox, { filename: 'state.js' });
  vm.runInContext(AUTOCUT_JS, sandbox, { filename: 'autocut.js' });
  return { SE: win.SE, S: win.SE.state, AC: win.SE.autocut };
}

const { SE, S, AC } = loadAutoCut();

function videoProject(opts) {
  opts = opts || {};
  const p = S.createProject();
  p.clips.push(S.createClip({
    kind: 'video', mediaId: 'm1', name: 'talk.mp4', width: 1080, height: 1920,
    sourceDuration: opts.sourceDuration || 6, start: 0, end: opts.sourceDuration || 6,
    speed: opts.speed || 1,
  }));
  return p;
}

test('자동 컷은 V1 조각을 이어 붙이고 뒤 클립과 기존 갭을 함께 이동한다', () => {
  const p = videoProject();
  p.clips[0].tlStart = 1;
  const next = videoProject().clips[0];
  next.tlStart = 9;
  p.clips.push(next);
  AC.cutClip(p, p.clips[0].id, [{ start: 0, end: 2 }, { start: 3, end: 6 }]);
  assert.deepEqual(Array.from(p.clips, c => c.tlStart), [1, 3, 8]);
  assert.equal(S.timeline(p).items[2].gapBefore, 2);
});

/* ---------------------------------------------------------------- A. 타임라인 */
test('planPieces — 클립 구간으로 자르고 좁은 틈은 붙여 둔다', () => {
  const clip = { start: 1, end: 5, speed: 1 };
  const pieces = AC.planPieces(clip, [
    { start: 0, end: 2 },        /* 클립 앞부분은 잘라 1~2 */
    { start: 3, end: 4 },
    { start: 4.1, end: 4.9 },    /* 0.1초 틈 — 붙여 3~4.9 */
  ]);
  assert.equal(pieces.length, 2, JSON.stringify(pieces));
  assert.equal(pieces[0].s, 1);
  assert.equal(pieces[0].e, 2);
  assert.ok(Math.abs(pieces[1].s - 3) < 1e-9);
  assert.ok(Math.abs(pieces[1].e - 4.9) < 1e-9);

  /* 0.12초보다 짧은 조각은 버린다 */
  const tiny = AC.planPieces(clip, [{ start: 0, end: 1.05 }, { start: 2, end: 3 }]);
  assert.equal(tiny.length, 1, JSON.stringify(tiny));
});

test('planRemovals · shiftTime — 잘라낼 구간과 당긴 시각', () => {
  const clip = { start: 0, end: 6, speed: 1 };
  const pieces = AC.planPieces(clip, [{ start: 0, end: 1.58 }, { start: 2.92, end: 4.58 }]);
  const removals = AC.planRemovals(clip, pieces, 10);
  assert.equal(removals.length, 2, JSON.stringify(removals));
  assert.ok(Math.abs(removals[0].start - 11.58) < 1e-6, JSON.stringify(removals[0]));
  assert.ok(Math.abs(removals[0].end - 12.92) < 1e-6);
  assert.ok(Math.abs(removals[1].start - 14.58) < 1e-6);
  assert.ok(Math.abs(removals[1].end - 16) < 1e-6);

  assert.ok(Math.abs(AC.shiftTime(9, removals) - 9) < 1e-6, '컷 이전은 그대로');
  assert.ok(Math.abs(AC.shiftTime(11, removals) - 11) < 1e-6, '첫 컷 전은 그대로');
  assert.ok(Math.abs(AC.shiftTime(13, removals) - 11.66) < 1e-6, '첫 구간을 지나면 1.34초 당김');
  assert.ok(Math.abs(AC.shiftTime(15, removals) - 13.24) < 1e-6, '둘째 구간 안이면 그만큼 더 당김');
  assert.ok(Math.abs(AC.totalRemoved(removals) - 2.76) < 1e-6);
});

test('cutClip — 남길 구간대로 분할 · 무음 삭제 · 자막 ripple', () => {
  const p = videoProject();
  p.subtitles.push(S.normalizeSubtitle({ text: '세 번째 대사', start: 3.4, end: 4.2 }, p));
  const out = AC.cutClip(p, p.clips[0].id, [{ start: 0, end: 1.58 }, { start: 2.92, end: 4.58 }]);
  assert.equal(out.ok, true);
  assert.equal(out.changed, true);
  assert.equal(out.count, 2);
  assert.ok(Math.abs(out.removedSec - 2.76) < 1e-6, String(out.removedSec));
  assert.equal(p.clips.length, 2);
  assert.ok(Math.abs(p.clips[0].start - 0) < 1e-6 && Math.abs(p.clips[0].end - 1.58) < 1e-6);
  assert.ok(Math.abs(p.clips[1].start - 2.92) < 1e-6 && Math.abs(p.clips[1].end - 4.58) < 1e-6);
  assert.ok(Math.abs(S.duration(p) - 3.24) < 1e-6, '총 길이 ' + S.duration(p));
  assert.ok(Math.abs(p.subtitles[0].start - 2.06) < 0.02, '자막 시작 ' + p.subtitles[0].start);
  assert.ok(Math.abs(p.subtitles[0].end - 2.86) < 0.03, '자막 끝 ' + p.subtitles[0].end);
  assert.equal(out.firstId, p.clips[0].id, '첫 조각 id 를 알려 준다');
});

test('cutClip — PIP · 효과음 · V2 레이어 · 오디오 트랙 · BGM 도 같이 당겨진다', () => {
  const p = videoProject();
  p.subtitles.push(S.normalizeSubtitle({ text: '대사', start: 3.0, end: 3.6 }, p));
  p.pips.push(S.normalizePip({ mediaId: 'm2', kind: 'image', start: 3.0, duration: 0.5 }, p));
  p.sfx.push(S.normalizeSfx({ kind: 'pop', start: 3.2 }, p));
  const bgm = p.bgm;
  bgm.mediaId = 'm_bgm';
  bgm.name = 'bgm.mp3';
  bgm.duration = 5;
  bgm.trimStart = 0;
  bgm.trimEnd = 5;
  bgm.trackStart = 3.0;
  const v2 = S.addTrack(p, 'video');
  const layer = S.normalizeLayerItem({
    kind: 'video', mediaId: 'm3', name: 'layer.mp4', start: 0, end: 2,
    tlStart: 3.0, x: 0.3, y: 0.3, scale: 0.4,
  });
  v2.items.push(layer);
  const a2 = S.addTrack(p, 'audio');
  const audio = S.normalizeAudioItem({
    mediaId: 'm4', name: 'voice.m4a', start: 3.1, duration: 0.3,
    trimStart: 0, trimEnd: 0.3, sourceDuration: 0.3,
  });
  a2.items.push(audio);

  const out = AC.cutClip(p, p.clips[0].id, [{ start: 0, end: 1.58 }, { start: 2.92, end: 4.58 }]);
  assert.equal(out.ok, true);
  const shift = 1.34;
  assert.ok(Math.abs(p.subtitles[0].start - (3.0 - shift)) < 0.02, '자막 ' + p.subtitles[0].start);
  assert.ok(Math.abs(p.pips[0].start - (3.0 - shift)) < 0.02, 'PIP ' + p.pips[0].start);
  assert.ok(Math.abs(p.sfx[0].start - (3.2 - shift)) < 0.02, '효과음 ' + p.sfx[0].start);
  assert.ok(Math.abs(layer.tlStart - (3.0 - shift)) < 0.02, 'V2 레이어 ' + layer.tlStart);
  assert.ok(Math.abs(audio.start - (3.1 - shift)) < 0.02, '오디오 ' + audio.start);
  assert.ok(Math.abs(p.bgm.trackStart - (3.0 - shift)) < 0.02, 'BGM ' + p.bgm.trackStart);
});

test('cutClip — 속도 2× 클립은 출력 시간으로 환산해 당긴다', () => {
  const p = videoProject({ speed: 2 });
  assert.ok(Math.abs(S.duration(p) - 3) < 1e-6);
  p.subtitles.push(S.normalizeSubtitle({ text: '빠른 대사', start: 1.2, end: 1.4 }, p));
  const out = AC.cutClip(p, p.clips[0].id, [{ start: 0, end: 1 }, { start: 2, end: 3 }]);
  assert.equal(out.ok, true);
  /* 원본 1~2 · 3~6 이 무음 → 출력으로는 0.5~1 · 1.5~3 (2초 제거) */
  assert.ok(Math.abs(out.removedSec - 2) < 1e-6, String(out.removedSec));
  assert.equal(p.clips.length, 2);
  assert.ok(Math.abs(S.duration(p) - 1) < 1e-6, '남는 길이 ' + S.duration(p));
  assert.ok(Math.abs(p.subtitles[0].start - 0.7) < 0.02, '자막 ' + p.subtitles[0].start);
});

test('cutClip — 무음 없음 · 전부 무음 · 사진 클립은 안전하게 거부한다', () => {
  const none = videoProject();
  const noSilence = AC.cutClip(none, none.clips[0].id, [{ start: 0, end: 6 }]);
  assert.equal(noSilence.ok, true);
  assert.equal(noSilence.changed, false);
  assert.equal(none.clips.length, 1);

  const all = videoProject();
  const allSilence = AC.cutClip(all, all.clips[0].id, []);
  assert.equal(allSilence.ok, false);
  assert.equal(allSilence.reason, 'all-silence');
  assert.equal(all.clips.length, 1, '아무것도 지우지 않는다');
  assert.ok(Math.abs(S.duration(all) - 6) < 1e-6);

  const still = S.createProject();
  still.clips.push(S.createClip({ kind: 'image', mediaId: 'img', name: 'photo.png' }));
  const stillOut = AC.cutClip(still, still.clips[0].id, [{ start: 0, end: 1 }]);
  assert.equal(stillOut.ok, false);
  assert.equal(stillOut.reason, 'static');

  const missing = AC.cutClip(all, 'nope', [{ start: 0, end: 6 }]);
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, 'clip-not-found');
});

test('cutClip — 원래 전환은 마지막 조각이 이어받는다', () => {
  const p = videoProject();
  p.clips[0].transition = { type: 'fade', duration: 0.5 };
  const out = AC.cutClip(p, p.clips[0].id, [{ start: 0, end: 1.5 }, { start: 3, end: 4.5 }]);
  assert.equal(out.ok, true);
  assert.equal(p.clips[0].transition.type, 'none');
  assert.equal(p.clips[p.clips.length - 1].transition.type, 'fade');
});

/* ---------------------------------------------------------------- B. 엔진 */
function ffmpegBin(python) {
  const cand = process.env.FFMPEG_BIN || '/workspace/.tools/ffmpeg/ffmpeg';
  if (fs.existsSync(cand)) return cand;
  const probe = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' });
  if (probe.status === 0) return 'ffmpeg';
  /* PATH 에 없으면 파이썬 imageio-ffmpeg 의 정적 바이너리를 쓴다
     (e2e_web.py · render_check.py 와 같은 폴백 — 엔진도 이 바이너리를 찾는다) */
  const viaPy = spawnSync(python.command, [...python.args, '-c', 'import imageio_ffmpeg;print(imageio_ffmpeg.get_ffmpeg_exe())'],
    { encoding: 'utf8' });
  const bin = String(viaPy.stdout || '').trim();
  return viaPy.status === 0 && bin && fs.existsSync(bin) ? bin : '';
}

function makeGapVideo(ffmpeg, outPath) {
  const expr = '0.6*sin(2*PI*440*t)*(between(t\\,0\\,1.5)+between(t\\,3.0\\,4.5))';
  const res = spawnSync(ffmpeg, [
    '-hide_banner', '-y',
    '-f', 'lavfi', '-i', `aevalsrc=${expr}:s=44100:d=6`,
    '-f', 'lavfi', '-i', 'color=c=0x1a3a6a:s=320x240:r=30:duration=6',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', outPath,
  ], { encoding: 'utf8' });
  if (res.status !== 0) throw new Error('테스트 영상 생성 실패: ' + (res.stderr || '').slice(-300));
}

function startEngine(python, ffmpeg, cacheDir) {
  return new Promise((resolve, reject) => {
    const child = spawn(python.command, [...python.args, '-u',
      path.join(__dirname, '..', 'local', 'server.py'),
      '--port', '0', '--ffmpeg', ffmpeg, '--cache-dir', cacheDir,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('엔진 시작 시간 초과: ' + err.slice(-300))); }, 30000);
    child.stdout.on('data', (buf) => {
      out += buf.toString();
      const m = /http:\/\/127\.0\.0\.1:(\d+)\//.exec(out);
      if (m) { clearTimeout(timer); resolve({ child, base: `http://127.0.0.1:${m[1]}` }); }
    });
    child.stderr.on('data', (buf) => { err += buf.toString(); });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error('엔진 종료 ' + code + ': ' + err.slice(-300))); });
  });
}

async function uploadFile(base, filePath, key) {
  const data = fs.readFileSync(filePath);
  const res = await fetch(base + '/upload/chunk', {
    method: 'POST',
    headers: {
      'X-Upload-Key': key,
      'X-Upload-Name': path.basename(filePath),
      'X-Upload-Index': '0',
      'X-Upload-Total': '1',
      'X-Upload-Size': String(data.length),
      'Content-Type': 'application/octet-stream',
    },
    body: data,
  });
  const info = await res.json();
  if (!info.mediaId) throw new Error('mediaId 발급 실패: ' + JSON.stringify(info));
  return info.mediaId;
}

test('엔진 — POST /auto-cut 이 실제 무음을 찾고 keepSegments 를 돌려준다', async (t) => {
  const python = await resolvePython();
  assert.ok(python, '자동 컷 엔진 검사에 사용할 Python을 찾지 못했습니다.');
  const ffmpeg = ffmpegBin(python);
  if (!ffmpeg) { t.skip('ffmpeg 가 없습니다'); return; }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xynx-autocut-'));
  const video = path.join(tmp, 'gaps.mp4');
  makeGapVideo(ffmpeg, video);
  let engine = null;
  try {
    engine = await startEngine(python, ffmpeg, path.join(tmp, 'cache'));

    const health = await (await fetch(engine.base + '/health')).json();
    assert.equal(health.ok, true);
    assert.equal(health.features.autoCut.installed, true, JSON.stringify(health.features.autoCut));
    assert.equal(health.features.autoCut.engine, 'ffmpeg-silencedetect');
    assert.equal(health.features.autoCut.endpoint, '/auto-cut');
    assert.ok(health.features.autoCut.defaults.minSilenceSec > 0);

    const mediaId = await uploadFile(engine.base, video, 't:autocut');
    const res = await fetch(engine.base + '/auto-cut', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mediaId, noiseDb: -35, minSilenceSec: 0.45, padSec: 0.08 }),
    });
    assert.equal(res.status, 200);
    const info = await res.json();
    assert.equal(info.ok, true, JSON.stringify(info));
    assert.equal(info.engine, 'ffmpeg-silencedetect');
    assert.equal(info.hasAudio, true);
    assert.ok(Math.abs(info.durationSec - 6) < 0.3, 'duration ' + info.durationSec);
    assert.equal(info.silences.length, 2, JSON.stringify(info.silences));
    assert.ok(Math.abs(info.silences[0].start - 1.5) < 0.2, '첫 무음 시작 ' + info.silences[0].start);
    assert.ok(Math.abs(info.silences[0].end - 3.0) < 0.2, '첫 무음 끝 ' + info.silences[0].end);
    assert.ok(Math.abs(info.silences[1].start - 4.5) < 0.2, '둘째 무음 시작 ' + info.silences[1].start);
    assert.equal(info.keepSegments.length, 2, JSON.stringify(info.keepSegments));
    assert.ok(Math.abs(info.keepSegments[0].start - 0) < 1e-6);
    assert.ok(Math.abs(info.keepSegments[0].end - 1.58) < 0.2, 'pad 만큼 남긴다: ' + info.keepSegments[0].end);
    assert.ok(info.keepSegments[1].start >= 2.75 && info.keepSegments[1].start <= 3.0);
    assert.ok(info.removedSec > 2.4 && info.removedSec < 3.1, 'removed ' + info.removedSec);

    /* keepSegments 를 그대로 타임라인에 적용하면 3.2초 남는다 */
    const p = videoProject();
    const out = AC.cutClip(p, p.clips[0].id, info.keepSegments);
    assert.equal(out.changed, true);
    assert.ok(S.duration(p) > 2.9 && S.duration(p) < 3.6, '결과 길이 ' + S.duration(p));

    /* 감도를 낮추면(더 조용한 것만 무음) 구간이 줄어든다 */
    const strict = await (await fetch(engine.base + '/auto-cut', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mediaId, noiseDb: -60, minSilenceSec: 0.45, padSec: 0.08 }),
    })).json();
    assert.equal(strict.ok, true);
    assert.ok(strict.silences.length <= info.silences.length, '감도에 따라 달라진다');

    /* /detect-silence 별칭도 같은 결과 */
    const alias = await (await fetch(engine.base + '/detect-silence', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mediaId }),
    })).json();
    assert.equal(alias.ok, true);
    assert.equal(alias.silences.length, info.silences.length);
  } finally {
    if (engine) engine.child.kill();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('엔진 — /auto-cut 검증 (mediaId 없음 · 허용 밖 경로 · 잘못된 JSON)', async (t) => {
  const python = await resolvePython();
  assert.ok(python, '자동 컷 엔진 검사에 사용할 Python을 찾지 못했습니다.');
  const ffmpeg = ffmpegBin(python);
  if (!ffmpeg) { t.skip('ffmpeg 가 없습니다'); return; }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xynx-autocut-sec-'));
  let engine = null;
  try {
    engine = await startEngine(python, ffmpeg, path.join(tmp, 'cache'));
    const bad = await fetch(engine.base + '/auto-cut', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mediaId: 'nope' }),
    });
    assert.equal(bad.status, 400);
    const badInfo = await bad.json();
    assert.equal(badInfo.ok, false);
    assert.match(badInfo.error, /mediaId/);

    const outside = await fetch(engine.base + '/auto-cut', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: '/etc/passwd' }),
    });
    assert.equal(outside.status, 400, '허용 밖 경로는 거부');

    const empty = await fetch(engine.base + '/auto-cut', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '',
    });
    assert.equal(empty.status, 400, '빈 본문은 거부');
  } finally {
    if (engine) engine.child.kill();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
