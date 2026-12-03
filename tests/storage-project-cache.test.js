'use strict';

/* storage.js — '이 프로젝트 캐시 비우기 (편집본 유지)' 회귀 테스트

   확인 항목
   1) projectMediaCache — 지금 프로젝트가 참조하는 미디어만 개수·용량으로 센다
   2) clearProjectMediaCache — 그 프로젝트만 쓰는 미디어 레코드(파일 blob + 썸네일·파형 meta)를 지운다
   3) 다른 프로젝트가 함께 쓰는 mediaId 는 남긴다 (프로젝트를 오가도 원본이 사라지면 안 된다)
   4) 편집본(타임라인·자막)은 그대로 남는다 — 프로젝트 JSON 의 mediaId·클립 수가 유지된다
   5) BGM·레거시 키와 참조하지 않는(고아) 미디어는 이 기능으로 지우지 않는다
   6) 지운 개수와 바이트를 돌려준다
*/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const WEB = path.join(__dirname, '..', 'web');
const STATE_JS = fs.readFileSync(path.join(WEB, 'js', 'state.js'), 'utf8');
const STORAGE_JS = fs.readFileSync(path.join(WEB, 'js', 'storage.js'), 'utf8');

const { makeIndexedDB } = require('./fake-idb');

function makeLocalStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    clear: () => map.clear(),
  };
}

function loadStorage(db) {
  const dbRef = db || makeIndexedDB();
  const localStorage = makeLocalStorage();
  const win = { localStorage, indexedDB: dbRef, console };
  win.setTimeout = setTimeout;
  win.clearTimeout = clearTimeout;
  win.File = class File {
    constructor(parts, name, opts) {
      this.name = name;
      this.type = (opts && opts.type) || '';
      this.size = 3;
    }
  };
  const sandbox = {
    window: win, console, setTimeout, clearTimeout, Date, Math, JSON, Number, String,
    Array, Object, Set, Map, Boolean, Promise, Error, isFinite, parseFloat, parseInt,
    File: win.File, Blob: class Blob {},
  };
  vm.createContext(sandbox);
  vm.runInContext(STATE_JS, sandbox, { filename: 'state.js' });
  win.SE.ui = { toast() {} };
  vm.runInContext(STORAGE_JS, sandbox, { filename: 'storage.js' });
  return { SE: win.SE, win, db: dbRef };
}

function mediaFile(name, size) {
  return { name: name || 'clip.mp4', type: 'video/mp4', size: size || 1024 };
}

/* 클립 1개 + 자막 1개 + A2 오디오 1개를 쓰는 프로젝트 */
function makeProject(SE, ids) {
  const S = SE.state;
  const p = S.createProject();
  p.clips.push(S.createClip({
    id: 'c_' + ids[0], kind: 'video', mediaId: ids[0], name: ids[0] + '.mp4',
    sourceDuration: 5, start: 0, end: 5,
  }));
  p.subtitles.push(S.normalizeSubtitle({ id: 'sub1', text: '남아야 하는 자막', start: 0.5, end: 3 }, p));
  const a2 = S.addTrack(p, 'audio');
  a2.items.push(S.normalizeAudioItem({
    mediaId: ids[1] || ids[0], name: 'voice.m4a', start: 0, duration: 3, trimStart: 0, trimEnd: 3, trackId: a2.id,
  }, p));
  S.syncTracks(p);
  return p;
}

async function seed(SE) {
  /* 저장 레코드: 파일 blob + meta(썸네일·파형) */
  await SE.storage.saveMedia('m_a1', mediaFile('a1.mp4', 4000), {
    duration: 5, width: 1080, height: 1920, thumb: 'data:image/jpeg;base64,AAAA', peaks: new Float32Array([0.1, 0.2]),
  });
  await SE.storage.saveMedia('m_a2', mediaFile('a2.m4a', 2000), { duration: 3, peaks: new Float32Array([0.3]) });
  await SE.storage.saveMedia('m_shared', mediaFile('shared.mp4', 8000), {
    duration: 5, thumb: 'data:image/jpeg;base64,BBBB', peaks: new Float32Array([0.4]),
  });
  await SE.storage.saveMedia('m_b_only', mediaFile('b.mp4', 16000), { duration: 5 });
  await SE.storage.saveMedia('m_orphan', mediaFile('orphan.mp4', 32000), { duration: 5 });
  await SE.storage.saveMedia('bgm', mediaFile('bgm.mp3', 1000), { duration: 9 });
}

const A_IDS = ['m_a1', 'm_a2'];

