import type { UiPlayerController, UiWorld, UiContraptionManager, UiSceneRenderer, UiNavigationSystem, UiMinimap } from './UiPorts.ts';
import { EMPTY_TEXT_CREATION, type TextCreationView } from '../../../engine/controls/TextCreationSession.ts';
import { EMPTY_HAMMER_PLACEMENT, type HammerPlacementView } from '../utils/hammerPlacementHud.ts';
import * as THREE from 'three';
import type { Contraption } from '@entropydrop/space-engine/contraption/Contraption.ts';
import { componentOutlineColor } from '@entropydrop/space-engine/render/ComponentOutlineColors.ts';
import { retainView, EMPTY_MODELING_VIEW, type EntityLabelView, type ModelingView } from './SimulationViews.ts';
import { EntityOutputCollector, type EntityOutputView } from '../utils/entityOutput.ts';
import { ActionDomain } from '@entropydrop/space-engine/actions/BasicActions.ts';
import {
  loadAgentConfig,
  normalizeAgentConfig,
  saveAgentConfig
} from '../../../engine/contraption/AgentConfig.ts';
import { compareComponentIds, ContraptionMode } from '@entropydrop/space-engine/contraption/Contraption.ts';
import {
  SpecialTool,
  THIRD_PERSON_DISTANCE_LIMITS,
  type PlayerPerspective
} from '../../../engine/controls/ControlBindings.ts';
import {
  extractEntityInputCodes,
  isTouchCapableDevice,
  normalizeTouchControlsPreference,
  readStoredTouchControlsPreference,
  requiresLandscapeOrientation,
  resolveTouchControlsActive,
  saveTouchControlsPreference,
  type TouchControlsPreference,
} from '../../../engine/controls/MobileInput.ts';
import type { SelectorShape } from '../../../engine/controls/SelectorShapes.ts';
import {
  TORUS_SIZE_X,
  TORUS_SIZE_Z,
  wrapX,
  wrapZ,
  getWorldProjection,
  setWorldProjection,
  type WorldProjection,
} from '@entropydrop/space-engine/torus/TorusWorld.ts';
import {
  DEFAULT_DISTANT_SURFACE_SETTINGS,
  normalizeDistantSurfaceSettings,
  type DistantSurfaceSettingKey,
  type DistantSurfaceSettings,
} from '@entropydrop/space-engine/render/DistantSurfaceLayer.ts';
import { triggerProtobufDownload, triggerFileDownload } from '../browser/downloadProtobuf.ts';
import { colorToHex, normalizeColor, PRESET_COLORS } from '@entropydrop/space-engine/voxel/BlockTypes.ts';
import {
  normalizeVoxelMaterialId,
  isEmissiveVoxelMaterial,
  isMetalVoxelMaterial,
  isTranslucentVoxelMaterial,
  voxelMaterialEmission,
  voxelMaterialMetalPolish,
  voxelMaterialTransparency,
  migrateLegacyVoxelMaterialId,
} from '@entropydrop/space-engine/voxel/VoxelMaterials.ts';
import {
  MAX_GRADIENT_STOPS,
  normalizeGradientStops,
  normalizePaletteEntry,
  sampleGradientColor,
  type PaletteEntry,
} from '@entropydrop/space-engine/voxel/Palette.ts';
import { SpaceApiKeyClient } from '../../../bootstrap/SpaceApiKeyClient.ts';
import { SpaceMarketClient } from '../../../bootstrap/SpaceMarketClient.ts';
import { decodeInventoryResource, MAX_BACKPACK_SLOTS_PER_CATEGORY } from '@entropydrop/space-engine/storage/InventoryProtobuf.ts';
import { MAX_SELECTION_BOUNDS, MAX_INVENTORY_IMPORT_BYTES } from '@entropydrop/space-engine/constants/SpaceConstants.ts';
import {
  DEFAULT_LIGHTING_QUALITY, LIGHTING_PRESETS, LIGHTING_QUALITY_SETTING_KEY,
  normalizeLightingQuality, type LightingQuality,
} from '../../../engine/render/LightingQuality.ts';
import {
  GRAPHICS_SETTING_STORAGE_KEYS,
  formatPerformanceTierLabel,
  terrainSettingsForTier,
  detectBenchmarkEnvironment,
  needsFirstEntryGraphicsBenchmark,
  readStoredBenchmarkRecord,
  runGraphicsPerformanceBenchmark,
  saveStoredBenchmarkRecord,
  staleBenchmarkOwnedKeys,
  type BenchmarkStorageLike,
  type GraphicsBenchmarkResult,
  type GraphicsPreset,
  type RunGraphicsBenchmarkOptions,
  type StoredGraphicsBenchmarkRecord,
} from '../../../engine/render/PerformanceBenchmark.ts';
import { entityDisplayName, entityRunStatus } from '../utils/entityNameplate.ts';
import type { SpaceHostingList, SpaceEntityHostingStatus } from '../../../bootstrap/SpaceEntityClient.ts';
import { networkTraffic, type NetworkRates } from '../../../bootstrap/NetworkTraffic.ts';
import type { TerrainAoiLoadProgress } from '@entropydrop/space-engine/voxel/World.ts';

/** Background far-terrain streaming after entry, shown beside the chunk bar. */
export type DistantTerrainProgress = {
  /** Snapshot files downloaded or installed in the current streaming pass. */
  completedFiles: number;
  totalFiles: number;
  /** Installed snapshots are still being connected, meshed or uploaded. */
  building: boolean;
};

export const IDLE_DISTANT_TERRAIN_PROGRESS: DistantTerrainProgress = Object.freeze({
  completedFiles: 0, totalFiles: 0, building: false,
});

function sameDistantTerrainProgress(a: DistantTerrainProgress, b: DistantTerrainProgress) {
  return a.completedFiles === b.completedFiles && a.totalFiles === b.totalFiles && a.building === b.building;
}
import { SPACE_LOCAL_SESSION, SPACE_TUTORIAL, SPACE_TUTORIAL_AUTHORING } from '../../../bootstrap/SpaceFeatures.ts';
import { spacePreferenceKey } from '../../../bootstrap/SpaceStorageNamespace.ts';
import { RESOLUTION_SCALE_PRESETS } from '../../../engine/render/AdaptiveResolution.ts';
import { DEFAULT_MUSIC_ENABLED } from '../../../engine/audio/SoundManager.ts';

function readPreference(key: string): string | null {
  return localStorage.getItem(spacePreferenceKey(key));
}

function writePreference(key: string, value: string): void {
  localStorage.setItem(spacePreferenceKey(key), value);
}

export type SpaceModal = 'inventory' | 'code' | 'settings' | 'agent-build' | 'monitoring' | 'help' | null;
export type ResolutionScaleSetting = `${typeof RESOLUTION_SCALE_PRESETS[number]}`;
export const MOBILE_CODE_EDITOR_NOTICE = 'Entity coding and the component editor are recommended on PC.';
export const MOBILE_TUTORIAL_NOTICE = 'The interactive tutorial is designed for PC keyboard and mouse. Please try it on PC.';

const HIDE_CODELESS_ENTITY_HUD_KEY = 'space_setting_hide_codeless_entity_hud';
const MUSIC_ENABLED_SETTING_KEY = 'space_setting_music_enabled';
const EFFECTS_ENABLED_SETTING_KEY = 'space_setting_effects_enabled';
const LEGACY_MUTED_SETTING_KEY = 'space_setting_muted';
const DISTANT_SURFACE_ENABLED_SETTING_KEY = 'space_setting_distant_surface_enabled';
const WORLD_PROJECTION_SETTING_KEY = 'space_setting_world_projection';

function storedBoolean(value: string | null, fallback: boolean): boolean {
  if (value === 'true') return true;
  if (value === 'false') return false;
  return fallback;
}

function readHideCodelessEntityHud(): boolean {
  try { return storedBoolean(readPreference(HIDE_CODELESS_ENTITY_HUD_KEY), true); }
  catch { return true; }
}

function normalizeResolutionScaleSetting(value: unknown): ResolutionScaleSetting {
  if (value === null || value === undefined || value === '') return '1';
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return '1';
  const nearest = RESOLUTION_SCALE_PRESETS.reduce((best, candidate) => (
    Math.abs(candidate - numeric) < Math.abs(best - numeric) ? candidate : best
  ));
  return String(nearest) as ResolutionScaleSetting;
}

function resolutionSnapshot(state: any): Pick<
  SpaceUiSnapshot,
  'resolutionScaleMode' | 'resolutionScale' | 'resolutionPixelRatio' | 'resolutionTargetFps'
> {
  return {
    resolutionScaleMode: state?.mode === 'auto'
      ? 'auto'
      : normalizeResolutionScaleSetting(state?.fixedScale),
    resolutionScale: Number(state?.scale) || 1,
    resolutionPixelRatio: Number(state?.effectivePixelRatio) || 1,
    resolutionTargetFps: state?.targetFps === 60 ? 60 : 120
  };
}

export interface NearbyEntityItem {
  id: string | number;
  name: string;
  pos: { x: number; y: number; z: number };
  dist: number;
  type: string;
}

export interface EntityHostingHandlers {
  host: (entity: any, maxCredits: number) => Promise<SpaceEntityHostingStatus>;
  stop: (entityId: string) => Promise<SpaceEntityHostingStatus>;
  get: (entityId: string) => Promise<SpaceEntityHostingStatus>;
  refresh: () => Promise<void>;
}

const EMPTY_HOSTING: SpaceHostingList = { enabled: false, worker_available: false,
  capacity: { limit: 128, total: 0, used: 0, available: 0 }, items: [] };

export function hostingAvailabilityMessage(hosting: SpaceHostingList): string {
  if (!hosting.enabled) return 'Server hosting is disabled';
  if (!hosting.worker_available) return 'Hosting worker unavailable';
  if (hosting.capacity.available === 0) return 'Hosting capacity is full';
  return 'Hosting available';
}

export function hostingErrorMessage(error: any): string {
  switch (error?.code) {
    case 'HOSTING_DISABLED': return 'Server hosting is currently disabled.';
    case 'HOSTING_WORKER_UNAVAILABLE': return 'The hosting worker is unavailable. Please try again later.';
    case 'HOSTING_CORE_UNAVAILABLE': return 'No dedicated hosting core is available. Please try again later.';
    case 'HOSTING_CORES_FULL': return 'Hosting capacity is full. Stop a hosted entity or try again later.';
    case 'HOSTING_CREDITS_REQUIRED': return 'Not enough credits to start hosting. At least 1 credit is required.';
    case 'ACCOUNT_SERVICE_UNAVAILABLE':
    case 'ACCOUNT_SERVICE_NOT_CONFIGURED':
    case 'ACCOUNT_SERVICE_TLS_REQUIRED': return 'Hosting cannot reach the account service. Please try again later.';
    case 'HOSTING_BUDGET_INVALID': return 'Choose a hosting budget between 1 and 168 credits.';
    case 'ENTITY_HOSTING_FORBIDDEN': return 'This account is not authorized for the current hosting operation.';
    case 'HOSTING_ENTITY_TOO_COMPLEX': return 'This entity is too large to host (maximum 512 voxels and 8 components).';
    case 'HOSTING_ENTITY_BOUNDS_LIMIT': return 'This entity exceeds the hosting size limits.';
    case 'HOSTING_STATE_CHANGED': return 'Entity execution changed. Refresh and try again.';
    case 'ENTITY_OCCUPIED': return 'This entity is occupied by another endpoint. Ask its executor to stop it first.';
    case 'HOSTING_WORLD_INACTIVE': return 'This world is not available for hosting.';
    default: return error?.message || 'Hosting could not be updated. Please try again.';
  }
}

export interface AgentMessage {
  role: 'user' | 'assistant';
  content: string;
  reasoning?: string;
  code?: string | null;
  targetId?: string | null;
  isStreaming?: boolean;
}

export interface SelectorView {
  micro: boolean;
  shape: SelectorShape;
  title: string;
  details: string;
  hasSelection: boolean;
  canAssemble: boolean;
  canAssembleKinematic: boolean;
  isSubContraptionAssembly: boolean;
  assembleLabel: string;
  canCopy: boolean;
  canModify: boolean;
  canDelete: boolean;
}

export interface SelectorContextMenuView {
  x: number;
  y: number;
  actionsOnly?: boolean;
}

export interface EntityContextMenuView extends SelectorContextMenuView {
  contraption: any;
  componentId?: string;
}

export interface BulkEditView {
  label: string;
  phase: 'applying' | 'waiting' | 'syncing' | 'complete' | 'failed';
  processed: number;
  total: number;
  changed: number;
  detail?: string;
}

export interface WorldEditSyncView {
  pendingBatches: number;
  pendingMutations: number;
  sending: boolean;
  retrying: boolean;
  retryDelayMs: number;
  acknowledgedBatches: number;
  acknowledgedMutations: number;
  backpressured: boolean;
  quota: {
    dailyLimit: number;
    usedToday: number;
    remainingToday: number;
    resetAt: string;
  } | null;
  blockedCode: string | null;
}

export interface TelemetryView {
  groundDistance: string;
  altitude: string;
  speed: string;
  mass: string;
  powerPercent: number;
  status: string;
  executionTime: string;
  logs: string[];
}

export interface SpaceUiSnapshot {
  revision: number;
  inventoryRevision: number;
  entityLabels: EntityLabelView[];
  wrenchTarget: Contraption | null;
  modelingView: ModelingView;
  textCreation: TextCreationView;
  editorDefinitionVersion: number;
  componentProperties: ReturnType<Contraption['getNodeProperties']>;
  controller: UiPlayerController | null;
  world: UiWorld | null;
  contraptions: UiContraptionManager | null;
  sceneRenderer: UiSceneRenderer | null;
  navigationSystem: UiNavigationSystem | null;
  minimap: UiMinimap | null;
  hasStarted: boolean;
  pointerLocked: boolean;
  activeModal: SpaceModal;
  apiDocsOpen: boolean;
  agentSetupOpen: boolean;
  hotbarSlots: Array<{ type: string; value: string; name: string; icon: string; desc: string }>;
  selectedHotbarIndex: number;
  selectedColor: number;
  selectedColorIndex: number;
  selectedMaterialId: number;
  paletteColors: PaletteEntry[];
  paletteEditorOpen: boolean;
  activeColorSetId: string | null;
  activeInventoryCategory: 'item' | 'colorset';
  selectedInventoryIndex: number;
  editingContraption: Contraption | null;
  selectedComponentNodeId: string;
  scriptDraft: string;
  globalPlaybackState: 'play' | 'stop';
  agentMessages: AgentMessage[];
  agentBusy: boolean;
  agentConfig: any;
  fpsText: string;
  pingText: string;
  pingClass: string;
  positionText: string;
  terrainLoadProgress: TerrainAoiLoadProgress;
  distantTerrainProgress: DistantTerrainProgress;
  networkRates: NetworkRates;
  nearbyEntities: NearbyEntityItem[];
  entityOutput: EntityOutputView[];
  hosting: SpaceHostingList;
  hostingBusyIds: string[];
  hostingError: string | null;
  selector: SelectorView;
  selectorContextMenu: SelectorContextMenuView | null;
  entityContextMenu: EntityContextMenuView | null;
  currentUserName: string | null;
  brushMicro: boolean;
  hammerMicro: boolean;
  hammerPlacementActive: boolean;
  hammerPlacement: HammerPlacementView;
  bulkEdit: BulkEditView | null;
  tutorialSaving: boolean;
  worldEditSync: WorldEditSyncView;
  telemetry: TelemetryView;
  fov: number;
  perspective: PlayerPerspective;
  cameraDistance: number;
  renderDistance: number;
  minimapEnabled: boolean;
  hideCodelessEntityHud: boolean;
  particlesEnabled: boolean;
  distantSurfaceEnabled: boolean;
  distantSurfaceCacheState: 'unavailable' | 'ready' | 'clearing';
  distantSurfaceSettings: DistantSurfaceSettings;
  worldProjection: WorldProjection;
  resolutionScaleMode: ResolutionScaleSetting | 'auto';
  resolutionScale: number;
  resolutionPixelRatio: number;
  resolutionTargetFps: number;
  shadowsEnabled: boolean;
  lightingQuality: LightingQuality;
  graphicsBenchmarkRecord: StoredGraphicsBenchmarkRecord | null;
  graphicsBenchmarkRunning: boolean;
  companion: { name: string | null; unavailable: boolean };
  skinWarning: string | null;
  currentSkin: { url: string; model: 'strong' | 'slim' } | null;
  apiWorldId: string | null;
  toast: { id: number; message: string; tone: 'default' | 'warning' } | null;
  isAdmin: boolean;
  musicEnabled: boolean;
  effectsEnabled: boolean;
  sessionMode: 'online';
  queuePosition: number | null;
  onlineReady: boolean;
  touchMode: boolean;
  touchControlsPreference: TouchControlsPreference;
  touchMultiSelect: boolean;
  isFlying: boolean;
  isDriving: boolean;
  wrenchGrabActive: boolean;
  drivenVehicleInputCodes: string[];
  mobileToolDrawerOpen: boolean;
  mobileModelingPropsOpen: boolean;
  mobileMenuOpen: boolean;
  mobileNavOpen: boolean;
  landscapeBlocked: boolean;
}

