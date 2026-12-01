// Hero banner: a meander belt drawn in small text glyphs across the top of the
// hero, driven by meander-sim.js and flowing left to right. Monochrome, so the
// site's green accent stays reserved for emphasis: the channel is body ink with
// flow pulses moving downstream as brightness; scroll-bar crests (former bank
// positions) and cut-off oxbows are muted ink that fades as they age or fill in.
(() => {
  'use strict';
  const host = document.getElementById('meander');
  if (!host || !window.RiverSim) return;
  const toggle = document.getElementById('meander-toggle');
  const css = getComputedStyle(document.documentElement);
  const token = name => css.getPropertyValue(name).trim();

  const H = 5500;             // modeled valley width (m); its full width fits the banner height
  const MAX_WIDTH = 1200;     // px; the valley is modeled long enough to fill this
  const FONT_PX = 7;
  const YEARS_PER_SECOND = 4;
  const BURN_IN_YEARS = 300;  // model history run before the first frame
  const ANIM_DT = 0.05;       // yr per step once animating
  const FRAME_MS = 1000 / 30; // redraw at most 30 times a second

  const SCROLL_PERIOD = 16;   // yr per scroll-bar ridge
  const BAR_FADE = 80;        // yr e-folding for scroll-bar glyphs to fade out
  const OXBOW_FILL = 60;      // yr for an oxbow to fill in (short, so a long reach doesn't fill with them)
  const PULSE_SPACING = 1500; // m between flow pulses
  const PULSE_SPEED = 2500;   // m per second
  const CHAN_GLYPHS = ['%', '8', '@'];
  const CHAN_HALF_CELLS = 0.6; // drawn half-width of the channel, in glyph cells
  const OX_RAMP = ['.', '-', '~'];
  const RES = 100;            // m per floodplain-record cell

  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  const font = `${FONT_PX}px "JetBrains Mono", ui-monospace, Menlo, monospace`;

  const INK = token('--ink'), MUTED = token('--ink-muted');

  // Set in init(), once the glyph size and banner height are known.
  let sim, L, RW, RH, lastWet, oxbowAt;
  let cw = 0, ch = 0, rows = 0, cellW = 0, cellH = 0;
  // Set in layout(), which runs again when the banner width changes.
  let cols = 0, viewX0 = 0, laidOutWidth = 0;
  let chan = new Float32Array(0); // arc length of the channel through each screen cell, or -1

  // ---- floodplain record ----------------------------------------------------
  // A world raster, independent of screen size: when the channel last covered
  // each cell, and when an oxbow was left there.
  const rasterIndex = (x, y) => {
    const c = Math.floor(x / RES), r = Math.floor((H / 2 - y) / RES);
    return c < 0 || c >= RW || r < 0 || r >= RH ? -1 : r * RW + c;
  };

  // Mark every raster cell within half a channel width of a polyline.
  function stamp(xs, ys, field, value) {
    const rad = sim.W / 2, rad2 = rad * rad;
    for (let i = 0; i < xs.length; i++) {
      const x = xs[i], y = ys[i];
      if (x < -rad || x > L + rad) continue;
      const c0 = Math.floor((x - rad) / RES), c1 = Math.floor((x + rad) / RES);
      const r0 = Math.floor((H / 2 - y - rad) / RES), r1 = Math.floor((H / 2 - y + rad) / RES);
      for (let r = Math.max(0, r0); r <= Math.min(RH - 1, r1); r++) {
        for (let c = Math.max(0, c0); c <= Math.min(RW - 1, c1); c++) {
          const dx = (c + 0.5) * RES - x, dy = H / 2 - (r + 0.5) * RES - y;
          if (dx * dx + dy * dy <= rad2) field[r * RW + c] = value;
        }
      }
    }
  }

  const advance = () => { sim.step(); stamp(sim.x, sim.y, lastWet, sim.t); };

  // ---- drawing ----------------------------------------------------------------
  // Rows run across the valley and always span its full width, so the river
  // never leaves the top or bottom; columns run downstream, and a banner
  // narrower than MAX_WIDTH shows the middle of the valley.
  function layout() {
    const width = host.clientWidth;
    if (width === laidOutWidth) return false;
    laidOutWidth = width;
    cols = Math.min(Math.floor(width / cw), Math.floor(L / cellW));
    viewX0 = (L - cols * cellW) / 2;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(cols * cw * dpr);
    canvas.height = Math.round(rows * ch * dpr);
    canvas.style.width = `${cols * cw}px`;
    canvas.style.height = `${rows * ch}px`;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.font = font;
    ctx.textBaseline = 'top';
    chan = new Float32Array(cols * rows);
    return true;
  }

  // Screen cells whose centers lie within CHAN_HALF_CELLS of the centerline,
  // measured in glyph cells to the curve itself, not to its sample nodes. The
  // nodes slide along the channel every step as it is resampled; measuring to
  // them made edge cells blink on and off.
  function rasterizeChannel() {
    chan.fill(-1);
    const lim = CHAN_HALF_CELLS, lim2 = lim * lim;
    let s = 0;
    for (let i = 1; i < sim.x.length; i++) {
      const segLen = Math.hypot(sim.x[i] - sim.x[i - 1], sim.y[i] - sim.y[i - 1]);
      const ax = (sim.x[i - 1] - viewX0) / cellW, ay = (H / 2 - sim.y[i - 1]) / cellH;
      const bx = (sim.x[i] - viewX0) / cellW, by = (H / 2 - sim.y[i]) / cellH;
      const s0 = s;
      s += segLen;
      if (Math.max(ax, bx) < -lim || Math.min(ax, bx) > cols + lim) continue;
      const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy || 1e-12;
      const c0 = Math.max(0, Math.floor(Math.min(ax, bx) - lim)), c1 = Math.min(cols - 1, Math.floor(Math.max(ax, bx) + lim));
      const r0 = Math.max(0, Math.floor(Math.min(ay, by) - lim)), r1 = Math.min(rows - 1, Math.floor(Math.max(ay, by) + lim));
      for (let r = r0; r <= r1; r++) {
        for (let c = c0; c <= c1; c++) {
          const px = c + 0.5 - ax, py = r + 0.5 - ay;
          const t = Math.max(0, Math.min(1, (px * dx + py * dy) / len2));
          const ex = px - t * dx, ey = py - t * dy;
          if (ex * ex + ey * ey <= lim2) chan[r * cols + c] = s0 + t * segLen;
        }
      }
    }
  }

  function draw(seconds) {
    rasterizeChannel();
    ctx.clearRect(0, 0, cols * cw, rows * ch);
    const now = sim.t;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const k = r * cols + c;
        const px = c * cw, py = r * ch;
        if (chan[k] >= 0) {
          // Each cell keeps one glyph; flow pulses move downstream as brightness
          // only, since swapping glyphs at this size reads as flicker.
          const phase = (chan[k] - seconds * PULSE_SPEED) / PULSE_SPACING;
          ctx.globalAlpha = 0.6 + 0.3 * (0.5 + 0.5 * Math.sin(2 * Math.PI * phase));
          ctx.fillStyle = INK;
          ctx.fillText(CHAN_GLYPHS[(c * 7 + r * 13) % CHAN_GLYPHS.length], px, py);
          continue;
        }
        const ri = rasterIndex(viewX0 + (c + 0.5) * cellW, H / 2 - (r + 0.5) * cellH);
        if (ri < 0) continue;
        const ox = oxbowAt[ri], wet = lastWet[ri];
        if (ox > -Infinity && wet <= ox + 1) {
          const f = (now - ox) / OXBOW_FILL;
          if (f < 1) {
            ctx.globalAlpha = 0.55 - 0.35 * f;
            ctx.fillStyle = MUTED;
            ctx.fillText(OX_RAMP[Math.min(OX_RAMP.length - 1, Math.floor((1 - f) * OX_RAMP.length))], px, py);
            continue;
          }
        }
        if (wet === -Infinity) continue;
        // Scroll bars: one thin crest per band, so each reads as an arc traced by
        // a former bank position; swales stay blank.
        const crest = Math.cos((2 * Math.PI * wet) / SCROLL_PERIOD);
        if (crest < 0.72) continue;
        const fresh = Math.exp(-(now - wet) / BAR_FADE);
        if (fresh < 0.12) continue;
        ctx.globalAlpha = 0.2 + 0.5 * fresh;
        ctx.fillStyle = MUTED;
        ctx.fillText(fresh > 0.45 ? ':' : '.', px, py);
      }
    }
    ctx.globalAlpha = 1;
  }

  // ---- loop -------------------------------------------------------------------
  // Paused from the start for visitors who ask for reduced motion; Play opts in.
  let paused = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let ready = false, onScreen = false, raf = 0, last = 0, lastDraw = 0, acc = 0;

  function frame(ms) {
    const dtReal = last ? Math.min(0.1, (ms - last) / 1000) : 0;
    last = ms;
    acc += dtReal * YEARS_PER_SECOND;
    while (acc >= sim.dt) { advance(); acc -= sim.dt; }
    if (ms - lastDraw >= FRAME_MS) { draw(ms / 1000); lastDraw = ms; }
    raf = requestAnimationFrame(frame);
  }
  function run() { if (ready && !raf && !paused && onScreen) { last = 0; raf = requestAnimationFrame(frame); } }
  function halt() { cancelAnimationFrame(raf); raf = 0; }
  function setPaused(p) {
    paused = p;
    toggle.textContent = p ? 'Play' : 'Pause';
    if (p) halt(); else run();
  }

  // Run the model history in short slices so the page never stalls. Slices
  // yield through a MessageChannel, not setTimeout, which background tabs
  // clamp to one call a second.
  const slices = new MessageChannel();
  function burnIn(done) {
    const start = performance.now();
    while (sim.t < BURN_IN_YEARS && performance.now() - start < 12) advance();
    if (sim.t < BURN_IN_YEARS) {
      slices.port1.onmessage = () => burnIn(done);
      slices.port2.postMessage(null);
    } else {
      sim.dt = ANIM_DT;
      done();
    }
  }

  // Size the model to the banner: the valley width fills its rows, and its
  // length fills MAX_WIDTH at the same ground scale.
  function buildModel() {
    ctx.font = font;
    cw = ctx.measureText('M').width;
    ch = Math.round(FONT_PX * 1.15);
    rows = Math.floor(host.clientHeight / ch);
    cellH = H / rows;
    cellW = (cellH * cw) / ch;
    L = Math.ceil(Math.max(MAX_WIDTH, host.clientWidth) / cw) * cellW;
    // Necks cut off at 2.5 channel widths rather than meanderpy's 1.5: a glyph row
    // here spans about 1.7 widths, so tighter loops merge into one row before they
    // cut off. A legibility choice, not a physical one.
    sim = new RiverSim({ L, H, seed: 7, cutoffWidths: 2.5 });
    RW = Math.ceil(L / RES);
    RH = Math.ceil(H / RES);
    lastWet = new Float32Array(RW * RH).fill(-Infinity);
    oxbowAt = new Float32Array(RW * RH).fill(-Infinity);
    sim.onCutoff = (xs, ys) => stamp(xs, ys, oxbowAt, sim.t);
  }

  // Starts after the page has loaded, so the model never competes with the
  // hero photo, and only once the banner is displayed (it is hidden on phones).
  let started = false;
  function init() {
    started = true;
    document.fonts.load(`${FONT_PX}px "JetBrains Mono"`).finally(() => {
      buildModel();
      burnIn(() => {
        host.appendChild(canvas);
        layout();
        draw(performance.now() / 1000);
        canvas.classList.add('is-ready');
        ready = true;
        run();
        new ResizeObserver(() => { if (layout()) draw(performance.now() / 1000); }).observe(host);
      });
    });
  }

  setPaused(paused);
  toggle.addEventListener('click', () => setPaused(!paused));
  const watch = () => new IntersectionObserver(([entry]) => {
    onScreen = entry.isIntersecting;
    if (onScreen && !started) init();
    if (onScreen) run(); else halt();
  }).observe(host);
  if (document.readyState === 'complete') watch();
  else window.addEventListener('load', watch, { once: true });
})();
