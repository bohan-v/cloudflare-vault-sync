import type { App, Command, PluginManifest } from "obsidian";

export interface RecordedSettingControl {
  name: string;
  desc: string;
  placeholder: string;
  value: string;
  buttonText: string;
  disabled: boolean;
  onTextChange: ((value: string) => unknown) | null;
  onButtonClick: (() => unknown) | null;
}

export interface FakeContainerElement {
  textContent: string | null;
  readonly controls: RecordedSettingControl[];
  empty(): void;
}

export function createFakeContainerEl(): FakeContainerElement {
  const controls: RecordedSettingControl[] = [];
  return {
    textContent: "",
    controls,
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
      placeholder: "",
      value: "",
      buttonText: "",
      disabled: false,
      onTextChange: null,
      onButtonClick: null,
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

  addButton(
    cb: (component: {
      setButtonText(label: string): unknown;
      setDisabled(disabled: boolean): unknown;
      onClick(handler: () => unknown): unknown;
    }) => unknown,
  ): this {
    const buttonComponent = {
      setButtonText: (label: string) => {
        this.record.buttonText = label;
        return buttonComponent;
      },
      setDisabled: (disabled: boolean) => {
        this.record.disabled = disabled;
        return buttonComponent;
      },
      onClick: (handler: () => unknown) => {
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
  setAttribute(name: string, value: string): void;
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
    const item: FakeStatusBarElement = {
      textContent: "",
      attributes,
      setAttribute(name: string, value: string) {
        attributes[name] = value;
      },
    };
    this.statusBarElements.push(item);
    return item as unknown as HTMLElement;
  }

  onload(): Promise<void> | void {}

  onunload(): void {}
}
