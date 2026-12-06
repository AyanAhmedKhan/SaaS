import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/**
 * When an assignment stops accepting work. Matches the server: a date-only due date
 * (stored as midnight UTC) means "until the end of that day in India" (23:59:59 IST).
 */
export function assignmentDeadline(dueDate: string | Date): Date {
  const due = new Date(dueDate);
  if (due.getUTCHours() === 0 && due.getUTCMinutes() === 0) {
    return new Date(Date.UTC(due.getUTCFullYear(), due.getUTCMonth(), due.getUTCDate(), 18, 29, 59));
  }
  return due;
}

export function isPastDeadline(dueDate?: string | Date | null): boolean {
  return !!dueDate && Date.now() > assignmentDeadline(dueDate).getTime();
}
