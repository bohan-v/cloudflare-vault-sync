import type { ConnectionState, PluginDiagnosticsSnapshot } from "./diagnostics.js";
import {
  presentSyncStatus,
  type SyncStatusPresentation,
  sanitizeErrorGuidance,
} from "./ui/status-presenter.js";

const LEGACY_STATUS_LABELS: Readonly<Record<ConnectionState, string>> = {
  unconfigured: "Cloud Sync: Unconfigured",
  probing: "Cloud Sync: Connecting…",
  ready: "Cloud Sync: Ready",
  incompatible: "Cloud Sync: Upgrade Required",
  error: "Cloud Sync: Error",
};

export interface StatusBarElementLike {
  textContent: string | null;
  setAttribute?(name: string, value: string): void;
  addClass?(cls: string): void;
  onClickEvent?(callback: (ev: MouseEvent) => unknown): void;
  addEventListener?(type: string, listener: (ev: unknown) => void): void;
  removeEventListener?(type: string, listener: (ev: unknown) => void): void;
}

export interface SyncStatusBarOptions {
  readonly onOpenInspector?: () => void;
}

export class SyncStatusBar {
  private readonly element: StatusBarElementLike | null;
  private readonly detachClick: () => void;

  constructor(element: StatusBarElementLike | null, options: SyncStatusBarOptions = {}) {
    this.element = element;
    this.detachClick = this.bindClickHandler(options.onOpenInspector);
    if (this.element && typeof this.element.addClass === "function") {
      this.element.addClass("ocs-status-bar");
    }
  }

  private bindClickHandler(onOpenInspector: (() => void) | undefined): () => void {
    const el = this.element;
    if (!el || !onOpenInspector) {
      return () => undefined;
    }
    if (typeof el.setAttribute === "function") {
      el.setAttribute("role", "button");
      el.setAttribute("tabindex", "0");
    }
    if (typeof el.onClickEvent === "function") {
      el.onClickEvent(() => {
        onOpenInspector();
      });
      return () => undefined;
    }
    if (typeof el.addEventListener === "function") {
      const handleClick = () => {
        onOpenInspector();
      };
      const handleKeydown = (ev: unknown) => {
        const key = (ev as { key?: unknown } | null)?.key;
        if (key === "Enter" || key === " ") {
          onOpenInspector();
        }
      };
      el.addEventListener("click", handleClick);
      el.addEventListener("keydown", handleKeydown);
      return () => {
        el.removeEventListener?.("click", handleClick);
        el.removeEventListener?.("keydown", handleKeydown);
      };
    }
    return () => undefined;
  }

  update(state: ConnectionState, detail: string | null = null): void {
    if (!this.element) {
      return;
    }
    const label = LEGACY_STATUS_LABELS[state];
    const cleanDetail = detail ? sanitizeErrorGuidance(detail, detail) : null;
    this.element.textContent = label;
    if (typeof this.element.setAttribute === "function") {
      this.element.setAttribute("data-ocs-state", state);
      this.element.setAttribute("title", cleanDetail ? `${label} — ${cleanDetail}` : label);
    }
  }

  updateDiagnostics(snapshot: PluginDiagnosticsSnapshot): SyncStatusPresentation {
    const presentation = presentSyncStatus(snapshot);
    if (!this.element) {
      return presentation;
    }
    this.element.textContent = presentation.label;
    if (typeof this.element.setAttribute === "function") {
      this.element.setAttribute("data-ocs-state", presentation.connectionState);
      this.element.setAttribute("data-ocs-sync-state", snapshot.syncState);
      this.element.setAttribute("data-ocs-status", presentation.kind);
      this.element.setAttribute("data-ocs-tone", presentation.tone);
      this.element.setAttribute("title", `${presentation.label} — ${presentation.guidance}`);
    }
    return presentation;
  }

  dispose(): void {
    this.detachClick();
  }
}
