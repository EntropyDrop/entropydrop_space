import { buildUnifiedInventoryPreviewMesh } from './InventoryPreviewMesh.ts';
import { createVoxelTextPreviewMaterial } from './VoxelTextPreviewMaterial.ts';
import { setVoxelMetalLighting } from '@entropydrop/space-engine/render/VoxelMetal.ts';
import { setVoxelGlassSky } from '@entropydrop/space-engine/render/VoxelTranslucency.ts';
import { normalizeColor } from '@entropydrop/space-engine/voxel/BlockTypes.ts';
export { buildUnifiedInventoryPreviewMesh } from './InventoryPreviewMesh.ts';
import type { Point3, SelectionFrame, MicroCarvePreview, InventoryPlacementPreview, PreviewInteraction, PreviewForceInteraction, RemotePlayerRecord, SelectionGizmoHit } from './PreviewTypes.ts';
import type { Contraption } from '@entropydrop/space-engine/contraption/Contraption.ts';
import type { World } from '@entropydrop/space-engine/voxel/World.ts';
import type { CollisionBounds } from '@entropydrop/space-engine/physics/CollisionGeometry.ts';
import type { InventoryInput } from '@entropydrop/space-engine/storage/InventoryTypes.ts';
import { previewVector3, getInventoryPreviewBlocks } from '../inventory/InventoryGeometry.ts';
import { getInventoryRenderPreviewBlocks } from '../inventory/InventoryRenderGeometry.ts';
export { getInventoryPreviewBlocks } from '../inventory/InventoryGeometry.ts';
import { calculatePreviewDragForce, ENTITY_PREVIEW_FORCE_LIMIT_RATIO } from '../controls/PreviewDragForce.ts';
export { calculatePreviewDragForce, ENTITY_PREVIEW_FORCE_LIMIT_RATIO } from '../controls/PreviewDragForce.ts';
import { TerrainOcclusion } from './TerrainOcclusion.ts';
import { SpaceRenderer } from './SpaceRenderer.ts';
import { TransformGizmo, TRANSFORM_GIZMO_ROTATION_RADIUS, transformGizmoSize } from './TransformGizmo.ts';
import { DecorationOwnershipLink } from './DecorationOwnershipLink.ts';
import { PivotLinks, type PivotLinkEndpoints } from './PivotLinks.ts';
import { createDetailWarmupDraw, warmTerrainPipelines } from './TerrainPipelineWarmup.ts';
import { MICRO_DIVISIONS, MICRO_SIZE } from '@entropydrop/space-engine/voxel/MicroGrid.ts';
import * as THREE from 'three/webgpu';
import {
  applyCameraBend, hookSceneMaterials, cullChunks,
  bendPoint, bendPointForView, bendDirection, unbendPoint, unbendDirection,
  setTorusViewCorrection, getWorldProjection, getWorldProjectionRevision, getTorusViewCorrectionRevision,
  TORUS_SIZE_X, TORUS_SIZE_Z, unwrapPeriodicNear, wrapX, wrapZ,
} from '@entropydrop/space-engine/torus/TorusWorld.ts';
import { CuteCharacter, loadCuteCharacter, type SkinModel } from './CuteCharacter.ts';
import {
  isProjectedPlayerVisible,
  resolveRemotePlayerLod,
  type RemotePlayerLod,
} from './RemotePlayerLod.ts';
import {
  estimateRemotePlayerMotion,
  remoteMotionFreshness,
  wrappedAxisDelta,
} from './RemotePlayerMotion.ts';
import { AdaptiveResolutionController, MIN_RESOLUTION_SCALE, MAX_RESOLUTION_SCALE } from './AdaptiveResolution.ts';
import { TERRAIN_GENERATOR_ASTRA } from '@entropydrop/space-engine/worldgen/astra63/AstraSpec.ts';
import { LakeSurface } from './LakeSurface.ts';
import { CinematicEffects } from './CinematicEffects.ts';
import { EmissiveBloom } from './EmissiveBloom.ts';
import { ShadowMapCache, snapShadowToTexels } from './ShadowMapCache.ts';
import { createSkyMaterial } from './CinematicSky.ts';
import { UnloadedChunkPlaceholderLayer } from './UnloadedChunkPlaceholderLayer.ts';
import { DEFAULT_WORLD_LOOK, worldLookFor, type WorldLook } from './WorldLook.ts';
import {
  DEFAULT_LIGHTING_QUALITY, LIGHTING_PRESETS, isCinematicQuality, normalizeLightingQuality,
  type LightingQuality,
} from './LightingQuality.ts';
import type { GpuBenchmarkContext } from './PerformanceBenchmark.ts';

import { SelectionOutlineGeometry, createSelectionOutlineMaterial, createSelectionOutline, updateSelectionOutlineGeometry } from '@entropydrop/space-engine/render/SelectionOutline.ts';
import { COMPONENT_OUTLINE_COLORS } from '@entropydrop/space-engine/render/ComponentOutlineColors.ts';
import { buildSelectionHighlightGeometry, createSelectionHighlightMaterial } from '@entropydrop/space-engine/render/SelectionHighlight.ts';
import { collectSelectionVolumeBoxes, selectionVolumeBounds } from './SelectionVolume.ts';

export const ENTITY_PREVIEW_LAYER = 1;
export const ENTITY_PREVIEW_MAX_FPS = 30;
const ENTITY_PREVIEW_FRAME_INTERVAL_MS = 1000 / ENTITY_PREVIEW_MAX_FPS;
/** Invisible pick-sphere radius for a selection axis handle, in metres (pre-scale). */
const SELECTION_GIZMO_PICK_RADIUS = 0.32;
export const WRENCH_GIZMO_ROTATION_RADIUS = TRANSFORM_GIZMO_ROTATION_RADIUS;
const remotePlayerCullCamera = new THREE.PerspectiveCamera();
const remotePlayerProjectedPosition = new THREE.Vector3();

function createPlayerNameTag(username: string): THREE.Sprite {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 64;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    // Glassmorphism dark rounded badge
    ctx.fillStyle = 'rgba(12, 18, 28, 0.78)';
    const r = 12;
    ctx.beginPath();
    ctx.roundRect(6, 6, 244, 52, r);
    ctx.fill();
    ctx.strokeStyle = 'rgba(0, 210, 211, 0.6)';
    ctx.lineWidth = 2.5;
    ctx.stroke();

    // Player name text
    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 22px "Inter", "Outfit", -apple-system, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(username.slice(0, 16), 128, 32);
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.minFilter = THREE.LinearFilter;
  const material = new THREE.SpriteNodeMaterial({
    map: texture,
    transparent: true,
    depthTest: false,
    depthWrite: false
  });
  const sprite = new THREE.Sprite(material);
  sprite.scale.set(1.4, 0.35, 1);
  sprite.position.set(0, 2.05, 0);
  sprite.renderOrder = 50;
  return sprite;
}

function createRemotePlayerFallback() {
  const group = new THREE.Group();
  group.name = 'RemotePlayerFallback';
  const material = new THREE.MeshStandardNodeMaterial({
    color: 0x00d2d3,
    roughness: 0.72,
    metalness: 0.05,
  });
  const addBox = (size: [number, number, number], position: [number, number, number]) => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(...size), material);
    mesh.position.set(...position);
    mesh.castShadow = false;
    group.add(mesh);
  };
  addBox([0.62, 0.78, 0.34], [0, 1.05, 0]);
  addBox([0.52, 0.52, 0.52], [0, 1.72, 0]);
  addBox([0.2, 0.72, 0.2], [-0.42, 1.06, 0]);
  addBox([0.2, 0.72, 0.2], [0.42, 1.06, 0]);
  addBox([0.24, 0.76, 0.24], [-0.18, 0.38, 0]);
  addBox([0.24, 0.76, 0.24], [0.18, 0.38, 0]);
  hookSceneMaterials(group);
  return group;
}

function disposeRemotePlayerFallback(group: THREE.Group | null | undefined) {
  if (!group) return;
  const geometries = new Set<THREE.BufferGeometry>();
  const materials = new Set<THREE.Material>();
  group.traverse((object: any) => {
    if (object.geometry) geometries.add(object.geometry);
    const objectMaterials = Array.isArray(object.material) ? object.material : [object.material];
    for (const material of objectMaterials) if (material) materials.add(material);
  });
  geometries.forEach(geometry => geometry.dispose());
  materials.forEach(material => material.dispose());
  group.removeFromParent();
}

interface PlayerAppearance {
  skinUrl: string;
  skinModel: SkinModel;
}

/**
 * Builds a single unified boundary mesh and wireframe for voxel placement preview,
 * culling all internal adjoining faces between voxels so the ghost renders as a clean solid
 * without multi-box transparent overdraw or internal line clutter.
 */
export function calculateEntityPreviewCameraPose(contraption: Pick<Contraption, 'position' | 'quaternion'> & Partial<Pick<Contraption, 'boundingRadius' | 'getDecorationCount' | 'getVisualWorldBounds'>>, aspect = 1, fov = 42) {
  const safeAspect = Math.max(0.2, Number(aspect) || 1);
  const visual = (contraption.getDecorationCount?.() || 0) > 0
    ? contraption.getVisualWorldBounds?.().getBoundingSphere(new THREE.Sphere()) : null;
  const radius = Math.max(0.75, visual?.radius || contraption.boundingRadius || 0.75);
  const verticalHalfFov = THREE.MathUtils.degToRad(fov * 0.5);
  const horizontalHalfFov = Math.atan(Math.tan(verticalHalfFov) * safeAspect);
  const limitingHalfFov = Math.max(0.1, Math.min(verticalHalfFov, horizontalHalfFov));
  const distance = (radius / Math.sin(limitingHalfFov)) * 1.16;
  const center = visual?.center.clone() || contraption.position.clone();
  const worldUp = new THREE.Vector3(0, 1, 0);
  const localRear = new THREE.Vector3(0, 0, 1).applyQuaternion(contraption.quaternion).normalize();
  const position = center.clone()
    .addScaledVector(localRear, distance)
    .addScaledVector(worldUp, radius * 0.28);

  return { center, position, up: worldUp, distance, radius };
}

export function createEntityPreviewCamera() {
  const camera = new THREE.PerspectiveCamera(42, 1, 0.05, 10000);
  // Layer 0 contains the world, including terrain, other entities and the sky.
  // Keep the extra layer for preview-only helpers such as the force arrow.
  camera.layers.enable(ENTITY_PREVIEW_LAYER);
  return camera;
}

export class SceneRenderer {
  nearFrustumCullingEnabled = true;
  /** Reuses the sun shadow map while every shadow-pass input is unchanged. */
  private shadowCacheState?: ShadowMapCache;
  get shadowCache() { return this.shadowCacheState ??= new ShadowMapCache(); }
  private shadowDecisionPending = false;
  private shadowCacheExtras?: number[];
  private worldOverlayListeners = new Set<(camera: THREE.PerspectiveCamera) => void>();

  subscribeWorldOverlay(listener: (camera: THREE.PerspectiveCamera) => void): () => void {
    this.worldOverlayListeners.add(listener);
    return () => this.worldOverlayListeners.delete(listener);
  }
  declare container: HTMLElement;
  declare scene: THREE.Scene;
  declare skyColorDay: THREE.Color;
  declare camera: THREE.PerspectiveCamera;
  declare renderer: SpaceRenderer;
  readonly ready: Promise<void>;
  private previewReady = false;
  declare adaptiveResolution: AdaptiveResolutionController;
  declare shadowsEnabled: boolean;
  declare lightingQuality: LightingQuality;
  declare cinematicEffects: CinematicEffects | null;
  private emissiveBloom: EmissiveBloom | null = null;
  private readonly sceneMsaaSamples: number;
  private warmedPipelineKey = '';
  private pipelineWarmupInFlight = false;
  private benchmarkPaused = false;
  private readonly lastShadowCamera = new THREE.Vector3(NaN, NaN, NaN);
  private lastShadowCameraTime = 0;
  private smoothedCameraSpeed = 0;
  private fastShadowMotionFrames = 0;
  private shadowThrottleRemaining = 0;
  declare resolutionScale: number;
  declare onResolutionScaleChange: ((state: any) => void) | null;
  declare previewRenderer: SpaceRenderer | null;
  declare previewCamera: THREE.PerspectiveCamera | null;
  declare previewWorldCullCamera: THREE.PerspectiveCamera;
  declare previewCanvas: HTMLCanvasElement | null;
  declare previewTarget: Contraption | null;
  declare previewRaycaster: THREE.Raycaster;
  declare previewPointer: THREE.Vector2;
  declare previewOrbit: ReturnType<SceneRenderer['createDefaultPreviewOrbit']>;
  declare previewInteraction: PreviewInteraction | null;
  declare previewForceArrow: THREE.ArrowHelper | null;
  declare previewArrowHoldUntil: number;
  declare previewLastRenderedAt: number;
  declare onPreviewPointerDown: (event: PointerEvent) => void;
  declare onPreviewPointerMove: (event: PointerEvent) => void;
  declare onPreviewPointerUp: (event: PointerEvent) => void;
  declare onPreviewContextMenu: (event: MouseEvent) => void;
  declare onEntityPreviewNodeSelect: ((nodeId: string) => void) | null;
  declare hemiLight: THREE.HemisphereLight;
  declare sunLight: THREE.DirectionalLight;
  declare fillLight: THREE.DirectionalLight;
  declare cursorMesh: THREE.LineSegments;
  declare microCarveGroup: THREE.Group;
  declare microCarveFocusCell: THREE.Mesh;
  declare focusBlockGuide: THREE.Mesh;
  declare boxSelectionGroup: THREE.Group;
  declare boxSelectionEdges: THREE.Mesh;
  declare wrenchTetherLine: THREE.Line;
  declare wrenchPivotGizmo: THREE.Group;
  declare modelingGizmo: THREE.Group | undefined;
  declare textCreationGizmo: THREE.Group | undefined;
  declare hammerPlacementGizmo: THREE.Group | undefined;
  declare modelingOwnershipLink: THREE.Group | undefined;
  private declare componentHierarchyLinks: PivotLinks | undefined;
  private declare componentParentLink: DecorationOwnershipLink | undefined;
  private declare componentChildLinks: DecorationOwnershipLink[] | undefined;
  declare modelingPreview: THREE.Group | undefined;
  private declare wrenchTransformGizmo: TransformGizmo;
  declare selectionAxisGizmo: THREE.Group;
  declare selectionGizmoHandles: Map<string, THREE.Group>;
  declare selectionGizmoMaterials: Map<string, THREE.MeshBasicNodeMaterial>;
  declare selectionGizmoLineX: THREE.Line;
  declare selectionGizmoLineY: THREE.Line;
  declare selectionGizmoLineZ: THREE.Line;
  declare selectionGizmoOrigin: THREE.Mesh;
  declare playerAvatar: THREE.Group;
  declare playerAvatarCharacter: CuteCharacter | null;
  private declare playerAvatarReady: Promise<void>;
  declare playerFirstPersonHand: THREE.Group | null;
  declare remotePlayersGroup: THREE.Group;
  declare remotePlayers: Map<string, RemotePlayerRecord>;
  declare inventoryPlacementGroup: THREE.Group;
  declare inventoryPlacementFill: THREE.Mesh | null;
  declare inventoryPlacementWire: THREE.LineSegments | null;
  declare inventoryPlacementSlot: InventoryInput | null;
  declare inventoryPlacementExact: boolean;
  declare inventoryPlacementMaterialId: number | undefined;
  declare selectionGroup: THREE.Group;
  declare selectionHighlight: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicNodeMaterial>;
  private selectionHighlightStamp: unknown[] | null = null;
  declare selectionWireframe: THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardNodeMaterial>;
  declare timeOfDay: number;
  declare world: World | null;
  declare flatCameraPosition: THREE.Vector3;
  declare flatCameraQuaternion: THREE.Quaternion;
  declare bentLightTarget: THREE.Vector3;
  declare bentLightDirection: THREE.Vector3;
  declare bentSurfaceUp: THREE.Vector3;
  declare bentFillDirection: THREE.Vector3;
  declare materialScanCountdown: number;
  declare skyDome: THREE.Mesh;
  declare skyDomeUniforms: Record<string, { value: any }>;
  declare unloadedChunkPlaceholders: UnloadedChunkPlaceholderLayer;
  declare playerAppearance: PlayerAppearance;
  private lake: LakeSurface | null = null;
  worldLook: Readonly<WorldLook> = DEFAULT_WORLD_LOOK;

