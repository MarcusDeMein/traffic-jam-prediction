import { Event, type EventDoc } from "../models";
import { isDbConnected } from "../db/connect";

// Cache keyed by rounded 5-minute slot (ms) to avoid a DB hit on every request
const cache = new Map<number, { events: EventDoc[]; fetchedAt: number }>();
const CACHE_TTL_MS = 30 * 1000;
const SLOT_MS = 5 * 60 * 1000;

export async function getActiveEvents(at: Date): Promise<EventDoc[]> {
  if (!isDbConnected()) return [];

  const slot = Math.floor(at.getTime() / SLOT_MS) * SLOT_MS;
  const cached = cache.get(slot);
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
    return cached.events;
  }

  const events = (await Event.find({
    startTime: { $lte: at },
    endTime: { $gte: at },
  }).lean()) as unknown as EventDoc[];

  cache.set(slot, { events, fetchedAt: Date.now() });
  // Prevent unbounded growth
  if (cache.size > 100) {
    const oldest = [...cache.keys()].sort()[0];
    cache.delete(oldest);
  }

  return events;
}
