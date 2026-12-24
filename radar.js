/*
 * The radar. Where something is falling, and how hard, comes from Environment Canada. Whether it's
 * rain or snow is worked out again from real thermometers, in precip.js. The background map is from
 * Natural Resources Canada, and the hills around you from the public Terrain Tiles set.
 *
 * Each radar image covers the whole region at about 1 km per pixel, so moving around and zooming
 * never needs another one. The first half is plain calculation, which tests.html checks. The
 * second half is the page.
 */
(function (root) {
  'use strict';
  const P = root.Precip, M = root.Slippy, { KINDS } = P;

  const EARTH = 6378137, WORLD = 2 * Math.PI * EARTH, RAD = Math.PI / 180, MINUTE = 60, HOUR = 3600;
  const GEOMET = 'https://geo.weather.gc.ca/geomet?';
  const STATIONS = 'https://api.weather.gc.ca/collections/swob-realtime/items?';
  const TILES = 'https://maps-cartes.services.geo.ca/server2_serveur2/rest/services/BaseMaps/';
  const HILLS = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/';
  const SEEN = { layer: 'Radar_1km_SfcPrecipType', style: 'SfcPrecipType_Dis' };
  const AHEAD = { layer: 'Radar_1km_RainPrecipRate-Extrapolation', style: 'Radar-Rain_Dis-14colors' };
  const BLIND = { layer: 'RADAR_COVERAGE_RRAI.INV', style: 'INV_T50G185' };

  const W = 1500, H = 1200;                      // size of a radar image, about 1 km per pixel
  // An image every 6 minutes: 2 hours back and 2 ahead. Environment Canada projects the first 72
  // minutes (ON). This carries its last image on from there (to FAR).
  const STEP = 6 * MINUTE, BACK = 20, ON = 12, FAR = 20;
  const OLD = 30 * MINUTE;                       // past this, an image says nothing about now
  const MESH = 10, COLS = W / MESH + 1, ROWS = H / MESH + 1;      // rain or snow is worked out every 10 km, then blended

  // ---------- What the pixels mean ----------

  // Each pixel becomes one number: how heavy it is (1 to 3), our kind of weather, then theirs.
  const pack = (strength, ours, theirs = ours) => strength | ours << 2 | theirs << 5;
  const code = (kind, strength) => pack(strength, KINDS.indexOf(kind));
  const kindOf = (c, theirs) => KINDS[theirs ? c >> 5 : (c >> 2) & 7];
  const recode = (c, kind) => (c & 0b11100011) | kind << 2;
  const WORDS = {
    rain: ['light rain', 'rain', 'heavy rain'], snow: ['light snow', 'snow', 'heavy snow'],
    mixed: ['a light mix of rain and snow', 'a mix of rain and snow', 'a heavy mix of rain and snow'],
    freezing: ['light freezing rain', 'freezing rain', 'freezing rain'], hail: ['hail', 'hail', 'hail']
  };
  const wordsFor = (c, theirs) => WORDS[kindOf(c, theirs)][(c & 3) - 1];
  const plainFor = (c, theirs) => WORDS[kindOf(c, theirs)][1];

  // The colours Environment Canada uses, from its own legends.
  const KIND_COLOURS = [
    [154, 253, 154, code('rain', 1)], [0, 203, 0, code('rain', 2)], [0, 128, 0, code('rain', 3)],
    [127, 223, 235, code('snow', 1)], [71, 164, 240, code('snow', 2)], [0, 0, 224, code('snow', 3)],
    [224, 189, 230, code('mixed', 1)], [195, 109, 210, code('mixed', 2)], [155, 39, 175, code('mixed', 3)],
    [254, 203, 200, code('freezing', 1)], [254, 30, 13, code('freezing', 2)], [254, 192, 7, code('hail', 2)]
  ];
  // The projection only knows how hard it's falling: under 2 mm an hour, 2 to 8, or more.
  const RATE_COLOURS = [
    [152, 203, 254, 1], [0, 152, 254, 1], [0, 254, 102, 2], [0, 203, 0, 2], [0, 152, 0, 3], [0, 102, 0, 3], [254, 254, 0, 3],
    [254, 203, 0, 3], [254, 152, 0, 3], [254, 102, 0, 3], [254, 0, 0, 3], [254, 2, 152, 3], [152, 51, 203, 3], [102, 0, 152, 3]
  ];

  // Matches to the closest known colour, since the images can be a shade off their legend.
  function reader(table) {
    const known = new Map();
    return (r, g, b) => {
      const key = r << 16 | g << 8 | b;
      let found = known.get(key);
      if (found === undefined) {
        let best = Infinity;
        for (const c of table) {
          const d = (c[0] - r) ** 2 + (c[1] - g) ** 2 + (c[2] - b) ** 2;
          if (d < best) { best = d; found = c[3]; }
        }
        known.set(key, found);
      }
      return found;
    };
  }
  const readKind = reader(KIND_COLOURS), readRate = reader(RATE_COLOURS), readAny = () => 1;

  function decode(rgba, read) {
    const px = new Uint32Array(rgba.buffer, rgba.byteOffset, rgba.length / 4), grid = new Uint8Array(px.length);
    let last = 0, meaning = 0;
    for (let i = 0; i < px.length; i++) {
      const v = px[i];
      if (v >>> 24 <= 100) continue;             // see-through: nothing there
      if (v !== last) { last = v; meaning = read(v & 255, v >> 8 & 255, v >> 16 & 255); }
      grid[i] = meaning;
    }
    return grid;
  }

  // ---------- Rain or snow ----------

  // The projection doesn't come with a kind of weather at all. Shapes only drift a short way in
  // an hour, so to have something to go on, each takes the kind that's falling closest to it now.
  const CELL = 10, CW = W / CELL, CH = H / CELL;
  const cellOf = i => Math.floor(i / (W * CELL)) * CW + Math.floor(i % W / CELL);

  function kindField(grid) {
    const count = new Uint16Array(CW * CH * KINDS.length), field = new Uint8Array(CW * CH), queue = [];
    for (let i = 0; i < grid.length; i++) if (grid[i]) count[cellOf(i) * KINDS.length + (grid[i] >> 5)]++;
    for (let c = 0; c < field.length; c++) {
      let most = 0;
      for (let k = 1; k < KINDS.length; k++) {
        const n = count[c * KINDS.length + k];
        if (n > most) { most = n; field[c] = k; }
      }
      if (field[c]) queue.push(c);
    }
    for (let q = 0; q < queue.length; q++) {
      const c = queue[q], x = c % CW;
      for (const n of [x > 0 ? c - 1 : -1, x < CW - 1 ? c + 1 : -1, c - CW, c + CW]) {
        if (n >= 0 && n < field.length && !field[n]) { field[n] = field[c]; queue.push(n); }
      }
    }
    return field;
  }
  function dress(rates, field) {
    const grid = new Uint8Array(rates.length);
    for (let i = 0; i < grid.length; i++) if (rates[i]) grid[i] = pack(rates[i], field[cellOf(i)] || 1);
    return grid;
  }

  // ---------- Carrying the projection further ----------

  /*
   * Environment Canada's projection stops 72 minutes ahead. To look further, this works out how
   * the picture is drifting between two of its projected images and slides the last one on the
   * same way. It works in 8 km squares, which is plenty for something this uncertain.
   */
  const SQ = 8, GW = Math.ceil(W / SQ), GH = Math.ceil(H / SQ);
  const BLOCK = 30, STRIDE = 15, REACH = 9;        // 240 km blocks every 120 km, followed up to 72 km
  // How wet each 8 km square is, from 0 to 3.
  function squares(grid) {
    const out = new Float32Array(GW * GH);
    for (let y = 0; y < H; y++) {
      const row = Math.floor(y / SQ) * GW, base = y * W;
      for (let x = 0; x < W; x++) { const c = grid[base + x]; if (c) out[row + Math.floor(x / SQ)] += c & 3; }
    }
    for (let i = 0; i < out.length; i++) out[i] /= SQ * SQ;
    return out;
  }
  // The drift between two images `frames` apart: for each block, the shift that best lines the
  // first up with the second. Gives pixels per frame at each block's centre. A block with too
  // little in it, or with no shape to follow (even rain right across it), takes after its neighbours.
  function drift(a, b, frames) {
    const A = squares(a), B = squares(b), cols = Math.floor((GW - BLOCK) / STRIDE) + 1, rows = Math.floor((GH - BLOCK) / STRIDE) + 1, n = cols * rows;
    const vx = new Float32Array(n), vy = new Float32Array(n), sure = new Float32Array(n), side = 2 * REACH + 1, sad = new Float32Array(side * side);
    for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
      const x0 = i * STRIDE, y0 = j * STRIDE;
      let mass = 0;
      for (let y = 0; y < BLOCK; y++) for (let x = 0; x < BLOCK; x++) mass += A[(y0 + y) * GW + x0 + x];
      if (mass < 12) continue;
      // How badly the block fits when slid by dx, dy squares. Worked out once for each shift it's asked about.
      sad.fill(-1);
      let best = Infinity, worst = 0, at = 0;
      const misfit = (dx, dy) => {
        const k = (dy + REACH) * side + dx + REACH;
        if (sad[k] >= 0) return sad[k];
        let sum = 0;
        for (let y = 0; y < BLOCK; y++) {
          const yy = y0 + y + dy, from = (y0 + y) * GW + x0;
          if (yy < 0 || yy >= GH) { for (let x = 0; x < BLOCK; x++) sum += A[from + x]; continue; }
          for (let x = 0; x < BLOCK; x++) { const xx = x0 + x + dx; sum += Math.abs(A[from + x] - (xx < 0 || xx >= GW ? 0 : B[yy * GW + xx])); }
        }
        sad[k] = sum;
        if (sum > worst) worst = sum;
        if (sum + 1e-4 * (dx * dx + dy * dy) < best) { best = sum + 1e-4 * (dx * dx + dy * dy); at = k; }
        return sum;
      };
      // Every second shift first, then the ones around the best of those.
      for (let dy = -REACH + 1; dy < REACH; dy += 2) for (let dx = -REACH + 1; dx < REACH; dx += 2) misfit(dx, dy);
      for (let pass = 0; pass < 2; pass++) {
        const cx = at % side - REACH, cy = Math.floor(at / side) - REACH;
        for (let dy = Math.max(-REACH, cy - 1); dy <= Math.min(REACH, cy + 1); dy++) for (let dx = Math.max(-REACH, cx - 1); dx <= Math.min(REACH, cx + 1); dx++) misfit(dx, dy);
      }
      const fit = sad[at];
      if (fit > 0.6 * mass || worst - fit < 0.25 * mass) continue;
      // Between whole squares, by the dip either side of the best fit.
      const dx = at % side - REACH, dy = Math.floor(at / side) - REACH, dip = (lo, hi) => { const d = lo - 2 * fit + hi; return d > 0 ? Math.max(-0.5, Math.min(0.5, 0.5 * (lo - hi) / d)) : 0; };
      const k = j * cols + i;
      vx[k] = (dx + (Math.abs(dx) < REACH ? dip(misfit(dx - 1, dy), misfit(dx + 1, dy)) : 0)) * SQ / frames;
      vy[k] = (dy + (Math.abs(dy) < REACH ? dip(misfit(dx, dy - 1), misfit(dx, dy + 1)) : 0)) * SQ / frames;
      sure[k] = 1;
    }
    const known = []; for (let k = 0; k < n; k++) if (sure[k]) known.push(k);
    if (!known.length) return { cols, rows, vx, vy, any: false };
    // The rest take after the blocks that could be followed, the nearer the more. Then a little smoothing.
    for (let k = 0; k < n; k++) {
      if (sure[k]) continue;
      let sx = 0, sy = 0, w = 0;
      for (const q of known) { const d = (q % cols - k % cols) ** 2 + (Math.floor(q / cols) - Math.floor(k / cols)) ** 2, u = 1 / (d * d); sx += u * vx[q]; sy += u * vy[q]; w += u; }
      vx[k] = sx / w; vy[k] = sy / w;
    }
    const smooth = v => { const out = new Float32Array(n); for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) { let s = 0, w = 0; for (let b = -1; b <= 1; b++) for (let a2 = -1; a2 <= 1; a2++) { const x = i + a2, y = j + b; if (x >= 0 && y >= 0 && x < cols && y < rows) { const u = a2 || b ? 1 : 4; s += u * v[y * cols + x]; w += u; } } out[j * cols + i] = s / w; } return out; };
    return { cols, rows, vx: smooth(vx), vy: smooth(vy), any: true };
  }
  // Slides an image along the drift for n frames: each pixel takes whatever was upstream of it.
  function carry(grid, d, n) {
    if (!d.any) return grid.slice();
    const out = new Uint8Array(W * H), rowX = new Float32Array(W), rowY = new Float32Array(W), last = d.cols - 1;
    // Where each pixel column sits among the block centres.
    const fx = new Float32Array(W), ix = new Int32Array(W);
    for (let x = 0; x < W; x++) { const u = Math.min(last, Math.max(0, ((x + 0.5) / SQ - BLOCK / 2) / STRIDE)); ix[x] = Math.min(last - 1, Math.floor(u)); fx[x] = u - ix[x]; }
    for (let y = 0; y < H; y++) {
      const v = Math.min(d.rows - 1, Math.max(0, ((y + 0.5) / SQ - BLOCK / 2) / STRIDE)), j = Math.min(d.rows - 2, Math.floor(v)), fy = v - j, up = j * d.cols, down = up + d.cols;
      for (let x = 0; x < W; x++) {
        const i = ix[x], a = fx[x];
        rowX[x] = (d.vx[up + i] * (1 - a) + d.vx[up + i + 1] * a) * (1 - fy) + (d.vx[down + i] * (1 - a) + d.vx[down + i + 1] * a) * fy;
        rowY[x] = (d.vy[up + i] * (1 - a) + d.vy[up + i + 1] * a) * (1 - fy) + (d.vy[down + i] * (1 - a) + d.vy[down + i + 1] * a) * fy;
      }
      const base = y * W;
      for (let x = 0; x < W; x++) {
        const px = Math.round(x - n * rowX[x]), py = Math.round(y - n * rowY[x]);
        if (px >= 0 && py >= 0 && px < W && py < H) out[base + x] = grid[py * W + px];
      }
    }
    return out;
  }

  // The survey (see precip.js) for a moment between two hours.
  function between(surveys, t) {
    const i = surveys.findIndex(q => q.t >= t);
    if (i < 0) return surveys[surveys.length - 1] || null;
    if (i === 0 || surveys[i].t === t) return surveys[i];
    const a = surveys[i - 1], b = surveys[i], u = (t - a.t) / (b.t - a.t), mix = k => a[k].map((v, n) => v + (b[k][n] - v) * u);
    return { ...a, t, wet: mix('wet'), dry: mix('dry'), rest: mix('rest') };
  }
  // One value from a survey, blended from the four points around it. x and y are in km from the corner.
  function blend(q, values, x, y) {
    const fx = Math.min(q.cols - 1.001, Math.max(0, x / q.step)), fy = Math.min(q.rows - 1.001, Math.max(0, y / q.step));
    const i = Math.floor(fx), j = Math.floor(fy), a = fx - i, b = fy - j, o = j * q.cols + i;
    return (values[o] * (1 - a) + values[o + 1] * a) * (1 - b) + (values[o + q.cols] * (1 - a) + values[o + q.cols + 1] * a) * b;
  }
  const judge = (wet, rest, t, c) => (c >> 5 === P.HAIL && t > 4 ? P.HAIL : P.verdict(P.ground(wet) + rest, t));

  // Goes over a whole image and settles rain or snow for every pixel, at the general height of the
  // land. The same sum as blend, laid out to be quick, because there are 1.8 million of them.
  function recast(grid, q) {
    const n = q.cols, rowWet = new Float32Array(n + 1), rowRest = new Float32Array(n + 1), rowDry = new Float32Array(n + 1);
    for (let y = 0, k = 0; y < H; y++) {
      const fy = (y + 0.5) / q.step, j = Math.floor(fy), b = fy - j, up = j * n;
      for (let i = 0; i < n; i++) {
        rowWet[i] = q.wet[up + i] * (1 - b) + q.wet[up + n + i] * b;
        rowRest[i] = q.rest[up + i] * (1 - b) + q.rest[up + n + i] * b;
        rowDry[i] = q.dry[up + i] * (1 - b) + q.dry[up + n + i] * b;
      }
      for (let x = 0; x < W; x++, k++) {
        const c = grid[k];
        if (!c) continue;
        const fx = (x + 0.5) / q.step, i = fx | 0, a = fx - i, at = row => row[i] + (row[i + 1] - row[i]) * a;
        grid[k] = recode(c, judge(at(rowWet), at(rowRest), at(rowDry), c));
      }
    }
  }
  // Conditions at one spot. z is its height in metres, or left out for the general height around
  // there. much is how far to go by z, from 0 to 1.
  function spotIn(q, x, y, z, much = 1) {
    const up = z === undefined ? 0 : (z - blend(q, q.height, x, y)) * much;
    return { t: blend(q, q.dry, x, y) - up * P.COOLING, wet: blend(q, q.wet, x, y) - up * P.WET_COOLING, rest: blend(q, q.rest, x, y) };
  }

  // ---------- What it means for you ----------

  // What's falling over you. A quarter of the 4 km square around you has to be wet to count.
  function overhead(grid) {
    const seen = new Map();
    let wet = 0;
    for (let y = H / 2 - 2; y < H / 2 + 2; y++) {
      for (let x = W / 2 - 2; x < W / 2 + 2; x++) {
        const c = grid[y * W + x];
        if (c) { wet++; seen.set(c, (seen.get(c) || 0) + 1); }
      }
    }
    return wet >= 4 ? [...seen].sort((a, b) => b[1] - a[1])[0][0] : 0;
  }

  const way = (dx, dy) => ['east', 'southeast', 'south', 'southwest', 'west', 'northwest', 'north', 'northeast'][(Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) + 8) % 8];

  // The closest patch worth mentioning. Lone specks are skipped: they're often ships or waves.
  function closest(grid) {
    let best = null, far = Infinity;
    for (let y = 2; y < H - 2; y++) {
      for (let x = 2; x < W - 2; x++) {
        const c = grid[y * W + x];
        if (!c) continue;
        const dx = x + 0.5 - W / 2, dy = y + 0.5 - H / 2, d = dx * dx + dy * dy;
        if (d >= far) continue;
        let n = 0;
        for (let j = -2; j <= 2; j++) for (let i = -2; i <= 2; i++) if (grid[(y + j) * W + x + i]) n++;
        if (n >= 13) { far = d; best = { code: c, km: Math.sqrt(d), way: way(dx, dy) }; }
      }
    }
    return best;
  }

  // change: when the projection first has it starting (or stopping) over you, and staying that way.
  // to: what it changes to, or 0 for nothing. finer settles rain or snow at your own height.
  function facts(seen, ahead, blind, finer = c => c) {
    const raw = overhead(seen), over = raw && finer(raw, 0), flipped = a => !!overhead(a.grid) !== !!over;
    const i = ahead.findIndex((a, k) => flipped(a) && (k === ahead.length - 1 || flipped(ahead[k + 1])));
    const to = i < 0 ? 0 : overhead(ahead[i].grid);
    return { covered: !(blind && blind[(H / 2) * W + W / 2]), over, near: closest(seen), change: i < 0 ? null : ahead[i].t, to: to && finer(to, ahead[i].t), looked: ahead.length > 0 };
  }

  const tidy = km => (km < 20 ? Math.max(1, Math.round(km)) : Math.round(km / 5) * 5);
  const cap = text => text[0].toUpperCase() + text.slice(1);

  /*
   * How far to trust the projection this long ahead, going by how its last ones turned out: half
   * an hour, an hour and two hours ago. What it shows arriving and what it shows clearing are
   * judged apart, because it's much better at the first. Checked around four cities on the night
   * of 23 Dec 2026: an hour ahead, 43 to 68% of the arrivals it showed came, and 33 to 71% of the
   * clearings. Two hours ahead (the drift carried on), 56 to 72% of arrivals where a big system
   * was passing, 28% in scattered snow, and as few as 19% of clearings. So with too little on the
   * move to judge by, it gets little credit.
   */
  const ENOUGH = 40;
  function trust(skill, ahead, clearing = false) {
    const rate = i => { const r = skill && skill[i] && skill[i][clearing ? 'clear' : 'arrive']; return r && r.said >= ENOUGH ? r.right / r.said : 0.3; }, half = rate(0), hour = rate(1);
    if (ahead <= 60 * MINUTE || !skill || skill.length < 3) return half + (hour - half) * Math.min(1, Math.max(0, ahead / (30 * MINUTE) - 1));
    // Past the hour it can't be trusted more than the hour before it.
    return hour + (Math.min(hour, rate(2)) - hour) * Math.min(1, ahead / (60 * MINUTE) - 1);
  }

  // hills: what your surroundings are getting when it isn't what you are, 'snow' higher up or 'rain' lower down.
  // reach is how far ahead the projection looks, in words.
  function describe(f, { town, now, time, dist, odds = 0, theirs = false, slushy = false, hills = null, reach = 'hour' }) {
    if (!f.covered) return `The radar isn’t covering ${town} right now, so an empty map doesn’t mean it’s dry.`;
    // The image is about 10 minutes old by the time it's published, so "soon" may be already.
    const sure = odds >= 0.6 ? 'should' : 'could', at = f.change <= now + 3 * MINUTE ? 'any minute' : `around ${time(f.change)}`;
    if (f.over) {
      const what = slushy && kindOf(f.over, theirs) === 'snow' ? wordsFor(f.over, theirs).replace('snow', 'wet snow') : wordsFor(f.over, theirs);
      return `${cap(what)} over ${town} now.` + (hills === 'snow' ? ' Higher ground nearby is more likely getting snow.' : hills === 'rain' ? ' Down by the water it’s more likely rain.' : '') +
        (f.change ? ` It ${sure} ease off ${at}.` : f.looked ? ` It could last another ${reach} or more.` : '');
    }
    if (!f.near) return `Nothing is showing on the radar around ${town}.`;
    const near = `The closest is ${wordsFor(f.near.code, theirs)}, ${dist(tidy(f.near.km))} to the ${f.near.way}`;
    if (f.change) return `Nothing over ${town} right now, but ${plainFor(f.to, theirs)} ${sure} arrive ${at}. ${near}.`;
    return `Nothing over ${town} right now. ${near}` + (f.looked ? `, and none of it looks set to reach you in the next ${reach}.` : '.');
  }

  // Whether a 5 km square has enough in it to count as wet.
  const wet = (grid, x, y) => {
    let n = 0;
    for (let j = 0; j < 5; j++) for (let i = 0; i < 5; i++) if (grid[(y + j) * W + x + i]) n++;
    return n >= 3;
  };
  // The sharper test of a projection. Of the squares where it had rain or snow arriving (dry when
  // it was made, wet in the projection), how many got some? And of those it had clearing, how
  // many did? was is the radar from when the projection was made. Only looks within 300 km of you.
  function turnRate(projected, seen, was) {
    const arrive = { said: 0, right: 0 }, clear = { said: 0, right: 0 };
    for (let y = 0; y < H; y += 5) {
      for (let x = 0; x < W; x += 5) {
        if (Math.hypot(x + 2.5 - W / 2, y + 2.5 - H / 2) > 300) continue;
        const p = wet(projected, x, y);
        if (p === wet(was, x, y)) continue;
        const t = p ? arrive : clear;
        t.said++;
        if (wet(seen, x, y) === p) t.right++;
      }
    }
    return { arrive, clear };
  }

  // Of the 5 km squares where the projection put rain or snow, how many really had some?
  // Only looks within 300 km of you.
  function hitRate(projected, seen) {
    let said = 0, right = 0;
    for (let y = 0; y < H; y += 5) {
      for (let x = 0; x < W; x += 5) {
        if (Math.hypot(x + 2.5 - W / 2, y + 2.5 - H / 2) > 300 || !wet(projected, x, y)) continue;
        said++;
        if (wet(seen, x, y)) right++;
      }
    }
    return { said, right };
  }

  // What their radar called it at one place: the most common kind within a couple of km, or null.
  function theirCall(grid, x, y) {
    const n = new Array(KINDS.length).fill(0);
    for (let j = -2; j <= 2; j++) for (let i = -2; i <= 2; i++) { const c = grid[(Math.floor(y) + j) * W + Math.floor(x) + i]; if (c) n[c >> 5]++; }
    const best = n.indexOf(Math.max(...n));
    return n[best] ? KINDS[best] : null;
  }

  // ---------- Where and when ----------

  const iso = t => new Date(t * 1000).toISOString().slice(0, 19) + 'Z';

  // Reads "start/end/PT6M" out of the service's description of a layer.
  function span(xml, name) {
    const m = xml.match(new RegExp(`<Dimension name="${name}"[^>]*>([^<]+)<`));
    if (!m) throw new Error(`No ${name} listed for the radar`);
    const parts = m[1].trim().split(','), at = v => Date.parse(v) / 1000;
    return { start: at(parts[0].split('/')[0]), end: at(parts[parts.length - 1].split('/').slice(0, 2).pop()) };
  }

  // The region covered by the images, centred on you. px is 1 km at your latitude, as a share of the world.
  function areaAround(place) {
    const c = M.parts.toWorld(place.lat, place.lon), px = 1000 / Math.cos(place.lat * RAD) / WORLD;
    const x0 = c.x - W / 2 * px, x1 = c.x + W / 2 * px, y0 = c.y - H / 2 * px, y1 = c.y + H / 2 * px;
    const nw = M.parts.toPlace(x0, y0), se = M.parts.toPlace(x1, y1);
    return {
      px, x0, x1, y0, y1, west: nw.lon, north: nw.lat, east: se.lon, south: se.lat,
      box: [(x0 - 0.5) * WORLD, (0.5 - y1) * WORLD, (x1 - 0.5) * WORLD, (0.5 - y0) * WORLD].map(Math.round).join(','),
      find: (lat, lon) => { const p = M.parts.toWorld(lat, lon); return { x: (p.x - x0) / px, y: (p.y - y0) / px }; },
      place: (x, y) => M.parts.toPlace(x0 + x * px, y0 + y * px)
    };
  }
  function awayFrom({ lat, lon }, km, bearing) {
    const d = km / 6371, b = bearing * RAD, p = lat * RAD;
    const q = Math.asin(Math.sin(p) * Math.cos(d) + Math.cos(p) * Math.sin(d) * Math.cos(b));
    return { lat: q / RAD, lon: lon + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(p), Math.cos(d) - Math.sin(p) * Math.sin(q)) / RAD };
  }
  // Canada and nearby parts of the United States.
  const served = ({ lat, lon }) => lat > 24 && lat < 75 && lon > -170 && lon < -50;

  // ---------- The page ----------

  function create({ get, time, ago, dist, deg, miles, store, onChange, onPick }) {
    const $ = id => document.getElementById(id);
    const stage = $('radarStage'), box = $('radarMap'), [land, rain, names] = box.querySelectorAll('canvas'), marks = box.querySelector('svg');
    const tip = box.querySelector('.tip'), slider = $('radarTime'), button = $('radarPlay');
    const blank = (w, h) => Object.assign(document.createElement('canvas'), { width: w, height: h });
    const node = (tag, props) => Object.assign(document.createElement(tag), props);
    const scratch = blank(W, H).getContext('2d', { willReadFrequently: true });
    const sheet = blank(W, H).getContext('2d'), inks = sheet.createImageData(W, H), dots = new Uint32Array(inks.data.buffer);
    const veil = blank(W, H).getContext('2d'), easel = blank(1, 1).getContext('2d');
    const nowSec = () => Date.now() / 1000, pause = ms => new Promise(r => setTimeout(r, ms));
    const s = {
      place: null, height: undefined, area: null, slots: [], at: 0, latest: 0, ref: 0, blind: null, facts: null, skill: null,
      surveys: [], model: null, cast: 0, noTemps: false, moreFor: 0, theirs: false, inView: false, ticket: 0, checkedAt: 0, failed: false,
      timer: 0, full: false, pin: null, patch: null, laid: '', sized: false, hints: 0
    };
    const town = () => (['My location', 'Your spot'].includes(s.place.name) ? 'you' : s.place.name.split(',')[0]);

    // Six downloads at a time at most, to go easy on free public services.
    const waiting = [];
    let busy = 0;
    const next = () => { while (busy < 6 && waiting.length) { busy++; waiting.shift()().finally(() => { busy--; next(); }); } };
    const queued = job => new Promise((ok, no) => { waiting.push(() => job().then(ok, no)); next(); });

    async function picture({ layer, style }, read, area, t, ref) {
      const q = { SERVICE: 'WMS', VERSION: '1.3.0', REQUEST: 'GetMap', LAYERS: layer, STYLES: style, CRS: 'EPSG:3857', BBOX: area.box, WIDTH: W, HEIGHT: H, FORMAT: 'image/png', TRANSPARENT: 'true', TIME: iso(t) };
      if (ref) q.DIM_REFERENCE_TIME = iso(ref);
      const blob = await get(GEOMET + new URLSearchParams(q), 'blob');
      if (!blob.type.includes('png')) throw new Error(`No ${layer} image for ${iso(t)}`);
      const bitmap = await createImageBitmap(blob, { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
      scratch.clearRect(0, 0, W, H);
      scratch.drawImage(bitmap, 0, 0);
      return decode(scratch.getImageData(0, 0, W, H).data, read);
    }

    function fill(slot, area, field) {
      if (slot.grid) return Promise.resolve();
      if (!slot.wait) {
        slot.wait = queued(() => (slot.ref
          ? picture(AHEAD, readRate, area, slot.t, slot.ref).then(rates => dress(rates, field))
          : picture(SEEN, readKind, area, slot.t)))
          .then(grid => { slot.grid = grid; slot.missing = false; settle(slot); }, e => { slot.missing = true; throw e; })
          .finally(() => { slot.wait = null; if (s.slots[s.at] === slot) repaint(); });
      }
      return slot.wait;
    }

    // ---------- Thermometers ----------

    const kept = new Map();                         // grids and station reports already fetched
    function once(key, job) {
      if (!kept.has(key)) {
        kept.set(key, job().catch(e => { kept.delete(key); throw e; }));
        if (kept.size > 24) kept.delete(kept.keys().next().value);
      }
      return kept.get(key);
    }
    const modelGrid = (id, t, a, step) => once(`${id}|${t}|${s.key}`, async () => {
      const range = (lo, hi) => `(${(lo - 0.3).toFixed(2)},${(hi + 0.3).toFixed(2)})`;
      return P.readGrid(await get(`${GEOMET}SERVICE=WCS&VERSION=2.0.1&REQUEST=GetCoverage&COVERAGEID=${id}&SUBSETTINGCRS=EPSG:4326&SUBSET=x${range(a.west, a.east)}&SUBSET=y${range(a.south, a.north)}&RESOLUTION=x(${step})&RESOLUTION=y(${step * 0.75})&INTERPOLATION=AVERAGE&FORMAT=image/tiff` + (t ? `&TIME=${iso(t)}` : ''), 'arrayBuffer'));
    });
    function reports(t, a, fresh) {
      const key = `reports|${t}|${s.key}`;
      if (fresh) kept.delete(key);
      return once(key, async () => P.readStations(await get(STATIONS + new URLSearchParams({
        f: 'json', bbox: [a.west, a.south, a.east, a.north].map(v => v.toFixed(2)).join(','), datetime: iso(t), limit: '1000',
        properties: 'air_temp,dwpt_temp,stn_pres,icao_stn_id-value,dataset,prsnt_wx_1,prsnt_wx_2'
      }))));
    }

    // Works out rain or snow for the hours the images cover. The last two look one and two hours
    // ahead, with the model's next temperatures corrected by how far off it is now.
    async function takeSurvey(area) {
      const hour = Math.floor((nowSec() - 7 * MINUTE) / HOUR) * HOUR, HR = 'HRDPS.CONTINENTAL';
      const [now, then, later, dry, t925, t850, height, ...seen] = await Promise.all([
        modelGrid(`${HR}_TT`, hour, area, 0.12), modelGrid(`${HR}_TT`, hour + HOUR, area, 0.12), modelGrid(`${HR}_TT`, hour + 2 * HOUR, area, 0.12).catch(() => null), modelGrid(`${HR}_ES`, hour, area, 0.2),
        modelGrid(`${HR}.PRES_TT.925`, hour, area, 0.3), modelGrid(`${HR}.PRES_TT.850`, hour, area, 0.3), modelGrid('HRDPS-WEonG_2.5km_Orography', 0, area, 0.12),
        reports(hour, area, nowSec() - hour < 25 * MINUTE), reports(hour - HOUR, area), reports(hour - 2 * HOUR, area)
      ]);
      const model = { ground: now, dry, t925, t850, height }, check = P.sample(now, (area.north + area.south) / 2, (area.east + area.west) / 2);
      if (seen[0].length < 5 || !(Math.abs(check) < 60)) throw new Error('Too little to go on');
      const on = { place: (i, j) => area.place(i * MESH, j * MESH), find: (lat, lon) => { const p = area.find(lat, lon); return { x: p.x / MESH, y: p.y / MESH }; } };
      const hours = [];
      for (const [i, list] of seen.entries()) {
        const off = P.misses(model, list);
        hours.unshift({ t: hour - i * HOUR, off, ...P.survey(model, off, COLS, ROWS, MESH, on) });
        await pause(0);                             // let the page breathe
      }
      const { off } = hours[2];
      hours.push({ t: hour + HOUR, off, ...P.survey({ ...model, ground: then }, off, COLS, ROWS, MESH, on) });
      if (later) { await pause(0); hours.push({ t: hour + 2 * HOUR, off, ...P.survey({ ...model, ground: later }, off, COLS, ROWS, MESH, on) }); }
      return { hours, model };
    }
    function settle(slot) {
      if (slot.grid && s.surveys.length) { recast(slot.grid, between(s.surveys, slot.t)); slot.cast = s.cast; }
    }
    const here = t => { const q = between(s.surveys, t); return q && spotIn(q, W / 2, H / 2, s.height); };
    const finer = (c, t) => { const h = here(t || s.latest); return h ? recode(c, judge(h.wet, h.rest, h.t, c)) : c; };

    // Checks both methods against what airport observers reported, whenever it was close to freezing.
    // Ours has to manage without that airport's own thermometer and report.
    function keepScore() {
      const had = store.get('kinds', []), known = new Set(had.map(c => c.id + c.t)), fresh = [];
      for (const q of s.surveys.slice(0, 3)) {
        const slot = s.slots.find(x => !x.ref && x.t === q.t);
        if (!slot || !slot.grid) continue;
        for (const st of q.off) {
          if (!st.observer || !['rain', 'snow', 'freezing'].includes(st.seen) || st.t < -2 || st.t > 4 || known.has(st.id + q.t)) continue;
          const p = s.area.find(st.lat, st.lon);
          if (p.x < 3 || p.y < 3 || p.x > W - 4 || p.y > H - 4) continue;
          const theirs = theirCall(slot.grid, p.x, p.y);
          if (theirs) fresh.push({ id: st.id, t: q.t, seen: st.seen, theirs, ours: P.estimate(s.model, q.off, st.lat, st.lon, st.z, st).kind });
        }
      }
      if (fresh.length) store.set('kinds', [...had, ...fresh].filter(c => nowSec() - c.t < 120 * 24 * HOUR).slice(-1500));
    }

    // ---------- Keeping up to date ----------

    async function update() {
      const ticket = ++s.ticket, { area } = s, live = () => ticket === s.ticket;
      s.checkedAt = nowSec();
      try {
        const about = k => get(GEOMET + new URLSearchParams({ service: 'WMS', version: '1.3.0', request: 'GetCapabilities', layer: k.layer }), 'text');
        // The map is still worth having without the projection.
        const [latest, [ref, last]] = await Promise.all([about(SEEN).then(x => span(x, 'time').end),
          about(AHEAD).then(x => [span(x, 'reference_time').end, span(x, 'time').end]).catch(e => { console.error(e); return [0, 0]; })]);
        if (!live()) return;
        s.failed = false;
        if (latest === s.latest && ref === s.ref && !s.noTemps) { say(); return; }

        const had = new Map(s.slots.map(x => [x.key, x])), slots = [];
        const add = (t, r) => { const key = `${t}|${r}`; slots.push(had.get(key) || { key, t, ref: r, grid: null, wait: null, missing: false, cast: 0 }); };
        for (let i = -BACK; i <= 0; i++) add(latest + i * STEP, 0);
        for (let t = latest + STEP; t <= Math.min(latest + ON * STEP, last); t += STEP) add(t, ref);
        // And still worth having without the thermometers, using their own call on rain or snow.
        const surveyed = takeSurvey(area).then(r => {
          if (live()) Object.assign(s, { surveys: r.hours, model: r.model, noTemps: false, cast: s.cast + 1 });
        }, e => { console.error(e); if (live()) s.noTemps = true; });
        const [, blind] = await Promise.all([fill(slots[BACK], area), queued(() => picture(BLIND, readAny, area, latest)).catch(() => null)]);
        await Promise.race([surveyed, pause(s.facts ? 20000 : 5000)]);
        if (!live()) return;
        const seen = slots[BACK].grid, field = kindField(seen), theirs = slots.slice(BACK + 1);

        const switchTo = async skill => {
          for (const x of slots) if (x.grid && x.cast !== s.cast) { settle(x); await pause(0); }
          if (!live()) return;
          const ahead = slots.slice(BACK + 1);
          // Stay on the moment being looked at, unless that was simply the latest.
          const was = s.slots[s.at], same = was && s.at !== BACK ? slots.findIndex(x => x.t === was.t) : -1;
          Object.assign(s, { slots, latest, ref, blind, skill, at: same < 0 ? BACK : same });
          s.facts = facts(seen, ahead.filter(x => x.grid), blind, finer);
          veilOver();
          slider.max = slots.length - 1; slider.value = s.at;
          const ticks = $('radarTicks'), [from, to] = ticks.querySelectorAll('i');
          ticks.style.setProperty('--latest', `${BACK / (slots.length - 1) * 100}%`);
          from.textContent = time(slots[0].t); to.textContent = ahead.length ? time(slots[slots.length - 1].t) : '';
          s.reach = ahead.length && ahead[ahead.length - 1].t - latest > 90 * MINUTE ? 'two hours' : 'hour';
          map.redraw(); say(); onChange();
        };
        if (!s.facts) await switchTo(null);      // first visit: show what's falling before the rest arrives

        // What it projects next, and how its projections for this moment turned out.
        // Each is set against the radar from when it was made, to see what it had arriving and clearing.
        const lookBack = async (frames, make) => { const then = slots[BACK - frames]; await fill(then, area); return turnRate(await make(), seen, then.grid); };
        const checks = ref ? [5, 10].map(k => lookBack(k, () => queued(() => picture(AHEAD, readRate, area, latest, latest - k * STEP))).catch(() => null)) : [];
        // And the same for the drift carried on: what this would have made of now, starting two hours ago.
        const before = latest - FAR * STEP;
        if (ref) checks.push(lookBack(FAR, async () => {
          const [a, b] = await Promise.all([ON - 6, ON].map(k => queued(() => picture(AHEAD, readRate, area, before + k * STEP, before))));
          return carry(b, drift(a, b, 6), FAR - ON);
        }).catch(() => null));
        await Promise.allSettled(theirs.map(x => fill(x, area, field)));
        // Past Environment Canada's last image, carry it on the way things are drifting.
        const end = theirs[theirs.length - 1], mid = theirs[theirs.length - 7];
        if (end && mid && end.grid && mid.grid && end.t - mid.t === 6 * STEP) {
          let flow = null;
          for (let t = end.t + STEP, n = 1; t <= latest + FAR * STEP; t += STEP, n++) {
            const key = `${t}|${ref}|carried`;
            if (!had.has(key)) { flow = flow || drift(mid.grid, end.grid, 6); await pause(0); }
            slots.push(had.get(key) || { key, t, ref, grid: carry(end.grid, flow, n), wait: null, missing: false, cast: 0, carried: true });
            if (!live()) return;
          }
        }
        const skill = await Promise.all(checks);
        await surveyed;
        if (!live()) return;
        await switchTo(skill);
        if (s.inView) more();
      } catch (e) {
        console.error(e);
        if (!live()) return;
        s.failed = true; say();
      }
    }

    // The older images wait until you scroll to the map.
    async function more() {
      if (!s.latest || s.moreFor === s.latest) return;
      s.moreFor = s.latest;
      const { area, slots } = s;
      await Promise.allSettled(slots.slice(0, BACK).reverse().map(x => fill(x, area)));
      if (s.area === area && s.surveys.length) { keepScore(); say(); }
    }

    // ---------- Words ----------

    // Whether snow would be the wet kind, and whether nearby hills or shores are likely getting something else.
    function surroundings() {
      const h = s.facts.over && here(s.latest);
      if (!h) return {};
      const kindAt = up => judge(h.wet - up * P.WET_COOLING, h.rest, h.t - up * P.COOLING, 0), kind = kindOf(s.facts.over);
      return {
        slushy: h.t > 0.3,
        hills: kind !== 'snow' && kindAt(90) === P.SNOW ? 'snow' : kind === 'snow' && s.height > 25 && kindAt(-s.height) === P.RAIN ? 'rain' : null
      };
    }

    function say() {
      if (!s.place) return;
      const old = nowSec() - s.latest > OLD, ours = !s.theirs && s.facts ? surroundings() : {};
      $('radarText').textContent = !served(s.place) ? `Environment Canada’s radar covers Canada and nearby parts of the United States, so there’s no map for ${town()}.`
        : s.facts && old ? `The newest radar image is from ${time(s.latest)}, so it can’t say what’s falling now.`
        : s.facts ? describe(s.facts, { town: town(), now: nowSec(), time, dist, odds: trust(s.skill, s.facts.change - s.latest, !!s.facts.over), theirs: s.theirs, reach: s.reach, ...ours })
        : s.failed ? 'The radar didn’t load. Environment Canada’s service may be busy, so this will try again in a couple of minutes.' : 'Loading the radar…';
      const [, hour, two] = s.skill || [], share = r => `${Math.round(r.right / r.said * 20) * 5}%`, enough = r => r && r.said >= ENOUGH;
      const told = k => [k && enough(k.arrive) && `${share(k.arrive)} of what it showed arriving came`, k && enough(k.clear) && `${share(k.clear)} of what it showed clearing cleared`].filter(Boolean).join(', and ');
      $('radarCheck').textContent = !s.skill || old ? ''
        : !told(hour) && !told(two) ? 'There’s too little on the move nearby to check how good the projection is right now.'
        : 'Checked just now. ' + [told(hour) && `An hour ahead, ${told(hour)}.`, told(two) && `Two hours ahead, ${told(two)}.`].filter(Boolean).join(' ');
      $('kindNote').textContent = !s.surveys.length
        ? (s.noTemps ? 'The thermometer readings didn’t load, so this is Environment Canada’s own call on rain or snow.' : '')
        : 'Environment Canada’s radar decides rain or snow from the temperature its computer model expected. This map goes by real thermometers, how warm the air is higher up, and what airport observers report.';
      const list = store.get('kinds', []), t = P.tally(list), since = t.n && new Date(Math.min(...list.map(c => c.t)) * 1000).toLocaleDateString(undefined, { month: 'long', day: 'numeric' });
      $('kindScore').textContent = !t.n ? 'Both get checked against airport observers whenever it’s close to freezing. The score will show here.'
        : `Close to freezing, this map has matched ${t.ours} of ${t.n} airport reports since ${since}. Environment Canada’s radar has matched ${t.theirs}.`;
      label();
    }

    function label() {
      const slot = s.slots[s.at];
      if (!slot) {
        // No time label on an empty map, or it would look like a dry one.
        $('radarWhen').textContent = ''; box.setAttribute('aria-label', $('radarText').textContent);
        return;
      }
      const note = !slot.grid ? (slot.missing ? 'image missing' : 'loading') : slot.ref ? 'projected' : ago(slot.t);
      $('radarWhen').replaceChildren(node('strong', { textContent: time(slot.t) }), ` ${note}`);
      slider.setAttribute('aria-valuetext', `${time(slot.t)}, ${note}`);
      box.setAttribute('aria-label', `Radar map around ${town()} at ${time(slot.t)}. ${$('radarText').textContent} The arrow keys move it, plus and minus zoom.`);
    }

    // ---------- Colours ----------

    // Repaints the government map to match the page: sea, then roads and rivers, then land.
    const SEA = [9, 26, 36], LINE = [23, 43, 53], SOIL = [36, 58, 68];
    const LAND = {
      name: 'land', url: (z, x, y) => `${TILES}CBMT_CBCT_GEOM_3857/MapServer/tile/${z}/${y}/${x}?c=1`,
      recolour(d) {
        for (let i = 0; i < d.length; i += 4) {
          const v = Math.min(1, Math.max(0, 4.34 * d[i] / 255 + 0.51 * d[i + 2] / 255 - 3.745)) * 2;
          const a = v < 1 ? SEA : LINE, b = v < 1 ? LINE : SOIL, u = v < 1 ? v : v - 1;
          for (let k = 0; k < 3; k++) d[i + k] = a[k] + (b[k] - a[k]) * u;
        }
      }
    };
    const NAMES = {
      name: 'names', url: (z, x, y) => `${TILES}CBMT_TXT_3857/MapServer/tile/${z}/${y}/${x}?c=1`,
      recolour(d) {                                 // light letters with a dark edge
        for (let i = 0; i < d.length; i += 4) {
          const flip = 255 - Math.max(d[i], d[i + 1], d[i + 2]) - Math.min(d[i], d[i + 1], d[i + 2]);
          d[i] += flip; d[i + 1] += flip; d[i + 2] += flip;
        }
      }
    };

    function readInks() {
      const css = getComputedStyle(box), ink = [new Uint32Array(256), new Uint32Array(256)];
      const colour = name => { const n = parseInt(css.getPropertyValue('--' + name).trim().slice(1), 16); return (0xff000000 | (n & 255) << 16 | (n & 0xff00) | n >> 16) >>> 0; };
      for (let c = 1; c < 256; c++) for (const theirs of [0, 1]) { const kind = kindOf(c, theirs); if (kind && c & 3) ink[theirs][c] = colour(`${kind}-${c & 3}`); }
      Object.assign(s, { ink, veilInk: colour('veil') });
    }

    function stripes(size, width, rising) {
      const c = blank(size * 2, size * 2), g = c.getContext('2d');
      g.scale(2, 2); g.lineWidth = width; g.beginPath();
      for (const d of [-size, 0, size]) { g.moveTo(d, rising ? size : 0); g.lineTo(d + size, rising ? 0 : size); }
      g.stroke();
      return { art: c, size };
    }
    const gaps = stripes(8, 2.6, true), lines = stripes(10, 1, false);

    // ---------- Drawing ----------

    // Where the radar can't see, as a picture.
    function veilOver() {
      for (let i = 0; i < dots.length; i++) dots[i] = s.blind && s.blind[i] ? s.veilInk : 0;
      veil.putImageData(inks, 0, 0);
      s.laid = '';
    }

    // Keeps only some stripes of what's on the easel. They're fixed to the map, so they move with it.
    function hatch(how, { art, size }, v, corner) {
      const p = easel.createPattern(art, 'repeat');
      p.setTransform(new DOMMatrix().translate(corner.x % size, corner.y % size).scale(0.5));
      easel.globalCompositeOperation = how; easel.fillStyle = p;
      easel.fillRect(0, 0, v.w, v.h);
      easel.globalCompositeOperation = 'source-over';
    }

    function paintRain(v, sharp) {
      const slot = s.slots[s.at], g = rain.getContext('2d');
      g.clearRect(0, 0, v.w, v.h);
      if (!slot) return;
      const a = M.parts.screenAt(v, s.area.x0, s.area.y0), b = M.parts.screenAt(v, s.area.x1, s.area.y1);
      const place = art => easel.drawImage(art, a.x, a.y, b.x - a.x, b.y - a.y);
      easel.setTransform(sharp, 0, 0, sharp, 0, 0);
      easel.imageSmoothingEnabled = false;
      easel.clearRect(0, 0, v.w, v.h);
      easel.fillStyle = `rgb(${s.veilInk & 255} ${s.veilInk >> 8 & 255} ${s.veilInk >> 16 & 255})`;
      easel.fillRect(0, 0, v.w, v.h);               // beyond the images counts as out of range too
      easel.clearRect(a.x, a.y, b.x - a.x, b.y - a.y);
      place(veil.canvas);
      hatch('destination-in', lines, v, a);
      g.globalAlpha = 0.55; g.drawImage(easel.canvas, 0, 0, v.w, v.h); g.globalAlpha = 1;
      if (!slot.grid) return;

      const key = `${slot.key}|${slot.cast}|${s.theirs}`, ink = s.ink[s.theirs ? 1 : 0];
      if (s.laid !== key) {
        for (let i = 0; i < dots.length; i++) dots[i] = ink[slot.grid[i]];
        sheet.putImageData(inks, 0, 0);
        s.laid = key;
      }
      easel.clearRect(0, 0, v.w, v.h);
      place(sheet.canvas);
      if (!s.theirs && s.surveys.length && v.z > 8.4) paintHills(v, slot, ink);
      if (slot.ref) hatch('destination-out', gaps, v, a);
      // Projections are striped, and fade the further ahead they look.
      g.globalAlpha = slot.ref ? 1 - 0.5 * (slot.t - s.latest) / (FAR * STEP) : 1;
      g.drawImage(easel.canvas, 0, 0, v.w, v.h);
      g.globalAlpha = 1;
    }

    // Zoomed in, rain or snow is settled again every 200 m or so around you, following the hills.
    // The effect of height fades out towards the edge, so it joins up with the rest of the map.
    const FINE = 9, SPAN = 300, rim = (i, j) => Math.min(1, Math.min(i, j, SPAN - 1 - i, SPAN - 1 - j) / 45);
    function hillsAround() {
      const key = s.key, n = 2 ** FINE * 256, c = M.parts.toWorld(s.place.lat, s.place.lon), x0 = Math.round(c.x * n) - SPAN / 2, y0 = Math.round(c.y * n) - SPAN / 2;
      const p = s.patch = { ready: false, x0: x0 / n, y0: y0 / n, x1: (x0 + SPAN) / n, y1: (y0 + SPAN) / n, laid: '' };
      const g = blank(SPAN, SPAN).getContext('2d', { willReadFrequently: true }), jobs = [];
      for (let ty = Math.floor(y0 / 256); ty * 256 < y0 + SPAN; ty++) {
        for (let tx = Math.floor(x0 / 256); tx * 256 < x0 + SPAN; tx++) {
          jobs.push(get(`${HILLS}${FINE}/${tx}/${ty}.png`, 'blob')
            .then(b => createImageBitmap(b, { colorSpaceConversion: 'none', premultiplyAlpha: 'none' }))
            .then(b => g.drawImage(b, tx * 256 - x0, ty * 256 - y0)));
        }
      }
      Promise.all(jobs).then(() => {
        if (s.key !== key) return;
        const d = g.getImageData(0, 0, SPAN, SPAN).data, img = g.createImageData(SPAN, SPAN);
        Object.assign(p, {
          // Heights come packed into the red, green and blue. The sea floor counts as sea level.
          z: Float32Array.from({ length: SPAN * SPAN }, (_, i) => Math.max(0, d[i * 4] * 256 + d[i * 4 + 1] + d[i * 4 + 2] / 256 - 32768)),
          km: (p.x1 - p.x0) / SPAN / s.area.px, left: (p.x0 - s.area.x0) / s.area.px, top: (p.y0 - s.area.y0) / s.area.px,
          g, img, dots: new Uint32Array(img.data.buffer), ready: true
        });
        map.redraw();
      }).catch(e => { console.error(e); setTimeout(() => { if (s.patch === p) s.patch = null; }, 60000); });
    }
    function paintHills(v, slot, ink) {
      if (!s.patch) hillsAround();
      const p = s.patch;
      if (!p.ready) return;
      const key = `${slot.key}|${slot.cast}`;
      if (p.laid !== key) {
        const q = between(s.surveys, slot.t);
        for (let j = 0, k = 0; j < SPAN; j++) {
          for (let i = 0; i < SPAN; i++, k++) {
            const x = p.left + (i + 0.5) * p.km, y = p.top + (j + 0.5) * p.km, c = slot.grid[Math.floor(y) * W + Math.floor(x)];
            if (!c) { p.dots[k] = 0; continue; }
            const h = spotIn(q, x, y, p.z[k], rim(i, j));
            p.dots[k] = ink[recode(c, judge(h.wet, h.rest, h.t, c))];
          }
        }
        p.g.putImageData(p.img, 0, 0);
        p.laid = key;
      }
      // Snapped to whole pixels, or a hairline shows around it.
      const sharp = sharpness(), snap = n => Math.round(n * sharp) / sharp, a = M.parts.screenAt(v, p.x0, p.y0), b = M.parts.screenAt(v, p.x1, p.y1);
      const box = [snap(a.x), snap(a.y), snap(b.x) - snap(a.x), snap(b.y) - snap(a.y)];
      easel.clearRect(...box);
      easel.drawImage(p.g.canvas, ...box);
    }

    function drawMarks(v) {
      const add = (tag, attrs, text) => {
        const n = document.createElementNS('http://www.w3.org/2000/svg', tag);
        for (const [k, a] of Object.entries(attrs)) n.setAttribute(k, a);
        if (text) n.textContent = text;
        marks.append(n);
      };
      const at = p => { const w = M.parts.toWorld(p.lat, p.lon); return M.parts.screenAt(v, w.x, w.y); }, me = at(s.place);
      const unit = miles() ? 1.609 : 1, perKm = s.area.px * M.parts.scaleOf(v.z), reach = Math.hypot(v.w, v.h) / 2 * 0.92;
      marks.replaceChildren();
      for (const n of [1, 2, 5, 10, 25, 50, 100, 200, 400].filter(n => n * unit * perKm > 52 && n * unit * perKm < reach).slice(-3)) {
        const km = n * unit;
        add('path', { class: 'ring', d: Array.from({ length: 73 }, (_, i) => at(awayFrom(s.place, km, i * 5))).map((p, i) => `${i ? 'L' : 'M'}${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join('') });
        // Labels go out to sea first, where they don't cover any town names.
        const spot = [135, 90, 180, 0, 270].map(b => at(awayFrom(s.place, km, b))).find(p => p.x > 30 && p.x < v.w - 70 && p.y > 14 && p.y < v.h - 14);
        if (spot) add('text', { x: spot.x, y: spot.y + 4, 'text-anchor': 'middle' }, dist(km));
      }
      add('circle', { class: 'you', cx: me.x, cy: me.y, r: 7 });
      if (s.pin) { const p = at(s.pin); add('circle', { class: 'pin', cx: p.x, cy: p.y, r: 9 }); }
    }

    const sharpness = () => Math.min(2, window.devicePixelRatio || 1);
    function draw(v) {
      if (!s.place || !served(s.place)) return;
      const sharp = sharpness(), w = Math.round(v.w * sharp), h = Math.round(v.h * sharp);
      for (const c of [land, rain, names, easel.canvas]) if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
      const [g, r, n] = [land, rain, names].map(c => { const x = c.getContext('2d'); x.setTransform(sharp, 0, 0, sharp, 0, 0); return x; });
      g.fillStyle = `rgb(${SEA.join(' ')})`; g.fillRect(0, 0, v.w, v.h);
      map.drawTiles(g, LAND, sharp);
      n.clearRect(0, 0, v.w, v.h);
      map.drawTiles(n, NAMES, sharp);
      r.imageSmoothingEnabled = false;
      s.sized = true;
      paintRain(v, sharp); drawMarks(v);
      if (s.pin) placeTip(s.pin);
    }
    // A new moment in time only changes the weather, not the map under it.
    function repaint() { if (s.sized) paintRain(map.view, sharpness()); label(); }

    // ---------- Reading the map ----------

    function readAt(at) {
      const slot = s.slots[s.at], p = s.area.find(at.lat, at.lon), inside = p.x >= 0 && p.x < W && p.y >= 0 && p.y < H, i = Math.floor(p.y) * W + Math.floor(p.x);
      let c = (inside && slot.grid && slot.grid[i]) || 0, t = null;
      if (inside && s.surveys.length) {
        if (!s.read || s.read.of !== slot || s.read.cast !== s.cast) s.read = { of: slot, cast: s.cast, q: between(s.surveys, slot.t) };
        const k = s.patch && s.patch.ready ? s.patch : null, a = k ? Math.floor((p.x - k.left) / k.km) : -1, b = k ? Math.floor((p.y - k.top) / k.km) : -1;
        const h = a >= 0 && b >= 0 && a < SPAN && b < SPAN ? spotIn(s.read.q, p.x, p.y, k.z[b * SPAN + a], rim(a, b)) : spotIn(s.read.q, p.x, p.y);
        t = h.t;
        if (c) c = recode(c, judge(h.wet, h.rest, h.t, c));
      }
      const words = c ? wordsFor(c, s.theirs) : !inside || (s.blind && s.blind[i]) ? 'out of radar range' : slot.grid ? 'nothing falling' : 'not loaded yet';
      const away = P.away(s.place, at);
      return {
        what: cap(c && !s.theirs && t > 0.3 && kindOf(c) === 'snow' ? words.replace('snow', 'wet snow') : words), t, away,
        where: away < 0.5 ? `At ${town() === 'you' ? 'your spot' : town()}` : `${cap(dist(tidy(away)))} ${way(p.x - W / 2, p.y - H / 2)} of ${town()}`
      };
    }
    function placeTip(at) {
      const v = map.view, w = M.parts.toWorld(at.lat, at.lon), p = M.parts.screenAt(v, w.x, w.y);
      tip.style.visibility = p.x < -20 || p.y < -20 || p.x > v.w + 20 || p.y > v.h + 20 ? 'hidden' : '';
      tip.style.transform = `translate(${Math.max(4, Math.min(v.w - tip.offsetWidth - 4, p.x + 16))}px, ${p.y + 16 + tip.offsetHeight > v.h ? Math.max(4, p.y - tip.offsetHeight - 12) : p.y + 16}px)`;
    }
    function showTip(at, pinned) {
      if (!s.slots.length) return;
      const r = readAt(at);
      tip.replaceChildren(node('strong', { textContent: r.what }), ...(r.t === null ? [] : [node('div', { textContent: `About ${deg(r.t)}` })]), node('div', { textContent: r.where }));
      if (pinned && r.away > 0.3) {
        const use = node('button', { type: 'button', className: 'tip-btn', textContent: 'Forecast this spot' });
        use.addEventListener('click', () => { dropPin(); setFull(false); onPick({ lat: +at.lat.toFixed(4), lon: +at.lon.toFixed(4) }); });
        tip.append(use);
      }
      s.pin = pinned ? at : null;
      tip.classList.toggle('pinned', !!pinned);
      tip.hidden = false;
      placeTip(at);
    }
    function dropPin() { if (s.pin) { s.pin = null; map.redraw(); } tip.hidden = true; }
    const placeUnder = (px, py) => { const w = M.parts.worldAt(map.view, px, py); return M.parts.toPlace(w.x, w.y); };

    const map = M.create(box, {
      onDraw: draw,
      onMove() { $('mapHome').hidden = !map.away(); $('mapIn').disabled = !map.canZoom(1); $('mapOut').disabled = !map.canZoom(-1); },
      // A tap opens a reading and the next one closes it.
      onTap(px, py) { if (px === null || s.pin) { dropPin(); return; } showTip(placeUnder(px, py), true); map.redraw(); },
      onHover(px, py) { if (s.pin) return; if (px === null) tip.hidden = true; else showTip(placeUnder(px, py), false); },
      onBlocked() { if (++s.hints > 2) return; const h = $('mapHint'); h.classList.add('on'); clearTimeout(s.hintOff); s.hintOff = setTimeout(() => h.classList.remove('on'), 1700); }
    });
    // The map can only be set up once it has a size, which it doesn't while the page is loading.
    let placed = '';
    function setUp() {
      const w = box.clientWidth;
      if (!w || !s.place || !served(s.place) || placed === s.key) return;
      placed = s.key;
      map.start(s.place, w >= 700 ? 8 : 7, s.area, w >= 700 ? 6 : 5, 12);
    }
    new ResizeObserver(setUp).observe(box);
    new IntersectionObserver(es => { s.inView = es[es.length - 1].isIntersecting; if (s.inView) more(); else if (s.timer) stop(); }, { rootMargin: '250px' }).observe(box);
    readInks();

    $('mapIn').addEventListener('click', () => map.zoomBy(1));
    $('mapOut').addEventListener('click', () => map.zoomBy(-1));
    $('mapHome').addEventListener('click', () => { dropPin(); map.goHome(); });

    // Full screen. A phone's own Back button closes it too.
    function setFull(on, viaBack) {
      if (s.full === on) return;
      s.full = on;
      stage.classList.toggle('full', on); document.documentElement.classList.toggle('locked', on);
      $('mapFull').setAttribute('aria-label', on ? 'Close full screen' : 'Full screen'); $('mapFull').setAttribute('aria-pressed', String(on));
      map.setFree(on);
      if (on) history.pushState({ map: true }, ''); else if (!viaBack) history.back();
    }
    $('mapFull').addEventListener('click', () => setFull(!s.full));
    window.addEventListener('popstate', () => setFull(false, true));
    window.addEventListener('keydown', e => { if (e.key === 'Escape') { if (s.pin) dropPin(); else setFull(false); } });

    for (const i of document.getElementsByName('judge')) i.addEventListener('change', () => { s.theirs = i.value === 'theirs'; dropPin(); repaint(); say(); });

    // ---------- Playing ----------

    function go(i) { s.at = i; slider.value = i; repaint(); if (s.pin) showTip(s.pin, true); }
    const playing = on => { button.classList.toggle('on', on); button.setAttribute('aria-label', on ? 'Pause' : 'Play'); };
    function stop() { clearTimeout(s.timer); s.timer = 0; playing(false); }
    function start() {
      if (!s.slots.length) return;
      more();
      playing(true);
      if (s.at >= BACK) go(0);
      const step = () => {
        if (document.hidden) { stop(); return; }
        let i = (s.at + 1) % s.slots.length;
        while (s.slots[i].missing && i !== s.at) i = (i + 1) % s.slots.length;
        const ready = s.slots[i].grid;
        if (ready) go(i);
        // Linger on the latest and at the end, so the loop has a shape.
        s.timer = setTimeout(step, !ready ? 120 : i === s.slots.length - 1 ? 1200 : i === BACK ? 700 : 170);
      };
      s.timer = setTimeout(step, 300);
    }
    button.addEventListener('click', () => (s.timer ? stop() : start()));
    slider.addEventListener('input', () => { stop(); more(); go(Number(slider.value)); });

    return {
      // height is how far above sea level the place is, in metres.
      show(place, height) {
        const key = `${place.lat},${place.lon}`;
        if (s.key === key) return;
        stop(); dropPin();
        Object.assign(s, {
          key, place, height, area: areaAround(place), slots: [], at: 0, latest: 0, ref: 0, blind: null, facts: null, skill: null,
          surveys: [], model: null, noTemps: false, moreFor: 0, failed: false, patch: null, laid: ''
        });
        s.ticket++;
        $('radarBody').hidden = !served(place);
        say(); setUp(); map.redraw();
        if (served(place)) update();
      },
      // What's over you in the latest image, and anything projected to arrive. Null if the radar can't say.
      now() {
        const f = s.facts;
        if (!f || !f.covered || nowSec() - s.latest > OLD) return null;
        const h = f.over && here(s.latest), words = f.over ? wordsFor(f.over) : '';
        return {
          kind: f.over ? kindOf(f.over) : null, strength: f.over & 3, words: h && h.t > 0.3 && kindOf(f.over) === 'snow' ? words.replace('snow', 'wet snow') : words,
          next: f.change && f.to ? { t: f.change, kind: kindOf(f.to), odds: trust(s.skill, f.change - s.latest) } : null
        };
      },
      // How the thermometers and observers see your spot at the moment, for the forecast: above 0 leans
      // towards snow, below towards rain. Null if they haven't loaded.
      lean() {
        const t = nowSec(), h = s.surveys.length && t - s.surveys[2].t < 2 * HOUR ? here(t) : null;
        return h && { t, lean: P.ground(h.wet) + h.rest };
      },
      // Where rain ends and snow begins over your spot, in metres above the sea, or null as above.
      melt() {
        const t = nowSec(), h = s.surveys.length && s.height !== undefined && t - s.surveys[2].t < 2 * HOUR ? here(t) : null;
        return h && P.melt(h.wet, h.rest, s.height);
      },
      // Lets one finger move the map any way, for when there's no page to scroll behind it.
      free(on) { if (!s.full) map.setFree(on); },
      tick() {
        if (!s.place || !served(s.place) || document.hidden) return;
        // Answers are cached for 6 minutes, so asking sooner would only get the same one back.
        say();
        if (nowSec() - s.checkedAt > (s.failed ? 2 : 6) * MINUTE) update();
      },
      redraw() { map.redraw(); say(); }
    };
  }

  root.Radar = {
    create,
    parts: {
      W, H, BACK, MESH, COLS, ROWS, pack, code, kindOf, wordsFor, readKind, readRate, decode, kindField, dress, between, blend, recast, spotIn, overhead, closest, way, facts,
      trust, describe, hitRate, turnRate, theirCall, span, areaAround, awayFrom, served, ON, FAR, squares, drift, carry
    }
  };
})(typeof window === 'undefined' ? globalThis : window);
