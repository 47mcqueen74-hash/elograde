/* ===========================================================================
   Радар CS2 на canvas, версия 2.
   ---------------------------------------------------------------------------
   Подложка — официальный радар карты из CS2 с калибровкой pos_x / pos_y /
   scale (проверено на реальной демке: 99.6% позиций на проходимых пикселях).

   Что нового во второй версии:
   • плавное воспроизведение: кадры интерполируются, скорость 1× — реальное
     время матча;
   • выстрелы видны как трассеры с дульной вспышкой; если выстрел попал,
     трассер идёт в жертву, над ней всплывает урон;
   • гранаты анимированы: дым раскрывается и тает, огонь мерцает, флешка и
     HE дают вспышку и ударную волну, у дыма и огня есть таймер;
   • клип «5 секунд до и после смерти» (Replay.setRange).

   Цвета сторон берутся из данных конкретного раунда, поэтому после смены
   половин они переворачиваются сами. Разбираемый игрок обведён белым
   кольцом — это форма, а не цвет, её видно при любом цветовосприятии.
   =========================================================================== */

(function (root) {
  'use strict';

  // Базовые цвета сторон и их светлые/тёмные пары для объёмного маркера
  const CT = '#5aa7ff';
  const T = '#ff7766';
  const SHADE = {
    [CT]: ['#a9d3ff', '#2f7fe0'],
    [T]: ['#ffb6a6', '#e04e40'],
  };
  const SIDE_T = 2, SIDE_CT = 3;

  // Радиусы в игровых юнитах: дым на радаре того же размера, что в игре.
  const SMOKE_RADIUS = 144;
  const FIRE_RADIUS = 128;
  const HE_RADIUS = 240;

  const TWO_PI = Math.PI * 2;

  // Шрифт номеров: Outfit Black — современный геометрический гротеск.
  // Встроен прямо сюда: только цифры 0-9, около 2 КБ, лицензия SIL OFL 1.1.
  const NUM_FONT = "'DIQNum', 'Inter', system-ui, sans-serif";
  const NUM_FONT_DATA = 'data:font/woff;base64,d09GRgABAAAAAAekAA8AAAAACaAAARmaAAAAAAAAAAAAAAAAAAAAAAAAAABHUE9TAAAGmAAAALUAAAEKLTcmLUdTVUIAAAdQAAAAKQAAACq4+rj0T1MvMgAAAcgAAABGAAAAYHR2c/ZTVEFUAAAHfAAAACcAAAAqeZpsEWNtYXAAAAI8AAAALAAAADQADACMZ2FzcAAABpAAAAAIAAAACAAAABBnbHlmAAACiAAAAvIAAAPs3Ss3a2hlYWQAAAFYAAAANgAAADYlXLx5aGhlYQAAAZAAAAAgAAAAJAZ7AblobXR4AAACEAAAACwAAAAsGOgAxWxvY2EAAAJwAAAAGAAAABgEgAVjbWF4cAAAAbAAAAAYAAAAIAAPAD9uYW1lAAAFfAAAAP0AAAHQKLZFSnBvc3QAAAZ8AAAAEwAAACD/nwAycHJlcAAAAmgAAAAHAAAAB2gGjIUAAQAAAAEZmtV+iLVfDzz1AAMD6AAAAADc2+X+AAAAAObYeTYAA//0Ao4C1AAAAAYAAgAAAAAAAHicY2BkYGB+8e8PAwPTEgZmBl6mPgagCArgBgBzawQ5eJxjYGRgYOBmsGNgZgABRgY0AAAHzABPeJxjYGFKZ25hYGVgYOpiimBgYPCG0IxxDEaM6gyogBGZk1aUmM5wgMGAwZL5xb8/DAzMLxhZYGoY3zCdAFIKDJwAAT8MSgAAApkAOwKkABYBkQANAksADQJCAAcCagAOAj8AAwJIABACFAANAkAAFQJIABB4nGNgYGBiYGBgBmIRIMkIplkYFIA0CxCC+Jb//wNJg////18E8xkAUcsGlbgB/4WwBI0AAAAAAAAyAEUAdQC1ANEBEQFMAWIBvAH2eJx1k8tPE1EYxe+9BQZCLTTM3NIpFGamM9MKLfY5LbEUSko7aiAFH9TwcGFc2BJpCIEoEINhRQKJrk0Um5qw1IgxrozRsGMDxgQ1/ge4cGXC6J0WLb42XzLJvXN+53znAgTw969oDe2CBtAGQIKXpGAgFPL7MGbomhrZFwoFA5Ik8DU1DI0xHBlbH06vjY2vp9Nr42LAZgtIDn0aJx9ns8WJiWIuV5zY9GRisdEuz2gslukCAIETAMBRtA0MgAJgxuw3wyDH3H2rPYN9aPswjByFQvkU8hKSZtAKwBzsQUSZCFNyhacBBRWOoWGLmalzS3w3t9y5mknPxvAp6elBEc5lod3cypoEl8s7O5CKXFddqYRj82o2UtC1idMOQtEKeCCXvMoKxv6KRUqpKBmCioUSCSYFDefuuBfNA6K9y9YScNBu4yVBYUIXferK1v29De0N/HjP6O+61dxGSzabRFdX52rrfeO96o0eOJB9AZ8vFbIRQPRNxN/lUgq1wEgcNvkNlG6HIoGY3u3u74QQ1l5/ge81Z5YQr8AH2hX9noFwO8k9OxD+x92DfnHL5LeyzDGwSl11L5kTYruHJVtqD9PYfrLTPjLdnVz+oIpPxDkMN8rc2GWzdVjphtsNdF18qlfNx+DpXjiqvXxY2ksj0Q8TfQaIPxui6CIV0b9q4hhcVLt3Ph2cNbe5xYHpfnVhyCpjLFtL0xjPJ89fgF5tq9HqoPum+pP5eNHiYlmXpTyPOoOoo7TADNHTO0Nd+/xqT9uH38Jo/PAR6U05Waa02V3AAS+IVlqsUB50vM2UbEf/wm3yhcpVIx+wPT0fdybdBmekLTqVSuWi9oizypN0xufTFoGmBUt5shzHsjxvVCajweFALUd5U1Ik4/dnIlLKS3G1geFgdFIp0ALGPE3zGAs0dHBWVuBYq6D7ayQjTJhLqc40WUxI+O3xUQbDH5hpPc5OKZHvVxcHhxZIwPXHQoVnKmGW8tV24M3jof4AY8nRCwAAeJx1kMFKw1AURM9rayFBuuy6S4Vak2ykulJBumuRUhfiQou+pFUjSVz4R36FX+AHdenkJYVGKOGSuXPnzh0e4JHRxnQ84FtVYUNfXYVb9PipcZshvzXu7GgOOGdT4y59E1XYGA7NpMY+vplzTcoHX7qaYIkpGBARqEKhuZhn/ad8avIiTTmfSZ2y0mTp+ks3jcVl5OqPnE8h31w5TvVZtxlL98RIWylvYnddE3FN5oQbce9COcf/EpS5Es1ulcFq8sqjbofyDpU94ELKTJwVanpuNxfaLNMm7sagsWulLsSn8s25FzdirIo442GP3538ti945fIsWf8B9+NFKgAAAHicY2BmAIP/cxiMGLAAACqDAdEAAAEAAf//AA94nE2OsQ4BURBFzz67dvcVPkGlUKtUKlEp1RIJFVGI+BZf4YuUCoVsIYJoxp2nkZc78+bemTtDBkR6DAjjyXRGZ7PYb+mQi8cM17P1arel8l9CTlCVJXRTZ6QvhyEjxsxZcuDISV2ZXpQeaClW1qQp96jsneKDNsEutFQXUtrKlZ2JUly/+TZxeeIb8W/fq+iOzhaaLu2aHGsh2kdO4a/DFb+i1B38WKGwp+buUl/U8AXtdz6HAAAAeJxjYGRgYOBiUGPQYGBycfMJYeDLSSzJY5BgYAGKM/z/zwAHAG2XBV0AAAB4nGNgZGBk4ABiBgYRMCnDwFSenlHCCGIzgUUYGLmYWxgYACy5ApAA';
  let fontPromise = null;
  function ensureFont() {
    if (fontPromise) return fontPromise;
    try {
      const ff = new FontFace('DIQNum', `url(${NUM_FONT_DATA})`, { weight: '900' });
      document.fonts.add(ff);
      fontPromise = ff.load().catch(() => null);
    } catch (e) { fontPromise = Promise.resolve(); }
    return fontPromise;
  }

  function sideColor(side) {
    return side === SIDE_CT ? CT : side === SIDE_T ? T : '#9aa3b5';
  }

  function rgba(hex, a) {
    const n = parseInt(hex.slice(1), 16);
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
  }

  function shortName(s, n) {
    s = String(s || '');
    return s.length > n ? s.slice(0, n - 1) + '…' : s;
  }

  function escHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  const clamp01 = (v) => Math.max(0, Math.min(1, v));
  const easeOut = (v) => 1 - Math.pow(1 - clamp01(v), 3);

  // Детерминированный шум: форма облака дыма не должна прыгать между кадрами
  function hash(a, b) {
    let h = (Math.imul(a | 0, 374761393) + Math.imul(b | 0, 668265263)) | 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
  }

  function lerpAngle(a, b, t) {
    let d = ((b - a + 540) % 360) - 180;
    return a + d * t;
  }

  // --- загрузка радаров -----------------------------------------------------
  const IMG_CACHE = new Map();

  function loadImage(url) {
    if (IMG_CACHE.has(url)) return IMG_CACHE.get(url);
    const p = new Promise((resolve) => {
      const im = new Image();
      im.onload = () => resolve(im);
      im.onerror = () => resolve(null);
      im.src = url;
    });
    IMG_CACHE.set(url, p);
    return p;
  }

  // Подготовленная подложка: чуть приглушённая и холоднее оригинала, чтобы
  // цветные маркеры и эффекты были главными. Считается один раз на карту.
  const PREPARED = new WeakMap();
  function prepare(img) {
    if (!img) return null;
    if (PREPARED.has(img)) return PREPARED.get(img);
    const c = document.createElement('canvas');
    c.width = img.naturalWidth || img.width;
    c.height = img.naturalHeight || img.height;
    const g = c.getContext('2d');
    try { g.filter = 'saturate(0.72) brightness(0.86) contrast(1.06)'; } catch (e) { /* старый Safari */ }
    g.drawImage(img, 0, 0);
    g.filter = 'none';
    // Холодный тон поверх: карта в одной гамме с интерфейсом
    g.globalCompositeOperation = 'source-atop';
    g.fillStyle = 'rgba(40,60,90,.16)';
    g.fillRect(0, 0, c.width, c.height);
    g.globalCompositeOperation = 'source-over';
    PREPARED.set(img, c);
    return c;
  }

  /* --- номер-«наклейка»: цифра, выгнутая по форме круга --------------------
     Цифра рисуется во вспомогательный холст, её габарит растягивается на
     квадрат, а квадрат отображается в круг (эллиптическое отображение
     квадрата в диск). Так цифра выпучивается и сама образует круг, как на
     наклейках с номерами. Готовые картинки кэшируются.                     */
  const BADGES = new Map();
  const BADGE_PX = 128;

  function discToSquare(u, v) {
    const u2 = u * u, v2 = v * v, t = 2 * Math.SQRT2;
    const x = 0.5 * Math.sqrt(Math.max(0, 2 + u2 - v2 + t * u)) -
              0.5 * Math.sqrt(Math.max(0, 2 + u2 - v2 - t * u));
    const y = 0.5 * Math.sqrt(Math.max(0, 2 - u2 + v2 + t * v)) -
              0.5 * Math.sqrt(Math.max(0, 2 - u2 + v2 - t * v));
    return [x, y];
  }

  function makeBadge(num, side) {
    const key = num + ':' + side;
    if (BADGES.has(key)) return BADGES.get(key);
    const N = BADGE_PX;
    const text = String(num);

    // 1. Цифра крупно, на прозрачном фоне
    const src = document.createElement('canvas');
    src.width = src.height = N * 3;
    const S = src.width;
    const g = src.getContext('2d');
    const fs = N * 1.35;
    g.font = `900 ${fs}px ${NUM_FONT}`;
    try { g.letterSpacing = text.length > 1 ? `${-fs * 0.06}px` : '0px'; } catch (e) { /* ignore */ }
    g.textAlign = 'center';
    g.textBaseline = 'alphabetic';
    const m = g.measureText(text);
    const asc = m.actualBoundingBoxAscent || fs * 0.72;
    const desc = m.actualBoundingBoxDescent || 0;
    const left = m.actualBoundingBoxLeft || m.width / 2;
    const right = m.actualBoundingBoxRight || m.width / 2;
    const cx = S / 2, base = S / 2 + (asc - desc) / 2;
    g.fillStyle = '#ffffff';
    g.fillText(text, cx, base);
    const bx0 = cx - left, bx1 = cx + right, by0 = base - asc, by1 = base + desc;
    const sd = g.getImageData(0, 0, S, S).data;

    // 2. Круг цвета стороны
    const out = document.createElement('canvas');
    out.width = out.height = N;
    const o = out.getContext('2d');
    const col = sideColor(side);
    const [hi, lo] = SHADE[col] || [col, col];
    const grd = o.createLinearGradient(0, 0, N, N);
    grd.addColorStop(0, hi); grd.addColorStop(1, lo);
    o.fillStyle = grd;
    o.beginPath(); o.arc(N / 2, N / 2, N / 2 - 1, 0, TWO_PI); o.fill();

    // 3. Цифра, слегка выгнутая по форме круга: пропорции сохраняются,
    // отображение квадрата в диск подмешивается наполовину, поэтому цифра
    // выпучивается к ободу, но остаётся узнаваемой
    const img = o.getImageData(0, 0, N, N);
    const d = img.data;
    const R = N / 2 * 0.86;
    const blend = 0.55;
    const scale = Math.max(bx1 - bx0, by1 - by0);
    const mx0 = (bx0 + bx1) / 2, my0 = (by0 + by1) / 2;
    for (let py = 0; py < N; py++) {
      for (let px = 0; px < N; px++) {
        const u = (px + 0.5 - N / 2) / R, v = (py + 0.5 - N / 2) / R;
        if (u * u + v * v > 1.4) continue;
        const [qx, qy] = discToSquare(Math.max(-1, Math.min(1, u)), Math.max(-1, Math.min(1, v)));
        const wx = u + (qx - u) * blend, wy = v + (qy - v) * blend;
        const sx = mx0 + wx * scale / 2, sy = my0 + wy * scale / 2;
        const ix = Math.floor(sx), iy = Math.floor(sy);
        if (ix < 0 || iy < 0 || ix >= S - 1 || iy >= S - 1) continue;
        const fx = sx - ix, fy = sy - iy;
        const i00 = (iy * S + ix) * 4 + 3, i10 = i00 + 4, i01 = i00 + S * 4, i11 = i01 + 4;
        const a = (sd[i00] * (1 - fx) * (1 - fy) + sd[i10] * fx * (1 - fy) +
                   sd[i01] * (1 - fx) * fy + sd[i11] * fx * fy) / 255;
        if (a <= 0.002) continue;
        const k = (py * N + px) * 4;
        d[k] = d[k] * (1 - a) + 255 * a;
        d[k + 1] = d[k + 1] * (1 - a) + 255 * a;
        d[k + 2] = d[k + 2] * (1 - a) + 255 * a;
      }
    }
    o.putImageData(img, 0, 0);

    // 4. Обод
    o.lineWidth = N * 0.055;
    o.strokeStyle = '#0a0d14';
    o.beginPath(); o.arc(N / 2, N / 2, N / 2 - N * 0.028, 0, TWO_PI); o.stroke();

    BADGES.set(key, out);
    return out;
  }

  function badgeURL(num, side) {
    try { return makeBadge(num, side).toDataURL('image/png'); } catch (e) { return ''; }
  }

  class Radar {
    /**
     * opts.map:       { name, min_x, min_y, max_x, max_y, image_url }
     * opts.calib:     { pos_x, pos_y, scale, size, threshold_z, lower } | null
     * opts.radarBase: откуда брать картинки радаров
     * opts.tooltip:   элемент всплывающей подсказки
     */
    constructor(canvas, opts) {
      opts = opts || {};
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.map = opts.map || {};
      this.calib = opts.calib || null;
      this.radarBase = opts.radarBase || 'radars/';
      this.tooltipEl = opts.tooltip || null;
      // Номера игроков: steamid -> число. С номерами ники на карте не
      // пишутся, а список «номер — игрок» выводится под радаром.
      this.numbers = opts.numbers || null;
      this.showNames = opts.showNames != null ? !!opts.showNames : !this.numbers;
      this.onPlayers = null;
      this.dpr = Math.min(window.devicePixelRatio || 1, 2);

      this.size = 0;
      this.images = { upper: null, lower: null };
      this.level = 'upper';
      this.frame = null;
      this.hover = null;
      this._hit = [];

      // Вид: центр и масштаб в пикселях радара (0..1024)
      this.view = { cx: 512, cy: 512, zoom: 1 };
      this._drag = null;

      this._loadRadar();
      ensureFont().then(() => { if (!Radar._fontReady) { BADGES.clear(); Radar._fontReady = true; } this.draw(); });
      this._resize();
      this._ro = new ResizeObserver(() => this._resize());
      this._ro.observe(canvas.parentElement || canvas);
      this._bindMouse();
    }

    destroy() { if (this._ro) this._ro.disconnect(); }

    /* --- координаты -------------------------------------------------------- */
    toRadar(x, y) {
      const c = this.calib;
      if (c) return [(x - c.pos_x) / c.scale, (c.pos_y - y) / c.scale];
      const m = this.map;
      const span = (m.max_x - m.min_x) || 1;
      const s = 1024 / span;
      return [(x - m.min_x) * s, (m.max_y - y) * s];
    }

    radarSize() { return (this.calib && this.calib.size) || 1024; }

    toScreen(rx, ry) {
      const k = (this.size / this.radarSize()) * this.view.zoom;
      return [(rx - this.view.cx) * k + this.size / 2,
              (ry - this.view.cy) * k + this.size / 2];
    }

    px(x, y) { const [rx, ry] = this.toRadar(x, y); return this.toScreen(rx, ry); }

    // Сколько пикселей экрана в одном игровом юните
    unitScale() {
      const per = this.calib ? 1 / this.calib.scale
        : 1024 / ((this.map.max_x - this.map.min_x) || 1);
      return per * (this.size / this.radarSize()) * this.view.zoom;
    }

    levelOfZ(z) {
      const c = this.calib;
      if (!c || !c.lower || z == null) return 'upper';
      return z < c.threshold_z ? 'lower' : 'upper';
    }

    setLevel(level) {
      if (level === this.level) return;
      this.level = level;
      this.draw();
      if (this.onLevel) this.onLevel(level);
    }

    hasLevels() { return !!(this.calib && this.calib.lower); }

    /* --- вид ---------------------------------------------------------------- */
    resetView() {
      this.view = { cx: this.radarSize() / 2, cy: this.radarSize() / 2, zoom: 1 };
      this.draw();
    }

    /** Приблизить так, чтобы все точки (игровые координаты) были видны. */
    focusOn(points, padUnits) {
      if (!points || !points.length) { this.resetView(); return; }
      padUnits = padUnits || 650;
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const [x, y] of points) {
        const [rx, ry] = this.toRadar(x, y);
        minX = Math.min(minX, rx); maxX = Math.max(maxX, rx);
        minY = Math.min(minY, ry); maxY = Math.max(maxY, ry);
      }
      const per = this.calib ? 1 / this.calib.scale : 1;
      const pad = padUnits * per;
      minX -= pad; minY -= pad; maxX += pad; maxY += pad;
      const span = Math.max(maxX - minX, maxY - minY, 220);
      const zoom = Math.max(1, Math.min(4, this.radarSize() / span));
      this.view = { cx: (minX + maxX) / 2, cy: (minY + maxY) / 2, zoom };
      this._clampView();
      this.draw();
    }

    _clampView() {
      const S = this.radarSize();
      const half = S / 2 / this.view.zoom;
      this.view.cx = Math.max(half, Math.min(S - half, this.view.cx));
      this.view.cy = Math.max(half, Math.min(S - half, this.view.cy));
      if (this.view.zoom <= 1.001) { this.view.cx = S / 2; this.view.cy = S / 2; }
    }

    /* --- ресурсы ------------------------------------------------------------ */
    _loadRadar() {
      const name = this.map.name;
      if (this.calib && name) {
        loadImage(`${this.radarBase}${name}.webp`).then((im) => {
          this.images.upper = prepare(im); this.draw();
        });
        if (this.calib.lower) {
          loadImage(`${this.radarBase}${name}_lower.webp`).then((im) => {
            this.images.lower = prepare(im); this.draw();
          });
        }
      } else if (this.map.image_url) {
        loadImage(this.map.image_url).then((im) => {
          this.images.upper = prepare(im); this.draw();
        });
      }
    }

    _resize() {
      const parent = this.canvas.parentElement;
      const w = Math.max(240, parent ? parent.clientWidth : 600);
      this.size = Math.round(w);
      this.canvas.width = Math.round(this.size * this.dpr);
      this.canvas.height = Math.round(this.size * this.dpr);
      this.canvas.style.height = this.size + 'px';
      this._vignette = null;
      this.draw();
    }

    /* --- мышь: подсказки, зум, перетаскивание ------------------------------- */
    _bindMouse() {
      const cv = this.canvas;
      const pos = (e) => {
        const r = cv.getBoundingClientRect();
        return [(e.clientX - r.left) * (this.size / r.width),
                (e.clientY - r.top) * (this.size / r.height), r];
      };

      cv.addEventListener('wheel', (e) => {
        e.preventDefault();
        const [mx, my] = pos(e);
        const k = (this.size / this.radarSize()) * this.view.zoom;
        const rx = (mx - this.size / 2) / k + this.view.cx;
        const ry = (my - this.size / 2) / k + this.view.cy;
        const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
        const z = Math.max(1, Math.min(6, this.view.zoom * factor));
        this.view.zoom = z;
        const k2 = (this.size / this.radarSize()) * z;
        this.view.cx = rx - (mx - this.size / 2) / k2;
        this.view.cy = ry - (my - this.size / 2) / k2;
        this._clampView();
        this.draw();
      }, { passive: false });

      cv.addEventListener('mousedown', (e) => {
        const [mx, my] = pos(e);
        this._drag = { mx, my, cx: this.view.cx, cy: this.view.cy };
        cv.style.cursor = 'grabbing';
      });
      window.addEventListener('mouseup', () => {
        if (this._drag) { this._drag = null; cv.style.cursor = ''; }
      });
      cv.addEventListener('dblclick', () => this.resetView());

      cv.addEventListener('mousemove', (e) => {
        const [mx, my, r] = pos(e);
        if (this._drag) {
          const k = (this.size / this.radarSize()) * this.view.zoom;
          this.view.cx = this._drag.cx - (mx - this._drag.mx) / k;
          this.view.cy = this._drag.cy - (my - this._drag.my) / k;
          this._clampView();
          this.draw();
          return;
        }
        let found = null, best = 16;
        for (const h of this._hit) {
          const d = Math.hypot(h.x - mx, h.y - my);
          if (d < best) { best = d; found = h; }
        }
        const changed = (found && found.key) !== (this.hover && this.hover.key);
        this.hover = found;
        if (this.tooltipEl) {
          if (found) {
            this.tooltipEl.innerHTML = found.label;
            this.tooltipEl.style.left = (e.clientX - r.left + 14) + 'px';
            this.tooltipEl.style.top = (e.clientY - r.top - 10) + 'px';
            this.tooltipEl.classList.add('show');
          } else this.tooltipEl.classList.remove('show');
        }
        if (changed) this.draw();
      });
      cv.addEventListener('mouseleave', () => {
        this.hover = null;
        if (this.tooltipEl) this.tooltipEl.classList.remove('show');
        this.draw();
      });

      // Касания: перетаскивание одним пальцем, когда карта приближена
      cv.addEventListener('touchstart', (e) => {
        if (e.touches.length !== 1) return;
        const [mx, my] = pos(e.touches[0]);
        this._drag = { mx, my, cx: this.view.cx, cy: this.view.cy };
      }, { passive: true });
      cv.addEventListener('touchmove', (e) => {
        if (!this._drag || e.touches.length !== 1 || this.view.zoom <= 1.001) return;
        e.preventDefault();
        const [mx, my] = pos(e.touches[0]);
        const k = (this.size / this.radarSize()) * this.view.zoom;
        this.view.cx = this._drag.cx - (mx - this._drag.mx) / k;
        this.view.cy = this._drag.cy - (my - this._drag.my) / k;
        this._clampView();
        this.draw();
      }, { passive: false });
      cv.addEventListener('touchend', () => { this._drag = null; });
    }

    setFrame(frame) {
      this.frame = frame;
      this.draw();
      if (this.onPlayers && frame && frame.players) this.onPlayers(frame.players);
    }

    numberOf(p) {
      if (!this.numbers) return null;
      const n = this.numbers.get ? this.numbers.get(p.steamid) : this.numbers[p.steamid];
      return n == null ? null : n;
    }

    /* --- рисование ---------------------------------------------------------- */
    draw() {
      const ctx = this.ctx, S = this.size;
      if (!S) return;
      ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);

      // Фон: глубокий тёмно-синий с едва заметной сеткой, как у тактического планшета
      const bg = ctx.createLinearGradient(0, 0, 0, S);
      bg.addColorStop(0, '#0d1219');
      bg.addColorStop(1, '#090c11');
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, S, S);
      this._grid();

      const img = this.level === 'lower' ? this.images.lower : this.images.upper;
      if (img) {
        const [x0, y0] = this.toScreen(0, 0);
        const [x1, y1] = this.toScreen(this.radarSize(), this.radarSize());
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, x0, y0, x1 - x0, y1 - y0);
      } else {
        ctx.fillStyle = '#6f7789';
        ctx.font = '13px system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('загружаю радар', S / 2, S / 2);
        ctx.textAlign = 'left';
      }

      this._hit = [];
      const f = this.frame;
      if (f) {
        const tick = f.tick;
        if (f.grenades) this._grenades(f.grenades, tick);
        if (f.trails) this._trails(f.trails);
        if (f.damages) this._damages(f.damages);
        if (f.shots) this._shots(f.shots);
        if (f.zones) this._zones(f.zones);
        if (f.marks) this._marks(f.marks);
        if (f.bomb) this._bomb(f.bomb, tick);
        if (f.blast) this._blast(f.blast, tick);
        if (f.kills) this._killMarks(f.kills);
        if (f.kill_line) this._killLine(f.kill_line);
        if (f.fx) this._fxUnder(f.fx, tick);
        if (f.players) this._players(f.players, tick);
        if (f.fx) this._fxOver(f.fx, tick);
      }
      this._vignetteLayer();
      if (f && f.hud) this._hud(f.hud);
      if (f && f.killfeed) this._killfeed(f.killfeed);
      if (f && f.actions) this._actions(f.actions);
    }

    _grid() {
      const ctx = this.ctx, S = this.size;
      const step = 32 * this.view.zoom * (S / 700);
      if (step < 10) return;
      ctx.strokeStyle = 'rgba(120,150,190,.05)';
      ctx.lineWidth = 1;
      const [ox, oy] = this.toScreen(0, 0);
      ctx.beginPath();
      for (let x = ((ox % step) + step) % step; x < S; x += step) { ctx.moveTo(x, 0); ctx.lineTo(x, S); }
      for (let y = ((oy % step) + step) % step; y < S; y += step) { ctx.moveTo(0, y); ctx.lineTo(S, y); }
      ctx.stroke();
    }

    _vignetteLayer() {
      const ctx = this.ctx, S = this.size;
      if (!this._vignette) {
        const g = ctx.createRadialGradient(S / 2, S / 2, S * 0.38, S / 2, S / 2, S * 0.75);
        g.addColorStop(0, 'rgba(0,0,0,0)');
        g.addColorStop(1, 'rgba(0,0,0,.45)');
        this._vignette = g;
      }
      ctx.fillStyle = this._vignette;
      ctx.fillRect(0, 0, S, S);
    }

    _onLevel(z) { return this.levelOfZ(z) === this.level; }

    /* --- гранаты ------------------------------------------------------------ */
    _grenades(list, tick) {
      const ctx = this.ctx;
      const u = this.unitScale();
      const tr = 64;   // тиков в секунду; для анимации точность не важна
      // Взрывы HE в этом же кадре: они на время разгоняют дым
      const blasts = [];
      for (const g of list) {
        if (g.kind !== 'he' || g.tick == null || tick == null) continue;
        const dt = tick - g.tick;
        if (dt >= 0 && dt <= 130) blasts.push({ x: g.x, y: g.y, dt });
      }
      for (const g of list) {
        let age = null;
        if (tick != null && g.tick != null) {
          age = tick - g.tick;
          if (age < 0) continue;
          const end = g.expire != null ? g.expire : g.tick;
          if (g.kind === 'smoke' || g.kind === 'molotov') {
            if (tick > end) continue;
          } else if (age > 110) continue;
        }
        const [x, y] = this.px(g.x, g.y);
        const dim = g.z != null && !this._onLevel(g.z);
        ctx.save();
        ctx.globalAlpha = dim ? 0.35 : 1;
        // Режим карты утилиты: вместо облаков — компактные метки точек прилёта
        if (g.icon) {
          this._nadeIcon(x, y, g);
          ctx.restore();
          this._hit.push({ x, y, key: 'u' + g.tick + g.kind + g.x,
                           label: g.label || `<b>${escHtml(g.kind)}</b>` });
          continue;
        }
        const life = (age != null && g.expire) ? clamp01((g.expire - tick) / Math.max(1, g.expire - g.tick)) : null;
        const left = (age != null && g.expire) ? Math.max(0, (g.expire - tick) / tr) : null;

        if (g.kind === 'smoke') {
          // Разгон дыма: чем ближе взрыв, тем сильнее продавливается облако,
          // за пару секунд оно возвращается на место
          let push = 0;
          for (const bl of blasts) {
            const d = Math.hypot(bl.x - g.x, bl.y - g.y);
            if (d > SMOKE_RADIUS * 1.6) continue;
            const near = 1 - d / (SMOKE_RADIUS * 1.6);
            const t = bl.dt / 130;
            const shape = t < 0.12 ? t / 0.12 : Math.pow(1 - (t - 0.12) / 0.88, 1.4);
            push = Math.max(push, near * clamp01(shape));
          }
          this._smoke(x, y, SMOKE_RADIUS * u, age, left, life, g, push);
        }
        else if (g.kind === 'molotov') this._fire(x, y, FIRE_RADIUS * u, age, left, life, g, tick);
        else if (g.kind === 'flash') this._flash(x, y, u, age);
        else if (g.kind === 'he') this._he(x, y, u, age);
        else {
          ctx.strokeStyle = 'rgba(170,178,194,.8)';
          ctx.lineWidth = 1.4;
          ctx.setLineDash([2, 4]);
          ctx.beginPath(); ctx.arc(x, y, 9, 0, TWO_PI); ctx.stroke();
          ctx.setLineDash([]);
        }
        ctx.restore();

        const kindName = { smoke: 'Дым', molotov: 'Огонь', flash: 'Флешка',
                           he: 'Граната HE', decoy: 'Обманка' }[g.kind] || g.kind;
        let label = `<b>${kindName}</b>`;
        if (g.thrower_name) label += ` · ${escHtml(g.thrower_name)}`;
        if (left != null && (g.kind === 'smoke' || g.kind === 'molotov')) label += `<br>ещё ${left.toFixed(1)} с`;
        if (g.by_target) label += '<br><i>твоя</i>';
        if (g.damage) label += `<br>урон ${g.damage}`;
        this._hit.push({ x, y, key: 'g' + g.tick + g.kind + g.x, label });
      }
    }

    /* Метка точки прилёта гранаты для карты утилиты: цвет по типу,
       форма тоже разная, чтобы различать без цвета. */
    _nadeIcon(x, y, g) {
      const ctx = this.ctx;
      const r = g.by_target ? 6.5 : 5.2;
      const style = {
        smoke: ['#dfe4ec', 'rgba(223,228,236,.22)'],
        molotov: ['#ff9a3c', 'rgba(255,154,60,.22)'],
        flash: ['#ffe9a8', 'rgba(255,233,168,.22)'],
        he: ['#ff6b5e', 'rgba(255,107,94,.22)'],
        decoy: ['#9aa3b5', 'rgba(154,163,181,.22)'],
      }[g.kind] || ['#9aa3b5', 'rgba(154,163,181,.22)'];
      ctx.fillStyle = style[1];
      ctx.strokeStyle = style[0];
      ctx.lineWidth = g.by_target ? 2 : 1.2;
      ctx.beginPath();
      if (g.kind === 'he') {
        // ромб
        ctx.moveTo(x, y - r); ctx.lineTo(x + r, y);
        ctx.lineTo(x, y + r); ctx.lineTo(x - r, y);
        ctx.closePath();
      } else if (g.kind === 'molotov') {
        // треугольник
        ctx.moveTo(x, y - r); ctx.lineTo(x + r, y + r * 0.8);
        ctx.lineTo(x - r, y + r * 0.8);
        ctx.closePath();
      } else if (g.kind === 'flash') {
        // квадрат на углу
        ctx.save(); ctx.translate(x, y); ctx.rotate(Math.PI / 4);
        ctx.rect(-r * 0.8, -r * 0.8, r * 1.6, r * 1.6);
        ctx.restore();
      } else {
        ctx.arc(x, y, r, 0, TWO_PI);
      }
      ctx.fill();
      ctx.stroke();
      if (g.by_target) {
        ctx.fillStyle = style[0];
        ctx.beginPath(); ctx.arc(x, y, 1.6, 0, TWO_PI); ctx.fill();
      }
    }

    _timerArc(x, y, r, life, color) {
      if (life == null) return;
      const ctx = this.ctx;
      ctx.lineCap = 'round';
      ctx.strokeStyle = 'rgba(0,0,0,.35)';
      ctx.lineWidth = 3.5;
      ctx.beginPath(); ctx.arc(x, y, r + 3, 0, TWO_PI); ctx.stroke();
      ctx.strokeStyle = color;
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.arc(x, y, r + 3, -Math.PI / 2, -Math.PI / 2 + TWO_PI * life);
      ctx.stroke();
      ctx.lineCap = 'butt';
    }

    _smoke(x, y, R, age, left, life, g, push) {
      const ctx = this.ctx;
      // Раскрытие за ~1.2 с, растворение за последние ~1.5 с
      let grow = age == null ? 1 : 0.35 + 0.65 * easeOut(age / 77);
      const fade = left == null ? 1 : clamp01(left / 1.5);
      push = push || 0;
      // Взрыв разгоняет облако: оно ужимается и редеет
      grow *= 1 - 0.72 * push;
      const r = R * grow;
      ctx.globalAlpha *= (0.35 + 0.65 * fade) * (1 - 0.85 * push);
      const seed = Math.round(g.x) * 31 + Math.round(g.y);
      // Облако из нескольких клубов с мягкими краями
      const puffs = 7;
      for (let i = 0; i < puffs; i++) {
        const a = (i / puffs) * TWO_PI + hash(seed, i) * 0.8;
        const d = r * (0.28 + 0.22 * hash(seed, i + 11));
        const pr = r * (0.5 + 0.18 * hash(seed, i + 23));
        const cx = x + Math.cos(a) * d, cy = y + Math.sin(a) * d;
        const gr = ctx.createRadialGradient(cx, cy, 0, cx, cy, pr);
        gr.addColorStop(0, 'rgba(232,236,244,.42)');
        gr.addColorStop(0.6, 'rgba(206,213,226,.26)');
        gr.addColorStop(1, 'rgba(190,198,214,0)');
        ctx.fillStyle = gr;
        ctx.beginPath(); ctx.arc(cx, cy, pr, 0, TWO_PI); ctx.fill();
      }
      const core = ctx.createRadialGradient(x, y, 0, x, y, r);
      core.addColorStop(0, 'rgba(240,243,248,.62)');
      core.addColorStop(0.75, 'rgba(214,220,232,.40)');
      core.addColorStop(1, 'rgba(200,208,222,.06)');
      ctx.fillStyle = core;
      ctx.beginPath(); ctx.arc(x, y, r, 0, TWO_PI); ctx.fill();
      ctx.globalAlpha = Math.min(1, ctx.globalAlpha / (0.35 + 0.65 * fade));
      this._timerArc(x, y, r, life, 'rgba(255,255,255,.9)');
      if (left != null && r > 24) this._badge(x, y, left.toFixed(0), 'rgba(20,26,36,.72)', '#ffffff');
      // Видимый разгон: клубы дыма разлетаются наружу от взрыва
      if (push > 0.05) {
        const seed2 = Math.round(g.x) * 7 + Math.round(g.y) + 3;
        const R0 = R * (1 + 0.5 * push);
        ctx.save();
        ctx.globalAlpha *= push;
        for (let i = 0; i < 10; i++) {
          const a2 = (i / 10) * TWO_PI + hash(seed2, i) * 0.6;
          const d2 = R0 * (0.75 + 0.3 * hash(seed2, i + 9));
          const pr = R * (0.16 + 0.1 * hash(seed2, i + 19));
          const cx = x + Math.cos(a2) * d2, cy = y + Math.sin(a2) * d2;
          const gr = ctx.createRadialGradient(cx, cy, 0, cx, cy, pr);
          gr.addColorStop(0, 'rgba(226,231,240,.5)');
          gr.addColorStop(1, 'rgba(200,208,220,0)');
          ctx.fillStyle = gr;
          ctx.beginPath(); ctx.arc(cx, cy, pr, 0, TWO_PI); ctx.fill();
        }
        ctx.strokeStyle = 'rgba(235,240,248,.45)';
        ctx.lineWidth = 1.5;
        ctx.setLineDash([6, 6]);
        ctx.beginPath(); ctx.arc(x, y, R0, 0, TWO_PI); ctx.stroke();
        ctx.setLineDash([]);
        ctx.restore();
      }
    }

    _fire(x, y, R, age, left, life, g, tick) {
      const ctx = this.ctx;
      const grow = age == null ? 1 : 0.4 + 0.6 * easeOut(age / 40);
      const r = R * grow;
      const base = ctx.createRadialGradient(x, y, 0, x, y, r);
      base.addColorStop(0, 'rgba(255,196,90,.55)');
      base.addColorStop(0.55, 'rgba(255,120,40,.38)');
      base.addColorStop(1, 'rgba(200,50,20,.10)');
      ctx.fillStyle = base;
      ctx.beginPath(); ctx.arc(x, y, r, 0, TWO_PI); ctx.fill();
      // Языки пламени: мерцают по тикам, поэтому на паузе картинка стоит
      const seed = Math.round(g.x) * 17 + Math.round(g.y);
      const t = (tick || 0) / 5;
      for (let i = 0; i < 9; i++) {
        const a = hash(seed, i) * TWO_PI;
        const d = r * (0.15 + 0.6 * hash(seed, i + 7));
        const fl = 0.55 + 0.45 * Math.sin(t + i * 1.7);
        const fr = r * (0.16 + 0.1 * fl);
        const cx = x + Math.cos(a) * d, cy = y + Math.sin(a) * d;
        const gr = ctx.createRadialGradient(cx, cy, 0, cx, cy, fr);
        gr.addColorStop(0, `rgba(255,236,160,${0.55 * fl})`);
        gr.addColorStop(1, 'rgba(255,120,30,0)');
        ctx.fillStyle = gr;
        ctx.beginPath(); ctx.arc(cx, cy, fr, 0, TWO_PI); ctx.fill();
      }
      ctx.strokeStyle = 'rgba(255,160,70,.85)';
      ctx.lineWidth = 1.4;
      ctx.setLineDash([5, 4]);
      ctx.beginPath(); ctx.arc(x, y, r, 0, TWO_PI); ctx.stroke();
      ctx.setLineDash([]);
      this._timerArc(x, y, r, life, 'rgba(255,190,110,.95)');
      if (left != null && r > 24) this._badge(x, y, left.toFixed(0), 'rgba(60,20,6,.72)', '#ffd9a8');
    }

    _flash(x, y, u, age) {
      const ctx = this.ctx;
      const a = age == null ? 1 : age;
      // Вспышка: белый всплеск и расходящееся кольцо в первые ~0.7 с
      if (age != null && age < 45) {
        const k = age / 45;
        const R = 12 + 30 * easeOut(k) * Math.max(0.6, u * 8);
        const glow = ctx.createRadialGradient(x, y, 0, x, y, R);
        glow.addColorStop(0, `rgba(255,255,255,${0.85 * (1 - k)})`);
        glow.addColorStop(1, 'rgba(255,255,255,0)');
        ctx.fillStyle = glow;
        ctx.beginPath(); ctx.arc(x, y, R, 0, TWO_PI); ctx.fill();
        ctx.strokeStyle = `rgba(255,255,255,${0.6 * (1 - k)})`;
        ctx.lineWidth = 1.6;
        ctx.beginPath(); ctx.arc(x, y, R * 0.8, 0, TWO_PI); ctx.stroke();
      }
      const fade = age == null ? 1 : clamp01(1 - (a - 45) / 65);
      ctx.globalAlpha *= fade;
      this._star(x, y, 6.5, 2.6, '#ffffff');
    }

    _he(x, y, u, age) {
      const ctx = this.ctx;
      const a = age == null ? 200 : age;
      const R = Math.max(16, HE_RADIUS * u);
      const seed = Math.round(x) * 13 + Math.round(y);
      if (a < 34) this._explosion(x, y, R, a / 34, seed, { spikes: 11, shards: 10, wave: 2.5 });
      else if (a < 95) this._smokeCloud(x, y, R * 0.8, (a - 34) / 61, seed, 0.3);
      const fade = age == null ? 1 : clamp01(1 - (a - 95) / 60);
      ctx.globalAlpha *= fade;
      ctx.fillStyle = 'rgba(18,12,9,.6)';
      ctx.beginPath(); ctx.arc(x, y, 5, 0, TWO_PI); ctx.fill();
      ctx.strokeStyle = 'rgba(255,196,120,.85)';
      ctx.lineWidth = 1.6;
      ctx.setLineDash([3, 3]);
      ctx.beginPath(); ctx.arc(x, y, 9, 0, TWO_PI); ctx.stroke();
      ctx.setLineDash([]);
    }

    // Взрыв бомбы: та же форма, но крупнее, дольше и с большим дымом
    _blast(b, tick) {
      if (b.x == null || b.tick == null || tick == null) return;
      const age = tick - b.tick;
      if (age < 0 || age > 220) return;
      const u = this.unitScale();
      const [x, y] = this.px(b.x, b.y);
      const R = Math.max(40, 1500 * u);
      const seed = Math.round(b.x) * 7 + Math.round(b.y);
      if (age < 80) this._explosion(x, y, R, age / 80, seed, { spikes: 15, shards: 18, wave: 4 });
      if (age > 26) this._smokeCloud(x, y, R * 0.9, clamp01((age - 26) / 194), seed + 5, 0.34);
    }

    // Счёт матча и живые игроки — полоска сверху радара.
    // Появление таймера бомбы и сдвиг подписи раунда сглаживаются по времени.
    _hud(h) {
      const ctx = this.ctx, S = this.size;
      const pad = 10, hgt = HUD_H;
      const w = Math.min(S - 24, 252);
      const x0 = (S - w) / 2, y0 = pad;

      // Плавное появление полоски бомбы
      const now = performance.now();
      const dt = this._hudT ? Math.min(240, now - this._hudT) : 16;
      this._hudT = now;
      const target = (h.bomb_left != null && h.bomb_total) ? 1 : 0;
      if (this._barK == null) this._barK = target;
      const step = dt / 260;
      if (this._barK < target) this._barK = Math.min(target, this._barK + step);
      else if (this._barK > target) this._barK = Math.max(target, this._barK - step);
      const bk = this._barK;
      if (Math.abs(bk - target) > 0.002 && !this._hudRaf) {
        this._hudRaf = requestAnimationFrame(() => { this._hudRaf = null; this.draw(); });
      }

      ctx.save();
      ctx.fillStyle = 'rgba(10,13,19,.82)';
      this._roundRect(x0, y0, w, hgt, 9); ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,.1)'; ctx.lineWidth = 1; ctx.stroke();

      const mid = x0 + w / 2, cy = y0 + hgt / 2;
      ctx.textBaseline = 'middle';
      ctx.font = '800 16px system-ui, -apple-system, Segoe UI, sans-serif';
      ctx.textAlign = 'right';
      ctx.fillStyle = CT;
      ctx.fillText(String(h.ct_score), mid - 12, cy + 1);
      ctx.textAlign = 'left';
      ctx.fillStyle = T;
      ctx.fillText(String(h.t_score), mid + 12, cy + 1);
      ctx.textAlign = 'center';
      ctx.fillStyle = 'rgba(230,235,245,.6)';
      ctx.font = '700 12px system-ui, -apple-system, Segoe UI, sans-serif';
      ctx.fillText(':', mid, cy + 1);

      const dots = (cx, n, total, col, dir) => {
        for (let i = 0; i < total; i++) {
          const px = cx + dir * (i * 9);
          ctx.beginPath(); ctx.arc(px, cy, 3.2, 0, TWO_PI);
          if (i < n) { ctx.fillStyle = col; ctx.fill(); }
          else { ctx.strokeStyle = 'rgba(255,255,255,.28)'; ctx.lineWidth = 1.2; ctx.stroke(); }
        }
      };
      dots(x0 + 14, h.ct_alive, h.ct_total, CT, 1);
      dots(x0 + w - 14, h.t_alive, h.t_total, T, -1);

      // Таймер бомбы: красная полоса, утекающая вправо
      let below = y0 + hgt + 10 + bk * 13;
      if (bk > 0.01) {
        const k = h.bomb_left != null && h.bomb_total ? clamp01(h.bomb_left / h.bomb_total) : 0;
        const bw = w * 0.82, bx = S / 2 - bw / 2, by = y0 + hgt + 4 + (1 - bk) * 6, bh = 7;
        ctx.globalAlpha = bk;
        ctx.fillStyle = 'rgba(10,13,19,.85)';
        this._roundRect(bx, by, bw, bh, bh / 2); ctx.fill();
        ctx.strokeStyle = 'rgba(255,255,255,.12)'; ctx.lineWidth = 1; ctx.stroke();
        const fillW = Math.max(2, bw * k);
        ctx.fillStyle = h.bomb_left != null && h.bomb_left <= 10 ? '#ff3b30' : '#e8483c';
        this._roundRect(bx + bw - fillW, by, fillW, bh, bh / 2); ctx.fill();
        if (h.bomb_left != null && h.bomb_left <= 10) {
          const pulse = 0.45 + 0.55 * Math.abs(Math.sin(h.bomb_left * 3));
          ctx.fillStyle = `rgba(255,255,255,${pulse})`;
          ctx.beginPath(); ctx.arc(bx + bw - fillW + bh / 2, by + bh / 2, bh / 2 - 0.5, 0, TWO_PI); ctx.fill();
        }
        ctx.globalAlpha = 1;
      }

      // Уведомления: закладка, разминирование, исход раунда
      if (h.notice) {
        const n = h.notice;
        ctx.font = '700 13px system-ui, -apple-system, Segoe UI, sans-serif';
        ctx.textAlign = 'center';
        const tw = ctx.measureText(n.text).width + 26;
        const nx = S / 2 - tw / 2, ny = below + (h.label ? 14 : 0);
        ctx.globalAlpha = n.alpha == null ? 1 : n.alpha;
        ctx.fillStyle = n.kind === 'bad' ? 'rgba(92,18,14,.92)'
          : n.kind === 'good' ? 'rgba(16,58,32,.92)' : 'rgba(14,18,26,.92)';
        this._roundRect(nx, ny, tw, 26, 8); ctx.fill();
        ctx.strokeStyle = n.kind === 'bad' ? 'rgba(255,110,96,.65)'
          : n.kind === 'good' ? 'rgba(126,224,138,.6)' : 'rgba(255,255,255,.16)';
        ctx.lineWidth = 1; ctx.stroke();
        ctx.fillStyle = n.kind === 'bad' ? '#ffb3ab' : n.kind === 'good' ? '#a8ecb4' : '#e8edf7';
        ctx.fillText(n.text, S / 2, ny + 14);
        ctx.globalAlpha = 1;
      }
      if (h.label) {
        ctx.font = '600 11px system-ui, -apple-system, Segoe UI, sans-serif';
        ctx.fillStyle = 'rgba(214,222,236,.85)';
        ctx.textAlign = 'center';
        ctx.fillText(h.label, mid, below);
      }
      ctx.restore();
      ctx.textBaseline = 'alphabetic';
      ctx.textAlign = 'left';
    }

    /* Лента решений разбираемого игрока: слева сверху, с оценкой 1-100.
       Цвет оценки — от красного к зелёному, чтобы плохое решение было видно
       сразу, не вчитываясь в число. */
    _actions(list) {
      if (!list || !list.length) return;
      const ctx = this.ctx, S = this.size;
      const x0 = 10;
      let y = 10;
      ctx.save();
      ctx.textBaseline = 'middle';
      const sc = clamp01((S - 320) / 260) * 0.25 + 0.75;
      const scoreW = Math.min(S - 24, 252);
      const room = Math.max(140, (S / 2 - scoreW / 2) - x0 - 10);
      const titleF = `700 ${(11.5 * sc).toFixed(1)}px system-ui, -apple-system, Segoe UI, sans-serif`;
      const subF = `600 ${(10.5 * sc).toFixed(1)}px system-ui, -apple-system, Segoe UI, sans-serif`;
      const numF = `800 ${(12.5 * sc).toFixed(1)}px system-ui, -apple-system, Segoe UI, sans-serif`;

      for (const a of list) {
        const col = a.score >= 70 ? '#7ee08a' : a.score >= 45 ? '#ffd166' : '#ff6b5e';
        const h = HUD_H;
        const badge = 30 * sc;
        ctx.font = titleF;
        let title = a.text || '';
        let tw = ctx.measureText(title).width;
        ctx.font = subF;
        let sub = a.sub || '';
        let sw = sub ? ctx.measureText(sub).width + 6 * sc : 0;
        const maxText = room - badge - 22 * sc;
        if (tw + sw > maxText) {
          sub = ''; sw = 0;
          let cut = title.length;
          while (tw > maxText && cut > 6) {
            cut -= 1;
            title = shortName(a.text, cut);
            ctx.font = titleF;
            tw = ctx.measureText(title).width;
          }
        }
        const w = Math.min(room, badge + tw + sw + 20 * sc);
        ctx.globalAlpha = a.fade == null ? 1 : a.fade;
        ctx.fillStyle = 'rgba(10,13,19,.82)';
        this._roundRect(x0, y, w, h, 9); ctx.fill();
        ctx.strokeStyle = 'rgba(255,255,255,.1)';
        ctx.lineWidth = 1; ctx.stroke();

        // Оценка решения
        const bx = x0 + 4, by = y + (h - (h - 8)) / 2, bh = h - 8;
        ctx.fillStyle = rgba(col, 0.18);
        this._roundRect(bx, by, badge, bh, 7); ctx.fill();
        ctx.strokeStyle = rgba(col, 0.55); ctx.lineWidth = 1; ctx.stroke();
        ctx.fillStyle = col;
        ctx.font = numF;
        ctx.textAlign = 'center';
        ctx.fillText(String(a.score), bx + badge / 2, y + h / 2 + 0.5);

        let x = bx + badge + 9 * sc;
        ctx.textAlign = 'left';
        ctx.font = titleF;
        ctx.fillStyle = '#ffffff';
        ctx.fillText(title, x, y + h / 2);
        if (sub) {
          x += tw + 6 * sc;
          ctx.font = subF;
          ctx.fillStyle = 'rgba(214,222,236,.7)';
          ctx.fillText(sub, x, y + h / 2);
        }
        this._hit.push({ x: x0 + w / 2, y: y + h / 2, key: 'act' + a.tick + a.text,
          label: `<b>${escHtml(a.text)}</b> · оценка ${a.score}` +
                 (a.why ? `<br>${escHtml(a.why)}` : '') });
        y += h + 6;
        ctx.globalAlpha = 1;
      }
      ctx.restore();
      ctx.textBaseline = 'alphabetic';
      ctx.textAlign = 'left';
    }

    /* Килфид: последние убийства, как в игре — справа сверху, гаснут сами */
    _killfeed(list) {
      if (!list || !list.length) return;
      const ctx = this.ctx, S = this.size;
      const pad = 10;
      const x1 = S - pad;
      // Верхняя кромка совпадает с рамкой счёта
      let y = pad;
      ctx.save();
      ctx.textBaseline = 'middle';
      const sc = clamp01((S - 320) / 260) * 0.25 + 0.75;
      // Строка не должна доезжать до рамки счёта: считаем свободное место
      const scoreW = Math.min(S - 24, 252);
      const room = Math.max(120, (S - pad) - (S / 2 + scoreW / 2) - 10);
      const nameF = `700 ${(11.5 * sc).toFixed(1)}px system-ui, -apple-system, Segoe UI, sans-serif`;
      const wpnF = `600 ${(11 * sc).toFixed(1)}px system-ui, -apple-system, Segoe UI, sans-serif`;
      const hsF = `800 ${(9.5 * sc).toFixed(1)}px system-ui, -apple-system, Segoe UI, sans-serif`;

      for (const k of list) {
        ctx.font = wpnF;
        const wpnW = ctx.measureText(k.weapon).width;
        const hsW = k.headshot ? 22 * sc : 0;
        const fixed = wpnW + hsW + 38 * sc;
        // Подрезаем ники по символам, пока строка не влезет в свободное место
        ctx.font = nameF;
        let a = k.attacker, v = k.victim;
        let cut = 16;
        let aw = ctx.measureText(a).width, vw = ctx.measureText(v).width;
        while (aw + vw + fixed > room && cut > 4) {
          cut -= 1;
          a = shortName(k.attacker, cut);
          v = shortName(k.victim, cut);
          aw = ctx.measureText(a).width;
          vw = ctx.measureText(v).width;
        }
        const w = Math.min(room, aw + vw + fixed);
        const h = HUD_H;
        ctx.globalAlpha = k.fade == null ? 1 : k.fade;
        ctx.fillStyle = k.by_target ? 'rgba(24,30,42,.9)' : 'rgba(10,13,19,.82)';
        this._roundRect(x1 - w, y, w, h, 9); ctx.fill();
        ctx.strokeStyle = k.by_target ? 'rgba(255,255,255,.4)' : 'rgba(255,255,255,.08)';
        ctx.lineWidth = k.by_target ? 1.4 : 1;
        ctx.stroke();

        let x = x1 - w + 11 * sc;
        const cy = y + h / 2;
        ctx.textAlign = 'left';

        // Ник разбираемого игрока подсвечиваем плашкой его цвета
        const drawName = (text, side, mine) => {
          ctx.font = nameF;
          const tw = ctx.measureText(text).width;
          if (mine) {
            ctx.fillStyle = rgba(sideColor(side), 0.26);
            this._roundRect(x - 4, cy - h * 0.34, tw + 8, h * 0.68, 4);
            ctx.fill();
            ctx.fillStyle = '#ffffff';
          } else {
            ctx.fillStyle = sideColor(side);
          }
          ctx.fillText(text, x, cy);
          x += tw;
        };

        drawName(a, k.attacker_side, !!k.attacker_is_target);
        x += 8 * sc;
        ctx.font = wpnF;
        ctx.fillStyle = 'rgba(226,232,244,.75)';
        ctx.fillText(k.weapon, x, cy);
        x += wpnW + 5 * sc;
        if (k.headshot) {
          // Понятная метка выстрела в голову вместо значка прицела
          ctx.fillStyle = 'rgba(255,209,102,.18)';
          this._roundRect(x, cy - h * 0.33, 20 * sc, h * 0.66, 4);
          ctx.fill();
          ctx.strokeStyle = 'rgba(255,209,102,.55)';
          ctx.lineWidth = 1;
          ctx.stroke();
          ctx.fillStyle = '#ffd166';
          ctx.font = hsF;
          ctx.textAlign = 'center';
          ctx.fillText('HS', x + 10 * sc, cy + 0.5);
          ctx.textAlign = 'left';
          x += hsW;
        }
        x += 3 * sc;
        drawName(v, k.victim_side, !!k.victim_is_target);
        y += h + 6;
        ctx.globalAlpha = 1;
      }
      ctx.restore();
      ctx.textBaseline = 'alphabetic';
      ctx.textAlign = 'left';
    }
    /* Взрыв: рваная звезда с языками пламени, а не ровный круг.
       Форма детерминирована (seed), поэтому кадр к кадру не дрожит. */
    _burstPath(x, y, r, seed, spikes, jag) {
      const ctx = this.ctx;
      ctx.beginPath();
      const n = spikes * 2;
      for (let i = 0; i < n; i++) {
        const t = i / n;
        const a = t * TWO_PI + hash(seed, 99) * TWO_PI;
        const out = i % 2 === 0;
        const k = out ? 1 + jag * (hash(seed, i) - 0.3) : (1 - jag) * (0.55 + 0.25 * hash(seed, i + 40));
        const rr = r * k;
        const px = x + Math.cos(a) * rr, py = y + Math.sin(a) * rr;
        if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
      }
      ctx.closePath();
    }

    _explosion(x, y, R, k, seed, opts) {
      const ctx = this.ctx;
      opts = opts || {};
      const spikes = opts.spikes || 11;
      const fade = Math.pow(1 - k, 0.75);
      const grow = 0.22 + 0.78 * easeOut(k);
      const r = R * grow;

      // Внешние языки пламени
      ctx.save();
      const flame = ctx.createRadialGradient(x, y, r * 0.1, x, y, r);
      flame.addColorStop(0, `rgba(255,255,238,${0.95 * fade})`);
      flame.addColorStop(0.35, `rgba(255,216,120,${0.9 * fade})`);
      flame.addColorStop(0.72, `rgba(255,124,36,${0.7 * fade})`);
      flame.addColorStop(1, `rgba(170,48,12,${0.25 * fade})`);
      ctx.fillStyle = flame;
      this._burstPath(x, y, r, seed, spikes, 0.42);
      ctx.fill();

      // Раскалённое ядро
      const cr = r * (0.42 - 0.2 * k);
      const core = ctx.createRadialGradient(x, y, 0, x, y, Math.max(2, cr));
      core.addColorStop(0, `rgba(255,255,255,${0.95 * fade})`);
      core.addColorStop(1, `rgba(255,222,150,0)`);
      ctx.fillStyle = core;
      this._burstPath(x, y, Math.max(3, cr), seed + 7, spikes - 3, 0.3);
      ctx.fill();

      // Осколки, летящие от центра
      const shards = opts.shards || 10;
      ctx.lineCap = 'round';
      for (let i = 0; i < shards; i++) {
        const a = hash(seed, i + 3) * TWO_PI;
        const d0 = r * (0.7 + 0.3 * hash(seed, i + 13));
        const d1 = d0 + r * (0.25 + 0.4 * hash(seed, i + 29)) * easeOut(k);
        ctx.strokeStyle = `rgba(255,208,140,${0.75 * fade})`;
        ctx.lineWidth = Math.max(1, r * 0.03) * fade;
        ctx.beginPath();
        ctx.moveTo(x + Math.cos(a) * d0, y + Math.sin(a) * d0);
        ctx.lineTo(x + Math.cos(a) * d1, y + Math.sin(a) * d1);
        ctx.stroke();
      }
      ctx.lineCap = 'butt';

      // Ударная волна
      ctx.strokeStyle = `rgba(255,240,205,${0.7 * fade})`;
      ctx.lineWidth = (opts.wave || 2.5) * fade + 0.5;
      ctx.beginPath(); ctx.arc(x, y, R * 1.05 * easeOut(k), 0, TWO_PI); ctx.stroke();
      ctx.restore();
    }

    _smokeCloud(x, y, R, k, seed, strength) {
      const ctx = this.ctx;
      const puffs = 6;
      for (let i = 0; i < puffs; i++) {
        const a = (i / puffs) * TWO_PI + hash(seed, i + 61);
        const d = R * (0.2 + 0.45 * hash(seed, i + 71)) * (0.6 + k);
        const pr = R * (0.45 + 0.25 * hash(seed, i + 81));
        const cx = x + Math.cos(a) * d, cy = y + Math.sin(a) * d;
        const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, pr);
        g.addColorStop(0, `rgba(126,118,113,${strength * (1 - k)})`);
        g.addColorStop(1, 'rgba(96,90,86,0)');
        ctx.fillStyle = g;
        ctx.beginPath(); ctx.arc(cx, cy, pr, 0, TWO_PI); ctx.fill();
      }
    }

    _badge(x, y, text, bg, fg) {
      const ctx = this.ctx;
      ctx.font = '700 11px system-ui, -apple-system, Segoe UI, sans-serif';
      const w = Math.max(18, ctx.measureText(text).width + 10);
      ctx.fillStyle = bg;
      this._roundRect(x - w / 2, y - 8, w, 16, 8); ctx.fill();
      ctx.fillStyle = fg;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(text, x, y + 0.5);
      ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    }

    _roundRect(x, y, w, h, r) {
      const ctx = this.ctx;
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(x, y, w, h, r);
      else ctx.rect(x, y, w, h);
    }

    // Номер внутри круга: крупная белая цифра с тёмным контуром,
    // заполняет круг почти до края
    _number(x, y, r, num, alpha) {
      const ctx = this.ctx;
      const text = String(num);
      const two = text.length > 1;
      let size = r * (two ? 1.5 : 1.78);
      const setFont = () => { ctx.font = `900 ${size}px ${NUM_FONT}`; };
      setFont();
      try { ctx.letterSpacing = two ? `${-size * 0.08}px` : '0px'; } catch (e) { /* старые браузеры */ }
      const maxW = r * (two ? 1.72 : 1.5);
      const w = ctx.measureText(text).width;
      if (w > maxW) { size *= maxW / w; setFont(); }
      ctx.save();
      ctx.globalAlpha *= alpha;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.lineJoin = 'round';
      const yy = y + size * 0.04;
      ctx.lineWidth = Math.max(1.6, size * 0.16);
      ctx.strokeStyle = 'rgba(8,10,16,.92)';
      ctx.strokeText(text, x, yy);
      ctx.fillStyle = '#ffffff';
      ctx.fillText(text, x, yy);
      ctx.restore();
      try { ctx.letterSpacing = '0px'; } catch (e) { /* ignore */ }
    }

    // Контур маркера-капли
    _drop(x, y, r, a, pointed) {
      const ctx = this.ctx;
      ctx.beginPath();
      if (!pointed) { ctx.arc(x, y, r, 0, TWO_PI); return; }
      const d = r * 1.75;
      const th = Math.acos(r / d);
      ctx.moveTo(x + Math.cos(a) * d, y + Math.sin(a) * d);
      ctx.arc(x, y, r, a + th, a - th + TWO_PI);
      ctx.closePath();
    }

    _star(x, y, ro, ri, color) {
      const ctx = this.ctx;
      ctx.fillStyle = color;
      ctx.beginPath();
      for (let i = 0; i < 8; i++) {
        const a = (Math.PI / 4) * i - Math.PI / 2;
        const r = i % 2 ? ri : ro;
        const px = x + Math.cos(a) * r, py = y + Math.sin(a) * r;
        i ? ctx.lineTo(px, py) : ctx.moveTo(px, py);
      }
      ctx.closePath(); ctx.fill();
    }

    /* --- следы движения ------------------------------------------------------ */
    _trails(trails) {
      const ctx = this.ctx;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      for (const tr of trails) {
        if (!tr.points || tr.points.length < 2) continue;
        const col = sideColor(tr.side);
        const pts = tr.points.map(([x, y]) => this.px(x, y));
        const n = pts.length;
        for (let i = 1; i < n; i++) {
          const a = Math.pow(i / n, 1.4) * (tr.is_target ? 0.75 : 0.45);
          ctx.strokeStyle = rgba(col, a);
          ctx.lineWidth = (tr.is_target ? 3 : 2) * (0.5 + 0.5 * i / n);
          ctx.beginPath(); ctx.moveTo(pts[i - 1][0], pts[i - 1][1]); ctx.lineTo(pts[i][0], pts[i][1]); ctx.stroke();
        }
      }
      ctx.lineCap = 'butt';
    }

    /* --- статичный урон (кадр момента смерти) ------------------------------ */
    _damages(list) {
      const ctx = this.ctx;
      for (const d of list) {
        const fx = d.fx != null ? d.fx : d.from.x, fy = d.fy != null ? d.fy : d.from.y;
        const tx = d.tx != null ? d.tx : d.to.x, ty = d.ty != null ? d.ty : d.to.y;
        const [x1, y1] = this.px(fx, fy);
        const [x2, y2] = this.px(tx, ty);
        const mine = d.involves_target || d.by_target || d.on_target;
        const col = sideColor(d.side);
        const grd = ctx.createLinearGradient(x1, y1, x2, y2);
        grd.addColorStop(0, rgba(col, mine ? 0.15 : 0.05));
        grd.addColorStop(1, rgba(col, mine ? 0.9 : 0.3));
        ctx.strokeStyle = grd;
        ctx.lineWidth = Math.max(1.2, Math.min(3.5, (d.hp || 10) / 28));
        ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
        ctx.fillStyle = rgba(col, mine ? 1 : 0.45);
        ctx.beginPath();
        ctx.arc(x2, y2, Math.max(2.2, Math.min(5, (d.hp || 10) / 20)), 0, TWO_PI);
        ctx.fill();
        if (mine) {
          const hg = { 1: 'голова', 2: 'грудь', 3: 'живот', 4: 'рука', 5: 'рука',
                       6: 'нога', 7: 'нога' }[d.hitgroup] || 'тело';
          this._hit.push({ x: x2, y: y2, key: 'd' + d.tick + tx,
                           label: `<b>−${d.hp} HP</b> · ${hg}` });
        }
      }
    }

    /* --- статичные выстрелы: короткая трасса по взгляду -------------------- */
    _shots(list) {
      const ctx = this.ctx;
      for (const s of list) {
        if (s.yaw == null) continue;
        const [x, y] = this.px(s.x, s.y);
        const col = sideColor(s.side);
        const a = -s.yaw * Math.PI / 180;
        const len = s.by_target ? 40 : 26;
        const grd = ctx.createLinearGradient(x, y, x + Math.cos(a) * len, y + Math.sin(a) * len);
        grd.addColorStop(0, s.by_target ? 'rgba(255,244,200,.95)' : rgba(col, 0.7));
        grd.addColorStop(1, rgba(col, 0));
        ctx.strokeStyle = grd;
        ctx.lineWidth = s.by_target ? 2 : 1.4;
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(x + Math.cos(a) * len, y + Math.sin(a) * len);
        ctx.stroke();
      }
    }

    /* Зоны карты для тренажёра позиций: прямоугольник области и подпись */
    _zones(list) {
      const ctx = this.ctx;
      for (const z of list) {
        const [x1, y1] = this.px(z.min_x, z.max_y);
        const [x2, y2] = this.px(z.max_x, z.min_y);
        const w = x2 - x1, h = y2 - y1;
        ctx.save();
        ctx.fillStyle = z.fill || 'rgba(90,167,255,.10)';
        this._roundRect(x1, y1, w, h, 6); ctx.fill();
        ctx.strokeStyle = z.stroke || 'rgba(90,167,255,.5)';
        ctx.setLineDash([5, 4]);
        ctx.lineWidth = 1.2;
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.restore();
        if (z.label) {
          const [cx, cy] = this.px(z.x, z.y);
          ctx.save();
          ctx.font = '700 11px system-ui, -apple-system, Segoe UI, sans-serif';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          const tw = ctx.measureText(z.label).width + 12;
          ctx.fillStyle = 'rgba(10,13,19,.8)';
          this._roundRect(cx - tw / 2, cy - 9, tw, 18, 9); ctx.fill();
          ctx.strokeStyle = z.stroke || 'rgba(255,255,255,.2)';
          ctx.lineWidth = 1; ctx.stroke();
          ctx.fillStyle = '#ffffff';
          ctx.fillText(z.label, cx, cy + 0.5);
          ctx.restore();
        }
        this._hit.push({ x: (x1 + x2) / 2, y: (y1 + y2) / 2, key: 'z' + z.name,
                         label: `<b>${escHtml(z.label || z.name)}</b>` });
      }
    }

    /* Метка-вопрос тренажёра: пульсирующее кольцо с перекрестием */
    _marks(list) {
      const ctx = this.ctx;
      const t = (performance.now() % 1200) / 1200;
      for (const mk of list) {
        const [x, y] = this.px(mk.x, mk.y);
        const col = mk.color || '#f0a92b';
        ctx.save();
        if (mk.pulse !== false) {
          ctx.strokeStyle = rgba(col, 0.55 * (1 - t));
          ctx.lineWidth = 2;
          ctx.beginPath(); ctx.arc(x, y, 10 + 22 * t, 0, TWO_PI); ctx.stroke();
          if (!this._markRaf) {
            this._markRaf = requestAnimationFrame(() => { this._markRaf = null; this.draw(); });
          }
        }
        ctx.strokeStyle = col;
        ctx.lineWidth = 2.4;
        ctx.beginPath(); ctx.arc(x, y, 9, 0, TWO_PI); ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(x - 15, y); ctx.lineTo(x - 4, y);
        ctx.moveTo(x + 4, y); ctx.lineTo(x + 15, y);
        ctx.moveTo(x, y - 15); ctx.lineTo(x, y - 4);
        ctx.moveTo(x, y + 4); ctx.lineTo(x, y + 15);
        ctx.stroke();
        ctx.fillStyle = col;
        ctx.beginPath(); ctx.arc(x, y, 2.6, 0, TWO_PI); ctx.fill();
        if (mk.label) {
          ctx.font = '800 12px system-ui, -apple-system, Segoe UI, sans-serif';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          const tw = ctx.measureText(mk.label).width + 14;
          ctx.fillStyle = 'rgba(10,13,19,.85)';
          this._roundRect(x - tw / 2, y + 16, tw, 20, 9); ctx.fill();
          ctx.strokeStyle = rgba(col, 0.6); ctx.lineWidth = 1; ctx.stroke();
          ctx.fillStyle = '#ffffff';
          ctx.fillText(mk.label, x, y + 26.5);
        }
        ctx.restore();
      }
    }

    _bomb(b, tick) {
      if (b.x == null) return;
      const ctx = this.ctx;
      const [x, y] = this.px(b.x, b.y);
      // Пульс тикающей бомбы
      const k = tick != null ? (tick % 64) / 64 : 0;
      const pr = 8 + 14 * k;
      ctx.strokeStyle = `rgba(255,70,60,${0.7 * (1 - k)})`;
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(x, y, pr, 0, TWO_PI); ctx.stroke();
      ctx.fillStyle = '#ff3b30';
      ctx.strokeStyle = '#1a0503';
      ctx.lineWidth = 2;
      this._roundRect(x - 8, y - 6, 16, 12, 3);
      ctx.fill(); ctx.stroke();
      ctx.fillStyle = '#fff';
      ctx.font = '800 8px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('C4', x, y + 3);
      ctx.textAlign = 'left';
      this._hit.push({ x, y, key: 'bomb', label: `<b>Бомба</b>${b.site ? ' · ' + escHtml(b.site) : ''}` });
    }

    _killLine(kl) {
      const ctx = this.ctx;
      const [x1, y1] = this.px(kl.from.x, kl.from.y);
      const [x2, y2] = this.px(kl.to.x, kl.to.y);
      ctx.save();
      ctx.strokeStyle = 'rgba(0,0,0,.5)';
      ctx.lineWidth = 4;
      ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
      ctx.strokeStyle = 'rgba(255,209,102,.95)';
      ctx.lineWidth = 2;
      ctx.setLineDash([7, 5]);
      ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
      ctx.restore();
    }

    _killMarks(list) {
      const ctx = this.ctx;
      for (const k of list) {
        if (k.vx == null) continue;
        const [x, y] = this.px(k.vx, k.vy);
        const col = sideColor(k.victim_side);
        const c = k.involves_target ? 6 : 4.5;
        const fade = k.fade == null ? 1 : k.fade;
        if (fade <= 0) continue;
        ctx.save();
        ctx.globalAlpha *= fade;
        ctx.strokeStyle = 'rgba(0,0,0,.7)';
        ctx.lineWidth = 4.5;
        ctx.beginPath();
        ctx.moveTo(x - c, y - c); ctx.lineTo(x + c, y + c);
        ctx.moveTo(x + c, y - c); ctx.lineTo(x - c, y + c);
        ctx.stroke();
        ctx.strokeStyle = rgba(col, 0.95);
        ctx.lineWidth = 2.4;
        ctx.stroke();
        ctx.restore();
        this._hit.push({
          x, y, key: 'k' + k.tick + k.victim,
          label: `<b>${escHtml(k.attacker_name || '?')} → ${escHtml(k.victim_name || '?')}</b><br>` +
                 `${escHtml(k.weapon_display || k.weapon)}${k.headshot ? ' · в голову' : ''}` +
                 (k.distance ? `<br>${Math.round(k.distance)} юнитов` : ''),
        });
      }
    }

    /* --- анимированные эффекты: трассеры, попадания, убийства -------------- */
    // Трассеры рисуются под игроками, всплывающий урон — над ними.
    _fxUnder(fx, tick) {
      const ctx = this.ctx;
      ctx.lineCap = 'round';
      for (const t of fx.tracers || []) {
        const [x1, y1] = this.px(t.x1, t.y1);
        const [x2, y2] = this.px(t.x2, t.y2);
        const k = clamp01(t.age);
        const dx = x2 - x1, dy = y2 - y1;
        const col = sideColor(t.side);
        // Тусклый след всего полёта
        const trail = ctx.createLinearGradient(x1, y1, x2, y2);
        trail.addColorStop(0, rgba(col, 0.55 * (1 - k)));
        trail.addColorStop(1, rgba(col, t.hit ? 0.35 * (1 - k) : 0));
        ctx.strokeStyle = trail;
        ctx.lineWidth = t.mine ? 2.2 : 1.6;
        ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
        // Сама пуля: яркий штрих, летящий от ствола к цели
        const h = Math.min(1, k * 1.6);
        const s0 = Math.max(0, h - 0.22);
        // мягкий ореол под пулей
        ctx.strokeStyle = `rgba(255,214,140,${0.35 * (1 - k)})`;
        ctx.lineWidth = t.mine ? 7 : 5;
        ctx.beginPath();
        ctx.moveTo(x1 + dx * s0, y1 + dy * s0);
        ctx.lineTo(x1 + dx * h, y1 + dy * h);
        ctx.stroke();
        ctx.strokeStyle = `rgba(255,248,222,${0.98 * (1 - k * 0.5)})`;
        ctx.lineWidth = t.mine ? 2.8 : 2.2;
        ctx.beginPath();
        ctx.moveTo(x1 + dx * s0, y1 + dy * s0);
        ctx.lineTo(x1 + dx * h, y1 + dy * h);
        ctx.stroke();
        // Дульная вспышка в первые кадры выстрела
        if (k < 0.4) {
          const len = Math.hypot(dx, dy) || 1;
          const mx = x1 + dx / len * 9, my = y1 + dy / len * 9;
          const r = 7 * (1 - k / 0.4) + 2;
          const g = ctx.createRadialGradient(mx, my, 0, mx, my, r);
          g.addColorStop(0, 'rgba(255,255,230,.95)');
          g.addColorStop(0.5, 'rgba(255,210,120,.6)');
          g.addColorStop(1, 'rgba(255,160,60,0)');
          ctx.fillStyle = g;
          ctx.beginPath(); ctx.arc(mx, my, r, 0, TWO_PI); ctx.fill();
        }
      }
      ctx.lineCap = 'butt';
      for (const b of fx.kills || []) {
        const [x, y] = this.px(b.x, b.y);
        const k = clamp01(b.age);
        ctx.strokeStyle = `rgba(255,255,255,${0.9 * (1 - k)})`;
        ctx.lineWidth = 3 * (1 - k) + 0.5;
        ctx.beginPath(); ctx.arc(x, y, 8 + 26 * easeOut(k), 0, TWO_PI); ctx.stroke();
      }
    }

    _fxOver(fx, tick) {
      const ctx = this.ctx;
      for (const h of fx.hits || []) {
        const [x, y] = this.px(h.x, h.y);
        const k = clamp01(h.age);
        // Вспышка попадания на жертве
        if (k < 0.35) {
          const kk = k / 0.35;
          ctx.strokeStyle = `rgba(255,90,80,${0.9 * (1 - kk)})`;
          ctx.lineWidth = 2.5;
          ctx.beginPath(); ctx.arc(x, y, 8 + 10 * kk, 0, TWO_PI); ctx.stroke();
        }
        // Всплывающий урон
        const text = `−${h.hp}${h.head ? ' ⌖' : ''}`;
        const ty = y - 14 - 22 * easeOut(k) - (h.stack || 0) * 14;
        ctx.globalAlpha = 1 - Math.max(0, (k - 0.55) / 0.45);
        ctx.font = `800 ${h.mine ? 13 : 11}px system-ui, -apple-system, Segoe UI, sans-serif`;
        ctx.textAlign = 'center';
        ctx.lineWidth = 3.5;
        ctx.strokeStyle = 'rgba(8,8,12,.9)';
        ctx.strokeText(text, x, ty);
        ctx.fillStyle = h.head ? '#ffd166' : (h.mine ? '#ffffff' : '#ffb3ab');
        ctx.fillText(text, x, ty);
        ctx.globalAlpha = 1;
        ctx.textAlign = 'left';
      }
    }

    /* --- игроки в стиле радара CS2 ------------------------------------------ */
    _players(list, tick) {
      const ctx = this.ctx;
      const ordered = list.slice().sort((a, b) =>
        (b.alive === false) - (a.alive === false) ||
        (!!a.is_target) - (!!b.is_target));
      const labels = [];

      for (const p of ordered) {
        const [x, y] = this.px(p.x, p.y);
        const col = sideColor(p.side);
        const alive = p.alive !== false;
        const other = p.z != null && !this._onLevel(p.z);
        const isT = !!p.is_target;
        const num = this.numberOf(p);
        const r = num != null ? (isT ? 11.5 : 10.5) : (isT ? 8.6 : 7.6);
        ctx.globalAlpha = other ? 0.4 : 1;

        if (!alive) {
          if (p.fade != null && p.fade <= 0) { ctx.globalAlpha = 1; continue; }
          if (p.fade != null) ctx.globalAlpha *= p.fade;
          if (isT || p.is_killer) {
            ctx.strokeStyle = isT ? 'rgba(255,255,255,.85)' : 'rgba(255,209,102,.85)';
            ctx.lineWidth = 1.6;
            ctx.beginPath(); ctx.arc(x, y, 9, 0, TWO_PI); ctx.stroke();
          }
          const c = 5;
          ctx.strokeStyle = 'rgba(0,0,0,.65)';
          ctx.lineWidth = 4;
          ctx.beginPath();
          ctx.moveTo(x - c, y - c); ctx.lineTo(x + c, y + c);
          ctx.moveTo(x + c, y - c); ctx.lineTo(x - c, y + c);
          ctx.stroke();
          ctx.strokeStyle = rgba(col, 0.85);
          ctx.lineWidth = 2;
          ctx.stroke();
        } else {
          const a = -(p.yaw != null ? p.yaw : 90) * Math.PI / 180;
          // Мягкое свечение цвета стороны
          const glow = ctx.createRadialGradient(x, y, r * 0.5, x, y, r * 2.8);
          glow.addColorStop(0, rgba(col, 0.32));
          glow.addColorStop(1, rgba(col, 0));
          ctx.fillStyle = glow;
          ctx.beginPath(); ctx.arc(x, y, r * 2.8, 0, TWO_PI); ctx.fill();

          // Конус обзора
          if (p.yaw != null) {
            const cone = ctx.createRadialGradient(x, y, r, x, y, r + 34);
            cone.addColorStop(0, rgba(col, 0.26));
            cone.addColorStop(1, rgba(col, 0));
            ctx.fillStyle = cone;
            ctx.beginPath();
            ctx.moveTo(x, y);
            ctx.arc(x, y, r + 34, a - 0.45, a + 0.45);
            ctx.closePath(); ctx.fill();
          }

          // Маркер-капля: круг, вытянутый остриём в сторону взгляда.
          // Обводка разбираемого игрока и убийцы идёт по этому же контуру.
          const shape = () => this._drop(x, y, r, a, p.yaw != null);
          if (isT || p.is_killer) {
            shape();
            ctx.lineJoin = 'round';
            ctx.strokeStyle = isT ? '#ffffff' : '#ffd166';
            ctx.lineWidth = 5;
            ctx.stroke();
          }
          const [hi, lo] = SHADE[col] || [col, col];
          const body = ctx.createLinearGradient(x - r, y - r, x + r, y + r);
          body.addColorStop(0, hi);
          body.addColorStop(1, lo);
          shape();
          ctx.fillStyle = body;
          ctx.fill();
          ctx.lineJoin = 'round';
          ctx.strokeStyle = 'rgba(6,9,14,.9)';
          ctx.lineWidth = num != null ? 2 : 1.4;
          ctx.stroke();

          if (num != null) {
            ctx.drawImage(makeBadge(num, p.side), x - r, y - r, r * 2, r * 2);
            // Здоровье рисуется прямо по контуру круга: как только снято
            // хотя бы одно HP, часть обода становится цветной дугой
            if (p.hp != null && p.hp < 100) {
              const hp = Math.max(0, p.hp) / 100;
              ctx.save();
              ctx.lineCap = 'butt';
              const lw = Math.max(2, r * 0.22);
              ctx.lineWidth = lw;
              ctx.strokeStyle = hp > 0.5 ? '#7ee08a' : hp > 0.25 ? '#ffd166' : '#ff5a4e';
              ctx.beginPath();
              ctx.arc(x, y, r - lw * 0.42, -Math.PI / 2, -Math.PI / 2 + TWO_PI * hp);
              ctx.stroke();
              ctx.restore();
            }
          } else {
            // Здоровье: тёмный сектор «съеденной» части круга
            if (p.hp != null && p.hp < 100) {
              const lost = 1 - Math.max(0, p.hp) / 100;
              ctx.fillStyle = 'rgba(6,9,14,.5)';
              ctx.beginPath();
              ctx.moveTo(x, y);
              ctx.arc(x, y, r - 1.2, -Math.PI / 2, -Math.PI / 2 + TWO_PI * lost);
              ctx.closePath(); ctx.fill();
            }
            ctx.fillStyle = 'rgba(255,255,255,.35)';
            ctx.beginPath(); ctx.ellipse(x - r * 0.3, y - r * 0.35, r * 0.42, r * 0.26, -0.6, 0, TWO_PI); ctx.fill();
          }
        }

        ctx.globalAlpha = 1;

        if (this.showNames && (alive || isT || p.is_killer)) {
          labels.push({ x, y: y + r + 6, text: shortName(p.name, 12), col,
                        strong: isT || p.is_killer, killer: !!p.is_killer, other });
        }

        const sideName = p.side === SIDE_CT ? 'CT' : p.side === SIDE_T ? 'T' : '—';
        this._hit.push({
          x, y, key: 'p' + (p.steamid || p.name),
          label: (num != null ? `<b>${num}</b> · ` : '') + `<b>${escHtml(p.name || '')}</b> · ${sideName}` +
                 (alive ? `<br>${p.hp} HP` : '<br>мёртв') +
                 (p.place ? `<br>${escHtml(p.place)}` : '') +
                 (isT ? '<br><i>разбираемый игрок</i>' : '') +
                 (p.is_killer ? '<br><i>убийца</i>' : ''),
        });
      }

      // Подписи — последним слоем, на тёмных «таблетках»
      ctx.font = '600 10.5px system-ui, -apple-system, Segoe UI, sans-serif';
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'center';
      for (const l of labels) {
        ctx.globalAlpha = l.other ? 0.45 : 1;
        const w = ctx.measureText(l.text).width + 10;
        ctx.fillStyle = l.strong ? 'rgba(10,12,18,.86)' : 'rgba(10,12,18,.66)';
        this._roundRect(l.x - w / 2, l.y, w, 15, 7.5);
        ctx.fill();
        if (l.strong) {
          ctx.strokeStyle = l.killer ? 'rgba(255,209,102,.8)' : 'rgba(255,255,255,.7)';
          ctx.lineWidth = 1;
          ctx.stroke();
        }
        ctx.fillStyle = l.strong ? '#ffffff' : 'rgba(228,233,242,.92)';
        ctx.fillText(l.text, l.x, l.y + 7.8);
      }
      ctx.globalAlpha = 1;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
    }
  }

  /* ==========================================================================
     Проигрыватель.
     Кадр: [тик, x0, y0, упак0, x1, y1, упак1, ...]
     упак: сторона (2 бита) | жив (1) | здоровье (7) | нижний уровень (1) |
           направление взгляда (6 бит, шаг 5.6°)
     Позиция хранится дробной (pos): между кадрами всё интерполируется,
     поэтому движение плавное даже при редких снимках.
     ========================================================================== */
  const ABSENT = -32768;
  const TRACER_TICKS = 10;     // ~150 мс полёта трассера
  const HIT_TICKS = 48;        // ~0.75 с висит всплывающий урон
  const KILL_TICKS = 40;
  const BOMB_SECONDS = 40;      // C4 в CS2 взрывается через 40 секунд
  const HUD_H = 30;             // высота рамки счёта и строки килфида

  class Replay {
    /**
     * data.replay, data.rounds, data.events, data.tickrate
     * data.killer: steamid, которого подсветить как убийцу (клип смерти)
     */
    constructor(radar, data) {
      this.radar = radar;
      this.players = data.replay.players;
      this.frames = data.replay.frames;
      this.stride = data.replay.stride_ticks || 8;
      this.tickrate = data.tickrate || 64;
      this.rounds = data.rounds || [];
      this.killer = data.killer || null;
      this.actions = data.actions || [];
      this.pos = 0;
      this.lo = 0;
      this.hi = this.frames.length - 1;
      this.playing = false;
      this.speed = 1;
      this.trailFrames = 14;
      this.onTick = null;
      this.onState = null;
      this.onEnd = null;
      this.idleBoost = 6;
      this._raf = null;

      // События раскладываем по раундам один раз, а не фильтруем каждый кадр
      const ev = data.events || {};
      this.byRound = new Map();
      const put = (kind, e) => {
        let b = this.byRound.get(e.round);
        if (!b) { b = { shots: [], damages: [], kills: [], grenades: [] }; this.byRound.set(e.round, b); }
        b[kind].push(e);
      };
      for (const k of ['shots', 'damages', 'kills', 'grenades']) {
        for (const e of ev[k] || []) put(k, e);
      }
      for (const b of this.byRound.values()) {
        for (const k of ['shots', 'damages', 'kills']) b[k].sort((a, c) => a.tick - c.tick);
      }
      this.idx = new Map();
      this.players.forEach((p, i) => this.idx.set(p.steamid, i));

      /* Сколько тикает бомба в этом матче: берём из самих раундов, где она
         взорвалась (конец раунда минус закладка). Сервер может играть с любым
         mp_c4timer, поэтому угадывать 40 секунд нельзя. */
      const durs = this.rounds
        .filter((r) => r.reason === 1 && r.bomb_planted && r.end > r.bomb_planted)
        .map((r) => r.end - r.bomb_planted)
        .sort((a, b) => a - b);
      this.bombTicks = durs.length ? durs[Math.floor(durs.length / 2)]
        : Math.round(BOMB_SECONDS * this.tickrate);
    }

    get length() { return this.frames.length; }
    get i() { return Math.floor(this.pos); }

    /* Счёт матча и живые игроки. Счёт считается по полю won, то есть по
       команде разбираемого игрока, и раскладывается на текущие стороны,
       поэтому после смены половин он не переворачивается. */
    hudAt(rnd, players, tick) {
      const cur = rnd ? rnd.number : (this.rounds.length ? this.rounds[this.rounds.length - 1].number + 1 : 1);
      let mine = 0, done = 0;
      for (const r of this.rounds) {
        if (r.number >= cur) continue;
        done += 1;
        if (r.won) mine += 1;
      }
      const theirs = done - mine;
      // Сторона разбираемого в текущем раунде
      const mySide = rnd ? rnd.my_side : (this.rounds.length ? this.rounds[this.rounds.length - 1].my_side : 3);
      const alive = (sd) => players.filter(p => p.side === sd && p.alive !== false).length;
      const total = (sd) => players.filter(p => p.side === sd).length;

      // Таймер бомбы: C4 в CS2 взрывается через 40 секунд после закладки
      let bombLeft = null;
      if (rnd && rnd.bomb_planted && tick >= rnd.bomb_planted) {
        const end = rnd.bomb_planted + this.bombTicks;
        const stop = rnd.reason === 7 ? Math.min(rnd.end, end) : end;
        if (tick <= stop) bombLeft = Math.max(0, (end - tick) / this.tickrate);
      }
      return {
        ct_score: mySide === 3 ? mine : theirs,
        t_score: mySide === 3 ? theirs : mine,
        ct_alive: alive(3), t_alive: alive(2),
        ct_total: Math.max(total(3), 5), t_total: Math.max(total(2), 5),
        label: rnd ? `Раунд ${rnd.number}` : 'Перерыв',
        bomb_left: bombLeft,
        bomb_total: this.bombTicks / this.tickrate,
        notice: this.noticeAt(tick),
      };
    }

    /* Уведомления: закладка бомбы, её судьба и исход раунда. Каждое живёт
       несколько секунд и плавно гаснет. */
    noticeAt(tick) {
      const sec = this.tickrate;
      let best = null;
      const put = (at, life, text, kind) => {
        const dt = tick - at;
        if (dt < 0 || dt > life * sec) return;
        const alpha = clamp01(Math.min(dt / (0.25 * sec), (life * sec - dt) / (0.6 * sec)));
        if (!best || at >= best.at) best = { at, text, kind, alpha };
      };
      for (const r of this.rounds) {
        if (r.bomb_planted) {
          put(r.bomb_planted, 4, r.bomb_site ? `Бомба заложена на ${r.bomb_site}` : 'Бомба заложена', 'warn');
        }
        if (r.reason === 7) put(r.end, 5, 'Бомба разминирована', 'good');
        else if (r.reason === 1) put(r.end, 5, 'Бомба взорвана', 'bad');
        if (r.winner) {
          const side = r.winner === 3 ? 'CT' : 'T';
          const why = r.reason_text ? ` · ${r.reason_text}` : '';
          put(r.end + Math.round(0.6 * sec), 6, `${side} выигрывают раунд${why}`,
              r.won ? 'good' : 'bad');
        }
      }
      return best;
    }

    // Идёт ли бой: после фризтайма и до конца раунда
    isLive(tick) {
      const r = this.roundOf(tick);
      if (!r) return false;
      return tick >= (r.freeze_end || r.start) && tick <= r.end;
    }

    roundOf(tick) {
      for (const r of this.rounds) if (tick >= r.start && tick <= r.end) return r;
      return null;
    }

    frameAtTick(tick) {
      const F = this.frames;
      let lo = 0, hi = F.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (F[mid][0] <= tick) lo = mid; else hi = mid - 1;
      }
      // Дробная позиция внутри интервала
      if (lo < F.length - 1 && F[lo + 1][0] > F[lo][0] && tick > F[lo][0]) {
        return lo + Math.min(1, (tick - F[lo][0]) / (F[lo + 1][0] - F[lo][0]));
      }
      return lo;
    }

    /** Ограничить воспроизведение отрезком тиков (клип смерти). */
    setRange(tickFrom, tickTo) {
      this.lo = Math.floor(this.frameAtTick(tickFrom));
      this.hi = Math.ceil(this.frameAtTick(tickTo));
      this.pos = this.lo;
    }

    seekToRound(n) {
      const r = this.rounds.find((x) => x.number === n);
      if (!r) return;
      this.seek(Math.floor(this.frameAtTick(r.freeze_end || r.start)));
    }

    seek(i) {
      this.pos = Math.max(this.lo, Math.min(i, this.hi));
      this.render();
    }

    seekTick(tick) { this.seek(this.frameAtTick(tick)); }

    play() {
      if (this.playing) return;
      if (this.pos >= this.hi) this.pos = this.lo;
      this.playing = true;
      if (this.onState) this.onState(true);
      let last = performance.now();
      const step = (now) => {
        if (!this.playing) return;
        const dt = Math.min(100, now - last);
        last = now;
        const prevTick = this.tickAt(this.pos);
        // Кадров в секунду реального времени при 1×. Время между раундами
        // и фризтайм проматываются быстро, чтобы запись не «вставала».
        const live = this.isLive(prevTick);
        const boost = live ? 1 : this.idleBoost;
        this.pos += (dt / 1000) * (this.tickrate / this.stride) * this.speed * boost;
        if (this.pos >= this.hi) {
          this.pos = this.hi;
          this.render();
          this.pause();
          if (this.onEnd) this.onEnd();
          return;
        }
        this.render();
        this._raf = requestAnimationFrame(step);
      };
      this._raf = requestAnimationFrame(step);
    }

    pause() {
      this.playing = false;
      if (this._raf) cancelAnimationFrame(this._raf);
      this._raf = null;
      if (this.onState) this.onState(false);
    }

    toggle() { this.playing ? this.pause() : this.play(); }

    tickAt(pos) {
      const i0 = Math.max(0, Math.min(this.frames.length - 1, Math.floor(pos)));
      const i1 = Math.min(this.frames.length - 1, i0 + 1);
      const a = pos - i0;
      return this.frames[i0][0] + (this.frames[i1][0] - this.frames[i0][0]) * a;
    }

    _decodeOne(row, p) {
      const x = row[1 + p * 3], y = row[2 + p * 3], packed = row[3 + p * 3];
      if (x === ABSENT) return null;
      return {
        x, y, lower: (packed >> 10) & 1, side: packed & 0x3,
        alive: !!((packed >> 2) & 1), hp: (packed >> 3) & 0x7f,
        yaw: ((packed >> 11) & 63) * 360 / 64,
      };
    }

    // Состояние всех игроков в дробной позиции
    _state(pos) {
      const F = this.frames;
      const i0 = Math.max(0, Math.min(F.length - 1, Math.floor(pos)));
      const i1 = Math.min(F.length - 1, i0 + 1);
      const a = pos - i0;
      const out = [];
      for (let p = 0; p < this.players.length; p++) {
        const s0 = this._decodeOne(F[i0], p);
        if (!s0) continue;
        const s1 = this._decodeOne(F[i1], p);
        let s = s0;
        if (s1 && a > 0 && s1.alive === s0.alive && s0.alive &&
            Math.hypot(s1.x - s0.x, s1.y - s0.y) < 500) {
          s = Object.assign({}, s0, {
            x: s0.x + (s1.x - s0.x) * a,
            y: s0.y + (s1.y - s0.y) * a,
            yaw: lerpAngle(s0.yaw, s1.yaw, a),
            hp: a < 0.5 ? s0.hp : s1.hp,
          });
        } else if (s1 && a >= 0.5) s = s1;
        const pl = this.players[p];
        out.push({
          steamid: pl.steamid, name: pl.name, is_target: pl.is_target,
          is_killer: !!this.killer && pl.steamid === this.killer,
          x: s.x, y: s.y, z: s.lower ? -1 : 1, side: s.side,
          alive: s.alive, hp: s.hp, yaw: s.yaw,
        });
      }
      return out;
    }

    render() {
      const F = this.frames;
      if (!F.length) return;
      const pos = this.pos;
      const i0 = Math.floor(pos);
      const tick = this.tickAt(pos);
      const rnd = this.roundOf(F[i0][0]);
      const players = this._state(pos);

      const c = this.radar.calib;
      if (c && c.lower) {
        for (const p of players) p.z = p.z < 0 ? c.threshold_z - 1 : c.threshold_z + 1;
      } else {
        for (const p of players) p.z = null;
      }
      const at = new Map(players.map((p) => [p.steamid, p]));

      // Следы: последние кадры плюс текущая интерполированная точка
      const trails = [];
      const startI = Math.max(this.lo, i0 - this.trailFrames);
      for (let p = 0; p < this.players.length; p++) {
        const pts = [];
        for (let i = startI; i <= i0; i++) {
          const r2 = F[i];
          if (rnd && (r2[0] < rnd.start || r2[0] > rnd.end)) continue;
          const x = r2[1 + p * 3], y = r2[2 + p * 3];
          if (x === ABSENT || !((r2[3 + p * 3] >> 2) & 1)) continue;
          pts.push([x, y]);
        }
        const cur = at.get(this.players[p].steamid);
        if (cur && cur.alive) pts.push([cur.x, cur.y]);
        if (pts.length > 1) {
          trails.push({ points: pts, side: F[i0][3 + p * 3] & 0x3,
                        is_target: this.players[p].is_target });
        }
      }

      const b = rnd ? this.byRound.get(rnd.number) : null;
      // Через 5 секунд после смерти маркер игрока плавно исчезает
      const deadLife = this.tickrate * 5;
      if (b) {
        const died = new Map();
        for (const k of b.kills) {
          if (k.tick <= tick && !died.has(k.victim)) died.set(k.victim, k.tick);
        }
        for (const p of players) {
          if (p.alive !== false) continue;
          const dt = died.has(p.steamid) ? tick - died.get(p.steamid) : null;
          p.fade = dt == null ? 0.25 : clamp01(1 - dt / deadLife);
        }
      }
      const grenades = b ? b.grenades : [];
      // Крестики убийств живут 5 секунд и плавно гаснут
      const killLife = this.tickrate * 5;
      const kills = b ? b.kills.filter((k) => k.tick <= tick && tick - k.tick <= killLife)
        .map((k) => Object.assign({}, k, { fade: clamp01(1 - (tick - k.tick) / killLife) })) : [];

      // Эффекты: выстрелы, попадания, убийства рядом с текущим тиком
      const fx = { tracers: [], hits: [], kills: [] };
      if (b) {
        const target = this.players.find((p) => p.is_target);
        const tsid = target ? target.steamid : null;
        const dmgIdx = b.damages;
        for (const s of b.shots) {
          if (s.tick > tick) break;
          const age = (tick - s.tick) / TRACER_TICKS;
          if (age > 1) continue;
          const sh = at.get(s.shooter);
          const x1 = sh && sh.alive ? sh.x : s.x, y1 = sh && sh.alive ? sh.y : s.y;
          let x2, y2, hit = false;
          const d = dmgIdx.find((d0) => d0.attacker === s.shooter && Math.abs(d0.tick - s.tick) <= 3);
          if (d) {
            const v = at.get(d.victim);
            x2 = v ? v.x : d.tx; y2 = v ? v.y : d.ty; hit = true;
          } else {
            const a = s.yaw * Math.PI / 180;
            x2 = x1 + Math.cos(a) * 900; y2 = y1 + Math.sin(a) * 900;
          }
          fx.tracers.push({ x1, y1, x2, y2, age, side: s.side, hit,
                            mine: s.shooter === tsid });
        }
        for (const d of dmgIdx) {
          if (d.tick > tick) break;
          const age = (tick - d.tick) / HIT_TICKS;
          if (age > 1) continue;
          const v = at.get(d.victim);
          fx.hits.push({ victim: d.victim, x: v ? v.x : d.tx, y: v ? v.y : d.ty, age, hp: d.hp,
                         head: d.hitgroup === 1,
                         mine: d.attacker === tsid || d.victim === tsid });
        }
        // Несколько попаданий в одного игрока подряд — цифры встают столбиком
        const perVictim = new Map();
        for (let j = fx.hits.length - 1; j >= 0; j--) {
          const h = fx.hits[j];
          const n = perVictim.get(h.victim) || 0;
          h.stack = n;
          perVictim.set(h.victim, n + 1);
        }
        for (const k of b.kills) {
          if (k.tick > tick) break;
          const age = (tick - k.tick) / KILL_TICKS;
          if (age > 1 || k.vx == null) continue;
          fx.kills.push({ x: k.vx, y: k.vy, age });
        }
      }

      let bomb = null, blast = null;
      if (rnd && rnd.bomb_planted && tick >= rnd.bomb_planted && rnd.bomb_x != null
          && !(rnd.reason === 1 && tick >= rnd.end)) {
        bomb = { x: rnd.bomb_x, y: rnd.bomb_y, site: rnd.bomb_site };
      }
      // Взрыв бомбы приходится на конец раунда и виден ещё пару секунд
      // после него, то есть уже за границей раунда
      for (const r of this.rounds) {
        if (r.reason !== 1 || r.bomb_x == null) continue;
        if (tick >= r.end - 2 && tick - r.end <= 200) {
          blast = { x: r.bomb_x, y: r.bomb_y, tick: r.end };
          break;
        }
      }

      // Килфид: последние убийства за 8 секунд, не больше пяти строк
      const feedLife = this.tickrate * 8;
      const target = this.players.find((p) => p.is_target);
      const tsid = target ? target.steamid : null;
      const killfeed = (b ? b.kills : [])
        .filter((k) => k.tick <= tick && tick - k.tick <= feedLife)
        .slice(-5)
        .map((k) => ({
          attacker: k.attacker_name || 'мир',
          victim: k.victim_name || '',
          weapon: k.weapon_display || k.weapon || '',
          headshot: !!k.headshot,
          attacker_side: k.side, victim_side: k.victim_side,
          attacker_is_target: k.attacker === tsid, victim_is_target: k.victim === tsid,
          by_target: k.attacker === tsid || k.victim === tsid,
          fade: clamp01((feedLife - (tick - k.tick)) / (this.tickrate * 1.2)),
        }));

      // Решения разбираемого игрока: те же 8 секунд, что и килфид
      const actions = (this.actions || [])
        .filter((a) => a.tick <= tick && tick - a.tick <= feedLife && (!rnd || a.round === rnd.number))
        .slice(-4)
        .map((a) => Object.assign({}, a, {
          fade: clamp01((feedLife - (tick - a.tick)) / (this.tickrate * 1.2)),
        }));

      this.radar.setFrame({ tick, players, trails, grenades, kills, bomb, blast, fx, killfeed,
                            actions, hud: this.hudAt(rnd, players, tick) });
      if (this.onTick) this.onTick(tick, rnd, i0);
    }
  }

  root.DemoRadar = { Radar, Replay, sideColor, SIDE_T, SIDE_CT, badgeURL, ready: () => ensureFont() };
})(typeof window !== 'undefined' ? window : globalThis);
