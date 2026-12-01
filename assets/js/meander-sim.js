// Meander migration after Howard & Knutson (1984), following the meanderpy
// implementation (Sylvester et al., 2019): migration rate is the local
// curvature term plus an exponentially weighted upstream average, nodes move
// along the channel normal, neck cutoffs leave oxbows, and the centerline is
// resampled to a fixed spacing each step. Departures from the 1984 model, each
// explained where it is set: a lower friction factor than meanderpy's default,
// meanderpy's sinuosity^(-2/3) slope correction, small random lateral jitter
// that keeps seeding bends, and valley walls the banks cannot erode.
// Drives the homepage plate (meander-plate.js); loads under node for headless runs.
(function (root) {
  'use strict';

  function mulberry32(seed) {
    return function () {
      seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // np.gradient with unit spacing: central differences inside, one-sided at ends.
  function gradient(a, out) {
    const n = a.length;
    out[0] = a[1] - a[0];
    out[n - 1] = a[n - 1] - a[n - 2];
    for (let i = 1; i < n - 1; i++) out[i] = (a[i + 1] - a[i - 1]) / 2;
    return out;
  }

  class RiverSim {
    constructor(opts) {
      const o = Object.assign({
        W: 200,          // channel width (m)
        D: 6,            // channel depth (m)
        // Friction factor. meanderpy's 0.022 gives a fastest-growing wavelength of
        // ~5.6 W; 0.011 gives ~11 W, inside the observed 10-14 W.
        Cf: 0.011,
        kl: 60,          // migration-rate constant (m/yr)
        omega: -1,       // H&K local-curvature weight
        gamma: 2.5,      // H&K upstream-curvature weight
        ds: 50,          // node spacing (m)
        dt: 0.2,         // time step (yr)
        L: 24000,        // visible valley length (m)
        H: 8000,         // visible valley width (m)
        leadIn: 36,      // channel widths of valley upstream of the window, so bends
                         // are fully grown by the time they enter it
        leadOut: 15,     // channel widths of valley past the window
        pinned: 20,      // nodes held fixed at each end
        noise: 0.45,     // smoothed lateral jitter (m per sqrt(yr)); keeps reseeding bends
        cutoffEvery: 0.5, // yr between neck-cutoff checks
        cutoffWidths: 1.5, // a neck closer than this many channel widths cuts off (meanderpy: 1.5)
        // Valley walls (terrace or bedrock the banks can't erode): the centerline
        // stays within |y| <= wallY, and migration toward a wall fades to zero
        // over the last wallBand meters. Bends can still slide downstream along it.
        wallY: null,     // defaults to H/2 - 2W, leaving a margin inside the frame
        wallBand: 600,
        seed: 7,
      }, opts);
      Object.assign(this, o);
      if (this.wallY === null) this.wallY = this.H / 2 - 2 * this.W;
      this.rand = mulberry32(this.seed + 1);
      this.alpha = 2 * this.Cf / this.D;   // decay rate of the upstream weighting (1/m)
      this.crdist = this.cutoffWidths * this.W; // neck-cutoff distance (m)
      this.gap = Math.floor((this.crdist + 20 * this.ds) / this.ds); // nodes skipped along-channel
      this.t = 0;
      this.cutoffs = 0;
      this.nextCutoffCheck = 0;
      this.onCutoff = null;                // callback(xs, ys) for each oxbow

      // Initial channel: straight valley axis with smoothed random wiggles.
      const rand = mulberry32(this.seed);
      const x0 = -this.leadIn * this.W;
      const x1 = this.L + this.leadOut * this.W;
      const n = Math.round((x1 - x0) / this.ds) + 1;
      this.x = new Float64Array(n);
      this.y = new Float64Array(n);
      let v = 0;
      for (let i = 0; i < n; i++) {
        this.x[i] = x0 + (i * (x1 - x0)) / (n - 1);
        v = 0.97 * v + (rand() - 0.5);
        this.y[i] = v;
      }
      for (let pass = 0; pass < 40; pass++) {
        const y = this.y.slice();
        for (let i = 1; i < n - 1; i++) this.y[i] = (y[i - 1] + 2 * y[i] + y[i + 1]) / 4;
      }
      let max = 0;
      for (let i = 0; i < n; i++) max = Math.max(max, Math.abs(this.y[i]));
      const amp = opts && opts.initAmp !== undefined ? opts.initAmp : 0.5 * this.W;
      for (let i = 0; i < n; i++) {
        const taper = Math.min(1, i / (4 * this.pinned), (n - 1 - i) / (4 * this.pinned));
        this.y[i] = (this.y[i] / max) * amp * taper;
      }
    }

    sinuosity() {
      const { x, y } = this;
      let s = 0;
      for (let i = 1; i < x.length; i++) s += Math.hypot(x[i] - x[i - 1], y[i] - y[i - 1]);
      return s / (x[x.length - 1] - x[0]);
    }

    migrate() {
      const { x, y, W, kl, omega, gamma, alpha, dt, pinned } = this;
      const n = x.length;
      const dx = gradient(x, new Float64Array(n));
      const dy = gradient(y, new Float64Array(n));
      const ddx = gradient(dx, new Float64Array(n));
      const ddy = gradient(dy, new Float64Array(n));
      const ds = new Float64Array(n);
      const R0 = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        const d2 = dx[i] * dx[i] + dy[i] * dy[i];
        ds[i] = Math.sqrt(d2);
        const curv = (dx[i] * ddy[i] - dy[i] * ddx[i]) / (d2 * ds[i]);
        R0[i] = kl * W * curv;           // nominal migration rate from dimensionless curvature
      }
      const slopeFactor = Math.pow(this.sinuosity(), -2 / 3);
      // Upstream convolution: sum of R0[j] * exp(-alpha * distance from j down to i).
      // Distances add along the channel, so the sum runs as a recursion; this is
      // exact, not a truncation of the kernel.
      const R1 = new Float64Array(n);
      let num = 0, den = 0;
      for (let i = 0; i < n; i++) {
        const g = i > 0 ? Math.exp(-alpha * ds[i - 1]) : 0;
        num = R0[i] + g * num;
        den = 1 + g * den;
        R1[i] = (omega * R0[i] + (gamma * num) / den) * slopeFactor;
      }
      // Small lateral jitter, smoothed with [1 2 1]/4 passes so it carries no
      // node-to-node zigzag (central differences can't see that mode, so it
      // would never be damped). Without it the straight inflow seeds no new
      // bends and the upstream reach goes straight once its bends migrate away.
      let e = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        e[i] = (this.rand() + this.rand() + this.rand() - 1.5) * 2 * this.noise * Math.sqrt(dt);
      }
      for (let pass = 0; pass < 4; pass++) {
        const f = e.slice();
        for (let i = 1; i < n - 1; i++) e[i] = (f[i - 1] + 2 * f[i] + f[i + 1]) / 4;
      }
      const { wallY, wallBand } = this;
      for (let i = pinned; i < n - pinned; i++) {
        const shift = R1[i] * dt + e[i];
        let my = -(shift * dx[i]) / ds[i];
        if (my * y[i] > 0) my *= Math.max(0, Math.min(1, (wallY - Math.abs(y[i])) / wallBand));
        x[i] += (shift * dy[i]) / ds[i];
        y[i] = Math.max(-wallY, Math.min(wallY, y[i] + my));
      }
    }

    // Find the first node pair closer than crdist that is far apart along the
    // channel, cut out the loop between them, repeat until none remain.
    cutoff() {
      const cell = this.crdist;
      const cr2 = this.crdist * this.crdist;
      for (;;) {
        const { x, y } = this;
        const n = x.length;
        const buckets = new Map();
        const key = (cx, cy) => cx * 100003 + cy;
        for (let i = 0; i < n; i++) {
          const k = key(Math.floor(x[i] / cell), Math.floor(y[i] / cell));
          let b = buckets.get(k);
          if (!b) buckets.set(k, (b = []));
          b.push(i);
        }
        let hitI = -1, hitJ = -1;
        for (let i = 0; i < n && hitI < 0; i++) {
          const cx = Math.floor(x[i] / cell), cy = Math.floor(y[i] / cell);
          let best = -1;
          for (let ox = -1; ox <= 1; ox++) {
            for (let oy = -1; oy <= 1; oy++) {
              const b = buckets.get(key(cx + ox, cy + oy));
              if (!b) continue;
              for (const j of b) {
                if (j <= i + this.gap) continue;
                const ddx = x[j] - x[i], ddy = y[j] - y[i];
                if (ddx * ddx + ddy * ddy < cr2 && (best < 0 || j < best)) best = j;
              }
            }
          }
          if (best >= 0) { hitI = i; hitJ = best; }
        }
        if (hitI < 0) return;
        if (this.onCutoff) this.onCutoff(x.slice(hitI, hitJ + 1), y.slice(hitI, hitJ + 1));
        const m = n - (hitJ - hitI - 1);
        const nx = new Float64Array(m), ny = new Float64Array(m);
        nx.set(x.subarray(0, hitI + 1)); nx.set(x.subarray(hitJ), hitI + 1);
        ny.set(y.subarray(0, hitI + 1)); ny.set(y.subarray(hitJ), hitI + 1);
        this.x = nx; this.y = ny;
        this.cutoffs++;
      }
    }

    // Resample to uniform spacing with Catmull-Rom interpolation; linear
    // resampling would cut corners and straighten bends a little every step.
    resample() {
      const { x, y, ds } = this;
      const n = x.length;
      const S = new Float64Array(n);
      for (let i = 1; i < n; i++) S[i] = S[i - 1] + Math.hypot(x[i] - x[i - 1], y[i] - y[i - 1]);
      const total = S[n - 1];
      const m = Math.max(2, Math.round(total / ds) + 1);
      const nx = new Float64Array(m), ny = new Float64Array(m);
      let k = 0;
      for (let q = 0; q < m; q++) {
        const target = (q * total) / (m - 1);
        while (k < n - 2 && S[k + 1] < target) k++;
        const seg = S[k + 1] - S[k];
        const u = seg > 0 ? (target - S[k]) / seg : 0;
        const a = Math.max(0, k - 1), b = k, c = k + 1, d = Math.min(n - 1, k + 2);
        const u2 = u * u, u3 = u2 * u;
        const w0 = -0.5 * u3 + u2 - 0.5 * u;
        const w1 = 1.5 * u3 - 2.5 * u2 + 1;
        const w2 = -1.5 * u3 + 2 * u2 + 0.5 * u;
        const w3 = 0.5 * u3 - 0.5 * u2;
        nx[q] = w0 * x[a] + w1 * x[b] + w2 * x[c] + w3 * x[d];
        ny[q] = w0 * y[a] + w1 * y[b] + w2 * y[c] + w3 * y[d];
      }
      nx[0] = x[0]; ny[0] = y[0]; nx[m - 1] = x[n - 1]; ny[m - 1] = y[n - 1];
      this.x = nx; this.y = ny;
    }

    step() {
      this.migrate();
      if (this.t >= this.nextCutoffCheck) {
        this.cutoff();
        this.nextCutoffCheck = this.t + this.cutoffEvery;
      }
      this.resample();
      this.t += this.dt;
    }
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = RiverSim;
  else root.RiverSim = RiverSim;
})(this);
