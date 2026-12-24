/*
 * The harbour as it is right now: the light, the clouds, the wind, what's falling, and the height
 * at which rain turns to snow. Anywhere but Halifax it's a lake and some hills.
 *
 * The first half is plain calculation, which tests.html checks: where the sun and moon are, and
 * what colours that makes. The second half draws.
 */
(function (root) {
  'use strict';
  const RAD = Math.PI / 180, DAY = 86400;
  const sin = d => Math.sin(d * RAD), cos = d => Math.cos(d * RAD);
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const ease = v => { const k = clamp(v, 0, 1); return k * k * (3 - 2 * k); };

  // ---------- Sun and moon ----------

  const since2000 = t => (t - 946728000) / DAY;
  // How high something is above the horizon, in degrees, from its place among the stars.
  function above(d, along, up, lat, lon) {
    const tilt = 23.439, x = cos(up) * cos(along), y = cos(up) * sin(along), z = sin(up);
    const ra = Math.atan2(y * cos(tilt) - z * sin(tilt), x) / RAD, dec = Math.asin(y * sin(tilt) + z * cos(tilt));
    return Math.asin(sin(lat) * Math.sin(dec) + cos(lat) * Math.cos(dec) * cos(280.46062 + 360.98564737 * d + lon - ra)) / RAD;
  }
  function sun(t, lat, lon) {
    const d = since2000(t), g = 357.529 + 0.98560028 * d, along = 280.459 + 0.98564736 * d + 1.915 * sin(g) + 0.02 * sin(2 * g);
    return { along, alt: above(d, along, 0, lat, lon) };
  }
  // Good to a couple of degrees, which is plenty for a picture.
  function moon(t, lat, lon) {
    const d = since2000(t), along = 218.316 + 13.176396 * d + 6.289 * sin(134.963 + 13.064993 * d);
    const ahead = ((along - sun(t, lat, lon).along) % 360 + 360) % 360;
    return { alt: above(d, along, 5.128 * sin(93.272 + 13.22935 * d), lat, lon), lit: (1 - cos(ahead)) / 2, waxing: ahead < 180 };
  }
  // When the sun comes up and goes down on the local day that t falls in, or null where it doesn't.
  function sunTimes(t, lat, lon, off) {
    const start = Math.floor((t + off) / DAY) * DAY - off, up = s => sun(s, lat, lon).alt > -0.833;
    const turn = rising => {
      for (let a = start; a < start + DAY; a += 600) {
        if (up(a) === rising || up(a + 600) !== rising) continue;
        let b = a + 600;
        while (b - a > 20) { const m = (a + b) / 2; if (up(m) === rising) b = m; else a = m; }
        return b;
      }
      return null;
    };
    return { rise: turn(true), set: turn(false) };
  }

  // ---------- Colours ----------

  const hex = s => [1, 3, 5].map(i => parseInt(s.slice(i, i + 2), 16));
  const mix = (a, b, k) => a.map((v, i) => v + (b[i] - v) * k);
  const css = (c, a = 1) => `rgb(${c.map(Math.round).join(' ')}${a < 1 ? ` / ${a.toFixed(3)}` : ''})`;
  const glow = c => { const [r, g, b] = c.map(v => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const contrast = (a, b) => { const x = glow(a) + 0.05, y = glow(b) + 0.05; return Math.max(x, y) / Math.min(x, y); };

  // By the height of the sun: the top of the sky, the middle, the horizon, the water (which is
  // also the page) and the land. White writing goes on the first two and the water, so those stay
  // dark enough to read it on. tests.html checks every one.
  const PARTS = ['top', 'mid', 'low', 'sea', 'land'];
  const table = rows => rows.map(([alt, ...c]) => [alt, c.map(hex)]);
  const CLEAR = table([
    [-16, '#060d20', '#0b1a33', '#1a3450', '#091d27', '#040b11'], [-9, '#0c1a3a', '#1a2e57', '#4a5a86', '#0d2532', '#07131c'],
    [-4, '#1c2f5e', '#39497c', '#d48a72', '#15303f', '#0b1b27'], [1, '#27508a', '#42669f', '#f6bb82', '#1a4153', '#112a37'],
    [9, '#215f9f', '#2e6fab', '#d3e3dd', '#164a5d', '#173c47'], [25, '#1b62ab', '#2a72b5', '#b4dcec', '#124c63', '#1a4551']
  ]);
  const GREY = table([
    [-16, '#0b1219', '#131c25', '#26323c', '#0b1d26', '#050b10'], [-9, '#131c26', '#202b36', '#3b4852', '#0e242e', '#09131a'],
    [-4, '#263340', '#384753', '#6d7a82', '#16303a', '#101f28'], [1, '#374551', '#4b5a66', '#919ca2', '#1c3b46', '#192c36'],
    [9, '#46545f', '#5a6973', '#aab4b8', '#234651', '#223842'], [25, '#4d5c67', '#5f6e78', '#bac3c6', '#264a56', '#263e47']
  ]);
  function at(rows, alt) {
    const i = rows.findIndex(r => r[0] >= alt);
    if (i < 1) return rows[i < 0 ? rows.length - 1 : 0][1];
    const [a, from] = rows[i - 1], [b, to] = rows[i];
    return from.map((c, k) => mix(c, to[k], (alt - a) / (b - a)));
  }
  // cloud is how much of the sky is covered, 0 to 100.
  function tones(alt, cloud) {
    const a = at(CLEAR, alt), b = at(GREY, alt), k = ease((cloud - 35) / 55);
    return { ...Object.fromEntries(PARTS.map((p, i) => [p, mix(a[i], b[i], k)])), grey: k, night: ease((2 - alt) / 9) };
  }

  // Same "random" numbers every time, so nothing jumps about when it's redrawn.
  const dice = seed => () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };

  // ---------- Drawing ----------

  const WHITE = [255, 255, 255], LAMP = [255, 214, 138];
  const METRES = 75;                                 // Citadel Hill, and the scale for the height of the snow

  function create(canvas, { onLine = () => {} } = {}) {
    const g = canvas.getContext('2d'), sheet = () => document.createElement('canvas'), calm = window.matchMedia('(prefers-reduced-motion: reduce)');
    const back = sheet(), front = sheet(), banks = [];
    let W = 0, H = 0, sharp = 1, q = null, c = null, u = 1, yw = 0, wide = false, hill = 0, spots = {}, bits = [], bitsFor = '', drift = 0, frame = 0, timer = 0, drawnAt = 0, visible = true;

    // ---------- Things that stay put ----------

    function shape(k, colour, points, close = true) {
      k.beginPath(); points.forEach(([x, y], i) => (i ? k.lineTo(x, y) : k.moveTo(x, y)));
      if (close) k.closePath();
      k.fillStyle = css(colour); k.fill();
    }
    const box = (k, colour, x, y, w, h) => { k.fillStyle = css(colour); k.fillRect(x, y, w, h); };
    function disc(k, colour, x, y, r, a = 1) { k.beginPath(); k.arc(x, y, r, 0, 7); k.fillStyle = css(colour, a); k.fill(); }

    function drawSky(k) {
      const s = k.createLinearGradient(0, 0, 0, yw), hold = clamp((q.text + 12) / yw, 0.45, 0.86);
      s.addColorStop(0, css(c.top)); s.addColorStop(hold, css(c.mid)); s.addColorStop(1, css(c.low));
      k.fillStyle = s; k.fillRect(0, 0, W, H);
      const r = dice(5), dark = c.night * (1 - c.grey);
      if (dark > 0.05) for (let i = 0; i < W * H / 4200; i++) disc(k, WHITE, r() * W, r() ** 1.4 * yw * 0.8, 0.5 + r() * 0.8, dark * (0.25 + r() * 0.6));

      // The sun or the moon, in the clear space beside the writing. Higher in the sky is higher here.
      const day = sun(q.t, q.lat, q.lon), m = moon(q.t, q.lat, q.lon), x = wide ? W * 0.86 : W * 0.79;
      const y = alt => (wide ? yw * 0.62 - clamp(alt / 60, 0, 1) * yw * 0.42 : 196 * u - clamp(alt / 60, 0, 1) * 96 * u);
      if (day.alt > 3) {
        const see = 1 - 0.88 * c.grey, r0 = 21 * u;
        disc(k, [255, 236, 190], x, y(day.alt), r0 * 2.5, 0.1 * see); disc(k, [255, 236, 190], x, y(day.alt), r0 * 1.7, 0.16 * see);
        disc(k, [255, 240, 205], x, y(day.alt), r0, see);
      } else if (m.alt > 3) {
        const see = (1 - 0.86 * c.grey) * (0.45 + 0.55 * c.night), r0 = 17 * u;
        k.save(); k.translate(x, y(m.alt)); if (!m.waxing) k.scale(-1, 1);
        disc(k, WHITE, 0, 0, r0 * 2.1, 0.05 * see * m.lit); disc(k, WHITE, 0, 0, r0, 0.07 * see);
        k.beginPath(); k.arc(0, 0, r0, -Math.PI / 2, Math.PI / 2);
        k.ellipse(0, 0, r0 * Math.abs(1 - 2 * m.lit), r0, 0, Math.PI / 2, -Math.PI / 2, m.lit < 0.5);
        k.fillStyle = css([246, 241, 224], see); k.fill();
        k.restore();
      }
    }

    // Lit windows: more of them on after dark.
    function windows(k, r, x, y, w, h, gapX, gapY) {
      for (let j = y + gapY; j < y + h - 2; j += gapY) for (let i = x + gapX * 0.7; i < x + w - gapX * 0.6; i += gapX) {
        const on = r();
        if (on < 0.42) { k.fillStyle = css(LAMP, c.night * (0.45 + on)); k.fillRect(i, j, 1.6 * u, 2 * u); }
      }
    }

    function drawBridge(k, x0, x1, a, b, tall) {
      const tone = mix(mix([104, 138, 122], c.land, 0.3 + 0.6 * c.night), c.low, 0.34), deck = yw - 24 * u, top = yw - tall, sag = deck - 7 * u;
      k.strokeStyle = css(tone); k.lineCap = 'butt';
      const line = (w, f) => { k.lineWidth = w; k.beginPath(); f(); k.stroke(); };
      // The main cable, and where it is at any point along the deck.
      const cable = x => (x < a ? top + (deck - top) * ((a - x) / (a - x0)) ** 0.86 : x > b ? top + (deck - top) * ((x - b) / (x1 - b)) ** 0.86 : sag - (sag - top) * ((2 * x - a - b) / (b - a)) ** 2);
      line(1.4 * u, () => { for (let x = x0; x <= x1; x += 3) (x === x0 ? k.moveTo(x, cable(x)) : k.lineTo(x, cable(x))); });
      line(0.6 * u, () => { for (let x = x0 + 5 * u; x < x1; x += 6.5 * u) { k.moveTo(x, cable(x)); k.lineTo(x, deck); } });
      line(3.2 * u, () => { k.moveTo(x0, deck); k.lineTo(x1, deck); });
      for (const x of [a, b]) {
        for (const s of [-1, 1]) line(2 * u, () => { k.moveTo(x + s * 3 * u, top - 2 * u); k.lineTo(x + s * 4 * u, yw); });
        line(2.2 * u, () => { for (const y of [top, top + (deck - top) * 0.45, deck + 8 * u]) { k.moveTo(x - 4 * u, y); k.lineTo(x + 4 * u, y); } });
      }
      for (let x = x0; x < x1; x += 13 * u) disc(k, LAMP, x, cable(x) - 1, 0.9 * u, c.night * 0.85);
    }

    // The Old Town Clock. One unit is about the width of the clock room.
    function drawClock(k, x, y, s) {
      const lit = c.night, stone = mix(mix([246, 244, 236], c.low, 0.12), [250, 226, 178], lit * 0.75), shade = mix(stone, c.land, 0.3), dark = mix(c.land, [20, 30, 48], 0.5), copper = mix([104, 146, 128], c.land, 0.15 + 0.35 * lit);
      const P = pts => pts.map(([a, b]) => [x + a * s, y - b * s]), R = (col, a, b, w, h) => box(k, col, x + a * s, y - (b + h) * s, w * s, h * s);
      R(stone, -2, 0, 4, 1.15); for (let i = 0; i < 9; i++) R(shade, -1.86 + i * 0.45, 0.06, 0.15, 0.92);
      shape(k, mix(mix(dark, c.low, 0.18), stone, 0.2 * lit), P([[-2.2, 1.12], [-1.25, 1.75], [1.25, 1.75], [2.2, 1.12]]));
      R(stone, -0.86, 1.7, 1.72, 1.25); for (let i = 0; i < 5; i++) R(shade, -0.7 + i * 0.32, 1.76, 0.12, 1.02);
      R(stone, -1, 2.9, 2, 0.15);
      R(stone, -0.74, 3.05, 1.48, 1.36); R(shade, 0.52, 3.05, 0.22, 1.36); R(stone, -0.88, 4.36, 1.76, 0.15);
      R(stone, -0.52, 4.5, 1.04, 0.76); for (const a of [-0.36, -0.09, 0.18]) R(dark, a, 4.56, 0.18, 0.48); R(stone, -0.62, 5.22, 1.24, 0.11);
      k.beginPath(); k.ellipse(x, y - 5.32 * s, 0.52 * s, 0.56 * s, 0, Math.PI, 0); k.fillStyle = css(copper); k.fill();
      R(copper, -0.04, 5.8, 0.08, 0.42); disc(k, LAMP, x, y - 6.24 * s, 0.08 * s);
      // It tells the right time.
      const cx = x - 0.06 * s, cy = y - 3.73 * s, face = 0.55 * s, mins = ((q.t + q.off) % DAY + DAY) % DAY / 60;
      disc(k, mix([28, 42, 70], c.land, 0.2), cx, cy, face);
      k.strokeStyle = css([255, 240, 205]); k.lineCap = 'round';
      const hand = (turn, len, w) => { k.lineWidth = w; k.beginPath(); k.moveTo(cx, cy); k.lineTo(cx + Math.sin(turn * 2 * Math.PI) * len, cy - Math.cos(turn * 2 * Math.PI) * len); k.stroke(); };
      hand(mins % 720 / 720, face * 0.52, Math.max(1, 0.11 * s)); hand(mins % 60 / 60, face * 0.82, Math.max(0.8, 0.075 * s));
    }

    function spruce(k, x, y, h, tone) {
      const w = h * 0.4;
      shape(k, tone, [[x, y - h], [x + w * 0.3, y - h * 0.62], [x + w * 0.18, y - h * 0.62], [x + w * 0.42, y - h * 0.3], [x + w * 0.26, y - h * 0.3], [x + w * 0.52, y], [x - w * 0.52, y], [x - w * 0.26, y - h * 0.3], [x - w * 0.42, y - h * 0.3], [x - w * 0.18, y - h * 0.62], [x - w * 0.3, y - h * 0.62]]);
    }
    // A smooth line through points, closed off along the bottom.
    function ridge(k, tone, pts, floor) {
      k.beginPath(); k.moveTo(pts[0][0], floor); k.lineTo(...pts[0]);
      for (let i = 0; i < pts.length - 1; i++) { const [x0, y0] = pts[i], [x1, y1] = pts[i + 1], m = (x0 + x1) / 2; k.bezierCurveTo(m, y0, m, y1, x1, y1); }
      k.lineTo(pts[pts.length - 1][0], floor); k.closePath(); k.fillStyle = css(tone); k.fill();
    }

    function drawLand(k) {
      const far = mix(c.low, c.land, 0.36), mid = mix(c.low, c.land, 0.62), land = mix(c.low, c.land, 0.88), r = dice(11), X = f => f * W, up = m => yw - m * u;
      spots = {};
      ridge(k, far, [[-9, up(13)], [X(0.12), up(18)], [X(0.3), up(11)], [X(0.5), up(20)], [X(0.72), up(26)], [X(1.02), up(18)]], yw + 1);
      if (q.halifax) {
        const cx = X(wide ? 0.72 : 0.7), top = hill * u;
        if (wide) drawBridge(k, X(-0.03), X(0.6), X(0.17), X(0.43), 104 * u); else drawBridge(k, X(-0.12), X(0.6), X(0.09), X(0.4), 74 * u);
        ridge(k, mid, [[X(wide ? 0.44 : 0.26), up(0)], [X(wide ? 0.62 : 0.56), yw - top * 0.66], [cx + (wide ? 0.07 : 0.1) * W, yw - top], [X(wide ? 0.88 : 0.95), yw - top * 0.94], [X(1.04), yw - top * 0.6]], yw + 1);
        const fx = X(wide ? 0.86 : 0.93), fy = yw - top;       // the ramparts, and a flag to show the wind
        shape(k, mid, [[fx - 34 * u, fy + 3 * u], [fx - 30 * u, fy - 4 * u], [fx + 14 * u, fy - 4 * u], [fx + 18 * u, fy + 3 * u]]);
        box(k, mix(mid, WHITE, 0.3), fx - 8 * u, fy - 28 * u, 1.2 * u, 25 * u);
        spots.flag = [fx - 7 * u, fy - 27 * u];
        drawClock(k, cx - (wide ? 6 : 14) * u, yw - top * 0.55, (wide ? 17 : 14.5) * u);
        // Downtown along the water, lower in front of the clock.
        for (let x = X(wide ? 0.56 : 0.44); x < W + 9; ) {
          const w = (13 + r() * 15) * u, near = Math.abs(x + w / 2 - cx) < 46 * u, h = (near ? 9 + r() * 9 : 16 + r() * (x > cx ? 34 : 18)) * u, tone = mix(land, c.low, 0.04 + r() * 0.14);
          box(k, tone, x, yw - h, w, h + 1); windows(k, r, x, yw - h, w, h, 4.6 * u, 5.2 * u);
          x += w + (r() < 0.3 ? 3 * u : 0);
        }
      } else {
        ridge(k, mid, [[X(-0.02), up(34)], [X(0.2), up(24)], [X(0.46), up(44)], [X(0.76), yw - hill * u], [X(1.02), up(40)]], yw + 1);
        ridge(k, land, [[X(-0.02), up(12)], [X(0.3), up(9)], [X(0.6), up(24)], [X(0.85), up(18)], [X(1.02), up(26)]], yw + 1);
        const hx = X(0.7), hy = up(20);
        shape(k, mix([240, 236, 226], c.land, 0.2 + 0.5 * c.night), [[hx, hy], [hx, hy - 13 * u], [hx + 9 * u, hy - 21 * u], [hx + 18 * u, hy - 13 * u], [hx + 18 * u, hy]]);
        box(k, mix(mix(c.land, WHITE, 0.1), LAMP, c.night), hx + 6.5 * u, hy - 10 * u, 5 * u, 5 * u);
      }
      for (let i = 0; i < (wide ? 16 : 7); i++) { const x = q.halifax ? X(wide ? 0.44 + r() * 0.13 : 0.3 + r() * 0.13) : X(r()), h = (10 + r() * 13) * u; spruce(k, x, yw + 1, h, land); }

      // Water, turning into the colour of the page.
      const s = k.createLinearGradient(0, yw, 0, H);
      s.addColorStop(0, css(mix(c.low, c.sea, 0.62))); s.addColorStop(0.8, css(c.sea)); s.addColorStop(1, css(c.sea));
      k.fillStyle = s; k.fillRect(0, yw, W, H - yw + 1);
      if (c.night > 0.2) for (let i = 0; i < W / 9; i++) { const x = X((q.halifax ? 0.44 : 0.6) + r() * 0.55), y = yw + 3 * u + r() * 15 * u; k.fillStyle = css(LAMP, c.night * 0.34 * r()); k.fillRect(x, y, (3 + r() * 7) * u, 1.1 * u); }
      if (q.halifax) {                                 // George's Island
        const ix = X(wide ? 0.3 : 0.25), iy = yw + 15 * u, near = mix(c.land, c.sea, 0.1);
        ridge(k, near, [[ix - 62 * u, iy], [ix - 26 * u, iy - 10 * u], [ix + 12 * u, iy - 12 * u], [ix + 58 * u, iy]], iy + 1.5 * u);
        for (const [dx, h] of [[-36, 9], [-29, 13], [-20, 10], [24, 12], [32, 8]]) spruce(k, ix + dx * u, iy - 5 * u, h * u, near);
        const lx = ix + 4 * u, ly = iy - 10 * u, white = mix([248, 246, 240], c.land, 0.1 + 0.4 * c.night);
        shape(k, white, [[lx - 3.4 * u, ly], [lx - 2.3 * u, ly - 17 * u], [lx + 2.3 * u, ly - 17 * u], [lx + 3.4 * u, ly]]);
        box(k, mix([206, 58, 44], c.land, 0.1 + 0.3 * c.night), lx - 2.9 * u, ly - 22 * u, 5.8 * u, 5.4 * u); box(k, mix([206, 58, 44], c.land, 0.3), lx - 1.4 * u, ly - 24 * u, 2.8 * u, 2.2 * u);
        spots.lamp = [lx, ly - 19.4 * u];
      }
    }

    // ---------- Things that move ----------

    // Clouds are cut out like paper: a few separate ones, or whole banks when it's overcast.
    function cutClouds() {
      banks.length = 0;
      const r = dice(23), cover = q.cloud, seat = q.text || yw * 0.6;
      const paper = (w, h, draw) => { const s = sheet(); s.width = Math.ceil(w * sharp); s.height = Math.ceil(h * sharp); const k = s.getContext('2d'); k.scale(sharp, sharp); draw(k); return { art: s, w, h }; };
      if (cover > 62) {
        const layers = cover > 85 ? 3 : 2;
        for (let i = 0; i < layers; i++) {
          const w = Math.max(720, W * 1.15), deep = (seat + 24 * u) * [0.98, 0.66, 0.34][i + 3 - layers], tone = mix(mix(c.mid, c.top, i / layers), WHITE, 0.035 + 0.02 * (2 - i));
          banks.push({ ...paper(w, deep + 40 * u, k => {
            k.beginPath(); k.moveTo(0, 0); k.lineTo(0, deep);
            const steps = Math.round(w / (74 * u)), step = w / steps;
            for (let n = 0; n < steps; n++) { const drop = (10 + 16 * ((n * 7 + i * 3) % 5) / 4) * u; k.bezierCurveTo((n + 0.12) * step, deep + drop, (n + 0.88) * step, deep + drop, (n + 1) * step, deep); }
            k.lineTo(w, 0); k.closePath(); k.fillStyle = css(tone); k.fill();
          }), x0: r() * w, y: 0, pace: 0.5 + 0.35 * i, whole: true });
        }
      }
      for (let i = 0; i < (cover > 85 ? 0 : Math.round(cover / 14)); i++) {
        const low = i / 6, s = (1.5 - low * 0.7) * u * (0.8 + r() * 0.5), y = seat * (0.1 + r() * 0.42) + low * (yw - seat) * 0.9 + (wide ? 0 : 22 * u), over = y > seat + 4;
        const tone = mix(mix(c.mid, c.low, over ? 0.45 : 0), WHITE, over ? 0.32 - 0.2 * c.night : 0.07);
        banks.push({ ...paper(118 * s, 44 * s, k => {
          k.fillStyle = css(tone); k.beginPath();
          for (const [x, yy, rad] of [[24, 30, 12], [44, 21, 17], [67, 16, 16], [88, 27, 14]]) { k.moveTo((x + rad) * s, yy * s); k.arc(x * s, yy * s, rad * s, 0, 7); }
          k.rect(20 * s, 28 * s, 74 * s, 14 * s); k.fill();
        }), x0: r() * (W + 200), y, pace: 0.6 + 0.7 * (1 - low), whole: false });
      }
    }

    // What's falling. Flakes and drops each keep to their own side of the line where snow melts.
    function makeBits() {
      // Snow down to the water is snow everywhere, and the same goes for rain up past the top.
      const y = m => (m <= 0 ? H : yw - m * (hill * u / METRES)), known = q.melt && q.kind !== 'freezing';
      const snowTo = !q.kind ? 0 : known ? y(q.melt[1]) : q.kind === 'snow' || q.kind === 'mixed' ? H : 0;
      const rainFrom = !q.kind ? H : known ? y(q.melt[0]) : q.kind === 'snow' ? H : 0;
      const line = q.kind && known && snowTo > q.text + 10 && snowTo < yw - 6 * u ? snowTo : null;
      onLine(line, line && q.melt[1]);
      // Left alone unless something changed, or everything would jump each time the clock moves on.
      const now = [W, H, q.kind, q.strength, Math.round(snowTo / 6), Math.round(rainFrom / 6)].join();
      if (now === bitsFor) return;
      bitsFor = now; bits = [];
      if (!q.kind) return;
      const r = dice(77), hard = clamp(q.strength || 1, 1, 3), many = W * H / 390 / 540 * [44, 100, 190][hard - 1];
      const add = (snow, from, to) => { for (let i = 0, n = many * (snow ? 1.2 : 1) * clamp((to - from) / H, 0, 1.1); i < n; i++) bits.push({ snow, from, to, hard, x: r() * (W + 120), y: from + r() * (to - from), d: 0.45 + r() * 0.55, turn: r() * 6.3 }); };
      if (snowTo > 4) add(true, -8, Math.min(H, snowTo + 14 * u));
      if (rainFrom < H) add(false, Math.max(-14, rainFrom - 14 * u), H);
    }

    function paint(ms, dt) {
      g.setTransform(sharp, 0, 0, sharp, 0, 0);
      g.drawImage(back, 0, 0, W, H);
      // Which way the wind blows things. A wind from straight behind still leans one way, or a gale would look calm.
      const blow = clamp(q.wind || 0, 0, 90), side = -sin(q.from || 0), push = (side < 0 ? -1 : 1) * Math.max(Math.abs(side), 0.45) * blow || 2;
      drift += push * dt * 0.16;
      for (const b of banks) {
        const at = b.x0 + drift * b.pace;
        if (b.whole) { const x = ((at % b.w) + b.w) % b.w; for (let k = x - b.w; k < W; k += b.w) g.drawImage(b.art, k, b.y, b.w + 0.6, b.h); }
        else { const span = W + b.w + 60, x = ((at % span) + span) % span - b.w - 20; g.drawImage(b.art, x, b.y, b.w, b.h); }
      }
      g.drawImage(front, 0, 0, W, H);

      const s = ms / 1000;
      for (let i = 0; i < 16; i++) {                    // light on the water
        const y = yw + (4 + (i * 37 % 34)) * u, a = 0.05 + 0.05 * Math.sin(s * 0.9 + i * 1.9);
        g.fillStyle = css(WHITE, a); g.fillRect((i * 0.173 % 1) * W + Math.sin(s * 0.5 + i) * 5, y, (14 + i * 11 % 26) * u, 1.1 * u);
      }
      if (spots.flag) {
        const [x, y] = spots.flag, pull = clamp((q.wind || 0) / 32, 0.15, 1), dir = push < 0 ? -1 : 1, wave = i => Math.sin(s * (3 + pull * 6) - i * 1.4) * 1.5 * u * (i / 4);
        g.beginPath(); g.moveTo(x, y);
        for (let i = 0; i <= 4; i++) g.lineTo(x + dir * i * 3.6 * u * pull, y + wave(i) + (1 - pull) * i * 2.2 * u);
        for (let i = 4; i >= 0; i--) g.lineTo(x + dir * i * 3.6 * u * pull, y + 8 * u + wave(i) + (1 - pull) * i * 1.4 * u);
        g.fillStyle = css(mix([236, 240, 246], c.land, 0.45 * c.night)); g.fill();
      }
      if (spots.lamp && c.night > 0.25) {               // three seconds on, two off
        const [x, y] = spots.lamp, on = calm.matches ? 1 : ease(1.5 - Math.abs((s % 5) - 1.5)) * c.night;
        disc(g, LAMP, x, y, 15 * u, 0.12 * on); disc(g, LAMP, x, y, 6.5 * u, 0.3 * on); disc(g, [255, 244, 214], x, y, 2 * u, on);
      }

      for (const b of bits) {
        const speed = b.snow ? 26 + 40 * b.d : 380 + 260 * b.d, across = b.snow ? push * 0.9 * b.d + Math.sin(s * 1.1 + b.turn) * 9 : push * 3.4 * b.d;
        b.y += speed * dt; b.x += across * dt;
        if (b.y > b.to) b.y = b.from + (b.y - b.to) % (b.to - b.from);
        const x = ((b.x % (W + 120)) + W + 120) % (W + 120) - 60;
        // Fades across the melting line, but not at the edges of the picture.
        const a = Math.min(b.from > 0 ? clamp((b.y - b.from) / (26 * u), 0, 1) : 1, b.to < H ? clamp((b.to - b.y) / (26 * u), 0, 1) : 1);
        if (b.snow) disc(g, WHITE, x, b.y, (0.7 + 1.7 * b.d) * Math.min(u, 1.25), a * (0.4 + 0.5 * b.d));
        else { const len = (7 + 3 * b.hard + 9 * b.d) * Math.min(u, 1.3); g.strokeStyle = css([214, 232, 240], a * (0.2 + 0.05 * b.hard + 0.34 * b.d)); g.lineWidth = 0.9 + 0.2 * b.hard; g.beginPath(); g.moveTo(x, b.y); g.lineTo(x + across / speed * len, b.y + len); g.stroke(); }
      }
    }

    // ---------- Keeping it going ----------

    function build() {
      W = canvas.clientWidth; H = canvas.clientHeight;
      if (!W || !H || !q) return false;
      sharp = Math.min(2, window.devicePixelRatio || 1); wide = W >= 700;
      // Everything on the land has to fit under the writing: on a phone that's the whole width,
      // on a wide screen only the bridge, because the writing keeps to the left.
      const room = q.text > 0 ? H - q.text : H * 0.4;
      u = wide ? clamp(room / 172, 0.9, 1.5) : clamp(Math.min(W / 390, room / 178), 0.78, 1.25);
      yw = H - (wide ? 58 : 48) * u; hill = wide ? 92 : 62;
      for (const s of [canvas, back, front]) { s.width = Math.round(W * sharp); s.height = Math.round(H * sharp); }
      const [b, f] = [back, front].map(s => { const k = s.getContext('2d'); k.setTransform(sharp, 0, 0, sharp, 0, 0); return k; });
      drawSky(b); drawLand(f); cutClouds(); makeBits();
      return true;
    }
    const idle = () => !visible || document.hidden || !W;
    function tick(ms) {
      frame = 0;
      if (idle()) return;
      paint(ms, Math.min(0.1, (ms - drawnAt) / 1000)); drawnAt = ms;
      if (!calm.matches) next();
    }
    // Smoother while something's falling, otherwise easy on the battery. The wait is a timer, so
    // the page isn't woken for every frame the screen could show.
    function next() {
      if (frame || timer || idle()) return;
      timer = setTimeout(() => { timer = 0; if (!idle()) frame = requestAnimationFrame(tick); }, bits.length ? 26 : 58);
    }
    function redraw() { if (build()) { paint(performance.now(), 0); next(); } }

    new ResizeObserver(() => { if (canvas.clientWidth !== W || canvas.clientHeight !== H) redraw(); }).observe(canvas);
    new IntersectionObserver(es => { visible = es[es.length - 1].isIntersecting; next(); }).observe(canvas);
    document.addEventListener('visibilitychange', next);

    /*
     * { t, off, lat, lon, halifax, cloud, wind, from, kind, strength, melt, text }. kind is what's
     * falling, or null. melt is the heights in metres where rain ends and where snow begins, or
     * null if that isn't known. text is how far down the writing reaches, in pixels.
     */
    return { set(now) { q = now; c = tones(sun(now.t, now.lat, now.lon).alt, now.cloud); redraw(); }, tones: () => c };
  }

  root.Scene = { create, sun, moon, sunTimes, tones, css, mix, contrast };
})(typeof window === 'undefined' ? globalThis : window);
