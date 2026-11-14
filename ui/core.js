// The Command Center's core: a dense amber hologram that rotates in 3D and
// reacts to sound — the user's voice while listening, Jarvis's while speaking.

const TAU = Math.PI * 2;
const rand = (a, b) => a + Math.random() * (b - a);
const unit = (v) => {
  const l = Math.hypot(...v) || 1;
  return v.map((x) => x / l);
};

/** Evenly spread points on a unit sphere (Fibonacci lattice). */
function fibonacci(n) {
  const pts = [];
  const g = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < n; i++) {
    const y = 1 - (i / (n - 1)) * 2;
    const r = Math.sqrt(1 - y * y);
    pts.push([Math.cos(g * i) * r, y, Math.sin(g * i) * r]);
  }
  return pts;
}

const rotY = ([x, y, z], a) => {
  const c = Math.cos(a), s = Math.sin(a);
  return [x * c + z * s, y, -x * s + z * c];
};
const rotX = ([x, y, z], a) => {
  const c = Math.cos(a), s = Math.sin(a);
  return [x, y * c - z * s, y * s + z * c];
};
const rotZ = ([x, y, z], a) => {
  const c = Math.cos(a), s = Math.sin(a);
  return [x * c - y * s, x * s + y * c, z];
};
const tilted = (p, tx, tz) => rotZ(rotX(p, tx), tz);

/** Segmented ring: uneven bright dashes around a latitude of the sphere. */
function band(radius, lat, tiltX, tiltZ, width) {
  const segs = [];
  let a = rand(0, TAU);
  const end = a + TAU;
  while (a < end) {
    const len = rand(0.05, 0.5);
    if (Math.random() > 0.25) segs.push([a, Math.min(a + len, end)]);
    a += len + rand(0.03, 0.2);
  }
  return { radius, lat, tiltX, tiltZ, width, segs, speed: rand(0.25, 0.7) * (Math.random() < 0.5 ? -1 : 1), turn: 0 };
}

const STATES = {
  idle: { spin: 0.1, glow: 1.0, ripple: 0.0, flicker: 0 },
  listening: { spin: 0.16, glow: 1.12, ripple: 0.05, flicker: 0 },
  thinking: { spin: 0.42, glow: 1.3, ripple: 0.015, flicker: 1 },
  speaking: { spin: 0.2, glow: 1.2, ripple: 0.07, flicker: 0 },
};

export class Hologram {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    // Elements are drawn sharp on one layer; a half-size copy is blurred for
    // the glow, which keeps it cheap enough to stay smooth.
    this.sharp = document.createElement("canvas");
    this.sctx = this.sharp.getContext("2d");
    this.bloom = document.createElement("canvas");
    this.bctx = this.bloom.getContext("2d");
    this.canBlur = "filter" in this.ctx;
    this.reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;

    this.state = "idle";
    this.offline = false;
    this.target = 0;
    // Everything eases toward the current state, so changes never jump.
    this.spin = STATES.idle.spin;
    this.glow = STATES.idle.glow;
    this.ripple = 0;
    this.flicker = 0;
    this.level = 0;
    this.angle = 0;
    this.time = 0;

