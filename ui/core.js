// The Jarvis core: rings, orbits and a lens at the heart, drawn on a canvas
// so it can follow both voices. Geometry is in a 460 × 460 design space.

const C = 230;
const TAU = Math.PI * 2;

const GOLD = [255, 178, 85];
const SOFT = [255, 211, 158];
const PALE = [255, 232, 200];
const rgba = ([r, g, b], a) => `rgba(${r}, ${g}, ${b}, ${Math.max(0, Math.min(1, a))})`;

/** How each state moves. `speed` multiplies every rotation. */
const STATES = {
  idle: { speed: 1, arcs: 0, links: 0, pulse: 0 },
  listening: { speed: 1.3, arcs: 1, links: 0, pulse: 0 },
  thinking: { speed: 2.5, arcs: 0.3, links: 1, pulse: 1 },
  speaking: { speed: 1.4, arcs: 0.2, links: 0, pulse: 1 },
};

/** Seconds per turn at normal speed; negative turns the other way. */
const PERIOD = { ring: 90, arcs: -60, orbitA: 26, orbitB: -38 };

const ARC_R = 184;
const ARC_DASHES = [78, 40, 14, 40, 110, 52];
const TICK_R = 204;
const TICKS = 154;

const PARTICLES = [
  [160, 196, 1.5], [296, 174, 1.5], [284, 298, 1.8], [172, 286, 1.4], [208, 138, 1.2], [322, 248, 1.2],
  [132, 250, 1], [338, 206, 1], [246, 330, 1.3], [198, 320, 0.9], [262, 120, 1], [120, 180, 0.9],
];
const LINKS = [[100, 132], [350, 114], [376, 320], [108, 336]];

export class Core {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    // Everything is drawn sharp offscreen, then laid over a blurred copy for the glow.
    this.sharp = document.createElement("canvas");
    this.sctx = this.sharp.getContext("2d");
    this.bloom = document.createElement("canvas");
    this.bctx = this.bloom.getContext("2d");

    this.state = "idle";
    this.offline = false;
    this.reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    this.time = 0;
    this.target = 0;
    this.level = 0;
    this.mix = { ...STATES.idle };
    this.angles = { ring: 0, arcs: 0, orbitA: 0, orbitB: 0 };
    this.beat = 0;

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

  /** How loud the current voice is, 0..1 (already normalised, see loudness.js). */
  setLevel(value) {
    this.target = Math.min(1, Math.max(0, value));
  }

  resize() {
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    const { width } = this.canvas.getBoundingClientRect();
    const px = Math.max(1, Math.round(width * ratio));
    this.canvas.width = this.canvas.height = px;
    this.sharp.width = this.sharp.height = px;
    this.bloom.width = this.bloom.height = Math.max(1, Math.round(px / 2));
    this.scale = px / 460;
  }

  frame(now) {
    const dt = Math.min(0.05, (now - (this.last ?? now)) / 1000);
    this.last = now;
    this.time += dt;

    // Ease every state property, so a change of state never jumps.
    const goal = STATES[this.state];
    const ease = 1 - Math.exp(-dt * 2.5);
    for (const key of Object.keys(this.mix)) this.mix[key] += (goal[key] - this.mix[key]) * ease;
    this.level += (this.target - this.level) * (1 - Math.exp(-dt * (this.target > this.level ? 12 : 4)));
    this.target *= Math.exp(-dt * 3); // fade out if level updates stop

    // Accumulate rotations: a new speed changes the rate, not the position.
    const speed = this.mix.speed * (1 + this.level * 0.6) * (this.reduced ? 0.25 : 1);
    for (const key of Object.keys(this.angles)) this.angles[key] += (TAU / PERIOD[key]) * speed * dt;
    // The heartbeat runs faster while she works or talks.
    this.beat += dt * TAU * (1 / 3.6 + this.mix.pulse * (this.state === "speaking" ? 1.15 : 0.18));

    this.draw();
    requestAnimationFrame((t) => this.frame(t));
  }

