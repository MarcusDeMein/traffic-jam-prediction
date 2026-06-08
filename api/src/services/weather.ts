import { WeatherRecord, type WeatherCondition } from "../models";
import { env } from "../lib/env";
import { logger } from "../lib/logger";
import { isDbConnected } from "../db/connect";

// Almaty coordinates
const ALMATY_LAT = 43.2389;
const ALMATY_LON = 76.8897;

export type WeatherSnapshot = {
  timestamp: Date;
  condition: WeatherCondition;
  temperature: number;
  windSpeed: number;
  humidity: number;
  visibility: number;
  source: "openweather" | "openweather-forecast" | "db-history" | "mock";
};

let cachedCurrent: { snapshot: WeatherSnapshot; fetchedAt: number } | null = null;
const CACHE_TTL_MS = 10 * 60 * 1000;

// Cache for forecast responses keyed by rounded hour (unix seconds)
const forecastCache = new Map<number, { snapshot: WeatherSnapshot; fetchedAt: number }>();
const FORECAST_CACHE_TTL_MS = 30 * 60 * 1000;

// Cache for historical weather lookups keyed by rounded hour
const historyCache = new Map<number, { snapshot: WeatherSnapshot; fetchedAt: number }>();
const HISTORY_CACHE_TTL_MS = 5 * 60 * 1000;

/** Returns weather appropriate for the given time. */
export async function getWeatherForTime(time: Date): Promise<WeatherSnapshot> {
  const now = Date.now();
  const diffMs = time.getTime() - now;
  const ONE_HOUR = 60 * 60 * 1000;
  const FIVE_DAYS = 5 * 24 * ONE_HOUR;

  // Current time (within ±1 hour) — use live current weather
  if (Math.abs(diffMs) <= ONE_HOUR) {
    return getCurrentWeather();
  }

  // Past — look up DB history first, fall back to mock
  if (diffMs < -ONE_HOUR) {
    return getHistoricalWeather(time);
  }

  // Future within 5 days — use forecast API
  if (diffMs <= FIVE_DAYS) {
    return getForecastWeather(time);
  }

  // Future beyond 5 days — seasonal mock based on the target date
  return makeMockWeather(time);
}

/** Backwards-compatible alias used by /weather/current and fetchAndStoreWeather. */
export async function getCurrentWeather(): Promise<WeatherSnapshot> {
  if (cachedCurrent && Date.now() - cachedCurrent.fetchedAt < CACHE_TTL_MS) {
    return cachedCurrent.snapshot;
  }

  if (!env.OPENWEATHER_API_KEY) {
    const snapshot = await makeMockWeather(new Date());
    cachedCurrent = { snapshot, fetchedAt: Date.now() };
    return snapshot;
  }

  try {
    const url = new URL("https://api.openweathermap.org/data/2.5/weather");
    url.searchParams.set("lat", String(ALMATY_LAT));
    url.searchParams.set("lon", String(ALMATY_LON));
    url.searchParams.set("appid", env.OPENWEATHER_API_KEY);
    url.searchParams.set("units", "metric");

    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`openweather ${res.status}`);
    const data = (await res.json()) as OWCurrentResponse;
    const snapshot: WeatherSnapshot = {
      timestamp: new Date(),
      condition: mapCondition(data.weather?.[0]?.main ?? "Clear"),
      temperature: data.main?.temp ?? 15,
      windSpeed: data.wind?.speed ?? 0,
      humidity: data.main?.humidity ?? 50,
      visibility: data.visibility ?? 10000,
      source: "openweather",
    };
    cachedCurrent = { snapshot, fetchedAt: Date.now() };
    return snapshot;
  } catch (err) {
    logger.warn({ err }, "openweather fetch failed — using mock");
    const snapshot = await makeMockWeather(new Date());
    cachedCurrent = { snapshot, fetchedAt: Date.now() };
    return snapshot;
  }
}

async function getForecastWeather(time: Date): Promise<WeatherSnapshot> {
  // Round to nearest 3-hour slot (forecast granularity) for cache key
  const slotMs = 3 * 60 * 60 * 1000;
  const slotKey = Math.round(time.getTime() / slotMs);
  const cached = forecastCache.get(slotKey);
  if (cached && Date.now() - cached.fetchedAt < FORECAST_CACHE_TTL_MS) {
    return cached.snapshot;
  }

  if (!env.OPENWEATHER_API_KEY) {
    return makeMockWeather(time);
  }

  try {
    const url = new URL("https://api.openweathermap.org/data/2.5/forecast");
    url.searchParams.set("lat", String(ALMATY_LAT));
    url.searchParams.set("lon", String(ALMATY_LON));
    url.searchParams.set("appid", env.OPENWEATHER_API_KEY);
    url.searchParams.set("units", "metric");
    url.searchParams.set("cnt", "40"); // max 5 days

    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`openweather forecast ${res.status}`);
    const data = (await res.json()) as OWForecastResponse;

    // Find the forecast slot closest to requested time
    const targetTs = time.getTime();
    let best = data.list[0];
    let bestDiff = Infinity;
    for (const item of data.list) {
      const diff = Math.abs(item.dt * 1000 - targetTs);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = item;
      }
    }

    const snapshot: WeatherSnapshot = {
      timestamp: new Date(best.dt * 1000),
      condition: mapCondition(best.weather?.[0]?.main ?? "Clear"),
      temperature: best.main?.temp ?? 15,
      windSpeed: best.wind?.speed ?? 0,
      humidity: best.main?.humidity ?? 50,
      visibility: best.visibility ?? 10000,
      source: "openweather-forecast",
    };
    forecastCache.set(slotKey, { snapshot, fetchedAt: Date.now() });
    return snapshot;
  } catch (err) {
    logger.warn({ err }, "openweather forecast fetch failed — using mock");
    return makeMockWeather(time);
  }
}

