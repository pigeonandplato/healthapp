// Offline support: small localStorage snapshots of what the workout screens read,
// plus an outbox so check-offs made without signal are sent later.
//
// Snapshots and the outbox are stored per user id.

const PREFIX = "offline:";
const KEEP_DAYS = 40;

/** A row of the `completions` table. Undefined fields are left unchanged on the server. */
export type CompletionRow = {
  id: string;
  user_id: string;
  exercise_id: string;
  date: string;
  completed: boolean;
  notes?: string | null;
  weight?: number | null;
  reps?: number | null;
  sets?: number | null;
  completed_at?: string | null;
};

const hasStorage = () => typeof window !== "undefined" && typeof localStorage !== "undefined";

function read<T>(key: string): T | undefined {
  if (!hasStorage()) return undefined;
  try {
    const raw = localStorage.getItem(PREFIX + key);
    return raw ? (JSON.parse(raw) as T) : undefined;
  } catch {
    return undefined;
  }
}

function write(key: string, value: unknown): boolean {
  if (!hasStorage()) return false;
  try {
    localStorage.setItem(PREFIX + key, JSON.stringify(value));
    return true;
  } catch {
    return false; // storage full or blocked
  }
}

export function isOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- rows from any table
type QueryResult = { data: any; error: any };
export const NO_CONNECTION = "NO_CONNECTION";

/** Run a Supabase query, giving up when there's no connection or it takes too long. */
export async function runQuery(query: PromiseLike<QueryResult>, timeoutMs = 15_000): Promise<QueryResult> {
  const failed: QueryResult = { data: null, error: { code: NO_CONNECTION, message: "No connection" } };
  if (isOffline()) return failed;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      query,
      new Promise<QueryResult>((resolve) => {
        timer = setTimeout(() => resolve(failed), timeoutMs);
      }),
    ]);
  } catch {
    return failed;
  } finally {
    clearTimeout(timer);
  }
}

// ---------- Signed-in user ----------

/** The last signed-in user, kept by AuthProvider and removed on sign-out. */
export function cachedUserId(): string | null {
  if (!hasStorage()) return null;
  try {
    return JSON.parse(localStorage.getItem("sb.cachedUser") ?? "null")?.id ?? null;
  } catch {
    return null;
  }
}

/** True while Supabase still holds a login, even if it couldn't be refreshed offline. */
export function hasStoredLogin(): boolean {
  if (!hasStorage()) return false;
  return Object.keys(localStorage).some((k) => /^sb-.+-auth-token$/.test(k));
}

// ---------- Settings ----------

export const readSettingsSnapshot = (userId: string) => read<Record<string, unknown>>(`settings:${userId}`);

export function writeSettingsSnapshot(userId: string, values: Record<string, unknown>): void {
  write(`settings:${userId}`, values);
}

// ---------- Completions ----------

export const readDay = (userId: string, date: string) => read<CompletionRow[]>(`day:${userId}:${date}`);

export function writeDay(userId: string, date: string, rows: CompletionRow[]): void {
  write(`day:${userId}:${date}`, rows);
}

/** Drop undefined fields so merging keeps the older value, like the server does. */
const defined = (row: CompletionRow) =>
  Object.fromEntries(Object.entries(row).filter(([, v]) => v !== undefined)) as CompletionRow;

function mergeRow(rows: CompletionRow[], row: CompletionRow): CompletionRow[] {
  const existing = rows.find((r) => r.id === row.id);
  return [...rows.filter((r) => r.id !== row.id), { ...existing, ...defined(row) }];
}

type Outbox = Record<string, { row: CompletionRow; rev: string }>;
const readOutbox = (userId: string) => read<Outbox>(`outbox:${userId}`) ?? {};

/** Save a check-off on this device and queue it. False when the device can't store it. */
export function queueCompletion(row: CompletionRow): boolean {
  const outbox = readOutbox(row.user_id);
  const merged = { ...outbox[row.id]?.row, ...defined(row) };
  outbox[row.id] = { row: merged, rev: `${Date.now()}-${Math.random()}` };
  if (!write(`outbox:${row.user_id}`, outbox)) return false;
  writeDay(row.user_id, row.date, mergeRow(readDay(row.user_id, row.date) ?? [], row));
  notify();
  return true;
}

/** Check-offs on this device that the server may not have yet. */
export function pendingRows(userId: string, inRange: (date: string) => boolean): CompletionRow[] {
  return Object.values(readOutbox(userId))
    .map(({ row }) => row)
    .filter((row) => inRange(row.date));
}

export const applyRows = (rows: CompletionRow[], changes: CompletionRow[]) => changes.reduce(mergeRow, rows);

export function forgetPending(userId: string, id: string): void {
  const outbox = readOutbox(userId);
  delete outbox[id];
  write(`outbox:${userId}`, outbox);
  notify();
}

export function pendingCount(): number {
  const userId = cachedUserId();
  return userId ? Object.keys(readOutbox(userId)).length : 0;
}

let flushing: Promise<void> | null = null;
let flushAgain = false;

/** Send queued check-offs. Rows go one at a time so unset fields never blank out saved ones. */
export function flushOutbox(userId: string, send: (row: CompletionRow) => PromiseLike<QueryResult>): Promise<void> {
  if (flushing) {
    flushAgain = true;
    return flushing;
  }
  const run = async () => {
    do {
      flushAgain = false;
      for (const [id, { row, rev }] of Object.entries(readOutbox(userId))) {
        const { error } = await runQuery(send(row), 10_000);
        if (error) {
          if (error.code === NO_CONNECTION || !error.code) return; // try again when back online
          console.error("Error saving completion:", error);
          continue;
        }
        // Only clear it if it wasn't changed again while it was being sent.
        if (readOutbox(userId)[id]?.rev === rev) forgetPending(userId, id);
      }
    } while (flushAgain);
  };
  flushing = run().finally(() => {
    flushing = null;
  });
  return flushing;
}

// ---------- Last logged weights ----------

export type LiftLog = { date: string; weight: number; reps?: number; sets?: number };

export const readLiftLogs = (userId: string) => read<Record<string, LiftLog>>(`lifts:${userId}`) ?? {};

export function writeLiftLogs(userId: string, logs: Record<string, LiftLog>): void {
  write(`lifts:${userId}`, { ...readLiftLogs(userId), ...logs });
}

// ---------- Housekeeping ----------

/** Remove old day snapshots. */
export function pruneSnapshots(): void {
  if (!hasStorage()) return;
  const cutoff = new Date(Date.now() - KEEP_DAYS * 86_400_000).toISOString().slice(0, 10);
  Object.keys(localStorage)
    .filter((k) => k.startsWith(`${PREFIX}day:`) && k.slice(-10) < cutoff)
    .forEach((k) => localStorage.removeItem(k));
}

/** On sign-out: remove copies of server data. Unsent check-offs stay until that user returns. */
export function clearSnapshots(): void {
  if (!hasStorage()) return;
  Object.keys(localStorage)
    .filter((k) => k.startsWith(PREFIX) && !k.startsWith(`${PREFIX}outbox:`))
    .forEach((k) => localStorage.removeItem(k));
}

// ---------- Change notifications (for the header badge) ----------

const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());

export function subscribeSyncState(listener: () => void): () => void {
  listeners.add(listener);
  window.addEventListener("online", listener);
  window.addEventListener("offline", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("online", listener);
    window.removeEventListener("offline", listener);
  };
}
