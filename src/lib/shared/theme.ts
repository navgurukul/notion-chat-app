"use client";

import { useSyncExternalStore } from "react";
import { THEME_STORAGE_KEY } from "./theme-script";

export type Theme = "light" | "dark";

const LIGHT_QUERY = "(prefers-color-scheme: light)";
const listeners = new Set<() => void>();

function applyTheme(theme: Theme) {
  const root = document.documentElement;
  root.classList.remove("light", "dark");
  root.classList.add(theme);
  listeners.forEach((listener) => listener());
}

function getTheme(): Theme {
  return document.documentElement.classList.contains("light") ? "light" : "dark";
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  // Until the user picks a theme, follow changes to the device setting.
  const media = window.matchMedia(LIGHT_QUERY);
  const onDeviceChange = () => {
    if (!localStorage.getItem(THEME_STORAGE_KEY)) applyTheme(media.matches ? "light" : "dark");
  };
  media.addEventListener("change", onDeviceChange);
  return () => {
    listeners.delete(listener);
    media.removeEventListener("change", onDeviceChange);
  };
}

/** Saves an explicit choice and applies it to <html>. */
export function setTheme(theme: Theme) {
  localStorage.setItem(THEME_STORAGE_KEY, theme);
  applyTheme(theme);
}

/** Current theme, read from the class on <html> set by THEME_INIT_SCRIPT. */
export function useTheme(): Theme {
  return useSyncExternalStore(subscribe, getTheme, () => "dark");
}
