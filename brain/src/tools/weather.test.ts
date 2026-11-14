import { test } from "node:test";
import assert from "node:assert/strict";
import type { Embedder } from "../memory/embedder.ts";
import { MemoryService } from "../memory/index.ts";
import { MemoryStore } from "../memory/store.ts";
import { condition, summarize, weatherTools } from "./weather.ts";

test("describes weather codes in words", () => {
  assert.equal(condition(0), "clear sky");
  assert.equal(condition(63), "rain");
  assert.equal(condition(1234), "unknown conditions");
});

test("summarizes current conditions and the daily forecast", () => {
  const text = summarize("Addis Ababa, Ethiopia", {
    current: { temperature_2m: 21.6, apparent_temperature: 20.2, relative_humidity_2m: 48, wind_speed_10m: 9.4, weather_code: 2 },
    daily: {
      time: ["2026-11-14", "2026-11-15", "2026-11-16"],
      weather_code: [2, 61, 0],
      temperature_2m_max: [23.1, 22.4, 24],
      temperature_2m_min: [10.2, 11.8, 9.6],
      precipitation_probability_max: [5, null, 0],
    },
  });

  assert.equal(
    text,
    [
      "Addis Ababa, Ethiopia now: 22°C (feels like 20°C), partly cloudy, humidity 48%, wind 9 km/h.",
      "Today: partly cloudy, 10 to 23°C, 5% chance of rain.",
      "Tomorrow: light rain, 12 to 22°C.",
      "Monday: clear sky, 10 to 24°C, 0% chance of rain.",
    ].join("\n"),
  );
});

test("asks where the user is when no location is known", async () => {
  const embedder: Embedder = { embed: async () => new Float32Array([1]) };
  const [weather] = weatherTools(new MemoryService(new MemoryStore(":memory:"), embedder));

  const result = await weather.run({}, { signal: new AbortController().signal });

  assert.match(result, /Ask the user which city/);
  assert.match(result, /home\.location/);
});
