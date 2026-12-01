'use strict';

/* 캡컷식 '순서 지정' 대기열의 순서 규칙 회귀 테스트 (web/js/import-order.js)
   · 처음 고른 파일은 고른 순으로 1, 2, 3 번호를 받는다
   · 다시 탭하면 빠지고, 뒤 번호가 하나씩 당겨진다 (1,2,3 → 2 빼면 3이 2번)
   · 뺐다가 다시 탭하면 맨 뒤 번호를 받는다
   · 3 → 1 → 2 처럼 파일 순서와 다른 순서로 넣을 수 있다 (전체 해제 후 다시 탭)
   · ◀/▶ 는 선택 순서 안에서 한 칸씩 옮기고 양 끝에서는 그대로
   · 전체 선택은 아직 빠진 것만 파일 순서대로 뒤에 붙인다 (이미 정한 순서는 그대로)
   · 순서 초기화는 파일을 고른 순서로 되돌린다
*/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function loadOrder() {
  const code = fs.readFileSync(path.join(__dirname, '..', 'web', 'js', 'import-order.js'), 'utf8');
  const sandbox = { window: {}, console, Set, Map, Array, Object, Number, String, Math, Boolean };
  vm.runInNewContext(code, sandbox, { filename: 'import-order.js' });
  return sandbox.window.SE.importOrder;
}

/* vm 안에서 만든 배열은 다른 realm 이라 deepStrictEqual 이 프로토타입을 비교한다 —
   호스트 쪽 배열로 옮겨 비교한다. */
const O = loadOrder();
const arr = (list) => Array.from(list);
const FILES = ['q1', 'q2', 'q3'];

test('처음 고른 파일은 고른 순서대로 1, 2, 3 번호를 받는다', () => {
  let order = O.selectAll([], FILES);
  assert.deepEqual(arr(order), ['q1', 'q2', 'q3']);
  const nums = O.numbers(order);
  assert.equal(nums.get('q1'), 1);
  assert.equal(nums.get('q2'), 2);
  assert.equal(nums.get('q3'), 3);
});

test('탭해서 빼면 뒤 번호가 당겨지고, 다시 탭하면 맨 뒤 번호를 받는다', () => {
  let order = O.selectAll([], FILES);
  order = O.toggle(order, 'q2');
  assert.deepEqual(arr(order), ['q1', 'q3']);
  assert.equal(O.numbers(order).get('q3'), 2, '3번이던 카드가 2번으로 당겨진다');

  order = O.toggle(order, 'q2');
  assert.deepEqual(arr(order), ['q1', 'q3', 'q2']);
  assert.equal(O.numbers(order).get('q2'), 3, '다시 탭하면 맨 뒤 번호');
});

test('같은 카드를 두 번 탭하면 선택/해제가 번갈아 일어난다', () => {
  let order = O.toggle([], 'q1');
  assert.deepEqual(arr(order), ['q1']);
  order = O.toggle(order, 'q1');
  assert.deepEqual(arr(order), []);
  order = O.toggle(order, 'q1');
  assert.deepEqual(arr(order), ['q1']);
});

test('3 → 1 → 2 — 파일 순서와 다른 순서로 지정할 수 있다', () => {
  /* 전체 해제 후 q3, q1, q2 순서로 탭 */
  let order = O.deselectAll(O.selectAll([], FILES));
  assert.deepEqual(arr(order), []);
  order = O.toggle(order, 'q3');
  order = O.toggle(order, 'q1');
  order = O.toggle(order, 'q2');
  assert.deepEqual(arr(order), ['q3', 'q1', 'q2']);
  assert.deepEqual(arr(O.orderedKeys(order, FILES)), ['q3', 'q1', 'q2']);
  const nums = O.numbers(order);
  assert.deepEqual([nums.get('q3'), nums.get('q1'), nums.get('q2')], [1, 2, 3]);
});

test('◀/▶ — 선택 순서 안에서 한 칸씩 옮긴다', () => {
  let order = O.selectAll([], FILES);
  order = O.move(order, 'q3', -1);
  assert.deepEqual(arr(order), ['q1', 'q3', 'q2']);
  order = O.move(order, 'q1', 1);
  assert.deepEqual(arr(order), ['q3', 'q1', 'q2']);
  assert.equal(O.numbers(order).get('q1'), 2);
});

test('◀/▶ — 양 끝에서는 순서가 그대로다 (넘치지 않는다)', () => {
  const order = O.selectAll([], FILES);
  assert.deepEqual(arr(O.move(order, 'q1', -1)), ['q1', 'q2', 'q3']);
  assert.deepEqual(arr(O.move(order, 'q3', 1)), ['q1', 'q2', 'q3']);
  assert.deepEqual(arr(O.move(order, 'nope', 1)), ['q1', 'q2', 'q3']);
});

test('전체 선택 — 빠진 것만 파일 순서대로 뒤에 붙고, 정한 순서는 유지된다', () => {
  let order = O.toggle(O.toggle(O.selectAll([], FILES), 'q1'), 'q1');
  assert.deepEqual(arr(order), ['q2', 'q3', 'q1']);
  order = O.selectAll(order, FILES);
  assert.deepEqual(arr(order), ['q2', 'q3', 'q1'], '이미 다 선택돼 있으면 그대로');
  order = O.toggle(order, 'q2');
  order = O.selectAll(order, FILES);
  assert.deepEqual(arr(order), ['q3', 'q1', 'q2'], '빠진 q2 가 맨 뒤에 붙는다');
});

test('순서 초기화 — 파일을 고른 순서로 되돌린다', () => {
  const scrambled = O.toggle(O.toggle(O.selectAll([], FILES), 'q1'), 'q1');
  assert.deepEqual(arr(scrambled), ['q2', 'q3', 'q1']);
  assert.deepEqual(arr(O.reset(FILES)), ['q1', 'q2', 'q3']);
});

test('대기열에 없는 key 는 무시하고, 중복 key 는 한 번만 센다', () => {
  assert.deepEqual(arr(O.orderedKeys(['q9', 'q1', 'q2'], FILES)), ['q1', 'q2']);
  assert.deepEqual(arr(O.normalize(['q1', 'q1', '', null, 'q2'])), ['q1', 'q2']);
});

test('하단 버튼 문구 — N개 순서대로 넣기', () => {
  assert.equal(O.insertLabel(3), '3개 순서대로 넣기');
  assert.equal(O.insertLabel(1), '1개 순서대로 넣기');
  assert.equal(O.insertLabel(0), '넣을 미디어를 탭하세요');
  assert.equal(O.insertLabel(-2), '넣을 미디어를 탭하세요');
});
