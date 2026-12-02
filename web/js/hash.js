/* ============================================================
   hash.js — 파일 내용 해시 (스트리밍 SHA-256)

   업로드 캐시 키로 쓰는 SHA-256 을 브라우저에서 계산한다.
     · 파일 전체를 메모리에 올리지 않는다 — 조각(chunk)씩 읽어 이어서 해시한다.
     · 64MiB 가 넘는 큰 파일도 이름·크기·수정 시각이 아니라 '내용'으로 구분한다.
     · signal(AbortController)이 취소되면 즉시 AbortError 로 멈춘다.
   crypto.subtle.digest 는 한 번에 전체 버퍼를 요구해 큰 파일에 쓸 수 없어서
   순수 JS 로 만든 증분 SHA-256 을 쓴다 (RFC 6234 / FIPS 180-4).
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});

  const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);
  const H0 = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);

  function rotr(x, n) { return (x >>> n) | (x << (32 - n)); }

  function bytesToHex(buf) {
    let out = '';
    for (let i = 0; i < buf.length; i++) out += (buf[i] < 16 ? '0' : '') + buf[i].toString(16);
    return out;
  }

  function abortError() {
    try { return new global.DOMException('canceled', 'AbortError'); }
    catch (e) {
      const err = new Error('canceled');
      err.name = 'AbortError';
      return err;
    }
  }

  class Sha256 {
    constructor() {
      this.h = new Uint32Array(H0);
      this.buf = new Uint8Array(64);
      this.bufLen = 0;
      this.bytes = 0;          /* 지금까지 넣은 바이트 수 (64비트 길이는 하위 32비트로 충분한 파일 범위) */
      this.done = false;
      this.w = new Uint32Array(64);
    }

    _block(p, off) {
      const w = this.w;
      for (let i = 0; i < 16; i++) {
        w[i] = ((p[off + i * 4] << 24) | (p[off + i * 4 + 1] << 16) | (p[off + i * 4 + 2] << 8) | p[off + i * 4 + 3]) >>> 0;
      }
      for (let i = 16; i < 64; i++) {
        const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
        const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
      }
      let a = this.h[0], b = this.h[1], c = this.h[2], d = this.h[3];
      let e = this.h[4], f = this.h[5], g = this.h[6], hh = this.h[7];
      for (let i = 0; i < 64; i++) {
        const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
        const ch = (e & f) ^ (~e & g);
        const t1 = (hh + S1 + ch + K[i] + w[i]) >>> 0;
        const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const t2 = (S0 + maj) >>> 0;
        hh = g; g = f; f = e; e = (d + t1) >>> 0;
        d = c; c = b; b = a; a = (t1 + t2) >>> 0;
      }
      this.h[0] = (this.h[0] + a) >>> 0; this.h[1] = (this.h[1] + b) >>> 0;
      this.h[2] = (this.h[2] + c) >>> 0; this.h[3] = (this.h[3] + d) >>> 0;
      this.h[4] = (this.h[4] + e) >>> 0; this.h[5] = (this.h[5] + f) >>> 0;
      this.h[6] = (this.h[6] + g) >>> 0; this.h[7] = (this.h[7] + hh) >>> 0;
    }

    update(data) {
      if (this.done) throw new Error('digest 를 계산한 뒤에는 update 할 수 없습니다.');
      const u8 = data instanceof Uint8Array ? data : new Uint8Array(data);
      this.bytes += u8.length;
      let off = 0;
      if (this.bufLen) {
        const need = 64 - this.bufLen;
        const take = Math.min(need, u8.length);
        this.buf.set(u8.subarray(0, take), this.bufLen);
        this.bufLen += take;
        off = take;
        if (this.bufLen < 64) return this;
        this._block(this.buf, 0);
        this.bufLen = 0;
      }
      while (off + 64 <= u8.length) {
        this._block(u8, off);
        off += 64;
      }
      if (off < u8.length) {
        this.buf.set(u8.subarray(off), 0);
        this.bufLen = u8.length - off;
      }
      return this;
    }

    digestHex() {
      if (!this.done) {
        const bitLenHi = Math.floor(this.bytes / 0x20000000) >>> 0;   /* bytes*8 의 상위 32비트 */
        const bitLenLo = (this.bytes * 8) >>> 0;
        const padLen = this.bufLen < 56 ? 56 - this.bufLen : 120 - this.bufLen;
        const tail = new Uint8Array(padLen + 8);
        tail[0] = 0x80;
        tail[padLen] = (bitLenHi >>> 24) & 0xff; tail[padLen + 1] = (bitLenHi >>> 16) & 0xff;
        tail[padLen + 2] = (bitLenHi >>> 8) & 0xff; tail[padLen + 3] = bitLenHi & 0xff;
        tail[padLen + 4] = (bitLenLo >>> 24) & 0xff; tail[padLen + 5] = (bitLenLo >>> 16) & 0xff;
        tail[padLen + 6] = (bitLenLo >>> 8) & 0xff; tail[padLen + 7] = bitLenLo & 0xff;
        const saved = this.bytes;
        this.update(tail);
        this.bytes = saved;
        this.done = true;
      }
      const out = new Uint8Array(32);
      for (let i = 0; i < 8; i++) {
        out[i * 4] = (this.h[i] >>> 24) & 0xff;
        out[i * 4 + 1] = (this.h[i] >>> 16) & 0xff;
        out[i * 4 + 2] = (this.h[i] >>> 8) & 0xff;
        out[i * 4 + 3] = this.h[i] & 0xff;
      }
      return bytesToHex(out);
    }
  }

  function sha256Bytes(data) {
    return new Sha256().update(data).digestHex();
  }

  function readBlob(blob) {
    if (!blob) return Promise.resolve(new Uint8Array(0));
    if (typeof blob.arrayBuffer === 'function') {
      return blob.arrayBuffer().then((buf) => new Uint8Array(buf));
    }
    return new Promise((resolve, reject) => {
      const fr = new global.FileReader();
      fr.onload = () => resolve(new Uint8Array(fr.result));
      fr.onerror = () => reject(new Error('파일을 읽지 못했습니다.'));
      fr.readAsArrayBuffer(blob);
    });
  }

  const DEFAULT_CHUNK = 4 * 1024 * 1024;

  /* File/Blob 의 내용 SHA-256 (hex). 조각씩 읽어 메모리를 아낀다. */
  async function sha256File(file, opts) {
    opts = opts || {};
    if (!file || typeof file.slice !== 'function') throw new Error('해시할 파일이 없습니다.');
    const size = Math.max(0, Number(file.size) || 0);
    const chunkSize = Math.max(64 * 1024, Number(opts.chunkSize) || DEFAULT_CHUNK);
    const signal = opts.signal || null;
    const h = new Sha256();
    if (!size) return h.digestHex();
    for (let off = 0; off < size; off += chunkSize) {
      if (signal && signal.aborted) throw abortError();
      const end = Math.min(size, off + chunkSize);
      const part = await readBlob(file.slice(off, end));
      if (signal && signal.aborted) throw abortError();
      h.update(part);
      if (typeof opts.onProgress === 'function') {
        try { opts.onProgress(end / size); } catch (e) { /* ignore */ }
      }
      /* 큰 파일에서 화면이 멈추지 않게 한 조각마다 이벤트 루프에 양보한다 */
      if (typeof opts.yield !== 'false' && off + chunkSize < size) {
        await new Promise((r) => global.setTimeout(r, 0));
      }
    }
    return h.digestHex();
  }

  SE.hash = { Sha256, sha256Bytes, sha256File, bytesToHex, DEFAULT_CHUNK };
})(typeof window !== 'undefined' ? window : globalThis);
