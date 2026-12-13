// Typed access to the client's own presentation numbers (src/config/client.json, owner: client).
import clientJson from '../config/client.json';

export const CLIENT = clientJson;
export type ClientConfig = typeof clientJson;

export const DEG = Math.PI / 180;

export interface HideLimits { yawDeg: number; pitchDeg: number }

export function hideLimits(kind: string): HideLimits {
  const l = (CLIENT.hide.limits as Record<string, HideLimits>)[kind];
  return l ?? CLIENT.hide.limits.default;
}
