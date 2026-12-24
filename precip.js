/*
 * Rain, snow or something in between?
 *
 * Environment Canada's radar decides from the temperature its computer model expected. This goes
 * by what thermometers are reading, how warm the air is higher up, and what airport observers say
 * is falling. Tested close to freezing on the evening of 23 Dec 2026, with each airport's own
 * thermometer hidden, it agreed with observers 73% of the time at 24 airports. Their radar agreed
 * 57% of the time. It did better than theirs in the east and worse in the western mountains.
 *
 * All calculation and no page code, so tests.html can check it.
 */
(function (root) {
  'use strict';

  const KINDS = ['', 'rain', 'snow', 'mixed', 'freezing', 'hail'];
  const RAIN = 1, SNOW = 2, MIXED = 3, FREEZING = 4, HAIL = 5;
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const isNum = v => typeof v === 'number' && Number.isFinite(v);

  // ---------- Air and water ----------

  const vapour = t => 6.112 * Math.exp(17.67 * t / (t + 243.5));

  // The temperature a wet thermometer would read. Falling snow melts by this, not by the plain
  // temperature: in dry air it can stay frozen at 3°, in damp air it's rain by 1.5°.
  function wetBulb(t, dew, hPa = 1000) {
    const e = vapour(Math.min(t, dew));
    let lo = Math.min(t, dew) - 0.01, hi = t + 0.01;
    for (let i = 0; i < 26; i++) {
      const m = (lo + hi) / 2;
      if (vapour(m) - 0.000665 * (1 + 0.00115 * m) * hPa * (t - m) > e) hi = m; else lo = m;
    }
    return (lo + hi) / 2;
  }

  /*
   * Which way it leans: above 0 for snow, below 0 for rain, further out for surer.
   * Fitted to 6,716 hours of rain and snow seen by observers at 24 eastern Canadian airports,
   * Nov-Dec 2026. Tested on airports left out of the fit, it was right 90% of the time between
   * -1.5° and 2.5°. The model's ground temperature alone, the way the official radar does it, got 81%.
   */
  const aloft = (t925, t850) => -0.335 - 0.317 * clamp(t925, -10, 6) - 0.266 * clamp(t850, -12, 8);
  const ground = wet => -2.374 * Math.max(0, wet) - 0.497 * clamp(wet, -3, 0);
  const lean = (wet, t925, t850) => ground(wet) + aloft(t925, t850);
  const chance = l => 1 / (1 + Math.exp(-l));

  // Too close to call between 40% and 60%, which is also where observers report a mix the most.
  // Rain freezes where it lands if the air (t) is at 0° or below: in 8 winters at 8 Maritime
  // airports that was so 91% of the time just under 0°, and 30% just over it.
  const TOSS = Math.log(0.6 / 0.4);
  const verdict = (l, t) => (l > TOSS ? SNOW : l < -TOSS ? (t > 0 ? RAIN : FREEZING) : t > 0 ? MIXED : l > 0 ? SNOW : FREEZING);

  // ---------- What airport observers see ----------

  // The live feed's own weather numbers, matched against 4 days of plain reports from 12 airports.
  const CODES = [[51, 53, 'rain'], [58, 60, 'freezing'], [65, 67, 'rain'], [72, 74, 'freezing'], [79, 81, 'snow'], [94, 96, 'pellets'], [98, 100, 'rain'], [105, 107, 'snow'], [149, 151, 'snow']];
  function seenKind(...codes) {
    const s = new Set(codes.map(c => (CODES.find(([a, b]) => c >= a && c <= b) || [])[2]).filter(Boolean));
    if (!s.size) return null;
    if (s.has('freezing')) return 'freezing';
    return s.has('pellets') || s.size > 1 ? 'mixed' : [...s][0];
  }

  // Turns the live feed into one entry per place.
  function readStations(geojson) {
    const at = new Map();
    for (const f of geojson.features) {
      const p = f.properties, g = f.geometry && f.geometry.coordinates;
      if (!g || !isNum(p.air_temp) || p.air_temp < -50 || p.air_temp > 45) continue;
      const observer = /hwos/.test(p.dataset || ''), key = `${g[0].toFixed(2)},${g[1].toFixed(2)}`, had = at.get(key);
      const dew = isNum(p.dwpt_temp) ? Math.min(p.dwpt_temp, p.air_temp) : had ? had.dew : p.air_temp - 1;
      if (had && !observer) continue;
      at.set(key, {
        lon: g[0], lat: g[1], z: g[2] || 0, id: p['icao_stn_id-value'] || (had && had.id) || '',
        t: p.air_temp, dew, wet: wetBulb(p.air_temp, dew, isNum(p.stn_pres) ? p.stn_pres : 1000),
        seen: observer ? seenKind(p.prsnt_wx_1, p.prsnt_wx_2) : null, observer
      });
    }
    return [...at.values()];
  }

  // ---------- Grids from the computer model ----------

  // Reads the simple kind of GeoTIFF their service sends: one band of plain decimal numbers.
  function readGrid(buffer) {
    const v = new DataView(buffer), le = v.getUint16(0) === 0x4949, u16 = o => v.getUint16(o, le), u32 = o => v.getUint32(o, le);
    const width = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 12: 8 }, tag = {}, at = u32(4);
    for (let i = 0; i < u16(at); i++) {
      const e = at + 2 + i * 12, type = u16(e + 2), n = u32(e + 4), from = (width[type] || 1) * n <= 4 ? e + 8 : u32(e + 8);
      tag[u16(e)] = { n, get: k => (type === 3 ? u16(from + 2 * k) : type === 4 ? u32(from + 4 * k) : type === 12 ? v.getFloat64(from + 8 * k, le) : v.getUint8(from + k)) };
    }
    if (!tag[259] || tag[259].get(0) !== 1 || tag[258].get(0) !== 32) throw new Error('Unexpected kind of grid');
    const w = tag[256].get(0), h = tag[257].get(0), data = new Float32Array(w * h);
    let q = 0;
    for (let s = 0; s < tag[273].n; s++) for (let k = 0, o = tag[273].get(s); k < tag[279].get(s); k += 4) data[q++] = v.getFloat32(o + k, le);
    return { w, h, data, lon: tag[33922].get(3), lat: tag[33922].get(4), dLon: tag[33550].get(0), dLat: tag[33550].get(1) };
  }

  // The value at a point, blended from the four around it.
  function sample(g, lat, lon) {
    const x = (lon - g.lon) / g.dLon - 0.5, y = (g.lat - lat) / g.dLat - 0.5;
    const i = clamp(Math.floor(x), 0, g.w - 2), j = clamp(Math.floor(y), 0, g.h - 2), a = clamp(x - i, 0, 1), b = clamp(y - j, 0, 1), o = j * g.w + i, d = g.data;
    return (d[o] * (1 - a) + d[o + 1] * a) * (1 - b) + (d[o + g.w] * (1 - a) + d[o + g.w + 1] * a) * b;
  }

  // ---------- Putting them together ----------

  const COOLING = 0.0065, WET_COOLING = 0.0058;       // degrees lost per metre climbed
  const REACH = 40, OBSERVER_REACH = 100;             // how far a thermometer and an observer speak for, km
  const away = (a, b) => {
    const r = Math.PI / 180, x = (b.lon - a.lon) * Math.cos((a.lat + b.lat) / 2 * r), y = b.lat - a.lat;
    return Math.hypot(x, y) * 111.2;
  };

  // model: { ground, dry, t925, t850, height } as grids. ground is the temperature, dry the gap to the dew point.
  function expected(model, lat, lon, z) {
    const height = sample(model.height, lat, lon), t = sample(model.ground, lat, lon) - COOLING * ((z === undefined ? height : z) - height);
    const dry = Math.max(0, sample(model.dry, lat, lon));
    return { t, wet: wetBulb(t, t - dry), height, up: aloft(sample(model.t925, lat, lon), sample(model.t850, lat, lon)) };
  }

  // How far the model is off at each station, dropping thermometers that disagree wildly with their neighbours.
  function misses(model, stations) {
    const all = stations.map(s => { const m = expected(model, s.lat, s.lon, s.z); return { ...s, up: m.up, offWet: s.wet - m.wet, off: s.t - m.t }; }).filter(s => Math.abs(s.off) < 12);
    return all.filter(s => {
      const near = all.filter(q => q !== s && away(s, q) < 80).map(q => q.off).sort((a, b) => a - b);
      return near.length < 4 || Math.abs(s.off - near[near.length >> 1]) < 5;
    }).map(s => {
      // An observer who sees snow where rain was likelier (or the reverse) tells us about the air above.
      const y = { snow: 1, mixed: 0.5, rain: 0, freezing: 0 }[s.seen];
      return { ...s, hint: y === undefined ? 0 : 5 * (y - chance(ground(s.wet) + s.up)) };
    });
  }

  // The best estimate for one spot. skip leaves out a station, to test how we'd do without it.
  function estimate(model, off, lat, lon, z, skip) {
    const m = expected(model, lat, lon, z), here = { lat, lon };
    let wet = 0, dry = 0, w = 0.2, hint = 0;            // the 0.2 is trust left in the model itself
    for (const s of off) {
      if (s === skip) continue;
      const d = away(here, s);
      if (d < REACH * 3) { const k = Math.exp(-((d / REACH) ** 2)); wet += k * s.offWet; dry += k * s.off; w += k; }
      if (s.hint && d < OBSERVER_REACH * 2.5) hint += Math.exp(-((d / OBSERVER_REACH) ** 2)) * s.hint;
    }
    const t = m.t + dry / w, wetNow = m.wet + wet / w, rest = m.up + clamp(hint, -6, 6), l = ground(wetNow) + rest;
    return { t, wet: wetNow, rest, lean: l, snow: chance(l), kind: KINDS[verdict(l, t)], height: m.height };
  }

  /*
   * The same estimate for a whole map, at points STEP km apart. at(i, j) gives the place at each
   * one. wet and dry (the plain air temperature) are at the model's own ground height. rest is
   * everything that isn't the ground reading, so hills can be worked out afterwards.
   */
  function survey(model, off, cols, rows, step, at) {
    const n = cols * rows, wet = new Float32Array(n), dry = new Float32Array(n), rest = new Float32Array(n), height = new Float32Array(n);
    const sumWet = new Float32Array(n), sumDry = new Float32Array(n), weight = new Float32Array(n).fill(0.2), hint = new Float32Array(n);
    const spread = (s, reach, far, put) => {
      const r = Math.ceil(far / step);
      for (let j = Math.max(0, s.j - r); j <= Math.min(rows - 1, s.j + r); j++) {
        for (let i = Math.max(0, s.i - r); i <= Math.min(cols - 1, s.i + r); i++) {
          const d = Math.hypot(i - s.x, j - s.y) * step;
          if (d < far) put(j * cols + i, Math.exp(-((d / reach) ** 2)));
        }
      }
    };
    for (const s of off) {
      const p = at.find(s.lat, s.lon), c = { x: p.x, y: p.y, i: Math.round(p.x), j: Math.round(p.y) };
      spread(c, REACH, REACH * 3, (k, w) => { sumWet[k] += w * s.offWet; sumDry[k] += w * s.off; weight[k] += w; });
      if (s.hint) spread(c, OBSERVER_REACH, OBSERVER_REACH * 2.5, (k, w) => { hint[k] += w * s.hint; });
    }
    for (let j = 0; j < rows; j++) {
      for (let i = 0; i < cols; i++) {
        const k = j * cols + i, p = at.place(i, j), m = expected(model, p.lat, p.lon);
        wet[k] = m.wet + sumWet[k] / weight[k]; dry[k] = m.t + sumDry[k] / weight[k];
        rest[k] = m.up + clamp(hint[k], -6, 6); height[k] = m.height;
      }
    }
    return { cols, rows, step, wet, dry, rest, height };
  }

  // How high above the sea rain ends and snow begins, in metres, over a spot whose own wet-bulb and
  // height are known. The two are apart because there's a stretch in between that could be either.
  function melt(wet, rest, height) {
    const reach = want => { for (let z = 0; z < 3000; z += 10) if (ground(wet - (z - height) * WET_COOLING) + rest > want) return z; return 9999; };
    return [reach(-TOSS), reach(TOSS)];
  }

  // Of the airports that could be compared, how often was each method right?
  function tally(list) {
    const t = { n: list.length, ours: 0, theirs: 0 };
    for (const c of list) { if (c.ours === c.seen) t.ours++; if (c.theirs === c.seen) t.theirs++; }
    return t;
  }

  root.Precip = {
    KINDS, RAIN, SNOW, MIXED, FREEZING, HAIL, TOSS, COOLING, WET_COOLING, wetBulb, aloft, ground, lean, chance, verdict,
    seenKind, readStations, readGrid, sample, expected, misses, estimate, survey, melt, tally, away
  };
})(typeof window === 'undefined' ? globalThis : window);
