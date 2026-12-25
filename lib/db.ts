// Hybrid: Local workout generation + Supabase for progress sync
import {
  Exercise,
  ExerciseBlock,
  WorkoutDay,
  ExerciseCompletion,
  BlockTimerState,
  ProgramMeta,
  ProgramType,
  ProgramInfo,
  ExtendedDayRotation,
  CustomProgramRow,
  CustomPlan,
  Phase,
} from "./types";
import { allExercises } from "./seedData";
import { allGymExercises, getGymBlocksForDay, GYM_PROGRAM_ID, GymDayRotation } from "./gymSeedData";
import {
  allChachaExercises,
  getChachaBlocksForDay,
  CHACHA_PROGRAM_ID,
  CHACHA_DAY_LABELS,
  ChachaDayRotation,
} from "./chachaSeedData";
import {
  allStrongExercises,
  getStrongBlocksForDay,
  STRONG_PROGRAM_ID,
  StrongDayRotation,
} from "./strongMusclesSeedData";
import {
  allLifeCoachExercises,
  getLifeCoachBlocksForDay,
  isLifeCoachTripDate,
  LIFE_COACH_PROGRAM_ID,
  LifeCoachDay,
} from "./lifeCoachSeedData";
import {
  allRebuildExercises,
  getRebuildBlocks,
  REBUILD_DEFAULT_START,
  REBUILD_PROGRAM_ID,
  REBUILD_TOTAL_WEEKS,
  REBUILD_WEEK_ORDER,
  RebuildDay,
} from "./rebuild2027SeedData";
import {
  allAdhdExercises,
  getAdhdBlocksForWeekAndKneeDay,
  adhdPhaseForWeek,
  ADHD_PROGRAM_ID,
} from "./adhdSeedData";
import { supabase } from "./supabase";
import { addDays } from "./dates";
import {
  applyRows,
  cachedUserId,
  CompletionRow,
  flushOutbox,
  forgetPending,
  hasStoredLogin,
  isOffline,
  LiftLog,
  NO_CONNECTION,
  pendingRows,
  pruneSnapshots,
  queueCompletion,
  readDay,
  readLiftLogs,
  readSettingsSnapshot,
  runQuery,
  writeDay,
  writeLiftLogs,
  writeSettingsSnapshot,
} from "./offline";
import { normalizeYoutubeEmbedUrl } from "./youtube";
import { openDB, DBSchema, IDBPDatabase } from 'idb';

// ============================================
// PROGRAM DEFINITIONS
// ============================================
export const AVAILABLE_PROGRAMS: ProgramInfo[] = [
  {
    id: ADHD_PROGRAM_ID,
    type: "adhd",
    name: "ADHD Knee + Back",
    description: "3 daily WFH breaks · 12-week progressive plan",
    icon: "🧠",
  },
  {
    id: "gym-ppl-v1",
    type: "gym",
    name: "Gym PPL Workout",
    description: "Push/Pull/Legs strength training split",
    icon: "🏋️",
  },
  {
    id: CHACHA_PROGRAM_ID,
    type: "chacha",
    name: "Chacha Training",
    description: "5-day knee/back-friendly split · Mon–Fri",
    icon: "💪",
  },
  {
    id: STRONG_PROGRAM_ID,
    type: "strong",
    name: "Strong Muscles",
    description: "5-day upper/lower shred · Mon–Fri · hip mobility Mon/Wed/Fri",
    icon: "🦾",
  },
  {
    id: LIFE_COACH_PROGRAM_ID,
    type: "lifecoach",
    name: "Life Coach",
    description: "Shred v7 · 45-min ADHD-fun circuits · Mon–Fri · hotel days Dec 3–20",
    icon: "🧭",
  },
  {
    id: REBUILD_PROGRAM_ID,
    type: "rebuild",
    name: "2027 Rebuild",
    description: "Q1 phase 1 · 30 min · Mon/Wed/Fri + optional cardio between · 4 weeks",
    icon: "🏗️",
  },
];

function toLocalDateString(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

// Helper to get current user ID.
// getSession() reads the locally stored session; getUser() would make a network
// request every time. Row-level security still checks the token on every query.
// With no signal an expired login can't refresh, so fall back to the last known user.
async function getUserId(): Promise<string | null> {
  const cached = cachedUserId();
  if (cached && isOffline()) return cached;

  const fromSession = supabase.auth.getSession().then(
    ({ data: { session } }) => session?.user.id ?? (hasStoredLogin() ? cached : null),
    () => cached
  );
  if (!cached) return fromSession;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const slow = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve(cached), 3000);
  });
  return Promise.race([fromSession, slow]).finally(() => clearTimeout(timer));
}

// ============================================
// COMPLETIONS - Synced to Supabase (per user)
// ============================================

const sendCompletion = (row: CompletionRow) => supabase.from("completions").upsert(row);

/** Send any check-offs still waiting on this device. */
export async function syncPendingCompletions(): Promise<void> {
  const userId = await getUserId();
  if (!userId) return;
  pruneSnapshots();
  await flushOutbox(userId, sendCompletion);
}

/** Saved on this device right away, then sent to the server in the background. */
export async function saveCompletion(
  exerciseId: string,
  date: string,
  completed: boolean,
  notes?: string,
  weight?: number,
  reps?: number,
  sets?: number
): Promise<void> {
  const userId = await getUserId();
  if (!userId) return;

  const row: CompletionRow = {
    id: `${userId}-${exerciseId}-${date}`,
    user_id: userId,
    exercise_id: exerciseId,
    date,
    completed,
    notes,
    weight,
    reps,
    sets,
    completed_at: completed ? new Date().toISOString() : null,
  };

  if (queueCompletion(row)) {
    void flushOutbox(userId, sendCompletion);
    return;
  }
  // This device can't store anything, so send it directly.
  const { error } = await runQuery(sendCompletion(row));
  if (error) console.error("Error saving completion:", error);
}

function toCompletion(c: CompletionRow): ExerciseCompletion {
  return {
    exerciseId: c.exercise_id,
    date: c.date,
    completed: c.completed,
    notes: c.notes ?? undefined,
    completedAt: c.completed_at ?? undefined,
    weight: c.weight ?? undefined,
    reps: c.reps ?? undefined,
    sets: c.sets ?? undefined,
  };
}

export async function getCompletion(exerciseId: string, date: string): Promise<ExerciseCompletion | undefined> {
  const userId = await getUserId();
  if (!userId) return undefined;

  const id = `${userId}-${exerciseId}-${date}`;
  const { data, error } = await supabase
    .from("completions")
    .select("*")
    .eq("id", id)
    .single();
  
  if (error || !data) return undefined;
  
  return {
    exerciseId: data.exercise_id,
    date: data.date,
    completed: data.completed,
    notes: data.notes,
    completedAt: data.completed_at,
    weight: data.weight,
    reps: data.reps,
    sets: data.sets,
  };
}

export async function getCompletionsByDate(date: string): Promise<ExerciseCompletion[]> {
  const userId = await getUserId();
  if (!userId) return [];

  const saved = readDay(userId, date);
  const isDay = (d: string) => d === date;
  // Taken before and after the request: a save may finish while it's in flight.
  const before = pendingRows(userId, isDay);
  const { data, error } = await runQuery(
    supabase.from("completions").select("*").eq("user_id", userId).eq("date", date),
    saved ? 4000 : undefined
  );
  if (error || !data) return (readDay(userId, date) ?? []).map(toCompletion);

  const rows = applyRows(applyRows(data, before), pendingRows(userId, isDay));
  writeDay(userId, date, rows);
  return rows.map(toCompletion);
}