type Listener = () => void;

const HOTBAR_SLOTS = [
  { type: 'tool', value: SpecialTool.SELECTOR, name: 'Selector', icon: '', desc: `Select and copy world/entity regions (max ${MAX_SELECTION_BOUNDS}×${MAX_SELECTION_BOUNDS}×${MAX_SELECTION_BOUNDS}); no build action` },
  { type: 'tool', value: SpecialTool.HAMMER, name: 'Hammer', icon: '', desc: 'LMB preview · Drag XYZ · Enter build / attach · RMB cancel · Arrows rotate · T text · Tab micro/std' },
  { type: 'tool', value: SpecialTool.WRENCH, name: 'Wrench', icon: '', desc: 'Drag pivot XYZ axes to move · drag arrows to rotate · hold to lift the entity · double-click start/stop · right-click menu' },
  { type: 'tool', value: SpecialTool.SHOVEL, name: 'Shovel', icon: '', desc: 'Remove / place 1x1x1 standard blocks' },
  { type: 'tool', value: SpecialTool.SPOON, name: 'Spoon', icon: '', desc: 'Carve 8x8x8 micro voxels cell by cell' },
  { type: 'tool', value: SpecialTool.BRUSH, name: 'Brush', icon: '', desc: 'LMB paint · RMB 2-point dye · Tab micro/std' },
  { type: 'tool', value: SpecialTool.MODELING, name: 'Modeling', icon: '', desc: 'LMB select / drag · RMB add / draw size · R copy · Del delete · right panel: properties' }
];

const EMPTY_SELECTOR: SelectorView = {
  micro: false,
  shape: 'box',
  title: 'Standard Selection',
  details: '',
  hasSelection: false,
  canAssemble: false,
  canAssembleKinematic: false,
  isSubContraptionAssembly: false,
  assembleLabel: 'Assemble (Dynamic)',
  canCopy: false,
  canModify: false,
  canDelete: false
};

const EMPTY_TELEMETRY: TelemetryView = {
  groundDistance: '0.00 m',
  altitude: '0.0 m',
  speed: '0.00 m/s',
  mass: '0.0 kg',
  powerPercent: 0,
  status: 'stopped',
  executionTime: 'Init 0.00 ms · Run 0.00 ms',
  logs: ['Terminal ready, waiting for script output...']
};

const EMPTY_WORLD_EDIT_SYNC: WorldEditSyncView = {
  pendingBatches: 0,
  pendingMutations: 0,
  sending: false,
  retrying: false,
  retryDelayMs: 0,
  acknowledgedBatches: 0,
  acknowledgedMutations: 0,
  backpressured: false,
  quota: null,
  blockedCode: null
};

function editorScriptDraft(contraption: any, nodeId: string): string {
  const source = contraption.getNodeScript?.(nodeId) ?? '';
  // Older editors saved these generated notes as code. Only migrate exact
  // templates; player-authored comments and scripts must remain untouched.
  const legacyRootHelp = `// [root component controller]
// Unified API: self (every component has the same surface)
// Rigid body: self.applyForce([fx, fy, fz]), self.applyTorque([...])
// Drive children: self.child('child_name')
// Held key: ctx.input.down('KeyW')
// Edge: ctx.input.pressed('Space'), ctx.input.released('KeyW')

`;
  const legacyChildHelp = `// [${nodeId} child component controller]
// Unified API: self (every component has the same surface)
// Kinematics: self.setLocalPosition([x, y, z]), self.setLocalSpin(axis, rpm)
// Thrust: self.applyThrust([fx, fy, fz]) — direction decoupled from spin
// self.setLocalPosition([0, Math.sin(ctx.time * 2) * 0.5, 0]);
`;
  return source === legacyRootHelp || source === legacyChildHelp ? '' : source;
}

function entityRootId(contraption: any): string {
  if (typeof contraption?.rootComponentId === 'string' && contraption.rootComponentId) {
    return contraption.rootComponentId;
  }
  for (const node of contraption?.entityNodes?.values?.() || []) {
    if (node?.parentId === null && typeof node.id === 'string') return node.id;
  }
  return '';
}

/**
 * Observable, DOM-free bridge between the simulation and React. The engine can
 * call its stable action surface while every visual update is rendered by
 * React components from immutable snapshots.
 */
export class SpaceUiStore {
  private listeners = new Set<Listener>();
  private toastTimer: ReturnType<typeof setTimeout> | null = null;
  private bulkEditClearTimer: ReturnType<typeof setTimeout> | null = null;
  private codeEditorStopPromise: Promise<void> = Promise.resolve();
  private codeEditorIsStoppedForEdits = false;
  private codeEditorSession = 0;
  private lastHudPublishAt = 0;
  private toastSequence = 0;
  private remotePlayers: any[] = [];
  private entityOutputCollector = new EntityOutputCollector();
  private particleSystem: any = null;
  private marketClient: SpaceMarketClient | null = null;
  private clearDistantSurfaceCacheAction: (() => Promise<void>) | null = null;
  private tutorialActions: {
    navigate(enter: boolean): Promise<void>;
    save: (() => Promise<void>) | null;
  } | null = null;
  private apiKeyClient: SpaceApiKeyClient | null = null;
  private queueCancelHandler: (() => Promise<void>) | null = null;
  private enterOnlineHandler: (() => void) | null = null;
  private entityHostingHandlers: EntityHostingHandlers | null = null;

