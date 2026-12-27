import type {
  OrientationSettings,
  OrientationSettingsState,
  ReaderOrientation,
  ReaderSettings,
  ReaderSettingsState,
  SettingCallbacks,
  SettingItem,
} from "../kit/interfaces";
import { createSignal, untrack } from "solid-js";

type ScalarReaderSettings = Omit<ReaderSettings, "portraitControls" | "landscapeControls">;
type SettingGroupState<T> = { [K in keyof T]: SettingItem<T[K]> };

const DEFAULT_CONTROLS: OrientationSettings = {
  navigationMode: "scroll",
  scrollDirection: "ttb",
  pagedDirection: "rtl",
  pageLayout: "single",
  rightTapAction: "previous",
};

const DEFAULT_SCALARS: ScalarReaderSettings = {
  scrollTtbScale: "fill",
  scrollHorizontalScale: "fill",
  leftHandedControls: false,
  statusBarMode: "always",
  previewDirection: "ttb",
  embeddedPreviewDirection: "rtl",
};

export function createReaderSettings(
  initial: Partial<ReaderSettings> = {},
  callbacks: SettingCallbacks = {},
  onAnyChange?: (settings: ReaderSettings) => void,
): ReaderSettingsState {
  const snapshot = (): ReaderSettings =>
    untrack(() =>
      Object.fromEntries(
        Object.entries(state).map(([key, entry]) => [
          key,
          isSettingItem(entry) ? entry.value() : readSettingGroup(entry),
        ]),
      ) as ReaderSettings,
    );

  const notify = <K extends keyof ReaderSettings>(key: K) => {
    const callback = callbacks[key];
    if (!callback && !onAnyChange) return undefined;
    return (value: ReaderSettings[K]) => {
      callback?.(value);
      onAnyChange?.(snapshot());
    };
  };

  const scalars = createSettingGroup(
    DEFAULT_SCALARS,
    initial,
    callbacks,
    onAnyChange ? () => onAnyChange(snapshot()) : undefined,
  );

  const state: ReaderSettingsState = {
    portraitControls: createOrientationSettings(initial.portraitControls, notify("portraitControls")),
    landscapeControls: createOrientationSettings(initial.landscapeControls, notify("landscapeControls")),
    ...scalars,
  };
  return state;
}

function createOrientationSettings(
  initial: Partial<OrientationSettings> = {},
  onChange?: (value: OrientationSettings) => void,
): OrientationSettingsState {
  // Persistence still uses an orientation snapshot; UI updates remain per preference.
  const notify = onChange
    ? () => onChange(untrack(() => readSettingGroup(settings)))
    : undefined;
  const settings: OrientationSettingsState = createSettingGroup(
    DEFAULT_CONTROLS,
    initial,
    undefined,
    notify,
  );
  return settings;
}

function createSettingGroup<T extends Record<string, string | number | boolean | null>>(
  defaults: T,
  initial: Partial<T>,
  callbacks?: { [K in keyof T]?: (value: T[K]) => void },
  onAnyChange?: () => void,
): SettingGroupState<T> {
  const entries = (Object.keys(defaults) as Array<keyof T>).map((key) => {
    const raw = initial[key];
    const start = raw === undefined ? defaults[key] : raw;
    const perKey = callbacks?.[key];
    const onChange = perKey || onAnyChange
      ? (value: T[typeof key]) => {
          perKey?.(value);
          onAnyChange?.();
        }
      : undefined;
    return [key, createSettingItem(start, onChange)] as const;
  });
  return Object.fromEntries(entries) as SettingGroupState<T>;
}

function readSettingGroup<T extends Record<string, unknown>>(
  group: SettingGroupState<T>,
): T {
  return Object.fromEntries(
    Object.entries(group).map(([key, item]) => [key, (item as SettingItem<unknown>).value()]),
  ) as T;
}

function isSettingItem(value: unknown): value is SettingItem<unknown> {
  return typeof value === "object" && value !== null && "value" in value && "set" in value;
}

function createSettingItem<T extends string | number | boolean | null>(
  initial: T,
  onChange?: (value: T) => void,
): SettingItem<T> {
  const [value, setValue] = createSignal(initial);
  return {
    value,
    set(next) {
      if (Object.is(untrack(value), next)) return;
      setValue(() => next);
      onChange?.(next);
    },
  };
}

export function currentReaderOrientation(): ReaderOrientation {
  return window.matchMedia("(orientation: landscape)").matches
    ? "landscape"
    : "portrait";
}

export function normalizeReaderScrollSizeScale(scale: number): number {
  return Number.isFinite(scale) ? Math.min(100, Math.max(0.001, scale)) : 1;
}