/** Most recent weight logged for each exercise before `beforeDate`. */
export async function getLastLifts(exerciseIds: string[], beforeDate: string): Promise<Record<string, LiftLog>> {
  const userId = await getUserId();
  if (!userId || exerciseIds.length === 0) return {};

  const { data, error } = await runQuery(
    supabase
      .from("completions")
      .select("exercise_id, date, weight, reps, sets")
      .eq("user_id", userId)
      .in("exercise_id", exerciseIds)
      .lt("date", beforeDate)
      .gt("weight", 0)
      .order("date", { ascending: false })
      .limit(300),
    6000
  );
  if (error || !data) return readLiftLogs(userId);

  const logs: Record<string, LiftLog> = {};
  for (const r of data) {
    logs[r.exercise_id] ??= { date: r.date, weight: r.weight, reps: r.reps ?? undefined, sets: r.sets ?? undefined };
  }
  writeLiftLogs(userId, logs);
  return logs;
}

export async function deleteCompletion(exerciseId: string, date: string): Promise<void> {
  const userId = await getUserId();
  if (!userId) return;

  const id = `${userId}-${exerciseId}-${date}`;
  const { error } = await supabase
    .from("completions")
    .delete()
    .eq("id", id);
  forgetPending(userId, id);
  
  if (error) {
    console.error("Error deleting completion:", error);
  }
}

// Get all completions for progress tracking
export async function getAllCompletions(): Promise<ExerciseCompletion[]> {
  const userId = await getUserId();
  if (!userId) return [];

  const { data, error } = await supabase
    .from("completions")
    .select("*")
    .eq("user_id", userId)
    .eq("completed", true)
    .order("date", { ascending: false });
  
  if (error || !data) return [];
  
  return data.map((c) => ({
    exerciseId: c.exercise_id,
    date: c.date,
    completed: c.completed,
    notes: c.notes,
    completedAt: c.completed_at,
  }));
}

// Get completions by date range
export async function getCompletionsByDateRange(startDate: string, endDate: string): Promise<ExerciseCompletion[]> {
  const userId = await getUserId();
  if (!userId) return [];

  const inRange = (d: string) => d >= startDate && d <= endDate;
  const before = pendingRows(userId, inRange);
  const { data, error } = await runQuery(
    supabase
      .from("completions")
      .select("*")
      .eq("user_id", userId)
      .eq("completed", true)
      .gte("date", startDate)
      .lte("date", endDate)
      .order("date", { ascending: true }),
    6000
  );

  let rows: CompletionRow[] = [];
  if (!error && data) {
    rows = applyRows(applyRows(data, before), pendingRows(userId, inRange));
  } else {
    // No signal: use the days saved on this device (short ranges only).
    for (let d = startDate, i = 0; d <= endDate && i < 31; d = addDays(d, 1), i++) {
      rows.push(...(readDay(userId, d) ?? []));
    }
  }
  return rows.filter((r) => r.completed).map(toCompletion);
}

// ============================================
// SETTINGS - Synced to Supabase (per user)
// ============================================

// Program settings are read many times per screen (Schedule needs them for every
// day shown), so they are kept in memory briefly. Only these keys are cached; the
// short lifetime picks up changes made on another device.
const CACHED_SETTING_KEYS = [
  "activeProgram",
  "archived_programs",
  "custom_plans",
  "active_custom_plan_id",
  "custom_program",
  "custom_program_name",
  "customProgramStartDate",
  "gymProgramStartDate",
  "chachaProgramStartDate",
  "strongProgramStartDate",
  "lifeCoachProgramStartDate",
  "rebuildProgramStartDate",
  "adhdProgramStartDate",
];
const SETTING_CACHE_MS = 30_000;
const NO_ROW = "PGRST116"; // PostgREST: .single() matched nothing

const settingCache = new Map<string, { value: any; expires: number }>();
let settingsLoad: { userId: string; done: Promise<void> } | null = null;

function cacheSetting(id: string, value: any): void {
  settingCache.set(id, { value, expires: Date.now() + SETTING_CACHE_MS });
}

function readCachedSetting(id: string): { value: any } | undefined {
  const hit = settingCache.get(id);
  return hit && hit.expires > Date.now() ? hit : undefined;
}

/**
 * Load every cached program setting in one request. Concurrent callers share it.
 * With no signal, uses the copy saved on this device.
 */
async function loadProgramSettings(userId: string): Promise<void> {
  if (settingsLoad?.userId === userId) return settingsLoad.done;

  const run = async () => {
    const ids = CACHED_SETTING_KEYS.map((k) => `${userId}-${k}`);
    // A save that lands while this request is in flight is newer than its result.
    const before = new Map(ids.map((id) => [id, settingCache.get(id)]));
    const snapshot = readSettingsSnapshot(userId);
    const { data, error } = await runQuery(
      supabase.from("settings").select("id, value").in("id", ids),
      snapshot ? 4000 : undefined
    );
    let values: Record<string, unknown>;
    if (!error && data) {
      values = Object.fromEntries(data.map((row: { id: string; value: unknown }) => [row.id, row.value]));
      writeSettingsSnapshot(userId, values);
    } else if (snapshot) {
      values = snapshot;
    } else {
      return; // readSetting tries a single read
    }
    ids.forEach((id) => {
      if (settingCache.get(id) === before.get(id)) cacheSetting(id, values[id]);
    });
  };
  const load = { userId, done: run() };
  settingsLoad = load;
  try {
    await load.done;
  } finally {
    if (settingsLoad === load) settingsLoad = null;
  }
}

/**
 * Read one setting. `known` is false when it couldn't be read, so callers don't
 * mistake a failed request for "never set" and overwrite the saved value.
 */
async function readSetting(key: string): Promise<{ value: any; known: boolean }> {
  const userId = await getUserId();
  if (!userId) return { value: undefined, known: false };

  const id = `${userId}-${key}`;
  const cacheable = CACHED_SETTING_KEYS.includes(key);
  if (cacheable) {
    if (!readCachedSetting(id)) await loadProgramSettings(userId);
    const hit = readCachedSetting(id);
    if (hit) return { value: hit.value, known: true };
  }

  const { data, error } = await runQuery(supabase.from("settings").select("value").eq("id", id).single());
  if (error || !data) {
    const missing = error?.code === NO_ROW;
    if (cacheable && missing) cacheSetting(id, undefined);
    return { value: undefined, known: missing };
  }
  if (cacheable) cacheSetting(id, data.value);
  return { value: data.value, known: true };
}

export async function getSetting(key: string): Promise<any> {
  return (await readSetting(key)).value;
}

/** A program's saved start date. The first time, saves and returns the default. */
async function startDateOrDefault(key: string, fallback = toLocalDateString(new Date())): Promise<string> {
  const { value, known } = await readSetting(key);
  if (value) return value;
  if (known) await saveSetting(key, fallback);
  return fallback;
}

export async function saveSetting(key: string, value: any): Promise<void> {
  const userId = await getUserId();
  if (!userId) return;

  const id = `${userId}-${key}`;
  const cacheable = CACHED_SETTING_KEYS.includes(key);
  if (cacheable) cacheSetting(id, value);
  const { error } = await runQuery(supabase.from("settings").upsert({ id, user_id: userId, key, value }));

  if (error) {
    if (cacheable) settingCache.delete(id); // don't show a value that wasn't stored
    if (error.code !== NO_CONNECTION) console.error("Error saving setting:", error);
  } else if (cacheable) {
    writeSettingsSnapshot(userId, { ...readSettingsSnapshot(userId), [id]: value });
  }
}

