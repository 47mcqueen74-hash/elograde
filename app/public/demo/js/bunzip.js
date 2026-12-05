/*
 * bunzip.js — распаковка bzip2 на чистом JavaScript, без зависимостей и без сети.
 *
 *   DIQBunzip.isBzip2(uint8array) -> bool
 *   DIQBunzip.decompress(uint8array) -> Uint8Array
 *   DIQBunzip.decompressAsync(uint8array, {onProgress, yieldEvery}) -> Promise<Uint8Array>
 *
 * Зачем свой распаковщик: демки CS2 люди хранят как .dem.bz2, а в браузере
 * DecompressionStream знает только gzip/deflate. Тянуть wasm-сборку ради одного
 * формата дорого, поэтому здесь полный декодер bzip2: мультипоток, блоки 1..9,
 * рандомизированные блоки (устаревший бит, но старые архивы его используют),
 * проверка CRC каждого блока и всего потока.
 *
 * Синхронный decompress держит поток управления до конца — для 60-мегабайтной
 * демки это секунды, поэтому в UI зовём decompressAsync: он распаковывает
 * поблочно и отдаёт управление событийному циклу, иначе вкладка «повиснет».
 */
(function () {
  'use strict';

  // ===========================================================================
  // Константы формата
  // ===========================================================================
  const MAGIC_HI = 0x314159, MAGIC_LO = 0x265359;   // начало блока, 48 бит
  const EOS_HI = 0x177245, EOS_LO = 0x385090;       // конец потока, 48 бит
  const MAX_ALPHA = 258;        // 256 байт + RUNA/RUNB сжаты в 2 символа, плюс EOB
  const MAX_CODE_LEN = 23;      // предел длины кода Хаффмана в bzip2
  const MAX_GROUPS = 6;
  const GROUP_SIZE = 50;        // один селектор обслуживает 50 символов
  const MAX_SELECTORS = 2 + (900000 / GROUP_SIZE);
  const CAP_LIMIT = 0x7ffffff0; // выше этого Uint8Array уже не аллоцируется здраво

  // Таблица рандомизации из спецификации bzip2: ею «расшумляли» блоки в старых
  // версиях (флаг blockRandomised). Новые кодеры его не ставят, но читать такие
  // архивы мы обязаны, иначе получим мусор вместо данных.
  const RAND_NUMS = new Uint16Array([
    619,720,127,481,931,816,813,233,566,247,985,724,205,454,863,491,
    741,242,949,214,733,859,335,708,621,574,73,654,730,472,419,436,
    278,496,867,210,399,680,480,51,878,465,811,169,869,675,611,697,
    867,561,862,687,507,283,482,129,807,591,733,623,150,238,59,379,
    684,877,625,169,643,105,170,607,520,932,727,476,693,425,174,647,
    73,122,335,530,442,853,695,249,445,515,909,545,703,919,874,474,
    882,500,594,612,641,801,220,162,819,984,589,513,495,799,161,604,
    958,533,221,400,386,867,600,782,382,596,414,171,516,375,682,485,
    911,276,98,553,163,354,666,933,424,341,533,870,227,730,475,186,
    263,647,537,686,600,224,469,68,770,919,190,373,294,822,808,206,
    184,943,795,384,383,461,404,758,839,887,715,67,618,276,204,918,
    873,777,604,560,951,160,578,722,79,804,96,409,713,940,652,934,
    970,447,318,353,859,672,112,785,645,863,803,350,139,93,354,99,
    820,908,609,772,154,274,580,184,79,626,630,742,653,282,762,623,
    680,81,927,626,789,125,411,521,938,300,821,78,343,175,128,250,
    170,774,972,275,999,639,495,78,352,126,857,956,358,619,580,124,
    737,594,701,612,669,112,134,694,363,992,809,743,168,974,944,375,
    748,52,600,747,642,182,862,81,344,805,988,739,511,655,814,334,
    249,515,897,955,664,981,649,113,974,459,893,228,433,837,553,268,
    926,240,102,654,459,51,686,754,806,760,493,403,415,394,687,700,
    946,670,656,610,738,392,760,799,887,653,978,321,576,617,626,502,
    894,679,243,440,680,879,194,572,640,724,926,56,204,700,707,151,
    457,449,797,195,791,558,945,679,297,59,87,824,713,663,412,693,
    342,606,134,108,571,364,631,212,174,643,304,329,343,97,430,751,
    497,314,983,374,822,928,140,206,73,263,980,736,876,478,430,305,
    170,514,364,692,829,82,855,953,676,246,369,970,294,750,807,827,
    150,790,288,923,804,378,215,828,592,281,565,555,710,82,896,831,
    547,261,524,462,293,465,502,56,661,821,976,991,658,869,905,758,
    745,193,768,550,608,933,378,286,215,979,792,961,61,688,793,644,
    986,403,106,366,905,644,372,567,466,434,645,210,389,550,919,135,
    780,773,635,389,707,100,626,958,165,504,920,176,193,713,857,265,
    203,50,668,108,645,990,626,197,510,357,358,850,858,364,936,638
  ]);

  // CRC у bzip2 «обратный» относительно zlib: старшими битами вперёд,
  // полином 0x04C11DB7, поэтому готовую таблицу от gzip тут использовать нельзя.
  const CRC_TABLE = (function () {
    const t = new Int32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i << 24;
      for (let k = 0; k < 8; k++) c = (c & 0x80000000) ? ((c << 1) ^ 0x04c11db7) : (c << 1);
      t[i] = c;
    }
    return t;
  })();

  // ===========================================================================
  // Ошибки: текст уходит прямо в интерфейс, поэтому по-русски и коротко
  // ===========================================================================
  function errNotBz2() { return new Error('Это не bz2-архив'); }
  function errTrunc() { return new Error('Архив обрывается на середине'); }
  function errBroken() { return new Error('Архив повреждён'); }
  function errCrc() { return new Error('Архив повреждён: не сходится контрольная сумма'); }
  function errTooBig() { return new Error('Архив слишком большой для распаковки в браузере'); }

  function toU8(x, who) {
    if (x instanceof Uint8Array) return x;
    if (x instanceof ArrayBuffer) return new Uint8Array(x);
    if (ArrayBuffer.isView(x)) return new Uint8Array(x.buffer, x.byteOffset, x.byteLength);
    throw new TypeError(who + ' ожидает Uint8Array');
  }

  function isBzip2(u8) {
    try { u8 = toU8(u8, 'isBzip2'); } catch (e) { return false; }
    return u8.length >= 4 && u8[0] === 0x42 && u8[1] === 0x5a && u8[2] === 0x68
      && u8[3] >= 0x31 && u8[3] <= 0x39;
  }

  // ===========================================================================
  // Декодер
  // ===========================================================================
  class Bunzip {
    constructor(u8) {
      this.in = u8;
      this.pos = 0;         // байтовый курсор
      this.bb = 0;          // аккумулятор битов (старшими вперёд)
      this.bc = 0;          // сколько битов в аккумуляторе годны
      this.done = false;    // все потоки прочитаны
      this.inStream = false;

      // Оценка размера выхода: bzip2 не хранит длину исходника, поэтому берём
      // ~3x от входа и растём геометрически. Так на типичной демке хватает
      // одного-двух перевыделений вместо десятков.
      let cap = u8.length * 3;
      if (cap < 65536) cap = 65536;
      if (cap > (1 << 25)) cap = 1 << 25;
      this.out = new Uint8Array(cap);
      this.outLen = 0;

      this.blockSize = 0;
      this.streamCRC = 0;
      this.tt = null;       // рабочий массив обратного BWT, переиспользуется

      this.cftab = new Int32Array(257);
      this.seqToUnseq = new Uint8Array(256);
      this.mtf = new Uint8Array(256);
      this.inUse = new Uint8Array(256);
      this.selectors = new Uint8Array(MAX_SELECTORS);
      this.lens = new Uint8Array(MAX_GROUPS * MAX_ALPHA);
      this.limit = new Int32Array(MAX_GROUPS * (MAX_CODE_LEN + 2));
      this.base = new Int32Array(MAX_GROUPS * (MAX_CODE_LEN + 2));
      this.perm = new Int32Array(MAX_GROUPS * MAX_ALPHA);
      this.minLens = new Int32Array(MAX_GROUPS);
    }

    // --- биты -----------------------------------------------------------------
    bits(n) {
      let bb = this.bb, bc = this.bc, p = this.pos;
      const inp = this.in, len = inp.length;
      while (bc < n) {
        if (p >= len) { this.pos = p; this.bb = bb; this.bc = bc; throw errTrunc(); }
        bb = ((bb << 8) | inp[p++]) >>> 0;
        bc += 8;
      }
      const v = (bb >>> (bc - n)) & ((1 << n) - 1);
      this.bb = bb; this.bc = bc - n; this.pos = p;
      return v;
    }
    bits32() { return (this.bits(16) * 65536 + this.bits(16)) >>> 0; }
    // Новый поток начинается с байтовой границы, поэтому хвост битов выбрасываем.
    align() { this.bc = 0; this.bb = 0; }

    // --- выход ---------------------------------------------------------------
    grow(need) {
      let cap = this.out.length;
      if (need <= cap) return;
      if (need > CAP_LIMIT) throw errTooBig();
      // 1.6 вместо 2: пик памяти при копировании ниже, а перевыделений почти столько же.
      while (cap < need) {
        cap = Math.floor(cap * 1.6);
        if (cap > CAP_LIMIT) { cap = need; break; }
      }
      const nb = new Uint8Array(cap);
      nb.set(this.out.subarray(0, this.outLen));
      this.out = nb;
    }

    // --- заголовок потока ----------------------------------------------------
    startStream() {
      this.align();
      const inp = this.in;
      let p = this.pos;
      if (p >= inp.length) return false;                 // всё прочитано
      // Хвост из нулей пишут некоторые архиваторы — это не ошибка.
      if (inp.length - p < 4) {
        for (let i = p; i < inp.length; i++) if (inp[i] !== 0) throw errBroken();
        this.pos = inp.length;
        return false;
      }
      if (inp[p] !== 0x42 || inp[p + 1] !== 0x5a || inp[p + 2] !== 0x68) {
        if (this.streamCRC === 0 && this.outLen === 0 && p === 0) throw errNotBz2();
        // После корректного потока посторонние байты просто игнорируем:
        // так же ведёт себя bunzip2, только с предупреждением.
        this.pos = inp.length;
        return false;
      }
      const lvl = inp[p + 3];
      if (lvl < 0x31 || lvl > 0x39) throw errNotBz2();
      this.blockSize = (lvl - 0x30) * 100000;
      this.pos = p + 4;
      this.streamCRC = 0;
      this.inStream = true;
      if (this.tt === null || this.tt.length < this.blockSize) this.tt = new Int32Array(this.blockSize);
      return true;
    }

    // Возвращает true, если блок прочитан; false — поток кончился.
    nextBlock() {
      const hi = this.bits(24), lo = this.bits(24);
      if (hi === EOS_HI && lo === EOS_LO) {
        const want = this.bits32();
        if (want !== this.streamCRC) throw errCrc();
        this.inStream = false;
        return false;
      }
      if (hi !== MAGIC_HI || lo !== MAGIC_LO) throw errBroken();
      const blockCRC = this.bits32();
      const randomised = this.bits(1);
      const origPtr = this.bits(24);
      const nblock = this.decodeMtf();
      if (origPtr >= nblock) throw errBroken();
      const got = this.inverseBwtAndRle(nblock, origPtr, randomised === 1);
      if (got !== blockCRC) throw errCrc();
      this.streamCRC = ((((this.streamCRC << 1) | (this.streamCRC >>> 31)) >>> 0) ^ blockCRC) >>> 0;
      return true;
    }

    // --- таблицы Хаффмана ----------------------------------------------------
    buildTables(nGroups, alphaSize) {
      const lens = this.lens, limit = this.limit, base = this.base, perm = this.perm;
      const stride = MAX_CODE_LEN + 2;
      for (let g = 0; g < nGroups; g++) {
        const lo = g * MAX_ALPHA, lb = g * stride;
        let minLen = 32, maxLen = 0;
        for (let i = 0; i < alphaSize; i++) {
          const L = lens[lo + i];
          if (L > maxLen) maxLen = L;
          if (L < minLen) minLen = L;
        }
        // Канонический алгоритм из спецификации: limit[] — верхняя граница кода
        // данной длины, base[] — сдвиг до начала её диапазона в perm[].
        let pp = 0;
        for (let L = minLen; L <= maxLen; L++) {
          for (let i = 0; i < alphaSize; i++) if (lens[lo + i] === L) perm[g * MAX_ALPHA + pp++] = i;
        }
        for (let i = 0; i < stride; i++) { base[lb + i] = 0; limit[lb + i] = 0; }
        for (let i = 0; i < alphaSize; i++) base[lb + lens[lo + i] + 1]++;
        for (let i = 1; i < stride; i++) base[lb + i] += base[lb + i - 1];
        let vec = 0;
        for (let L = minLen; L <= maxLen; L++) {
          vec += base[lb + L + 1] - base[lb + L];
          limit[lb + L] = vec - 1;
          vec <<= 1;
        }
        for (let L = minLen + 1; L <= maxLen; L++) {
          base[lb + L] = ((limit[lb + L - 1] + 1) << 1) - base[lb + L];
        }
        this.minLens[g] = minLen;
      }
    }

    // --- MTF + RLE2: из битов в байты блока (ещё в порядке BWT) ---------------
    decodeMtf() {
      // Карта использованных байтов: 16 бит «есть ли группа», затем по 16 бит на группу.
      const inUse = this.inUse, seqToUnseq = this.seqToUnseq;
      inUse.fill(0);
      const used16 = this.bits(16);
      for (let i = 0; i < 16; i++) {
        if (used16 & (0x8000 >>> i)) {
          const m = this.bits(16);
          for (let j = 0; j < 16; j++) if (m & (0x8000 >>> j)) inUse[i * 16 + j] = 1;
        }
      }
      let nInUse = 0;
      for (let i = 0; i < 256; i++) if (inUse[i]) seqToUnseq[nInUse++] = i;
      if (nInUse === 0) throw errBroken();
      const alphaSize = nInUse + 2;

      const nGroups = this.bits(3);
      if (nGroups < 2 || nGroups > MAX_GROUPS) throw errBroken();
      let nSelectors = this.bits(15);
      if (nSelectors < 1) throw errBroken();
      // Селекторы записаны MTF-кодом по списку групп, сами номера — унарно.
      const selectors = this.selectors;
      const pos = new Uint8Array(MAX_GROUPS);
      for (let i = 0; i < nGroups; i++) pos[i] = i;
      const tmp = new Uint8Array(nSelectors > MAX_SELECTORS ? MAX_SELECTORS : nSelectors);
      for (let i = 0; i < nSelectors; i++) {
        let j = 0;
        while (this.bits(1)) { j++; if (j >= nGroups) throw errBroken(); }
        // Некоторые кодеры «округляют» число селекторов вверх — лишние не нужны.
        if (i < MAX_SELECTORS) tmp[i] = j;
      }
      if (nSelectors > MAX_SELECTORS) nSelectors = MAX_SELECTORS;
      for (let i = 0; i < nSelectors; i++) {
        const v = tmp[i];
        const g = pos[v];
        for (let k = v; k > 0; k--) pos[k] = pos[k - 1];
        pos[0] = g;
        selectors[i] = g;
      }

      // Длины кодов записаны дельтами: бит «продолжать», затем бит «+1/-1».
      const lens = this.lens;
      for (let g = 0; g < nGroups; g++) {
        let cur = this.bits(5);
        const lo = g * MAX_ALPHA;
        for (let i = 0; i < alphaSize; i++) {
          for (;;) {
            if (cur < 1 || cur > 20) throw errBroken();
            if (!this.bits(1)) break;
            if (this.bits(1)) cur--; else cur++;
          }
          lens[lo + i] = cur;
        }
      }
      this.buildTables(nGroups, alphaSize);

      // Собственно декодирование. Битовое состояние держим в локальных
      // переменных: в этом цикле счёт идёт на десятки миллионов символов.
      const inp = this.in, inLen = inp.length;
      let bb = this.bb, bc = this.bc, p = this.pos;
      const limit = this.limit, base = this.base, perm = this.perm, minLens = this.minLens;
      const stride = MAX_CODE_LEN + 2;
      const tt = this.tt, cftab = this.cftab;
      const mtf = this.mtf;
      for (let i = 0; i < nInUse; i++) mtf[i] = i;
      cftab.fill(0);

      const EOB = alphaSize - 1;
      const blockLimit = this.blockSize;
      let nblock = 0;
      let groupNo = -1, groupPos = 0;
      let lb = 0, po = 0, zn0 = 0;
      let es = 0, N = 0;

      for (;;) {
        if (groupPos === 0) {
          groupNo++;
          if (groupNo >= nSelectors) throw errBroken();
          groupPos = GROUP_SIZE;
          const g = selectors[groupNo];
          lb = g * stride; po = g * MAX_ALPHA; zn0 = minLens[g];
        }
        groupPos--;

        let zn = zn0;
        while (bc < zn) {
          if (p >= inLen) { this.pos = p; this.bb = bb; this.bc = bc; throw errTrunc(); }
          bb = ((bb << 8) | inp[p++]) >>> 0; bc += 8;
        }
        let zvec = (bb >>> (bc - zn)) & ((1 << zn) - 1);
        bc -= zn;
        while (zvec > limit[lb + zn]) {
          zn++;
          if (zn > MAX_CODE_LEN) throw errBroken();
          if (bc === 0) {
            if (p >= inLen) { this.pos = p; this.bb = bb; this.bc = bc; throw errTrunc(); }
            bb = ((bb << 8) | inp[p++]) >>> 0; bc += 8;
          }
          zvec = ((zvec << 1) | ((bb >>> (bc - 1)) & 1)) >>> 0;
          bc--;
        }
        const idx = zvec - base[lb + zn];
        if (idx < 0 || idx >= alphaSize) throw errBroken();
        const sym = perm[po + idx];

        if (sym <= 1) {
          // RUNA/RUNB — длина серии в бижективной системе счисления по основанию 2.
          if (N === 0) { es = 0; N = 1; }
          es += (sym + 1) * N;
          N <<= 1;
          if (es > blockLimit) throw errBroken();
          continue;
        }
        if (N !== 0) {
          // Серия относится к байту, который сейчас в начале MTF-списка.
          const b = this.seqToUnseq[mtf[0]];
          if (nblock + es > blockLimit) throw errBroken();
          cftab[b] += es;
          for (let k = 0; k < es; k++) tt[nblock++] = b;
          es = 0; N = 0;
        }
        if (sym === EOB) break;

        const nn = sym - 1;
        const v = mtf[nn];
        // copyWithin — нативный memmove, заметно быстрее ручного цикла.
        mtf.copyWithin(1, 0, nn);
        mtf[0] = v;
        const b = this.seqToUnseq[v];
        if (nblock >= blockLimit) throw errBroken();
        cftab[b]++;
        tt[nblock++] = b;
      }

      this.bb = bb; this.bc = bc; this.pos = p;
      if (nblock === 0) throw errBroken();
      return nblock;
    }

    // --- обратный BWT + финальный RLE + CRC блока ----------------------------
    inverseBwtAndRle(nblock, origPtr, randomised) {
      const tt = this.tt, cftab = this.cftab;
      // cftab уже содержит частоты байтов, превращаем в префиксные суммы.
      let sum = 0;
      for (let i = 0; i < 256; i++) { const c = cftab[i]; cftab[i] = sum; sum += c; }
      if (sum !== nblock) throw errBroken();
      // Классический трюк bzip2: в старшие 24 бита той же ячейки кладём ссылку
      // на следующий символ, отдельный массив под T^-1 не нужен.
      for (let i = 0; i < nblock; i++) {
        const uc = tt[i] & 0xff;
        tt[cftab[uc]] |= (i << 8);
        cftab[uc]++;
      }

      let tPos = tt[origPtr] >>> 8;
      let left = nblock;
      let crc = -1;                 // 0xFFFFFFFF в знаковом виде
      const table = CRC_TABLE;
      let out = this.out, outLen = this.outLen;
      let cap = out.length;

      // Состояние финального RLE: четыре одинаковых байта + байт-счётчик.
      let prev = -1, run = 0;
      let rNToGo = 0, rTPos = 0;

      while (left > 0) {
        const cell = tt[tPos];
        let b = cell & 0xff;
        tPos = cell >>> 8;
        left--;
        if (randomised) {
          if (rNToGo === 0) { rNToGo = RAND_NUMS[rTPos]; rTPos = (rTPos + 1) & 511; }
          rNToGo--;
          if (rNToGo === 1) b ^= 1;
        }

        if (run === 4) {
          // Счётчик приходит после четвёрки; дальше серия считается с нуля.
          if (outLen + b > cap) {
            this.out = out; this.outLen = outLen;
            this.grow(outLen + b);
            out = this.out; cap = out.length;
          }
          for (let k = 0; k < b; k++) {
            out[outLen++] = prev;
            crc = (crc << 8) ^ table[((crc >>> 24) ^ prev) & 0xff];
          }
          run = 0; prev = -1;
          continue;
        }
        if (b === prev) run++; else { run = 1; prev = b; }
        if (outLen >= cap) {
          this.out = out; this.outLen = outLen;
          this.grow(outLen + 1);
          out = this.out; cap = out.length;
        }
        out[outLen++] = b;
        crc = (crc << 8) ^ table[((crc >>> 24) ^ b) & 0xff];
      }

      this.out = out; this.outLen = outLen;
      return (~crc) >>> 0;
    }

    // Один шаг работы: либо блок, либо переход к следующему потоку.
    // false — распаковка закончена.
    step() {
      if (this.done) return false;
      if (!this.inStream) {
        if (!this.startStream()) { this.done = true; return false; }
      }
      if (!this.nextBlock()) {
        // Поток закончился корректно; за ним может идти ещё один.
        if (!this.startStream()) { this.done = true; return false; }
      }
      return true;
    }

    result() {
      const waste = this.out.length - this.outLen;
      // Лишний запас в буфере — это в основном незатронутые страницы, которые ОС
      // и так не держит в памяти. Поэтому подрезаем копией только небольшие
      // результаты: на 400 МБ такая копия дала бы пик вдвое выше самих данных.
      if (this.outLen < (1 << 26) && waste > (1 << 20) && waste > this.outLen * 0.25) {
        return this.out.slice(0, this.outLen);
      }
      return this.out.subarray(0, this.outLen);
    }
  }

  function prepare(u8, who) {
    u8 = toU8(u8, who);
    if (u8.length === 0) throw errNotBz2();
    if (!isBzip2(u8)) throw errNotBz2();
    return new Bunzip(u8);
  }

  function decompress(u8) {
    const d = prepare(u8, 'decompress');
    while (d.step());
    return d.result();
  }

  async function decompressAsync(u8, opts) {
    opts = opts || {};
    const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
    const yieldEvery = opts.yieldEvery === undefined ? 50 : opts.yieldEvery;
    const d = prepare(u8, 'decompressAsync');
    const total = d.in.length;
    const sleep = () => new Promise(res => setTimeout(res, 0));
    let lastPct = 0, lastYield = Date.now();
    const report = () => {
      if (!onProgress) return;
      // Прогресс считаем по съеденному входу: длину результата заранее не знаем.
      let pct = total > 0 ? (d.pos / total) * 100 : 100;
      if (pct > 100) pct = 100;
      if (pct < lastPct) pct = lastPct;
      lastPct = pct;
      try { onProgress(pct); } catch (e) { /* колбэк UI не должен ронять распаковку */ }
    };
    report();
    while (d.step()) {
      const now = Date.now();
      if (now - lastYield >= yieldEvery) {
        report();
        await sleep();
        lastYield = Date.now();
      }
    }
    lastPct = 100;
    if (onProgress) { try { onProgress(100); } catch (e) { /* ignore */ } }
    return d.result();
  }

  const api = { isBzip2, decompress, decompressAsync, version: '1.0.0' };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else globalThis.DIQBunzip = api;
})();
