/*
 * The forecasting maths. No page code in here, so tests.html can run it alone.
 *
 * The idea: take what each weather model said 1, 3 and 5 days ahead, compare it with
 * what a nearby station measured, then correct and weight the models by that record.
 *
 * Temperatures are always °C and times are always Unix seconds.
 */
(function (root) {
  'use strict';
  const P = root.Precip;

  const HOUR = 3600;
  const DAY = 86400;
  const BLOCK = 3 * HOUR;          // rain is judged in 3-hour blocks
  const LEADS = [1, 3, 5];         // days ahead that we have a record for
  const WET_MM = 0.2;              // a model "says rain" at this much in a block
  const HALF_LIFE = 15 * DAY;      // recent errors count for more
  const MIN_TRAIN = 8 * DAY;       // history needed before we judge ourselves
  const REPORT_WEIGHT = 3;         // your own report counts as three station blocks
  // Call it rain from this chance up. Checked on 8 cities, 60 days each (Dec 2026): 0.35 found
  // rain about as well as the best single model, while 0.5 missed too much of it.
  const RAIN_LINE = 0.35;

  const MODELS = [
    { id: 'ecmwf_ifs025', name: 'ECMWF', from: 'Europe' },
    { id: 'gfs_seamless', name: 'GFS', from: 'United States' },
    { id: 'icon_seamless', name: 'ICON', from: 'Germany' },
    { id: 'gem_seamless', name: 'GEM', from: 'Canada' },
    { id: 'ukmo_seamless', name: 'Met Office', from: 'United Kingdom' },
    { id: 'meteofrance_seamless', name: 'Météo-France', from: 'France' },
    { id: 'jma_seamless', name: 'JMA', from: 'Japan' }
  ];

  const isNum = v => typeof v === 'number' && Number.isFinite(v);

  // ---------- Station reports ----------

  // Reads the coded weather in an airport report. Returns 'rain', 'snow' or null.
  function precipKind(codes) {
    let kind = null;
    for (const raw of (codes || '').trim().split(/\s+/)) {
      const c = raw.replace(/^[+-]/, '');
      // VC = only in the vicinity. BL and DR = old snow being blown about.
      if (!c || /^(VC|BL|DR)/.test(c)) continue;
      if (/SN|SG|PL|GS/.test(c)) return 'snow';
      if (/RA|DZ|GR|UP/.test(c)) kind = 'rain';
    }
    return kind;
  }

  // The same codes for telling plain rain from plain snow. A mix, or ice pellets, is neither.
  function plainKind(codes) {
    const c = (codes || '').trim().split(/\s+/).filter(x => !/^[+-]?(VC|BL|DR)/.test(x)).join(' '), snow = /SN|SG|GS/.test(c), rain = /RA|DZ/.test(c);
    return /PL/.test(c) || snow === rain ? null : snow ? 'snow' : 'rain';
  }

  function parseObs(csv) {
    const lines = csv.trim().split(/\r?\n/);
    const head = lines.shift().split(',');
    const at = name => head.indexOf(name);
    const iS = at('station'), iT = at('valid'), iC = at('tmpc'), iW = at('wxcodes'), iP = at('p01m');
    if (iT < 0 || iC < 0) throw new Error('Unexpected station data');
    const num = s => (s === undefined || s === '' ? null : Number(s));
    const out = [];
    for (const line of lines) {
      const f = line.split(',');
      const t = Date.parse(f[iT].replace(' ', 'T') + 'Z') / 1000;
      if (!isNum(t)) continue;
      const temp = num(f[iC]), mm = num(f[iP]);
      const kind = precipKind(f[iW]);
      out.push({
        id: iS < 0 ? '' : f[iS], t,
        temp: isNum(temp) ? temp : null,
        kind: kind || (isNum(mm) && mm >= WET_MM ? 'rain' : null),
        plain: plainKind(f[iW]),
        coded: !!f[iW]
      });
    }
    return out.sort((a, b) => a.t - b.t);
  }

  // The reading closest to each whole hour, if there is one within 35 minutes.
  function hourlyTemps(obs) {
    const best = new Map();
    for (const o of obs) {
      if (o.temp === null) continue;
      const h = Math.round(o.t / HOUR) * HOUR;
      const gap = Math.abs(o.t - h);
      if (gap > 35 * 60) continue;
      const had = best.get(h);
      if (!had || gap < had.gap) best.set(h, { gap, temp: o.temp });
    }
    return best;
  }

  const blockOf = (t, off) => Math.floor((t + off) / BLOCK) * BLOCK - off;

  function wetBlocks(obs, off) {
    const blocks = new Map();
    for (const o of obs) {
      const k = blockOf(o.t, off);
      const b = blocks.get(k) || { hours: new Set(), wet: false };
      b.hours.add(Math.floor(o.t / HOUR));
      if (o.kind) b.wet = true;
      blocks.set(k, b);
    }
    return blocks;
  }

  // Temperature and weather can need different stations. Plenty of automatic ones never report
  // rain or snow, and silence isn't the same as dry. Takes the closest that's good for each.
  // Averaging several was tried in Halifax and was no closer (5 stations, 60 days, Dec 2026).
  function pickStations(near, obs, hoursWanted) {
    const own = s => obs.filter(o => o.id === s.id), half = hoursWanted / 2;
    return {
      station: near.find(s => hourlyTemps(own(s)).size >= half) || null,
      rainStation: near.find(s => own(s).some(o => o.coded || o.kind) &&
        new Set(own(s).map(o => Math.floor(o.t / HOUR))).size >= half) || null
    };
  }

  // ---------- Lining forecasts up with what happened ----------

  // Totals per 3-hour block. The value stamped 15:00 is what fell from 14:00 to 15:00.
  function blockTotals(time, series, off) {
    const blocks = new Map();
    time.forEach((t, i) => {
      const k = blockOf(t - 1, off);
      let b = blocks.get(k);
      if (!b) blocks.set(k, b = { mm: series.map(() => 0), n: series.map(() => 0) });
      series.forEach((s, m) => {
        // The archive holds small negative amounts (rounding upstream). Rain can't be negative.
        if (s && isNum(s[i])) { b.mm[m] += Math.max(0, s[i]); b.n[m]++; }
      });
    });
    for (const b of blocks.values()) b.mm = b.mm.map((v, m) => (b.n[m] === 3 ? v : null));
    return blocks;
  }

  // An hour counts as wet when at least half the models with a forecast expect something measurable to fall in it.
  const wetHour = mm => { let n = 0, k = 0; for (const v of mm) if (isNum(v)) { n++; if (v >= 0.1) k++; } return n > 0 && k >= n / 2; };

  // Rain can be judged at a different station, using the forecasts made for that spot.
  function buildHistory(prev, obs, off, rainPrev = prev, rainObs = obs) {
    const temps = hourlyTemps(obs);
    const wet = wetBlocks(rainObs, off);
    // A station that never reports weather can't tell us whether it rained.
    const canJudgeRain = rainObs.some(o => o.coded || o.kind);
    const out = {};
    for (const lead of LEADS) {
      const col = (from, v) => MODELS.map(m => from.hourly[`${v}_previous_day${lead}_${m.id}`] || null);
      const T = col(prev, 'temperature_2m'), R = col(rainPrev, 'precipitation'), temp = [], rain = [];
      // Each hour also notes whether rain or snow was expected, as long as both sets of forecasts cover the same hours.
      const lined = rainPrev.hourly.time.length === prev.hourly.time.length && rainPrev.hourly.time[0] === prev.hourly.time[0];
      prev.hourly.time.forEach((t, i) => {
        const o = temps.get(t);
        if (!o) return;
        const f = T.map(s => (s && isNum(s[i]) ? s[i] : null));
        if (!f.some(isNum)) return;
        const row = { t, obs: o.temp, f };
        if (lined && wetHour(R.map(s => (s && isNum(s[i]) ? s[i] : null)))) row.wet = 1;
        temp.push(row);
      });
      if (canJudgeRain) {
        for (const [k, b] of blockTotals(rainPrev.hourly.time, col(rainPrev, 'precipitation'), off)) {
          const seen = wet.get(k);
          if (seen && seen.hours.size >= 2 && b.mm.some(isNum)) {
            rain.push({ t: k, obs: seen.wet, mm: b.mm, w: 1 });
          }
        }
        rain.sort((a, b) => a.t - b.t);
      }
      out[lead] = { temp, rain };
    }
    return out;
  }

  // ---------- Rain or snow, a day ahead ----------


  // The share of a model's rain that it expects as snow, or null if it expects nothing.
  // The service gives snow in cm at a fixed 0.7 cm for each mm of water.
  const snowShare = (mm, cm) => (isNum(mm) && isNum(cm) && mm >= 0.05 ? Math.min(1, cm / 0.7 / mm) : null);

  /*
   * Which way it leans, on the same scale as in precip.js: above 0 for snow, below for rain. Takes
   * our own temperature (as a wet-bulb) and what three of the models expect: GFS, ICON and GEM,
   * counted equally. When it's below freezing their vote for rain counts for more, because it means
   * warm air higher up: that's how freezing rain happens.
   *
   * Settled on two winters and a bit (Nov 2024 to Dec 2026) of day-ahead forecasts at Halifax's two
   * airports, one inland on high ground and one by the harbour: 1,006 hours of plain rain or snow
   * within a few degrees of freezing. Each winter was called by a version fitted to the other
   * winters only, and that was right 88.7% of the time. The recipe before it, which gave every
   * model a say according to its recent record, was right 83.5%. Things that were tried and didn't
   * help on winters held back: a say for the other models (they made it worse), each of the three
   * weighted by its own record (the best one changes from winter to winter), wind direction, and
   * how hard it was expected to fall.
   */
  const VOTERS = ['gfs_seamless', 'icon_seamless', 'gem_seamless'].map(id => MODELS.findIndex(m => m.id === id));
  const KIND = { base: 1.38, warm: -1.68, cold: -0.66, vote: 3.12, ice: -1.85 };
  function kindLean(wet, shares) {
    let s = 0, n = 0;
    for (const m of VOTERS) if (isNum(shares[m])) { s += shares[m]; n++; }
    const snow = n ? s / n : 0.5, cold = Math.min(1, Math.max(0, (0.5 - wet) / 1.5));
    return KIND.base + KIND.warm * Math.max(0, wet) + KIND.cold * Math.max(-6, Math.min(0, wet)) + KIND.vote * (snow - 0.5) + KIND.ice * cold * (1 - snow);
  }

  // How far the air is from saturated, going by the models we trust most on temperature.
  function dryness(model, f, d) {
    let s = 0, w = 0;
    f.forEach((t, m) => { if (isNum(t) && isNum(d[m])) { s += model.weight[m] * Math.max(0, t - d[m]); w += model.weight[m]; } });
    return w ? s / w : 1;
  }

  /*
   * Scores rain-or-snow calls made a day ahead for a station with weather reports, counting only
   * hours when it was close to freezing. Ours is replayed one day at a time, so it only knows what
   * had happened by then.
   */
  function judgeKinds(prev, obs, off) {
    const col = v => MODELS.map(m => prev.hourly[`${v}_previous_day1_${m.id}`] || []), T = col('temperature_2m'), D = col('dew_point_2m'), R = col('precipitation'), S = col('snowfall');
    const temps = hourlyTemps(obs), fell = new Map(), rows = [], pick = (a, i) => a.map(s => (isNum(s[i]) ? s[i] : null));
    for (const o of obs) if (o.plain && Math.abs(o.t - Math.round(o.t / HOUR) * HOUR) <= 1800) fell.set(Math.round(o.t / HOUR) * HOUR, o.plain);
    prev.hourly.time.forEach((t, i) => { const o = temps.get(t); if (o) rows.push({ t, obs: o.temp, f: pick(T, i), i, wet: wetHour(pick(R, i)) }); });
    const calls = [], ours = { right: 0, n: 0 };
    const upTo = cut => MODELS.map((_, m) => { const l = calls.filter(c => c.t < cut && c.ok[m] !== null); return { right: l.filter(c => c.ok[m]).length, n: l.length }; });
    let day = null, model = null;
    for (const r of rows) {
      const d = Math.floor((r.t + off) / DAY), cut = d * DAY - off - DAY, kind = fell.get(r.t);
      if (d !== day) { day = d; model = rows.length && cut - rows[0].t >= MIN_TRAIN ? trainTemp(rows.filter(x => x.t < cut), cut, off) : null; }
      if (!kind || r.obs < -2 || r.obs > 3) continue;
      const mm = pick(R, r.i), cm = pick(S, r.i), shares = mm.map((v, m) => snowShare(v, cm[m])), snow = kind === 'snow';
      let mine = null;
      if (model && shares.some(isNum)) {
        const t = predictTemp(model, r.f, r.t, off, r.wet);
        mine = kindLean(P.wetBulb(t, t - dryness(model, r.f, pick(D, r.i))), shares) > 0 === snow;
        ours.n++; if (mine) ours.right++;
      }
      calls.push({ t: r.t, mine, ok: shares.map(c => (c === null ? null : c > 0.5 === snow)) });
    }
    // A model is only scored on the hours it expected something to fall, which aren't the same hours
    // for each. So this also puts ours beside each one on just the hours that both made a call.
    const vs = MODELS.map((_, m) => { const both = calls.filter(c => c.mine !== null && c.ok[m] !== null); return { n: both.length, theirs: both.filter(c => c.ok[m]).length, ours: both.filter(c => c.mine).length }; });
    return { models: upTo(Infinity), ours, vs };
  }


  // ---------- Learning ----------

  const age = (ref, t) => Math.pow(0.5, Math.max(0, ref - t) / HALF_LIFE);
  const quarter = (t, off) => Math.floor((((t + off) % DAY) + DAY) % DAY / (6 * HOUR));

  // How warm or cold each model runs at each time of day, and how far to trust it.
  function trainTemp(rows, ref, off) {
    const acc = MODELS.map(() => ({ w: 0, e: 0, bw: [0, 0, 0, 0], be: [0, 0, 0, 0] }));
    for (const r of rows) {
      const w = age(ref, r.t), q = quarter(r.t, off);
      r.f.forEach((f, m) => {
        if (f === null) return;
        const e = w * (f - r.obs), a = acc[m];
        a.w += w; a.e += e; a.bw[q] += w; a.be[q] += e;
      });
    }
    // Thin evidence is pulled towards "no correction" so a few odd days can't swing it.
    const bias = acc.map(a => {
      const all = a.e / (a.w + 24);
      return a.bw.map((bw, q) => (a.be[q] + 24 * all) / (bw + 24));
    });
    const miss = MODELS.map(() => ({ w: 0, e: 0 }));
    for (const r of rows) {
      const w = age(ref, r.t), q = quarter(r.t, off);
      r.f.forEach((f, m) => {
        if (f === null) return;
        miss[m].w += w; miss[m].e += w * Math.abs(f - bias[m][q] - r.obs);
      });
    }
    const weight = miss.map(x => (x.w > 0 ? 1 / (Math.pow(x.e / x.w, 2) + 0.15) : 0));
    const model = normal({ bias, weight, wet: [0, 0] });
    /*
     * With every model corrected, the blend can still run off while rain or snow is falling, and by
     * a different amount close to freezing than in milder rain. So it learns its own miss in each,
     * with the same caution as above. Replayed a day ahead at four Maritime stations over winters
     * 2024-25 to 2026 (4,600 wet hours), ours ran 0.29 degrees too warm when wet, and 0.5 at the
     * harbour station Halifax's forecast is tuned on. Learning that at each place cut the average
     * miss in wet hours from 0.75 to 0.72 degrees, and close to freezing from 0.68 to 0.63. At the
     * harbour station it went from 0.79 to 0.71. Dry hours were left as they were. One flat amount
     * for everywhere did no better and made Sydney worse: the lean differs from place to place.
     * It takes the edge off the average. It doesn't rescue a single storm where every model is
     * a degree too warm, as on 20 Dec 2026.
     */
    const lean = [{ w: 0, e: 0 }, { w: 0, e: 0 }];
    for (const r of rows) {
      if (!r.wet) continue;
      const p = predictTemp(model, r.f, r.t, off);
      if (p === null) continue;
      const w = age(ref, r.t), u = nearFreezing(p);
      lean[0].w += w * u; lean[0].e += w * u * (p - r.obs);
      lean[1].w += w * (1 - u); lean[1].e += w * (1 - u) * (p - r.obs);
    }
    model.wet = lean.map(a => a.e / (a.w + 24));
    return model;
  }
  // 1 between -2.5 and 3.5 degrees, fading to nothing by -3.5 and 4.5.
  const nearFreezing = p => Math.min(1, Math.max(0, Math.min(p + 3.5, 4.5 - p)));

  function normal(model) {
    const sum = model.weight.reduce((a, b) => a + b, 0);
    model.weight = sum > 0 ? model.weight.map(w => w / sum) : MODELS.map(() => 1 / MODELS.length);
    return model;
  }

  // wet says rain or snow is expected that hour, which brings in what was learned about wet hours.
  function predictTemp(model, f, t, off, wet = false) {
    const q = quarter(t, off);
    let s = 0, w = 0;
    f.forEach((v, m) => {
      if (!isNum(v)) return;
      s += model.weight[m] * (v - model.bias[m][q]); w += model.weight[m];
    });
    if (w <= 0) return null;
    const p = s / w;
    if (!wet || !model.wet) return p;
    const u = nearFreezing(p);
    return p - u * model.wet[0] - (1 - u) * model.wet[1];
  }

  // 0 for dry, close to 1 once a model has a solid amount of rain.
  const soak = mm => 1 - Math.exp(-mm / 0.3);

  function vote(weight, mm) {
    let s = 0, w = 0;
    mm.forEach((v, m) => { if (isNum(v)) { s += weight[m] * soak(v); w += weight[m]; } });
    return w > 0 ? s / w : null;
  }

  function trainRain(rows, ref) {
    const acc = MODELS.map(() => ({ hit: 0, miss: 0, cry: 0 }));
    for (const r of rows) {
      const w = r.w * age(ref, r.t);
      r.mm.forEach((v, m) => {
        if (!isNum(v)) return;
        const said = v >= WET_MM;
        if (said && r.obs) acc[m].hit += w;
        else if (r.obs) acc[m].miss += w;
        else if (said) acc[m].cry += w;
      });
    }
    const weight = acc.map(a => Math.pow((a.hit + 0.5) / (a.hit + a.miss + a.cry + 1.5), 2));
    const model = normal({ weight });
    model.memory = rows
      .map(r => ({ v: vote(model.weight, r.mm), y: r.obs ? 1 : 0, w: r.w * age(ref, r.t) }))
      .filter(r => r.v !== null);
    return model;
  }

  // Of the past times the models leaned this way, how often did it really rain?
  function predictRain(model, mm) {
    const v = vote(model.weight, mm);
    if (v === null) return null;
    let y = 6 * (0.03 + 0.85 * v), n = 6;
    for (const r of model.memory) {
      const k = r.w * Math.exp(-Math.pow((v - r.v) / 0.12, 2) / 2);
      y += k * r.y; n += k;
    }
    return y / n;
  }

  // ---------- Judging everyone, ourselves included ----------

  function quantile(values, q) {
    if (!values.length) return null;
    const s = [...values].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.floor(q * s.length))];
  }

  /*
   * Replays the past one day at a time. Each day our blend may only learn from
   * readings that existed when that forecast was issued, so it can't cheat, and
   * every model is judged on exactly the same hours.
   */
  function backtest(hist, lead, off, line = RAIN_LINE) {
    const { temp, rain } = hist[lead];
    const dayOf = t => Math.floor((t + off) / DAY) * DAY - off;
    const names = MODELS.length + 1;                 // last entry is our blend
    const err = Array.from({ length: names }, () => ({ n: 0, abs: 0, sum: 0 }));
    const wet = Array.from({ length: names }, () => ({ hit: 0, miss: 0, cry: 0, n: 0 }));
    const ours = [];
    let days = 0, wetSeen = 0;
    if (!temp.length && !rain.length) return null;
    const first = Math.min(temp.length ? temp[0].t : Infinity, rain.length ? rain[0].t : Infinity);
    const last = Math.max(temp.length ? temp[temp.length - 1].t : 0, rain.length ? rain[rain.length - 1].t : 0);

    for (let d = dayOf(first); d <= last; d += DAY) {
      const cut = d - lead * DAY;
      if (cut - first < MIN_TRAIN) continue;
      const today = r => r.t >= d && r.t < d + DAY, before = r => r.t < cut;
      const tNow = temp.filter(today), rNow = rain.filter(today);
      if (!tNow.length && !rNow.length) continue;
      days++;
      if (tNow.length) {
        const model = trainTemp(temp.filter(before), cut, off);
        for (const r of tNow) {
          const all = [...r.f, predictTemp(model, r.f, r.t, off, r.wet)];
          all.forEach((f, m) => {
            if (f === null) return;
            const e = f - r.obs;
            err[m].n++; err[m].abs += Math.abs(e); err[m].sum += e;
            if (m === names - 1) ours.push(Math.abs(e));
          });
        }
      }
      if (rNow.length) {
        const model = trainRain(rain.filter(before), cut);
        for (const r of rNow) {
          if (r.obs) wetSeen++;
          const p = predictRain(model, r.mm);
          const says = [...r.mm.map(v => (isNum(v) ? v >= WET_MM : null)), p === null ? null : p >= line];
          says.forEach((s, m) => {
            if (s === null) return;
            wet[m].n++;
            if (s && r.obs) wet[m].hit++;
            else if (r.obs) wet[m].miss++;
            else if (s) wet[m].cry++;
          });
        }
      }
    }
    if (!days) return null;
    const row = m => ({
      off: err[m].n ? err[m].abs / err[m].n : null,
      lean: err[m].n ? err[m].sum / err[m].n : null,
      hours: err[m].n,
      ...wet[m]
    });
    return {
      lead, days, wetSeen,
      models: MODELS.map((_, m) => row(m)),
      blend: row(names - 1),
      likely: quantile(ours, 0.8)                    // 8 times in 10 we were this close
    };
  }

  // Your reports, one per 3-hour block. Seeing rain settles it, so that counts fully. Seeing
  // it dry only describes that moment, and it may have rained an hour later, so it counts less.
  function reportBlocks(reports, off, now) {
    const blocks = new Map();
    for (const r of reports) {
      if (!r.calls || now - r.t > 90 * DAY) continue;
      const k = blockOf(r.t, off), had = blocks.get(k), obs = r.sky !== 'dry' || !!(had && had.obs);
      blocks.set(k, { t: k, obs, mm: r.calls, w: obs ? REPORT_WEIGHT : 1 });
    }
    return [...blocks.values()];
  }

  function learn(hist, reports, off, now) {
    const skill = {};
    for (const lead of LEADS) {
      const h = hist ? hist[lead] : { temp: [], rain: [] };
      // Your reports describe the hours just ahead, so they only inform the short range.
      const mine = lead === 1 ? reportBlocks(reports, off, now) : [];
      skill[lead] = {
        temp: trainTemp(h.temp, now, off),
        rain: trainRain([...h.rain, ...mine], now),
        record: hist ? backtest(hist, lead, off) : null
      };
    }
    return skill;
  }

  // How much warmer or colder your thermometer runs than we expected. Uses the middle
  // value, and starts cautious: one reading moves the forecast a third of the way.
  function homeOffset(reports, now) {
    const d = reports
      .filter(r => isNum(r.temp) && isNum(r.base) && now - r.t < 60 * DAY)
      .map(r => r.temp - r.base).sort((a, b) => a - b);
    if (!d.length) return { value: 0, count: 0 };
    const mid = d.length % 2 ? d[(d.length - 1) / 2] : (d[d.length / 2 - 1] + d[d.length / 2]) / 2;
    const v = mid * d.length / (d.length + 2);
    return { value: Math.max(-6, Math.min(6, v)), count: d.length };
  }

  // ---------- The forecast itself ----------

  // Which records apply this far ahead, e.g. two days out is half "1 day", half "3 days".
  function leadMix(ahead) {
    const d = ahead / DAY;
    if (d <= 1) return [[1, 1]];
    if (d < 3) return [[1, (3 - d) / 2], [3, (d - 1) / 2]];
    if (d < 5) return [[3, (5 - d) / 2], [5, (d - 3) / 2]];
    return [[5, 1]];
  }

  function mixed(ahead, get) {
    let s = 0, w = 0;
    for (const [lead, k] of leadMix(ahead)) {
      const v = get(lead);
      if (isNum(v)) { s += k * v; w += k; }
    }
    return w > 0 ? s / w : null;
  }

  /*
   * If the forecast is off right now, it will probably be off the same way for a few hours.
   * Fading that correction over 6 hours cut the average miss by 41% one hour out and 18%
   * three hours out (4 cities, 50 days, Dec 2026), and did no harm further ahead.
   */
  const FADE = 6 * HOUR;

  // How far above a fresh reading the forecast sits. Positive means the forecast is too warm.
  function missAt(hours, reading) {
    const i = hours.findIndex(h => h.t > reading.t);
    if (i < 1) return null;
    const a = hours[i - 1], b = hours[i], k = (reading.t - a.t) / (b.t - a.t);
    const value = a.temp + k * (b.temp - a.temp) - reading.temp;
    return Math.abs(value) <= 12 ? { t: reading.t, value } : null;       // beyond that, suspect the sensor
  }


  // What to expect at your place at time t, before any adjustment for your spot. If the whole
  // area is off right now, that is taken out first, so it isn't mistaken for a quirk of yours.
  function expectedAt(hours, t, areaMiss) {
    const i = hours.findIndex(h => h.t > t);
    if (i < 1) return null;
    const a = hours[i - 1], b = hours[i], base = a.base + (t - a.t) / (b.t - a.t) * (b.base - a.base);
    return areaMiss ? base - areaMiss.value * Math.exp(-Math.abs(t - areaMiss.t) / FADE) : base;
  }

  // Knowing what's falling now helps with rain or snow too, but for less long: tested on those same
  // airports it took the next hour from 88% right to 94% and three hours on from 85% to 90%.
  const KIND_FADE = 3 * HOUR;
  // Further out it shouldn't sound as sure. Measured at Halifax airport over winters 2024-25 to
  // 2026 with forecasts made 3 and 5 days ahead (about 1,300 hours of rain or snow each): its odds
  // matched what happened best at about two-thirds strength at 3 days and about half at 5. The
  // call itself was right 78% and 73% of the time close to freezing, against 89% a day ahead.
  const sureness = ahead => mixed(ahead, L => ({ 1: 1, 3: 0.65, 5: 0.5 }[L]));

  // seen is what the live survey makes of your spot right now: { t, lean }, or null.
  function forecast(fc, skill, off, home, now, miss = null, seen = null) {
    const time = fc.hourly.time;
    const col = v => MODELS.map(m => fc.hourly[`${v}_${m.id}`] || null);
    const T = col('temperature_2m'), R = col('precipitation'), D = col('dew_point_2m'), S = col('snowfall'),
      K = col('cloud_cover'), W = col('wind_speed_10m'), G = col('wind_gusts_10m'), B = col('wind_direction_10m');
    const pick = (S, i) => S.map(s => (s && isNum(s[i]) ? s[i] : null));
    const mean = a => { const v = a.filter(isNum); return v.length ? v.reduce((x, y) => x + y, 0) / v.length : null; };

    const hours = [];
    time.forEach((t, i) => {
      const f = pick(T, i), ahead = t - now, mm = pick(R, i);
      const base = mixed(ahead, L => predictTemp(skill[L].temp, f, t, off, wetHour(mm)));
      if (base === null) return;
      const likely = mixed(ahead, L => skill[L].record && skill[L].record.likely);
      const said = f.filter(isNum);
      // With no record to go on, the spread between models is the honest range.
      const nudge = miss ? miss.value * Math.exp(-Math.abs(t - miss.t) / FADE) : 0;
      const temp = base + home - nudge;
      const cm = pick(S, i), dry = mixed(ahead, L => dryness(skill[L].temp, f, pick(D, i)));
      hours.push({
        t, base, temp, mm, lean: kindLean(P.wetBulb(temp, temp - dry), mm.map((v, m) => snowShare(v, cm[m]))) * sureness(ahead),
        lo: likely === null ? Math.min(temp, ...said) : temp - likely,
        hi: likely === null ? Math.max(temp, ...said) : temp + likely,
        models: f, cloud: mean(pick(K, i)), dew: temp - dry, ...breeze(pick(W, i), pick(G, i), pick(B, i))
      });
    });

    if (seen) {
      const i = hours.findIndex(h => h.t > seen.t), a = hours[i - 1], b = hours[i];
      if (i > 0) {
        const gap = seen.lean - (a.lean + (b.lean - a.lean) * (seen.t - a.t) / (b.t - a.t));
        for (const h of hours) if (h.t >= a.t) h.lean += gap * Math.exp(-Math.max(0, h.t - seen.t) / KIND_FADE);
      }
    }
    for (const h of hours) h.snow = P.chance(h.lean);
    const blocks = [];
    for (const [k, b] of blockTotals(time, R, off)) {
      const p = mixed(k + BLOCK / 2 - now, L => predictRain(skill[L].rain, b.mm));
      if (p === null) continue;
      const have = b.mm.filter(isNum), wet = have.filter(v => v >= WET_MM);
      blocks.push({ t: k, end: k + BLOCK, p, mm: b.mm, say: wet.length, of: have.length, amount: mean(wet) || 0, ...fallIn(hours.filter(h => h.t > k && h.t <= k + BLOCK)) });
    }
    blocks.sort((a, b) => a.t - b.t);
    return { hours, blocks };
  }

  // Wind is a plain average of the models. Unlike temperature and rain, nobody's record has been
  // checked. from is the direction it blows from, in degrees, with stronger winds counting for more.
  function breeze(speeds, gusts, froms) {
    const mean = a => { const v = a.filter(isNum); return v.length ? v.reduce((x, y) => x + y, 0) / v.length : null; };
    let x = 0, y = 0;
    froms.forEach((d, m) => { if (isNum(d) && isNum(speeds[m])) { x += speeds[m] * Math.sin(d * Math.PI / 180); y += speeds[m] * Math.cos(d * Math.PI / 180); } });
    const wind = mean(speeds), gust = mean(gusts);
    return { wind, gust: gust === null ? wind : Math.max(gust, wind), from: x || y ? (Math.atan2(x, y) * 180 / Math.PI + 360) % 360 : null };
  }

  // What it feels like: Environment Canada's wind chill when it's cold and its humidex when it's muggy.
  function feels(temp, dew, wind) {
    if (temp <= 5 && wind >= 5) { const v = wind ** 0.16; return Math.min(temp, 13.12 + 0.6215 * temp - 11.37 * v + 0.3965 * temp * v); }
    if (temp >= 20) return Math.max(temp, temp + 5 / 9 * (6.11 * Math.exp(5417.753 * (1 / 273.16 - 1 / (273.15 + dew))) - 10));
    return temp;
  }

  // ---------- Official warnings ----------

  // Environment Canada's warnings for a spot, most serious first, without ones that are over.
  const COLOURS = ['red', 'orange', 'yellow'], TYPES = ['warning', 'watch', 'advisory', 'statement'];
  function readWarnings(features, now) {
    const rank = (list, v) => { const i = list.indexOf(v); return i < 0 ? list.length : i; }, seen = new Set();
    return features.map(f => f.properties)
      .map(p => ({ type: p.alert_type, name: p.alert_name_en, text: (p.alert_text_en || '').trim(), colour: COLOURS.includes(p.risk_colour_en) ? p.risk_colour_en : null, area: p.feature_name_en, from: Date.parse(p.publication_datetime) / 1000, ends: Date.parse(p.expiration_datetime) / 1000, over: p.status_en === 'ended' }))
      .filter(w => w.name && !w.over && !(w.ends < now))
      .sort((a, b) => rank(COLOURS, a.colour) - rank(COLOURS, b.colour) || rank(TYPES, a.type) - rank(TYPES, b.type) || b.from - a.from)
      .filter(w => !seen.has(w.name) && seen.add(w.name));
  }

  // What falls over a few hours, and how sure that is. Snow depth isn't given on purpose: tried
  // against rulers at 8 airports (38 snowy days, Nov-Dec 2026), it was no closer than GEM's own.
  function fallIn(hours) {
    const wet = h => { const v = h.mm.filter(isNum); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0; };
    const heavy = hours.some(h => wet(h) > 0), share = get => { let s = 0, w = 0; for (const h of hours) { const k = heavy ? wet(h) : 1; s += k * get(h); w += k; } return w ? s / w : 0; };
    const snow = share(h => h.snow), ice = share(h => (h.temp <= 0 ? 1 - h.snow : 0));
    return { snowy: snow, icy: ice, kind: ice >= 0.4 ? 'freezing' : snow >= 0.6 ? 'snow' : snow <= 0.4 ? 'rain' : 'mixed' };
  }

  // ---------- Stations ----------

  function km(a, b) {
    const r = Math.PI / 180, dLat = (b.lat - a.lat) * r, dLon = (b.lon - a.lon) * r;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLon / 2) ** 2;
    return 12742 * Math.asin(Math.min(1, Math.sqrt(h)));
  }

  function nearest(geojson, place, count, maxKm) {
    return geojson.features
      .filter(f => f.properties.online && f.geometry)
      .map(f => {
        const [lon, lat] = f.geometry.coordinates;
        return { id: f.properties.sid, name: f.properties.sname, lat, lon, elev: f.properties.elevation, km: km(place, { lat, lon }) };
      })
      .filter(s => s.km <= maxKm)
      .sort((a, b) => a.km - b.km)
      .slice(0, count);
  }

  root.Engine = {
    HOUR, DAY, BLOCK, LEADS, WET_MM, RAIN_LINE, MODELS, isNum,
    precipKind, plainKind, parseObs, hourlyTemps, blockOf, wetBlocks, pickStations, blockTotals, buildHistory,
    wetHour, snowShare, kindLean, judgeKinds,
    trainTemp, predictTemp, trainRain, predictRain, backtest, reportBlocks, learn, homeOffset,
    leadMix, missAt, expectedAt, forecast, breeze, feels, readWarnings, km, nearest
  };
})(typeof window === 'undefined' ? globalThis : window);
