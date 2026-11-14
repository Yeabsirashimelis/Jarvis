// Turns raw loudness (RMS) into a 0..1 level for the visuals. Her voice and
// the microphone sit on very different scales, and every mic is different,
// so each source is measured against its own recent peak.

/** Below this RMS it is treated as silence. */
const NOISE_FLOOR = 0.004;
/** The smallest peak used, so quiet rooms aren't boosted to full scale. */
const MIN_PEAK = 0.03;
/** Per-update decay of the remembered peak (updates come about 14 times a second). */
const DECAY = 0.996;

export class Loudness {
  constructor() {
    this.peak = MIN_PEAK;
  }

  /** Feeds one RMS reading and returns the level, 0..1. */
  level(rms) {
    const value = Math.max(0, rms);
    this.peak = Math.max(MIN_PEAK, value, this.peak * DECAY);
    if (value < NOISE_FLOOR) return 0;
    return Math.min(1, (value / this.peak) ** 0.8);
  }
}
