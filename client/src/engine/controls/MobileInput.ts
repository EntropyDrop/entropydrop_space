import { RESERVED_ENTITY_INPUT_CODES } from './ControlBindings.ts';
import { spacePreferenceKey } from '../../bootstrap/SpaceStorageNamespace.ts';

export type TouchControlsPreference = 'auto' | 'on' | 'off';

export const TOUCH_CONTROLS_STORAGE_KEY = 'space_setting_touch_controls';
export const TOUCH_JOYSTICK_POSITION_STORAGE_KEY = 'space_setting_touch_joystick_position';
export const TOUCH_GIZMO_PICK_SCALE = 1.9;
export const TOUCH_LOOK_DRAG_THRESHOLD_PX = 8;
export const TOUCH_TAP_MAX_DURATION_MS = 450;

const BASE_DRIVING_CODES = new Set([
  'KeyW', 'KeyA', 'KeyS', 'KeyD',
  'Space',
  'Shift', 'ShiftLeft', 'ShiftRight',
  'Control', 'ControlLeft', 'ControlRight',
]);

const ENTITY_INPUT_CODE_PATTERN = /\bctx\s*\.\s*input\s*\.\s*(?:down|pressed|released)\s*\(\s*['"]([A-Za-z0-9_]+)['"]\s*\)/g;

export interface TouchDeviceDetectionInput {
  userAgent?: string;
  platform?: string;
  maxTouchPoints?: number;
  coarsePointer?: boolean;
  anyCoarsePointer?: boolean;
  hoverNone?: boolean;
  screenWidth?: number;
  screenHeight?: number;
}

export function normalizeTouchControlsPreference(value: unknown): TouchControlsPreference {
  if (value === 'on' || value === 'off' || value === 'auto') return value;
  return 'auto';
}

export function readStoredTouchControlsPreference(): TouchControlsPreference {
  try {
    if (typeof localStorage === 'undefined') return 'auto';
    return normalizeTouchControlsPreference(localStorage.getItem(spacePreferenceKey(TOUCH_CONTROLS_STORAGE_KEY)));
  } catch {
    return 'auto';
  }
}

export function saveTouchControlsPreference(preference: TouchControlsPreference): TouchControlsPreference {
  const normalized = normalizeTouchControlsPreference(preference);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(spacePreferenceKey(TOUCH_CONTROLS_STORAGE_KEY), normalized);
    }
  } catch {
    // Blocked or unavailable browser storage keeps the in-memory setting.
  }
  return normalized;
}

export function isTouchCapableDevice(input: TouchDeviceDetectionInput = {}): boolean {
  const userAgent = input.userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '');
  const platform = input.platform ?? (typeof navigator !== 'undefined' ? navigator.platform : '');
  const maxTouchPoints = input.maxTouchPoints ?? (typeof navigator !== 'undefined' ? navigator.maxTouchPoints : 0);
  const matchMedia = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia.bind(window)
    : null;
  const coarsePointer = input.coarsePointer ?? Boolean(matchMedia?.('(pointer: coarse)').matches);
  const anyCoarsePointer = input.anyCoarsePointer ?? Boolean(matchMedia?.('(any-pointer: coarse)').matches);
  const hoverNone = input.hoverNone ?? Boolean(matchMedia?.('(hover: none)').matches);
  const screenWidth = input.screenWidth ?? (typeof window !== 'undefined' ? window.innerWidth : 1920);
  const screenHeight = input.screenHeight ?? (typeof window !== 'undefined' ? window.innerHeight : 1080);

  const isMobileUa = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini|Mobile|mobile|CriOS|Windows Phone/i.test(userAgent);
  const isIPadOS = (platform === 'MacIntel' || userAgent.includes('Macintosh')) && maxTouchPoints > 1;
  const isCompactTouch = (coarsePointer || (anyCoarsePointer && maxTouchPoints > 0))
    && (hoverNone || screenWidth < 1024 || screenHeight < 640);

  return isMobileUa || isIPadOS || coarsePointer || isCompactTouch;
}

