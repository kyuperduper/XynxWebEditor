/* XynxWebEditor — v69 자막 스타일 프리셋 (기본 프리셋 + 내가 저장한 프리셋)
   기본 프리셋은 state.SUB_PRESETS, 내 프리셋은 이 기기의 localStorage 에 둔다.
   프리셋은 모양(글꼴·크기·색·배경·애니메이션·단어 강조)만 담고 글·시간·위치는 건드리지 않는다. */
(function (global) {
  'use strict';
  const SE = global.SE = global.SE || {};
  const KEY = 'xynx.subPresets.v1';
  const MAX_USER = 12;

  function storage() {
    try { return global.localStorage || null; } catch (e) { return null; }
  }

  function userPresets() {
    const ls = storage();
    if (!ls) return [];
    try {
      const list = JSON.parse(ls.getItem(KEY) || '[]');
      return Array.isArray(list) ? list.filter(p => p && p.id && p.style).slice(0, MAX_USER) : [];
    } catch (e) { return []; }
  }

  function writeUser(list) {
    const ls = storage();
    if (!ls) return false;
    try { ls.setItem(KEY, JSON.stringify(list.slice(0, MAX_USER))); return true; } catch (e) { return false; }
  }

  /* 지금 자막 모양을 이름 붙여 저장한다. 같은 이름이면 덮어쓴다. */
  function saveUserPreset(name, sub) {
    const S = SE.state;
    const label = String(name || '').trim().slice(0, 24) || '내 스타일';
    const style = S.subStyleOf(S.normalizeSubtitle(Object.assign({ text: 'x' }, sub), null, { clampTo: false }));
    const list = userPresets().filter(p => p.label !== label);
    const id = 'user-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    list.unshift({ id, label, style, user: true });
    return writeUser(list) ? list[0] : null;
  }

  function removeUserPreset(id) {
    return writeUser(userPresets().filter(p => p.id !== id));
  }

  function allPresets() {
    const S = SE.state;
    return S.SUB_PRESETS.map(p => Object.assign({ user: false }, p)).concat(userPresets());
  }

  function findPreset(id) {
    return allPresets().find(p => p.id === id) || null;
  }

  /* 자막 하나에 프리셋 모양을 입힌다 (user 프리셋도 받는다) */
  function applyPreset(sub, id) {
    const preset = findPreset(id);
    if (!sub || !preset) return false;
    for (const k of SE.state.SUB_STYLE_KEYS) {
      if (preset.style[k] !== undefined) sub[k] = preset.style[k];
    }
    return true;
  }

  /* 프로젝트의 모든 자막(S1 + S2…)에 프리셋을 입힌다. 바꾼 개수를 준다. */
  function applyPresetAll(project, id) {
    const S = SE.state;
    let n = 0;
    const lists = [project.subtitles || []];
    for (const track of (S.tracksOf ? S.tracksOf(project, 'subtitle') : [])) {
      if (track.legacy === 'subtitles') continue;
      lists.push(S.trackItems(project, track));
    }
    for (const list of lists) for (const sub of list) if (applyPreset(sub, id)) n += 1;
    return n;
  }

  SE.subStyle = { KEY, userPresets, saveUserPreset, removeUserPreset, allPresets, findPreset, applyPreset, applyPresetAll };
})(window);
