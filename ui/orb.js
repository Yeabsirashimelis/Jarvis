// The Jarvis orb: a soft sphere in three thin rings. It breathes slowly at rest
// and swells with the voice, driven through two CSS variables.

/** How each state moves: `rate` is breaths per second, `depth` how far each one goes. */
const STATES = {
  idle: { rate: 0.18, depth: 1 },
  listening: { rate: 0.3, depth: 1.4 },
  thinking: { rate: 0.9, depth: 1.6 },
  speaking: { rate: 0.3, depth: 1.2 },
};

export class Orb {
  constructor(element) {
    this.element = element;
    this.state = "idle";
    this.target = 0;
    this.level = 0;
    this.phase = 0;
    this.reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    requestAnimationFrame((t) => this.frame(t));
  }

  setState(state) {
    this.state = STATES[state] ? state : "idle";
  }

  setOffline(offline) {
    this.element.classList.toggle("offline", offline);
  }

  /** How loud the current voice is, 0..1 (already normalised, see loudness.js). */
  setLevel(value) {
    this.target = Math.min(1, Math.max(0, value));
  }

  frame(now) {
    const dt = Math.min(0.05, (now - (this.last ?? now)) / 1000);
    this.last = now;
    const { rate, depth } = STATES[this.state];
    this.phase += dt * rate * Math.PI * 2;
    this.level += (this.target - this.level) * (1 - Math.exp(-dt * (this.target > this.level ? 12 : 4)));
    this.target *= Math.exp(-dt * 3); // fade out if level updates stop
    const breath = this.reduced ? 0 : (0.5 + 0.5 * Math.sin(this.phase)) * depth;
    this.element.style.setProperty("--breath", breath.toFixed(3));
    this.element.style.setProperty("--level", this.level.toFixed(3));
    requestAnimationFrame((t) => this.frame(t));
  }
}
