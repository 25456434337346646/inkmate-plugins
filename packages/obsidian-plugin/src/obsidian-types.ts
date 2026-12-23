// 最小化 Obsidian API 类型声明，无需安装 npm 包 `obsidian` 即可严格类型化开发与构建。

export interface ObsidianPluginManifest {
  id: string;
  name: string;
  version: string;
  minAppVersion?: string;
  description?: string;
  author?: string;
  authorUrl?: string;
  isDesktopOnly?: boolean;
}

export interface ObsidianTAbstractFile {
  path: string;
  name: string;
  parent?: ObsidianTFolder | null;
}

export interface ObsidianTFile extends ObsidianTAbstractFile {
  basename: string;
  extension: string;
  stat?: { ctime: number; mtime: number; size: number };
}

export interface ObsidianTFolder extends ObsidianTAbstractFile {
  children: ObsidianTAbstractFile[];
}

export interface ObsidianDataAdapter {
  exists(normalizedPath: string): Promise<boolean>;
  read(normalizedPath: string): Promise<string>;
  write(normalizedPath: string, data: string): Promise<void>;
  mkdir?(normalizedPath: string): Promise<void>;
  list?(normalizedPath: string): Promise<{ files: string[]; folders: string[] }>;
}

export interface ObsidianVault {
  adapter: ObsidianDataAdapter;
  getAbstractFileByPath(path: string): ObsidianTAbstractFile | null;
  getMarkdownFiles(): ObsidianTFile[];
  read(file: ObsidianTFile): Promise<string>;
  modify(file: ObsidianTFile, data: string): Promise<void>;
  create(path: string, data: string): Promise<ObsidianTFile>;
  createFolder(path: string): Promise<void>;
}

export interface ObsidianEditorPosition {
  line: number;
  ch: number;
}

export interface ObsidianEditor {
  getValue(): string;
  setValue(content: string): void;
  getSelection(): string;
  replaceSelection(replacement: string): void;
  getCursor(): ObsidianEditorPosition;
  replaceRange(replacement: string, from: ObsidianEditorPosition, to?: ObsidianEditorPosition): void;
}

export interface ObsidianMarkdownView {
  file: ObsidianTFile | null;
  editor: ObsidianEditor;
  getViewType?(): string;
}

export interface ObsidianWorkspace {
  getActiveFile(): ObsidianTFile | null;
  getActiveViewOfType<T>(type: unknown): T | null;
  activeEditor?: { editor?: ObsidianEditor; file?: ObsidianTFile | null } | null;
}

export interface ObsidianApp {
  vault: ObsidianVault;
  workspace: ObsidianWorkspace;
}

export interface ObsidianMarkdownPostProcessorContext {
  sourcePath: string;
  docId?: string;
  frontmatter?: Record<string, unknown>;
}

export type ObsidianProtocolData = Record<string, string>;

export interface ObsidianCommand {
  id: string;
  name: string;
  icon?: string;
  callback?: () => void | Promise<void>;
  editorCallback?: (editor: ObsidianEditor, view: ObsidianMarkdownView) => void | Promise<void>;
}

export interface ObsidianRequestUrlParam {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string | ArrayBuffer;
  throw?: boolean;
}

export interface ObsidianRequestUrlResponse {
  status: number;
  headers: Record<string, string>;
  text: string;
  json: unknown;
  arrayBuffer: ArrayBuffer;
}

export interface ObsidianTextComponent {
  inputEl: HTMLInputElement;
  setPlaceholder(placeholder: string): this;
  setValue(value: string): this;
  onChange(cb: (value: string) => void | Promise<void>): this;
}

export interface ObsidianDropdownComponent {
  selectEl: HTMLSelectElement;
  addOption(value: string, display: string): this;
  setValue(value: string): this;
  onChange(cb: (value: string) => void | Promise<void>): this;
}

export interface ObsidianToggleComponent {
  setValue(value: boolean): this;
  onChange(cb: (value: boolean) => void | Promise<void>): this;
}

export interface ObsidianButtonComponent {
  buttonEl: HTMLButtonElement;
  setButtonText(name: string): this;
  setCta(): this;
  setWarning(): this;
  setDisabled(disabled: boolean): this;
  onClick(cb: () => void | Promise<void>): this;
}

export interface ObsidianSettingLike {
  settingEl: HTMLElement;
  setName(name: string): this;
  setDesc(desc: string): this;
  setHeading?(): this;
  addText(cb: (component: ObsidianTextComponent) => void): this;
  addDropdown(cb: (component: ObsidianDropdownComponent) => void): this;
  addToggle(cb: (component: ObsidianToggleComponent) => void): this;
  addButton(cb: (component: ObsidianButtonComponent) => void): this;
}

export interface ObsidianComponent {
  load(): void;
  unload(): void;
}

export interface ObsidianMarkdownRendererLike {
  render?: (
    app: ObsidianApp,
    markdown: string,
    el: HTMLElement,
    sourcePath: string,
    component: ObsidianComponent,
  ) => Promise<void>;
  renderMarkdown?: (
    markdown: string,
    el: HTMLElement,
    sourcePath: string,
    component: ObsidianComponent,
  ) => Promise<void>;
}

export interface ObsidianPluginBase extends ObsidianComponent {
  app: ObsidianApp;
  manifest: ObsidianPluginManifest;
  loadData(): Promise<unknown>;
  saveData(data: unknown): Promise<void>;
  addRibbonIcon(icon: string, title: string, callback: (evt: MouseEvent) => void): HTMLElement;
  addStatusBarItem(): HTMLElement;
  addCommand(command: ObsidianCommand): ObsidianCommand;
  addSettingTab(settingTab: unknown): void;
  registerObsidianProtocolHandler(action: string, handler: (params: ObsidianProtocolData) => void | Promise<void>): void;
  registerMarkdownCodeBlockProcessor(
    language: string,
    handler: (
      source: string,
      el: HTMLElement,
      ctx: ObsidianMarkdownPostProcessorContext,
    ) => void | Promise<void>,
  ): void;
  registerMarkdownPostProcessor(
    handler: (el: HTMLElement, ctx: ObsidianMarkdownPostProcessorContext) => void | Promise<void>,
  ): void;
}

export interface ObsidianPluginSettingTabBase {
  app: ObsidianApp;
  plugin: unknown;
  containerEl: HTMLElement;
  display(): void;
  hide?(): void;
}

export interface ObsidianModalBase {
  app: ObsidianApp;
  contentEl: HTMLElement;
  modalEl?: HTMLElement;
  titleEl?: HTMLElement;
  open(): void;
  close(): void;
  onOpen(): void;
  onClose(): void;
}

export interface ObsidianModuleApi {
  Plugin: new (app: ObsidianApp, manifest: ObsidianPluginManifest) => ObsidianPluginBase;
  PluginSettingTab: new (app: ObsidianApp, plugin: ObsidianPluginBase) => ObsidianPluginSettingTabBase;
  Modal: new (app: ObsidianApp) => ObsidianModalBase;
  Notice: new (message: string, timeout?: number) => unknown;
  Setting: new (containerEl: HTMLElement) => ObsidianSettingLike;
  MarkdownView?: unknown;
  MarkdownRenderer?: ObsidianMarkdownRendererLike;
  normalizePath?: (path: string) => string;
  requestUrl?: (request: ObsidianRequestUrlParam) => Promise<ObsidianRequestUrlResponse>;
}