    this.fragments = [];
    for (const [radius, count, blockChance] of [[1.0, 1700, 0.2], [0.8, 800, 0.3], [0.58, 450, 0.45]]) {
      for (const p of fibonacci(count)) {
        this.fragments.push({
          p,
          r: radius * rand(0.98, 1.02),
          len: rand(0.015, 0.06),
          block: Math.random() < blockChance,
          phase: rand(0, TAU),
          heat: Math.random(),
        });
      }
    }
    // Small outlined grids floating on the inner shells, like readouts.
    this.panels = fibonacci(70).map((p) => ({
      p: unit(p.map((c) => c + rand(-0.15, 0.15))),
      r: rand(0.55, 0.92),
      w: rand(0.06, 0.16),
      h: rand(0.04, 0.11),
      cols: 1 + Math.floor(rand(1, 5)),
      rows: 1 + Math.floor(rand(0, 3)),
      phase: rand(0, TAU),
    }));
    this.bands = [];
    for (let i = 0; i < 12; i++) this.bands.push(band(rand(0.6, 1.08), rand(-0.8, 0.8), rand(-0.6, 0.6), rand(-0.5, 0.5), rand(1.2, 3.4)));
    for (let i = 0; i < 6; i++) this.bands.push(band(rand(1.1, 1.3), 0, rand(-1.4, 1.4), rand(-1.1, 1.1), rand(1.6, 4)));
    // Long bright curves spiralling across the front.
    this.arcs = Array.from({ length: 4 }, (_, i) => ({
      tiltX: rand(-0.9, 0.9),
      tiltZ: rand(-1.2, 1.2),
      r0: rand(0.35, 0.6),
      r1: rand(0.9, 1.2),
      span: rand(2.2, 3.8),
      start: rand(0, TAU),
      width: rand(2.5, 5),
      speed: (0.35 + i * 0.12) * (i % 2 ? -1 : 1),
      turn: 0,
    }));
    // Tilted rings made of many fine concentric lines.
    this.disks = [
      { tiltX: 1.18, tiltZ: 0.32, inner: 1.16, outer: 1.44, lines: 10, speed: 0.14 },
      { tiltX: -0.42, tiltZ: -0.9, inner: 1.08, outer: 1.24, lines: 6, speed: -0.2 },
      { tiltX: 0.15, tiltZ: 1.25, inner: 1.3, outer: 1.42, lines: 5, speed: 0.24 },
    ].map((d) => ({
      ...d,
      turn: 0,
      rings: Array.from({ length: d.lines }, (_, i) => ({
        r: d.inner + ((d.outer - d.inner) * i) / Math.max(1, d.lines - 1),
        dash: [rand(6, 46), rand(3, 16), rand(1, 8), rand(3, 12)],
        offset: rand(0, 100),
      })),
    }));
    this.sparks = Array.from({ length: 260 }, () => ({
      dir: unit([rand(-1, 1), rand(-1, 1), rand(-1, 1)]),
      r: rand(1.02, 1.6),
      progress: Math.random(),
      speed: rand(0.15, 0.7),
    }));

