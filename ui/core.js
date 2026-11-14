// The Command Center's core: a gold particle hologram that rotates in 3D and
// reacts to sound — the user's voice while listening, Jarvis's while speaking.

const TAU = Math.PI * 2;

/** Evenly spread points on a unit sphere (Fibonacci lattice). */
function sphere(count) {
  const points = [];
  const golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < count; i++) {
    const y = 1 - (i / (count - 1)) * 2;
    const r = Math.sqrt(1 - y * y);
    const theta = golden * i;
    points.push([Math.cos(theta) * r, y, Math.sin(theta) * r]);
  }
  return points;
}

/** Short arcs scattered around a tilted ring. */
function ring(radius, tiltX, tiltZ, fragments) {
  const segments = [];
  for (let i = 0; i < fragments; i++) {
    const start = (i / fragments) * TAU + Math.random() * 0.05;
    const length = 0.02 + Math.random() * 0.09;
    if (Math.random() < 0.3) continue; // gaps make it read as fragments
    segments.push({ start, length, radius: radius * (0.97 + Math.random() * 0.06) });
  }
  return { segments, tiltX, tiltZ };
}

function rotate([x, y, z], ax, ay) {
  // Around Y, then X.
  const cy = Math.cos(ay);
  const sy = Math.sin(ay);
  const x1 = x * cy + z * sy;
  const z1 = -x * sy + z * cy;
  const cx = Math.cos(ax);
  const sx = Math.sin(ax);
  return [x1, y * cx - z1 * sx, y * sx + z1 * cx];
}

function tilt([x, y, z], tx, tz) {
  const cz = Math.cos(tz);
  const sz = Math.sin(tz);
  const x1 = x * cz - y * sz;
  const y1 = x * sz + y * cz;
  const cx = Math.cos(tx);
  const sx = Math.sin(tx);
  return [x1, y1 * cx - z * sx, y1 * sx + z * cx];
}

const STATES = {
  idle: { spin: 0.12, glow: 0.72, jitter: 0.0 },
  listening: { spin: 0.22, glow: 0.75, jitter: 0.04 },
  thinking: { spin: 0.65, glow: 1.0, jitter: 0.02 },
  speaking: { spin: 0.28, glow: 0.85, jitter: 0.05 },
};

export class Hologram {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.state = "idle";
    this.offline = false;
    this.target = 0;
    this.level = 0;
    this.time = 0;
    this.angleY = 0;
    this.angleX = -0.35;
    // Ring rotation, accumulated so a change of speed never makes it jump.
    this.ringTurn = 0;
    this.spin = STATES.idle.spin;
    this.glow = STATES.idle.glow;
    this.reducedMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;

    this.shells = [
      { radius: 1.0, points: sphere(1300), size: 1.1 },
      { radius: 0.74, points: sphere(700), size: 1.0 },
      { radius: 0.46, points: sphere(320), size: 0.9 },
    ];
    this.rings = [
      ring(1.12, 0.3, 0.2, 90),
      ring(1.2, 1.25, -0.4, 110),
      ring(0.9, -0.6, 0.9, 70),
      ring(1.32, 0.05, 1.4, 120),
    ];
    this.sparks = Array.from({ length: 140 }, () => ({
      p: [Math.random() * 2 - 1, Math.random() * 2 - 1, Math.random() * 2 - 1],
      r: 1.15 + Math.random() * 0.45,
      phase: Math.random() * TAU,
    }));
    // Pairs of inner points joined by flickering lines while thinking.
    this.links = Array.from({ length: 26 }, () => [
      Math.floor(Math.random() * this.shells[1].points.length),
      Math.floor(Math.random() * this.shells[2].points.length),
    ]);

