// The Jarvis core in 3D: a glass sphere with a turning grid, the inner reactor,
// tilted orbit rings that pass behind and in front of it, drifting particles,
// the energy beam and the projection platform, all lit with a bloom glow.
// The detailed artwork comes from assets/core/*.svg (drawn into textures);
// the depth, motion and light are three.js. It follows both voices and every
// state through the same interface as the flat Core in core.js.

import * as THREE from "three";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/addons/postprocessing/UnrealBloomPass.js";
import { OutputPass } from "three/addons/postprocessing/OutputPass.js";

/** How each state moves. `speed` multiplies every motion; `glow` is the resting brightness. */
const STATES = {
  idle: { speed: 1, glow: 0.45, pulse: 0 },
  listening: { speed: 1.5, glow: 0.8, pulse: 0 },
  thinking: { speed: 3.2, glow: 0.65, pulse: 1 },
  speaking: { speed: 1.7, glow: 0.9, pulse: 0.4 },
};

/** The asset kit draws everything in a 1000-unit box with the sphere at radius ≈290. */
const KIT = 1000 / 290;
const PLATFORM_Y = -1.75;
const ASSET = (name) => `assets/core/${name}`;

/** Draws an SVG (optionally edited first) into a texture. */
async function svgTexture(url, { size = 1024, edit } = {}) {
  let text = await (await fetch(url)).text();
  if (edit) {
    const doc = new DOMParser().parseFromString(text, "image/svg+xml");
    edit(doc.documentElement);
    text = new XMLSerializer().serializeToString(doc);
  }
  const img = new Image();
  img.src = URL.createObjectURL(new Blob([text], { type: "image/svg+xml" }));
  await img.decode();
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  canvas.getContext("2d").drawImage(img, 0, 0, size, size);
  URL.revokeObjectURL(img.src);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

/**
 * The kit's strokes are 1–3 units wide in a 1000-unit drawing; shown a few
 * hundred pixels across they would fall below a pixel and vanish.
 */
function thicken(factor) {
  return (svg) => {
    for (const node of svg.querySelectorAll("circle, ellipse, path, line, polyline, polygon, g")) {
      const width = node.getAttribute("stroke-width");
      if (width) node.setAttribute("stroke-width", String(parseFloat(width) * factor));
      else if (node.tagName !== "g" && (node.getAttribute("stroke") || node.closest("[stroke]"))) node.setAttribute("stroke-width", String(factor));
    }
  };
}

/** A soft round light, for glows and sparks. */
function glowTexture(stops) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 256;
  const g = canvas.getContext("2d");
  const gradient = g.createRadialGradient(128, 128, 0, 128, 128, 128);
  for (const [offset, color] of stops) gradient.addColorStop(offset, color);
  g.fillStyle = gradient;
  g.fillRect(0, 0, 256, 256);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

const additive = { transparent: true, blending: THREE.AdditiveBlending, depthWrite: false };

/** A flat picture facing the camera. */
function picture(texture, width, height = width, opacity = 1) {
  return new THREE.Mesh(new THREE.PlaneGeometry(width, height), new THREE.MeshBasicMaterial({ map: texture, opacity, ...additive }));
}

/**
 * Lines and rings that are bright in front of the sphere and dim behind it,
 * so they read as passing around it. `sweep` adds a bright arc that travels
 * along a ring (uv.x runs around it).
 */
function depthMaterial(color, { opacity = 1, back = 0.22, sweep = 0 } = {}) {
  return new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: new THREE.Color(color) },
      uOpacity: { value: opacity },
      uBack: { value: back },
      uCenterZ: { value: 0 },
      uSweep: { value: sweep },
      uPhase: { value: 0 },
    },
    vertexShader: `
      uniform float uCenterZ;
      varying float vFront;
      varying vec2 vUv;
      void main() {
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        vFront = smoothstep(-0.35, 0.35, mv.z - uCenterZ);
        vUv = uv;
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: `
      uniform vec3 uColor;
      uniform float uOpacity, uBack, uSweep, uPhase;
      varying float vFront;
      varying vec2 vUv;
      void main() {
        float arc = pow(fract(vUv.x + uPhase), 6.0);
        float glow = mix(1.0, 0.45 + 1.6 * arc, uSweep);
        gl_FragColor = vec4(uColor * uOpacity * glow * mix(uBack, 1.0, vFront), 1.0);
      }`,
    ...additive,
  });
}

export class Core3D {
  constructor(stage) {
    this.stage = stage;
    this.state = "idle";
    this.offline = false;
    this.reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    this.target = 0;
    this.level = 0;
    this.mix = { ...STATES.idle };
    this.time = 0;
    this.spin = 0;
    this.depthMaterials = [];

    // Throws without WebGL; app.js then falls back to the flat core.
    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 1.5));
    this.renderer.setClearColor(0x000000, 1);
    // Highlights roll off toward white instead of clipping into a flat blob.
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 0.85;
    this.renderer.domElement.className = "core-canvas";
    stage.append(this.renderer.domElement);
    stage.classList.add("webgl");

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(28, 1, 0.1, 50);
    this.camera.position.set(0, 0.9, 8.3);
    this.camera.lookAt(0, -0.42, 0);
    this.camera.updateMatrixWorld();

    this.composer = new EffectComposer(this.renderer);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    this.bloom = new UnrealBloomPass(new THREE.Vector2(256, 256), 0.8, 0.45, 0.6);
    this.composer.addPass(this.bloom);
    this.composer.addPass(new OutputPass());

    this.build();
    this.load().catch((err) => console.warn("core artwork unavailable:", err));

    new ResizeObserver(() => this.resize()).observe(stage);
    this.resize();
    requestAnimationFrame((t) => this.frame(t));
  }

  /** Billboards: flat artwork turned to face the camera. */
  facing(object) {
    const holder = new THREE.Group();
    holder.quaternion.copy(this.camera.quaternion);
    holder.add(object);
    return holder;
  }

  /** The parts drawn in code: they exist at once, before any artwork loads. */
  build() {
    const s = this.scene;

    // Glass sphere: dark blue inside, a bright cyan rim.
    this.shell = new THREE.Mesh(
      new THREE.SphereGeometry(1, 96, 64),
      new THREE.ShaderMaterial({
        uniforms: { uGlow: { value: 0.5 } },
        vertexShader: `
          varying vec3 vN; varying vec3 vV;
          void main() {
            vec4 mv = modelViewMatrix * vec4(position, 1.0);
            vN = normalize(normalMatrix * normal);
            vV = normalize(-mv.xyz);
            gl_Position = projectionMatrix * mv;
          }`,
        fragmentShader: `
          uniform float uGlow;
          varying vec3 vN; varying vec3 vV;
          void main() {
            float rim = pow(1.0 - max(dot(vN, vV), 0.0), 2.4);
            vec3 inner = vec3(0.004, 0.025, 0.08);
            vec3 edge = vec3(0.2, 0.65, 1.0);
            gl_FragColor = vec4(mix(inner, edge, rim) * (0.35 + rim * (0.9 + 0.6 * uGlow)), 1.0);
          }`,
        ...additive,
      }),
    );
    s.add(this.shell);

    // Latitude and longitude lines that turn with the sphere.
    this.grid = new THREE.Group();
    const lineMaterial = depthMaterial("#4cc4ff", { opacity: 0.55, back: 0.18 });
    this.depthMaterials.push(lineMaterial);
    const circle = (radius, y, axis) => {
      const points = [];
      for (let i = 0; i <= 128; i++) {
        const a = (i / 128) * Math.PI * 2;
        points.push(axis === "lat" ? new THREE.Vector3(Math.cos(a) * radius, y, Math.sin(a) * radius) : new THREE.Vector3(Math.cos(a) * radius, Math.sin(a) * radius, 0));
      }
      return new THREE.Line(new THREE.BufferGeometry().setFromPoints(points), lineMaterial);
    };
    for (const lat of [-60, -40, -20, 0, 20, 40, 60]) {
      const r = Math.cos((lat * Math.PI) / 180) * 1.005;
      this.grid.add(circle(r, Math.sin((lat * Math.PI) / 180) * 1.005, "lat"));
    }
    for (let i = 0; i < 12; i++) {
      const meridian = circle(1.005, 0, "lon");
      meridian.rotation.y = (i / 12) * Math.PI;
      this.grid.add(meridian);
    }
    this.grid.rotation.z = 0.32;
    s.add(this.grid);

    // The energy at the centre: a wide orange glow and a white-hot point.
    const warm = glowTexture([[0, "rgba(255,246,220,1)"], [0.1, "rgba(255,206,120,0.8)"], [0.3, "rgba(255,150,45,0.32)"], [0.6, "rgba(255,110,20,0.07)"], [1, "rgba(255,100,20,0)"]]);
    this.coreGlow = new THREE.Sprite(new THREE.SpriteMaterial({ map: warm, ...additive }));
    this.coreGlow.scale.setScalar(2.2);
    this.coreHot = new THREE.Sprite(new THREE.SpriteMaterial({ map: warm, ...additive }));
    this.coreHot.scale.setScalar(0.55);
    s.add(this.coreGlow, this.coreHot);

    // Orbits: blue and amber, tilted like the reference, each with a travelling arc and a spark.
    const spark = glowTexture([[0, "rgba(255,255,255,1)"], [0.2, "rgba(255,240,210,0.9)"], [0.5, "rgba(255,200,120,0.25)"], [1, "rgba(255,200,120,0)"]]);
    this.orbits = [
      { radius: 1.8, color: "#2ea6ff", tiltX: 1.32, tiltZ: -0.06, rate: 0.05 },
      { radius: 1.66, color: "#ffad42", tiltX: 1.18, tiltZ: 0.4, rate: -0.035 },
    ].map((o) => {
      const group = new THREE.Group();
      // Lay the ring back (X) first, then lean it sideways (Z); the default order would
      // apply the lean first, which only spins a circle within its own plane.
      group.rotation.order = "ZXY";
      group.rotation.set(o.tiltX, 0, o.tiltZ);
      const core = depthMaterial(o.color, { opacity: 2.2, back: 0.22, sweep: 0.8 });
      const haze = depthMaterial(o.color, { opacity: 0.45, back: 0.12, sweep: 0.5 });
      this.depthMaterials.push(core, haze);
      const ring = new THREE.Mesh(new THREE.TorusGeometry(o.radius, 0.017, 8, 360), core);
      const halo = new THREE.Mesh(new THREE.TorusGeometry(o.radius, 0.06, 8, 360), haze);
      const comet = new THREE.Sprite(new THREE.SpriteMaterial({ map: spark, ...additive }));
      comet.scale.setScalar(0.22);
      group.add(ring, halo, comet);
      s.add(group);
      return { ...o, group, materials: [core, haze], comet, angle: Math.random() * Math.PI * 2 };
    });

    // Drifting particles in a flattened cloud around the core.
    const count = 240;
    const positions = new Float32Array(count * 3);
    const seeds = new Float32Array(count);
    const warmth = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      const r = 1.15 + Math.random() ** 0.7 * 2.3;
      const a = Math.random() * Math.PI * 2;
      positions.set([Math.cos(a) * r, (Math.random() - 0.5) * 2.4, Math.sin(a) * r * 0.8], i * 3);
      seeds[i] = Math.random() * 100;
      warmth[i] = Math.random() < 0.3 ? 1 : 0;
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute("aSeed", new THREE.BufferAttribute(seeds, 1));
    geometry.setAttribute("aWarm", new THREE.BufferAttribute(warmth, 1));
    this.particles = new THREE.Points(
      geometry,
      new THREE.ShaderMaterial({
        uniforms: { uTime: { value: 0 }, uGlow: { value: 0.5 }, uScale: { value: 300 } },
        vertexShader: `
          uniform float uTime, uScale;
          attribute float aSeed, aWarm;
          varying float vTwinkle, vWarm;
          void main() {
            vec3 p = position;
            p.y += sin(uTime * 0.3 + aSeed) * 0.08;
            vec4 mv = modelViewMatrix * vec4(p, 1.0);
            vTwinkle = 0.35 + 0.65 * pow(0.5 + 0.5 * sin(uTime * 1.7 + aSeed * 3.1), 3.0);
            vWarm = aWarm;
            gl_PointSize = (1.0 + fract(aSeed) * 2.2) * uScale / -mv.z;
            gl_Position = projectionMatrix * mv;
          }`,
        fragmentShader: `
          uniform float uGlow;
          varying float vTwinkle, vWarm;
          void main() {
            float d = length(gl_PointCoord - 0.5);
            float a = smoothstep(0.5, 0.0, d);
            vec3 c = mix(vec3(0.35, 0.8, 1.0), vec3(1.0, 0.75, 0.4), vWarm);
            gl_FragColor = vec4(c * a * vTwinkle * (0.35 + 0.5 * uGlow), 1.0);
          }`,
        ...additive,
      }),
    );
    s.add(this.particles);

    // Rings turning on the floor, under the platform artwork.
    this.floor = new THREE.Group();
    this.floor.position.y = PLATFORM_Y;
    this.floorRings = [
      { radius: 1.05, color: "#ffb34e", opacity: 0.9, sweep: 1 },
      { radius: 1.5, color: "#2ea6ff", opacity: 1.1, sweep: 0.8 },
      { radius: 1.8, color: "#1d8dff", opacity: 0.45, sweep: 0 },
    ].map((r) => {
      const material = depthMaterial(r.color, { opacity: r.opacity, back: 1, sweep: r.sweep });
      const mesh = new THREE.Mesh(new THREE.TorusGeometry(r.radius, 0.012, 6, 360), material);
      mesh.rotation.x = Math.PI / 2;
      this.floor.add(mesh);
      return { mesh, material };
    });
    s.add(this.floor);
  }

  /** The detailed artwork from the asset kit. */
  async load() {
    const [shell, reactor, beam, platform, dust] = await Promise.all([
      // The kit's flat grid would sit still over the turning 3D one; keep its shading and highlights.
      svgTexture(ASSET("01-sphere-shell.svg"), {
        edit: (svg) => {
          svg.querySelectorAll("ellipse, path[stroke-dasharray]").forEach((n) => n.remove());
          thicken(1.8)(svg);
        },
      }),
      svgTexture(ASSET("02-inner-reactor.svg"), { size: 2048, edit: thicken(2.6) }),
      svgTexture(ASSET("04-energy-beam.svg"), { size: 512 }),
      svgTexture(ASSET("05-projection-platform.svg"), { size: 2048 }),
      svgTexture(ASSET("06-particles.svg")),
    ]);
    const s = this.scene;

    this.shellArt = picture(shell, KIT, KIT, 0.6);
    s.add(this.facing(this.shellArt));

    this.reactor = picture(reactor, KIT * 0.98);
    this.reactorHolder = this.facing(this.reactor);
    s.add(this.reactorHolder);

    this.beam = picture(beam, 1.1, 1.9, 0.9);
    this.beam.position.y = -0.9;
    const beamHolder = this.facing(this.beam);
    s.add(beamHolder);

    // The platform art is already drawn in perspective; it faces the camera at floor height.
    this.platform = picture(platform, 4.1, 4.1, 1);
    const platformHolder = this.facing(this.platform);
    platformHolder.position.y = PLATFORM_Y;
    s.add(platformHolder);

    this.dust = picture(dust, 6.2, 6.2, 0.18);
    const dustHolder = this.facing(this.dust);
    dustHolder.position.z = -0.6;
    s.add(dustHolder);
  }

  resize() {
    const { width, height } = this.stage.getBoundingClientRect();
    if (!width || !height) return;
    this.renderer.setSize(width, height, false);
    this.composer.setSize(width, height);
    this.bloom.resolution.set(width / 2, height / 2);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    // Points of about 2 to 6 pixels at the core's distance.
    this.particles.material.uniforms.uScale.value = height * 0.03;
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
    requestAnimationFrame((t) => this.frame(t));
    const dt = Math.min(0.05, (now - (this.last ?? now)) / 1000);
    this.last = now;
    this.time += dt;

    // Ease toward the state's character, so a change of state never jumps.
    const goal = STATES[this.state];
    const ease = 1 - Math.exp(-dt * 2.5);
    for (const key of Object.keys(this.mix)) this.mix[key] += (goal[key] - this.mix[key]) * ease;
    this.level += (this.target - this.level) * (1 - Math.exp(-dt * (this.target > this.level ? 12 : 4)));
    this.target *= Math.exp(-dt * 3); // fade out if level updates stop

    const speed = this.mix.speed * (1 + this.level * 0.8) * (this.reduced ? 0.2 : 1) * (this.offline ? 0.25 : 1);
    this.spin += dt * speed;
    const beat = 0.5 + 0.5 * Math.sin(this.time * (2 + this.mix.pulse * 4));
    const glow = Math.min(1.2, (this.offline ? 0.15 : this.mix.glow) + this.level * 0.6 + this.mix.pulse * beat * 0.2);
    const float = Math.sin(this.time * 1.1) * 0.035;

    // Bright parts in front of the sphere, dim behind: compare with the sphere centre's depth.
    const centreZ = new THREE.Vector3(0, float, 0).applyMatrix4(this.camera.matrixWorldInverse).z;
    for (const m of this.depthMaterials) m.uniforms.uCenterZ.value = centreZ;

    this.shell.position.y = float;
    this.shell.material.uniforms.uGlow.value = glow;
    this.grid.position.y = float;
    this.grid.rotation.y = this.spin * 0.12;

    const swell = 1 + this.level * 0.45 + this.mix.pulse * (beat - 0.5) * 0.12;
    this.coreGlow.position.y = this.coreHot.position.y = float;
    this.coreGlow.scale.setScalar(1.35 * swell * (0.8 + glow * 0.3));
    this.coreHot.scale.setScalar(0.38 * swell);

    for (const o of this.orbits) {
      o.group.position.y = float;
      // The planes keep their crossing tilt (a slight sway only); the travelling arc and spark carry the motion.
      o.group.rotation.y = Math.sin(this.time * 0.12 + o.radius) * 0.12;
      for (const m of o.materials) m.uniforms.uPhase.value = -this.spin * Math.sign(o.rate) * 0.18;
      o.angle += dt * speed * Math.sign(o.rate) * 0.55;
      o.comet.position.set(Math.cos(o.angle) * o.radius, Math.sin(o.angle) * o.radius, 0);
    }

    this.particles.rotation.y = this.spin * 0.03;
    this.particles.material.uniforms.uTime.value = this.time * (0.6 + speed * 0.4);
    this.particles.material.uniforms.uGlow.value = glow;

    this.floor.rotation.y = this.spin * 0.08;
    this.floorRings.forEach((r, i) => (r.material.uniforms.uPhase.value = this.spin * (i % 2 ? -0.1 : 0.14)));

    if (this.reactor) {
      this.reactorHolder.position.y = float;
      this.reactor.rotation.z = -this.spin * 0.06;
      this.reactor.scale.setScalar(1 + this.level * 0.08);
      this.reactor.material.opacity = 1;
      this.shellArt.parent.position.y = float;
      this.beam.material.opacity = 0.55 + glow * 0.35 + beat * 0.1;
      this.platform.material.opacity = 0.7 + glow * 0.3;
    }

    this.bloom.strength = 0.55 + glow * 0.5;
    this.stage.style.setProperty("--glow", glow.toFixed(3));
    this.stage.classList.toggle("offline", this.offline);
    this.composer.render(dt);
  }
}
