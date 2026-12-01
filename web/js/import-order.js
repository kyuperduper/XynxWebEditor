/* ============================================================
   import-order.js — 캡컷식 '순서 지정' 불러오기 대기열의 순서 규칙
   파일을 고르면 바로 타임라인에 넣지 않고 대기열에 쌓아 두고,
   썸네일을 톡톡 탭한 순서대로 1 → 2 → 3 번호를 매긴 뒤 그 순서대로 넣는다.

   여기에는 화면(DOM)이 없는 순수 함수만 둔다 — ui.js 가 그리기를 맡고,
   이 파일은 "순서"만 계산하므로 단위 테스트(tests/staging-order.test.js)로 검증한다.

   · toggle(order, key)      탭: 선택되어 있으면 빼고(뒤 번호가 앞으로 당겨짐), 아니면 맨 뒤에 붙인다
   · move(order, key, ±1)    ◀/▶: 선택 순서 안에서 한 칸 앞/뒤로 옮긴다
   · selectAll(order, keys)  전체 선택: 아직 빠진 것만 파일을 고른 순서대로 뒤에 붙인다
   · reset(keys)             순서 초기화: 파일을 고른 순서 그대로 되돌린다
   · numbers(order)          key → 표시 번호(1부터) 맵
   · orderedKeys(order, keys) 실제로 존재하는 key 만 선택 순서대로
   · insertLabel(n)          하단 버튼 문구 "N개 순서대로 넣기"
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});

  /* 중복·빈 값을 걷어낸 key 배열 */
  function normalize(keys) {
    const out = [];
    const seen = new Set();
    for (const raw of Array.from(keys || [])) {
      const key = raw == null ? '' : String(raw);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(key);
    }
    return out;
  }

  function toggle(order, key) {
    const cur = normalize(order);
    const k = key == null ? '' : String(key);
    if (!k) return cur;
    const at = cur.indexOf(k);
    if (at >= 0) {
      cur.splice(at, 1);   /* 빠진 자리 뒤의 번호가 하나씩 당겨진다 */
      return cur;
    }
    cur.push(k);           /* 새로 탭한 카드는 맨 뒤 번호를 받는다 */
    return cur;
  }

  function move(order, key, delta) {
    const cur = normalize(order);
    const k = key == null ? '' : String(key);
    const at = cur.indexOf(k);
    if (at < 0) return cur;
    const step = Number(delta) < 0 ? -1 : 1;
    const to = Math.max(0, Math.min(cur.length - 1, at + step));
    if (to === at) return cur;
    cur.splice(at, 1);
    cur.splice(to, 0, k);
    return cur;
  }

  function selectAll(order, keys) {
    const cur = normalize(order);
    const seen = new Set(cur);
    for (const k of normalize(keys)) {
      if (seen.has(k)) continue;
      seen.add(k);
      cur.push(k);
    }
    return cur;
  }

  function deselectAll() { return []; }

  /* 파일을 고른(불러온) 순서 그대로 — 실수로 순서를 흐트렀을 때 되돌린다 */
  function reset(keys) { return normalize(keys); }

  function numbers(order) {
    const map = new Map();
    normalize(order).forEach((k, i) => map.set(k, i + 1));
    return map;
  }

  /* 대기열에 실제로 있는 key 만, 선택한 순서대로 */
  function orderedKeys(order, keys) {
    const live = new Set(normalize(keys));
    return normalize(order).filter(k => live.has(k));
  }

  function insertLabel(n) {
    const count = Math.max(0, Math.floor(Number(n) || 0));
    if (!count) return '넣을 미디어를 탭하세요';
    return count + '개 순서대로 넣기';
  }

  SE.importOrder = { toggle, move, selectAll, deselectAll, reset, numbers, orderedKeys, insertLabel, normalize };
})(typeof window !== 'undefined' ? window : globalThis);
