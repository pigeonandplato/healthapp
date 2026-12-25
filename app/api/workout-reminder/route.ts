import type { NextRequest } from "next/server";

// Calendar file with a repeating workout reminder. Served from a URL because phones
// open a text/calendar link straight in their calendar app, which then alerts even
// when this app is closed. Holds no personal data.

const DAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

export function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  const time = params.get("time") ?? "";
  const from = params.get("from") ?? "";
  const weekdays = [...new Set((params.get("days") ?? "").split(",").filter(Boolean).map(Number))].sort();

  const valid =
    /^([01]\d|2[0-3]):[0-5]\d$/.test(time) &&
    /^\d{4}-\d{2}-\d{2}$/.test(from) &&
    !Number.isNaN(Date.parse(from)) &&
    weekdays.length > 0 &&
    weekdays.every((d) => Number.isInteger(d) && d >= 0 && d <= 6);
  if (!valid) return new Response("Invalid reminder", { status: 400 });

  // The first event must fall on one of the chosen days.
  const first = new Date(`${from}T00:00:00Z`);
  while (!weekdays.includes(first.getUTCDay())) first.setUTCDate(first.getUTCDate() + 1);
  const date = first.toISOString().slice(0, 10).replaceAll("-", "");
  const stamp = new Date().toISOString().replace(/[-:]|\.\d+/g, "");

  const calendar = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Health Tracker//Workout Reminder//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    "BEGIN:VEVENT",
    "UID:workout-reminder@health-tracker",
    `DTSTAMP:${stamp}`,
    // No time zone: the reminder follows the phone's local time.
    `DTSTART:${date}T${time.replace(":", "")}00`,
    "DURATION:PT30M",
    `RRULE:FREQ=WEEKLY;BYDAY=${weekdays.map((d) => DAYS[d]).join(",")}`,
    "SUMMARY:💪 Workout: just press Start",
    "DESCRIPTION:Low energy? Do the short version. It still counts.",
    `URL:${request.nextUrl.origin}/today`,
    "BEGIN:VALARM",
    "TRIGGER:-PT10M",
    "ACTION:DISPLAY",
    "DESCRIPTION:Workout in 10 minutes",
    "END:VALARM",
    "BEGIN:VALARM",
    "TRIGGER:PT0M",
    "ACTION:DISPLAY",
    "DESCRIPTION:Workout time. Just press Start.",
    "END:VALARM",
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ].join("\r\n");

  return new Response(calendar, {
    headers: {
      "Content-Type": "text/calendar; charset=utf-8",
      "Content-Disposition": 'inline; filename="workout-reminder.ics"',
      "Cache-Control": "no-store",
    },
  });
}
