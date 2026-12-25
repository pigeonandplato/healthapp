"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import type { ExerciseBlock, WorkoutDay } from "@/lib/types";
import {
  getCompletionsByDate,
  getCustomExerciseVideo,
  getLastLifts,
  getMasterExerciseVideo,
  saveCompletion,
} from "@/lib/db";
import type { LiftLog } from "@/lib/offline";
import {
  buildSteps,
  isStepDone,
  loadSession,
  newSession,
  nextStep,
  reconcile,
  saveSession,
  usesWeight,
  type WorkoutSession,
  type WorkoutStep,
  type WorkoutTimer,
} from "@/lib/workoutSession";
import { triggerCompletion } from "@/utils/haptics";
import { isTimerMuted, setTimerMuted, timerAlert, unlockSound } from "@/utils/workoutSound";

interface WorkoutPlayerProps {
  workout: WorkoutDay;
  /** Blocks for a low-energy day, when the plan has one. */
  quickBlocks: ExerciseBlock[] | null;
  quick: boolean;
  onClose: () => void;
}

const clock = (seconds: number) =>
  seconds >= 60 ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}` : String(seconds);

const minutesOf = (blocks: ExerciseBlock[]) => blocks.reduce((sum, b) => sum + b.estimatedMinutes, 0);

/** Keep the screen on while the player is open. The lock drops when the app is hidden, so ask again. */
function useWakeLock() {
  useEffect(() => {
    let lock: WakeLockSentinel | null = null;
    let closed = false;
    const request = async () => {
      if (document.visibilityState !== "visible" || !("wakeLock" in navigator)) return;
      try {
        const next = await navigator.wakeLock.request("screen");
        if (closed) void next.release();
        else lock = next;
      } catch {
        // Refused, for example in low-power mode.
      }
    };
    void request();
    document.addEventListener("visibilitychange", request);
    return () => {
      closed = true;
      document.removeEventListener("visibilitychange", request);
      void lock?.release();
    };
  }, []);
}

export default function WorkoutPlayer({ workout, quickBlocks, quick, onClose }: WorkoutPlayerProps) {
  const [session, setSession] = useState<WorkoutSession | null>(null);
  const [lastLifts, setLastLifts] = useState<Record<string, LiftLog>>({});
  const [now, setNow] = useState(() => Date.now());
  const [timeUp, setTimeUp] = useState(false); // the hold or cardio timer just finished
  const [muted, setMuted] = useState(isTimerMuted);

  useWakeLock();

  const isQuick = session?.quick ?? quick;
  const steps = useMemo(
    () => buildSteps(isQuick && quickBlocks ? quickBlocks : workout.blocks),
    [isQuick, quickBlocks, workout.blocks]
  );

  // Start, or pick up where the last session stopped.
  useEffect(() => {
    let active = true;
    const allSteps = buildSteps(workout.blocks);
    getCompletionsByDate(workout.date).then((rows) => {
      if (!active) return;
      const saved = loadSession(workout.id) ?? newSession(workout, quick);
      const scope = buildSteps(quick && quickBlocks ? quickBlocks : workout.blocks);
      const done = new Set(rows.filter((r) => r.completed).map((r) => r.exerciseId));
      const logged = rows.filter((r) => r.weight);
      setSession(
        reconcile(
          {
            ...saved,
            quick,
            weight: { ...Object.fromEntries(logged.map((r) => [r.exerciseId, r.weight!])), ...saved.weight },
          },
          scope,
          done
        )
      );
    });
    getLastLifts(allSteps.map((s) => s.exercise.id), workout.date).then((logs) => active && setLastLifts(logs));
    return () => {
      active = false;
    };
    // The player is mounted once per workout.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (session) saveSession(session);
  }, [session]);

  // Stop the page behind from scrolling.
  useEffect(() => {
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previous;
    };
  }, []);

  const timer = session?.timer ?? null;
  const endsAt = timer?.endsAt;
  const timerKind = timer?.kind;
  useEffect(() => {
    if (!endsAt) return;
    const tick = () => {
      setNow(Date.now());
      if (Date.now() < endsAt) return;
      clearInterval(id);
      timerAlert();
      if (timerKind !== "rest") setTimeUp(true);
      setSession((s) => (s?.timer?.endsAt === endsAt ? { ...s, timer: null } : s));
    };
    const id = setInterval(tick, 250);
    return () => clearInterval(id);
  }, [endsAt, timerKind]);

  const update = useCallback((patch: Partial<WorkoutSession>) => {
    unlockSound();
    setSession((s) => (s ? { ...s, ...patch } : s));
  }, []);

  const startTimer = (kind: WorkoutTimer["kind"], seconds: number) => {
    setNow(Date.now());
    setTimeUp(false);
    update({ timer: { kind, endsAt: Date.now() + seconds * 1000, totalSeconds: seconds } });
  };

  const toggleMute = () => {
    unlockSound();
    setTimerMuted(!muted);
    setMuted(!muted);
  };

  if (!session) return createPortal(<Shell />, document.body);

  const current = steps.find((s) => s.exercise.id === session.currentId) ?? null;
  const doneCount = steps.filter((s) => isStepDone(s, session)).length;
  const secondsLeft = timer ? Math.max(0, Math.ceil((timer.endsAt - now) / 1000)) : 0;

  const weightFor = (id: string) => session.weight[id] ?? lastLifts[id]?.weight;
  const repsFor = (step: WorkoutStep) => session.reps[step.exercise.id] ?? step.exercise.prescription.reps;

  const finishSet = (step: WorkoutStep) => {
    const id = step.exercise.id;
    const count = (session.setsDone[id] ?? 0) + 1;
    const next = { ...session, setsDone: { ...session.setsDone, [id]: count } };
    const stepDone = count >= step.sets;
    if (stepDone) {
      void saveCompletion(id, workout.date, true, undefined, weightFor(id), repsFor(step), step.sets);
    }
    triggerCompletion();
    setTimeUp(false);
    setNow(Date.now());
    const upcoming = stepDone ? nextStep(steps, next, id) : step;
    update({
      setsDone: next.setsDone,
      currentId: upcoming?.exercise.id ?? null,
      timer:
        upcoming && step.restSeconds > 0
          ? { kind: "rest", endsAt: Date.now() + step.restSeconds * 1000, totalSeconds: step.restSeconds }
          : null,
    });
  };

  const undoSet = (step: WorkoutStep) => {
    const id = step.exercise.id;
    if (isStepDone(step, session)) void saveCompletion(id, workout.date, false);
    setTimeUp(false);
    update({ setsDone: { ...session.setsDone, [id]: Math.max(0, (session.setsDone[id] ?? 0) - 1) }, timer: null });
  };

  const goTo = (step: WorkoutStep | null) => {
    setTimeUp(false);
    update({ currentId: step?.exercise.id ?? null, timer: null });
  };

  const skip = (step: WorkoutStep) => {
    const next = { ...session, skipped: [...session.skipped, step.exercise.id] };
    setTimeUp(false);
    update({
      skipped: next.skipped,
      currentId: nextStep(steps, next, step.exercise.id)?.exercise.id ?? null,
      timer: null,
    });
  };

  const header = (
    <div className="px-4 pt-[max(12px,env(safe-area-inset-top))] pb-3">
      <div className="flex items-center justify-between mb-3">
        <button type="button" onClick={onClose} className="py-2 pr-4 text-sm font-semibold text-[#8A7F78]">
          ✕ Close
        </button>
        <span className="text-sm font-bold text-[#1B1714] dark:text-white">
          {doneCount} of {steps.length} done
        </span>
        <button
          type="button"
          onClick={toggleMute}
          aria-pressed={!muted}
          aria-label={muted ? "Turn timer sound on" : "Turn timer sound off"}
          className="py-2 pl-4 text-xl"
        >
          {muted ? "🔕" : "🔔"}
        </button>
      </div>
      <div className="flex gap-1.5">
        {steps.map((s) => (
          <span
            key={s.exercise.id}
            className={`h-1.5 flex-1 rounded-full ${
              isStepDone(s, session)
                ? "bg-[#3E7E57]"
                : s === current
                  ? "bg-[#9DC1A5]"
                  : "bg-[#F0E9CE] dark:bg-[#3D3730]"
            }`}
          />
        ))}
      </div>
    </div>
  );

  // ---------- Finished ----------
  if (!current) {
    const skipped = steps.filter((s) => !isStepDone(s, session));
    const fullSteps = buildSteps(workout.blocks);
    const extraMinutes = minutesOf(workout.blocks) - minutesOf(quickBlocks ?? workout.blocks);
    return createPortal(
      <Shell header={header}>
        <div className="flex-1 flex flex-col items-center justify-center text-center px-6">
          <div className="text-7xl mb-4">{doneCount > 0 ? "🎉" : "👋"}</div>
          <h2 className="text-3xl font-black text-[#1B1714] dark:text-white mb-2">
            {doneCount === 0 ? "Nothing done yet" : session.quick ? "Minimum day done" : "Workout done"}
          </h2>
          <p className="text-[#8A7F78]">
            {doneCount === 0
              ? "One exercise is enough to count."
              : session.quick
                ? "You showed up on a hard day. It counts."
                : `${doneCount} of ${steps.length} exercises. Nice work.`}
          </p>
        </div>
        <Footer>
          <BigButton onClick={onClose}>Finish</BigButton>
          {skipped.length > 0 && (
            <TextButton
              onClick={() => update({ skipped: [], currentId: skipped[0].exercise.id })}
            >
              Go back to {skipped.length} skipped
            </TextButton>
          )}
          {session.quick && skipped.length === 0 && (
            <TextButton
              onClick={() =>
                update({ quick: false, currentId: nextStep(fullSteps, session, null)?.exercise.id ?? null })
              }
            >
              Feeling good? Do the rest (~{extraMinutes} min)
            </TextButton>
          )}
        </Footer>
      </Shell>,
      document.body
    );
  }

  const { exercise, block, sets } = current;
  const setsDone = Math.min(session.setsDone[exercise.id] ?? 0, sets);
  const done = isStepDone(current, session);
  const { reps, holdSeconds, minutes } = exercise.prescription;
  const target = minutes
    ? `${minutes} min`
    : holdSeconds
      ? `${holdSeconds} sec hold`
      : reps
        ? `${repsFor(current)} reps`
        : "";

  // ---------- Resting ----------
  if (timer?.kind === "rest") {
    return createPortal(
      <Shell header={header}>
        <div className="flex-1 flex flex-col items-center justify-center text-center px-6">
          <p className="text-lg font-bold text-[#79A98C] mb-1">Rest</p>
          <p role="timer" className="text-8xl font-black tabular-nums text-[#1B1714] dark:text-white">
            {clock(secondsLeft)}
          </p>
          <TimerBar left={secondsLeft} total={timer.totalSeconds} />
          <div className="mt-8">
            <p className="text-sm text-[#8A7F78]">Next</p>
            <p className="text-2xl font-black text-[#1B1714] dark:text-white">{exercise.name}</p>
            <p className="text-[#8A7F78] mt-1">
              {sets > 1 && `Set ${setsDone + 1} of ${sets} · `}
              {target}
            </p>
          </div>
        </div>
        <Footer>
          <BigButton onClick={() => update({ timer: null })}>I&apos;m ready</BigButton>
          <TextButton
            onClick={() =>
              update({ timer: { ...timer, endsAt: timer.endsAt + 15_000, totalSeconds: timer.totalSeconds + 15 } })
            }
          >
            + 15 seconds
          </TextButton>
        </Footer>
      </Shell>,
      document.body
    );
  }

  // ---------- Exercise ----------
  const timedSeconds = minutes ? minutes * 60 : holdSeconds;
  const index = steps.indexOf(current);
  const last = lastLifts[exercise.id];

  return createPortal(
    <Shell header={header}>
      <div className="flex-1 overflow-y-auto px-5 pb-4">
        <p className="text-sm text-[#8A7F78] mt-2">{block.name}</p>
        <h2 className="text-3xl font-black leading-tight text-[#1B1714] dark:text-white mt-1">{exercise.name}</h2>
        {exercise.description && exercise.description !== exercise.name && (
          <p className="text-lg text-[#3D3730] dark:text-[#D4CFC9] mt-2">{exercise.description}</p>
        )}

        <div className="my-6 text-center">
          <p className="text-lg font-bold text-[#79A98C]">
            {done ? "Done ✓" : sets > 1 ? `Set ${setsDone + 1} of ${sets}` : timeUp ? "Time's up" : " "}
          </p>
          <p role={timer ? "timer" : undefined} className="text-6xl font-black tabular-nums text-[#1B1714] dark:text-white">
            {timer ? clock(secondsLeft) : timeUp ? "✓" : target}
          </p>
          {timer && <TimerBar left={secondsLeft} total={timer.totalSeconds} />}
        </div>

        {reps && !minutes && !holdSeconds && (
          <LiftInputs
            key={exercise.id}
            showWeight={usesWeight(exercise) || !!last}
            weight={weightFor(exercise.id)}
            reps={repsFor(current)}
            last={last}
            onWeight={(w) => update({ weight: { ...session.weight, [exercise.id]: w } })}
            onReps={(r) => update({ reps: { ...session.reps, [exercise.id]: r } })}
          />
        )}

        <HowTo key={`how-${exercise.id}`} step={current} />
      </div>

      <Footer>
        {done ? (
          <BigButton onClick={() => goTo(nextStep(steps, session, exercise.id))}>Next →</BigButton>
        ) : timedSeconds && !timer && !timeUp ? (
          <BigButton onClick={() => startTimer(minutes ? "minutes" : "hold", timedSeconds)}>
            Start {minutes ? `${minutes} min` : `${holdSeconds}s`} timer
          </BigButton>
        ) : (
          <BigButton onClick={() => finishSet(current)}>{sets > 1 ? `Set ${setsDone + 1} done ✓` : "Done ✓"}</BigButton>
        )}
        {!done && timedSeconds && (
          <TextButton
            onClick={() =>
              !timer && !timeUp ? finishSet(current) : startTimer(minutes ? "minutes" : "hold", timedSeconds)
            }
          >
            {!timer && !timeUp ? "Mark done without timer" : minutes ? "Restart timer" : "Restart timer (other side)"}
          </TextButton>
        )}
        <div className="flex">
          <TextButton disabled={index === 0} onClick={() => goTo(steps[index - 1])}>
            ← Back
          </TextButton>
          {setsDone > 0 && <TextButton onClick={() => undoSet(current)}>Undo set</TextButton>}
          {!done && <TextButton onClick={() => skip(current)}>Skip →</TextButton>}
        </div>
      </Footer>
    </Shell>,
    document.body
  );
}

function Shell({ header, children }: { header?: React.ReactNode; children?: React.ReactNode }) {
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Workout"
      className="fixed inset-0 z-[60] bg-[#F6F3E9] dark:bg-black flex flex-col"
    >
      <div className="flex-1 min-h-0 w-full max-w-lg mx-auto flex flex-col">
        {header}
        {children}
      </div>
    </div>
  );
}

function Footer({ children }: { children: React.ReactNode }) {
  return <div className="px-4 pt-3 pb-[max(12px,env(safe-area-inset-bottom))]">{children}</div>;
}

// Screens change under your thumb, so a double tap must not press the next button too.
let lastBigTap = 0;

function BigButton({ onClick, children }: { onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={() => {
        const tappedAt = Date.now();
        if (tappedAt - lastBigTap < 600) return;
        lastBigTap = tappedAt;
        onClick();
      }}
      className="w-full py-5 rounded-2xl bg-[#3E7E57] text-white text-xl font-black active:scale-[0.98] transition-transform"
    >
      {children}
    </button>
  );
}

function TextButton({
  onClick,
  disabled,
  children,
}: {
  onClick: () => void;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="w-full py-3.5 text-base font-semibold text-[#8A7F78] disabled:opacity-30"
    >
      {children}
    </button>
  );
}

function TimerBar({ left, total }: { left: number; total: number }) {
  return (
    <div className="w-full max-w-xs mx-auto h-2 mt-4 rounded-full bg-[#F0E9CE] dark:bg-[#3D3730] overflow-hidden">
      <div
        className="h-full rounded-full bg-[#79A98C] transition-[width] duration-300 ease-linear"
        style={{ width: `${total > 0 ? Math.min(100, (left / total) * 100) : 0}%` }}
      />
    </div>
  );
}

function LiftInputs({
  showWeight,
  weight,
  reps,
  last,
  onWeight,
  onReps,
}: {
  showWeight: boolean;
  weight?: number;
  reps?: number;
  last?: LiftLog;
  onWeight: (value: number) => void;
  onReps: (value: number) => void;
}) {
  const [opened, setOpened] = useState(false);
  if (!showWeight && !opened && !weight) {
    return (
      <div className="mb-4">
        <TextButton onClick={() => setOpened(true)}>+ Add weight</TextButton>
      </div>
    );
  }
  return (
    <div className="mb-5">
      <div className="grid grid-cols-2 gap-3">
        <Stepper label="Weight (lb)" value={weight} step={5} onChange={onWeight} />
        <Stepper label="Reps" value={reps} step={1} onChange={onReps} />
      </div>
      <p className="text-center text-sm text-[#8A7F78] mt-2">
        {last ? `Last time: ${last.weight} lb${last.reps ? ` × ${last.reps}` : ""}` : "No weight logged yet"}
      </p>
    </div>
  );
}

function Stepper({
  label,
  value,
  step,
  onChange,
}: {
  label: string;
  value?: number;
  step: number;
  onChange: (value: number) => void;
}) {
  const button = "w-11 h-14 text-2xl font-bold text-[#79A98C]";
  return (
    <div className="rounded-2xl bg-white dark:bg-[#1B1714] border border-[#F0E9CE] dark:border-[#3D3730] pt-2">
      <p className="text-center text-xs font-semibold text-[#8A7F78]">{label}</p>
      <div className="flex items-center">
        <button
          type="button"
          aria-label={`Less ${label}`}
          className={button}
          onClick={() => onChange(Math.max(0, (value ?? 0) - step))}
        >
          −
        </button>
        <input
          type="number"
          inputMode="decimal"
          min={0}
          aria-label={label}
          value={value ?? ""}
          placeholder="–"
          onFocus={(e) => e.target.select()}
          onChange={(e) => onChange(Math.max(0, Number(e.target.value) || 0))}
          className="flex-1 min-w-0 !p-0 !border-0 !bg-transparent text-center text-2xl font-black text-[#1B1714] dark:text-white"
        />
        <button type="button" aria-label={`More ${label}`} className={button} onClick={() => onChange((value ?? 0) + step)}>
          +
        </button>
      </div>
    </div>
  );
}

/** Closed by default so there is only one thing to look at. The video loads on tap. */
function HowTo({ step }: { step: WorkoutStep }) {
  const { exercise } = step;
  const [open, setOpen] = useState(false);
  const [video, setVideo] = useState<string | null>(null);

  const toggle = async () => {
    setOpen(!open);
    if (open || video) return;
    const own = await getCustomExerciseVideo(exercise.id).catch(() => null);
    const shared = own ?? (await getMasterExerciseVideo(exercise.id).catch(() => null));
    setVideo(shared ?? (exercise.media.type === "video" ? (exercise.media.videoUrl ?? null) : null));
  };

  return (
    <div>
      <button
        type="button"
        onClick={toggle}
        aria-expanded={open}
        className="w-full py-3 text-sm font-semibold text-[#79A98C]"
      >
        {open ? "Hide how-to" : "How to do it + video"}
      </button>
      {open && (
        <div className="space-y-3">
          {video && (
            <div className="aspect-video rounded-2xl overflow-hidden bg-black">
              <iframe
                src={video}
                title={`${exercise.name} video`}
                className="w-full h-full"
                allow="accelerometer; encrypted-media; gyroscope; picture-in-picture"
                allowFullScreen
              />
            </div>
          )}
          {exercise.stopConditions.length > 0 && (
            <p className="text-sm text-[#8A7F78]">🛑 Stop if: {exercise.stopConditions.join(" · ")}</p>
          )}
        </div>
      )}
    </div>
  );
}
