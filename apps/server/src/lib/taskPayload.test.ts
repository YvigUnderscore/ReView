// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from 'vitest';
import { commentTaskBody, TASK_DESCRIPTION_MAX, taskDescriptionField } from './taskPayload.js';

describe('taskDescriptionField', () => {
  it('accepts a brief up to the limit and refuses one character more', () => {
    expect(taskDescriptionField.safeParse('x'.repeat(TASK_DESCRIPTION_MAX)).success).toBe(true);
    expect(taskDescriptionField.safeParse('x'.repeat(TASK_DESCRIPTION_MAX + 1)).success).toBe(false);
  });

  it('lets the brief be cleared (null) or left unchanged (absent)', () => {
    expect(taskDescriptionField.safeParse(null).success).toBe(true);
    expect(taskDescriptionField.safeParse(undefined).success).toBe(true);
  });
});

describe('commentTaskBody', () => {
  it('accepts a body without a name: the comment text is the fallback', () => {
    expect(commentTaskBody.safeParse({}).success).toBe(true);
  });

  it('refuses an empty name and one over 160 characters', () => {
    expect(commentTaskBody.safeParse({ name: '' }).success).toBe(false);
    expect(commentTaskBody.safeParse({ name: 'n'.repeat(161) }).success).toBe(false);
    expect(commentTaskBody.safeParse({ name: 'Fix the key light', description: null }).success).toBe(true);
  });
});
