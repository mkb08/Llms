/**
 * Strict validation for the user-adjustable "Max Open Positions" limit.
 *
 * The limit is intentionally strict: only whole numbers inside
 * [MIN_OPEN_POSITIONS, MAX_OPEN_POSITIONS] are accepted. Anything else
 * (floats, strings with junk, empty input, out-of-range) is rejected so the
 * War Room can never execute more concurrent positions than the user saved.
 */

/** System-settings key holding the user-saved strict inputs (stake + max open positions). */
export const STRICT_SETTINGS_KEY = 'war_room_strict_settings';

export const MIN_OPEN_POSITIONS = 1;
export const MAX_OPEN_POSITIONS = 20;
export const DEFAULT_MAX_OPEN_POSITIONS = 1;

/** Returns the accepted integer, or null when the input is not strictly valid. */
export function parseMaxOpenPositions(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  if (typeof value === 'boolean') return null;
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num) || !Number.isInteger(num)) return null;
  if (num < MIN_OPEN_POSITIONS || num > MAX_OPEN_POSITIONS) return null;
  return num;
}

/** Free execution slots left before the strict max-open-positions cap is hit. */
export function computeExecutableSlots(maxOpenPositions: unknown, openPositions: unknown): number {
  const cap = parseMaxOpenPositions(maxOpenPositions) ?? DEFAULT_MAX_OPEN_POSITIONS;
  const usedRaw = typeof openPositions === 'number' ? openPositions : Number(openPositions ?? 0);
  const used = Number.isFinite(usedRaw) && usedRaw > 0 ? Math.floor(usedRaw) : 0;
  return Math.max(0, cap - used);
}