  constructor(canvasContainer: HTMLElement, playerAppearance: PlayerAppearance) {
    this.container = canvasContainer;
    this.playerAppearance = playerAppearance;
    this.world = null;
    // Reused every frame so render-time torus transforms do not allocate or leak
    // back into the flat simulation camera.
    this.flatCameraPosition = new THREE.Vector3();
    this.flatCameraQuaternion = new THREE.Quaternion();
    this.bentLightTarget = new THREE.Vector3();
    this.bentLightDirection = new THREE.Vector3();
    this.bentSurfaceUp = new THREE.Vector3();
    this.bentFillDirection = new THREE.Vector3();
    this.materialScanCountdown = 0;
    this.adaptiveResolution = new AdaptiveResolutionController();
    this.shadowsEnabled = false;
    this.lightingQuality = DEFAULT_LIGHTING_QUALITY;
    this.cinematicEffects = null;
    this.resolutionScale = this.adaptiveResolution.currentScale;
    this.onResolutionScaleChange = null;

    // 1. Scene
    this.scene = new THREE.Scene();
    this.skyColorDay = new THREE.Color('#74b9ff');
    this.scene.background = this.skyColorDay.clone();
    // Preserve opposite-ring visibility after doubling both map circumferences.
    // The opposite inner wall is now about 4,563 m away, so fog density scales
    // down so distant real chunks remain visible across the curved world.
    this.scene.fog = new THREE.FogExp2('#74b9ff', 0.00012);

    // 2. Camera
    const aspect = window.innerWidth / window.innerHeight;
    this.camera = new THREE.PerspectiveCamera(75, aspect, 0.1, 10000);
    this.camera.rotation.order = 'YXZ';
    this.camera.coordinateSystem = THREE.WebGPUCoordinateSystem;
    this.camera.updateProjectionMatrix();
    // Camera-local viewmodels (such as the first-person hand) need to be part
    // of the scene graph so they inherit the final bent render camera pose.
    this.scene.add(this.camera);

    // 3. Renderer
    // Every lighting preset renders 3D geometry into an offscreen HDR scene
    // target and presents a single fullscreen post-process quad to the canvas.
    // Keeping the swapchain single-sampled avoids a redundant 4x MSAA resolve
    // while EmissiveBloom retains geometric MSAA on its offscreen scene target.
    this.sceneMsaaSamples = import.meta.env.DEV && new URLSearchParams(location.search).get('dev_msaa') === '0' ? 0 : 4;
    this.renderer = new SpaceRenderer({
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: 'high-performance', trackTimestamp: import.meta.env.DEV
    });
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.renderer.setPixelRatio(this.cappedDevicePixelRatio() * this.resolutionScale);
    this.renderer.shadowMap.enabled = false;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.15;
    this.container.appendChild(this.renderer.domElement);
    this.ready = this.renderer.initialize().then(() => {
      (this.renderer.backend as any).trackTimestamp = false;
      this.applyLightingQuality();
      this.renderer.domElement.dataset.renderBackend = 'webgpu';
      this.world?.distantSurface?.voxels.setMergedBuffersEnabled(this.renderer.terrainMergedBuffers);
    });
    // The bootstrap awaits ready and displays initialization failure. Attach a
    // handler immediately because terrain preparation may run concurrently.
    void this.ready.catch(() => {});
    this.renderer.onDeviceLost = info => {
      this.renderer.domElement.dataset.renderBackend = 'lost';
      const notice = document.createElement('div');
      notice.setAttribute('role', 'alert');
      notice.style.cssText = 'position:absolute;inset:0;display:grid;place-content:center;background:#101820ef;color:white;z-index:9999;padding:24px';
      notice.textContent = `Graphics device lost. Reload Space to resume. ${info.message || ''}`;
      this.container.appendChild(notice);
    };

    // Programming-terminal entity preview (created lazily when UI connects).
    this.previewRenderer = null;
    this.previewCamera = null;
    this.previewCanvas = null;
    this.previewTarget = null;
    this.previewRaycaster = new THREE.Raycaster();
    this.previewPointer = new THREE.Vector2();
    this.previewOrbit = this.createDefaultPreviewOrbit();
    this.previewInteraction = null;
    this.previewForceArrow = null;
    this.previewArrowHoldUntil = 0;
    this.previewLastRenderedAt = 0;
    this.onPreviewPointerDown = event => this.handleEntityPreviewPointerDown(event);
    this.onPreviewPointerMove = event => this.handleEntityPreviewPointerMove(event);
    this.onPreviewPointerUp = event => this.handleEntityPreviewPointerUp(event);
    this.onPreviewContextMenu = event => event.preventDefault();

    // 4. Lighting & Environment
    this.setupLighting();
    this.setupSkyDome();
    this.unloadedChunkPlaceholders = new UnloadedChunkPlaceholderLayer();
    this.scene.add(this.unloadedChunkPlaceholders.group);
    this.applyLightingQuality();
    this.setupCursorHighlight();
    this.setupMicroCarvePreview();
    this.setupFocusBlockGuide();
    this.setupBoxSelectionPreview();
    this.setupWrenchPivotGizmo();
    this.setupInventoryPlacementPreview();
    this.setupSelectionHologram();
    this.setupSelectionAxisGizmo();
    this.setupPlayerAvatar();
    this.setupRemotePlayers();

    // 5. Lighting state — fixed daytime, no day/night cycle.
    this.timeOfDay = 10.0; // 10:00 AM, permanently

    // Resize handling
    const handleResize = this.onWindowResize.bind(this);
    window.addEventListener('resize', handleResize);
    window.addEventListener('orientationchange', handleResize);
    window.visualViewport?.addEventListener('resize', handleResize);
  }

  setupLighting() {
    // Ambient / Hemisphere Light
    this.hemiLight = new THREE.HemisphereLight(0xffffff, 0x556644, 0.7);
    this.hemiLight.layers.enable(ENTITY_PREVIEW_LAYER);
    this.scene.add(this.hemiLight);

    // Sun Light
    this.sunLight = new THREE.DirectionalLight(0xfffaed, 1.4);
    this.sunLight.castShadow = false;
    this.sunLight.shadow.camera.near = 0.5;
    this.sunLight.layers.enable(ENTITY_PREVIEW_LAYER);
    this.scene.add(this.sunLight);
    // Runs after Three's world-matrix update and before the shadow node's
    // updateBefore, so the cache compares this frame's final transforms.
    this.scene.onBeforeRender = (_renderer, _scene, camera) => this.decideShadowUpdate(camera);

    // A shadow-free cool bounce light lifts faces turned away from the sun.
    // It is omitted from rendering at Low/Medium and during adaptive fallback.
    this.fillLight = new THREE.DirectionalLight(0xc7dfff, 0);
    this.fillLight.visible = false;
    this.fillLight.layers.enable(ENTITY_PREVIEW_LAYER);
    this.scene.add(this.fillLight);
  }

  /**
   * Gradient sky dome.
   *
   * A flat scene.background reads as a featureless void in a torus world:
   * looking up through the central hole shows the opposite ring, but the sky
   * between has no depth cue. A dome centered on the camera adds a subtle
   * radial gradient (deeper toward the hole's center, lifting toward the
   * limb/sun side) so the donut reads as a planet in space instead of a
   * floating texture strip. Base color matches the fog color exactly so the
   * far terrain fades seamlessly into it.
   */
  setupSkyDome() {
    // Radius must exceed the far ring (~4563 m) and flat horizon while staying
    // inside the camera far plane (10000 m) so post-opaque Early-Z depth tests work.
    const RADIUS = 9900;
    const geometry = new THREE.SphereGeometry(RADIUS, 32, 16);

    this.skyDomeUniforms = {
      uSkyColor: { value: new THREE.Color('#74b9ff') },
      uHoleColor: { value: new THREE.Color('#3f7fc4') },
      uLimbColor: { value: new THREE.Color('#bfe3ff') },
      uHoleDir: { value: new THREE.Vector3(1, 0, 0) },
      uSunDir: { value: new THREE.Vector3(0, 1, 0) },
      uGradientStrength: { value: 0.55 },
      uSunGlow: { value: 0 },
      uCinematic: { value: 0 },
      uSurfaceUp: { value: new THREE.Vector3(0, 1, 0) },
      uEast: { value: new THREE.Vector3(1, 0, 0) },
      uNorth: { value: new THREE.Vector3(0, 0, 1) },
      uTime: { value: 0 },
      uStyled: { value: 0 },
      uZenith: { value: new THREE.Vector3(...DEFAULT_WORLD_LOOK.zenith) },
      uHorizon: { value: new THREE.Vector3(...DEFAULT_WORLD_LOOK.horizon) },
      uCloudCover: { value: DEFAULT_WORLD_LOOK.cloudCover },
      uCloudScale: { value: DEFAULT_WORLD_LOOK.cloudScale },
    };

    const material = createSkyMaterial(this.skyDomeUniforms);

    this.skyDome = new THREE.Mesh(geometry, material);
    this.skyDome.name = 'SkyDome';
    this.skyDome.frustumCulled = false;
    // Negative renderOrder on the NoBlending post-opaque queue draws immediately
    // after opaque terrain bundles (reaping Early-Z occlusion) and before transparents.
    this.skyDome.renderOrder = -1000;
    // Keep the GPU torus-bend hook off this dome: it is a camera-centered
    // background sphere, not world geometry.
    this.skyDome.userData.torusPreBent = true;
    this.scene.add(this.skyDome);

    // Fallback clear color in case the dome is ever culled/failed.
    this.renderer.setClearColor(new THREE.Color('#74b9ff'), 1);
    this.scene.background = null;
  }

  /** Point the dome's gradient at the torus hole and the sun each frame. */
  updateSkyDome(cameraBentPosition: THREE.Vector3) {
    if (!this.skyDome) return;
    this.skyDome.position.copy(cameraBentPosition);

    // Hole direction: from the camera toward the torus center (origin of the
    // major circle). This is the void you look up into.
    const hole = this.skyDomeUniforms.uHoleDir.value;
    const len = cameraBentPosition.length();
    if (getWorldProjection() === 'flat') {
      hole.set(0, 1, 0);
    } else if (len > 1e-6) {
      hole.set(-cameraBentPosition.x / len, -cameraBentPosition.y / len, -cameraBentPosition.z / len);
    } else {
      hole.set(1, 0, 0);
    }

    // Sun direction: reuse the bent light direction (points from target toward
    // the sun). The dome's limb brightens on the sun side.
    const sun = this.skyDomeUniforms.uSunDir.value;
    sun.copy(this.bentLightDirection).normalize();
  }

  setupCursorHighlight() {
    const box = new THREE.BoxGeometry(1, 1, 1, 5, 5, 5);
    const edges = new THREE.EdgesGeometry(box);
    box.dispose();
    // Native lines keep a one-pixel width regardless of distance or cell size.
    this.cursorMesh = new THREE.LineSegments(edges, new THREE.LineBasicNodeMaterial({
      color: 0x222222,
      linewidth: 1,
      transparent: true,
      opacity: 0.95,
      depthTest: false,
      depthWrite: false,
      fog: false,
      toneMapped: false,
    }));
    this.cursorMesh.name = 'CursorHighlight';
    this.cursorMesh.renderOrder = 40;
    this.cursorMesh.visible = false;
    this.scene.add(this.cursorMesh);
  }

  /**
   * Micro-carve focus preview: outlines the hit standard cell in gray,
   * without a subdivision grid, and highlights the current 0.125³ micro cell
   * when a micro block is hit.
   */
  setupMicroCarvePreview() {
    this.microCarveGroup = new THREE.Group();
    this.microCarveGroup.name = 'MicroCarvePreview';

    // A quiet standard-cell boundary; the single hit microcell stays distinct.
    const outline = createSelectionOutline(
      new SelectionOutlineGeometry(), createSelectionOutlineMaterial(0x909090, 0.72)
    );
    outline.name = 'SpoonStandardCellOutline';
    outline.position.set(0.5, 0.5, 0.5);
    outline.renderOrder = 41;
    this.microCarveGroup.add(outline);
    this.microCarveGroup.renderOrder = 41;

    this.microCarveFocusCell = createSelectionOutline(
      new SelectionOutlineGeometry(MICRO_SIZE, MICRO_SIZE, MICRO_SIZE),
      createSelectionOutlineMaterial(COMPONENT_OUTLINE_COLORS[0])
    );
    this.microCarveFocusCell.renderOrder = 42;
    this.microCarveFocusCell.visible = false;
    this.scene.add(this.microCarveFocusCell);

    this.microCarveGroup.visible = false;
    this.scene.add(this.microCarveGroup);
  }

  /**
   * Update the micro-carve focus preview.
   * @param {null | { cellOrigin: THREE.Vector3, microCenter: THREE.Vector3|null, quaternion?: THREE.Quaternion }} preview
   *   cellOrigin: world coordinates of the standard cell corner;
   *   microCenter: world coordinates of the focused micro cell center (when a micro
   *   block is hit), otherwise null;
   *   quaternion: optional orientation of the parent entity component.
   */
  setMicroCarvePreview(preview: MicroCarvePreview | null) {
    if (!this.microCarveGroup) return;
    if (!preview || !preview.cellOrigin) {
      this.microCarveGroup.visible = false;
      if (this.microCarveFocusCell) this.microCarveFocusCell.visible = false;
      return;
    }
    this.microCarveGroup.position.copy(preview.cellOrigin);
    if (preview.quaternion) {
      this.microCarveGroup.quaternion.copy(preview.quaternion);
    } else {
      this.microCarveGroup.quaternion.set(0, 0, 0, 1);
    }
    if (preview.microCenter && this.microCarveFocusCell) {
      (this.microCarveFocusCell.material as THREE.MeshStandardNodeMaterial).color
        .setHex(preview.color ?? COMPONENT_OUTLINE_COLORS[0]);
      this.microCarveFocusCell.position.copy(preview.microCenter);
      if (preview.quaternion) {
        this.microCarveFocusCell.quaternion.copy(preview.quaternion);
      } else {
        this.microCarveFocusCell.quaternion.set(0, 0, 0, 1);
      }
      this.microCarveFocusCell.visible = true;
    } else if (this.microCarveFocusCell) {
      this.microCarveFocusCell.visible = false;
    }
    this.microCarveGroup.visible = true;
  }

  setupInventoryPlacementPreview() {
    this.inventoryPlacementGroup = new THREE.Group();
    this.inventoryPlacementGroup.name = 'InventoryPlacementPreview';
    this.inventoryPlacementGroup.visible = false;
    this.inventoryPlacementFill = null;
    this.inventoryPlacementWire = null;
    this.inventoryPlacementSlot = null;
    this.inventoryPlacementExact = false;
    this.inventoryPlacementMaterialId = undefined;
    this.scene.add(this.inventoryPlacementGroup);
  }

