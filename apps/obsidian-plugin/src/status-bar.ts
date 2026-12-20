import type { ConnectionState } from "./diagnostics.js";

const STATUS_LABELS: Readonly<Record<ConnectionState, string>> = {
  unconfigured: "Cloud Sync: Unconfigured",
  probing: "Cloud Sync: Connecting…",
  ready: "Cloud Sync: Ready",
  incompatible: "Cloud Sync: Upgrade Required",
  error: "Cloud Sync: Error",
};

export interface StatusBarElementLike {
  textContent: string | null;
  setAttribute?(name: string, value: string): void;
}

export class SyncStatusBar {
  private readonly element: StatusBarElementLike | null;

  constructor(element: StatusBarElementLike | null) {
    this.element = element;
  }

  update(state: ConnectionState, detail: string | null = null): void {
    if (!this.element) {
      return;
    }
    const label = STATUS_LABELS[state];
    this.element.textContent = label;
    if (typeof this.element.setAttribute === "function") {
      this.element.setAttribute("data-ocs-state", state);
      this.element.setAttribute("title", detail ? `${label} — ${detail}` : label);
    }
  }
}
