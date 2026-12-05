"use client";

import { useSyncExternalStore } from "react";

const FORMAT: Intl.DateTimeFormatOptions = { dateStyle: "medium", timeStyle: "short" };
const subscribeNoop = () => () => {};

/**
 * Formats a timestamp in the viewer's own locale and timezone, the same way the
 * main chat does. The server renders an IST fallback; after hydration the
 * browser re-renders with the viewer's locale (no hydration mismatch).
 */
export default function LocalTime({ iso, className }: { iso: string; className?: string }) {
  const isClient = useSyncExternalStore(subscribeNoop, () => true, () => false);
  const date = new Date(iso);
  const formatted = isClient
    ? date.toLocaleString(undefined, FORMAT)
    : date.toLocaleString("en-IN", { ...FORMAT, timeZone: "Asia/Kolkata" });
  return (
    <time className={className} dateTime={iso}>
      {formatted}
    </time>
  );
}
