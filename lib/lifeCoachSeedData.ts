// Life Coach — "Gilly Upper/Lower Shred v7 (45-min, ADHD-fun)".
// Source: lib/lifeCoachPlan.json.
//
// How the plan's days are scheduled:
// - A–E run Monday–Friday (A = Upper 1, B = Lower 1, C = Cardio + core,
//   D = Upper 2, E = Lower 2). Saturday and Sunday are rest.
// - F ("Weekly fun accessory", optional) is not its own day. The plan says to
//   do it only when a gym day finishes 3+ min early, so it is appended to each
//   A–E day as an optional block, just before "Minimum day".
// - H ("Hotel / India trip") replaces the Monday–Friday workout during the trip
//   window below.

import type { Exercise, ExerciseBlock, ExerciseMedia } from "./types";
import plan from "./lifeCoachPlan.json";

export const LIFE_COACH_PROGRAM_ID = "life-coach-v7";

export type LifeCoachGymDay = "A" | "B" | "C" | "D" | "E";
export type LifeCoachDay = LifeCoachGymDay | "H";

/** India trip (inclusive). Mon–Fri inside this window use the Hotel day. */
export const LIFE_COACH_TRIP = { start: "2026-12-03", end: "2026-12-20" } as const;

const DEFAULT_STOP: string[] = [
  "Sharp or shooting pain in knee, back, or wrist",
  "Pain above 3/10 in the knee, or pain that lingers or worsens the next day",
  "Numbness, tingling, or loss of strength (including pinky / ulnar side)",
];

type PlanExercise = {
  id: string;
  name: string;
  sets?: number;
  reps?: number;
  holdSeconds?: number;
  minutes?: number;
  description?: string;
  videoUrl?: string;
};

type PlanBlock = { name: string; exercises: PlanExercise[] };
export type PlanDay = { day: string; blocks: PlanBlock[] };

function yt(videoId: string, alt: string): ExerciseMedia {
  return { type: "video", videoUrl: `https://www.youtube.com/embed/${videoId}`, alt };
}

function youtubeId(url?: string): string | undefined {
  if (!url) return undefined;
  return url.match(/(?:v=|youtu\.be\/|embed\/)([a-zA-Z0-9_-]{11})/)?.[1];
}

function prescriptionText(ex: PlanExercise): string {
  const parts: string[] = [];
  if (ex.sets && ex.reps) parts.push(`${ex.sets} × ${ex.reps}`);
  else if (ex.sets && ex.holdSeconds) parts.push(`${ex.sets} × ${ex.holdSeconds}s`);
  else if (ex.minutes) parts.push(`${ex.minutes} min`);
  if (ex.description) parts.push(ex.description);
  return parts.join(" · ") || "As prescribed";
}

export function toExercise(ex: PlanExercise, idPrefix: string): Exercise {
  const videoId = youtubeId(ex.videoUrl);
  const instructions = ex.description
    ? ex.description
        .split(/(?<=\.)\s+/)
        .map((line) => line.trim())
        .filter(Boolean)
    : [`Perform ${ex.name} with control.`, "Keep pain at 0–3/10. Back off if it climbs."];

  return {
    id: `${idPrefix}${ex.id}`,
    name: ex.name,
    description: ex.description || ex.name,
    phase: 0,
    media: videoId ? yt(videoId, ex.name) : { type: "svg", alt: ex.name },
    prescription: {
      sets: ex.sets,
      reps: ex.reps,
      holdSeconds: ex.holdSeconds,
      minutes: ex.minutes,
      description: prescriptionText(ex),
    },
    instructions,
    commonMistakes: [
      "Rushing the reps instead of controlling the lowering",
      "Adding load before the movement feels stable",
    ],
    stopConditions: DEFAULT_STOP,
    category: ex.minutes && !ex.sets ? "Cardio" : "Strength",
  };
}

