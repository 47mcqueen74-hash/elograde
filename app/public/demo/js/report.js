/* ===========================================================================
   Отрисовка отчёта.
   ---------------------------------------------------------------------------
   Порядок блоков соответствует тому, что видит игрок сверху вниз:
   краткая статистика -> разбор каждой смерти -> похожий стиль -> обзор ->
   советы -> оценки по характеристикам -> вдохновляющий блок -> радар матча.

   Здесь ничего не считается. Все числа приходят готовыми из отчёта — так
   исключается ситуация, когда интерфейс показывает одно, а движок анализа
   посчитал другое.

   Один и тот же код рисует отчёт и на сервере (отчёт приходит из Python),
   и в автономном сайте (отчёт считается в браузере). Поэтому здесь нет
   модулей и сетевых запросов: DemoReport.mount(контейнер, отчёт, настройки).
   =========================================================================== */
(function (root) {
'use strict';

let SUBSCRIBED = false;
let RADAR_BASE = 'radars/';
let out = null;

const esc = s => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const n1 = v => v == null ? '—' : (Math.round(v * 10) / 10).toFixed(1);
const n2 = v => v == null ? '—' : (Math.round(v * 100) / 100).toFixed(2);
const i0 = v => v == null ? '—' : Math.round(v);
const pct = v => v == null ? '—' : Math.round(v) + '%';

function plural(n, a, b, c) {
  n = Math.abs(Math.round(n));
  if (n % 10 === 1 && n % 100 !== 11) return a;
  if (n % 10 >= 2 && n % 10 <= 4 && !(n % 100 >= 12 && n % 100 <= 14)) return b;
  return c;
}

let REPORT = null;

/* --- блоки ---------------------------------------------------------------- */

function statTile(label, value, sub, na) {
  return `<div class="stat">
    <div class="stat-label">${esc(label)}</div>
    <div class="${na ? 'stat-na' : 'stat-value num'}">${value}</div>
    ${sub ? `<div class="stat-sub">${sub}</div>` : ''}
  </div>`;
}

function scoreDial(score) {
  const R = 62, C = 2 * Math.PI * R;
  const frac = Math.max(0, Math.min(100, score)) / 100;
  return `<div class="score-dial">
    <svg viewBox="0 0 148 148">
      <circle cx="74" cy="74" r="${R}" fill="none" stroke="#1e222c" stroke-width="11"/>
      <circle cx="74" cy="74" r="${R}" fill="none" stroke="var(--accent)"
        stroke-width="11" stroke-linecap="round"
        stroke-dasharray="${C}" stroke-dashoffset="${C * (1 - frac)}"/>
    </svg>
    <div class="score-text"><b class="num">${score}</b><span>Оценка</span></div>
  </div>`;
}

/* Шкалы для полос под цифрами, как на HLTV.
   bad/good — границы зон, lo/hi — края полосы, inv: меньше значит лучше. */
const BENCH = {
  rating: { lo: 0.4, hi: 1.8, bad: 0.9,  good: 1.1 },
  kast:   { lo: 40,  hi: 100, bad: 65,   good: 74 },
  adr:    { lo: 30,  hi: 130, bad: 68,   good: 82 },
  kpr:    { lo: 0.2, hi: 1.2, bad: 0.62, good: 0.78 },
  dpr:    { lo: 0.3, hi: 1.0, bad: 0.72, good: 0.64, inv: true },
  hs:     { lo: 10,  hi: 80,  bad: 38,   good: 52 },
  multi:  { lo: 0,   hi: 40,  bad: 11,   good: 18 },
};
function verdict(key, v) {
  const b = BENCH[key];
  if (b.inv) return v <= b.good ? 'good' : v >= b.bad ? 'bad' : 'okay';
  return v >= b.good ? 'good' : v <= b.bad ? 'bad' : 'okay';
}
const VLBL = { good: 'GOOD', okay: 'OKAY', bad: 'POOR' };
function hBar(key, v) {
  const b = BENCH[key], vd = verdict(key, v);
  // три равные части полосы: плохо, нормально, хорошо (для inv порядок тот же)
  const t1 = b.inv ? b.bad : b.bad, t2 = b.inv ? b.good : b.good;
  const k = x => b.inv ? -x : x;               // для inv переворачиваем ось
  const lo = k(b.inv ? b.hi : b.lo), hi = k(b.inv ? b.lo : b.hi), a1 = k(t1), a2 = k(t2), x = k(v);
  const seg = (x0, x1, p0) => p0 + Math.max(0, Math.min(1, (x - x0) / (x1 - x0))) * 100 / 3;
  const pos = x <= a1 ? seg(lo, a1, 0) : x < a2 ? seg(a1, a2, 100 / 3) : seg(a2, hi, 200 / 3);
  const zi = { bad: 0, okay: 1, good: 2 }[vd];
  const segs = [0, 1, 2].map(i => `<span class="hl-seg s${i}${i === zi ? ' on ' + vd : ''}"></span>`).join('');
  const lbl = zi === 1 ? 'left:50%;transform:translateX(-50%)' : zi === 0 ? 'left:0' : 'right:0';
  return `<div class="hl-bar">${segs}<span class="hl-tick" style="left:${pos}%"></span></div>
    <div class="hl-vd ${vd}" style="${lbl}">${VLBL[vd]}</div>`;
}
function hStat(key, label, v, num, unit) {
  if (v == null) return `<div class="hl-stat"><div class="hl-num na">—</div><div class="hl-lbl">${label}</div></div>`;
  const dec = (String(num).split('.')[1] || '').length;
  return `<div class="hl-stat"><div class="hl-num"><span data-cnt="${v}" data-d="${dec}">${num}</span>${unit ? `<small>${unit}</small>` : ''}</div>
    <div class="hl-lbl">${label}</div><div class="hl-barwrap">${hBar(key, v)}</div></div>`;
}
function ratingGauge(r) {
  const b = BENCH.rating, frac = Math.max(0.02, Math.min(1, (r - b.lo) / (b.hi - b.lo)));
  const vd = verdict('rating', r), L = Math.PI * 80;
  return `<div class="hl-gauge">
    <svg viewBox="0 0 200 110" aria-hidden="true">
      <path d="M10 104 A90 90 0 0 1 190 104 Z" class="hl-disk"/>
      <path d="M14 104 A86 86 0 0 1 186 104" fill="none" stroke="rgba(255,255,255,.08)" stroke-width="7"/>
      <path d="M20 104 A80 80 0 0 1 180 104" fill="none" class="hl-arc ${vd}" stroke-width="7" stroke-linecap="round"
        stroke-dasharray="${L}" stroke-dashoffset="${L * (1 - frac)}" pathLength="${L}" style="--L:${L}"/>
    </svg>
    <div class="hl-gtxt"><span class="hl-vd2 ${vd}">${VLBL[vd]}</span><b data-cnt="${r}" data-d="2">${n2(r)}</b><span class="hl-glbl">RATING 2.0</span></div>
  </div>`;
}
function xStat(l, v, sub) {
  return `<div class="hl-x"><b>${v}</b><span>${l}</span>${sub ? `<small>${sub}</small>` : ''}</div>`;
}
function animateHeadline(root) {
  const card = root.querySelector('.hl-card'); if (!card) return;
  if (window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  card.classList.add('hl-anim');
  const els = card.querySelectorAll('[data-cnt]'), t0 = performance.now(), D = 900;
  const ease = t => 1 - Math.pow(1 - t, 3);
  const tick = now => {
    const t = Math.min(1, (now - t0) / D);
    els.forEach(el => { el.textContent = (+el.dataset.cnt * ease(t)).toFixed(+el.dataset.d); });
    if (t < 1) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
function sideKd(s) { return s && s.rounds ? (s.deaths ? s.kills / s.deaths : s.kills) : null; }

function headlineBlock(rep) {
  const h = rep.headline, u = h.utility, R = h.rounds || 1;
  const mk = Object.entries(h.multi_kills || {}).reduce((a, [k, v]) => a + (+k >= 2 ? v : 0), 0);
  const dpr = h.deaths / R, multi = 100 * mk / R;
  const tKd = sideKd(h.by_side.t), ctKd = sideKd(h.by_side.ct);
  const name = rep.generated_for.name;
  const initials = String(name || '?').replace(/[^\p{L}\p{N}]/gu, '').slice(0, 2).toUpperCase() || '?';

  const parts = Object.entries(h.ai_score_parts || {}).map(
    ([k, v]) => `<span><b>${esc(k)}</b> ${Math.round(v)}</span>`).join('');

  return `<section class="section">
    <div class="hl-card">
      <div class="hl-player">
        <div class="hl-badges"><span class="hl-place">#${h.rank_in_match}</span>
          <span class="hl-roleic" title="${esc(rep.style.role_label)}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none"/><path d="M12 2v5M12 17v5M2 12h5M17 12h5"/></svg></span></div>
        <div class="hl-photo" aria-hidden="true">
          <svg viewBox="0 0 280 320" preserveAspectRatio="xMidYMax meet">
            <defs>
              <radialGradient id="hlSpot" cx="50%" cy="38%" r="55%"><stop offset="0" stop-color="#5d7088" stop-opacity=".55"/><stop offset="1" stop-color="#5d7088" stop-opacity="0"/></radialGradient>
              <linearGradient id="hlBody" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#56677d"/><stop offset="1" stop-color="#2b3540"/></linearGradient>
            </defs>
            <path d="M40 320c4-62 40-96 100-96s96 34 100 96z" fill="url(#hlBody)"/>
            <path d="M118 196h44v34c-10 10-34 10-44 0z" fill="#3e4b5a"/>
            <ellipse cx="140" cy="150" rx="46" ry="54" fill="url(#hlBody)"/>
            <path d="M40 320c4-62 40-96 100-96s96 34 100 96" fill="none" stroke="rgba(255,255,255,.18)" stroke-width="1.5"/>
            <ellipse cx="140" cy="150" rx="46" ry="54" fill="none" stroke="rgba(255,255,255,.16)" stroke-width="1.5"/>
            <text x="140" y="292" text-anchor="middle" class="hl-ini">${esc(initials)}</text>
          </svg>
        </div>
        <div class="hl-pname">${esc(name)}</div>
        <div class="hl-psub">${esc(rep.style.role_label)} • ${esc(rep.match.map)}</div>
        <span class="hl-pbtn">Оценка ${h.ai_score}</span>
      </div>
      <div class="hl-main">
        <div class="hl-meta"><span>${rep.match.rounds} ${plural(rep.match.rounds,'раунд','раунда','раундов')}</span>
          <span>Счёт ${rep.match.score.won}:${rep.match.score.lost}</span>
          <span>${h.rank_in_match}-е место из ${rep.match.players.length}</span></div>
        <div class="hl-top">
          <div class="hl-side t"><b ${tKd == null ? '' : `data-cnt="${tKd}" data-d="2"`}>${tKd == null ? '—' : n2(tKd)}</b><span>T K/D</span></div>
          <div class="hl-side ct"><b ${ctKd == null ? '' : `data-cnt="${ctKd}" data-d="2"`}>${ctKd == null ? '—' : n2(ctKd)}</b><span>CT K/D</span></div>
          ${ratingGauge(h.rating)}
        </div>
        <div class="hl-grid">
          ${hStat('hs', 'HEADSHOT', h.hs_percent, n1(h.hs_percent), '%')}
          ${hStat('dpr', 'DPR', dpr, n2(dpr))}
          ${hStat('kast', 'KAST', h.kast, n1(h.kast), '%')}
          ${hStat('multi', 'MULTI-KILL', multi, n1(multi), '%')}
          ${hStat('adr', 'ADR', h.adr, n1(h.adr))}
          ${hStat('kpr', 'KPR', h.kpr, n2(h.kpr))}
        </div>
        <div class="hl-extra">
          ${xStat('K–D–A', `${h.kills}–${h.deaths}–${h.assists}`, `${h.rounds} ${plural(h.rounds,'раунд','раунда','раундов')}`)}
          ${xStat('KD', n2(h.kd), `${h.kills} / ${h.deaths}`)}
          ${xStat('KDA', n2(h.kda), `${h.assists} ${plural(h.assists,'ассист','ассиста','ассистов')}`)}
          ${xStat('УРОН', h.damage, h.hs_percent == null ? '' : `${h.kills ? Math.round(h.hs_percent*h.kills/100) : 0} в голову`)}
          ${xStat('УТИЛИТА', n2(u.per_round), `${u.thrown} ${plural(u.thrown,'граната','гранаты','гранат')} · ${u.util_damage} урона`)}
          ${xStat('ОТКРЫТИЯ', `${h.opening.kills}–${h.opening.deaths}`, h.accuracy != null ? `точность ${h.accuracy}%` : '')}
        </div>
      </div>
    </div>

    ${h.missing.length ? `<div class="banner banner-bad" style="margin-top:16px">
      <span class="banner-icon">!</span><div>
      ${h.missing.map(x => `<div>${esc(x)}</div>`).join('')}</div></div>` : ''}

    <details class="raw" style="margin-top:14px">
      <summary>Откуда взялись эти числа</summary>
      <div class="small muted" style="padding:8px 0 4px">
        <p>${esc(h.ai_score_explain)}</p>
        <div class="meter-components" style="margin-bottom:10px">${parts}</div>
        <p>${esc(h.rating_explain)}</p>
        <p>Границы GOOD, OKAY и POOR примерные.</p>
        <dl class="kv">
          <dt>K–D–A</dt><dd>${h.kills}–${h.deaths}–${h.assists}</dd>
          <dt>За T</dt><dd>${h.by_side.t.kills}–${h.by_side.t.deaths} за ${h.by_side.t.rounds}</dd>
          <dt>За CT</dt><dd>${h.by_side.ct.kills}–${h.by_side.ct.deaths} за ${h.by_side.ct.rounds}</dd>
          <dt>Открывающие дуэли</dt><dd>${h.opening.kills} выиграно, ${h.opening.deaths} проиграно</dd>
          <dt>Размены</dt><dd>${h.trades.traded_deaths} смертей разменяно, ${h.trades.untraded_deaths} нет</dd>
          <dt>Точность</dt><dd>${h.accuracy != null ? h.accuracy + '% (' + h.hits + ' из ' + h.shots + ')' : 'нет данных'}</dd>
          <dt>Гранаты</dt><dd>${u.thrown} · ${u.util_damage} урона</dd>
        </dl>
      </div>
    </details>
  </section>`;
}

function deathsBlock(rep) {
  if (!rep.deaths.length) {
    return `<section class="section"><h2>Разбор смертей</h2>
      <div class="card"><p class="muted" style="margin:0">
      За весь матч ты не умер ни разу, разбирать нечего.</p></div></section>`;
  }
  const items = rep.deaths.map(d => {
    const primary = d.causes[0];
    const sev = primary ? primary.severity : 1;
    const meta = [
      `раунд ${d.round}`,
      d.time_in_round != null ? `${n1(d.time_in_round)} с` : null,
      d.victim_place ? esc(d.victim_place) : null,
      d.distance != null ? `${i0(d.distance)} юнитов` : null,
      d.headshot ? 'в голову' : null,
    ].filter(Boolean).join(' · ');

    const causes = d.causes.map(c => `
      <div class="cause sev${c.severity}">
        <div class="cause-title">
          <span class="tag sev-${c.severity}">${esc(c.title)}</span>
        </div>
        <div class="cause-explain">${esc(c.explain)}</div>
        <div class="cause-advice"><b>Что делать:</b> ${esc(c.advice)}</div>
        <div class="cause-facts">
          ${c.facts.map(f => `<span class="tag tiny">${esc(f)}</span>`).join('')}
        </div>
      </div>`).join('');

    const facts = `<dl class="kv" style="margin-top:6px">
      <dt>Убил</dt><dd>${esc(d.killer_name)} · ${esc(d.weapon_display)}</dd>
      ${d.killer_place ? `<dt>Откуда</dt><dd>${esc(d.killer_place)}</dd>` : ''}
      ${d.hp_before != null ? `<dt>HP до дуэли</dt><dd>${d.hp_before}</dd>` : ''}
      ${d.teammates_alive != null ? `<dt>Союзников живо</dt><dd>${d.teammates_alive}</dd>` : ''}
      ${d.nearest_teammate != null ? `<dt>Ближайший союзник</dt><dd>${i0(d.nearest_teammate)} юнитов</dd>` : ''}
      ${d.enemies_alive != null ? `<dt>Соперников живо</dt><dd>${d.enemies_alive}${d.enemies_within != null ? ` (рядом ${d.enemies_within})` : ''}</dd>` : ''}
      ${d.speed_at_death != null ? `<dt>Скорость</dt><dd>${i0(d.speed_at_death)} юнитов/с</dd>` : ''}
      <dt>Выстрелов в дуэли</dt><dd>${d.shots_in_duel}</dd>
      <dt>Гранат в раунде</dt><dd>${d.util_thrown_this_round != null ? d.util_thrown_this_round : '—'}</dd>
      <dt>Разменяли</dt><dd>${d.traded === true ? 'да' : d.traded === false ? 'нет' : '—'}</dd>
      ${d.opening_death ? `<dt>Открытие раунда</dt><dd>да</dd>` : ''}
      ${d.was_flashed ? `<dt>Ослеплён</dt><dd>${n1(d.flash_seconds)} с оставалось</dd>` : ''}
      ${d.thru_smoke ? `<dt>Через дым</dt><dd>да</dd>` : ''}
      ${d.in_molotov ? `<dt>В огне</dt><dd>да</dd>` : ''}
    </dl>`;

    return `<div class="death" data-idx="${d.index}">
      <button class="death-head" type="button">
        <span class="death-no num">${d.index}</span>
        <span class="death-main">
          <span class="death-title">${esc(primary ? primary.title : 'Ровная дуэль')}</span>
          <span class="death-meta">${meta}</span>
        </span>
        <span class="tag sev-${sev}">${sev === 3 ? 'важно' : sev === 2 ? 'заметно' : 'мелочь'}</span>
        <span class="death-chev">▾</span>
      </button>
      <div class="death-body">
        <div class="death-layout">
          <div class="death-text">
            ${causes || `<p class="muted">${esc(d.summary)}</p>
              <div class="cause-advice">${esc(d.advice)}</div>`}
            <details class="raw"><summary>Факты момента</summary>${facts}</details>
          </div>
          <div class="death-radar-wrap">
            <div class="radar-box">
              <div class="radar-view">
                <canvas class="death-radar" data-idx="${d.index}"></canvas>
                <div class="radar-tooltip"></div>
                <div class="radar-tools">
                  <button class="rtool" data-act="zoom" type="button">Приблизить</button>
                  <button class="rtool" data-act="full" type="button">Вся карта</button>
                  <span class="rtool-levels" hidden>
                    <button class="rtool" data-act="upper" type="button">Верх</button>
                    <button class="rtool" data-act="lower" type="button">Низ</button>
                  </span>
                </div>
              </div>
              <div class="radar-roster"></div>
              ${rep.replay ? `<div class="clip-bar">
                <button class="btn btn-ghost clip-play" type="button">▶ Играть</button>
                <div class="clip-track">
                  <input type="range" class="scrub clip-scrub" min="0" max="1000" value="1000" step="1" aria-label="Время">
                  <span class="clip-death" title="Момент смерти"></span>
                </div>
                <span class="small num clip-label">смерть</span>
                <select class="btn btn-ghost clip-speed" aria-label="Скорость">
                  <option value="0.25">0.25×</option>
                  <option value="0.5">0.5×</option>
                  <option value="1" selected>1×</option>
                  <option value="2">2×</option>
                </select>
              </div>` : ''}
            </div>
            ${radarLegend()}
          </div>
        </div>
      </div>
    </div>`;
  }).join('');

  return `<section class="section">
    <h2>Разбор смертей</h2>
    <p class="section-sub">
      ${rep.deaths.length} ${plural(rep.deaths.length,'смерть','смерти','смертей')}.
      Для каждой указана причина и что с ней делать.
      Нажми на строку, чтобы открыть разбор и радар.
    </p>
    <div class="death-list">${items}</div>
  </section>`;
}

function radarLegend() {
  return `<div class="radar-legend radar-hint">
    <span>Колесо мыши: приблизить. Перетаскивание: сдвинуть карту. Двойной клик: вся карта</span>
  </div>`;
}

/* Фото игрока берётся из папки players/<ник>.webp рядом с сайтом.
   Если файла нет, показывается монограмма. */
function proPortrait(nick) {
  const slug = String(nick || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  const initials = String(nick || '?').replace(/[^A-Za-z0-9]/g, '').slice(0, 2).toUpperCase() || '?';
  return `<div class="pro-photo">
    <img src="${esc(PLAYERS_BASE + slug)}.webp" alt="${esc(nick)}" loading="lazy">
    <span class="pro-mono">${esc(initials)}</span>
  </div>`;
}

function styleBlock(rep) {
  const s = rep.style;
  return `<section class="section">
    <h2>На кого ты похож по стилю</h2>
    <p class="section-sub">
      Сначала по данным матча определяется роль, потом похожий стиль
      среди игроков этой роли. Уровень игры не сравнивается.
    </p>
    <div class="card card-pad-lg">
      <div style="display:flex;gap:10px;flex-wrap:wrap;margin-bottom:14px">
        <span class="tag tag-accent">${esc(s.role_label)}</span>
      </div>
      <div class="pro-card">
        ${proPortrait(s.player)}
        <div class="pro-main">
          <div class="pro-kicker">${s.strong === false ? 'Явного сходства пока нет · ближе всего' : 'Твой стиль похож на'}</div>
          <h3 class="pro-name">${esc(s.player)}</h3>
          <div class="pro-arch">${esc(s.archetype)} · совпадение ${s.similarity}%</div>
          <a class="pro-link" href="https://www.hltv.org/search?query=${encodeURIComponent(s.player)}" target="_blank" rel="noopener">Профиль на HLTV ↗</a>
        </div>
      </div>
      <p class="muted" style="max-width:70ch;margin-top:14px">${esc(s.summary)}</p>

      <div class="grid grid-2" style="margin-top:18px">
        <div>
          <h4 style="color:var(--good)">Что совпало</h4>
          ${s.matched.length
            ? `<ul style="margin:0;padding-left:18px;color:var(--ink-2);font-size:14px">
                ${s.matched.map(x => `<li>${esc(x)}</li>`).join('')}</ul>`
            : '<p class="muted small">Ни по одной оси совпадения нет.</p>'}
        </div>
        <div>
          <h4 style="color:var(--warn)">Что не совпало</h4>
          ${s.not_matched.length
            ? `<ul style="margin:0;padding-left:18px;color:var(--ink-2);font-size:14px">
                ${s.not_matched.map(x => `<li>${esc(x)}</li>`).join('')}</ul>`
            : '<p class="muted small">Расхождений нет.</p>'}
        </div>
      </div>

      <div class="banner" style="margin-top:18px">
        <span class="banner-icon">⚖</span><div class="small">${esc(s.disclaimer)}</div>
      </div>

      <details class="raw" style="margin-top:12px">
        <summary>Почему роль определена именно так</summary>
        <ul style="margin:8px 0 0;padding-left:18px;color:var(--ink-2);font-size:13px">
          ${s.role_evidence.map(x => `<li>${esc(x)}</li>`).join('')}
        </ul>
      </details>
    </div>
    ${rep.generated_for.role_note ? `
      <div class="banner banner-accent" style="margin-top:14px">
        <span class="banner-icon">◆</span><div>${esc(rep.generated_for.role_note)}</div>
      </div>` : ''}
  </section>`;
}

function overviewBlock(rep) {
  return `<section class="section">
    <h2>Краткий обзор матча</h2>
    <div class="card card-pad-lg">
      <p style="font-size:16px;line-height:1.7;margin:0">${esc(rep.overview)}</p>
      ${rep.strengths.length ? `
        <hr class="divider">
        <h4>Что у тебя уже работает</h4>
        <ul style="margin:0;padding-left:18px;color:var(--ink-2)">
          ${rep.strengths.map(x => `<li>${esc(x)}</li>`).join('')}
        </ul>` : ''}
    </div>
  </section>`;
}

function tipsBlock(rep) {
  return `<section class="section">
    <h2>Советы на следующие игры</h2>
    <p class="section-sub">
      Сверху ошибки, которые стоили больше всего смертей.
    </p>
    <div class="grid" style="gap:14px">
      ${rep.tips.map((t, i) => `
        <div class="card">
          <div class="card-head">
            <span class="death-no num">${i + 1}</span>
            <h3 style="font-size:17px">${esc(t.title)}</h3>
          </div>
          <p style="color:var(--ink-2)">${esc(t.body)}</p>
          <div class="cause-advice"><b>Как тренировать:</b> ${esc(t.drill)}</div>
          <div class="cause-facts"><span class="tag tiny">основание: ${esc(t.basis)}</span></div>
        </div>`).join('')}
    </div>
  </section>`;
}

function ratingsBlock(rep) {
  const items = rep.ratings.map(r => {
    if (!r.available) {
      return `<div class="meter">
        <div class="meter-head">
          <span class="meter-name">${esc(r.label)}</span>
          <span class="meter-val na">нет данных</span>
        </div>
        <div class="meter-track empty"></div>
        <div class="meter-note">${esc(r.reason)}</div>
      </div>`;
    }
    return `<div class="meter">
      <div class="meter-head">
        <span class="meter-name">${esc(r.label)}</span>
        <span class="meter-val num">${r.value}<span class="dim" style="font-size:13px">/100</span></span>
      </div>
      <div class="meter-track"><div class="meter-fill" style="width:${r.value}%"></div></div>
      <div class="meter-components">
        ${r.components.map(([k, v]) => `<span><b>${esc(k)}:</b> ${esc(v)}</span>`).join('')}
      </div>
      <div class="meter-note">${esc(r.comment)}</div>
    </div>`;
  }).join('');

  return `<section class="section">
    <h2>Оценки по характеристикам</h2>
    <p class="section-sub">
      Оценки от 0 до 100. Под каждой видно, из чего она сложилась.
      Если в демке не хватает данных, вместо оценки написано «нет данных».
    </p>
    <div class="card card-pad-lg">${items}</div>
  </section>`;
}

function inspirationBlock(rep) {
  const ins = rep.inspiration;
  const g = ins.goal;
  return `<section class="section">
    <div class="card card-pad-lg" style="background:
      radial-gradient(90% 120% at 12% 0%, #f0a92b14, transparent 60%), var(--surface-1)">
      <h2 style="margin-bottom:14px">${esc(ins.headline)}</h2>
      ${ins.lines.map(l => `<p style="font-size:16px;line-height:1.7;color:var(--ink-2)">${esc(l)}</p>`).join('')}
      <div class="stat-row" style="margin-top:8px">
        ${statTile('Сейчас', g.current, esc(g.metric))}
        ${statTile('Цель', g.target, esc(g.gap))}
        ${ins.best_round ? statTile('Лучший раунд', '№' + ins.best_round.number,
            `${ins.best_round.kills} ${plural(ins.best_round.kills,'убийство','убийства','убийств')} · ${ins.best_round.damage} урона`) : ''}
      </div>
    </div>
  </section>`;
}

/* Карта утилиты: куда прилетают гранаты — твои и соперника.
   Точки берутся из событий детонации, ничего не досчитывается. */
function utilityBlock(rep) {
  if (!rep.map.calib && !rep.map.image_url) return '';
  const g = (rep.events && rep.events.grenades) || [];
  if (!g.length) return '';
  const mine = g.filter(x => x.by_target).length;
  const kinds = ['smoke', 'flash', 'he', 'molotov'];
  const label = { smoke: 'Дымы', flash: 'Флешки', he: 'HE', molotov: 'Молотовы' };
  const counts = kinds.map(k => `${label[k]}: ${g.filter(x => x.by_target && x.kind === k).length}`).join(' · ');

  return `<section class="section">
    <h2>Куда прилетают гранаты</h2>
    <p class="section-sub">
      Где взорвались гранаты за весь матч: твои и соперника.
    </p>
    <div class="radar-box radar-wide">
      <div class="radar-view">
        <canvas id="util-canvas"></canvas>
        <div class="radar-tooltip" id="util-tooltip"></div>
        <div class="radar-tools">
          <button class="rtool on" data-util="mine" type="button">Твоя утилита</button>
          <button class="rtool" data-util="foe" type="button">Соперника</button>
          <button class="rtool" data-util="all" type="button">Вся</button>
        </div>
      </div>
      <div class="radar-legend">
        <span class="legend-item"><span class="legend-swatch smoke"></span>Дым</span>
        <span class="legend-item"><span class="legend-swatch fire"></span>Молотов</span>
        <span class="legend-item"><span class="legend-swatch flash"></span>Флешка</span>
        <span class="legend-item"><span class="legend-swatch he"></span>HE</span>
        <span class="legend-item dim" id="util-counts">${esc(counts)} · всего твоих ${mine}</span>
      </div>
    </div>
  </section>`;
}

/* Тренажёр колаутов: на карте зажигается точка, игрок выбирает её название.
   Зоны и точки взяты из этого же матча, поэтому тренируются именно те места,
   где ты реально играл. */
function positionsBlock(rep) {
  const cl = (rep.map && rep.map.callouts) || [];
  if (cl.length < 4) return '';
  return `<section class="section" id="positions">
    <h2>Выучить позиции</h2>
    <p class="section-sub">
      ${cl.length} ${plural(cl.length, 'зона', 'зоны', 'зон')} с карты этого матча.
      Названия как в игре, их можно сразу использовать в колаутах.
      На карте загорается точка, выбери её название.
    </p>
    <div class="radar-box radar-wide">
      <div class="radar-view">
        <canvas id="pos-canvas"></canvas>
        <div class="radar-tooltip" id="pos-tooltip"></div>
        <div class="radar-tools">
          <button class="rtool on" data-pos="quiz" type="button">Тренировка</button>
          <button class="rtool" data-pos="map" type="button">Все зоны</button>
        </div>
      </div>
      <div class="quiz-bar">
        <div class="quiz-q" id="pos-question">Где это место?</div>
        <div class="quiz-opts" id="pos-options"></div>
        <div class="quiz-score">
          <span id="pos-score">0 из 0</span>
          <button class="btn btn-ghost" id="pos-skip" type="button">Другая точка</button>
        </div>
      </div>
    </div>
  </section>`;
}

/* Урок: теория и практика под конкретные слабые места этого матча. */
const LESSONS = {
  positioning: {
    title: 'Позиция',
    theory: [
      'Дуэль в CS2 чаще всего выигрывает тот, кто первым увидел соперника. Если тебя видно с двух сторон или ты смотришь не в тот угол, аим уже не поможет.',
      'Хорошая позиция закрывает три вещи: тыл, число одновременных углов и дистанцию. Тыл закрывает стена или напарник. Углов должно быть столько, сколько ты успеваешь проверить, обычно один, максимум два. Дистанция выбирается под твоё оружие: с винтовкой невыгодно открывать длинную линию против AWP.',
      'Перед тем как встать на точку, ответь себе: откуда сюда могут прийти и что я увижу первым. Если не знаешь, ищи другую позицию.',
    ],
    practice: [
      'Зайди в оффлайн на карту матча и встань на пять своих обычных позиций. На каждой посчитай вслух, сколько углов тебя видят одновременно.',
      'Для каждой позиции найди вариант на шаг глубже или на шаг в сторону, где углов меньше. Запомни этот вариант как основной.',
      'Пробеги маршруты обхода, которыми к тебе приходят со спины. Запомни, какой звук слышно с каждого из них.',
      'В следующем матче не вставай на точку, если не знаешь, кто закрывает тебе тыл.',
    ],
    check: 'В следующем разборе смотри на оценку позиционирования и на долю смертей от невидимого соперника. Она должна упасть.',
  },
  movement: {
    title: 'Остановка перед выстрелом',
    theory: [
      'В CS2 разброс первой пули зависит от скорости. Пока ты быстрее примерно трети максимальной скорости оружия, пули уходят куда угодно, и это не зависит от того, как точно наведён прицел.',
      'Остановиться помогает контр-стрейф: на мгновение нажми клавишу в противоположную сторону и только потом стреляй. Это занимает меньше десятой секунды.',
      'Ещё мажут сразу после прыжка или спуска: после приземления тоже нужно остановиться.',
    ],
    practice: [
      'Оффлайн, карта для аима: 50 повторов A-стоп-выстрел и 50 повторов D-стоп-выстрел по статичной цели, только одиночные выстрелы.',
      'Те же 100 повторов, но по цели, которая появляется в случайном месте: сначала стоп, потом выстрел.',
      'Очередь из пяти пуль после полной остановки. Смотри, насколько кучно ложатся пули.',
      'В матче первые два раунда сознательно стреляй только с полного стопа, даже если кажется, что не успеваешь.',
    ],
    check: 'В разборе следующего матча смотри на мувмент и на долю точных выстрелов по скорости. Цель: выше 80%.',
  },
  aim: {
    title: 'Прицел на уровне головы',
    theory: [
      'Чаще всего промахиваются, потому что прицел стоял не там, где появился соперник. Если держать прицел на уровне головы и на линии выхода, в дуэли останется довести его на пару градусов.',
      'Первая пуля винтовки точная, если ты стоишь. Поэтому выгодно стрелять одиночными на дальней дистанции и очередями только вблизи.',
      'Процент в голову растёт, когда прицел всё время на уровне головы, в том числе на ходу.',
    ],
    practice: [
      'Оффлайн: пройди свой обычный маршрут за T и за CT, держа прицел на уровне головы. Каждые несколько шагов останавливайся и проверяй, куда он смотрит.',
      '100 одиночных выстрелов по голове статичной цели с дистанции 15–20 метров.',
      'Префайр-пробежка: заходи на площадку и стреляй в стандартные углы до того, как увидишь соперника.',
      'Разбор: сравни свой процент в голову до и после недели такой практики.',
    ],
    check: 'В следующем разборе смотри на аим и процент в голову.',
  },
  reaction: {
    title: 'Реакция',
    theory: [
      'В отчёте реакция считается как время от первого выстрела до убийства и время ответа на полученный урон. Если она медленная, обычно соперник начинал дуэль первым.',
      'Помогает знать, где может появиться соперник, и заранее смотреть туда.',
      'Слушай шаги, перезарядку и звук гранат: они дают секунду форы.',
    ],
    practice: [
      'Оффлайн с ботами: 20 выходов на площадку, каждый раз с заранее наведённым прицелом на самый вероятный угол.',
      'Тренировка на звук: попроси напарника ходить по карте и определяй по слуху, где он.',
      'В матче: перед каждым выходом называй вслух угол, который проверяешь первым.',
    ],
    check: 'Смотри на реакцию и на долю смертей без ответного выстрела.',
  },
  gamesense: {
    title: 'Чтение игры',
    theory: [
      'Следи, сколько соперников живо, сколько у них денег, где они были в прошлом раунде и сколько осталось времени.',
      'Пользу в раунде считает KAST: фраг, ассист, выживание или размен. Если ничего из этого нет, раунд прошёл впустую.',
      'Не бери дуэли, которые не нужны команде. Иногда информация и время важнее фрага.',
    ],
    practice: [
      'Перед каждым раундом называй план вслух одной фразой: что делаем и кто заходит первым.',
      'После каждого своего фрага говори команде, сколько соперников осталось.',
      'В следующем матче сознательно сыграй два раунда на время и на размен, без попыток открыть дуэль.',
    ],
    check: 'Смотри на чтение игры и KAST.',
  },
  economy: {
    title: 'Экономика',
    theory: [
      'В эко-раунде полная закупка соперника почти всегда сильнее. Не отдавай дорогое оружие в проигранном раунде и не покупайся наполовину.',
      'Если сохранишь винтовку, через раунд у команды будет полная закупка. Если умрёшь с ней, она достанется сопернику.',
      'Форс-бай имеет смысл, когда он общий: пять пистолетов с бронёй лучше, чем один купивший AWP.',
    ],
    practice: [
      'Перед закупкой считай вслух, что будет у команды в следующем раунде при победе и при поражении.',
      'В проигранных по числу раундах уходи и сохраняй оружие, даже если хочется забрать фраг.',
      'Договорись с командой о правиле: покупаем только всей командой.',
    ],
    check: 'Смотри на экономику и на число раундов с деньгами без закупки.',
  },
  utility: {
    title: 'Утилита',
    theory: [
      'Флешка перед выходом сильно помогает в дуэли: ослеплённый соперник не стреляет в ответ.',
      'Смок закрывает линию и целый угол. Молотов выгоняет с позиции без дуэли.',
      'К концу раунда гранат в инвентаре остаться не должно.',
    ],
    practice: [
      'Выучи по три раскидки на карту: флешка на выход, смок на главную линию, молотов в стандартный угол.',
      'Оффлайн с включённой траекторией гранат: по 10 повторов каждой раскидки, пока не станет попадать без раздумий.',
      'В матче бросай флешку до выхода, а не после первого контакта.',
    ],
    check: 'Смотри на число гранат за раунд и на оценку флешек в ленте решений.',
  },
};

function lessonBlock(rep) {
  // Уроки выбираются по слабым оценкам и по самым частым причинам смертей
  const picks = [];
  const ratings = (rep.ratings || []).filter(r => r.available && r.value != null)
    .slice().sort((a, b) => a.value - b.value);
  for (const r of ratings) {
    if (LESSONS[r.key] && picks.length < 2) {
      picks.push({ key: r.key, reason: `оценка ${r.label.toLowerCase()}: ${r.value} из 100` });
    }
  }
  const counts = {};
  for (const d of (rep.deaths || [])) {
    for (const c of d.causes) counts[c.id] = (counts[c.id] || 0) + 1;
  }
  const byCause = [
    ['no_utility', 'utility'], ['moving', 'movement'], ['from_behind', 'positioning'],
    ['from_side', 'positioning'], ['isolated', 'positioning'], ['crossfire', 'positioning'],
    ['no_return_fire', 'reaction'], ['should_save', 'economy'], ['eco_range', 'economy'],
  ];
  byCause.sort((a, b) => (counts[b[0]] || 0) - (counts[a[0]] || 0));
  for (const [cause, key] of byCause) {
    if ((counts[cause] || 0) >= 2 && !picks.some(p => p.key === key) && picks.length < 3) {
      picks.push({ key, reason: `${counts[cause]} ${plural(counts[cause], 'смерть', 'смерти', 'смертей')} по этой причине` });
    }
  }
  if (!picks.length) picks.push({ key: 'aim', reason: 'с этого стоит начать' });

  const cards = picks.map((p, i) => {
    const L = LESSONS[p.key];
    return `<article class="lesson" data-lesson="${p.key}">
      <div class="lesson-head">
        <span class="lesson-no num">${i + 1}</span>
        <div>
          <h3>${esc(L.title)}</h3>
          <div class="lesson-why">${esc(p.reason)}</div>
        </div>
      </div>
      <div class="lesson-body">
        <div class="lesson-part">
          <h4>Теория</h4>
          ${L.theory.map(t => `<p>${esc(t)}</p>`).join('')}
        </div>
        <div class="lesson-part">
          <h4>Практика</h4>
          <ol class="drill">
            ${L.practice.map((t, j) => `<li>
              <label><input type="checkbox" data-drill="${p.key}:${j}"> <span>${esc(t)}</span></label>
            </li>`).join('')}
          </ol>
          <div class="lesson-check"><b>Как проверить:</b> ${esc(L.check)}</div>
        </div>
      </div>
    </article>`;
  }).join('');

  return `<section class="section" id="lesson">
    <h2>Урок</h2>
    <p class="section-sub">
      ${picks.length === 1 ? 'Один урок' : `${picks.length} урока`} по тому, что мешало в этом матче.
      Сначала теория, потом практика. Отметки сохраняются в браузере.
    </p>
    <div class="lessons">${cards}</div>
  </section>`;
}

function replayBlock(rep) {
  if (!rep.replay) {
    return `<section class="section">
      <h2>Радар всей игры</h2>
      <div class="banner banner-bad"><span class="banner-icon">!</span><div>
      В этой демке нет позиций игроков, поэтому реплея нет.
      Остальной отчёт построен на событиях матча.</div></div>
    </section>`;
  }
  const rounds = rep.match.rounds_detail.map(r =>
    `<button class="round-pill ${r.won ? 'won' : ''}" data-round="${r.number}"
      title="Раунд ${r.number}: ${r.won ? 'выигран' : 'проигран'}${r.my_side === 3 ? ', за CT' : r.my_side === 2 ? ', за T' : ''}">${r.number}</button>`).join('');

  return `<section class="section">
    <h2>Радар всей игры</h2>
    <p class="section-sub">
      Весь матч: перематывай и переключай раунды.
    </p>
    <div class="radar-box radar-wide">
      <div class="radar-view">
        <canvas id="replay-canvas"></canvas>
        <div class="radar-tooltip" id="replay-tooltip"></div>
        <div class="radar-tools">
          <button class="rtool" id="rp-full" type="button">Вся карта</button>
          <span class="rtool-levels" id="rp-levels" hidden>
            <button class="rtool" data-lvl="upper" type="button">Верх</button>
            <button class="rtool" data-lvl="lower" type="button">Низ</button>
          </span>
        </div>
      </div>
      <div class="radar-roster"></div>
      <div class="player-bar">
        <button class="btn btn-ghost" id="rp-play">▶ Играть</button>
        <input type="range" class="scrub" id="rp-scrub" min="0" value="0">
        <span class="small muted num" id="rp-label" style="min-width:130px"></span>
        <select class="btn btn-ghost" id="rp-speed" style="padding:7px 10px">
          <option value="0.5">0.5×</option>
          <option value="1" selected>1×</option>
          <option value="2">2×</option>
          <option value="4">4×</option>
        </select>
      </div>
      <div class="player-bar"><div class="round-pills">${rounds}</div></div>
    </div>
    <div class="radar-wide">${radarLegend()}</div>
  </section>`;
}

function upsellBlock(rep) {
  if (SUBSCRIBED) return '';
  return `<section class="section">
    <div class="upsell">
      <h2>Разбирай каждый матч</h2>
      <p>
        С подпиской разборы без ограничений, показатели по всем матчам
        рядом, разбор по отдельной карте и план тренировок на неделю.
      </p>
      <a class="btn btn-primary btn-lg" href="${esc(PRICING_URL)}">Посмотреть тарифы</a>
    </div>
  </section>`;
}

function diagnosticsBlock(rep) {
  const d = rep.match.diagnostics || {};
  const w = rep.match.warnings || [];
  return `<section class="section">
    <details class="raw">
      <summary>Технические данные</summary>
      <div class="card" style="margin-top:10px">
        <dl class="kv">
          <dt>Парсер</dt><dd>${esc(rep.match.source)}</dd>
          <dt>Тикрейт</dt><dd>${rep.match.tickrate}</dd>
          <dt>Карта радара</dt><dd>${esc(rep.map.source || '—')}</dd>
          <dt>Ссылки на игроков</dt><dd>${esc((d.resolver || {}).chosen || '—')}
            (жертв опознано ${pct(((d.resolver || {}).victim_rate || 0) * 100)})</dd>
          <dt>Стороны</dt><dd>${esc(d.side_method || '—')}</dd>
          <dt>Разминка</dt><dd>отрезано раундов: ${d.warmup_rounds_dropped != null ? d.warmup_rounds_dropped : '—'}</dd>
          ${d.entities ? `<dt>Сущности</dt><dd>${d.entities.packets} пакетов,
            ошибок ${d.entities.decode_errors}, снимков ${d.entities.snapshots}</dd>` : ''}
          <dt>Доступные данные</dt><dd>${Object.entries(rep.match.capabilities || {})
            .map(([k, v]) => `${k}: ${v ? 'да' : 'нет'}`).join(', ')}</dd>
        </dl>
        ${w.length ? `<hr class="divider"><b>Замечания парсера</b>
          <ul style="color:var(--ink-2);font-size:13px">
          ${w.map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
      </div>
    </details>
  </section>`;
}

/* --- сборка --------------------------------------------------------------- */
/* Номера игроков: одна нумерация на весь отчёт. Команда, начавшая за CT,
   получает 1-5, начавшая за T — 6-10, внутри команды по алфавиту. */
let NUMBERS = null;
function playerNumbers(rep) {
  if (NUMBERS) return NUMBERS;
  const side = new Map(), names = new Map();
  if (rep.replay) {
    const pl = rep.replay.players;
    const r1 = rep.match.rounds_detail[0];
    const t0 = r1 ? (r1.freeze_end || r1.start) : 0;
    pl.forEach(p => names.set(p.steamid, p.name));
    for (const row of rep.replay.frames) {
      if (row[0] < t0) continue;
      pl.forEach((p, i) => {
        if (!side.has(p.steamid) && row[1 + i * 3] !== -32768) side.set(p.steamid, row[3 + i * 3] & 3);
      });
      if (side.size >= pl.length) break;
    }
  }
  for (const d of rep.deaths || []) {
    for (const p of (d.radar && d.radar.players) || []) {
      if (!names.has(p.steamid)) names.set(p.steamid, p.name);
    }
  }
  const all = [...names.keys()];
  const key = sid => (side.get(sid) === 3 ? 0 : side.get(sid) === 2 ? 1 : 2);
  all.sort((a, b) => key(a) - key(b) || String(names.get(a)).localeCompare(String(names.get(b)), 'ru'));
  NUMBERS = new Map(all.map((sid, i) => [sid, i + 1]));
  return NUMBERS;
}

// Список «номер — игрок» под радаром, по сторонам текущего момента
function bindRoster(radar, box) {
  const el = box && box.querySelector('.radar-roster');
  if (!el) return;
  const R = root.DemoRadar;
  let sig = '', last = null;
  const render = (players) => {
    last = players;
    const nums = radar.numbers;
    const list = players.filter(p => nums.has(p.steamid))
      .sort((a, b) => nums.get(a.steamid) - nums.get(b.steamid));
    const s2 = list.map(p => [p.steamid, p.side, p.alive ? 1 : 0, p.is_killer ? 1 : 0].join(':')).join('|');
    if (s2 === sig) return;
    sig = s2;
    const row = (sd, label) => {
      const ps = list.filter(p => p.side === sd);
      if (!ps.length) return '';
      return `<div class="roster-row"><span class="roster-side ${sd === 3 ? 'ct' : 't'}">${label}</span>` +
        ps.map(p => `<span class="rchip ${sd === 3 ? 'ct' : 't'}${p.alive === false ? ' dead' : ''}${p.is_target ? ' me' : ''}${p.is_killer ? ' killer' : ''}">
          <img class="rnum" alt="${nums.get(p.steamid)}" src="${R.badgeURL(nums.get(p.steamid), sd)}"><span class="rname">${esc(p.name)}</span>${p.is_target ? '<i>ты</i>' : ''}${p.is_killer ? '<i>убийца</i>' : ''}</span>`).join('') +
        `</div>`;
    };
    el.innerHTML = row(3, 'CT') + row(2, 'T');
  };
  radar.onPlayers = render;
  // Когда загрузится шрифт цифр, перерисовываем значки
  R.ready().then(() => { sig = ''; if (last) render(last); });
}

/* Счёт и живые на момент смерти: счёт по раундам до текущего, стороны
   берутся из этого же раунда, поэтому после смены половин всё сходится. */
function deathHud(rep, d) {
  const rounds = rep.match.rounds_detail;
  const cur = rounds.find(r => r.number === d.round);
  let mine = 0, done = 0;
  for (const r of rounds) {
    if (r.number >= d.round) continue;
    done += 1;
    if (r.won) mine += 1;
  }
  const theirs = done - mine;
  const mySide = cur ? cur.my_side : 3;
  const ps = (d.radar && d.radar.players) || [];
  const alive = sd => ps.filter(p => p.side === sd && p.alive !== false).length;
  const total = sd => ps.filter(p => p.side === sd).length;
  return {
    ct_score: mySide === 3 ? mine : theirs,
    t_score: mySide === 3 ? theirs : mine,
    ct_alive: alive(3), t_alive: alive(2),
    ct_total: Math.max(total(3), 5), t_total: Math.max(total(2), 5),
    label: `Раунд ${d.round}`,
  };
}

/* Лента действий разбираемого игрока с оценкой решения от 1 до 100.
   Оценка считается по фактам момента: чем выгоднее решение для команды,
   тем выше. Рядом хранится короткое пояснение, из чего она сложилась. */
let ACTIONS = null;
function buildActions(rep) {
  if (ACTIONS) return ACTIONS;
  const me = rep.generated_for.steamid;
  const ev = rep.events || {};
  const out = [];
  const clamp = (v) => Math.max(1, Math.min(100, Math.round(v)));

  const firstOfRound = new Map();
  for (const k of (ev.kills || [])) {
    if (!firstOfRound.has(k.round)) firstOfRound.set(k.round, k.tick);
  }

  for (const k of (ev.kills || [])) {
    if (k.attacker !== me) continue;
    let sc = 62; const why = [];
    if (k.headshot) { sc += 10; why.push('в голову'); }
    if (firstOfRound.get(k.round) === k.tick) { sc += 8; why.push('открытие раунда'); }
    if (k.distance != null && k.distance > 1600) { sc += 6; why.push('дальняя дуэль'); }
    out.push({ tick: k.tick, round: k.round, kind: 'kill',
               text: `Фраг: ${k.victim_name || ''}`,
               sub: k.weapon_display || k.weapon, score: clamp(sc),
               why: why.join(', ') });
  }

  for (const d of (rep.deaths || [])) {
    const top = d.causes && d.causes.length ? d.causes[0] : null;
    let sc = !top ? 58 : top.severity === 3 ? 18 : top.severity === 2 ? 32 : 45;
    const why = [];
    if (top) why.push(top.title.toLowerCase());
    if (d.traded) { sc += 12; why.push('тебя разменяли'); }
    if ((d.damage_dealt_before || 0) >= 70) { sc += 8; why.push('успел нанести урон'); }
    if (d.opening_death && d.traded === false) { sc -= 8; why.push('раунд открыт впустую'); }
    out.push({ tick: d.tick, round: d.round, kind: 'death',
               text: top ? `Смерть: ${top.title}` : 'Смерть в ровной дуэли',
               sub: d.killer_name ? `от ${d.killer_name}` : '', score: clamp(sc),
               why: why.join(', ') });
  }

  for (const g of (ev.grenades || [])) {
    if (!g.by_target) continue;
    let sc = 55, text = 'Граната'; const why = [];
    if (g.kind === 'flash') {
      text = 'Флешка';
      const foes = g.blinded_enemies || 0, mates = g.blinded_mates || 0;
      sc = foes ? 72 + 6 * Math.min(foes, 3) : 45;
      if (mates) { sc -= 12 * Math.min(mates, 2); why.push(`ослепила своих: ${mates}`); }
      why.unshift(foes ? `ослепила соперников: ${foes}` : 'никого не ослепила');
    } else if (g.kind === 'smoke') {
      text = 'Дым'; sc = 65; why.push('закрыта линия');
    } else if (g.kind === 'he') {
      text = 'Граната HE'; sc = g.damage >= 30 ? 75 : 50;
      why.push(g.damage ? `урон ${g.damage}` : 'без урона');
    } else if (g.kind === 'molotov') {
      text = 'Молотов'; sc = g.damage ? 72 : 58;
      why.push(g.damage ? `урон ${g.damage}` : 'выжжена зона');
    } else { text = 'Обманка'; sc = 50; }
    out.push({ tick: g.tick, round: g.round, kind: 'util', text, sub: '',
               score: clamp(sc), why: why.join(', ') });
  }

  for (const dm of (ev.damages || [])) {
    if (!dm.by_target || dm.hp < 45) continue;
    if (out.some(a => a.kind === 'kill' && Math.abs(a.tick - dm.tick) <= 32)) continue;
    out.push({ tick: dm.tick, round: dm.round, kind: 'dmg',
               text: `Урон ${dm.hp}`, sub: dm.hitgroup === 1 ? 'в голову' : '',
               score: clamp(58 + dm.hp / 4), why: 'попадание без добивания' });
  }

  out.sort((a, b) => a.tick - b.tick);
  ACTIONS = out;
  return out;
}

function makeRadar(rep, canvas, tooltip) {
  const R = root.DemoRadar;
  const radar = new R.Radar(canvas, {
    numbers: playerNumbers(rep),
    map: {
      name: rep.map.name,
      min_x: rep.map.min_x, min_y: rep.map.min_y,
      max_x: rep.map.max_x, max_y: rep.map.max_y,
      image_url: rep.map.image_url,
    },
    calib: rep.map.calib || null,
    radarBase: RADAR_BASE,
    tooltip,
  });
  bindRoster(radar, canvas.closest('.radar-box'));
  return radar;
}

/* Клип смерти: 5 секунд до и 5 секунд после, на том же радаре. Данные
   берутся из реплея всего матча, поэтому отчёт не растёт. */
function setupDeathClip(rep, box, radar, d) {
  const bar = box.querySelector('.clip-bar');
  if (!bar) return;
  const tr = rep.match.tickrate || 64;
  const rnd = rep.match.rounds_detail.find(r => r.number === d.round);
  const from = Math.max(d.tick - 5 * tr, rnd ? rnd.start : -Infinity);
  const to = Math.min(d.tick + 5 * tr, rnd ? rnd.end : Infinity);
  const scrub = bar.querySelector('.clip-scrub');
  const label = bar.querySelector('.clip-label');
  const playBtn = bar.querySelector('.clip-play');
  const speed = bar.querySelector('.clip-speed');
  bar.querySelector('.clip-death').style.left = (100 * (d.tick - from) / Math.max(1, to - from)) + '%';
  let rp = null;

  const setLabel = (tick) => {
    const s = (tick - d.tick) / tr;
    label.textContent = Math.abs(s) < 0.06 ? 'смерть' : `${s < 0 ? '−' : '+'}${Math.abs(s).toFixed(1)} с`;
    label.classList.toggle('now', Math.abs(s) < 0.06);
  };
  const ensure = () => {
    if (rp) return rp;
    rp = new root.DemoRadar.Replay(radar, {
      replay: rep.replay, rounds: rep.match.rounds_detail, events: rep.events,
      tickrate: tr, killer: d.killer, actions: buildActions(rep),
    });
    rp.trailFrames = 10;
    rp.setRange(from, to);
    rp.speed = Number(speed.value) || 1;
    rp.onTick = (tick) => {
      scrub.value = Math.round(1000 * clamp01((tick - from) / Math.max(1, to - from)));
      setLabel(tick);
    };
    rp.onState = (on) => { playBtn.textContent = on ? '❚❚ Пауза' : '▶ Играть'; };
    rp.onEnd = () => { playBtn.textContent = '↺ Сначала'; };
    return rp;
  };

  playBtn.addEventListener('click', () => {
    const r = ensure();
    if (r.playing) { r.pause(); return; }
    if (r.pos >= r.hi - 0.01) r.seek(r.lo);
    r.play();
  });
  scrub.addEventListener('input', () => {
    const r = ensure();
    r.pause();
    r.seekTick(from + (to - from) * Number(scrub.value) / 1000);
  });
  speed.addEventListener('change', () => { if (rp) rp.speed = Number(speed.value) || 1; });
}

function clamp01(v) { return Math.max(0, Math.min(1, v)); }

function wireTools(box, radar, focus, targetZ) {
  const tools = box.querySelector('.radar-tools');
  if (!tools) return;
  const levels = tools.querySelector('.rtool-levels');
  const setActive = () => {
    tools.querySelectorAll('[data-act="upper"],[data-act="lower"]').forEach(b =>
      b.classList.toggle('on', b.dataset.act === radar.level));
  };
  if (radar.hasLevels()) {
    levels.hidden = false;
    radar.level = radar.levelOfZ(targetZ);
    setActive();
  }
  tools.addEventListener('click', (e) => {
    const b = e.target.closest('.rtool');
    if (!b) return;
    const act = b.dataset.act;
    if (act === 'zoom') radar.focusOn(focus);
    else if (act === 'full') radar.resetView();
    else if (act === 'upper' || act === 'lower') { radar.setLevel(act); setActive(); }
  });
}

function render() {
  const rep = REPORT;

  out.innerHTML =
    headlineBlock(rep) +
    deathsBlock(rep) +
    styleBlock(rep) +
    overviewBlock(rep) +
    tipsBlock(rep) +
    ratingsBlock(rep) +
    utilityBlock(rep) +
    positionsBlock(rep) +
    lessonBlock(rep) +
    inspirationBlock(rep) +
    replayBlock(rep) +
    upsellBlock(rep) +
    diagnosticsBlock(rep);
  animateHeadline(out);

  // раскрытие смертей + ленивое создание радаров
  const madeRadars = new Map();
  out.querySelectorAll('.death').forEach(el => {
    const head = el.querySelector('.death-head');
    head.addEventListener('click', () => {
      const wasOpen = el.classList.contains('open');
      el.classList.toggle('open');
      if (wasOpen) return;
      const idx = Number(el.dataset.idx);
      if (madeRadars.has(idx)) { madeRadars.get(idx).draw(); return; }
      const cv = el.querySelector('canvas.death-radar');
      const tip = el.querySelector('.radar-tooltip');
      const d = rep.deaths.find(x => x.index === idx);
      const radar = makeRadar(rep, cv, tip);
      radar.setFrame(Object.assign({}, d.radar, {
        hud: deathHud(rep, d),
        actions: buildActions(rep).filter(a => a.tick === d.tick)
          .map(a => Object.assign({ fade: 1 }, a)),
      }));
      // Сразу приближаем к перестрелке: на всей карте она была бы точкой
      radar.focusOn(d.radar.focus);
      wireTools(el.querySelector('.radar-box'), radar, d.radar.focus, d.radar.target_z);
      if (rep.replay) setupDeathClip(rep, el.querySelector('.radar-box'), radar, d);
      madeRadars.set(idx, radar);
    });
  });
  // первая смерть раскрыта сразу — так виден смысл блока без лишнего клика
  const first = out.querySelector('.death .death-head');
  if (first) first.click();

  setupUtility(rep);
  setupPositions(rep);
  setupLessons();
  if (rep.replay) setupReplay(rep);
}

function setupUtility(rep) {
  const cv = out.querySelector('#util-canvas');
  if (!cv) return;
  const radar = makeRadar(rep, cv, out.querySelector('#util-tooltip'));
  const rounds = rep.match.rounds_detail;
  const mySide = (round) => {
    const r = rounds.find(x => x.number === round);
    return r ? r.my_side : null;
  };
  const kindLabel = { smoke: 'Дым', flash: 'Флешка', he: 'Граната HE',
                      molotov: 'Молотов', decoy: 'Обманка' };

  const show = (mode) => {
    const list = (rep.events.grenades || []).filter(gg => {
      if (mode === 'mine') return gg.by_target;
      if (mode === 'foe') return gg.side != null && gg.side !== mySide(gg.round);
      return true;
    }).map(gg => ({
      kind: gg.kind, x: gg.x, y: gg.y, z: gg.z, icon: true,
      by_target: gg.by_target, round: gg.round,
      thrower_name: gg.thrower_name, damage: gg.damage,
      blinded_enemies: gg.blinded_enemies, blinded_mates: gg.blinded_mates,
      label: `<b>${esc(kindLabel[gg.kind] || gg.kind)}</b> · раунд ${gg.round}` +
        (gg.thrower_name ? `<br>${esc(gg.thrower_name)}` : '') +
        (gg.damage ? `<br>урон ${gg.damage}` : '') +
        (gg.blinded_enemies ? `<br>ослеплено соперников: ${gg.blinded_enemies}` : '') +
        (gg.blinded_mates ? `<br>ослеплено своих: ${gg.blinded_mates}` : ''),
    }));
    radar.setFrame({ tick: null, grenades: list, players: [] });
    const counts = ['smoke', 'flash', 'he', 'molotov']
      .map(k => `${({smoke:'Дымы',flash:'Флешки',he:'HE',molotov:'Молотовы'})[k]}: ${list.filter(x => x.kind === k).length}`)
      .join(' · ');
    const el = out.querySelector('#util-counts');
    if (el) el.textContent = `${counts} · всего ${list.length}`;
  };

  const tools = out.querySelector('#util-canvas').closest('.radar-view').querySelector('.radar-tools');
  tools.addEventListener('click', (e) => {
    const b = e.target.closest('.rtool');
    if (!b) return;
    tools.querySelectorAll('.rtool').forEach(x => x.classList.toggle('on', x === b));
    show(b.dataset.util);
  });
  show('mine');
}

/* Тренажёр позиций: вопрос, варианты, счёт. Ничего не выдумывается —
   и точка, и варианты берутся из колаутов этого матча. */
function setupPositions(rep) {
  const cv = out.querySelector('#pos-canvas');
  if (!cv) return;
  const cl = rep.map.callouts.slice();
  const radar = makeRadar(rep, cv, out.querySelector('#pos-tooltip'));
  const qEl = out.querySelector('#pos-question');
  const optEl = out.querySelector('#pos-options');
  const scoreEl = out.querySelector('#pos-score');
  const bar = out.querySelector('.quiz-bar');
  let right = 0, total = 0, cur = null, mode = 'quiz';

  const pick = (n, exclude) => {
    const pool = cl.filter(c => c.name !== exclude);
    const res = [];
    while (res.length < n && pool.length) {
      res.push(pool.splice(Math.floor(Math.random() * pool.length), 1)[0]);
    }
    return res;
  };

  const showAll = () => {
    bar.hidden = true;
    radar.resetView();
    radar.setFrame({ players: [], zones: cl.map(c => ({
      name: c.name, label: c.name, x: c.x, y: c.y,
      min_x: c.min_x, max_x: c.max_x, min_y: c.min_y, max_y: c.max_y,
    })) });
  };

  const ask = () => {
    bar.hidden = false;
    cur = cl[Math.floor(Math.random() * cl.length)];
    const pt = cur.samples[Math.floor(Math.random() * cur.samples.length)];
    if (radar.hasLevels()) radar.setLevel(radar.levelOfZ(pt[2]));
    radar.focusOn([[pt[0], pt[1]]], 1400);
    radar.setFrame({ players: [], marks: [{ x: pt[0], y: pt[1] }] });
    qEl.textContent = 'Где эта точка?';
    const opts = pick(3, cur.name).concat([cur]);
    opts.sort(() => Math.random() - 0.5);
    optEl.innerHTML = opts.map(o =>
      `<button class="btn btn-ghost quiz-opt" data-name="${esc(o.name)}">${esc(o.name)}</button>`).join('');
  };

  optEl.addEventListener('click', (e) => {
    const b = e.target.closest('.quiz-opt');
    if (!b || !cur) return;
    total += 1;
    const ok = b.dataset.name === cur.name;
    if (ok) right += 1;
    scoreEl.textContent = `${right} из ${total}`;
    optEl.querySelectorAll('.quiz-opt').forEach(x => {
      x.disabled = true;
      if (x.dataset.name === cur.name) x.classList.add('ok');
      else if (x === b) x.classList.add('bad');
    });
    qEl.textContent = ok ? `Верно: ${cur.name}` : `Это ${cur.name}`;
    radar.setFrame({ players: [], marks: [{
      x: cur.samples[0][0], y: cur.samples[0][1], label: cur.name,
      color: ok ? '#7ee08a' : '#ff6b5e', pulse: false,
    }] });
    setTimeout(() => { if (mode === 'quiz') ask(); }, 1400);
  });
  out.querySelector('#pos-skip').addEventListener('click', ask);

  const tools = cv.closest('.radar-view').querySelector('.radar-tools');
  tools.addEventListener('click', (e) => {
    const b = e.target.closest('.rtool');
    if (!b) return;
    tools.querySelectorAll('.rtool').forEach(x => x.classList.toggle('on', x === b));
    mode = b.dataset.pos;
    if (mode === 'quiz') ask(); else showAll();
  });
  ask();
}

/* Галочки практики держим в браузере: это удобство, а не данные отчёта. */
function setupLessons() {
  const boxes = out.querySelectorAll('[data-drill]');
  if (!boxes.length) return;
  let done = {};
  try { done = JSON.parse(localStorage.getItem('diq-drills') || '{}') || {}; } catch (e) { done = {}; }
  boxes.forEach((b) => {
    if (done[b.dataset.drill]) b.checked = true;
    b.addEventListener('change', () => {
      done[b.dataset.drill] = b.checked;
      try { localStorage.setItem('diq-drills', JSON.stringify(done)); } catch (e) { /* приватный режим */ }
      b.closest('li').classList.toggle('done', b.checked);
    });
    b.closest('li').classList.toggle('done', b.checked);
  });
}

function setupReplay(rep) {
  const cv = out.querySelector('#replay-canvas');
  const tip = out.querySelector('#replay-tooltip');
  const radar = makeRadar(rep, cv, tip);

  // Держим ссылку: удобно для отладки и для будущих кнопок
  const rp = root.DemoReport.replay = new root.DemoRadar.Replay(radar, {
    replay: rep.replay, rounds: rep.match.rounds_detail, events: rep.events,
    tickrate: rep.match.tickrate || 64, actions: buildActions(rep),
  });

  const scrub = out.querySelector('#rp-scrub');
  const label = out.querySelector('#rp-label');
  const playBtn = out.querySelector('#rp-play');
  scrub.max = rp.length - 1;

  const levels = out.querySelector('#rp-levels');
  const setLvl = () => levels.querySelectorAll('.rtool').forEach(b =>
    b.classList.toggle('on', b.dataset.lvl === radar.level));
  if (radar.hasLevels()) { levels.hidden = false; setLvl(); }
  levels.addEventListener('click', (e) => {
    const b = e.target.closest('.rtool');
    if (b) { radar.setLevel(b.dataset.lvl); setLvl(); }
  });
  out.querySelector('#rp-full').addEventListener('click', () => radar.resetView());

  rp.onTick = (tick, rnd, i) => {
    scrub.value = i;
    const secs = rnd ? Math.max(0, Math.round((tick - (rnd.freeze_end || rnd.start)) / (rep.match.tickrate || 64))) : 0;
    const live = rnd && tick >= (rnd.freeze_end || rnd.start);
    label.textContent = !rnd ? 'Перерыв между раундами'
      : !live ? `Раунд ${rnd.number} · закупка`
      : `Раунд ${rnd.number} · ${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
    out.querySelectorAll('.round-pill').forEach(b =>
      b.classList.toggle('active', !!rnd && Number(b.dataset.round) === rnd.number));
  };
  rp.onState = (playing) => { playBtn.textContent = playing ? '❚❚ Пауза' : '▶ Играть'; };

  scrub.addEventListener('input', () => { rp.pause(); rp.seek(Number(scrub.value)); });
  playBtn.addEventListener('click', () => rp.toggle());
  out.querySelector('#rp-speed').addEventListener('change', e => {
    rp.speed = Number(e.target.value);
  });
  out.querySelectorAll('.round-pill').forEach(b => {
    b.addEventListener('click', () => {
      rp.pause();
      rp.seekToRound(Number(b.dataset.round));
    });
  });

  // Стартуем с конца фризтайма первого раунда, а не с пустой разминки
  const r1 = rep.match.rounds_detail[0];
  if (r1) rp.seekToRound(r1.number); else rp.seek(0);
}

let PRICING_URL = '/pricing';
let PLAYERS_BASE = 'players/';

/**
 * Показать отчёт в контейнере.
 * opts.radarBase  — откуда брать картинки радаров
 * opts.subscribed — скрыть предложение подписки
 * opts.pricingUrl — куда ведёт кнопка тарифов
 */
function mount(container, report, opts) {
  opts = opts || {};
  out = container;
  REPORT = report;
  NUMBERS = null;
  ACTIONS = null;
  SUBSCRIBED = !!opts.subscribed;
  RADAR_BASE = opts.radarBase || RADAR_BASE;
  PRICING_URL = opts.pricingUrl || PRICING_URL;
  PLAYERS_BASE = opts.playersBase || PLAYERS_BASE;
  render();
  // Нет фото — остаётся монограмма
  out.querySelectorAll('.pro-photo img').forEach((img) => {
    const ok = () => img.closest('.pro-photo').classList.add('has-photo');
    const bad = () => img.remove();
    if (img.complete) { img.naturalWidth ? ok() : bad(); }
    else { img.addEventListener('load', ok); img.addEventListener('error', bad); }
  });
}

root.DemoReport = { mount };
})(typeof window !== 'undefined' ? window : globalThis);