test('1) projectMediaCache — 지금 프로젝트가 참조하는 미디어만 개수·용량으로 센다', async () => {
  const { SE } = loadStorage();
  await SE.storage.ready();
  await seed(SE);
  const pA = makeProject(SE, A_IDS);
  const pAShared = SE.state.fromJSON(SE.state.toJSON(pA));
  pAShared.clips.push(SE.state.createClip({ id: 'cs', kind: 'video', mediaId: 'm_shared', name: 'shared.mp4', sourceDuration: 5, start: 0, end: 5 }));
  const info = await SE.storage.projectMediaCache(pAShared);
  assert.deepEqual(Array.from(info.ids).sort(), ['m_a1', 'm_a2', 'm_shared'].sort(), '참조한 mediaId 만');
  assert.equal(info.count, 3);
  assert.equal(info.bytes, 4000 + 2000 + 8000, '저장된 크기 합');
  assert.equal(info.total, 6, '기기에 저장된 전체 미디어 수');
  assert.equal(info.missing, 0);
});

test('2·3·4·6) clearProjectMediaCache — 이 프로젝트 전용 캐시만 지우고 편집본·공유 원본은 남긴다', async () => {
  const { SE } = loadStorage();
  await SE.storage.ready();
  await seed(SE);
  const pA = makeProject(SE, A_IDS);
  const pB = makeProject(SE, ['m_shared', 'm_b_only']);
  await SE.storage.saveProjectAs('p_a', pA, { name: 'A 프로젝트' });
  await SE.storage.saveProjectAs('p_b', pB, { name: 'B 프로젝트' });
  await SE.storage.switchProject('p_a');

  const before = (await SE.storage.listMedia()).map(m => m.id).sort();
  assert.ok(before.includes('m_a1') && before.includes('m_shared'));

  const res = await SE.storage.clearProjectMediaCache(pA);
  assert.equal(res.ok, true);
  assert.deepEqual(Array.from(res.cleared).sort(), A_IDS.slice().sort(), '이 프로젝트만 쓰는 원본만 지운다');
  assert.equal(res.bytes, 4000 + 2000, '지운 용량 합');

  const after = (await SE.storage.listMedia()).map(m => m.id);
  assert.equal(after.includes('m_a1'), false, 'A 전용 파일 삭제');
  assert.equal(after.includes('m_a2'), false, 'A 전용 오디오 삭제');
  assert.equal(after.includes('m_shared'), true, 'B 가 함께 쓰는 원본은 남긴다');
  assert.equal(after.includes('m_b_only'), true, 'B 전용은 건드리지 않는다');
  assert.equal(after.includes('m_orphan'), true, '참조 없는 고아 미디어는 이 기능으로 지우지 않는다');
  assert.equal(after.includes('bgm'), true, 'BGM 레거시 키는 남긴다');

  /* 편집본은 그대로 — 클립·자막·오디오 참조가 살아 있다 */
  const loaded = await SE.storage.loadProject();
  assert.ok(loaded && loaded.project, '프로젝트가 남아 있다');
  assert.equal(loaded.project.clips.length, 1);
  assert.equal(loaded.project.clips[0].mediaId, 'm_a1', 'mediaId 참조 유지');
  assert.equal((loaded.project.subtitles || []).length, 1, '자막 유지');
  const audioTrack = SE.state.tracksOf(loaded.project, 'audio').filter(t => !t.legacy)[0];
  assert.equal(SE.state.trackItems(loaded.project, audioTrack)[0].mediaId, 'm_a2', '오디오 참조 유지');

  /* 원본이 없으므로 '다시 연결' 목록에 잡힌다 */
  const missing = SE.storage.missingMediaRefs(SE.state.toJSON(loaded.project), () => false);
  assert.ok(missing.some(r => r.id === 'm_a1'), '지운 원본은 누락 목록에 잡힌다');

  /* 두 번째 호출은 지울 것이 없다 */
  const again = await SE.storage.clearProjectMediaCache(pA);
  assert.equal(again.ok, true);
  assert.deepEqual(Array.from(again.cleared), [], '이미 비웠으면 아무것도 지우지 않는다');
});

test('5) clearProjectMediaCache — 원본이 하나도 저장되어 있지 않아도 조용히 끝난다', async () => {
  const { SE } = loadStorage();
  await SE.storage.ready();
  const p = makeProject(SE, ['m_none', 'm_none2']);
  await SE.storage.saveProjectAs('p_empty', p, { name: '빈 캐시' });
  await SE.storage.switchProject('p_empty');
  const res = await SE.storage.clearProjectMediaCache(p);
  assert.equal(res.ok, true);
  assert.deepEqual(Array.from(res.cleared), []);
  assert.equal(res.bytes, 0);
});