  rebuildInventoryPlacementPreview(slot: InventoryInput, exactVoxels = false, materialId?: number) {
    for (const object of this.inventoryPlacementGroup.children.filter(object => object.name === 'DecorationPreview')) {
      (object as THREE.Mesh).geometry.dispose();
      ((object as THREE.Mesh).material as THREE.Material).dispose();
    }
    this.inventoryPlacementGroup.clear();
    if (this.inventoryPlacementFill) {
      this.inventoryPlacementFill.geometry.dispose();
      const materials = Array.isArray(this.inventoryPlacementFill.material)
        ? this.inventoryPlacementFill.material
        : [this.inventoryPlacementFill.material];
      materials.forEach(material => material.dispose());
    }
    if (this.inventoryPlacementWire) {
      this.inventoryPlacementWire.geometry.dispose();
      const materials = Array.isArray(this.inventoryPlacementWire.material)
        ? this.inventoryPlacementWire.material
        : [this.inventoryPlacementWire.material];
      materials.forEach(material => material.dispose());
    }
    this.inventoryPlacementFill = null;
    this.inventoryPlacementWire = null;

    const previewBlocks = exactVoxels ? getInventoryPreviewBlocks(slot, true) : getInventoryRenderPreviewBlocks(slot);
    const entries = previewBlocks.filter(entry => !entry.decoration);
    if (entries.length === 0) return false;

    const meshData = buildUnifiedInventoryPreviewMesh(entries);
    if (!meshData) return false;

    // The unified ghost mesh renders only external visible faces and boundary edges,
    // avoiding internal multi-box overlapping transparency artifacts and improving performance.
    const fillMaterial = materialId === undefined ? new THREE.MeshBasicNodeMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0.38,
      depthTest: true,
      depthWrite: true,
      side: THREE.FrontSide
    }) : createVoxelTextPreviewMaterial(materialId, normalizeColor(entries[0].color));
    const fill = new THREE.Mesh(meshData.fillGeometry, fillMaterial);

    const wireMaterial = new THREE.LineBasicNodeMaterial({
      color: 0x74d9ff,
      transparent: true,
      opacity: 0.9,
      depthTest: true,
      depthWrite: false
    });
    const wire = new THREE.LineSegments(meshData.wireGeometry, wireMaterial);

    fill.renderOrder = 38;
    wire.renderOrder = 39;
    fill.frustumCulled = false;
    wire.frustumCulled = false;
    this.inventoryPlacementGroup.add(fill, wire);
    for (const entry of previewBlocks.filter(entry => entry.decoration)) {
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1),
        new THREE.MeshBasicNodeMaterial({ color: entry.color, transparent: true, opacity: 0.38, depthWrite: false }));
      mesh.name = 'DecorationPreview';
      mesh.position.copy(entry.center);
      if (entry.quaternion) mesh.quaternion.copy(entry.quaternion);
      if (entry.scale) mesh.scale.copy(entry.scale);
      this.inventoryPlacementGroup.add(mesh);
    }
    this.inventoryPlacementFill = fill;
    this.inventoryPlacementWire = wire;
    // Slot changes can occur just after the periodic scene scan; hook the new
    // materials immediately so the ghost follows the torus on its first frame.
    hookSceneMaterials(this.inventoryPlacementGroup);
    return true;
  }

  setInventoryPlacementPreview(preview: InventoryPlacementPreview | null) {
    if (!this.inventoryPlacementGroup) return;
    if (!preview?.slot || !preview.position) {
      this.inventoryPlacementGroup.visible = false;
      return;
    }
    if (preview.slot !== this.inventoryPlacementSlot || !!preview.exactVoxels !== this.inventoryPlacementExact
      || preview.materialId !== this.inventoryPlacementMaterialId) {
      this.inventoryPlacementSlot = preview.slot;
      this.inventoryPlacementExact = !!preview.exactVoxels;
      this.inventoryPlacementMaterialId = preview.materialId;
      if (!this.rebuildInventoryPlacementPreview(preview.slot, preview.exactVoxels, preview.materialId)) {
        this.inventoryPlacementGroup.visible = false;
        return;
      }
    }
    this.inventoryPlacementGroup.position.copy(preview.position);
    if (preview.quaternion?.isQuaternion) {
      this.inventoryPlacementGroup.quaternion.copy(preview.quaternion);
    } else {
      this.inventoryPlacementGroup.quaternion.identity();
    }
    this.inventoryPlacementGroup.visible = true;
  }

  setupSelectionHologram() {
    this.selectionGroup = new THREE.Group();
    this.selectionGroup.name = 'SelectionOutline';
    this.selectionWireframe = createSelectionOutline(
      new SelectionOutlineGeometry(), createSelectionOutlineMaterial(COMPONENT_OUTLINE_COLORS[0])
    );
    this.selectionWireframe.renderOrder = 42;
    this.selectionGroup.add(this.selectionWireframe);
    this.selectionGroup.visible = false;
    this.scene.add(this.selectionGroup);
    this.selectionHighlight = new THREE.Mesh(new THREE.BufferGeometry(), createSelectionHighlightMaterial());
    this.selectionHighlight.name = 'SelectionVolume';
    this.selectionHighlight.renderOrder = 41;
    this.selectionHighlight.visible = false;
    this.scene.add(this.selectionHighlight);
  }

  setCursor(hitPos: Point3 | null, size = 1, quaternion: THREE.Quaternion | null = null, center: Point3 | null = null) {
    if (center || hitPos) {
      if (center) {
        this.cursorMesh.position.set(center.x, center.y, center.z);
      } else if (hitPos) {
        this.cursorMesh.position.set(hitPos.x + size / 2, hitPos.y + size / 2, hitPos.z + size / 2);
      }
      if (quaternion?.isQuaternion) {
        this.cursorMesh.quaternion.copy(quaternion);
      } else {
        this.cursorMesh.quaternion.set(0, 0, 0, 1);
      }
      this.cursorMesh.scale.setScalar(size);
      this.cursorMesh.visible = true;
    } else {
      this.cursorMesh.visible = false;
    }
  }

  setEntityPreviewCanvas(canvas: HTMLCanvasElement | null) {
    if (!canvas || this.previewCanvas === canvas) return;

    if (this.previewCanvas) {
      this.previewCanvas.removeEventListener('pointerdown', this.onPreviewPointerDown);
      this.previewCanvas.removeEventListener('pointermove', this.onPreviewPointerMove);
      this.previewCanvas.removeEventListener('pointerup', this.onPreviewPointerUp);
      this.previewCanvas.removeEventListener('pointercancel', this.onPreviewPointerUp);
      this.previewCanvas.removeEventListener('contextmenu', this.onPreviewContextMenu);
    }
    if (this.previewRenderer) this.previewRenderer.dispose();
    if (this.previewForceArrow) {
      this.previewForceArrow.removeFromParent();
      for (const material of [this.previewForceArrow.line.material, this.previewForceArrow.cone.material].flat()) {
        material.dispose();
      }
    }
    this.previewCanvas = canvas;
    this.previewCamera = createEntityPreviewCamera();

    this.previewRenderer = new SpaceRenderer({
      canvas,
      antialias: true,
      alpha: false,
      powerPreference: 'high-performance'
    });
    this.previewReady = false;
    const preview = this.previewRenderer;
    this.previewCamera.coordinateSystem = THREE.WebGPUCoordinateSystem;
    this.previewCamera.updateProjectionMatrix();
    void preview.initialize().then(() => {
      if (this.previewRenderer === preview) { this.previewReady = true; this.previewLastRenderedAt = 0; }
      else preview.dispose();
    }).catch(error => {
      if (this.previewRenderer === preview) { canvas.setAttribute('aria-label', String(error)); console.error(error); }
    });
    this.previewRenderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1));
    this.previewRenderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.previewRenderer.toneMappingExposure = this.renderer.toneMappingExposure;
    // The main renderer already pays for the world shadow map. A second
    // shadow pass caused large GPU spikes and adds little at 340x240.
    this.previewRenderer.shadowMap.enabled = false;
    this.previewLastRenderedAt = 0;

    this.previewForceArrow = new THREE.ArrowHelper(
      new THREE.Vector3(1, 0, 0),
      new THREE.Vector3(),
      1,
      0xffb142,
      0.32,
      0.18
    );
    this.previewForceArrow.name = 'EntityPreviewAppliedForce';
    this.previewForceArrow.traverse(object => object.layers.set(ENTITY_PREVIEW_LAYER));
    this.previewForceArrow.visible = false;
    this.scene.add(this.previewForceArrow);

    canvas.addEventListener('pointerdown', this.onPreviewPointerDown);
    canvas.addEventListener('pointermove', this.onPreviewPointerMove);
    canvas.addEventListener('pointerup', this.onPreviewPointerUp);
    canvas.addEventListener('pointercancel', this.onPreviewPointerUp);
    canvas.addEventListener('contextmenu', this.onPreviewContextMenu);
  }

  setEntityPreviewTarget(contraption: Contraption | null) {
    if (this.previewTarget === contraption) return;

    this.previewTarget?.rootGroup?.traverse?.(object => {
      object.layers.disable(ENTITY_PREVIEW_LAYER);
    });

    this.previewTarget = contraption || null;
    this.previewTarget?.rootGroup?.traverse?.(object => {
      object.layers.enable(ENTITY_PREVIEW_LAYER);
    });
    this.previewOrbit = this.createDefaultPreviewOrbit();
    this.previewInteraction = null;
    this.previewArrowHoldUntil = 0;
    this.previewLastRenderedAt = 0;
    if (this.previewForceArrow) this.previewForceArrow.visible = false;
    this.previewCanvas?.classList.remove('is-dragging', 'is-applying-force');
  }

  createDefaultPreviewOrbit() {
    return {
      yaw: 0,
      pitch: 0,
      distance: 1,
      initialized: false,
      userControlled: false
    };
  }

  getEntityPreviewPointer(event: PointerEvent) {
    if (!this.previewCanvas) return this.previewPointer.set(0, 0);
    const rect = this.previewCanvas.getBoundingClientRect();
    const width = Math.max(1, rect.width);
    const height = Math.max(1, rect.height);
    return this.previewPointer.set(
      ((event.clientX - rect.left) / width) * 2 - 1,
      -((event.clientY - rect.top) / height) * 2 + 1
    );
  }

  handleEntityPreviewPointerDown(event: PointerEvent) {
    if (event.button !== 0 || !this.previewTarget || !this.previewCamera) return;
    event.preventDefault();
    event.stopPropagation();

    this.previewCanvas?.setPointerCapture?.(event.pointerId);
    this.previewTarget.rootGroup?.updateMatrixWorld(true);
    this.previewCamera.updateMatrixWorld(true);
    this.previewRaycaster.setFromCamera(this.getEntityPreviewPointer(event), this.previewCamera);
    // Entity meshes use flat-space geometry and are bent by the GPU; locally linearize the bent ray back into flat space.
    const ray = this.previewRaycaster.ray;
    const flatOrigin = unbendPoint(ray.origin.x, ray.origin.y, ray.origin.z, new THREE.Vector3());
    const flatDir = unbendDirection(flatOrigin.x, flatOrigin.y, flatOrigin.z, ray.direction, new THREE.Vector3());
    ray.origin.copy(flatOrigin);
    ray.direction.copy(flatDir);
    const targetHits = this.previewTarget.rootGroup
      ? this.previewRaycaster.intersectObject(this.previewTarget.rootGroup, true)
        .filter(hit => hit.object instanceof THREE.Mesh)
      : [];

    if (targetHits.length > 0) {
      const hit = targetHits[0];
      let currentObj: THREE.Object3D | null = hit.object;
      let hitNodeId = this.previewTarget.rootComponentId;
      while (currentObj && currentObj !== this.previewTarget.rootGroup) {
        if (currentObj.name?.startsWith('Entity_')) {
          hitNodeId = currentObj.name.replace('Entity_', '');
          break;
        }
        currentObj = currentObj.parent;
      }
      if (this.onEntityPreviewNodeSelect) {
        this.onEntityPreviewNodeSelect(hitNodeId);
      }

      this.previewInteraction = {
        mode: 'force',
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        localPoint: this.previewTarget.worldToLocal(hit.point),
        force: new THREE.Vector3(),
        appliedFrames: 0,
        active: true
      };
      this.previewArrowHoldUntil = Infinity;
      this.previewCanvas?.classList.add('is-dragging', 'is-applying-force');

      return;
    }

    this.previewInteraction = {
      mode: 'orbit',
      pointerId: event.pointerId,
      lastX: event.clientX,
      lastY: event.clientY,
      active: true
    };
    this.previewOrbit.userControlled = true;
    this.previewCanvas?.classList.add('is-dragging');
    this.previewCanvas?.classList.remove('is-applying-force');
    if (this.previewForceArrow) this.previewForceArrow.visible = false;

  }

  handleEntityPreviewPointerMove(event: PointerEvent) {
    const interaction = this.previewInteraction;
    if (!interaction?.active || interaction.pointerId !== event.pointerId) return;
    event.preventDefault();
    event.stopPropagation();

    if (interaction.mode === 'force') {
      if (!this.previewTarget || !this.previewCamera) return;
      const forceOrigin = this.previewTarget.localToWorld(interaction.localPoint);
      interaction.force.copy(calculatePreviewDragForce(
        this.previewCamera.quaternion,
        event.clientX - interaction.startX,
        event.clientY - interaction.startY,
        this.previewTarget?.maxForce || 0,
        forceOrigin
      ));
      this.updatePreviewForceArrow(interaction);

      return;
    }

    const dx = event.clientX - interaction.lastX;
    const dy = event.clientY - interaction.lastY;
    interaction.lastX = event.clientX;
    interaction.lastY = event.clientY;
    this.previewOrbit.yaw -= dx * 0.008;
    this.previewOrbit.pitch = THREE.MathUtils.clamp(
      this.previewOrbit.pitch + dy * 0.006,
      -1.25,
      1.25
    );
  }

  handleEntityPreviewPointerUp(event: PointerEvent) {
    const interaction = this.previewInteraction;
    if (!interaction?.active || interaction.pointerId !== event.pointerId) return;
    event.preventDefault();
    event.stopPropagation();

    interaction.active = false;
    this.previewCanvas?.releasePointerCapture?.(event.pointerId);
    this.previewCanvas?.classList.remove('is-dragging', 'is-applying-force');

    if (interaction.mode === 'force') {
      if (interaction.appliedFrames === 0 && interaction.force.lengthSq() > 0) {
        this.applyEntityPreviewForce(interaction);
      }
      this.previewArrowHoldUntil = performance.now() + 650;

    } else {
      this.previewInteraction = null;
    }
  }

  applyEntityPreviewForce(interaction: PreviewForceInteraction | null) {
    if (!this.previewTarget || !interaction?.localPoint || !interaction?.force) return;
    const force = interaction.force;
    const point = interaction.localPoint;
    this.previewTarget.applyForceAt(
      [force.x, force.y, force.z],
      [point.x, point.y, point.z]
    );
    interaction.appliedFrames += 1;
  }

  updatePreviewForceArrow(interaction = this.previewInteraction) {
    if (!this.previewForceArrow || !this.previewTarget || interaction?.mode !== 'force') return;
    const magnitude = interaction.force.length();
    if (magnitude < 0.01) {
      this.previewForceArrow.visible = false;
      return;
    }

    const origin = this.previewTarget.localToWorld(interaction.localPoint);
    const direction = interaction.force.clone().normalize();
    const limit = Math.max(1, this.previewTarget.maxForce * ENTITY_PREVIEW_FORCE_LIMIT_RATIO);
    const ratio = THREE.MathUtils.clamp(magnitude / limit, 0, 1);
    const radius = Math.max(0.75, this.previewTarget.boundingRadius || 0.75);
    const length = radius * (0.48 + ratio * 1.65);
    this.previewForceArrow.position.copy(origin);
    this.previewForceArrow.setDirection(direction);
    this.previewForceArrow.setLength(
      length,
      Math.min(radius * 0.52, length * 0.38),
      Math.min(radius * 0.28, length * 0.2)
    );
    this.previewForceArrow.visible = true;
    this.previewForceArrow.updateMatrixWorld(true);
  }


  renderEntityPreview(contraption = this.previewTarget) {
    if (!this.previewRenderer || !this.previewCamera || !this.previewCanvas || !contraption) return;
    this.setEntityPreviewTarget(contraption);
    // Hierarchy rebuilds can introduce new meshes while the same entity stays
    // selected, so keep the target's preview layer membership up to date.
    contraption.rootGroup?.traverse?.(object => {
      object.layers.enable(ENTITY_PREVIEW_LAYER);
    });

    const width = Math.max(1, Math.round(this.previewCanvas.clientWidth));
    const height = Math.max(1, Math.round(this.previewCanvas.clientHeight));
    if (width <= 1 || height <= 1) return;

    const pixelRatio = this.previewRenderer.getPixelRatio();
    if (this.previewCanvas.width !== Math.round(width * pixelRatio)
      || this.previewCanvas.height !== Math.round(height * pixelRatio)) {
      this.previewRenderer.setSize(width, height, false);
    }

    const aspect = width / height;
    const pose = calculateEntityPreviewCameraPose(contraption, aspect, this.previewCamera.fov);
    if (!this.previewOrbit.initialized || !this.previewOrbit.userControlled) {
      const offset = pose.position.clone().sub(pose.center);
      const distance = Math.max(0.01, offset.length());
      this.previewOrbit.yaw = Math.atan2(offset.x, offset.z);
      this.previewOrbit.pitch = Math.asin(THREE.MathUtils.clamp(offset.y / distance, -1, 1));
      this.previewOrbit.distance = distance;
      this.previewOrbit.initialized = true;
    }

    const cosPitch = Math.cos(this.previewOrbit.pitch);
    const cameraOffset = new THREE.Vector3(
      Math.sin(this.previewOrbit.yaw) * cosPitch,
      Math.sin(this.previewOrbit.pitch),
      Math.cos(this.previewOrbit.yaw) * cosPitch
    ).multiplyScalar(this.previewOrbit.distance);
    this.previewCamera.aspect = aspect;
    this.previewCamera.near = Math.max(0.03, pose.radius * 0.015);
    this.previewCamera.far = Math.max(10000, this.camera.far, pose.distance + pose.radius * 12);
    this.previewCamera.position.copy(pose.center).add(cameraOffset);
    this.previewCamera.up.set(0, 1, 0);
    this.previewCamera.lookAt(pose.center);
    this.previewCamera.updateProjectionMatrix();
    this.previewCamera.updateMatrixWorld(true);
    // Torus world: bend the preview camera as well; the GPU bends entity meshes.
    applyCameraBend(this.previewCamera);

    if (this.previewInteraction?.mode === 'force') {
      if (this.previewInteraction.active && this.previewInteraction.force.lengthSq() > 0) {
        this.applyEntityPreviewForce(this.previewInteraction);
      }
      this.updatePreviewForceArrow(this.previewInteraction);
      if (!this.previewInteraction.active && performance.now() > this.previewArrowHoldUntil) {
        if (this.previewForceArrow) this.previewForceArrow.visible = false;
        this.previewInteraction = null;
      }
    }

    this.renderEntityPreviewScene();
    this.previewLastRenderedAt = performance.now();
  }

  /** Use the preview's viewpoint without leaking sky/culling state into the main view. */
  renderEntityPreviewScene() {
    if (this.previewReady === false || !this.previewCamera || !this.previewRenderer) return;
    const skyPosition = this.skyDome?.position.clone();
    const holeDirection = this.skyDomeUniforms?.uHoleDir.value.clone();
    const sunDirection = this.skyDomeUniforms?.uSunDir.value.clone();
    const handVisible = this.playerFirstPersonHand?.visible;
    try {
      setTorusViewCorrection(null);
      cullChunks(this.previewCamera, this.world, (this.previewRenderer.shadowMap?.enabled ?? true) || this.nearFrustumCullingEnabled === false);
      this.updateSkyDome(this.previewCamera.position);
      this.previewRenderer.setClearColor(this.skyColorDay, 1);
      this.previewRenderer.toneMappingExposure = this.renderer.toneMappingExposure;
      // The main camera's first-person viewmodel is not a world-space object.
      if (this.playerFirstPersonHand) this.playerFirstPersonHand.visible = false;
      // The preview renderer owns a separate shadow map; the main cache's
      // reuse decision must not suppress it.
      const shadow = this.sunLight?.shadow;
      const autoUpdate = shadow?.autoUpdate;
      if (shadow) shadow.autoUpdate = !!this.renderer?.shadowMap?.enabled;
      try {
        this.previewRenderer.render(this.scene, this.previewCamera);
      } finally {
        if (shadow) shadow.autoUpdate = autoUpdate!;
      }
    } finally {
      setTorusViewCorrection(this.camera.position, this.world?.terrainGen?.version === TERRAIN_GENERATOR_ASTRA);
      if (skyPosition) this.skyDome.position.copy(skyPosition);
      if (holeDirection) this.skyDomeUniforms.uHoleDir.value.copy(holeDirection);
      if (sunDirection) this.skyDomeUniforms.uSunDir.value.copy(sunDirection);
      if (this.playerFirstPersonHand) this.playerFirstPersonHand.visible = handVisible ?? false;
      if (this.world) {
        // The logical main camera is flat outside its own render pass. Bend a
        // reusable copy so restoring terrain visibility never mutates it.
        this.previewWorldCullCamera ??= new THREE.PerspectiveCamera();
        this.previewWorldCullCamera.copy(this.camera, false);
        applyCameraBend(this.previewWorldCullCamera);
        cullChunks(this.previewWorldCullCamera, this.world, (this.renderer.shadowMap?.enabled ?? true) || this.nearFrustumCullingEnabled === false);
      }
    }
  }

  /** Render the editor preview smoothly without tying it to the 10 Hz React HUD. */
  renderEntityPreviewIfDue(now = performance.now()) {
    if (this.previewReady === false || !this.previewTarget || !this.previewRenderer || !this.previewCamera || !this.previewCanvas) return false;
    if (this.previewLastRenderedAt > 0
      && now - this.previewLastRenderedAt < ENTITY_PREVIEW_FRAME_INTERVAL_MS) return false;
    this.renderEntityPreview(this.previewTarget);
    // Tests and non-browser render adapters may not update the timestamp in
    // renderEntityPreview, so the scheduler owns the definitive due time.
    this.previewLastRenderedAt = now;
    return true;
  }

  /**
   * Selector focus guide: a simple 1x1x1 wireframe for the block under the crosshair.
   */
  setupFocusBlockGuide() {
    this.focusBlockGuide = createSelectionOutline(
      new SelectionOutlineGeometry(), createSelectionOutlineMaterial(COMPONENT_OUTLINE_COLORS[0])
    );
    this.focusBlockGuide.name = 'FocusBlockGuide';
    this.focusBlockGuide.renderOrder = 40;
    this.focusBlockGuide.visible = false;
    this.scene.add(this.focusBlockGuide);
  }

  setFocusBlockGuide(center: Point3 | null, active = false, cellSize = 1, quaternion: THREE.Quaternion | null = null, color: number = COMPONENT_OUTLINE_COLORS[0]) {
    if (!this.focusBlockGuide) return;
    if (!center) {
      this.focusBlockGuide.visible = false;
      return;
    }
    this.focusBlockGuide.position.set(center.x, center.y, center.z);
    this.focusBlockGuide.quaternion.copy(
      quaternion?.isQuaternion ? quaternion : new THREE.Quaternion()
    );
    updateSelectionOutlineGeometry(this.focusBlockGuide, cellSize, cellSize, cellSize);
    this.focusBlockGuide.scale.setScalar(cellSize);
    const material = this.focusBlockGuide.material as THREE.MeshStandardNodeMaterial;
    material.color.setHex(color);
    material.opacity = active ? 0.98 : 0.9;
    this.focusBlockGuide.visible = true;
  }

  clearFocusBlockGuide() {
    if (this.focusBlockGuide) this.focusBlockGuide.visible = false;
  }

  setupWrenchPivotGizmo() {
    this.wrenchTransformGizmo?.dispose();
    this.wrenchTransformGizmo = new TransformGizmo({ includeScale: false, name: 'WrenchPivotGizmo' });
    this.wrenchPivotGizmo = this.wrenchTransformGizmo.group;
    this.scene.add(this.wrenchPivotGizmo);
  }

  setWrenchPivotGizmo(
    position: THREE.Vector3 | null,
    quaternion: THREE.Quaternion | null = null,
    axisLength = 1,
    hoveredHandle: string | null = null,
    activeHandle: string | null = null
  ) {
    if (!this.wrenchTransformGizmo) this.setupWrenchPivotGizmo();
    if (!position) {
      this.clearWrenchPivotGizmo();
      return;
    }
    this.wrenchTransformGizmo.setPose(position,
      quaternion?.isQuaternion ? quaternion : new THREE.Quaternion(),
      Math.max(0.1, Number(axisLength) || 1), activeHandle || hoveredHandle || undefined);
  }

  clearWrenchPivotGizmo() {
    if (this.wrenchPivotGizmo) this.wrenchPivotGizmo.visible = false;
  }

  raycastWrenchPivotGizmo(raycaster: THREE.Raycaster, pickScale = 1) {
    if (!this.wrenchPivotGizmo?.visible || !raycaster?.ray) return null;
    const flatOrigin = raycaster.ray.origin;
    const flatDirection = raycaster.ray.direction;
    const eyeBent = bendPointForView(flatOrigin.x, flatOrigin.y, flatOrigin.z, new THREE.Vector3());
    const directionBent = bendDirection(
      flatOrigin.x, flatOrigin.y, flatOrigin.z, flatDirection, new THREE.Vector3()
    );
    return this.raycastWrenchPivotGizmoBent(eyeBent, directionBent, pickScale);
  }

  raycastWrenchPivotGizmoBent(origin: THREE.Vector3, direction: THREE.Vector3, pickScale = 1) {
    if (!this.wrenchPivotGizmo?.visible || !origin || !direction) return null;
    const hit = this.wrenchTransformGizmo.pick(new THREE.Ray(origin.clone(), direction.clone().normalize()), pickScale);
    return hit ? { ...hit, handleKey: hit.key } : null;
  }

  setupSelectionAxisGizmo() {
    this.selectionAxisGizmo = new THREE.Group();
    this.selectionAxisGizmo.name = 'SelectionAxisGizmo';
    this.selectionAxisGizmo.visible = false;
    this.selectionAxisGizmo.renderOrder = 98;

    this.selectionGizmoHandles = new Map();
    this.selectionGizmoMaterials = new Map();

    const handleDefs = [
      { key: '+x', axis: 'x' as const, dir: new THREE.Vector3(1, 0, 0), color: 0xff3b30 },
      { key: '-x', axis: 'x' as const, dir: new THREE.Vector3(-1, 0, 0), color: 0xff3b30 },
      { key: '+y', axis: 'y' as const, dir: new THREE.Vector3(0, 1, 0), color: 0x34c759 },
      { key: '-y', axis: 'y' as const, dir: new THREE.Vector3(0, -1, 0), color: 0x34c759 },
      { key: '+z', axis: 'z' as const, dir: new THREE.Vector3(0, 0, 1), color: 0x248aff },
      { key: '-z', axis: 'z' as const, dir: new THREE.Vector3(0, 0, -1), color: 0x248aff }
    ];

    for (const def of handleDefs) {
      const group = new THREE.Group();
      group.name = `SelectionGizmoHandle_${def.key}`;
      const directionVal: 1 | -1 = (def.dir.x > 0 || def.dir.y > 0 || def.dir.z > 0) ? 1 : -1;
      group.userData = {
        isGizmoHandle: true,
        handleKey: def.key,
        axis: def.axis,
        direction: directionVal,
        baseColor: def.color
      };

      // Arrow cone (compact and sleek)
      const coneGeo = new THREE.ConeGeometry(0.08, 0.20, 16);
      coneGeo.rotateX(Math.PI / 2);

      const mat = new THREE.MeshBasicNodeMaterial({
        color: def.color,
        depthTest: false,
        depthWrite: false,
        transparent: true,
        opacity: 0.95
      });
      const cone = new THREE.Mesh(coneGeo, mat);
      cone.renderOrder = 98;
      cone.frustumCulled = false;
      cone.lookAt(def.dir);
      cone.userData = group.userData;
      group.add(cone);

      // Invisible pick sphere for accurate raycast hitting. It is larger than
      // the visible arrow so the small handles stay easy to grab.
      const pickGeo = new THREE.SphereGeometry(SELECTION_GIZMO_PICK_RADIUS, 10, 8);
      const pickMat = new THREE.MeshBasicNodeMaterial({
        visible: false,
        depthTest: false,
        depthWrite: false
      });
      const pickMesh = new THREE.Mesh(pickGeo, pickMat);
      pickMesh.name = `SelectionGizmoPick_${def.key}`;
      pickMesh.userData = group.userData;
      group.add(pickMesh);

      this.selectionGizmoHandles.set(def.key, group);
      this.selectionGizmoMaterials.set(def.key, mat);
      this.selectionAxisGizmo.add(group);
    }

    // Axis lines (X in red, Y in green, Z in blue)
    const lineMatX = new THREE.LineBasicNodeMaterial({ color: 0xff3b30, depthTest: false, depthWrite: false, transparent: true, opacity: 0.85 });
    const lineMatY = new THREE.LineBasicNodeMaterial({ color: 0x34c759, depthTest: false, depthWrite: false, transparent: true, opacity: 0.85 });
    const lineMatZ = new THREE.LineBasicNodeMaterial({ color: 0x248aff, depthTest: false, depthWrite: false, transparent: true, opacity: 0.85 });

    const lineGeoX = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]);
    const lineGeoY = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]);
    const lineGeoZ = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]);

    this.selectionGizmoLineX = new THREE.Line(lineGeoX, lineMatX);
    this.selectionGizmoLineY = new THREE.Line(lineGeoY, lineMatY);
    this.selectionGizmoLineZ = new THREE.Line(lineGeoZ, lineMatZ);

    this.selectionGizmoLineX.renderOrder = 97;
    this.selectionGizmoLineY.renderOrder = 97;
    this.selectionGizmoLineZ.renderOrder = 97;

    this.selectionAxisGizmo.add(this.selectionGizmoLineX);
    this.selectionAxisGizmo.add(this.selectionGizmoLineY);
    this.selectionAxisGizmo.add(this.selectionGizmoLineZ);

    // Origin sphere (compact center point)
    const originGeo = new THREE.SphereGeometry(0.05, 12, 10);
    const originMat = new THREE.MeshBasicNodeMaterial({
      color: 0xffffff,
      depthTest: false,
      depthWrite: false,
      transparent: true,
      opacity: 0.95
    });
    this.selectionGizmoOrigin = new THREE.Mesh(originGeo, originMat);
    this.selectionGizmoOrigin.renderOrder = 99;
    this.selectionAxisGizmo.add(this.selectionGizmoOrigin);

    hookSceneMaterials(this.selectionAxisGizmo);
    this.scene.add(this.selectionAxisGizmo);
  }

  updateSelectionAxisGizmo(bounds: any, isMicro = false, frame: any = null) {
    if (!bounds) {
      this.clearSelectionAxisGizmo();
      return;
    }
    if (!this.selectionAxisGizmo) this.setupSelectionAxisGizmo();

    let minWx: number, maxWx: number, minWy: number, maxWy: number, minWz: number, maxWz: number;
    if (isMicro) {
      minWx = bounds.minX * MICRO_SIZE;
      maxWx = (bounds.maxX + 1) * MICRO_SIZE;
      minWy = bounds.minY * MICRO_SIZE;
      maxWy = (bounds.maxY + 1) * MICRO_SIZE;
      minWz = bounds.minZ * MICRO_SIZE;
      maxWz = (bounds.maxZ + 1) * MICRO_SIZE;
    } else {
      minWx = bounds.minX;
      maxWx = bounds.maxX + 1;
      minWy = bounds.minY;
      maxWy = bounds.maxY + 1;
      minWz = bounds.minZ;
      maxWz = bounds.maxZ + 1;
    }

    const cx = (minWx + maxWx) * 0.5;
    const cy = (minWy + maxWy) * 0.5;
    const cz = (minWz + maxWz) * 0.5;

    const handleScale = isMicro ? 0.4 : 0.7;
    const arrowOffset = isMicro ? 0.05 : 0.15;

    if (frame?.object?.localToWorld) {
      frame.object.updateWorldMatrix?.(true, false);
      const pivot = frame.pivot ? new THREE.Vector3(frame.pivot.x, frame.pivot.y, frame.pivot.z) : new THREE.Vector3();
      const localCenter = new THREE.Vector3(cx, cy, cz).sub(pivot);
      this.selectionAxisGizmo.position.copy(frame.object.localToWorld(localCenter));
      frame.object.getWorldQuaternion(this.selectionAxisGizmo.quaternion);

      const hx = (maxWx - minWx) * 0.5;
      const hy = (maxWy - minWy) * 0.5;
      const hz = (maxWz - minWz) * 0.5;

      const handlePositions: Record<string, [number, number, number]> = {
        '+x': [hx + arrowOffset, 0, 0],
        '-x': [-(hx + arrowOffset), 0, 0],
        '+y': [0, hy + arrowOffset, 0],
        '-y': [0, -(hy + arrowOffset), 0],
        '+z': [0, 0, hz + arrowOffset],
        '-z': [0, 0, -(hz + arrowOffset)]
      };

      for (const [key, pos] of Object.entries(handlePositions)) {
        const handle = this.selectionGizmoHandles?.get(key);
        if (handle) {
          handle.position.set(pos[0], pos[1], pos[2]);
          handle.scale.setScalar(handleScale);
        }
      }

      this.selectionGizmoLineX.geometry.setFromPoints([
        new THREE.Vector3(-(hx + arrowOffset), 0, 0),
        new THREE.Vector3(hx + arrowOffset, 0, 0)
      ]);
      this.selectionGizmoLineY.geometry.setFromPoints([
        new THREE.Vector3(0, -(hy + arrowOffset), 0),
        new THREE.Vector3(0, hy + arrowOffset, 0)
      ]);
      this.selectionGizmoLineZ.geometry.setFromPoints([
        new THREE.Vector3(0, 0, -(hz + arrowOffset)),
        new THREE.Vector3(0, 0, hz + arrowOffset)
      ]);

      this.selectionGizmoOrigin.position.set(0, 0, 0);
      this.selectionGizmoOrigin.scale.setScalar(handleScale);
    } else {
      this.selectionAxisGizmo.position.set(0, 0, 0);
      this.selectionAxisGizmo.quaternion.identity();

      const handlePositions: Record<string, [number, number, number]> = {
        '+x': [maxWx + arrowOffset, cy, cz],
        '-x': [minWx - arrowOffset, cy, cz],
        '+y': [cx, maxWy + arrowOffset, cz],
        '-y': [cx, minWy - arrowOffset, cz],
        '+z': [cx, cy, maxWz + arrowOffset],
        '-z': [cx, cy, minWz - arrowOffset]
      };

      for (const [key, pos] of Object.entries(handlePositions)) {
        const handle = this.selectionGizmoHandles?.get(key);
        if (handle) {
          handle.position.set(pos[0], pos[1], pos[2]);
          handle.scale.setScalar(handleScale);
        }
      }

      this.selectionGizmoLineX.geometry.setFromPoints([
        new THREE.Vector3(minWx - arrowOffset, cy, cz),
        new THREE.Vector3(maxWx + arrowOffset, cy, cz)
      ]);
      this.selectionGizmoLineY.geometry.setFromPoints([
        new THREE.Vector3(cx, minWy - arrowOffset, cz),
        new THREE.Vector3(cx, maxWy + arrowOffset, cz)
      ]);
      this.selectionGizmoLineZ.geometry.setFromPoints([
        new THREE.Vector3(cx, cy, minWz - arrowOffset),
        new THREE.Vector3(cx, cy, maxWz + arrowOffset)
      ]);

      this.selectionGizmoOrigin.position.set(cx, cy, cz);
      this.selectionGizmoOrigin.scale.setScalar(handleScale);
    }

    this.selectionAxisGizmo.visible = true;
    this.selectionAxisGizmo.updateMatrixWorld(true);
  }

  highlightSelectionGizmoHandle(activeKey: string | null) {
    if (!this.selectionGizmoMaterials) return;
    const baseColors: Record<string, number> = {
      '+x': 0xff3b30,
      '-x': 0xff3b30,
      '+y': 0x34c759,
      '-y': 0x34c759,
      '+z': 0x248aff,
      '-z': 0x248aff
    };
    for (const [key, mat] of this.selectionGizmoMaterials) {
      const handle = this.selectionGizmoHandles?.get(key);
      if (key === activeKey) {
        mat.color.setHex(0xffea00); // Highlight yellow
        mat.opacity = 1.0;
        if (handle) handle.scale.setScalar(1.25 * (handle.scale.x < 0.8 ? 0.65 : 1.0));
      } else {
        mat.color.setHex(baseColors[key]);
        mat.opacity = 0.95;
        if (handle) handle.scale.setScalar(handle.scale.x > 0.8 ? 1.0 : 0.65);
      }
    }
  }

  clearSelectionAxisGizmo() {
    if (this.selectionAxisGizmo) {
      this.selectionAxisGizmo.visible = false;
      this.selectionAxisGizmo.position.set(0, 0, 0);
      this.selectionAxisGizmo.quaternion.identity();
      this.highlightSelectionGizmoHandle(null);
    }
  }

  raycastSelectionGizmo(raycaster: THREE.Raycaster, pickScale = 1): SelectionGizmoHit | null {
    if (!this.selectionAxisGizmo || !this.selectionAxisGizmo.visible) return null;
    const candidates: THREE.Object3D[] = [];
    if (this.selectionGizmoHandles) {
      for (const handleGroup of this.selectionGizmoHandles.values()) {
        candidates.push(...handleGroup.children);
      }
    }
    const intersects = raycaster.intersectObjects(candidates, false);
    if (intersects.length > 0) {
      const hitObj = intersects[0].object;
      const data = hitObj.userData;
      if (data && data.isGizmoHandle) {
        return {
          handleKey: data.handleKey as string,
          axis: data.axis as 'x' | 'y' | 'z',
          direction: data.direction as 1 | -1,
          point: intersects[0].point,
          distance: intersects[0].distance
        };
      }
    }
    if (!raycaster?.ray) return null;
    const flatOrigin = raycaster.ray.origin;
    const flatDirection = raycaster.ray.direction;
    const eyeBent = bendPointForView(flatOrigin.x, flatOrigin.y, flatOrigin.z, new THREE.Vector3());
    const directionBent = bendDirection(
      flatOrigin.x, flatOrigin.y, flatOrigin.z, flatDirection, new THREE.Vector3()
    );
    return this.raycastSelectionGizmoBent(eyeBent, directionBent, pickScale);
  }

  /**
   * Bent-space counterpart of {@link raycastSelectionGizmo}. The gizmo is
   * rendered bent by the torus shader, so picking it with the flat ray made the
   * small handles miss whenever the selection sat away from the player. Bend the
   * ray and the handle centres the same way the renderer (and the entity pick)
   * do, so the arrows are grabbed exactly where they appear.
   */
  raycastSelectionGizmoBent(origin: THREE.Vector3, direction: THREE.Vector3, pickScale = 1): SelectionGizmoHit | null {
    if (!this.selectionAxisGizmo || !this.selectionAxisGizmo.visible) return null;
    if (!origin || !direction) return null;
    const ray = new THREE.Ray(origin.clone(), direction.clone().normalize());
    const scaleFactor = Math.max(1, Number(pickScale) || 1);
    this.selectionAxisGizmo.updateMatrixWorld(true);
    let best: SelectionGizmoHit | null = null;
    const worldPos = new THREE.Vector3();
    const bentCenter = new THREE.Vector3();
    const hitPoint = new THREE.Vector3();
    const sphere = new THREE.Sphere();
    for (const handleGroup of this.selectionGizmoHandles?.values() || []) {
      handleGroup.updateMatrixWorld(true);
      const pick = handleGroup.children.find(child => child.name?.startsWith('SelectionGizmoPick_')) as THREE.Mesh | undefined;
      if (!pick) continue;
      pick.getWorldPosition(worldPos);
      const pickRadius = pick.geometry instanceof THREE.SphereGeometry
        ? pick.geometry.parameters.radius : SELECTION_GIZMO_PICK_RADIUS;
      const radius = pickRadius * (handleGroup.scale?.x || 1) * scaleFactor;
      bendPointForView(worldPos.x, worldPos.y, worldPos.z, bentCenter);
      sphere.center.copy(bentCenter);
      sphere.radius = radius;
      const hit = ray.intersectSphere(sphere, hitPoint);
      if (!hit) continue;
      const distance = ray.origin.distanceTo(hit);
      if (best && distance >= best.distance) continue;
      const data = handleGroup.userData;
      best = {
        handleKey: data.handleKey as string,
        axis: data.axis as 'x' | 'y' | 'z',
        direction: data.direction as 1 | -1,
        point: hit.clone(),
        distance
      };
    }
    return best;
  }

  setWrenchTether(startPoint: THREE.Vector3 | null, endPoint: THREE.Vector3 | null) {
    if (!this.wrenchTetherLine) {
      const geom = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(),
        new THREE.Vector3()
      ]);
      const mat = new THREE.LineBasicNodeMaterial({
        color: 0x00f0ff,
        transparent: true,
        opacity: 0.85,
        depthTest: false,
        depthWrite: false
      });
      this.wrenchTetherLine = new THREE.Line(geom, mat);
      this.wrenchTetherLine.name = 'WrenchTetherLine';
      this.wrenchTetherLine.renderOrder = 90;
      this.wrenchTetherLine.frustumCulled = false;
      this.wrenchTetherLine.visible = false;
      this.scene.add(this.wrenchTetherLine);
    }
    if (!startPoint || !endPoint) {
      this.wrenchTetherLine.visible = false;
      return;
    }
    const posAttr = this.wrenchTetherLine.geometry.attributes.position as THREE.BufferAttribute;
    posAttr.setXYZ(0, startPoint.x, startPoint.y, startPoint.z);
    posAttr.setXYZ(1, endPoint.x, endPoint.y, endPoint.z);
    posAttr.needsUpdate = true;
    this.wrenchTetherLine.visible = true;
  }


  /**
   * Outline-only selector preview from the first point to the crosshair.
   * The second click confirms the same bounding box.
   */
  setupBoxSelectionPreview() {
    this.boxSelectionGroup = new THREE.Group();
    this.boxSelectionGroup.name = 'BoxSelectionPreview';

    this.boxSelectionEdges = createSelectionOutline(
      new SelectionOutlineGeometry(), createSelectionOutlineMaterial(COMPONENT_OUTLINE_COLORS[0])
    );
    this.boxSelectionEdges.renderOrder = 42;
    this.boxSelectionGroup.add(this.boxSelectionEdges);

    this.boxSelectionGroup.visible = false;
    this.scene.add(this.boxSelectionGroup);
  }

  setBoxSelectionPreview(a: Point3 | null, b: Point3 | null, micro = false, frame: SelectionFrame | null = null) {
    if (!this.boxSelectionGroup) return;
    if (!a || !b) {
      this.boxSelectionGroup.visible = false;
      return;
    }
    (this.boxSelectionEdges.material as THREE.MeshStandardNodeMaterial).color
      .setHex(frame?.color ?? COMPONENT_OUTLINE_COLORS[0]);
    const applyFrame = (center: THREE.Vector3) => {
      this.boxSelectionGroup.scale.set(1, 1, 1);
      if (frame?.object?.localToWorld) {
        frame.object.updateWorldMatrix?.(true, false);
        const pivot = previewVector3(frame.pivot);
        this.boxSelectionGroup.position.copy(
          frame.object.localToWorld(center.clone().sub(pivot))
        );
        frame.object.getWorldQuaternion(this.boxSelectionGroup.quaternion);
      } else {
        this.boxSelectionGroup.position.copy(center);
        this.boxSelectionGroup.quaternion.identity();
      }
    };
    const frameLimits = (divisions: number) => {
      if (!frame?.bounds?.min || !frame?.bounds?.max) return null;
      const min = previewVector3(frame.bounds.min).multiplyScalar(divisions);
      const max = previewVector3(frame.bounds.max).multiplyScalar(divisions);
      if (!Number.isFinite(min.x) || !Number.isFinite(max.x) || min.x > max.x ||
        !Number.isFinite(min.y) || !Number.isFinite(max.y) || min.y > max.y ||
        !Number.isFinite(min.z) || !Number.isFinite(max.z) || min.z > max.z) {
        return null;
      }
      return {
        minX: Math.floor(min.x + 1e-6),
        minY: Math.floor(min.y + 1e-6),
        minZ: Math.floor(min.z + 1e-6),
        maxX: Math.ceil(max.x - 1e-6) - 1,
        maxY: Math.ceil(max.y - 1e-6) - 1,
        maxZ: Math.ceil(max.z - 1e-6) - 1
      };
    };
    const clampCell = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
    if (micro) {
      // Micro mode (Selector Tab): a/b are the meter-space origins of 0.125 m
      // cells, so quantize to micro indices and span whole micro cells.
      let aMx = Math.floor(a.x * MICRO_DIVISIONS + 1e-6);
      let bMx = frame
        ? Math.floor(b.x * MICRO_DIVISIONS + 1e-6)
        : unwrapPeriodicNear(Math.floor(b.x * MICRO_DIVISIONS + 1e-6), aMx, TORUS_SIZE_X * MICRO_DIVISIONS);
      let aMy = Math.floor(a.y * MICRO_DIVISIONS + 1e-6);
      let bMy = Math.floor(b.y * MICRO_DIVISIONS + 1e-6);
      let aMz = Math.floor(a.z * MICRO_DIVISIONS + 1e-6);
      let bMz = frame
        ? Math.floor(b.z * MICRO_DIVISIONS + 1e-6)
        : unwrapPeriodicNear(Math.floor(b.z * MICRO_DIVISIONS + 1e-6), aMz, TORUS_SIZE_Z * MICRO_DIVISIONS);
      const limits = frameLimits(MICRO_DIVISIONS);
      if (limits) {
        aMx = clampCell(aMx, limits.minX, limits.maxX);
        bMx = clampCell(bMx, limits.minX, limits.maxX);
        aMy = clampCell(aMy, limits.minY, limits.maxY);
        bMy = clampCell(bMy, limits.minY, limits.maxY);
        aMz = clampCell(aMz, limits.minZ, limits.maxZ);
        bMz = clampCell(bMz, limits.minZ, limits.maxZ);
      }
      const minMx = Math.min(aMx, bMx);
      const maxMx = Math.max(aMx, bMx);
      const minMy = Math.min(aMy, bMy);
      const maxMy = Math.max(aMy, bMy);
      const minMz = Math.min(aMz, bMz);
      const maxMz = Math.max(aMz, bMz);
      const sx = (maxMx - minMx + 1) * MICRO_SIZE;
      const sy = (maxMy - minMy + 1) * MICRO_SIZE;
      const sz = (maxMz - minMz + 1) * MICRO_SIZE;
      if (!Number.isFinite(sx) || !Number.isFinite(sy) || !Number.isFinite(sz) || sx <= 0 || sy <= 0 || sz <= 0) {
        this.boxSelectionGroup.visible = false;
        return;
      }
      updateSelectionOutlineGeometry(this.boxSelectionEdges, sx, sy, sz);
      applyFrame(new THREE.Vector3(
        minMx * MICRO_SIZE + sx / 2,
        minMy * MICRO_SIZE + sy / 2,
        minMz * MICRO_SIZE + sz / 2
      ));
      this.boxSelectionEdges.scale.set(sx, sy, sz);
      this.boxSelectionGroup.visible = true;
      return;
    }
    // Block alignment rounds corners, adds one cell to the span, and centers on
    // cell centers. This exactly matches updateSelectionHologram, so the preview
    // and confirmed selection have identical geometry.
    let aX = Math.floor(a.x);
    let bX = frame ? Math.floor(b.x) : unwrapPeriodicNear(Math.floor(b.x), aX, TORUS_SIZE_X);
    let aY = Math.floor(a.y);
    let bY = Math.floor(b.y);
    let aZ = Math.floor(a.z);
    let bZ = frame ? Math.floor(b.z) : unwrapPeriodicNear(Math.floor(b.z), aZ, TORUS_SIZE_Z);
    const limits = frameLimits(1);
    if (limits) {
      aX = clampCell(aX, limits.minX, limits.maxX);
      bX = clampCell(bX, limits.minX, limits.maxX);
      aY = clampCell(aY, limits.minY, limits.maxY);
      bY = clampCell(bY, limits.minY, limits.maxY);
      aZ = clampCell(aZ, limits.minZ, limits.maxZ);
      bZ = clampCell(bZ, limits.minZ, limits.maxZ);
    }
    const minX = Math.min(aX, bX), maxX = Math.max(aX, bX);
    const minY = Math.min(aY, bY), maxY = Math.max(aY, bY);
    const minZ = Math.min(aZ, bZ), maxZ = Math.max(aZ, bZ);
    const sx = Math.max(0.001, maxX - minX + 1);
    const sy = Math.max(0.001, maxY - minY + 1);
    const sz = Math.max(0.001, maxZ - minZ + 1);
    if (!Number.isFinite(sx) || !Number.isFinite(sy) || !Number.isFinite(sz) || sx <= 0 || sy <= 0 || sz <= 0) {
      this.boxSelectionGroup.visible = false;
      return;
    }
    updateSelectionOutlineGeometry(this.boxSelectionEdges, sx, sy, sz);
    applyFrame(new THREE.Vector3(
      (minX + maxX + 1) / 2,
      (minY + maxY + 1) / 2,
      (minZ + maxZ + 1) / 2
    ));
    this.boxSelectionEdges.scale.set(sx, sy, sz);
    this.boxSelectionGroup.visible = true;
  }

  clearBoxSelectionPreview() {
    if (this.boxSelectionGroup) this.boxSelectionGroup.visible = false;
  }

  updateSelectionHologram(bounds: CollisionBounds | null, connectedBlocks: Point3[] | null = null, microBlocks: Point3[] | null = null, isMicroShape = false, frame: SelectionFrame | null = null, microBoxBounds: CollisionBounds | null = null) {
    bounds = microBoxBounds ?? bounds;
    const cells = microBlocks ?? connectedBlocks;
    if (!bounds && !cells?.length) {
      this.selectionGroup.visible = false;
      this.selectionHighlight.visible = false;
      this.selectionHighlightStamp = null;
      return;
    }
    this.selectionWireframe.material.color.setHex(frame?.color ?? COMPONENT_OUTLINE_COLORS[0]);

    // The outer guide spans the full region; the orange volume follows the
    // selected shape, including cells that are currently empty.
    let minX = bounds?.minX ?? Infinity, minY = bounds?.minY ?? Infinity, minZ = bounds?.minZ ?? Infinity;
    let maxX = bounds?.maxX ?? -Infinity, maxY = bounds?.maxY ?? -Infinity, maxZ = bounds?.maxZ ?? -Infinity;
    if (!bounds && cells) {
      for (const cell of cells) {
        minX = Math.min(minX, cell.x); minY = Math.min(minY, cell.y); minZ = Math.min(minZ, cell.z);
        maxX = Math.max(maxX, cell.x); maxY = Math.max(maxY, cell.y); maxZ = Math.max(maxZ, cell.z);
      }
    }
    const micro = microBlocks !== null || isMicroShape || microBoxBounds !== null;
    const scale = micro ? MICRO_SIZE : 1;
    const sx = Math.max(0.001, (maxX - minX + 1) * scale);
    const sy = Math.max(0.001, (maxY - minY + 1) * scale);
    const sz = Math.max(0.001, (maxZ - minZ + 1) * scale);
    const center = new THREE.Vector3(
      (minX + maxX + 1) * scale * 0.5,
      (minY + maxY + 1) * scale * 0.5,
      (minZ + maxZ + 1) * scale * 0.5
    );
    updateSelectionOutlineGeometry(this.selectionWireframe, sx, sy, sz);
    this.selectionGroup.scale.set(sx, sy, sz);
    if (frame?.object?.localToWorld) {
      frame.object.updateWorldMatrix?.(true, false);
      this.selectionGroup.position.copy(frame.object.localToWorld(center.sub(previewVector3(frame.pivot))));
      frame.object.getWorldQuaternion(this.selectionGroup.quaternion);
    } else {
      this.selectionGroup.position.copy(center);
      this.selectionGroup.quaternion.identity();
    }
    this.selectionGroup.visible = true;
    const region = { minX, minY, minZ, maxX, maxY, maxZ };
    const volumeBounds = selectionVolumeBounds(region, micro);
    const origin = new THREE.Vector3(volumeBounds.minX, volumeBounds.minY, volumeBounds.minZ);
    if (frame?.object?.localToWorld) {
      this.selectionHighlight.position.copy(frame.object.localToWorld(origin.clone().sub(previewVector3(frame.pivot))));
      frame.object.getWorldQuaternion(this.selectionHighlight.quaternion);
    } else {
      this.selectionHighlight.position.copy(origin);
      this.selectionHighlight.quaternion.identity();
    }
    const selectedCells = microBoxBounds ? null : cells;
    const stamp = [micro, selectedCells, selectedCells?.length, !!microBoxBounds,
      minX, minY, minZ, maxX, maxY, maxZ];
    if (this.selectionHighlightStamp?.length === stamp.length && stamp.every((value, index) => value === this.selectionHighlightStamp![index])) return;
    const boxes = collectSelectionVolumeBoxes(region, selectedCells, micro);
    const geometry = buildSelectionHighlightGeometry(boxes, origin);
    this.selectionHighlight.geometry.dispose();
    this.selectionHighlight.geometry = geometry;
    this.selectionHighlight.visible = boxes.length > 0;
    this.selectionHighlightStamp = stamp;
  }

  onWindowResize() {
    const width = Math.max(1, this.container?.clientWidth || window.innerWidth);
    const height = Math.max(1, this.container?.clientHeight || window.innerHeight);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.applyResolutionScale(this.adaptiveResolution.currentScale, true);
    this.terrainOcclusion?.invalidate();
    this.renderer.setSize(width, height);
  }

  private cappedDevicePixelRatio() {
    return Math.max(0.5, Math.min(window.devicePixelRatio || 1, 2));
  }

  private notifyResolutionScaleChange() {
    this.onResolutionScaleChange?.(this.getResolutionScaleState());
  }

  private applyResolutionScale(scale: number, notify = false) {
    const nextScale = Math.max(MIN_RESOLUTION_SCALE, Math.min(MAX_RESOLUTION_SCALE, Number(scale) || 1));
    const effectivePixelRatio = this.cappedDevicePixelRatio() * nextScale;
    const changed = Math.abs(this.renderer.getPixelRatio() - effectivePixelRatio) > 0.001;
    this.resolutionScale = nextScale;
    if (changed) {
      this.terrainOcclusion?.invalidate();
      this.renderer.setPixelRatio(effectivePixelRatio);
    }
    if (notify && changed) this.notifyResolutionScaleChange();
  }

  setResolutionScale(setting: 'auto' | number) {
    this.renderer.gpuFrameSampler?.reset();
    const scale = this.adaptiveResolution.setSetting(setting);
    this.applyResolutionScale(scale);
    this.notifyResolutionScaleChange();
    return this.getResolutionScaleState();
  }

  getResolutionScaleState() {
    const state = this.adaptiveResolution.getState();
    return {
      ...state,
      nativePixelRatio: this.cappedDevicePixelRatio(),
      effectivePixelRatio: this.renderer.getPixelRatio()
    };
  }

  get splitShadows() { return this.renderer?.splitShadows; }
  setSplitShadowsEnabled(enabled: boolean) {
    this.renderer.splitShadows.enabled = enabled;
    this.applyShadowState();
  }

  setShadowsEnabled(enabled: boolean) {
    this.shadowsEnabled = Boolean(enabled);
    this.applyShadowState();
    return this.shadowsEnabled;
  }

  getShadowsEnabled() {
    return this.shadowsEnabled;
  }

  setLightingQuality(quality: LightingQuality) {
    this.lightingQuality = normalizeLightingQuality(quality);
    if (this.adaptiveResolution) {
      this.adaptiveResolution.setTargetFps(isCinematicQuality(this.lightingQuality) ? 60 : 120);
    }
    this.applyLightingQuality();
    if (this.adaptiveResolution) this.notifyResolutionScaleChange();
    return this.lightingQuality;
  }

  getLightingQuality(): LightingQuality {
    return this.lightingQuality;
  }

  private applyLightingQuality() {
    const preset = LIGHTING_PRESETS[this.lightingQuality];
    const cinematic = isCinematicQuality(this.lightingQuality);
    this.sunLight.color.setHex(preset.sunColor);
    this.sunLight.intensity = preset.sunIntensity;
    this.hemiLight.color.setHex(preset.hemisphereSkyColor);
    this.hemiLight.groundColor.setHex(preset.hemisphereGroundColor);
    this.hemiLight.intensity = preset.hemisphereIntensity;
    this.fillLight.intensity = preset.fillIntensity;
    this.fillLight.visible = preset.fillIntensity > 0;
    const look = this.worldLook ?? DEFAULT_WORLD_LOOK;
    if (look.sunColor !== undefined) this.sunLight.color.setHex(look.sunColor);
    this.sunLight.intensity *= look.sunIntensityScale ?? 1;
    if (look.hemisphereSkyColor !== undefined) this.hemiLight.color.setHex(look.hemisphereSkyColor);
    if (look.hemisphereGroundColor !== undefined) this.hemiLight.groundColor.setHex(look.hemisphereGroundColor);
    const exposure = preset.exposure * (look.exposureScale ?? 1);
    this.renderer.toneMappingExposure = exposure;
    this.renderer.toneMapping = cinematic ? THREE.AgXToneMapping : THREE.ACESFilmicToneMapping;
    if (this.previewRenderer) this.previewRenderer.toneMappingExposure = exposure;
    this.skyDomeUniforms.uGradientStrength.value = preset.skyGradient;
    this.skyDomeUniforms.uSunGlow.value = preset.sunGlow;
    this.skyDomeUniforms.uCinematic.value = cinematic ? 1 : 0;
    // Targets are allocated lazily on the next Ultra frame and released when
    // leaving the preset.
    if (this.cinematicEffects && (!cinematic || !!this.cinematicEffects.distantSun !== !!look.distantShadows
      || !!this.cinematicEffects.casting !== !!look.astraMetal
      || !!this.cinematicEffects.rayTracing !== (this.lightingQuality === 'ultra-rt'))) {
      this.cinematicEffects.dispose();
      this.cinematicEffects = null;
    }
    if (cinematic && this.emissiveBloom) {
      this.emissiveBloom.dispose();
      this.emissiveBloom = null;
    }

    const shadow = this.sunLight.shadow;
    // Low keeps a valid size without allocating a map; the shadow pass is off.
    const mapSize = Math.min(preset.shadowMapSize || 1024, this.renderer.maxTextureSize);
    if (shadow.mapSize.x !== mapSize || shadow.mapSize.y !== mapSize) {
      shadow.mapSize.set(mapSize, mapSize);
      shadow.map?.setSize(mapSize, mapSize);
    }
    const extent = preset.shadowExtent;
    shadow.camera.left = shadow.camera.bottom = -extent;
    shadow.camera.right = shadow.camera.top = extent;
    shadow.camera.far = 80 + extent * 2;
    shadow.camera.updateProjectionMatrix();
    // Keep the receiver offset and filter footprint stable in world units.
    // Reducing the bias with map resolution exposes curved-face self-shadowing.
    shadow.bias = -(cinematic ? 0.12 : 0.075) / (shadow.camera.far - shadow.camera.near);
    shadow.radius = (mapSize / 1024) * (45 / extent);
    shadow.normalBias = cinematic ? 0.05 : 0;
    shadow.needsUpdate = true;
    this.applyShadowState();
  }

  private releaseSunShadowMap() {
    const shadow = this.sunLight?.shadow;
    if (!shadow) return;
    // ShadowNode owns the texture and cached comparison-sampler references.
    // Resizing frees its large allocation without invalidating those references.
    shadow.map?.setSize(1, 1);
  }

  private gpuTiming = false;
  private lastGpuSample = 0;
  private gpuResolutionEnabled = true;
  setGpuResolutionEnabled(enabled: boolean) {
    this.gpuResolutionEnabled = enabled;
    this.renderer.gpuFrameSampler?.reset();
    this.adaptiveResolution.resetTiming();
    this.gpuTiming = false;
  }
  private updateAdaptiveResolution() {
    const visible = typeof document === 'undefined' || document.visibilityState !== 'hidden';
    const now = performance.now(), timer = this.renderer.gpuFrameSampler;
    const canTime = visible && this.gpuResolutionEnabled && this.adaptiveResolution.automatic && timer?.available;
    const gpuMs = canTime ? timer.take() : null;
    if (gpuMs !== null) this.lastGpuSample = now;
    if (!visible) timer?.reset();
    const useGpu = !!canTime && (gpuMs !== null || (this.gpuTiming && now - this.lastGpuSample < 1000));
    if (this.gpuTiming !== useGpu) {
      this.adaptiveResolution.resetTiming();
      this.gpuTiming = useGpu;
    }
    const scale = useGpu ? (gpuMs === null ? this.resolutionScale : this.adaptiveResolution.sampleGpu(now, gpuMs))
      : this.adaptiveResolution.sampleFrame(now, visible);
    if (Math.abs(scale - this.resolutionScale) > 0.001) {
      this.applyResolutionScale(scale, true);
    }
  }

  private applyShadowState() {
    const enabled = this.shadowsEnabled && this.lightingQuality !== 'low';
    // shadowMap.enabled participates in Three's program cache key. Keep the
    // light's castShadow flag stable: clearing it disposes a ShadowNode that
    // cached HDR render objects can still reference when Ultra is re-enabled.
    if (this.sunLight) {
      this.sunLight.castShadow = true;
      this.sunLight.shadow.intensity = enabled ? 1 : 0;
      this.sunLight.shadow.autoUpdate = enabled && !this.shadowCache.enabled;
      this.sunLight.shadow.needsUpdate = enabled;
    }
    this.splitShadows?.invalidate();
    this.shadowCache.invalidate();
    if (!enabled) this.releaseSunShadowMap();
    if (this.renderer.shadowMap.enabled === enabled) return;
    this.renderer.shadowMap.enabled = enabled;
  }

  setupPlayerAvatar() {
    this.playerAvatar = new THREE.Group();
    this.playerAvatarCharacter = null;
    this.playerFirstPersonHand = null;
    this.playerAvatar.visible = false;
    this.scene.add(this.playerAvatar);

    this.playerAvatarReady = loadCuteCharacter(this.playerAppearance.skinUrl, {
      model: this.playerAppearance.skinModel,
      height: 1.8,
      showOverlay: true,
      castShadow: true
    }).then(character => {
      if (!this.playerAvatar) {
        character.dispose();
        return;
      }
      this.playerAvatarCharacter = character;
      this.playerAvatar.add(character.object3d);
      this.playerFirstPersonHand = character.firstPersonHand;
      this.playerFirstPersonHand.visible = !this.playerAvatar.visible;
      this.camera.add(this.playerFirstPersonHand);
      character.updateFirstPersonProjection(this.camera);
      // The model arrives asynchronously, so hook it immediately instead of
      // waiting for the scene's periodic dynamic-material scan.
      hookSceneMaterials(character.object3d);
    }).catch(error => {
      console.error('Failed to load the EntropyDrop player skin:', error);
    });
  }

  setupRemotePlayers() {
    this.remotePlayersGroup = new THREE.Group();
    this.remotePlayersGroup.name = 'RemotePlayers';
    this.remotePlayers = new Map();
    this.scene.add(this.remotePlayersGroup);
  }

  private prepareRemotePlayerCullCamera() {
    remotePlayerCullCamera.copy(this.camera, false);
    remotePlayerCullCamera.position.copy(this.camera.position);
    remotePlayerCullCamera.quaternion.copy(this.camera.quaternion);
    remotePlayerCullCamera.updateMatrixWorld(true);
    applyCameraBend(remotePlayerCullCamera);
  }

  private isRemotePlayerInView(record: RemotePlayerRecord, distance: number) {
    // Keep very near players visible even when only part of their body crosses
    // the edge of the screen. Farther players use a torus-bent center point so
    // ordinary flat-world frustum assumptions cannot hide the wrong player.
    if (distance <= 4) return true;
    bendPointForView(
      record.group.position.x,
      record.group.position.y + 0.9,
      record.group.position.z,
      remotePlayerProjectedPosition,
    );
    remotePlayerProjectedPosition.project(remotePlayerCullCamera);
    return isProjectedPlayerVisible(remotePlayerProjectedPosition);
  }

  private loadRemotePlayerCharacter(record: RemotePlayerRecord, id: string, highDetail: boolean) {
    if (record.loadingSkin) return;
    const token = {};
    const requestedSkinUrl = record.skinUrl;
    const requestedSkinModel = record.skinModel;
    record.loadingSkin = token;

    void loadCuteCharacter(requestedSkinUrl, {
      model: requestedSkinModel,
      height: 1.8,
      showOverlay: highDetail,
      castShadow: highDetail,
      createBillboard: true,
      createFirstPersonHand: false,
    }).then(character => {
      if (
        this.remotePlayers?.get(id) !== record
        || record.loadingSkin !== token
        || record.skinUrl !== requestedSkinUrl
        || record.skinModel !== requestedSkinModel
      ) {
        character.dispose();
        if (record.loadingSkin === token) record.loadingSkin = null;
        return;
      }

      const previousCharacter = record.character;
      record.character = character;
      record.highDetail = highDetail;
      record.loadedSkinUrl = requestedSkinUrl;
      record.loadedSkinModel = requestedSkinModel;
      record.loadingSkin = null;
      record.group.add(character.object3d);
      if (character.billboard) record.group.add(character.billboard);
      hookSceneMaterials(character.object3d);
      if (character.billboard) hookSceneMaterials(character.billboard);
      previousCharacter?.dispose();
      disposeRemotePlayerFallback(record.fallback);
      record.fallback = null;
      this.applyRemotePlayerLod(record, record.lod ?? 'hidden', record.inView ?? false);
    }).catch(err => {
      if (record.loadingSkin === token) record.loadingSkin = null;
      console.warn('Failed to load remote player skin:', err);
    });
  }

  private applyRemotePlayerLod(record: RemotePlayerRecord, lod: RemotePlayerLod, inView: boolean) {
    const shouldRender = lod !== 'hidden' && inView;
    record.group.visible = shouldRender;
    record.lod = lod;
    record.inView = inView;
    if (!shouldRender) return;

    const render3d = lod === 'full' || lod === 'simplified';
    const renderBillboard = lod === 'billboard';
    if (record.fallback) record.fallback.visible = !record.character;
    if (record.nameTag) record.nameTag.visible = true;

    if (!record.character) return;
    record.character.object3d.visible = render3d;
    if (record.character.billboard) {
      record.character.billboard.visible = renderBillboard;
      if (renderBillboard) {
        const cameraDx = wrappedAxisDelta(record.group.position.x, this.camera.position.x, TORUS_SIZE_X);
        const cameraDz = wrappedAxisDelta(record.group.position.z, this.camera.position.z, TORUS_SIZE_Z);
        const worldFacingYaw = Math.atan2(cameraDx, cameraDz);
        record.character.billboard.rotation.y = worldFacingYaw - record.currentYaw;
      }
    }
    record.character.setOverlayVisible(lod === 'full' && record.highDetail);
    record.character.setCastShadow(lod === 'full' && record.highDetail);
  }

  updateRemotePlayers(players: any[], dt = 0.016) {
    if (!this.remotePlayersGroup || !this.remotePlayers) return;

    const seenIds = new Set<string>();
    const now = performance.now();
    this.prepareRemotePlayerCullCamera();

    for (const p of players) {
      if (p.is_self) continue;
      const id = String(p.user_id || p.player_entity_id);
      seenIds.add(id);

      let record = this.remotePlayers.get(id);
      if (!record) {
        const group = new THREE.Group();
        group.name = `RemotePlayer_${id}`;
        group.position.set(p.x, p.y, p.z);
        group.quaternion.setFromAxisAngle(new THREE.Vector3(0, 1, 0), p.yaw || 0);

        const nameTag = createPlayerNameTag(p.username || 'Player');
        group.add(nameTag);
        const fallback = createRemotePlayerFallback();
        group.add(fallback);

        record = {
          id,
          group,
          character: null,
          fallback,
          nameTag,
          targetPosition: new THREE.Vector3(p.x, p.y, p.z),
          targetYaw: p.yaw || 0,
          currentYaw: p.yaw || 0,
          targetPitch: p.pitch || 0,
          currentPitch: p.pitch || 0,
          lastSeen: now,
          lastMotionSample: {
            x: p.x,
            y: p.y,
            z: p.z,
            updatedAt: p.updated_at || null,
          },
          lastMotionSampleAt: now,
          sampleVelocity: new THREE.Vector3(),
          skinUrl: p.skin_url,
          skinModel: p.skin_type || 'strong',
          loadedSkinUrl: null,
          loadedSkinModel: null,
          highDetail: false,
          lod: null,
          inView: false,
          speed: 0,
          loadingSkin: null
        };

        this.remotePlayers.set(id, record);
        this.remotePlayersGroup.add(group);
      } else {
        const nextSample = {
          x: p.x,
          y: p.y,
          z: p.z,
          updatedAt: p.updated_at || null,
        };
        const timestampChanged = nextSample.updatedAt !== record.lastMotionSample.updatedAt;
        const positionChanged = nextSample.x !== record.lastMotionSample.x
          || nextSample.y !== record.lastMotionSample.y
          || nextSample.z !== record.lastMotionSample.z;
        if (timestampChanged || positionChanged) {
          const estimate = estimateRemotePlayerMotion(
            record.lastMotionSample,
            nextSample,
            TORUS_SIZE_X,
            TORUS_SIZE_Z,
            (now - record.lastMotionSampleAt) / 1000,
          );
          if (estimate) {
            record.sampleVelocity.set(estimate.vx, estimate.vy, estimate.vz);
          } else {
            record.sampleVelocity.set(0, 0, 0);
          }
          record.lastMotionSample = nextSample;
          record.lastMotionSampleAt = now;
          record.targetPosition.set(p.x, p.y, p.z);
        }
        record.targetYaw = p.yaw || 0;
        record.targetPitch = p.pitch || 0;
        record.lastSeen = now;
      }
      if (p.skin_url && record.skinUrl !== p.skin_url) {
        record.skinUrl = p.skin_url;
        record.skinModel = p.skin_type || 'strong';
      }

      // Smoothly interpolate position with toroidal wrap
      let dx = wrapX(record.targetPosition.x) - wrapX(record.group.position.x);
      if (dx > TORUS_SIZE_X / 2) dx -= TORUS_SIZE_X;
      else if (dx < -TORUS_SIZE_X / 2) dx += TORUS_SIZE_X;

      let dz = wrapZ(record.targetPosition.z) - wrapZ(record.group.position.z);
      if (dz > TORUS_SIZE_Z / 2) dz -= TORUS_SIZE_Z;
      else if (dz < -TORUS_SIZE_Z / 2) dz += TORUS_SIZE_Z;

      const dy = record.targetPosition.y - record.group.position.y;
      const sampleAgeSeconds = (now - record.lastMotionSampleAt) / 1000;
      const motionFreshness = remoteMotionFreshness(sampleAgeSeconds);
      const motionVx = record.sampleVelocity.x * motionFreshness;
      const motionVy = record.sampleVelocity.y * motionFreshness;
      const motionVz = record.sampleVelocity.z * motionFreshness;
      const sampledSpeed = Math.hypot(motionVx, motionVz);
      record.speed = THREE.MathUtils.damp(record.speed, sampledSpeed, 8, dt);

      const lerpFactor = Math.min(1, dt * 12);
      record.group.position.x = wrapX(record.group.position.x + dx * lerpFactor);
      record.group.position.y = record.group.position.y + dy * lerpFactor;
      record.group.position.z = wrapZ(record.group.position.z + dz * lerpFactor);

      let dyaw = record.targetYaw - record.currentYaw;
      while (dyaw > Math.PI) dyaw -= Math.PI * 2;
      while (dyaw < -Math.PI) dyaw += Math.PI * 2;
      record.currentYaw += dyaw * lerpFactor;
      record.group.quaternion.setFromAxisAngle(new THREE.Vector3(0, 1, 0), record.currentYaw);

      record.currentPitch = THREE.MathUtils.lerp(record.currentPitch ?? 0, record.targetPitch ?? 0, lerpFactor);

      const cameraDx = wrappedAxisDelta(this.camera.position.x, record.group.position.x, TORUS_SIZE_X);
      const cameraDz = wrappedAxisDelta(this.camera.position.z, record.group.position.z, TORUS_SIZE_Z);
      const cameraDy = record.group.position.y + 0.9 - this.camera.position.y;
      const cameraDistance = Math.hypot(cameraDx, cameraDy, cameraDz);
      const lod = resolveRemotePlayerLod(cameraDistance, record.lod);
      const inView = lod !== 'hidden' && this.isRemotePlayerInView(record, cameraDistance);

      const skinChanged = record.loadedSkinUrl !== record.skinUrl
        || record.loadedSkinModel !== record.skinModel;
      const needsHighDetail = lod === 'full' && !record.highDetail;
      if (inView && (!record.character || skinChanged || needsHighDetail)) {
        this.loadRemotePlayerCharacter(record, id, lod === 'full');
      }
      this.applyRemotePlayerLod(record, lod, inView);

      if (record.character && inView && (lod === 'full' || lod === 'simplified')) {
        const forwardX = -Math.sin(record.currentYaw);
        const forwardZ = -Math.cos(record.currentYaw);
        const rightX = Math.cos(record.currentYaw);
        const rightZ = -Math.sin(record.currentYaw);
        const forwardSpeed = motionVx * forwardX + motionVz * forwardZ;
        const sideSpeed = motionVx * rightX + motionVz * rightZ;

        record.character.update(dt, {
          speed: record.speed,
          forwardSpeed,
          sideSpeed,
          verticalSpeed: motionVy,
          lookPitch: record.currentPitch,
          grounded: true,
          flying: false
        });
      }
      if (record.group.visible) record.group.updateMatrixWorld(true);
    }

    // Clean up offline/inactive players (> 15 seconds)
    for (const [id, record] of this.remotePlayers.entries()) {
      if (!seenIds.has(id) && now - record.lastSeen > 15000) {
        if (record.character) record.character.dispose();
        disposeRemotePlayerFallback(record.fallback);
        if (record.nameTag?.material?.map) record.nameTag.material.map.dispose();
        if (record.nameTag?.material) record.nameTag.material.dispose();
        record.group.removeFromParent();
        this.remotePlayers.delete(id);
      }
    }
  }

  setPlayerAvatarVisible(visible: boolean, showFirstPersonHand = !visible) {
    if (this.playerAvatar) {
      this.playerAvatar.visible = !!visible;
    }
    if (this.playerFirstPersonHand) {
      this.playerFirstPersonHand.visible = !!showFirstPersonHand;
    }
  }

  updatePlayerAvatar(playerPos: THREE.Vector3, playerYaw = 0, dt = 0, playerMotion: any = null) {
    if (!this.playerAvatar) return;
    if (this.playerAvatar.visible) {
      // Keep the avatar in logical flat-world coordinates. The same torus shader
      // that bends terrain bends every character vertex and its normals at render time.
      this.playerAvatar.position.copy(playerPos);
      if (playerMotion?.bodyQuaternion?.isQuaternion) {
        this.playerAvatar.quaternion.copy(playerMotion.bodyQuaternion);
      } else {
        this.playerAvatar.quaternion.setFromAxisAngle(new THREE.Vector3(0, 1, 0), playerYaw);
      }
    }
    if (this.playerAvatarCharacter) {
      if (this.playerAvatarCharacter.setHeldTool(playerMotion?.activeTool)) {
        // Newly selected world meshes must receive the torus shader immediately.
        hookSceneMaterials(this.playerAvatarCharacter.object3d);
      }
      const velocity = playerMotion?.velocity;
      const speed = velocity ? Math.hypot(velocity.x, velocity.z) : 0;
      const forwardX = -Math.sin(playerYaw);
      const forwardZ = -Math.cos(playerYaw);
      const rightX = Math.cos(playerYaw);
      const rightZ = -Math.sin(playerYaw);
      this.playerAvatarCharacter.update(dt, {
        speed,
        forwardSpeed: velocity ? velocity.x * forwardX + velocity.z * forwardZ : 0,
        sideSpeed: velocity ? velocity.x * rightX + velocity.z * rightZ : 0,
        verticalSpeed: velocity?.y ?? 0,
        maxSpeed: playerMotion?.maxSpeed,
        grounded: playerMotion?.grounded,
        flying: playerMotion?.flying,
        sprinting: playerMotion?.sprinting,
        seated: playerMotion?.seated,
        lookPitch: playerMotion?.lookPitch,
        toolUseSequence: playerMotion?.toolUseSequence
      });
      this.playerAvatarCharacter.updateFirstPersonProjection(this.camera);
    }
    if (this.playerAvatar.visible) this.playerAvatar.updateMatrixWorld(true);
  }

  update(dt: number, playerPos: THREE.Vector3, playerYaw = 0, playerMotion: any = null) {
    // Update player avatar when in third-person view
    this.updatePlayerAvatar(playerPos, playerYaw, dt, playerMotion);

    // Ultra's lower morning sun creates long shadows and warm grazing light.
    const look = this.worldLook ?? DEFAULT_WORLD_LOOK;
    const sunHour = isCinematicQuality(this.lightingQuality) ? look.ultraSunHour : look.sunHour;
    const sunAngle = ((sunHour - 6) / 24) * Math.PI * 2;
    const sunDist = 80;
    bendPoint(playerPos.x, playerPos.y, playerPos.z, this.bentLightTarget);
    const flatSunDirection = this.bentLightDirection.set(
      Math.cos(sunAngle),
      Math.max(0.1, Math.sin(sunAngle)),
      look.sunSide
    ).normalize();
    bendDirection(playerPos.x, playerPos.y, playerPos.z, flatSunDirection, this.bentLightDirection);

    // Lights are not vertices and therefore are not affected by the torus shader.
    // Put the directional light directly in bent space so lighting and shadows
    // follow the local surface instead of pointing at a stale flat-world target.
    this.sunLight.target.position.copy(this.bentLightTarget);
    this.sunLight.position.copy(this.bentLightTarget).addScaledVector(this.bentLightDirection, sunDist);
    // Snap in the shadow camera's own basis (its up is the bent surface up).
    bendDirection(playerPos.x, playerPos.y, playerPos.z, this.bentSurfaceUp.set(0, 1, 0), this.bentSurfaceUp);
    snapShadowToTexels(this.sunLight, this.bentSurfaceUp, this.sunLight.shadow.camera.right,
      this.sunLight.shadow.mapSize.x);
    this.sunLight.target.updateMatrixWorld();

    // Hemisphere and bounce lighting must follow the same local surface as
    // the sun; global +Y points sideways on parts of the sphere/ring.
    this.bentSurfaceUp.set(0, 1, 0);
    bendDirection(playerPos.x, playerPos.y, playerPos.z, this.bentSurfaceUp, this.bentSurfaceUp);
    this.hemiLight.position.copy(this.bentSurfaceUp);
    this.skyDomeUniforms.uSurfaceUp.value.copy(this.bentSurfaceUp);
    const east = this.skyDomeUniforms.uEast.value.set(1, 0, 0);
    const north = this.skyDomeUniforms.uNorth.value.set(0, 0, 1);
    bendDirection(playerPos.x, playerPos.y, playerPos.z, east, east);
    bendDirection(playerPos.x, playerPos.y, playerPos.z, north, north);
    this.skyDomeUniforms.uTime.value += Math.min(Math.max(dt, 0), 0.1);
    const metalEnvIntensity = isCinematicQuality(this.lightingQuality) ? 1.15 : this.lightingQuality === 'high' ? 1.05 : 0.95;
    setVoxelMetalLighting(
      this.bentSurfaceUp,
      this.bentLightDirection,
      metalEnvIntensity * (look.metalSkyScale ?? 1),
      east,
      north,
      this.skyDomeUniforms.uTime.value,
    );
    this.sunLight.shadow.camera.up.copy(this.bentSurfaceUp);
    this.bentFillDirection.set(-0.6, 0.5, -0.65).normalize();
    bendDirection(playerPos.x, playerPos.y, playerPos.z, this.bentFillDirection, this.bentFillDirection);
    this.fillLight.target.position.copy(this.bentLightTarget);
    this.fillLight.position.copy(this.bentLightTarget).addScaledVector(this.bentFillDirection, sunDist);
    this.fillLight.target.updateMatrixWorld();

    // Fixed daylight fog. The sky dome renders the background gradient; keep
    // its base and the fog color identical so far terrain fades into the sky.
    this.scene.fog?.color.copy(this.skyColorDay);
    if (this.scene.background instanceof THREE.Color) {
      this.scene.background.copy(this.skyColorDay);
    }
    this.skyDomeUniforms.uSkyColor.value.copy(this.skyColorDay);

  }

  private terrainOcclusion?: TerrainOcclusion;
  setTerrainOcclusionEnabled(enabled: boolean) {
    this.terrainOcclusion?.invalidate();
    this.world?.distantSurface?.voxels.setOcclusion(null);
    this.terrainOcclusion = enabled ? new TerrainOcclusion() : undefined;
  }

  setWorld(world: World | null) {
    if (this.terrainOcclusion) {
      this.terrainOcclusion.invalidate();
      this.world?.distantSurface?.voxels.setOcclusion(null);
    }
    if (this.world !== world) {
      this.lake?.dispose();
      this.lake = null;
      if (world?.terrainGen?.version === TERRAIN_GENERATOR_ASTRA) {
        this.lake = new LakeSurface(world.terrainGen.seed);
        this.scene.add(this.lake.mesh);
        hookSceneMaterials(this.lake.mesh);
      }
    }
    this.world = world;
    this.applyWorldLook(worldLookFor(world?.terrainGen?.version));
    if (!world) this.unloadedChunkPlaceholders?.sync(null, this.camera, 0);
    // Enable only with the adapter that preserves opaque ordering and replay statistics.
    world?.distantSurface?.voxels.setCommandCachingEnabled(this.renderer.terrainCommandCaching);
    world?.distantSurface?.voxels.setMergedBuffersEnabled(this.renderer.terrainMergedBuffers);
  }

  /** Sky, clouds, haze, sun and grade for the current world (other worlds keep the defaults). */
  applyWorldLook(look: Readonly<WorldLook>) {
    this.worldLook = look;
    this.skyColorDay.setHex(look.skyColor);
    if (this.scene.fog instanceof THREE.FogExp2) {
      this.scene.fog.color.copy(this.skyColorDay);
      this.scene.fog.density = look.fogDensity;
    }
    const sky = this.skyDomeUniforms;
    sky.uSkyColor.value.copy(this.skyColorDay);
    sky.uHoleColor.value.setHex(look.holeColor);
    sky.uLimbColor.value.setHex(look.limbColor);
    sky.uStyled.value = look.cloudBanks ? 2 : look.styledSky ? 1 : 0;
    sky.uZenith.value.set(...look.zenith);
    sky.uHorizon.value.set(...look.horizon);
    sky.uCloudCover.value = look.cloudCover;
    sky.uCloudScale.value = look.cloudScale;
    this.renderer.setClearColor(this.skyColorDay, 1);
    setVoxelGlassSky(look.glassReflectivity, look.zenith, look.horizon);
    this.applyLightingQuality();
  }

  private renderWorld() {
    const look = this.worldLook ?? DEFAULT_WORLD_LOOK;
    const cinematic = isCinematicQuality(this.lightingQuality);
    this.lake?.update(this.renderer, this.scene, this.camera, this.skyDome, this.lightingQuality,
      this.bentLightDirection, this.bentSurfaceUp, this.skyDomeUniforms.uTime.value);
    if (cinematic) {
      this.cinematicEffects ??= new CinematicEffects(this.lightingQuality === 'ultra-rt', this.worldLook);
      this.cinematicEffects.setAtmosphere?.(look);
      this.cinematicEffects.distantSun?.update(this.renderer, this.scene, this.camera, this.bentLightDirection,
        this.bentSurfaceUp, this.skyDome, this.lake?.mesh, this.shadowsEnabled);
      this.cinematicEffects.rayTracing?.update(this.world, this.flatCameraPosition, this.flatCameraQuaternion,
        this.camera, this.bentLightDirection, this.shadowsEnabled);
      // The HDR atmosphere pass owns distance haze.
      // Stacking material fog on top bleaches the kilometre-scale opposite ring.
      // Keep the fog object/program intact and restore it for non-HDR rendering.
      const fog = this.scene.fog instanceof THREE.FogExp2 ? this.scene.fog : null;
      const density = fog?.density ?? 0;
      try {
        if (fog) fog.density = 0;
        this.cinematicEffects.render(this.renderer, this.scene, this.camera,
          this.bentLightDirection, this.bentSurfaceUp);
      } finally {
        if (fog) fog.density = density;
      }
    } else {
      this.emissiveBloom ??= new EmissiveBloom(this.renderer, this.sceneMsaaSamples ?? 4);
      this.emissiveBloom.saturation.value = look.saturation;
      this.emissiveBloom.render(this.scene, this.camera, this.lightingQuality !== 'low');
    }
  }

  /** Animate hierarchy links, or connect a pending component pivot to its future parent. */
  setComponentHierarchyLinks(entity: Contraption | null, nodeId?: string,
    { animateChildren = false, previewPivot, seconds = performance.now() / 1000 }:
    { animateChildren?: boolean; previewPivot?: THREE.Vector3; seconds?: number } = {}) {
    for (const link of this.componentChildLinks || []) link.group.visible = false;
    const focused = entity?.getEntityNode(nodeId ?? entity.rootComponentId);
    if (!entity || !focused || (!previewPivot && !focused.parentId && !focused.children.size)) {
      if (this.componentHierarchyLinks) this.componentHierarchyLinks.lines.visible = false;
      if (this.componentParentLink) this.componentParentLink.group.visible = false;
      return;
    }
    const pivot = previewPivot || focused.group.getWorldPosition(new THREE.Vector3());
    const entries: PivotLinkEndpoints[] = [];
    const parent = previewPivot ? focused : focused.parentId ? entity.getEntityNode(focused.parentId) : null;
    if (parent && this.camera) {
      if (!this.componentParentLink) {
        this.componentParentLink = new DecorationOwnershipLink();
        this.componentParentLink.group.name = 'ComponentParentLink';
        this.scene.add(this.componentParentLink.group);
      }
      this.componentParentLink.setEndpoints(pivot, parent.group.getWorldPosition(new THREE.Vector3()),
        this.camera, transformGizmoSize(pivot, this.camera.position), seconds);
    } else if (this.componentParentLink) this.componentParentLink.group.visible = false;
    for (const childId of previewPivot ? [] : focused.children) {
      const child = entity.getEntityNode(childId);
      if (child) entries.push({ start: child.group.getWorldPosition(new THREE.Vector3()), end: pivot });
    }
    if (animateChildren && this.camera) {
      this.componentHierarchyLinks?.setLinks([]);
      const childLinks = this.componentChildLinks ||= [];
      entries.forEach((entry, index) => {
        let link = childLinks[index];
        if (!link) {
          link = new DecorationOwnershipLink();
          link.group.name = 'ComponentChildLink';
          childLinks.push(link);
          this.scene.add(link.group);
        }
        link.setEndpoints(entry.start, entry.end, this.camera,
          transformGizmoSize(entry.start, this.camera.position), seconds);
      });
    } else {
      if (!this.componentHierarchyLinks && entries.length) {
        this.componentHierarchyLinks = new PivotLinks('ComponentHierarchyLinks');
        this.scene.add(this.componentHierarchyLinks.lines);
      }
      this.componentHierarchyLinks?.setLinks(entries);
    }
  }

  private renderWorldForScreenshot() {
    const overlays: Array<THREE.Object3D | null | undefined> = [
      this.playerAvatar,
      this.playerFirstPersonHand,
      this.cursorMesh,
      this.microCarveGroup,
      this.microCarveFocusCell,
      this.focusBlockGuide,
      this.boxSelectionGroup,
      this.wrenchTetherLine,
      this.wrenchPivotGizmo,
      this.modelingGizmo,
      this.textCreationGizmo,
      this.hammerPlacementGizmo,
      this.modelingOwnershipLink,
      this.componentHierarchyLinks?.lines,
      this.componentParentLink?.group,
      ...(this.componentChildLinks || []).map(link => link.group),
      this.modelingPreview,
      this.selectionAxisGizmo,
      this.inventoryPlacementGroup,
      this.selectionGroup,
      this.selectionHighlight,
      this.previewForceArrow,
      this.unloadedChunkPlaceholders?.group,
    ];
    for (const record of this.remotePlayers?.values() ?? []) overlays.push(record.nameTag);
    const visibility = overlays.map(object => object?.visible);
    try {
      for (const object of overlays) if (object) object.visible = false;
      this.renderWorld();
    } finally {
      overlays.forEach((object, index) => {
        if (object) object.visible = visibility[index]!;
      });
    }
  }

  /** Capture the active camera's rendered world without DOM HUD or scene helpers. */
  captureCleanScreenshotPng(): string {
    const canvas = this.renderer.domElement;
    if (!canvas.width || !canvas.height) throw new Error('The scene is not ready.');
    this.render(true);
    // Capture in the same task as rendering, before the browser presents and
    // replaces the current WebGPU canvas texture.
    const png = canvas.toDataURL('image/png');
    if (!png.startsWith('data:image/png;base64,')) throw new Error('Could not capture the scene.');
    return png;
  }

  /** Loading work must not lower the user's automatic resolution. */
  prepareInitialTerrainFrame(playerPosition: THREE.Vector3, playerYaw: number) {
    this.update(0, playerPosition, playerYaw);
    this.render(false, true);
  }

  private currentPipelineKey() {
    return `${this.lightingQuality}:${this.renderer?.shadowMap?.enabled ? 1 : 0}`;
  }

  async prepareInitialTerrainPipelines() {
    if (!this.world) return;
    hookSceneMaterials(this.scene);
    const roots: THREE.Object3D[] = [];
    for (const chunk of this.world.chunks.values()) if (chunk.mesh) roots.push(chunk.mesh);
    for (const mesh of this.world.microVoxels.renderMeshes.values()) roots.push(mesh);
    if (this.world.distantSurface.isEnabled()) {
      roots.push(this.world.distantSurface.mesh, this.world.distantSurface.sideMesh);
    }
    // Match the color/depth attachments used for gameplay, including HDR effects.
    if (isCinematicQuality(this.lightingQuality)) {
      this.cinematicEffects ??= new CinematicEffects(this.lightingQuality === 'ultra-rt', this.worldLook);
    } else {
      this.emissiveBloom ??= new EmissiveBloom(this.renderer, this.sceneMsaaSamples ?? 4);
    }
    const target = this.cinematicEffects?.sceneTarget ?? this.emissiveBloom?.sceneTarget ?? null;
    await warmTerrainPipelines(this.renderer, this.scene, this.camera, roots, target);
    this.warmTransientTerrainPrograms();
    this.warmedPipelineKey = this.currentPipelineKey();
  }

  /** Programs first needed mid-movement: the faded/far variants of near
   * terrain and the materials far tiles draw with while they change detail.
   * Draw each once behind the entry gate instead of compiling them in play. */
  private warmTransientTerrainPrograms() {
    if (!this.world) return;
    const handoff = this.world.distantSurface.handoff;
    const far = this.world.distantSurface.isEnabled();
    const detail = far ? createDetailWarmupDraw(this.world.microVoxels.renderMaterials[0]) : null;
    const endFarWarmup = far ? this.world.distantSurface.voxels.beginProgramWarmup() : null;
    try {
      if (detail) this.scene.add(detail);
      for (const variant of ['masked', 'farMasked', 'farOpaque'] as const) {
        handoff.forceVariant(variant);
        if (detail) handoff.hook(detail);
        this.render(false, true);
      }
    } finally {
      handoff.forceVariant(null);
      detail?.removeFromParent();
      detail?.geometry.dispose();
      endFarWarmup?.();
    }
    // Restore the classified materials before the next presented frame.
    this.render(false, true);
  }

  /** Hidden third-person skin/tool pipelines must be ready before the first F3. */
  async preparePlayerPipelines() {
    await this.ready;
    await this.playerAvatarReady;
    if (!this.playerAvatarCharacter) return;
    this.playerAvatarCharacter.prepareHeldTools();
    hookSceneMaterials(this.playerAvatarCharacter.object3d);
    // Initialize the real render attachments, including Ultra's HDR target.
    this.render(false, true);
    const roots = [this.playerAvatar];
    if (this.playerFirstPersonHand) roots.push(this.playerFirstPersonHand);
    const target = this.cinematicEffects?.sceneTarget ?? this.emissiveBloom?.sceneTarget ?? null;
    await warmTerrainPipelines(this.renderer, this.scene, this.camera, roots, target, () => this.render(false, true));
    await (this.renderer.backend as any).device.queue.onSubmittedWorkDone();
    this.render(false, true);
  }

  getPerformanceBenchmarkContext(): GpuBenchmarkContext {
    const backend = (this.renderer as any)?.backend;
    return {
      device: backend?.device,
      adapter: backend?.adapter,
      maxTextureSize: this.renderer?.maxTextureSize,
      setBenchmarkPaused: (paused: boolean) => {
        this.benchmarkPaused = Boolean(paused);
      },
    };
  }

  render(cleanScreenshot = false, preparingTerrain = false) {
    if (!cleanScreenshot && !preparingTerrain && this.benchmarkPaused) return;
    if (!preparingTerrain) this.updateAdaptiveResolution();
    const finishTiming = !preparingTerrain && !cleanScreenshot && this.gpuResolutionEnabled
      && this.adaptiveResolution?.automatic && (typeof document === 'undefined' || document.visibilityState !== 'hidden')
      ? this.renderer.gpuFrameSampler?.begin(this.renderer.backend) : undefined;
    this.shadowDecisionPending = true;
    try {
      this.renderFrame(cleanScreenshot);
    } finally {
      this.shadowDecisionPending = false;
      finishTiming?.();
    }
  }

  /** Decide once per presented frame whether the sun shadow map is redrawn. */
  private decideShadowUpdate(camera: THREE.Camera) {
    if (!this.shadowDecisionPending || !this.sunLight || camera === this.sunLight.shadow.camera
      || camera === this.lake?.mirror || camera === this.cinematicEffects?.distantSun?.camera) return;
    this.shadowDecisionPending = false;
    const shadow = this.sunLight.shadow;
    if (!this.renderer.shadowMap.enabled || !this.shadowCache.enabled || shadow.autoUpdate) return;
    const fastFlight = (this.fastShadowMotionFrames ?? 0) >= 3;
    if (fastFlight && !shadow.needsUpdate && this.shadowCache.stats.rendered > 0 && this.shadowThrottleRemaining > 0) {
      this.shadowThrottleRemaining--;
      return;
    }
    const extras = this.shadowCacheExtras ??= [0, 0, 0];
    extras[0] = getWorldProjectionRevision();
    extras[1] = fastFlight
      ? ((Math.floor(this.flatCameraPosition.x / 4) * 513) ^ Math.floor(this.flatCameraPosition.z / 4))
      : getTorusViewCorrectionRevision();
    extras[2] = this.world?.distantSurface?.handoff?.texture.version ?? -1;
    if (this.splitShadows?.enabled) {
      this.splitShadows.prepare(this.sunLight, extras[0], getTorusViewCorrectionRevision(), extras[2]);
    }
    if (this.shadowCache.needsRender(this.scene, shadow, this.sunLight, extras)) {
      shadow.needsUpdate = true;
      this.shadowThrottleRemaining = fastFlight ? 2 : 0;
    }
  }

  private renderFrame(cleanScreenshot: boolean) {
    if (!this.world) {
      if (cleanScreenshot) this.renderWorldForScreenshot();
      else {
        this.renderWorld();
        this.renderEntityPreviewIfDue();
      }
      return;
    }

    // Dynamic entities and editor helpers can introduce materials at runtime.
    // Scan every 16 frames rather than traversing the entire scene graph every frame;
    // WeakSet de-duplication still keeps shader setup one-time per material.
    if (this.materialScanCountdown <= 0) {
      hookSceneMaterials(this.scene);
      this.materialScanCountdown = 15;
    } else {
      this.materialScanCountdown--;
    }

    // Rendering must never mutate the logical FPS camera. Previously the bent
    // quaternion survived into the next frame and was bent again, producing a
    // three-state terrain/sky flicker and incorrect raycasts.
    this.flatCameraPosition.copy(this.camera.position);
    this.flatCameraQuaternion.copy(this.camera.quaternion);
    const frameNow = performance.now();
    if (this.lastShadowCamera && Number.isFinite(this.lastShadowCamera.x)) {
      const dt = (frameNow - this.lastShadowCameraTime) * 0.001;
      if (dt >= 0.002 && dt <= 0.25) {
        let dx = Math.abs(this.flatCameraPosition.x - this.lastShadowCamera.x);
        if (dx > 8192) dx = 16384 - dx;
        let dz = Math.abs(this.flatCameraPosition.z - this.lastShadowCamera.z);
        if (dz > 1024) dz = 2048 - dz;
        const dy = this.flatCameraPosition.y - this.lastShadowCamera.y;
        const speed = Math.hypot(dx, dy, dz) / dt;
        if (speed <= 500) {
          this.smoothedCameraSpeed = this.smoothedCameraSpeed * 0.8 + speed * 0.2;
          this.fastShadowMotionFrames = this.smoothedCameraSpeed > 15 ? Math.min(10, this.fastShadowMotionFrames + 1) : 0;
        } else {
          this.smoothedCameraSpeed = 0;
          this.fastShadowMotionFrames = 0;
        }
      } else if (dt > 0.25) {
        this.smoothedCameraSpeed = 0;
        this.fastShadowMotionFrames = 0;
      }
    }
    if (this.lastShadowCamera) {
      this.lastShadowCamera.copy(this.flatCameraPosition);
      this.lastShadowCameraTime = frameNow;
    }
    try {
      setTorusViewCorrection(this.flatCameraPosition, this.world?.terrainGen?.version === TERRAIN_GENERATOR_ASTRA);
      applyCameraBend(this.camera);
      cullChunks(this.camera, this.world, (this.renderer.shadowMap?.enabled ?? true) || this.nearFrustumCullingEnabled === false,
        this.nearFrustumCullingEnabled && this.renderer.terrainCommandCaching);
      if (this.terrainOcclusion) {
        const target = isCinematicQuality(this.lightingQuality) ? undefined : this.emissiveBloom?.sceneTarget;
        this.world.distantSurface.voxels.setOcclusion(this.terrainOcclusion.update(this.renderer, this.world, this.camera, target));
      }
      // Auto resolution responds to GPU pressure while turning. It must not
      // lower terrain LOD and then refine it again when the camera stops.
      // Keep a stable CSS reference on tall/Retina windows. Ultra extends
      // the coarse transitions independently of render scale and head turns.
      this.world.distantSurface?.updateView(this.camera,
        Math.min(720, this.renderer.domElement.clientHeight || this.renderer.domElement.height),
        isCinematicQuality(this.lightingQuality), /* handoffsAdvanced by cullChunks */ true);
      if (!cleanScreenshot) {
        this.unloadedChunkPlaceholders?.sync(this.world, this.camera, this.skyDomeUniforms?.uTime?.value ?? 0);
      }
      this.updateSkyDome(this.camera.position);
      // Overlays use the same bent camera and interpolated component transforms
      // as this world pass, not the flat simulation pose or the editor preview.
      for (const listener of this.worldOverlayListeners || []) listener(this.camera);
      if (cleanScreenshot) this.renderWorldForScreenshot();
      else this.renderWorld();
    } finally {
      this.camera.position.copy(this.flatCameraPosition);
      this.camera.quaternion.copy(this.flatCameraQuaternion);
      this.camera.updateMatrixWorld(true);
    }
    if (!cleanScreenshot && this.warmedPipelineKey && this.warmedPipelineKey !== this.currentPipelineKey()
      && !this.pipelineWarmupInFlight) {
      // Warm transient handoff variants synchronously after the new HDR target
      // is active, avoiding concurrent compileAsync mutations during rAF.
      this.warmedPipelineKey = this.currentPipelineKey();
      this.pipelineWarmupInFlight = true;
      try {
        this.warmTransientTerrainPrograms();
      } catch { /* ignore warmup failures during teardown */ }
      finally {
        this.pipelineWarmupInFlight = false;
      }
    }
    if (!cleanScreenshot) this.renderEntityPreviewIfDue();
  }
}