// ============================================
// PREFERENCES & PROGRESS STATE - Synced to Supabase
// Stored in the generic settings table (no schema change needed).
// ============================================

const COMPLETION_SOUND_KEY = "completion_sound";
const SEEN_ACHIEVEMENTS_KEY = "seen_achievements";
const LAST_SEEN_LEVEL_KEY = "last_seen_level";

// Completion sound preference. Returns undefined when never set.
export async function getCompletionSoundSetting(): Promise<boolean | undefined> {
  const v = await getSetting(COMPLETION_SOUND_KEY);
  if (v === undefined || v === null) return undefined;
  return v === true || v === "true";
}

export async function setCompletionSoundSetting(enabled: boolean): Promise<void> {
  await saveSetting(COMPLETION_SOUND_KEY, enabled);
}

// Achievements already celebrated. Returns null when never set (first run).
export async function getSeenAchievements(): Promise<string[] | null> {
  const v = await getSetting(SEEN_ACHIEVEMENTS_KEY);
  if (v === undefined || v === null) return null;
  return Array.isArray(v) ? (v as string[]) : [];
}

export async function setSeenAchievements(ids: string[]): Promise<void> {
  await saveSetting(SEEN_ACHIEVEMENTS_KEY, ids);
}

// Highest level the user has already been congratulated for. null when unset.
export async function getLastSeenLevel(): Promise<number | null> {
  const v = await getSetting(LAST_SEEN_LEVEL_KEY);
  if (v === undefined || v === null) return null;
  return Number(v);
}

export async function setLastSeenLevel(level: number): Promise<void> {
  await saveSetting(LAST_SEEN_LEVEL_KEY, level);
}

// Habit Coach habits — stored in the generic settings table so they sync
// across devices. localStorage remains the offline-first source of truth; this
// is the cloud mirror. Returns null when never synced.
const USER_HABITS_KEY = "user_habits";

export async function getRemoteHabits(): Promise<unknown[] | null> {
  const v = await getSetting(USER_HABITS_KEY);
  if (v === undefined || v === null) return null;
  return Array.isArray(v) ? v : [];
}

export async function saveRemoteHabits(habits: unknown[]): Promise<void> {
  await saveSetting(USER_HABITS_KEY, habits);
}

// ============================================
// BLOCK TIMERS - Synced to Supabase (per user)
// ============================================

export async function saveBlockTimer(timer: BlockTimerState): Promise<void> {
  const userId = await getUserId();
  if (!userId) return;

  const id = `${userId}-${timer.blockId}-${timer.date}`;
  const { error } = await supabase
    .from("block_timers")
    .upsert({
      id,
      user_id: userId,
      block_id: timer.blockId,
      date: timer.date,
      elapsed_seconds: timer.elapsedSeconds,
      is_running: timer.isRunning,
      last_updated: timer.lastUpdated || new Date().toISOString(),
    });
  
  if (error) {
    console.error("Error saving block timer:", error);
  }
}

export async function getBlockTimer(blockId: string, date: string): Promise<BlockTimerState | undefined> {
  const userId = await getUserId();
  if (!userId) return undefined;

  const id = `${userId}-${blockId}-${date}`;
  const { data, error } = await supabase
    .from("block_timers")
    .select("*")
    .eq("id", id)
    .single();
  
  if (error || !data) return undefined;
  
  return {
    blockId: data.block_id,
    date: data.date,
    elapsedSeconds: data.elapsed_seconds,
    isRunning: data.is_running,
    lastUpdated: data.last_updated || new Date().toISOString(),
  };
}

export async function getBlockTimersByDate(date: string): Promise<BlockTimerState[]> {
  const userId = await getUserId();
  if (!userId) return [];

  const { data, error } = await supabase
    .from("block_timers")
    .select("*")
    .eq("user_id", userId)
    .eq("date", date);
  
  if (error || !data) return [];
  
  return data.map((t) => ({
    blockId: t.block_id,
    date: t.date,
    elapsedSeconds: t.elapsed_seconds,
    isRunning: t.is_running,
    lastUpdated: t.last_updated || new Date().toISOString(),
  }));
}

// ============================================
// WORKOUTS - Generated locally (no sync needed)
// ============================================

export async function saveWorkoutDay(workout: WorkoutDay): Promise<void> {
  // Workouts are generated, not stored - this is a no-op
  // Completions are what track progress
}

export async function pushToTomorrow(exerciseIds: string[]): Promise<void> {
  // This feature requires more complex logic with Supabase
  // For now, we'll skip this feature
  console.log("Push to tomorrow not yet implemented with Supabase");
}

// ============================================
// EXERCISES - Static data (no sync needed)
// ============================================

export async function getAllExercises(): Promise<Exercise[]> {
  const base = [
    ...allExercises,
    ...allGymExercises,
    ...allAdhdExercises,
    ...allChachaExercises,
    ...allStrongExercises,
    ...allLifeCoachExercises,
    ...allRebuildExercises,
  ];
  const customRows = await getCustomProgram();
  if (customRows) {
    const seen = new Set<string>();
    for (const r of customRows) {
      const ex = customRowToExercise(r, Number(r.week) || 1);
      if (!seen.has(ex.id)) {
        seen.add(ex.id);
        base.push(ex);
      }
    }
  }
  return base;
}

export async function getExerciseById(id: string): Promise<Exercise | undefined> {
  return (
    allExercises.find((ex) => ex.id === id) ||
    allGymExercises.find((ex) => ex.id === id) ||
    allAdhdExercises.find((ex) => ex.id === id) ||
    allChachaExercises.find((ex) => ex.id === id) ||
    allStrongExercises.find((ex) => ex.id === id) ||
    allLifeCoachExercises.find((ex) => ex.id === id) ||
    allRebuildExercises.find((ex) => ex.id === id)
  );
}

// ============================================
// UTILITIES
// ============================================

export function getTodayDateString(): string {
  return toLocalDateString(new Date());
}

