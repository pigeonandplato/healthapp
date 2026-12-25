// 2027 Rebuild — "Gilly Q1 2027 Phase 1 - Every Other Day (30 min)".
// Source: lib/rebuild2027Plan.json (4 progressive weeks, 6 entries per week).
//
// Each week alternates training and optional cardio, starting Monday:
//   Mon A · Tue off-day cardio · Wed B · Thu off-day cardio · Fri C · Sat off-day cardio
// Sunday is rest. After week 4 the plan holds at week 4.

import type { Exercise, ExerciseBlock } from "./types";
import { toExercise, type PlanDay } from "./lifeCoachSeedData";
import plan from "./rebuild2027Plan.json";

export const REBUILD_PROGRAM_ID = "rebuild-2027-q1";
export const REBUILD_PLAN_NAME: string = plan.name;
export const REBUILD_MINIMUM_DAY: string = plan.minimumDay;
/** First Monday of 2027: the default week 1 when the user hasn't picked a date. */
export const REBUILD_DEFAULT_START = "2027-01-04";

/** A/B/C are the training days; D/E/F are the optional cardio days between them. */
export type RebuildDay = "A" | "B" | "C" | "D" | "E" | "F";

/** Plan order within a week, Monday to Saturday. */
export const REBUILD_WEEK_ORDER: RebuildDay[] = ["A", "D", "B", "E", "C", "F"];

const weeks = plan.weeks as Array<{ week: number; days: PlanDay[] }>;
export const REBUILD_TOTAL_WEEKS = weeks.length;

weeks.forEach((w) => {
  if (w.days.length !== REBUILD_WEEK_ORDER.length) {
    throw new Error(`2027 Rebuild week ${w.week} should have ${REBUILD_WEEK_ORDER.length} days`);
  }
});

/** "w3-a-db" → "rebuild-a-db", so weight history carries across weeks. */
const stableId = (id: string) => `rebuild-${id.replace(/^w\d+-/, "")}`;

/**
 * Cardio days list a walk plus a ride marked "(instead)". Doing either one is the
 * whole workout, so fold the pair into one item with a single check-off.
 */
function mergeAlternatives(exercises: PlanDay["blocks"][number]["exercises"]) {
  const merged: typeof exercises = [];
  for (const ex of exercises) {
    const main = merged[merged.length - 1];
    if (main && /\(instead\)$/i.test(ex.name)) {
      const alternative = ex.name.replace(/\s*\(instead\)$/i, "");
      merged[merged.length - 1] = {
        ...main,
        name: `${main.name} or ${alternative}`,
        description: `Pick one. ${main.name}: ${main.description}. ${alternative}: ${ex.description}.`,
      };
    } else {
      merged.push(ex);
    }
  }
  return merged;
}

function buildBlocks(day: RebuildDay, planDay: PlanDay): ExerciseBlock[] {
  return planDay.blocks.map((block, index) => {
    const exercises = mergeAlternatives(block.exercises).map((ex) => toExercise({ ...ex, id: stableId(ex.id) }, ""));
    // Block names carry their timing, e.g. "2. Push · rest 60s · 11 min".
    const minutes = block.name.match(/(\d+)\s*min\b/i)?.[1];
    return {
      id: `rebuild-${day.toLowerCase()}-block-${index}`,
      name: block.name,
      estimatedMinutes: minutes ? Number(minutes) : exercises.length * 3,
      exercises,
    };
  });
}

const blocksByWeek: Array<Record<RebuildDay, ExerciseBlock[]>> = weeks.map(
  (w) =>
    Object.fromEntries(REBUILD_WEEK_ORDER.map((day, i) => [day, buildBlocks(day, w.days[i])])) as Record<
      RebuildDay,
      ExerciseBlock[]
    >
);

const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** e.g. "Monday · Upper + Shoulder Fix + Grip (30 min)" */
export const REBUILD_DAY_LABELS = Object.fromEntries(
  REBUILD_WEEK_ORDER.map((day, i) => [
    day,
    `${WEEKDAYS[i]} · ${weeks[0].days[i].day.replace(/^(Day [A-C]|Off Day)\s*-\s*/i, "")}`,
  ])
) as Record<RebuildDay, string>;

/** The plan's "minimum day": warm-up + block 2. Cardio days are already optional. */
export function getRebuildMinimumBlocks(day: string, blocks: ExerciseBlock[]): ExerciseBlock[] | null {
  return ["A", "B", "C"].includes(day) ? blocks.slice(0, 2) : null;
}

/** Week is 1-based and clamped to the plan's length. */
export function getRebuildBlocks(week: number, day: RebuildDay): ExerciseBlock[] {
  const index = Math.min(Math.max(week, 1), REBUILD_TOTAL_WEEKS) - 1;
  return JSON.parse(JSON.stringify(blocksByWeek[index][day])) as ExerciseBlock[];
}

/** One entry per movement (ids repeat across weeks). */
export const allRebuildExercises: Exercise[] = Array.from(
  new Map(
    blocksByWeek
      .flatMap((w) => Object.values(w).flat())
      .flatMap((b) => b.exercises)
      .map((ex) => [ex.id, ex] as const)
  ).values()
);