function estimateMinutes(block: PlanBlock, exercises: Exercise[]): number {
  // Prefer the plan's own "(12 min)" style timing in the block name.
  const fromName = block.name.match(/\((?:~)?(\d+)\s*min\)/i)?.[1];
  if (fromName) return Number(fromName);
  return exercises.reduce((sum, ex) => {
    if (ex.prescription.minutes) return sum + ex.prescription.minutes;
    if (ex.prescription.sets) return sum + ex.prescription.sets * 3;
    return sum + 1;
  }, 0);
}

function buildBlocks(day: string, blocks: PlanBlock[]): ExerciseBlock[] {
  const key = day.toLowerCase();
  return blocks.map((block, index) => {
    const exercises = block.exercises.map((ex) => toExercise(ex, "lifecoach-"));
    return {
      id: `lifecoach-${key}-block-${index}`,
      name: block.name,
      estimatedMinutes: estimateMinutes(block, exercises),
      exercises,
    };
  });
}

const planDays = (plan.weeks[0]?.days ?? []) as PlanDay[];
const dayFor = (letter: string): PlanDay => {
  const found = planDays.find((d) => d.day.trim().toUpperCase().startsWith(letter));
  if (!found) throw new Error(`Life Coach plan is missing day ${letter}`);
  return found;
};

/** "A - Upper 1 (45 min)" → "Upper 1 (45 min)" */
const dayTitle = (letter: string) => dayFor(letter).day.replace(/^[A-Z]\s*[-:–]\s*/i, "").trim();

/** The optional F accessory, given day-specific ids so each day tracks its own check-off. */
function funAccessoryBlock(day: LifeCoachGymDay): ExerciseBlock {
  const f = dayFor("F");
  const source = f.blocks[0];
  const exercises = source.exercises.map((ex) => toExercise(ex, `lifecoach-${day.toLowerCase()}-`));
  return {
    id: `lifecoach-${day.toLowerCase()}-fun-accessory`,
    name: "Optional: weekly fun accessory (3 min)",
    description: source.name,
    estimatedMinutes: 3,
    exercises,
  };
}

function buildGymDay(day: LifeCoachGymDay): ExerciseBlock[] {
  const blocks = buildBlocks(day, dayFor(day).blocks);
  const minIndex = blocks.findIndex((b) => /^minimum day/i.test(b.name));
  const insertAt = minIndex === -1 ? blocks.length : minIndex;
  return [...blocks.slice(0, insertAt), funAccessoryBlock(day), ...blocks.slice(insertAt)];
}

export const lifeCoachProgramBlocks: Record<LifeCoachDay, ExerciseBlock[]> = {
  A: buildGymDay("A"),
  B: buildGymDay("B"),
  C: buildGymDay("C"),
  D: buildGymDay("D"),
  E: buildGymDay("E"),
  H: buildBlocks("H", dayFor("H").blocks),
};

export const LIFE_COACH_DAY_LABELS: Record<LifeCoachDay, string> = {
  A: `Monday · ${dayTitle("A")}`,
  B: `Tuesday · ${dayTitle("B")}`,
  C: `Wednesday · ${dayTitle("C")}`,
  D: `Thursday · ${dayTitle("D")}`,
  E: `Friday · ${dayTitle("E")}`,
  H: dayTitle("H"),
};

export const LIFE_COACH_PLAN_NAME: string = plan.name;

export function isLifeCoachTripDate(dateIso: string): boolean {
  return dateIso >= LIFE_COACH_TRIP.start && dateIso <= LIFE_COACH_TRIP.end;
}

export function getLifeCoachBlocksForDay(day: LifeCoachDay): ExerciseBlock[] {
  return JSON.parse(JSON.stringify(lifeCoachProgramBlocks[day])) as ExerciseBlock[];
}

export const allLifeCoachExercises: Exercise[] = [];
{
  const seen = new Set<string>();
  Object.values(lifeCoachProgramBlocks).forEach((dayBlocks) =>
    dayBlocks.forEach((block) =>
      block.exercises.forEach((ex) => {
        if (!seen.has(ex.id)) {
          seen.add(ex.id);
          allLifeCoachExercises.push(ex);
        }
      })
    )
  );
}