export function formatTime(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}`;
}

export function getDayRotation(date?: string): 'A' | 'B' | 'C' {
  const targetDate = date ? new Date(date) : new Date();
  const startDate = new Date('2024-01-01');
  const daysSinceStart = Math.floor((targetDate.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24));
  const rotation = ['A', 'B', 'C'] as const;
  return rotation[daysSinceStart % 3];
}

// ============================================
// ACTIVE PROGRAM SELECTION
// ============================================

const ACTIVE_PROGRAM_KEY = "activeProgram";
const GYM_PROGRAM_START_DATE_KEY = "gymProgramStartDate";
const CHACHA_PROGRAM_START_DATE_KEY = "chachaProgramStartDate";
const STRONG_PROGRAM_START_DATE_KEY = "strongProgramStartDate";
const LIFE_COACH_PROGRAM_START_DATE_KEY = "lifeCoachProgramStartDate";
const REBUILD_PROGRAM_START_DATE_KEY = "rebuildProgramStartDate";
const ADHD_PROGRAM_START_DATE_KEY = "adhdProgramStartDate";
const CUSTOM_PROGRAM_KEY = "custom_program";
const CUSTOM_PROGRAM_NAME_KEY = "custom_program_name";
const CUSTOM_PROGRAM_START_DATE_KEY = "customProgramStartDate";

export async function getActiveProgram(): Promise<ProgramType> {
  const value = await getSetting(ACTIVE_PROGRAM_KEY);
  let resolved: ProgramType = "adhd";

  if (value === "gym" || value === "adhd" || value === "chacha" || value === "strong" || value === "lifecoach" || value === "rebuild") {
    resolved = value;
  } else if (value === "custom") {
    resolved = (await hasCustomProgram()) ? "custom" : "adhd";
  } else if (value === "running" || value === "rehab") {
    await saveSetting(ACTIVE_PROGRAM_KEY, "adhd");
    resolved = "adhd";
  }

  // Custom was removed — fall back.
  if (resolved === "custom" && !(await hasCustomProgram())) {
    resolved = "adhd";
  }

  // If the active program (or active custom plan) was archived, fall back to the first visible one.
  const available = await getAvailablePrograms();
  const activeCustomId = resolved === "custom" ? await getActiveCustomPlanId() : null;
  if (!available.some((p) => isProgramActive(p, resolved, activeCustomId))) {
    const fallback = available[0];
    if (!fallback) return resolved;
    await selectProgram(fallback);
    return fallback.type;
  }

  return resolved;
}

export async function setActiveProgram(programType: ProgramType): Promise<void> {
  await saveSetting(ACTIVE_PROGRAM_KEY, programType);
}

export async function getGymProgramStartDate(): Promise<string> {
  return startDateOrDefault(GYM_PROGRAM_START_DATE_KEY);
}

export async function setGymProgramStartDate(startDate: string): Promise<void> {
  await saveSetting(GYM_PROGRAM_START_DATE_KEY, startDate);
  await clearWorkoutCache();
}

export async function getChachaProgramStartDate(): Promise<string> {
  return startDateOrDefault(CHACHA_PROGRAM_START_DATE_KEY);
}

export async function setChachaProgramStartDate(startDate: string): Promise<void> {
  await saveSetting(CHACHA_PROGRAM_START_DATE_KEY, startDate);
  await clearWorkoutCache();
}

export async function getStrongProgramStartDate(): Promise<string> {
  return startDateOrDefault(STRONG_PROGRAM_START_DATE_KEY);
}

export async function setStrongProgramStartDate(startDate: string): Promise<void> {
  await saveSetting(STRONG_PROGRAM_START_DATE_KEY, startDate);
  await clearWorkoutCache();
}

export async function getAdhdProgramStartDate(): Promise<string> {
  return startDateOrDefault(ADHD_PROGRAM_START_DATE_KEY);
}

export async function setAdhdProgramStartDate(startDate: string): Promise<void> {
  await saveSetting(ADHD_PROGRAM_START_DATE_KEY, startDate);
  await clearWorkoutCache();
}

export function getGymDayForDate(dateIso: string): { isGymDay: boolean; day: GymDayRotation; dayName: string } {
  // Parse as local date to avoid timezone issues
  const parts = dateIso.split('-');
  const year = parseInt(parts[0], 10);
  const month = parseInt(parts[1], 10);
  const dayNum = parseInt(parts[2], 10);
  const date = new Date(year, month - 1, dayNum);
  const dayOfWeek = date.getDay(); // 0=Sun, 1=Mon, 2=Tue, 3=Wed, 4=Thu, 5=Fri, 6=Sat

  // Gym days: Monday=A, Wednesday=B, Friday=C
  if (dayOfWeek === 1) return { isGymDay: true, day: 'A', dayName: 'Monday' };
  if (dayOfWeek === 3) return { isGymDay: true, day: 'B', dayName: 'Wednesday' };
  if (dayOfWeek === 5) return { isGymDay: true, day: 'C', dayName: 'Friday' };
  
  return { isGymDay: false, day: 'A', dayName: '' };
}

export async function getGymWorkoutByDate(date: string): Promise<WorkoutDay | null> {
  const { isGymDay, day: dayRotation } = getGymDayForDate(date);
  
  // Return null for rest days (not Mon/Wed/Fri)
  if (!isGymDay) {
    return null;
  }
  
  const startDate = await getGymProgramStartDate();
  const blocks = getGymBlocksForDay(dayRotation);
  
  // Parse dates as local to avoid timezone issues
  const [y1, m1, d1] = date.split('-').map(Number);
  const [y2, m2, d2] = startDate.split('-').map(Number);
  const targetDate = new Date(y1, m1 - 1, d1);
  const start = new Date(y2, m2 - 1, d2);
  
  const gymMeta: ProgramMeta = {
    planId: GYM_PROGRAM_ID,
    startDate,
    week: Math.floor((targetDate.getTime() - start.getTime()) / (1000 * 60 * 60 * 24 * 7)) + 1,
    phase: "P1",
    phaseWeek: 1,
    day: dayRotation,
  };

  return {
    id: `gym-workout-${date}`,
    date,
    blocks,
    program: gymMeta,
  };
}

export function getChachaDayForDate(dateIso: string): {
  isTrainingDay: boolean;
  day: ChachaDayRotation;
  dayName: string;
  label: string;
} {
  const parts = dateIso.split("-");
  const year = parseInt(parts[0], 10);
  const month = parseInt(parts[1], 10);
  const dayNum = parseInt(parts[2], 10);
  const date = new Date(year, month - 1, dayNum);
  const dayOfWeek = date.getDay();

  if (dayOfWeek === 1) return { isTrainingDay: true, day: "A", dayName: "Monday", label: CHACHA_DAY_LABELS.A };
  if (dayOfWeek === 2) return { isTrainingDay: true, day: "B", dayName: "Tuesday", label: CHACHA_DAY_LABELS.B };
  if (dayOfWeek === 3) return { isTrainingDay: true, day: "C", dayName: "Wednesday", label: CHACHA_DAY_LABELS.C };
  if (dayOfWeek === 4) return { isTrainingDay: true, day: "D", dayName: "Thursday", label: CHACHA_DAY_LABELS.D };
  if (dayOfWeek === 5) return { isTrainingDay: true, day: "E", dayName: "Friday", label: CHACHA_DAY_LABELS.E };

  return { isTrainingDay: false, day: "A", dayName: "", label: "" };
}

export async function getChachaWorkoutByDate(date: string): Promise<WorkoutDay | null> {
  const { isTrainingDay, day: dayRotation } = getChachaDayForDate(date);
  if (!isTrainingDay) return null;

  const startDate = await getChachaProgramStartDate();
  const blocks = getChachaBlocksForDay(dayRotation);

  const [y1, m1, d1] = date.split("-").map(Number);
  const [y2, m2, d2] = startDate.split("-").map(Number);
  const targetDate = new Date(y1, m1 - 1, d1);
  const start = new Date(y2, m2 - 1, d2);

  const chachaMeta: ProgramMeta = {
    planId: CHACHA_PROGRAM_ID,
    startDate,
    week: Math.floor((targetDate.getTime() - start.getTime()) / (1000 * 60 * 60 * 24 * 7)) + 1,
    phase: "P1",
    phaseWeek: 1,
    day: dayRotation,
  };

  return {
    id: `chacha-workout-${date}`,
    date,
    blocks,
    program: chachaMeta,
  };
}

export function getStrongDayForDate(dateIso: string): {
  isTrainingDay: boolean;
  day: StrongDayRotation;
  dayName: string;
} {
  const parts = dateIso.split("-");
  const year = parseInt(parts[0], 10);
  const month = parseInt(parts[1], 10);
  const dayNum = parseInt(parts[2], 10);
  const date = new Date(year, month - 1, dayNum);
  const dayOfWeek = date.getDay();

  if (dayOfWeek === 1) return { isTrainingDay: true, day: "A", dayName: "Monday" };
  if (dayOfWeek === 2) return { isTrainingDay: true, day: "B", dayName: "Tuesday" };
  if (dayOfWeek === 3) return { isTrainingDay: true, day: "C", dayName: "Wednesday" };
  if (dayOfWeek === 4) return { isTrainingDay: true, day: "D", dayName: "Thursday" };
  if (dayOfWeek === 5) return { isTrainingDay: true, day: "E", dayName: "Friday" };

  return { isTrainingDay: false, day: "A", dayName: "" };
}

export async function getStrongWorkoutByDate(date: string): Promise<WorkoutDay | null> {
  const { isTrainingDay, day: dayRotation } = getStrongDayForDate(date);
  if (!isTrainingDay) return null;

  const startDate = await getStrongProgramStartDate();
  const blocks = getStrongBlocksForDay(dayRotation);

  const [y1, m1, d1] = date.split("-").map(Number);
  const [y2, m2, d2] = startDate.split("-").map(Number);
  const targetDate = new Date(y1, m1 - 1, d1);
  const start = new Date(y2, m2 - 1, d2);

  const strongMeta: ProgramMeta = {
    planId: STRONG_PROGRAM_ID,
    startDate,
    week: Math.floor((targetDate.getTime() - start.getTime()) / (1000 * 60 * 60 * 24 * 7)) + 1,
    phase: "P1",
    phaseWeek: 1,
    day: dayRotation,
  };

  return {
    id: `strong-workout-${date}`,
    date,
    blocks,
    program: strongMeta,
  };
}

export async function getLifeCoachProgramStartDate(): Promise<string> {
  return startDateOrDefault(LIFE_COACH_PROGRAM_START_DATE_KEY);
}

export async function setLifeCoachProgramStartDate(startDate: string): Promise<void> {
  await saveSetting(LIFE_COACH_PROGRAM_START_DATE_KEY, startDate);
  await clearWorkoutCache();
}

/**
 * Life Coach: Mon–Fri train A–E; during the trip window Mon–Fri use the
 * Hotel day (H) instead. Saturday and Sunday are rest.
 */
export function getLifeCoachDayForDate(dateIso: string): {
  isTrainingDay: boolean;
  day: LifeCoachDay;
  dayName: string;
  isTripDay: boolean;
} {
  const [y, m, d] = dateIso.split("-").map(Number);
  const dow = new Date(y, m - 1, d).getDay();
  const names = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  const gymDays: LifeCoachDay[] = ["A", "B", "C", "D", "E"];

  if (dow === 0 || dow === 6) return { isTrainingDay: false, day: "A", dayName: names[dow], isTripDay: false };

  const isTripDay = isLifeCoachTripDate(dateIso);
  return { isTrainingDay: true, day: isTripDay ? "H" : gymDays[dow - 1], dayName: names[dow], isTripDay };
}

export async function getLifeCoachWorkoutByDate(date: string): Promise<WorkoutDay | null> {
  const { isTrainingDay, day } = getLifeCoachDayForDate(date);
  if (!isTrainingDay) return null;

  const startDate = await getLifeCoachProgramStartDate();
  const [y1, m1, d1] = date.split("-").map(Number);
  const [y2, m2, d2] = startDate.split("-").map(Number);
  const targetDate = new Date(y1, m1 - 1, d1);
  const start = new Date(y2, m2 - 1, d2);

  const meta: ProgramMeta = {
    planId: LIFE_COACH_PROGRAM_ID,
    startDate,
    week: Math.max(1, Math.floor((targetDate.getTime() - start.getTime()) / (1000 * 60 * 60 * 24 * 7)) + 1),
    phase: "P1",
    phaseWeek: 1,
    day,
  };

  return {
    id: `lifecoach-workout-${date}`,
    date,
    blocks: getLifeCoachBlocksForDay(day),
    program: meta,
  };
}

export async function getRebuildProgramStartDate(): Promise<string> {
  // Selected before 2027 begins: week 1 is the first Monday of January.
  const today = toLocalDateString(new Date());
  return startDateOrDefault(
    REBUILD_PROGRAM_START_DATE_KEY,
    today < REBUILD_DEFAULT_START ? REBUILD_DEFAULT_START : today
  );
}

export async function setRebuildProgramStartDate(startDate: string): Promise<void> {
  await saveSetting(REBUILD_PROGRAM_START_DATE_KEY, startDate);
  await clearWorkoutCache();
}

/** 2027 Rebuild: Mon/Wed/Fri train A/B/C, Tue/Thu/Sat are optional cardio, Sunday is rest. */
export function getRebuildDayForDate(dateIso: string): RebuildDay | null {
  const [y, m, d] = dateIso.split("-").map(Number);
  const dow = new Date(y, m - 1, d).getDay();
  return dow === 0 ? null : REBUILD_WEEK_ORDER[dow - 1];
}

export async function getRebuildWorkoutByDate(date: string): Promise<WorkoutDay | null> {
  const day = getRebuildDayForDate(date);
  if (!day) return null;

  const startDate = await getRebuildProgramStartDate();
  const [y1, m1, d1] = date.split("-").map(Number);
  const [y2, m2, d2] = startDate.split("-").map(Number);
  // UTC keeps every day exactly 24h, so daylight saving can't shift the week.
  const days = (Date.UTC(y1, m1 - 1, d1) - Date.UTC(y2, m2 - 1, d2)) / (1000 * 60 * 60 * 24);
  const week = Math.min(Math.max(1, Math.floor(days / 7) + 1), REBUILD_TOTAL_WEEKS);

  return {
    id: `rebuild-workout-${date}`,
    date,
    blocks: getRebuildBlocks(week, day),
    program: { planId: REBUILD_PROGRAM_ID, startDate, week, phase: "P1", phaseWeek: week, day },
  };
}

export async function getAdhdWorkoutByDate(date: string): Promise<WorkoutDay> {
  const { isGymDay: isKneeDay, day: dayRotation } = getGymDayForDate(date);
  const startDate = await getAdhdProgramStartDate();
  const [y1, m1, d1] = date.split("-").map(Number);
  const [y2, m2, d2] = startDate.split("-").map(Number);
  const targetDate = new Date(y1, m1 - 1, d1);
  const start = new Date(y2, m2 - 1, d2);

  const programWeek =
    Math.floor((targetDate.getTime() - start.getTime()) / (1000 * 60 * 60 * 24 * 7)) + 1;
  const week = Math.max(1, programWeek);
  const phase = adhdPhaseForWeek(week);
  const blocks = getAdhdBlocksForWeekAndKneeDay(week, isKneeDay);

  const adhdMeta: ProgramMeta = {
    planId: ADHD_PROGRAM_ID,
    startDate,
    week,
    phase,
    phaseWeek: phase === "P1" ? week : phase === "P2" ? week - 4 : week - 8,
    day: dayRotation,
  };

  return {
    id: `adhd-workout-${date}`,
    date,
    blocks,
    program: adhdMeta,
  };
}

// ============================================
// CUSTOM PROGRAM - User-imported (JSON)
// ============================================
/** Id of the original single custom plan (migrated into the plan list). */
export const CUSTOM_PROGRAM_ID = "custom-program-v1";
const CUSTOM_PLANS_KEY = "custom_plans";
const ACTIVE_CUSTOM_PLAN_KEY = "active_custom_plan_id";

function isCustomPlan(p: unknown): p is CustomPlan {
  return (
    !!p &&
    typeof p === "object" &&
    typeof (p as CustomPlan).id === "string" &&
    Array.isArray((p as CustomPlan).rows) &&
    (p as CustomPlan).rows.length > 0
  );
}

/**
 * All saved custom plans, oldest first. On first use this migrates the old
 * single-plan settings (custom_program / custom_program_name /
 * customProgramStartDate) into the list. The old keys are left in place.
 */
export async function getCustomPlans(): Promise<CustomPlan[]> {
  const { value: stored, known } = await readSetting(CUSTOM_PLANS_KEY);
  if (Array.isArray(stored)) return stored.filter(isCustomPlan);
  if (!known) return []; // couldn't read: don't migrate over plans that may exist

  const legacyRows = await getSetting(CUSTOM_PROGRAM_KEY);
  if (!Array.isArray(legacyRows) || legacyRows.length === 0) return [];

  const legacy: CustomPlan = {
    id: CUSTOM_PROGRAM_ID,
    name: (await getSetting(CUSTOM_PROGRAM_NAME_KEY)) || "My Custom Program",
    rows: legacyRows as CustomProgramRow[],
    startDate: (await getSetting(CUSTOM_PROGRAM_START_DATE_KEY)) || toLocalDateString(new Date()),
    createdAt: new Date(0).toISOString(),
  };
  await saveSetting(CUSTOM_PLANS_KEY, [legacy]);
  return [legacy];
}

async function saveCustomPlans(plans: CustomPlan[]): Promise<void> {
  await saveSetting(CUSTOM_PLANS_KEY, plans);
}

export async function getActiveCustomPlanId(): Promise<string | null> {
  const plans = await getCustomPlans();
  if (plans.length === 0) return null;
  const id = await getSetting(ACTIVE_CUSTOM_PLAN_KEY);
  return plans.some((p) => p.id === id) ? (id as string) : plans[plans.length - 1].id;
}

export async function getActiveCustomPlan(): Promise<CustomPlan | null> {
  const plans = await getCustomPlans();
  const id = await getActiveCustomPlanId();
  return plans.find((p) => p.id === id) ?? null;
}

export async function setActiveCustomPlan(id: string): Promise<void> {
  await saveSetting(ACTIVE_CUSTOM_PLAN_KEY, id);
  await clearWorkoutCache();
}

/** Rows of the active custom plan. */
export async function getCustomProgram(): Promise<CustomProgramRow[] | null> {
  return (await getActiveCustomPlan())?.rows ?? null;
}

export async function hasCustomProgram(): Promise<boolean> {
  return (await getCustomPlans()).length > 0;
}

export async function getCustomProgramName(): Promise<string> {
  return (await getActiveCustomPlan())?.name || "My Custom Program";
}

/**
 * Create a NEW custom plan (existing plans are kept), make it the active plan,
 * and start week 1 today. Returns the new plan's id.
 */
export async function saveCustomProgram(rows: CustomProgramRow[], name?: string): Promise<string> {
  const plans = await getCustomPlans();
  const plan: CustomPlan = {
    id: `custom-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    name: name?.trim() || `My Custom Program ${plans.length + 1}`,
    rows,
    startDate: toLocalDateString(new Date()),
    createdAt: new Date().toISOString(),
  };
  await saveCustomPlans([...plans, plan]);
  await saveSetting(ACTIVE_CUSTOM_PLAN_KEY, plan.id);
  await clearWorkoutCache();
  return plan.id;
}

