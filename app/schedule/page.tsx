"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import type { Exercise, ProgramType, WorkoutDay } from "@/lib/types";
import {
  getActiveProgram,
  getAdhdWorkoutByDate,
  getChachaWorkoutByDate,
  getCustomWorkoutByDate,
  getGymWorkoutByDate,
  getLifeCoachWorkoutByDate,
  getRebuildWorkoutByDate,
  getStrongWorkoutByDate,
} from "@/lib/db";
import { addDays, dateOnOrBeforeWeekday, parseLocalDate, toLocalDateString } from "@/lib/dates";
import { CHACHA_DAY_LABELS } from "@/lib/chachaSeedData";
import { STRONG_DAY_LABELS } from "@/lib/strongMusclesSeedData";
import { LIFE_COACH_DAY_LABELS } from "@/lib/lifeCoachSeedData";
import { REBUILD_DAY_LABELS } from "@/lib/rebuild2027SeedData";

const WORKOUT_LOADERS: Record<ProgramType, (date: string) => Promise<WorkoutDay | null | undefined>> = {
  adhd: getAdhdWorkoutByDate,
  gym: getGymWorkoutByDate,
  chacha: getChachaWorkoutByDate,
  strong: getStrongWorkoutByDate,
  lifecoach: getLifeCoachWorkoutByDate,
  rebuild: getRebuildWorkoutByDate,
  custom: getCustomWorkoutByDate,
};

const DAY_LABELS: Partial<Record<ProgramType, Record<string, string>>> = {
  gym: { A: "Chest", B: "Back + biceps", C: "Shoulders + legs" },
  chacha: CHACHA_DAY_LABELS,
  strong: STRONG_DAY_LABELS,
  lifecoach: LIFE_COACH_DAY_LABELS,
  rebuild: REBUILD_DAY_LABELS,
};

const WEEKS_PER_PAGE = 4;

type ScheduleDay = { date: string; workout: WorkoutDay | null };

const formatDay = (date: string, options: Intl.DateTimeFormatOptions) =>
  parseLocalDate(date).toLocaleDateString("en-US", options);

function dayTitle(program: ProgramType, workout: WorkoutDay): string {
  const label = DAY_LABELS[program]?.[workout.program?.day ?? ""];
  // Labels read "Monday · Legs"; the row already shows the weekday.
  // It also shows the real minutes, so drop a rounded "(30 min)".
  return label
    ? label
        .replace(/^[A-Z][a-z]+day · /, "")
        .replace(/,?\s*\d+ min\)/, ")")
        .replace(/\s*\(\)/, "")
    : "Workout";
}

function formatPrescription({ prescription: p }: Exercise): string {
  if (p.minutes) return `${p.minutes} min`;
  const amount = p.holdSeconds ? `${p.holdSeconds}s` : p.reps ? String(p.reps) : "";
  if (p.sets && amount) return `${p.sets} × ${amount}`;
  return amount || (p.sets ? `${p.sets} sets` : (p.description ?? ""));
}

