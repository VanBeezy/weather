/* The page: fetching, remembering your place and reports, and drawing. Maths is in engine.js. */
(function () {
  'use strict';
  const E = window.Engine, S = window.Scene;
  const { HOUR, DAY, MODELS, RAIN_LINE, isNum } = E;
  const $ = id => document.getElementById(id);
  const PAST_DAYS = 60;
  const HISTORY_FRESH = 6 * HOUR;      // refresh the records after this
  const HISTORY_USABLE = 14 * DAY;     // but they can be relied on for this long
  const REFRESH = 15 * 60;
  const RETRY = 2 * 60;

  // ---------- Remembered on this device ----------

  const store = {
    get(key, fallback) {
      try { const v = localStorage.getItem('trackrecord.' + key); return v === null ? fallback : JSON.parse(v); }
      catch { return fallback; }
    },
    set(key, value) {
      try { localStorage.setItem('trackrecord.' + key, JSON.stringify(value)); return true; }
      catch { return false; }
    }
  };

  const HOME = { name: 'Halifax, Nova Scotia', lat: 44.64269, lon: -63.57688 };      // until you choose somewhere else
  const state = {
    place: store.get('place', HOME),
    units: store.get('units', 'C'),
    reports: store.get('reports', []),
    lead: 1, measure: 'temp', data: null, view: null, loadedAt: 0, shownAt: 0, loading: 0, warnings: [], openDay: null
  };
  const nowSec = () => Date.now() / 1000;
  const placeKey = p => `${p.lat.toFixed(2)},${p.lon.toFixed(2)}`;
  const myReports = () => state.reports.filter(r => r.place === placeKey(state.place));

  // ---------- Small helpers ----------

  function el(tag, props, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (k === 'class') n.className = v; else if (k === 'style') n.style.cssText = v;
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v); else n.setAttribute(k, v);
    }
    n.append(...kids.filter(k => k !== null && k !== undefined && k !== ''));
    return n;
  }
  function svg(tag, attrs, text) {
    const n = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs || {})) n.setAttribute(k, v);
    if (text !== undefined) n.textContent = text;
    return n;
  }
  function icon(name) {
    const s = svg('svg', { class: 'wi', viewBox: '0 0 32 32', 'aria-hidden': 'true' });
    s.append(svg('use', { href: '#w-' + name }));
    return s;
  }
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const cap = s => s[0].toUpperCase() + s.slice(1);

  const F = () => state.units === 'F';
  const inUnits = c => (F() ? c * 9 / 5 + 32 : c);
  const deg = c => `${Math.round(inUnits(c)).toString().replace('-', '−')}°`;
  const gap = c => `${(Math.abs(c) * (F() ? 1.8 : 1)).toFixed(1)}°`;         // a difference, not a reading
  const pct = p => `${Math.round(p * 20) * 5}%`;                              // 5% steps: finer would be false precision
  const dist = k => (F() ? `${Math.max(1, Math.round(k / 1.609))} mi` : `${Math.max(1, Math.round(k))} km`);
  const amount = mm => (F() ? `${(mm / 25.4).toFixed(2)}\u00a0in` : `${mm.toFixed(1)}\u00a0mm`);
  const speedNo = k => Math.round((F() ? k / 1.609 : k) / 5) * 5;             // wind isn't known any closer than this
  const speedUnit = () => (F() ? 'mph' : 'km/h');
  const height = m => (F() ? `${Math.round(m * 3.281 / 50) * 50} ft` : `${Math.round(m / 10) * 10} m`);
  const compass = d => ['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest'][Math.round(d / 45) % 8];

  let clocks = {};
  function setZone(tz) {
    const f = o => new Intl.DateTimeFormat(undefined, { timeZone: tz, ...o });
    clocks = { hour: f({ hour: 'numeric' }), time: f({ hour: 'numeric', minute: '2-digit' }), day: f({ weekday: 'long' }), short: f({ weekday: 'short' }), date: f({ month: 'short', day: 'numeric' }) };
  }
  const show = (c, t) => clocks[c].format(new Date(t * 1000));
  const dayNo = t => Math.floor((t + state.data.off) / DAY);
  const hourOf = t => Math.floor(((t + state.data.off) % DAY + DAY) % DAY / HOUR);
  function when(t) {
    const d = dayNo(t) - dayNo(nowSec()), local = ((t + state.data.off) % DAY + DAY) % DAY;
    // "12 AM tomorrow" could mean either end of the day, so say which night.
    if (local === 0) return d <= 0 ? 'midnight' : d === 1 ? 'midnight tonight' : d === 2 ? 'midnight tomorrow' : `the start of ${show('day', t)}`;
    const h = local === DAY / 2 ? 'noon' : show('hour', t);
    return d <= 0 ? h : d === 1 ? `${h} tomorrow` : `${h} ${show('day', t)}`;
  }
  const ago = t => {
    const m = Math.max(0, Math.round((nowSec() - t) / 60));
    return m < 2 ? 'just now' : m < 60 ? `${m} minutes ago` : m < 120 ? 'an hour ago' : `${Math.round(m / 60)} hours ago`;
  };

  // Station lists shout some names: "MCNABS ISLAND (AUT)" becomes "the McNabs Island station (CXMI)".
  function titled(s) {
    let name = s.name.replace(/\s*\(AUT\)/i, '');
    if (name === name.toUpperCase()) name = name.toLowerCase().replace(/(^|[\s/(-])\p{L}/gu, c => c.toUpperCase()).replace(/\bMc[a-z]/g, c => 'Mc' + c[2].toUpperCase());
    return `the ${name.replace(/\bIntl\b/, 'International')} station (${s.id})`;
  }

  // ---------- Fetching ----------

  async function get(url, kind = 'json') {
    for (let attempt = 0; ; attempt++) {
      const stop = new AbortController(), timer = setTimeout(() => stop.abort(), 25000);
      try {
        const res = await fetch(url, { signal: stop.signal });
        if (res.ok) return await res[kind]();
        if (attempt < 2 && (res.status === 429 || res.status >= 500)) { /* busy: wait and retry */ }
        else throw Object.assign(new Error(`The server answered ${res.status}`), { final: true });
      } catch (e) {
        if (e.final || attempt >= 2) throw e;
      } finally { clearTimeout(timer); }
      await new Promise(r => setTimeout(r, 1500 * (attempt + 1)));
    }
  }
  const query = o => new URLSearchParams(o).toString();
  const modelIds = MODELS.map(m => m.id).join(',');

  const getForecast = p => get('https://api.open-meteo.com/v1/forecast?' + query({
    latitude: p.lat, longitude: p.lon, models: modelIds, timezone: 'auto', timeformat: 'unixtime',
    hourly: 'temperature_2m,dew_point_2m,precipitation,snowfall,cloud_cover,wind_speed_10m,wind_gusts_10m,wind_direction_10m', past_days: 1, forecast_days: 8
  }));

  const getPast = (s, values, leads = E.LEADS) => get('https://previous-runs-api.open-meteo.com/v1/forecast?' + query({
    latitude: s.lat, longitude: s.lon, models: modelIds, timezone: 'GMT', timeformat: 'unixtime',
    hourly: leads.flatMap(d => values.map(v => `${v}_previous_day${d}`)).join(','),
    past_days: PAST_DAYS, forecast_days: 1
  }));

  async function getReadings(stations, from) {
    const stamp = t => new Date(t * 1000).toISOString().slice(0, 16) + 'Z';
    const q = new URLSearchParams({ sts: stamp(from), ets: stamp(nowSec() + HOUR), tz: 'UTC', format: 'onlycomma', latlon: 'no', missing: 'empty', trace: '0.0001' });
    for (const id of new Set(stations.filter(Boolean).map(s => s.id))) q.append('station', id);
    for (const d of ['tmpc', 'wxcodes', 'p01m']) q.append('data', d);
    for (const r of ['3', '4']) q.append('report_type', r);
    return E.parseObs(await get('https://mesonet.agron.iastate.edu/cgi-bin/request/asos.py?' + q, 'text'));
  }

  // Environment Canada's own warnings for this exact spot. It only covers Canada.
  const inCanada = p => p.lat > 41 && p.lat < 84 && p.lon > -142 && p.lon < -52;
  const getWarnings = p => get('https://api.weather.gc.ca/collections/weather-alerts/items?' + query({
    f: 'json', bbox: [p.lon - 0.01, p.lat - 0.01, p.lon + 0.01, p.lat + 0.01].map(v => v.toFixed(3)).join(','), limit: 20, skipGeometry: true
  }));

  // The last records fetched for this place. They barely change from day to day, so they're
  // used at once and refreshed behind the scenes. That also covers the archive being down.
  function keptHistory(place) {
    const kept = store.get('history', null);
    return kept && kept.v === 4 && kept.key === placeKey(place) && nowSec() - kept.at < HISTORY_USABLE ? kept : null;
  }

  // 60 days of old forecasts lined up with what the stations around you measured.
  async function fetchHistory(place, off, note, known) {
    let near = known && known.near;
    if (!near) {
      note('Finding the closest weather stations…');
      near = E.nearest(await get('https://mesonet.agron.iastate.edu/geojson/network/AZOS.geojson'), place, 4, 100);
    }
    if (!near.length) return null;
    note(`Checking ${PAST_DAYS} days of forecasts against the closest weather stations…`);
    const obs = await getReadings(near, nowSec() - PAST_DAYS * DAY), from = s => obs.filter(o => o.id === s.id);
    const { station, rainStation } = E.pickStations(near, obs, PAST_DAYS * 24);
    if (!station) return null;
    // One at a time: the archive turns away anyone who asks for several things at once.
    let rows;
    if (rainStation && rainStation.id !== station.id) {
      const warmth = await getPast(station, ['temperature_2m']);
      rows = E.buildHistory(warmth, from(station), off, await getPast(rainStation, ['precipitation']), from(rainStation));
    } else rows = E.buildHistory(await getPast(station, ['temperature_2m', 'precipitation']), from(station), off);
    if (rainStation) {
      try { rows.kinds = E.judgeKinds(await getPast(rainStation, ['temperature_2m', 'dew_point_2m', 'precipitation', 'snowfall'], [1]), from(rainStation), off); }
      catch (e) { console.error(e); }               // it can do without: the models start with a rating of their own
    }
    const fresh = { v: 4, key: placeKey(place), at: nowSec(), near, station, rainStation, rows, tail: obs.filter(o => nowSec() - o.t < 4 * HOUR) };
    store.set('history', fresh);
    return fresh;
  }

  // ---------- Loading ----------

  function say(text) { $('status').textContent = text; }
  function busy(on) {
    $('refresh').classList.toggle('busy', on);
    $('updated').textContent = on ? (state.data ? 'Updating' : 'Loading') : state.shownAt && clocks.time ? `Updated ${show('time', state.shownAt)}` : 'Not loaded';
  }

  async function load() {
    const ticket = ++state.loading, place = state.place;
    const current = () => ticket === state.loading;
    const note = text => { if (current()) say(text); };
    const comma = place.name.indexOf(',');         // a phone only has room for the town
    $('placeName').textContent = comma < 0 ? place.name : place.name.slice(0, comma); $('placeMore').textContent = comma < 0 ? '' : place.name.slice(comma);
    busy(true);
    // What the stations say now, and the forecast made for the closest one, to compare them. With
    // last time's records to hand we already know which stations, so there's no need to wait.
    const kept = keptHistory(place);
    const liveAt = h => Promise.all([
      nowSec() - h.at < 5 * 60 ? h.tail : getReadings([h.station, h.rainStation], nowSec() - 4 * HOUR),
      getForecast(h.station)
    ]).catch(e => { console.error(e); return [[], null]; });
    const started = kept && liveAt(kept);
    if (inCanada(place)) {
      getWarnings(place).then(j => { if (current()) { state.warnings = E.readWarnings(j.features || [], nowSec()); if (state.view) { renderWarning(); paintSky(); } } })
        .catch(e => console.error(e));                // no word on warnings isn't the same as no warnings, so the last ones stay up
    } else state.warnings = [];
    let fc;
    try { fc = await getForecast(place); }
    catch (e) {
      note(state.data
        ? 'Couldn’t update just now. This is the last forecast that loaded.'
        : 'The forecast didn’t load. Check your internet connection, then press Refresh at the top.');
      if (current()) { if (!state.data) $('headline').textContent = 'No forecast yet.'; busy(false); }
      return;
    }
    if (!current()) return;
    const off = fc.utc_offset_seconds;
    setZone(fc.timezone);
    radar.show(place, fc.elevation);
    const put = more => {
      state.data = { fc, off, hist: null, latest: [], stationFc: null, trouble: '', pending: false, ...more };
      state.shownAt = nowSec();
      compute(); render();
    };
    // If anything is slow to arrive, show what we have now and upgrade it later.
    const early = setTimeout(() => { if (current() && !state.data) put({ hist, pending: true }); }, 3000);
    let hist = null, trouble = '', latest = [], stationFc = null, failed = false;
    try { hist = kept || await fetchHistory(place, off, state.data ? () => {} : note); if (!hist) trouble = 'No weather station within 100 km has steady readings, so the forecasts can’t be scored here. They all count equally, and your own reports matter more.'; }
    catch (e) { console.error(e); failed = true; trouble = 'The accuracy records didn’t load, so all the forecasts count equally for now. Trying again in a couple of minutes.'; }
    if (hist) [latest, stationFc] = await (started || liveAt(hist));
    clearTimeout(early);
    if (!current()) return;
    state.loadedAt = nowSec() - (failed ? REFRESH - RETRY : 0);
    say(trouble);
    put({ hist, latest, stationFc, trouble });
    busy(false);
    if (kept && nowSec() - kept.at > HISTORY_FRESH) {
      fetchHistory(place, off, () => {}, kept)
        .then(fresh => { if (fresh && current()) put({ hist: fresh, latest, stationFc }); })
        .catch(e => console.error(e));
    }
  }

  // The newest report from one station, as long as it's recent enough to go by.
  function lastFrom(station, within, fits = () => true) {
    const o = station && [...state.data.latest].reverse().find(x => x.id === station.id && fits(x));
    return o && nowSec() - o.t < within ? o : null;
  }

  function compute() {
    const { fc, off, hist, stationFc } = state.data, now = nowSec(), mine = myReports();
    const skill = E.learn(hist && hist.rows, mine, off, now);
    const home = E.homeOffset(mine, now), falling = radar.lean();
    const plain = E.forecast(fc, skill, off, home.value, now, null, falling);
    // Is the forecast off right now? Your thermometer answers best, then the station's.
    let stationMiss = null;
    if (stationFc) {
      const o = lastFrom(hist.station, 2 * HOUR, x => x.temp !== null);
      stationMiss = o ? E.missAt(E.forecast(stationFc, skill, off, 0, now).hours, o) : null;
      if (stationMiss) stationMiss.value *= Math.max(0, 1 - hist.station.km / 100);     // counts for less from far away
    }
    const own = mine.filter(r => isNum(r.temp) && now - r.t < 2 * HOUR).sort((a, b) => b.t - a.t)[0];
    const miss = (own && E.missAt(plain.hours, own)) || stationMiss;
    state.view = { skill, home, miss, stationMiss, ...(miss ? E.forecast(fc, skill, off, home.value, now, miss, falling) : plain) };
    for (const b of state.view.blocks) b.forecastP = b.p;
    const raise = (t, p, kind) => {
      const b = state.view.blocks.find(k => t >= k.t && t < k.end);
      if (b) Object.assign(b, { p: Math.max(b.p, p), kind });
    };
    const s = skyNow(), seen = radar.now();
    if (s && s.sky !== 'dry') raise(now, s.mine ? 1 : 0.9, s.kind);
    // So does something the radar projects is on its way, as far as its projections are proving right.
    else if (seen && seen.next) raise(Math.max(now, seen.next.t), seen.next.odds, seen.next.kind);
  }

  // ---------- Words ----------

  // What the sky is doing: your own recent report first, then the radar, then the station.
  function skyNow() {
    const now = nowSec();
    const mine = myReports().filter(r => now - r.t < HOUR).sort((a, b) => b.t - a.t)[0];
    if (mine) return { sky: mine.sky, kind: mine.sky, mine: true };
    const seen = radar.now(), st = state.data.hist && state.data.hist.rainStation, o = lastFrom(st, 1.5 * HOUR);
    if (seen && seen.kind) return { sky: seen.kind === 'snow' ? 'snow' : 'rain', kind: seen.kind === 'hail' ? 'rain' : seen.kind, words: seen.words };
    // Radar can miss drizzle, so a station close by is believed over an empty map. A distant one isn't.
    if (o && (!seen || st.km < 10)) return { sky: o.kind || 'dry', kind: o.kind };
    return seen ? { sky: 'dry' } : null;
  }

  const NAMES = { rain: 'rain', snow: 'snow', mixed: 'a mix of rain and snow', freezing: 'freezing rain' };
  const nameOf = b => NAMES[b.kind];
  const wet = b => b.p >= RAIN_LINE;
  const cloudWord = c => (!isNum(c) ? '' : c < 25 ? 'Clear' : c < 60 ? 'Some cloud' : c < 85 ? 'Mostly cloudy' : 'Overcast');
  const lit = t => S.sun(t, state.place.lat, state.place.lon).alt > -0.8;
  // The little picture for a stretch of time: what's likely to fall, or else how much cloud.
  const pictureFor = (p, kind, cloud, day) => (p >= RAIN_LINE ? kind
    : !isNum(cloud) || cloud < 25 ? (day ? 'sun' : 'moon') : cloud < 60 ? (day ? 'some-day' : 'some-night') : cloud < 85 ? 'cloudy' : 'overcast');

  function windWords(h) {
    const a = speedNo(h.wind), g = speedNo(h.gust);
    if (!a) return 'Hardly any wind.';
    return `${isNum(h.from) ? cap(compass(h.from)) + ' wind' : 'Wind'} ${a} ${speedUnit()}` + (g - a >= 10 ? `, gusting ${g}.` : '.');
  }

  // The next stretch of rain or snow: all the blocks in a row that are likely enough to be wet.
  function nextSpell() {
    const now = nowSec(), next = state.view.blocks.filter(b => b.end > now + 20 * 60 && b.t < now + 36 * HOUR), from = next.findIndex(wet);
    if (from < 0) return { next, spell: [] };
    const gap = next.slice(from).findIndex(b => !wet(b));
    return { next, spell: gap < 0 ? next.slice(from) : next.slice(from, from + gap) };
  }

  function headline() {
    const now = nowSec(), { next, spell } = nextSpell();
    if (!next.length) return 'No forecast for the next day and a half.';
    const s = skyNow(), last = next[next.length - 1];
    // Says when it changes over, going by the first block of a new kind that lasts.
    const turning = (list, kind) => {
      const i = list.findIndex((b, k) => b.kind !== kind && (k === list.length - 1 || list[k + 1].kind === b.kind));
      return i < 0 ? '' : ` turning to ${nameOf(list[i])} around ${when(list[i].t)}`;
    };
    if (s && s.sky !== 'dry') {
      const what = s.words ? cap(s.words) : s.sky === 'snow' ? 'Snowing' : 'Raining', stop = next.find(b => b.t > now && !wet(b));
      const change = turning(next.filter(b => b.t > now && (!stop || b.t < stop.t)), s.kind);
      if (change) return `${what} now,${change}.`;
      return stop ? `${what} now, easing off around ${when(stop.t)}.` : `${what} now, and likely on and off until ${when(last.end)}.`;
    }
    if (spell.length) {
      const [first] = spell, odds = Math.max(...spell.map(b => b.p)) >= 0.6 ? 'likely' : 'possible', change = turning(spell.slice(1), first.kind), tail = change ? `,${change}.` : '.';
      if (first.t <= now) return `${cap(nameOf(first))} ${odds} in the next few hours${tail}`;
      return first.t - now > 6 * HOUR ? `Dry for now, then ${nameOf(first)} ${odds} from about ${when(first.t)}${tail}` : `${cap(nameOf(first))} ${odds} from about ${when(first.t)}${tail}`;
    }
    const top = next.reduce((a, b) => (b.p > a.p ? b : a));
    if (top.p < 0.15) return `Staying dry until at least ${when(last.end)}.`;
    return `Probably dry. The best chance of ${nameOf(top)} is ${pct(top.p)} around ${when(Math.max(top.t, now))}.`;
  }

  // How things stand this minute, between the two hours either side of it.
  function rightNow() {
    const now = nowSec(), hs = state.view.hours, i = hs.findIndex(h => h.t > now), a = hs[i < 0 ? hs.length - 1 : Math.max(0, i - 1)], b = i < 0 ? a : hs[i];
    const k = b.t > a.t ? clamp((now - a.t) / (b.t - a.t), 0, 1) : 0, near = k < 0.5 ? a : b;
    const mix = key => (isNum(a[key]) && isNum(b[key]) ? a[key] + (b[key] - a[key]) * k : near[key]);
    return { t: now, temp: mix('temp'), dew: mix('dew'), cloud: mix('cloud'), wind: mix('wind'), gust: mix('gust'), from: near.from };
  }

  // The track record in a sentence or two.
  function proof(short) {
    const { view, data } = state, r = view.skill[1].record, st = data.hist && data.hist.station;
    if (!r || !isNum(r.blend.off)) return data.pending ? 'Still checking which forecasts have been right here. Until then they all count equally.' : 'There’s no track record for this spot yet, so treat this as an ordinary forecast.';
    const best = MODELS.map((m, i) => ({ m, off: r.models[i].off })).filter(x => isNum(x.off)).sort((a, b) => a.off - b.off)[0], better = best.off - r.blend.off;
    const rival = better > 0.03 ? `The best single forecast, ${best.m.name}, missed by ${gap(best.off)}.` : `${best.m.name} did about as well, at ${gap(best.off)}.`;
    return short ? `A day ahead, this forecast has missed the temperature by ${gap(r.blend.off)} on average over ${r.days} days. ${rival}`
      : `Over the last ${r.days} days, this forecast missed the temperature by ${gap(r.blend.off)} on average a day ahead. ${rival} Checked at ${titled(st)}, ${dist(st.km)} from you.`;
  }

  // ---------- The top of the page ----------

  function renderTop() {
    const now = nowSec(), { view, data } = state, cur = rightNow(), s = skyNow();
    const reading = deg(cur.temp);
    $('nowTemp').replaceChildren(el('span', { class: 'sr' }, 'Temperature now: '), reading);
    $('nowTemp').classList.toggle('long', reading.length > 3);
    $('nowSky').textContent = s && s.sky !== 'dry' ? cap(s.words || { rain: 'rain', snow: 'snow', mixed: 'rain and snow', freezing: 'freezing rain' }[s.kind] || 'rain') : cloudWord(cur.cloud);
    const feel = isNum(cur.wind) ? E.feels(cur.temp, cur.dew, cur.wind) : cur.temp;
    $('nowMore').textContent = (deg(feel) !== reading ? `Feels like ${deg(feel)}. ` : '') + (isNum(cur.wind) ? windWords(cur) : '');
    $('headline').textContent = headline();
    // Worth a warning well before it's the likeliest thing.
    const icy = nextSpell().spell.find(b => b.icy >= 0.2 && b.kind !== 'freezing');
    $('iceNote').textContent = icy ? `Freezing rain is possible around ${when(Math.max(icy.t, now))}.` : '';
    $('reportUnit').textContent = '°' + state.units;

    const rows = [], st = data.hist && data.hist.station;
    const fact = (title, text, link) => rows.push(el('div', {}, el('dt', {}, title),
      el('dd', {}, text, link ? ' ' : null, link ? el('button', { type: 'button', onclick: () => go(link[1]) }, link[0]) : null)));
    const o = lastFrom(st, 3 * HOUR, x => x.temp !== null);
    fact('Measured nearby', o ? `${deg(o.temp)} at ${titled(st)}, ${dist(st.km)} from you, ${ago(o.t)}.`
      : data.pending ? 'Checking the nearest weather station…' : 'There’s no recent station reading nearby.');
    // What's falling can come from the radar, from a different station, or both.
    const seen = radar.now(), wetSt = data.hist && data.hist.rainStation, w = lastFrom(wetSt, 1.5 * HOUR);
    const there = w && `${w.kind === 'snow' ? 'snowing' : w.kind ? 'raining' : 'dry'} at ${titled(wetSt)}, ${dist(wetSt.km)} away`;
    const sky = seen ? `${cap(seen.words || 'nothing falling')} over you` + (w && !w.kind !== !seen.kind ? `, but it’s ${there}.` : '.') : w ? `${cap(there)}, as of ${ago(w.t)}.` : '';
    if (sky) fact(seen ? 'On the radar' : 'At the weather station', sky, seen && ['See the radar', 'radar']);
    const melt = radar.melt();
    if (melt && s && s.sky !== 'dry' && s.kind !== 'freezing') {
      fact('Rain or snow', melt[1] <= 0 ? 'Cold enough for snow right down to the water.'
        : melt[1] < 1500 ? `Snow from about ${height(melt[1])} above the sea and up, rain below that. Your spot is at about ${height(data.fc.elevation)}.`
        : 'Mild enough for rain on all the hills around here.');
    }
    const m = view.miss;
    if (m && Math.abs(m.value) >= 0.6) fact('Corrected just now', `The forecast was running ${gap(m.value)} too ${m.value > 0 ? 'warm' : 'cold'}, so the next few hours have been adjusted.`);
    fact('Track record', proof(true), ['Who’s right here', 'record']);
    const sun = S.sunTimes(now, state.place.lat, state.place.lon, data.off);
    if (sun.rise && sun.set) fact('Sun', `Up at ${show('time', sun.rise)}, down at ${show('time', sun.set)}.`);
    if (view.home.count && Math.abs(view.home.value) >= 0.15) fact('Your spot', `Your thermometer suggests it runs ${view.home.value > 0 ? 'warmer' : 'colder'} here, so the forecast is shifted by ${gap(view.home.value)}.`);
    $('facts').replaceChildren(...rows);
  }

  function renderWarning() {
    const list = state.warnings, w = list[0], b = $('warning');
    b.hidden = !w;
    if (!w) return;
    b.className = 'warning' + (w.colour ? ' ' + w.colour : '');
    $('warningName').textContent = cap(w.name);
    $('warningFrom').textContent = 'From Environment Canada' + (list.length > 1 ? `, with ${list.length - 1} more` : '');
    $('noticeBody').replaceChildren(...list.flatMap(x => [
      el('h3', x.colour ? { class: x.colour } : {}, cap(x.name)),
      el('small', {}, `${x.area}. Issued ${show('short', x.from)} at ${show('time', x.from)}.`), el('p', {}, x.text)]));
  }

  // The picture, and the colours of everything else, which follow it.
  const scene = S.create($('scene'), {
    onLine(y, metres) {
      const line = $('meltLine');
      line.hidden = y === null;
      if (y !== null) { line.style.top = `${y}px`; line.firstElementChild.textContent = `Snow above about ${height(metres)}`; }
    }
  });
  function paintSky() {
    const p = state.place, v = state.view, cur = v ? rightNow() : null, s = v ? skyNow() : null, seen = v ? radar.now() : null, falling = !!(s && s.sky !== 'dry');
    const words = $('say'), box = words.getBoundingClientRect();
    scene.set({
      t: nowSec(), off: state.data ? state.data.off : -new Date().getTimezoneOffset() * 60, lat: p.lat, lon: p.lon, halifax: E.km(p, HOME) < 45,
      cloud: !cur || !isNum(cur.cloud) ? 45 : falling ? Math.max(92, cur.cloud) : cur.cloud, wind: cur && isNum(cur.wind) ? cur.wind : 10, from: cur && isNum(cur.from) ? cur.from : 250,
      kind: falling ? s.kind || 'rain' : null, strength: (seen && seen.strength) || 2, melt: v ? radar.melt() : null,
      text: box.height ? box.bottom - parseFloat(getComputedStyle(words).paddingBottom) - $('scene').getBoundingClientRect().top : 0
    });
    const c = scene.tones(), set = (name, colour) => document.documentElement.style.setProperty(name, S.css(colour));
    set('--top', c.top); set('--mid', c.mid); set('--sea', c.sea); set('--deep', S.mix(c.sea, [0, 0, 0], 0.3));
    document.querySelector('meta[name=theme-color]').content = '#' + c.top.map(n => Math.round(n).toString(16).padStart(2, '0')).join('');
  }

  // ---------- Hour by hour ----------

  /*
   * A strip with a column for each hour: that hour's own sky on top, the temperature as the
   * waterline, rain and snow rising from the bottom, and the wind under that. On a phone it slides
   * sideways. With a mouse it all fits, and pointing at an hour reads it out underneath.
   */
  const fine = window.matchMedia('(hover: hover) and (pointer: fine)'), kept = new Map();
  const watch = new ResizeObserver(list => { for (const e of list) { const b = e.target; if (b.clientWidth && b.clientWidth !== b.drawnAt && b.draw) b.draw(); } });

  function hourWords(h, b) {
    const feel = isNum(h.wind) ? E.feels(h.temp, h.dew, h.wind) : h.temp, out = [el('p', {}, el('strong', {}, `${show('day', h.t)} ${show('hour', h.t)}`))];
    out.push(el('p', {}, el('strong', {}, deg(h.temp)), (deg(feel) !== deg(h.temp) ? `, feels like ${deg(feel)}` : '') + `. Likely between ${deg(h.lo)} and ${deg(h.hi)}.`));
    if (b) out.push(el('p', {}, el('strong', {}, pct(b.p)), ` chance of ${nameOf(b)}.` + (b.p >= 0.1 && b.snowy > 0.2 && b.snowy < 0.8 ? ` If it falls, ${pct(b.snowy)} likely as snow.` : '') +
      ` ${b.say} of ${b.of} forecasts expect it` + (b.say ? `, about ${amount(b.amount)}.` : '.')));
    if (isNum(h.wind)) out.push(el('p', {}, windWords(h)));
    return out;
  }

  function drawStrip(box, out, hours, blocks, { key, first = null, bleed = false }) {
    box.draw = () => drawStrip(box, out, hours, blocks, { key, first, bleed });
    const W = box.clientWidth, n = hours.length;
    box.drawnAt = W;
    if (!W || n < 2) return;
    const fits = fine.matches, pad = fits && bleed ? Math.max(6, (W - document.querySelector('.bar').clientWidth) / 2) : 6;
    const col = fits ? (W - 2 * pad) / n : 56, total = fits ? W : 2 * pad + n * col, every = [1, 2, 3, 6].find(k => col * k >= 44) || 12;
    const x = i => pad + (i + 0.5) * col, { lat, lon } = state.place, TALL = 296, FLOOR = 238;
    let lo = Math.min(...hours.map(h => h.temp)), hi = Math.max(...hours.map(h => h.temp));
    if (hi - lo < 4) { lo = (lo + hi) / 2 - 2; hi = lo + 4; }            // so a steady day doesn't look like a wild one
    const y = t => 152 - (t - lo) / (hi - lo) * 46, hold = v => clamp(v, 86, 178);
    const blockAt = t => blocks.find(b => t >= b.t && t < b.end);

    // The sky, a little of it for each moment.
    const sky = el('canvas'), g = sky.getContext('2d');
    sky.width = Math.max(2, Math.round(total / 6)); sky.height = 40;
    for (let px = 0; px < sky.width; px++) {
      const f = clamp(((px + 0.5) / sky.width * total - pad) / col - 0.5, 0, n - 1), i = Math.min(n - 2, Math.floor(f)), k = f - i, a = hours[i], b = hours[i + 1];
      const c = S.tones(S.sun(a.t + k * (b.t - a.t), lat, lon).alt, isNum(a.cloud) && isNum(b.cloud) ? a.cloud + (b.cloud - a.cloud) * k : 50);
      const fade = g.createLinearGradient(0, 0, 0, sky.height);
      fade.addColorStop(0, S.css(c.top)); fade.addColorStop(1, S.css(c.mid));
      g.fillStyle = fade; g.fillRect(px, 0, 1, sky.height);
    }

    const art = svg('svg', { viewBox: `0 0 ${total} ${TALL}`, height: TALL, 'aria-hidden': 'true' });
    const path = pts => pts.map(([a, b], i) => `${i ? 'L' : 'M'}${a.toFixed(1)} ${b.toFixed(1)}`).join('');
    const pts = hours.map((h, i) => [x(i), y(h.temp)]);
    art.append(svg('path', { class: 'sea', d: `M0 ${pts[0][1].toFixed(1)}L${path(pts).slice(1)}L${total} ${pts[n - 1][1].toFixed(1)}V${TALL}H0Z` }));
    art.append(svg('path', { class: 'band', d: path([...hours.map((h, i) => [x(i), hold(y(h.hi))]), ...hours.map((h, i) => [x(i), hold(y(h.lo))]).reverse()]) + 'Z' }));
    if (lo < 0 && hi > 0) art.append(svg('line', { class: 'zero', x1: 0, x2: total, y1: y(0), y2: y(0) }));
    art.append(svg('path', { class: 'curve', d: path(pts) }), svg('line', { class: 'floor', x1: 0, x2: total, y1: FLOOR + 0.5, y2: FLOOR + 0.5 }));
    for (const b of blocks) {
      const a = Math.max(pad, pad + (b.t - hours[0].t) / HOUR * col), z = Math.min(total - pad, pad + (b.end - hours[0].t) / HOUR * col), w = z - a - 3;
      if (w < 6 || b.p < 0.03) continue;
      const tall = Math.max(2, b.p * 60), top = FLOOR - tall, r = Math.min(4, tall, w / 2);
      art.append(svg('path', { class: `fall ${b.kind}`, d: `M${(a + 1.5).toFixed(1)} ${FLOOR}V${(top + r).toFixed(1)}q0 ${-r} ${r} ${-r}h${(w - 2 * r).toFixed(1)}q${r} 0 ${r} ${r}V${FLOOR}Z` }));
      if (b.p >= 0.15 && w >= 30) art.append(svg('text', { x: ((a + z) / 2).toFixed(1), y: (top - 5).toFixed(1), 'text-anchor': 'middle' }, pct(b.p)));
    }

    const cols = hours.map((h, i) => {
      const b = blockAt(h.t), hr = hourOf(h.t), named = every === 1 || hr % every === 0, name = pictureFor(b ? b.p : 0, b && b.kind, h.cloud, lit(h.t));
      const col1 = el('button', {
        type: 'button', class: 'hour' + (hr === 0 ? ' day' : ''), style: `left:${(x(i) - col / 2).toFixed(1)}px;width:${col.toFixed(1)}px`, tabindex: '-1', 'aria-pressed': 'false',
        'aria-label': `${show('day', h.t)} ${show('hour', h.t)}: ${deg(h.temp)}, ` + (b && b.p >= RAIN_LINE ? `${pct(b.p)} chance of ${nameOf(b)}` : cloudWord(h.cloud).toLowerCase() || 'no rain or snow expected')
      });
      if (!named) return col1;
      art.append(svg('text', { class: 'deg', x: x(i).toFixed(1), y: (y(h.temp) - 10).toFixed(1), 'text-anchor': 'middle' }, deg(h.temp)));
      col1.append(el('span', { class: 'at' }, i === 0 && first && every === 1 ? first : hr === 0 ? show('short', h.t) : show('hour', h.t)), icon(name));
      if (isNum(h.wind)) {
        const a = speedNo(h.wind), gust = speedNo(h.gust), blow = el('span', { class: 'blow' + (h.gust >= 60 ? ' strong' : '') });
        if (isNum(h.from) && a) { const arrow = svg('svg', { viewBox: '0 0 14 14', style: `transform:rotate(${Math.round(h.from + 180)}deg)` }); arrow.append(svg('path', { d: 'M7 .8l4 10.6L7 9 3 11.4z' })); blow.append(arrow); }
        blow.append(gust - a >= 10 ? `${a}/${gust}` : String(a));
        col1.append(blow);
      }
      return col1;
    });

    const roll = el('div', { class: 'roll', style: `width:${total}px` }, sky, art, ...cols), was = kept.get(key) || {};
    let at = -1;
    function pick(i, focus) {
      i = clamp(i, 0, n - 1);
      if (i === at) return;
      if (at >= 0) { cols[at].setAttribute('aria-pressed', 'false'); cols[at].tabIndex = -1; }
      at = i; cols[i].setAttribute('aria-pressed', 'true'); cols[i].tabIndex = 0;
      if (focus) cols[i].focus();
      kept.set(key, { ...kept.get(key), t: hours[i].t });
      out.replaceChildren(...hourWords(hours[i], blockAt(hours[i].t)));
    }
    const under = e => cols.indexOf(e.target.closest('.hour'));
    roll.addEventListener('click', e => { if (under(e) >= 0) pick(under(e)); });
    if (fits) roll.addEventListener('pointermove', e => { if (under(e) >= 0) pick(under(e)); });
    roll.addEventListener('keydown', e => {
      const move = { ArrowRight: 1, ArrowLeft: -1, Home: -n, End: n }[e.key];
      if (move) { e.preventDefault(); pick(at + move, true); }
    });
    box.replaceChildren(roll);
    box.scrollLeft = was.left || 0;
    box.onscroll = () => { kept.set(key, { ...kept.get(key), left: box.scrollLeft }); };
    pick(Math.max(0, hours.findIndex(h => h.t === was.t)));
  }

  function renderStrip() {
    const start = Math.floor(nowSec() / HOUR) * HOUR, end = start + 48 * HOUR;
    const hours = state.view.hours.filter(h => h.t >= start && h.t < end), blocks = state.view.blocks.filter(b => b.end > start && b.t < end);
    drawStrip($('strip'), $('hourSay'), hours, blocks, { key: 'main', first: 'Now', bleed: true });
    $('bandNote').textContent = (hours.some(h => h.temp < 0) && hours.some(h => h.temp > 0) ? 'The dotted line is freezing. ' : '') + (state.view.skill[1].record
      ? 'The pale band around it is where the temperature should land 8 times out of 10, going by past misses.'
      : 'The pale band around it shows how far apart the forecasts are, because there’s no track record to judge it by yet.');
    $('windUnit').textContent = speedUnit();
    const kinds = ['rain', 'snow', 'mixed', 'freezing'].filter(k => blocks.some(b => b.p >= 0.05 && b.kind === k));
    $('stripKey').replaceChildren(...kinds.map(k => el('li', {}, el('span', { class: `key one ${k}` }, el('i')), { rain: 'Rain', snow: 'Snow', mixed: 'Could be either', freezing: 'Freezing rain' }[k])));
  }

  // ---------- The week ----------

  function renderWeek() {
    const { hours, blocks } = state.view, now = nowSec(), today = dayNo(now), days = [];
    for (let d = today; d < today + 7; d++) {
      const all = hours.filter(h => dayNo(h.t) === d);
      if (all.length < 18) continue;
      const hi = all.reduce((a, b) => (b.temp > a.temp ? b : a)), lo = all.reduce((a, b) => (b.temp < a.temp ? b : a));
      const bs = blocks.filter(b => dayNo(b.t) === d && b.end > now);
      const peak = bs.length ? bs.reduce((a, b) => (b.p > a.p ? b : a)) : null;
      const light = all.filter(h => lit(h.t)).map(h => h.cloud).filter(isNum);
      let ahead = all.filter(h => h.t >= now - HOUR);
      if (ahead.length < 4) ahead = hours.filter(h => h.t >= now - HOUR).slice(0, 8);       // late at night, run on into tomorrow
      days.push({ d, t: all[12].t, hi, lo, peak, cloud: light.length ? light.reduce((a, b) => a + b, 0) / light.length : null, gust: Math.max(0, ...ahead.map(h => h.gust || 0)), ahead });
    }
    const min = Math.min(...days.map(d => d.lo.lo)), max = Math.max(...days.map(d => d.hi.hi)), at = v => (v - min) / (max - min || 1) * 100;
    const seg = (a, b, colour) => el('i', { style: `left:${at(a).toFixed(1)}%;width:${(at(b) - at(a)).toFixed(1)}%` + (colour ? `;background:${colour}` : '') });
    for (const b of $('days').querySelectorAll('.strip')) watch.unobserve(b);
    $('days').replaceChildren(...days.map(x => {
      const p = x.peak ? x.peak.p : 0, kind = x.peak ? { rain: 'rain', snow: 'snow', mixed: 'rain or snow', freezing: 'freezing rain' }[x.peak.kind] : 'rain';
      const name = x.d === today ? 'Today' : x.d === today + 1 ? 'Tomorrow' : show('day', x.t), near = x.peak && show('hour', Math.max(x.peak.t, now));
      const words = (p >= 0.6 ? `${cap(kind)}, ${pct(p)} chance near ${near}` : p >= RAIN_LINE ? `Maybe ${kind}, ${pct(p)} chance near ${near}`
        : (cloudWord(x.cloud) || 'Dry') + (p >= 0.1 ? `, ${pct(p)} chance of ${kind}` : '')) + (x.gust >= 50 ? `. Gusts to ${speedNo(x.gust)} ${speedUnit()}` : '') + '.';
      // Blue for the part of the day below freezing, warm for the part above.
      const zero = clamp((0 - x.lo.temp) / (x.hi.temp - x.lo.temp || 1) * 100, 0, 100).toFixed(0);
      const range = el('span', { class: 'range' }, el('span', {}, el('span', { class: 'sr' }, 'Low '), deg(x.lo.temp)),
        el('span', { class: 'track' }, seg(x.lo.lo, x.hi.hi), seg(x.lo.temp, x.hi.temp, `linear-gradient(90deg, var(--cold) ${zero}%, var(--warm) ${zero}%)`)),
        el('strong', {}, el('span', { class: 'sr' }, 'High '), deg(x.hi.temp)));
      const chevron = svg('svg', { class: 'icon chev', viewBox: '0 0 24 24', 'aria-hidden': 'true' }); chevron.append(svg('path', { d: 'M6 9l6 6 6-6' }));
      const box = el('div', { class: 'strip', role: 'group', 'aria-label': `${name}, hour by hour. The arrow keys move between hours.` }), out = el('div', { class: 'hour-say', 'aria-live': 'polite' });
      const more = el('details', { name: 'day' }, el('summary', {}, el('b', {}, name), icon(pictureFor(p, x.peak && x.peak.kind, x.cloud, true)), range, el('small', {}, words), chevron), box, out);
      more.addEventListener('toggle', () => {
        if (!more.open) { if (state.openDay === x.d) state.openDay = null; return; }
        state.openDay = x.d;
        const last = x.ahead[x.ahead.length - 1].t;
        drawStrip(box, out, x.ahead, blocks.filter(b => b.end > x.ahead[0].t && b.t <= last), { key: 'day' + x.d });
        watch.observe(box);
      });
      if (state.openDay === x.d) more.open = true;
      return el('li', {}, more);
    }));
  }

  // ---------- The record ----------

  function renderRecord() {
    const { skill } = state.view, { hist } = state.data;
    $('recordLead').textContent = proof(false);
    if (state.measure === 'kind') state.lead = 1;       // only kept for a day ahead
    for (const i of document.getElementsByName('lead')) { i.checked = Number(i.value) === state.lead; i.disabled = state.measure === 'kind' && i.value !== '1'; }
    const s = skill[state.lead], r = s.record;
    $('recordBody').hidden = !r;
    if (!r) return;
    const st = hist.station, wetSt = hist.rainStation, where = wetSt && wetSt.id !== st.id ? titled(wetSt) : titled(st);
    const kinds = hist.rows.kinds && hist.rows.kinds.ours.n >= 10 ? hist.rows.kinds : null;
    const all = [{ name: 'This app', from: 'The others, corrected and weighted', us: true, ...r.blend, kind: kinds && kinds.ours },
      ...MODELS.map((m, i) => ({ name: m.name, from: m.from, weight: s.temp.weight[i], ...r.models[i], kind: kinds && kinds.models[i], vs: kinds && kinds.vs && kinds.vs[i] }))];
    const lean = v => (Math.abs(v) < 0.25 ? 'No lean either way' : `Leans ${gap(v)} ${v > 0 ? 'too warm' : 'too cold'}`), share = (a, b) => `${Math.round(100 * a / b)}%`;
    let rows, note;
    if (state.measure === 'temp') {
      const list = all.filter(x => isNum(x.off)).sort((a, b) => a.off - b.off), worst = Math.max(...list.map(x => x.off));
      rows = list.map(x => ({ ...x, value: gap(x.off), bar: x.off / worst, more: x.us ? `${x.from}. ${lean(x.lean)}.` : `${x.from}. ${lean(x.lean)}. Counts for ${Math.round(x.weight * 100)}% of this app’s temperature.` }));
      note = `The average miss against what ${titled(st)} measured over ${r.days} days. Shorter is better.`;
    } else if (state.measure === 'fall') {
      const list = all.filter(x => x.n && x.hit + x.miss + x.cry > 0).map(x => ({ ...x, score: x.hit / (x.hit + x.miss + x.cry) })).sort((a, b) => b.score - a.score);
      rows = list.map(x => ({ ...x, value: share(x.hit, x.hit + x.miss + x.cry), bar: x.score, more: `${x.us ? '' : x.from + '. '}Caught ${x.hit} of the ${x.hit + x.miss} times it rained or snowed, with ${x.cry} false ${x.cry === 1 ? 'alarm' : 'alarms'}.` }));
      note = r.wetSeen ? `How often rain or snow really came when it was forecast, with misses and false alarms both counting against it. Checked at ${where}. Longer is better.`
        : 'It hasn’t rained or snowed here in that time, so there’s nothing to judge yet.';
    } else {
      const list = all.filter(x => x.kind && x.kind.n >= 10).map(x => ({ ...x, score: x.kind.right / x.kind.n })).sort((a, b) => b.score - a.score);
      // Side by side on the same hours, because that's the only fair way to compare two of them.
      const beside = x => (!x.vs || x.vs.n < 10 ? '' : x.vs.n === x.kind.n ? ` On those same hours, this app was right ${x.vs.ours} times.` : ` On the ${x.vs.n} hours this app also made a call, it was right ${x.vs.theirs} times and this app ${x.vs.ours}.`);
      rows = list.map(x => ({ ...x, value: share(x.kind.right, x.kind.n), bar: x.score, more: `${x.us ? '' : x.from + '. '}Right ${x.kind.right} of ${x.kind.n} times.${beside(x)}` }));
      note = kinds ? `How often each called rain or snow correctly a day ahead, in the hours when something fell and it was close to freezing. Checked at ${where}. Each one is only scored on the hours it expected something to fall, so they aren’t all judged on the same hours. Longer is better.`
        : 'There hasn’t been enough rain or snow close to freezing here to score this yet.';
    }
    $('recordNote').textContent = note;
    $('ranking').replaceChildren(...rows.map(x => el('li', x.us ? { class: 'us' } : {},
      el('div', { class: 'who' }, el('span', {}, x.name), el('span', {}, x.value)),
      el('div', { class: 'meter' }, el('i', { style: `width:${(x.bar * 100).toFixed(1)}%` })), el('small', {}, x.more))));
    $('recordFoot').textContent = `Rain and snow are counted in 3-hour blocks. This app’s row is a fair replay: for each day it could only learn from readings taken before that forecast was made, and it counts as calling rain at a ${Math.round(RAIN_LINE * 100)}% chance or more. To tell rain from snow it goes by its own temperature and by three of the forecasts, GFS, ICON and GEM. That recipe was settled on two winters at Halifax’s two airports, where it was right 89% of the time close to freezing on winters it hadn’t been tuned on. Environment Canada’s and The Weather Network’s own forecasts aren’t listed because their old ones aren’t published to check against. GEM is the Canadian computer model behind Environment Canada’s.`;
  }

  // ---------- Your reports ----------

  function renderReports() {
    const mine = myReports().sort((a, b) => b.t - a.t), home = state.view.home;
    $('reportsNote').textContent = !mine.length
      ? 'Nothing yet. Reports of rain or snow outweigh the station’s, and thermometer readings shift the forecast to suit your spot.'
      : home.count ? (Math.abs(home.value) < 0.15 ? 'Your thermometer matches the forecast so far, so no adjustment is needed.'
        : `Your thermometer suggests your spot runs ${home.value > 0 ? 'warmer' : 'colder'}, so the forecast is shifted by ${gap(home.value)}.`)
        : 'Add a thermometer reading next time to tune the temperature to your spot.';
    const said = { dry: 'Dry', rain: 'Rain', snow: 'Snow' };
    $('reports').replaceChildren(...mine.slice(0, 30).map(r => el('li', {},
      el('span', {}, `${show('date', r.t)}, ${show('time', r.t)}: ${said[r.sky]}` + (isNum(r.temp) ? `, ${deg(r.temp)}` : '')),
      el('button', { type: 'button', 'aria-label': `Delete report from ${show('date', r.t)}, ${show('time', r.t)}`, onclick: () => removeReport(r) }, 'Delete'),
      el('small', {}, isNum(r.chance) ? `Forecast said ${pct(r.chance)} chance of rain or snow` + (isNum(r.shown) ? `, ${deg(r.shown)}` : '') : ''))));
  }

  function saveReports() { return store.set('reports', state.reports); }

  function removeReport(r) {
    state.reports = state.reports.filter(x => x !== r);
    saveReports(); compute(); render();
  }

  $('reportForm').addEventListener('submit', e => {
    e.preventDefault();
    if (!state.view) return;
    const sky = new FormData(e.target).get('sky'), raw = $('reportTemp').value.trim(), t = nowSec();
    const typed = raw === '' ? null : Number(raw), temp = typed === null ? null : F() ? (typed - 32) * 5 / 9 : typed;
    const h = state.view.hours.reduce((a, b) => (Math.abs(b.t - t) < Math.abs(a.t - t) ? b : a));
    // Catches °C typed as °F and similar slips before they skew the forecast.
    if (temp !== null && (!isNum(temp) || Math.abs(temp - h.temp) > 15)) {
      $('reportMsg').textContent = `That’s very far from the ${deg(h.temp)} expected. Check the number and that you’re using °${state.units}.`;
      return;
    }
    const b = state.view.blocks.find(k => t >= k.t && t < k.end);
    const base = E.expectedAt(state.view.hours, t, state.view.stationMiss);
    state.reports.push({ place: placeKey(state.place), t, sky, temp, base, shown: h.temp, chance: b ? b.forecastP : null, calls: b ? b.mm : null });
    const saved = saveReports();
    e.target.reset(); compute(); render();
    $('reportMsg').textContent = saved ? 'Report saved. The forecast has been updated.' : 'Report used for now, but this browser won’t let the page save it.';
  });

  // ---------- Choosing a place ----------

  const setup = $('setup');
  const placeButton = (p, area) => el('li', {}, el('button', { type: 'button', onclick: () => choose(p) }, el('strong', {}, area ? p.name.split(',')[0] : p.name), area ? ' ' : null, area ? el('span', {}, area) : null));
  function openSetup() {
    const recent = store.get('places', []).filter(p => placeKey(p) !== placeKey(state.place));
    $('q').value = ''; $('searchMsg').textContent = recent.length ? 'Places you’ve used' : '';
    $('results').replaceChildren(...recent.map(p => placeButton(p)));
    setup.showModal();
  }
  function choose(place) {
    store.set('places', [place, ...store.get('places', [state.place]).filter(p => placeKey(p) !== placeKey(place))].slice(0, 6));
    Object.assign(state, { place, data: null, view: null, warnings: [], openDay: null, shownAt: 0 });
    store.set('place', place);
    kept.clear();
    $('todayBody').hidden = true; $('warning').hidden = true; $('reportMsg').textContent = ''; $('recordBody').hidden = true;
    for (const id of ['nowTemp', 'nowSky', 'nowMore', 'iceNote', 'recordLead']) $(id).textContent = '';
    $('headline').textContent = 'Getting the forecast…'; $('days').replaceChildren();
    if (setup.open) setup.close();
    paintSky(); load();
  }
  $('placeBtn').addEventListener('click', openSetup);
  // A tap outside a sheet closes it.
  for (const sheet of document.querySelectorAll('dialog')) {
    sheet.addEventListener('click', e => { const r = sheet.getBoundingClientRect(); if (e.target === sheet && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)) sheet.close(); });
  }
  $('warning').addEventListener('click', () => $('notice').showModal());

  $('searchForm').addEventListener('submit', async e => {
    e.preventDefault();
    const name = $('q').value.trim();
    if (name.length < 2) { $('searchMsg').textContent = 'Type at least two letters.'; return; }
    $('searchMsg').textContent = 'Searching…'; $('results').replaceChildren();
    try {
      const found = (await get('https://geocoding-api.open-meteo.com/v1/search?' + query({ name, count: 8, language: 'en' }))).results || [];
      if ($('q').value.trim() !== name) return;
      $('searchMsg').textContent = found.length ? '' : `Nothing found for “${name}”. Try the town’s name alone, without the province or country.`;
      $('results').replaceChildren(...found.map(r => placeButton(
        { name: [r.name, r.admin1 && r.admin1 !== r.name ? r.admin1 : r.country].filter(Boolean).join(', '), lat: r.latitude, lon: r.longitude },
        [r.admin1, r.country].filter(Boolean).join(', '))));
    } catch { $('searchMsg').textContent = 'The search didn’t go through. Check your internet connection and try again.'; }
  });

  $('locate').addEventListener('click', () => {
    const fail = 'This device didn’t share its location. Search for your town instead.';
    if (!navigator.geolocation) { $('searchMsg').textContent = fail; return; }
    $('searchMsg').textContent = 'Waiting for your location…';
    navigator.geolocation.getCurrentPosition(
      p => choose({ name: 'My location', lat: +p.coords.latitude.toFixed(3), lon: +p.coords.longitude.toFixed(3) }),
      () => { $('searchMsg').textContent = fail; }, { timeout: 15000, maximumAge: 600000 });
  });

  // ---------- Page ----------

  function render() {
    $('todayBody').hidden = false;
    renderTop(); renderWarning(); renderStrip(); renderWeek(); renderRecord(); renderReports(); paintSky();
  }
  const radar = window.Radar.create({
    get, ago, dist, deg, store, miles: F, time: t => show('time', t),
    onPick: spot => { choose({ name: 'Your spot', ...spot }); go('today'); },
    onChange: () => { if (state.view) { compute(); render(); } }      // it may show rain the forecast didn't
  });

  // A phone shows one section at a time. A computer shows them all, so there it just scrolls.
  const narrow = window.matchMedia('(max-width: 899px)'), TABS = ['today', 'radar', 'week', 'record'];
  function openTab(name, quiet) {
    document.body.dataset.tab = name;
    for (const b of document.querySelectorAll('.tabs button')) { if (b.dataset.open === name) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); }
    radar.free(narrow.matches && name === 'radar');      // nothing to scroll behind the map there, so one finger moves it
    if (quiet) return;
    window.scrollTo(0, 0);
    try { history.replaceState(history.state, '', name === 'today' ? location.pathname + location.search : '#' + name); } catch { /* some browsers won't on a file */ }
    if (name === 'today') paintSky();
  }
  function go(name) { if (narrow.matches) openTab(name); else $(name).scrollIntoView({ behavior: 'smooth', block: 'start' }); }
  for (const b of document.querySelectorAll('.tabs button')) b.addEventListener('click', () => openTab(b.dataset.open));
  narrow.addEventListener('change', () => openTab(document.body.dataset.tab, true));
  openTab(TABS.includes(location.hash.slice(1)) ? location.hash.slice(1) : 'today', true);

  for (const i of document.getElementsByName('units')) {
    i.checked = i.value === state.units;
    i.addEventListener('change', () => { state.units = i.value; store.set('units', i.value); if (state.view) { render(); radar.redraw(); } });
  }
  for (const i of document.getElementsByName('lead')) i.addEventListener('change', () => { state.lead = Number(i.value); if (state.view) renderRecord(); });
  for (const i of document.getElementsByName('measure')) i.addEventListener('change', () => { state.measure = i.value; if (state.view) renderRecord(); });
  $('refresh').addEventListener('click', () => { load(); radar.tick(); });

  watch.observe($('strip'));
  let settling = 0;
  new ResizeObserver(() => { cancelAnimationFrame(settling); settling = requestAnimationFrame(paintSky); }).observe($('say'));
  const maybeRefresh = () => { if (document.hidden) return; if (nowSec() - state.loadedAt > REFRESH) load(); radar.tick(); paintSky(); };
  document.addEventListener('visibilitychange', maybeRefresh);
  window.addEventListener('pageshow', e => { if (e.persisted) maybeRefresh(); });
  setInterval(maybeRefresh, 60000);

  paintSky();
  load();
})();