/** Permanently delete one custom plan. */
export async function deleteCustomPlan(id: string): Promise<void> {
  const plans = await getCustomPlans();
  const remaining = plans.filter((p) => p.id !== id);
  await saveCustomPlans(remaining);

  const archived = await getArchivedKeys();
  const key = customArchiveKey(id);
  if (archived.includes(key)) {
    await saveSetting(ARCHIVED_PROGRAMS_KEY, archived.filter((k) => k !== key));
  }

  if ((await getSetting(ACTIVE_CUSTOM_PLAN_KEY)) === id) {
    if (remaining.length > 0) {
      await saveSetting(ACTIVE_CUSTOM_PLAN_KEY, remaining[remaining.length - 1].id);
    } else if ((await getSetting(ACTIVE_PROGRAM_KEY)) === "custom") {
      const fallback = (await getAvailablePrograms())[0];
      if (fallback) await selectProgram(fallback);
    }
  }
  await clearWorkoutCache();
}

async function updateActiveCustomPlan(patch: Partial<CustomPlan>): Promise<void> {
  const plans = await getCustomPlans();
  const id = await getActiveCustomPlanId();
  if (!id) return;
  await saveCustomPlans(plans.map((p) => (p.id === id ? { ...p, ...patch } : p)));
}

export async function getCustomProgramStartDate(): Promise<string> {
  const plan = await getActiveCustomPlan();
  return plan?.startDate || toLocalDateString(new Date());
}

