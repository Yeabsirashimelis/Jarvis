// The Jarvis core: assets/holographic-core.svg split into layers that each
// turn on their own, driven from here so it follows both voices and every state.
// Each layer is a whole <svg> moved with a CSS transform, so the browser moves
// it as one piece and its glow filters are drawn once, not every frame.

const SVG_NS = "http://www.w3.org/2000/svg";
/** The sphere's centre in the asset's 900×900 view box. */
const CX = 450;
const CY = 390;

/** How each state moves. `speed` multiplies every rotation; `glow` is the resting brightness. */
const STATES = {
  idle: { speed: 1, glow: 0.35, pulse: 0 },
  listening: { speed: 1.5, glow: 0.75, pulse: 0 },
  thinking: { speed: 3.4, glow: 0.6, pulse: 1 },
  speaking: { speed: 1.7, glow: 0.85, pulse: 0.4 },
};

/**
 * Degrees per second at normal speed, per layer. Orbits and arcs turn slowly
 * in opposite directions; rings and ticks drift; the lens only swells.
 */
const SPIN = { calibration: 4, crosshair: -2, gold: -7, ticks: 3, orbitA: 9, orbitB: -6, arcs: 14, burst: 5 };

export class Core {
  constructor(stage) {
    this.stage = stage;
    this.host = stage.querySelector("#core-layers") ?? stage;
    this.state = "idle";
    this.offline = false;
    this.reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    this.target = 0;
    this.level = 0;
    this.mix = { ...STATES.idle };
    this.angles = Object.fromEntries(Object.keys(SPIN).map((k) => [k, 0]));
    this.layers = {};
    this.time = 0;
    this.load().catch((err) => console.warn("core artwork unavailable:", err));
    requestAnimationFrame((t) => this.frame(t));
  }

  /** Splits the asset into layers by its structure (see the comments in the SVG). */
  async load() {
    const text = await (await fetch("assets/holographic-core.svg")).text();
    const source = new DOMParser().parseFromString(text, "image/svg+xml").documentElement;
    const defs = source.querySelector("defs");
    const parts = [...source.children].filter((n) => n.tagName !== "defs");
    const groups = parts.filter((n) => n.tagName === "g");
    const [calibration, crosshair, grid, gold, ticks, orbits, arcs] = groups;
    const [orbitA, orbitB] = [...orbits.children];
    const shell = parts.find((n) => n.tagName === "circle" && n.getAttribute("r") === "235");
    const lens = parts.filter((n) => n.tagName === "circle" && ["76", "17", "32"].includes(n.getAttribute("r")));
    const statics = parts.filter((n) => n.tagName === "path" || (n.tagName === "circle" && n.getAttribute("r") === "246"));

    const layer = (name, nodes, wrapFilter) => {
      const svg = document.createElementNS(SVG_NS, "svg");
      svg.setAttribute("viewBox", "0 0 900 900");
      svg.setAttribute("fill", "none");
      svg.dataset.layer = name;
      svg.append(defs.cloneNode(true));
      const parent = wrapFilter ? svg.appendChild(document.createElementNS(SVG_NS, "g")) : svg;
      if (wrapFilter) parent.setAttribute("filter", wrapFilter);
      for (const node of nodes) parent.append(document.importNode(node, true));
      this.host.append(svg);
      this.layers[name] = svg;
      return svg;
    };

    // Back to front.
    layer("calibration", [calibration]);
    layer("crosshair", [crosshair]);
    layer("shell", [shell, grid, ...statics]);
    this.addBurst(layer("burst", []));
    layer("gold", [gold]);
    layer("ticks", [ticks]);
    layer("orbitA", [orbitA], orbits.getAttribute("filter"));
    layer("orbitB", [orbitB], orbits.getAttribute("filter"));
    layer("arcs", [arcs]);
    layer("lens", lens);
    // The asset's view box keeps everything in the top 77%; the platform sits below.
    this.host.classList.add("ready");
  }

  /** Fine golden rays around the lens, the "energy" in the target design. */
  addBurst(svg) {
    const g = document.createElementNS(SVG_NS, "g");
    g.setAttribute("stroke", "#ffc56d");
    g.setAttribute("stroke-linecap", "round");
    for (let i = 0; i < 120; i++) {
      const a = (i / 120) * Math.PI * 2;
      const long = i % 3 === 0;
      const r1 = 20 + (i % 2) * 6;
      const r2 = long ? 175 + (i % 5) * 11 : 105 + (i % 4) * 14;
      const line = document.createElementNS(SVG_NS, "line");
      line.setAttribute("x1", String(CX + Math.cos(a) * r1));
      line.setAttribute("y1", String(CY + Math.sin(a) * r1));
      line.setAttribute("x2", String(CX + Math.cos(a) * r2));
      line.setAttribute("y2", String(CY + Math.sin(a) * r2));
      line.setAttribute("stroke-width", long ? "1.6" : "1");
      line.setAttribute("stroke-opacity", long ? "0.7" : "0.45");
      g.append(line);
    }
    // Orange energy filling the middle of the sphere, brightest at the lens.
    const glow = document.createElementNS(SVG_NS, "radialGradient");
    glow.id = "burst-glow";
    for (const [offset, color, opacity] of [["0", "#fff3d2", "0.95"], [".18", "#ffc464", "0.75"], [".45", "#ff9a2e", "0.35"], [".75", "#ff7a1a", "0.08"], ["1", "#ff7a1a", "0"]]) {
      const stop = document.createElementNS(SVG_NS, "stop");
      stop.setAttribute("offset", offset);
      stop.setAttribute("stop-color", color);
      stop.setAttribute("stop-opacity", opacity);
      glow.append(stop);
    }
    svg.querySelector("defs").append(glow);
    const haze = document.createElementNS(SVG_NS, "circle");
    haze.setAttribute("cx", String(CX));
    haze.setAttribute("cy", String(CY));
    haze.setAttribute("r", "215");
    haze.setAttribute("fill", "url(#burst-glow)");
    g.setAttribute("filter", "url(#goldGlow)");
    svg.append(haze, g);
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
    for (const key of Object.keys(SPIN)) this.angles[key] = (this.angles[key] + SPIN[key] * speed * dt) % 360;

    const beat = 0.5 + 0.5 * Math.sin(this.time * (2 + this.mix.pulse * 4));
    const glow = Math.min(1, (this.offline ? 0.1 : this.mix.glow) + this.level * 0.5 + this.mix.pulse * beat * 0.15);
    const lens = 1 + this.level * 0.3 + this.mix.pulse * (beat - 0.5) * 0.08;
    const float = Math.sin(this.time * 1.2) * 0.6; // percent of the stage

    for (const [name, svg] of Object.entries(this.layers)) {
      const turn = this.angles[name] ?? 0;
      const scale = name === "lens" ? lens : name === "burst" ? 0.95 + glow * 0.12 + this.level * 0.15 : 1;
      svg.style.transform = `translateY(${float.toFixed(2)}%) rotate(${turn.toFixed(2)}deg) scale(${scale.toFixed(3)})`;
      if (name === "burst") svg.style.opacity = (0.45 + glow * 0.55).toFixed(3);
    }

    const s = this.stage.style;
    s.setProperty("--level", this.level.toFixed(3));
    s.setProperty("--glow", glow.toFixed(3));
    this.stage.classList.toggle("offline", this.offline);
    requestAnimationFrame((t) => this.frame(t));
  }
}