    this.resize();
    new ResizeObserver(() => this.resize()).observe(canvas);
    requestAnimationFrame((t) => this.frame(t));
  }

  setState(state) {
    this.state = STATES[state] ? state : "idle";
  }

  setOffline(offline) {
    this.offline = offline;
  }

  /** Loudness (RMS, 0 to 1). Speech is usually 0.02–0.2, so it is scaled up. */
  setLevel(value) {
    this.target = Math.min(1, Math.sqrt(Math.max(0, value)) * 2.4);
  }

  resize() {
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    const { width, height } = this.canvas.getBoundingClientRect();
    this.w = width;
    this.h = height;
    for (const c of [this.canvas, this.sharp]) {
      c.width = Math.max(1, Math.round(width * ratio));
      c.height = Math.max(1, Math.round(height * ratio));
    }
    this.bloom.width = Math.max(1, Math.round(width / 2));
    this.bloom.height = Math.max(1, Math.round(height / 2));
    this.ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    this.sctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  }

  frame(now) {
    const dt = Math.min(0.05, (now - (this.last ?? now)) / 1000);
    this.last = now;
    this.time += dt;

    const s = STATES[this.state];
    const ease = 1 - Math.exp(-dt * 2.2);
    this.spin += (s.spin * (this.reduced ? 0.25 : 1) - this.spin) * ease;
    this.glow += ((this.offline ? 0.35 : s.glow) - this.glow) * ease;
    this.ripple += (s.ripple - this.ripple) * ease;
    this.flicker += (s.flicker - this.flicker) * ease;
    this.level += (this.target - this.level) * (1 - Math.exp(-dt * (this.target > this.level ? 10 : 4)));
    this.target *= Math.exp(-dt * 3); // fade out if level updates stop

    // Accumulate every rotation, so a change of speed only changes the rate.
    const rate = this.spin / STATES.idle.spin;
    this.angle += this.spin * dt;
    for (const b of this.bands) b.turn += b.speed * rate * dt * 0.35;
    for (const a of this.arcs) a.turn += a.speed * rate * dt * 0.35;
    for (const d of this.disks) d.turn += d.speed * rate * dt;
    for (const p of this.sparks) p.progress = (p.progress + p.speed * (0.35 + this.level * 1.4) * dt) % 1;

    this.draw();
    requestAnimationFrame((t) => this.frame(t));
  }

  draw() {
    const { ctx, sctx, w, h, glow, level } = this;
    const t = this.time;
    const cx = w / 2;
    const cy = h / 2;
    const R = Math.min(w, h) * 0.34 * (1 + level * 0.12);
    const viewTilt = -0.3 + Math.sin(t * 0.15) * 0.07;
    const view = (p) => rotX(rotY(p, this.angle), viewTilt);
    const proj = ([x, y, z]) => {
      const d = 3 / (3 + z);
      return [cx + x * R * d, cy + y * R * d, z, d];
    };
    // Deep amber at the back, brighter gold at the front; never white.
    const tone = (front, a) =>
      `rgba(255,${Math.round(104 + front * 68)},${Math.round(4 + front * front * 30)},${Math.min(1, a)})`;

    // Short motion trails: fade the last frame toward transparent.
    sctx.globalCompositeOperation = "destination-out";
    sctx.fillStyle = `rgba(0,0,0,${this.reduced ? 1 : 0.38})`;
    sctx.fillRect(0, 0, w, h);
    sctx.globalCompositeOperation = "lighter";
    sctx.lineCap = "round";

    for (const d of this.disks) {
      for (const ring of d.rings) {
        sctx.setLineDash(ring.dash);
        sctx.lineDashOffset = -d.turn * 60 + ring.offset;
        let prev = null;
        for (let i = 0; i <= 96; i++) {
          const a = (i / 96) * TAU;
          const q = proj(view(tilted([Math.cos(a) * ring.r, 0, Math.sin(a) * ring.r], d.tiltX, d.tiltZ)));
          if (prev) {
            const front = (q[2] + 1.5) / 3;
            sctx.strokeStyle = tone(front, (0.1 + front * 0.4) * glow);
            sctx.lineWidth = 0.7 + front * 1.1;
            sctx.beginPath();
            sctx.moveTo(prev[0], prev[1]);
            sctx.lineTo(q[0], q[1]);
            sctx.stroke();
          }
          prev = q;
        }
      }
    }
    sctx.setLineDash([]);

    for (const b of this.bands) {
      const y = b.lat * b.radius;
      const rr = Math.sqrt(Math.max(0, b.radius * b.radius - y * y));
      for (const [a0, a1] of b.segs) {
        sctx.beginPath();
        let first = true, frontSum = 0, n = 0;
        for (let a = a0; a <= a1 + 1e-6; a += 0.05) {
          const q = proj(view(tilted([Math.cos(a + b.turn) * rr, y, Math.sin(a + b.turn) * rr], b.tiltX, b.tiltZ)));
          frontSum += (q[2] + 1.3) / 2.6;
          n++;
          if (first) {
            sctx.moveTo(q[0], q[1]);
            first = false;
          } else sctx.lineTo(q[0], q[1]);
        }
        const front = frontSum / Math.max(1, n);
        sctx.strokeStyle = tone(front, (0.06 + front * front * 0.8) * glow);
        sctx.lineWidth = b.width * (0.5 + front * 0.8);
        sctx.stroke();
      }
    }

    for (const arc of this.arcs) {
      let prev = null;
      for (let i = 0; i <= 80; i++) {
        const k = i / 80;
        const a = arc.start + arc.turn + k * arc.span;
        const r = arc.r0 + (arc.r1 - arc.r0) * k;
        const q = proj(view(tilted([Math.cos(a) * r, 0, Math.sin(a) * r], arc.tiltX, arc.tiltZ)));
        if (prev) {
          const front = (q[2] + 1.3) / 2.6;
          const taper = Math.sin(k * Math.PI);
          sctx.strokeStyle = tone(front, (0.15 + front * 0.7) * glow * taper);
          sctx.lineWidth = arc.width * taper * (0.5 + front * 0.8);
          sctx.beginPath();
          sctx.moveTo(prev[0], prev[1]);
          sctx.lineTo(q[0], q[1]);
          sctx.stroke();
        }
        prev = q;
      }
    }

    for (const f of this.fragments) {
      const wave = Math.sin(f.p[1] * 6 + t * 3.2 + f.phase * 0.15) * Math.cos(f.p[0] * 5 - t * 2.4);
      const v = view(f.p.map((c) => c * f.r * (1 + wave * this.ripple * (0.6 + level * 1.6))));
      const q = proj(v);
      const front = (q[2] + 1) / 2;
      // Thinking: a slow shimmer across the shell, not a jittery flicker.
      const shimmer = 1 - this.flicker * 0.35 * (0.5 + 0.5 * Math.sin(t * 2.2 + f.phase * 3));
      const a = (0.05 + front * front * 0.95) * glow * shimmer * (0.6 + f.heat * 0.6) * (f.r < 0.9 ? 0.75 : 1);
      sctx.fillStyle = sctx.strokeStyle = tone(front * (0.85 + f.heat * 0.25), a);
      const size = q[3] * (1.1 + front * 1.6);
      if (f.block) {
        sctx.fillRect(q[0] - size, q[1] - size * 0.6, size * 2, size * 1.2);
      } else {
        const tangent = view([-f.p[2], 0, f.p[0]].map((c) => c * f.len));
        const q2 = proj([v[0] + tangent[0], v[1] + tangent[1], v[2] + tangent[2]]);
        sctx.lineWidth = 0.9 + front * 1.5;
        sctx.beginPath();
        sctx.moveTo(q[0], q[1]);
        sctx.lineTo(q2[0], q2[1]);
        sctx.stroke();
      }
    }

    for (const p of this.panels) {
      const q = proj(view(p.p.map((c) => c * p.r)));
      const front = (q[2] + 1) / 2;
      if (front < 0.35) continue;
      const pw = p.w * R * q[3];
      const ph = p.h * R * q[3];
      const x = q[0] - pw / 2;
      const y = q[1] - ph / 2;
      const a = (front - 0.3) * 0.9 * glow * (0.85 + 0.15 * Math.sin(t * 1.4 + p.phase));
      sctx.strokeStyle = tone(front, a);
      sctx.lineWidth = 0.8 + front * 0.8;
      sctx.strokeRect(x, y, pw, ph);
      sctx.lineWidth = 0.6;
      sctx.strokeStyle = tone(front, a * 0.55);
      sctx.beginPath();
      for (let c = 1; c < p.cols; c++) {
        sctx.moveTo(x + (pw * c) / p.cols, y);
        sctx.lineTo(x + (pw * c) / p.cols, y + ph);
      }
      for (let r = 1; r < p.rows; r++) {
        sctx.moveTo(x, y + (ph * r) / p.rows);
        sctx.lineTo(x + pw, y + (ph * r) / p.rows);
      }
      sctx.stroke();
    }

    // Sparks drift outward, faster with sound.
    for (const s of this.sparks) {
      const q = proj(view(s.dir.map((c) => c * (s.r + s.progress * 0.35))));
      const front = (q[2] + 1.5) / 3;
      sctx.fillStyle = tone(front, (1 - s.progress) * 0.8 * glow);
      sctx.fillRect(q[0] - 1, q[1] - 1, 2, 2);
    }

    // Lens: amber rings around a warm centre.
    const lensR = R * (0.22 + level * 0.05);
    for (let i = 0; i < 4; i++) {
      sctx.beginPath();
      sctx.ellipse(cx, cy, lensR * (1 - i * 0.22), lensR * (1 - i * 0.22) * 0.95, this.angle * (i % 2 ? -1.3 : 1.3), 0, TAU);
      sctx.strokeStyle = tone(0.9, (0.5 + level * 0.4) * glow);
      sctx.lineWidth = i === 0 ? 2.6 : 1.4;
      sctx.stroke();
    }
    const core = sctx.createRadialGradient(cx, cy, 0, cx, cy, lensR * 0.8);
    core.addColorStop(0, `rgba(255,210,120,${Math.min(1, 0.55 * glow)})`);
    core.addColorStop(0.45, `rgba(255,150,30,${0.22 * glow})`);
    core.addColorStop(1, "rgba(255,140,30,0)");
    sctx.fillStyle = core;
    sctx.fillRect(cx - lensR, cy - lensR, lensR * 2, lensR * 2);

    // Composite: tight glow from the half-size copy, a faint wide halo, then the sharp layer.
    ctx.clearRect(0, 0, w, h);
    ctx.globalCompositeOperation = "lighter";
    if (this.canBlur) {
      const { bctx, bloom } = this;
      bctx.clearRect(0, 0, bloom.width, bloom.height);
      bctx.filter = `blur(${Math.max(1, Math.round(R * 0.018))}px)`;
      bctx.drawImage(this.sharp, 0, 0, bloom.width, bloom.height);
      bctx.filter = "none";
      ctx.globalAlpha = Math.min(1, 0.85 * glow);
      ctx.drawImage(bloom, 0, 0, w, h);
      ctx.globalAlpha = Math.min(1, 0.22 * glow);
      ctx.filter = `blur(${Math.round(R * 0.06)}px)`;
      ctx.drawImage(bloom, 0, 0, w, h);
      ctx.filter = "none";
    }
    ctx.globalAlpha = 1;
    ctx.drawImage(this.sharp, 0, 0, w, h);
    // Fade out before the canvas edge so the glow never ends in a square.
    ctx.globalCompositeOperation = "destination-in";
    const fade = ctx.createRadialGradient(cx, cy, Math.min(w, h) * 0.36, cx, cy, Math.min(w, h) * 0.5);
    fade.addColorStop(0, "rgba(0,0,0,1)");
    fade.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = fade;
    ctx.fillRect(0, 0, w, h);
    ctx.globalCompositeOperation = "source-over";
  }
}