  draw() {
    const { sctx: g, scale, level, mix, angles, time } = this;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, this.sharp.width, this.sharp.height);
    g.setTransform(scale, 0, 0, scale, 0, 0);
    g.lineCap = "round";

    const dim = this.offline ? 0.45 : 1;
    const shimmer = (phase) => 0.3 + 0.55 * (0.5 + 0.5 * Math.sin((time / 5) * TAU + phase));

    // Outer ring and its ticks; the ticks light up from the top like a meter.
    this.rotated(angles.ring, () => {
      g.strokeStyle = rgba(GOLD, 0.22 * dim);
      g.lineWidth = 1;
      circle(g, 212);
      g.stroke();
    });
    for (let i = 0; i < TICKS; i++) {
      const a = (i / TICKS) * TAU + angles.ring;
      // Distance from twelve o'clock, 0..1 either way round.
      const fromTop = Math.abs(((a / TAU + 0.25) % 1 + 1) % 1 - 0.5) * 2;
      const lit = Math.max(0, Math.min(1, (level * 1.15 - (1 - fromTop)) * 6));
      g.strokeStyle = lit > 0 ? rgba(PALE, (0.5 + 0.5 * lit) * dim) : rgba(GOLD, 0.5 * dim);
      g.lineWidth = 1 + lit * 0.6;
      const r1 = TICK_R - 2.5 - lit * 2;
      const r2 = TICK_R + 2.5 + lit * 3;
      g.beginPath();
      g.moveTo(C + Math.cos(a) * r1, C + Math.sin(a) * r1);
      g.lineTo(C + Math.cos(a) * r2, C + Math.sin(a) * r2);
      g.stroke();
    }

    // Crosshair marks.
    g.strokeStyle = rgba([255, 200, 120], 0.6 * dim);
    g.lineWidth = 1;
    for (const [x1, y1, x2, y2] of [[230, 2, 230, 44], [230, 416, 230, 458], [2, 230, 44, 230], [416, 230, 458, 230]]) {
      line(g, x1, y1, x2, y2);
    }

    // Segmented arcs; they glow while she listens.
    const listen = mix.arcs * (0.45 + 0.55 * (0.5 + 0.5 * Math.sin((time / 1.1) * TAU)));
    this.rotated(angles.arcs, () => {
      g.strokeStyle = rgba(GOLD, (0.75 + listen * 0.25 + level * 0.25) * dim);
      g.lineWidth = 2.5 + listen * 0.8 + level * 1.2;
      dashedCircle(g, ARC_R, ARC_DASHES);
      g.fillStyle = rgba(PALE, dim);
      dot(g, 230, 46, 4 + level * 1.5);
      dot(g, 414, 230, 3 + level);
    });

    // The sphere swells a little with sound.
    const sphereR = 128 * (1 + level * 0.05);
    g.fillStyle = rgba([255, 150, 40], (0.07 + level * 0.07) * dim);
    g.strokeStyle = rgba(GOLD, (0.45 + level * 0.3) * dim);
    g.lineWidth = 1;
    circle(g, sphereR);
    g.fill();
    g.stroke();

    // Two orbits, tilted in opposite directions.
    for (const [key, tilt, spark, phase] of [["orbitA", -26, [388, 152, 3], 0], ["orbitB", 30, [78, 148, 2.5], Math.PI]]) {
      this.rotated(angles[key], () => {
        g.strokeStyle = rgba(GOLD, (shimmer(phase) + level * 0.4) * dim);
        g.lineWidth = 1.1 + level * 0.8;
        g.save();
        g.translate(C, C);
        g.rotate((tilt * Math.PI) / 180);
        g.beginPath();
        g.ellipse(0, 0, 176, 62, 0, 0, TAU);
        g.restore();
        g.stroke();
        g.fillStyle = rgba(PALE, dim);
        dot(g, spark[0], spark[1], spark[2] * (1 + level * 0.6));
      });
    }

