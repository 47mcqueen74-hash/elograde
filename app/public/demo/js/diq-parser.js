/*
 * diq-parser.js — порт Python-парсера демок CS2 (demo/*.py + core/schema.py)
 * в один файл на чистом JavaScript. Без зависимостей и без сети.
 *
 *   DIQParser.buildMatch(uint8array, {tickStride, onProgress}) -> Promise<object>
 *   DIQParser.isDemo(uint8array) -> bool
 *
 * Результат по форме совпадает с core.schema.match_to_json(build_match(...)).
 * Единственное отличие: map.silhouette_png всегда null (PNG-силуэт не строится,
 * фронтенд использует официальные радары).
 */
(function () {
  'use strict';

  // ===========================================================================
  // Общие утилиты: ошибки в стиле Python, округление, строки
  // ===========================================================================
  class PyError extends Error {
    constructor(pyType, msg) { super(msg); this.pyType = pyType; }
  }
  function pyErrName(e) {
    if (e && e.pyType) return e.pyType;
    if (e instanceof RangeError) return 'IndexError';
    if (e instanceof TypeError) return 'TypeError';
    return (e && e.name) || 'Exception';
  }
  const f32 = Math.fround;
  const _f32buf = new Float32Array(1);
  const _u32buf = new Uint32Array(_f32buf.buffer);
  function bitsToF32(bits) { _u32buf[0] = bits >>> 0; return _f32buf[0]; }

  const TD = (typeof TextDecoder !== 'undefined') ? new TextDecoder('utf-8', { fatal: false }) : null;
  function utf8(u8) {
    const n = u8.length;
    if (n === 0) return '';
    if (n < 64) {
      let ascii = true;
      for (let i = 0; i < n; i++) if (u8[i] > 127) { ascii = false; break; }
      if (ascii) return String.fromCharCode.apply(null, u8);
    }
    if (TD) return TD.decode(u8);
    return Buffer.from(u8.buffer, u8.byteOffset, u8.length).toString('utf8');
  }
  function utf16le(u8) {
    let s = '';
    for (let i = 0; i + 1 < u8.length; i += 2) s += String.fromCharCode(u8[i] | (u8[i + 1] << 8));
    if (u8.length & 1) s += '\uFFFD';
    return s;
  }

  // Точный round(x, nd) как в Python (банковское округление точного значения).
  const POW10 = [1, 10, 100, 1000, 10000, 100000, 1000000];
  function pyRound(x, nd) {
    if (!isFinite(x)) return x;
    const m = POW10[nd];
    const y = x * m;
    const fl = Math.floor(y);
    const fr = y - fl;
    if (Math.abs(fr - 0.5) > 1e-9 * (Math.abs(y) + 1)) {
      return (fr > 0.5 ? fl + 1 : fl) / m;
    }
    return pyRoundExact(x, nd);
  }
  function pyRoundExact(x, nd) {
    // x = mant * 2^exp точно
    const buf = new DataView(new ArrayBuffer(8));
    buf.setFloat64(0, x);
    const hi = buf.getUint32(0), lo = buf.getUint32(4);
    const sign = hi >>> 31 ? -1n : 1n;
    const bexp = (hi >>> 20) & 0x7ff;
    let mant = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo);
    let e;
    if (bexp === 0) e = -1074; else { mant |= 1n << 52n; e = bexp - 1075; }
    let num = mant * (10n ** BigInt(nd));
    let k;
    if (e >= 0) k = num << BigInt(e);
    else {
      const den = 1n << BigInt(-e);
      const q = num / den, r = num % den;
      const twice = 2n * r;
      if (twice > den || (twice === den && (q & 1n) === 1n)) k = q + 1n; else k = q;
    }
    k = k * sign;
    return Number(k) / POW10[nd];
  }
  // repr(float) из Python
  function pyFloatRepr(x) {
    if (x !== x) return 'nan';
    if (x === Infinity) return 'inf';
    if (x === -Infinity) return '-inf';
    if (x === 0) return (1 / x < 0) ? '-0.0' : '0.0';
    let s = String(x);
    const ax = Math.abs(x);
    if (ax >= 1e16 || ax < 1e-4) {
      // формат с экспонентой: d.ddde+XX
      let e = x.toExponential(); // '1.5e+21'
      let [mant, ex] = e.split('e');
      let exn = parseInt(ex, 10);
      const sgn = exn < 0 ? '-' : '+';
      exn = Math.abs(exn);
      return mant + 'e' + sgn + (exn < 10 ? '0' + exn : String(exn));
    }
    if (s.indexOf('e') >= 0) {
      // JS дал экспоненту там, где Python нет (1e-5..1e-7 не попадают сюда)
      s = x.toFixed(20).replace(/0+$/, '');
    }
    if (s.indexOf('.') < 0) s += '.0';
    return s;
  }
  function pyInt(v) {
    // int(v) c перехватом TypeError/ValueError -> null
    if (v === null || v === undefined) return null;
    const t = typeof v;
    if (t === 'number') { if (!isFinite(v)) return null; return Math.trunc(v); }
    if (t === 'boolean') return v ? 1 : 0;
    if (t === 'bigint') return v;
    if (t === 'string') {
      const m = /^\s*([+-]?\d+(?:_\d+)*)\s*$/.exec(v);
      if (!m) return null;
      const s = m[1].replace(/_/g, '');
      const n = Number(s);
      if (!Number.isSafeInteger(n)) return BigInt(s);
      return n;
    }
    return null;
  }
  function pyFloat(v) {
    if (v === null || v === undefined) return null;
    const t = typeof v;
    if (t === 'number') return v;
    if (t === 'boolean') return v ? 1 : 0;
    if (t === 'bigint') return Number(v);
    if (t === 'string') {
      const s = v.trim().toLowerCase().replace(/_/g, '');
      if (/^[+-]?(inf|infinity)$/.test(s)) return s[0] === '-' ? -Infinity : Infinity;
      if (/^[+-]?nan$/.test(s)) return NaN;
      if (/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/.test(s)) return Number(s);
      return null;
    }
    return null;
  }
  function pyTruthy(v) {
    if (v === null || v === undefined) return false;
    const t = typeof v;
    if (t === 'number') return v !== 0;
    if (t === 'bigint') return v !== 0n;
    if (t === 'string') return v.length > 0;
    if (t === 'boolean') return v;
    if (Array.isArray(v) || v instanceof Uint8Array) return v.length > 0;
    return true;
  }
  function pyStr(v) {
    if (v === null || v === undefined) return 'None';
    if (typeof v === 'boolean') return v ? 'True' : 'False';
    if (typeof v === 'number') return Number.isInteger(v) && Math.abs(v) < 1e16 ? String(v) : pyFloatRepr(v);
    return String(v);
  }
  function toNum(v) { return typeof v === 'bigint' ? Number(v) : v; }
  function intAnd(v, mask) {
    // v & mask для неотрицательных/любых целых (Number или BigInt), mask < 2^31
    if (typeof v === 'bigint') return Number(v & BigInt(mask));
    if (v >= 0 && v <= 0x7fffffff) return v & mask;
    return Number(BigInt(v) & BigInt(mask));
  }
  function big(v) { return typeof v === 'bigint' ? v : BigInt(v); }
  function normBig(b) { return (b <= 9007199254740991n && b >= -9007199254740991n) ? Number(b) : b; }
  function padded(u8) {
    const out = new Uint8Array(u8.length + 16);
    out.set(u8);
    return out;
  }
  function sortedCopy(arr, key) {
    // стабильная сортировка по ключу (числовому)
    return arr.map((v, i) => [key(v), i, v]).sort((a, b) => (a[0] - b[0]) || (a[1] - b[1])).map(x => x[2]);
  }
  function pad4(n) { return n < 0 ? '-' + String(-n).padStart(3, '0') : String(n).padStart(4, '0'); }

  // ===========================================================================
  // snappyz.py
  // ===========================================================================
  class SnappyError extends PyError { constructor(m) { super('SnappyError', m); } }
  function snappyVarint(buf, pos) {
    let result = 0, shift = 0;
    const n = buf.length;
    while (pos < n) {
      const b = buf[pos++];
      result += (b & 0x7f) * Math.pow(2, shift);
      if (!(b & 0x80)) return [result, pos];
      shift += 7;
      if (shift > 35) throw new SnappyError('варинт длины слишком длинный');
    }
    throw new SnappyError('варинт длины оборван');
  }
  function snappyDecompress(data) {
    if (data.length === 0) return new Uint8Array(0);
    let [expected, pos] = snappyVarint(data, 0);
    if (expected > 0x7fffffff) throw new SnappyError('слишком большой блок');
    const out = new Uint8Array(expected);
    let op = 0;
    const n = data.length;
    while (pos < n) {
      const tag = data[pos];
      const ttype = tag & 3;
      if (ttype === 0) {
        let ln = tag >>> 2;
        pos += 1;
        if (ln >= 60) {
          const extra = ln - 59;
          if (pos + extra > n) throw new SnappyError('литерал: длина оборвана');
          ln = 0;
          for (let i = extra - 1; i >= 0; i--) ln = ln * 256 + data[pos + i];
          pos += extra;
        }
        ln += 1;
        const end = pos + ln;
        if (end > n) throw new SnappyError('литерал выходит за границу входа');
        if (op + ln > expected) throw new SnappyError('литерал выходит за границу выхода');
        out.set(data.subarray(pos, end), op);
        op += ln;
        pos = end;
        continue;
      }
      let ln, offset;
      if (ttype === 1) {
        ln = 4 + ((tag >>> 2) & 7);
        if (pos + 1 >= n) throw new PyError('IndexError', 'index out of range');
        offset = ((tag & 0xe0) << 3) | data[pos + 1];
        pos += 2;
      } else if (ttype === 2) {
        ln = (tag >>> 2) + 1;
        offset = 0;
        const e = Math.min(pos + 3, n);
        for (let i = e - 1; i >= pos + 1; i--) offset = offset * 256 + data[i];
        pos += 3;
      } else {
        ln = (tag >>> 2) + 1;
        offset = 0;
        const e = Math.min(pos + 5, n);
        for (let i = e - 1; i >= pos + 1; i--) offset = offset * 256 + data[i];
        pos += 5;
      }
      if (offset === 0 || offset > op) throw new SnappyError(`некорректное смещение copy: ${offset} при op=${op}`);
      if (op + ln > expected) throw new SnappyError('copy выходит за границу выхода');
      const src = op - offset;
      if (offset >= ln) {
        out.copyWithin(op, src, src + ln);
        op += ln;
      } else {
        for (let i = 0; i < ln; i++) out[op + i] = out[src + i];
        op += ln;
      }
    }
    if (op !== expected) throw new SnappyError(`распаковано ${op} байт, ожидалось ${expected}`);
    return out;
  }

  // ===========================================================================
  // protoread.py
  // ===========================================================================
  class ProtoError extends PyError { constructor(m) { super('ProtoError', m); } }
  let _vpos = 0;
  // Читает varint из data начиная с pos; значение возвращает, позицию кладёт в _vpos.
  function pvarint(buf, pos, n) {
    let b = pos < n ? buf[pos] : -1;
    if (b >= 0 && b < 0x80) { _vpos = pos + 1; return b; }
    let val = 0, shift = 0, p = pos;
    while (p < n) {
      b = buf[p++];
      if (shift < 49) {
        val += (b & 0x7f) * Math.pow(2, shift);
        if (!(b & 0x80)) { _vpos = p; return val; }
        shift += 7;
      } else {
        // длинный варинт: доделываем в BigInt
        let bv = BigInt(val);
        let s = BigInt(shift);
        p--;
        while (p < n) {
          b = buf[p++];
          bv |= BigInt(b & 0x7f) << s;
          if (!(b & 0x80)) { _vpos = p; return normBig(bv); }
          s += 7n;
          if (s > 70n) throw new ProtoError('варинт слишком длинный');
        }
        throw new ProtoError('варинт оборван');
      }
    }
    throw new ProtoError('варинт оборван');
  }
  function pparse(data) {
    const out = new Map();
    let pos = 0;
    const n = data.length;
    while (pos < n) {
      const key = pvarint(data, pos, n); pos = _vpos;
      let fnum, wt;
      if (typeof key === 'bigint') { fnum = normBig(key >> 3n); wt = Number(key & 7n); }
      else { fnum = Math.floor(key / 8); wt = key % 8; }
      if (fnum === 0) throw new ProtoError('номер поля 0 недопустим');
      let val;
      if (wt === 0) {
        val = pvarint(data, pos, n); pos = _vpos;
      } else if (wt === 2) {
        const ln = pvarint(data, pos, n); pos = _vpos;
        const end = pos + toNum(ln);
        if (end > n) throw new ProtoError(`поле ${fnum}: длина ${ln} выходит за границу`);
        val = data.subarray(pos, end);
        pos = end;
      } else if (wt === 1) {
        if (pos + 8 > n) throw new ProtoError(`поле ${fnum}: обрыв на 64-битном значении`);
        val = data.subarray(pos, pos + 8); pos += 8;
      } else if (wt === 5) {
        if (pos + 4 > n) throw new ProtoError(`поле ${fnum}: обрыв на 32-битном значении`);
        val = data.subarray(pos, pos + 4); pos += 4;
      } else if (wt === 3) {
        let depth = 1;
        while (pos < n && depth) {
          const k2 = pvarint(data, pos, n); pos = _vpos;
          const w2 = typeof k2 === 'bigint' ? Number(k2 & 7n) : k2 % 8;
          if (w2 === 3) depth++;
          else if (w2 === 4) depth--;
          else if (w2 === 0) { pvarint(data, pos, n); pos = _vpos; }
          else if (w2 === 2) { const l2 = pvarint(data, pos, n); pos = _vpos + toNum(l2); }
          else if (w2 === 1) pos += 8;
          else if (w2 === 5) pos += 4;
        }
        continue;
      } else if (wt === 4) {
        continue;
      } else {
        throw new ProtoError(`неизвестный wire type ${wt} у поля ${fnum}`);
      }
      const arr = out.get(fnum);
      if (arr) arr.push(val); else out.set(fnum, [val]);
    }
    return out;
  }
  const isBytes = (v) => v instanceof Uint8Array;
  function pone(msg, f, def) { const v = msg.get(f); return v ? v[0] : (def === undefined ? null : def); }
  function bytesInt(v, signed) {
    const dv = new DataView(v.buffer, v.byteOffset, v.length);
    if (v.length === 4) return signed ? dv.getInt32(0, true) : dv.getUint32(0, true);
    return normBig(signed ? dv.getBigInt64(0, true) : dv.getBigUint64(0, true));
  }
  function getInt(msg, f, def = 0) {
    const v = pone(msg, f);
    if (v === null) return def;
    if (typeof v === 'number' || typeof v === 'bigint') return v;
    if (isBytes(v) && (v.length === 4 || v.length === 8)) return bytesInt(v, true);
    return def;
  }
  function getUint(msg, f, def = 0) {
    const v = pone(msg, f);
    if (v === null) return def;
    if (typeof v === 'number' || typeof v === 'bigint') return v;
    if (isBytes(v) && (v.length === 4 || v.length === 8)) return bytesInt(v, false);
    return def;
  }
  function asInt32(v) {
    if (typeof v === 'bigint') return Number(BigInt.asIntN(32, v));
    if (v >= 0 && v <= 0xffffffff) return v | 0;
    return Number(BigInt.asIntN(32, BigInt(v)));
  }
  function getInt32(msg, f, def = 0) {
    const v = pone(msg, f);
    if (typeof v !== 'number' && typeof v !== 'bigint') return def;
    return asInt32(v);
  }
  function getBool(msg, f, def = false) {
    const v = pone(msg, f);
    if (v === null) return def;
    return pyTruthy(v);
  }
  function getFloat(msg, f, def = 0.0) {
    const v = pone(msg, f);
    if (isBytes(v) && v.length === 4) return new DataView(v.buffer, v.byteOffset, 4).getFloat32(0, true);
    if (isBytes(v) && v.length === 8) return new DataView(v.buffer, v.byteOffset, 8).getFloat64(0, true);
    if (typeof v === 'number' || typeof v === 'bigint') return Number(v);
    return def;
  }
  function getStr(msg, f, def = '') { const v = pone(msg, f); return isBytes(v) ? utf8(v) : def; }
  function getBytes(msg, f, def = null) { const v = pone(msg, f); return isBytes(v) ? v : (def || new Uint8Array(0)); }
  function getMsgs(msg, f) {
    const out = [];
    const arr = msg.get(f);
    if (!arr) return out;
    for (const v of arr) {
      if (isBytes(v)) {
        try { out.push(pparse(v)); } catch (e) { if (!(e instanceof ProtoError)) throw e; }
      }
    }
    return out;
  }
  function packedInt32s(raw) {
    const out = [];
    let pos = 0;
    while (pos < raw.length) { const v = pvarint(raw, pos, raw.length); pos = _vpos; out.push(asInt32(v)); }
    return out;
  }

  // ===========================================================================
  // bitreader.py
  // ===========================================================================
  // buf обязан иметь >= 8 байт нулевого хвоста за len (см. padded()).
  class BitReader {
    constructor(buf, len) {
      this.buf = buf;
      this.len = len;
      this.pos = 0;
    }
    static of(u8) { return new BitReader(padded(u8), u8.length); }
    get bitsLeft() { return this.len * 8 - this.pos; }
    readBits(n) {
      if (n <= 0) return 0;
      const p = this.pos, b = this.buf, i = p >>> 3, s = p & 7;
      let v = (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> s;
      if (s + n > 32) v |= b[i + 4] << (32 - s);
      this.pos = p + n;
      return n === 32 ? v >>> 0 : v & ((1 << n) - 1);
    }
    readBit() {
      const p = this.pos;
      this.pos = p + 1;
      return (this.buf[p >>> 3] >>> (p & 7)) & 1;
    }
    readBytes(count) {
      if (count <= 0) return new Uint8Array(0);
      if ((this.pos & 7) === 0) {
        const start = this.pos >>> 3;
        let end = Math.min(start + count, this.len);
        if (end < start) end = start;
        this.pos += (end - start) * 8;
        return this.buf.subarray(start, end);
      }
      const out = new Uint8Array(count);
      for (let i = 0; i < count; i++) out[i] = this.readBits(8);
      return out;
    }
    readUVarint() {
      let val = 0, shift = 0;
      for (;;) {
        const b = this.readBits(8);
        val |= (b & 0x7f) << shift;
        shift += 7;
        if (!(b & 0x80) || shift === 35) return val >>> 0;
      }
    }
    readUVarint64() {
      let val = 0, shift = 0;
      for (let k = 0; k < 10; k++) {
        const b = this.readBits(8);
        if (b < 0x80) {
          if (shift <= 42) return val + b * Math.pow(2, shift);
          return normBig(BigInt(val) + (BigInt(b) << BigInt(shift)));
        }
        if (shift <= 42) val += (b & 0x7f) * Math.pow(2, shift);
        else {
          // длинный путь
          let bv = BigInt(val) | (BigInt(b & 0x7f) << BigInt(shift));
          shift += 7;
          for (k++; k < 10; k++) {
            const c = this.readBits(8);
            if (c < 0x80) return normBig(bv | (BigInt(c) << BigInt(shift)));
            bv |= BigInt(c & 0x7f) << BigInt(shift);
            shift += 7;
          }
          throw new PyError('BitError', 'варинт переполнил uint64');
        }
        shift += 7;
      }
      throw new PyError('BitError', 'варинт переполнил uint64');
    }
    readLeUint64() {
      const lo = this.readBits(32), hi = this.readBits(32);
      if (hi < 0x200000) return hi * 4294967296 + lo;
      return (BigInt(hi) << 32n) | BigInt(lo);
    }
    readSVarint() {
      const v = this.readUVarint();
      return (v >>> 1) ^ -(v & 1);
    }
    readUBitVar() {
      const ret = this.readBits(6);
      const sel = ret & 0x30;
      if (sel === 0x10) return (ret & 15) | (this.readBits(4) << 4);
      if (sel === 0x20) return (ret & 15) | (this.readBits(8) << 4);
      if (sel === 0x30) return (ret & 15) + this.readBits(28) * 16;
      return ret;
    }
    readUBitVarFP() {
      if (this.readBit()) return this.readBits(2);
      if (this.readBit()) return this.readBits(4);
      if (this.readBit()) return this.readBits(10);
      if (this.readBit()) return this.readBits(17);
      return this.readBits(31);
    }
    readFloat32() { return bitsToF32(this.readBits(32)); }
    readBitCoord() {
      let val = 0.0;
      const iv = this.readBit(), fv = this.readBit();
      if (!iv && !fv) return 0.0;
      const sign = this.readBit();
      if (iv) val += this.readBits(14) + 1;
      if (fv) val += this.readBits(5) * (1.0 / 32);
      return sign ? -val : val;
    }
    readBitNormal() {
      const sign = this.readBit();
      const frac = this.readBits(11);
      const val = frac / 2047.0;
      return sign ? -val : val;
    }
    read3BitNormal() {
      let x = 0.0, y = 0.0;
      const hx = this.readBit(), hy = this.readBit();
      if (hx) x = this.readBitNormal();
      if (hy) y = this.readBitNormal();
      const negz = this.readBit();
      const ps = x * x + y * y;
      let z = ps < 1.0 ? Math.sqrt(1.0 - ps) : 0.0;
      if (negz) z = -z;
      return [x, y, z];
    }
    readAngle(n) { return this.readBits(n) * 360.0 / Math.pow(2, n); }
    readCoordPrecise() { return this.readAngle(20) - 180.0; }
    readCString() {
      const b = this.buf;
      let ascii = true;
      const start = this.pos;
      // быстрый путь: выровненная ASCII-строка
      if ((start & 7) === 0) {
        let i = start >>> 3;
        const lim = i + 4096;
        const s0 = i;
        while (i < lim) {
          const c = i < this.len ? b[i] : 0;
          if (c === 0) break;
          if (c > 127) ascii = false;
          i++;
        }
        const n = i - s0;
        this.pos = start + (i < lim ? (n + 1) * 8 : n * 8);
        if (n === 0) return '';
        const sub = b.subarray(s0, i);
        return ascii ? (n < 1024 ? String.fromCharCode.apply(null, sub) : utf8(sub)) : utf8(sub);
      }
      const out = [];
      for (let k = 0; k < 4096; k++) {
        const c = this.readBits(8);
        if (c === 0) break;
        out.push(c);
      }
      return utf8(Uint8Array.from(out));
    }
    skipCString() {
      for (let k = 0; k < 4096; k++) if (this.readBits(8) === 0) break;
    }
  }

  // ===========================================================================
  // qfloat.py
  // ===========================================================================
  const QFF_ROUNDDOWN = 1, QFF_ROUNDUP = 2, QFF_ENCODE_ZERO = 4, QFF_ENCODE_INTEGERS = 8;
  const _MULTIPLIERS = [0.9999, 0.99, 0.9, 0.8, 0.7];
  class QuantizedFloat {
    constructor(bitCount, flags, lowValue, highValue) {
      this.noscale = false;
      this.offset = 0;
      if (bitCount === null || bitCount === 0 || bitCount >= 32) {
        this.noscale = true; this.bitcount = 32;
        this.low = 0; this.high = 0; this.high_low_mul = 0; this.dec_mul = 0; this.flags = 0;
        return;
      }
      this.bitcount = bitCount;
      this.low = f32(lowValue !== null ? lowValue : 0.0);
      this.high = f32(highValue !== null ? highValue : 1.0);
      this.flags = flags !== null ? flags : 0;
      this._validateFlags();
      let steps = Math.pow(2, this.bitcount);
      if (this.flags & QFF_ROUNDDOWN) {
        const rng = f32(this.high - this.low);
        this.offset = f32(rng / f32(steps));
        this.high = f32(this.high - this.offset);
      } else if (this.flags & QFF_ROUNDUP) {
        const rng = f32(this.high - this.low);
        this.offset = f32(rng / f32(steps));
        this.low = f32(this.low + this.offset);
      }
      if (this.flags & QFF_ENCODE_INTEGERS) {
        let delta = f32(this.high - this.low);
        if (delta < 1) delta = f32(1);
        const dl2 = Math.ceil(Math.log2(delta));
        const range2 = Math.pow(2, dl2);
        let bc = this.bitcount;
        while (Math.pow(2, bc) <= range2) bc++;
        if (bc > this.bitcount) { this.bitcount = bc; steps = Math.pow(2, this.bitcount); }
        this.offset = f32(f32(range2) / f32(steps));
        this.high = f32(f32(this.low + f32(range2)) - this.offset);
      }
      this._assignMultipliers(steps);
      if (this.flags & QFF_ROUNDDOWN) { if (this._quantize(this.low) === this.low) this.flags &= ~QFF_ROUNDDOWN; }
      if (this.flags & QFF_ROUNDUP) { if (this._quantize(this.high) === this.high) this.flags &= ~QFF_ROUNDUP; }
      if (this.flags & QFF_ENCODE_ZERO) { if (this._quantize(0) === 0) this.flags &= ~QFF_ENCODE_ZERO; }
      this.range = f32(this.high - this.low);
    }
    _validateFlags() {
      if (this.flags === 0) return;
      if ((this.low === 0 && (this.flags & QFF_ROUNDDOWN)) || (this.high === 0 && (this.flags & QFF_ROUNDUP))) this.flags &= ~QFF_ENCODE_ZERO;
      if (this.low === 0 && (this.flags & QFF_ENCODE_ZERO)) { this.flags |= QFF_ROUNDDOWN; this.flags &= ~QFF_ENCODE_ZERO; }
      if (this.high === 0 && (this.flags & QFF_ENCODE_ZERO)) { this.flags |= QFF_ROUNDUP; this.flags &= ~QFF_ENCODE_ZERO; }
      if (this.low > 0 || this.high < 0) this.flags &= ~QFF_ENCODE_ZERO;
      if (this.flags & QFF_ENCODE_INTEGERS) this.flags &= ~(QFF_ROUNDUP | QFF_ROUNDDOWN | QFF_ENCODE_ZERO);
      if ((this.flags & (QFF_ROUNDDOWN | QFF_ROUNDUP)) === (QFF_ROUNDDOWN | QFF_ROUNDUP)) throw new PyError('ValueError', 'округление вверх и вниз одновременно недопустимо');
    }
    _assignMultipliers(steps) {
      this.high_low_mul = 0;
      const rng = f32(this.high - this.low);
      const high = this.bitcount === 32 ? 0xFFFFFFFE : Math.pow(2, this.bitcount) - 1;
      let hm;
      if (Math.abs(rng) <= 0) hm = f32(high); else hm = f32(f32(high) / rng);
      if (f32(hm * rng) > high) {
        for (const mult of _MULTIPLIERS) {
          hm = f32(f32(f32(high) / rng) * f32(mult));
          if (f32(hm * rng) > high) continue;
          break;
        }
      }
      this.high_low_mul = hm;
      this.dec_mul = f32(f32(1.0) / f32(steps - 1));
      if (this.high_low_mul === 0) throw new PyError('ValueError', 'не удалось вычислить множитель диапазона');
    }
    _quantize(val) {
      if (val < this.low) {
        if (!(this.flags & QFF_ROUNDUP)) throw new PyError('ValueError', 'значение вне диапазона при квантовании');
        return this.low;
      }
      if (val > this.high) {
        if (!(this.flags & QFF_ROUNDDOWN)) throw new PyError('ValueError', 'значение вне диапазона при квантовании');
        return this.high;
      }
      const i = Math.trunc(f32(f32(f32(val - this.low) * this.high_low_mul) + 0.5));
      return f32(this.low + f32(f32(this.high - this.low) * f32(f32(i) * this.dec_mul)));
    }
    makeDecoder() {
      const q = this;
      if (q.noscale) return dNoscale;
      const flags = q.flags, low = q.low, high = q.high, range = q.range, dm = q.dec_mul, bc = q.bitcount;
      if (flags === 0) {
        return function (r) { return f32(low + f32(range * f32(f32(r.readBits(bc)) * dm))); };
      }
      return function (r) {
        if ((flags & QFF_ROUNDDOWN) && r.readBit()) return low;
        if ((flags & QFF_ROUNDUP) && r.readBit()) return high;
        if ((flags & QFF_ENCODE_ZERO) && r.readBit()) return 0.0;
        return f32(low + f32(range * f32(f32(r.readBits(bc)) * dm)));
      };
    }
  }
  function dNoscale(r) { const bits = r.readBits(32); return bits === 0 ? 0.0 : bitsToF32(bits); }

  // ===========================================================================
  // fieldpath.py
  // ===========================================================================
  const FP_WEIGHTS = [36271, 10334, 1375, 646, 4128, 35, 3, 521, 2942, 560, 471, 10530, 251,
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 310, 2, 0, 1837, 149, 300, 634, 0, 0, 1, 76, 271, 99, 25474];
  const HUFF = (function buildTree() {
    // узлы: left, right, value
    const L = [], R = [], V = [];
    let heap = []; // [w, -value, id]
    for (let idx = 0; idx < 40; idx++) {
      const w = FP_WEIGHTS[idx] !== 0 ? FP_WEIGHTS[idx] : 1;
      L.push(-1); R.push(-1); V.push(idx);
      heap.push([w, -idx, L.length - 1]);
    }
    const cmp = (a, b) => (a[0] - b[0]) || (a[1] - b[1]) || (a[2] - b[2]);
    const popMin = () => {
      let bi = 0;
      for (let i = 1; i < heap.length; i++) if (cmp(heap[i], heap[bi]) < 0) bi = i;
      return heap.splice(bi, 1)[0];
    };
    let next = 40;
    while (heap.length > 1) {
      const a = popMin(), b = popMin();
      L.push(a[2]); R.push(b[2]); V.push(next);
      heap.push([a[0] + b[0], -next, L.length - 1]);
      next++;
    }
    const root = heap[0][2];
    const order = [], remap = new Map();
    const walk = (i) => {
      remap.set(i, order.length); order.push(i);
      if (L[i] >= 0) { walk(L[i]); walk(R[i]); }
    };
    walk(root);
    const nl = new Int32Array(order.length), nr = new Int32Array(order.length), nv = new Int32Array(order.length);
    order.forEach((old, k) => {
      if (L[old] < 0) { nl[k] = -1; nr[k] = -1; } else { nl[k] = remap.get(L[old]); nr[k] = remap.get(R[old]); }
      nv[k] = V[old];
    });
    return { l: nl, r: nr, v: nv };
  })();
  // Быстрая таблица: по 8 битам вперёд -> (op, длина кода) если код короче 8 бит.
  const HUFF_FAST = (function () {
    const tbl = new Int32Array(256).fill(-1);
    for (let bits = 0; bits < 256; bits++) {
      let node = 0, len = 0;
      while (HUFF.l[node] >= 0 && len < 8) {
        node = ((bits >>> len) & 1) ? HUFF.r[node] : HUFF.l[node];
        len++;
      }
      if (HUFF.l[node] < 0) tbl[bits] = (HUFF.v[node] << 4) | len;
    }
    return tbl;
  })();

  const FP_LIMIT = 4096;
  const FP_BUF = new Int32Array((FP_LIMIT + 2) * 8);   // по 8 слотов на путь, [7] = длина
  const FP = new Int32Array(7);
  function fpErr(m) { return new PyError('ValueError', m); }
  // Читает пути полей в FP_BUF, возвращает количество.
  function readFieldPaths(r) {
    const p = FP;
    p[0] = -1; p[1] = 0; p[2] = 0; p[3] = 0; p[4] = 0; p[5] = 0; p[6] = 0;
    let last = 0;
    let count = 0;
    const hl = HUFF.l, hr = HUFF.r, hv = HUFF.v;
    const buf = r.buf;
    for (;;) {
      // декодирование операции
      let op;
      {
        const pos = r.pos, i = pos >>> 3, s = pos & 7;
        const peek = ((buf[i] | (buf[i + 1] << 8)) >>> s) & 0xff;
        const e = HUFF_FAST[peek];
        if (e >= 0) { op = e >>> 4; r.pos = pos + (e & 15); }
        else {
          let node = 0;
          while (hl[node] >= 0) node = r.readBit() ? hr[node] : hl[node];
          op = hv[node];
        }
      }
      let L = last < 0 ? last + 7 : last;
      switch (op) {
        case 0: p[L] += 1; break;
        case 1: p[L] += 2; break;
        case 2: p[L] += 3; break;
        case 3: p[L] += 4; break;
        case 4: p[L] += r.readUBitVarFP() + 5; break;
        case 5: last = push(p, last, 0); break;
        case 6: last = push(p, last, r.readUBitVarFP()); break;
        case 7: p[L] += 1; last = push(p, last, 0); break;
        case 8: p[L] += 1; last = push(p, last, r.readUBitVarFP()); break;
        case 9: p[L] += r.readUBitVarFP(); last = push(p, last, 0); break;
        case 10: p[L] += r.readUBitVarFP() + 2; last = push(p, last, r.readUBitVarFP() + 1); break;
        case 11: p[L] += r.readBits(3) + 2; last = push(p, last, r.readBits(3) + 1); break;
        case 12: p[L] += r.readBits(4) + 2; last = push(p, last, r.readBits(4) + 1); break;
        case 13: last = addPush(p, last, r.readUBitVarFP()); last = addPush(p, last, r.readUBitVarFP()); break;
        case 14: last = push(p, last, r.readBits(5)); last = push(p, last, r.readBits(5)); break;
        case 15: last = addPush(p, last, r.readUBitVarFP()); last = addPush(p, last, r.readUBitVarFP()); last = addPush(p, last, r.readUBitVarFP()); break;
        case 16: last = push(p, last, r.readBits(5)); last = push(p, last, r.readBits(5)); last = push(p, last, r.readBits(5)); break;
        case 17: p[L] += 1; last = addPush(p, last, r.readUBitVarFP()); last = addPush(p, last, r.readUBitVarFP()); break;
        case 18: p[L] += 1; last = addPush(p, last, r.readBits(5)); last = addPush(p, last, r.readBits(5)); break;
        case 19: p[L] += 1; last = addPush(p, last, r.readUBitVarFP()); last = addPush(p, last, r.readUBitVarFP()); last = addPush(p, last, r.readUBitVarFP()); break;
        case 20: p[L] += 1; last = addPush(p, last, r.readBits(5)); last = addPush(p, last, r.readBits(5)); last = addPush(p, last, r.readBits(5)); break;
        case 21: p[L] += r.readUBitVar() + 2; last = addPush(p, last, r.readUBitVarFP()); last = addPush(p, last, r.readUBitVarFP()); break;
        case 22: p[L] += r.readUBitVar() + 2; last = addPush(p, last, r.readBits(5)); last = addPush(p, last, r.readBits(5)); break;
        case 23: p[L] += r.readUBitVar() + 2; last = addPush(p, last, r.readUBitVarFP()); last = addPush(p, last, r.readUBitVarFP()); last = addPush(p, last, r.readUBitVarFP()); break;
        case 24: p[L] += r.readUBitVar() + 2; last = addPush(p, last, r.readBits(5)); last = addPush(p, last, r.readBits(5)); last = addPush(p, last, r.readBits(5)); break;
        case 25: {
          const n = r.readUBitVar();
          p[L] += r.readUBitVar();
          for (let k = 0; k < n; k++) last = addPush(p, last, r.readUBitVarFP());
          break;
        }
        case 26: {
          for (let i = 0; i < last + 1; i++) if (r.readBit()) p[i] += r.readSVarint() + 1;
          const cnt = r.readUBitVar();
          for (let k = 0; k < cnt; k++) last = push(p, last, r.readUBitVarFP());
          break;
        }
        case 27: last = pop(p, last, 1); p[last < 0 ? last + 7 : last] += 1; break;
        case 28: last = pop(p, last, 1); p[last < 0 ? last + 7 : last] += r.readUBitVarFP() + 1; break;
        case 29: last = pop(p, last, last); p[0] += 1; break;
        case 30: last = pop(p, last, last); p[0] += r.readUBitVarFP() + 1; break;
        case 31: last = pop(p, last, last); p[0] += r.readBits(3) + 1; break;
        case 32: last = pop(p, last, last); p[0] += r.readBits(6) + 1; break;
        case 33: last = pop(p, last, r.readUBitVarFP()); p[last < 0 ? last + 7 : last] += 1; break;
        case 34: last = pop(p, last, r.readUBitVarFP()); p[last < 0 ? last + 7 : last] += r.readSVarint(); break;
        case 35: {
          last = pop(p, last, r.readUBitVarFP());
          for (let i = 0; i < last + 1; i++) if (r.readBit()) p[i] += r.readSVarint();
          break;
        }
        case 36: for (let i = 0; i < last + 1; i++) if (r.readBit()) p[i] += r.readSVarint(); break;
        case 37: { const k = last - 1; p[k < 0 ? k + 7 : k] += 1; break; }
        case 38: for (let i = 0; i < last + 1; i++) if (r.readBit()) p[i] += r.readBits(4) - 7; break;
        case 39: return count;
      }
      // снимок
      const o = count * 8;
      const n = last + 1;
      for (let i = 0; i < n; i++) FP_BUF[o + i] = p[i];
      FP_BUF[o + 7] = n > 0 ? n : 0;
      count++;
      if (count > FP_LIMIT) throw fpErr(`больше ${FP_LIMIT} путей полей в одном обновлении: поток рассинхронизирован`);
    }
  }
  function push(p, last, v) {
    last++;
    if (last >= 7) throw fpErr('путь полей глубже семи уровней: поток рассинхронизирован');
    p[last] = v;
    return last;
  }
  function addPush(p, last, v) {
    last++;
    if (last >= 7) throw fpErr('путь полей глубже семи уровней: поток рассинхронизирован');
    p[last] += v;
    return last;
  }
  function pop(p, last, n) {
    for (let k = 0; k < n; k++) {
      if (last < 0) throw fpErr('путь полей опустошён ниже нуля');
      p[last] = 0;
      last--;
    }
    return last;
  }

  // ===========================================================================
  // sendtables.py
  // ===========================================================================
  const MODEL_SIMPLE = 0, MODEL_FIXED_ARRAY = 1, MODEL_FIXED_TABLE = 2, MODEL_VARIABLE_ARRAY = 3, MODEL_VARIABLE_TABLE = 4;
  const POINTER_TYPES = new Set(['CBodyComponentDCGBaseAnimating', 'CBodyComponentBaseAnimating',
    'CBodyComponentBaseAnimatingOverlay', 'CBodyComponentBaseModelEntity',
    'CBodyComponent', 'CBodyComponentSkeletonInstance', 'CBodyComponentPoint',
    'CLightComponent', 'CRenderComponent', 'CPhysicsComponent']);
  const ITEM_COUNTS = { MAX_ITEM_STOCKS: 8, MAX_ABILITY_DRAFT_ABILITIES: 48 };
  const TYPE_RE = /^([^<\[\*]+)(<\s(.*)\s>)?(\*)?(\[(.*)\])?/;

  class FieldType {
    constructor(base) { this.base = base; this.generic = null; this.pointer = false; this.count = 0; }
    toString() {
      let x = this.base;
      if (this.generic) x += '<' + this.generic.toString() + '>';
      if (this.pointer) x += '*';
      if (this.count) x += '[' + this.count + ']';
      return x;
    }
  }
  function parseFieldType(name) {
    const m = TYPE_RE.exec(name);
    if (!m) return new FieldType(name);
    const ft = new FieldType((m[1] || '').trim());
    ft.pointer = m[4] === '*';
    if (m[3]) ft.generic = parseFieldType(m[3]);
    const cnt = m[6] || '';
    if (Object.prototype.hasOwnProperty.call(ITEM_COUNTS, cnt)) ft.count = ITEM_COUNTS[cnt];
    else {
      let n = pyInt(cnt);
      if (n === null) n = 0;
      n = toNum(n);
      if (n > 0) ft.count = n;
      else if (cnt) ft.count = 1024;
    }
    return ft;
  }

  // --- элементарные декодеры ---
  const dBool = (r) => r.readBit() === 1;
  const dUVarint = (r) => r.readUVarint();
  const dUVarint64 = (r) => r.readUVarint64();
  const dSVarint = (r) => r.readSVarint();
  const dString = (r) => r.readCString();
  const dCoord = (r) => r.readBitCoord();
  const dSimtime = (r) => r.readUVarint() * (1.0 / 64);
  const dRunetime = (r) => bitsToF32(r.readBits(4));
  const dFixed64 = (r) => r.readLeUint64();
  const dComponent = (r) => r.readBits(1);
  const dBinaryBlock = (r) => { const n = r.readUVarint(); return r.readBytes(n); };
  const dAmmo = (r) => r.readUVarint() - 1;
  const dVectorNormal = (r) => r.read3BitNormal();

  const SIMPLE_DECODERS = new Map(Object.entries({
    bool: dBool,
    int8: dSVarint, int16: dSVarint, int32: dSVarint,
    uint8: dUVarint, uint16: dUVarint, uint32: dUVarint,
    char: dString, CUtlString: dString, CUtlSymbolLarge: dString,
    CGlobalSymbol: dString,
    GameTime_t: dNoscale,
    CHandle: dUVarint,
    Color: dUVarint, CUtlStringToken: dUVarint, EHandle: dUVarint,
    CEntityHandle: dUVarint, CGameSceneNodeHandle: dUVarint,
    CStrongHandle: dUVarint,
    CUtlBinaryBlock: dBinaryBlock,
    HSequence: dSVarint, AttachmentHandle_t: dUVarint,
    CEntityIndex: dSVarint,
    MoveCollide_t: dUVarint, MoveType_t: dUVarint,
    RenderMode_t: dUVarint, RenderFx_t: dUVarint,
    SolidType_t: dUVarint, SurroundingBoundsType_t: dUVarint,
    ModelConfigHandle_t: dUVarint,
    NPC_STATE: dSVarint, StanceType_t: dSVarint,
    WeaponState_t: dUVarint, DoorState_t: dUVarint,
    RagdollBlendDirection: dSVarint, BeamType_t: dSVarint,
    BeamClipStyle_t: dUVarint, EntityDisolveType_t: dSVarint,
    ValueRemapperInputType_t: dUVarint, ValueRemapperOutputType_t: dUVarint,
    ValueRemapperHapticsType_t: dUVarint,
    ValueRemapperMomentumType_t: dUVarint,
    ValueRemapperRatchetType_t: dUVarint,
    PointWorldTextJustifyHorizontal_t: dUVarint,
    PointWorldTextJustifyVertical_t: dUVarint,
    PointWorldTextReorientMode_t: dUVarint,
    PoseController_FModType_t: dUVarint,
    PrecipitationType_t: dSVarint,
    ShardSolid_t: dUVarint, ShatterPanelMode: dUVarint,
    gender_t: dUVarint, item_definition_index_t: dUVarint,
    itemid_t: dUVarint, style_index_t: dUVarint,
    attributeprovidertypes_t: dUVarint, DamageOptions_t: dUVarint,
    ScreenEffectType_t: dUVarint, MaterialModifyMode_t: dUVarint,
    AmmoIndex_t: dSVarint, TakeDamageFlags_t: dSVarint,
    CSWeaponMode: dUVarint, ESurvivalSpawnTileState: dUVarint,
    SpawnStage_t: dUVarint, ESurvivalGameRuleDecision_t: dUVarint,
    RelativeDamagedDirection_t: dUVarint, CSPlayerState: dUVarint,
    MedalRank_t: dUVarint, CSPlayerBlockingUseAction_t: dUVarint,
    MoveMountingAmount_t: dUVarint, 'QuestProgress::Reason': dUVarint,
    tablet_skin_state_t: dUVarint,
    CBodyComponent: dComponent, CPhysicsComponent: dComponent,
    CLightComponent: dComponent, CRenderComponent: dComponent,
    ResourceId_t: dUVarint64,
  }));
  const NAME_DECODERS = new Map([['m_iClip1', dAmmo]]);

  // Маркер значения полиморфного поля (в Python — кортеж ("poly", pid, ser)).
  class PolyVal { constructor(pid, ser) { this.pid = pid; this.ser = ser; } }

  class Field {
    constructor(o) {
      this.var_name = o.var_name; this.var_type = o.var_type; this.send_node = o.send_node;
      this.serializer_name = o.serializer_name; this.serializer_version = o.serializer_version;
      this.encoder = o.encoder; this.encode_flags = o.encode_flags; this.bit_count = o.bit_count;
      this.low_value = o.low_value; this.high_value = o.high_value;
      this.name = '';
      this.ftype = null;
      this.serializer = null;
      this.model = MODEL_SIMPLE;
      this.poly_types = [];
      this.poly_id = -1;
      this.decoder = null; this.base_decoder = null; this.child_decoder = null;
    }
    _floatDecoder() {
      const enc = this.encoder;
      if (enc === 'coord') return dCoord;
      if (enc === 'simtime') return dSimtime;
      if (enc === 'runetime') return dRunetime;
      return this._quantizedDecoder();
    }
    _quantizedDecoder() {
      const bc = this.bit_count;
      if (bc === null || bc <= 0 || bc >= 32) return dNoscale;
      const q = new QuantizedFloat(bc, this.encode_flags, this.low_value, this.high_value);
      return q.makeDecoder();
    }
    _vectorDecoder(n) {
      if (n === 3 && this.encoder === 'normal') return dVectorNormal;
      const d = this._floatDecoder();
      if (n === 3) return (r) => { const a = d(r), b = d(r), c = d(r); return [a, b, c]; };
      return (r) => { const out = new Array(n); for (let i = 0; i < n; i++) out[i] = d(r); return out; };
    }
    _qangleDecoder() {
      if (this.encoder === 'qangle_precise') {
        return (r) => {
          const hx = r.readBit(), hy = r.readBit(), hz = r.readBit();
          const x = hx ? r.readCoordPrecise() : 0.0;
          const y = hy ? r.readCoordPrecise() : 0.0;
          const z = hz ? r.readCoordPrecise() : 0.0;
          return [x, y, z];
        };
      }
      const bc = this.bit_count;
      if (bc !== null && bc !== 0) {
        if (bc >= 32) return (r) => { const a = dNoscale(r), b = dNoscale(r), c = dNoscale(r); return [a, b, c]; };
        const n = bc;
        return (r) => { const a = r.readAngle(n), b = r.readAngle(n), c = r.readAngle(n); return [a, b, c]; };
      }
      return (r) => {
        const rx = r.readBit(), ry = r.readBit(), rz = r.readBit();
        const x = rx ? r.readBitCoord() : 0.0;
        const y = ry ? r.readBitCoord() : 0.0;
        const z = rz ? r.readBitCoord() : 0.0;
        return [x, y, z];
      };
    }
    findDecoder() {
      const base = this.ftype ? this.ftype.base : this.var_type;
      if (base === 'float32') return this._floatDecoder();
      if (base === 'CNetworkedQuantizedFloat') return this._quantizedDecoder();
      if (base === 'uint64') return this.encoder === 'fixed64' ? dFixed64 : dUVarint64;
      if (base === 'Vector' || base === 'VectorWS') return this._vectorDecoder(3);
      if (base === 'Vector2D') return this._vectorDecoder(2);
      if (base === 'Vector4D' || base === 'Quaternion') return this._vectorDecoder(4);
      if (base === 'CTransform') return this._vectorDecoder(6);
      if (base === 'CStrongHandle') return this.encoder === 'fixed64' ? dFixed64 : dUVarint64;
      if (base === 'QAngle') return this._qangleDecoder();
      if (NAME_DECODERS.has(this.var_name)) return NAME_DECODERS.get(this.var_name);
      if (SIMPLE_DECODERS.has(base)) return SIMPLE_DECODERS.get(base);
      return dUVarint;
    }
    findDecoderByGeneric() {
      const g = this.ftype ? this.ftype.generic : null;
      if (g === null) return dUVarint;
      const proxy = new Field({
        var_name: this.var_name, var_type: g.toString(), send_node: this.send_node,
        serializer_name: '', serializer_version: 0, encoder: this.encoder,
        encode_flags: this.encode_flags, bit_count: this.bit_count,
        low_value: this.low_value, high_value: this.high_value,
      });
      proxy.ftype = g;
      return proxy.findDecoder();
    }
    setModel(model) {
      this.model = model;
      if (model === MODEL_FIXED_ARRAY) this.decoder = this.findDecoder();
      else if (model === MODEL_FIXED_TABLE) {
        if (!this.poly_types.length) this.base_decoder = dBool;
        else {
          const types = this.poly_types, pid = this.poly_id;
          this.base_decoder = (r) => {
            if (r.readBit()) {
              const idx = r.readUBitVar();
              const ser = (idx >= 0 && idx < types.length) ? types[idx] : null;
              return new PolyVal(pid, ser);
            }
            return new PolyVal(pid, null);
          };
        }
      } else if (model === MODEL_VARIABLE_ARRAY) {
        this.base_decoder = dUVarint;
        this.child_decoder = this.findDecoderByGeneric();
      } else if (model === MODEL_VARIABLE_TABLE) {
        this.base_decoder = dUVarint;
      } else this.decoder = this.findDecoder();
    }
    // Возвращает декодер; признак коллекции кладёт в RES_COLL.
    resolve(path, off, last, pos, poly) {
      // path: FP_BUF, off: смещение пути, last: индекс последнего элемента
      const m = this.model;
      if (m === MODEL_FIXED_ARRAY) { RES_COLL = false; return this.decoder; }
      if (m === MODEL_FIXED_TABLE) {
        if (last === pos - 1) { RES_COLL = false; return this.base_decoder; }
        let ser = this.serializer;
        if (this.poly_id >= 0 && poly !== null && this.poly_id < poly.length) ser = poly[this.poly_id];
        if (ser === null) { RES_COLL = false; return null; }
        return ser.resolve(path, off, last, pos, poly);
      }
      if (m === MODEL_VARIABLE_ARRAY) {
        if (last === pos) { RES_COLL = false; return this.child_decoder; }
        RES_COLL = true; return this.base_decoder;
      }
      if (m === MODEL_VARIABLE_TABLE) {
        if (last >= pos + 1 && this.serializer !== null) return this.serializer.resolve(path, off, last, pos + 1, poly);
        RES_COLL = true; return this.base_decoder;
      }
      RES_COLL = false; return this.decoder;
    }
    nameForPath(path, off, last, pos, poly, out) {
      out.push(this.name || this.var_name);
      const m = this.model;
      if (m === MODEL_FIXED_ARRAY) {
        if (last === pos) out.push(pad4(pathAt(path, off, last, pos)));
      } else if (m === MODEL_FIXED_TABLE) {
        if (last >= pos) {
          let ser = this.serializer;
          if (this.poly_id >= 0 && poly !== null && this.poly_id < poly.length) ser = poly[this.poly_id];
          if (ser !== null) ser.nameForPath(path, off, last, pos, poly, out);
        }
      } else if (m === MODEL_VARIABLE_ARRAY) {
        if (last === pos) out.push(pad4(pathAt(path, off, last, pos)));
      } else if (m === MODEL_VARIABLE_TABLE) {
        if (last !== pos - 1) {
          out.push(pad4(pathAt(path, off, last, pos)));
          if (last !== pos && this.serializer !== null) this.serializer.nameForPath(path, off, last, pos + 1, poly, out);
        }
      }
    }
  }
  let RES_COLL = false;
  // path[pos] с питоновской семантикой отрицательных индексов
  function pathAt(path, off, last, pos) {
    const n = last + 1;
    let i = pos;
    if (i < 0) i += n;
    if (i < 0 || i >= n) throw new PyError('IndexError', 'tuple index out of range');
    return path[off + i];
  }

  class Serializer {
    constructor(name, version) { this.name = name; this.version = version; this.fields = []; }
    add(f) { this.fields.push(f); }
    resolve(path, off, last, pos, poly) {
      const idx = pathAt(path, off, last, pos);
      if (idx < 0 || idx >= this.fields.length) { RES_COLL = false; return null; }
      return this.fields[idx].resolve(path, off, last, pos + 1, poly);
    }
    nameForPath(path, off, last, pos, poly, out) {
      const idx = pos < last + 1 ? pathAt(path, off, last, pos) : -1;
      if (idx < 0 || idx >= this.fields.length) { out.push('?'); return; }
      this.fields[idx].nameForPath(path, off, last, pos + 1, poly, out);
    }
    maxPolyId() {
      let best = -1;
      const seen = new Set();
      const walk = (s) => {
        if (s === null || s === undefined || seen.has(s)) return;
        seen.add(s);
        for (const f of s.fields) {
          if (f.poly_id > best) best = f.poly_id;
          walk(f.serializer);
          for (const pt of f.poly_types) walk(pt);
        }
      };
      walk(this);
      return best;
    }
  }

  function resolveNameCollisions(serializers) {
    const renamed = new Set();
    for (const s of serializers) {
      const byName = new Map();
      for (const f of s.fields) {
        const prev = byName.get(f.name);
        if (prev !== undefined && prev !== f && prev.send_node !== f.send_node) {
          if (prev.send_node) renamed.add(prev);
          if (f.send_node) renamed.add(f);
        }
        byName.set(f.name, f);
      }
    }
    for (const f of renamed) f.name = `${f.send_node}.${f.var_name}`;
    return renamed.size;
  }

  class SendTables {
    constructor() {
      this.serializers = new Map();
      this.classes_by_id = new Map();
      this.classes_by_name = new Map();
      this.class_id_bits = 0;
      this.next_poly_id = 0;
    }
    parseSendTables(raw) {
      const r = BitReader.of(raw);
      const size = r.readUVarint();
      const body = size ? r.readBytes(size) : raw;
      const msg = pparse(body);
      const symbols = (msg.get(2) || []).filter(isBytes).map(utf8);
      const rawFields = getMsgs(msg, 3);
      const sym = (i) => {
        if (i === null || i === undefined) return '';
        if (isBytes(i)) throw new PyError('TypeError', "'<' not supported between instances of 'bytes' and 'int'");
        i = toNum(i);
        if (i < 0 || i >= symbols.length) return '';
        return symbols[i];
      };
      const built = new Map();
      const typeCache = new Map();
      const created = [];
      for (const sMsg of getMsgs(msg, 1)) {
        const sName = sym(getInt(sMsg, 1));
        const sVer = getInt(sMsg, 2);
        const ser = new Serializer(sName, sVer);
        created.push(ser);
        const idxs = [];
        for (const v of (sMsg.get(3) || [])) {
          if (typeof v === 'number' || typeof v === 'bigint') idxs.push(toNum(v));
          else if (isBytes(v)) for (const x of packedInt32s(v)) idxs.push(x);
        }
        for (const i of idxs) {
          if (built.has(i)) { ser.add(built.get(i)); continue; }
          if (i < 0 || i >= rawFields.length) continue;
          const fm = rawFields[i];
          const f = new Field({
            var_name: sym(pone(fm, 2)),
            var_type: sym(pone(fm, 1)),
            send_node: sym(pone(fm, 9)),
            serializer_name: sym(pone(fm, 7)),
            serializer_version: getInt(fm, 8),
            encoder: sym(pone(fm, 10)),
            encode_flags: fm.has(6) ? getInt32(fm, 6) : null,
            bit_count: fm.has(3) ? getInt32(fm, 3) : null,
            low_value: fm.has(4) ? getFloat(fm, 4) : null,
            high_value: fm.has(5) ? getFloat(fm, 5) : null,
          });
          if (f.send_node === '(root)') f.send_node = '';
          f.name = f.var_name;
          const polys = getMsgs(fm, 11);
          if (polys.length) {
            f.poly_types = [this.serializers.get(f.serializer_name) || null];
            for (const pt of polys) f.poly_types.push(this.serializers.get(sym(pone(pt, 1))) || null);
          }
          if (!typeCache.has(f.var_type)) typeCache.set(f.var_type, parseFieldType(f.var_type));
          f.ftype = typeCache.get(f.var_type);
          if (f.serializer_name) f.serializer = this.serializers.get(f.serializer_name) || null;
          if (f.var_name === 'm_flSimulationTime' || f.var_name === 'm_flAnimTime') f.encoder = 'simtime';
          if (f.serializer !== null || f.poly_types.length) {
            if (f.ftype.pointer || POINTER_TYPES.has(f.ftype.base) || f.poly_types.length) {
              if (f.poly_types.length) { f.poly_id = this.next_poly_id; this.next_poly_id++; }
              f.setModel(MODEL_FIXED_TABLE);
            } else f.setModel(MODEL_VARIABLE_TABLE);
          } else if (f.ftype.count > 0 && f.ftype.base !== 'char') f.setModel(MODEL_FIXED_ARRAY);
          else if (f.ftype.base === 'CUtlVector' || f.ftype.base === 'CNetworkUtlVectorBase') f.setModel(MODEL_VARIABLE_ARRAY);
          else f.setModel(MODEL_SIMPLE);
          built.set(i, f);
          ser.add(f);
        }
        this.serializers.set(ser.name, ser);
        const cls = this.classes_by_name.get(ser.name);
        if (cls !== undefined) cls.serializer = ser;
      }
      resolveNameCollisions(created);
    }
    parseClassInfo(msg) {
      for (const c of getMsgs(msg, 1)) {
        const cid = toNum(getInt(c, 1));
        const name = getStr(c, 2);
        const ser = this.serializers.get(name) || null;
        const entry = { id: cid, name, serializer: ser, poly_count: ser ? ser.maxPolyId() + 1 : 0, cache: null };
        this.classes_by_id.set(cid, entry);
        this.classes_by_name.set(name, entry);
      }
    }
    setMaxClasses(mc) {
      mc = toNum(mc);
      if (mc > 0) this.class_id_bits = Math.trunc(Math.log(mc) / Math.log(2)) + 1;
    }
  }

  // ===========================================================================
  // stringtables.py
  // ===========================================================================
  const INTERESTING = new Set(['userinfo', 'instancebaseline', 'modelprecache']);
  function pyIntStrict(s) { const v = pyInt(s); return v; }

  function parseTableData(buf, numUpdates, meta) {
    const out = [];
    if (!buf || buf.length === 0) return out;
    const r = BitReader.of(buf);
    let index = -1;
    const history = [];
    numUpdates = toNum(numUpdates);
    for (let u = 0; u < numUpdates; u++) {
      let key = '';
      let value = new Uint8Array(0);
      try {
        if (r.readBit()) index += 1;
        else index = r.readUVarint() + 1;
        if (r.readBit()) {
          if (r.readBit()) {
            const pos = r.readBits(5), size = r.readBits(5);
            if (pos >= history.length) key = r.readCString();
            else {
              const s = history[pos];
              const cps = Array.from(s);
              if (size > cps.length) key = s + r.readCString();
              else key = cps.slice(0, size).join('') + r.readCString();
            }
          } else key = r.readCString();
          history.push(key);
          if (history.length > 32) history.shift();
        }
        if (r.readBit()) {
          let compressed = false;
          let bitSize;
          if (meta.user_data_fixed_size) bitSize = toNum(meta.user_data_size);
          else {
            if (intAnd(meta.flags, 1)) compressed = r.readBit() === 1;
            if (meta.using_varint_bitcounts) bitSize = r.readUBitVar() * 8;
            else bitSize = r.readBits(17) * 8;
          }
          const nbytes = Math.floor(bitSize / 8);
          if (nbytes < 0 || nbytes > buf.length + 64) break;
          value = r.readBytes(nbytes);
          const rem = ((bitSize % 8) + 8) % 8;
          if (rem) r.readBits(rem);
          if (compressed) {
            try { value = snappyDecompress(value); }
            catch (e) { if (e instanceof SnappyError) value = new Uint8Array(0); else throw e; }
          }
        }
      } catch (e) {
        break;
      }
      out.push({ index, key, value });
    }
    return out;
  }

  class StringTables {
    constructor() {
      this.by_id = [];
      this.by_name = new Map();
      this.baselines = new Map();       // class_id -> padded bytes {buf,len}
      this.userinfo_raw = new Map();
      this.warnings = [];
    }
    onCreate(msg) {
      const name = getStr(msg, 1);
      const meta = {
        name,
        user_data_fixed_size: getBool(msg, 3),
        user_data_size: getInt(msg, 5),
        user_data_size_bits: getInt(msg, 5),
        flags: getInt(msg, 6),
        using_varint_bitcounts: getBool(msg, 10),
        keys: new Map(),
      };
      this.by_id.push(meta);
      this.by_name.set(name, meta);
      if (!INTERESTING.has(name)) return meta;
      let data = getBytes(msg, 7);
      if (getBool(msg, 9) && data.length) {
        try { data = snappyDecompress(data); }
        catch (e) {
          if (e instanceof SnappyError) { this.warnings.push(`таблица ${name}: не распаковалась (${e.message})`); return meta; }
          throw e;
        }
      }
      const items = parseTableData(data, getInt(msg, 2), meta);
      this._apply(meta, items);
      return meta;
    }
    onUpdate(msg) {
      const tid = toNum(getInt(msg, 1));
      if (tid < 0 || tid >= this.by_id.length) return;
      const meta = this.by_id[tid];
      if (!INTERESTING.has(meta.name)) return;
      const data = getBytes(msg, 3);
      const items = parseTableData(data, getInt(msg, 2), meta);
      this._apply(meta, items);
    }
    _apply(meta, items) {
      for (const it of items) {
        if (it.key) meta.keys.set(it.index, it.key);
        if (meta.name === 'instancebaseline') {
          let k = it.key;
          if (!k) { k = meta.keys.get(it.index); if (k === undefined) k = ''; }
          if (!k || /^\d+:\d+$/.test(k) || /^\d+:\d+\n$/.test(k)) continue;
          const cid = pyInt(k);
          if (cid === null) continue;
          if (it.value.length) this.baselines.set(toNum(cid), { buf: padded(it.value), len: it.value.length });
        } else if (meta.name === 'userinfo') {
          if (it.value.length) this.userinfo_raw.set(it.index, it.value.slice());
        }
      }
    }
  }

  // ===========================================================================
  // entities.py
  // ===========================================================================
  const WANTED_LEAVES = new Set([
    'm_cellX', 'm_cellY', 'm_cellZ', 'm_vecX', 'm_vecY', 'm_vecZ',
    'm_iHealth', 'm_ArmorValue', 'm_iTeamNum', 'm_lifeState', 'm_vecVelocity',
    'm_angEyeAngles', 'm_szLastPlaceName', 'm_fFlags',
    'm_bIsScoped', 'm_bIsWalking', 'm_bIsDefusing', 'm_flFlashDuration',
    'm_bInBombZone', 'm_bInBuyZone', 'm_bSilencerOn', 'm_zoomLevel',
    'm_steamID', 'm_iszPlayerName', 'm_hPlayerPawn', 'm_hPawn',
    'm_bPawnIsAlive', 'm_iPawnHealth', 'm_iConnected', 'm_iScore', 'm_iMVPs',
    'm_iAccount', 'm_unCurrentEquipmentValue', 'm_unRoundStartEquipmentValue',
    'm_unFreezetimeEndEquipmentValue', 'm_iStartAccount', 'm_iCashSpentThisRound',
    'm_hActiveWeapon', 'm_iItemDefinitionIndex', 'm_hOwnerEntity', 'm_iClip1',
    'm_totalRoundsPlayed', 'm_bWarmupPeriod', 'm_gamePhase', 'm_bFreezePeriod',
    'm_bBombPlanted', 'm_bBombDefused', 'm_eRoundWinReason',
    // счётчики раундов: в новых демках CS2 нет событий round_start/round_end
    'm_nRoundStartCount', 'm_nRoundEndCount', 'm_iRoundEndWinnerTeam',
    'm_eRoundEndReason',
  ]);
  const PLAYER_CONTROLLER = 'CCSPlayerController';
  const PLAYER_PAWN_CLASSES = new Set(['CCSPlayerPawn', 'CCSObserverPawn']);
  const GAMERULES = 'CCSGameRulesProxy';
  // Кто выиграл раунд по причине окончания (коды CS2): 2 — T, 3 — CT.
  const WIN_REASON_TO_WINNER = new Map([[1, 2], [4, 3], [5, 3], [6, 3], [7, 3], [8, 3], [9, 2], [11, 3],
    [12, 3], [13, 2], [14, 3], [17, 3], [18, 2], [19, 3], [20, 3]]);
  const TEAM_CLASS = 'CCSTeam';
  const WANTED_EXTRA = new Set(['CAK47', 'CDEagle', 'CC4', 'CKnife', 'CCSWeaponBase',
    'CCSWeaponBaseGun', 'CMolotovProjectile', 'CSmokeGrenadeProjectile',
    'CFlashbangProjectile', 'CHEGrenadeProjectile', 'CDecoyProjectile', 'CInferno']);
  function wantedClass(name) {
    if (name === PLAYER_CONTROLLER || PLAYER_PAWN_CLASSES.has(name)) return true;
    if (name === GAMERULES || name === TEAM_CLASS) return true;
    return name.startsWith('CWeapon') || WANTED_EXTRA.has(name);
  }

  class Entity {
    constructor(index, serial, cls, track) {
      this.index = index;
      this.serial = serial;
      this.class_id = cls.id;
      this.class_name = cls.name;
      this.serializer = cls.serializer || null;
      this.state = new Map();
      const pc = Math.max(cls.poly_count || 0, 0);
      this.poly = new Array(pc).fill(null);
      this.active = true;
      this.track = track;
      this.suf = null;        // кэш find_suffix: leaf -> ключ
      this.sufScanned = null; // leaf -> сколько ключей уже просмотрено
      this.keyList = [];      // ключи state в порядке вставки
    }
    setState(k, v) {
      const st = this.state;
      if (!st.has(k)) this.keyList.push(k);
      st.set(k, v);
    }
    get(names, def) {
      for (const n of names) if (this.state.has(n)) return this.state.get(n);
      return def;
    }
    findSuffix(leaf, def) {
      const st = this.state;
      const v = st.get(leaf);
      if (v !== undefined && v !== null) return v;
      if (this.suf === null) { this.suf = new Map(); this.sufScanned = new Map(); }
      const known = this.suf.get(leaf);
      if (known !== undefined) return st.get(known);
      const keys = this.keyList;
      let from = this.sufScanned.get(leaf) || 0;
      const tail = '.' + leaf;
      for (let i = from; i < keys.length; i++) {
        if (keys[i].endsWith(tail)) { this.suf.set(leaf, keys[i]); return st.get(keys[i]); }
      }
      this.sufScanned.set(leaf, keys.length);
      return def;
    }
  }

  const MAX_RUN_SPEED = 320.0;
  function coordFromCell(cell, offset) { return cell * 512 - 16384 + offset; }

  class EntityTracker {
    constructor(tables, tickStride) {
      this.tables = tables;
      this.stride = Math.max(1, tickStride);
      this.entities = new Map();
      this.pathCaches = new Map();  // cid -> корень префиксного дерева
      this.cachedPaths = 0;
      this.full_packets_seen = 0;
      this.snapshots = [];
      this._last_snapshot_tick = -1e9;
      this.errors = 0;
      this.error_examples = [];
      this.packets = 0;
      this.entity_updates = 0;
      this.controllers = new Map();
      this.pawn_to_steamid = new Map();
      this.steamid_names = new Map();
      this.economy = new Map();
      this._pawn_equip = new Map();
      this._last_pos = new Map();
      this.tickrate = 64.0;
      this.baselines = new Map();
      // События из состояния правил матча: [тик, имя, данные]
      this.rules_events = [];
      this._rules_idx = null;
      this._c4_idx = null;
      this._c4_owner = null;
      this._rules_prev = null;
      this._nameParts = [];
    }

    onPacketEntities(tick, msg) {
      const data = getBytes(msg, 7);
      if (!data.length) return;
      const updates = toNum(getInt(msg, 2));
      const isDelta = getBool(msg, 3);
      const pvsBits = getInt(msg, 16);
      if (!isDelta) {
        if (this.full_packets_seen > 0) return;
        this.full_packets_seen += 1;
      }
      this.packets += 1;
      const r = BitReader.of(data);
      let index = -1;
      const cidBits = this.tables.class_id_bits || 9;
      try {
        for (let u = 0; u < updates; u++) {
          index = index + r.readUBitVar() + 1;
          const cmd = r.readBits(2);
          if (!(cmd & 1)) {
            if (cmd & 2) {
              const classId = r.readBits(cidBits);
              const serial = r.readBits(17);
              r.readUVarint();
              const cls = this.tables.classes_by_id.get(classId);
              if (cls === undefined) throw new PyError('ValueError', `неизвестный класс ${classId}`);
              const ent = new Entity(index, serial, cls, wantedClass(cls.name));
              this.entities.set(index, ent);
              if (cls.name === GAMERULES) this._rules_idx = index;
              else if (cls.name === 'CC4') this._c4_idx = index;
              const bl = this.baselines.get(classId);
              if (bl !== undefined && bl.len) {
                try { this._readFields(new BitReader(bl.buf, bl.len), ent); } catch (e) { /* baseline в своём буфере */ }
              }
              this._readFields(r, ent);
            } else {
              if (pvsBits > 0 && (r.readBits(2) & 1)) continue;
              const ent = this.entities.get(index);
              if (ent === undefined) throw new PyError('ValueError', `обновление несуществующей сущности ${index}`);
              ent.active = true;
              this._readFields(r, ent);
            }
          } else {
            const ent = this.entities.get(index);
            if (ent === undefined) continue;
            if (cmd & 2) { ent.active = false; this.entities.delete(index); }
            else ent.active = false;
          }
          this.entity_updates += 1;
        }
      } catch (e) {
        this.errors += 1;
        if (this.error_examples.length < 5) this.error_examples.push(`тик ${tick}: ${pyErrName(e)}: ${e.message}`);
      }
      this._watchRules(tick);
      this._maybeSnapshot(tick);
    }

    // Новые демки CS2 не содержат round_start, round_end и ряда других
    // событий. Раунды видны по счётчикам в сущности правил матча.
    _watchRules(tick) {
      const c4 = this._c4_idx !== null ? this.entities.get(this._c4_idx) : undefined;
      if (c4 !== undefined && c4.class_name === 'CC4') {
        const h = pyInt(c4.findSuffix('m_hOwnerEntity', null));
        if (h !== null && h !== -1 && h !== 0xFFFFFFFF && intAnd(h, 0x3FFF) !== 0x3FFF) {
          const sid = this.pawn_to_steamid.get(intAnd(h, 0x3FFF));
          if (sid) this._c4_owner = sid;
        }
      }
      const rules = this._rules_idx !== null ? this.entities.get(this._rules_idx) : undefined;
      if (rules === undefined || rules.class_name !== GAMERULES) return;
      const f = (k, d) => { const v = rules.findSuffix(k, d === undefined ? null : d); return v === undefined ? null : v; };
      const num = (v) => (v === null ? null : (typeof v === 'bigint' ? Number(v) : v));
      const cur = {
        start: num(f('m_nRoundStartCount')),
        end: num(f('m_nRoundEndCount')),
        freeze: !!f('m_bFreezePeriod', false),
        warmup: !!f('m_bWarmupPeriod', false),
        planted: !!f('m_bBombPlanted', false),
      };
      const prev = this._rules_prev;
      this._rules_prev = cur;
      const ev = this.rules_events;
      if (prev === null) {
        if (cur.start !== null && !cur.warmup) ev.push([tick, 'round_start', new Map([['_initial', true]])]);
        return;
      }
      if (cur.start !== null && cur.start !== prev.start) ev.push([tick, 'round_start', new Map()]);
      if (cur.end !== null && prev.end !== null && cur.end !== prev.end) {
        let reason = num(f('m_eRoundEndReason'));
        if (typeof reason !== 'number' || reason <= 0) reason = num(f('m_eRoundWinReason'));
        let winner = num(f('m_iRoundEndWinnerTeam'));
        if (winner !== 2 && winner !== 3) winner = WIN_REASON_TO_WINNER.has(reason) ? WIN_REASON_TO_WINNER.get(reason) : null;
        ev.push([tick, 'round_end', new Map([['winner', winner], ['reason', reason]])]);
      }
      if (prev.freeze && !cur.freeze) ev.push([tick, 'round_freeze_end', new Map()]);
      if (cur.planted && !prev.planted) ev.push([tick, 'bomb_planted', new Map([['_steamid', this._c4_owner]])]);
    }

    _resolveHit(ent, ser, off, last) {
      RES_COLL = false;
      const decoder = ser.resolve(FP_BUF, off, last, 0, ent.poly);
      const isColl = RES_COLL;
      if (decoder === null) {
        const parts = [];
        for (let i = 0; i <= last; i++) parts.push(FP_BUF[off + i]);
        throw new PyError('ValueError', `нет декодера для пути (${parts.join(', ')}${parts.length === 1 ? ',' : ''}) в классе ${ent.class_name}`);
      }
      let store = null;
      if (ent.track) {
        const out = [];
        ser.nameForPath(FP_BUF, off, last, 0, ent.poly, out);
        const full = out.join('.');
        const pieces = full.split('.');
        for (const p of pieces) if (WANTED_LEAVES.has(p)) { store = full; break; }
      }
      return { dec: decoder, coll: isColl, store };
    }

    _readFields(r, ent) {
      const ser = ent.serializer;
      if (ser === null) throw new PyError('ValueError', `класс ${ent.class_name} без сериализатора`);
      const n = readFieldPaths(r);
      const cid = ent.class_id;
      const noPoly = ent.poly.length === 0;
      let root = this.pathCaches.get(cid);
      if (root === undefined) { root = { kids: [], hit: null, big: null }; this.pathCaches.set(cid, root); }
      const poly = ent.poly;
      for (let k = 0; k < n; k++) {
        const off = k * 8;
        const len = FP_BUF[off + 7];
        const last = len - 1;
        let hit = null;
        let node = null;
        if (noPoly) {
          node = root;
          for (let i = 0; i < len; i++) {
            const c = FP_BUF[off + i];
            let nx;
            if (c >= 0 && c < 65536) {
              nx = node.kids[c];
              if (nx === undefined) { nx = { kids: [], hit: null, big: null }; node.kids[c] = nx; }
            } else {
              if (node.big === null) node.big = new Map();
              nx = node.big.get(c);
              if (nx === undefined) { nx = { kids: [], hit: null, big: null }; node.big.set(c, nx); }
            }
            node = nx;
          }
          // пустой путь хранится в самом корне с отдельным флагом
          hit = len === 0 ? root.emptyHit || null : node.hit;
        }
        if (hit === null) {
          hit = this._resolveHit(ent, ser, off, last);
          if (noPoly) {
            if (len === 0) root.emptyHit = hit; else node.hit = hit;
            this.cachedPaths++;
          }
        }
        const val = hit.dec(r);
        if (val instanceof PolyVal) {
          const pid = val.pid;
          if (pid >= 0 && pid < poly.length) poly[pid] = val.ser;
          if (hit.store !== null && !hit.coll) ent.setState(hit.store, val.ser !== null);
          continue;
        }
        if (hit.store !== null && !hit.coll) ent.setState(hit.store, val);
      }
    }

    _maybeSnapshot(tick) {
      if (tick - this._last_snapshot_tick < this.stride) return;
      this._last_snapshot_tick = tick;

      for (const e of this.entities.values()) {
        if (e.class_name !== PLAYER_CONTROLLER) continue;
        let sidRaw = e.findSuffix('m_steamID', 0);
        if (!pyTruthy(sidRaw)) sidRaw = 0;
        const sidInt = pyInt(sidRaw);
        const sid = pyTruthy(sidInt) ? String(sidInt) : '';
        if (!sid) continue;
        let nm = e.findSuffix('m_iszPlayerName', '');
        const name = pyTruthy(nm) ? pyStr(nm) : '';
        let ph = e.findSuffix('m_hPlayerPawn', 0);
        if (!pyTruthy(ph)) ph = 0;
        const pawn = intAnd(pyInt(ph), 0x3FFF);
        let tm = e.findSuffix('m_iTeamNum', 0);
        if (!pyTruthy(tm)) tm = 0;
        this.controllers.set(e.index, { entity: e.index, steamid: sid, name, pawn, team: toNum(pyInt(tm)) });
        if (pawn) this.pawn_to_steamid.set(pawn, sid);
        if (name) this.steamid_names.set(sid, name);

        let money = e.state.get('m_pInGameMoneyServices.m_iAccount');
        if (money === undefined || money === null) {
          money = e.findSuffix('m_iAccount', undefined);
        }
        const equip = this._pawn_equip.get(sid);
        if ((money !== undefined && money !== null) || equip !== undefined) {
          let hist = this.economy.get(sid);
          if (hist === undefined) { hist = []; this.economy.set(sid, hist); }
          const mv = toNum(pyInt(pyTruthy(money) ? money : 0));
          const ev = toNum(pyInt(pyTruthy(equip) ? equip : 0));
          const lastRec = hist.length ? hist[hist.length - 1] : null;
          if (lastRec === null || lastRec[1] !== mv || lastRec[2] !== ev) hist.push([tick, mv, ev]);
        }
      }

      const frame = [];
      for (const e of this.entities.values()) {
        if (!PLAYER_PAWN_CLASSES.has(e.class_name)) continue;
        const st = e.state;
        const cx = e.get(['CBodyComponent.m_cellX', 'm_cellX'], null);
        const cy = e.get(['CBodyComponent.m_cellY', 'm_cellY'], null);
        const cz = e.get(['CBodyComponent.m_cellZ', 'm_cellZ'], null);
        const ox = e.get(['CBodyComponent.m_vecX', 'm_vecX'], null);
        const oy = e.get(['CBodyComponent.m_vecY', 'm_vecY'], null);
        const oz = e.get(['CBodyComponent.m_vecZ', 'm_vecZ'], null);
        if (cx === null || cy === null || ox === null || oy === null) continue;
        const x = coordFromCell(toNum(pyInt(cx)), pyFloat(ox));
        const y = coordFromCell(toNum(pyInt(cy)), pyFloat(oy));
        const z = (cz !== null && oz !== null) ? coordFromCell(toNum(pyInt(cz)), pyFloat(oz)) : 0.0;

        const ang = e.findSuffix('m_angEyeAngles', null);
        let yaw = 0.0;
        if (Array.isArray(ang) && ang.length >= 2) yaw = pyFloat(ang[1]);

        let hp = e.findSuffix('m_iHealth', 0);
        if (!pyTruthy(hp)) hp = 0;
        const life = e.findSuffix('m_lifeState', 0);
        const hpInt = toNum(pyInt(hp));
        const alive = (life == 0) && hpInt > 0;   // eslint-disable-line eqeqeq
        let tm = e.findSuffix('m_iTeamNum', 0);
        if (!pyTruthy(tm)) tm = 0;
        const team = toNum(pyInt(tm));
        let place = e.findSuffix('m_szLastPlaceName', '');
        if (!pyTruthy(place)) place = '';

        let speed = null;
        const vel = st.get('m_vecVelocity');
        if (Array.isArray(vel) && vel.length >= 2) {
          speed = Math.sqrt(vel[0] * vel[0] + vel[1] * vel[1]);
        } else {
          const vx = st.get('m_vecVelocity.m_vecX');
          const vy = st.get('m_vecVelocity.m_vecY');
          if (vx !== undefined && vx !== null && vy !== undefined && vy !== null) {
            const fx = pyFloat(vx), fy = pyFloat(vy);
            speed = Math.sqrt(fx * fx + fy * fy);
          }
        }
        if (!speed) {
          const prev = this._last_pos.get(e.index);
          if (prev !== undefined) {
            const dt = (tick - prev[0]) / this.tickrate;
            if (0 < dt && dt <= 0.3) {
              const dx = x - prev[1], dy = y - prev[2];
              const est = Math.sqrt(dx * dx + dy * dy) / dt;
              speed = est <= MAX_RUN_SPEED ? est : null;
            }
          }
        }
        this._last_pos.set(e.index, [tick, x, y]);

        const sidForPawn = this.pawn_to_steamid.get(e.index);
        if (sidForPawn) {
          const eq = e.get(['m_unFreezetimeEndEquipmentValue', 'm_unRoundStartEquipmentValue', 'm_unCurrentEquipmentValue'], null);
          if (eq !== null) this._pawn_equip.set(sidForPawn, toNum(pyInt(eq)));
        }
        let flash = e.findSuffix('m_flFlashDuration', 0.0);
        flash = pyTruthy(flash) ? pyFloat(flash) : 0.0;
        frame.push({
          index: e.index,
          x: pyRound(x, 1), y: pyRound(y, 1), z: pyRound(z, 1),
          yaw: pyRound(yaw, 1), health: hpInt, alive, team,
          place: pyStr(place),
          speed: speed !== null ? pyRound(speed, 1) : null,
          scoped: pyTruthy(e.findSuffix('m_bIsScoped', false)),
          walking: pyTruthy(e.findSuffix('m_bIsWalking', false)),
          flash,
        });
      }
      if (frame.length) this.snapshots.push([tick, frame]);
    }

    diagnostics() {
      const total = Math.max(this.packets, 1);
      return {
        packets: this.packets,
        entity_updates: this.entity_updates,
        decode_errors: this.errors,
        error_rate: pyRound(this.errors / total, 4),
        snapshots: this.snapshots.length,
        entities_alive: this.entities.size,
        cached_paths: this.cachedPaths,
        examples: this.error_examples.slice(),
        controllers: this.controllers.size,
        pawn_links: this.pawn_to_steamid.size,
      };
    }
  }

  // ===========================================================================
  // demofile.py
  // ===========================================================================
  const MAGIC = [0x50, 0x42, 0x44, 0x45, 0x4d, 0x53, 0x32, 0x00]; // PBDEMS2\0
  function isDemo(u8) {
    if (!u8 || u8.length < 8) return false;
    for (let i = 0; i < 8; i++) if (u8[i] !== MAGIC[i]) return false;
    return true;
  }
  const MISSING = {};
  function eventValue(kv, ktype) {
    if (ktype == 9) return getInt(kv, 5, -1);   // eslint-disable-line eqeqeq
    if (ktype == 8) {                            // eslint-disable-line eqeqeq
      const raw = getUint(kv, 4);
      return pyTruthy(raw) ? asInt32(raw) : -1;
    }
    if (kv.has(2)) return getStr(kv, 2);
    if (kv.has(3)) return getFloat(kv, 3);
    if (kv.has(7)) return getBool(kv, 7);
    if (kv.has(8)) return getUint(kv, 8);
    for (const f of [4, 5, 6]) if (kv.has(f)) return getInt32(kv, f);
    if (kv.has(9)) return utf16le(getBytes(kv, 9));
    if (ktype == 1) return '';                   // eslint-disable-line eqeqeq
    if (ktype == 2) return 0.0;                  // eslint-disable-line eqeqeq
    if (ktype == 6) return false;                // eslint-disable-line eqeqeq
    if (ktype == 3 || ktype == 4 || ktype == 5 || ktype == 7) return 0; // eslint-disable-line eqeqeq
    return MISSING;
  }
  class DemoError extends PyError { constructor(m) { super('DemoError', m); } }
  const STEAM_LO = 76561197960265728n, STEAM_HI = 76561202255233024n;

  const WANTED_EVENTS = new Set([
    'player_death', 'player_hurt', 'weapon_fire', 'player_blind',
    'round_start', 'round_end', 'round_freeze_end', 'round_officially_ended',
    'round_announce_match_start', 'round_announce_last_round_half',
    'bomb_planted', 'bomb_defused', 'bomb_exploded', 'bomb_begindefuse',
    'smokegrenade_detonate', 'smokegrenade_expired', 'flashbang_detonate',
    'hegrenade_detonate', 'molotov_detonate', 'inferno_startburn',
    'inferno_expire', 'decoy_detonate', 'decoy_started',
    'player_team', 'player_spawn', 'item_purchase', 'player_footstep',
    'cs_win_panel_match', 'begin_new_match', 'announce_phase_end',
  ]);

  class DemoReader {
    constructor(progress, withEntities, tickStride) {
      this.progress = progress || (() => {});
      this.with_entities = withEntities;
      this.tables = new SendTables();
      this.strings = new StringTables();
      this.tracker = withEntities ? new EntityTracker(this.tables, tickStride) : null;
      if (this.tracker) this.tracker.baselines = this.strings.baselines;
      this.header = { map_name: '', server_name: '', client_name: '', patch_version: 0, build_num: 0, demo_version: '' };
      this.tickrate = 64.0;
      this.events = [];
      this.players = new Map();
      this.userid_to_slot = new Map();
      this.last_tick = 0;
      this.warnings = [];
      this._event_descriptors = new Map();
      this.wanted_events = null;
      this._cur_tick = 0;
    }

    static _varint(buf, pos) {
      let val = 0, shift = 0;
      const n = buf.length;
      while (pos < n) {
        const b = buf[pos++];
        if (shift < 49) val += (b & 0x7f) * Math.pow(2, shift);
        else val = normBig(big(val) + (BigInt(b & 0x7f) << BigInt(shift)));
        if (!(b & 0x80)) return [val, pos];
        shift += 7;
        if (shift > 63) throw new DemoError('варинт команды слишком длинный');
      }
      throw new DemoError('варинт команды оборван');
    }

    async run(data, yieldFn) {
      this.progress(3.0, 'Файл прочитан');
      if (!isDemo(data)) throw new DemoError('Это не демка CS2: нет подписи PBDEMS2. Демки CS:GO (HL2DEMO) не поддерживаются.');
      let pos = 16;
      const n = data.length;
      const total = Math.max(n - pos, 1);
      let lastReport = -1;
      while (pos < n) {
        let cmd, tick, size;
        try {
          [cmd, pos] = DemoReader._varint(data, pos);
          [tick, pos] = DemoReader._varint(data, pos);
          [size, pos] = DemoReader._varint(data, pos);
        } catch (e) {
          if (e instanceof DemoError) { this.warnings.push('Поток команд оборван, читаю то, что успел'); break; }
          throw e;
        }
        const end = pos + toNum(size);
        if (end > n) { this.warnings.push(`Команда на тике ${tick} обрезана, файл неполный`); break; }
        let payload = data.subarray(pos, end);
        pos = end;
        let compressed;
        if (typeof cmd === 'bigint') { compressed = (cmd & 64n) !== 0n; cmd = normBig(cmd & ~64n); }
        else if (cmd < 0x80000000) { compressed = (cmd & 64) !== 0; cmd = cmd & ~64; }
        else { const bc = BigInt(cmd); compressed = (bc & 64n) !== 0n; cmd = normBig(bc & ~64n); }
        if (compressed) {
          try { payload = snappyDecompress(payload); }
          catch (e) {
            if (e instanceof SnappyError) { this.warnings.push(`Не распаковался пакет на тике ${tick}: ${e.message}`); continue; }
            throw e;
          }
        }
        if (tick == 0xFFFFFFFF || tick > 0x7FFFFFFF) tick = 0;   // eslint-disable-line eqeqeq
        tick = toNum(tick);
        if (tick > this.last_tick) this.last_tick = tick;
        const pct = 5 + 55 * (pos - 16) / total;
        const ipct = Math.trunc(pct);
        if (ipct !== lastReport && ipct % 5 === 0) { lastReport = ipct; this.progress(pct, 'Читаю демку'); }

        this._handle(cmd, tick, payload);
        if (cmd === 0) break;
        if (yieldFn) { const yp = yieldFn(); if (yp) await yp; }
      }
      for (const [slot, raw] of this.strings.userinfo_raw) this._ingestPlayerInfo(slot, raw);
      for (const w of this.strings.warnings) this.warnings.push(w);
      this.progress(62.0, 'Демка прочитана');
    }

    _handle(cmd, tick, payload) {
      this._cur_tick = tick;
      if (cmd === 1) this._readFileHeader(payload);
      else if (cmd === 7 || cmd === 8) this._readPacket(payload, tick);
      else if (cmd === 13) {
        const msg = pparse(payload);
        const st = getBytes(msg, 1);
        if (st.length) this._readDemoStringTables(st);
        const inner = getBytes(msg, 2);
        if (inner.length) this._readPacket(inner, tick);
      } else if (cmd === 6) this._readDemoStringTables(payload);
      else if (cmd === 4) {
        if (this.with_entities) {
          const raw = getBytes(pparse(payload), 1);
          if (raw.length) {
            try { this.tables.parseSendTables(raw); }
            catch (e) {
              this.warnings.push(`Не разобрались таблицы сериализаторов: ${e.message}. Позиции и радар будут недоступны.`);
              this.with_entities = false;
              this.tracker = null;
            }
          }
        }
      } else if (cmd === 5) {
        if (this.with_entities) {
          try { this.tables.parseClassInfo(pparse(payload)); }
          catch (e) { this.warnings.push(`Не разобрался список классов: ${e.message}`); }
        }
      }
    }

    _readFileHeader(payload) {
      const m = pparse(payload);
      this.header = {
        map_name: getStr(m, 5), server_name: getStr(m, 3), client_name: getStr(m, 4),
        patch_version: getInt(m, 2), build_num: getInt(m, 13), demo_version: getStr(m, 11),
      };
    }

    _readDemoStringTables(payload) {
      let msg;
      try { msg = pparse(payload); } catch (e) { if (e instanceof ProtoError) return; throw e; }
      for (const tbl of getMsgs(msg, 1)) {
        if (getStr(tbl, 1) !== 'userinfo') continue;
        const items = getMsgs(tbl, 2);
        for (let idx = 0; idx < items.length; idx++) {
          const raw = getBytes(items[idx], 2);
          if (!raw.length) continue;
          this._ingestPlayerInfo(idx, raw);
        }
      }
    }

    _ingestPlayerInfo(index, raw) {
      let pi;
      try { pi = pparse(raw); } catch (e) { if (e instanceof ProtoError) return; throw e; }
      const xuid = getUint(pi, 2);
      const sidAlt = getUint(pi, 4);
      let steamid = 0;
      for (const cand of [xuid, sidAlt]) {
        const c = big(cand);
        if (STEAM_LO <= c && c < STEAM_HI) { steamid = cand; break; }
      }
      const name = getStr(pi, 1);
      const userid = getInt(pi, 3);
      const fake = getBool(pi, 5);
      const hltv = getBool(pi, 6);
      if (!name && !pyTruthy(steamid)) return;
      const info = { index, name, steamid: pyTruthy(steamid) ? String(steamid) : '', userid, fakeplayer: fake, ishltv: hltv };
      const prev = this.players.get(index);
      if (prev && prev.steamid && !info.steamid) { prev.name = info.name || prev.name; return; }
      this.players.set(index, info);
      if (pyTruthy(userid)) this.userid_to_slot.set(userid, index);
    }

    _readPacket(payload, tick) {
      const msg = pparse(payload);
      const data = getBytes(msg, 3);
      if (!data.length) return;
      const br = BitReader.of(data);
      while (br.bitsLeft >= 8) {
        let mtype, size, body;
        try {
          mtype = br.readUBitVar();
          size = br.readUVarint();
          if (size > Math.floor(br.bitsLeft / 8) + 8) break;
          body = br.readBytes(size);
        } catch (e) { break; }
        if (!body.length && size) break;
        this._dispatchNet(mtype, body, tick);
      }
    }

    _dispatchNet(mtype, body, tick) {
      if (mtype === 207) this._readGameEvent(body, tick);
      else if (mtype === 205) this._readGameEventList(body);
      else if (mtype === 40) this._readServerInfo(body);
      else if (mtype === 4) {
        const m = pparse(body);
        const t = getInt(m, 1);
        if (0 < t && t < 0x7FFFFFFF) {
          this._cur_tick = toNum(t);
          if (this._cur_tick > this.last_tick) this.last_tick = this._cur_tick;
        }
      } else if (mtype === 55) {
        if (this.tracker !== null) this.tracker.onPacketEntities(this._cur_tick || tick, pparse(body));
      } else if (mtype === 44) {
        try { this.strings.onCreate(pparse(body)); }
        catch (e) { this.warnings.push(`Таблица строк не создалась: ${e.message}`); }
      } else if (mtype === 45) {
        try { this.strings.onUpdate(pparse(body)); }
        catch (e) { this.warnings.push(`Таблица строк не обновилась: ${e.message}`); }
      }
    }

    _readServerInfo(body) {
      const m = pparse(body);
      const interval = getFloat(m, 13);
      if (0.001 < interval && interval < 0.2) {
        this.tickrate = pyRound(1.0 / interval, 3);
        if (this.tracker !== null) this.tracker.tickrate = this.tickrate;
      }
      const mp = getStr(m, 15);
      if (mp && !this.header.map_name) this.header.map_name = mp;
      const mc = getInt(m, 11);
      if (mc > 0) this.tables.setMaxClasses(mc);
    }

    _readGameEventList(body) {
      const m = pparse(body);
      for (const desc of getMsgs(m, 1)) {
        const eid = toNum(getInt(desc, 1));
        const name = getStr(desc, 2);
        const keys = [];
        for (const k of getMsgs(desc, 3)) keys.push([getStr(k, 2), getInt(k, 1)]);
        this._event_descriptors.set(eid, [name, keys]);
      }
    }

    _readGameEvent(body, tick) {
      const m = pparse(body);
      const eid = toNum(getInt(m, 2));
      let name = getStr(m, 1);
      let keysDesc = [];
      const d = this._event_descriptors.get(eid);
      if (d !== undefined) { keysDesc = d[1]; name = name || d[0]; }
      if (!name) return;
      if (this.wanted_events !== null && !this.wanted_events.has(name)) return;
      const values = getMsgs(m, 3);
      const data = new Map();
      for (let i = 0; i < values.length; i++) {
        const kv = values[i];
        const ktype = getInt(kv, 1);
        const val = eventValue(kv, ktype);
        if (val === MISSING) continue;
        const kname = i < keysDesc.length ? keysDesc[i][0] : `key${i}`;
        data.set(kname, val);
      }
      const st = getInt(m, 4);
      const useTick = (0 < st && st < 0x7FFFFFFF) ? toNum(st) : (this._cur_tick || tick);
      this.events.push({ name, tick: useTick, data });
    }
  }

  // ===========================================================================
  // resolve.py
  // ===========================================================================
  const TEAM_T = 2, TEAM_CT = 3;
  function isNobody(v) {
    if (typeof v === 'bigint') return v < 0n || v >= 0xFFFFn;
    return v < 0 || v >= 0xFFFF;
  }
  function mapGet(m, k, def) {
    let v = m.get(k);
    if (v === undefined && typeof k === 'number') v = m.get(BigInt(k));
    return v === undefined ? def : v;
  }
  class Resolver {
    constructor(name, score, detail, fn, slots) { this.name = name; this.score = score; this.detail = detail; this._fn = fn; this.slots = slots; }
    steamid(raw) {
      if (raw === null || raw === undefined) return null;
      let v = pyInt(raw);
      if (v === null) return null;
      if (isNobody(v)) return null;
      v = toNum(v);
      const slot = this._fn(v);
      const pi = this.slots.get(slot);
      if (pi === undefined || !pi.steamid) return null;
      return pi.steamid;
    }
  }
  function candidates(slots, uidToSlot) {
    const mask8 = new Map();
    for (const [uid, slot] of uidToSlot) {
      const k = intAnd(uid, 0xFF);
      if (!mask8.has(k)) mask8.set(k, slot);
    }
    return [
      ['userinfo_userid_mask8', (v) => { const s = mask8.get(v & 0xFF); return s === undefined ? -1 : s; }],
      ['slot', (v) => v],
      ['userinfo_userid', (v) => mapGet(uidToSlot, v, -1)],
      ['entindex_minus1', (v) => v - 1],
      ['pawn_handle', (v) => (v & 0x3FFF) - 1],
      ['pawn_handle11', (v) => (v & 0x7FF) - 1],
    ];
  }
  function scoreFn(fn, slots, deaths, shots, roundOfTick) {
    const known = new Set();
    for (const [s, pi] of slots) if (pi.steamid && !pi.ishltv) known.add(s);
    if (!known.size) return [0.0, { reason: 'в таблице userinfo нет игроков' }];
    const res = (raw) => {
      if (raw === null || raw === undefined) return null;
      let v = pyInt(raw);
      if (v === null) return null;
      if (isNobody(v)) return null;
      const s = fn(toNum(v));
      return known.has(s) ? s : null;
    };
    const nDeaths = deaths.length;
    let victimsOk = 0, attackersOk = 0, selfKills = 0;
    const perRound = new Map();
    for (const e of deaths) {
      const v = res(e.data.get('userid'));
      const a = res(e.data.get('attacker'));
      if (v !== null) {
        victimsOk++;
        const k = roundOfTick(e.tick) + ':' + v;
        perRound.set(k, (perRound.get(k) || 0) + 1);
      }
      if (a !== null) {
        attackersOk++;
        if (a === v) selfKills++;
      }
    }
    let dup = 0;
    for (const c of perRound.values()) if (c > 1) dup += c - 1;
    let shootersOk = 0;
    for (const e of shots) if (res(e.data.get('userid')) !== null) shootersOk++;
    const victimRate = nDeaths ? victimsOk / nDeaths : 0.0;
    const attackerRate = nDeaths ? attackersOk / nDeaths : 0.0;
    const shooterRate = shots.length ? shootersOk / shots.length : victimRate;
    const dupRate = nDeaths ? dup / nDeaths : 1.0;
    const selfRate = nDeaths ? selfKills / nDeaths : 0.0;
    const score = (victimRate * 3.0 + attackerRate * 1.5 + shooterRate * 1.5 - dupRate * 4.0 - selfRate * 1.0);
    return [score, {
      victim_rate: pyRound(victimRate, 4),
      attacker_rate: pyRound(attackerRate, 4),
      shooter_rate: pyRound(shooterRate, 4),
      dup_death_rate: pyRound(dupRate, 4),
      self_kill_rate: pyRound(selfRate, 4),
      deaths: nDeaths,
    }];
  }
  function makeRoundOfTick(bounds, base) {
    return (tick) => {
      for (let i = 0; i < bounds.length; i++) if (bounds[i][0] <= tick && tick <= bounds[i][1]) return i + base;
      return base === 1 ? 0 : -1;
    };
  }
  function pickResolverAndReport(events, slots, uidToSlot, bounds) {
    const deaths = events.filter(e => e.name === 'player_death');
    const shots = events.filter(e => e.name === 'weapon_fire').slice(0, 4000);
    const rot = makeRoundOfTick(bounds, 1);
    const results = [];
    for (const [name, fn] of candidates(slots, uidToSlot)) {
      const [sc, detail] = scoreFn(fn, slots, deaths, shots, rot);
      results.push({ sc, name, fn, detail });
    }
    const sorted = results.slice().sort((a, b) => (-a.sc) - (-b.sc));
    const best = sorted[0];
    const resolver = new Resolver(best.name, pyRound(best.sc, 4), best.detail, best.fn, slots);
    const report = results.map(r => Object.assign({ name: r.name, score: pyRound(r.sc, 4) }, r.detail));
    report.sort((a, b) => (-a.score) - (-b.score));
    return [resolver, report];
  }

  function teamsFromPlayerTeamEvents(events, resolver, bounds) {
    let changes = [];
    for (const e of events) {
      if (e.name !== 'player_team') continue;
      const sid = resolver.steamid(e.data.get('userid'));
      const team = e.data.get('team');
      if (sid && (team == TEAM_T || team == TEAM_CT)) changes.push([e.tick, sid, toNum(pyInt(team))]); // eslint-disable-line eqeqeq
    }
    changes = sortedCopy(changes, c => c[0]);
    const out = [];
    const state = new Map();
    let ci = 0;
    for (const [start] of bounds) {
      while (ci < changes.length && changes[ci][0] <= start) {
        state.set(changes[ci][1], changes[ci][2]);
        ci++;
      }
      out.push(new Map(state));
    }
    return out;
  }

  const CT_ONLY_WEAPONS = new Set(['m4a1', 'm4a1_silencer', 'm4a4', 'aug', 'famas', 'scar20',
    'usp_silencer', 'p2000', 'hkp2000', 'fiveseven', 'mp9', 'mag7', 'incgrenade']);
  const T_ONLY_WEAPONS = new Set(['ak47', 'galilar', 'galil', 'sg556', 'sg553', 'g3sg1',
    'glock', 'tec9', 'mac10', 'sawedoff', 'molotov']);

  function weaponSideVotes(events, resolver, rnoFn) {
    const out = [];
    const votes = [];
    const ensure = (r) => { while (votes.length <= r) votes.push(new Map()); return votes[r]; };
    for (const e of events) {
      if (e.name !== 'player_death' && e.name !== 'weapon_fire' && e.name !== 'player_hurt') continue;
      const r = rnoFn(e.tick);
      if (r < 0) continue;
      const wv = e.data.has('weapon') ? e.data.get('weapon') : '';
      const w = pyStr(wv).split('weapon_').join('').toLowerCase();
      if (!w) continue;
      let side;
      if (CT_ONLY_WEAPONS.has(w)) side = TEAM_CT;
      else if (T_ONLY_WEAPONS.has(w)) side = TEAM_T;
      else continue;
      const who = (e.name === 'player_death' || e.name === 'player_hurt') ? 'attacker' : 'userid';
      const sid = resolver.steamid(e.data.get(who));
      if (!sid) continue;
      const vr = ensure(r);
      let d = vr.get(sid);
      if (d === undefined) { d = new Map(); vr.set(sid, d); }
      d.set(side, (d.get(side) || 0) + 1);
    }
    for (let r = 0; r < votes.length; r++) {
      const best = new Map();
      for (const [sid, counts] of votes[r]) {
        let side = null, bv = -Infinity;
        for (const [k, v] of counts) if (v > bv) { bv = v; side = k; }
        let others = 0;
        for (const [k, v] of counts) if (k !== side) others += v;
        if (counts.get(side) >= 2 * others + 1) best.set(sid, side);
      }
      out.push(best);
    }
    return out;
  }

  function globalPartition(events, resolver) {
    const enemy = new Map(), ally = new Map();
    const add = (store, a, b, w) => {
      if (!store.has(a)) store.set(a, new Map());
      store.get(a).set(b, (store.get(a).get(b) || 0.0) + w);
      if (!store.has(b)) store.set(b, new Map());
      store.get(b).set(a, (store.get(b).get(a) || 0.0) + w);
    };
    for (const e of events) {
      if (e.name === 'player_hurt') {
        const a = resolver.steamid(e.data.get('attacker'));
        const v = resolver.steamid(e.data.get('userid'));
        if (a && v && a !== v) add(enemy, a, v, 1.0);
      } else if (e.name === 'player_death') {
        const a = resolver.steamid(e.data.get('attacker'));
        const v = resolver.steamid(e.data.get('userid'));
        if (a && v && a !== v) add(enemy, a, v, 2.0);
        const s = resolver.steamid(e.data.get('assister'));
        if (a && s && a !== s) add(ally, a, s, 3.0);
        if (s && v && s !== v) add(enemy, s, v, 1.0);
      }
    }
    const nodes = [];
    const nodeSet = new Set();
    for (const k of enemy.keys()) if (!nodeSet.has(k)) { nodeSet.add(k); nodes.push(k); }
    for (const k of ally.keys()) if (!nodeSet.has(k)) { nodeSet.add(k); nodes.push(k); }
    if (!nodes.length) return [new Map(), { reason: 'нет боевых событий' }];
    const sumVals = (m) => { let s = 0; if (m) for (const v of m.values()) s += v; return s; };
    const strength = new Map();
    for (const n of nodes) strength.set(n, sumVals(enemy.get(n)) + sumVals(ally.get(n)));
    const colors = new Map();
    let first = null, fb = -Infinity;
    for (const n of nodes) if (strength.get(n) > fb) { fb = strength.get(n); first = n; }
    colors.set(first, 0);
    let conflicts = 0.0;
    while (colors.size < nodes.length) {
      const rest = nodes.filter(n => !colors.has(n));
      const tie = (n) => {
        let s1 = 0, s2 = 0;
        const em = enemy.get(n); if (em) for (const [m, w] of em) if (colors.has(m)) s1 += w;
        const am = ally.get(n); if (am) for (const [m, w] of am) if (colors.has(m)) s2 += w;
        return s1 + s2;
      };
      let nxt = null, bt = -Infinity, bs = -Infinity;
      for (const n of rest) {
        const t = tie(n), s = strength.get(n);
        if (t > bt || (t === bt && s > bs)) { bt = t; bs = s; nxt = n; }
      }
      const cost = [0.0, 0.0];
      const em = enemy.get(nxt); if (em) for (const [m, w] of em) if (colors.has(m)) cost[colors.get(m)] += w;
      const am = ally.get(nxt); if (am) for (const [m, w] of am) if (colors.has(m)) cost[1 - colors.get(m)] += w;
      const pick = cost[0] <= cost[1] ? 0 : 1;
      colors.set(nxt, pick);
      conflicts += Math.min(cost[0], cost[1]);
    }
    let s0 = 0, s1 = 0;
    for (const c of colors.values()) { if (c === 0) s0++; if (c === 1) s1++; }
    let totalW = 0; for (const v of strength.values()) totalW += v;
    totalW = totalW / 2 || 1.0;
    return [colors, { players: colors.size, sizes: [s0, s1], conflict_ratio: pyRound(conflicts / totalW, 4) }];
  }

  function labelSides(partition, ptState, planterByRound, weaponVotes, nRounds) {
    const evidence = new Array(nRounds).fill(0.0);
    const emptyOut = () => Array.from({ length: nRounds }, () => new Map());
    if (!partition.size) return [emptyOut(), { evidence_rounds: 0 }];
    for (let r = 0; r < nRounds; r++) {
      let score = 0.0;
      const state = r < ptState.length ? ptState[r] : new Map();
      for (const [sid, side] of state) {
        const col = partition.get(sid);
        if (col === undefined) continue;
        score += side === TEAM_T ? (col === 0 ? 4.0 : -4.0) : (col === 0 ? -4.0 : 4.0);
      }
      const planter = planterByRound.get(r);
      if (planter !== undefined && partition.has(planter)) score += partition.get(planter) === 0 ? 6.0 : -6.0;
      const wv = r < weaponVotes.length ? weaponVotes[r] : new Map();
      for (const [sid, side] of wv) {
        const col = partition.get(sid);
        if (col === undefined) continue;
        score += side === TEAM_T ? (col === 0 ? 1.0 : -1.0) : (col === 0 ? -1.0 : 1.0);
      }
      evidence[r] = score;
    }
    const known = [];
    for (let r = 0; r < nRounds; r++) if (Math.abs(evidence[r]) > 0.5) known.push(r);
    const filled = evidence.slice();
    if (known.length) {
      for (let r = 0; r < nRounds; r++) {
        if (Math.abs(evidence[r]) > 0.5) continue;
        let best = null, bd = Infinity;
        for (const k of known) {
          const d = Math.abs(k - r);
          if (d < bd || (d === bd && k < best)) { bd = d; best = k; }
        }
        filled[r] = evidence[best];
      }
    } else {
      return [emptyOut(), { evidence_rounds: 0 }];
    }
    const out = [];
    for (let r = 0; r < nRounds; r++) {
      const tColor = filled[r] > 0 ? 0 : 1;
      const m = new Map();
      for (const [sid, col] of partition) m.set(sid, col === tColor ? TEAM_T : TEAM_CT);
      out.push(m);
    }
    let flips = 0;
    for (let r = 1; r < nRounds; r++) if ((filled[r] > 0) !== (filled[r - 1] > 0)) flips++;
    return [out, { evidence_rounds: known.length, side_flips: flips }];
  }

  function resolveTeams(events, resolver, bounds) {
    const nRounds = bounds.length;
    const [partition, pinfo] = globalPartition(events, resolver);
    const ptState = teamsFromPlayerTeamEvents(events, resolver, bounds);
    const rno = makeRoundOfTick(bounds, 0);
    const planterByRound = new Map();
    for (const e of events) {
      if (e.name !== 'bomb_planted') continue;
      const r = rno(e.tick);
      const sid = resolver.steamid(e.data.get('userid'));
      if (r >= 0 && sid && !planterByRound.has(r)) planterByRound.set(r, sid);
    }
    const weaponVotes = weaponSideVotes(events, resolver, rno);
    const [sides, linfo] = labelSides(partition, ptState, planterByRound, weaponVotes, nRounds);
    const srcs = ['damage_graph'];
    if (ptState.some(m => m.size > 0)) srcs.push('player_team');
    if (planterByRound.size) srcs.push('bomb_planted');
    if (weaponVotes.some(m => m.size > 0)) srcs.push('side_only_weapons');
    const players = pinfo.players !== undefined ? pinfo.players : 0;
    const sizes = pinfo.sizes || [0, 0];
    const cr = pinfo.conflict_ratio !== undefined ? pyFloatRepr(pinfo.conflict_ratio) : '0';
    const method = srcs.join('+') +
      ` (${players} игроков, состав ${sizes[0]}/${sizes[1]}, ` +
      `противоречий ${cr}, ` +
      `улик о сторонах в ${linfo.evidence_rounds || 0}/${nRounds} раундах, ` +
      `смен сторон ${linfo.side_flips || 0})`;
    return [sides, method];
  }

  // ===========================================================================
  // weapons.py (только нужное)
  // ===========================================================================
  const W_CATEGORIES = {
    pistol: ['glock', 'usp_silencer', 'hkp2000', 'p2000', 'p250', 'fiveseven', 'tec9', 'cz75a', 'deagle', 'revolver', 'elite', 'dualberettas'],
    smg: ['mac10', 'mp9', 'mp7', 'mp5sd', 'ump45', 'p90', 'bizon', 'ppbizon'],
    rifle: ['ak47', 'm4a1', 'm4a4', 'm4a1_silencer', 'galilar', 'galil', 'famas', 'sg556', 'sg553', 'aug'],
    sniper: ['awp', 'ssg08', 'scar20', 'g3sg1'],
    shotgun: ['nova', 'xm1014', 'mag7', 'sawedoff'],
    mg: ['negev', 'm249'],
    grenade: ['hegrenade', 'flashbang', 'smokegrenade', 'molotov', 'incgrenade', 'decoy', 'inferno'],
    melee: ['knife', 'bayonet', 'knife_t', 'knife_ct', 'knife_karambit', 'knife_m9_bayonet', 'knife_butterfly', 'knife_flip',
      'knife_gut', 'knife_tactical', 'knife_falchion', 'knife_push', 'knife_survival_bowie', 'knife_ursus', 'knife_stiletto',
      'knife_widowmaker', 'knife_css', 'knife_cord', 'knife_canis', 'knife_outdoor', 'knife_skeleton', 'knife_kukri'],
    equipment: ['taser', 'c4', 'healthshot', 'breachcharge', 'bumpmine', 'tablet', 'axe', 'hammer', 'spanner', 'fists'],
    world: ['world', 'worldspawn', 'trigger_hurt', 'env_explosion', 'planted_c4', 'prop_exploding_barrel'],
  };
  const W_LOOKUP = new Map();
  for (const cat of Object.keys(W_CATEGORIES)) for (const w of W_CATEGORIES[cat]) W_LOOKUP.set(w, cat);
  function pyStrip(s) { return s.replace(/^[\s\u001c-\u001f\u0085]+|[\s\u001c-\u001f\u0085]+$/g, ''); }
  function wNormalize(raw) {
    if (!pyTruthy(raw)) return '';
    let w = pyStrip(pyStr(raw).toLowerCase());
    for (const prefix of ['weapon_', 'item_']) if (w.startsWith(prefix)) w = w.slice(prefix.length);
    if (w.startsWith('knife') || w.startsWith('bayonet')) return w === 'knife' ? 'knife' : w;
    return w;
  }
  function wCategory(weapon) {
    const w = wNormalize(weapon);
    if (W_LOOKUP.has(w)) return W_LOOKUP.get(w);
    if (w.startsWith('knife') || w.startsWith('bayonet')) return 'melee';
    return 'other';
  }

  // ===========================================================================
  // match.py
  // ===========================================================================
  const GRENADE_EVENT_KIND = new Map([
    ['smokegrenade_detonate', 'smoke'], ['flashbang_detonate', 'flash'], ['hegrenade_detonate', 'he'],
    ['molotov_detonate', 'molotov'], ['inferno_startburn', 'molotov'], ['decoy_detonate', 'decoy'], ['decoy_started', 'decoy'],
  ]);
  const GRENADE_LIFETIME_SECONDS = new Map([['smoke', 18.0], ['molotov', 7.0], ['flash', 0.2], ['he', 0.2], ['decoy', 15.0]]);
  function _f(v, def = 0.0) { const r = pyFloat(v); return r === null ? def : r; }
  function _i(v, def = 0) { const r = pyInt(v); return r === null ? def : toNum(r); }
  function dget(data, k) { return data.get(k); }
  function _pos(data) {
    if (data.has('x') && data.has('y')) {
      const x = _f(data.get('x')), y = _f(data.get('y')), z = _f(data.get('z'));
      if (pyTruthy(x) || pyTruthy(y) || pyTruthy(z)) return { x, y, z };
    }
    return null;
  }
  const bool = pyTruthy;

  const SYNTHETIC_EVENTS = ['round_start', 'round_end', 'round_freeze_end', 'bomb_planted'];
  // Подставляет восстановленные события для типов, которых в демке нет совсем.
  function mergeRulesEvents(reader) {
    const tr = reader.tracker;
    if (!tr || !tr.rules_events.length) return {};
    const present = new Set(reader.events.map(e => e.name));
    const added = {};
    for (const [tick, name, data] of tr.rules_events) {
      if (present.has(name)) continue;
      reader.events.push({ name, tick, data: new Map(data) });
      added[name] = (added[name] || 0) + 1;
    }
    if (Object.keys(added).length) {
      const idx = reader.events.map((e, i) => [e, i]);
      idx.sort((a, b) => (a[0].tick - b[0].tick) || (a[1] - b[1]));
      reader.events = idx.map(x => x[0]);
    }
    return added;
  }

  class MatchBuilder {
    constructor(reader) {
      this.r = reader;
      this.warnings = reader.warnings.slice();
      this.diagnostics = {};
    }
    _rawRoundBounds() {
      let starts = this.r.events.filter(e => e.name === 'round_start').map(e => e.tick);
      if (!starts.length) return [];
      starts = Array.from(new Set(starts)).sort((a, b) => a - b);
      const last = this.r.last_tick || (starts[starts.length - 1] + 10000);
      const bounds = [];
      for (let i = 0; i < starts.length; i++) {
        const e = i + 1 < starts.length ? starts[i + 1] - 1 : last;
        bounds.push([starts[i], e]);
      }
      return bounds;
    }
    _findMatchStart(bounds) {
      const ann = this.r.events.filter(e => e.name === 'round_announce_match_start' || e.name === 'begin_new_match').map(e => e.tick);
      if (ann.length) {
        const t = Math.max.apply(null, ann);
        for (let i = 0; i < bounds.length; i++) {
          if (bounds[i][1] >= t) { this.diagnostics.match_start_source = 'round_announce_match_start'; return i; }
        }
      }
      const ends = new Map();
      for (const e of this.r.events) {
        if (e.name === 'round_end') {
          for (let i = 0; i < bounds.length; i++) {
            if (bounds[i][0] <= e.tick && e.tick <= bounds[i][1]) { ends.set(i, _i(e.data.get('winner'))); break; }
          }
        }
      }
      for (let i = 0; i < bounds.length; i++) {
        const w = ends.get(i);
        if (w === TEAM_T || w === TEAM_CT) { this.diagnostics.match_start_source = 'первый round_end с исходом'; return i; }
      }
      this.diagnostics.match_start_source = 'не определено, беру всё';
      return 0;
    }
    build(progress) {
      const ev = this.r.events;
      const rawBounds = this._rawRoundBounds();
      if (!rawBounds.length) {
        throw new PyError('ValueError', 'В демке не нашлось ни одного раунда: ни событий начала раунда, ни счётчиков раундов в состоянии игры. ' +
          'Скорее всего это не матч, а запись тренировки или обрезок.');
      }
      const first = this._findMatchStart(rawBounds);
      if (first) this.warnings.push(`Отрезал ${first} разминочных раундов перед началом матча`);
      const bounds = rawBounds.slice(first);
      this.diagnostics.warmup_rounds_dropped = first;
      this.diagnostics.rounds_total_raw = rawBounds.length;

      const matchEvents = ev.filter(e => e.tick >= bounds[0][0]);
      const [resolver, report] = pickResolverAndReport(matchEvents, this.r.players, this.r.userid_to_slot, bounds);
      this.diagnostics.resolver = Object.assign({ chosen: resolver.name, score: resolver.score }, resolver.detail);
      this.diagnostics.resolver_all = report;
      const vr = resolver.detail.victim_rate;
      if ((vr !== undefined ? vr : 0) < 0.9) {
        this.warnings.push(`Ссылки на игроков разрешились неуверенно (${vr === undefined ? 'None' : pyFloatRepr(vr)} жертв опознано). Статистика может быть неточной.`);
      }
      const [sides, sideMethod] = resolveTeams(matchEvents, resolver, bounds);
      this.diagnostics.side_method = sideMethod;
      if (!sides.some(m => m.size > 0)) {
        this.warnings.push('Не удалось определить стороны игроков: в демке нет ни закладок ' +
          'бомбы, ни односторонного оружия. Радар будет без раскраски по сторонам.');
      }
      const rno = makeRoundOfTick(bounds, 1);
      progress(66.0, 'Собираю раунды');

      const rounds = [];
      for (let i = 0; i < bounds.length; i++) {
        const teams = {};
        if (i < sides.length) for (const [k, v] of sides[i]) teams[k] = v;
        rounds.push({
          number: i + 1, start_tick: bounds[i][0], end_tick: bounds[i][1],
          freeze_end_tick: null, winner: null, reason: null, teams,
          bomb_planted_tick: null, bomb_site: null, equip_value: {}, money_start: {},
          _planter: null,
        });
      }
      const byNo = new Map(rounds.map(r => [r.number, r]));
      for (const e of matchEvents) {
        const r = byNo.get(rno(e.tick));
        if (r === undefined) continue;
        if (e.name === 'round_freeze_end' && r.freeze_end_tick === null) r.freeze_end_tick = e.tick;
        else if (e.name === 'round_end' && r.winner === null) {
          const w = _i(e.data.get('winner'));
          r.winner = (w === TEAM_T || w === TEAM_CT) ? w : null;
          r.reason = _i(e.data.get('reason'));
        } else if (e.name === 'bomb_planted' && r.bomb_planted_tick === null) {
          r.bomb_planted_tick = e.tick;
          const site = e.data.get('site');
          const si = _i(site);
          r.bomb_site = (site === undefined || site === null) ? null
            : si === 0 ? 'A' : si === 1 ? 'B' : pyStr(site);
          r._planter = e.data.get('_steamid') || resolver.steamid(e.data.get('userid'));
        }
      }
      for (const r of rounds) if (r.freeze_end_tick === null) r.freeze_end_tick = r.start_tick;
      progress(70.0, 'Разбираю бой');

      const players = {};
      const playerOrder = [];
      for (const pi of this.r.players.values()) {
        if (!pi.steamid || pi.ishltv) continue;
        let st = 0;
        if (sides.length) { const v = sides[0].get(pi.steamid); st = v === undefined ? 0 : v; }
        if (!(pi.steamid in players)) playerOrder.push(pi.steamid);
        players[pi.steamid] = { steamid: pi.steamid, name: pi.name, starting_team: st, final_kills: 0, final_deaths: 0, final_assists: 0 };
      }

      const kills = [], damages = [], shots = [], grenades = [], blinds = [];
      const tickrate = this.r.tickrate || 64.0;

      const worldByTick = new Map();
      for (const e of matchEvents) {
        if (e.name === 'player_death') {
          const w = wNormalize(e.data.has('weapon') ? e.data.get('weapon') : '');
          if (w === 'world' || w === 'worldspawn' || w === '') worldByTick.set(e.tick, (worldByTick.get(e.tick) || 0) + 1);
        }
      }
      const massWorld = new Set();
      let dropped = 0;
      for (const [t, c] of worldByTick) if (c >= 3) { massWorld.add(t); dropped += c; }
      if (dropped) {
        this.diagnostics.system_deaths_dropped = dropped;
        this.warnings.push(`Исключено ${dropped} служебных смертей: игра убивает ` +
          'всех разом при сдаче или сбросе раунда, в статистику они не идут.');
      }

      const wpn = (d) => wNormalize(d.has('weapon') ? d.get('weapon') : '');
      for (const e of matchEvents) {
        const n = rno(e.tick);
        if (n === 0) continue;
        if (e.name === 'player_death' && massWorld.has(e.tick)) continue;
        const d = e.data;
        if (e.name === 'player_death') {
          const victim = resolver.steamid(d.get('userid'));
          if (!victim) continue;
          const dist = _f(d.get('distance'));
          kills.push({
            tick: e.tick, round: n,
            attacker: resolver.steamid(d.get('attacker')),
            victim,
            assister: resolver.steamid(d.get('assister')),
            weapon: wpn(d),
            headshot: bool(d.get('headshot')),
            penetrated: _i(d.get('penetrated')),
            noscope: bool(d.get('noscope')),
            thru_smoke: bool(d.get('thrusmoke')),
            attacker_blind: bool(d.get('attackerblind')),
            attacker_in_air: bool(d.get('attackerinair')),
            distance: pyTruthy(dist) || dist !== dist ? dist : null,
            attacker_pos: null, victim_pos: null, attacker_hp_left: null,
          });
        } else if (e.name === 'player_hurt') {
          const victim = resolver.steamid(d.get('userid'));
          if (!victim) continue;
          damages.push({
            tick: e.tick, round: n,
            attacker: resolver.steamid(d.get('attacker')),
            victim,
            weapon: wpn(d),
            hp_damage: _i(d.get('dmg_health')),
            armor_damage: _i(d.get('dmg_armor')),
            hitgroup: _i(d.get('hitgroup')),
            victim_hp_after: _i(d.get('health')),
            attacker_pos: null, victim_pos: null,
          });
        } else if (e.name === 'weapon_fire') {
          const shooter = resolver.steamid(d.get('userid'));
          if (!shooter) continue;
          shots.push({ tick: e.tick, round: n, shooter, weapon: wpn(d), pos: null, yaw: null, pitch: null, speed: null });
        } else if (e.name === 'player_blind') {
          const victim = resolver.steamid(d.get('userid'));
          if (!victim) continue;
          blinds.push({ tick: e.tick, round: n, victim, attacker: resolver.steamid(d.get('attacker')), duration: _f(d.get('blind_duration')) });
        } else if (GRENADE_EVENT_KIND.has(e.name)) {
          const kind = GRENADE_EVENT_KIND.get(e.name);
          const life = GRENADE_LIFETIME_SECONDS.has(kind) ? GRENADE_LIFETIME_SECONDS.get(kind) : 1.0;
          grenades.push({
            kind, thrower: resolver.steamid(d.get('userid')),
            tick: e.tick, round: n, pos: _pos(d),
            expire_tick: e.tick + Math.trunc(life * tickrate),
            flashed: {}, damage: 0,
          });
        }
      }

      const clamped = MatchBuilder._clampDamage(damages);
      if (clamped) this.diagnostics.damage_clamped_events = clamped;
      MatchBuilder._applyExpiry(matchEvents, grenades);
      for (const g of grenades) {
        const r = byNo.get(g.round);
        if (r !== undefined && pyTruthy(g.expire_tick) && g.expire_tick > r.end_tick) g.expire_tick = r.end_tick;
      }
      MatchBuilder._attachGrenadeDamage(grenades, damages, tickrate);

      for (const k of kills) {
        if (k.victim in players) players[k.victim].final_deaths += 1;
        if (k.attacker && k.attacker in players && k.attacker !== k.victim) players[k.attacker].final_kills += 1;
        if (k.assister && k.assister in players) players[k.assister].final_assists += 1;
      }
      progress(76.0, 'Готовлю карту');

      const caps = { shots: shots.length > 0, grenades: grenades.length > 0, positions: false, economy: false };
      const m = {
        schema_version: 1,
        map: { name: this.r.header.map_name || 'unknown', min_x: 0.0, min_y: 0.0, max_x: 0.0, max_y: 0.0,
          silhouette_png: null, silhouette_w: 0, silhouette_h: 0, official_radar: null },
        tickrate,
        players,
        rounds,
        kills, damages, shots, grenades, blinds,
        ticks: [],
        capabilities: caps,
        source: 'pure-python',
        diagnostics: this.diagnostics,
        duration_seconds: pyRound((bounds[bounds.length - 1][1] - bounds[0][0]) / tickrate, 1),
        warnings: this.warnings,
      };
      return m;
    }
    static _clampDamage(damages) {
      const running = new Map();
      let fixed = 0;
      for (const d of sortedCopy(damages, x => x.tick)) {
        const key = d.round + '|' + d.victim;
        let before = running.has(key) ? running.get(key) : 100;
        const after = Math.max(0, d.victim_hp_after);
        if (after > before) before = Math.min(100, after + d.hp_damage);
        const real = Math.max(0, before - after);
        if (real !== d.hp_damage) { d.hp_damage = real; fixed++; }
        running.set(key, after);
      }
      return fixed;
    }
    static _applyExpiry(events, grenades) {
      let exp = [];
      for (const e of events) if (e.name === 'smokegrenade_expired') exp.push([e.tick, 'smoke']);
      for (const e of events) if (e.name === 'inferno_expire') exp.push([e.tick, 'molotov']);
      exp.sort((a, b) => (a[0] - b[0]) || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
      for (const kind of ['smoke', 'molotov']) {
        const cands = grenades.filter(g => g.kind === kind);
        const exps = exp.filter(x => x[1] === kind).map(x => x[0]);
        const used = new Set();
        for (const g of sortedCopy(cands, x => x.tick)) {
          for (let i = 0; i < exps.length; i++) {
            const t = exps[i];
            if (used.has(i) || t <= g.tick) continue;
            g.expire_tick = t;
            used.add(i);
            break;
          }
        }
      }
    }
    static _attachGrenadeDamage(grenades, damages, tickrate) {
      const window = Math.trunc(tickrate * 1.5);
      for (const d of damages) {
        if (wCategory(d.weapon) !== 'grenade') continue;
        let best = null;
        for (const g of grenades) {
          if (g.kind !== 'he' && g.kind !== 'molotov') continue;
          const ge = pyTruthy(g.expire_tick) ? g.expire_tick : g.tick;
          if (g.tick - window <= d.tick && d.tick <= ge + window) {
            if (best === null || Math.abs(g.tick - d.tick) < Math.abs(best.tick - d.tick)) best = g;
          }
        }
        if (best !== null) best.damage += d.hp_damage;
      }
    }
  }

  // --- mapimage.py: compute_bounds и метаданные силуэта ---
  function pctF32(sorted, q) {
    const n = sorted.length;
    const qq = q / 100;
    const vi = (n - 1) * qq;
    let a, b;
    const prev = Math.floor(vi);
    if (vi >= n - 1) { a = b = sorted[n - 1]; }
    else if (vi < 0) { a = b = sorted[0]; }
    else { a = sorted[prev]; b = sorted[prev + 1]; }
    const gamma = vi - prev;
    const diff = f32(b - a);
    let res = f32(a + f32(diff * f32(gamma)));
    if (gamma >= 0.5) res = f32(b - f32(diff * f32(1 - gamma)));
    return res;
  }
  function computeBounds(px, py) {
    if (px.length === 0) return [-1000.0, -1000.0, 1000.0, 1000.0];
    const sx = Float32Array.from(px).sort(), sy = Float32Array.from(py).sort();
    const lo0 = pctF32(sx, 0.15), lo1 = pctF32(sy, 0.15);
    const hi0 = pctF32(sx, 99.85), hi1 = pctF32(sy, 99.85);
    const minX = lo0 - 200.0, minY = lo1 - 200.0, maxX = hi0 + 200.0, maxY = hi1 + 200.0;
    const w = maxX - minX, h = maxY - minY;
    const side = Math.max(w, h, 500.0);
    const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
    return [cx - side / 2, cy - side / 2, cx + side / 2, cy + side / 2];
  }
  function silhouetteMeta(px, py) {
    const size = 1024;
    if (px.length < 50) return [false, { reason: 'мало точек или нет PIL' }];
    const [minX, minY, maxX, maxY] = computeBounds(px, py);
    const span = Math.max(maxX - minX, 1.0);
    const scale = size / span;
    const fMinX = f32(minX), fMaxY = f32(maxY), fScale = f32(scale);
    let cnt = 0;
    for (let i = 0; i < px.length; i++) {
      const X = Math.trunc(f32(f32(px[i] - fMinX) * fScale));
      const Y = Math.trunc(f32(f32(fMaxY - py[i]) * fScale));
      if (X >= 0 && X < size && Y >= 0 && Y < size) cnt++;
    }
    if (cnt < 50) return [false, { reason: 'после обрезки точек почти не осталось' }];
    return [true, { size, scale, min_x: minX, min_y: minY, max_x: maxX, max_y: maxY, points: cnt, coverage: null, png_bytes: null }];
  }

  function bisectRight(arr, x) {
    let lo = 0, hi = arr.length;
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (x < arr[mid]) hi = mid; else lo = mid + 1; }
    return lo;
  }

  async function attachPositions(m, reader, progress, yieldFn) {
    const tr = reader.tracker;
    if (tr === null || !tr.snapshots.length) {
      m.warnings.push('Позиции игроков извлечь не удалось: радар будет недоступен, ' +
        'а выводы, требующие координат, в отчёте не появятся.');
      return;
    }
    const diag = tr.diagnostics();
    m.diagnostics.entities = diag;
    if (diag.decode_errors && diag.error_rate > 0.02) {
      m.warnings.push(`Сбоев при разборе сущностей: ${diag.decode_errors} из ${diag.packets} пакетов. ` +
        'Часть позиций на радаре может отсутствовать.');
    }
    const pawn2sid = new Map(tr.pawn_to_steamid);
    if (!pawn2sid.size) {
      m.warnings.push('Не удалось связать сущности игроков с их Steam-аккаунтами, позиции на радаре не подписаны.');
      return;
    }
    progress(80.0, 'Собираю траектории');
    const ticks = [];
    const ptsX = [], ptsY = [];
    let si = 0;
    for (const [tick, frame] of tr.snapshots) {
      if ((++si & 511) === 0) { const yp = yieldFn(); if (yp) await yp; }
      const players = {}, speeds = {}, places = {}, teams = {};
      let any = false;
      for (const pt of frame) {
        const sid = pawn2sid.get(pt.index);
        if (!sid) continue;
        players[sid] = [pt.x, pt.y, pt.z, pt.yaw, pt.health, pt.alive];
        any = true;
        if (pt.speed !== null) speeds[sid] = pt.speed;
        if (pt.place) places[sid] = pt.place;
        if (pt.team === TEAM_T || pt.team === TEAM_CT) teams[sid] = pt.team;
        if (pt.alive) { ptsX.push(pt.x); ptsY.push(pt.y); }
      }
      if (any) ticks.push({ tick, players, speeds, places, teams });
    }
    m.ticks = ticks;
    const nonEmpty = (o) => { for (const _ in o) return true; return false; };
    if (ticks.some(t => nonEmpty(t.speeds))) m.capabilities.velocity = true;

    let agree = 0, disagree = 0;
    for (const r of m.rounds) {
      const t0 = r.freeze_end_tick || r.start_tick;
      let snap = null;
      for (const t of ticks) if (t.tick >= t0 && nonEmpty(t.teams)) { snap = t; break; }
      if (snap === null || snap.tick > r.end_tick) continue;
      for (const sid of Object.keys(snap.teams)) {
        const side = snap.teams[sid];
        if (!(sid in m.players)) continue;
        const prev = r.teams[sid];
        if (prev !== undefined) { if (prev === side) agree++; else disagree++; }
        r.teams[sid] = side;
      }
    }
    if (agree || disagree) {
      m.diagnostics.sides_from_entities = { agree_with_graph: agree, disagree_with_graph: disagree };
      m.diagnostics.side_method = 'стороны из сущностей игроков (m_iTeamNum); граф урона совпал в ' +
        `${agree} из ${agree + disagree} случаев`;
      for (const sid of Object.keys(m.players)) {
        const first = m.rounds.length ? m.rounds[0].teams[sid] : undefined;
        if (first) m.players[sid].starting_team = first;
      }
    }

    for (const r of m.rounds) {
      if (r.bomb_planted_tick === null) continue;
      const planter = r._planter;
      let snap = null;
      for (const t of ticks) if (t.tick >= r.bomb_planted_tick - 32) { snap = t; break; }
      let place = '';
      if (snap !== null && planter) place = snap.places[planter] !== undefined ? snap.places[planter] : '';
      const up = place.toUpperCase().split(' ').join('');
      if (up.includes('BOMBSITEA') || up.endsWith('SITEA') || up === 'A') r.bomb_site = 'A';
      else if (up.includes('BOMBSITEB') || up.endsWith('SITEB') || up === 'B') r.bomb_site = 'B';
      else if (r.bomb_site && r.bomb_site !== 'A' && r.bomb_site !== 'B') r.bomb_site = place || null;
    }

    for (const [sid, name] of tr.steamid_names) if (sid in m.players && name) m.players[sid].name = name;

    progress(84.0, 'Рисую карту');
    { const yp = yieldFn(); if (yp) await yp; }
    const [ok, meta] = silhouetteMeta(ptsX, ptsY);
    m.diagnostics.radar_source = 'официальный радар CS2';
    m.diagnostics.radar_meta = meta;
    if (ok) {
      // PNG-силуэт не строим: на фронтенде используются официальные радары.
      m.map.silhouette_png = null;
      m.map.silhouette_w = meta.size;
      m.map.silhouette_h = meta.size;
      m.map.min_x = meta.min_x; m.map.min_y = meta.min_y; m.map.max_x = meta.max_x; m.map.max_y = meta.max_y;
    } else if (ptsX.length) {
      const b = computeBounds(ptsX, ptsY);
      m.map.min_x = b[0]; m.map.min_y = b[1]; m.map.max_x = b[2]; m.map.max_y = b[3];
    }

    progress(88.0, 'Привязываю события к позициям');
    { const yp = yieldFn(); if (yp) await yp; }
    const tickList = ticks.map(t => t.tick);
    const tolerance = Math.trunc(m.tickrate * 1.5);
    const at = (tick) => {
      if (!tickList.length) return null;
      let i = bisectRight(tickList, tick) - 1;
      if (i < 0) i = 0;
      const best = ticks[i];
      if (Math.abs(best.tick - tick) > tolerance) {
        if (i + 1 < ticks.length && Math.abs(ticks[i + 1].tick - tick) <= tolerance) return ticks[i + 1];
        return null;
      }
      return best;
    };
    const posOf = (snap, sid) => {
      if (snap === null || !sid) return null;
      const rec = snap.players[sid];
      if (rec === undefined) return null;
      return { x: rec[0], y: rec[1], z: rec[2] };
    };
    let placed = 0;
    for (const k of m.kills) {
      const snap = at(k.tick);
      k.attacker_pos = posOf(snap, k.attacker);
      k.victim_pos = posOf(snap, k.victim);
      if (k.attacker_pos && k.victim_pos) {
        const dx = k.attacker_pos.x - k.victim_pos.x;
        const dy = k.attacker_pos.y - k.victim_pos.y;
        const dz = k.attacker_pos.z - k.victim_pos.z;
        k.distance = pyRound(Math.sqrt(dx * dx + dy * dy + dz * dz), 1);
        placed++;
      }
      if (snap !== null && k.attacker) {
        const rec = snap.players[k.attacker];
        if (rec) k.attacker_hp_left = rec[4];
      }
    }
    for (const d of m.damages) {
      const snap = at(d.tick);
      d.attacker_pos = posOf(snap, d.attacker);
      d.victim_pos = posOf(snap, d.victim);
    }
    for (const sh of m.shots) {
      const snap = at(sh.tick);
      sh.pos = posOf(snap, sh.shooter);
      if (snap !== null) {
        const rec = snap.players[sh.shooter];
        if (rec) sh.yaw = rec[3];
        const sp = snap.speeds[sh.shooter];
        if (sp !== undefined && sp !== null) sh.speed = sp;
      }
    }
    m.diagnostics.kills_with_positions = placed;

    if (tr.economy.size) {
      for (const r of m.rounds) {
        for (const [sid, hist] of tr.economy) {
          let money = null, equip = null;
          const cutoff = (r.freeze_end_tick || r.start_tick) + Math.trunc(m.tickrate * 2);
          for (const [tk, mn, eq] of hist) {
            if (tk < r.start_tick) { money = mn; equip = eq; continue; }
            if (tk <= cutoff) { money = mn; equip = eq; } else break;
          }
          if (money !== null) r.money_start[sid] = money;
          if (equip) r.equip_value[sid] = equip;
        }
      }
      if (m.rounds.some(r => nonEmpty(r.equip_value))) m.capabilities.economy = true;
    }
    m.capabilities.positions = m.ticks.length > 0;
    m.capabilities.viewangles = m.ticks.length > 0;
    m.source = 'pure-python+entities';
  }

  // ===========================================================================
  // Публичный API
  // ===========================================================================
  function finalize(m) {
    // _planter сохраняем: он нужен движку анализа для метки бомбы на радаре
    return m;
  }

  async function buildMatch(u8, opts) {
    opts = opts || {};
    const tickStride = opts.tickStride === undefined ? 8 : opts.tickStride;
    const withPositions = opts.withPositions === undefined ? true : !!opts.withPositions;
    const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
    if (!(u8 instanceof Uint8Array)) {
      if (u8 instanceof ArrayBuffer) u8 = new Uint8Array(u8);
      else if (ArrayBuffer.isView(u8)) u8 = new Uint8Array(u8.buffer, u8.byteOffset, u8.byteLength);
      else throw new TypeError('buildMatch ожидает Uint8Array');
    }
    const sleep = () => new Promise(res => setTimeout(res, 0));
    let lastYield = Date.now();
    let pending = false;
    const progress = (pct, text) => {
      if (onProgress) { try { onProgress(pct, text); } catch (e) { /* ignore */ } }
      pending = true;
    };
    const yieldFn = () => {
      const now = Date.now();
      if (now - lastYield >= 50 || pending) {
        pending = false;
        return sleep().then(() => { lastYield = Date.now(); });
      }
      return null;
    };
    const reader = new DemoReader(progress, withPositions, tickStride);
    reader.wanted_events = WANTED_EVENTS;
    await reader.run(u8, yieldFn);
    await sleep();
    const restored = mergeRulesEvents(reader);
    const builder = new MatchBuilder(reader);
    if (Object.keys(restored).length) builder.diagnostics.events_from_game_state = restored;
    const m = builder.build(progress);
    await sleep();
    if (withPositions) await attachPositions(m, reader, progress, yieldFn);
    progress(92.0, 'Матч собран');
    await sleep();
    return finalize(m);
  }

  const api = { buildMatch, isDemo, version: '1.0.0' };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else globalThis.DIQParser = api;
})();