  private snapshot: SpaceUiSnapshot = {
    revision: 0,
    inventoryRevision: 0,
    entityLabels: [],
    wrenchTarget: null,
    modelingView: EMPTY_MODELING_VIEW,
    textCreation: EMPTY_TEXT_CREATION,
    componentProperties: null,
    editorDefinitionVersion: 0,
    controller: null,
    world: null,
    contraptions: null,
    sceneRenderer: null,
    navigationSystem: null,
    minimap: null,
    hasStarted: false,
    pointerLocked: false,
    activeModal: null,
    apiDocsOpen: false,
    agentSetupOpen: false,
    hotbarSlots: HOTBAR_SLOTS,
    selectedHotbarIndex: 0,
    selectedColor: normalizeColor(PRESET_COLORS[0]?.hex || '#f2a93b'),
    selectedColorIndex: 0,
    selectedMaterialId: 0,
    paletteColors: PRESET_COLORS.slice(0, 9).map(item => normalizePaletteEntry({
      name: item.name,
      stops: [{ color: item.hex, position: 0 }],
      materialId: 0,
    })),
    paletteEditorOpen: false,
    activeColorSetId: null,
    activeInventoryCategory: 'item',
    selectedInventoryIndex: 0,
    editingContraption: null,
    selectedComponentNodeId: '',
    scriptDraft: '',
    globalPlaybackState: 'play',
    agentMessages: [],
    agentBusy: false,
    agentConfig: SPACE_LOCAL_SESSION ? normalizeAgentConfig() : loadAgentConfig(),
    fpsText: '60 FPS',
    terrainLoadProgress: { readyChunks: 0, totalChunks: 0, ready: false },
    distantTerrainProgress: IDLE_DISTANT_TERRAIN_PROGRESS,
    networkRates: { downloadBytesPerSecond: 0, uploadBytesPerSecond: 0 },
    pingText: '-- ms',
    pingClass: 'hud-ping ping-unknown',
    positionText: 'X: -- | Y: -- | Z: --',
    nearbyEntities: [],
    entityOutput: [],
    hosting: EMPTY_HOSTING,
    hostingBusyIds: [],
    hostingError: null,
    selector: EMPTY_SELECTOR,
    selectorContextMenu: null,
    entityContextMenu: null,
    currentUserName: null,
    brushMicro: false,
    hammerMicro: false,
    hammerPlacementActive: false,
    hammerPlacement: EMPTY_HAMMER_PLACEMENT,
    bulkEdit: null,
    tutorialSaving: false,
    worldEditSync: EMPTY_WORLD_EDIT_SYNC,
    telemetry: EMPTY_TELEMETRY,
    fov: 75,
    perspective: 'first_person',
    cameraDistance: 4,
    renderDistance: 12,
    minimapEnabled: false,
    hideCodelessEntityHud: readHideCodelessEntityHud(),
    particlesEnabled: true,
    distantSurfaceEnabled: !SPACE_TUTORIAL,
    distantSurfaceCacheState: 'unavailable',
    distantSurfaceSettings: { ...DEFAULT_DISTANT_SURFACE_SETTINGS },
    worldProjection: 'torus',
    resolutionScaleMode: '1',
    resolutionScale: 1,
    resolutionPixelRatio: 1,
    resolutionTargetFps: 120,
    shadowsEnabled: false,
    lightingQuality: DEFAULT_LIGHTING_QUALITY,
    graphicsBenchmarkRecord: readStoredBenchmarkRecord(),
    graphicsBenchmarkRunning: false,
    companion: { name: null, unavailable: false },
    skinWarning: null,
    currentSkin: null,
    apiWorldId: null,
    toast: null,
    isAdmin: false,
    musicEnabled: DEFAULT_MUSIC_ENABLED,
    effectsEnabled: true,
    sessionMode: 'online',
    queuePosition: null,
    onlineReady: false,
    touchMode: resolveTouchControlsActive(readStoredTouchControlsPreference(), isTouchCapableDevice()),
    touchControlsPreference: readStoredTouchControlsPreference(),
    touchMultiSelect: false,
    isFlying: false,
    isDriving: false,
    wrenchGrabActive: false,
    drivenVehicleInputCodes: [],
    mobileToolDrawerOpen: false,
    mobileModelingPropsOpen: false,
    mobileMenuOpen: false,
    mobileNavOpen: false,
    landscapeBlocked: typeof window !== 'undefined'
      && requiresLandscapeOrientation(
        resolveTouchControlsActive(readStoredTouchControlsPreference(), isTouchCapableDevice()),
        window.innerWidth,
        window.innerHeight,
      )
  };

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): SpaceUiSnapshot => this.snapshot;

  private buildEntityLabels(state: SpaceUiSnapshot): EntityLabelView[] {
    const { controller, contraptions, hideCodelessEntityHud } = state;
    const wrench = controller?.activeTool === SpecialTool.WRENCH;
    const wrenchSelection = wrench ? controller.wrenchGrab?.contraption || controller.wrenchPivotTarget?.contraption : null;
    const selection = controller?.selectedBlockSelection?.contraption || controller?.selectedSubtree?.contraption
      || controller?.selectorRange?.contraption || contraptions?.childSelection?.contraption;
    const now = performance.now();
    const labels: EntityLabelView[] = [];
    for (const entity of contraptions?.contraptions || []) {
      const hasCode = entity.hasRunnableScripts?.() !== false;
      const status = entityRunStatus(entity, state.currentUserName);
      // Keep live remote execution visible even if its source is unavailable here.
      const focused = selection === entity || wrenchSelection === entity || (wrench && state.wrenchTarget === entity);
      const brief = hideCodelessEntityHud && !hasCode && !status.running && !status.errorNodeId && !focused;
      if (brief && !(entity.assemblyHighlightUntil > now)) continue;
      labels.push({
        entity, name: entityDisplayName(entity), status, hasCode, brief,
        canControl: !entity.serverManaged || entity.serverCanControl === true,
        canEdit: !entity.serverManaged || entity.serverCanEdit === true,
        executionMode: entity.serverExecutionMode,
        hostingCoreId: (entity as Contraption & { serverHostingCoreId?: number }).serverHostingCoreId ?? null,
      });
    }
    return labels;
  }

  private patch(partial: Partial<SpaceUiSnapshot>): void {
    const previous = this.snapshot;
    const next = { ...previous, ...partial, revision: previous.revision + 1 };
    next.selector = retainView(previous.selector, next.selector);
    next.nearbyEntities = retainView(previous.nearbyEntities, next.nearbyEntities);
    next.telemetry = retainView(previous.telemetry, next.telemetry);
    next.wrenchTarget = next.controller?.hoveredContraptionHit?.contraption || next.controller?.hoveredContraption || null;
    next.entityLabels = retainView(previous.entityLabels, this.buildEntityLabels(next));
    const tool = next.controller?.modeling;
    const selection = tool?.getDisplaySelection?.();
    // Terrain decorations follow terrain edit rules; entity ones need edit access.
    const canEdit = !!selection && (selection.terrain ? true : next.controller?.canEditEntityInternals(selection.contraption) === true);
    next.modelingView = retainView(previous.modelingView, tool ? {
      selection: selection ? {
        contraption: selection.contraption ?? null, componentId: selection.componentId ?? null,
        terrain: selection.terrain ? { ...selection.terrain } : null, decorationId: selection.decorationId,
        key: selection.terrain
          ? `terrain:${selection.terrain.x},${selection.terrain.y},${selection.terrain.z}:${selection.decorationId}`
          : `${selection.contraption.id}:${selection.componentId}:${selection.decorationId}`,
        ownerLabel: selection.terrain
          ? `Terrain block ${selection.terrain.x}, ${selection.terrain.y}, ${selection.terrain.z}`
          : selection.contraption.getComponentName(selection.componentId) || selection.componentId,
        value: structuredClone(selection.value),
      } : null,
      canEdit, editable: canEdit && !tool.isDragging, isDragging: !!tool.isDragging,
      canUndo: !!tool.canUndo, canRedo: !!tool.canRedo,
      creationDimensions: tool.creationDimensions ? [...tool.creationDimensions] : null,
    } : EMPTY_MODELING_VIEW);
    next.editorDefinitionVersion = next.editingContraption?.definitionVersion ?? 0;
    next.textCreation = retainView(previous.textCreation, next.controller?.textCreationView ?? EMPTY_TEXT_CREATION);
    const derivedHammerPlacement = next.controller
      ? this.buildHammerPlacementView(next.controller)
      : (partial.hammerPlacement ?? previous.hammerPlacement);
    next.hammerPlacement = retainView(previous.hammerPlacement, derivedHammerPlacement);
    next.hammerPlacementActive = next.controller
      ? !!next.controller.hammerPlacementActive
      : next.hammerPlacement.active;
    next.isFlying = Boolean(next.controller?.physics?.isFlying);
    next.isDriving = Boolean(next.controller?.isDriving);
    next.wrenchGrabActive = Boolean(next.controller?.wrenchGrab?.active);
    next.touchMultiSelect = Boolean(next.controller?.touchMultiSelect);
    next.drivenVehicleInputCodes = retainView(
      previous.drivenVehicleInputCodes,
      next.isDriving ? extractEntityInputCodes(next.controller?.drivenContraption) : [],
    );
    next.componentProperties = retainView(previous.componentProperties, next.activeModal === 'code'
      ? next.editingContraption?.getNodeProperties?.(next.selectedComponentNodeId) ?? null : null);
    this.snapshot = next;
    this.snapshot.controller?.setWorldPickingSuspended?.(this.snapshot.activeModal === 'code' || this.snapshot.textCreation.open);
    for (const listener of this.listeners) listener();
  }

  refresh(): void {
    // Inventory objects are mutable; publish an explicit version for narrowed
    // subscribers when callers edit them in place (for example, a rename).
    this.patch({ inventoryRevision: this.snapshot.inventoryRevision + 1 });
  }

  setEntityHostingHandlers(handlers: EntityHostingHandlers | null): void {
    this.entityHostingHandlers = SPACE_LOCAL_SESSION ? null : handlers;
    this.patch({ hosting: EMPTY_HOSTING, hostingBusyIds: [], hostingError: null });
  }

  setHostingState(hosting: SpaceHostingList): void {
    this.patch({ hosting, hostingError: null });
  }

  setHostingError(message: string): void { this.patch({ hostingError: message }); }

  private async hostingAction(entityId: string, action: () => Promise<SpaceEntityHostingStatus>, enabled: boolean): Promise<boolean> {
    if (this.snapshot.hostingBusyIds.includes(entityId)) return false;
    this.patch({ hostingBusyIds: [...this.snapshot.hostingBusyIds, entityId], hostingError: null });
    try {
      const result = await action();
      // A durable mutation receipt updates the HUD even if the following list
      // request failed. Capacity remains server-reported (Stop drains async).
      const items = this.snapshot.hosting.items.filter(item => item.entity_id !== result.entity_id);
      if (result.execution_mode === 'hosted' && result.can_manage) items.unshift(result);
      this.patch({ hosting: { ...this.snapshot.hosting, items } });
      this.showToast(enabled ? `Server hosting started · Core ${Number(result.core_id) + 1} · up to ${result.budget_remaining_credits} credit(s)`
        : 'Server hosting stopped. Unused prepaid time is preserved.');
      return true;
    } catch (error) {
      this.showToast(hostingErrorMessage(error), { tone: 'warning' });
      return false;
    } finally {
      this.patch({ hostingBusyIds: this.snapshot.hostingBusyIds.filter(id => id !== entityId) });
    }
  }

  hostEntity(entity: any, maxCredits: number): Promise<boolean> {
    if (!this.entityHostingHandlers) {
      this.showToast('Hosting is only available in an online world.', { tone: 'warning' });
      return Promise.resolve(false);
    }
    if (!Number.isInteger(maxCredits) || maxCredits < 1 || maxCredits > 168) {
      this.showToast('Choose a hosting budget between 1 and 168 credits.', { tone: 'warning' });
      return Promise.resolve(false);
    }
    return this.hostingAction(String(entity.publicId), () => this.entityHostingHandlers!.host(entity, maxCredits), true);
  }

  stopHostedEntity(entityId: string): Promise<boolean> {
    if (!this.entityHostingHandlers) return Promise.resolve(false);
    return this.hostingAction(entityId, () => this.entityHostingHandlers!.stop(entityId), false);
  }

  async refreshHosting(): Promise<void> {
    try { await this.entityHostingHandlers?.refresh(); }
    catch { this.patch({ hostingError: 'Hosting status is temporarily unavailable. Try refreshing.' }); }
  }

  async teleportToHostedEntity(entityId: string): Promise<boolean> {
    const handlers = this.entityHostingHandlers;
    const { controller, world, navigationSystem } = this.snapshot;
    if (!handlers || !controller?.physics) return false;
    if (this.snapshot.hostingBusyIds.includes(entityId)) return false;
    this.patch({ hostingBusyIds: [...this.snapshot.hostingBusyIds, entityId] });
    try {
      const entity = await handlers.get(entityId); // Fresh pose, including outside AOI.
      const position = entity.teleport_position || entity.position;
      const x = wrapX(position.x_cm / 100), z = wrapZ(position.z_cm / 100);
      const y = Math.max(2, Math.min(254, position.y_cm / 100));
      navigationSystem?.stopNavigation?.('cancelled');
      if (controller.isDriving) controller.toggleDriveVehicle?.();
      if (controller.wrenchGrab) controller.releaseWrenchGrab?.();
      controller.unlock?.();
      // Stay safely in flight during remote terrain preload, then use the same
      // collision-safe placement and interpolation reset as reconnect spawn.
      controller.physics.isFlying = true;
      controller.physics.position.set(x, y, z);
      controller.physics.velocity.set(0, 0, 0);
      controller.physics.ridingContraption = null;
      controller.physics.ridingBodyId = null;
      controller.physics.resetRenderInterpolation?.();
      await world?.preloadTerrainAoi?.(x, z);
      controller.physics.setInitialPosition(x, y, z);
      controller.physics.isFlying = true;
      controller.physics.isOnGround = false;
      this.refresh();
      void controller.requestLock?.();
      this.showToast(`Teleported to ${entity.name}`);
      return true;
    } catch (error) {
      this.showToast(error instanceof Error ? error.message : 'Unable to teleport to this entity.', { tone: 'warning' });
      return false;
    } finally {
      this.patch({ hostingBusyIds: this.snapshot.hostingBusyIds.filter(id => id !== entityId) });
    }
  }

  setController(controller: UiPlayerController | null): void {
    let paletteColors = this.snapshot.paletteColors;
    try {
      const saved = readPreference('space_palette_colors');
      const parsed = saved ? JSON.parse(saved) : null;
      if (Array.isArray(parsed) && parsed.length >= 9) {
        let migrated = false;
        paletteColors = parsed.slice(0, 9).map((item: any) => {
          const entry = normalizePaletteEntry(item);
          const nextMaterialId = migrateLegacyVoxelMaterialId(entry.materialId);
          if (nextMaterialId !== entry.materialId) {
            migrated = true;
            return { ...entry, materialId: nextMaterialId };
          }
          return entry;
        });
        if (migrated) {
          try { writePreference('space_palette_colors', JSON.stringify(paletteColors)); } catch { }
        }
      }
    } catch { }

    const fov = Number(controller?.fov || 75);
    const perspective = (controller?.perspective || 'first_person') as PlayerPerspective;
    const cameraDistance = Number(controller?.thirdPersonDistance || 4);
    const touchControlsPreference = normalizeTouchControlsPreference(
      controller?.touchControlsPreference ?? this.snapshot.touchControlsPreference,
    );
    const touchMode = typeof controller?.touchMode === 'boolean'
      ? controller.touchMode
      : resolveTouchControlsActive(touchControlsPreference, isTouchCapableDevice());
    this.patch({
      controller,
      hammerMicro: Boolean(controller?.hammerMicroMode),
      paletteColors,
      fov,
      perspective,
      cameraDistance,
      touchControlsPreference,
      touchMode,
      selectedMaterialId: normalizeVoxelMaterialId(controller?.selectedMaterialId)
    });

    this.applyPaletteEntry(0, false);
    this.applyActiveSlot(false);
    this.syncInventoryState();

    try {
      const savedFov = readPreference('space_setting_fov');
      const savedPerspective = readPreference('space_setting_perspective') as PlayerPerspective | null;
      const savedDistance = readPreference('space_setting_cam_dist');
      const savedMusicEnabled = readPreference(MUSIC_ENABLED_SETTING_KEY);
      const savedEffectsEnabled = readPreference(EFFECTS_ENABLED_SETTING_KEY);
      const savedMuted = readPreference(LEGACY_MUTED_SETTING_KEY);
      if (savedFov) this.setFov(Number(savedFov), false);
      if (savedPerspective) this.setPerspective(savedPerspective, false);
      if (savedDistance) this.setCameraDistance(Number(savedDistance), false);

      const legacyEnabled = savedMuted === 'true' ? false : savedMuted === 'false' ? true : null;
      const musicEnabled = savedMusicEnabled === null
        ? (legacyEnabled ?? DEFAULT_MUSIC_ENABLED)
        : storedBoolean(savedMusicEnabled, DEFAULT_MUSIC_ENABLED);
      const effectsEnabled = savedEffectsEnabled === null
        ? (legacyEnabled ?? true)
        : storedBoolean(savedEffectsEnabled, true);
      this.setMusicEnabled(musicEnabled, false);
      this.setEffectsEnabled(effectsEnabled, false);

      // Preserve an explicit old preference once, then let the two new keys
      // evolve independently. An absent legacy key receives the new defaults.
      if (legacyEnabled !== null) {
        if (savedMusicEnabled === null) writePreference(MUSIC_ENABLED_SETTING_KEY, String(musicEnabled));
        if (savedEffectsEnabled === null) writePreference(EFFECTS_ENABLED_SETTING_KEY, String(effectsEnabled));
      }
    } catch { }
  }

  setAuthenticatedSession(apiOrigin: string, token: string, isAdmin = false, worldId: string | null = null, accountOrigin: string = apiOrigin, currentUserName: string | null = null): void {
    if (SPACE_LOCAL_SESSION || !token) {
      this.marketClient = null;
      this.apiKeyClient = null;
      this.patch({ isAdmin: false, apiWorldId: null, currentUserName });
      return;
    }
    this.marketClient = new SpaceMarketClient(apiOrigin, token);
    this.apiKeyClient = new SpaceApiKeyClient(accountOrigin, token, fetch, apiOrigin);
    this.patch({ isAdmin: !!isAdmin, apiWorldId: worldId, currentUserName });
  }

  setSessionState(
    mode: 'online' = 'online',
    queuePosition: number | null = null,
    cancelQueue: (() => Promise<void>) | null = null,
    onlineReady = false,
    enterOnline: (() => void) | null = null
  ): void {
    this.queueCancelHandler = cancelQueue;
    this.enterOnlineHandler = enterOnline;
    this.patch({ sessionMode: mode, queuePosition, onlineReady });
  }

  async cancelSpaceQueue(): Promise<void> {
    const cancel = this.queueCancelHandler;
    if (!cancel) return;
    try {
      await cancel();
    } catch {
      this.showToast('Failed to cancel queue. Please try again later.');
    }
  }

  enterOnlineSpace(): void {
    this.enterOnlineHandler?.();
  }

  getMarketClient(): SpaceMarketClient | null {
    return this.marketClient;
  }

  getApiKeyClient(): SpaceApiKeyClient | null {
    return this.apiKeyClient;
  }

  setWorld(world: UiWorld | null): void {
    let distantSurfaceEnabled = !SPACE_TUTORIAL;
    try {
      distantSurfaceEnabled = !SPACE_TUTORIAL
        && storedBoolean(readPreference(DISTANT_SURFACE_ENABLED_SETTING_KEY), true);
    } catch { }
    let distantSurfaceSettings = normalizeDistantSurfaceSettings(
      world?.getDistantSurfaceSettings?.() || DEFAULT_DISTANT_SURFACE_SETTINGS,
    );
    try {
      const saved = readPreference('space_setting_distant_surface');
      if (!SPACE_TUTORIAL && saved) {
        const parsed = JSON.parse(saved);
        distantSurfaceSettings = world?.setDistantSurfaceSettings?.(parsed)
          || normalizeDistantSurfaceSettings(parsed);
      }
    } catch { }
    this.patch({
      world,
      renderDistance: Number(world?.renderDistance || 12),
      distantSurfaceSettings,
    });
    this.setDistantSurfaceEnabled(distantSurfaceEnabled, false);
    try {
      const saved = readPreference('space_setting_render_dist');
      if (!SPACE_TUTORIAL && saved) this.setRenderDistance(Number(saved), false);
    } catch { }
  }

  setContraptions(contraptions: UiContraptionManager | null): void {
    this.entityOutputCollector = new EntityOutputCollector();
    this.patch({ contraptions, entityOutput: [] });
  }

  clearEntityOutput(): void {
    this.patch({ entityOutput: this.entityOutputCollector.clear(this.snapshot.contraptions?.contraptions || []) });
  }

  setSceneRenderer(sceneRenderer: UiSceneRenderer | null): void {
    if (sceneRenderer) {
      sceneRenderer.onEntityPreviewNodeSelect = (nodeId: string) => this.selectComponentTreeNode(nodeId);
      sceneRenderer.onResolutionScaleChange = (state: any) => {
        this.patch(resolutionSnapshot(state));
      };
    }
    let setting: ResolutionScaleSetting = '1';
    let shadowsEnabled = false;
    let lightingQuality = DEFAULT_LIGHTING_QUALITY;
    let worldProjection: WorldProjection = 'torus';
    try {
      setting = normalizeResolutionScaleSetting(readPreference('space_setting_resolution_scale'));
      worldProjection = readPreference(WORLD_PROJECTION_SETTING_KEY) === 'flat' ? 'flat' : 'torus';
      shadowsEnabled = readPreference('space_setting_shadows') === 'true';
      lightingQuality = normalizeLightingQuality(readPreference(LIGHTING_QUALITY_SETTING_KEY));
    } catch { }
    this.setWorldProjection(worldProjection, false);
    this.setDistantSurfaceEnabled(this.snapshot.distantSurfaceEnabled, false);
    const state = sceneRenderer?.setResolutionScale?.(Number(setting))
      || sceneRenderer?.getResolutionScaleState?.();
    shadowsEnabled = sceneRenderer?.setShadowsEnabled?.(shadowsEnabled) ?? shadowsEnabled;
    lightingQuality = sceneRenderer?.setLightingQuality?.(lightingQuality) ?? lightingQuality;
    this.patch({
      sceneRenderer, shadowsEnabled, lightingQuality,
      ...resolutionSnapshot(sceneRenderer?.getResolutionScaleState?.() || state)
    });
  }

  setNavigationSystem(navigationSystem: UiNavigationSystem | null): void {
    this.patch({ navigationSystem });
  }

  setMinimap(minimap: UiMinimap | null): void {
    let minimapEnabled = false;
    try {
      minimapEnabled = readPreference('space_setting_minimap') === 'true';
    } catch { }
    minimapEnabled = minimap?.setEnabled?.(minimapEnabled) ?? minimapEnabled;
    this.patch({ minimap, minimapEnabled });
  }

  setParticleSystem(particleSystem: any): void {
    this.particleSystem = particleSystem;
    let enabled = true;
    try {
      enabled = readPreference('space_setting_particles') !== 'false';
    } catch { }
    enabled = particleSystem?.setEnabled?.(enabled) ?? enabled;
    this.patch({ particlesEnabled: enabled });
  }

  setRemotePlayers(players: any[]): void {
    this.remotePlayers = Array.isArray(players) ? players : [];
    this.refresh();
  }

  startGame(capturePointer = true): void {
    this.patch({ hasStarted: true, activeModal: null });
    if (capturePointer && !this.snapshot.landscapeBlocked) void this.snapshot.controller?.requestLock?.();
  }

  resumeFromCanvas(): void {
    const state = this.snapshot;
    if (state.landscapeBlocked) return;
    if (state.textCreation.open) return;
    if (state.controller?.modeling?.capturesPointer()) return;
    if (state.hasStarted && !state.activeModal && !state.apiDocsOpen
      && !state.selectorContextMenu && !state.entityContextMenu && !state.controller?.isLocked) {
      void state.controller?.requestLock?.();
    }
  }

  setPointerLocked(locked: boolean): void {
    this.patch({ pointerLocked: !!locked, hasStarted: locked ? true : this.snapshot.hasStarted });
  }

  setTouchControlsState(active: boolean, preference?: TouchControlsPreference): void {
    const nextPreference = preference
      ? normalizeTouchControlsPreference(preference)
      : this.snapshot.touchControlsPreference;
    const nextActive = Boolean(active);
    if (nextActive === this.snapshot.touchMode && nextPreference === this.snapshot.touchControlsPreference) {
      return;
    }
    const closingCodeOnMobile = nextActive && this.snapshot.activeModal === 'code';
    if (closingCodeOnMobile) this.saveCurrentDraft();
    this.patch({
      touchMode: nextActive,
      touchControlsPreference: nextPreference,
      ...(closingCodeOnMobile ? {
        activeModal: null,
        apiDocsOpen: false,
        editingContraption: null,
      } : {}),
      ...(nextActive ? {} : {
        mobileMenuOpen: false,
        mobileToolDrawerOpen: false,
        mobileModelingPropsOpen: false,
        landscapeBlocked: false,
      }),
    });
    if (closingCodeOnMobile) {
      this.snapshot.sceneRenderer?.setEntityPreviewTarget?.(null);
      this.showToast(MOBILE_CODE_EDITOR_NOTICE, { tone: 'warning' });
    }
  }

  setLandscapeBlocked(blocked: boolean): void {
    const next = Boolean(blocked);
    if (next === this.snapshot.landscapeBlocked) return;
    this.patch({ landscapeBlocked: next });
    const controller = this.snapshot.controller;
    if (next) {
      controller?.resetTouchControlState?.();
      controller?.unlock?.();
    } else if (
      this.snapshot.touchMode
      && this.snapshot.hasStarted
      && !this.hasAnyModalOpen()
      && !this.snapshot.selectorContextMenu
      && !this.snapshot.entityContextMenu
      && !this.snapshot.paletteEditorOpen
    ) {
      void controller?.requestLock?.();
    }
  }

  setTouchControlsPreference(preference: TouchControlsPreference): void {
    const normalized = saveTouchControlsPreference(normalizeTouchControlsPreference(preference));
    if (this.snapshot.controller?.setTouchControlsPreference) {
      this.snapshot.controller.setTouchControlsPreference(normalized);
      return;
    }
    const active = resolveTouchControlsActive(normalized, isTouchCapableDevice());
    this.setTouchControlsState(active, normalized);
  }

  setMobileToolDrawerOpen(open?: boolean): void {
    const next = open === undefined ? !this.snapshot.mobileToolDrawerOpen : Boolean(open);
    this.patch({
      mobileToolDrawerOpen: next,
      ...(next ? { mobileMenuOpen: false } : { paletteEditorOpen: false }),
    });
  }

  setMobileModelingPropsOpen(open?: boolean): void {
    const next = open === undefined ? !this.snapshot.mobileModelingPropsOpen : Boolean(open);
    this.patch({ mobileModelingPropsOpen: next });
  }

  setMobileMenuOpen(open?: boolean): void {
    const next = open === undefined ? !this.snapshot.mobileMenuOpen : Boolean(open);
    this.patch({ mobileMenuOpen: next, ...(next ? { mobileToolDrawerOpen: false } : {}) });
  }

  setMobileNavOpen(open?: boolean): void {
    const next = open === undefined ? !this.snapshot.mobileNavOpen : Boolean(open);
    this.patch({ mobileNavOpen: next, ...(next ? { mobileMenuOpen: false } : {}) });
  }

  hasAnyModalOpen(): boolean {
    return this.snapshot.activeModal !== null
      || this.snapshot.apiDocsOpen
      || this.snapshot.textCreation.open
      || this.snapshot.landscapeBlocked;
  }

  private saveCurrentDraft(): void {
    const { editingContraption, selectedComponentNodeId, scriptDraft } = this.snapshot;
    if (editingContraption && selectedComponentNodeId && (!editingContraption.serverManaged || editingContraption.serverCanEdit)) {
      editingContraption.setNodeScriptDraft(selectedComponentNodeId, scriptDraft);
      this.snapshot.contraptions?.saveEntitiesToStorage?.();
    }
  }

  private resetCodeEditorSession(): void {
    this.codeEditorSession++;
    this.codeEditorStopPromise = Promise.resolve();
    this.codeEditorIsStoppedForEdits = false;
  }

  closeAllModals(resumePointerLock = false): void {
    this.saveCurrentDraft();
    if (this.snapshot.activeModal === 'code') this.resetCodeEditorSession();
    const { editingContraption, sceneRenderer, controller } = this.snapshot;
    controller?.closeTextCreation?.(false);
    sceneRenderer?.setEntityPreviewTarget?.(null);
    editingContraption?.setHighlightedNode?.(null);
    this.patch({
      activeModal: null,
      apiDocsOpen: false,
      selectorContextMenu: null,
      entityContextMenu: null,
      agentSetupOpen: false,
      mobileMenuOpen: false
    });
    if (controller?.activeTool === SpecialTool.HAMMER) this.syncInventoryState();
    if (resumePointerLock || (this.snapshot.touchMode && this.snapshot.hasStarted)) void controller?.requestLock?.();
    else controller?.unlock?.();
  }

  resolveDefaultInventoryCategory(): 'item' | 'colorset' {
    const activeTool = this.snapshot.controller?.activeTool
      || this.snapshot.hotbarSlots[this.snapshot.selectedHotbarIndex]?.value;
    if (activeTool === SpecialTool.BRUSH || activeTool === SpecialTool.PIPETTE) {
      return 'colorset';
    }
    return 'item';
  }

  private toggleModal(modal: Exclude<SpaceModal, null>, forceState: boolean | null = null): void {
    const open = forceState === null ? this.snapshot.activeModal !== modal : forceState;
    if (open) {
      this.snapshot.controller?.closeTextCreation?.(false);
      if (modal === 'inventory') {
        const targetCategory = this.resolveDefaultInventoryCategory();
        this.snapshot.controller?.setActiveInventoryCategory?.(targetCategory);
        this.patch({ activeInventoryCategory: targetCategory });
      }
      this.patch({
        activeModal: modal,
        apiDocsOpen: false,
        selectorContextMenu: null,
        entityContextMenu: null,
        mobileMenuOpen: false,
        mobileToolDrawerOpen: false,
      });
      this.snapshot.controller?.unlock?.();
      if (modal === 'inventory') this.syncInventoryState();
    } else {
      if (modal === 'code') {
        this.saveCurrentDraft();
        this.resetCodeEditorSession();
      }
      this.patch({
        activeModal: null,
        agentSetupOpen: false
      });
      if (this.snapshot.controller?.activeTool === SpecialTool.HAMMER) this.syncInventoryState();
      this.snapshot.sceneRenderer?.setEntityPreviewTarget?.(null);
      this.snapshot.editingContraption?.setHighlightedNode?.(null);
      void this.snapshot.controller?.requestLock?.();
    }
  }

  toggleInventoryModal(forceState: boolean | null = null, defaultCategory?: 'item' | 'colorset'): void {
    if (forceState !== false && (forceState === true || this.snapshot.activeModal !== 'inventory')) {
      const targetCategory = defaultCategory || this.resolveDefaultInventoryCategory();
      this.snapshot.controller?.setActiveInventoryCategory?.(targetCategory);
      this.patch({ activeInventoryCategory: targetCategory });
    }
    this.toggleModal('inventory', forceState);
  }

  toggleGlobalSettingsModal(forceState: boolean | null = null): void {
    this.syncSettingsUI();
    this.toggleModal('settings', forceState);
  }

  toggleHelpModal(forceState: boolean | null = null): void {
    this.toggleModal('help', forceState);
  }

  setTutorialActions(actions: NonNullable<SpaceUiStore['tutorialActions']>): void {
    this.tutorialActions = { ...actions, save: SPACE_TUTORIAL_AUTHORING ? actions.save : null };
  }

  async navigateTutorial(enter: boolean): Promise<void> {
    if (enter && this.snapshot.touchMode) {
      this.showToast(MOBILE_TUTORIAL_NOTICE, { tone: 'warning' });
      return;
    }
    if (!this.tutorialActions) return;
    try { await this.tutorialActions.navigate(enter); }
    catch {
      this.showToast('Could not save your backpack before switching worlds. Please try again.', { tone: 'warning' });
    }
  }

  async saveTutorialLevel(): Promise<void> {
    if (!this.tutorialActions?.save || this.snapshot.tutorialSaving) return;
    if (this.snapshot.bulkEdit && !['complete', 'failed'].includes(this.snapshot.bulkEdit.phase)) {
      this.showToast('Wait for the current terrain edit to finish before saving.', { tone: 'warning' });
      return;
    }
    this.patch({ tutorialSaving: true });
    try {
      this.saveCurrentDraft();
      await this.tutorialActions.save();
      this.showToast('Tutorial level saved.');
    } catch (error) {
      this.showToast(`Could not save the tutorial: ${error instanceof Error ? error.message : String(error)}`, { tone: 'warning' });
    } finally { this.patch({ tutorialSaving: false }); }
  }

  toggleCodeEditorModal(forceState: boolean | null = null): void {
    this.toggleModal('code', forceState);
  }

  toggleAgentBuild(forceState: boolean | null = null): void {
    this.toggleModal('agent-build', forceState);
  }

  toggleAdminMonitoring(forceState: boolean | null = null): void {
    if (SPACE_LOCAL_SESSION) return;
    this.toggleModal('monitoring', forceState);
  }

  toggleApiDocs(forceState: boolean | null = null): void {
    const open = forceState === null ? !this.snapshot.apiDocsOpen : forceState;
    this.patch({ apiDocsOpen: open, selectorContextMenu: null, entityContextMenu: null });
    if (open) {
      // The reference modal covers the editor preview completely; suspend its
      // second WebGL context until the user returns to the editor.
      this.snapshot.sceneRenderer?.setEntityPreviewTarget?.(null);
      this.snapshot.controller?.unlock?.();
    } else if (this.snapshot.activeModal === 'code' && this.snapshot.editingContraption) {
      this.snapshot.sceneRenderer?.setEntityPreviewTarget?.(this.snapshot.editingContraption);
    } else {
      void this.snapshot.controller?.requestLock?.();
    }
  }

  handleEscape(): boolean {
    if (this.snapshot.landscapeBlocked) return false;
    if (this.snapshot.textCreation.open) {
      this.snapshot.controller?.closeTextCreation();
      return true;
    }
    if (this.snapshot.entityContextMenu) {
      this.closeEntityContextMenu(true);
      return true;
    }
    if (this.snapshot.selectorContextMenu) {
      this.closeSelectorContextMenu(true);
      return true;
    }
    if (this.snapshot.apiDocsOpen) {
      this.toggleApiDocs(false);
      this.showToast('API docs closed');
      return true;
    }
    if (this.hasAnyModalOpen()) {
      this.closeAllModals(false);
      this.showToast('Panel closed · click the world to resume');
      return true;
    }
    return false;
  }

  showSelectorContextMenu(position: { x?: number; y?: number; actionsOnly?: boolean } = {}): void {
    const viewportWidth = typeof window === 'undefined' ? 1024 : window.innerWidth;
    const viewportHeight = typeof window === 'undefined' ? 768 : window.innerHeight;
    const inputX = Number(position.x);
    const inputY = Number(position.y);
    // Locked events retain the cursor position from before lock, even when
    // nonzero. Capture lock state before unlock and use the aiming crosshair.
    const controller = this.snapshot.controller;
    const locked = !!controller?.isLocked || this.snapshot.pointerLocked
      || (typeof document !== 'undefined' && !!document.pointerLockElement);
    const x = !locked && Number.isFinite(inputX) ? inputX : viewportWidth / 2;
    const y = !locked && Number.isFinite(inputY) ? inputY : viewportHeight / 2;
    const actionsOnly = position.actionsOnly === true;
    // Publish the overlay first so synchronous lock-state subscribers cannot
    // accidentally resume the canvas between unlocking and opening the menu.
    this.patch({
      selectorContextMenu: actionsOnly ? { x, y, actionsOnly: true } : { x, y },
      entityContextMenu: null,
      selector: this.buildSelectorView(),
    });
    controller?.unlock?.();
  }

  closeSelectorContextMenu(resumePointerLock = false): void {
    if (!this.snapshot.selectorContextMenu) return;
    this.patch({ selectorContextMenu: null });
    if (resumePointerLock && !this.hasAnyModalOpen()) {
      void this.snapshot.controller?.requestLock?.();
    }
  }

  showEntityContextMenu(contraption: any, position: { x?: number; y?: number } = {}): boolean {
    if (!this.snapshot.contraptions?.contraptions?.includes(contraption) || this.hasAnyModalOpen()) return false;
    const width = typeof window === 'undefined' ? 1024 : window.innerWidth;
    const height = typeof window === 'undefined' ? 768 : window.innerHeight;
    const locked = this.snapshot.controller?.isLocked || this.snapshot.pointerLocked
      || (typeof document !== 'undefined' && document.pointerLockElement);
    const x = !locked && Number.isFinite(position.x) ? position.x! : width / 2;
    const y = !locked && Number.isFinite(position.y) ? position.y! : height / 2;
    const controller = this.snapshot.controller;
    const wrenchTarget = controller?.wrenchPivotTarget;
    const hit = controller?.hoveredContraptionHit;
    const candidate = controller?.activeTool === SpecialTool.WRENCH
      ? wrenchTarget?.contraption === contraption ? wrenchTarget.nodeId
        : hit?.contraption === contraption ? hit.entityId : undefined
      : undefined;
    const component = candidate ? contraption.getEntityNode?.(candidate) : null;
    const componentId = component && component.parentId !== null && candidate !== entityRootId(contraption)
      ? String(candidate) : undefined;
    this.patch({ entityContextMenu: { contraption, x, y, ...(componentId ? { componentId } : {}) }, selectorContextMenu: null });
    this.snapshot.controller?.unlock?.();
    return true;
  }

  async toggleEntityRun(contraption: any): Promise<boolean> {
    if (!contraption) return false;
    const status = entityRunStatus(contraption, this.snapshot.currentUserName);
    if (!status.running && contraption.hasRunnableScripts?.() === false) return false;
    const action = status.running ? 'stop' : 'start';
    const success = await this.snapshot.controller?.performEntityMenuAction?.(contraption, action);
    this.refresh();
    return !!success;
  }

  private buildHammerPlacementView(controller: UiPlayerController): HammerPlacementView {
    if (!controller.hammerPlacementActive) return EMPTY_HAMMER_PLACEMENT;
    const info = controller.hammerPlacement?.getHudInfo?.();
    if (info) return { active: true, ...info };
    const gridMode = controller.hammerMicroMode ? 'micro' : 'std';
    return {
      active: true,
      itemName: 'Placement',
      gridMode,
      gridStepLabel: gridMode === 'micro' ? '0.125 m' : '1 m',
      targetName: null,
      targetUnavailable: false,
      actionLabel: 'Place',
    };
  }

  confirmHammerPlacement(): boolean {
    return this.snapshot.controller?.hammerPlacement?.confirm?.() ?? false;
  }

  cancelHammerPlacement(): boolean {
    return this.snapshot.controller?.cancelHammerPlacement?.() ?? false;
  }

  tryTriggerHammerPlacementControlAtPointer(event: any): boolean {
    if (!event || !(this.snapshot.hammerPlacementActive || this.snapshot.controller?.hammerPlacementActive)
      || typeof document === 'undefined' || !document.elementFromPoint
      || this.hasAnyModalOpen() || this.snapshot.entityContextMenu || this.snapshot.selectorContextMenu) return false;
    const locked = this.snapshot.controller?.isLocked || this.snapshot.pointerLocked || document.pointerLockElement;
    const x = locked ? window.innerWidth / 2 : Number(event.clientX);
    const y = locked ? window.innerHeight / 2 : Number(event.clientY);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
    const button = document.elementFromPoint(x, y)?.closest<HTMLButtonElement>('[data-hammer-placement-action]');
    if (!button || button.disabled) return false;
    const action = button.dataset.hammerPlacementAction;
    if (action === 'confirm') {
      this.confirmHammerPlacement();
    } else if (action === 'cancel') {
      this.cancelHammerPlacement();
    } else {
      return false;
    }
    event.preventDefault?.();
    event.stopPropagation?.();
    return true;
  }

  openEntityCodeFromHud(entity: Contraption): void {
    const { controller } = this.snapshot;
    if (!controller) return;
    const target = controller.activeTool === SpecialTool.WRENCH
      ? controller.wrenchPivotTarget : controller.selectedBlockSelection || controller.selectorRange;
    const selectedId = target?.contraption === entity ? target.nodeId
      : controller.selectedSubtree?.contraption === entity ? controller.selectedSubtree.rootId
      : controller.hoveredContraptionHit?.contraption === entity ? controller.hoveredContraptionHit.entityId : undefined;
    controller.openCodeEditorForTarget(entity, entityRunStatus(entity).errorNodeId || selectedId);
  }

  tryActivateEntityNameplateAtPointer(event: any): boolean {
    if (!event || typeof document === 'undefined' || !document.elementFromPoint
      || this.hasAnyModalOpen() || this.snapshot.entityContextMenu || this.snapshot.selectorContextMenu) return false;
    const locked = this.snapshot.controller?.isLocked || this.snapshot.pointerLocked || document.pointerLockElement;
    const x = locked ? window.innerWidth / 2 : Number(event.clientX);
    const y = locked ? window.innerHeight / 2 : Number(event.clientY);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
    const button = document.elementFromPoint(x, y)?.closest<HTMLButtonElement>('[data-entity-playback-id], [data-entity-code-id]');
    if (!button) return false;
    const id = button.dataset.entityCodeId ?? button.dataset.entityPlaybackId;
    const target = this.snapshot.contraptions?.contraptions?.find(entity => String(entity.publicId || entity.id) === id);
    if (!target) return false;
    event.preventDefault?.();
    event.stopPropagation?.();
    if (button.disabled) return true;
    if (button.dataset.entityCodeId) this.openEntityCodeFromHud(target);
    else void this.toggleEntityRun(target);
    return true;
  }

  /** Pointer-locked clicks target document.body, so hit-test the actual crosshair
   * against the visible DOM button before any active tool can consume input. */
  tryOpenEntityContextMenuAtPointer(event: any): boolean {
    if (!event || typeof document === 'undefined' || !document.elementFromPoint
      || this.hasAnyModalOpen() || this.snapshot.entityContextMenu || this.snapshot.selectorContextMenu) return false;
    const locked = this.snapshot.controller?.isLocked || this.snapshot.pointerLocked || document.pointerLockElement;
    const x = locked ? window.innerWidth / 2 : Number(event.clientX);
    const y = locked ? window.innerHeight / 2 : Number(event.clientY);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
    const button = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-entity-menu-id]');
    if (!button) return false;
    const target = this.snapshot.contraptions?.contraptions?.find((entity: any) =>
      String(entity.publicId || entity.id) === button.dataset.entityMenuId);
    if (!target || !this.showEntityContextMenu(target, { x, y })) return false;
    event.preventDefault?.();
    event.stopPropagation?.();
    return true;
  }

  closeEntityContextMenu(resumePointerLock = false): void {
    if (!this.snapshot.entityContextMenu) return;
    this.patch({ entityContextMenu: null });
    if (resumePointerLock && !this.hasAnyModalOpen() && !this.snapshot.selectorContextMenu) {
      void this.snapshot.controller?.requestLock?.();
    }
  }

  isEntityContextMenuOpen(): boolean {
    return this.snapshot.entityContextMenu !== null;
  }

  showToast(
    message: unknown,
    options: { tone?: 'default' | 'warning'; durationMs?: number } = {}
  ): void {
    const toast = {
      id: ++this.toastSequence,
      message: String(message),
      tone: options.tone || 'default' as const,
    };
    this.patch({ toast });
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => {
      if (this.snapshot.toast?.id === toast.id) this.patch({ toast: null });
    }, options.durationMs ?? 2800);
  }

  setCurrentSkin(url: string | null, model: 'strong' | 'slim'): void {
    this.patch({ currentSkin: url ? { url, model } : null });
  }

  setCompanion(name: string | null, unavailable: boolean): void {
    this.patch({ companion: { name, unavailable } });
  }

  setSkinWarning(message: string | null): void {
    this.patch({ skinWarning: message });
  }

  setBulkEditProgress(progress: BulkEditView | null): void {
    if (this.bulkEditClearTimer) {
      clearTimeout(this.bulkEditClearTimer);
      this.bulkEditClearTimer = null;
    }
    if (!progress) {
      this.patch({ bulkEdit: null });
      return;
    }

    const syncIdle = this.snapshot.worldEditSync.pendingBatches === 0
      && !this.snapshot.worldEditSync.sending;
    const next = progress.phase === 'syncing' && syncIdle
      ? { ...progress, phase: 'complete' as const }
      : { ...progress };
    this.patch({ bulkEdit: next });
    if (next.phase === 'complete' || next.phase === 'failed') this.scheduleBulkEditClear();
  }

  setWorldEditSync(status: Partial<WorldEditSyncView>): void {
    const previousBlockedCode = this.snapshot.worldEditSync.blockedCode;
    const worldEditSync = { ...EMPTY_WORLD_EDIT_SYNC, ...status };
    const current = this.snapshot.bulkEdit;
    const syncIdle = worldEditSync.pendingBatches === 0 && !worldEditSync.sending;
    const bulkEdit = current?.phase === 'syncing' && syncIdle
      ? { ...current, phase: 'complete' as const }
      : current;
    this.patch({ worldEditSync, bulkEdit });
    if (worldEditSync.blockedCode && worldEditSync.blockedCode !== previousBlockedCode) {
      const message = {
        TERRAIN_EDIT_QUOTA_REACHED: 'Terrain edit limit reached; queued changes will retry after reset',
        TERRAIN_BURST_QUOTA_REACHED: 'Terrain edits are arriving too quickly; syncing will retry',
        TERRAIN_WORLD_BUSY: 'The world is busy; queued terrain edits will retry',
        TERRAIN_EDIT_OUT_OF_RANGE: 'Move closer before editing this terrain',
        TERRAIN_PLAYER_POSITION_REQUIRED: 'Waiting for your position before syncing terrain edits',
        TERRAIN_PLAYER_POSITION_STALE: 'Refreshing your position before syncing terrain edits',
      }[worldEditSync.blockedCode];
      if (message) this.showToast(message);
    }
    if (bulkEdit?.phase === 'complete' && current?.phase !== 'complete') this.scheduleBulkEditClear();
  }

  private scheduleBulkEditClear(): void {
    if (this.bulkEditClearTimer) clearTimeout(this.bulkEditClearTimer);
    this.bulkEditClearTimer = setTimeout(() => {
      this.bulkEditClearTimer = null;
      if (this.snapshot.bulkEdit?.phase === 'complete' || this.snapshot.bulkEdit?.phase === 'failed') {
        this.patch({ bulkEdit: null });
      }
    }, 1_800);
  }

  setBuildColor(value: string | number, notify = true): void {
    const selectedColor = normalizeColor(value);
    const hex = colorToHex(selectedColor);
    const activeIndex = this.snapshot.selectedColorIndex;
    const selectedColorIndex = this.snapshot.paletteColors[activeIndex]?.hex.toLowerCase() === hex.toLowerCase()
      ? activeIndex
      : this.snapshot.paletteColors.findIndex(item => item.hex.toLowerCase() === hex.toLowerCase());
    // Sampling can select a palette entry too. Keep its displayed material
    // and the controller's placement/Fill material in sync with that choice.
    const selectedMaterialId = normalizeVoxelMaterialId(selectedColorIndex >= 0
      ? this.snapshot.paletteColors[selectedColorIndex].materialId
      : this.snapshot.controller?.selectedMaterialId ?? this.snapshot.selectedMaterialId);
    if (this.snapshot.controller) {
      this.snapshot.controller.selectedColor = selectedColor;
      this.snapshot.controller.selectedMaterialId = selectedMaterialId;
      this.snapshot.controller.selectedGradientStops = normalizeGradientStops(null, hex);
    }
    this.patch({
      selectedColor,
      selectedMaterialId,
      selectedColorIndex: selectedColorIndex >= 0 ? selectedColorIndex : this.snapshot.selectedColorIndex
    });
    if (notify && this.snapshot.hasStarted) {
      const name = selectedColorIndex >= 0 ? this.snapshot.paletteColors[selectedColorIndex].name : '';
      this.showToast(`Palette: ${hex.toUpperCase()}${name ? ` (${name})` : ''}`);
    }
  }

  setBuildMaterialId(value: unknown): void {
    this.setPaletteMaterial(this.snapshot.selectedColorIndex, value);
  }

  cycleColor(direction: number): void {
    const total = this.snapshot.paletteColors.length;
    if (!total) return;
    this.selectPresetColor((this.snapshot.selectedColorIndex + direction + total) % total);
  }

  setSelectorShape(shape: SelectorShape): void {
    if (this.snapshot.controller?.setSelectorShape) {
      this.snapshot.controller.setSelectorShape(shape);
    } else {
      this.patch({
        selector: {
          ...this.snapshot.selector,
          shape
        }
      });
    }
  }

  selectPresetColor(index: number): void {
    this.applyPaletteEntry(index, true);
  }

  openColorPicker(): void {
    this.snapshot.controller?.unlock?.();
    this.patch({ paletteEditorOpen: true, mobileMenuOpen: false });
  }

  closeColorPicker(resumePointerLock = false): void {
    this.patch({ paletteEditorOpen: false });
    if (
      (resumePointerLock || (this.snapshot.touchMode && this.snapshot.hasStarted))
      && !this.hasAnyModalOpen()
      && !this.snapshot.selectorContextMenu
      && !this.snapshot.entityContextMenu
    ) {
      void this.snapshot.controller?.requestLock?.();
    }
  }

  private persistPalette(paletteColors: PaletteEntry[]): void {
    try { writePreference('space_palette_colors', JSON.stringify(paletteColors)); } catch { }
    const activeColorSetId = this.snapshot.activeColorSetId;
    if (!activeColorSetId || !this.snapshot.controller?.inventories?.colorset?.items) return;
    const found = this.snapshot.controller.inventories.colorset.items
      .find((item: any) => item && item.id === activeColorSetId);
    if (found) {
      found.entries = paletteColors.map(entry => normalizePaletteEntry(entry));
      delete found.colors;
      this.snapshot.controller.saveInventoriesToLocalStorage?.();
    }
  }

  private applyPaletteEntry(index: number, notify = true): void {
    const item = this.snapshot.paletteColors[index];
    if (!item) return;
    const entry = normalizePaletteEntry(item);
    const selectedColor = sampleGradientColor(entry.stops, 0);
    const selectedMaterialId = normalizeVoxelMaterialId(entry.materialId);
    if (this.snapshot.controller) {
      this.snapshot.controller.selectedColor = selectedColor;
      this.snapshot.controller.selectedMaterialId = selectedMaterialId;
      this.snapshot.controller.selectedGradientStops = entry.stops.map(stop => ({ ...stop }));
    }
    this.patch({ selectedColorIndex: index, selectedColor, selectedMaterialId });
    const controller = this.snapshot.controller;
    if (this.snapshot.paletteEditorOpen && controller?.activeTool === SpecialTool.MODELING) {
      const tool = controller.modeling;
      const selection = tool?.getSelection();
      if (selection && !tool.isDragging && controller.canEditEntityInternals(selection.contraption)
        && (selection.value.color !== selectedColor || (selection.value.materialId || 0) !== selectedMaterialId)) {
        tool.change({ color: selectedColor, materialId: selectedMaterialId });
      }
    }
    if (notify && this.snapshot.hasStarted) {
      const materialLabel = isEmissiveVoxelMaterial(selectedMaterialId) ? `${voxelMaterialEmission(selectedMaterialId)}% glow`
        : isTranslucentVoxelMaterial(selectedMaterialId) ? `${voxelMaterialTransparency(selectedMaterialId)}% transparent`
        : isMetalVoxelMaterial(selectedMaterialId) ? `${voxelMaterialMetalPolish(selectedMaterialId)}% metal` : 'Default';
      this.showToast(`${entry.stops.length > 1 ? 'Gradient' : 'Color'}: ${entry.hex.toUpperCase()} · ${materialLabel}`);
    }
  }

  setPaletteEntry(index: number, value: any, notify = false): void {
    if (index < 0 || index >= this.snapshot.paletteColors.length) return;
    const paletteColors = this.snapshot.paletteColors.map((item, itemIndex) => (
      itemIndex === index ? normalizePaletteEntry({ ...item, ...value }, item.name) : item
    ));
    this.patch({ paletteColors, selectedColorIndex: index });
    this.persistPalette(paletteColors);
    this.applyPaletteEntry(index, notify);
  }

  setPaletteColor(index: number, hex: string, notify = true): void {
    if (index < 0 || index >= this.snapshot.paletteColors.length) return;
    const safe = colorToHex(normalizeColor(hex));
    const item = normalizePaletteEntry(this.snapshot.paletteColors[index]);
    const stops = item.stops.map((stop, stopIndex) => stopIndex === 0 ? { ...stop, color: safe } : stop);
    this.setPaletteEntry(index, { stops }, notify);
  }

  setPaletteStop(index: number, stopIndex: number, patch: Partial<{ color: string; position: number }>): number | null {
    const entry = this.snapshot.paletteColors[index];
    if (!entry || stopIndex < 0 || stopIndex >= entry.stops.length) return null;
    const editedStop = {
      color: patch.color === undefined
        ? entry.stops[stopIndex].color
        : colorToHex(normalizeColor(patch.color)).toLowerCase(),
      position: patch.position === undefined
        ? entry.stops[stopIndex].position
        : Math.max(0, Math.min(1, Number(patch.position))),
    };
    const stops = normalizeGradientStops(entry.stops.map((stop, itemIndex) => (
      itemIndex === stopIndex ? editedStop : stop
    )));
    this.setPaletteEntry(index, { stops });
    const editedIndex = stops.findIndex(stop => (
      stop.color === editedStop.color
      && stop.position === Math.round(editedStop.position * 1000) / 1000
    ));
    return editedIndex >= 0 ? editedIndex : null;
  }

  addPaletteStop(index: number, requestedPosition?: number): number | null {
    const entry = this.snapshot.paletteColors[index];
    if (!entry || entry.stops.length >= MAX_GRADIENT_STOPS) return null;
    const sorted = normalizeGradientStops(entry.stops);
    let position: number;
    if (Number.isFinite(requestedPosition)) {
      position = Math.round(Math.max(0, Math.min(1, Number(requestedPosition))) * 1000) / 1000;
    } else {
      let left = sorted[0];
      let right = sorted[sorted.length - 1];
      let gap = -1;
      const boundaries = [{ color: sorted[0].color, position: 0 }, ...sorted, { color: sorted[sorted.length - 1].color, position: 1 }];
      for (let cursor = 1; cursor < boundaries.length; cursor += 1) {
        const candidateGap = boundaries[cursor].position - boundaries[cursor - 1].position;
        if (candidateGap > gap) {
          gap = candidateGap;
          left = boundaries[cursor - 1];
          right = boundaries[cursor];
        }
      }
      position = Math.round(((left.position + right.position) / 2) * 1000) / 1000;
    }
    const color = colorToHex(sampleGradientColor(sorted, position));
    const stops = normalizeGradientStops([...sorted, { color, position }]);
    this.setPaletteEntry(index, { stops });
    for (let stopIndex = stops.length - 1; stopIndex >= 0; stopIndex -= 1) {
      if (stops[stopIndex].position === position && stops[stopIndex].color === color.toLowerCase()) return stopIndex;
    }
    return null;
  }

  removePaletteStop(index: number, stopIndex: number): void {
    const entry = this.snapshot.paletteColors[index];
    if (!entry || stopIndex <= 0 || stopIndex >= entry.stops.length) return;
    this.setPaletteEntry(index, { stops: entry.stops.filter((_stop, itemIndex) => itemIndex !== stopIndex) });
  }

  setPaletteMaterial(index: number, value: unknown): void {
    if (index < 0 || index >= this.snapshot.paletteColors.length) return;
    this.setPaletteEntry(index, { materialId: normalizeVoxelMaterialId(value) });
  }

  getPaletteColors(): string[] {
    return this.snapshot.paletteColors.map(item => item.hex.toLowerCase());
  }

  getPaletteEntries(): PaletteEntry[] {
    return this.snapshot.paletteColors.map(item => normalizePaletteEntry(item));
  }

  applyColorSetToPalette(colorset: any): boolean {
    if (!colorset) return false;
    if (!colorset.id) {
      colorset.id = typeof globalThis.crypto?.randomUUID === 'function'
        ? `cs_${globalThis.crypto.randomUUID()}`
        : `cs_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
    }
    const source = Array.isArray(colorset.entries)
      ? colorset.entries
      : Array.isArray(colorset.colors)
        ? colorset.colors.map((color: any) => ({ stops: [{ color, position: 0 }], materialId: 0 }))
        : [];
    if (source.length === 0) return false;
    const paletteColors = source.slice(0, 9).map((value: any) => normalizePaletteEntry({
      ...value,
      name: value?.name || colorset.name || 'Custom',
    }));
    while (paletteColors.length < 9) paletteColors.push(normalizePaletteEntry('#f2a93b'));
    const selectedColorIndex = Math.min(this.snapshot.selectedColorIndex, paletteColors.length - 1);
    this.patch({ paletteColors, selectedColorIndex, activeColorSetId: colorset.id });
    this.persistPalette(paletteColors);
    this.applyPaletteEntry(selectedColorIndex, false);
    return true;
  }

  savePaletteAsColorSet(): number | null {
    const name = `Palette ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
    const index = this.snapshot.controller?.addInventoryItem?.('colorset', { name, entries: this.getPaletteEntries() });
    if (index === null || index === undefined) {
      this.showToast(`Color set inventory is full (${MAX_BACKPACK_SLOTS_PER_CATEGORY}) - delete one first`);
      return null;
    }
    this.showToast(`Added the current palette as color set ${index + 1}`);
    this.syncInventoryState();
    return index;
  }

  selectHotbarSlot(index: number): boolean {
    if (!Number.isInteger(index) || index < 0 || index >= this.snapshot.hotbarSlots.length) return false;
    this.patch({ selectedHotbarIndex: index });
    this.applyActiveSlot();
    return true;
  }

  selectTool(tool: string): boolean {
    const index = this.snapshot.hotbarSlots.findIndex(slot => slot.value === tool);
    return index >= 0 ? this.selectHotbarSlot(index) : false;
  }

  selectPreviousTool(): void {
    const count = this.snapshot.hotbarSlots.length;
    const prev = (this.snapshot.selectedHotbarIndex - 1 + count) % count;
    this.selectHotbarSlot(prev);
  }

  selectNextTool(): void {
    const count = this.snapshot.hotbarSlots.length;
    const next = (this.snapshot.selectedHotbarIndex + 1) % count;
    this.selectHotbarSlot(next);
  }

  cycleHotbar(direction: number): void {
    const count = this.snapshot.hotbarSlots.length;
    this.selectHotbarSlot((this.snapshot.selectedHotbarIndex + direction + count) % count);
  }

  applyActiveSlot(notify = false): void {
    const controller = this.snapshot.controller;
    const slot = this.snapshot.hotbarSlots[this.snapshot.selectedHotbarIndex];
    if (!controller || !slot) return;
    if (this.snapshot.selectorContextMenu) this.closeSelectorContextMenu(true);
    const previous = controller.activeTool;
    if ((previous === SpecialTool.SELECTOR || previous === SpecialTool.SUPER_GLUE)
      && slot.value !== SpecialTool.SELECTOR && slot.value !== SpecialTool.SUPER_GLUE) {
      controller.clearSelection?.();
    }
    controller.activeTool = slot.value;
    controller.selectedBlock = null;
    if (slot.value === SpecialTool.HAMMER) this.syncInventoryState();
    this.patch({});
    if (notify) this.showToast(`Tool [${this.snapshot.selectedHotbarIndex + 1}]: ${slot.name} - ${slot.desc}`);
  }

  renderHotbar(): void { this.refresh(); }
  updateToolPanelMode(): void { this.patch({ selector: this.buildSelectorView() }); }

  syncInventoryState(): void {
    const controller = this.snapshot.controller;
    if (!controller) return;
    let activeInventoryCategory: 'item' | 'colorset' = controller.activeInventoryCategory === 'colorset' ? 'colorset' : 'item';
    if (activeInventoryCategory === 'colorset' && controller.activeTool === SpecialTool.HAMMER && this.snapshot.activeModal !== 'inventory') {
      controller.setActiveInventoryCategory?.('item');
      activeInventoryCategory = 'item';
    }
    let activeColorSetId = this.snapshot.activeColorSetId;
    if (!activeColorSetId) {
      const firstColorSet = controller.inventories?.colorset?.items?.find(Boolean);
      if (firstColorSet) {
        if (!firstColorSet.id) {
          firstColorSet.id = typeof globalThis.crypto?.randomUUID === 'function'
            ? `cs_${globalThis.crypto.randomUUID()}`
            : `cs_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
        }
        activeColorSetId = firstColorSet.id;
      }
    }
    this.patch({
      activeInventoryCategory,
      hammerMicro: Boolean(controller.hammerMicroMode),
      selectedInventoryIndex: Number(controller.selectedInventoryIndex ?? 0),
      activeColorSetId,
      inventoryRevision: this.snapshot.inventoryRevision + 1,
    });
  }

  renderInventory(): void { this.syncInventoryState(); }
  renderInventoryBar(): void { this.syncInventoryState(); }

  selectInventoryCategory(category: 'item' | 'blockset' | 'entity' | 'colorset'): boolean {
    const controller = this.snapshot.controller;
    if (!controller) return false;
    controller.setActiveInventoryCategory?.(category);
    this.patch({ activeInventoryCategory: category === 'colorset' ? 'colorset' : 'item' });
    this.syncInventoryState();
    return true;
  }

  selectInventorySlot(index: number): boolean {
    const controller = this.snapshot.controller;
    const count = controller?.inventorySlots?.length || 0;
    if (!controller || !Number.isInteger(index) || index < 0 || index >= count) return false;
    controller.selectedInventoryIndex = index;
    const group = controller.inventoryCategory?.();
    if (group) group.selected = index;
    this.patch({ selectedInventoryIndex: index });
    return true;
  }

  inventoryProtobufFilename(name: unknown, fallback = 'backpack-item'): string {
    const safe = String(name || fallback).trim()
      .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
      .replace(/[. ]+$/g, '').slice(0, 120) || fallback;
    return `${safe.replace(/\.(?:edpb|pb)$/i, '')}.edpb`;
  }

  downloadProtobuf(filename: string, data: Uint8Array | null | undefined): void {
    triggerProtobufDownload(filename, data);
  }

  importInventoryFile(category: 'items' | 'item' | 'blockset' | 'entity' | 'colorset', file: File | null): void {
    const controller = this.snapshot.controller;
    if (!file || !controller) return;
    if (file.size > MAX_INVENTORY_IMPORT_BYTES) {
      this.showToast(`Import failed: file exceeds ${Math.floor(MAX_INVENTORY_IMPORT_BYTES / (1024 * 1024))} MiB`);
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (!(reader.result instanceof ArrayBuffer)) {
        this.showToast('Failed to read the Protobuf file');
        return;
      }
      const bytes = new Uint8Array(reader.result);
      let targetCategory: 'item' | 'blockset' | 'entity' | 'colorset';
      try {
        const decodedCategory = decodeInventoryResource(bytes).category;
        targetCategory = category === 'items' ? (decodedCategory === 'colorset' ? 'colorset' : 'item') : category;
      } catch (error) {
        this.showToast(`Import failed: ${error instanceof Error ? error.message : 'Not valid inventory Protobuf'}`);
        return;
      }
      if (category === 'items' && targetCategory === 'colorset') {
        this.showToast('Import color sets from the Color Set tab');
        return;
      }
      const parsed = controller.parseInventoryImport(bytes, targetCategory);
      if (!parsed.ok) {
        this.showToast(`Import failed: ${parsed.error}`);
        return;
      }
      const index = controller.addInventoryItem(targetCategory, parsed.item);
      if (index === null) {
        this.showToast(`${targetCategory} inventory is full (${controller.inventories[targetCategory]?.items.length || MAX_BACKPACK_SLOTS_PER_CATEGORY}) - delete one first`);
        return;
      }
      controller.setActiveInventoryCategory(targetCategory);
      this.showToast(`Imported into ${targetCategory} slot ${index + 1}`);
      this.syncInventoryState();
    };
    reader.onerror = () => this.showToast('Failed to read the file');
    reader.readAsArrayBuffer(file);
  }

  renameInventoryItem(category: string, index: number, name: string): void {
    this.snapshot.controller?.renameInventoryItem?.(category, index, name);
    this.refresh();
  }

  copyInventoryItem(category: string, index: number): void {
    if (category !== 'item' && category !== 'colorset' && category !== 'blockset' && category !== 'entity') return;
    const controller = this.snapshot.controller;
    if (!controller) return;
    const group = controller.inventories?.[category];
    const source = group?.items?.[index];
    if (!source) return;
    const clone = JSON.parse(JSON.stringify(source));
    const baseName = controller.inventoryItemName?.(category, source, index) || source.name || 'Item';
    clone.name = `${baseName} (Copy)`;

    // Assign fresh unique IDs so copied items and entities never collide with originals
    const prefix = category === 'colorset' ? 'cs_' : 'item_';
    const newUniqueId = typeof globalThis.crypto?.randomUUID === 'function'
      ? `${prefix}${globalThis.crypto.randomUUID()}`
      : `${prefix}${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;

    clone.id = newUniqueId;
    if (clone.publicId !== undefined || category === 'entity') clone.publicId = newUniqueId;
    if (clone.contraptionId !== undefined) clone.contraptionId = newUniqueId;

    const newIndex = controller.addInventoryItem?.(category, clone, 'hotbar-end');
    if (newIndex !== null && newIndex !== undefined && newIndex >= 0) {
      this.showToast(`Copied to slot ${newIndex + 1}`);
      this.syncInventoryState();
    } else {
      const capacity = Number(group?.items?.length) || MAX_BACKPACK_SLOTS_PER_CATEGORY;
      this.showToast(`Cannot copy: ${category} inventory is full (${capacity}/${capacity})`);
    }
  }

  deleteInventoryItem(category: string, index: number): void {
    if (category === 'colorset') {
      const items = this.snapshot.controller?.inventories?.colorset?.items || [];
      const nonNullCount = items.filter(Boolean).length;
      if (nonNullCount <= 1) {
        this.showToast('Cannot delete the only color set');
        return;
      }
    }
    const success = this.snapshot.controller?.deleteInventoryItem?.(category, index);
    if (category === 'colorset' && success) {
      const colorsets = this.snapshot.controller?.inventories?.colorset?.items || [];
      const firstAvailable = colorsets.find(Boolean);
      if (firstAvailable) {
        this.applyColorSetToPalette(firstAvailable);
      }
    }
    this.syncInventoryState();
  }

  swapInventorySlots(category: string, fromIndex: number, toIndex: number): void {
    const success = this.snapshot.controller?.swapInventorySlots?.(category, fromIndex, toIndex);
    if (success) {
      this.syncInventoryState();
    }
  }

  openCodeEditor(contraption: any, nodeId?: string): void {
    if (!contraption) return;
    if (this.snapshot.touchMode) {
      this.showToast(MOBILE_CODE_EDITOR_NOTICE, { tone: 'warning' });
      return;
    }
    if (this.snapshot.activeModal === 'code') this.saveCurrentDraft();
    this.resetCodeEditorSession();
    const selectedComponentNodeId = nodeId && contraption.getEntityNode?.(nodeId) ? nodeId : entityRootId(contraption);
    const scriptDraft = editorScriptDraft(contraption, selectedComponentNodeId);
    contraption.setHighlightedNode?.(selectedComponentNodeId);
    this.snapshot.sceneRenderer?.setEntityPreviewTarget?.(contraption);
    this.patch({
      editingContraption: contraption,
      selectedComponentNodeId,
      scriptDraft,
      activeModal: 'code',
      apiDocsOpen: false,
      agentMessages: [],
      agentBusy: false
    });
    this.snapshot.controller?.unlock?.();
    requestAnimationFrame(() => this.snapshot.sceneRenderer?.renderEntityPreview?.(contraption));
  }

  setScriptDraft(scriptDraft: string): void {
    const { editingContraption, selectedComponentNodeId } = this.snapshot;
    if (editingContraption?.serverManaged && !editingContraption.serverCanEdit) return;
    if (!this.codeEditorIsStoppedForEdits) {
      this.codeEditorIsStoppedForEdits = true;
      this.codeEditorStopPromise = this.setGlobalPlayback('stop', true);
    }
    editingContraption?.setNodeScriptDraft(selectedComponentNodeId, scriptDraft);
    this.patch({ scriptDraft });
  }

  selectComponentTreeNode(nodeId: string): void {
    const contraption = this.snapshot.editingContraption;
    if (!contraption) return;
    const targetId = String(nodeId || entityRootId(contraption));
    this.saveCurrentDraft();
    contraption.setHighlightedNode?.(targetId);
    const scriptDraft = editorScriptDraft(contraption, targetId);
    this.patch({ selectedComponentNodeId: targetId, scriptDraft });
    this.snapshot.sceneRenderer?.renderEntityPreview?.(contraption);
  }

  async setGlobalPlayback(value: 'play' | 'stop', silent = false): Promise<void> {
    const contraption = this.snapshot.editingContraption;
    if (!contraption) return;
    if (value === 'play') {
      const session = this.codeEditorSession;
      await this.codeEditorStopPromise;
      if (session !== this.codeEditorSession || this.snapshot.editingContraption !== contraption) return;
      this.saveCurrentDraft();
      if (!contraption.serverManaged && contraption.prepareScriptStart) {
        try { await contraption.prepareScriptStart(); }
        catch (error) {
          this.refresh();
          this.showToast(error instanceof Error ? error.message : 'Compilation failed', { tone: 'warning' });
          return;
        }
        if (session !== this.codeEditorSession || this.snapshot.editingContraption !== contraption) return;
      }
    }
    this.codeEditorIsStoppedForEdits = value === 'stop';
    if (contraption.serverManaged === true) {
      const success = await this.snapshot.controller?.requestServerEntityRunState?.(
        contraption,
        value === 'play' ? 'running' : 'stopped',
        { silent }
      );
      if (silent && value === 'stop' && success === false) {
        this.showToast('Could not stop this entity automatically; check its control access');
      }
      this.refresh();
      return;
    }
    const action = value === 'play' ? 'start-scripts' : 'stop-scripts';
    this.snapshot.contraptions?.performBasicAction?.({
      domain: ActionDomain.ENTITY,
      action,
      target: { contraption }
    });
    this.patch({ globalPlaybackState: value });
    this.snapshot.sceneRenderer?.renderEntityPreview?.(contraption);
    if (!silent) {
      const message = value === 'play'
        ? 'STARTED: component scripts running'
        : 'STOPPED: component scripts stopped; PB BodyConfig defaults restored';
      this.showToast(message);
    }
    if (value === 'play') {
      await contraption.scriptRuntimeClient?.ready?.();
      this.refresh();
      if (contraption.nodeScriptErrors?.size) {
        this.showToast(`Compile error: ${contraption.nodeScriptErrors.values().next().value}`, { tone: 'warning' });
      }
    }
  }

  getGlobalPlayback(): 'play' | 'stop' | null {
    const contraption = this.snapshot.editingContraption;
    if (!contraption) return null;
    if (contraption.isWrenchGrabbed || this.snapshot.controller?.wrenchGrab?.contraption === contraption) {
      return 'stop';
    }
    return entityRunStatus(contraption).running ? 'play' : 'stop';
  }

  setSelectedComponentName(name: string): boolean {
    const { editingContraption, selectedComponentNodeId, contraptions } = this.snapshot;
    if (editingContraption?.serverManaged && !editingContraption.serverCanEdit) return false;
    const success = editingContraption?.setComponentName?.(selectedComponentNodeId, name) === true;
    if (success) {
      contraptions?.saveEntitiesToStorage?.();
      this.refresh();
      this.showToast('Component name updated');
    }
    return success;
  }

  renameSelectedComponent(newId: string): boolean {
    const { editingContraption, selectedComponentNodeId } = this.snapshot;
    if (!editingContraption) return false;
    if (selectedComponentNodeId === entityRootId(editingContraption)) {
      this.showToast('Renaming the entity root is not supported while it is in use');
      return false;
    }
    const normalized = newId.trim();
    if (!normalized) {
      this.showToast('Component id cannot be empty');
      return false;
    }
    const success = editingContraption.renameChildEntity(selectedComponentNodeId, normalized);
    if (success) {
      this.patch({ selectedComponentNodeId: normalized });
      this.showToast(`Component id updated: ${normalized}`);
    } else {
      this.showToast('Rename failed: id already exists or is invalid');
    }
    return success;
  }

  deleteComponent(nodeId?: string): boolean {
    const { editingContraption, selectedComponentNodeId, contraptions } = this.snapshot;
    if (!editingContraption) return false;
    if (editingContraption.serverManaged && !editingContraption.serverCanEdit) {
      this.showToast('Read-only: cannot delete component');
      return false;
    }
    const targetId = String(nodeId || selectedComponentNodeId || '');
    const rootId = entityRootId(editingContraption);
    if (!targetId || targetId === rootId || editingContraption.entityNodes?.get(targetId)?.parentId === null) {
      this.showToast('The root body cannot be deleted');
      return false;
    }
    if (!editingContraption.entityNodes?.has(targetId)) {
      this.showToast('Component not found');
      return false;
    }

    const result = editingContraption.removeComponentSubtree?.(targetId);
    if (!result) {
      this.showToast('Failed to delete component');
      return false;
    }

    contraptions?.saveEntitiesToStorage?.();
    this.notifyContraptionStructureChanged(editingContraption);
    const message = result.components > 1
      ? `Component [${targetId}] and ${result.components - 1} subcomponents deleted`
      : `Component [${targetId}] deleted`;
    this.showToast(message);
    return true;
  }

  setSelectedBodyType(bodyType: string): void {
    if (bodyType !== 'dynamic' && bodyType !== 'kinematic') return;
    const { editingContraption, selectedComponentNodeId } = this.snapshot;
    const result = this.snapshot.contraptions?.performBasicAction?.({
      domain: ActionDomain.PHYSICS,
      action: 'set-body-type',
      target: { contraption: editingContraption },
      nodeId: selectedComponentNodeId,
      bodyType
    });
    this.refresh();
    this.showToast(result?.ok ? `Rigid body: ${result.bodyType}` : 'Unable to change rigid body type');
  }

  setSelectedRestitution(value: number): void {
    const restitution = Math.max(0, Math.min(1, Number(value) || 0));
    const { editingContraption, selectedComponentNodeId } = this.snapshot;
    const result = this.snapshot.contraptions?.performBasicAction?.({
      domain: ActionDomain.PHYSICS,
      action: 'set-body-material',
      target: { contraption: editingContraption },
      nodeId: selectedComponentNodeId,
      material: { restitution }
    });
    this.refresh();
    this.showToast(result?.ok ? `Restitution: ${restitution.toFixed(2)}` : 'Unable to update restitution');
  }

  setSelectedFriction(value: number): void {
    const friction = Math.max(0, Math.min(1, Number(value) || 0));
    const { editingContraption, selectedComponentNodeId } = this.snapshot;
    const result = this.snapshot.contraptions?.performBasicAction?.({
      domain: ActionDomain.PHYSICS,
      action: 'set-body-material',
      target: { contraption: editingContraption },
      nodeId: selectedComponentNodeId,
      material: { friction }
    });
    this.refresh();
    this.showToast(result?.ok ? `Friction: ${friction.toFixed(2)}` : 'Unable to update friction');
  }

  setSelectedGravityEnabled(enabled: boolean): void {
    const { editingContraption, selectedComponentNodeId } = this.snapshot;
    const result = this.snapshot.contraptions?.performBasicAction?.({
      domain: ActionDomain.PHYSICS,
      action: 'set-body-gravity-enabled',
      target: { contraption: editingContraption },
      nodeId: selectedComponentNodeId,
      enabled
    });
    this.refresh();
    this.showToast(result?.ok ? `Gravity: ${enabled ? 'enabled' : 'disabled'}` : 'Unable to update gravity');
  }

  setSelectedCollisionEnabled(enabled: boolean): void {
    const { editingContraption, selectedComponentNodeId } = this.snapshot;
    const result = this.snapshot.contraptions?.performBasicAction?.({
      domain: ActionDomain.PHYSICS,
      action: 'set-body-collision-enabled',
      target: { contraption: editingContraption },
      nodeId: selectedComponentNodeId,
      enabled
    });
    this.refresh();
    this.showToast(result?.ok ? `Collision: ${enabled ? 'enabled' : 'disabled'}` : 'Unable to update collision');
  }

  setSelectedMass(mass: number): void {
    const { editingContraption, selectedComponentNodeId } = this.snapshot;
    const result = this.snapshot.contraptions?.performBasicAction?.({
      domain: ActionDomain.PHYSICS,
      action: 'set-body-mass',
      target: { contraption: editingContraption },
      nodeId: selectedComponentNodeId,
      mass: Number(mass)
    });
    this.refresh();
    this.showToast(result?.ok && result.mass != null ? `Mass: ${result.mass.toFixed(1)} kg` : 'Mass must be greater than 0 kg');
  }

  notifyContraptionStructureChanged(contraption: any): void {
    if (!contraption || this.snapshot.editingContraption !== contraption) return;
    let selectedComponentNodeId = this.snapshot.selectedComponentNodeId;
    if (!contraption.entityNodes?.has?.(selectedComponentNodeId)) selectedComponentNodeId = entityRootId(contraption);
    const scriptDraft = editorScriptDraft(contraption, selectedComponentNodeId);
    this.patch({ selectedComponentNodeId, scriptDraft });
    this.snapshot.sceneRenderer?.renderEntityPreview?.(contraption);
  }

  notifyContraptionRemoved(contraption: any): void {
    if (this.snapshot.entityContextMenu?.contraption === contraption) this.closeEntityContextMenu();
    if (!contraption || this.snapshot.editingContraption !== contraption) return;
    this.resetCodeEditorSession();
    this.snapshot.sceneRenderer?.setEntityPreviewTarget?.(null);
    this.patch({ editingContraption: null, selectedComponentNodeId: '', scriptDraft: '', activeModal: null });
  }

  renderComponentTree(): void { this.refresh(); }
  renderCodeTabs(): void { this.refresh(); }
  updateInspectorProperties(nodeId?: string): void {
    if (nodeId && nodeId !== this.snapshot.selectedComponentNodeId) this.selectComponentTreeNode(nodeId);
    else this.refresh();
  }

  resetAgentChat(): void {
    this.patch({ agentMessages: [], agentBusy: false });
  }

  clearAgentChat(): void {
    this.patch({ agentMessages: [], agentBusy: false });
    this.showToast('AI chat history cleared');
  }

  toggleAgentSetup(forceState: boolean | null = null): void {
    if (SPACE_LOCAL_SESSION) return;
    const agentSetupOpen = forceState === null ? !this.snapshot.agentSetupOpen : forceState;
    this.patch({ agentSetupOpen });
  }

  saveAgentSettings(config: any): void {
    if (SPACE_LOCAL_SESSION) return;
    const normalized = normalizeAgentConfig(config);
    saveAgentConfig(normalized);
    this.patch({ agentConfig: normalized, agentSetupOpen: false });
    this.showToast(normalized.apiKey
      ? `Model config saved (${normalized.model}; key ${normalized.rememberApiKey ? 'remembered' : 'for this tab'})`
      : 'Saved (no key - local compiler will be used)');
  }

  async sendAgentMessage(promptValue: string): Promise<void> {
    if (SPACE_LOCAL_SESSION) return;
    const prompt = promptValue.trim();
    const state = this.snapshot;
    if (!prompt || state.agentBusy || !state.editingContraption) return;
    const targetId = state.selectedComponentNodeId || entityRootId(state.editingContraption);
    const targetNode = state.editingContraption.entityNodes?.get?.(targetId);
    const messages: AgentMessage[] = [...state.agentMessages, { role: 'user', content: prompt }];
    const assistantIndex = messages.length;
    messages.push({ role: 'assistant', content: '', reasoning: '', isStreaming: true, targetId });
    this.patch({ agentMessages: messages, agentBusy: true });

    const history = state.agentMessages
      .filter(message => message.role === 'user' || message.role === 'assistant')
      .map(message => ({ role: message.role, content: message.content }));
    const targetContext = {
      id: targetId,
      parentId: targetNode?.parentId ?? null,
      entityId: state.editingContraption.publicId || `Entity #${state.editingContraption.id}`,
      runtimeId: state.editingContraption.id,
      allComponents: [...(state.editingContraption.entityNodes?.keys?.() || [])].sort(compareComponentIds),
      mode: state.editingContraption.mode,
      blockCount: state.editingContraption.blocks?.filter?.((block: any) => String(block.entityId ?? entityRootId(state.editingContraption)) === targetId).length || 0,
      totalBlockCount: state.editingContraption.blocks?.length || 0
    };

    const updateStreaming = (chunk: any) => {
      const current = [...this.snapshot.agentMessages];
      if (!current[assistantIndex]) return;
      current[assistantIndex] = { ...current[assistantIndex], content: chunk.content, reasoning: chunk.reasoning };
      this.patch({ agentMessages: current });
    };

    try {
      const { runAgentTurn } = await import('../../../engine/contraption/AgentChat.ts');
      const result: any = await runAgentTurn(prompt, state.agentConfig, history, null, targetContext, updateStreaming);
      const current = [...this.snapshot.agentMessages];
      current[assistantIndex] = result.ok
        ? {
          role: 'assistant',
          content: result.content || (result.code ? 'Controller code generated.' : ''),
          reasoning: result.reasoning || '',
          code: result.code || null,
          targetId: result.code ? targetId : null,
          isStreaming: false
        }
        : { role: 'assistant', content: `[!] ${result.error}`, isStreaming: false };
      this.patch({ agentMessages: current });
    } catch (error: any) {
      const current = [...this.snapshot.agentMessages];
      current[assistantIndex] = { role: 'assistant', content: `Chat failed: ${error?.message || String(error)}`, isStreaming: false };
      this.patch({ agentMessages: current });
    } finally {
      this.patch({ agentBusy: false });
    }
  }

  async applyAgentCode(code: string, targetNodeId?: string, silent = false): Promise<void> {
    const contraption = this.snapshot.editingContraption;
    if (!contraption) return;
    this.saveCurrentDraft();
    const targetId = String(targetNodeId || entityRootId(contraption));
    if (contraption.serverManaged && !contraption.serverCanEdit) return;
    contraption.mode = ContraptionMode.PROGRAMMABLE;
    const session = this.codeEditorSession;
    await this.setGlobalPlayback('stop', true);
    if (session !== this.codeEditorSession || this.snapshot.editingContraption !== contraption) return;
    const success = contraption.setNodeScriptDraft(targetId, code);
    contraption.setHighlightedNode?.(targetId);
    this.patch({ selectedComponentNodeId: targetId, scriptDraft: code });
    this.snapshot.sceneRenderer?.renderEntityPreview?.(contraption);
    this.snapshot.contraptions?.saveEntitiesToStorage?.();
    this.refresh();
    if (success) {
      if (!silent) this.showToast(`AI code saved to [${targetId}] · press Start to compile and run`);
    } else {
      this.showToast('Unable to save code');
    }
  }

  syncSettingsUI(): void {
    const { controller, world, sceneRenderer, minimap } = this.snapshot;
    if (!controller) return;
    const musicEnabled = controller.sound?.getMusicEnabled?.() ?? this.snapshot.musicEnabled;
    const effectsEnabled = controller.sound?.getEffectsEnabled?.() ?? this.snapshot.effectsEnabled;
    const resolution = resolutionSnapshot(sceneRenderer?.getResolutionScaleState?.());
    this.patch({
      fov: Number(controller.fov || 75),
      perspective: controller.perspective || 'first_person',
      cameraDistance: Number(controller.thirdPersonDistance || 4),
      renderDistance: Number(world?.renderDistance || this.snapshot.renderDistance),
      distantSurfaceEnabled: world?.distantSurface?.isEnabled() ?? this.snapshot.distantSurfaceEnabled,
      distantSurfaceSettings: normalizeDistantSurfaceSettings(
        world?.getDistantSurfaceSettings?.() || this.snapshot.distantSurfaceSettings,
      ),
      minimapEnabled: minimap?.isEnabled?.() ?? this.snapshot.minimapEnabled,
      shadowsEnabled: sceneRenderer?.getShadowsEnabled?.() ?? this.snapshot.shadowsEnabled,
      lightingQuality: sceneRenderer?.getLightingQuality?.() ?? this.snapshot.lightingQuality,
      graphicsBenchmarkRecord: readStoredBenchmarkRecord() ?? this.snapshot.graphicsBenchmarkRecord,
      worldProjection: getWorldProjection(),
      ...resolution,
      musicEnabled,
      effectsEnabled
    });
  }

  private applySoundSetting(method: 'setMusicEnabled' | 'setEffectsEnabled', value: boolean): void {
    const game = typeof window !== 'undefined' ? (window as any).game : (globalThis as any).game;
    const targets = new Set<any>([
      this.snapshot.controller?.sound,
      game?.soundManager
    ].filter(Boolean));
    for (const sound of targets) {
      sound?.[method]?.(value);
    }
  }

  setMusicEnabled(enabled: boolean, persist = true): void {
    const value = Boolean(enabled);
    this.applySoundSetting('setMusicEnabled', value);
    this.patch({ musicEnabled: value });
    if (persist) {
      try { writePreference(MUSIC_ENABLED_SETTING_KEY, String(value)); } catch { }
      this.showToast(value ? 'Background Music On' : 'Background Music Off');
    }
  }

  toggleMusic(): void {
    this.setMusicEnabled(!this.snapshot.musicEnabled);
  }

  setEffectsEnabled(enabled: boolean, persist = true): void {
    const value = Boolean(enabled);
    this.applySoundSetting('setEffectsEnabled', value);
    this.patch({ effectsEnabled: value });
    if (persist) {
      try { writePreference(EFFECTS_ENABLED_SETTING_KEY, String(value)); } catch { }
      this.showToast(value ? 'Sound Effects On' : 'Sound Effects Off');
    }
  }

  toggleEffects(): void {
    this.setEffectsEnabled(!this.snapshot.effectsEnabled);
  }

  setFov(fov: number, persist = true): void {
    const value = Math.max(50, Math.min(110, Number(fov) || 75));
    this.snapshot.controller?.setFov?.(value);
    this.patch({ fov: value });
    if (persist) try { writePreference('space_setting_fov', String(value)); } catch { }
  }

  setPerspective(perspective: PlayerPerspective, persist = true): void {
    this.snapshot.controller?.setPerspective?.(perspective, persist);
    this.patch({ perspective });
    if (persist) try { writePreference('space_setting_perspective', perspective); } catch { }
  }

  setCameraDistance(distance: number, persist = true): void {
    const { min, max, default: fallback } = THIRD_PERSON_DISTANCE_LIMITS;
    const value = Math.max(min, Math.min(max, Number(distance) || fallback));
    this.snapshot.controller?.setThirdPersonDistance?.(value);
    this.patch({ cameraDistance: value });
    if (persist) try { writePreference('space_setting_cam_dist', String(value)); } catch { }
  }

  saveScreenshot(): void {
    try {
      const png = this.snapshot.sceneRenderer?.captureCleanScreenshotPng?.();
      if (!png) throw new Error('The scene is not ready.');
      const filename = `EntropyDrop-Space-${new Date().toISOString().replace(/[:.]/g, '-')}.png`;
      triggerFileDownload(filename, png);
      this.showToast('Screenshot download started');
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'Unknown error';
      this.showToast(`Screenshot failed: ${detail}`, { tone: 'warning' });
    }
  }

  setRenderDistance(distance: number, persist = true): void {
    if (SPACE_TUTORIAL) return;
    const value = Math.max(4, Math.min(16, Math.round(Number(distance)) || 8));
    this.snapshot.world?.setRenderDistance?.(value);
    this.patch({ renderDistance: value });
    if (persist) try { writePreference('space_setting_render_dist', String(value)); } catch { }
  }

  setHideCodelessEntityHud(hidden: boolean): void {
    this.patch({ hideCodelessEntityHud: hidden });
    try { writePreference(HIDE_CODELESS_ENTITY_HUD_KEY, String(hidden)); } catch { }
  }

  setMinimapEnabled(enabled: boolean, persist = true): void {
    const value = this.snapshot.minimap?.setEnabled?.(Boolean(enabled)) ?? Boolean(enabled);
    this.patch({ minimapEnabled: value });
    if (persist) try { writePreference('space_setting_minimap', String(value)); } catch { }
  }

  setParticlesEnabled(enabled: boolean, persist = true): void {
    const value = this.particleSystem?.setEnabled?.(Boolean(enabled)) ?? Boolean(enabled);
    this.patch({ particlesEnabled: value });
    if (persist) {
      try { writePreference('space_setting_particles', String(value)); } catch { }
      this.showToast(value ? 'Particle effects enabled' : 'Particle effects disabled');
    }
  }

  setDistantSurfaceEnabled(enabled: boolean, persist = true): void {
    const requested = Boolean(enabled) && !SPACE_TUTORIAL;
    const value = this.snapshot.world?.setDistantSurfaceEnabled?.(requested) ?? requested;
    this.patch({ distantSurfaceEnabled: value });
    if (persist && !SPACE_TUTORIAL) {
      try { writePreference(DISTANT_SURFACE_ENABLED_SETTING_KEY, String(value)); } catch { }
    }
  }

  setDistantSurfaceCacheAction(clear: (() => Promise<void>) | null): void {
    this.clearDistantSurfaceCacheAction = clear;
    this.patch({ distantSurfaceCacheState: clear ? 'ready' : 'unavailable' });
  }

  async clearDistantSurfaceCache(): Promise<void> {
    const clear = this.clearDistantSurfaceCacheAction;
    if (!clear || this.snapshot.distantSurfaceCacheState !== 'ready') return;
    this.patch({ distantSurfaceCacheState: 'clearing' });
    try {
      await clear();
      this.showToast('Local terrain snapshots cleared');
    } catch {
      this.showToast('Could not clear local terrain snapshots. Try again.', { tone: 'warning' });
    } finally {
      if (this.clearDistantSurfaceCacheAction === clear) this.patch({ distantSurfaceCacheState: 'ready' });
    }
  }

  setWorldProjection(mode: WorldProjection, persist = true): void {
    const value = setWorldProjection(mode);
    this.patch({ worldProjection: value });
    if (persist) try { writePreference(WORLD_PROJECTION_SETTING_KEY, value); } catch { }
  }

  setDistantSurfaceSetting(
    key: DistantSurfaceSettingKey,
    setting: number | boolean,
    persist = true,
  ): void {
    if (SPACE_TUTORIAL) return;
    const candidate = { ...this.snapshot.distantSurfaceSettings, [key]: setting };
    const value = this.snapshot.world?.setDistantSurfaceSettings?.(candidate)
      || normalizeDistantSurfaceSettings(candidate);
    this.patch({ distantSurfaceSettings: value });
    if (persist) {
      try { writePreference('space_setting_distant_surface', JSON.stringify(value)); } catch { }
    }
  }

  resetDistantSurfaceSettings(): void {
    if (SPACE_TUTORIAL) return;
    this.setDistantSurfaceEnabled(true);
    const record = this.snapshot.graphicsBenchmarkRecord;
    const defaults = record ? terrainSettingsForTier(record.terrainTier ?? record.tier,
      detectBenchmarkEnvironment(null, { deviceClass: record.deviceClass })) : DEFAULT_DISTANT_SURFACE_SETTINGS;
    const value = this.snapshot.world?.setDistantSurfaceSettings?.(defaults) || normalizeDistantSurfaceSettings(defaults);
    this.patch({ distantSurfaceSettings: value });
    try { writePreference('space_setting_distant_surface', JSON.stringify(value)); } catch { }
    this.showToast('Distant terrain LOD restored to recommended defaults');
  }

  setResolutionScale(setting: ResolutionScaleSetting | number, persist = true): void {
    const mode = normalizeResolutionScaleSetting(setting);
    const state = this.snapshot.sceneRenderer?.setResolutionScale?.(Number(mode));
    this.patch(state
      ? resolutionSnapshot(state)
      : {
        resolutionScaleMode: mode,
        resolutionScale: Number(mode),
        resolutionPixelRatio: this.snapshot.resolutionPixelRatio
      });
    if (persist) {
      try { writePreference('space_setting_resolution_scale', mode); } catch { }
    }
  }

  setShadowsEnabled(enabled: boolean, persist = true): void {
    const value = this.snapshot.sceneRenderer?.setShadowsEnabled?.(Boolean(enabled))
      ?? Boolean(enabled);
    this.patch({ shadowsEnabled: value });
    if (persist) {
      try { writePreference('space_setting_shadows', String(value)); } catch { }
      this.showToast(value ? 'Shadows enabled' : 'Shadows disabled');
    }
  }

  setLightingQuality(quality: LightingQuality, persist = true): void {
    const normalized = normalizeLightingQuality(quality);
    const value = normalizeLightingQuality(this.snapshot.sceneRenderer?.setLightingQuality?.(normalized) ?? normalized);
    this.patch({ lightingQuality: value });
    if (persist) {
      try { writePreference(LIGHTING_QUALITY_SETTING_KEY, value); } catch { }
      this.showToast(`Lighting quality: ${LIGHTING_PRESETS[value].label}`);
    }
  }

  applyGraphicsPreset(
    preset: GraphicsPreset,
    options: {
      overwriteExisting?: boolean;
      replaceableKeys?: ReadonlySet<string>;
      persist?: boolean;
      storage?: BenchmarkStorageLike | null;
    } = {},
  ): void {
    const overwriteExisting = options.overwriteExisting === true;
    const replaceableKeys = options.replaceableKeys;
    const persist = options.persist !== false;
    let targetStorage: BenchmarkStorageLike | null = options.storage ?? null;
    if (options.storage === undefined) {
      try {
        targetStorage = typeof localStorage === 'undefined' ? null : localStorage;
      } catch {
        targetStorage = null;
      }
    }
    const shouldApply = (key: string): boolean => {
      if (overwriteExisting || !targetStorage) return true;
      if (replaceableKeys?.has(key)) return true;
      try {
        return targetStorage.getItem(spacePreferenceKey(key)) === null;
      } catch {
        return true;
      }
    };
    const writeKey = (key: string, value: string): void => {
      if (!persist || !targetStorage) return;
      try {
        targetStorage.setItem(spacePreferenceKey(key), value);
      } catch { }
    };

    if (shouldApply(GRAPHICS_SETTING_STORAGE_KEYS.lightingQuality)) {
      this.setLightingQuality(preset.lightingQuality, false);
      writeKey(GRAPHICS_SETTING_STORAGE_KEYS.lightingQuality, this.snapshot.lightingQuality);
    }
    if (shouldApply(GRAPHICS_SETTING_STORAGE_KEYS.shadowsEnabled)) {
      this.setShadowsEnabled(preset.shadowsEnabled, false);
      writeKey(GRAPHICS_SETTING_STORAGE_KEYS.shadowsEnabled, String(this.snapshot.shadowsEnabled));
    }
    if (shouldApply(GRAPHICS_SETTING_STORAGE_KEYS.resolutionScale)) {
      this.setResolutionScale(preset.resolutionScale, false);
      const persistedScale = this.snapshot.resolutionScaleMode === 'auto'
        ? preset.resolutionScale
        : this.snapshot.resolutionScaleMode;
      writeKey(GRAPHICS_SETTING_STORAGE_KEYS.resolutionScale, persistedScale);
    }
    if (shouldApply(GRAPHICS_SETTING_STORAGE_KEYS.particlesEnabled)) {
      this.setParticlesEnabled(preset.particlesEnabled, false);
      writeKey(GRAPHICS_SETTING_STORAGE_KEYS.particlesEnabled, String(this.snapshot.particlesEnabled));
    }
    if (shouldApply(GRAPHICS_SETTING_STORAGE_KEYS.renderDistance)) {
      const clampedDistance = Math.max(4, Math.min(16, Math.round(Number(preset.renderDistance)) || 8));
      if (!SPACE_TUTORIAL) {
        this.setRenderDistance(clampedDistance, false);
        writeKey(GRAPHICS_SETTING_STORAGE_KEYS.renderDistance, String(this.snapshot.renderDistance));
      } else {
        writeKey(GRAPHICS_SETTING_STORAGE_KEYS.renderDistance, String(clampedDistance));
      }
    }
    if (shouldApply(GRAPHICS_SETTING_STORAGE_KEYS.distantSurfaceEnabled)) {
      const requested = Boolean(preset.distantSurfaceEnabled);
      if (!SPACE_TUTORIAL) {
        this.setDistantSurfaceEnabled(requested, false);
        writeKey(GRAPHICS_SETTING_STORAGE_KEYS.distantSurfaceEnabled, String(this.snapshot.distantSurfaceEnabled));
      } else {
        writeKey(GRAPHICS_SETTING_STORAGE_KEYS.distantSurfaceEnabled, String(requested));
      }
    }
    if (shouldApply(GRAPHICS_SETTING_STORAGE_KEYS.distantSurfaceSettings)) {
      const normalized = normalizeDistantSurfaceSettings(preset.distantSurfaceSettings);
      if (!SPACE_TUTORIAL) {
        const applied = this.snapshot.world?.setDistantSurfaceSettings?.(normalized) || normalized;
        this.patch({ distantSurfaceSettings: applied });
        writeKey(GRAPHICS_SETTING_STORAGE_KEYS.distantSurfaceSettings, JSON.stringify(applied));
      } else {
        writeKey(GRAPHICS_SETTING_STORAGE_KEYS.distantSurfaceSettings, JSON.stringify(normalized));
      }
    }
  }

  async runGraphicsPerformanceBenchmark(options: {
    force?: boolean;
    overwriteExisting?: boolean;
    notify?: boolean;
    storage?: BenchmarkStorageLike | null;
    benchmarkOptions?: RunGraphicsBenchmarkOptions;
    onProgress?: (stage: 'gpu' | 'cpu' | 'apply') => void;
  } = {}): Promise<GraphicsBenchmarkResult | null> {
    if (this.snapshot.graphicsBenchmarkRunning) return null;
    const force = options.force === true;
    const storageArg = options.storage;
    if (!force && !needsFirstEntryGraphicsBenchmark(storageArg)) {
      const stored = readStoredBenchmarkRecord(storageArg);
      if (stored && stored !== this.snapshot.graphicsBenchmarkRecord) {
        this.patch({ graphicsBenchmarkRecord: stored });
      }
      return null;
    }

    this.patch({ graphicsBenchmarkRunning: true });
    try {
      const gpuContext = options.benchmarkOptions?.gpuContext
        ?? this.snapshot.sceneRenderer?.getPerformanceBenchmarkContext?.()
        ?? null;
      const result = await runGraphicsPerformanceBenchmark({
        ...options.benchmarkOptions,
        gpuContext,
        onProgress: options.onProgress ?? options.benchmarkOptions?.onProgress,
      });
      // A background tab, device loss or timeout must not permanently
      // replace a known preset. A first run can use safe session defaults.
      const visible = options.benchmarkOptions?.isVisible?.()
        ?? (typeof document === 'undefined' || document.visibilityState !== 'hidden');
      const temporary = !visible || (gpuContext?.device && !result.environment.isFallbackAdapter && !result.metrics.gpuMeasured);
      if (temporary) {
        if (!force) this.applyGraphicsPreset(result.preset, { persist: false, storage: storageArg });
        if (options.notify) this.showToast('Test interrupted. Keep this tab visible and try again.', { tone: 'warning' });
        return null;
      }
      const replaceableKeys = staleBenchmarkOwnedKeys(storageArg, result.environment.deviceClass);
      this.applyGraphicsPreset(result.preset, {
        overwriteExisting: options.overwriteExisting ?? force,
        replaceableKeys,
        persist: true,
        storage: storageArg,
      });
      saveStoredBenchmarkRecord(result.record, storageArg);
      this.patch({ graphicsBenchmarkRecord: result.record });
      if (options.notify) {
        const tierLabel = formatPerformanceTierLabel(result.preset.tier);
        const lightingLabel = LIGHTING_PRESETS[this.snapshot.lightingQuality].label;
        this.showToast(
          `Performance test: ${tierLabel} (${result.metrics.score}/100) · ${lightingLabel} lighting, ${formatPerformanceTierLabel(result.preset.terrainTier)} terrain, ${this.snapshot.resolutionScaleMode}× scale`,
          { durationMs: 4200 },
        );
      }
      return result;
    } finally {
      this.patch({ graphicsBenchmarkRunning: false });
    }
  }

  private buildSelectorView(): SelectorView {
    const { controller, contraptions } = this.snapshot;
    const micro = controller?.selectorMicroMode === true;
    const shape: SelectorShape = controller?.selectorShape || 'box';
    const view: SelectorView = { ...EMPTY_SELECTOR, micro, shape, title: micro ? 'Micro Selection' : 'Standard Selection' };
    if (!contraptions) return view;
    const child = contraptions.getChildSelectionInfo?.();
    const worldSelection = contraptions.getWorldGlueSelectionInfo?.();
    const worldActive = worldSelection && (worldSelection.mode === 'single' || worldSelection.pointCount > 0);
    const canDelete = controller?.canUseSelectionActions?.() === true;
    if (child) {
      return {
        micro,
        shape,
        title: 'Entity Component Selection',
        details: `Entity #${child.contraption.id} [${child.parentId}] · ${child.count} cells · confirm A/B before using selection actions${child.existingChildCount > 0 ? ` · ${child.existingChildCount} children attached` : ''}`,
        hasSelection: true,
        canAssemble: canDelete && !!child.ready,
        canAssembleKinematic: false,
        isSubContraptionAssembly: true,
        assembleLabel: 'Assemble Sub-Contraption',
        canCopy: canDelete,
        canModify: canDelete,
        canDelete
      };
    }
    if (controller?.selectedSubtree?.contraption) {
      const { contraption, rootId } = controller.selectedSubtree;
      const editable = controller.canEditEntityInternals?.(contraption) === true;
      return {
        micro,
        shape,
        title: rootId === entityRootId(contraption) ? 'Entity Selected' : 'Component Selected',
        details: editable
          ? `Entity #${contraption.id} [${rootId}] · confirm A/B or use Select All before using selection actions`
          : `Entity #${contraption.id} [${rootId}] · stop the entity, then confirm A/B before using selection actions`,
        hasSelection: true,
        canAssemble: false,
        canAssembleKinematic: false,
        isSubContraptionAssembly: true,
        assembleLabel: 'Assemble Sub-Contraption',
        canCopy: canDelete,
        canModify: canDelete,
        canDelete
      };
    }
    if (controller?.selectedBlockSelection) {
      const { nodeId, blocks = [], confirmedRange } = controller.selectedBlockSelection;
      const confirmed = !!(confirmedRange?.pointA && confirmedRange?.pointB);
      return {
        micro,
        shape,
        title: 'Component Blocks Selected',
        details: `[${nodeId}] · ${blocks.length} blocks · ${confirmed
          ? `A/B [2/2] · ${canDelete ? 'R copy · X cut · F fill · P recolor · Del delete' : 'no editable blocks in this shape'}`
          : 'confirm A/B before using selection actions'}`,
        hasSelection: true,
        canAssemble: canDelete,
        canAssembleKinematic: false,
        isSubContraptionAssembly: true,
        assembleLabel: 'Assemble Sub-Contraption',
        canCopy: canDelete,
        canModify: canDelete,
        canDelete
      };
    }
    if (worldActive) {
      const isMicro = worldSelection.granularity === 'micro';
      let details = '';
      const confirmedBox = contraptions.selectionBoxConfirmed === true;
      if (worldSelection.mode === 'single' && !confirmedBox) {
        details = `${isMicro ? 'Micro single-select' : 'Single-select'} · ${worldSelection.count} cells · Shift+click toggle · Tab ${isMicro ? 'standard' : 'micro'} · confirm A/B before using selection actions`;
      } else if (worldSelection.ready) {
        const bounds = contraptions.getSelectionBounds?.();
        details = bounds
          ? `Box [2/2] · ${bounds.maxX - bounds.minX + 1}x${bounds.maxY - bounds.minY + 1}x${bounds.maxZ - bounds.minZ + 1} (${worldSelection.count} cells) · G assemble (dynamic) · H assemble (kinematic) · R copy · X cut · Del delete`
          : `Box [2/2] · ${worldSelection.count} cells · G assemble (dynamic) · H assemble (kinematic) · R copy · X cut · Del delete`;
      } else {
        details = `${isMicro ? 'Micro box' : 'Box'} [${worldSelection.pointCount}/2] · preview ${worldSelection.count} cells · need ${2 - worldSelection.pointCount} more clicks`;
      }
      return {
        micro,
        shape,
        title: isMicro ? (confirmedBox || worldSelection.mode === 'box' ? 'World Micro Box Selection' : 'World Micro-Cell Selection') : (worldSelection.mode === 'single' && !confirmedBox ? 'World Single-Cell Selection' : 'World A/B Box Selection'),
        details,
        hasSelection: true,
        canAssemble: canDelete && !!worldSelection.ready,
        canAssembleKinematic: canDelete && !!worldSelection.ready,
        isSubContraptionAssembly: false,
        assembleLabel: 'Assemble (Dynamic)',
        canCopy: canDelete,
        canModify: canDelete,
        canDelete
      };
    }
    if (contraptions.hasValidSelection?.()) {
      const count = contraptions.getSelectionBlockCount?.() || 0;
      const bounds = contraptions.getSelectionBounds?.();
      return {
        micro,
        shape,
        title: 'Selection Ready',
        details: bounds
          ? `Region: ${bounds.maxX - bounds.minX + 1}x${bounds.maxY - bounds.minY + 1}x${bounds.maxZ - bounds.minZ + 1} (${count} blocks) · G assemble (dynamic) · H assemble (kinematic) · R copy · X cut`
          : `Selected structure (${count} blocks) · G assemble (dynamic) · H assemble (kinematic) · R copy · X cut`,
        hasSelection: true,
        canAssemble: canDelete,
        canAssembleKinematic: canDelete,
        isSubContraptionAssembly: false,
        assembleLabel: 'Assemble (Dynamic)',
        canCopy: canDelete,
        canModify: canDelete,
        canDelete
      };
    }
    return view;
  }

  updateHUD(fps: number, playerPos: any, _raycast: any, _hoveredContraption: any, pingMs: number | null = null,
    distantTerrain: DistantTerrainProgress = IDLE_DISTANT_TERRAIN_PROGRESS): void {
    const { contraptions, sceneRenderer, controller, editingContraption, activeModal } = this.snapshot;
    const isEntity = Boolean(controller?.selectedBlockSelection || controller?.selectedSubtree);
    if (isEntity && controller) {
      const isShape = controller?.selectorShape && controller.selectorShape !== 'box';
      const shapeCells = controller?.selectedBlockSelection?.shapeCells;
      const bounds = controller?.selectedBlockSelection?.bounds ?? null;
      const contraption = controller.selectedBlockSelection?.contraption || controller.selectedSubtree?.contraption;
      const nodeId = controller.selectedBlockSelection?.nodeId || controller.selectedSubtree?.rootId;
      const node = nodeId ? contraption?.entityNodes?.get?.(nodeId) : null;
      const frame = node?.group ? { object: node.group, pivot: (node.pivotLocal || new THREE.Vector3()).clone(),
        color: componentOutlineColor(contraption?.entityNodes, nodeId!) } : null;
      if (isShape && Array.isArray(shapeCells)) {
        if (controller.selectorMicroMode) {
          sceneRenderer?.updateSelectionHologram?.(bounds, null, shapeCells, true, frame);
        } else {
          sceneRenderer?.updateSelectionHologram?.(bounds, shapeCells, null, false, frame);
        }
      } else if (bounds) {
        sceneRenderer?.updateSelectionHologram?.(bounds, null, null, controller.selectorMicroMode === true, frame);
      } else {
        // Whole-entity (subtree) selection has no block bounds of its own. Clear
        // the hologram so a box left over from a previous world/block selection
        // cannot linger and clip through the entity.
        sceneRenderer?.updateSelectionHologram?.(null, null, null);
      }
    } else {
      const isMicroShape = Boolean(
        controller?.selectorMicroMode && controller?.selectorShape && controller.selectorShape !== 'box'
      );
      sceneRenderer?.updateSelectionHologram?.(
        contraptions?.getSelectionBounds?.() ?? null,
        contraptions?.connectedSelection ?? null,
        contraptions?.microSelection ?? null,
        isMicroShape,
        null,
        contraptions?.microBounds ?? null
      );
    }

    const now = performance.now();
    if (this.lastHudPublishAt !== 0 && now - this.lastHudPublishAt < 100) return;
    this.lastHudPublishAt = now;

    const entities: NearbyEntityItem[] = [];
    const addEntity = (id: string | number, name: string, position: any, type: string) => {
      let dx = wrapX(position.x) - wrapX(playerPos.x);
      if (dx > TORUS_SIZE_X / 2) dx -= TORUS_SIZE_X;
      else if (dx < -TORUS_SIZE_X / 2) dx += TORUS_SIZE_X;
      let dz = wrapZ(position.z) - wrapZ(playerPos.z);
      if (dz > TORUS_SIZE_Z / 2) dz -= TORUS_SIZE_Z;
      else if (dz < -TORUS_SIZE_Z / 2) dz += TORUS_SIZE_Z;
      entities.push({ id, name, pos: { x: position.x, y: position.y, z: position.z }, dist: Math.hypot(dx, position.y - playerPos.y, dz), type });
    };
    for (const contraption of contraptions?.contraptions || []) {
      if (contraption?.position) addEntity(contraption.id, contraption.getComponentName?.() || contraption.rootComponentId || `Entity #${contraption.id}`, contraption.position, contraption.bodyType || 'dynamic');
    }
    for (const player of this.remotePlayers) {
      if (!player.is_self) addEntity(String(player.user_id || player.player_entity_id), `Player: ${player.username || 'Player'}`, player, 'player');
    }
    entities.sort((a, b) => a.dist - b.dist);

    let telemetry = this.snapshot.telemetry;
    if (activeModal === 'code' && editingContraption) {
      const powerPercent = Math.round(Math.min(1, Math.max(0, editingContraption.powerUtilization || 0)) * 100);
      telemetry = {
        groundDistance: `${(editingContraption.groundDistance || 0).toFixed(2)} m`,
        altitude: `${editingContraption.position.y.toFixed(1)} m`,
        speed: `${editingContraption.velocity.length().toFixed(2)} m/s`,
        mass: `${editingContraption.mass.toFixed(1)} kg`,
        powerPercent,
        status: editingContraption.scriptRuntimeClient?.compiling?.size ? 'compiling' : editingContraption.scriptStatus || 'stopped',
        executionTime: `Init ${(editingContraption.lastInitializationTimeMs || 0).toFixed(2)} ms · Run ${(editingContraption.lastExecutionTimeMs || 0).toFixed(2)} ms`,
        logs: editingContraption.scriptLogs?.length ? [...editingContraption.scriptLogs].map(String) : ['No log output yet...']
      };
    }

    const roundedPing = typeof pingMs === 'number' && Number.isFinite(pingMs) && pingMs >= 0 ? Math.max(1, Math.round(pingMs)) : null;
    this.patch({
      fpsText: `${Math.round(fps)} FPS`,
      terrainLoadProgress: this.snapshot.world?.getTerrainAoiLoadProgress?.()
        ?? { readyChunks: 0, totalChunks: 0, ready: false },
      distantTerrainProgress: sameDistantTerrainProgress(this.snapshot.distantTerrainProgress, distantTerrain)
        ? this.snapshot.distantTerrainProgress : { ...distantTerrain },
      networkRates: networkTraffic.sample(),
      pingText: SPACE_TUTORIAL ? 'Local tutorial' : roundedPing === null ? '-- ms' : `${roundedPing} ms`,
      pingClass: roundedPing === null ? 'hud-ping ping-unknown' : `hud-ping ${roundedPing < 80 ? 'ping-good' : roundedPing < 180 ? 'ping-medium' : 'ping-poor'}`,
      positionText: `X: ${playerPos.x.toFixed(1)} | Y: ${playerPos.y.toFixed(1)} | Z: ${playerPos.z.toFixed(1)}`,
      nearbyEntities: entities,
      entityOutput: this.entityOutputCollector.collect(contraptions?.contraptions || []),
      entityContextMenu: this.snapshot.entityContextMenu
        && contraptions?.contraptions?.includes(this.snapshot.entityContextMenu.contraption)
        ? this.snapshot.entityContextMenu : null,
      selector: this.buildSelectorView(),
      brushMicro: Boolean(controller?.brushMicroMode),
      hammerMicro: Boolean(controller?.hammerMicroMode),
      telemetry,
      activeInventoryCategory: controller ? controller.activeInventoryCategory === 'colorset' ? 'colorset' : 'item' : this.snapshot.activeInventoryCategory,
      selectedInventoryIndex: Number(controller?.selectedInventoryIndex ?? this.snapshot.selectedInventoryIndex)
    });
  }
}

export const spaceUiStore = new SpaceUiStore();
