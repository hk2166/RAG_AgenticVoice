import { Component, type ErrorInfo, type ReactNode } from "react"

/**
 * Keeps an optional part of the page (the WebGL voice visuals) from taking
 * the whole app down if it fails to load or render, e.g. without WebGL.
 */
export class ErrorBoundary extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Voice visuals failed:", error, info.componentStack)
  }

  render() {
    return this.state.failed ? this.props.fallback : this.props.children
  }
}