    this.resize();
    new ResizeObserver(() => this.resize()).observe(canvas);
    this.last = performance.now();
    requestAnimationFrame((t) => this.frame(t));
  }

  setState(state) {
    this.state = STATES[state] ? state : "idle";
  }

  setOffline(offline) {
    this.offline = offline;
  }

  /** Loudness, 0 to 1 (RMS). Speech is usually 0.02–0.2, so it is scaled up. */
  setLevel(value) {
    this.target = Math.min(1, Math.sqrt(Math.max(0, value)) * 2.4);
  }

  resize() {
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    const { width, height } = this.canvas.getBoundingClientRect();
    this.canvas.width = Math.max(1, Math.round(width * ratio));
    this.canvas.height = Math.max(1, Math.round(height * ratio));
    this.ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    this.width = width;
    this.height = height;
  }

  frame(now) {
    const dt = Math.min(0.05, (now - this.last) / 1000);
    this.last = now;
    this.time += dt;

    // Ease toward the state's character and the latest sound level.
    const style = STATES[this.state];
    const ease = 1 - Math.exp(-dt * 3);
    this.spin += (style.spin * (this.reducedMotion ? 0.2 : 1) - this.spin) * ease;
    this.glow += ((this.offline ? 0.25 : style.glow) - this.glow) * ease;
    this.level += (this.target - this.level) * (1 - Math.exp(-dt * (this.target > this.level ? 18 : 6)));
    this.target *= Math.exp(-dt * 4); // fade if level updates stop
    this.angleY += this.spin * dt;
    this.ringTurn += dt * (this.spin / STATES.idle.spin);
    this.angleX = -0.35 + Math.sin(this.time * 0.21) * 0.12;

    this.draw();
    requestAnimationFrame((t) => this.frame(t));
  }

  draw() {
    const { ctx, width: w, height: h } = this;
    const cx = w / 2;
    const cy = h / 2;
    const base = Math.min(w, h) * 0.28;
    const level = this.level;
    const swell = 1 + level * 0.22;
    const jitter = STATES[this.state].jitter * (0.4 + level * 2);
    const t = this.time;

    // Slight trails: each frame fades the previous one toward transparent
    // (not black), so the page background shows through around the sphere.
    ctx.globalCompositeOperation = "destination-out";
    ctx.fillStyle = "rgba(0, 0, 0, 0.42)";
    ctx.fillRect(0, 0, w, h);
    ctx.globalCompositeOperation = "lighter";

    const project = (p, radius) => {
      const [x, y, z] = rotate(p, this.angleX, this.angleY);
      const depth = 2.8 / (2.8 + z * radius);
      return { x: cx + x * radius * base * depth, y: cy + y * radius * base * depth, z, depth };
    };

    // Central lens glow.
    const lens = ctx.createRadialGradient(cx, cy, 0, cx, cy, base * (0.42 + level * 0.25));
    lens.addColorStop(0, `rgba(255, 232, 200, ${0.55 * this.glow + level * 0.3})`);
    lens.addColorStop(0.25, `rgba(255, 178, 85, ${0.28 * this.glow})`);
    lens.addColorStop(1, "rgba(255, 150, 40, 0)");
    ctx.fillStyle = lens;
    ctx.fillRect(cx - base, cy - base, base * 2, base * 2);

    // Particle shells.
    for (const [s, shell] of this.shells.entries()) {
      for (let i = 0; i < shell.points.length; i++) {
        const p = shell.points[i];
        // Sound ripples across the surface rather than scaling it uniformly.
        const wave = Math.sin(p[1] * 6 + t * 5 + s) * Math.cos(p[0] * 5 - t * 3);
        const r = shell.radius * swell * (1 + wave * jitter);
        const q = project(p, r);
        const front = (q.z + 1) / 2; // 0 back, 1 front
        const alpha = (0.18 + front * 0.62) * this.glow;
        const size = shell.size * q.depth * (0.7 + front * 0.9) * (1 + level * 0.6);
        ctx.fillStyle = `rgba(255, ${170 + Math.round(front * 60)}, ${80 + Math.round(front * 90)}, ${alpha})`;
        ctx.fillRect(q.x - size / 2, q.y - size / 2, size, size);
      }
    }

    // Orbiting rings of light fragments.
    ctx.lineCap = "round";
    for (const [k, ring] of this.rings.entries()) {
      const turn = this.ringTurn * (0.15 + k * 0.07) * (k % 2 ? -1 : 1);
      for (const seg of ring.segments) {
        ctx.beginPath();
        const steps = 4;
        for (let j = 0; j <= steps; j++) {
          const a = seg.start + turn + (seg.length * j) / steps;
          const local = tilt([Math.cos(a), 0, Math.sin(a)], ring.tiltX, ring.tiltZ);
          const q = project(local, seg.radius * swell);
          if (j === 0) ctx.moveTo(q.x, q.y);
          else ctx.lineTo(q.x, q.y);
          if (j === steps) {
            const front = (q.z + 1) / 2;
            ctx.strokeStyle = `rgba(255, 196, 120, ${(0.12 + front * 0.55) * this.glow})`;
            ctx.lineWidth = 0.8 + front * 1.4;
          }
        }
        ctx.stroke();
      }
    }

    // Connections flicker between inner shells while thinking.
    if (this.state === "thinking") {
      ctx.lineWidth = 0.7;
      for (const [a, b] of this.links) {
        if (Math.random() < 0.35) continue;
        const p = project(this.shells[1].points[a], this.shells[1].radius * swell);
        const q = project(this.shells[2].points[b], this.shells[2].radius * swell);
        ctx.strokeStyle = `rgba(255, 210, 150, ${0.15 + Math.random() * 0.35})`;
        ctx.beginPath();
        ctx.moveTo(p.x, p.y);
        ctx.lineTo(q.x, q.y);
        ctx.stroke();
      }
    }

    // Drifting sparks outside the sphere.
    for (const spark of this.sparks) {
      const breathe = 1 + Math.sin(t * 0.7 + spark.phase) * 0.06 + level * 0.25;
      const len = Math.hypot(...spark.p) || 1;
      const q = project(spark.p.map((v) => v / len), spark.r * breathe);
      const twinkle = 0.3 + 0.7 * Math.abs(Math.sin(t * 1.3 + spark.phase));
      ctx.fillStyle = `rgba(255, 220, 170, ${twinkle * 0.6 * this.glow})`;
      ctx.fillRect(q.x - 1, q.y - 1, 2, 2);
    }
  }
}