export async function setCustomProgramStartDate(startDate: string): Promise<void> {
  await updateActiveCustomPlan({ startDate });
  await clearWorkoutCache();
}

function customRowToExercise(row: CustomProgramRow, week: number): Exercise {
  const slug = (row.exerciseName || "move").toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 24);
  const embed = row.videoUrl ? normalizeYoutubeEmbedUrl(row.videoUrl) : undefined;
  return {
    id: row.exerciseId || `custom-w${week}-${row.day}-${slug}`,
    name: row.exerciseName || "Exercise",
    description: row.description || "",
    phase: Phase.PHASE_0,
    media: embed
      ? { type: "video", videoUrl: embed, alt: row.exerciseName || "Exercise" }
      : { type: "svg", alt: row.exerciseName || "Exercise" },
    prescription: {
      sets: row.sets,
      reps: row.reps,
      holdSeconds: row.holdSeconds,
      minutes: row.minutes,
      description: row.description || undefined,
    },
    instructions: row.description ? [row.description] : [],
    commonMistakes: [],
    stopConditions: [],
    category: row.blockName || "Custom",
  };
}

function buildCustomBlocks(rows: CustomProgramRow[], week: number, day: ExtendedDayRotation): ExerciseBlock[] {
  const dayRows = rows.filter((r) => String(r.day).toUpperCase() === day && Number(r.week) === week);
  if (dayRows.length === 0) return [];

  // Preserve block order as first seen in the import file.
  const order: string[] = [];
  const groups = new Map<string, CustomProgramRow[]>();
  for (const r of dayRows) {
    const name = r.blockName || "Workout";
    if (!groups.has(name)) {
      groups.set(name, []);
      order.push(name);
    }
    groups.get(name)!.push(r);
  }

  return order.map((name, i) => {
    const blockRows = groups.get(name)!;
    const exercises = blockRows.map((r) => customRowToExercise(r, week));
    const estMinutes = exercises.reduce((sum, ex) => {
      if (ex.prescription.minutes) return sum + ex.prescription.minutes;
      return sum + 2; // rough estimate per set-based move
    }, 0);
    return {
      id: `custom-w${week}-${day}-block${i}-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 16)}`,
      name,
      estimatedMinutes: Math.max(5, estMinutes),
      exercises,
    };
  });
}

