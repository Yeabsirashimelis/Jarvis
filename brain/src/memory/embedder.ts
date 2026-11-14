import { fileURLToPath } from "node:url";
import { env, pipeline, type FeatureExtractionPipeline } from "@huggingface/transformers";

const MODEL = "Xenova/all-MiniLM-L6-v2";

// Keep downloaded models inside the project's (gitignored) models folder.
env.cacheDir = fileURLToPath(new URL("../../../models/hf", import.meta.url));

export interface Embedder {
  /** Returns a unit-length vector describing the meaning of `text`. */
  embed(text: string): Promise<Float32Array>;
}

/** Runs a small sentence-embedding model locally; loaded on first use. */
export class LocalEmbedder implements Embedder {
  private extractor: Promise<FeatureExtractionPipeline> | null = null;

  async embed(text: string): Promise<Float32Array> {
    this.extractor ??= pipeline("feature-extraction", MODEL, { dtype: "q8" });
    const output = await (await this.extractor)(text, { pooling: "mean", normalize: true });
    return new Float32Array(output.data as Float32Array);
  }
}

/** Cosine similarity of two unit-length vectors. */
export function similarity(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot;
}
