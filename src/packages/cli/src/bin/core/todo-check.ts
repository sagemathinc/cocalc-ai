/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

// Checks a .todo.json list the way its card reads it, so the agent writing it
// hears about a slip (an unknown category, a repeated id) instead of the
// person seeing it on the card.

import { readFile } from "node:fs/promises";
import { parseTodo } from "@cocalc/util/todo/cocalc-todo";

export function isTodoPath(path: string): boolean {
  return path.toLowerCase().endsWith(".todo.json");
}

export interface TodoCheck {
  /** The card can show the list (possibly with warnings). */
  readable: boolean;
  items: number;
  /** One line per problem, "path: message". */
  warnings: string[];
}

export function checkTodo(text: string): TodoCheck {
  const { todo, problems } = parseTodo(text);
  return {
    readable: todo != null,
    items: todo?.items.length ?? 0,
    warnings: problems.map((p) =>
      p.path ? `${p.path}: ${p.message}` : p.message,
    ),
  };
}

/**
 * Warnings for a todo file about to be published, or none when the file is
 * fine or cannot be read from here (the CLI may run outside the project).
 */
export async function todoFileWarnings(path: string): Promise<string[]> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return [];
  }
  return checkTodo(text).warnings;
}
