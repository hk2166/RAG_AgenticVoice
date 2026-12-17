import { useSyncExternalStore } from "react"

// The app follows the system's light or dark setting. index.html applies it
// before first paint; this keeps it in sync when the setting changes.

const query = window.matchMedia("(prefers-color-scheme: dark)")

function apply() {
  document.documentElement.classList.toggle("dark", query.matches)
}

export function followSystemTheme() {
  apply()
  query.addEventListener("change", apply)
}

function subscribe(onChange: () => void) {
  query.addEventListener("change", onChange)
  return () => query.removeEventListener("change", onChange)
}

export function useColorScheme(): "light" | "dark" {
  return useSyncExternalStore(subscribe, () => (query.matches ? "dark" : "light"))
}