    // Links to the heart flicker while she thinks.
    if (mix.links > 0.01) {
      const flicker = 0.25 + 0.75 * Math.abs(Math.sin(time * 2.6) * Math.sin(time * 1.7 + 1));
      g.strokeStyle = rgba([255, 200, 120], 0.5 * mix.links * flicker * dim);
      g.lineWidth = 0.8;
      for (const [x, y] of LINKS) line(g, x, y, C, C);
    }

    // Particles drift, and scatter outward with sound.
    PARTICLES.forEach(([x, y, r], i) => {
      const t = (time / 7 + (i % 3) * 0.33) % 2;
      const p = t < 1 ? t : 2 - t; // there and back
      const push = 1 + level * 0.18;
      const px = C + (x - C) * push + p * 7;
      const py = C + (y - C) * push - p * 12;
      g.fillStyle = rgba(PALE, (0.15 + 0.8 * Math.sin(p * Math.PI)) * dim);
      dot(g, px, py, r * (1 + level * 0.5));
    });

    // The heart: breathes at rest, beats while working or speaking, and
    // follows the voice.
    const beat = 0.5 + 0.5 * Math.sin(this.beat);
    const pulse = 1 + mix.pulse * (beat - 0.5) * 0.12;
    const s = pulse * (1 + level * 0.32);
    const glow = (0.6 + 0.4 * beat) * (1 - mix.pulse * 0.25) + mix.pulse * 0.25 + level * 0.4;
    g.fillStyle = rgba([255, 150, 40], (0.14 + level * 0.12) * dim);
    g.strokeStyle = rgba(GOLD, Math.min(1, glow) * dim);
    g.lineWidth = 1.5;
    circle(g, 46 * s);
    g.fill();
    g.stroke();
    g.strokeStyle = rgba(SOFT, Math.min(1, glow) * dim);
    circle(g, 22 * s);
    g.stroke();
    g.fillStyle = rgba(PALE, Math.min(1, glow + 0.2) * dim);
    dot(g, C, C, 9 * s);

    this.composite(0.55 + level * 0.6 + mix.links * 0.15);
  }

  /** Draws the sharp layer over a blurred, brightened copy of itself. */
  composite(glow) {
    const { ctx, bctx, sharp, bloom } = this;
    bctx.setTransform(1, 0, 0, 1, 0, 0);
    bctx.clearRect(0, 0, bloom.width, bloom.height);
    bctx.filter = `blur(${Math.max(2, bloom.width / 60)}px)`;
    bctx.drawImage(sharp, 0, 0, bloom.width, bloom.height);
    bctx.filter = "none";

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    ctx.globalCompositeOperation = "lighter";
    ctx.globalAlpha = Math.min(1, glow) * (this.offline ? 0.4 : 1);
    ctx.drawImage(bloom, 0, 0, this.canvas.width, this.canvas.height);
    ctx.globalAlpha = 1;
    ctx.drawImage(sharp, 0, 0);
    ctx.globalCompositeOperation = "source-over";
  }

  rotated(angle, draw) {
    const g = this.sctx;
    g.save();
    g.translate(C, C);
    g.rotate(angle);
    g.translate(-C, -C);
    draw();
    g.restore();
  }
}

function circle(g, r) {
  g.beginPath();
  g.arc(C, C, r, 0, TAU);
}

function dot(g, x, y, r) {
  g.beginPath();
  g.arc(x, y, r, 0, TAU);
  g.fill();
}

function line(g, x1, y1, x2, y2) {
  g.beginPath();
  g.moveTo(x1, y1);
  g.lineTo(x2, y2);
  g.stroke();
}

/** A circle stroked with an SVG-style dash pattern, starting at three o'clock. */
function dashedCircle(g, r, pattern) {
  const length = TAU * r;
  let at = 0;
  let i = 0;
  while (at < length) {
    const dash = pattern[i % pattern.length];
    if (i % 2 === 0) {
      g.beginPath();
      g.arc(C, C, r, at / r, Math.min(at + dash, length) / r);
      g.stroke();
    }
    at += dash;
    i++;
  }
}