export default function SchedulePage() {
  const [program, setProgram] = useState<ProgramType>("adhd");
  const [days, setDays] = useState<ScheduleDay[] | null>(null);
  const [weekCount, setWeekCount] = useState(WEEKS_PER_PAGE);
  const [openDay, setOpenDay] = useState<string | null>(null);
  const today = toLocalDateString(new Date());

  useEffect(() => {
    let cancelled = false;
    async function load() {
      const active = await getActiveProgram();
      const loadDay = WORKOUT_LOADERS[active];
      const thisMonday = dateOnOrBeforeWeekday(toLocalDateString(new Date()), 1);
      // A plan that hasn't begun yet is listed from its first week.
      const planStart = (await loadDay(thisMonday))?.program?.startDate;
      const first = planStart && planStart > thisMonday ? dateOnOrBeforeWeekday(planStart, 1) : thisMonday;
      const next = await Promise.all(
        Array.from({ length: weekCount * 7 }, async (_, i) => {
          const date = addDays(first, i);
          return { date, workout: (await loadDay(date)) ?? null };
        })
      );
      if (cancelled) return;
      setProgram(active);
      setDays(next);
    }
    load().catch((error) => {
      console.error("Failed to load schedule:", error);
      if (!cancelled) setDays([]);
    });
    return () => {
      cancelled = true;
    };
  }, [weekCount]);

  const weeks = Array.from({ length: Math.ceil((days?.length ?? 0) / 7) }, (_, i) => days!.slice(i * 7, i * 7 + 7));

  return (
    <div className="min-h-screen bg-[#F6F3E9] dark:bg-black">
      <main className="max-w-2xl mx-auto px-4 pt-5 pb-24">
        <h1 className="text-3xl font-bold text-[#1B1714] dark:text-white mb-5">Schedule</h1>

        {!days && <div className="h-96 rounded-2xl bg-[#F0E9CE] dark:bg-[#2C2622] animate-pulse" />}
        {days?.length === 0 && <p className="text-[#8A7F78]">Couldn&apos;t load the schedule. Try again in a moment.</p>}

        <div className="space-y-6">
          {weeks.map((week) => {
            const number = week.find((d) => d.workout?.program)?.workout?.program?.week;
            return (
              <section key={week[0].date}>
                <h2 className="flex items-baseline justify-between mb-2 px-1">
                  <span className="text-lg font-bold text-[#1B1714] dark:text-white">
                    {number ? `Week ${number}` : "Week"}
                  </span>
                  <span className="text-sm text-[#8A7F78]">
                    {formatDay(week[0].date, { month: "short", day: "numeric" })} –{" "}
                    {formatDay(week[6].date, { month: "short", day: "numeric" })}
                  </span>
                </h2>
                <ul className="rounded-2xl overflow-hidden bg-white dark:bg-[#1B1714] border border-[#F0E9CE] dark:border-[#3D3730] divide-y divide-[#F0E9CE] dark:divide-[#3D3730]">
                  {week.map(({ date, workout }) => (
                    <DayRow
                      key={date}
                      date={date}
                      workout={workout}
                      title={workout ? dayTitle(program, workout) : "Rest"}
                      isToday={date === today}
                      isPast={date < today}
                      open={openDay === date}
                      onToggle={() => setOpenDay(openDay === date ? null : date)}
                    />
                  ))}
                </ul>
              </section>
            );
          })}
        </div>

        {!!days?.length && weekCount < 12 && (
          <button
            type="button"
            onClick={() => setWeekCount(weekCount + WEEKS_PER_PAGE)}
            className="w-full mt-6 py-3.5 font-semibold text-[#79A98C]"
          >
            Show more weeks
          </button>
        )}
      </main>
    </div>
  );
}

function DayRow({
  date,
  workout,
  title,
  isToday,
  isPast,
  open,
  onToggle,
}: {
  date: string;
  workout: WorkoutDay | null;
  title: string;
  isToday: boolean;
  isPast: boolean;
  open: boolean;
  onToggle: () => void;
}) {
  const minutes = workout?.blocks.reduce((sum, b) => sum + b.estimatedMinutes, 0) ?? 0;
  const exercises = workout?.blocks.flatMap((b) => b.exercises).filter((ex) => ex.category !== "Guidance") ?? [];

  return (
    <li className={isToday ? "bg-[#79A98C]/10" : ""}>
      <button
        type="button"
        onClick={onToggle}
        disabled={!workout}
        aria-expanded={workout ? open : undefined}
        className={`w-full flex items-center gap-4 px-4 py-3.5 text-left ${isPast ? "opacity-50" : ""}`}
      >
        <span className="w-10 text-center flex-shrink-0">
          <span className="block text-xs font-semibold text-[#8A7F78]">{formatDay(date, { weekday: "short" })}</span>
          <span className="block text-xl font-bold text-[#1B1714] dark:text-white">
            {parseLocalDate(date).getDate()}
          </span>
        </span>
        <span className="flex-1 min-w-0">
          {isToday && <span className="block text-xs font-bold text-[#3E7E57] dark:text-[#9DC1A5]">Today</span>}
          <span className={workout ? "font-semibold text-[#1B1714] dark:text-white" : "text-[#8A7F78]"}>{title}</span>
        </span>
        {workout && <span className="text-sm text-[#8A7F78] whitespace-nowrap">{minutes} min</span>}
      </button>
      {open && workout && (
        <div className="px-4 pb-4">
          <ul className="space-y-1.5 mb-3">
            {exercises.map((ex) => (
              <li key={ex.id} className="flex justify-between gap-3 text-sm text-[#3D3730] dark:text-[#D4CFC9]">
                <span>{ex.name}</span>
                <span className="text-[#8A7F78] whitespace-nowrap">{formatPrescription(ex)}</span>
              </li>
            ))}
          </ul>
          <Link href={`/today?date=${date}`} className="block py-2 text-sm font-semibold text-[#79A98C]">
            Open this day →
          </Link>
        </div>
      )}
    </li>
  );
}