export function resolveTouchControlsActive(
  preference: TouchControlsPreference,
  detectedTouch: boolean,
  observedTouchPointer = false,
): boolean {
  if (preference === 'on') return true;
  if (preference === 'off') return false;
  return detectedTouch || observedTouchPointer;
}

export function isPortraitViewport(width: number, height: number): boolean {
  return Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0 && height > width;
}

export function requiresLandscapeOrientation(touchMode: boolean, width: number, height: number): boolean {
  return Boolean(touchMode) && isPortraitViewport(width, height);
}

export function canRequestLandscapeOrientationLock(): boolean {
  if (typeof window === 'undefined') return false;
  const orientation = window.screen?.orientation as (ScreenOrientation & { lock?: (orientation: string) => Promise<void> }) | undefined;
  return typeof orientation?.lock === 'function';
}

export async function requestLandscapeOrientationLock(): Promise<boolean> {
  if (typeof document === 'undefined' || typeof window === 'undefined') return false;
  const root = document.documentElement as HTMLElement & {
    webkitRequestFullscreen?: () => Promise<void> | void;
  };
  try {
    if (!document.fullscreenElement) {
      if (typeof root.requestFullscreen === 'function') {
        await root.requestFullscreen({ navigationUI: 'hide' } as FullscreenOptions);
      } else if (typeof root.webkitRequestFullscreen === 'function') {
        await root.webkitRequestFullscreen();
      }
    }
  } catch {
    // Fullscreen may be unavailable or declined (for example on iOS Safari).
  }
  try {
    const orientation = window.screen?.orientation as (ScreenOrientation & { lock?: (orientation: string) => Promise<void> }) | undefined;
    if (typeof orientation?.lock === 'function') {
      await orientation.lock('landscape');
      return true;
    }
  } catch {
    // Orientation lock may be unsupported or require fullscreen; the gate handles fallback.
  }
  return window.innerWidth > window.innerHeight;
}

export interface JoystickAxes {
  x: number;
  y: number;
  magnitude: number;
  forward: boolean;
  backward: boolean;
  left: boolean;
  right: boolean;
  sprint: boolean;
}

export interface AdaptiveJoystickBounds {
  viewportWidth: number;
  viewportHeight: number;
  joystickSize: number;
  edgePadding?: number;
}

export interface SavedJoystickPosition {
  rx: number;
  ry: number;
}

export function normalizeSavedJoystickPosition(value: unknown): SavedJoystickPosition | null {
  if (!value || typeof value !== 'object') return null;
  const rx = Number((value as Partial<SavedJoystickPosition>).rx);
  const ry = Number((value as Partial<SavedJoystickPosition>).ry);
  if (!Number.isFinite(rx) || !Number.isFinite(ry)) return null;
  return {
    rx: Math.min(0.5, Math.max(0, rx)),
    ry: Math.min(1, Math.max(0, ry)),
  };
}

export function readStoredJoystickPosition(): SavedJoystickPosition | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(spacePreferenceKey(TOUCH_JOYSTICK_POSITION_STORAGE_KEY));
    if (!raw) return null;
    return normalizeSavedJoystickPosition(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function saveJoystickPosition(position: SavedJoystickPosition): SavedJoystickPosition | null {
  const normalized = normalizeSavedJoystickPosition(position);
  if (!normalized) return null;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(
        spacePreferenceKey(TOUCH_JOYSTICK_POSITION_STORAGE_KEY),
        JSON.stringify(normalized),
      );
    }
  } catch {
    // Blocked or unavailable browser storage keeps the in-memory position.
  }
  return normalized;
}

export function resolveSavedJoystickCenter(
  saved: SavedJoystickPosition | null,
  bounds: AdaptiveJoystickBounds,
): { x: number; y: number } | null {
  const normalized = normalizeSavedJoystickPosition(saved);
  if (!normalized) return null;
  const width = Math.max(1, Number(bounds.viewportWidth) || 1);
  const height = Math.max(1, Number(bounds.viewportHeight) || 1);
  return clampAdaptiveJoystickCenter(normalized.rx * width, normalized.ry * height, bounds);
}

