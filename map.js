/*
 * A map you can drag, pinch and zoom. It knows nothing about weather: it keeps track of where
 * you're looking, loads the background tiles and tells its owner when to draw on top.
 *
 * The first half is plain calculation, which tests.html checks. The second half is the page.
 */
(function (root) {
  'use strict';

  const RAD = Math.PI / 180, TILE = 256;
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  // ---------- Where things are ----------

  // The world is a square from 0 to 1 (web Mercator), with 0,0 in the top left corner.
  const toWorld = (lat, lon) => ({ x: (lon + 180) / 360, y: 0.5 - Math.asinh(Math.tan(lat * RAD)) / (2 * Math.PI) });
  const toPlace = (x, y) => ({ lat: Math.atan(Math.sinh((0.5 - y) * 2 * Math.PI)) / RAD, lon: x * 360 - 180 });
  const scaleOf = z => TILE * 2 ** z;              // pixels across the whole world at this zoom

  // A view is { x, y, z, w, h }: the world point in the middle, the zoom, and the size on screen.
  function worldAt(v, px, py) {
    const s = scaleOf(v.z);
    return { x: v.x + (px - v.w / 2) / s, y: v.y + (py - v.h / 2) / s };
  }
  function screenAt(v, x, y) {
    const s = scaleOf(v.z);
    return { x: (x - v.x) * s + v.w / 2, y: (y - v.y) * s + v.h / 2 };
  }
  // Puts one world point under one screen point. Dragging and pinching both come down to this.
  function pinned(v, world, px, py, z = v.z) {
    const s = scaleOf(z);
    return { ...v, z, x: world.x - (px - v.w / 2) / s, y: world.y - (py - v.h / 2) / s };
  }
  // Stops you wandering off to where there's no data. An area smaller than the screen is centred.
  function keepInside(v, area) {
    const s = scaleOf(v.z);
    const fit = (c, lo, hi, half) => (hi - lo <= 2 * half ? (lo + hi) / 2 : clamp(c, lo + half, hi - half));
    return { ...v, x: fit(v.x, area.x0, area.x1, v.w / 2 / s), y: fit(v.y, area.y0, area.y1, v.h / 2 / s) };
  }
  // The background tiles needed to cover a view, from the middle outwards.
  function tilesIn(v, z) {
    const n = 2 ** z, a = worldAt(v, 0, 0), b = worldAt(v, v.w, v.h), out = [];
    for (let ty = Math.max(0, Math.floor(a.y * n)); ty <= Math.min(n - 1, Math.floor(b.y * n)); ty++) {
      for (let tx = Math.max(0, Math.floor(a.x * n)); tx <= Math.min(n - 1, Math.floor(b.x * n)); tx++) out.push([tx, ty]);
    }
    const far = ([tx, ty]) => Math.hypot((tx + 0.5) / n - v.x, (ty + 0.5) / n - v.y);
    return out.sort((p, q) => far(p) - far(q));
  }

  // ---------- The page ----------

  /*
   * onDraw(view) paints everything. onTap(px, py) and onHover(px, py) report the pointer, with
   * null when the tap turned out to be a double one or the mouse has gone.
   * onMove() runs when the view changes, onBlocked() when a one-finger swipe scrolled the page instead.
   */
  function create(box, { onDraw, onTap, onHover, onMove = () => {}, onBlocked = () => {} }) {
    let v = { x: 0.5, y: 0.5, z: 7, w: 0, h: 0 }, area = { x0: 0, y0: 0, x1: 1, y1: 1 }, least = 4, most = 12, home = null;
    let free = false;                               // full screen: one finger moves the map in any direction
    let waiting = 0, run = null;                    // the next frame, and the movement in progress
    const calm = window.matchMedia('(prefers-reduced-motion: reduce)');

    const set = next => { v = keepInside({ ...next, z: clamp(next.z, least, most) }, area); onMove(v); redraw(); };
    function redraw() { if (!waiting) waiting = requestAnimationFrame(tick); }
    function tick() {
      waiting = 0;
      if (run) {
        const k = run.ms ? clamp((performance.now() - run.t0) / run.ms, 0, 1) : 1, step = run.step;
        if (k === 1) run = null;
        set(step(1 - (1 - k) ** 3));                // quick at first, then settling
      }
      if (v.w && v.h) onDraw(v);
    }
    const glide = (ms, step) => { run = { t0: performance.now(), ms: calm.matches ? 0 : ms, step }; redraw(); };
    const halt = () => { run = null; };

    // Zooms to a level, keeping whatever is under px, py where it is.
    function zoomTo(z, px = v.w / 2, py = v.h / 2, ms = 220) {
      const from = v.z, to = clamp(z, least, most), hold = worldAt(v, px, py);
      if (Math.abs(to - from) < 1e-6) return;
      glide(ms, k => pinned(v, hold, px, py, from + (to - from) * k));
    }
    function goTo(world, z = v.z) {
      const a = { ...v }, to = clamp(z, least, most);
      glide(380, k => ({ ...v, x: a.x + (world.x - a.x) * k, y: a.y + (world.y - a.y) * k, z: a.z + (to - a.z) * k }));
    }

    // ---------- Fingers and mouse ----------

    const down = new Map();                         // pointers on the map right now
    let grip = null, act = null, trail = [], tapped = null, armed = false, wheel = null;
    const where = e => { const r = box.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
    const hold = () => {
      const p = [...down.values()], x = p.reduce((s, q) => s + q.x, 0) / p.length, y = p.reduce((s, q) => s + q.y, 0) / p.length;
      return { x, y, spread: p.length > 1 ? Math.max(20, Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y)) : 0 };
    };
    // Whenever a finger lands or lifts, remember what's under them and carry on from there.
    const regrip = () => { const h = hold(); grip = { ...h, z: v.z, world: worldAt(v, h.x, h.y) }; trail = []; };

    box.addEventListener('pointerdown', e => {
      if (e.pointerType === 'mouse' && e.button) return;
      if (e.target.closest('button, a')) return;    // the buttons on top of the map
      const p = where(e);
      halt();
      if (!down.size) act = { x: p.x, y: p.y, t: e.timeStamp, moved: false, most: 0 };
      down.set(e.pointerId, p);
      act.most = Math.max(act.most, down.size);
      try { box.setPointerCapture(e.pointerId); } catch { /* the finger has already gone */ }
      regrip();
    });

    box.addEventListener('pointermove', e => {
      const p = where(e);
      if (!down.has(e.pointerId)) {
        if (e.pointerType !== 'mouse') return;
        if (e.movementX || e.movementY) armed = true;      // really moved, not just the page scrolling past
        onHover(p.x, p.y);
        return;
      }
      down.set(e.pointerId, p);
      const h = hold();
      if (!act.moved) {
        if (down.size < 2 && Math.hypot(p.x - act.x, p.y - act.y) < 6) return;    // still a tap
        act.moved = true; onHover(null); box.classList.add('moving'); regrip();
        return;
      }
      trail.push({ x: h.x, y: h.y, t: e.timeStamp });
      while (trail.length > 2 && e.timeStamp - trail[0].t > 90) trail.shift();
      set(pinned(v, grip.world, h.x, h.y, grip.spread ? grip.z + Math.log2(h.spread / grip.spread) : grip.z));
    });

    function lift(e) {
      if (!down.delete(e.pointerId)) return;
      if (e.type === 'pointercancel') {
        // The browser took over to scroll the page.
        if (!down.size) { box.classList.remove('moving'); if (e.pointerType === 'touch' && !free && !trail.length) onBlocked(); settle(); }
        return;
      }
      if (down.size) { regrip(); return; }
      box.classList.remove('moving');
      if (act.moved) {
        const a = trail[0], b = trail[trail.length - 1], fresh = b && e.timeStamp - b.t < 60 && b.t > a.t;
        if (act.most > 1 || !fresh) { settle(); return; }
        // Let go while moving and it slides on a little.
        const dx = (b.x - a.x) / (b.t - a.t) * 170, dy = (b.y - a.y) / (b.t - a.t) * 170;
        if (Math.hypot(dx, dy) < 6) return;
        const from = { ...v }, s = scaleOf(v.z);
        glide(510, k => ({ ...v, x: from.x - dx * k / s, y: from.y - dy * k / s }));
        return;
      }
      if (e.timeStamp - act.t > 600) return;
      const p = { x: act.x, y: act.y, t: e.timeStamp };
      if (tapped && p.t - tapped.t < 330 && Math.hypot(p.x - tapped.x, p.y - tapped.y) < 32) {
        tapped = null; onTap(null); zoomTo(Math.round(v.z) + (e.shiftKey ? -1 : 1), p.x, p.y);
      } else { tapped = p; onTap(p.x, p.y, e.pointerType); }
    }
    for (const name of ['pointerup', 'pointercancel']) box.addEventListener(name, lift);
    box.addEventListener('pointerleave', () => { armed = false; if (!down.size) onHover(null); });

    // Ends on a whole zoom level, because that's where the town names are sharp.
    function settle() { if (Math.abs(v.z - Math.round(v.z)) > 0.01) zoomTo(Math.round(v.z), grip ? grip.x : undefined, grip ? grip.y : undefined, 180); }

    // Two fingers always belong to the map, even where one finger scrolls the page.
    box.addEventListener('touchmove', e => { if ((e.touches.length > 1 || free) && e.cancelable) e.preventDefault(); }, { passive: false });

    // The wheel zooms, but only once you've moved the mouse over the map. Otherwise scrolling
    // down the page would get stuck here.
    window.addEventListener('scroll', () => { armed = false; }, { passive: true });
    box.addEventListener('wheel', e => {
      if (!armed && !free && !e.ctrlKey) return;
      e.preventDefault();
      const p = where(e), turn = -e.deltaY * (e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 300 : 1) / (e.ctrlKey ? 60 : 115);
      const goal = clamp((wheel ? wheel.goal : v.z) + clamp(turn, -1, 1), least, most);
      if (wheel) clearTimeout(wheel.timer);
      wheel = { goal, timer: setTimeout(() => {
        const way = goal > v.z || turn > 0 ? 0.35 : -0.35;             // finish in the direction it was turned
        wheel = null; zoomTo(Math.round(goal + way * (Math.abs(goal - Math.round(goal)) > 0.02 ? 1 : 0)), p.x, p.y, 160);
      }, 140) };
      onHover(null); zoomTo(goal, p.x, p.y, 160);
    }, { passive: false });

    box.addEventListener('keydown', e => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const nudge = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
      if (nudge) { const s = scaleOf(v.z); goTo({ x: v.x + nudge[0] * 110 / s, y: v.y + nudge[1] * 110 / s }); }
      else if (e.key === '+' || e.key === '=') zoomTo(Math.round(v.z) + 1);
      else if (e.key === '-' || e.key === '_') zoomTo(Math.round(v.z) - 1);
      else if (e.key === '0' || e.key === 'Home') goHome();
      else return;
      e.preventDefault();
    });

    // ---------- Background tiles ----------

    // Tiles are recoloured once, when they arrive, so moving the map stays quick.
    const kept = new Map();
    function tile(layer, z, x, y, ask) {
      const key = `${layer.name}|${layer.tone || ''}|${z}/${x}/${y}`;
      let t = kept.get(key);
      if (!t && !ask) return null;
      if (t) { kept.delete(key); kept.set(key, t); return t.art; }
      kept.set(key, t = { art: null });
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        const c = Object.assign(document.createElement('canvas'), { width: img.width, height: img.height }), g = c.getContext('2d', { willReadFrequently: true });
        g.drawImage(img, 0, 0);
        if (layer.recolour) { const d = g.getImageData(0, 0, c.width, c.height); layer.recolour(d.data); g.putImageData(d, 0, 0); }
        t.art = c; redraw();
      };
      img.onerror = () => { setTimeout(() => kept.delete(key), 8000); };          // ask again later
      img.src = layer.url(z, x, y);
      if (kept.size > 420) for (const k of kept.keys()) { if (kept.size <= 340) break; kept.delete(k); }
      return null;
    }

    // Draws one layer of tiles. Where one hasn't arrived, part of a coarser one stands in.
    function drawTiles(g, layer, sharp) {
      const z = clamp(Math.round(v.z), 0, layer.deepest || 17), n = 2 ** z, s = scaleOf(v.z), edge = a => Math.round(a * sharp) / sharp;
      for (const [tx, ty] of tilesIn(v, z)) {
        const a = screenAt(v, tx / n, ty / n), left = edge(a.x), top = edge(a.y), right = edge(a.x + s / n), bottom = edge(a.y + s / n);
        let art = tile(layer, z, tx, ty, true), cut = [0, 0, 1];
        for (let up = 1; !art && up <= 4 && z - up >= 0; up++) {
          const f = 2 ** up;
          art = tile(layer, z - up, tx >> up, ty >> up, false);
          cut = [(tx % f) / f, (ty % f) / f, 1 / f];
        }
        if (art) g.drawImage(art, cut[0] * art.width, cut[1] * art.height, cut[2] * art.width, cut[2] * art.height, left, top, right - left, bottom - top);
      }
    }

    // ---------- What the owner can do ----------

    function resize() {
      const w = box.clientWidth, h = box.clientHeight;
      if (w === v.w && h === v.h) return;
      set({ ...v, w, h });
    }
    new ResizeObserver(resize).observe(box);
    const goHome = () => { if (home) goTo(home, home.z); };

    return {
      get view() { return v; },
      // The point to return to, the zoom to start at, and how far you can wander.
      start(at, z, limits, lowest, highest) {
        halt(); area = limits; least = lowest; most = highest; home = { ...toWorld(at.lat, at.lon), z };
        v = { ...v, w: box.clientWidth, h: box.clientHeight };
        set({ ...v, x: home.x, y: home.y, z });
      },
      setHome(z) { if (home) home.z = z; },
      away: () => !!home && v.w > 0 && (Math.hypot(v.x - home.x, v.y - home.y) * scaleOf(v.z) > 24 || Math.abs(v.z - home.z) > 0.5),
      zoomBy: n => zoomTo(Math.round(v.z) + n),
      canZoom: n => (n > 0 ? Math.round(v.z) < most : Math.round(v.z) > least),
      setFree(on) { free = on; box.classList.toggle('free', on); },
      goHome, redraw, drawTiles,
      forget() { kept.clear(); redraw(); }          // after a change of colours
    };
  }

  root.Slippy = { create, parts: { toWorld, toPlace, scaleOf, worldAt, screenAt, pinned, keepInside, tilesIn } };
})(typeof window === 'undefined' ? globalThis : window);
