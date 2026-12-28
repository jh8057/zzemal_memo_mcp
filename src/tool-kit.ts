import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { UsageEntry } from './usage-log.js';

export const MAX_TAGS = 20;
const MAX_TAG_LENGTH = 100;

/** Runs one tool call and logs whether it worked. */
export type Logged = <T extends { isError?: boolean }>(
  entry: Omit<UsageEntry, 'client' | 'ok'>,
  work: () => Promise<T>,
) => Promise<T>;

/** Part of the description of every tool that can meet a memo or card it cannot decrypt. */
export const UNREADABLE =
  'If unreadable is present, it has the ids of stored entries that the server could not decrypt: tell the user.';

/** `name` is what the error message calls it. */
export function shortText(name: string) {
  return z
    .string()
    .max(MAX_TAG_LENGTH)
    .refine((value) => value.trim() !== '', `${name} must not be blank`);
}

export function longText(name: string, maxLength: number) {
  return z
    .string()
    .max(maxLength)
    .refine((value) => value.trim() !== '', `${name} must not be blank`);
}

/** Memos with this tag are the user's rules, which every AI follows. All other memos are only reference. */
export const RULE_TAG = '규칙';

/** Part of the description of the tools that the rules are about, for apps that ignore the instructions. */
export const RULES_FIRST = `If you have not read the user's rules in this conversation yet, first call memo_list with tag "${RULE_TAG}" and read each memo it returns with memo_read.`;

/** Nothing when there is nothing to report, as is almost always the case. */
export function reportUnreadable(unreadable: string[]) {
  return unreadable.length > 0 ? { unreadable } : {};
}

export function json(value: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] };
}

export function failure(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}
