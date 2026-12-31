import { AppState } from "react-native";

/**
 * A launch the system made for background work holds the environment sockets, which cost far more
 * data than the one request that work needs. Showing the app, or messages waiting to be sent,
 * lets them connect.
 */
let held = AppState.currentState === "background";
const listeners = new Set<() => void>();

export const connectionsHeldInBackground = () => held;

export function releaseHeldConnections(): void {
  if (!held) return;
  held = false;
  for (const listener of listeners) listener();
}

export function onHeldConnectionsReleased(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

if (held) {
  const subscription = AppState.addEventListener("change", (state) => {
    if (state !== "active") return;
    subscription.remove();
    releaseHeldConnections();
  });
}
