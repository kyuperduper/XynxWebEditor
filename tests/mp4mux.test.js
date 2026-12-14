'use strict';

/* v69 — WebCodecs 내보내기용 MP4 묶개: ffmpeg 로 만든 H.264·AAC 조각을 묶고
   ffprobe·ffmpeg 로 실제로 읽히는지 확인한다. ffmpeg 가 없으면 건너뛴다. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { loadWeb, plain } = require('./v69-helpers');

const SE = loadWeb(['mp4mux.js']);
const M = SE.mp4mux;
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0;

function makeStreams(dir) {
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=30', '-t', '2',
    '-c:v', 'libx264', '-bf', '0', '-g', '15', '-pix_fmt', 'yuv420p', '-x264-params', 'aud=1', '-f', 'h264', path.join(dir, 'v.h264')]);
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-ac', '2', '-t', '2',
    '-c:a', 'aac', '-b:a', '128k', '-f', 'adts', path.join(dir, 'a.aac')]);
}

/* AUD(9) 로 접근 단위를 나눈다. SPS(7)·PPS(8) 는 avcC 로, 나머지는 샘플로 */
function h264Samples(buf) {
  const nals = M.splitAnnexB(new Uint8Array(buf));
  let sps = null; let pps = null;
  const units = [];
  let cur = null;
  for (const n of nals) {
    const type = n[0] & 0x1f;
    if (type === 9) { cur = { nals: [], key: false }; units.push(cur); continue; }
    if (type === 7) { sps = sps || n; continue; }
    if (type === 8) { pps = pps || n; continue; }
    if (!cur) { cur = { nals: [], key: false }; units.push(cur); }
    if (type === 5) cur.key = true;
    cur.nals.push(n);
  }
  return { avcC: M.avcConfig(sps, pps), units: units.filter(u => u.nals.length) };
}

function adtsFrames(buf) {
  const out = [];
  let i = 0;
  while (i + 7 <= buf.length) {
    const len = ((buf[i + 3] & 0x03) << 11) | (buf[i + 4] << 3) | (buf[i + 5] >> 5);
    const prot = buf[i + 1] & 1;
    const hdr = prot ? 7 : 9;
    out.push(new Uint8Array(buf.subarray(i + hdr, i + len)));
    i += len;
  }
  return out;
}

function probe(file) {
  return JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file]).toString());
}

test('aacConfig: 48kHz 스테레오 AAC-LC 는 0x11 0x90', () => {
  assert.deepStrictEqual(plain(Array.from(M.aacConfig(48000, 2))), [0x11, 0x90]);
  assert.deepStrictEqual(plain(Array.from(M.aacConfig(44100, 1))), [0x12, 0x08]);
});

test('splitAnnexB: 3·4바이트 시작 코드를 모두 자른다', () => {
  const b = new Uint8Array([0, 0, 0, 1, 0x67, 1, 2, 0, 0, 1, 0x68, 3, 0, 0, 1, 0x65, 9, 9]);
  const n = M.splitAnnexB(b).map(x => Array.from(x));
  assert.deepStrictEqual(plain(n), [[0x67, 1, 2], [0x68, 3], [0x65, 9, 9]]);
});

test('샘플 없이 마감하면 오류', () => {
  const mux = new M.Mp4Muxer({ video: { width: 2, height: 2 } });
  assert.throws(() => mux.finalize(), /샘플/);
});

test('영상+소리 MP4: ffprobe 가 두 스트림·길이·키프레임을 읽고 끝까지 디코딩된다', { skip: !hasFfmpeg }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mux-'));
  makeStreams(dir);
  const v = h264Samples(fs.readFileSync(path.join(dir, 'v.h264')));
  const a = adtsFrames(fs.readFileSync(path.join(dir, 'a.aac')));
  assert.strictEqual(v.units.length, 60);
  const mux = new M.Mp4Muxer({ video: { width: 320, height: 240 }, audio: { sampleRate: 48000, channels: 2, bitrate: 128000 } });
  mux.setVideoDescription(v.avcC);
  v.units.forEach((u, i) => mux.addVideoChunk(M.lengthPrefixed(u.nals), { timestamp: Math.round(i * 1e6 / 30), duration: Math.round(1e6 / 30), key: u.key }));
  a.forEach((f, i) => mux.addAudioChunk(f, { timestamp: Math.round(i * 1024 * 1e6 / 48000), duration: Math.round(1024 * 1e6 / 48000) }));
  const out = path.join(dir, 'out.mp4');
  fs.writeFileSync(out, Buffer.from(mux.finalizeBytes()));
  const info = probe(out);
  const vs = info.streams.find(s => s.codec_type === 'video');
  const as = info.streams.find(s => s.codec_type === 'audio');
  assert.ok(vs && as, '두 스트림');
  assert.strictEqual(vs.codec_name, 'h264');
  assert.strictEqual(vs.width, 320);
  assert.strictEqual(Number(vs.nb_frames), 60);
  assert.ok(Math.abs(eval(vs.r_frame_rate) - 30) < 0.01, vs.r_frame_rate);
  assert.strictEqual(as.codec_name, 'aac');
  assert.strictEqual(Number(as.sample_rate), 48000);
  assert.strictEqual(Number(as.channels), 2);
  assert.ok(Math.abs(Number(info.format.duration) - 2) < 0.1, info.format.duration);
  /* faststart: moov 가 mdat 앞 */
  const head = fs.readFileSync(out).subarray(0, 64).toString('latin1');
  assert.ok(head.indexOf('moov') > 0 && head.indexOf('moov') < 40);
  /* 끝까지 오류 없이 디코딩 */
  const dec = spawnSync('ffmpeg', ['-v', 'error', '-i', out, '-f', 'null', '-']);
  assert.strictEqual(dec.status, 0);
  assert.strictEqual(dec.stderr.toString().trim(), '');
  /* 키프레임 표: 15프레임마다 */
  const keys = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v', '-skip_frame', 'nokey', '-show_entries', 'frame=pts_time', '-of', 'csv=p=0', out]).toString().trim().split('\n');
  assert.strictEqual(keys.length, 4);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('영상만 있는 MP4 도 만든다', { skip: !hasFfmpeg }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mux-'));
  makeStreams(dir);
  const v = h264Samples(fs.readFileSync(path.join(dir, 'v.h264')));
  const mux = new M.Mp4Muxer({ video: { width: 320, height: 240 } });
  mux.setVideoDescription(v.avcC);
  v.units.forEach((u, i) => mux.addVideoChunk(M.lengthPrefixed(u.nals), { timestamp: Math.round(i * 1e6 / 30), duration: 33333, key: u.key }));
  const out = path.join(dir, 'vo.mp4');
  fs.writeFileSync(out, Buffer.from(mux.finalizeBytes()));
  const info = probe(out);
  assert.strictEqual(info.streams.length, 1);
  assert.strictEqual(spawnSync('ffmpeg', ['-v', 'error', '-i', out, '-f', 'null', '-']).status, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});
