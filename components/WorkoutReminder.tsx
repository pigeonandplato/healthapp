"use client";

import { useEffect, useState } from "react";
import { getActiveProgram, getCustomTrainingWeekdays, getRebuildProgramStartDate } from "@/lib/db";
import { toLocalDateString } from "@/lib/dates";
import { getGoalWeekdays } from "@/lib/workoutNavigation";

const TIME_KEY = "workoutReminderTime";
const NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export default function WorkoutReminder() {
  const [time, setTime] = useState("07:00");
  const [plan, setPlan] = useState<{ days: number[]; from: string } | null>(null);

  useEffect(() => {
    async function load() {
      const program = await getActiveProgram();
      const days = program === "custom" ? await getCustomTrainingWeekdays() : getGoalWeekdays(program);
      const today = toLocalDateString(new Date());
      const start = program === "rebuild" ? await getRebuildProgramStartDate() : today;
      setTime(localStorage.getItem(TIME_KEY) ?? "07:00");
      setPlan({ days, from: start > today ? start : today });
    }
    load().catch(console.error);
  }, []);

  if (!plan) return <div className="h-24 rounded-xl bg-[#F0E9CE] dark:bg-[#2C2622] animate-pulse" />;

  const href = `/api/workout-reminder?time=${time}&days=${plan.days.join(",")}&from=${plan.from}`;
  return (
    <div className="space-y-4">
      <label className="flex items-center justify-between gap-3 text-sm font-medium text-[#1B1714] dark:text-white">
        {plan.days.map((d) => NAMES[d]).join(" · ")}
        <input
          type="time"
          value={time}
          onChange={(e) => {
            if (!e.target.value) return;
            setTime(e.target.value);
            localStorage.setItem(TIME_KEY, e.target.value);
          }}
          className="!py-2 !px-3 rounded-lg bg-[#F6F3E9] dark:bg-[#2C2622] border border-[#F0E9CE] dark:border-[#3D3730]"
        />
      </label>
      <a
        href={href}
        className="block w-full py-3 rounded-xl bg-[#79A98C] text-white text-center font-semibold active:scale-[0.98] transition-transform"
      >
        📅 Add to my calendar
      </a>
      <p className="text-xs text-[#8A7F78]">
        Alerts you 10 minutes before and at start time. To change the time later, delete the old event first.
      </p>
    </div>
  );
}
