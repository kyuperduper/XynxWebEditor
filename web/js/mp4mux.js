/* ============================================================
   mp4mux.js — 작은 MP4(ISO BMFF) 묶개 (v69)

   · WebCodecs 로 만든 H.264(avc1) 영상 조각과 AAC(mp4a) 소리 조각을
     하나의 MP4 파일로 묶는다. moov 를 앞에 두는 faststart 배치라
     파일을 다 받기 전에도 재생·미리보기가 된다.
   · 브라우저 밖(Node 테스트)에서도 돌도록 DOM 에 기대지 않는다.
   · 샘플 하나가 청크 하나 — 표(stsc)가 단순하고, 영상·소리 샘플은
     시간 순서로 섞어(interleave) mdat 에 쓴다.
   · B 프레임은 쓰지 않는다고 가정한다(WebCodecs 인코더를 그렇게 설정한다):
     표시 순서 = 디코딩 순서라 ctts 가 필요 없다.
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});

  const VIDEO_TIMESCALE = 90000;
  const MOVIE_TIMESCALE = 1000;
  const U32 = 0x100000000;

  function str4(s) { return [s.charCodeAt(0), s.charCodeAt(1), s.charCodeAt(2), s.charCodeAt(3)]; }
  function u8(n) { return [n & 0xff]; }
  function u16(n) { return [(n >>> 8) & 0xff, n & 0xff]; }
  function u24(n) { return [(n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]; }
  function u32(n) { n = Math.max(0, Math.round(n)) >>> 0; return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]; }
  function u64(n) { const hi = Math.floor(n / U32); const lo = n - hi * U32; return u32(hi).concat(u32(lo)); }
  function zeros(n) { return new Array(n).fill(0); }
  /* 긴 표(stsz·stco)를 concat 없이 만든다 — 샘플 수만 개에서도 선형 시간 */
  function u32list(arr, map) {
    const out = new Array(arr.length * 4);
    for (let i = 0; i < arr.length; i++) {
      const n = Math.max(0, Math.round(map ? map(arr[i]) : arr[i])) >>> 0;
      out[i * 4] = (n >>> 24) & 0xff; out[i * 4 + 1] = (n >>> 16) & 0xff;
      out[i * 4 + 2] = (n >>> 8) & 0xff; out[i * 4 + 3] = n & 0xff;
    }
    return out;
  }
  function u64list(arr) {
    const out = [];
    for (const n of arr) { const b = u64(n); for (const x of b) out.push(x); }
    return out;
  }

  function flat(parts) {
    const out = [];
    for (const p of parts) {
      if (p == null) continue;
      if (Array.isArray(p)) { for (const x of p) out.push(x); } else if (p instanceof Uint8Array) { for (const x of p) out.push(x); } else out.push(p);
    }
    return out;
  }

  function box(type, ...parts) {
    const body = flat(parts);
    return u32(body.length + 8).concat(str4(type), body);
  }
  function fullBox(type, version, flags, ...parts) {
    return box(type, u8(version), u24(flags), ...parts);
  }

  const MATRIX = [0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000].reduce((a, v) => a.concat(u32(v)), []);

  /* MPEG-4 기술자 길이 (가변 길이: 7비트씩, 앞 바이트는 0x80 표시) */
  function descLen(n) {
    const bytes = [n & 0x7f];
    n >>>= 7;
    while (n > 0) { bytes.unshift((n & 0x7f) | 0x80); n >>>= 7; }
    return bytes;
  }
  function desc(tag, body) { const b = flat(body); return [tag].concat(descLen(b.length), b); }

  function esds(asc, bitrate) {
    const dsi = desc(0x05, [asc]);
    const dcd = desc(0x04, [u8(0x40), u8(0x15), u24(0), u32(bitrate || 0), u32(bitrate || 0), dsi]);
    const sl = desc(0x06, [u8(0x02)]);
    const es = desc(0x03, [u16(1), u8(0), dcd, sl]);
    return fullBox('esds', 0, 0, es);
  }

  /* AudioSpecificConfig (AAC-LC 2바이트) — 인코더가 description 을 주지 않을 때 */
  const AAC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
  function aacConfig(sampleRate, channels, objectType) {
    const idx = Math.max(0, AAC_RATES.indexOf(sampleRate));
    const ot = objectType || 2;
    return new Uint8Array([(ot << 3) | (idx >> 1), ((idx & 1) << 7) | ((channels & 0x0f) << 3)]);
  }

  /* Annex-B(00 00 01 시작 코드) → NAL 목록 */
  function splitAnnexB(bytes) {
    const nals = [];
    let i = 0;
    let start = -1;
    const n = bytes.length;
    while (i + 2 < n) {
      if (bytes[i] === 0 && bytes[i + 1] === 0 && (bytes[i + 2] === 1 || (bytes[i + 2] === 0 && i + 3 < n && bytes[i + 3] === 1))) {
        const sc = bytes[i + 2] === 1 ? 3 : 4;
        if (start >= 0) {
          let end = i;
          nals.push(bytes.subarray(start, end));
        }
        i += sc;
        start = i;
        continue;
      }
      i += 1;
    }
    if (start >= 0 && start < n) nals.push(bytes.subarray(start, n));
    return nals.filter(x => x.length);
  }

  /* SPS·PPS 로 avcC(AVCDecoderConfigurationRecord) 를 만든다 */
  function avcConfig(sps, pps) {
    return new Uint8Array(flat([
      u8(1), u8(sps[1]), u8(sps[2]), u8(sps[3]), u8(0xff), u8(0xe1), u16(sps.length), sps,
      u8(1), u16(pps.length), pps,
    ]));
  }

  /* NAL 목록 → 길이 접두(4바이트) 샘플 */
  function lengthPrefixed(nals) {
    let size = 0;
    for (const n of nals) size += 4 + n.length;
    const out = new Uint8Array(size);
    let o = 0;
    for (const n of nals) {
      out.set(u32(n.length), o); o += 4;
      out.set(n, o); o += n.length;
    }
    return out;
  }

  function toBytes(data) {
    if (data instanceof Uint8Array) return data;
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    throw new Error('mp4mux: 샘플 데이터 형식이 맞지 않습니다');
  }

  class Mp4Muxer {
    /* opts.video = { width, height, description? }
       opts.audio = { sampleRate, channels, description?, bitrate? } (없으면 소리 트랙 없음) */
    constructor(opts) {
      const o = opts || {};
      this.video = o.video ? Object.assign({ width: 1080, height: 1920 }, o.video) : null;
      this.audio = o.audio ? Object.assign({ sampleRate: 48000, channels: 2 }, o.audio) : null;
      this.vSamples = [];
      this.aSamples = [];
      this.finalized = false;
    }

    setVideoDescription(desc) { if (this.video && desc) this.video.description = toBytes(desc).slice(); }
    setAudioDescription(desc) { if (this.audio && desc) this.audio.description = toBytes(desc).slice(); }

    /* timestamp·duration 은 마이크로초 (WebCodecs EncodedVideoChunk 와 같다) */
    addVideoChunk(data, meta) {
      if (!this.video) throw new Error('mp4mux: 영상 트랙이 없습니다');
      const m = meta || {};
      this.vSamples.push({ data: toBytes(data).slice(), ts: Number(m.timestamp) || 0, dur: Number(m.duration) || 0, key: !!m.key });
    }
    addAudioChunk(data, meta) {
      if (!this.audio) return;
      const m = meta || {};
      this.aSamples.push({ data: toBytes(data).slice(), ts: Number(m.timestamp) || 0, dur: Number(m.duration) || 0 });
    }

    /* EncodedVideoChunk / EncodedAudioChunk 를 그대로 받는다 */
    addEncodedVideo(chunk, metadata) {
      if (metadata && metadata.decoderConfig && metadata.decoderConfig.description) this.setVideoDescription(metadata.decoderConfig.description);
      const buf = new Uint8Array(chunk.byteLength);
      chunk.copyTo(buf);
      this.addVideoChunk(buf, { timestamp: chunk.timestamp, duration: chunk.duration, key: chunk.type === 'key' });
    }
    addEncodedAudio(chunk, metadata) {
      if (metadata && metadata.decoderConfig && metadata.decoderConfig.description) this.setAudioDescription(metadata.decoderConfig.description);
      const buf = new Uint8Array(chunk.byteLength);
      chunk.copyTo(buf);
      this.addAudioChunk(buf, { timestamp: chunk.timestamp, duration: chunk.duration });
    }

    _durations(samples, timescale, fallbackUs) {
      /* 샘플 간 간격 → 트랙 시간 단위. 마지막 샘플은 자기 duration */
      const ticks = (us) => Math.round(us * timescale / 1e6);
      const out = [];
      for (let i = 0; i < samples.length; i++) {
        const a = ticks(samples[i].ts);
        const b = i + 1 < samples.length ? ticks(samples[i + 1].ts) : a + ticks(samples[i].dur || fallbackUs);
        out.push(Math.max(1, b - a));
      }
      return out;
    }

    _stts(durs) {
      const runs = [];
      for (const d of durs) {
        const last = runs[runs.length - 1];
        if (last && last[1] === d) last[0] += 1; else runs.push([1, d]);
      }
      return fullBox('stts', 0, 0, u32(runs.length), u32list(runs.flat()));
    }

    _stbl(kind, samples, durs, offsets, use64) {
      const stsd = kind === 'video' ? this._stsdVideo() : this._stsdAudio();
      const stsc = fullBox('stsc', 0, 0, u32(1), u32(1), u32(1), u32(1));
      const stsz = fullBox('stsz', 0, 0, u32(0), u32(samples.length), u32list(samples, s => s.data.length));
      const co = use64
        ? fullBox('co64', 0, 0, u32(offsets.length), u64list(offsets))
        : fullBox('stco', 0, 0, u32(offsets.length), u32list(offsets));
      let stss = null;
      if (kind === 'video') {
        const keys = [];
        samples.forEach((s, i) => { if (s.key) keys.push(i + 1); });
        if (keys.length && keys.length < samples.length) stss = fullBox('stss', 0, 0, u32(keys.length), u32list(keys));
      }
      return box('stbl', stsd, this._stts(durs), stss, stsc, stsz, co);
    }

    _stsdVideo() {
      const v = this.video;
      if (!v.description) throw new Error('mp4mux: 영상 설정(avcC)이 없습니다');
      const name = zeros(32);
      const avc1 = box('avc1', zeros(6), u16(1), zeros(16), u16(v.width), u16(v.height),
        u32(0x00480000), u32(0x00480000), u32(0), u16(1), name, u16(0x0018), u16(0xffff),
        box('avcC', v.description));
      return fullBox('stsd', 0, 0, u32(1), avc1);
    }

    _stsdAudio() {
      const a = this.audio;
      const asc = a.description || aacConfig(a.sampleRate, a.channels);
      const mp4a = box('mp4a', zeros(6), u16(1), zeros(8), u16(a.channels), u16(16), u16(0), u16(0),
        u32(Math.min(65535, a.sampleRate) * 65536), esds(asc, a.bitrate || 0));
      return fullBox('stsd', 0, 0, u32(1), mp4a);
    }

    _trak(id, kind, samples, durs, offsets, use64, timescale) {
      const mediaDur = durs.reduce((a, b) => a + b, 0);
      const movieDur = Math.round(mediaDur * MOVIE_TIMESCALE / timescale);
      const isV = kind === 'video';
      const tkhd = fullBox('tkhd', 0, 3, u32(0), u32(0), u32(id), u32(0), u32(movieDur), zeros(8),
        u16(0), u16(isV ? 0 : 1), u16(isV ? 0 : 0x0100), u16(0), MATRIX,
        u32(isV ? this.video.width * 65536 : 0), u32(isV ? this.video.height * 65536 : 0));
      const mdhd = fullBox('mdhd', 0, 0, u32(0), u32(0), u32(timescale), u32(mediaDur), u16(0x55c4), u16(0));
      const hdlr = fullBox('hdlr', 0, 0, u32(0), str4(isV ? 'vide' : 'soun'), zeros(12),
        Array.from(isV ? 'VideoHandler' : 'SoundHandler').map(c => c.charCodeAt(0)), u8(0));
      const xmhd = isV ? fullBox('vmhd', 0, 1, zeros(8)) : fullBox('smhd', 0, 0, zeros(4));
      const dinf = box('dinf', fullBox('dref', 0, 0, u32(1), fullBox('url ', 0, 1)));
      const minf = box('minf', xmhd, dinf, this._stbl(kind, samples, durs, offsets, use64));
      return { bytes: box('trak', tkhd, box('mdia', mdhd, hdlr, minf)), movieDur };
    }

    _moov(offV, offA, use64) {
      const traks = [];
      let movieDur = 0;
      let id = 1;
      const vScale = VIDEO_TIMESCALE;
      const aScale = this.audio ? this.audio.sampleRate : 1;
      if (this.video && this.vSamples.length) {
        const d = this._durations(this.vSamples, vScale, 33333);
        const t = this._trak(id++, 'video', this.vSamples, d, offV, use64, vScale);
        traks.push(t.bytes); movieDur = Math.max(movieDur, t.movieDur);
      }
      if (this.audio && this.aSamples.length) {
        const d = this._durations(this.aSamples, aScale, 1024 * 1e6 / aScale);
        const t = this._trak(id++, 'audio', this.aSamples, d, offA, use64, aScale);
        traks.push(t.bytes); movieDur = Math.max(movieDur, t.movieDur);
      }
      const mvhd = fullBox('mvhd', 0, 0, u32(0), u32(0), u32(MOVIE_TIMESCALE), u32(movieDur),
        u32(0x00010000), u16(0x0100), zeros(10), MATRIX, zeros(24), u32(id));
      return box('moov', mvhd, ...traks);
    }

    /* mdat 안 순서: 영상·소리를 시작 시각 순으로 섞는다 */
    _order() {
      const all = [];
      this.vSamples.forEach((s, i) => all.push({ kind: 'v', i, ts: s.ts }));
      this.aSamples.forEach((s, i) => all.push({ kind: 'a', i, ts: s.ts }));
      all.sort((x, y) => (x.ts - y.ts) || (x.kind === y.kind ? x.i - y.i : (x.kind === 'v' ? -1 : 1)));
      return all;
    }

    /* 파일 조각 목록(Uint8Array[]) — new Blob(parts, {type:'video/mp4'}) 로 바로 쓴다 */
    finalize() {
      if (this.finalized) throw new Error('mp4mux: 이미 마감했습니다');
      if (!this.vSamples.length && !this.aSamples.length) throw new Error('mp4mux: 샘플이 없습니다');
      this.finalized = true;
      const ftyp = box('ftyp', str4('isom'), u32(0x200), str4('isom'), str4('iso2'), str4('avc1'), str4('mp41'));
      const order = this._order();
      let payload = 0;
      for (const o of order) payload += (o.kind === 'v' ? this.vSamples : this.aSamples)[o.i].data.length;
      const big = payload + 16 > 0xffffffff - 8;
      const use64 = payload > 0xfffff000 - 65536 * 64;
      const mdatHeader = big ? u32(1).concat(str4('mdat'), u64(payload + 16)) : u32(payload + 8).concat(str4('mdat'));
      /* 1차: 크기만 재고, 2차: 실제 위치로 다시 만든다 (크기는 같다) */
      const dummyV = this.vSamples.map(() => 0);
      const dummyA = this.aSamples.map(() => 0);
      const moovSize = this._moov(dummyV, dummyA, use64).length;
      let pos = ftyp.length + moovSize + mdatHeader.length;
      const offV = new Array(this.vSamples.length);
      const offA = new Array(this.aSamples.length);
      for (const o of order) {
        const s = (o.kind === 'v' ? this.vSamples : this.aSamples)[o.i];
        (o.kind === 'v' ? offV : offA)[o.i] = pos;
        pos += s.data.length;
      }
      const moov = this._moov(offV, offA, use64);
      if (moov.length !== moovSize) throw new Error('mp4mux: moov 크기가 어긋났습니다');
      const parts = [new Uint8Array(ftyp.concat(moov, mdatHeader))];
      for (const o of order) parts.push((o.kind === 'v' ? this.vSamples : this.aSamples)[o.i].data);
      return parts;
    }

    finalizeBytes() {
      const parts = this.finalize();
      let n = 0;
      for (const p of parts) n += p.length;
      const out = new Uint8Array(n);
      let o = 0;
      for (const p of parts) { out.set(p, o); o += p.length; }
      return out;
    }
  }

  SE.mp4mux = { Mp4Muxer, aacConfig, avcConfig, splitAnnexB, lengthPrefixed, VIDEO_TIMESCALE };
})(typeof window !== 'undefined' ? window : globalThis);
