import type { App, Command, PluginManifest } from "obsidian";

export interface RecordedButtonControl {
  buttonText: string;
  disabled: boolean;
  isCta: boolean;
  isWarning: boolean;
  onClick: (() => unknown) | null;
}

export interface RecordedSettingControl {
  name: string;
  desc: string;
  cls: string;
  isHeading: boolean;
  placeholder: string;
  value: string;
  buttonText: string;
  disabled: boolean;
  onTextChange: ((value: string) => unknown) | null;
  onButtonClick: (() => unknown) | null;
  readonly buttons: RecordedButtonControl[];
}

export interface FakeContainerElement {
  textContent: string | null;
  readonly classes: string[];
  readonly controls: RecordedSettingControl[];
  addClass(cls: string): void;
  empty(): void;
}

export function createFakeContainerEl(): FakeContainerElement {
  const controls: RecordedSettingControl[] = [];
  const classes: string[] = [];
  return {
    textContent: "",
    classes,
    controls,
    addClass(cls: string) {
      if (!classes.includes(cls)) {
        classes.push(cls);
      }
    },
    empty() {
      controls.length = 0;
      this.textContent = "";
    },
  };
}

export class Notice {
  static readonly messages: string[] = [];
  readonly message: string;

  constructor(message: string) {
    this.message = message;
    Notice.messages.push(message);
  }
}

export class Modal {
  static readonly openModals: Modal[] = [];
  readonly app: App;
  containerEl: HTMLElement;
  modalEl: HTMLElement;
  titleEl: HTMLElement;
  contentEl: HTMLElement;
  isOpen = false;
  title = "";

  constructor(app: App) {
    this.app = app;
    this.containerEl = createFakeContainerEl() as unknown as HTMLElement;
    this.modalEl = createFakeContainerEl() as unknown as HTMLElement;
    this.titleEl = createFakeContainerEl() as unknown as HTMLElement;
    this.contentEl = createFakeContainerEl() as unknown as HTMLElement;
  }

  setTitle(title: string): this {
    this.title = title;
    this.titleEl.textContent = title;
    return this;
  }

  open(): void {
    this.isOpen = true;
    if (!Modal.openModals.includes(this)) {
      Modal.openModals.push(this);
    }
    this.onOpen();
  }

  close(): void {
    this.isOpen = false;
    const idx = Modal.openModals.indexOf(this);
    if (idx !== -1) {
      Modal.openModals.splice(idx, 1);
    }
    this.onClose();
  }

  onOpen(): Promise<void> | void {}

  onClose(): void {}
}

export abstract class PluginSettingTab {
  readonly app: App;
  readonly plugin: Plugin;
  containerEl: HTMLElement;

  constructor(app: App, plugin: Plugin) {
    this.app = app;
    this.plugin = plugin;
    this.containerEl = createFakeContainerEl() as unknown as HTMLElement;
  }

  abstract display(): void;
}

export class Setting {
  private readonly record: RecordedSettingControl;

  constructor(containerEl: HTMLElement) {
    this.record = {
      name: "",
      desc: "",
      cls: "",
      isHeading: false,
      placeholder: "",
      value: "",
      buttonText: "",
      disabled: false,
      onTextChange: null,
      onButtonClick: null,
      buttons: [],
    };
    const maybeFake = containerEl as unknown as Partial<FakeContainerElement>;
    if (Array.isArray(maybeFake.controls)) {
      maybeFake.controls.push(this.record);
    }
  }

  setName(name: string): this {
    this.record.name = name;
    return this;
  }

  setDesc(desc: string): this {
    this.record.desc = desc;
    return this;
  }

  setClass(cls: string): this {
    this.record.cls = this.record.cls ? `${this.record.cls} ${cls}` : cls;
    return this;
  }

  setHeading(): this {
    this.record.isHeading = true;
    return this;
  }

  addText(
    cb: (component: {
      setPlaceholder(placeholder: string): unknown;
      setValue(value: string): unknown;
      onChange(handler: (value: string) => unknown): unknown;
    }) => unknown,
  ): this {
    const textComponent = {
      setPlaceholder: (placeholder: string) => {
        this.record.placeholder = placeholder;
        return textComponent;
      },
      setValue: (value: string) => {
        this.record.value = value;
        return textComponent;
      },
      onChange: (handler: (value: string) => unknown) => {
        this.record.onTextChange = handler;
        return textComponent;
      },
    };
    cb(textComponent);
    return this;
  }

