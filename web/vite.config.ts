import path from "node:path"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vitest/config"

// The FastAPI backend serves the built app in production. In development,
// Vite serves the app and forwards API calls to the backend on port 8000.
const API_ROUTES = ["/chat", "/voice", "/ingest", "/api"]

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: { "@": path.resolve(import.meta.dirname, "./src") },
  },
  server: {
    port: 5173,
    proxy: Object.fromEntries(API_ROUTES.map((route) => [route, "http://localhost:8000"])),
  },
  build: {
    // The markdown renderer and the three.js voice visuals are large, but both
    // load lazily after first paint, so their size doesn't delay the page.
    chunkSizeWarningLimit: 1000,
  },
  test: {
    environment: "jsdom",
  },
})
