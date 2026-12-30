// Maintenance mode: staff see a full-screen notice instead of the studio, and
// the queue stops handing out new work. Photos already waiting stay waiting.
//
// Kept in the settings table, not in memory, so a deploy or restart during
// maintenance does not quietly let staff back in. Deliberately separate from
// queue/systemStatus.ts: that reports something broken (credit, quota), this
// is a person's decision and only a person ends it.

import type express from 'express';
import { getSessionUser } from './auth/session';
import { getSetting, setSetting } from './settings';

const KEY_MAINTENANCE = 'maintenance_mode';

/** Sent with the 503 so the app can tell this apart from a server that is down. */
export const MAINTENANCE_CODE = 'MAINTENANCE';

export interface MaintenanceState {
  on: boolean;
  since: string | null;
  by: string | null;
}

const OFF: MaintenanceState = { on: false, since: null, by: null };

export function getMaintenance(): MaintenanceState {
  const raw = getSetting(KEY_MAINTENANCE);
  if (!raw) return OFF;
  try {
    const value = JSON.parse(raw) as Partial<MaintenanceState>;
    return value.on === true ? { on: true, since: value.since ?? null, by: value.by ?? null } : OFF;
  } catch {
    // An unreadable value must not lock the whole shop out.
    return OFF;
  }
}

export function isMaintenanceOn(): boolean {
  return getMaintenance().on;
}

export function setMaintenance(on: boolean, by: string): MaintenanceState {
  const current = getMaintenance();
  // Switching on twice keeps the original start time.
  if (on && current.on) return current;
  const next: MaintenanceState = on ? { on: true, since: new Date().toISOString(), by } : OFF;
  setSetting(KEY_MAINTENANCE, JSON.stringify(next), by);
  return next;
}

// Mounted after the auth routes, so signing in and out and /health always work
// and an admin can never be locked out of the switch. Someone not signed in
// falls through to the routers' own 401.
export const maintenanceGate: express.RequestHandler = (req, res, next) => {
  if (!isMaintenanceOn()) return next();
  const user = getSessionUser(req);
  if (!user || user.isAdmin) return next();
  res
    .status(503)
    .set('Cache-Control', 'no-store')
    .json({ error: 'Photo Studio is temporarily closed for maintenance.', code: MAINTENANCE_CODE });
};
