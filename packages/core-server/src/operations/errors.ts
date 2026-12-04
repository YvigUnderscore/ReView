// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * A refusal the registry answers itself, before or around the operation's own code. Its status and
 * code follow V2's error format (`{ error, code }`), so a client reads a generated route's refusal
 * exactly as it read the hand-written one. Errors thrown by an operation's handler are the host's and
 * pass through untouched.
 */
export class OperationError extends Error {
  override readonly name = 'OperationError';

  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
  }
}

/** Per-field messages, the shape V2's `validate` middleware answers (`fieldErrors`). */
export type FieldErrors = Record<string, string[]>;

/** Anything with Zod's issue list: read structurally, so two copies of Zod still agree. */
interface IssueLike {
  readonly path: readonly PropertyKey[];
  readonly message: string;
}

export function fieldErrors(issues: readonly IssueLike[]): FieldErrors {
  const fields: FieldErrors = {};
  for (const issue of issues) {
    // Zod's `flatten()` files an issue under its first path segment, root issues nowhere.
    const head = issue.path[0];
    if (head === undefined) continue;
    const key = String(head);
    (fields[key] ??= []).push(issue.message);
  }
  return fields;
}

export const unauthenticated = (): OperationError =>
  new OperationError(401, 'UNAUTHENTICATED', 'Not authenticated');

export const validationFailed = (issues: readonly IssueLike[]): OperationError =>
  new OperationError(400, 'VALIDATION_FAILED', 'Validation failed', { details: fieldErrors(issues) });