async function getHistoricalWeather(time: Date): Promise<WeatherSnapshot> {
  const hourKey = Math.floor(time.getTime() / (60 * 60 * 1000));
  const cached = historyCache.get(hourKey);
  if (cached && Date.now() - cached.fetchedAt < HISTORY_CACHE_TTL_MS) {
    return cached.snapshot;
  }

  if (isDbConnected()) {
    try {
      // Find the DB record closest in time (within ±6 hours)
      const SIX_HOURS = 6 * 60 * 60 * 1000;
      const from = new Date(time.getTime() - SIX_HOURS);
      const to = new Date(time.getTime() + SIX_HOURS);
      const records = await WeatherRecord.find({ timestamp: { $gte: from, $lte: to } })
        .sort({ timestamp: 1 })
        .lean();

      if (records.length > 0) {
        const targetTs = time.getTime();
        let best = records[0];
        let bestDiff = Infinity;
        for (const r of records) {
          const diff = Math.abs(new Date(r.timestamp).getTime() - targetTs);
          if (diff < bestDiff) {
            bestDiff = diff;
            best = r;
          }
        }
        const snapshot: WeatherSnapshot = {
          timestamp: new Date(best.timestamp),
          condition: best.condition as WeatherCondition,
          temperature: best.temperature,
          windSpeed: best.windSpeed,
          humidity: best.humidity,
          visibility: best.visibility,
          source: "db-history",
        };
        historyCache.set(hourKey, { snapshot, fetchedAt: Date.now() });
        return snapshot;
      }
    } catch (err) {
      logger.warn({ err }, "db weather history lookup failed — using mock");
    }
  }
  const snapshot = await makeMockWeather(time);
  historyCache.set(hourKey, { snapshot, fetchedAt: Date.now() });
  return snapshot;
}

export async function fetchAndStoreWeather(): Promise<WeatherSnapshot> {
  const snapshot = await getCurrentWeather();
  if (isDbConnected()) {
    await WeatherRecord.create({
      timestamp: snapshot.timestamp,
      temperature: snapshot.temperature,
      condition: snapshot.condition,
      windSpeed: snapshot.windSpeed,
      humidity: snapshot.humidity,
      visibility: snapshot.visibility,
      source: snapshot.source,
    }).catch(() => undefined);
  }
  return snapshot;
}

async function makeMockWeather(date: Date): Promise<WeatherSnapshot> {
  const month = date.getMonth();
  let condition: WeatherCondition = "clear";
  let temperature = 15;
  if (month <= 1 || month === 11) {
    condition = Math.random() < 0.5 ? "snow" : "cloudy";
    temperature = -5 + Math.random() * 6;
  } else if (month >= 3 && month <= 4) {
    condition = Math.random() < 0.3 ? "rain" : "cloudy";
    temperature = 10 + Math.random() * 10;
  } else if (month >= 5 && month <= 7) {
    condition = "clear";
    temperature = 22 + Math.random() * 10;
  } else {
    condition = "clear";
    temperature = 8 + Math.random() * 14;
  }
  return {
    timestamp: date,
    condition,
    temperature: Number(temperature.toFixed(1)),
    windSpeed: Math.random() * 6,
    humidity: 40 + Math.random() * 40,
    visibility: 8000 + Math.random() * 2000,
    source: "mock",
  };
}

function mapCondition(main: string): WeatherCondition {
  const m = main.toLowerCase();
  if (m.includes("rain") || m.includes("drizzle")) return "rain";
  if (m.includes("snow")) return "snow";
  if (m.includes("fog") || m.includes("mist") || m.includes("haze")) return "fog";
  if (m.includes("thunder") || m.includes("storm")) return "storm";
  if (m.includes("cloud")) return "cloudy";
  return "clear";
}

// OpenWeatherMap response shapes
type OWCurrentResponse = {
  weather?: { main: string }[];
  main?: { temp: number; humidity: number };
  wind?: { speed: number };
  visibility?: number;
};

type OWForecastItem = {
  dt: number;
  weather?: { main: string }[];
  main?: { temp: number; humidity: number };
  wind?: { speed: number };
  visibility?: number;
};

type OWForecastResponse = {
  list: OWForecastItem[];
};