/**
 * Clamp the floating joystick's visual center inside the viewport so touching
 * near the outer bezel keeps the full ring visible without shifting the touch origin.
 */
export function clampAdaptiveJoystickCenter(
  clientX: number,
  clientY: number,
  bounds: AdaptiveJoystickBounds,
): { x: number; y: number } {
  const half = Math.max(1, Number(bounds.joystickSize) || 1) / 2;
  const pad = Math.max(0, Number(bounds.edgePadding) || 0);
  const minX = half + pad;
  const minY = half + pad;
  const maxX = Math.max(minX, (Number(bounds.viewportWidth) || minX * 2) - half - pad);
  const maxY = Math.max(minY, (Number(bounds.viewportHeight) || minY * 2) - half - pad);
  return {
    x: Math.min(maxX, Math.max(minX, Number(clientX) || 0)),
    y: Math.min(maxY, Math.max(minY, Number(clientY) || 0)),
  };
}

export function computeJoystickAxes(
  dx: number,
  dy: number,
  maxRadius: number,
  deadzone = 0.22,
): JoystickAxes {
  const safeRadius = Math.max(1, Number(maxRadius) || 1);
  const rawDistance = Math.hypot(dx, dy);
  const clampedDistance = Math.min(rawDistance, safeRadius);
  const scale = rawDistance > 1e-6 ? clampedDistance / rawDistance : 0;
  const nx = (dx * scale) / safeRadius;
  const ny = (dy * scale) / safeRadius;
  const magnitude = clampedDistance / safeRadius;
  const active = magnitude >= deadzone;

  return {
    x: nx,
    y: ny,
    magnitude,
    forward: active && ny <= -deadzone,
    backward: active && ny >= deadzone,
    left: active && nx <= -deadzone,
    right: active && nx >= deadzone,
    sprint: active && magnitude >= 0.88 && ny <= -0.55,
  };
}

export function formatInputCodeLabel(code: string): string {
  if (/^Key([A-Z])$/.test(code)) return code.slice(3);
  if (/^Digit([0-9])$/.test(code)) return code.slice(5);
  switch (code) {
    case 'ArrowUp': return 'Up';
    case 'ArrowDown': return 'Down';
    case 'ArrowLeft': return 'Left';
    case 'ArrowRight': return 'Right';
    case 'Alt':
    case 'AltLeft':
    case 'AltRight': return 'Alt';
    case 'Enter':
    case 'NumpadEnter': return 'Enter';
    case 'Tab': return 'Tab';
    default: return code.length > 6 ? code.slice(0, 6) : code;
  }
}

export function extractEntityInputCodes(
  contraption: {
    entityNodes?: Map<string, { id?: string; script?: string }>;
    getNodeScript?: (id: string) => string | null | undefined;
  } | null | undefined,
  maxButtons = 6,
): string[] {
  if (!contraption?.entityNodes) return [];
  const discovered: string[] = [];
  const seen = new Set<string>();
  for (const [key, node] of contraption.entityNodes.entries()) {
    const id = typeof node?.id === 'string' && node.id ? node.id : key;
    const raw = contraption.getNodeScript ? contraption.getNodeScript(id) : node?.script;
    const script = typeof raw === 'string' ? raw : '';
    if (!script) continue;
    ENTITY_INPUT_CODE_PATTERN.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = ENTITY_INPUT_CODE_PATTERN.exec(script)) !== null) {
      const code = match[1];
      if (!code || seen.has(code) || RESERVED_ENTITY_INPUT_CODES.has(code) || BASE_DRIVING_CODES.has(code)) {
        continue;
      }
      seen.add(code);
      discovered.push(code);
      if (discovered.length >= maxButtons) return discovered;
    }
  }
  return discovered;
}
