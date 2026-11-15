// The Jarvis core: a sphere, rings and orbits drawn in CSS, moved from here
// through CSS variables so it can follow both voices and every state.

/** How each state moves. `speed` multiplies every rotation; `glow` is the resting brightness. */
const STATES = {
  idle: { speed: 1, glow: 0.35, pulse: 0 },
  listening: { speed: 1.4, glow: 0.7, pulse: 0 },
  thinking: { speed: 3.2, glow: 0.6, pulse: 1 },
  speaking: { speed: 1.6, glow: 0.8, pulse: 0.4 },
};

/** Degrees per second at normal speed, for orbit one, two, three and the halo. */
const RATES = [9, 6, 12, 4];

export class Core {
  constructor(stage) {
    this.stage = stage;
    this.state = "idle";
    this.offline = false;
    this.reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    this.target = 0;
    this.level = 0;
    this.mix = { ...STATES.idle };
    this.angles = [0, 0, 0, 0];
    this.time = 0;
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

  frame(now) {
    const dt = Math.min(0.05, (now - (this.last ?? now)) / 1000);
    this.last = now;
    this.time += dt;

    // Ease toward the state's character, so a change of state never jumps.
    const goal = STATES[this.state];
    const ease = 1 - Math.exp(-dt * 2.5);
    for (const key of Object.keys(this.mix)) this.mix[key] += (goal[key] - this.mix[key]) * ease;
    this.level += (this.target - this.level) * (1 - Math.exp(-dt * (this.target > this.level ? 12 : 4)));
    this.target *= Math.exp(-dt * 3); // fade out if level updates stop

    // Accumulate rotations: a new speed changes the rate, not the position.
    const speed = this.mix.speed * (1 + this.level * 0.8) * (this.reduced ? 0.2 : 1) * (this.offline ? 0.3 : 1);
    this.angles = this.angles.map((a, i) => (a + RATES[i] * speed * dt) % 360);

    const beat = 0.5 + 0.5 * Math.sin(this.time * (2 + this.mix.pulse * 4));
    const glow = Math.min(1, (this.offline ? 0.1 : this.mix.glow) + this.level * 0.5 + this.mix.pulse * beat * 0.15);
    const lens = 1 + this.level * 0.35 + this.mix.pulse * (beat - 0.5) * 0.08;
    const float = Math.sin(this.time * 1.25) * 5;

    const s = this.stage.style;
    s.setProperty("--level", this.level.toFixed(3));
    s.setProperty("--glow", glow.toFixed(3));
    s.setProperty("--lens", lens.toFixed(3));
    s.setProperty("--float", `${float.toFixed(2)}px`);
    this.angles.forEach((a, i) => s.setProperty(`--a${i + 1}`, `${a.toFixed(2)}deg`));
    this.stage.classList.toggle("offline", this.offline);
    requestAnimationFrame((t) => this.frame(t));
  }
}
