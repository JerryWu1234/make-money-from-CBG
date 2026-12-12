import type { DatabaseSync } from "node:sqlite";

type Listener = (keys?: readonly string[]) => void;
const listeners = new WeakMap<DatabaseSync, Listener>();

export function onRecommendationChange(db: DatabaseSync, listener: Listener) {
  listeners.set(db, listener);
}

// Only call after a successful commit. A global settings change can affect every listing.
export function recommendationsChanged(db: DatabaseSync, keys?: readonly string[]) {
  const listener = listeners.get(db);
  if (listener && keys?.length !== 0) queueMicrotask(() => listener(keys));
}
