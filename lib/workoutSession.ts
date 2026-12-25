// Logic for the guided workout player: the list of steps, rest times, and the
// saved session that lets you pick up where you left off.

import type { Exercise, ExerciseBlock, WorkoutDay } from "./types";

export type WorkoutStep = {
  exercise: Exercise;
  block: ExerciseBlock;
  sets: number;
  restSeconds: number;
};

export type WorkoutTimer = {
  kind: "rest" | "hold" | "minutes";
  endsAt: number; // epoch ms, so it stays right if the app is in the background
  totalSeconds: number;
};

export type WorkoutSession = {
  workoutId: string;
  quick: boolean;
  setsDone: Record<string, number>;
  skipped: string[];
  weight: Record<string, number>;
  reps: Record<string, number>;
  currentId: string | null;
  timer: WorkoutTimer | null;
  updatedAt: number;
};

const DEFAULT_REST = 45;

/** The plan's own "rest 60s" when given; otherwise none for warm-ups and timed cardio. */
export function restSecondsFor(block: ExerciseBlock, exercise: Exercise): number {
  const fromPlan = block.name.match(/rest\s*(\d+)\s*s/i)?.[1];
  if (fromPlan) return Number(fromPlan);
  const { sets, minutes } = exercise.prescription;
  if (minutes || !sets || sets < 2) return 0;
  return /warm|mobility|stretch|cool/i.test(block.name) ? 0 : DEFAULT_REST;
}

export function buildSteps(blocks: ExerciseBlock[]): WorkoutStep[] {
  return blocks
    .filter((block) => !/^minimum day/i.test(block.name)) // repeats moves from the other blocks
    .flatMap((block) =>
      block.exercises
        .filter((ex) => ex.category !== "Guidance")
        .map((exercise) => ({
          exercise,
          block,
          sets: Math.max(1, exercise.prescription.sets ?? 1),
          restSeconds: restSecondsFor(block, exercise),
        }))
    );
}

export function isStepDone(step: WorkoutStep, session: WorkoutSession): boolean {
  return (session.setsDone[step.exercise.id] ?? 0) >= step.sets;
}

/** Next step still to do, looking forward from `fromId` and then wrapping round. */
export function nextStep(steps: WorkoutStep[], session: WorkoutSession, fromId: string | null): WorkoutStep | null {
  const start = steps.findIndex((s) => s.exercise.id === fromId) + 1;
  const ordered = [...steps.slice(start), ...steps.slice(0, start)];
  return ordered.find((s) => !isStepDone(s, session) && !session.skipped.includes(s.exercise.id)) ?? null;
}

const LOADED =
  /\b(db|dumbbell|barbell|cable|kettlebell|kb|machine|smith|pulldown|leg press|leg curl|leg extension|tke|row|hip thrust|calf raise|deadlift|rdl|squat|curl|fly|lunge)\b/i;

/** Moves where logging a weight makes sense by default. Others can add one. */
export const usesWeight = (exercise: Exercise) => !!exercise.prescription.sets && LOADED.test(exercise.name);

// ---------- Saved session ----------

const PREFIX = "workoutSession:";

export function newSession(workout: WorkoutDay, quick: boolean): WorkoutSession {
  return {
    workoutId: workout.id,
    quick,
    setsDone: {},
    skipped: [],
    weight: {},
    reps: {},
    currentId: null,
    timer: null,
    updatedAt: Date.now(),
  };
}

export function loadSession(workoutId: string): WorkoutSession | null {
  try {
    return JSON.parse(localStorage.getItem(PREFIX + workoutId) ?? "null");
  } catch {
    return null;
  }
}

export function saveSession(session: WorkoutSession): void {
  try {
    localStorage.setItem(PREFIX + session.workoutId, JSON.stringify({ ...session, updatedAt: Date.now() }));
    // Forget sessions older than a week.
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(PREFIX)) continue;
      const other = loadSession(key.slice(PREFIX.length));
      if (!other || Date.now() - other.updatedAt > 7 * 86_400_000) localStorage.removeItem(key);
    }
  } catch {
    // Storage blocked: the workout still runs, it just can't be resumed.
  }
}

/**
 * Line a saved session up with what is actually checked off, which may have
 * changed in the list view or on another device.
 */
export function reconcile(session: WorkoutSession, steps: WorkoutStep[], completedIds: Set<string>): WorkoutSession {
  const setsDone = { ...session.setsDone };
  for (const { exercise, sets } of steps) {
    if (completedIds.has(exercise.id)) setsDone[exercise.id] = sets;
    else if ((setsDone[exercise.id] ?? 0) >= sets) setsDone[exercise.id] = 0;
  }
  const timer = session.timer && session.timer.endsAt > Date.now() ? session.timer : null;
  const next = { ...session, setsDone, timer };
  const current = steps.find((s) => s.exercise.id === session.currentId);
  if (current && !isStepDone(current, next)) return next;
  return { ...next, currentId: nextStep(steps, next, session.currentId)?.exercise.id ?? null };
}
