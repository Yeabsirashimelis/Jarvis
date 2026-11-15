import type { MemoryService } from "../memory/index.ts";
import type { Tool } from "./registry.ts";

export const LOCATION_KEY = "home.location";

/** WMO weather interpretation codes, as used by Open-Meteo. */
const CONDITIONS: Record<number, string> = {
  0: "clear sky",
  1: "mainly clear",
  2: "partly cloudy",
  3: "overcast",
  45: "fog",
  48: "freezing fog",
  51: "light drizzle",
  53: "drizzle",
  55: "heavy drizzle",
  56: "freezing drizzle",
  57: "heavy freezing drizzle",
  61: "light rain",
  63: "rain",
  65: "heavy rain",
  66: "freezing rain",
  67: "heavy freezing rain",
  71: "light snow",
  73: "snow",
  75: "heavy snow",
  77: "snow grains",
  80: "light showers",
  81: "showers",
  82: "violent showers",
  85: "snow showers",
  86: "heavy snow showers",
  95: "thunderstorms",
  96: "thunderstorms with hail",
  99: "thunderstorms with heavy hail",
};

export function condition(code: number): string {
  return CONDITIONS[code] ?? "unknown conditions";
}

interface Place {
  name: string;
  country?: string;
  latitude: number;
  longitude: number;
}

export interface Forecast {
  current: {
    temperature_2m: number;
    apparent_temperature: number;
    relative_humidity_2m: number;
    wind_speed_10m: number;
    weather_code: number;
  };
  daily: {
    time: string[];
    weather_code: number[];
    temperature_2m_max: number[];
    temperature_2m_min: number[];
    precipitation_probability_max: (number | null)[];
  };
}

/** A compact plain-text summary for the model to turn into speech. */
export function summarize(place: string, forecast: Forecast): string {
  const c = forecast.current;
  const lines = [
    `${place} now: ${Math.round(c.temperature_2m)}°C (feels like ${Math.round(c.apparent_temperature)}°C), ${condition(c.weather_code)}, ` +
      `humidity ${c.relative_humidity_2m}%, wind ${Math.round(c.wind_speed_10m)} km/h.`,
  ];
  const d = forecast.daily;
  d.time.forEach((day, i) => {
    const rain = d.precipitation_probability_max[i];
    lines.push(
      `${dayLabel(day, i)}: ${condition(d.weather_code[i])}, ${Math.round(d.temperature_2m_min[i])} to ${Math.round(d.temperature_2m_max[i])}°C` +
        (rain === null ? "." : `, ${rain}% chance of rain.`),
    );
  });
  return lines.join("\n");
}

/** Open-Meteo's daily forecast starts with today in the place's own time zone. */
function dayLabel(isoDate: string, index: number): string {
  if (index === 0) return "Today";
  if (index === 1) return "Tomorrow";
  return new Date(`${isoDate}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "long", timeZone: "UTC" });
}

async function geocode(name: string, signal: AbortSignal): Promise<Place | null> {
  const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(name)}&count=1&language=en&format=json`;
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`geocoding failed (${res.status})`);
  const data = (await res.json()) as { results?: Place[] };
  return data.results?.[0] ?? null;
}

async function forecast(place: Place, days: number, signal: AbortSignal): Promise<Forecast> {
  const params = new URLSearchParams({
    latitude: String(place.latitude),
    longitude: String(place.longitude),
    current: "temperature_2m,apparent_temperature,relative_humidity_2m,wind_speed_10m,weather_code",
    daily: "weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max",
    timezone: "auto",
    forecast_days: String(days),
  });
  const res = await fetch(`https://api.open-meteo.com/v1/forecast?${params}`, { signal });
  if (!res.ok) throw new Error(`forecast failed (${res.status})`);
  return (await res.json()) as Forecast;
}

export function weatherTools(memory: MemoryService): Tool[] {
  const weather: Tool = {
    name: "weather",
    ack: ["Let me check the forecast.", "One moment, checking the weather."],
    description:
      "Current weather and the forecast for up to 7 days. Pass location only if the user named a place; otherwise their saved " +
      "home location is used, and if none is saved this asks you to find out where they are.",
    parameters: {
      type: "object",
      properties: {
        location: { type: "string", description: "City name, e.g. 'Addis Ababa'." },
        days: { type: "integer", minimum: 1, maximum: 7 },
      },
    },
    async run(args, ctx) {
      const name = String(args.location ?? "").trim() || memory.store.preference(LOCATION_KEY);
      if (!name) {
        return `No location given and none saved. Ask the user which city they are in, then save it with remember (kind preference, key ${LOCATION_KEY}).`;
      }
      const place = await geocode(name, ctx.signal);
      if (!place) return `Couldn't find a place called "${name}". Ask the user to say it differently.`;

      const days = Math.min(7, Math.max(1, Number(args.days) || 2));
      const label = place.country ? `${place.name}, ${place.country}` : place.name;
      return summarize(label, await forecast(place, days, ctx.signal));
    },
  };
  return [weather];
}
