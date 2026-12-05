/*
 * DIQAnalysis — браузерный/Node порт движка анализа (analysis/*.py).
 *
 * Вход: JSON-форма MatchData (core.schema.match_to_json).
 * API:
 *   DIQAnalysis.buildReport(matchJson, steamid, claimedRole='auto', isFree=true)
 *   DIQAnalysis.listPlayers(matchJson, me=null) -> {players, match, me}
 *   DIQAnalysis.ROLES
 *
 * Семантика Python повторена намеренно: банковское округление round(),
 * форматирование f"{x:.Nf}", % с знаком делителя, стабильные сортировки,
 * порядок ключей как у dict.
 */
(function () {
  'use strict';

  // ---------------------------------------------------------------------------
  // Python-совместимые помощники
  // ---------------------------------------------------------------------------
  var hasOwn = Object.prototype.hasOwnProperty;

  function get(obj, key, dflt) {
    if (dflt === undefined) dflt = null;
    if (obj == null || key == null) return dflt;
    return hasOwn.call(obj, key) ? obj[key] : dflt;
  }
  function has(obj, key) {
    return obj != null && key != null && hasOwn.call(obj, key);
  }

  // Истинность по правилам Python
  function truthy(v) {
    if (v === null || v === undefined) return false;
    if (Array.isArray(v)) return v.length > 0;
    if (v instanceof Map || v instanceof Set) return v.size > 0;
    if (typeof v === 'object') {
      for (var k in v) if (hasOwn.call(v, k)) return true;
      return false;
    }
    return !!v;
  }

  // Точное десятичное представление -> округление половины к чётному,
  // как у CPython (format(x, '.Nf') и round(x, N)).
  function pyFixed(x, d) {
    if (x !== x) return 'nan';
    if (x === Infinity) return 'inf';
    if (x === -Infinity) return '-inf';
    var neg = x < 0 || Object.is(x, -0);
    var ax = Math.abs(x);
    var s;
    if (ax >= 1e21) {
      s = BigInt(ax).toString() + (d > 0 ? '.' + '0'.repeat(d) : '');
      return (neg ? '-' : '') + s;
    }
    s = ax.toFixed(d);
    var full = ax.toFixed(100);
    var dot = full.indexOf('.');
    var tail = full.slice(dot + 1 + d);
    if (tail.charAt(0) === '5' && /^50*$/.test(tail)) {
      // Ровно посередине: JS округлил вверх, Python — к чётному
      var trunc = full.slice(0, dot + 1 + d);
      if (d === 0) trunc = trunc.slice(0, -1);
      var last = trunc.charCodeAt(trunc.length - 1) - 48;
      if (last % 2 === 0) s = trunc;
    }
    return (neg ? '-' : '') + s;
  }

  // round(x, nd) -> float; round(x) -> int
  function pyRound(x, nd) {
    if (x === null || x === undefined) throw new TypeError('round(None)');
    if (nd === undefined || nd === null) {
      if (Number.isInteger(x)) return x;
      return Number(pyFixed(x, 0)) + 0; // +0 убирает -0 для int
    }
    if (!isFinite(x)) return x;
    if (nd > 20) return x;
    return Number(pyFixed(x, nd));
  }

  // repr(float) для f"{x}" без спецификатора
  function pyFloatStr(x) {
    if (x !== x) return 'nan';
    if (x === Infinity) return 'inf';
    if (x === -Infinity) return '-inf';
    if (Object.is(x, -0)) return '-0.0';
    var ax = Math.abs(x);
    if (Number.isInteger(x) && ax < 1e16) return x.toFixed(1);
    if (ax >= 1e16 || ax < 1e-4) {
      var e = x.toExponential(); // "1.5e+16"
      var m = e.split('e');
      var exp = parseInt(m[1], 10);
      var es = (exp < 0 ? '-' : '+') + (Math.abs(exp) < 10 ? '0' : '') + Math.abs(exp);
      return m[0] + 'e' + es;
    }
    return String(x);
  }

  // Питоновский % для чисел с плавающей точкой (знак делителя)
  function pyMod(a, b) {
    var m = a % b;
    if (m !== 0) {
      if ((b < 0) !== (m < 0)) m += b;
    } else {
      m = b < 0 ? -0 : 0;
    }
    return m;
  }

  function pyFloorDiv(a, b) { return Math.floor(a / b); }

  // Сравнение строк по кодовым точкам (как в Python)
  function pyStrCmp(a, b) {
    var ia = 0, ib = 0;
    while (ia < a.length && ib < b.length) {
      var ca = a.codePointAt(ia), cb = b.codePointAt(ib);
      if (ca !== cb) return ca < cb ? -1 : 1;
      ia += ca > 0xffff ? 2 : 1;
      ib += cb > 0xffff ? 2 : 1;
    }
    var ra = a.length - ia, rb = b.length - ib;
    return ra === rb ? 0 : (ra < rb ? -1 : 1);
  }

  // Стабильная сортировка по ключу (sorted(..., key=...))
  function sortedBy(arr, keyFn) {
    var idx = arr.map(function (v, i) { return [keyFn(v), i, v]; });
    idx.sort(function (a, b) {
      var c = cmpKey(a[0], b[0]);
      return c !== 0 ? c : a[1] - b[1];
    });
    return idx.map(function (t) { return t[2]; });
  }
  function cmpKey(a, b) {
    if (Array.isArray(a)) {
      for (var i = 0; i < a.length && i < b.length; i++) {
        var c = cmpKey(a[i], b[i]);
        if (c !== 0) return c;
      }
      return a.length - b.length;
    }
    if (typeof a === 'string') return pyStrCmp(a, b);
    return a < b ? -1 : (a > b ? 1 : 0);
  }

  function sum(arr) {
    var s = 0;
    for (var i = 0; i < arr.length; i++) s += arr[i];
    return s;
  }
  function clamp(x, lo, hi) { return Math.max(lo, Math.min(hi, x)); }

  // math.hypot с коррекцией до (почти) корректного округления, как в CPython
  var SPLIT = 134217729; // 2^27 + 1
  function twoProd(a, b) {
    var p = a * b;
    var t = SPLIT * a, ah = t - (t - a), al = a - ah;
    t = SPLIT * b;
    var bh = t - (t - b), bl = b - bh;
    var e = ((ah * bh - p) + ah * bl + al * bh) + al * bl;
    return [p, e];
  }
  function twoSum(a, b) {
    var s = a + b, bb = s - a;
    var e = (a - (s - bb)) + (b - bb);
    return [s, e];
  }
  function hypot(x, y) {
    x = Math.abs(x); y = Math.abs(y);
    if (x === Infinity || y === Infinity) return Infinity;
    if (x !== x || y !== y) return NaN;
    var mx = Math.max(x, y);
    if (mx === 0) return 0;
    if (mx > 1e150 || mx < 1e-150) return Math.hypot(x, y);
    var px = twoProd(x, x), py = twoProd(y, y);
    var s = twoSum(px[0], py[0]);
    var lo = s[1] + px[1] + py[1];
    var hi = s[0] + lo;
    lo = lo - (hi - s[0]);
    var h = Math.sqrt(hi);
    var hh = twoProd(h, h);
    var resid = ((hi - hh[0]) - hh[1]) + lo;
    return h + resid / (2 * h);
  }

  function plural(n, one, few, many) {
    n = Math.abs(Math.trunc(n));
    if (n % 10 === 1 && n % 100 !== 11) return one;
    if (2 <= n % 10 && n % 10 <= 4 && !(12 <= n % 100 && n % 100 <= 14)) return few;
    return many;
  }
  function nPlural(n, forms) { return n + ' ' + plural(n, forms[0], forms[1], forms[2]); }

  var ENEMY = ['соперник', 'соперника', 'соперников'];
  var ALIVE_ENEMY = ['живой соперник', 'живых соперника', 'живых соперников'];
  var TEAMMATE = ['союзник', 'союзника', 'союзников'];
  var GRENADE = ['граната', 'гранаты', 'гранат'];
  var ROUND = ['раунд', 'раунда', 'раундов'];
  var TIME = ['раз', 'раза', 'раз'];
  var DEATH = ['смерть', 'смерти', 'смертей'];
  var KILL = ['убийство', 'убийства', 'убийств'];
  var SHOT = ['выстрел', 'выстрела', 'выстрелов'];

  // ---------------------------------------------------------------------------
  // core.schema
  // ---------------------------------------------------------------------------
  var TEAM_T = 2, TEAM_CT = 3;
  var CAP_POSITIONS = 'positions', CAP_SHOTS = 'shots', CAP_GRENADES = 'grenades',
      CAP_ECONOMY = 'economy', CAP_VELOCITY = 'velocity';

  // Обёртка над JSON-матчем с методами MatchData
  function Match(j) {
    this.j = j;
    this.map = j.map;
    this.tickrate = j.tickrate;
    this.players = j.players || {};
    this.rounds = j.rounds || [];
    this.kills = j.kills || [];
    this.damages = j.damages || [];
    this.shots = j.shots || [];
    this.grenades = j.grenades || [];
    this.blinds = j.blinds || [];
    this.ticks = j.ticks || [];
    this.capabilities = j.capabilities || {};
    this.source = j.source === undefined ? 'unknown' : j.source;
    this.diagnostics = j.diagnostics || {};
    this.duration_seconds = j.duration_seconds === undefined ? 0.0 : j.duration_seconds;
    this.warnings = j.warnings || [];
    this._roundByNo = new Map();
    for (var i = 0; i < this.rounds.length; i++) {
      var r = this.rounds[i];
      if (!this._roundByNo.has(r.number)) this._roundByNo.set(r.number, r);
    }
  }
  Match.prototype.team_of = function (sid, roundNo) {
    var r = this._roundByNo.get(roundNo);
    if (r === undefined) return null;
    return get(r.teams, sid);
  };
  Match.prototype.round_at_tick = function (tick) {
    for (var i = 0; i < this.rounds.length; i++) {
      var r = this.rounds[i];
      if (r.start_tick <= tick && tick <= r.end_tick) return r;
    }
    return null;
  };
  Match.prototype.has = function (cap) { return truthy(get(this.capabilities, cap)); };
  Match.prototype.playerIds = function () { return Object.keys(this.players); };

  // ---------------------------------------------------------------------------
  // demo.weapons
  // ---------------------------------------------------------------------------
  var CATEGORIES = {
    pistol: ['glock', 'usp_silencer', 'hkp2000', 'p2000', 'p250', 'fiveseven',
      'tec9', 'cz75a', 'deagle', 'revolver', 'elite', 'dualberettas'],
    smg: ['mac10', 'mp9', 'mp7', 'mp5sd', 'ump45', 'p90', 'bizon', 'ppbizon'],
    rifle: ['ak47', 'm4a1', 'm4a4', 'm4a1_silencer', 'galilar', 'galil',
      'famas', 'sg556', 'sg553', 'aug'],
    sniper: ['awp', 'ssg08', 'scar20', 'g3sg1'],
    shotgun: ['nova', 'xm1014', 'mag7', 'sawedoff'],
    mg: ['negev', 'm249'],
    grenade: ['hegrenade', 'flashbang', 'smokegrenade', 'molotov',
      'incgrenade', 'decoy', 'inferno'],
    melee: ['knife', 'bayonet', 'knife_t', 'knife_ct', 'knife_karambit',
      'knife_m9_bayonet', 'knife_butterfly', 'knife_flip',
      'knife_gut', 'knife_tactical', 'knife_falchion', 'knife_push',
      'knife_survival_bowie', 'knife_ursus', 'knife_stiletto',
      'knife_widowmaker', 'knife_css', 'knife_cord', 'knife_canis',
      'knife_outdoor', 'knife_skeleton', 'knife_kukri'],
    equipment: ['taser', 'c4', 'healthshot', 'breachcharge', 'bumpmine',
      'tablet', 'axe', 'hammer', 'spanner', 'fists'],
    world: ['world', 'worldspawn', 'trigger_hurt', 'env_explosion',
      'planted_c4', 'prop_exploding_barrel']
  };
  var LOOKUP = new Map();
  Object.keys(CATEGORIES).forEach(function (cat) {
    CATEGORIES[cat].forEach(function (w) { LOOKUP.set(w, cat); });
  });
  var PRIMARY_SNIPERS = new Set(['awp']);
  var DISPLAY = {
    ak47: 'AK-47', m4a1: 'M4A4', m4a4: 'M4A4',
    m4a1_silencer: 'M4A1-S', awp: 'AWP', ssg08: 'SSG 08',
    galilar: 'Galil AR', galil: 'Galil AR', famas: 'FAMAS',
    sg556: 'SG 553', sg553: 'SG 553', aug: 'AUG',
    scar20: 'SCAR-20', g3sg1: 'G3SG1',
    glock: 'Glock-18', usp_silencer: 'USP-S', hkp2000: 'P2000',
    p2000: 'P2000', p250: 'P250', fiveseven: 'Five-SeveN',
    tec9: 'Tec-9', cz75a: 'CZ75-Auto', deagle: 'Desert Eagle',
    revolver: 'R8 Revolver', elite: 'Dual Berettas',
    dualberettas: 'Dual Berettas',
    mac10: 'MAC-10', mp9: 'MP9', mp7: 'MP7', mp5sd: 'MP5-SD',
    ump45: 'UMP-45', p90: 'P90', bizon: 'PP-Bizon',
    ppbizon: 'PP-Bizon',
    nova: 'Nova', xm1014: 'XM1014', mag7: 'MAG-7',
    sawedoff: 'Sawed-Off', negev: 'Negev', m249: 'M249',
    taser: 'Zeus x27', hegrenade: 'HE', flashbang: 'флешка',
    smokegrenade: 'смок', molotov: 'молотов', incgrenade: 'зажигательная',
    decoy: 'обманка', inferno: 'огонь', c4: 'C4', planted_c4: 'бомба',
    world: 'мир', knife: 'нож'
  };
  var MAX_SPEED = {
    glock: 240, usp_silencer: 240, hkp2000: 240, p2000: 240,
    p250: 240, fiveseven: 240, tec9: 240, cz75a: 240,
    deagle: 230, revolver: 180, elite: 240, dualberettas: 240,
    mac10: 240, mp9: 240, mp7: 220, mp5sd: 235, ump45: 230,
    p90: 230, bizon: 240, ppbizon: 240,
    nova: 220, xm1014: 215, mag7: 225, sawedoff: 210,
    negev: 150, m249: 195,
    galilar: 215, galil: 215, famas: 220, ak47: 215,
    m4a1: 225, m4a4: 225, m4a1_silencer: 225,
    sg556: 210, sg553: 210, aug: 220,
    ssg08: 230, awp: 200, scar20: 215, g3sg1: 215
  };
  var DEFAULT_MAX_SPEED = 230;

  function wNormalize(raw) {
    if (!raw) return '';
    var w = String(raw).toLowerCase().trim();
    var pre = ['weapon_', 'item_'];
    for (var i = 0; i < pre.length; i++) {
      if (w.indexOf(pre[i]) === 0) w = w.slice(pre[i].length);
    }
    if (w.indexOf('knife') === 0 || w.indexOf('bayonet') === 0) {
      return w === 'knife' ? 'knife' : w;
    }
    return w;
  }
  function wCategory(weapon) {
    var w = wNormalize(weapon);
    if (LOOKUP.has(w)) return LOOKUP.get(w);
    if (w.indexOf('knife') === 0 || w.indexOf('bayonet') === 0) return 'melee';
    return 'other';
  }
  function wDisplay(weapon) {
    var w = wNormalize(weapon);
    if (has(DISPLAY, w)) return DISPLAY[w];
    if (wCategory(w) === 'melee') return 'нож';
    return w ? w.split('_').join(' ').toUpperCase() : 'неизвестно';
  }
  function wIsPrimarySniper(weapon) { return PRIMARY_SNIPERS.has(wNormalize(weapon)); }
  var FIREARM = new Set(['pistol', 'smg', 'rifle', 'sniper', 'shotgun', 'mg']);
  var _fireCache = new Map();
  function wIsFirearm(weapon) {
    var key = weapon == null ? '\u0000' : weapon;
    var v = _fireCache.get(key);
    if (v === undefined) { v = FIREARM.has(wCategory(weapon)); _fireCache.set(key, v); }
    return v;
  }
  function wIsUtility(weapon) { return wCategory(weapon) === 'grenade'; }
  function wAccurateSpeed(weapon) {
    var w = wNormalize(weapon);
    return 0.34 * (has(MAX_SPEED, w) ? MAX_SPEED[w] : DEFAULT_MAX_SPEED);
  }

  // demo.consts
  var ROUND_END_REASONS = new Map([
    [1, 'Бомба взорвана'],
    [7, 'Бомба разминирована'],
    [8, 'Террористы уничтожены'],
    [9, 'Контр-террористы уничтожены'],
    [10, 'Ничья'],
    [12, 'Время вышло'],
    [16, 'Начало игры'],
    [17, 'Террористы сдались'],
    [18, 'Контр-террористы сдались'],
    [19, 'Бомба заложена']
  ]);

  // web/static/radars/maps.json
  var RADAR_MAPS = {"cs_agency":{"pos_x":-2597.0,"pos_y":2079.0,"scale":4.1817436,"threshold_z":0.0,"size":1024},"cs_alpine":{"pos_x":-2107.0,"pos_y":4687.0,"scale":6.5296063,"threshold_z":0.0,"size":1024},"cs_assault":{"pos_x":4041.0,"pos_y":7838.0,"scale":4.6,"threshold_z":0.0,"size":1024},"cs_italy":{"pos_x":-2647.0,"pos_y":2592.0,"scale":4.6,"threshold_z":0.0,"size":1024},"cs_militia":{"pos_x":-1474.0,"pos_y":2296.0,"scale":4.5,"threshold_z":25.0,"size":1024,"lower":true},"cs_office":{"pos_x":-1838.0,"pos_y":1858.0,"scale":4.1,"threshold_z":0.0,"size":1024},"cs_shelter":{"pos_x":-3448.0,"pos_y":3805.0,"scale":3.311857,"threshold_z":0.0,"size":2048},"de_ancient":{"pos_x":-2953.0,"pos_y":2164.0,"scale":5.0,"threshold_z":0.0,"size":1024},"de_anubis":{"pos_x":-2796.0,"pos_y":3328.0,"scale":5.22,"threshold_z":0.0,"size":1024},"de_assembly":{"pos_x":1628.0,"pos_y":4512.0,"scale":2.84,"threshold_z":0.0,"size":1024},"de_aztec":{"pos_x":-3200.0,"pos_y":2841.0,"scale":6.0,"threshold_z":0.0,"size":1024},"de_basalt":{"pos_x":-2345.0,"pos_y":2391.0,"scale":4.37,"threshold_z":0.0,"size":1024},"de_boulder":{"pos_x":-3273.0,"pos_y":2930.0,"scale":2.8491137,"threshold_z":62.0,"size":2048,"lower":true},"de_brewery":{"pos_x":-4122.0,"pos_y":4394.0,"scale":2.1820312,"threshold_z":0.0,"size":2048},"de_cache":{"pos_x":-2000.0,"pos_y":3250.0,"scale":5.5,"threshold_z":0.0,"size":1024},"de_canals":{"pos_x":-2496.0,"pos_y":1792.0,"scale":4.0,"threshold_z":0.0,"size":1024},"de_cbble":{"pos_x":-3840.0,"pos_y":3072.0,"scale":6.0,"threshold_z":0.0,"size":1024},"de_debris":{"pos_x":-3015.0,"pos_y":2919.0,"scale":1.9445695,"threshold_z":0.0,"size":2048},"de_dogtown":{"pos_x":-1741.0,"pos_y":3295.0,"scale":2.0323243,"threshold_z":0.0,"size":2048},"de_dust":{"pos_x":-2850.0,"pos_y":4073.0,"scale":6.0,"threshold_z":0.0,"size":1024},"de_dust2":{"pos_x":-2476.0,"pos_y":3239.0,"scale":4.4,"threshold_z":0.0,"size":1024},"de_edin":{"pos_x":-383.0,"pos_y":4420.0,"scale":4.803717,"threshold_z":0.0,"size":1024},"de_eldorado":{"pos_x":-3548.0,"pos_y":2571.0,"scale":2.0656068,"threshold_z":0.0,"size":2048},"de_fachwerk":{"pos_x":-2311.0,"pos_y":2874.0,"scale":2.5537856,"threshold_z":0.0,"size":2048},"de_golden":{"pos_x":-856.0,"pos_y":2399.0,"scale":4.506695,"threshold_z":0.0,"size":1024},"de_grail":{"pos_x":-4395.0,"pos_y":4203.0,"scale":2.1756864,"threshold_z":0.0,"size":2048},"de_inferno":{"pos_x":-2087.0,"pos_y":3870.0,"scale":4.9,"threshold_z":0.0,"size":1024},"de_jura":{"pos_x":-2126.0,"pos_y":2389.0,"scale":2.504188,"threshold_z":0.0,"size":2048},"de_memento":{"pos_x":-2111.0,"pos_y":2534.0,"scale":3.9720395,"threshold_z":0.0,"size":1024},"de_mills":{"pos_x":-4810.0,"pos_y":-320.0,"scale":5.148437,"threshold_z":0.0,"size":1024},"de_mirage":{"pos_x":-3230.0,"pos_y":1713.0,"scale":5.0,"threshold_z":0.0,"size":1024},"de_nuke":{"pos_x":-3453.0,"pos_y":2887.0,"scale":7.0,"threshold_z":-495.0,"size":1024,"lower":true},"de_overpass":{"pos_x":-4831.0,"pos_y":1781.0,"scale":5.2,"threshold_z":0.0,"size":1024},"de_palacio":{"pos_x":-2443.0,"pos_y":1896.0,"scale":3.8676212,"threshold_z":0.0,"size":1024},"de_palais":{"pos_x":-1353.0,"pos_y":2044.0,"scale":2.8003397,"threshold_z":103.0,"size":1024,"lower":true},"de_poseidon":{"pos_x":-1046.0,"pos_y":1166.0,"scale":3.0124886,"threshold_z":0.0,"size":1024},"de_rooftop":{"pos_x":-1847.0,"pos_y":2301.0,"scale":1.914732,"threshold_z":0.0,"size":2048},"de_sanctum":{"pos_x":-1846.0,"pos_y":674.0,"scale":3.658203,"threshold_z":0.0,"size":1024},"de_stronghold":{"pos_x":-2786.0,"pos_y":2598.0,"scale":2.9476247,"threshold_z":0.0,"size":2048},"de_thera":{"pos_x":-85.0,"pos_y":2261.0,"scale":4.846961,"threshold_z":-4.0,"size":1024,"lower":true},"de_train":{"pos_x":-2308.0,"pos_y":2078.0,"scale":4.082077,"threshold_z":0.0,"size":1024,"lower":true},"de_vertigo":{"pos_x":-3168.0,"pos_y":1762.0,"scale":4.0,"threshold_z":11700.0,"size":1024,"lower":true},"de_warden":{"pos_x":-3150.0,"pos_y":2681.0,"scale":5.642361,"threshold_z":0.0,"size":1024},"de_whistle":{"pos_x":-1825.0,"pos_y":1104.0,"scale":2.8,"threshold_z":0.0,"size":1024}};

  function radarCalibration(mapName) {
    var c = get(RADAR_MAPS, mapName);
    return c == null ? null : JSON.parse(JSON.stringify(c));
  }

  // ---------------------------------------------------------------------------
  // analysis.stats
  // ---------------------------------------------------------------------------
  var TRADE_WINDOW_SECONDS = 5.0;

  function newUtility() {
    return {
      thrown: 0, smokes: 0, flashes: 0, he: 0, molotovs: 0, util_damage: 0,
      enemies_flashed: 0, teammates_flashed: 0, enemy_blind_seconds: 0.0,
      team_blind_seconds: 0.0, per_round: 0.0, damage_per_round: 0.0
    };
  }

  function newPlayerStats(sid, name, rounds) {
    return {
      steamid: sid, name: name, rounds: rounds,
      kills: 0, deaths: 0, assists: 0, headshot_kills: 0, damage: 0,
      kd: 0.0, kda: 0.0, adr: 0.0, kpr: 0.0, dpr: 0.0, apr: 0.0,
      hs_percent: null, kast: null,
      opening_kills: 0, opening_deaths: 0, opening_attempts: 0, opening_success: null,
      traded_deaths: 0, trade_kills: 0, untraded_deaths: 0,
      multi_kills: new Map(), rounds_survived: 0,
      shots: null, hits: null, accuracy: null, damage_per_shot: null,
      utility: newUtility(),
      impact: null, rating: null, ai_score: null, ai_score_parts: {},
      kills_t: 0, kills_ct: 0, deaths_t: 0, deaths_ct: 0, rounds_t: 0, rounds_ct: 0,
      weapon_kills: new Map(),
      missing: []
    };
  }

  function roundsPlayed(m, sid) {
    var out = [];
    m.rounds.forEach(function (r) { if (has(r.teams, sid)) out.push(r.number); });
    return out.length ? out : m.rounds.map(function (r) { return r.number; });
  }

  function sortedKills(m) {
    if (!m._killsSorted) m._killsSorted = sortedBy(m.kills, function (k) { return k.tick; });
    return m._killsSorted;
  }

  function computePlayerStats(m, sid) {
    var player = get(m.players, sid);
    var name = player ? player.name : sid;
    var roundsList = roundsPlayed(m, sid);
    var nRounds = roundsList.length;
    var roundsSet = new Set(roundsList);

    var st = newPlayerStats(sid, name, nRounds);
    if (nRounds === 0) {
      st.missing.push('игрок не участвовал ни в одном раунде');
      return st;
    }
    var tickrate = m.tickrate || 64.0;
    var tradeTicks = TRADE_WINDOW_SECONDS * tickrate;

    var killsByRound = new Map();
    var deathTickByRound = new Map();

    m.kills.forEach(function (k) {
      if (!roundsSet.has(k.round)) return;
      var side = m.team_of(sid, k.round);
      if (k.attacker === sid && k.victim !== sid) {
        st.kills += 1;
        killsByRound.set(k.round, (killsByRound.get(k.round) || 0) + 1);
        if (k.headshot) st.headshot_kills += 1;
        st.weapon_kills.set(k.weapon, (st.weapon_kills.get(k.weapon) || 0) + 1);
        if (side === TEAM_T) st.kills_t += 1;
        else if (side === TEAM_CT) st.kills_ct += 1;
      }
      if (k.victim === sid) {
        st.deaths += 1;
        deathTickByRound.set(k.round, k.tick);
        if (side === TEAM_T) st.deaths_t += 1;
        else if (side === TEAM_CT) st.deaths_ct += 1;
      }
      if (k.assister === sid) st.assists += 1;
    });

    roundsList.forEach(function (rn) {
      var side = m.team_of(sid, rn);
      if (side === TEAM_T) st.rounds_t += 1;
      else if (side === TEAM_CT) st.rounds_ct += 1;
      if (!deathTickByRound.has(rn)) st.rounds_survived += 1;
    });

    killsByRound.forEach(function (c) {
      if (c >= 2) st.multi_kills.set(c, (st.multi_kills.get(c) || 0) + 1);
    });

    m.damages.forEach(function (d) {
      if (roundsSet.has(d.round) && d.attacker === sid && d.victim !== sid) st.damage += d.hp_damage;
    });

    st.kd = st.deaths ? pyRound(st.kills / st.deaths, 2) : st.kills;
    st.kda = st.deaths ? pyRound((st.kills + st.assists) / st.deaths, 2) : (st.kills + st.assists);
    st.adr = pyRound(st.damage / nRounds, 1);
    st.kpr = pyRound(st.kills / nRounds, 3);
    st.dpr = pyRound(st.deaths / nRounds, 3);
    st.apr = pyRound(st.assists / nRounds, 3);
    st.hs_percent = st.kills ? pyRound(100.0 * st.headshot_kills / st.kills, 1) : null;

    // открывающие дуэли
    var ks = sortedKills(m);
    var firstOfRound = new Map();
    ks.forEach(function (k) { if (!firstOfRound.has(k.round)) firstOfRound.set(k.round, k); });
    firstOfRound.forEach(function (k, rn) {
      if (!roundsSet.has(rn)) return;
      if (k.attacker === sid) { st.opening_kills += 1; st.opening_attempts += 1; }
      else if (k.victim === sid) { st.opening_deaths += 1; st.opening_attempts += 1; }
    });
    if (st.opening_attempts) st.opening_success = pyRound(100.0 * st.opening_kills / st.opening_attempts, 1);

    // размены
    var mySideAt = function (rn) { return m.team_of(sid, rn); };
    for (var i = 0; i < ks.length; i++) {
      var k = ks[i];
      if (!roundsSet.has(k.round)) continue;
      if (k.victim === sid && k.attacker) {
        var avenged = false;
        var win = ks.slice(i + 1, i + 40);
        for (var a = 0; a < win.length; a++) {
          var kk = win[a];
          if (kk.victim === k.attacker && kk.attacker && kk.attacker !== sid &&
              m.team_of(kk.attacker, kk.round) === mySideAt(k.round) &&
              0 < kk.tick - k.tick && kk.tick - k.tick <= tradeTicks) { avenged = true; break; }
        }
        if (avenged) st.traded_deaths += 1; else st.untraded_deaths += 1;
      }
      if (k.attacker === sid) {
        var revenge = false;
        var win2 = ks.slice(Math.max(0, i - 40), i);
        for (var b = 0; b < win2.length; b++) {
          var k2 = win2[b];
          if (k2.attacker === k.victim &&
              m.team_of(k2.victim, k2.round) === mySideAt(k.round) &&
              k2.victim !== sid &&
              0 < k.tick - k2.tick && k.tick - k2.tick <= tradeTicks) { revenge = true; break; }
        }
        if (revenge) st.trade_kills += 1;
      }
    }

    // KAST
    var kastRounds = 0;
    roundsList.forEach(function (rn) {
      var hadKill = (killsByRound.get(rn) || 0) > 0;
      var hadAssist = m.kills.some(function (k) { return k.assister === sid && k.round === rn; });
      var survived = !deathTickByRound.has(rn);
      var traded = false;
      if (!survived) {
        var dt = deathTickByRound.get(rn);
        var killer = null;
        for (var q = 0; q < m.kills.length; q++) {
          var kq = m.kills[q];
          if (kq.round === rn && kq.victim === sid && kq.tick === dt) { killer = kq.attacker; break; }
        }
        if (killer) {
          traded = m.kills.some(function (k) {
            return k.round === rn && k.victim === killer && k.attacker &&
              k.attacker !== sid &&
              m.team_of(k.attacker, rn) === m.team_of(sid, rn) &&
              0 < k.tick - dt && k.tick - dt <= tradeTicks;
          });
        }
      }
      if (hadKill || hadAssist || survived || traded) kastRounds += 1;
    });
    st.kast = pyRound(100.0 * kastRounds / nRounds, 1);

    // точность
    if (m.has(CAP_SHOTS)) {
      var shots = 0, hits = 0, fireDamage = 0;
      m.shots.forEach(function (s) {
        if (s.shooter === sid && roundsSet.has(s.round) && wIsFirearm(s.weapon)) shots += 1;
      });
      m.damages.forEach(function (d) {
        if (d.attacker === sid && roundsSet.has(d.round) && wIsFirearm(d.weapon)) {
          hits += 1; fireDamage += d.hp_damage;
        }
      });
      st.shots = shots;
      st.hits = hits;
      if (shots) {
        st.accuracy = pyRound(100.0 * hits / shots, 1);
        st.damage_per_shot = pyRound(fireDamage / shots, 2);
      }
    } else {
      st.missing.push('в демке нет событий выстрелов: точность не считается');
    }

    // утилита
    var u = st.utility;
    if (m.has(CAP_GRENADES)) {
      m.grenades.forEach(function (g) {
        if (g.thrower !== sid || !roundsSet.has(g.round)) return;
        u.thrown += 1;
        if (g.kind === 'smoke') u.smokes += 1;
        else if (g.kind === 'flash') u.flashes += 1;
        else if (g.kind === 'he') { u.he += 1; u.util_damage += g.damage; }
        else if (g.kind === 'molotov') { u.molotovs += 1; u.util_damage += g.damage; }
      });
      m.blinds.forEach(function (bl) {
        if (bl.attacker !== sid || !roundsSet.has(bl.round)) return;
        var same = m.team_of(bl.victim, bl.round) === m.team_of(sid, bl.round);
        if (bl.victim === sid) return;
        if (same) { u.teammates_flashed += 1; u.team_blind_seconds += bl.duration; }
        else { u.enemies_flashed += 1; u.enemy_blind_seconds += bl.duration; }
      });
      var direct = 0;
      m.damages.forEach(function (d) {
        if (d.attacker === sid && roundsSet.has(d.round) && wIsUtility(d.weapon)) direct += d.hp_damage;
      });
      if (direct) u.util_damage = direct;
      u.per_round = pyRound(u.thrown / nRounds, 2);
      u.damage_per_round = pyRound(u.util_damage / nRounds, 1);
    } else {
      st.missing.push('в демке нет событий гранат: утилита не оценивается');
    }

    st.impact = pyRound(2.13 * st.kpr + 0.42 * st.apr - 0.41, 3);
    st.rating = pyRound(
      0.0073 * (st.kast || 0) + 0.3591 * st.kpr - 0.5329 * st.dpr +
      0.2372 * st.impact + 0.0032 * st.adr + 0.1587, 2);
    return st;
  }

  function computeAll(m) {
    var out = new Map();
    m.playerIds().forEach(function (sid) { out.set(sid, computePlayerStats(m, sid)); });
    return out;
  }

  function aiScore(st, peers) {
    function pctRank(value, values) {
      var vals = values.filter(function (v) { return v !== null && v !== undefined; });
      if (vals.length < 2) return 50.0;
      var below = 0, equal = 0;
      vals.forEach(function (v) { if (v < value) below += 1; if (v === value) equal += 1; });
      return 100.0 * (below + 0.5 * equal) / vals.length;
    }
    function clamp01(x) { return Math.max(0.0, Math.min(1.0, x)); }
    var absParts = {
      'фраги': clamp01((st.kpr - 0.35) / (0.95 - 0.35)),
      'выживаемость': clamp01((0.80 - st.dpr) / (0.80 - 0.50)),
      'урон': clamp01((st.adr - 55) / (105 - 55)),
      'стабильность': clamp01(((st.kast || 0) - 55) / (80 - 55)),
      'влияние': st.impact !== null ? clamp01((st.impact - 0.4) / (1.4 - 0.4)) : 0.5
    };
    var relParts = {
      'фраги': pctRank(st.kpr, peers.map(function (p) { return p.kpr; })) / 100,
      'выживаемость': 1 - pctRank(st.dpr, peers.map(function (p) { return p.dpr; })) / 100,
      'урон': pctRank(st.adr, peers.map(function (p) { return p.adr; })) / 100,
      'стабильность': pctRank(st.kast || 0, peers.map(function (p) { return p.kast || 0; })) / 100,
      'влияние': pctRank(st.impact || 0, peers.map(function (p) { return p.impact || 0; })) / 100
    };
    var weights = [['фраги', 0.26], ['выживаемость', 0.18], ['урон', 0.24],
      ['стабильность', 0.18], ['влияние', 0.14]];
    var parts = {};
    var total = 0.0;
    weights.forEach(function (kw) {
      var k = kw[0];
      var combined = 0.5 * absParts[k] + 0.5 * relParts[k];
      parts[k] = pyRound(combined * 100, 1);
      total += combined * kw[1];
    });
    var score = Math.trunc(pyRound(Math.max(1, Math.min(100, total * 100))));
    return [score, parts];
  }

  // ---------------------------------------------------------------------------
  // analysis.deaths
  // ---------------------------------------------------------------------------
  var ISOLATED_UNITS = 900.0, CROSSFIRE_UNITS = 1100.0, SMOKE_RADIUS = 160.0,
      MOLOTOV_RADIUS = 180.0, FLASH_RELEVANT_SECONDS = 2.5, MOVING_SPEED = 140.0,
      MAX_PLAUSIBLE_SPEED = 320.0, LOW_HP = 50, DUEL_WINDOW_SECONDS = 2.5, LONG_RANGE = 1600.0;

  function dist2d(a, b) {
    if (a == null || b == null) return null;
    return hypot(a.x - b.x, a.y - b.y);
  }

  function snapshotAt(m, tick) {
    if (!m.ticks.length) return null;
    var best = null, bestD = null;
    var lo = 0, hi = m.ticks.length - 1;
    while (lo <= hi) {
      var mid = pyFloorDiv(lo + hi, 2);
      var t = m.ticks[mid].tick;
      var d = Math.abs(t - tick);
      if (bestD === null || d < bestD) { best = m.ticks[mid]; bestD = d; }
      if (t < tick) lo = mid + 1;
      else if (t > tick) hi = mid - 1;
      else break;
    }
    if (bestD !== null && bestD > m.tickrate * 2) return null;
    return best;
  }

  function activeGrenades(m, tick, rnd) {
    var out = [];
    m.grenades.forEach(function (g) {
      if (g.round !== rnd || g.pos == null) return;
      var end = g.expire_tick || g.tick;
      if (g.kind === 'smoke' || g.kind === 'molotov') {
        if (g.tick <= tick && tick <= end) out.push(g);
      } else if (Math.abs(g.tick - tick) <= m.tickrate * 1.0) {
        out.push(g);
      }
    });
    return out;
  }

  function placeAt(m, sid, tick) {
    var snap = snapshotAt(m, tick);
    if (snap === null) return '';
    return get(snap.places, sid, '');
  }

  function cause(id, title, explain, advice, severity, facts) {
    return { id: id, title: title, explain: explain, advice: advice, severity: severity, facts: facts || [] };
  }

  function analyseDeaths(m, sid) {
    var tickrate = m.tickrate || 64.0;
    var tradeTicks = TRADE_WINDOW_SECONDS * tickrate;
    var ks = sortedKills(m);
    var myDeaths = ks.filter(function (k) { return k.victim === sid; });
    var firstOfRound = new Map();
    ks.forEach(function (k) { if (!firstOfRound.has(k.round)) firstOfRound.set(k.round, k); });

    var out = [];
    myDeaths.forEach(function (k, i) {
      var rnd = null;
      for (var ri = 0; ri < m.rounds.length; ri++) if (m.rounds[ri].number === k.round) { rnd = m.rounds[ri]; break; }
      var mySide = m.team_of(sid, k.round);
      var snap = snapshotAt(m, k.tick);

      var da = {
        index: i + 1, round: k.round, tick: k.tick,
        time_in_round: rnd ? pyRound((k.tick - (rnd.freeze_end_tick || rnd.start_tick)) / tickrate, 1) : null,
        killer: k.attacker,
        killer_name: (k.attacker && has(m.players, k.attacker)) ? m.players[k.attacker].name : 'мир',
        weapon: k.weapon, weapon_display: wDisplay(k.weapon),
        headshot: k.headshot, distance: k.distance,
        thru_smoke: k.thru_smoke, noscope: k.noscope,
        penetrated: k.penetrated, attacker_was_blind: k.attacker_blind,
        victim_place: '', killer_place: '', victim_pos: null, killer_pos: null,
        hp_before: null, was_flashed: false, flash_seconds: 0.0, speed_at_death: null,
        teammates_alive: null, enemies_alive: null, nearest_teammate: null, enemies_within: null,
        opening_death: false, traded: null, util_thrown_this_round: null,
        shots_before_death: null, shots_in_duel: 0, damage_dealt_before: 0,
        bomb_planted: false, man_advantage: null, in_smoke: false, in_molotov: false,
        mechanism: 'gun', angle_to_killer: null, first_hit_by_killer: null, damage_to_killer: 0,
        killer_hp_left: null, util_damage_taken: 0, fire_seconds: null, hp_before_util: null,
        repeek: false, trade_attempt: false, victim_weapon: null, victim_equip: null,
        killer_equip: null, on_defuse: false, clutch: false,
        causes: [], summary: '', advice: '', radar: {}
      };

      if (k.victim_pos) da.victim_pos = { x: k.victim_pos.x, y: k.victim_pos.y, z: k.victim_pos.z };
      if (k.attacker_pos) da.killer_pos = { x: k.attacker_pos.x, y: k.attacker_pos.y, z: k.attacker_pos.z };

      if (snap !== null) {
        var mine = get(snap.players, sid);
        var aliveMates = [], aliveFoes = [];
        Object.keys(snap.players).forEach(function (other) {
          var rec = snap.players[other];
          if (other === sid || !rec[5]) return;
          var side = m.team_of(other, k.round);
          if (side === mySide) aliveMates.push([other, rec]);
          else if (side !== null) aliveFoes.push([other, rec]);
        });
        da.teammates_alive = aliveMates.length;
        da.enemies_alive = aliveFoes.length;
        da.man_advantage = aliveMates.length + 1 - aliveFoes.length;
        if (truthy(mine)) {
          var vp = { x: mine[0], y: mine[1], z: mine[2] };
          if (da.victim_pos === null) da.victim_pos = { x: vp.x, y: vp.y, z: vp.z };
          var dists = aliveMates.map(function (o) { return dist2d(vp, { x: o[1][0], y: o[1][1], z: o[1][2] }); })
            .filter(function (d) { return d !== null; });
          if (dists.length) da.nearest_teammate = pyRound(Math.min.apply(null, dists), 0);
          var near = 0;
          aliveFoes.forEach(function (o) {
            var d = dist2d(vp, { x: o[1][0], y: o[1][1], z: o[1][2] });
            if (d !== null && d <= CROSSFIRE_UNITS) near += 1;
          });
          da.enemies_within = near;
        }
      }

      // здоровье до смерти
      var dmgToMe = m.damages.filter(function (d) { return d.victim === sid && d.round === k.round && d.tick <= k.tick; });
      dmgToMe = sortedBy(dmgToMe, function (d) { return d.tick; });
      var duelStart = k.tick - DUEL_WINDOW_SECONDS * tickrate;
      var earlier = dmgToMe.filter(function (d) { return d.tick < duelStart; });
      da.hp_before = earlier.length ? Math.max(0, Math.min(100, earlier[earlier.length - 1].victim_hp_after)) : 100;

      // ослепление
      m.blinds.forEach(function (b) {
        if (b.victim !== sid || b.round !== k.round) return;
        var dt = (k.tick - b.tick) / tickrate;
        if (0 <= dt && dt <= FLASH_RELEVANT_SECONDS && b.duration > dt) {
          da.was_flashed = true;
          da.flash_seconds = Math.max(da.flash_seconds, pyRound(b.duration - dt, 2));
        }
      });

      // скорость
      if (snap !== null && m.has(CAP_VELOCITY)) {
        var v = get(snap.speeds, sid);
        if (v !== null && 0 <= v && v <= MAX_PLAUSIBLE_SPEED) da.speed_at_death = pyRound(v, 0);
      }

      // открытие и размен
      da.opening_death = firstOfRound.get(k.round) === k;
      if (k.attacker) {
        da.traded = ks.some(function (kk) {
          return kk.victim === k.attacker && kk.attacker && kk.attacker !== sid &&
            m.team_of(kk.attacker, kk.round) === mySide &&
            0 < kk.tick - k.tick && kk.tick - k.tick <= tradeTicks;
        });
      }

      if (m.has(CAP_GRENADES)) {
        da.util_thrown_this_round = m.grenades.filter(function (g) { return g.thrower === sid && g.round === k.round; }).length;
      }
      var sbd = 0, sid2 = 0;
      m.shots.forEach(function (s) {
        if (s.shooter !== sid || s.round !== k.round) return;
        if (s.tick <= k.tick && wIsFirearm(s.weapon)) sbd += 1;
        if (0 <= k.tick - s.tick && k.tick - s.tick <= DUEL_WINDOW_SECONDS * tickrate && wIsFirearm(s.weapon)) sid2 += 1;
      });
      da.shots_before_death = sbd;
      da.shots_in_duel = sid2;
      var ddb = 0;
      m.damages.forEach(function (d) {
        if (d.attacker === sid && d.round === k.round && d.tick <= k.tick) ddb += d.hp_damage;
      });
      da.damage_dealt_before = ddb;
      da.bomb_planted = !!(rnd && rnd.bomb_planted_tick && rnd.bomb_planted_tick <= k.tick);

      // утилита вокруг
      var grens = activeGrenades(m, k.tick, k.round);
      var vpos = da.victim_pos ? { x: da.victim_pos.x, y: da.victim_pos.y, z: da.victim_pos.z } : null;
      grens.forEach(function (g) {
        var d = dist2d(vpos, g.pos);
        if (d === null) return;
        if (g.kind === 'smoke' && d <= SMOKE_RADIUS) da.in_smoke = true;
        if (g.kind === 'molotov' && d <= MOLOTOV_RADIUS) da.in_molotov = true;
      });

      // как наступила смерть и обстоятельства дуэли
      deathContext(m, sid, k, da, mySide, rnd, ks, tickrate);

      da.victim_place = placeAt(m, sid, k.tick);
      if (k.attacker) da.killer_place = placeAt(m, k.attacker, k.tick);

      da.causes = deriveCauses(m, sid, k, da, mySide);
      if (da.causes.length) {
        da.causes = sortedBy(da.causes, function (c) { return -c.severity; });
        da.summary = da.causes[0].explain;
        da.advice = da.causes[0].advice;
      } else {
        da.summary = 'Ровная дуэль без видимых ошибок позиционирования: ' +
          'соперник выиграл перестрелку.';
        da.advice = 'Здесь придраться не к чему. Такие дуэли выигрываются ' +
          'аимом и предварительным прицелом, а не решениями.';
      }
      da.radar = deathRadar(m, sid, k, snap, grens, mySide);
      out.push(da);
    });
    return out;
  }

  var FIRE_WEAPONS = new Set(['inferno', 'molotov', 'incgrenade']);
  var IMPACT_WEAPONS = new Set(['flashbang', 'smokegrenade', 'decoy']);
  var BEHIND_ANGLE = 110.0, SIDE_ANGLE = 60.0, REPEEK_SECONDS = 4.0, REPEEK_UNITS = 400.0,
      TRADE_ATTEMPT_SECONDS = 3.0, DEFUSE_UNITS = 90.0, ECO_EQUIP = 1600, SAVE_EQUIP = 3700,
      CLOSE_RANGE = 500.0;
  var RAD_TO_DEG = 180.0 / Math.PI;

  function mechanism(sid, k, mySide, m) {
    var w = wNormalize(k.weapon || '');
    if (w.indexOf('c4') !== -1) return 'bomb';
    if (k.attacker == null || w === 'world' || w === 'trigger_hurt' || w === 'worldspawn' || w === '') return 'world';
    if (k.attacker === sid) return 'self';
    if (mySide !== null && m.team_of(k.attacker, k.round) === mySide) return 'team';
    if (FIRE_WEAPONS.has(w)) return 'fire';
    if (w === 'hegrenade') return 'he';
    if (IMPACT_WEAPONS.has(w)) return 'impact';
    if (w === 'taser') return 'taser';
    if (wCategory(w) === 'melee') return 'knife';
    return 'gun';
  }

  function angleOff(vx, vy, yaw, kx, ky) {
    if (yaw == null) return null;
    var to = Math.atan2(ky - vy, kx - vx) * RAD_TO_DEG;
    return pyRound(Math.abs(pyMod(to - yaw + 540.0, 360.0) - 180.0), 0);
  }

  function deathContext(m, sid, k, da, mySide, rnd, ks, tickrate) {
    da.mechanism = mechanism(sid, k, mySide, m);
    if (da.mechanism === 'world') da.killer_name = 'мир';
    else if (da.mechanism === 'bomb') da.killer_name = 'бомба';
    da.killer_hp_left = nn(k.attacker_hp_left);
    var duelWin = DUEL_WINDOW_SECONDS * tickrate;
    var katt = nn(k.attacker);

    if (k.attacker) {
      var dtk = 0;
      m.damages.forEach(function (d) {
        if (d.attacker === sid && d.victim === k.attacker && d.round === k.round && d.tick <= k.tick) dtk += d.hp_damage;
      });
      da.damage_to_killer = dtk;
    }

    var hits = sortedBy(m.damages.filter(function (d) {
      return truthy(k.attacker) && d.round === k.round && k.tick - duelWin <= d.tick && d.tick <= k.tick &&
        ((d.victim === sid && nn(d.attacker) === katt) || (d.attacker === sid && nn(d.victim) === katt));
    }), function (d) { return d.tick; });
    var firstIn = null;
    for (var hi = 0; hi < hits.length; hi++) if (hits[hi].victim === sid) { firstIn = hits[hi]; break; }
    if (hits.length) da.first_hit_by_killer = hits[0].victim === sid;

    if ((da.mechanism === 'gun' || da.mechanism === 'knife' || da.mechanism === 'taser') && k.attacker && m.ticks.length) {
      var t0 = (firstIn ? firstIn.tick : k.tick) - Math.trunc(0.25 * tickrate);
      var snap = snapshotAt(m, t0);
      if (snap !== null) {
        var me = get(snap.players, sid);
        var kp = get(snap.players, k.attacker);
        if (truthy(me) && truthy(kp) && me[5]) da.angle_to_killer = angleOff(me[0], me[1], me[3], kp[0], kp[1]);
      }
    }

    var util = sortedBy(m.damages.filter(function (d) {
      if (!(d.victim === sid && d.round === k.round && k.tick - 8 * tickrate <= d.tick && d.tick <= k.tick)) return false;
      var w = wNormalize(d.weapon || '');
      return FIRE_WEAPONS.has(w) || w === 'hegrenade';
    }), function (d) { return d.tick; });
    if (util.length) {
      da.util_damage_taken = sum(util.map(function (d) { return d.hp_damage; }));
      var before = sortedBy(m.damages.filter(function (d) {
        return d.victim === sid && d.round === k.round && d.tick < util[0].tick;
      }), function (d) { return d.tick; });
      da.hp_before_util = before.length ? Math.max(0, Math.min(100, before[before.length - 1].victim_hp_after)) : 100;
      var fire = util.filter(function (d) { return FIRE_WEAPONS.has(wNormalize(d.weapon || '')); });
      if (fire.length) {
        var start = fire[fire.length - 1].tick;
        for (var fi = fire.length - 2; fi >= 0; fi--) {
          if (start - fire[fi].tick <= tickrate * 1.0) start = fire[fi].tick;
          else break;
        }
        da.fire_seconds = pyRound((k.tick - start) / tickrate, 1);
      }
    }

    var myKills = ks.filter(function (kk) {
      return kk.attacker === sid && kk.round === k.round &&
        0 < k.tick - kk.tick && k.tick - kk.tick <= REPEEK_SECONDS * tickrate;
    });
    if (myKills.length && truthy(k.victim_pos) && truthy(myKills[myKills.length - 1].attacker_pos)) {
      var p = myKills[myKills.length - 1].attacker_pos;
      if (hypot(p.x - k.victim_pos.x, p.y - k.victim_pos.y) <= REPEEK_UNITS) da.repeek = true;
    }

    if (k.attacker && mySide !== null) {
      for (var ki = 0; ki < ks.length; ki++) {
        var kk = ks[ki];
        if (kk.round !== k.round || kk.victim === sid) continue;
        if (!(0 < k.tick - kk.tick && k.tick - kk.tick <= TRADE_ATTEMPT_SECONDS * tickrate)) continue;
        if (kk.attacker === k.attacker && m.team_of(kk.victim, k.round) === mySide) { da.trade_attempt = true; break; }
      }
    }

    var lastShot = null;
    m.shots.forEach(function (s) {
      if (s.shooter === sid && s.round === k.round && s.tick <= k.tick) lastShot = s;
    });
    if (lastShot !== null) da.victim_weapon = wNormalize(lastShot.weapon || '') || null;
    if (rnd !== null) {
      var ev = truthy(rnd.equip_value) ? rnd.equip_value : {};
      da.victim_equip = get(ev, sid);
      if (k.attacker) da.killer_equip = get(ev, k.attacker);
    }

    // _planter есть только в pickle-версии матча (как в roundMeta)
    var planter = rnd !== null ? get(rnd, '_planter') : null;
    if (mySide === TEAM_CT && rnd !== null && rnd.bomb_planted_tick &&
        rnd.bomb_planted_tick <= k.tick && planter && truthy(k.victim_pos)) {
      var bsnap = snapshotAt(m, rnd.bomb_planted_tick);
      var bp = bsnap !== null ? get(bsnap.players, planter) : null;
      if (bp !== null && hypot(bp[0] - k.victim_pos.x, bp[1] - k.victim_pos.y) <= DEFUSE_UNITS &&
          (da.speed_at_death === null || da.speed_at_death < 40)) {
        da.on_defuse = true;
      }
    }

    da.clutch = da.teammates_alive === 0 && (da.enemies_alive || 0) >= 1;
  }

  function plantTick(m, k) {
    var r = null;
    for (var i = 0; i < m.rounds.length; i++) if (m.rounds[i].number === k.round) { r = m.rounds[i]; break; }
    return (r !== null && r.bomb_planted_tick) ? r.bomb_planted_tick : k.tick;
  }

  function deriveCauses(m, sid, k, da, mySide) {
    var causes = [];
    var mech = da.mechanism;
    var cat = wCategory(k.weapon);
    var wname = wDisplay(k.weapon);
    var killer = da.killer_name;
    var add = function (c) { causes.push(c); };
    var tr = m.tickrate || 64.0;
    var facts, hpb;

    // ================= смерти не от пули ==================================
    if (mech === 'fire') {
      var secs = da.fire_seconds;
      hpb = da.hp_before_util;
      facts = ['урон от огня за последние секунды: ' + da.util_damage_taken,
        'молотов бросил: ' + killer];
      if (secs !== null) facts.push('непрерывно в огне: ' + pyFixed(secs, 1) + ' с');
      if (hpb !== null) facts.push('HP до огня: ' + hpb);
      if (hpb !== null && hpb <= 40) {
        add(cause('fire_low_hp', 'Сгорел, зайдя в огонь раненым',
          'Ты вошёл в зону огня, имея ' + hpb + ' HP. Молотов снимает ' +
          'около 40 HP в секунду вместе с тиками по броне, так ' +
          'что на таком здоровье огонь убивает почти мгновенно.',
          'С ' + hpb + ' HP через огонь не пройти. ' +
          'Обходи зону другим маршрутом, жди, пока догорит ' +
          '(около 7 секунд), или проси напарника потушить её ' +
          'смоком. Бежать через пламя можно только с полным HP.',
          3, facts));
      } else if (secs !== null && secs >= 1.5) {
        add(cause('fire_stayed', 'Задержался в огне',
          'Ты оставался в зоне огня ' + pyFixed(secs, 1) + ' с подряд. Уже ' +
          'через секунду горения теряется больше трети HP, а ' +
          'стоя в огне ты ещё и не можешь нормально стрелять.',
          'Как только под ногами пламя, первым действием ' +
          'выходишь из него в ближайшее укрытие, даже если ' +
          'придётся отдать позицию. Удерживать точку, стоя в ' +
          'молотове, не получается ни у кого: позицию сдают, ' +
          'а через 7 секунд возвращают.',
          3, facts));
      } else {
        add(cause('fire_zone', 'Погиб от молотова',
          'Тебя добил огонь от молотова ' + killer + '. Соперник ' +
          'заранее знал, где ты стоишь, и выжег именно эту ' +
          'точку.',
          'Если тебя выжигают молотовом, позиция раскрыта. ' +
          'Уходи из огня в сторону укрытия сразу, а в следующих ' +
          'раундах меняй точку: игрок, которого каждый раз ' +
          'находят в одном и том же углу, становится ' +
          'бесплатной целью для утилиты.',
          3, facts));
      }
    } else if (mech === 'he') {
      hpb = da.hp_before_util;
      facts = ['урон от HE: ' + da.util_damage_taken, 'гранату бросил: ' + killer];
      if (hpb !== null) facts.push('HP до взрыва: ' + hpb);
      var stacked = 0;
      if (truthy(da.victim_pos)) {
        m.damages.forEach(function (d) {
          if (d.round === k.round && nn(d.attacker) === nn(k.attacker) &&
              wNormalize(d.weapon || '') === 'hegrenade' &&
              d.victim !== sid && Math.abs(d.tick - k.tick) <= tr * 0.2 &&
              m.team_of(d.victim, k.round) === mySide) stacked += 1;
        });
      }
      if (stacked) {
        facts.push('задело той же гранатой союзников: ' + stacked);
        add(cause('he_stacked', 'Добит HE, стоя кучей',
          'Граната ' + killer + ' задела не только тебя, но и ещё ' +
          nPlural(stacked, ['союзника', 'союзников', 'союзников']) + ' рядом. Если стоять плотно, ' +
          'одна HE снимает здоровье всем сразу.',
          'Когда ждёте выхода или держите площадку вдвоём, ' +
          'стойте на разных линиях в 250-300 юнитах друг от ' +
          'друга. Одна граната тогда задевает только одного, а ' +
          'размен остаётся возможным.',
          3, facts));
      } else if (hpb !== null && hpb < 100) {
        add(cause('he_low_hp', 'Добит гранатой после ранения',
          'После прошлой перестрелки у тебя оставалось ' + hpb + ' HP, ' +
          'и соперник закончил дело гранатой: он знал, где ты ' +
          'лечишься, и не стал рисковать дуэлью.',
          'Раненым не стой там, где тебя только что видели. ' +
          'Сменив позицию хотя бы на 300-400 юнитов, ты ' +
          'превращаешь точную гранату в выброшенную.',
          3, facts));
      } else {
        add(cause('he_zone', 'Убит гранатой HE',
          'Тебя убила HE от ' + killer + '. Граната прилетела точно ' +
          'в твою точку, значит позиция была известна или ' +
          'стандартна.',
          'На стандартных позициях жди стандартную утилиту. ' +
          'Услышав звук броска, делай шаг из угла: взрыв HE ' +
          'бьёт по площади, и полметра решают, получишь ли ты ' +
          '90 урона или 20.',
          2, facts));
      }
    } else if (mech === 'impact') {
      add(cause('impact', 'Добит попаданием гранаты',
        'Последний урон нанесла граната, брошенная в тебя (' + wname + '). ' +
        'Это значит, что ты был почти без здоровья и соперник ' +
        'точно знал, где ты.',
        'На единицах HP сразу уходи с позиции, которую соперник ' +
        'видел: добить можно даже пустой гранатой.',
        2, ['оружие: ' + wname]));
    } else if (mech === 'knife') {
      var behind = da.angle_to_killer !== null && da.angle_to_killer >= BEHIND_ANGLE;
      add(cause('knifed', 'Зарезан ножом' + (behind ? ' со спины' : ''),
        killer + ' подошёл вплотную и убил тебя ножом. ' +
        (behind ? 'Он зашёл со спины: ты смотрел в другую сторону. ' : '') +
        'Звуки шагов с ножом тише, но они есть.',
        'Когда держишь угол долго, периодически проверяй тыл и ' +
        'слушай шаги. Если напарников рядом нет, держи позицию ' +
        'так, чтобы за спиной была стена, а не открытый проход.',
        3,
        ['убийца: ' + killer].concat(da.angle_to_killer !== null
          ? ['угол до убийцы от взгляда: ' + Math.trunc(da.angle_to_killer) + '°'] : [])));
    } else if (mech === 'taser') {
      add(cause('tased', 'Убит из Zeus',
        killer + ' подошёл на дистанцию шокера (около 180 ' +
        'юнитов) и убил тебя с одного выстрела. Значит тебя ' +
        'поймали вплотную, скорее всего за углом.',
        'Проверяй близкие углы перед тем, как смотреть на дальние. ' +
        'Zeus работает только вплотную: держа дистанцию до ' +
        'проходов, ты лишаешь его смысла.',
        2, ['убийца: ' + killer]));
    } else if (mech === 'bomb') {
      add(cause('bomb_blast', 'Погиб при взрыве бомбы',
        'Ты оставался в радиусе взрыва C4. Бомба убивает на ' +
        'расстоянии до 1000-1700 юнитов в зависимости от брони ' +
        'и здоровья.',
        'Если разминировать уже не успеваешь, уходи от бомбы ' +
        'заранее, не позднее чем за 5 секунд до взрыва. Так ' +
        'сохранишь оружие на следующий раунд.',
        2, ['смерть от взрыва бомбы']));
      return causes;
    } else if (mech === 'world') {
      add(cause('fall', 'Разбился или погиб от мира',
        'Смерть без убийцы: падение с высоты или урон от ' +
        'карты.',
        'Проверь маршрут: прыжки с высоты больше 200 юнитов ' +
        'снимают здоровье, а с низким HP убивают. Спускайся ' +
        'по лестницам и ступеням, когда ранен.',
        1, ['атакующий не указан в событии смерти']));
      return causes;
    } else if (mech === 'self') {
      add(cause('self_kill', 'Погиб от собственной гранаты или урона',
        'Последний урон ты нанёс себе сам.',
        'Свой молотов и HE наносят урон тебе же. Бросай их ' +
        'подальше от себя и не заходи в собственный огонь.',
        1, ['оружие: ' + wname]));
      return causes;
    } else if (mech === 'team') {
      add(cause('team_kill', 'Убит своим',
        'Тебя убил союзник ' + killer + ' из ' + wname + '.',
        'Предупреждай команду, когда выходишь на линию огня ' +
        'напарника, и не пересекай его прицел во время ' +
        'перестрелки.',
        1, ['убил союзник: ' + killer]));
      return causes;
    }

    // ================= перестрелка ========================================
    var gun = mech === 'gun';
    var ang = da.angle_to_killer;
    var noAnswer = da.shots_in_duel === 0;
    var melee3 = mech === 'gun' || mech === 'knife' || mech === 'taser';

    if (gun && ang !== null && ang >= BEHIND_ANGLE) {
      var flank = da.nearest_teammate !== null && da.nearest_teammate > ISOLATED_UNITS;
      add(cause('from_behind', 'Убит со спины',
        'Убийца был за твоей спиной: в момент его первого ' +
        'выстрела ты смотрел в сторону, отличающуюся на ' +
        Math.trunc(ang) + '°. ' +
        (noAnswer ? 'Ответить ты уже не успел. ' : '') +
        (flank ? 'Рядом не было напарника, который прикрыл бы тыл.'
          : 'Соперник обошёл позицию или пришёл с ротации.'),
        'Держа угол, прикидывай, откуда может прийти обход, и ' +
        'выбирай позицию, где спина закрыта стеной или ' +
        'напарником. Каждые несколько секунд слушай шаги с тыла ' +
        'и бери инфу от команды о том, куда пропал соперник.',
        3,
        ['угол до убийцы от взгляда: ' + Math.trunc(ang) + '°',
          'выстрелов в ответ: ' + da.shots_in_duel].concat(da.nearest_teammate !== null
          ? ['ближайший союзник: ' + Math.trunc(da.nearest_teammate) + ' юнитов'] : [])));
    } else if (gun && ang !== null && ang >= SIDE_ANGLE && noAnswer) {
      add(cause('from_side', 'Не видел, откуда стреляют',
        'Убийца открыл огонь сбоку, вне центра твоего экрана ' +
        '(отклонение ' + Math.trunc(ang) + '°). Ты смотрел на другую линию и ' +
        'не успел ответить ни одним выстрелом.',
        'Выходя на открытое место, проверяй углы по очереди, ' +
        'а не держи прицел на одной линии. Если углов больше, ' +
        'чем ты успеваешь проверить, закрой лишние смоком или ' +
        'попроси напарника взять один из них.',
        3,
        ['угол до убийцы от взгляда: ' + Math.trunc(ang) + '°',
          'выстрелов в ответ: 0']));
    }

    if (gun && k.penetrated) {
      add(cause('wallbang', 'Прострелен через стену',
        'Смертельная пуля прошла через ' +
        k.penetrated + ' ' + (k.penetrated === 1 ? 'препятствие' : 'препятствия') + '. ' +
        'Соперник знал или угадал, где ты стоишь, и ' +
        'стрелял по стандартной точке.',
        'Стандартные позиции за тонкими стенами и ящиками ' +
        'простреливаются. Если тебя уже заметили или услышали, ' +
        'сместись на пару шагов, а не оставайся за тонким укрытием.',
        2, ['пробитий: ' + k.penetrated, 'оружие: ' + wname]));
    }

    if (gun && da.on_defuse) {
      var plantT = plantTick(m, k);
      add(cause('on_defuse', 'Убит на разминировании',
        'Ты сел разминировать бомбу, и тебя убили во время ' +
        'дефьюза. Соперник ждал именно этого звука.',
        'Прежде чем садиться на бомбу, убедись, что вокруг ' +
        'никого нет, или поставь смок между бомбой и ' +
        'позицией соперника. Если время позволяет, начни ' +
        'разминирование, отпусти и слушай: соперник часто ' +
        'выдаёт себя, выходя на звук.',
        3, ['стоял у бомбы после закладки',
          'смерть через ' + pyFloatStr(pyRound((k.tick - plantT) / tr, 1)) + ' с после закладки']));
    }

    if (gun && da.repeek) {
      add(cause('repeek', 'Повторный выход после убийства',
        'Ты только что взял фраг и вышел в тот же угол ещё ' +
        'раз. Остальные соперники уже знали, где ты, и ждали ' +
        'именно этот выход.',
        'После фрага смени позицию или угол выхода. Повторный ' +
        'пик в ту же точку работает только с флешкой или когда ' +
        'точно знаешь, что соперник остался один и ранен.',
        3, ['твоё убийство за ' + Math.trunc(REPEEK_SECONDS) + ' с до смерти ' +
          'с того же места']));
    }

    if (gun && da.trade_attempt) {
      add(cause('failed_trade', 'Погиб, пытаясь разменять',
        'Перед этим ' + killer + ' убил твоего напарника, и ты ' +
        'пошёл его разменивать. Соперник ждал размена и был ' +
        'готов к нему.',
        'Размен работает, когда ты выходишь сразу, пока ' +
        'соперник перезаряжается или доводит прицел после ' +
        'первого фрага. Если опоздал на пару секунд, не выходи ' +
        'в тот же угол: либо флешка перед выходом, либо другая ' +
        'линия.',
        2, [killer + ' убил союзника за ' +
          Math.trunc(TRADE_ATTEMPT_SECONDS) + ' с до этого']));
    }

    if (gun && da.nearest_teammate !== null && da.nearest_teammate > ISOLATED_UNITS &&
        (da.teammates_alive || 0) > 0 && !da.clutch) {
      var retake = da.bomb_planted && mySide === TEAM_CT;
      var tradedTxt = da.traded === false ? ', и разменять тебя было некому' : '';
      var nt = Math.trunc(da.nearest_teammate);
      add(cause('isolated',
        retake ? 'Пошёл на ретейк в одиночку' : 'Вышел без поддержки',
        'Ближайший союзник был в ' + nt + ' ' +
        'юнитах, это дальше, чем нужно для размена' + tradedTxt + '. ' +
        (retake
          ? 'На ретейке соперники уже сидят на позициях после ' +
            'закладки, и заходить по одному значит отдавать их ' +
            'по очереди.'
          : 'Соперник получил чистую дуэль один на один.'),
        retake
          ? 'На ретейк заходите вместе, с одной стороны и с ' +
            'утилитой, а не по мере подхода.'
          : 'Держись в 400-700 юнитах от напарника, когда открываешь ' +
            'новую зону. На таком расстоянии он видит твою дуэль и ' +
            'успевает добить соперника.',
        3,
        ['расстояние до ближайшего союзника: ' + nt + ' юнитов',
          'союзников живо: ' + da.teammates_alive,
          'смерть разменяна: ' + (da.traded ? 'да' : 'нет')]));
    }

    if (gun && (da.enemies_within || 0) >= 2) {
      add(cause('crossfire', 'Зашёл под несколько стволов',
        'В радиусе ' + Math.trunc(CROSSFIRE_UNITS) + ' юнитов от тебя было ' +
        nPlural(da.enemies_within, ALIVE_ENEMY) + '. Пока ты ' +
        'доводишь прицел до первого, второй уже стреляет.',
        'Перед выходом считай, сколько соперников может видеть ' +
        'тебя одновременно. Если больше одного, нужен смок или ' +
        'флешка, чтобы разорвать кроссфайр, либо заход с другой ' +
        'стороны.',
        3,
        ['соперников в радиусе ' + Math.trunc(CROSSFIRE_UNITS) + ' юнитов: ' + da.enemies_within,
          'всего соперников живо: ' + da.enemies_alive]));
    }

    if (melee3 && da.was_flashed && da.flash_seconds > 0.6) {
      add(cause('flashed', 'Умер ослеплённым',
        'В момент смерти ты был ослеплён ещё ' + pyFixed(da.flash_seconds, 1) + ' с. ' +
        'Соперник зашёл под флешку, и ты не мог его увидеть.',
        'Услышав разрыв флешки, отворачивайся и уходи с открытой ' +
        'точки в укрытие. Если стоишь на важной точке, сразу ' +
        'скажи команде, что ослеплён.',
        2,
        ['оставалось ослепления: ' + pyFixed(da.flash_seconds, 1) + ' с']));
    }

    if (gun && k.attacker_blind && da.shots_in_duel > 0) {
      add(cause('lost_to_blind', 'Проиграл ослеплённому сопернику',
        'Соперник был ослеплён флешкой, но всё равно выиграл ' +
        'дуэль. Ты вышел на него слишком поздно или стрелял ' +
        'неточно, пока он ничего не видел.',
        'Ослепление длится 1-3 секунды. Выходи на ослеплённого ' +
        'сразу после разрыва флешки и стреляй в голову с ' +
        'первого выстрела, не давая ему восстановиться.',
        2, ['флаг события: убийца был ослеплён']));
    }

    if (gun && da.hp_before !== null && da.hp_before <= LOW_HP) {
      add(cause('low_hp', 'Вошёл в дуэль на низком HP',
        'К моменту решающей перестрелки у тебя оставалось ' +
        da.hp_before + ' HP. Любая задетая пуля заканчивала ' +
        'дуэль.',
        'Раненым отдавай первый контакт здоровому напарнику, ' +
        'а сам вставай на размен или бери информацию.',
        2, ['HP перед дуэлью: ' + da.hp_before]));
    }

    if (gun && cat === 'sniper' && !k.noscope && da.distance != null && da.distance > LONG_RANGE) {
      add(cause('awp_range', 'Открылся на дистанции снайпера',
        'Тебя сняли из ' + wname + ' с ' + Math.trunc(da.distance) + ' юнитов. ' +
        'На такой дистанции снайперская винтовка убивает с ' +
        'одного попадания, а твой ответный урон не успевает.',
        'Длинные линии под снайпером проходят под смоком или не ' +
        'проходят вовсе. Если снайпер уже показал, где стоит, ' +
        'ищи обход или выманивай его выстрел обманкой.',
        2,
        ['дистанция: ' + Math.trunc(da.distance) + ' юнитов', 'оружие соперника: ' + wname]));
    }

    if (gun && k.noscope) {
      add(cause('noscope', 'Убит ноускопом вплотную',
        killer + ' убил тебя из снайперской винтовки без ' +
        'прицела' + (truthy(da.distance) ? ' с ' + Math.trunc(da.distance) + ' юнитов' : '') +
        '. Ты сократил дистанцию, но не успел выстрелить первым.',
        'Против снайпера на близкой дистанции выходи с ' +
        'движением поперёк его прицела и стреляй сразу: ' +
        'ноускоп попадает только по стоящей цели.',
        2, ['флаг события: выстрел без прицела']));
    }

    if (gun && da.thru_smoke) {
      add(cause('thru_smoke', 'Убит выстрелом через дым',
        'Соперник стрелял через дымовую завесу и попал: ты ' +
        'стоял в предсказуемом месте или шёл сквозь дым по ' +
        'прямой.',
        'Пересекая дым, меняй скорость и линию движения. ' +
        'Не останавливайся сразу за краем дыма: туда и ' +
        'стреляют вслепую.',
        2, ['флаг события: выстрел прошёл через дым']));
    }

    if (gun && da.in_smoke) {
      add(cause('in_smoke', 'Стоял в дыму',
        'Ты погиб внутри дымового облака. Из дыма ты видишь ' +
        'не больше соперника, а по звуку тебя находят ' +
        'быстрее.',
        'Дым проходят насквозь, а не стоят в нём. Если нужно ' +
        'ждать, жди за дымом, у его края со стороны своей ' +
        'команды.',
        1, ['позиция смерти внутри радиуса дыма']));
    }

    if (gun && da.in_molotov) {
      add(cause('in_fire', 'Дрался, стоя в огне',
        'В момент смерти ты стоял в зоне горения: огонь ' +
        'снимал здоровье и мешал стрелять, пока шла дуэль.',
        'Сначала выйди из огня, потом стреляй. Дуэль в ' +
        'молотове почти всегда проиграна заранее.',
        2, ['урон от огня перед смертью: ' + da.util_damage_taken]));
    }

    if (gun && da.speed_at_death !== null && da.speed_at_death > MOVING_SPEED && da.shots_in_duel > 0) {
      add(cause('moving', 'Перестрелка на бегу',
        'Перед смертью ты двигался со скоростью около ' +
        Math.trunc(da.speed_at_death) + ' юнитов в секунду. На такой ' +
        'скорости разброс максимальный, и первые пули уходят ' +
        'мимо.',
        'Перед выстрелом гаси скорость контр-стрейфом: на ' +
        'мгновение нажми противоположную клавишу движения, ' +
        'и только потом стреляй.',
        2,
        ['скорость перед смертью: ' + Math.trunc(da.speed_at_death) + ' юнитов/с',
          'порог: ' + Math.trunc(MOVING_SPEED) + ' юнитов/с']));
    }

    if (gun && noAnswer && !da.was_flashed && (ang === null || ang < SIDE_ANGLE) &&
        truthy(da.hp_before) && da.hp_before > LOW_HP) {
      add(cause('no_return_fire', 'Не успел выстрелить в ответ',
        'Соперник был перед тобой, но за последние секунды ты ' +
        'не сделал ни одного выстрела: он заранее смотрел в ' +
        'твою точку, а ты доводил прицел уже под уроном.',
        'Выходи из-за угла с прицелом, уже наведённым на ' +
        'уровень головы в ту точку, где ждёшь соперника. ' +
        'Тогда дуэль начинается с доводки на пару градусов.',
        2,
        ['выстрелов за ' + pyFloatStr(DUEL_WINDOW_SECONDS) + ' с до смерти: 0'].concat(
          ang !== null ? ['угол до убийцы: ' + Math.trunc(ang) + '°'] : [])));
    }

    if (gun && !noAnswer && (
        (da.killer_hp_left !== null && da.killer_hp_left <= 25) || da.damage_to_killer >= 70)) {
      var left = da.killer_hp_left;
      add(cause('close_duel', 'Почти выиграл дуэль',
        'Ты нанёс убийце ' + da.damage_to_killer + ' урона' +
        (left !== null ? ', и у него осталось ' + left + ' HP' : '') +
        '. Не хватило одной пули: дуэль решили точность ' +
        'первых выстрелов или лишнее движение.',
        'Такие дуэли выигрываются первым попаданием в голову. ' +
        'Держи прицел на уровне головы и не начинай стрелять ' +
        'в движении: одна точная пуля ценнее трёх быстрых.',
        1,
        ['урон по убийце: ' + da.damage_to_killer].concat(
          left !== null ? ['HP убийцы после дуэли: ' + left] : [])));
    }

    if (gun && da.victim_equip !== null && da.killer_equip !== null &&
        da.victim_equip <= ECO_EQUIP && da.killer_equip >= 3500 &&
        da.distance != null && da.distance > CLOSE_RANGE) {
      add(cause('eco_range', 'Эко против винтовки на дистанции',
        'У тебя было снаряжения на ' + da.victim_equip + '$, у ' +
        'соперника на ' + da.killer_equip + '$, а дуэль шла на ' +
        Math.trunc(da.distance) + ' юнитах. На дистанции пистолет ' +
        'против винтовки с бронёй почти не выигрывает.',
        'В эко-раунде сокращай дистанцию: близкие углы, ' +
        'стак всей командой на одну точку, выход сразу ' +
        'несколькими, чтобы забрать хотя бы одну винтовку.',
        2,
        ['твоё снаряжение: ' + da.victim_equip + '$',
          'снаряжение убийцы: ' + da.killer_equip + '$',
          'дистанция: ' + Math.trunc(da.distance) + ' юнитов']));
    }

    if (da.victim_equip !== null && da.victim_equip >= SAVE_EQUIP &&
        da.man_advantage !== null && da.man_advantage <= -3 && !da.bomb_planted) {
      add(cause('should_save', 'Стоило сохранить оружие',
        'Соперников было на ' + Math.abs(da.man_advantage) + ' больше, ' +
        'а на тебе было снаряжения на ' + da.victim_equip + '$. ' +
        'Раунд был проигран по числу, и смерть отдала ' +
        'сопернику ещё и твоё оружие.',
        'Когда раунд уже потерян, спрячься и сохрани винтовку ' +
        'для следующего раунда: так у команды через раунд ' +
        'будет полная закупка.',
        2,
        ['перевес соперника: ' + Math.abs(da.man_advantage),
          'твоё снаряжение: ' + da.victim_equip + '$']));
    }

    if (da.clutch && melee3) {
      add(cause('clutch_lost', 'Проиграл клатч 1 на ' + da.enemies_alive,
        'Ты остался последним против ' + da.enemies_alive + '. ' +
        'В клатче проигрывает тот, кто идёт на двоих сразу.',
        'В клатче разбивай соперников по одному: слушай звуки, ' +
        'используй время и бомбу, чтобы они сами выходили к ' +
        'тебе через узкие места.',
        1, ['соперников живо: ' + da.enemies_alive]));
    }

    if (da.opening_death && melee3) {
      var sev = da.traded === false ? 3 : 2;
      add(cause('opening', 'Открывающая смерть раунда',
        (truthy(da.time_in_round)
          ? 'Ты погиб первым в раунде на ' + pyFixed(da.time_in_round, 0) + '-й секунде'
          : 'Ты погиб первым в раунде') +
        (da.traded === false
          ? ', и размена не последовало. Команда осталась в ' +
            'меньшинстве с самого начала.'
          : '. Размен состоялся, так что цена ошибки невысокая.'),
        'Проигранная первая дуэль обходится дороже всего. Бери ' +
        'его, когда за тобой напарник и заряжена утилита.',
        sev,
        [truthy(da.time_in_round) ? 'время в раунде: ' + pyFloatStr(da.time_in_round) + ' с'
          : 'первая смерть раунда',
          'смерть разменяна: ' + (da.traded ? 'да' : 'нет')]));
    }

    if (gun && da.util_thrown_this_round === 0) {
      add(cause('no_utility', 'Раунд без единой гранаты',
        'За весь раунд ты не бросил ни одной гранаты и пошёл ' +
        'в дуэль на чистом аиме.',
        'Бросай флешку перед выходом: ослеплённый соперник ' +
        'не стреляет в ответ.',
        1, ['брошено гранат в этом раунде: 0']));
    }

    if (da.man_advantage !== null && da.man_advantage <= -2 && !da.clutch &&
        !causes.some(function (c) { return c.id === 'should_save'; })) {
      add(cause('outnumbered', 'Остался в меньшинстве',
        'На момент смерти соперников было на ' +
        Math.abs(da.man_advantage) + ' больше.',
        'В меньшинстве играй на время и на размен: разбивай ' +
        'соперников по одному через узкие проходы.',
        1,
        ['перевес соперника: ' + Math.abs(da.man_advantage),
          'союзников живо: ' + da.teammates_alive,
          'соперников живо: ' + da.enemies_alive]));
    }

    return causes;
  }

  function deathRadar(m, sid, k, snap, grens, mySide) {
    var tickrate = m.tickrate || 64.0;
    var players = [];
    if (snap !== null) {
      Object.keys(snap.players).forEach(function (other) {
        var rec = snap.players[other];
        var side = m.team_of(other, k.round);
        players.push({
          steamid: other,
          name: has(m.players, other) ? m.players[other].name : other,
          x: rec[0], y: rec[1], z: rec[2], yaw: rec[3],
          hp: rec[4], alive: rec[5],
          side: side,
          place: get(snap.places, other, ''),
          is_target: other === sid,
          is_killer: other === k.attacker
        });
      });
    }

    var shots = [];
    var window = tickrate * 3;
    m.shots.forEach(function (s) {
      if (s.round !== k.round || s.pos == null || !(s.shooter === sid || s.shooter === k.attacker)) return;
      if (!(k.tick - window <= s.tick && s.tick <= k.tick)) return;
      shots.push({
        x: s.pos.x, y: s.pos.y, yaw: s.yaw === undefined ? null : s.yaw,
        tick: s.tick, shooter: s.shooter,
        side: m.team_of(s.shooter, k.round),
        weapon: s.weapon,
        by_target: s.shooter === sid
      });
    });

    var damages = [];
    m.damages.forEach(function (d) {
      if (d.round !== k.round) return;
      if (!(k.tick - tickrate * 6 <= d.tick && d.tick <= k.tick)) return;
      if (d.attacker_pos == null || d.victim_pos == null) return;
      if (d.attacker !== sid && d.victim !== sid) return;
      damages.push({
        from: { x: d.attacker_pos.x, y: d.attacker_pos.y },
        to: { x: d.victim_pos.x, y: d.victim_pos.y },
        hp: d.hp_damage, hitgroup: d.hitgroup,
        weapon: d.weapon, tick: d.tick,
        attacker: d.attacker, victim: d.victim,
        side: d.attacker ? m.team_of(d.attacker, d.round) : null,
        involves_target: d.attacker === sid || d.victim === sid
      });
    });

    var nades = [];
    grens.forEach(function (g) {
      if (g.pos == null) return;
      nades.push({
        kind: g.kind, x: g.pos.x, y: g.pos.y, z: g.pos.z,
        thrower: g.thrower,
        thrower_name: has(m.players, g.thrower) ? m.players[g.thrower].name : '',
        side: g.thrower ? m.team_of(g.thrower, g.round) : null,
        tick: g.tick, expire: g.expire_tick === undefined ? null : g.expire_tick,
        by_target: g.thrower === sid
      });
    });

    var focus = [];
    if (k.victim_pos) focus.push([k.victim_pos.x, k.victim_pos.y]);
    if (k.attacker_pos) focus.push([k.attacker_pos.x, k.attacker_pos.y]);
    if (k.victim_pos) {
      players.forEach(function (p) {
        if (p.alive && hypot(p.x - k.victim_pos.x, p.y - k.victim_pos.y) < 1400) focus.push([p.x, p.y]);
      });
    }

    return {
      tick: k.tick,
      round: k.round,
      target_side: mySide,
      target_z: k.victim_pos ? k.victim_pos.z : null,
      players: players,
      shots: shots,
      damages: damages,
      grenades: nades,
      focus: focus,
      kill_line: (k.attacker_pos && k.victim_pos)
        ? { from: { x: k.attacker_pos.x, y: k.attacker_pos.y }, to: { x: k.victim_pos.x, y: k.victim_pos.y } }
        : null
    };
  }

  // ---------------------------------------------------------------------------
  // analysis.ratings
  // ---------------------------------------------------------------------------
  var DUEL_WINDOW = 3.0, MIN_PLAUSIBLE_DUEL = 0.03, MIN_TIMING_SAMPLES = 3;

  function rating(key, label, value, available, reason, components, comment) {
    return {
      key: key, label: label, value: value, available: available,
      reason: reason || '', components: components || [], comment: comment || ''
    };
  }
  function scale(value, low, high) {
    if (high === low) return 50.0;
    var t = (value - low) / (high - low);
    return Math.max(0.0, Math.min(1.0, t)) * 100.0;
  }
  function mix(parts) {
    var totalW = 0;
    parts.forEach(function (p) { totalW += p[1]; });
    totalW = totalW || 1.0;
    var s = 0;
    parts.forEach(function (p) { s += p[0] * p[1]; });
    var val = s / totalW;
    return Math.trunc(pyRound(Math.max(1, Math.min(100, val))));
  }

  function rateAim(m, sid, st) {
    if (!m.has(CAP_SHOTS) || !st.shots) {
      return rating('aim', 'Аим', null, false, 'в демке нет событий выстрелов, точность измерить нечем');
    }
    var comps = [], parts = [];
    var acc = st.accuracy || 0.0;
    comps.push(['Точность', pyFixed(acc, 1) + '% (' + st.hits + ' попаданий из ' + st.shots + ')']);
    parts.push([scale(acc, 12.0, 34.0), 0.34]);
    if (st.hs_percent !== null) {
      comps.push(['В голову', pyFixed(st.hs_percent, 1) + '% убийств']);
      parts.push([scale(st.hs_percent, 25.0, 62.0), 0.30]);
    }
    if (st.damage_per_shot !== null) {
      comps.push(['Урон за выстрел', pyFixed(st.damage_per_shot, 1) + ' HP']);
      parts.push([scale(st.damage_per_shot, 8.0, 26.0), 0.22]);
    }
    var finish = st.hits ? st.kills / st.hits : 0.0;
    comps.push(['Убийств на попадание', pyFixed(finish, 2)]);
    parts.push([scale(finish, 0.10, 0.34), 0.14]);
    var val = mix(parts);
    var comment = val >= 75
      ? 'Стреляешь стабильно и выигрываешь дуэли механикой.'
      : val >= 50
        ? 'Аим средний. Чаще всего мимо уходят первые пули очереди.'
        : 'Стрельба сейчас слабее остального. Начни с тренировки аима.';
    return rating('aim', 'Аим', val, true, '', comps, comment);
  }

  function rateReaction(m, sid, st) {
    if (!m.has(CAP_SHOTS)) {
      return rating('reaction', 'Реакция', null, false, 'нет событий выстрелов: время реакции измерить нечем');
    }
    var tickrate = m.tickrate || 64.0;
    var window = DUEL_WINDOW * tickrate;
    var myShots = sortedBy(m.shots.filter(function (s) { return s.shooter === sid && wIsFirearm(s.weapon); }),
      function (s) { return s.tick; });
    var shotTicks = myShots.map(function (s) { return s.tick; });

    var ttks = [];
    m.kills.forEach(function (k) {
      if (k.attacker !== sid) return;
      var first = null;
      for (var i = 0; i < shotTicks.length; i++) {
        var t = shotTicks[i];
        if (k.tick - window <= t && t <= k.tick) { first = t; break; }
      }
      if (first !== null) {
        var dt = (k.tick - first) / tickrate;
        if (dt >= MIN_PLAUSIBLE_DUEL) ttks.push(dt);
      }
    });

    var responses = [];
    var dmgIn = m.damages.filter(function (d) { return d.victim === sid && d.attacker; });
    var dmgOut = sortedBy(m.damages.filter(function (d) { return d.attacker === sid; }), function (d) { return d.tick; });
    dmgIn.forEach(function (d) {
      for (var i = 0; i < dmgOut.length; i++) {
        var o = dmgOut[i];
        if (o.victim === d.attacker && 0 < o.tick - d.tick && o.tick - d.tick <= window) {
          var dt = (o.tick - d.tick) / tickrate;
          if (dt >= MIN_PLAUSIBLE_DUEL) responses.push(dt);
          break;
        }
      }
    });

    if (ttks.length + responses.length < MIN_TIMING_SAMPLES) {
      return rating('reaction', 'Реакция', null, false,
        'не набралось перестрелок с измеримым таймингом: выстрелы и ' +
        'попадания в этой демке приходятся на один и тот же тик, ' +
        'и разницу во времени измерить нечем');
    }
    var comps = [], parts = [];
    var numCmp = function (a, b) { return a - b; };
    if (ttks.length >= MIN_TIMING_SAMPLES) {
      ttks.sort(numCmp);
      var med = ttks[pyFloorDiv(ttks.length, 2)];
      comps.push(['Время до убийства', pyFixed(med, 2) + ' с (медиана по ' + ttks.length + ' дуэлям)']);
      parts.push([100 - scale(med, 0.30, 1.30), 0.6]);
    }
    if (responses.length >= MIN_TIMING_SAMPLES) {
      responses.sort(numCmp);
      var medR = responses[pyFloorDiv(responses.length, 2)];
      comps.push(['Ответ на урон', pyFixed(medR, 2) + ' с (медиана по ' + responses.length + ' случаям)']);
      parts.push([100 - scale(medR, 0.25, 1.50), 0.4]);
    }
    if (!parts.length) {
      return rating('reaction', 'Реакция', null, false, 'измеримых таймингов дуэлей не нашлось');
    }
    var val = mix(parts);
    var comment = val >= 70 ? 'Ты стреляешь первым и добиваешь быстро.'
      : val >= 45 ? 'Реакция средняя: соперник часто успевает начать дуэль первым.'
        : 'Обычно ты отвечаешь, когда уже получил первые пули.';
    return rating('reaction', 'Реакция', val, true, '', comps, comment);
  }

  function rateMovement(m, sid, st) {
    if (!m.has(CAP_VELOCITY)) {
      return rating('movement', 'Мувмент', null, false,
        'в демке не передавалась скорость игроков: оценить ' +
        'дисциплину стрельбы в движении нечем');
    }
    var shots = m.shots.filter(function (s) {
      return s.shooter === sid && wIsFirearm(s.weapon) && s.speed !== null && s.speed !== undefined;
    });
    if (shots.length < 15) {
      return rating('movement', 'Мувмент', null, false,
        'слишком мало выстрелов с известной скоростью ' +
        '(' + shots.length + '), выборка ненадёжна');
    }
    var still = shots.filter(function (s) { return s.speed <= wAccurateSpeed(s.weapon); }).length;
    var ratio = 100.0 * still / shots.length;
    var comps = [['Точных выстрелов по скорости', pyFixed(ratio, 1) + '% (' + still + ' из ' + shots.length + ')'],
      ['Порог', '34% от максимальной скорости оружия']];
    var parts = [[scale(ratio, 55.0, 92.0), 1.0]];

    var speedsAtDeath = [];
    m.kills.forEach(function (k) {
      if (k.victim !== sid) return;
      for (var i = 0; i < m.ticks.length; i++) {
        var t = m.ticks[i];
        if (Math.abs(t.tick - k.tick) <= m.tickrate) {
          var v = get(t.speeds, sid);
          if (v !== null) speedsAtDeath.push(v);
          break;
        }
      }
    });
    if (speedsAtDeath.length) {
      var running = speedsAtDeath.filter(function (v) { return v > 140; }).length;
      var pct = 100.0 * running / speedsAtDeath.length;
      comps.push(['Смертей на бегу', pyFixed(pct, 0) + '% (' + running + ' из ' + speedsAtDeath.length + ')']);
      parts.push([100 - scale(pct, 10.0, 60.0), 0.5]);
    }
    var val = mix(parts);
    var comment = val >= 72 ? 'Контр-стрейф отработан: ты стреляешь стоя.'
      : val >= 48 ? 'Мувмент рабочий, но часть первых пуль уходит в движении.'
        : 'Много выстрелов уходит в движении. Отработай контр-стрейф.';
    return rating('movement', 'Мувмент', val, true, '', comps, comment);
  }

  function rateEconomy(m, sid, st) {
    if (!m.has(CAP_ECONOMY)) {
      return rating('economy', 'Экономика', null, false,
        'в демке нет данных о деньгах и стоимости закупки: ' +
        'оценивать управление экономикой не на чем');
    }
    var rounds = m.rounds.filter(function (r) { return has(r.equip_value, sid) || has(r.money_start, sid); });
    if (rounds.length < 4) {
      return rating('economy', 'Экономика', null, false, 'слишком мало раундов с данными о закупке');
    }
    var full = 0, eco = 0, force = 0, wasted = 0;
    rounds.forEach(function (r) {
      var eq = get(r.equip_value, sid, 0);
      var mn = get(r.money_start, sid, 0);
      if (eq >= 4000) full += 1;
      else if (eq <= 1000) { eco += 1; if (mn > 4500) wasted += 1; }
      else if (1000 < eq && eq < 4000 && mn < 3500) force += 1;
    });
    var n = rounds.length;
    var comps = [['Полных закупок', full + ' из ' + n],
      ['Эко-раундов', '' + eco],
      ['Форс-баев', '' + force],
      ['Раундов с деньгами без закупки', '' + wasted]];
    var parts = [
      [scale(100.0 * full / n, 35.0, 70.0), 0.5],
      [100 - scale(100.0 * wasted / n, 0.0, 25.0), 0.3],
      [100 - scale(100.0 * force / n, 5.0, 40.0), 0.2]
    ];
    var val = mix(parts);
    var comment = val >= 70 ? 'Деньгами ты распоряжаешься аккуратно.'
      : val >= 45 ? 'Экономика в целом нормальная, но есть раунды, где закупка не ' +
        'совпала с решением команды.'
        : 'Экономика проседает: слишком часто ты выходишь недокупленным ' +
          'или сидишь с деньгами в эко-раунде.';
    return rating('economy', 'Экономика', val, true, '', comps, comment);
  }

  function rateGamesense(m, sid, st, deathsAnalysis) {
    var comps = [], parts = [];
    if (st.kast !== null) {
      comps.push(['KAST', pyFixed(st.kast, 1) + '% раундов с пользой']);
      parts.push([scale(st.kast, 52.0, 80.0), 0.30]);
    }
    var totalDeaths = st.traded_deaths + st.untraded_deaths;
    if (totalDeaths) {
      var tradedPct = 100.0 * st.traded_deaths / totalDeaths;
      comps.push(['Смертей разменяно', pyFixed(tradedPct, 0) + '% (' + st.traded_deaths + ' из ' + totalDeaths + ')']);
      parts.push([scale(tradedPct, 20.0, 65.0), 0.22]);
    }
    if (deathsAnalysis.length) {
      var hasCause = function (d, id) { return d.causes.some(function (c) { return c.id === id; }); };
      var isolated = deathsAnalysis.filter(function (d) { return hasCause(d, 'isolated'); }).length;
      var pct = 100.0 * isolated / deathsAnalysis.length;
      comps.push(['Смертей в одиночку', pyFixed(pct, 0) + '% (' + isolated + ' из ' + deathsAnalysis.length + ')']);
      parts.push([100 - scale(pct, 15.0, 70.0), 0.24]);
      var crossfire = deathsAnalysis.filter(function (d) { return hasCause(d, 'crossfire'); }).length;
      var pctC = 100.0 * crossfire / deathsAnalysis.length;
      comps.push(['Заходов под несколько стволов', pyFixed(pctC, 0) + '%']);
      parts.push([100 - scale(pctC, 5.0, 45.0), 0.12]);
    }
    if (m.has(CAP_GRENADES)) {
      comps.push(['Гранат за раунд', pyFixed(st.utility.per_round, 2)]);
      parts.push([scale(st.utility.per_round, 0.6, 2.6), 0.12]);
    }
    if (!parts.length) {
      return rating('gamesense', 'Чтение игры', null, false, 'не набралось измеримых показателей');
    }
    var val = mix(parts);
    var comment = val >= 70 ? 'Ты почти в каждом раунде полезен команде, даже без фрагов.'
      : val >= 45 ? 'Чтение игры среднее: часть раундов проходит впустую.'
        : 'Ты часто оказываешься там, где дуэль заранее невыгодна.';
    return rating('gamesense', 'Чтение игры', val, true, '', comps, comment);
  }

  // Позиционирование: где игрок оказывается в момент дуэли
  function ratePositioning(m, sid, st, deathsAnalysis) {
    if (!deathsAnalysis.length) {
      return rating('positioning', 'Позиционирование', null, false,
        'в матче нет смертей, проверить позицию не на чем');
    }
    if (!m.has(CAP_POSITIONS)) {
      return rating('positioning', 'Позиционирование', null, false,
        'в демке нет позиций игроков');
    }
    var n = deathsAnalysis.length;
    var comps = [], parts = [];
    var share = function (ids) {
      var k = deathsAnalysis.filter(function (d) {
        return d.causes.some(function (c) { return ids.indexOf(c.id) >= 0; });
      }).length;
      return [100.0 * k / n, k];
    };
    var b1 = share(['from_behind', 'from_side']);
    comps.push(['Смертей от невидимого соперника', pyFixed(b1[0], 0) + '% (' + b1[1] + ' из ' + n + ')']);
    parts.push([100 - scale(b1[0], 5.0, 55.0), 0.30]);

    var b2 = share(['isolated']);
    comps.push(['Смертей без поддержки', pyFixed(b2[0], 0) + '% (' + b2[1] + ' из ' + n + ')']);
    parts.push([100 - scale(b2[0], 15.0, 70.0), 0.22]);

    var b3 = share(['crossfire']);
    comps.push(['Под несколькими стволами', pyFixed(b3[0], 0) + '% (' + b3[1] + ' из ' + n + ')']);
    parts.push([100 - scale(b3[0], 5.0, 45.0), 0.18]);

    var b4 = share(['fire_low_hp', 'fire_stayed', 'fire_zone', 'he_stacked',
                    'he_low_hp', 'he_zone', 'in_fire', 'in_smoke', 'thru_smoke']);
    comps.push(['Смертей от утилиты и в дыму', pyFixed(b4[0], 0) + '% (' + b4[1] + ' из ' + n + ')']);
    parts.push([100 - scale(b4[0], 5.0, 45.0), 0.12]);

    var dists = [];
    deathsAnalysis.forEach(function (d) {
      if (d.nearest_teammate != null) dists.push(d.nearest_teammate);
    });
    if (dists.length) {
      var sorted = dists.slice().sort(function (x, y) { return x - y; });
      var med = sorted[Math.floor(sorted.length / 2)];
      comps.push(['Ближайший союзник в момент смерти', Math.trunc(med) + ' юнитов по медиане']);
      parts.push([100 - scale(med, 450.0, 1600.0), 0.18]);
    }
    var val = mix(parts);
    var comment = val >= 70 ? 'Соперник почти всегда перед тобой, а напарник рядом.'
      : val >= 45 ? 'Позиция средняя: часть дуэлей начинается не на твоих условиях.'
        : 'Тебя часто находят сбоку, со спины или в одиночку, ' +
          'и дуэль проиграна ещё до выстрела.';
    return rating('positioning', 'Позиционирование', val, true, '', comps, comment);
  }

  function rateAll(m, sid, st, deathsAnalysis) {
    return [
      rateAim(m, sid, st),
      rateReaction(m, sid, st),
      rateMovement(m, sid, st),
      ratePositioning(m, sid, st, deathsAnalysis),
      rateGamesense(m, sid, st, deathsAnalysis),
      rateEconomy(m, sid, st)
    ];
  }

  // ---------------------------------------------------------------------------
  // analysis.style
  // ---------------------------------------------------------------------------
  var STRONG_MATCH = 65;
  function clamp01(x) { return Math.max(0.0, Math.min(1.0, x)); }

  function measureTraits(m, sid, st) {
    var t = {
      awp_share: 0.0, opening_rate: 0.0, opening_success: 0.0, utility_rate: 0.0,
      assist_rate: 0.0, survival: 0.0, firepower: 0.0, hs_rate: 0.0, long_range: 0.0,
      multikill_rate: 0.0, trade_rate: 0.0, solo_distance: null, raw: {}
    };
    var n = Math.max(st.rounds, 1);
    var awpKills = 0;
    st.weapon_kills.forEach(function (c, w) { if (wIsPrimarySniper(w)) awpKills += c; });
    t.awp_share = st.kills ? awpKills / st.kills : 0.0;
    t.opening_rate = st.opening_attempts / n;
    t.opening_success = (st.opening_success || 0.0) / 100.0;
    t.utility_rate = st.utility.per_round;
    t.assist_rate = st.apr;
    t.survival = clamp01(st.rounds_survived / n);
    t.firepower = clamp01((st.kpr - 0.25) / 0.85);
    t.hs_rate = (st.hs_percent || 0.0) / 100.0;
    var totalMk = 0;
    st.multi_kills.forEach(function (c) { totalMk += c; });
    t.multikill_rate = clamp01(totalMk / n * 4);
    var totalDeaths = st.traded_deaths + st.untraded_deaths;
    t.trade_rate = totalDeaths ? st.traded_deaths / totalDeaths : 0.0;

    var dists = [];
    m.kills.forEach(function (k) {
      if (k.attacker === sid && k.distance !== null && k.distance !== undefined) dists.push(k.distance);
    });
    if (dists.length) {
      var avg = sum(dists) / dists.length;
      t.long_range = clamp01((avg - 500) / 1400);
      t.raw.avg_kill_distance = pyRound(avg, 0);
    }

    if (m.has(CAP_POSITIONS) && m.ticks.length) {
      var sums = 0.0, cnt = 0;
      m.ticks.forEach(function (snap) {
        var me = get(snap.players, sid);
        if (!truthy(me) || !me[5]) return;
        var rn = m.round_at_tick(snap.tick);
        if (rn === null) return;
        var mySide = get(rn.teams, sid);
        var best = Infinity, any = false;
        Object.keys(snap.players).forEach(function (o) {
          var r = snap.players[o];
          if (o !== sid && r[5] && get(rn.teams, o) === mySide) {
            var d = hypot(me[0] - r[0], me[1] - r[1]);
            if (!any || d < best) best = d;
            any = true;
          }
        });
        if (!any) return;
        sums += best;
        cnt += 1;
      });
      if (cnt) {
        t.solo_distance = sums / cnt;
        t.raw.avg_distance_to_team = pyRound(t.solo_distance, 0);
      }
    }
    t.raw.awp_kills = awpKills;
    t.raw.kills = st.kills;
    t.raw.opening_attempts = st.opening_attempts;
    t.raw.utility_per_round = st.utility.per_round;
    return t;
  }

  function roleResult(role, label, conf, ev, t) {
    return { role: role, role_label: label, confidence: conf, evidence: ev, traits: t };
  }

  function detectRole(m, sid, st, t) {
    var ev = [];
    if (t.awp_share >= 0.30 && st.kills >= 5) {
      ev.push(t.raw.awp_kills + ' из ' + st.kills + ' убийств сделаны из AWP ' +
        '(' + pyFixed(t.awp_share * 100, 0) + '%)');
      if (t.long_range > 0.4) {
        var akd = get(t.raw, 'avg_kill_distance');
        ev.push('средняя дистанция убийства ' + (akd === null ? 'None' : pyFloatStr(akd)) + ' юнитов');
      }
      var conf = clamp01(0.5 + t.awp_share);
      return roleResult('awp', 'Снайпер (AWP)', pyRound(conf, 2), ev, t);
    }
    if (t.opening_rate >= 0.32) {
      ev.push('участие в первой дуэли в ' + pyFixed(t.opening_rate * 100, 0) + '% раундов ' +
        '(' + st.opening_attempts + ' из ' + st.rounds + ')');
      ev.push('открывающих убийств ' + st.opening_kills + ', ' +
        'открывающих смертей ' + st.opening_deaths);
      return roleResult('entry', 'Открывающий (entry)', pyRound(clamp01(0.45 + t.opening_rate), 2), ev, t);
    }
    if (t.solo_distance !== null && t.solo_distance > 1200 && t.opening_rate < 0.25) {
      ev.push('средняя дистанция до ближайшего союзника ' + Math.trunc(t.solo_distance) + ' юнитов');
      ev.push('редко участвует в первых дуэлях ' +
        '(' + pyFixed(t.opening_rate * 100, 0) + '% раундов)');
      return roleResult('lurker', 'Лёркер', 0.6, ev, t);
    }
    if (t.utility_rate >= 1.4 && t.assist_rate >= 0.15) {
      ev.push(pyFixed(t.utility_rate, 2) + ' гранаты за раунд');
      ev.push(st.assists + ' ассистов за ' + st.rounds + ' раундов');
      return roleResult('support', 'Поддержка (support)', 0.65, ev, t);
    }
    ev.push('нет перекоса ни в одну специализацию: AWP ' +
      pyFixed(t.awp_share * 100, 0) + '% убийств, первые дуэли ' +
      pyFixed(t.opening_rate * 100, 0) + '% раундов, утилита ' +
      pyFixed(t.utility_rate, 2) + ' за раунд');
    return roleResult('rifler', 'Рифлер', 0.55, ev, t);
  }

  // target хранится массивом пар, чтобы порядок ключей точно совпадал с dict
  var ARCHETYPES = {
    awp: [
      { key: 'aggressive_awp', player: 's1mple', name: 'Агрессивный снайпер',
        target: [['opening_rate', 0.45], ['firepower', 0.85], ['survival', 0.45],
          ['long_range', 0.6], ['multikill_rate', 0.7]],
        desc: 'Снайпер, который сам ищет дуэль, а не ждёт её. Часто ' +
          'открывает раунд, много рискует позицией и компенсирует это ' +
          'объёмом фрагов.' },
      { key: 'disciplined_awp', player: 'dev1ce', name: 'Дисциплинированный снайпер',
        target: [['opening_rate', 0.22], ['firepower', 0.6], ['survival', 0.75],
          ['long_range', 0.75], ['multikill_rate', 0.35]],
        desc: 'Снайпер позиции: держит заранее выбранную линию, стреляет ' +
          'наверняка и почти не отдаёт AWP сопернику. Фрагов немного, ' +
          'зато его линия закрыта.' },
      { key: 'hybrid_awp', player: 'ZywOo', name: 'Гибридный снайпер',
        target: [['opening_rate', 0.35], ['firepower', 0.8], ['survival', 0.6],
          ['long_range', 0.5], ['hs_rate', 0.45]],
        desc: 'Одинаково опасен с AWP и с винтовкой, меняет оружие под ' +
          'задачу раунда и не привязан к одной линии.' }
    ],
    entry: [
      { key: 'sacrificial_entry', player: 'apEX', name: 'Жертвенный энтри',
        target: [['opening_rate', 0.55], ['opening_success', 0.4],
          ['survival', 0.3], ['utility_rate', 1.6], ['trade_rate', 0.6]],
        desc: 'Заходит первым ради команды и сознательно принимает размен. ' +
          'Личная статистика страдает, но именно этот заход открывает ' +
          'площадку остальным.' },
      { key: 'duelist_entry', player: 'NiKo', name: 'Механический дуэлянт',
        target: [['opening_rate', 0.4], ['opening_success', 0.62],
          ['hs_rate', 0.55], ['firepower', 0.85], ['survival', 0.5]],
        desc: 'Берёт первый контакт за счёт чистой механики: быстрый ' +
          'прицел, высокий процент в голову, выигранные дуэли один ' +
          'в один.' },
      { key: 'reliable_entry', player: 'Twistzz', name: 'Надёжный энтри',
        target: [['opening_rate', 0.38], ['opening_success', 0.6],
          ['survival', 0.65], ['trade_rate', 0.55], ['firepower', 0.7]],
        desc: 'Заходит первым, но не разменивается впустую: берёт дуэль ' +
          'тогда, когда она выгодна, и часто остаётся жив после входа.' }
    ],
    lurker: [
      { key: 'patient_lurker', player: 'Magisk', name: 'Терпеливый лёркер',
        target: [['opening_rate', 0.12], ['survival', 0.72],
          ['multikill_rate', 0.5], ['firepower', 0.65]],
        desc: 'Играет отдельно от команды и ждёт, пока соперник раскроется ' +
          'на другой стороне карты. Берёт раунды в концовке, а не на ' +
          'выходе.' },
      { key: 'aggressive_lurker', player: 'flamie', name: 'Агрессивный лёркер',
        target: [['opening_rate', 0.25], ['survival', 0.5],
          ['firepower', 0.75], ['long_range', 0.4]],
        desc: 'Лёркает не ради информации, а ради фрага: сам идёт искать ' +
          'ротацию соперника и ловит её в движении.' }
    ],
    support: [
      { key: 'utility_support', player: 'Perfecto', name: 'Утилитарная поддержка',
        target: [['utility_rate', 2.2], ['assist_rate', 0.35],
          ['survival', 0.72], ['firepower', 0.4], ['trade_rate', 0.6]],
        desc: 'Расходует всю утилиту на то, чтобы напарникам было проще, ' +
          'и остаётся жив. Цифры личных фрагов скромные, но без этой ' +
          'работы заходы команды не получаются.' },
      { key: 'anchor_support', player: 'rain', name: 'Якорь площадки',
        target: [['utility_rate', 1.7], ['survival', 0.6],
          ['firepower', 0.6], ['trade_rate', 0.5]],
        desc: 'Держит свою зону и продаёт её дорого: тянет время, наносит ' +
          'урон и отдаёт площадку только после того, как соперник ' +
          'потратил на неё утилиту и здоровье.' }
    ],
    rifler: [
      { key: 'consistent_rifler', player: 'Twistzz', name: 'Стабильный рифлер',
        target: [['survival', 0.65], ['firepower', 0.7], ['hs_rate', 0.5],
          ['trade_rate', 0.55], ['opening_rate', 0.25]],
        desc: 'Ровная игра без провалов: почти в каждом раунде приносит ' +
          'пользу, редко умирает бесплатно, не лезет в лишние дуэли.' },
      { key: 'firepower_rifler', player: 'NiKo', name: 'Механический рифлер',
        target: [['firepower', 0.85], ['hs_rate', 0.58], ['survival', 0.5],
          ['opening_rate', 0.28], ['multikill_rate', 0.65]],
        desc: 'Выигрывает раунды стрельбой: много фрагов, высокий процент ' +
          'в голову, регулярные мультикиллы.' },
      { key: 'team_rifler', player: 'Xyp9x', name: 'Командный рифлер',
        target: [['utility_rate', 1.8], ['assist_rate', 0.3], ['survival', 0.7],
          ['firepower', 0.45], ['trade_rate', 0.6]],
        desc: 'Играет от команды: размены, утилита, закрытые концовки. ' +
          'Личная статистика не показывает настоящего вклада.' }
    ]
  };

  var TRAIT_LABELS = {
    opening_rate: 'участие в первых дуэлях',
    opening_success: 'успех в первых дуэлях',
    firepower: 'огневая мощь',
    survival: 'выживаемость',
    long_range: 'игра на дальней дистанции',
    multikill_rate: 'мультикиллы',
    hs_rate: 'процент в голову',
    utility_rate: 'расход утилиты',
    assist_rate: 'ассисты',
    trade_rate: 'размены'
  };

  function traitValue(t, key) {
    var v = has(t, key) ? t[key] : 0.0;
    if (key === 'utility_rate') return clamp01(v / 2.6);
    if (key === 'assist_rate') return clamp01(v / 0.45);
    return clamp01(Number(v));
  }

  function fmtTrait(t, key) {
    if (key === 'utility_rate') return pyFixed(t.utility_rate, 2) + ' гранаты за раунд';
    if (key === 'assist_rate') return pyFixed(t.assist_rate, 2) + ' ассиста за раунд';
    if (key === 'opening_rate') return pyFixed(t.opening_rate * 100, 0) + '% раундов';
    if (key === 'opening_success') return pyFixed(t.opening_success * 100, 0) + '% выигранных первых дуэлей';
    if (key === 'hs_rate') return pyFixed(t.hs_rate * 100, 0) + '% убийств в голову';
    if (key === 'survival') return 'выжил в ' + pyFixed(t.survival * 100, 0) + '% раундов';
    if (key === 'trade_rate') return pyFixed(t.trade_rate * 100, 0) + '% смертей разменяно';
    if (key === 'long_range') {
      var d = get(t.raw, 'avg_kill_distance');
      return truthy(d) ? 'средняя дистанция ' + Math.trunc(d) + ' юнитов' : 'дальние дуэли';
    }
    return pyFixed(traitValue(t, key) * 100, 0) + ' из 100';
  }

  function matchStyle(role, st) {
    var pool = ARCHETYPES[role.role] || ARCHETYPES.rifler;
    var t = role.traits;
    var best = null, bestScore = -1.0;
    pool.forEach(function (arch) {
      var diffs = arch.target.map(function (kv) { return Math.abs(traitValue(t, kv[0]) - kv[1]); });
      var score = 1.0 - (sum(diffs) / diffs.length);
      if (score > bestScore) { bestScore = score; best = arch; }
    });
    var matched = [], notMatched = [];
    best.target.forEach(function (kv) {
      var k = kv[0], want = kv[1];
      var mine = traitValue(t, k);
      var label = has(TRAIT_LABELS, k) ? TRAIT_LABELS[k] : k;
      if (Math.abs(mine - want) <= 0.18) {
        matched.push(label + ': ' + fmtTrait(t, k));
      } else {
        var direction = mine > want ? 'выше' : 'ниже';
        notMatched.push(label + ': у тебя ' + fmtTrait(t, k) + ', заметно ' + direction +
          ', чем у этого стиля');
      }
    });
    var sim = Math.trunc(pyRound(Math.max(0.0, Math.min(1.0, bestScore)) * 100));
    var strong = sim >= STRONG_MATCH;
    var summary;
    if (strong) {
      summary = best.name + '. ' + best.desc;
    } else {
      summary = 'Явного сходства ни с одним стилем твоей роли нет. Ближе ' +
        'всего «' + best.name + '», совпадение ' + sim + '%. Ниже видно, ' +
        'чем ты от него отличаешься. ' + best.desc;
    }
    var disclaimer = 'Сравниваются решения в раунде и то, как ты добываешь фраги. ' +
      'Уровень игры здесь не оценивается. Стили взяты только для твоей роли: ' +
      role.role_label.toLowerCase() + '.';
    return {
      archetype: best.name, player: best.player, role_label: role.role_label,
      similarity: sim, summary: summary, matched: matched, not_matched: notMatched,
      disclaimer: disclaimer, strong: strong
    };
  }

  function roleVsClaim(role, claimed) {
    if (!claimed || claimed === 'auto') return null;
    var mapping = { entry: 'entry', awp: 'awp', support: 'support', lurker: 'lurker', rifler: 'rifler', igl: 'rifler' };
    var want = get(mapping, claimed);
    if (want === null || want === role.role) return null;
    var labels = { awp: 'снайпера', entry: 'открывающего', lurker: 'лёркера', support: 'поддержки', rifler: 'рифлера' };
    return 'Ты выбрал роль ' + get(labels, want, claimed) + ', но по данным матча ' +
      'ты играл как ' + role.role_label.toLowerCase() + '. Советы ниже даны ' +
      'для этой роли.';
  }

  // ---------------------------------------------------------------------------
  // analysis.narrative
  // ---------------------------------------------------------------------------
  function roundResult(m, sid, rno) {
    var r = null;
    for (var i = 0; i < m.rounds.length; i++) if (m.rounds[i].number === rno) { r = m.rounds[i]; break; }
    if (r === null || r.winner === null || r.winner === undefined) return null;
    return get(r.teams, sid) === r.winner;
  }

  function rankOf(peers, st, keyFn) {
    return sortedBy(peers, keyFn).indexOf(st) + 1;
  }

  function matchOverview(m, sid, st, role, peers) {
    var rank = rankOf(peers, st, function (p) { return -p.rating; });
    var won = 0, lost = 0;
    m.rounds.forEach(function (r) {
      if (r.winner !== null && r.winner !== undefined) {
        if (get(r.teams, sid) === r.winner) won += 1;
        else if (has(r.teams, sid)) lost += 1;
      }
    });
    var parts = [];
    parts.push('Матч на ' + m.map.name + ' закончился со счётом ' + won + ':' + lost + ' по раундам ' +
      'для твоей команды. Ты сыграл ' + nPlural(st.rounds, ROUND) + ' и закончил с ' +
      st.kills + '-' + st.deaths + '-' + st.assists + ' при ADR ' + pyFixed(st.adr, 0) + ' и KAST ' +
      pyFixed(st.kast, 0) + '%. По сводному рейтингу это ' + rank + '-е место среди ' +
      'десяти игроков матча.');

    if (st.rounds_t && st.rounds_ct) {
      var tKd = st.deaths_t ? st.kills_t / st.deaths_t : st.kills_t;
      var ctKd = st.deaths_ct ? st.kills_ct / st.deaths_ct : st.kills_ct;
      if (Math.abs(tKd - ctKd) > 0.5) {
        var better = tKd > ctKd ? 'за террористов' : 'за контр-террористов';
        var worse = tKd > ctKd ? 'за контр-террористов' : 'за террористов';
        parts.push('Половины прошли по-разному: ' + better + ' у тебя ' +
          pyFixed(Math.max(tKd, ctKd), 2) + ' по убийствам на смерть, ' + worse + ' ' +
          pyFixed(Math.min(tKd, ctKd), 2) + '.');
      } else {
        parts.push('За обе стороны ты отыграл ровно: ' + pyFixed(tKd, 2) + ' по убийствам на ' +
          'смерть за террористов и ' + pyFixed(ctKd, 2) + ' за контр-террористов.');
      }
    }

    if (st.opening_attempts) {
      parts.push('В первых дуэлях раунда ты участвовал ' +
        nPlural(st.opening_attempts, TIME) + ': ' +
        st.opening_kills + ' выиграл, ' + st.opening_deaths + ' проиграл. ' +
        (st.opening_kills > st.opening_deaths ? 'Открытие раунда сейчас работает на тебя.'
          : 'Чаще ты их проигрывал, и команда оставалась в меньшинстве.'));
    }

    var totalDeaths = st.traded_deaths + st.untraded_deaths;
    if (totalDeaths) {
      var pct = 100 * st.untraded_deaths / totalDeaths;
      parts.push('Из ' + totalDeaths + ' смертей ' + st.untraded_deaths + ' остались без ' +
        'размена (' + pyFixed(pct, 0) + '%). ' +
        (pct > 55 ? 'Это много: соперник часто забирал фраг без размена.'
          : 'Команда в основном успевала тебя разменять.'));
    }

    var mk = 0;
    st.multi_kills.forEach(function (c) { mk += c; });
    if (mk) {
      var items = sortedBy(Array.from(st.multi_kills.entries()), function (kv) { return kv[0]; });
      var detail = items.map(function (kv) { return nPlural(kv[1], TIME) + ' по ' + kv[0]; }).join(', ');
      parts.push('Мультикиллов за матч: ' + mk + ' (' + detail + ').');
    }

    if (st.weapon_kills.size) {
      var top = sortedBy(Array.from(st.weapon_kills.entries()), function (kv) { return -kv[1]; }).slice(0, 3);
      parts.push('Больше всего фрагов принесли: ' +
        top.map(function (kv) { return wDisplay(kv[0]) + ': ' + kv[1]; }).join(', ') + '.');
    }

    parts.push('По данным матча ты играл в роли: ' + role.role_label.toLowerCase() + '.');
    return parts.join(' ');
  }

  function bestRound(m, sid, st) {
    var scores = new Map();
    m.rounds.forEach(function (r) {
      if (!has(r.teams, sid)) return;
      scores.set(r.number, { kills: 0, damage: 0, survived: true, opening: false });
    });
    var firstOfRound = new Map();
    sortedKills(m).forEach(function (k) { if (!firstOfRound.has(k.round)) firstOfRound.set(k.round, k); });
    m.kills.forEach(function (k) {
      if (!scores.has(k.round)) return;
      var s = scores.get(k.round);
      if (k.attacker === sid && k.victim !== sid) {
        s.kills += 1;
        if (firstOfRound.get(k.round) === k) s.opening = true;
      }
      if (k.victim === sid) s.survived = false;
    });
    m.damages.forEach(function (d) {
      if (scores.has(d.round) && d.attacker === sid && d.victim !== sid) scores.get(d.round).damage += d.hp_damage;
    });
    if (!scores.size) return null;

    var value = function (s) {
      return s.kills * 2.4 + s.damage / 100.0 + (s.survived ? 0.8 : 0) + (s.opening ? 0.9 : 0);
    };
    var bestNo = null, bestV = null;
    scores.forEach(function (s, n) {
      var v = value(s);
      if (bestNo === null || v > bestV) { bestNo = n; bestV = v; }
    });
    var s = scores.get(bestNo);
    if (s.kills === 0 && s.damage < 30) return null;

    var won = roundResult(m, sid, bestNo);
    var bits = ['Раунд ' + bestNo];
    if (s.kills) {
      bits.push(s.kills + ' ' + (s.kills === 1 ? 'убийство' : s.kills < 5 ? 'убийства' : 'убийств'));
    }
    if (s.damage) bits.push(s.damage + ' урона');
    if (s.opening) bits.push('открыл раунд');
    if (s.survived) bits.push('остался жив');
    var desc = bits.join(', ') + '.';
    if (won === true) desc += ' Раунд команда забрала.';
    else if (won === false) desc += ' Раунд забрал соперник.';

    return {
      number: bestNo, kills: s.kills, damage: s.damage, survived: s.survived,
      opening_kill: s.opening, multikill: s.kills >= 3, description: desc
    };
  }

  function nextGoal(st) {
    var adrTarget = 5 * pyRound((st.adr + 12) / 5);
    var gap = adrTarget - st.adr;
    var perThree = gap * 3;
    return {
      metric: 'ADR (средний урон за раунд)',
      current: pyFixed(st.adr, 0),
      target: pyFixed(adrTarget, 0),
      gap: '+' + pyFixed(gap, 0) + ' урона за раунд',
      how: 'Это ' + pyFixed(perThree, 0) + ' урона на каждые три раунда, примерно одна ' +
        'лишняя попавшая очередь. Добивай раненых и не уходи из перестрелки, ' +
        'нанеся 40 урона.'
    };
  }

  function tip(title, body, drill, basis, priority) {
    return { title: title, body: body, drill: drill, basis: basis, priority: priority };
  }

  function buildTips(m, sid, st, ratings, deathsAnalysis, role) {
    var tips = [];
    var counts = new Map();
    deathsAnalysis.forEach(function (d) {
      d.causes.forEach(function (c) { counts.set(c.id, (counts.get(c.id) || 0) + 1); });
    });
    var cc = function (id) { return counts.get(id) || 0; };
    var nDeaths = Math.max(deathsAnalysis.length, 1);
    var pct = function (cid) { return 100.0 * cc(cid) / nDeaths; };

    if (pct('isolated') >= 35) {
      tips.push(tip('Не отрывайся от команды на выходе',
        'В ' + pyFixed(pct('isolated'), 0) + '% смертей ближайший союзник был ' +
        'дальше, чем нужно для размена. Соперник получал дуэль ' +
        'один на один, и разменять тебя было некому.',
        'Перед каждым выходом в новую зону найди глазами ' +
        'напарника. Если его рядом нет, не выходи.',
        cc('isolated') + ' из ' + nDeaths + ' смертей в изоляции', 1));
    }
    if (pct('crossfire') >= 30) {
      tips.push(tip('Разрывай кроссфайры утилитой',
        'В ' + pyFixed(pct('crossfire'), 0) + '% смертей тебя видели минимум два ' +
        'соперника одновременно. Против двоих стрельбой почти ' +
        'не выиграть.',
        'Заходя на площадку, посчитай, сколько углов тебя видят. ' +
        'Если больше одного, сначала закрой дальний угол смоком, ' +
        'потом заходи.',
        cc('crossfire') + ' из ' + nDeaths + ' смертей под несколькими стволами', 1));
    }
    if (pct('no_utility') >= 40) {
      tips.push(tip('Бросай утилиту',
        'В ' + pyFixed(pct('no_utility'), 0) + '% раундов, где ты погиб, ты не ' +
        'бросил ни одной гранаты. В среднем у тебя ' + pyFixed(st.utility.per_round, 2) + ' ' +
        'броска за раунд.',
        'Бросай флешку до выхода, а не после первого контакта. ' +
        'К концу раунда гранат в инвентаре остаться не должно.',
        nPlural(st.utility.thrown, GRENADE) + ' за ' + nPlural(st.rounds, ROUND), 2));
    }
    if (pct('no_return_fire') >= 25) {
      tips.push(tip('Выходи с наведённым прицелом',
        'В ' + pyFixed(pct('no_return_fire'), 0) + '% смертей ты не успел сделать ' +
        'ни одного выстрела. Значит соперник смотрел в твою точку ' +
        'заранее, а ты доводил прицел уже под уроном.',
        'Перед выходом из-за угла ставь прицел на уровень головы и ' +
        'в ту точку, откуда ждёшь соперника. Тогда в дуэли ' +
        'останется довести прицел на пару градусов.',
        cc('no_return_fire') + ' смертей без ответного выстрела', 1));
    }
    if (pct('moving') >= 25) {
      tips.push(tip('Гаси скорость перед выстрелом',
        'В ' + pyFixed(pct('moving'), 0) + '% смертей ты стрелял в движении. ' +
        'В движении первые пули уходят мимо, даже если прицел ' +
        'наведён точно.',
        'Отработай контр-стрейф: если идёшь вправо, на мгновение ' +
        'нажми влево и только потом стреляй. Хватит пятнадцати ' +
        'минут на пустой карте перед матчем.',
        cc('moving') + ' смертей со стрельбой на бегу', 1));
    }
    if (pct('low_hp') >= 30) {
      tips.push(tip('Меняй роль, когда остаёшься на низком HP',
        'В ' + pyFixed(pct('low_hp'), 0) + '% смертей ты входил в решающую дуэль ' +
        'уже раненым. На низком HP дуэль проигрывается от одной ' +
        'задетой пули.',
        'Раненым отдавай первый контакт здоровому напарнику, а сам ' +
        'вставай на размен.',
        cc('low_hp') + ' смертей на HP ниже 50', 2));
    }

    var blindSide = cc('from_behind') + cc('from_side');
    if (100.0 * blindSide / nDeaths >= 25) {
      tips.push(tip('Закрывай спину и фланги',
        'В ' + pyFixed(100.0 * blindSide / nDeaths, 0) + '% смертей убийца был ' +
        'сбоку или за спиной, вне твоего взгляда. Значит, у позиции ' +
        'был открыт тыл.',
        'Выбирая точку, проверь, откуда тебя могут обойти. ' +
        'Становись так, чтобы спину закрывала стена или напарник, ' +
        'и каждые несколько секунд слушай шаги с тыла.',
        blindSide + ' из ' + nDeaths + ' смертей от невидимого соперника', 1));
    }
    var fireN = cc('fire_low_hp') + cc('fire_stayed') + cc('fire_zone');
    if (fireN >= 2) {
      tips.push(tip('Выходи из огня сразу',
        nPlural(fireN, TIME) + ' тебя убил молотов. Огонь снимает около 40 HP в ' +
        'секунду, и позицию под ним не удержать.',
        'Если под ногами огонь, сразу шагни в укрытие. Позицию ' +
        'вернёшь, когда он догорит.',
        fireN + ' смертей от молотова', 2));
    }
    if (cc('repeek') >= 2) {
      tips.push(tip('После фрага меняй угол',
        nPlural(cc('repeek'), TIME) + ' ты погиб, выйдя повторно в ' +
        'тот же угол сразу после своего убийства.',
        'После фрага отойди и выйди с другой стороны или под ' +
        'флешку. Соперник ждёт повторного выхода в ту же точку.',
        cc('repeek') + ' смертей на повторном выходе', 2));
    }
    if (cc('eco_range') >= 2) {
      tips.push(tip('В эко сокращай дистанцию',
        nPlural(cc('eco_range'), TIME) + ' ты проигрывал дальнюю ' +
        'дуэль с дешёвым оружием против винтовки.',
        'В эко-раунде играйте от близких углов и выходите ' +
        'вместе, чтобы забрать хотя бы одну винтовку.',
        cc('eco_range') + ' смертей на эко против винтовки', 2));
    }
    if (cc('should_save') >= 1) {
      tips.push(tip('Сохраняй оружие в проигранных раундах',
        nPlural(cc('should_save'), TIME) + ' ты погиб с дорогим ' +
        'снаряжением, когда соперников было минимум на трёх больше.',
        'Если раунд потерян по числу и бомба не заложена, ' +
        'спрячься и сохрани винтовку. Через раунд у команды ' +
        'будет полная закупка.',
        cc('should_save') + ' смертей в заведомо проигранных раундах', 3));
    }

    var weak = sortedBy(ratings.filter(function (r) { return r.available && r.value !== null; }),
      function (r) { return r.value; });
    weak.slice(0, 2).forEach(function (r) {
      if (r.value >= 55) return;
      var compsTxt = r.components.map(function (c) { return c[0] + ': ' + c[1] + '.'; }).join(' ');
      if (r.key === 'aim') {
        tips.push(tip('Подтяни стрельбу',
          'Оценка аима ' + r.value + '/100. ' + compsTxt,
          'Двадцать минут в день: десять на разминку по ботам с ' +
          'контролем отдачи первых пяти пуль, десять на ' +
          'перестрелки. Главное делать это каждый день.',
          'оценка аима ' + r.value + ' из 100', 2));
      } else if (r.key === 'gamesense') {
        tips.push(tip('Разбери свои решения',
          'Оценка чтения игры ' + r.value + '/100. ' + compsTxt,
          'Пересмотри три своих смерти из этого разбора и для ' +
          'каждой ответь одним предложением: что нужно было ' +
          'сделать за пять секунд до неё.',
          'оценка чтения игры ' + r.value + ' из 100', 1));
      } else if (r.key === 'movement') {
        tips.push(tip('Остановка перед выстрелом',
          'Оценка мувмента ' + r.value + '/100. ' + compsTxt,
          'Отработай контр-стрейф на пустой карте. Обычно его ' +
          'ставят за несколько тренировок.',
          'оценка мувмента ' + r.value + ' из 100', 2));
      }
    });

    if (!tips.length) {
      tips.push(tip('Системных ошибок не нашлось',
        'Повторяющихся причин смертей в этом матче не выявлено: ' +
        'ты не умирал в изоляции, не заходил под кроссфайр и ' +
        'пользовался утилитой.',
        'Проверь, получится ли так же в следующих матчах.',
        nDeaths + ' смертей разобрано, повторяющихся причин нет', 3));
    }
    return sortedBy(tips, function (t) { return t.priority; }).slice(0, 5);
  }

  function strengths(st, ratings, peers) {
    var out = [];
    if (truthy(st.kast) && st.kast >= 70) {
      out.push('KAST ' + pyFixed(st.kast, 0) + '%: ты полезен почти в каждом ' +
        'раунде, даже без фрагов.');
    }
    if (st.hs_percent !== null && st.hs_percent >= 45) {
      out.push(pyFixed(st.hs_percent, 0) + '% убийств в голову: прицел стоит ' +
        'на нужной высоте.');
    }
    if (st.adr >= 80) {
      out.push('ADR ' + pyFixed(st.adr, 0) + ': много урона даже в тех ' +
        'раундах, где фраг забирает напарник.');
    }
    var r = rankOf(peers, st, function (p) { return -p.rating; });
    if (r <= 3) out.push(r + '-е место по сводному рейтингу среди всех десяти игроков матча.');
    if (st.rounds_survived / Math.max(st.rounds, 1) >= 0.5) {
      out.push('Ты выжил в ' + st.rounds_survived + ' из ' + st.rounds + ' раундов.');
    }
    ratings.forEach(function (rt) {
      if (rt.available && rt.value !== null && rt.value >= 72) {
        out.push(rt.label + ': ' + rt.value + '/100. ' + rt.comment);
      }
    });
    if (!out.length) {
      out.push('Матч ровный, без явных пиков и провалов.');
    }
    return out.slice(0, 5);
  }

  function inspiration(st, best, goal, role) {
    var lines = [];
    if (best !== null) {
      lines.push('Лучший раунд в этом матче: ' + best.description);
    }
    lines.push('Ближайшая цель: ' + goal.gap + ' по показателю ' +
      '«' + goal.metric + '». ' + goal.how);
    return {
      headline: 'Что дальше',
      lines: lines,
      goal: { metric: goal.metric, current: goal.current, target: goal.target, gap: goal.gap, how: goal.how },
      best_round: best === null ? null : {
        number: best.number, kills: best.kills, damage: best.damage,
        survived: best.survived, opening: best.opening_kill, description: best.description
      }
    };
  }

  // ---------------------------------------------------------------------------
  // analysis.engine
  // ---------------------------------------------------------------------------
  var REPORT_VERSION = 1;

  function encodeReplay(m, sid, stride) {
    if (stride === undefined) stride = 2;
    var order = m.playerIds();
    var frames = [];
    var calib = radarCalibration(m.map.name) || {};
    var hasLower = truthy(get(calib, 'lower'));
    var threshold = get(calib, 'threshold_z', 0.0);

    for (var n = 0; n < m.ticks.length; n++) {
      if (n % stride) continue;
      var snap = m.ticks[n];
      var row = [snap.tick];
      var rnd = m.round_at_tick(snap.tick);
      for (var i = 0; i < order.length; i++) {
        var s = order[i];
        var rec = get(snap.players, s);
        if (rec === null) { row.push(-32768, -32768, 0); continue; }
        var side = (rnd ? get(rnd.teams, s) : null) || get(snap.teams, s, 0) || 0;
        var alive = rec[5] ? 1 : 0;
        var hp = Math.max(0, Math.min(100, Math.trunc(rec[4])));
        var lower = (hasLower && rec[2] < threshold) ? 1 : 0;
        var yawq = Math.trunc(pyRound(pyMod(rec[3], 360) / 360 * 64)) & 63;
        var packed = (side & 0x3) | (alive << 2) | (hp << 3) | (lower << 10) | (yawq << 11);
        row.push(Math.trunc(pyRound(rec[0])), Math.trunc(pyRound(rec[1])), packed);
      }
      frames.push(row);
    }
    return {
      players: order.map(function (s) { return { steamid: s, name: m.players[s].name, is_target: s === sid }; }),
      frames: frames,
      stride_ticks: m.ticks.length > 1 ? (m.ticks[1].tick - m.ticks[0].tick) * stride : 8,
      encoding: {
        frame: '[tick, x0, y0, packed0, x1, y1, packed1, ...]',
        packed: 'side = v & 3 (2=T, 3=CT); alive = (v >> 2) & 1; ' +
          'hp = (v >> 3) & 127; lower = (v >> 10) & 1; ' +
          'yaw = ((v >> 11) & 63) * 360 / 64',
        absent: -32768
      }
    };
  }

  var CALLOUT_SAMPLES = 10;
  var CALLOUT_MIN_HITS = 12;

  // Колауты карты по данным матча: имя зоны из игры, координаты из позиций
  function callouts(m) {
    if (!m.ticks.length) return [];
    var acc = Object.create(null);
    for (var i = 0; i < m.ticks.length; i++) {
      var t = m.ticks[i];
      if (!t.places) continue;
      for (var sid in t.places) {
        if (!has(t.places, sid)) continue;
        var place = t.places[sid];
        if (!place) continue;
        var rec = has(t.players, sid) ? t.players[sid] : null;
        if (rec == null || !rec[5]) continue;
        var a = acc[place];
        if (a === undefined) {
          a = acc[place] = { n: 0, sx: 0.0, sy: 0.0, sz: 0.0,
                             min_x: rec[0], max_x: rec[0],
                             min_y: rec[1], max_y: rec[1], pts: [] };
        }
        a.n += 1;
        a.sx += rec[0]; a.sy += rec[1]; a.sz += rec[2];
        if (rec[0] < a.min_x) a.min_x = rec[0];
        if (rec[0] > a.max_x) a.max_x = rec[0];
        if (rec[1] < a.min_y) a.min_y = rec[1];
        if (rec[1] > a.max_y) a.max_y = rec[1];
        if (a.n % 37 === 1 && a.pts.length < CALLOUT_SAMPLES) {
          a.pts.push([pyRound(rec[0]), pyRound(rec[1]), pyRound(rec[2])]);
        }
      }
    }
    var out = [];
    for (var place2 in acc) {
      if (!has(acc, place2)) continue;
      var b = acc[place2];
      if (b.n < CALLOUT_MIN_HITS || !b.pts.length) continue;
      out.push({
        name: place2,
        x: pyRound(b.sx / b.n), y: pyRound(b.sy / b.n), z: pyRound(b.sz / b.n),
        min_x: pyRound(b.min_x), max_x: pyRound(b.max_x),
        min_y: pyRound(b.min_y), max_y: pyRound(b.max_y),
        samples: b.pts,
        seen: b.n
      });
    }
    // Python sort стабильный, ключ -seen; Array.sort в V8 тоже стабильный
    out.sort(function (p1, p2) { return (-p1.seen) - (-p2.seen); });
    return out;
  }

  function roundMeta(m, sid) {
    return m.rounds.map(function (r) {
      var bx = null, by = null;
      // _planter есть только в pickle-версии матча; в JSON его может не быть
      var planter = get(r, '_planter');
      if (r.bomb_planted_tick !== null && r.bomb_planted_tick !== undefined && planter && m.ticks.length) {
        var snap = null;
        for (var i = 0; i < m.ticks.length; i++) {
          if (m.ticks[i].tick >= r.bomb_planted_tick - 8) { snap = m.ticks[i]; break; }
        }
        if (snap !== null && has(snap.players, planter)) {
          bx = snap.players[planter][0]; by = snap.players[planter][1];
        }
      }
      var reasonKey = r.reason || -1;
      return {
        number: r.number,
        start: r.start_tick,
        freeze_end: r.freeze_end_tick === undefined ? null : r.freeze_end_tick,
        end: r.end_tick,
        winner: r.winner === undefined ? null : r.winner,
        reason: r.reason === undefined ? null : r.reason,
        reason_text: ROUND_END_REASONS.has(reasonKey) ? ROUND_END_REASONS.get(reasonKey) : '',
        my_side: get(r.teams, sid),
        won: (r.winner !== null && r.winner !== undefined && get(r.teams, sid) === r.winner),
        bomb_planted: r.bomb_planted_tick === undefined ? null : r.bomb_planted_tick,
        bomb_site: r.bomb_site === undefined ? null : r.bomb_site,
        bomb_x: bx !== null ? pyRound(bx) : null,
        bomb_y: by !== null ? pyRound(by) : null
      };
    });
  }

  function nn(v) { return v === undefined ? null : v; }

  // Сколько игроков ослепила граната: считаем по событиям ослепления рядом
  // с детонацией — соперники бросавшего или его союзники
  function countFlashed(m, g, mates) {
    if (g.kind !== 'flash' || !g.thrower) return 0;
    var side = m.team_of(g.thrower, g.round);
    var win = (m.tickrate || 64.0) * 1.2;
    var n = 0;
    var seen = {};
    for (var i = 0; i < m.blinds.length; i++) {
      var b = m.blinds[i];
      if (b.round !== g.round || b.victim === g.thrower || has(seen, b.victim)) continue;
      if (b.attacker != null && b.attacker !== g.thrower) continue;
      if (Math.abs(b.tick - g.tick) > win || b.duration < 0.5) continue;
      var same = m.team_of(b.victim, b.round) === side;
      if (same === !!mates) { n += 1; seen[b.victim] = 1; }
    }
    return n;
  }

  function matchEvents(m, sid) {
    var kills = m.kills.map(function (k) {
      return {
        tick: k.tick, round: k.round,
        attacker: nn(k.attacker), victim: k.victim,
        weapon: k.weapon, weapon_display: wDisplay(k.weapon),
        headshot: k.headshot, distance: nn(k.distance),
        ax: k.attacker_pos ? pyRound(k.attacker_pos.x) : null,
        ay: k.attacker_pos ? pyRound(k.attacker_pos.y) : null,
        vx: k.victim_pos ? pyRound(k.victim_pos.x) : null,
        vy: k.victim_pos ? pyRound(k.victim_pos.y) : null,
        side: k.attacker ? m.team_of(k.attacker, k.round) : null,
        victim_side: m.team_of(k.victim, k.round),
        attacker_name: has(m.players, k.attacker) ? m.players[k.attacker].name : '',
        victim_name: has(m.players, k.victim) ? m.players[k.victim].name : '',
        involves_target: k.attacker === sid || k.victim === sid,
        target_is_victim: k.victim === sid
      };
    });
    var nades = [];
    m.grenades.forEach(function (g) {
      if (g.pos == null) return;
      nades.push({
        kind: g.kind, round: g.round, tick: g.tick,
        expire: nn(g.expire_tick),
        x: pyRound(g.pos.x), y: pyRound(g.pos.y), z: pyRound(g.pos.z),
        thrower: nn(g.thrower),
        thrower_name: has(m.players, g.thrower) ? m.players[g.thrower].name : '',
        side: g.thrower ? m.team_of(g.thrower, g.round) : null,
        by_target: g.thrower === sid,
        damage: g.damage,
        // Сколько соперников и союзников ослепила флешка (от 0.5 с)
        blinded_enemies: countFlashed(m, g, false),
        blinded_mates: countFlashed(m, g, true)
      });
    });
    var shots = [];
    m.shots.forEach(function (s) {
      if (s.pos == null) return;
      shots.push({
        tick: s.tick, round: s.round, shooter: s.shooter,
        x: pyRound(s.pos.x), y: pyRound(s.pos.y),
        yaw: (s.yaw !== null && s.yaw !== undefined) ? pyRound(s.yaw) : null,
        weapon: s.weapon,
        side: m.team_of(s.shooter, s.round),
        by_target: s.shooter === sid
      });
    });
    var damages = [];
    m.damages.forEach(function (d) {
      if (d.attacker_pos == null || d.victim_pos == null) return;
      damages.push({
        tick: d.tick, round: d.round,
        fx: pyRound(d.attacker_pos.x), fy: pyRound(d.attacker_pos.y),
        tx: pyRound(d.victim_pos.x), ty: pyRound(d.victim_pos.y),
        hp: d.hp_damage, hitgroup: d.hitgroup,
        attacker: nn(d.attacker), victim: d.victim,
        side: d.attacker ? m.team_of(d.attacker, d.round) : null,
        by_target: d.attacker === sid,
        on_target: d.victim === sid
      });
    });
    return { kills: kills, grenades: nades, shots: shots, damages: damages };
  }

  function mapToObj(mp) {
    var o = {};
    mp.forEach(function (v, k) { o[String(k)] = v; });
    return o;
  }

  function buildReport(matchJson, sid, claimedRole, isFree) {
    if (claimedRole === undefined) claimedRole = 'auto';
    if (isFree === undefined) isFree = true;
    if (typeof matchJson === 'string') matchJson = JSON.parse(matchJson);
    var m = new Match(matchJson);
    if (!has(m.players, sid)) throw new Error('игрока ' + sid + ' нет в этом матче');

    var allStats = computeAll(m);
    var peers = Array.from(allStats.values());
    var st = allStats.get(sid);
    var sc = aiScore(st, peers);
    st.ai_score = sc[0];
    st.ai_score_parts = sc[1];

    var deaths = analyseDeaths(m, sid);
    var ratings = rateAll(m, sid, st, deaths);
    var traits = measureTraits(m, sid, st);
    var role = detectRole(m, sid, st, traits);
    var style = matchStyle(role, st);
    var claimNote = roleVsClaim(role, claimedRole);

    var overview = matchOverview(m, sid, st, role, peers);
    var tips = buildTips(m, sid, st, ratings, deaths, role);
    var best = bestRound(m, sid, st);
    var goal = nextGoal(st);
    var insp = inspiration(st, best, goal, role);
    var strong = strengths(st, ratings, peers);

    var rank = rankOf(peers, st, function (p) { return -p.rating; });

    var u = st.utility;
    var headline = {
      ai_score: st.ai_score,
      ai_score_parts: st.ai_score_parts,
      ai_score_explain: 'Сводная оценка 0-100. Складывается из пяти измеренных ' +
        'составляющих: фраги, выживаемость, урон, стабильность (KAST) и ' +
        'влияние на раунд. Половина веса зависит от твоих цифр, ' +
        'половина от места среди остальных девяти игроков матча.',
      rating: st.rating,
      rating_explain: 'Рейтинг посчитан по формуле HLTV 2.0, как в статистике ' +
        'профессиональных матчей.',
      rank_in_match: rank,
      kd: st.kd, kda: st.kda, adr: st.adr,
      hs_percent: st.hs_percent, kpr: st.kpr, kast: st.kast,
      kills: st.kills, deaths: st.deaths, assists: st.assists,
      damage: st.damage, rounds: st.rounds,
      utility: {
        thrown: u.thrown, smokes: u.smokes, flashes: u.flashes, he: u.he, molotovs: u.molotovs,
        util_damage: u.util_damage, enemies_flashed: u.enemies_flashed,
        teammates_flashed: u.teammates_flashed, enemy_blind_seconds: u.enemy_blind_seconds,
        team_blind_seconds: u.team_blind_seconds, per_round: u.per_round,
        damage_per_round: u.damage_per_round
      },
      opening: {
        kills: st.opening_kills, deaths: st.opening_deaths,
        attempts: st.opening_attempts, success: st.opening_success
      },
      trades: {
        traded_deaths: st.traded_deaths,
        untraded_deaths: st.untraded_deaths,
        trade_kills: st.trade_kills
      },
      multi_kills: mapToObj(st.multi_kills),
      rounds_survived: st.rounds_survived,
      accuracy: st.accuracy, shots: st.shots, hits: st.hits,
      damage_per_shot: st.damage_per_shot,
      weapon_kills: mapToObj(new Map(sortedBy(Array.from(st.weapon_kills.entries()), function (kv) { return -kv[1]; }))),
      by_side: {
        t: { kills: st.kills_t, deaths: st.deaths_t, rounds: st.rounds_t },
        ct: { kills: st.kills_ct, deaths: st.deaths_ct, rounds: st.rounds_ct }
      },
      missing: st.missing.slice()
    };

    var deathsPayload = deaths.map(function (d) {
      var o = {};
      Object.keys(d).forEach(function (k) {
        if (k !== 'causes' && k !== 'radar') o[k] = d[k];
      });
      o.causes = d.causes.map(function (c) {
        return { id: c.id, title: c.title, explain: c.explain, advice: c.advice, severity: c.severity, facts: c.facts.slice() };
      });
      o.radar = d.radar;
      return o;
    });

    var ratingsPayload = ratings.map(function (r) {
      return {
        key: r.key, label: r.label, value: r.value, available: r.available, reason: r.reason,
        components: r.components.map(function (c) { return c.slice(); }), comment: r.comment
      };
    });

    var calib = radarCalibration(m.map.name);
    var traitsOut = {};
    Object.keys(traits).forEach(function (k) { traitsOut[k] = traits[k]; });
    traitsOut.raw = Object.assign({}, traits.raw);

    var won = 0, lost = 0;
    m.rounds.forEach(function (r) {
      if (r.winner !== null && r.winner !== undefined) {
        if (get(r.teams, sid) === r.winner) won += 1;
        if (has(r.teams, sid) && get(r.teams, sid) !== r.winner) lost += 1;
      }
    });

    var report = {
      report_version: REPORT_VERSION,
      generated_for: {
        steamid: sid, name: st.name,
        claimed_role: claimedRole,
        role_note: claimNote
      },
      match: {
        map: m.map.name,
        tickrate: m.tickrate,
        rounds: m.rounds.length,
        duration_seconds: m.duration_seconds,
        source: m.source,
        score: { won: won, lost: lost },
        players: m.playerIds().map(function (s) {
          var p = m.players[s], a = allStats.get(s);
          return {
            steamid: s, name: p.name,
            kills: a.kills, deaths: a.deaths, assists: a.assists,
            adr: a.adr, rating: a.rating,
            start_team: p.starting_team,
            is_target: s === sid
          };
        }),
        rounds_detail: roundMeta(m, sid),
        capabilities: m.capabilities,
        warnings: m.warnings,
        diagnostics: m.diagnostics
      },
      map: {
        name: m.map.name,
        min_x: m.map.min_x, min_y: m.map.min_y,
        max_x: m.map.max_x, max_y: m.map.max_y,
        calib: calib,
        image: truthy(calib) ? null : nn(m.map.silhouette_png),
        image_w: m.map.silhouette_w, image_h: m.map.silhouette_h,
        source: truthy(calib) ? 'официальный радар CS2' : get(m.diagnostics, 'radar_source', ''),
        callouts: callouts(m)
      },
      headline: headline,
      deaths: deathsPayload,
      style: {
        role: role.role, role_label: role.role_label,
        role_confidence: role.confidence,
        role_evidence: role.evidence,
        archetype: style.archetype, player: style.player,
        similarity: style.similarity, summary: style.summary,
        strong: style.strong,
        matched: style.matched, not_matched: style.not_matched,
        disclaimer: style.disclaimer,
        traits: traitsOut
      },
      overview: overview,
      tips: tips,
      ratings: ratingsPayload,
      strengths: strong,
      inspiration: insp,
      replay: m.has(CAP_POSITIONS) ? encodeReplay(m, sid) : null,
      events: matchEvents(m, sid),
      is_free: isFree
    };
    return report;
  }

  // core.jobs.players_of + match_info — то, что отдаёт /api/analysis/<aid>/players
  function listPlayers(matchJson, me) {
    if (typeof matchJson === 'string') matchJson = JSON.parse(matchJson);
    var m = new Match(matchJson);
    var stats = computeAll(m);
    var out = m.playerIds().map(function (sid) {
      var p = m.players[sid], s = stats.get(sid);
      return {
        steamid: sid, name: p.name,
        kills: s.kills, deaths: s.deaths, assists: s.assists,
        adr: s.adr, kast: s.kast, rating: s.rating,
        hs: s.hs_percent, rounds: s.rounds,
        start_team: p.starting_team
      };
    });
    out = sortedBy(out, function (d) { return [-(d.rating || 0), d.name]; });
    return {
      players: out,
      match: {
        map: m.map.name, rounds: m.rounds.length,
        duration_seconds: m.duration_seconds,
        tickrate: m.tickrate,
        capabilities: m.capabilities,
        warnings: m.warnings,
        has_positions: m.ticks.length > 0
      },
      me: me === undefined ? null : me
    };
  }

  var ROLES = [
    { value: 'auto', label: 'Как получится', desc: 'Определим роль сами по данным' },
    { value: 'entry', label: 'Открывающий', desc: 'Захожу первым, беру первый контакт' },
    { value: 'awp', label: 'Снайпер', desc: 'Играю от AWP' },
    { value: 'support', label: 'Поддержка', desc: 'Утилита, размены, помощь напарникам' },
    { value: 'lurker', label: 'Лёркер', desc: 'Играю отдельно от команды' },
    { value: 'rifler', label: 'Рифлер', desc: 'Основной фраггер с винтовкой' }
  ];

  var api = {
    buildReport: buildReport,
    listPlayers: listPlayers,
    radarCalibration: radarCalibration,
    ROLES: ROLES,
    REPORT_VERSION: REPORT_VERSION,
    _py: { pyRound: pyRound, pyFixed: pyFixed, pyFloatStr: pyFloatStr, pyMod: pyMod, hypot: hypot, plural: plural }
  };

  (typeof module !== 'undefined' && module.exports) ? module.exports = api : (globalThis.DIQAnalysis = api);
})();
