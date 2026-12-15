'use strict';
/* server.js → 엔진 프록시의 Origin 처리
   · 이 서버와 같은 오리진(LAN 주소로 연 편집기 등)에서 온 요청은 Origin 을 떼고 넘긴다
     (엔진은 루프백·배포 편집기 외 Origin 을 거부하므로)
   · 다른 사이트의 Origin 은 그대로 넘겨 엔진이 403 으로 막게 한다 */
const test = require('node:test');
const assert = require('node:assert');
const { engineProxyHeaders } = require('../server.js');

function fakeReq(host, origin, localAddress = '192.168.0.10', localPort = 3000) {
  const headers = { host, 'content-type': 'application/json' };
  if (origin) headers.origin = origin;
  return { headers, socket: { localAddress, localPort } };
}

test('같은 오리진(LAN 주소) 요청은 Origin 을 떼고 엔진 Host 로 바꾼다', () => {
  const h = engineProxyHeaders(fakeReq('192.168.0.10:3000', 'http://192.168.0.10:3000'));
  assert.equal(h.origin, undefined);
  assert.match(h.host, /^127\.0\.0\.1:\d+$/);
  assert.equal(h['content-type'], 'application/json');
});

test('다른 사이트 Origin 은 그대로 넘긴다', () => {
  const h = engineProxyHeaders(fakeReq('192.168.0.10:3000', 'https://evil.example'));
  assert.equal(h.origin, 'https://evil.example');
});

test('Host 를 위조한 요청(DNS 리바인딩)은 Origin 을 떼지 않는다', () => {
  const h = engineProxyHeaders(fakeReq('evil.example:3000', 'http://evil.example:3000'));
  assert.equal(h.origin, 'http://evil.example:3000');
});

test('Origin 이 없으면 그대로', () => {
  const h = engineProxyHeaders(fakeReq('127.0.0.1:3000', '', '127.0.0.1'));
  assert.equal(h.origin, undefined);
});
