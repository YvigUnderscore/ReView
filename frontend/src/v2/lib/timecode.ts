// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * SMPTE timecode of a frame index, and back. Pure: no clock, no media element.
 *
 * Labels count frames at the **nominal** rate (30 for 29.97, 24 for 23.976): a timecode is a frame address, not a clock
 * reading. Deriving the seconds from real time and the frames from the nominal rate (the former player helper) made 29.97
 * jump at every minute.
 *
 * Drop-frame (SMPTE 12M) exists only for the 29.97 and 59.94 families: it skips the first 2 (or 4) labels of every minute
 * except each tenth, so the label stays in step with the wall clock. It is written with `;` before the frames.
 */

export interface TimecodeOptions {
  /** Drop-frame labels; ignored on a rate that has no drop-frame form. */
  dropFrame?: boolean;
}

const HOURS_PER_DAY = 24;

/** Nominal (counting) rate: 30 for 29.97, never below 1. */
function nominalRate(fps: number): number {
  return Number.isFinite(fps) && fps > 0 ? Math.max(1, Math.round(fps)) : 1;
}

/** True for the NTSC families (30000/1001 and 60000/1001, or their usual 29.97 / 59.94 spellings). */
export function isDropFrameRate(fps: number): boolean {
  return [30, 60].some((base) => Math.abs(fps - (base * 1000) / 1001) < 0.005);
}

/** Labels skipped at each non-tenth minute: 2 at 29.97, 4 at 59.94. */
function droppedPerMinute(base: number): number {
  return base / 15;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** Timecode label of a frame index (rounded, clamped to zero, wrapping after 24 hours). */
export function framesToTimecode(frame: number, fps: number, options: TimecodeOptions = {}): string {
  const base = nominalRate(fps);
  const dropFrame = Boolean(options.dropFrame) && isDropFrameRate(fps);
  let f = Math.max(0, Math.round(frame));

  if (dropFrame) {
    const drop = droppedPerMinute(base);
    const perMinute = base * 60 - drop;
    const perTenMinutes = base * 600 - drop * 9;
    f %= perTenMinutes * 6 * HOURS_PER_DAY;
    const tens = Math.floor(f / perTenMinutes);
    const rest = f % perTenMinutes;
    // The first minute of each ten keeps all its labels; each following one skipped `drop` labels.
    const skippedMinutes = rest > drop ? Math.floor((rest - drop) / perMinute) : 0;
    f += drop * 9 * tens + drop * skippedMinutes;
  } else {
    f %= base * 3600 * HOURS_PER_DAY;
  }

  const ff = f % base;
  const totalSeconds = Math.floor(f / base);
  const label = `${pad(Math.floor(totalSeconds / 3600))}:${pad(Math.floor(totalSeconds / 60) % 60)}:${pad(totalSeconds % 60)}`;
  return `${label}${dropFrame ? ';' : ':'}${pad(ff)}`;
}

const TIMECODE = /^(\d{2}):(\d{2}):(\d{2})([:;.,])(\d{2})$/;

/**
 * Frame index of a timecode label, or `null` when it is malformed, out of range, or a label drop-frame skips. A `;` (or `,`)
 * before the frames marks drop-frame, accepted only on a drop-frame rate.
 */
export function timecodeToFrames(timecode: string, fps: number): number | null {
  const match = TIMECODE.exec(timecode.trim());
  if (!match) return null;
  const [hh, mm, ss, ff] = [match[1], match[2], match[3], match[5]].map(Number) as [
    number,
    number,
    number,
    number,
  ];
  const dropFrame = match[4] === ';' || match[4] === ',';
  const base = nominalRate(fps);
  if (hh >= HOURS_PER_DAY || mm > 59 || ss > 59 || ff >= base) return null;

  const frames = (hh * 3600 + mm * 60 + ss) * base + ff;
  if (!dropFrame) return frames;
  if (!isDropFrameRate(fps)) return null;
  const drop = droppedPerMinute(base);
  if (ss === 0 && mm % 10 !== 0 && ff < drop) return null;
  const totalMinutes = hh * 60 + mm;
  return frames - drop * (totalMinutes - Math.floor(totalMinutes / 10));
}
