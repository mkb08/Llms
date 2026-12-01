import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Account-scoped memory.
 *
 * Every row the learning stack writes belongs to a *scope*: a signed-in Deriv
 * loginid (demo or real) or the shared `__system__` scope used while nobody is
 * signed in (the background lab never stops learning).
 *
 * Reads for an account are the union of its own rows and the system rows, so a
 * fresh login inherits everything the system ever learnt instead of starting
 * from zero. Writes always land in the account's own scope (or the system scope
 * when unattended), so accounts never overwrite each other.
 *
 * The active scope travels through AsyncLocalStorage: HTTP requests, WebSocket
 * frames and Deriv bridge events establish it once at the boundary and every
 * module below reads `currentAccount()` without threading a parameter through
 * the whole stack. Background timers run in the *sticky* scope (the most
 * recently activated account) so the lab keeps feeding the account that is
 * actually being used.
 */

export const SYSTEM_SCOPE = '__system__';

const LOGINID_RE = /^[A-Za-z0-9_-]{3,32}$/;

interface ScopeFrame {
  account: string;
}

const storage = new AsyncLocalStorage<ScopeFrame>();

let stickyAccount: string | null = null;
const activationLog = new Map<string, number>();

export function isValidLoginid(value: unknown): value is string {
  return typeof value === 'string' && LOGINID_RE.test(value.trim()) && value.trim() !== SYSTEM_SCOPE;
}

/** Coerce any input into a valid scope name (never returns an empty string). */
export function normalizeAccount(value: unknown): string {
  if (isValidLoginid(value)) return value.trim();
  return SYSTEM_SCOPE;
}

/** Scope the current operation writes to and reads as "own". */
export function currentAccount(): string {
  return storage.getStore()?.account ?? SYSTEM_SCOPE;
}

export function writeAccount(): string {
  return currentAccount();
}

/** Accounts whose rows the current scope may read: own first, then system. */
export function readAccounts(): string[] {
  const own = currentAccount();
  return own === SYSTEM_SCOPE ? [SYSTEM_SCOPE] : [own, SYSTEM_SCOPE];
}

export function isSystemScope(account: unknown): boolean {
  return normalizeAccount(account) === SYSTEM_SCOPE;
}

/**
 * SQLite fragment restricting a scoped table to the readable accounts.
 * Append to the WHERE clause and spread `params` at the matching position.
 */
export function sqliteScope(): { sql: string; params: string[] } {
  const accounts = readAccounts();
  return {
    sql: ` AND account IN (${accounts.map(() => '?').join(', ')})`,
    params: accounts,
  };
}

export function runWithAccount<T>(account: unknown, fn: () => T): T {
  return storage.run({ account: normalizeAccount(account) }, fn);
}

export function setStickyAccount(loginid: string | null | undefined): void {
  stickyAccount = isValidLoginid(loginid) ? loginid.trim() : null;
  if (stickyAccount) touchAccount(stickyAccount);
}

export function getStickyAccount(): string | null {
  return stickyAccount;
}

export function stickyScope(): string {
  return stickyAccount ?? SYSTEM_SCOPE;
}

export function runWithStickyAccount<T>(fn: () => T): T {
  return runWithAccount(stickyScope(), fn);
}

export function touchAccount(loginid: string): void {
  activationLog.set(loginid, Date.now());
}

export function lastActivatedAt(loginid: string): number | null {
  return activationLog.get(loginid) ?? null;
}