  addTextArea(
    cb: (component: {
      setPlaceholder(placeholder: string): unknown;
      setValue(value: string): unknown;
      onChange(handler: (value: string) => unknown): unknown;
    }) => unknown,
  ): this {
    return this.addText(cb);
  }

  addButton(
    cb: (component: {
      setButtonText(label: string): unknown;
      setDisabled(disabled: boolean): unknown;
      setCta(): unknown;
      setWarning(): unknown;
      onClick(handler: () => unknown): unknown;
    }) => unknown,
  ): this {
    const buttonRecord: RecordedButtonControl = {
      buttonText: "",
      disabled: false,
      isCta: false,
      isWarning: false,
      onClick: null,
    };
    this.record.buttons.push(buttonRecord);
    const buttonComponent = {
      setButtonText: (label: string) => {
        buttonRecord.buttonText = label;
        this.record.buttonText = label;
        return buttonComponent;
      },
      setDisabled: (disabled: boolean) => {
        buttonRecord.disabled = disabled;
        this.record.disabled = disabled;
        return buttonComponent;
      },
      setCta: () => {
        buttonRecord.isCta = true;
        return buttonComponent;
      },
      setWarning: () => {
        buttonRecord.isWarning = true;
        return buttonComponent;
      },
      onClick: (handler: () => unknown) => {
        buttonRecord.onClick = handler;
        this.record.onButtonClick = handler;
        return buttonComponent;
      },
    };
    cb(buttonComponent);
    return this;
  }
}

export const Platform = {
  isDesktop: true,
  isMobile: false,
  isDesktopApp: true,
  isMobileApp: false,
  isIosApp: false,
  isAndroidApp: false,
  isPhone: false,
  isTablet: false,
  isMacOS: true,
  isWin: false,
  isLinux: false,
  isSafari: false,
};

export interface FakeStatusBarElement {
  textContent: string | null;
  readonly attributes: Record<string, string>;
  readonly classes: string[];
  setAttribute(name: string, value: string): void;
  addClass(cls: string): void;
  addEventListener(type: string, listener: (ev: unknown) => void): void;
  removeEventListener(type: string, listener: (ev: unknown) => void): void;
  dispatchFakeEvent(type: string, event?: unknown): void;
}

export abstract class Plugin {
  readonly app: App;
  readonly manifest: PluginManifest;
  readonly registeredCommands: Command[] = [];
  readonly registeredSettingTabs: PluginSettingTab[] = [];
  readonly statusBarElements: FakeStatusBarElement[] = [];
  private persistedData: unknown = undefined;
  readonly saveCalls: unknown[] = [];

  constructor(app: App, manifest: PluginManifest) {
    this.app = app;
    this.manifest = manifest;
  }

  seedPersistedData(data: unknown): void {
    this.persistedData = data;
  }

  async loadData(): Promise<unknown> {
    return this.persistedData;
  }

  async saveData(data: unknown): Promise<void> {
    this.persistedData = data;
    this.saveCalls.push(data);
  }

  addCommand(command: Command): Command {
    this.registeredCommands.push(command);
    return command;
  }

  addSettingTab(settingTab: PluginSettingTab): void {
    this.registeredSettingTabs.push(settingTab);
  }

  addStatusBarItem(): HTMLElement {
    const attributes: Record<string, string> = {};
    const classes: string[] = [];
    const listeners = new Map<string, Set<(ev: unknown) => void>>();
    const item: FakeStatusBarElement = {
      textContent: "",
      attributes,
      classes,
      setAttribute(name: string, value: string) {
        attributes[name] = value;
      },
      addClass(cls: string) {
        if (!classes.includes(cls)) {
          classes.push(cls);
        }
      },
      addEventListener(type: string, listener: (ev: unknown) => void) {
        const set = listeners.get(type) ?? new Set<(ev: unknown) => void>();
        set.add(listener);
        listeners.set(type, set);
      },
      removeEventListener(type: string, listener: (ev: unknown) => void) {
        listeners.get(type)?.delete(listener);
      },
      dispatchFakeEvent(type: string, event: unknown = {}) {
        for (const fn of listeners.get(type) ?? []) {
          fn(event);
        }
      },
    };
    this.statusBarElements.push(item);
    return item as unknown as HTMLElement;
  }

  onload(): Promise<void> | void {}

  onunload(): void {}
}