const WEEKDAY_LETTERS = ["G", "A", "B", "C", "D", "E", "F"]; // indexed by Date.getDay(): 0=Sun
const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const LETTER_TO_SHORT: Record<string, string> = { A: "Mon", B: "Tue", C: "Wed", D: "Thu", E: "Fri", F: "Sat", G: "Sun" };

/**
 * Plans that only use days A–C keep the original Mon (A) / Wed (B) / Fri (C) schedule.
 * Plans that use any of D–G follow the importer's documented mapping: A = Mon … G = Sun.
 */
function customUsesFullWeek(rows: CustomProgramRow[]): boolean {
  return rows.some((r) => ["D", "E", "F", "G"].includes(String(r.day).toUpperCase()));
}

export function getCustomDayForDate(
  rows: CustomProgramRow[],
  dateIso: string
): { isTrainingDay: boolean; day: string; dayName: string } {
  const [y, m, d] = dateIso.split("-").map(Number);
  const dow = new Date(y, m - 1, d).getDay();

  if (!customUsesFullWeek(rows)) {
    const gym = getGymDayForDate(dateIso);
    return { isTrainingDay: gym.isGymDay, day: gym.day, dayName: gym.dayName };
  }

  const day = WEEKDAY_LETTERS[dow];
  const isTrainingDay = rows.some((r) => String(r.day).toUpperCase() === day);
  return { isTrainingDay, day, dayName: WEEKDAY_NAMES[dow] };
}

/** e.g. "Mon / Wed / Fri" or "Mon–Fri" style list of the days a custom plan trains. */
export function describeCustomSchedule(rows: CustomProgramRow[]): string {
  if (!customUsesFullWeek(rows)) return "Mon / Wed / Fri";
  const letters = Array.from(new Set(rows.map((r) => String(r.day).toUpperCase()))).sort();
  return letters.map((l) => LETTER_TO_SHORT[l] ?? l).join(" / ");
}

/** Weekdays (0=Sun … 6=Sat) the active custom plan trains. */
export async function getCustomTrainingWeekdays(): Promise<number[]> {
  const rows = await getCustomProgram();
  if (!rows) return [];
  // 2024-01-07 is a Sunday, so 07–13 covers one full week.
  return [0, 1, 2, 3, 4, 5, 6].filter(
    (dow) => getCustomDayForDate(rows, `2024-01-${String(7 + dow).padStart(2, "0")}`).isTrainingDay
  );
}

export async function getCustomWorkoutByDate(date: string): Promise<WorkoutDay | null> {
  const plan = await getActiveCustomPlan();
  if (!plan) return null;
  const rows = plan.rows;

  const { isTrainingDay, day: dayLetter } = getCustomDayForDate(rows, date);
  if (!isTrainingDay) return null;
  const day = dayLetter as ExtendedDayRotation;

  const startDate = await getCustomProgramStartDate();
  const [y1, m1, d1] = date.split("-").map(Number);
  const [y2, m2, d2] = startDate.split("-").map(Number);
  const targetDate = new Date(y1, m1 - 1, d1);
  const start = new Date(y2, m2 - 1, d2);

  const maxWeek = Math.max(1, ...rows.map((r) => Number(r.week) || 1));
  const rawWeek = Math.floor((targetDate.getTime() - start.getTime()) / (1000 * 60 * 60 * 24 * 7)) + 1;
  // Clamp into the program range; hold at the last week once finished.
  const week = Math.min(maxWeek, Math.max(1, rawWeek));

  const blocks = buildCustomBlocks(rows, week, day);
  if (blocks.length === 0) return null;

  const meta: ProgramMeta = {
    planId: plan.id,
    startDate,
    week,
    phase: "P1",
    phaseWeek: week,
    day,
  };

  return {
    // The original plan keeps its old workout ids so saved progress still matches.
    id: plan.id === CUSTOM_PROGRAM_ID ? `custom-workout-${date}` : `${plan.id}-workout-${date}`,
    date,
    blocks,
    program: meta,
  };
}

export async function getAllProgramInfos(): Promise<ProgramInfo[]> {
  const programs = [...AVAILABLE_PROGRAMS];
  for (const plan of await getCustomPlans()) {
    programs.push({
      id: plan.id,
      type: "custom",
      name: plan.name,
      description: `Your plan · ${describeCustomSchedule(plan.rows)}`,
      icon: "🗂️",
      customPlanId: plan.id,
    });
  }
  return programs;
}

const ARCHIVED_PROGRAMS_KEY = "archived_programs";

/** Archive entries are a built-in program type ("gym") or "custom:<planId>". */
function customArchiveKey(planId: string): string {
  return `custom:${planId}`;
}

function archiveKeyFor(program: ProgramInfo | ProgramType): string {
  if (typeof program === "string") return program;
  return program.type === "custom" && program.customPlanId
    ? customArchiveKey(program.customPlanId)
    : program.type;
}

async function getArchivedKeys(): Promise<string[]> {
  const v = await getSetting(ARCHIVED_PROGRAMS_KEY);
  if (!Array.isArray(v)) return [];
  // Before multiple plans existed, archiving the single custom plan stored "custom".
  return v
    .filter((k): k is string => typeof k === "string")
    .map((k) => (k === "custom" ? customArchiveKey(CUSTOM_PROGRAM_ID) : k));
}

/** Built-in program types that are archived (custom plans are tracked per plan). */
export async function getArchivedProgramTypes(): Promise<ProgramType[]> {
  const keys = await getArchivedKeys();
  return keys.filter((k): k is ProgramType => ["gym", "adhd", "chacha", "strong", "lifecoach", "rebuild"].includes(k));
}

export async function getAvailablePrograms(): Promise<ProgramInfo[]> {
  const all = await getAllProgramInfos();
  const archived = new Set(await getArchivedKeys());
  return all.filter((p) => !archived.has(archiveKeyFor(p)));
}

export async function getArchivedPrograms(): Promise<ProgramInfo[]> {
  const all = await getAllProgramInfos();
  const archived = new Set(await getArchivedKeys());
  return all.filter((p) => archived.has(archiveKeyFor(p)));
}

/** True when this card is the program (and, for custom, the plan) currently in use. */
export function isProgramActive(
  program: ProgramInfo,
  activeType: ProgramType,
  activeCustomPlanId: string | null
): boolean {
  if (program.type !== activeType) return false;
  return program.type !== "custom" || program.customPlanId === activeCustomPlanId;
}

/** Make a program card the active program (custom cards also pick that plan). */
export async function selectProgram(program: ProgramInfo): Promise<void> {
  if (program.type === "custom" && program.customPlanId) {
    await setActiveCustomPlan(program.customPlanId);
  }
  await setActiveProgram(program.type);
}

/** Hide a program from the main list. Keeps at least one program visible. */
export async function archiveProgram(
  program: ProgramInfo | ProgramType
): Promise<{ ok: boolean; error?: string }> {
  const key = archiveKeyFor(program);
  const available = await getAvailablePrograms();
  if (available.length <= 1 && available.some((p) => archiveKeyFor(p) === key)) {
    return { ok: false, error: "Keep at least one program on your main list." };
  }

  const archived = await getArchivedKeys();
  if (archived.includes(key)) return { ok: true };
  await saveSetting(ARCHIVED_PROGRAMS_KEY, [...archived, key]);

  // If we just hid the program in use, switch to the first visible one.
  const [activeType, activeCustomId] = [await getSetting(ACTIVE_PROGRAM_KEY), await getActiveCustomPlanId()];
  const wasActive = typeof program === "string"
    ? activeType === program
    : isProgramActive(program, activeType, activeCustomId);
  if (wasActive) {
    const remaining = await getAvailablePrograms();
    if (remaining.length > 0) await selectProgram(remaining[0]);
  }

  return { ok: true };
}

