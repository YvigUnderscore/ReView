// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { framesToTimecode, isDropFrameRate, timecodeToFrames } from './timecode';

/** Every rate the player offers or detects, fractional NTSC rates included. */
const RATES = [23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60];
const DF_RATES = [29.97, 30000 / 1001, 59.94, 60000 / 1001];
/** A day of frames at 60 fps: timecode wraps after 24 hours. */
const frameArb = fc.integer({ min: 0, max: 60 * 86_400 - 1 });

describe('non-drop timecode', () => {
  it('counts whole frames at the nominal rate', () => {
    expect(framesToTimecode(0, 24)).toBe('00:00:00:00');
    expect(framesToTimecode(23, 24)).toBe('00:00:00:23');
    expect(framesToTimecode(24 * 3600, 24)).toBe('01:00:00:00');
    expect(framesToTimecode(29, 29.97)).toBe('00:00:00:29');
    expect(framesToTimecode(30, 29.97)).toBe('00:00:01:00');
  });

  /** The bug fixed here: seconds came from real time and frames from the nominal rate, so 29.97 jumped. */
  it('never jumps at a minute boundary on a fractional rate', () => {
    expect(framesToTimecode(1798, 29.97)).toBe('00:00:59:28');
    expect(framesToTimecode(1799, 29.97)).toBe('00:00:59:29');
    expect(framesToTimecode(1800, 29.97)).toBe('00:01:00:00');
  });

  it('clamps negative and fractional frames', () => {
    expect(framesToTimecode(-5, 24)).toBe('00:00:00:00');
    expect(framesToTimecode(23.6, 24)).toBe('00:00:01:00');
  });

  it('round-trips every frame at every rate', () => {
    fc.assert(
      fc.property(fc.constantFrom(...RATES), frameArb, (fps, frame) => {
        const f = frame % (Math.round(fps) * 86_400);
        expect(timecodeToFrames(framesToTimecode(f, fps), fps)).toBe(f);
      }),
    );
  });

  it('labels consecutive frames in strictly increasing order within a day', () => {
    fc.assert(
      fc.property(fc.constantFrom(...RATES), frameArb, (fps, frame) => {
        const f = frame % (Math.round(fps) * 86_400 - 1);
        expect(framesToTimecode(f + 1, fps) > framesToTimecode(f, fps)).toBe(true);
      }),
    );
  });
});

describe('drop-frame timecode', () => {
  it('applies only to the 29.97 and 59.94 families', () => {
    for (const fps of DF_RATES) expect(isDropFrameRate(fps)).toBe(true);
    for (const fps of [23.976, 24, 25, 30, 50, 60]) expect(isDropFrameRate(fps)).toBe(false);
  });

  it('skips the first labels of each minute except every tenth (SMPTE 12M)', () => {
    expect(framesToTimecode(1799, 29.97, { dropFrame: true })).toBe('00:00:59;29');
    expect(framesToTimecode(1800, 29.97, { dropFrame: true })).toBe('00:01:00;02');
    expect(framesToTimecode(17_982, 29.97, { dropFrame: true })).toBe('00:10:00;00');
    expect(framesToTimecode(107_892, 29.97, { dropFrame: true })).toBe('01:00:00;00');
    expect(framesToTimecode(3600, 59.94, { dropFrame: true })).toBe('00:01:00;04');
  });

  it('stays within a frame of the wall clock over an hour', () => {
    const fps = 30000 / 1001;
    const frame = Math.round(3600 * fps);
    expect(framesToTimecode(frame, fps, { dropFrame: true })).toBe('01:00:00;00');
  });

  it('never produces a dropped label', () => {
    fc.assert(
      fc.property(fc.constantFrom(...DF_RATES), frameArb, (fps, frame) => {
        const tc = framesToTimecode(frame, fps, { dropFrame: true });
        const [, mm, ss, ff] = tc.split(/[:;]/).map(Number);
        const drop = Math.round(fps) / 15;
        if (ss === 0 && (mm ?? 0) % 10 !== 0) expect(ff).toBeGreaterThanOrEqual(drop);
      }),
    );
  });

  it('round-trips every frame', () => {
    fc.assert(
      fc.property(fc.constantFrom(...DF_RATES), frameArb, (fps, frame) => {
        const tc = framesToTimecode(frame, fps, { dropFrame: true });
        const base = Math.round(fps);
        const perDay = 24 * 6 * (base * 600 - (base / 15) * 9);
        expect(timecodeToFrames(tc, fps)).toBe(frame % perDay);
      }),
    );
  });

  it('is ignored on a rate that has no drop-frame form', () => {
    expect(framesToTimecode(1800, 30, { dropFrame: true })).toBe('00:01:00:00');
  });

  it('refuses a label that drop-frame skips', () => {
    expect(timecodeToFrames('00:01:00;00', 29.97)).toBeNull();
    expect(timecodeToFrames('00:01:00;01', 29.97)).toBeNull();
    expect(timecodeToFrames('00:10:00;00', 29.97)).toBe(17_982);
  });
});

describe('parsing', () => {
  it('refuses malformed or out-of-range labels', () => {
    for (const bad of ['', '1:2:3', '00:00:60:00', '00:60:00:00', '00:00:00:24', 'aa:bb:cc:dd']) {
      expect(timecodeToFrames(bad, 24)).toBeNull();
    }
  });

  it('refuses a drop-frame label on a rate that has none', () => {
    expect(timecodeToFrames('00:00:01;00', 25)).toBeNull();
  });
});
