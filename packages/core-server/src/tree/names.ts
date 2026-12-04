// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { z } from 'zod';

/** Longest folder or media name, in characters (the database CHECK counts the same way). */
export const TREE_NAME_MAX_CHARS = 255;

/** Deepest folder tree, in levels; the triggers enforce the same value (`folder_max_depth()`). */
export const FOLDER_MAX_DEPTH = 32;

/**
 * A folder or media name as an operation accepts it: trimmed first, then 1–255 characters with no
 * `/` or `\`. A name is also a path segment on disk and in the desktop's studio shares, so the
 * rules are the database's CHECK, checked here first for a readable refusal.
 */
export const treeName = z
  .string()
  .trim()
  .refine((name) => name.length > 0, { message: 'A name is required' })
  // Code points, as the database CHECK counts them (`char_length`): not graphemes, not UTF-16 units.
  // eslint-disable-next-line @typescript-eslint/no-misused-spread -- code points are the unit wanted here
  .refine((name) => [...name].length <= TREE_NAME_MAX_CHARS, {
    message: `A name is at most ${String(TREE_NAME_MAX_CHARS)} characters`,
  })
  .refine((name) => !/[/\\]/.test(name), { message: 'A name cannot contain / or \\' });