/** Restore a program to the main Programs screen. */
export async function unarchiveProgram(program: ProgramInfo | ProgramType): Promise<void> {
  const key = archiveKeyFor(program);
  const archived = await getArchivedKeys();
  await saveSetting(
    ARCHIVED_PROGRAMS_KEY,
    archived.filter((k) => k !== key)
  );
}

// ============================================
// YOUTUBE VIDEO SETTINGS
// ============================================

export async function getYouTubeVideo(): Promise<string | null> {
  return await getSetting("youtube_video_url");
}

export async function saveYouTubeVideo(url: string): Promise<void> {
  await saveSetting("youtube_video_url", url);
}

// ============================================
// CUSTOM EXERCISE VIDEOS - Per user overrides
// ============================================

export async function getCustomExerciseVideo(exerciseId: string): Promise<string | null> {
  return await getSetting(`exercise_video_${exerciseId}`);
}

export async function saveCustomExerciseVideo(exerciseId: string, videoUrl: string): Promise<void> {
  const userId = await getUserId();
  if (!userId) throw new Error("User not authenticated — cannot save video.");

  const key = `exercise_video_${exerciseId}`;
  const id = `${userId}-${key}`;
  const { error } = await supabase
    .from("settings")
    .upsert({ id, user_id: userId, key, value: videoUrl });

  if (error) throw error;
}

export async function deleteCustomExerciseVideo(exerciseId: string): Promise<void> {
  const userId = await getUserId();
  if (!userId) throw new Error("User not authenticated — cannot delete video.");
  
  const id = `${userId}-exercise_video_${exerciseId}`;
  const { error } = await supabase
    .from("settings")
    .delete()
    .eq("id", id);
  
  if (error) throw error;
}

// ============================================
// MASTER EXERCISE VIDEOS - Admin updates (for all users)
// ============================================

export async function getMasterExerciseVideo(exerciseId: string): Promise<string | null> {
  // Use getSetting with the master key — works correctly under RLS for the admin user.
  const value = await getSetting(`master_exercise_video_${exerciseId}`);
  return value ?? null;
}

export async function saveMasterExerciseVideo(exerciseId: string, videoUrl: string): Promise<void> {
  const userId = await getUserId();
  if (!userId) throw new Error("User not authenticated — cannot save master video.");

  const key = `master_exercise_video_${exerciseId}`;
  const id = `${userId}-${key}`;
  const { error } = await supabase
    .from("settings")
    .upsert({ id, user_id: userId, key, value: videoUrl });

  if (error) throw error;
}

export async function deleteMasterExerciseVideo(exerciseId: string): Promise<void> {
  const userId = await getUserId();
  if (!userId) throw new Error("User not authenticated — cannot delete master video.");

  const key = `master_exercise_video_${exerciseId}`;
  const id = `${userId}-${key}`;
  const { error } = await supabase
    .from("settings")
    .delete()
    .eq("id", id);

  if (error) throw error;
}

const CHACHA_EXERCISE_COUNT = 38;

export async function clearChachaVideoOverrides(): Promise<{ custom: number; master: number }> {
  let custom = 0;
  let master = 0;

  for (let i = 1; i <= CHACHA_EXERCISE_COUNT; i++) {
    const exerciseId = `chacha-${i}`;
    await deleteCustomExerciseVideo(exerciseId);
    custom++;
    await deleteMasterExerciseVideo(exerciseId);
    master++;
  }

  return { custom, master };
}

const CHACHA_VIDEO_SEED_VERSION_KEY = "chachaVideoSeedVersion";
const CHACHA_VIDEO_SEED_VERSION = "3";

/** One-time migration: clear stale Chacha video overrides when seed URLs update. */
export async function maybeMigrateChachaVideoSeedVersion(): Promise<void> {
  const stored = await getSetting(CHACHA_VIDEO_SEED_VERSION_KEY);
  const storedNum = stored != null ? Number(stored) : 0;
  if (storedNum >= Number(CHACHA_VIDEO_SEED_VERSION)) return;

  const active = await getActiveProgram();
  if (active !== "chacha") return;

  await clearChachaVideoOverrides();
  await saveSetting(CHACHA_VIDEO_SEED_VERSION_KEY, CHACHA_VIDEO_SEED_VERSION);
}

// Helper to get current user email
export async function getUserEmail(): Promise<string | null> {
  const { data: { session } } = await supabase.auth.getSession();
  return session?.user.email ?? null;
}

// ============================================
// OFFLINE CACHING - IndexedDB for local storage
// ============================================

interface CacheDB extends DBSchema {
  workouts: {
    key: string; // date string
    value: WorkoutDay;
  };
  exercises: {
    key: string; // exercise id
    value: Exercise;
  };
  programMeta: {
    key: string; // date string
    value: ProgramMeta;
  };
}

let cacheDB: IDBPDatabase<CacheDB> | null = null;

async function getCacheDB(): Promise<IDBPDatabase<CacheDB>> {
  if (cacheDB) return cacheDB;
  
  cacheDB = await openDB<CacheDB>('health-tracker-cache', 1, {
    upgrade(db) {
      if (!db.objectStoreNames.contains('workouts')) {
        db.createObjectStore('workouts');
      }
      if (!db.objectStoreNames.contains('exercises')) {
        db.createObjectStore('exercises');
      }
      if (!db.objectStoreNames.contains('programMeta')) {
        db.createObjectStore('programMeta');
      }
    },
  });
  
  return cacheDB;
}

export async function cacheWorkout(workout: WorkoutDay): Promise<void> {
  const db = await getCacheDB();
  await db.put('workouts', workout, workout.date);
}

export async function getCachedWorkout(date: string): Promise<WorkoutDay | undefined> {
  const db = await getCacheDB();
  return await db.get('workouts', date);
}

export async function cacheExercises(exercises: Exercise[]): Promise<void> {
  const db = await getCacheDB();
  const tx = db.transaction('exercises', 'readwrite');
  await Promise.all(exercises.map(ex => tx.store.put(ex, ex.id)));
  await tx.done;
}

export async function getCachedExercises(): Promise<Exercise[]> {
  const db = await getCacheDB();
  return await db.getAll('exercises');
}

export async function cacheProgramMeta(date: string, meta: ProgramMeta): Promise<void> {
  const db = await getCacheDB();
  await db.put('programMeta', meta, date);
}

export async function getCachedProgramMeta(date: string): Promise<ProgramMeta | undefined> {
  const db = await getCacheDB();
  return await db.get('programMeta', date);
}

// Clear workout cache when program start date changes
export async function clearWorkoutCache(): Promise<void> {
  try {
    const db = await getCacheDB();
    const tx = db.transaction('workouts', 'readwrite');
    await tx.store.clear();
    await tx.done;
    
    const metaTx = db.transaction('programMeta', 'readwrite');
    await metaTx.store.clear();
    await metaTx.done;
  } catch (error) {
    console.error("Error clearing cache:", error);
  }
}

// Legacy function - no longer needed with Supabase
export async function initDB(): Promise<void> {
  // Initialize cache DB
  await getCacheDB();
}
