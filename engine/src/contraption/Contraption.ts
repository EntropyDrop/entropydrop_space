import { normalizeColor } from '../voxel/BlockTypes.ts';
import { EntityOutputBuffer, entityMessageText, type EntityOutputKind } from './EntityOutput.ts';
import type { ScriptInputState, ScriptRuntimeContext, ScriptRuntimeResult, ScriptCommand, ScriptContact, EntityMessage, ScriptClickedBlock } from '../scripting/ScriptProtocol.ts';
import { normalizeClickedBlock } from '../scripting/ClickedBlock.ts';
import type { InventoryInput } from '../storage/InventoryTypes.ts';
import { createComponentScriptApi, type ComponentScriptApi } from './ComponentScriptApi.ts';
import { asVector3, asQuaternion, isFiniteVector3Array, isMicroOffset, normalizeSeats, readRecord } from './EntityInput.ts';
import type { RuntimeChild, RuntimeConstraint, ChildDefinitionInput, ConstraintInput, ContraptionOptions, ContraptionScene, VoxelEditOptions, RuntimeVoxel, CollisionEntry, CollisionSamplePoint, EntityNode, EntityRigidBody } from './EntityTypes.ts';
export type { EntityNode, EntityRigidBody } from './EntityTypes.ts';
import { createVoxelMesh, buildNodeChunkMeshes, updateNodeChunkMeshes, visibleVoxelFaceQuads } from './EntityVoxelMeshes.ts';
import { isValidComponentId, isValidConstraintId } from './PortableIds.ts';
export { isValidPortableId, isValidComponentId, isValidConstraintId } from './PortableIds.ts';
import { MICRO_DIVISIONS, MICRO_SIZE } from '../voxel/MicroGrid.ts';
import * as THREE from 'three/webgpu';
import { SelectionOutlineGeometry, createSelectionOutlineMaterial, createSelectionOutline } from '../render/SelectionOutline.ts';
import { buildSelectionHighlightGeometry, createSelectionHighlightMaterial } from '../render/SelectionHighlight.ts';
import { COMPONENT_OUTLINE_COLORS, componentOutlineColor, componentOutlineDepth } from '../render/ComponentOutlineColors.ts';
import { normalizeInventoryName } from '../storage/InventoryName.ts';
import { normalizeDecorations, offsetDecorations, patchDecoration, freezeDecorationSnapshot, type DecorationDefinition } from './Decorations.ts';
import { createDecorationGroup, raycastDecorationGroup, editDecorationGroup,
  captureDecorationTransforms, interpolateDecorationTransforms, restoreDecorationTransforms } from './DecorationMeshes.ts';
import { BlockTypes, DEFAULT_BLOCK_COLOR } from '../voxel/BlockTypes.ts';
import {
  normalizeVoxelMaterialId,
  VoxelMaterialIds
} from '../voxel/VoxelMaterials.ts';
import { ActionDomain, executeBasicAction, executeBasicActionInput, executeUnknownBasicAction } from '../actions/BasicActions.ts';
import {
  bendPoint,
  bendPointForView,
  computeBentBoundsSphere,
  hookSceneMaterials,
  projectBentSphereForView,
  TORUS_GREF,
  TORUS_K_PHI,
  TORUS_MAX_RHO,
  TORUS_R,
  TORUS_RHO,
  torusTubeAngle,
  TORUS_SIZE_X,
  TORUS_SIZE_Z
} from '../torus/TorusWorld.ts';
import {
  EntityScriptRuntimeClient,
  remapEntityScriptChildIds,
  validateEntityScriptSyntax
} from '../scripting/EntityScriptRuntime.ts';
import { PLAYER_MASS_KG } from '../physics/PlayerPhysics.ts';
import { buildEntityVoxelIndexes, transformVoxelBounds, ChunkedVoxelIndex, type IndexedVoxel } from '../physics/EntityVoxelIndex.ts';
import { collisionShapeSpans, collisionBoundsOverlap, type CollisionBounds, mergeCollisionCells, type CollisionBox, CollisionBoxIndex } from '../physics/CollisionGeometry.ts';
import { decorationColumnBudget, isRotatedDecoration, splitCollisionBoxes, voxelizeDecoration } from '../physics/DecorationCollision.ts';
import { createCollisionSampleTemplate, type CollisionSampleTemplate } from '../physics/CollisionSamples.ts';
import { getTerrainKernels } from '../wasm/TerrainKernels.ts';
export * from '../constants/SpaceConstants.ts';
import {
  MAX_BODY_VECTOR_COMPONENT,
  SCRIPT_STATE_LIMIT_BYTES,
  MAX_ENTITY_HIERARCHY_DEPTH,
  MAX_ENTITY_BLOCKS,
  MAX_ENTITY_CONSTRAINTS,
  MAX_ENTITY_TOTAL_SCRIPT_BYTES,
  MAX_ENTITY_BOUNDS,
  MAX_ENTITY_COMPONENTS,
  MAX_ENTITY_DECORATIONS,
  MAX_COMPONENT_ID_LENGTH
} from '../constants/SpaceConstants.ts';

// Must match createVoxelMesh(): the GPU bends these exact face vertices before
// rasterization, so bent-space picking intersects the same two triangles shown
// under the crosshair instead of approximating them in one flat tangent frame.
const COLLISION_RAYCAST_FACES = [
  { normal: [0, 1, 0], quad: [[0, 1, 1], [1, 1, 1], [1, 1, 0], [0, 1, 0]] },
  { normal: [0, -1, 0], quad: [[0, 0, 0], [1, 0, 0], [1, 0, 1], [0, 0, 1]] },
  { normal: [0, 0, -1], quad: [[1, 1, 0], [1, 0, 0], [0, 0, 0], [0, 1, 0]] },
  { normal: [0, 0, 1], quad: [[0, 1, 1], [0, 0, 1], [1, 0, 1], [1, 1, 1]] },
  { normal: [-1, 0, 0], quad: [[0, 1, 0], [0, 0, 0], [0, 0, 1], [0, 1, 1]] },
  { normal: [1, 0, 0], quad: [[1, 1, 1], [1, 0, 1], [1, 0, 0], [1, 1, 0]] }
];

function intersectCollisionTriangleInclusive(ray: THREE.Ray, a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3, point: THREE.Vector3, barycentric: THREE.Vector3) {
  const plane = new THREE.Plane().setFromCoplanarPoints(a, b, c);
  if (!ray.intersectPlane(plane, point)) return false;
  THREE.Triangle.getBarycoord(point, a, b, c, barycentric);
  const epsilon = 1e-5;
  return barycentric.x >= -epsilon
    && barycentric.y >= -epsilon
    && barycentric.z >= -epsilon;
}

function collisionCellKey(block: RuntimeVoxel): string {
  return `${Math.floor(block.localX + 1e-6)},${Math.floor(block.localY + 1e-6)},${Math.floor(block.localZ + 1e-6)}`;
}

function scriptEditResult(field: 'placed' | 'removed', count: number, reason: string) {
  return Object.freeze({
    ok: count > 0,
    [field]: count,
    reason
  });
}

const SLOW_SCRIPT_THRESHOLD_MS = 50;
const SLOW_SCRIPT_CONSECUTIVE_LIMIT = 3;
const DEFAULT_BLOCK_MASS_KG = 10;
const MIN_BODY_MASS_KG = 0.1;
// This is deliberately independent from the legacy ctx.limits control budget.
// Component bodies may exceed that gameplay budget, but still need a finite
// safety ceiling so repeated untrusted script calls cannot poison physics with
// Infinity/NaN. The ceiling remains three orders of magnitude above the
// largest force used by the built-in controllers and tests.
const COMPILED_SCRIPT_SENTINEL = function compiledEntityScript(_self: unknown, _ctx: unknown) { };

function installedIdCandidate(value: unknown, fallback: string): string {
  const normalized = String(value || '')
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return (normalized || fallback).slice(0, MAX_COMPONENT_ID_LENGTH);
}

function installedComponentIdBase(value: unknown, fallback = 'component'): string {
  const candidate = installedIdCandidate(value, fallback);
  return !isValidComponentId(candidate) ? fallback : candidate;
}

function uniqueInstalledComponentId(preferred: string, reserved: Set<string>): string {
  const cleanPreferred = installedComponentIdBase(preferred);
  let candidate = cleanPreferred;
  let suffix = 2;
  while (reserved.has(candidate) || !isValidComponentId(candidate)) {
    const tail = `_${suffix++}`;
    candidate = `${cleanPreferred.slice(0, MAX_COMPONENT_ID_LENGTH - tail.length)}${tail}`;
  }
  reserved.add(candidate);
  return candidate;
}

function uniqueInstalledConstraintId(preferred: string, reserved: Set<string>): string {
  const cleanPreferred = installedIdCandidate(preferred, 'constraint');
  const base = isValidConstraintId(cleanPreferred) ? cleanPreferred : 'constraint';
  let candidate = base;
  let suffix = 2;
  while (reserved.has(candidate) || !isValidConstraintId(candidate)) {
    const tail = `_${suffix++}`;
    candidate = `${base.slice(0, MAX_COMPONENT_ID_LENGTH - tail.length)}${tail}`;
  }
  reserved.add(candidate);
  return candidate;
}

function boundedBodyVector(value: unknown): THREE.Vector3 | null {
  if (!Array.isArray(value) || value.length < 3) return null;
  const components = value.slice(0, 3).map(Number);
  if (components.some(component => !Number.isFinite(component)
    || Math.abs(component) > MAX_BODY_VECTOR_COMPONENT)) return null;
  return new THREE.Vector3(components[0], components[1], components[2]);
}

const SCRIPT_COMPONENT_COMMANDS = new Set([
  'applyThrust', 'applyLocalThrust', 'setLocalPosition', 'setLocalRotation', 'setLocalEuler', 'setLocalSpin', 'setPivot',
  'applyForce', 'applyLocalForce', 'applyForceAt', 'applyTorque', 'setSeats',
  'body.setType', 'body.setMass', 'body.setMaterial', 'body.setGravityEnabled',
  'body.setCollisionEnabled', 'body.applyForce', 'body.applyLocalForce', 'body.applyTorque',
  'constraints.create', 'constraints.remove', 'voxels.set', 'voxels.clear',
  'voxels.paint', 'voxels.clearCell', 'voxels.subdivide', 'microVoxels.set', 'microVoxels.clear',
  'microVoxels.paint', 'decorations.upsert', 'decorations.remove'
]);
// These commands describe continuous physical output. If a runtime is still
// finishing an earlier request, its latest output remains held instead of
// dropping a motor or force command for one fixed simulation update.
const LATCHED_SCRIPT_COMPONENT_COMMANDS = new Set([
  'applyThrust', 'applyLocalThrust', 'setLocalPosition', 'setLocalRotation', 'setLocalEuler', 'setLocalSpin',
  'applyForce', 'applyLocalForce', 'applyForceAt', 'applyTorque',
  'body.applyForce', 'body.applyLocalForce', 'body.applyTorque'
]);
const SCRIPT_WORLD_COMMANDS = new Set([
  'voxels.set', 'voxels.clear', 'voxels.paint', 'voxels.clearCell', 'voxels.subdivide',
  'microVoxels.set', 'microVoxels.clear', 'microVoxels.paint'
]);
const SCRIPT_SELECTION_COMMANDS = new Set([
  'clear', 'cornerA', 'cornerB', 'box', 'cells', 'toggle', 'entity', 'entityBox',
  'delete', 'assemble', 'createChild'
]);
const SCRIPT_COMMANDS_PER_FRAME = 256;
const SCRIPT_MESSAGE_BATCH_LIMIT = 8;
const SCRIPT_MESSAGE_BATCH_BYTES = 16 * 1024;

function cloneScriptData(value: any, fallback: any = null, maxBytes = SCRIPT_STATE_LIMIT_BYTES) {
  try {
    const json = JSON.stringify(value);
    if (json === undefined || json.length > maxBytes) return fallback;
    return JSON.parse(json);
  } catch (_) {
    return fallback;
  }
}

/** Physics records several contacts per body and substep. Its flat payloads
 * (strings, finite numbers, numeric arrays) are copied directly with the same
 * result as the JSON round trip; any other shape still uses cloneScriptData. */
function cloneScriptContact(contact: unknown): ScriptContact | null {
  if (!contact || typeof contact !== 'object' || Array.isArray(contact)) return cloneScriptData(contact, null, 16 * 1024);
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(contact)) {
    const value = (contact as Record<string, unknown>)[key];
    switch (typeof value) {
      case 'undefined': case 'function': case 'symbol': continue;
      case 'boolean': out[key] = value; continue;
      case 'string':
        if (value.length > 1024) return cloneScriptData(contact, null, 16 * 1024);
        out[key] = value; continue;
      case 'number': out[key] = Number.isFinite(value) ? value || 0 : null; continue;
      case 'object': {
        if (value === null) { out[key] = null; continue; }
        if (!Array.isArray(value) || value.length > 16) return cloneScriptData(contact, null, 16 * 1024);
        const copy = new Array<number | null>(value.length);
        for (let i = 0; i < value.length; i++) {
          const item = value[i];
          if (typeof item !== 'number') return cloneScriptData(contact, null, 16 * 1024);
          copy[i] = Number.isFinite(item) ? item || 0 : null;
        }
        out[key] = copy; continue;
      }
      default: return cloneScriptData(contact, null, 16 * 1024);
    }
  }
  return out as ScriptContact;
}

function scriptInputCodes(inputState: ScriptInputState | null | undefined, phase: keyof ScriptInputState): string[] {
  const values = inputState?.[phase];
  if (values instanceof Set) return [...values].map(String);
  if (Array.isArray(values)) return values.map(String);
  return [];
}

function normalizeBodyMass(value: unknown, fallback: number | null = null): number | null {
  const mass = Number(value);
  return Number.isFinite(mass) && mass > 0
    ? Math.max(MIN_BODY_MASS_KG, mass)
    : fallback;
}

function defaultBodyMass(blocks: RuntimeVoxel[]): number {
  if (!Array.isArray(blocks) || blocks.length === 0) return MIN_BODY_MASS_KG;
  const totalMass = blocks.reduce(
    (sum, b) => sum + Math.pow(b?.size || 1, 3) * DEFAULT_BLOCK_MASS_KG,
    0
  );
  return Math.max(MIN_BODY_MASS_KG, Number(totalMass.toFixed(3)));
}

/** Public, non-sequential identity used by scripts, chunk queries, and UI. */
export function createEntityPublicId(): string {
  const cryptoApi = globalThis.crypto;
  if (typeof cryptoApi?.randomUUID === 'function') {
    return `ent_${cryptoApi.randomUUID()}`;
  }
  // Browser fallback for contexts without randomUUID. The internal numeric id
  // remains separate, so this value is never used as an array/map index.
  const hex = 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, token => {
    const value = Math.floor(Math.random() * 16);
    return (token === 'x' ? value : (value & 0x3) | 0x8).toString(16);
  });
  return `ent_${hex}`;
}

export const ContraptionMode = {
  FREE_PHYSICS: 'free_physics', // Free rigid-body physics
  PROJECTILE: 'projectile',      // Ballistic projectile
  PROGRAMMABLE: 'programmable'  // Programmable force entity
};
/** Infer the structurally unique flat-tree root when callers already provide
 * component ownership/parent references. Ambiguous or bare block lists receive
 * an ordinary generated-model default; no particular ID has root semantics. */
function resolveRootComponentId(blocks: RuntimeVoxel[], options: ContraptionOptions): string {
  if (isValidComponentId(options?.rootComponentId)) return options.rootComponentId!;
  const children = Array.isArray(options?.childEntities) ? options.childEntities : [];
  const childIds = new Set<string>(
    children
      .map(definition => definition?.id)
      .filter((id): id is string => isValidComponentId(id))
  );
  const candidates = new Set<string>();
  const addCandidate = (value: unknown) => {
    if (isValidComponentId(value) && !childIds.has(value as string)) candidates.add(value as string);
  };
  for (const definition of children) addCandidate(definition?.parentId);
  for (const block of blocks || []) addCandidate(block?.entityId);
  for (const constraint of options?.constraints || []) {
    addCandidate(constraint?.bodyA);
    addCandidate(constraint?.bodyB);
  }
  return candidates.size === 1
    ? [...candidates][0]
    : uniqueInstalledComponentId('component', new Set(childIds));
}

/** Portable ids are ASCII, so ordinal comparison is deterministic across
 * browsers and matches the backend's string ordering. */
function compareIds(left: unknown, right: unknown): number {
  const a = String(left || '');
  const b = String(right || '');
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

export function compareComponentIds(left: unknown, right: unknown): number {
  return compareIds(left, right);
}

/** World voxels are the only static collision layer. Entity bodies are either
 * script-driven kinematic bodies or force-driven dynamic bodies. */
export const BodyType = Object.freeze({
  KINEMATIC: 'kinematic',
  DYNAMIC: 'dynamic'
} as const);

export type BodyTypeValue = 'kinematic' | 'dynamic';

function normalizeBodyType(value: unknown): BodyTypeValue;
function normalizeBodyType<T extends BodyTypeValue | null>(value: unknown, fallback: T): BodyTypeValue | T;
function normalizeBodyType(value: unknown, fallback: BodyTypeValue | null = BodyType.DYNAMIC): BodyTypeValue | null {
  return value === BodyType.KINEMATIC || value === BodyType.DYNAMIC ? value : fallback;
}

function clampUnit(value: unknown, fallback: number) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.min(1, number)) : fallback;
}

function angularVelocityBetween(previous: THREE.Quaternion, current: THREE.Quaternion, dt: number) {
  if (!(dt > 0)) return new THREE.Vector3();
  const delta = current.clone().multiply(previous.clone().invert()).normalize();
  if (delta.w < 0) delta.set(-delta.x, -delta.y, -delta.z, -delta.w);
  const angle = 2 * Math.acos(Math.max(-1, Math.min(1, delta.w)));
  const sinHalf = Math.sqrt(Math.max(0, 1 - delta.w * delta.w));
  if (angle < 1e-8 || sinHalf < 1e-8) return new THREE.Vector3();
  return new THREE.Vector3(delta.x, delta.y, delta.z).divideScalar(sinHalf).multiplyScalar(angle / dt);
}

interface BlockChangeDetails {
  cell?: number[]; size?: number;
  parentId?: string; installedRootId?: string; installedComponents?: number; installedBlocks?: number;
}
export interface EntityHierarchyTree {
  id: string; name: string; parentId: string | null; kind: 'root' | 'child';
  bodyType: string; blockCount: number; volume: number;
  pivot: number[]; localPosition: number[]; children: EntityHierarchyTree[];
}

type VoxelIndexCache<T> = { shape: object; indexes: Map<string, ChunkedVoxelIndex<T>> };
type DecorationIndexBox = CollisionBounds & { box: CollisionBox };
type VoxelBoundsTest = (bounds: CollisionBounds, node: EntityNode, transformed: CollisionBounds) => boolean;
export type EntityCollisionBounds = CollisionBounds & {
  currentMinX: number; currentMinY: number; currentMinZ: number;
  currentMaxX: number; currentMaxY: number; currentMaxZ: number;
  previousMinX: number; previousMinY: number; previousMinZ: number;
  previousMaxX: number; previousMaxY: number; previousMaxZ: number;
  cell: CollisionEntry | CollisionBox;
  entityId: string; bodyId: string; contraption: Contraption;
};

type NodeBlockBounds = Readonly<{
  min: readonly number[]; max: readonly number[];
  size: readonly number[]; center: readonly number[];
}>;

/** An affine matrix reaches each world-axis extreme at a signed corner. */
function projectCollisionBounds(local: CollisionBounds, matrix: THREE.Matrix4, out: CollisionBounds) {
  const m = matrix.elements;
  if (m[3] !== 0 || m[7] !== 0 || m[11] !== 0 || m[15] !== 1) {
    const box = new THREE.Box3(
      new THREE.Vector3(local.minX, local.minY, local.minZ),
      new THREE.Vector3(local.maxX, local.maxY, local.maxZ),
    ).applyMatrix4(matrix);
    out.minX = box.min.x; out.minY = box.min.y; out.minZ = box.min.z;
    out.maxX = box.max.x; out.maxY = box.max.y; out.maxZ = box.max.z;
    return;
  }
  const { minX, minY, minZ, maxX, maxY, maxZ } = local;
  out.minX = m[0] * (m[0] < 0 ? maxX : minX) + m[4] * (m[4] < 0 ? maxY : minY) + m[8] * (m[8] < 0 ? maxZ : minZ) + m[12];
  out.maxX = m[0] * (m[0] < 0 ? minX : maxX) + m[4] * (m[4] < 0 ? minY : maxY) + m[8] * (m[8] < 0 ? minZ : maxZ) + m[12];
  out.minY = m[1] * (m[1] < 0 ? maxX : minX) + m[5] * (m[5] < 0 ? maxY : minY) + m[9] * (m[9] < 0 ? maxZ : minZ) + m[13];
  out.maxY = m[1] * (m[1] < 0 ? minX : maxX) + m[5] * (m[5] < 0 ? minY : maxY) + m[9] * (m[9] < 0 ? minZ : maxZ) + m[13];
  out.minZ = m[2] * (m[2] < 0 ? maxX : minX) + m[6] * (m[6] < 0 ? maxY : minY) + m[10] * (m[10] < 0 ? maxZ : minZ) + m[14];
  out.maxZ = m[2] * (m[2] < 0 ? minX : maxX) + m[6] * (m[6] < 0 ? minY : maxY) + m[10] * (m[10] < 0 ? minZ : maxZ) + m[14];
}

export class Contraption {
  /** Authored content revision; simulation poses and runtime overrides do not change it. */
  definitionVersion = 0;

  markDefinitionChanged() {
    this.definitionVersion++;
    this.nodeBlockBoundsCache = null;
  }

  private nodeBlockBoundsCache: {
    blocks: RuntimeVoxel[]; length: number; bounds: Map<string, NodeBlockBounds>;
  } | null = null;
  private collisionNodeTransforms = new WeakMap<EntityNode, { matrix: THREE.Matrix4; pivot: THREE.Vector3 }>();

  decorations: DecorationDefinition[];
  // Effective runtime values are checkpointed separately from authored definitions.
  runtimeDecorations = new Map<string, Map<string, DecorationDefinition>>();
  decorationGroups = new Map<string, THREE.Group>();
  selectedDecoration: { componentId: string; decorationId: string } | null = null;
  // --- Identity & data ---
  id: string | number;
  publicId: string;
  /** The structurally distinguished root node's ordinary component id. */
  rootComponentId: string;
  rootComponentName: string;
  blocks: RuntimeVoxel[];
  scene: ContraptionScene;
  originWorldPos: THREE.Vector3;
  serverManaged?: boolean;
  serverExecutionMode?: 'browser' | 'hosted';
  serverHostingEnabled?: boolean;
  serverOwnerUserId?: string | null;
  serverOwnerName?: string | null;
  serverExecutorName?: string | null;
  serverExecutionLeaseExpiresAt?: string | null;
  serverCanControl?: boolean;
  serverCanEdit?: boolean;
  serverExecutesLocally?: boolean;
  serverExecutionLeaseKind?: 'none' | 'physics' | 'code';
  serverExecutionEpoch?: number;
  serverReplicaEpoch?: number;
  serverRevision?: number;
  serverAuthoredRevision?: number;
  serverPlaybackRevision?: number;
  serverDesiredRunState?: 'running' | 'stopped' | null;
  serverDefinitionDigest?: string | null;
  serverSnapshotDigest?: string | null;

  // --- Spatial / 3D hierarchy ---
  rootGroup: THREE.Group;
  meshGroup: THREE.Group;
  rootAnchorQuaternion: THREE.Quaternion;
  entityNodes: Map<string, EntityNode>;
  childDefinitions: Map<string, RuntimeChild>;
  rigidBodies: Map<string, EntityRigidBody>;
  private kinematicCarrierMotion = new WeakMap<EntityRigidBody, {
    carrierId: string; velocity: THREE.Vector3; angularVelocity: THREE.Vector3;
  }>();
  constraintDefinitions: Map<string, RuntimeConstraint>;
  childScriptApis: Map<string, ComponentScriptApi>;
  nextChildId: number;
  glueSelectionGroup: THREE.Group | null;
  glueHighlightEntries: Array<{ container: THREE.Group; role: string; cell: { x: number; y: number; z: number }; entityId: string }>;
  glueHighlightMaterials: { selectedLine: THREE.MeshStandardNodeMaterial } | null;
  glueHighlightGeometries: { boxGeometry: SelectionOutlineGeometry } | null;
  focusHighlightEntries: Array<{ container: THREE.Group; ownerNode: EntityNode; isChild: boolean; bounds?: NodeBlockBounds }> = [];
  focusHighlightGeometries: THREE.BufferGeometry[] = [];
  focusHighlightMaterials: Map<number, THREE.MeshStandardNodeMaterial> | null = null;
  focusedHighlightNodeId: string | null = null;
  nodeHighlightBox: THREE.Group | null;
  nodeHighlightBounds: NodeBlockBounds | null = null;
  nodeHighlightGeometries: { box: SelectionOutlineGeometry } | null;
  nodeHighlightMaterials: { lineMat: THREE.MeshStandardNodeMaterial; pivotMat?: any } | null;
  subtreeHighlightBoxes: any[];
  selectedNodeId: string | null;
  highlightBox: any;
  isHighlighted = false;
  private subtleHover = false;
  assemblyHighlightUntil = 0;

  // --- Physics state ---
  position: THREE.Vector3;
  quaternion: THREE.Quaternion;
  previousPosition: THREE.Vector3;
  previousQuaternion: THREE.Quaternion;
  renderSimulationPosition: THREE.Vector3;
  renderSimulationQuaternion: THREE.Quaternion;
  renderInterpolated: boolean;
  velocity: THREE.Vector3;
  angularVelocity: THREE.Vector3;
  voxelVolume: number;
  mass: number;
  massOverride: number | null;
  restitution: number;
  friction: number;
  linearDamping: number;
  angularDamping: number;
  bodyType: string;
  useGravity: boolean;
  collisionEnabled: boolean;
  /** Entity-level collision simulation switch. When false, collision queries
   * and shapes are temporarily bypassed during interactive tools (e.g. wrench grab). */
  collisionSimulationEnabled: boolean;
  /** Entity-level dynamics switch. Stopped entities keep collision/query
   * shapes but do not integrate, solve constraints, or receive impulses. */
  physicsSimulationEnabled: boolean;
  physicsWakeVersion = 0;
  /** Original PB BodyConfig values captured before the first script-only mutation. */
  runtimeBodyConfigDefaults: Map<string, any>;
  isOnGround: boolean;
  groundDistance: number;
  maxForce: number;
  maxTorque: number;
  powerUtilization: number;
  boundingRadius!:  number;
  minLocal!:  THREE.Vector3;
  maxLocal!:  THREE.Vector3;
  size!:  THREE.Vector3;
  localCenter!:  THREE.Vector3;
  blockMap!:  Map<string, number | undefined>;
  /** Collision boxes quantized to the 0.125 micro grid: x/y/z are micro-cell
   *  indices and span is the box edge length in micro cells (8 for a standard
   *  voxel, 1 for a micro voxel). */
  private _collisionCells: Array<{ x: number; y: number; z: number; span: number }> | null = null;
  private _collisionCellsDirty: boolean = false;
  private _collisionEntries: Array<{ x: number; y: number; z: number; span: number; entityId: string }> | null = null;
  private _collisionEntriesDirty: boolean = false;
  private _collisionSurfaceEntries: Array<{ x: number; y: number; z: number; span: number; entityId: string }> | null = null;
  private _collisionSurfaceEntriesDirty: boolean = false;
  /** Voxel boxes merged per collision region; decoration footprints are kept apart. */
  private voxelPhysicsBoxes: CollisionBox[] = [];
  private voxelTerrainBoxes: CollisionBox[] = [];
  private dirtyCollisionRegions = new Set<string>();
  private voxelCollisionRegionsAllDirty = false;
  /** Decoration footprints on the micro grid, per component (see DecorationCollision). */
  private decorationCollisionNodes = new Map<string, { values: DecorationDefinition[]; rotated: number;
    boxes: CollisionBox[]; index: CollisionBoxIndex<DecorationIndexBox> | null }>();
  private decorationCollisionDirty = new Set<string>();
  private decorationCollisionAllDirty = true;
  private decorationCollisionBudget = -1;
  private decorationCollision: { physics: CollisionBox[]; terrain: CollisionBox[] } = { physics: [], terrain: [] };
  private composedCollisionBoxes: { voxelPhysics: CollisionBox[]; voxelTerrain: CollisionBox[];
    decoration: object; physics: CollisionBox[]; terrain: CollisionBox[] } | null = null;
  private collisionRadiusCache: { decoration: object; base: number; center: number[]; value: number } | null = null;
  collisionCellCount!:  number;
  collisionPoseVersion: number;
  collisionCellMap!:  Map<string, { x: number; y: number; z: number; span: number }>;
  collisionEntryMap!:  Map<string, { x: number; y: number; z: number; span: number; entityId: string }>;
  collisionSurfaceSet!:  Set<string>;
  collisionRegionPhysicsBoxes!:  Map<string, CollisionBox[]>;
  collisionRegionTerrainBoxes!:  Map<string, CollisionBox[]>;
  collisionRegionEntries!:  Map<string, Map<string, CollisionEntry>>;
  collisionRegionSurfaceEntries!:  Map<string, Map<string, CollisionEntry>>;
  lastBlocksSet!:  Set<RuntimeVoxel>;

  /** Entity-entity colliders: merged voxel boxes, then decoration footprints. */
  get collisionPhysicsBoxes(): CollisionBox[] { return this.composeCollisionBoxes().physics; }
  set collisionPhysicsBoxes(value: CollisionBox[]) {
    this.voxelCollisionRegionsAllDirty = false;
    this.dirtyCollisionRegions.clear();
    this.voxelPhysicsBoxes = value;
  }
  /** Terrain colliders: merged surface voxel boxes, then decoration footprints
   * split into the same bounded pieces. */
  get collisionTerrainBoxes(): CollisionBox[] { return this.composeCollisionBoxes().terrain; }
  set collisionTerrainBoxes(value: CollisionBox[]) {
    this.voxelCollisionRegionsAllDirty = false;
    this.dirtyCollisionRegions.clear();
    this.voxelTerrainBoxes = value;
  }

  /** Full voxel volume, shared by resident rigid-body colliders across pose changes. */
  getVoxelPhysicsCollisionBoxes(): readonly CollisionBox[] {
    this.flushVoxelCollisionRegions();
    return this.voxelPhysicsBoxes;
  }

  /** Keep the original array until the authored voxel collision is rebuilt. */
  getVoxelTerrainCollisionBoxes(): readonly CollisionBox[] {
    this.flushVoxelCollisionRegions();
    return this.voxelTerrainBoxes;
  }

  /** Merge only collision regions modified since the last physics/terrain query. */
  private flushVoxelCollisionRegions() {
    if (!this.voxelCollisionRegionsAllDirty && this.dirtyCollisionRegions.size === 0) return;
    if (this.voxelCollisionRegionsAllDirty) {
      this.collisionRegionPhysicsBoxes.clear();
      for (const [regKey, groupMap] of this.collisionRegionEntries) {
        this.collisionRegionPhysicsBoxes.set(regKey, mergeCollisionCells([...groupMap.values()]));
      }
      this.collisionRegionTerrainBoxes.clear();
      for (const [regKey, groupMap] of this.collisionRegionSurfaceEntries) {
        this.collisionRegionTerrainBoxes.set(regKey, mergeCollisionCells([...groupMap.values()], 4 * MICRO_DIVISIONS));
      }
      this.voxelCollisionRegionsAllDirty = false;
      this.dirtyCollisionRegions.clear();
    } else {
      for (const regKey of this.dirtyCollisionRegions) {
        const regEntriesMap = this.collisionRegionEntries?.get(regKey);
        if (regEntriesMap && regEntriesMap.size > 0) {
          this.collisionRegionPhysicsBoxes.set(regKey, mergeCollisionCells([...regEntriesMap.values()]));
        } else {
          this.collisionRegionPhysicsBoxes.delete(regKey);
        }
        const regSurfaceMap = this.collisionRegionSurfaceEntries?.get(regKey);
        if (regSurfaceMap && regSurfaceMap.size > 0) {
          this.collisionRegionTerrainBoxes.set(regKey, mergeCollisionCells([...regSurfaceMap.values()], 4 * MICRO_DIVISIONS));
        } else {
          this.collisionRegionTerrainBoxes.delete(regKey);
        }
      }
      this.dirtyCollisionRegions.clear();
    }
    this.voxelPhysicsBoxes = [...this.collisionRegionPhysicsBoxes.values()].flat();
    this.voxelTerrainBoxes = [...this.collisionRegionTerrainBoxes.values()].flat();
  }

  /** Use the same bounded footprints as the terrain solver, independently of voxel edits. */
  getDecorationTerrainCollisionBoxes(): readonly CollisionBox[] {
    this.flushDecorationCollision();
    return this.decorationCollision.terrain;
  }

  /** Decoration footprints in construction coordinates; they add no mass. */
  getDecorationCollisionBoxes(): CollisionBox[] {
    this.flushDecorationCollision();
    return this.decorationCollision.physics;
  }

  private composeCollisionBoxes() {
    this.flushVoxelCollisionRegions();
    this.flushDecorationCollision();
    const decoration = this.decorationCollision;
    let composed = this.composedCollisionBoxes;
    if (!composed || composed.voxelPhysics !== this.voxelPhysicsBoxes
      || composed.voxelTerrain !== this.voxelTerrainBoxes || composed.decoration !== decoration) {
      // Without decorations the voxel arrays pass through unchanged.
      composed = this.composedCollisionBoxes = {
        voxelPhysics: this.voxelPhysicsBoxes, voxelTerrain: this.voxelTerrainBoxes, decoration,
        physics: decoration.physics.length ? [...(this.voxelPhysicsBoxes || []), ...decoration.physics] : this.voxelPhysicsBoxes,
        terrain: decoration.terrain.length ? [...(this.voxelTerrainBoxes || []), ...decoration.terrain] : this.voxelTerrainBoxes,
      };
    }
    return composed;
  }

  /** Decorations changed: their footprints rebuild on the next collision query. */
  private markDecorationCollisionDirty(nodeId: string | null = null) {
    if (nodeId === null) this.decorationCollisionAllDirty = true;
    else this.decorationCollisionDirty.add(nodeId);
    this.invalidateCollisionPoseCache?.();
  }

  private flushDecorationCollision() {
    if (!this.decorationCollisionAllDirty && this.decorationCollisionDirty.size === 0) return;
    // Called before the hierarchy exists while the constructor builds voxel collision.
    if (!this.entityNodes) return;
    const nodes = this.decorationCollisionNodes;
    const dirty = this.decorationCollisionAllDirty ? new Set(this.entityNodes.keys()) : this.decorationCollisionDirty;
    if (this.decorationCollisionAllDirty) nodes.clear();
    for (const id of dirty) {
      if (!this.entityNodes.has(id)) { nodes.delete(id); continue; }
      const values = this.getRuntimeComponentDecorations(id);
      nodes.set(id, { values, rotated: values.filter(isRotatedDecoration).length, boxes: [], index: null });
    }
    let rotated = 0;
    for (const node of nodes.values()) rotated += node.rotated;
    const budget = decorationColumnBudget(rotated);
    const rebuild = budget === this.decorationCollisionBudget ? dirty : nodes.keys();
    this.decorationCollisionBudget = budget;
    for (const id of rebuild) {
      const node = nodes.get(id);
      if (!node) continue;
      node.boxes = node.values.flatMap(value => voxelizeDecoration(value, id, budget));
      node.index = node.boxes.length ? new CollisionBoxIndex(node.boxes.map(box => ({
        minX: box.x * MICRO_SIZE, maxX: (box.x + box.spanX) * MICRO_SIZE,
        minY: box.y * MICRO_SIZE, maxY: (box.y + box.spanY) * MICRO_SIZE,
        minZ: box.z * MICRO_SIZE, maxZ: (box.z + box.spanZ) * MICRO_SIZE, box,
      }))) : null;
    }
    this.decorationCollisionAllDirty = false;
    this.decorationCollisionDirty = new Set();
    // Component order keeps solver contact order stable across hosts.
    const physics = [...this.entityNodes.keys()].flatMap(id => nodes.get(id)?.boxes ?? []);
    this.decorationCollision = { physics, terrain: splitCollisionBoxes(physics, 4 * MICRO_DIVISIONS) };
  }

  /** Bounding radius about `localCenter` that also covers decoration
   * footprints; physics broadphase uses it, gameplay limits keep voxel bounds. */
  getCollisionRadius(): number {
    const base = this.boundingRadius;
    const boxes = this.getDecorationCollisionBoxes();
    if (!boxes.length || !this.localCenter) return base;
    const center = this.localCenter.toArray();
    const cached = this.collisionRadiusCache;
    if (cached && cached.decoration === this.decorationCollision && cached.base === base
      && cached.center.every((value, axis) => value === center[axis])) return cached.value;
    let value = base;
    for (const box of boxes) {
      const reach = (min: number, span: number, axis: number) => Math.max(
        Math.abs(min * MICRO_SIZE - center[axis]), Math.abs((min + span) * MICRO_SIZE - center[axis]));
      value = Math.max(value, Math.hypot(reach(box.x, box.spanX, 0), reach(box.y, box.spanY, 1), reach(box.z, box.spanZ, 2)));
    }
    this.collisionRadiusCache = { decoration: this.decorationCollision, base, center, value };
    return value;
  }

  get collisionCells(): Array<{ x: number; y: number; z: number; span: number }> {
    if (this._collisionCellsDirty || !this._collisionCells) {
      this._collisionCells = this.collisionCellMap ? [...this.collisionCellMap.values()] : [];
      this._collisionCellsDirty = false;
    }
    return this._collisionCells;
  }
  set collisionCells(val: Array<{ x: number; y: number; z: number; span: number }>) {
    this._collisionCells = val;
    this._collisionCellsDirty = false;
  }

  get collisionEntries(): Array<{ x: number; y: number; z: number; span: number; entityId: string }> {
    if (this._collisionEntriesDirty || !this._collisionEntries) {
      this._collisionEntries = this.collisionEntryMap ? [...this.collisionEntryMap.values()] : [];
      this._collisionEntriesDirty = false;
    }
    return this._collisionEntries;
  }
  set collisionEntries(val: Array<{ x: number; y: number; z: number; span: number; entityId: string }>) {
    this._collisionEntries = val;
    this._collisionEntriesDirty = false;
  }

  get collisionSurfaceEntries(): Array<{ x: number; y: number; z: number; span: number; entityId: string }> {
    if (this._collisionSurfaceEntriesDirty || !this._collisionSurfaceEntries) {
      this._collisionSurfaceEntries = [];
      if (this.collisionRegionSurfaceEntries) {
        for (const map of this.collisionRegionSurfaceEntries.values()) {
          for (const entry of map.values()) {
            this._collisionSurfaceEntries.push(entry);
          }
        }
      } else if (this.collisionEntries && this.collisionSurfaceSet) {
        this._collisionSurfaceEntries = this.collisionEntries.filter(entry => (
          this.collisionSurfaceSet.has(`${entry.entityId}:${entry.x},${entry.y},${entry.z}:${entry.span}`)
        ));
      }
      this._collisionSurfaceEntriesDirty = false;
    }
    return this._collisionSurfaceEntries;
  }
  set collisionSurfaceEntries(val: Array<{ x: number; y: number; z: number; span: number; entityId: string }>) {
    this._collisionSurfaceEntries = val;
    this._collisionSurfaceEntriesDirty = false;
  }
  private collisionVoxelIndexes: VoxelIndexCache<CollisionEntry> | null = null;
  private pickingVoxelIndexes: VoxelIndexCache<RuntimeVoxel> | null = null;
  collisionWorldAabbCache: { version: number; all?: EntityCollisionBounds[]; surface?: EntityCollisionBounds[]; merged?: EntityCollisionBounds[] } | null;
  private collisionQueryAabbCache: { version: number; boxes: Map<CollisionEntry | CollisionBox, EntityCollisionBounds> } | null = null;
  collisionSamplePointCache: Map<string, { version: number; points: CollisionSamplePoint[] }>;
  private collisionSampleTemplate: { surface: CollisionEntry[]; terrain: CollisionBox[]; data: CollisionSampleTemplate | null } | null = null;

  // --- Applied forces ---
  appliedForces: THREE.Vector3;
  appliedTorques: THREE.Vector3;
  lastAppliedForce: THREE.Vector3;
  lastAppliedTorque: THREE.Vector3;

  // --- Operational mode ---
  mode: string;
  isWrenchGrabbed: boolean;
  wrenchManipulationRevision = 0;

  // --- Programmable script state ---
  scriptCode: string;
  compiledScript: Function | null;
  scriptError: string | null;
  scriptStatus: string;
  nodeScripts: Map<string, string>;
  private readonly pendingScriptCompilation = new Set<string>();
  compiledNodeScripts: Map<string, Function>;
  nodeScriptErrors: Map<string, string>;
  nodeScriptEnabled: Map<string, boolean>;
  componentVariables: Map<string, Record<string, unknown>>;
  slowScriptFrames: Map<string, number>;
  blocksChangedThisFrame: boolean;
  lastBlocksChangedEvent: any;
  /** Rotation-center override for a kinematic root, set by setPivot; null uses center of mass. */
  rootPivotOverride: THREE.Vector3 | null;
  /** Driver seats relative to the root component pivot. */
  seats: Array<{
    position: [number, number, number];
    rotation: [number, number, number, number];
    fixedOrientation: boolean;
  }>;
  scriptLogs: string[];
  readonly output = new EntityOutputBuffer();
  lastExecutionTimeMs: number;
  lastInitializationTimeMs: number;
  lastScriptTickTimeMs: number;
  tickCount: number;
  scriptCommandSequence: number;
  scriptRuntime: number;
  totalRuntime: number;
  latchedScriptCommands: ScriptCommand[];
  pendingScriptInputDown: string[];
  pendingScriptInputPressed: Set<string>;
  pendingScriptInputReleased: Set<string>;
  pendingScriptBlocksEvent: any;
  pendingScriptContacts: ScriptContact[];
  pendingScriptCommandResults: Record<string, unknown>[];
  pendingEntityMessages: EntityMessage[];
  pendingClickedBlocks: ScriptClickedBlock[] = [];
  private pendingClickedBlockBatch: ScriptClickedBlock | null = null;
  private recentClickedBlockIds = new Set<string>();
  pendingEntityMessageBytes: number;
  pendingEntityMessageBatchSize: number;
  scriptRuntimeClient: EntityScriptRuntimeClient;
  behaviorPrompt: string;
  agentInterpretation: string;
  scriptApi: ComponentScriptApi | null;
  particleSystem: unknown;
  actionContext: import('../actions/ActionContracts.ts').BasicActionContext | null = null;

  constructor(id: string | number, blocks: RuntimeVoxel[], originWorldPos: THREE.Vector3, scene: ContraptionScene, options: ContraptionOptions = {}) {
    this.id = id;
    this.publicId = typeof options.publicId === 'string' && options.publicId.trim()
      ? options.publicId.trim()
      : createEntityPublicId();
    this.rootComponentId = resolveRootComponentId(blocks, options);
    this.rootComponentName = normalizeInventoryName(options.rootComponentName);
    this.blocks = blocks; // [{ localX, localY, localZ, size, color, block, entityId }]
    for (const block of this.blocks) {
      block.entityId = block.entityId || this.rootComponentId;
    }
    this.scene = scene;
    this.originWorldPos = originWorldPos.clone();
    this.collisionPoseVersion = 0;
    this.collisionWorldAabbCache = null;
    this.collisionSamplePointCache = new Map();

    // Collision is a union of per-voxel boxes quantized to the 0.125 micro
    // grid, so micro voxels keep their own 0.125-size collision shape instead of
    // inflating their whole 1x1x1 parent cell.
    this.buildCollisionCells();
    this.calculateBoundsAndCenter();
    // A live block edit keeps the entity's original coordinate anchor instead
    // of re-centering it on the new bounds. Restore that anchor before any
    // transforms or hierarchy nodes are created so a persisted entity uses the
    // same pivot after a reload.
    if (isFiniteVector3Array(options.localCenter)) {
      this.localCenter.fromArray(options.localCenter.map(Number));
    }

    // 3D Object Hierarchy
    this.rootGroup = new THREE.Group();
    this.rootGroup.name = `Contraption_${id}`;
    this.rootGroup.position.copy(originWorldPos).add(this.localCenter);

    // Physics Transform
    this.position = this.rootGroup.position;
    this.quaternion = this.rootGroup.quaternion;
    this.previousPosition = this.position.clone();
    this.previousQuaternion = this.quaternion.clone();
    this.renderSimulationPosition = this.position.clone();
    this.renderSimulationQuaternion = this.quaternion.clone();
    this.renderInterpolated = false;
    this.velocity = new THREE.Vector3(0, 0, 0);
    this.angularVelocity = new THREE.Vector3(0, 0, 0);

    // Physics Properties
    this.voxelVolume = this.blocks.reduce((sum, block) => sum + Math.pow(block.size || 1, 3), 0);
    this.massOverride = normalizeBodyMass(options.mass);
    this.mass = this.massOverride ?? defaultBodyMass(this.blocks);
    this.restitution = clampUnit(options.restitution, 0.1);
    this.friction = clampUnit(options.friction, 0.7);
    this.linearDamping = 0.98;
    this.angularDamping = 0.92;
    this.bodyType = normalizeBodyType(options.bodyType, BodyType.DYNAMIC);
    this.useGravity = options.useGravity !== undefined
      ? !!options.useGravity
      : this.bodyType === BodyType.DYNAMIC;
    this.collisionEnabled = options.collisionEnabled !== false;
    this.collisionSimulationEnabled = options.collisionSimulationEnabled !== false;
    this.physicsSimulationEnabled = options.physicsSimulationEnabled !== false;
    this.runtimeBodyConfigDefaults = new Map();
    this.isOnGround = false;
    this.groundDistance = 0;

    // The legacy top-level root-force surface has a finite, shape-aware control
    // budget. Per-component self.body.apply* commands intentionally bypass it.
    this.maxForce = Math.max(80, this.mass * 65);
    this.maxTorque = Math.max(40, this.maxForce * Math.max(0.75, this.boundingRadius));
    this.powerUtilization = 0;

    // Operational Mode
    this.mode = options.mode || ContraptionMode.FREE_PHYSICS;

    // Force accumulators for custom/programmable forces
    this.appliedForces = new THREE.Vector3(0, 0, 0);
    this.appliedTorques = new THREE.Vector3(0, 0, 0);
    this.lastAppliedForce = new THREE.Vector3(0, 0, 0);
    this.lastAppliedTorque = new THREE.Vector3(0, 0, 0);
    this.isWrenchGrabbed = false;

    // Programmable Script State
    this.scriptCode = options.scriptCode || '';
    this.compiledScript = null;
    this.scriptError = null;
    this.scriptStatus = 'stopped'; // 'running' | 'error' | 'stopped'
    this.nodeScripts = new Map();
    this.compiledNodeScripts = new Map();
    this.nodeScriptErrors = new Map();
    this.nodeScriptEnabled = new Map();
    this.componentVariables = new Map([[this.rootComponentId, {}]]);
    this.slowScriptFrames = new Map();
    this.blocksChangedThisFrame = false;
    this.lastBlocksChangedEvent = null;
    this.rootPivotOverride = isFiniteVector3Array(options.rootPivotOverride)
      ? new THREE.Vector3().fromArray(options.rootPivotOverride.map(Number))
      : null;
    this.rootAnchorQuaternion = asQuaternion(options.anchorRotation);
    this.seats = this.normalizeSeats(options.seats);
    this.decorations = normalizeDecorations(options.decorations);
    this.scriptLogs = [];
    this.lastExecutionTimeMs = 0;
    this.lastInitializationTimeMs = 0;
    this.lastScriptTickTimeMs = 0;
    this.tickCount = 0;
    this.scriptCommandSequence = Number.isSafeInteger(options.scriptCommandSequence)
      && (options.scriptCommandSequence ?? -1) >= 0
      ? options.scriptCommandSequence!
      : 0;
    this.scriptRuntime = 0;
    this.totalRuntime = 0;
    this.latchedScriptCommands = [];
    this.pendingScriptInputDown = [];
    this.pendingScriptInputPressed = new Set();
    this.pendingScriptInputReleased = new Set();
    this.pendingScriptBlocksEvent = null;
    this.pendingScriptContacts = [];
    this.pendingScriptCommandResults = [];
    this.pendingEntityMessages = [];
    this.pendingEntityMessageBytes = 0;
    this.pendingEntityMessageBatchSize = 0;
    this.scriptRuntimeClient = new EntityScriptRuntimeClient();
    this.scriptRuntimeClient.onCompileResult = result => this.handleWorkerCompileResult(result);
    this.behaviorPrompt = options.behaviorPrompt || '';
    this.agentInterpretation = options.agentInterpretation || '';

    // Optional particle system reference
    this.particleSystem = options.particleSystem || null;

    // Component node highlight state
    this.nodeHighlightBox = null;
    this.nodeHighlightGeometries = null;
    this.nodeHighlightMaterials = null;
    this.subtreeHighlightBoxes = [];
    this.selectedNodeId = null;

    // Entity hierarchy. Every node owns blocks, an authored parent-relative
    // transform, and an independent kinematic or dynamic rigid body.
    this.meshGroup = new THREE.Group();
    this.rootGroup.add(this.meshGroup);
    this.entityNodes = new Map();
    this.childDefinitions = new Map();
    this.rigidBodies = new Map();
    this.constraintDefinitions = new Map();
    this.childScriptApis = new Map();
    this.nextChildId = 1;
    this.glueSelectionGroup = null;
    this.glueHighlightEntries = [];
    this.glueHighlightMaterials = null;
    this.glueHighlightGeometries = null;
    this.initializeEntityHierarchy(options.childEntities || []);
    this.initializeConstraints(options.constraints || []);

    // Every component (root included) receives the same unified `self` API
    // (script signature `(self, ctx)`). State is read from ctx; motion writes
    // are forces or per-component kinematics, depending on the node type.
    this.scriptApi = this.getComponentApi(this.rootComponentId);

    // Add to Scene
    this.scene.add(this.rootGroup);

    // Selection/Highlight Box
    this.createHighlightBox();

    // Programming is a capability, not an exclusive physical mode. Dynamic
    // and kinematic entities may both run code.
    if (this.scriptCode) {
      this.setScript(this.scriptCode);
    }
  }

  // =========================================================================
  // SPATIAL TRANSFORMS & SPATIAL QUERIES
  // =========================================================================

  worldToLocal(worldPos: THREE.Vector3) {
    const diff = worldPos.clone().sub(this.position);
    diff.applyQuaternion(this.quaternion.clone().invert());
    return diff.add(this.localCenter);
  }

  localToWorld(localPos: THREE.Vector3) {
    const diff = localPos.clone().sub(this.localCenter);
    diff.applyQuaternion(this.quaternion);
    return diff.add(this.position);
  }

  getEntityNode(nodeId: string = this.rootComponentId) {
    return this.entityNodes.get(nodeId || this.rootComponentId) || null;
  }

  entityLocalToWorld(nodeId: string, localPos: THREE.Vector3) {
    const node = this.getEntityNode(nodeId) || this.getEntityNode(this.rootComponentId);
    if (!node?.group) return this.localToWorld(localPos);
    node.group.updateWorldMatrix(true, false);
    return node.group.localToWorld(localPos.clone().sub(node.pivotLocal));
  }

  worldToEntityLocal(nodeId: string, worldPos: THREE.Vector3) {
    const node = this.getEntityNode(nodeId) || this.getEntityNode(this.rootComponentId);
    if (!node?.group) return this.worldToLocal(worldPos);
    node.group.updateWorldMatrix(true, false);
    return node.group.worldToLocal(worldPos.clone()).add(node.pivotLocal);
  }

  getEntityNodeWorldQuaternion(nodeId: string) {
    const node = this.getEntityNode(nodeId) || this.getEntityNode(this.rootComponentId);
    return node?.group?.getWorldQuaternion(new THREE.Quaternion()) || this.quaternion.clone();
  }

  getEntityNodeWorldPosition(nodeId: string) {
    const node = this.getEntityNode(nodeId) || this.getEntityNode(this.rootComponentId);
    return node?.group?.getWorldPosition(new THREE.Vector3()) || this.position.clone();
  }

  /** V2 persistent state is scoped to one component instead of shared by the entity. */
  getComponentState(nodeId: string) {
    const id = String(nodeId || this.rootComponentId);
    if (!this.componentVariables.has(id)) this.componentVariables.set(id, {});
    return this.componentVariables.get(id)!;
  }

  resolveComponentBlockColor(nodeId: string, options: VoxelEditOptions | null = null) {
    const ownBlocks = this.blocks.filter(blk => (blk.entityId || this.rootComponentId) === nodeId);
    const inherited = ownBlocks.length > 0 ? ownBlocks[0].color : DEFAULT_BLOCK_COLOR;
    if (options === null || options === undefined) return inherited;
    if (Number.isFinite(Number(options?.color))) return Number(options.color) & 0xffffff;
    if (options?.r !== undefined || options?.g !== undefined || options?.b !== undefined) {
      return ((Number(options.r) || 0) & 255) << 16
        | ((Number(options.g) || 0) & 255) << 8
        | ((Number(options.b) || 0) & 255);
    }
    return inherited;
  }

  getComponentStandardCell(node: EntityNode, location: unknown) {
    if (!isFiniteVector3Array(location)) return null;
    return {
      x: Math.floor(Number(location[0]) + node.pivotLocal.x + 1e-6),
      y: Math.floor(Number(location[1]) + node.pivotLocal.y + 1e-6),
      z: Math.floor(Number(location[2]) + node.pivotLocal.z + 1e-6)
    };
  }

  /** Bind the entity to the engine command context used by UI and scripts. */
  setActionContext(context: Parameters<typeof executeBasicAction>[0] | null) {
    this.actionContext = context || null;
    return this;
  }

  /** The sole entity mutation entry used by self.*, mouse controls and editor actions. */
  performBasicAction<C extends import('../actions/ActionContracts.ts').EntityActionInput>(command: C): import('../actions/ActionContracts.ts').ActionOutcome<C['action']>;
  performBasicAction<C extends import('../actions/ActionContracts.ts').BasicActionInput>(command: C): import('../actions/ActionContracts.ts').BasicActionInputResult<C>;
  performBasicAction(command: import('../actions/ActionContracts.ts').BasicActionInput | import('../actions/ActionContracts.ts').EntityActionInput): unknown {
    const context = { contraption: this, ...(this.actionContext || {}) };
    if (command.domain === undefined || command.domain === 'entity') {
      return executeBasicActionInput(context, { target: { contraption: this }, actor: { source: 'script' }, ...command, domain: 'entity' });
    }
    return executeUnknownBasicAction(context, { actor: { source: 'script' }, ...command });
  }

  setComponentMicroVoxel(nodeId: string, node: EntityNode, location: unknown, microOffset: unknown, options: VoxelEditOptions | null = null) {
    const cell = this.getComponentStandardCell(node, location);
    if (!cell || !isMicroOffset(microOffset)) {
      return scriptEditResult('placed', 0, 'invalid_position');
    }
    const result = this.performBasicAction({
      action: 'place-micro',
      nodeId,
      micro: [
        cell.x * MICRO_DIVISIONS + Number(microOffset[0]),
        cell.y * MICRO_DIVISIONS + Number(microOffset[1]),
        cell.z * MICRO_DIVISIONS + Number(microOffset[2])
      ],
      options
    });
    return scriptEditResult('placed', result.placed || 0, result.reason);
  }

  setComponentStandardVoxel(nodeId: string, node: EntityNode, location: unknown, options: VoxelEditOptions | null = null) {
    const cell = this.getComponentStandardCell(node, location);
    if (!cell) return scriptEditResult('placed', 0, 'invalid_position');
    const result = this.performBasicAction({ action: 'place-standard', nodeId, cell, options });
    return scriptEditResult('placed', result.placed || 0, result.reason);
  }

  clearComponentStandardVoxel(nodeId: string, node: EntityNode, location: unknown) {
    const cell = this.getComponentStandardCell(node, location);
    if (!cell) return scriptEditResult('removed', 0, 'invalid_position');
    const result = this.performBasicAction({ action: 'remove-standard', nodeId, cell });
    return scriptEditResult('removed', result.removed || 0, result.reason);
  }

  clearComponentMicroVoxel(nodeId: string, node: EntityNode, location: unknown, microOffset: unknown) {
    const cell = this.getComponentStandardCell(node, location);
    if (!cell || !isMicroOffset(microOffset)) {
      return scriptEditResult('removed', 0, 'invalid_position');
    }
    const result = this.performBasicAction({
      action: 'remove-micro',
      nodeId,
      micro: [
        cell.x * MICRO_DIVISIONS + Number(microOffset[0]),
        cell.y * MICRO_DIVISIONS + Number(microOffset[1]),
        cell.z * MICRO_DIVISIONS + Number(microOffset[2])
      ]
    });
    return scriptEditResult('removed', result.removed || 0, result.reason);
  }

  /**
   * Normalize the seat contract. The `[x,y,z]` shorthand stays valid and yields
   * an identity rider orientation with free look, so every seat authored before
   * orientations existed keeps its exact meaning. An explicitly supplied
   * rotation must be a usable quaternion; a degenerate one rejects the seat
   * instead of silently substituting identity.
   */
  normalizeSeats(value: unknown) { return normalizeSeats(value); }

  /** Keep the runtime hierarchy schema closed. Inputs may originate outside
   * protobuf decoding, so only fields represented by the current Component
   * contract are retained; ownership-only blockKeys are consumed separately. */
  normalizeChildDefinition(definition: ChildDefinitionInput, id: string, parentId: string) {
    const normalized: RuntimeChild = {
      id,
      name: normalizeInventoryName(definition?.name),
      parentId,
      bodyType: normalizeBodyType(definition?.bodyType, BodyType.KINEMATIC),
      restitution: clampUnit(definition?.restitution, this.restitution),
      friction: clampUnit(definition?.friction, this.friction),
      useGravity: definition?.useGravity !== false,
      collisionEnabled: definition?.collisionEnabled !== false,
      seats: this.normalizeSeats(definition?.seats),
      ...(definition?.decorations?.length ? { decorations: normalizeDecorations(definition.decorations) } : {})
    };
    if (isFiniteVector3Array(definition?.pivot)) {
      normalized.pivot = definition.pivot.slice(0, 3).map(Number);
    }
    if (isFiniteVector3Array(definition?.localPosition)) {
      normalized.localPosition = definition.localPosition.slice(0, 3).map(Number);
    }
    const hasLocalRotation = Array.isArray(definition?.localRotation)
      && definition.localRotation.length >= 3
      && definition.localRotation.slice(0, 4).every(value => Number.isFinite(Number(value)));
    if (hasLocalRotation || definition?.localRotation instanceof THREE.Quaternion) {
      normalized.localRotation = asQuaternion(definition.localRotation).toArray();
    }
    const hasAnchorRotation = Array.isArray(definition?.anchorRotation)
      && definition.anchorRotation.length >= 3
      && definition.anchorRotation.slice(0, 4).every(value => Number.isFinite(Number(value)));
    if (hasAnchorRotation || definition?.anchorRotation instanceof THREE.Quaternion) {
      normalized.anchorRotation = asQuaternion(definition.anchorRotation).toArray();
    }
    const mass = normalizeBodyMass(definition?.mass);
    if (mass !== null) normalized.mass = mass;
    return normalized;
  }

  /** Serialize only current flat-slot Component fields. Runtime-only or
   * unknown input metadata must never be echoed into inventory/persistence. */
  serializeChildDefinition(definition: RuntimeChild, parentId: string = definition.parentId) {
    const defaults = this.getNodeDefaultBodyConfig(definition.id);
    const serialized = this.normalizeChildDefinition({
      id: definition.id,
      name: definition.name,
      parentId,
      pivot: definition.pivot,
      localPosition: definition.localPosition,
      localRotation: definition.localRotation,
      anchorRotation: this.entityNodes.get(definition.id)?.anchorQuaternion.toArray()
        || asQuaternion(definition.anchorRotation).toArray(),
      bodyType: defaults?.bodyType || definition.bodyType,
      mass: defaults?.mass,
      restitution: defaults?.restitution ?? definition.restitution,
      friction: defaults?.friction ?? definition.friction,
      useGravity: defaults?.useGravity ?? (definition.useGravity !== false),
      collisionEnabled: defaults?.collisionEnabled ?? (definition.collisionEnabled !== false),
      seats: definition.seats,
      decorations: definition.decorations
    }, definition.id, parentId);
    const configuredMass = normalizeBodyMass(defaults?.mass);
    if (configuredMass === null) delete serialized.mass;
    else serialized.mass = configuredMass;
    return serialized;
  }

  getComponentSeats(nodeId: string = this.rootComponentId) {
    const id = String(nodeId || this.rootComponentId);
    const source = id === this.rootComponentId ? this.seats : this.childDefinitions.get(id)?.seats;
    return this.normalizeSeats(source);
  }

  getComponentDecorations(nodeId: string = this.rootComponentId): DecorationDefinition[] {
    return normalizeDecorations(nodeId === this.rootComponentId ? this.decorations : this.childDefinitions.get(nodeId)?.decorations);
  }

  getDecorationCount(): number {
    return this.decorations.length + [...this.childDefinitions.values()].reduce((sum, value) => sum + (value.decorations?.length || 0), 0);
  }

  getRuntimeComponentDecorations(nodeId: string = this.rootComponentId): DecorationDefinition[] {
    const runtime = this.runtimeDecorations.get(nodeId);
    return runtime ? normalizeDecorations([...runtime.values()]) : this.getComponentDecorations(nodeId);
  }

  getRuntimeDecorationCount(): number {
    let count = 0;
    for (const id of this.entityNodes.keys()) {
      count += this.runtimeDecorations.get(id)?.size
        ?? (id === this.rootComponentId ? this.decorations.length : this.childDefinitions.get(id)?.decorations?.length ?? 0);
    }
    return count;
  }

  editRuntimeDecoration(nodeId: string, id: string, patch?: unknown, remove = false) {
    const fail = (reason: string) => Object.freeze({ ok: false, reason });
    if (!this.entityNodes.has(nodeId)) return fail('component_not_found');
    const values = this.runtimeDecorations.get(nodeId)
      ?? new Map(this.getComponentDecorations(nodeId).map(value => [value.id, value]));
    const previous = values.get(id);
    if (remove && !previous) return fail('decoration_not_found');
    let next: DecorationDefinition | undefined;
    if (!remove) {
      try { next = patchDecoration(id, patch, previous); }
      catch { return fail('invalid_decoration'); }
      if (!previous && this.getRuntimeDecorationCount() >= MAX_ENTITY_DECORATIONS) return fail('too_many_decorations');
    }
    if (next) values.set(id, next);
    else values.delete(id);
    this.runtimeDecorations.set(nodeId, values);
    const group = this.decorationGroups.get(nodeId);
    if (group) {
      const pivot = this.entityNodes.get(nodeId)!.pivotLocal;
      editDecorationGroup(group, id, next, pivot);
      if (!previous || !next || (['position', 'rotation', 'scale'] as const).some(field => {
        const before = previous[field], after = next[field];
        return before?.length !== after?.length || before?.some((value, axis) => value !== after?.[axis]);
      })) this.markDecorationCollisionDirty(nodeId);
      if (this.selectedDecoration?.componentId === nodeId && this.selectedDecoration.decorationId === id) {
        this.setDecorationSelection(this.selectedDecoration);
      }
    } else this.rebuildDecorationMeshes(nodeId);
    return Object.freeze({ ok: true, reason: 'applied', id });
  }

  clearRuntimeDecorations() {
    const ids = [...this.runtimeDecorations.keys()];
    this.runtimeDecorations.clear();
    for (const id of ids) this.rebuildDecorationMeshes(id);
  }

  captureRuntimeDecorations() {
    return [...this.runtimeDecorations.keys()].sort().map(id => ({ id, decorations: this.getRuntimeComponentDecorations(id) }));
  }

  restoreRuntimeDecorations(records: unknown = []) {
    if (!Array.isArray(records) || records.length > this.entityNodes.size) throw new Error('Invalid runtime decorations.');
    const restored = new Map<string, Map<string, DecorationDefinition>>();
    for (const record of records) {
      if (!record || !this.entityNodes.has(record.id) || restored.has(record.id) || !Array.isArray(record.decorations)) {
        throw new Error('Invalid runtime decoration component.');
      }
      restored.set(record.id, new Map(normalizeDecorations(record.decorations).map(value => [value.id, value])));
    }
    let count = 0;
    for (const id of this.entityNodes.keys()) count += restored.get(id)?.size ?? this.getComponentDecorations(id).length;
    if (count > MAX_ENTITY_DECORATIONS) throw new Error('Too many runtime decorations.');
    const changed = new Set([...this.runtimeDecorations.keys(), ...restored.keys()]);
    this.runtimeDecorations = restored;
    for (const id of changed) this.rebuildDecorationMeshes(id);
  }

  /** Decorations rebuild their own collision footprints; voxel collision
   * indexes, bodies, mass and inertia stay unchanged. */
  setComponentDecorations(nodeId: string, values: unknown): boolean {
    if (!this.entityNodes.has(nodeId)) return false;
    const decorations = normalizeDecorations(values);
    if (this.getDecorationCount() - this.getComponentDecorations(nodeId).length + decorations.length > MAX_ENTITY_DECORATIONS) {
      throw new Error(`An entity may contain at most ${MAX_ENTITY_DECORATIONS} decorations.`);
    }
    if (nodeId === this.rootComponentId) this.decorations = decorations;
    else this.childDefinitions.get(nodeId)!.decorations = decorations;
    this.markDefinitionChanged();
    this.runtimeDecorations.delete(nodeId);
    this.rebuildDecorationMeshes(nodeId);
    return true;
  }

  rebuildDecorationMeshes(nodeId: string) {
    const previous = this.decorationGroups.get(nodeId);
    if (previous) {
      this.disposeGroupChildren(previous);
      previous.removeFromParent();
    }
    this.decorationGroups.delete(nodeId);
    this.markDecorationCollisionDirty(nodeId);
    const node = this.entityNodes.get(nodeId);
    if (!node) return;
    const group = createDecorationGroup(this.getRuntimeComponentDecorations(nodeId), node.pivotLocal);
    node.group.add(group);
    this.decorationGroups.set(nodeId, group);
    this.setDecorationSelection(this.selectedDecoration);
  }

  setDecorationSelection(selection: { componentId: string; decorationId: string } | null) {
    this.selectedDecoration = selection;
    for (const [componentId, group] of this.decorationGroups) {
      for (const object of [...group.children]) {
        if (object.name === 'DecorationSelection') {
          group.remove(object);
          (object as THREE.LineSegments).geometry.dispose();
          ((object as THREE.LineSegments).material as THREE.Material).dispose();
        }
      }
      const mesh = group.children.find(object => componentId === selection?.componentId
        && object.userData.decorationId === selection.decorationId) as THREE.Mesh | undefined;
      if (!mesh) continue;
      const outline = new THREE.LineSegments(new THREE.EdgesGeometry(mesh.geometry),
        new THREE.LineBasicNodeMaterial({ color: 0x5cff5c, transparent: true, depthTest: false, depthWrite: false, fog: false, toneMapped: false }));
      outline.name = 'DecorationSelection';
      outline.position.copy(mesh.position);
      outline.quaternion.copy(mesh.quaternion);
      outline.scale.copy(mesh.scale);
      outline.renderOrder = 95;
      hookSceneMaterials(outline);
      group.add(outline);
    }
  }

  raycastDecorations(origin: THREE.Vector3, direction: THREE.Vector3, maxDistance: number = 16, bent = true) {
    let closest: any = null;
    for (const [componentId, group] of this.decorationGroups) {
      const hit = raycastDecorationGroup(group, origin, direction, closest?.distance ?? maxDistance, bent);
      if (hit && (!closest || hit.distance < closest.distance)) closest = { ...hit, componentId, contraption: this };
    }
    return closest;
  }

  /** Presentation bounds are separate from physical bounds and control budgets. */
  getVisualWorldBounds(): THREE.Box3 {
    const bounds = new THREE.Box3();
    for (const block of this.blocks) bounds.union(this.getBlockWorldBounds(block, new THREE.Box3()));
    for (const group of this.decorationGroups.values()) {
      group.updateWorldMatrix(true, true);
      for (const object of group.children) {
        if (!object.userData.decorationId) continue;
        const mesh = object as THREE.Mesh;
        mesh.geometry.computeBoundingBox();
        bounds.union(mesh.geometry.boundingBox!.clone().applyMatrix4(mesh.matrixWorld));
      }
    }
    return bounds;
  }

  setComponentSeats(nodeId: string, seats: unknown) {
    const id = String(nodeId || this.rootComponentId);
    const normalized = this.normalizeSeats(seats);
    if (id === this.rootComponentId) this.seats = normalized;
    else {
      const definition = this.childDefinitions.get(id);
      if (!definition) return false;
      definition.seats = normalized;
    }
    this.markDefinitionChanged();
    return true;
  }

  /** Resolve one component-relative seat through the current articulated pose. */
  getSeatWorldPosition(componentId = this.rootComponentId, seatIndex = 0) {
    const id = String(componentId || this.rootComponentId);
    const node = this.entityNodes.get(id);
    const seat = this.getComponentSeats(id)[Number(seatIndex)];
    if (!node || !seat) return null;
    const position = seat.position;
    return this.entityLocalToWorld(id, new THREE.Vector3(
      position[0] + node.pivotLocal.x,
      position[1] + node.pivotLocal.y,
      position[2] + node.pivotLocal.z
    ));
  }

  /**
   * Resolve one seat's rider orientation through the current articulated pose.
   * The seat rotation is authored in the owning component's pivot frame, so the
   * result follows every ancestor rotation as the body swings.
   */
  getSeatWorldQuaternion(componentId = this.rootComponentId, seatIndex = 0) {
    const id = String(componentId || this.rootComponentId);
    const node = this.entityNodes.get(id);
    const seat = this.getComponentSeats(id)[Number(seatIndex)];
    if (!node || !seat) return null;
    const seatRotation = new THREE.Quaternion().fromArray(seat.rotation);
    return this.getEntityNodeWorldQuaternion(id).multiply(seatRotation).normalize();
  }

  /** Find the seat whose current world position is closest to the aimed block. */
  getNearestSeat(worldFocus: THREE.Vector3) {
    if (!worldFocus?.isVector3) return null;
    let nearest = null;
    const nodes = [...this.entityNodes.values()]
      .sort((left, right) => compareComponentIds(left.id, right.id));
    for (const node of nodes) {
      const seats = this.getComponentSeats(node.id);
      for (let index = 0; index < seats.length; index++) {
        const worldPosition = this.getSeatWorldPosition(node.id, index);
        if (!worldPosition) continue;
        const distanceSq = worldPosition.distanceToSquared(worldFocus);
        if (!nearest || distanceSq < nearest.distanceSq) {
          nearest = {
            componentId: node.id,
            seatIndex: index,
            worldPosition,
            worldRotation: this.getSeatWorldQuaternion(node.id, index)!.toArray(),
            fixedOrientation: seats[index].fixedOrientation,
            distanceSq
          };
        }
      }
    }
    return nearest;
  }

  /**
   * Unified component API (`self`): roots and child components share one abstraction.
   * Scripts use the V2 (self, ctx) signature.
   * - A Common: transform queries, applyThrust, and getBounds work for every component.
   * - B Kinematic: pose controls work only on kinematic component bodies.
   * - C Rigid body: every component exposes its own body/material/constraint API.
   */
  getComponentApi(nodeId: string): ComponentScriptApi | null {
    const node = this.entityNodes.get(String(nodeId || this.rootComponentId));
    return node ? createComponentScriptApi(this, node) : null;
  }

  /** Component API entry point. */
  getChildScriptApi(childId: string): ComponentScriptApi | null {
    const id = String(childId || '');
    if (id === this.rootComponentId) return this.scriptApi;
    if (this.childScriptApis.has(id)) return this.childScriptApis.get(id)!;
    const api = this.getComponentApi(id);
    if (api) this.childScriptApis.set(id, api);
    return api;
  }

  getLocalBlock(lx: number, ly: number, lz: number) {
    // A standard voxel fills its whole 1x1 cell, so the parent cell wins for
    // any point inside it; otherwise fall back to the exact 0.125 micro cell.
    const standardKey = `s:${Math.floor(lx + 1e-6)},${Math.floor(ly + 1e-6)},${Math.floor(lz + 1e-6)}`;
    const standard = this.blockMap.get(standardKey);
    if (standard !== undefined) return standard;
    const microKey = `m:${Math.floor(lx / MICRO_SIZE + 1e-6)},${Math.floor(ly / MICRO_SIZE + 1e-6)},${Math.floor(lz / MICRO_SIZE + 1e-6)}`;
    return this.blockMap.get(microKey) || 0;
  }

  getVelocityAtPoint(worldPos: THREE.Vector3) {
    const r = worldPos.clone().sub(this.position);
    const tangentialVel = this.angularVelocity.clone().cross(r);
    return this.velocity.clone().add(tangentialVel);
  }

  // =========================================================================
  // SCRIPT COMPILATION & EXECUTION (programmable script engine - each component runs its own code)
  // =========================================================================

  /** Save editor source without compiling or starting it. Start compiles the latest draft. */
  setNodeScriptDraft(nodeId: string, code: string) {
    const id = String(nodeId || this.rootComponentId);
    if (!this.entityNodes.has(id)) return false;
    const source = code || '';
    if (this.getNodeScript(id) === source) return true;
    this.markDefinitionChanged();
    this.nodeScripts.set(id, source);
    this.nodeScriptErrors.delete(id);
    this.slowScriptFrames.delete(id);
    this.compiledNodeScripts.delete(id);
    this.scriptRuntimeClient.setScript(id, '');
    this.latchedScriptCommands = [];
    if (source.trim()) this.pendingScriptCompilation.add(id);
    else this.pendingScriptCompilation.delete(id);
    if (id === this.rootComponentId) {
      this.scriptCode = source;
      this.compiledScript = null;
      this.scriptError = null;
    }
    this.scriptStatus = 'stopped';
    return true;
  }

  /** A failed compile has no executable module. Runtime errors keep theirs
   * so that Stop followed by Start can retry the same valid program. */
  getScriptCompileFailure() {
    for (const [id, code] of this.nodeScripts) {
      if (code.trim() && !this.pendingScriptCompilation.has(id) && !this.compiledNodeScripts.has(id)) {
        return { id, message: this.nodeScriptErrors.get(id) || 'Compilation failed' };
      }
    }
    return null;
  }

  private compilePendingNodeScripts() {
    for (const id of [...this.pendingScriptCompilation]) {
      if (this.entityNodes.has(id)) this.setNodeScript(id, this.getNodeScript(id), true);
    }
  }

  /** Validate a whole tree without starting it or acquiring a browser lease. */
  async prepareScriptStart() {
    if (!this.hasRunnableScripts()) throw new Error('This entity has no runnable code.');
    this.compilePendingNodeScripts();
    const version = this.definitionVersion;
    await this.scriptRuntimeClient.ready();
    const failure = this.getScriptCompileFailure();
    if (failure) throw new Error(`Compile error [${failure.id}]: ${failure.message}`);
    if (this.scriptRuntimeClient.disposed || this.definitionVersion !== version
      || this.pendingScriptCompilation.size || this.scriptRuntimeClient.compiling.size) {
      throw new Error('Entity changed during compilation. Try Start again.');
    }
  }

  setNodeScript(nodeId: string, code: string, prepareOnly = false) {
    this.markDefinitionChanged();
    const id = String(nodeId || this.rootComponentId);
    this.pendingScriptCompilation.delete(id);
    this.latchedScriptCommands = [];
    this.nodeScripts.set(id, code || '');
    this.nodeScriptErrors.delete(id);
    this.slowScriptFrames.delete(id);

    if (id === this.rootComponentId) {
      this.scriptCode = code || '';
    }

    if (!code || code.trim() === '') {
      this.compiledNodeScripts.delete(id);
      this.scriptRuntimeClient.setScript(id, '');
      if (id === this.rootComponentId) {
        this.compiledScript = null;
        if (this.compiledNodeScripts.size === 0) {
          this.scriptStatus = 'stopped';
        }
      }
      return true;
    }

    const syntaxError = validateEntityScriptSyntax(code);
    if (!syntaxError) {
      const compileResult = this.scriptRuntimeClient.setScript(id, code);
      if (compileResult && compileResult.ok === false) {
        return this.handleWorkerCompileResult(compileResult);
      }
      if (id === this.rootComponentId) {
        this.compiledScript = COMPILED_SCRIPT_SENTINEL;
        this.compiledNodeScripts.set(this.rootComponentId, COMPILED_SCRIPT_SENTINEL);
      } else {
        this.compiledNodeScripts.set(id, COMPILED_SCRIPT_SENTINEL);
      }
      if (!prepareOnly) {
        this.scriptStatus = !this.getScriptCompileFailure() && [...this.compiledNodeScripts.keys()]
          .some(nodeId => this.isNodeScriptEnabled(nodeId)) ? 'running' : 'stopped';
        if (this.scriptStatus === 'running') this.setPhysicsSimulationEnabled(true);
      }
      this.latchedScriptCommands = [];
      this.scriptError = null;
      if (!compileResult?.pending) this.log(`[OK] [${id}] Script compiled and loaded successfully!`);
      return true;
    }

    // A failed recompile must not keep the previous version running in either realm.
    this.scriptRuntimeClient.setScript(id, '');
    this.nodeScriptErrors.set(id, syntaxError);
    if (id === this.rootComponentId) {
      this.compiledScript = null;
      this.scriptError = syntaxError;
    }
    this.scriptStatus = 'stopped';
    this.compiledNodeScripts.delete(id);
    this.log(`[ERR] [${id}] Compile error: ${syntaxError}`);
    return false;
  }

  handleWorkerCompileResult(result: ScriptRuntimeResult | null) {
    if (!result || result.stale) return true;
    if (result.ok !== false) {
      this.log(`[OK] [${String(result.nodeId || this.rootComponentId)}] AssemblyScript compiled and loaded successfully!`);
      return true;
    }
    const id = String(result.nodeId || this.rootComponentId);
    const message = result.error || 'AssemblyScript compile failed';
    this.compiledNodeScripts.delete(id);
    this.nodeScriptErrors.set(id, message);
    if (id === this.rootComponentId) {
      this.compiledScript = null;
      this.scriptError = message;
    }
    this.scriptStatus = 'stopped';
    this.log(`[ERR] [${id}] Compile error: ${message}`);
    return false;
  }

  getNodeScript(nodeId: string = this.rootComponentId) {
    const id = String(nodeId || this.rootComponentId);
    if (this.nodeScripts.has(id)) {
      return this.nodeScripts.get(id)!;
    }
    if (id === this.rootComponentId) {
      return this.scriptCode || '';
    }
    return '';
  }

  setScript(code: string, nodeId: string = this.rootComponentId) {
    return this.setNodeScript(nodeId, code);
  }

  isNodeScriptEnabled(nodeId: string = this.rootComponentId) {
    const id = String(nodeId || this.rootComponentId);
    if (this.nodeScriptEnabled.has(id)) {
      return !!this.nodeScriptEnabled.get(id);
    }
    return true; // Default enabled
  }

  setNodeScriptEnabled(nodeId: string = this.rootComponentId, enabled = true) {
    this.markDefinitionChanged();
    const id = String(nodeId || this.rootComponentId);
    const state = !!enabled;
    this.nodeScriptEnabled.set(id, state);
    if (state && this.pendingScriptCompilation.has(id)) this.setNodeScript(id, this.getNodeScript(id));
    this.latchedScriptCommands = [];

    if (!state) {
      const node = this.entityNodes.get(id);
      if (node && node.parentId !== null) {
        node.localAngularVelocity.set(0, 0, 0);
      }
    }

    if (state && this.scriptStatus === 'stopped' && !this.getScriptCompileFailure() && (this.compiledScript || this.compiledNodeScripts.size > 0)) {
      this.scriptStatus = 'running';
      this.setPhysicsSimulationEnabled(true);
    }

    this.log(`[SW] [${id}] Code switch: ${state ? 'ON (RUN)' : 'OFF'}`);
    return state;
  }

  enableAllNodeScripts() {
    if (!this.hasRunnableScripts()) {
      this.scriptStatus = 'stopped';
      return false;
    }
    this.markDefinitionChanged();
    this.nodeScriptEnabled.set(this.rootComponentId, true);
    for (const id of this.entityNodes.keys()) {
      this.nodeScriptEnabled.set(id, true);
    }
    this.compilePendingNodeScripts();
    this.latchedScriptCommands = [];
    this.setPhysicsSimulationEnabled(true);
    if (this.getScriptCompileFailure()) {
      this.scriptStatus = 'stopped';
      return false;
    }
    this.scriptStatus = 'running';
    this.log(`[ON] All component scripts enabled`);
    return true;
  }

  disableAllNodeScripts() {
    this.markDefinitionChanged();
    this.latchedScriptCommands = [];
    this.nodeScriptEnabled.set(this.rootComponentId, false);
    for (const id of this.entityNodes.keys()) {
      this.nodeScriptEnabled.set(id, false);
      const node = this.entityNodes.get(id);
      if (node && node.parentId !== null) {
        node.localAngularVelocity.set(0, 0, 0);
      }
    }
    this.appliedForces.set(0, 0, 0);
    this.appliedTorques.set(0, 0, 0);
    for (const body of this.rigidBodies.values()) {
      body.appliedForces.set(0, 0, 0);
      body.appliedTorques.set(0, 0, 0);
    }
    this.log(`[OFF] All component scripts disabled`);
  }

  hasRunnableScripts() {
    for (const code of this.nodeScripts.values()) {
      if (typeof code === 'string' && code.trim().length > 0) return true;
    }
    return false;
  }

  /**
   * Reset all component state: clear component-owned state and the script clock,
   * stop child rotations, restore kinematic child transforms, and clear pending forces.
   * When `preserveDynamicPoses` is true, live dynamic bodies retain their world poses
   * and velocities so stopping scripts lets physics settle naturally.
   */
  resetAllComponentState(options: { preserveDynamicPoses?: boolean } = {}) {
    const preserveDynamicPoses = options.preserveDynamicPoses === true;
    this.recentClickedBlockIds.clear();
    this.clearRuntimeDecorations();
    for (const state of this.componentVariables.values()) {
      for (const key of Object.keys(state)) delete state[key];
    }
    for (const node of this.entityNodes.values()) {
      node.localAngularVelocity.set(0, 0, 0);
      node.commandedThisFrame = false;
      if (node.parentId === null) continue;
      if (preserveDynamicPoses && this.getRigidBody(node.id)?.type === BodyType.DYNAMIC) continue;
      node.localPosition.copy(node.initialLocalPosition ?? node.localPosition);
      node.localQuaternion.copy(node.initialLocalQuaternion ?? node.localQuaternion);
      node.group.position.copy(node.localPosition);
      node.group.quaternion.copy(node.localQuaternion);
    }
    this.rootGroup.updateMatrixWorld(true);
    for (const body of this.rigidBodies.values()) {
      body.appliedForces.set(0, 0, 0);
      body.appliedTorques.set(0, 0, 0);
      if (body.id === this.rootComponentId) continue;
      if (preserveDynamicPoses && body.type === BodyType.DYNAMIC) continue;
      const node = this.entityNodes.get(body.id);
      if (!node) continue;
      body.position.copy(node.group.localToWorld(body.centerOfMassLocal.clone()));
      body.quaternion.copy(node.group.getWorldQuaternion(new THREE.Quaternion()));
      body.velocity.set(0, 0, 0);
      body.angularVelocity.set(0, 0, 0);
      body.previousKinematicPosition.copy(body.position);
      body.previousKinematicQuaternion.copy(body.quaternion);
    }

    this.appliedForces.set(0, 0, 0);
    this.appliedTorques.set(0, 0, 0);
    this.lastAppliedForce.set(0, 0, 0);
    this.lastAppliedTorque.set(0, 0, 0);
    this.scriptRuntime = 0;
    this.tickCount = 0;
    this.latchedScriptCommands = [];
    this.pendingScriptInputDown = [];
    this.pendingScriptInputPressed.clear();
    this.pendingScriptInputReleased.clear();
    this.pendingScriptBlocksEvent = null;
    this.pendingScriptContacts = [];
    this.pendingScriptCommandResults = [];
    this.pendingEntityMessages = [];
    this.pendingEntityMessageBytes = 0;
    this.pendingEntityMessageBatchSize = 0;
    this.pendingClickedBlocks = [];
    this.pendingClickedBlockBatch = null;
    this.lastExecutionTimeMs = 0;
    this.lastInitializationTimeMs = 0;
    this.lastScriptTickTimeMs = 0;
    this.slowScriptFrames.clear();
    this.scriptRuntimeClient.reset(this.getSerializableComponentStates());
    this.log('[RESET] All component state reset (state/clock/transforms/forces cleared)');
    return true;
  }

  /**
   * Restore every child component to its authored construction-grid pose and
   * zero residual body motion without disabling automatic physics simulation.
   */
  resetConstructionPose(options: { zeroRootVelocity?: boolean } = {}) {
    this.restoreRuntimeBodyConfigDefaults({ preserveMotion: false });
    for (const node of this.entityNodes.values()) {
      node.localAngularVelocity.set(0, 0, 0);
      node.commandedThisFrame = false;
      if (node.parentId === null) continue;
      node.localPosition.copy(node.initialLocalPosition ?? node.localPosition);
      node.localQuaternion.copy(node.initialLocalQuaternion ?? node.localQuaternion);
      node.group.position.copy(node.localPosition);
      node.group.quaternion.copy(node.localQuaternion);
    }
    this.rootGroup.updateMatrixWorld(true);
    if (options.zeroRootVelocity !== false) {
      this.velocity.set(0, 0, 0);
      this.angularVelocity.set(0, 0, 0);
    }
    this.appliedForces.set(0, 0, 0);
    this.appliedTorques.set(0, 0, 0);
    this.lastAppliedForce.set(0, 0, 0);
    this.lastAppliedTorque.set(0, 0, 0);
    for (const body of this.rigidBodies.values()) {
      body.appliedForces.set(0, 0, 0);
      body.appliedTorques.set(0, 0, 0);
      if (body.id === this.rootComponentId) {
        body.position.copy(this.position);
        body.quaternion.copy(this.quaternion);
        if (options.zeroRootVelocity !== false) {
          body.velocity.set(0, 0, 0);
          body.angularVelocity.set(0, 0, 0);
        }
      } else {
        const node = this.entityNodes.get(body.id);
        if (node) {
          body.position.copy(node.group.localToWorld(body.centerOfMassLocal.clone()));
          body.quaternion.copy(node.group.getWorldQuaternion(new THREE.Quaternion()));
        }
        body.velocity.set(0, 0, 0);
        body.angularVelocity.set(0, 0, 0);
      }
      body.previousKinematicPosition.copy(body.position);
      body.previousKinematicQuaternion.copy(body.quaternion);
    }
    this.physicsWakeVersion++;
    this.updateTransform();
    this.capturePreviousEntityTransforms();
    this.invalidateCollisionPoseCache();
    return true;
  }

  /** The single implementation used by both the UI Stop button and root self.stop().
   * Stops component scripts and restores persisted BodyConfig defaults while
   * keeping physics simulation active and decoupled from script execution. */
  stopAllNodeScripts(options: { resetDynamicPoses?: boolean } = {}) {
    const resetDynamicPoses = options.resetDynamicPoses === true;
    this.disableAllNodeScripts();
    this.restoreRuntimeBodyConfigDefaults({ preserveMotion: !resetDynamicPoses });
    this.resetAllComponentState({ preserveDynamicPoses: !resetDynamicPoses });
    if (resetDynamicPoses) {
      this.resetConstructionPose();
    }
    this.scriptStatus = 'stopped';
    this.setCollisionSimulationEnabled(true);
    this.physicsWakeVersion++;
    this.log('[STOP] Component scripts stopped and runtime BodyConfig restored; physics remains active');
    return true;
  }

  isPhysicsSimulationEnabled() {
    return this.physicsSimulationEnabled !== false;
  }

  /**
   * Enable or disable dynamic simulation without changing authored BodyConfig.
   * Disabled bodies remain in collision/raycast queries as immovable colliders.
   * Re-enabling starts from a clean, current pose so no stopped-time movement
   * becomes a swept collision or an artificial kinematic velocity.
   */
  setPhysicsSimulationEnabled(enabled = true, options: any = {}) {
    const next = !!enabled;
    const resetHistory = options.resetHistory !== false;
    const wakingFromStop = next && this.physicsSimulationEnabled === false && resetHistory;
    if (this.physicsSimulationEnabled !== next) this.physicsWakeVersion++;
    this.physicsSimulationEnabled = next;
    this.rootGroup.updateMatrixWorld(true);

    if (!next || wakingFromStop) {
      this.velocity.set(0, 0, 0);
      this.angularVelocity.set(0, 0, 0);
      this.appliedForces.set(0, 0, 0);
      this.appliedTorques.set(0, 0, 0);
      this.lastAppliedForce.set(0, 0, 0);
      this.lastAppliedTorque.set(0, 0, 0);
    }
    if (!next) this.isOnGround = false;

    if (resetHistory) {
      this.previousPosition.copy(this.position);
      this.previousQuaternion.copy(this.quaternion);
      this.renderSimulationPosition.copy(this.position);
      this.renderSimulationQuaternion.copy(this.quaternion);
      this.renderInterpolated = false;
    }

    for (const node of this.entityNodes.values()) {
      node.commandedThisFrame = false;
      if (!next) node.localAngularVelocity.set(0, 0, 0);
      if (resetHistory) {
        node.previousLocalPosition?.copy(node.localPosition);
        node.previousLocalQuaternion?.copy(node.localQuaternion);
        node.group.updateWorldMatrix(true, false);
        node.previousWorldMatrix = node.group.matrixWorld.clone();
      }
    }

    for (const body of this.rigidBodies.values()) {
      body.simulationEnabled = next;
      if (resetHistory) {
        body.previousKinematicPosition.copy(body.position);
        body.previousKinematicQuaternion.copy(body.quaternion);
      }
      if (!next || wakingFromStop) {
        body.velocity.set(0, 0, 0);
        body.angularVelocity.set(0, 0, 0);
        body.appliedForces.set(0, 0, 0);
        body.appliedTorques.set(0, 0, 0);
      }
      if (!next) {
        body.isOnGround = false;
      }
    }
    this.invalidateCollisionPoseCache();
    return next;
  }

  isCollisionSimulationEnabled() {
    return this.collisionSimulationEnabled !== false;
  }

  /**
   * Temporarily enable or disable collision simulation without mutating
   * authored per-component collisionEnabled configs. Used during interactive tools (e.g. wrench grab).
   */
  setCollisionSimulationEnabled(enabled = true) {
    const next = enabled !== false;
    if (this.collisionSimulationEnabled === next) return;
    this.collisionSimulationEnabled = next;
    this.invalidateCollisionPoseCache();
  }

  isConstructionPoseAligned(tolerance = 1e-3) {
    for (const node of this.entityNodes.values()) {
      if (node.parentId === null) continue;
      if (node.initialLocalPosition && node.localPosition.distanceTo(node.initialLocalPosition) > tolerance) {
        return false;
      }
      if (node.initialLocalQuaternion && 1 - Math.abs(node.localQuaternion.dot(node.initialLocalQuaternion)) > tolerance) {
        return false;
      }
    }
    return true;
  }

  isAtRestForEditing(maxLinearSpeed = 0.1, maxAngularSpeed = 0.1) {
    if (this.isWrenchGrabbed) return false;
    const maxLinSq = maxLinearSpeed * maxLinearSpeed;
    const maxAngSq = maxAngularSpeed * maxAngularSpeed;
    for (const body of this.rigidBodies.values()) {
      if (body.type !== BodyType.DYNAMIC || body.simulationEnabled === false) continue;
      if (body.velocity.lengthSq() > maxLinSq || body.angularVelocity.lengthSq() > maxAngSq) {
        return false;
      }
    }
    return true;
  }

  /**
   * Structural edits operate in each component's live local frame. Code must be
   * stopped and any live dynamic bodies must be at rest.
   */
  canEditInternalSelection() {
    return this.scriptStatus === 'stopped'
      && this.isAtRestForEditing();
  }

  /**
   * Move one component's authored pivot without moving any voxel in its
   * subtree. This is the structural/editor form of setPivot: stopped entities
   * may also edit a dynamic body's pivot, while the script surface keeps its
   * existing kinematic-only rule.
   */
  setComponentPivot(nodeId: string = this.rootComponentId, value: unknown, options: { requireStopped?: boolean; allowDynamic?: boolean } = {}) {
    const id = String(nodeId || this.rootComponentId);
    const node = this.entityNodes.get(id);
    if (!node) return { ok: false, reason: 'component_not_found' };
    const isRoot = node.parentId === null;
    const definition = isRoot ? null : this.childDefinitions.get(id);
    if (!isRoot && !definition) return { ok: false, reason: 'component_not_found' };
    if (options.requireStopped !== false && !this.canEditInternalSelection()) {
      return { ok: false, reason: 'target_not_stopped' };
    }
    if (options.allowDynamic !== true && node.bodyType !== BodyType.KINEMATIC) {
      return { ok: false, reason: 'dynamic_body' };
    }

    const target = asVector3(value, node.pivotLocal);
    if (!Number.isFinite(target.x) || !Number.isFinite(target.y) || !Number.isFinite(target.z)) {
      return { ok: false, reason: 'invalid_pivot' };
    }
    const previous = node.pivotLocal.clone();
    const delta = target.clone().sub(previous);
    if (delta.lengthSq() < 1e-12) {
      return { ok: true, changed: false, nodeId: id, pivot: previous.toArray() };
    }

    // Moving a parent pivot changes the origin inherited by its direct
    // children. Counter-shift them in the parent's local frame so every
    // descendant remains fixed in world space.
    for (const childId of node.children) {
      const child = this.entityNodes.get(childId);
      if (!child) continue;
      child.localPosition.addScaledVector(delta, -1);
      const childDefinition = this.childDefinitions.get(childId);
      if (childDefinition) childDefinition.localPosition = child.localPosition.toArray();
    }

    if (isRoot) {
      this.rootPivotOverride = target.clone();
      // Root position is world-space; rotate the node-local pivot delta first.
      this.position.add(delta.clone().applyQuaternion(this.quaternion));
    } else {
      definition!.pivot = target.toArray();
      // A child origin lives in its parent's frame. Its own authored rotation
      // maps the pivot delta into that parent frame.
      node.localPosition.add(delta.clone().applyQuaternion(node.localQuaternion));
      definition!.localPosition = node.localPosition.toArray();
    }

    this.rebuildEntityHierarchy();
    return { ok: true, changed: true, nodeId: id, pivot: target.toArray() };
  }

  /**
   * Serialize the component subtree rooted at rootNodeId, including block ownership,
   * microblocks, colors, child definitions, scripts, and enabled state. The result can
   * be passed directly to ContraptionManager.buildFromSlot to create an independent entity.
   */
  serializeSubtree(rootNodeId: string = this.rootComponentId) {
    const sourceRootId = String(rootNodeId || this.rootComponentId);
    if (!this.entityNodes.has(sourceRootId)) return null;
    const nodeIds = this.collectSubtreeNodeIds(sourceRootId);
    const rootBodyDefaults = this.getNodeDefaultBodyConfig(sourceRootId);
    const massOverride = normalizeBodyMass(rootBodyDefaults?.mass);

    const blocks = this.blocks
      .filter(b => nodeIds.has(b.entityId || this.rootComponentId))
      .map(b => ({
        localX: b.localX,
        localY: b.localY,
        localZ: b.localZ,
        size: b.size || 1,
        color: b.color === undefined ? undefined : normalizeColor(b.color),
        materialId: normalizeVoxelMaterialId(b.materialId),
        block: b.block,
        ...(b.part ? { part: b.part } : {}),
        entityId: b.entityId || this.rootComponentId
      }));

    const childEntities = [...this.childDefinitions.values()]
      .filter(d => nodeIds.has(d.id) && d.id !== sourceRootId)
      .sort((left, right) => compareComponentIds(left.id, right.id))
      .map(d => this.serializeChildDefinition(d));

    const scripts = [...this.nodeScripts.entries()]
      .filter(([id]) => nodeIds.has(id))
      .sort(([left], [right]) => compareComponentIds(left, right))
      .map(([id, code]) => ({ id, code, language: 'assemblyscript' }));

    const enabled = [...this.entityNodes.keys()]
      .filter(id => nodeIds.has(id))
      .sort(compareComponentIds)
      .map(id => ({ id, enabled: this.isNodeScriptEnabled(id) }));
    const constraints = [...this.constraintDefinitions.values()]
      .filter(constraint => nodeIds.has(constraint.bodyB)
        && (constraint.bodyA === null || nodeIds.has(constraint.bodyA)))
      .sort((left, right) => compareIds(left.id, right.id))
      .map(constraint => ({
        ...constraint,
        bodyA: constraint.bodyA,
        bodyB: constraint.bodyB,
        limits: constraint.limits ? { ...constraint.limits } : null
      }));
    const rootPivotOverride = sourceRootId === this.rootComponentId
      ? this.rootPivotOverride?.toArray?.()
      : undefined;

    return {
      name: this.getComponentName(sourceRootId),
      // Ephemeral capture context for rebasing external-world constraints into
      // a portable Item. Runtime/portable entity projections omit these fields.
      sourcePosition: this.position.clone().sub(this.localCenter.clone().applyQuaternion(this.quaternion)).toArray(),
      sourceRotation: this.quaternion.toArray(),
      rootComponentId: sourceRootId,
      nodeCount: 1 + childEntities.length,
      blockCount: blocks.length,
      blocks,
      childEntities,
      scripts,
      enabled,
      constraints,
      ...(Array.isArray(rootPivotOverride) ? { rootPivotOverride: [...rootPivotOverride] } : {}),
      anchorRotation: this.entityNodes.get(sourceRootId)?.anchorQuaternion.toArray()
        || new THREE.Quaternion().toArray(),
      bodyType: rootBodyDefaults?.bodyType || this.getNodeBodyType(sourceRootId),
      ...(massOverride !== null ? { mass: massOverride } : {}),
      restitution: rootBodyDefaults?.restitution,
      friction: rootBodyDefaults?.friction,
      useGravity: rootBodyDefaults?.useGravity,
      collisionEnabled: rootBodyDefaults?.collisionEnabled,
      seats: this.getComponentSeats(sourceRootId),
      ...(this.getComponentDecorations(sourceRootId).length ? { decorations: this.getComponentDecorations(sourceRootId) } : {})
    };
  }

  /**
   * Serialize several independent component subtrees under one explicit root.
   * The root may own no voxels; every selected subtree root becomes its child.
  */
  serializeSubtrees(rootIds: string[]) {
    const normalizedRoots: string[] = (rootIds || []).map(id => String(id || '')).filter(Boolean);
    const requestedRoots = [...new Set<string>(normalizedRoots)];
    if (requestedRoots.includes(this.rootComponentId)) return this.serializeSubtree(this.rootComponentId);
    const requestedSet = new Set(requestedRoots);
    const roots = requestedRoots.filter(id => {
      let parentId = this.childDefinitions.get(id)?.parentId;
      while (parentId && parentId !== this.rootComponentId) {
        if (requestedSet.has(parentId)) return false;
        parentId = this.childDefinitions.get(parentId)?.parentId;
      }
      return true;
    });
    if (roots.length === 0) return null;
    if (roots.length === 1) return this.serializeSubtree(roots[0]);

    const nodeIds = new Set<string>();
    for (const id of roots) {
      for (const sub of this.collectSubtreeNodeIds(id)) nodeIds.add(sub);
    }
    const syntheticRootId = uniqueInstalledComponentId('selection', new Set(nodeIds));

    const blocks = this.blocks
      .filter(b => nodeIds.has(b.entityId || this.rootComponentId))
      .map(b => ({
        localX: b.localX,
        localY: b.localY,
        localZ: b.localZ,
        size: b.size || 1,
        color: b.color === undefined ? undefined : normalizeColor(b.color),
        materialId: normalizeVoxelMaterialId(b.materialId),
        block: b.block,
        ...(b.part ? { part: b.part } : {}),
        entityId: b.entityId || this.rootComponentId
      }));

    const childEntities = [...this.childDefinitions.values()]
      .filter(d => nodeIds.has(d.id))
      .sort((left, right) => compareIds(left.id, right.id))
      .map(d => this.serializeChildDefinition(
        d,
        roots.includes(d.id) || !nodeIds.has(d.parentId) ? syntheticRootId : d.parentId
      ));

    const scripts = [...this.nodeScripts.entries()]
      .filter(([id]) => nodeIds.has(id))
      .sort(([left], [right]) => compareComponentIds(left, right))
      .map(([id, code]) => ({ id, code, language: 'assemblyscript' }));

    const enabled = [...this.entityNodes.keys()]
      .filter(id => nodeIds.has(id))
      .sort(compareComponentIds)
      .map(id => ({ id, enabled: this.isNodeScriptEnabled(id) }));
    const constraints = [...this.constraintDefinitions.values()]
      .filter(constraint => nodeIds.has(constraint.bodyB)
        && (constraint.bodyA === null || nodeIds.has(constraint.bodyA)))
      .sort((left, right) => compareIds(left.id, right.id))
      .map(constraint => ({ ...constraint, limits: constraint.limits ? { ...constraint.limits } : null }));

    return {
      name: `Entity ${roots.length} components`,
      rootComponentId: syntheticRootId,
      nodeCount: 1 + childEntities.length,
      blockCount: blocks.length,
      blocks,
      childEntities,
      scripts,
      enabled,
      constraints,
      anchorRotation: new THREE.Quaternion().toArray(),
      bodyType: this.getNodeDefaultBodyConfig(this.rootComponentId)?.bodyType || this.bodyType,
      restitution: this.getNodeDefaultBodyConfig(this.rootComponentId)?.restitution ?? this.restitution,
      friction: this.getNodeDefaultBodyConfig(this.rootComponentId)?.friction ?? this.friction,
      useGravity: this.getNodeDefaultBodyConfig(this.rootComponentId)?.useGravity ?? this.useGravity,
      collisionEnabled: this.getNodeDefaultBodyConfig(this.rootComponentId)?.collisionEnabled ?? this.collisionEnabled,
      seats: []
    };
  }

  /** Collect the ids of a node and all descendants. */
  collectSubtreeNodeIds(rootNodeId: string): Set<string> {
    const ids = new Set<string>();
    const walk = (id: string) => {
      if (ids.has(id)) return;
      ids.add(id);
      const nodes = [...this.entityNodes.values()]
        .sort((left, right) => compareComponentIds(left.id, right.id));
      for (const node of nodes) {
        if (node.parentId === id) walk(node.id);
      }
    };
    walk(rootNodeId);
    return ids;
  }

  /**
   * Instantiate an inventory entity as one reusable component subtree inside
   * this entity. The inventory root becomes a rigidly attached kinematic child;
   * its descendants retain their authored bodies, scripts, seats, and internal
   * constraints. The operation validates completely before mutating the tree.
   */
  installEntitySlot(
    slot: InventoryInput | null,
    parentNodeId = this.rootComponentId,
    placementOrigin = new THREE.Vector3(),
    preparedBlocks: RuntimeVoxel[] | null = null,
    placementRotation: THREE.Quaternion | number[] | null = null
  ) {
    const fail = (reason: string) => Object.freeze({ ok: false, reason });
    const parentId = String(parentNodeId || this.rootComponentId);
    const parentNode = this.entityNodes.get(parentId);
    if (!parentNode) return fail('target_component_missing');
    if (!this.canEditInternalSelection()) return fail('target_not_stopped');
    if (!slot || !Array.isArray(slot.blocks) || slot.blocks.length === 0) return fail('empty_entity');
    if ((slot.childEntities !== undefined && !Array.isArray(slot.childEntities))
      || (slot.scripts !== undefined && !Array.isArray(slot.scripts))
      || (slot.enabled !== undefined && !Array.isArray(slot.enabled))
      || (slot.constraints !== undefined && !Array.isArray(slot.constraints))) {
      return fail('invalid_entity_slot');
    }

    const origin = placementOrigin?.isVector3
      ? placementOrigin.clone()
      : new THREE.Vector3(Number(placementOrigin?.x), Number(placementOrigin?.y), Number(placementOrigin?.z));
    if (![origin.x, origin.y, origin.z].every(Number.isFinite)) return fail('invalid_placement');
    const worldRotation = asQuaternion(placementRotation);

    const sourceRootId = String(slot.rootComponentId || '');
    if (!isValidComponentId(sourceRootId)) return fail('invalid_root_component_id');
    const sourceDefinitions = Array.isArray(slot.childEntities) ? slot.childEntities : [];
    const sourceIds = new Set<string>([sourceRootId]);
    const sourceParents = new Map<string, string | null>([[sourceRootId, null]]);
    for (const definition of sourceDefinitions) {
      const id = String(definition?.id || '');
      const sourceParentId = String(definition?.parentId || '');
      if (!isValidComponentId(id) || sourceIds.has(id)) return fail('invalid_component_ids');
      sourceIds.add(id);
      sourceParents.set(id, sourceParentId);
    }
    for (const [id, sourceParentId] of sourceParents) {
      if (id !== sourceRootId && (!sourceIds.has(String(sourceParentId)) || sourceParentId === id)) {
        return fail('invalid_component_hierarchy');
      }
    }

    const sourceDepths = new Map<string, number>([[sourceRootId, 0]]);
    const sourceDepth = (id: string, visiting = new Set<string>()): number => {
      if (sourceDepths.has(id)) return sourceDepths.get(id)!;
      if (visiting.has(id)) return Number.POSITIVE_INFINITY;
      visiting.add(id);
      const sourceParentId = sourceParents.get(id);
      const depth = sourceParentId ? sourceDepth(sourceParentId, visiting) + 1 : 0;
      visiting.delete(id);
      sourceDepths.set(id, depth);
      return depth;
    };
    const maxSourceDepth = Math.max(...[...sourceIds].map(id => sourceDepth(id)));
    let targetDepth = 0;
    let targetAncestor: EntityNode | undefined = parentNode;
    const targetAncestors = new Set<string>();
    while (targetAncestor?.parentId) {
      if (targetAncestors.has(targetAncestor.id)) return fail('invalid_target_hierarchy');
      targetAncestors.add(targetAncestor.id);
      targetDepth += 1;
      targetAncestor = this.entityNodes.get(targetAncestor.parentId);
    }
    if (!Number.isFinite(maxSourceDepth)
      || targetDepth + 1 + maxSourceDepth > MAX_ENTITY_HIERARCHY_DEPTH) {
      return fail('hierarchy_too_deep');
    }
    if (this.entityNodes.size + sourceIds.size > MAX_ENTITY_COMPONENTS) return fail('too_many_components');
    const sourceDecorationCount = normalizeDecorations(slot.decorations).length
      + sourceDefinitions.reduce((sum, definition) => sum + normalizeDecorations(definition.decorations).length, 0);
    if (this.getDecorationCount() + sourceDecorationCount > MAX_ENTITY_DECORATIONS) return fail('too_many_decorations');

    const sourceBlocks = (Array.isArray(preparedBlocks) ? preparedBlocks : slot.blocks).map(block => ({
      localX: Number(block?.localX),
      localY: Number(block?.localY),
      localZ: Number(block?.localZ),
      size: Number(block?.size) || 1,
      color: block?.color,
      materialId: normalizeVoxelMaterialId(block?.materialId),
      block: block?.block,
      part: block?.part,
      entityId: String(block?.entityId || '')
    }));
    if (this.blocks.length + sourceBlocks.length > MAX_ENTITY_BLOCKS) return fail('too_many_blocks');
    if (sourceBlocks.some(block => (
      !sourceIds.has(block.entityId)
      || ![block.localX, block.localY, block.localZ, block.size].every(Number.isFinite)
      || block.size <= 0
    ))) return fail('invalid_blocks');

    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    const sourceBounds = new Map<string, { min: THREE.Vector3; max: THREE.Vector3 }>();
    for (const block of sourceBlocks) {
      minX = Math.min(minX, block.localX); minY = Math.min(minY, block.localY); minZ = Math.min(minZ, block.localZ);
      maxX = Math.max(maxX, block.localX + block.size);
      maxY = Math.max(maxY, block.localY + block.size);
      maxZ = Math.max(maxZ, block.localZ + block.size);
      let bounds = sourceBounds.get(block.entityId);
      if (!bounds) {
        bounds = {
          min: new THREE.Vector3(Infinity, Infinity, Infinity),
          max: new THREE.Vector3(-Infinity, -Infinity, -Infinity)
        };
        sourceBounds.set(block.entityId, bounds);
      }
      bounds.min.set(
        Math.min(bounds.min.x, block.localX),
        Math.min(bounds.min.y, block.localY),
        Math.min(bounds.min.z, block.localZ)
      );
      bounds.max.set(
        Math.max(bounds.max.x, block.localX + block.size),
        Math.max(bounds.max.y, block.localY + block.size),
        Math.max(bounds.max.z, block.localZ + block.size)
      );
    }
    if ([...sourceBounds.values()].some(bounds => (
      bounds.max.x - bounds.min.x > MAX_ENTITY_BOUNDS
      || bounds.max.y - bounds.min.y > MAX_ENTITY_BOUNDS
      || bounds.max.z - bounds.min.z > MAX_ENTITY_BOUNDS
    ))) return fail('component_bounds_too_large');

    const sourceRootPivot = isFiniteVector3Array(slot.rootPivotOverride)
      ? new THREE.Vector3().fromArray(slot.rootPivotOverride) : new THREE.Vector3(
      (minX + maxX) / 2,
      (minY + maxY) / 2,
      (minZ + maxZ) / 2
    );
    const desiredRootWorldPosition = origin.clone().add(
      sourceRootPivot.clone().applyQuaternion(worldRotation)
    );
    const installedRootPivot = this.worldToLocal(desiredRootWorldPosition);
    const coordinateOffset = installedRootPivot.clone().sub(sourceRootPivot);

    const reservedIds = new Set(this.entityNodes.keys());
    const idMap = new Map<string, string>();
    const installedRootId = uniqueInstalledComponentId(
      sourceRootId,
      reservedIds
    );
    idMap.set(sourceRootId, installedRootId);
    for (const definition of sourceDefinitions) {
      const sourceId = String(definition.id);
      const preferred = reservedIds.has(sourceId) ? `${installedRootId}_${sourceId}` : sourceId;
      idMap.set(sourceId, uniqueInstalledComponentId(preferred, reservedIds));
    }

    const remappedBlocks = sourceBlocks.map(block => ({
      ...block,
      localX: block.localX + coordinateOffset.x,
      localY: block.localY + coordinateOffset.y,
      localZ: block.localZ + coordinateOffset.z,
      entityId: idMap.get(block.entityId)
    }));
    if (remappedBlocks.some(block => (
      !block.entityId || ![block.localX, block.localY, block.localZ].every(Number.isFinite)
    ))) return fail('invalid_transformed_blocks');

    parentNode.group.updateWorldMatrix(true, false);
    const installedLocalPosition = parentNode.group.worldToLocal(desiredRootWorldPosition.clone());
    const installedLocalRotation = parentNode.group
      .getWorldQuaternion(new THREE.Quaternion())
      .invert()
      .multiply(worldRotation);
    const installedDefinitions: RuntimeChild[] = [{
      id: installedRootId,
      name: normalizeInventoryName(slot.name),
      parentId,
      pivot: installedRootPivot.toArray(),
      localPosition: installedLocalPosition.toArray(),
      localRotation: installedLocalRotation.toArray(),
      anchorRotation: asQuaternion(slot.anchorRotation).toArray(),
      bodyType: BodyType.KINEMATIC,
      ...(slot.mass === undefined ? {} : { mass: Number(slot.mass) }),
      restitution: clampUnit(slot.restitution, this.restitution),
      friction: clampUnit(slot.friction, this.friction),
      useGravity: false,
      collisionEnabled: slot.collisionEnabled !== false,
      seats: cloneScriptData(slot.seats || [], []),
      decorations: offsetDecorations(slot.decorations, coordinateOffset.toArray())
    }];
    for (const definition of sourceDefinitions) {
      const pivot = isFiniteVector3Array(definition.pivot)
        ? new THREE.Vector3().fromArray(definition.pivot).add(coordinateOffset).toArray()
        : installedRootPivot.toArray();
      const installedId = idMap.get(String(definition.id));
      const installedParentId = idMap.get(String(definition.parentId || ''));
      if (!installedId || !installedParentId) return fail('invalid_component_hierarchy');
      const installedDefinition = this.normalizeChildDefinition(
        definition,
        installedId,
        installedParentId
      );
      installedDefinition.pivot = pivot;
      if (definition.decorations?.length) installedDefinition.decorations = offsetDecorations(definition.decorations, coordinateOffset.toArray());
      installedDefinitions.push(installedDefinition);
    }

    const changedChildIds = new Map<string, string>();
    for (const [sourceId, installedId] of idMap) {
      if (sourceId !== sourceRootId && sourceId !== installedId) changedChildIds.set(sourceId, installedId);
    }
    const scriptIds = new Set<string>();
    const installedScripts: Array<{ id: string; code: string; enabled: boolean }> = [];
    const enabledById = new Map((slot.enabled || []).map(entry => [String(entry.id || ''), entry.enabled !== false]));
    let addedScriptBytes = 0;
    for (const entry of slot.scripts || []) {
      const sourceId = String(entry?.id || '');
      const installedId = idMap.get(sourceId);
      if (!installedId || scriptIds.has(sourceId) || typeof entry?.code !== 'string') return fail('invalid_scripts');
      const code = remapEntityScriptChildIds(entry.language === 'assemblyscript' ? entry.code : '', changedChildIds);
      if (validateEntityScriptSyntax(code)) return fail('invalid_scripts');
      scriptIds.add(sourceId);
      addedScriptBytes += new TextEncoder().encode(code).byteLength;
      installedScripts.push({ id: installedId, code, enabled: enabledById.get(sourceId) !== false });
    }
    const currentScriptBytes = [...this.nodeScripts.values()]
      .reduce((total, code) => total + new TextEncoder().encode(String(code || '')).byteLength, 0);
    if (currentScriptBytes + addedScriptBytes > MAX_ENTITY_TOTAL_SCRIPT_BYTES) return fail('scripts_too_large');

    const installedConstraints = [];
    let skippedExternalConstraints = 0;
    const reservedConstraintIds = new Set(this.constraintDefinitions.keys());
    for (const source of slot.constraints || []) {
      const bodyA = source?.bodyA === null ? null : String(source?.bodyA || '');
      const bodyB = String(source?.bodyB || '');
      if (bodyA === null) {
        skippedExternalConstraints += 1;
        continue;
      }
      if (!idMap.has(bodyA) || !idMap.has(bodyB) || bodyA === bodyB) return fail('invalid_constraints');
      const preferredId = installedIdCandidate(
        source?.id || `${source?.type || 'point'}_${bodyA}_${bodyB}`,
        'constraint'
      );
      const id = uniqueInstalledConstraintId(preferredId, reservedConstraintIds);
      installedConstraints.push({
        ...cloneScriptData(source, {}),
        id,
        bodyA: idMap.get(bodyA),
        bodyB: idMap.get(bodyB)
      });
    }
    if (this.constraintDefinitions.size + installedConstraints.length > MAX_ENTITY_CONSTRAINTS) {
      return fail('too_many_constraints');
    }

    const previous = {
      blocks: this.blocks,
      childDefinitions: new Map(this.childDefinitions),
      constraintDefinitions: new Map(this.constraintDefinitions),
      nodeScripts: new Map(this.nodeScripts),
      compiledNodeScripts: new Map(this.compiledNodeScripts),
      nodeScriptErrors: new Map(this.nodeScriptErrors),
      nodeScriptEnabled: new Map(this.nodeScriptEnabled),
      componentVariables: new Map(this.componentVariables),
      scriptStatus: this.scriptStatus,
      scriptError: this.scriptError,
      physicsSimulationEnabled: this.physicsSimulationEnabled
    };

    try {
      this.blocks = [...this.blocks, ...remappedBlocks];
      for (const definition of installedDefinitions) {
        this.childDefinitions.set(definition.id, definition);
      }
      this.rebuildAfterBlockChange('install', installedRootId, {
        parentId,
        installedRootId,
        installedComponents: installedDefinitions.length,
        installedBlocks: remappedBlocks.length
      });
      for (const constraint of installedConstraints) {
        if (!this.createConstraint(constraint)) throw new Error('constraint_install_failed');
      }
      for (const script of installedScripts) {
        if (!this.setNodeScript(script.id, script.code)) throw new Error('script_install_failed');
        this.setNodeScriptEnabled(script.id, script.enabled);
      }
      // Structural edits are allowed only while scripts are stopped. Installing
      // scripts must not implicitly start the target entity's code.
      this.stopAllNodeScripts({ resetDynamicPoses: true });
      this.setPhysicsSimulationEnabled(previous.physicsSimulationEnabled);
      return Object.freeze({
        ok: true,
        rootId: installedRootId,
        parentId,
        componentCount: installedDefinitions.length,
        blockCount: remappedBlocks.length,
        skippedExternalConstraints
      });
    } catch (error) {
      for (const id of idMap.values()) this.scriptRuntimeClient.setScript(id, '');
      this.blocks = previous.blocks;
      this.childDefinitions = previous.childDefinitions;
      this.constraintDefinitions = previous.constraintDefinitions;
      this.nodeScripts = previous.nodeScripts;
      this.compiledNodeScripts = previous.compiledNodeScripts;
      this.nodeScriptErrors = previous.nodeScriptErrors;
      this.nodeScriptEnabled = previous.nodeScriptEnabled;
      this.componentVariables = previous.componentVariables;
      this.scriptStatus = previous.scriptStatus;
      this.scriptError = previous.scriptError;
      this.rebuildAfterBlockChange('change', parentId);
      this.setPhysicsSimulationEnabled(previous.physicsSimulationEnabled);
      for (const [id, code] of this.nodeScripts) this.scriptRuntimeClient.setScript(id, code || '');
      return fail(error instanceof Error ? error.message : 'install_failed');
    }
  }

  /**
   * Remove a child component and every descendant owned by it.
   *
   * The root is owned by ContraptionManager and must be removed there so the
   * scene, physics registry, active controls, and public entity queries are all
   * cleaned up together. This method therefore handles child subtrees only.
   */
  removeComponentSubtree(rootNodeId: string) {
    const rootId = String(rootNodeId || '');
    const subtreeRoot = this.entityNodes.get(rootId);
    if (!subtreeRoot || subtreeRoot.parentId === null) return null;

    const nodeIds = this.collectSubtreeNodeIds(rootId);
    const removedBlocks = this.blocks.filter(block => nodeIds.has(block.entityId || this.rootComponentId));
    const standard = removedBlocks.filter(block => (block.size || 1) >= 1).length;
    const micro = removedBlocks.length - standard;

    this.clearSubtreeHighlight();
    if (this.selectedNodeId && nodeIds.has(this.selectedNodeId)) this.setHighlightedNode(null);
    if (this.focusedHighlightNodeId && nodeIds.has(this.focusedHighlightNodeId)) this.clearGlueSelection();

    this.blocks = this.blocks.filter(block => !nodeIds.has(block.entityId || this.rootComponentId));
    for (const id of nodeIds) {
      this.scriptRuntimeClient.setScript(id, '');
      this.childDefinitions.delete(id);
      this.nodeScripts.delete(id);
      this.pendingScriptCompilation.delete(id);
      this.compiledNodeScripts.delete(id);
      this.nodeScriptErrors.delete(id);
      this.nodeScriptEnabled.delete(id);
      this.componentVariables.delete(id);
      this.childScriptApis.delete(id);
      this.runtimeBodyConfigDefaults.delete(id);
      this.runtimeDecorations.delete(id);
    }
    for (const [id, constraint] of this.constraintDefinitions) {
      if ((constraint.bodyA !== null && nodeIds.has(constraint.bodyA)) || nodeIds.has(constraint.bodyB)) {
        this.constraintDefinitions.delete(id);
      }
    }

    this.rebuildAfterBlockChange('remove', rootId);
    return Object.freeze({
      nodeId: rootId,
      removed: removedBlocks.length,
      standard,
      micro,
      components: nodeIds.size
    });
  }

  /** The authored name; display callers fall back to the id when empty. */
  getComponentName(nodeId: string = this.rootComponentId): string {
    return nodeId === this.rootComponentId
      ? this.rootComponentName
      : (this.childDefinitions.get(nodeId)?.name || '');
  }

  setComponentName(nodeId: string, name: string): boolean {
    if (!this.entityNodes.has(nodeId) || typeof name !== 'string') return false;
    const normalized = normalizeInventoryName(name);
    if (nodeId === this.rootComponentId) this.rootComponentName = normalized;
    else this.childDefinitions.get(nodeId)!.name = normalized;
    this.markDefinitionChanged();
    return true;
  }

  /**
   * Inspector view of one component. The flat fields (bodyType/mass/restitution/
   * friction/useGravity/collisionEnabled) are the persisted defaults — what the
   * Entity Editor's "Defaults" tab edits and Stop restores. `runtimeBody` is the
   * live rigid-body snapshot for the read-only "Runtime" tab.
   */
  getNodeProperties(nodeId: string = this.rootComponentId) {
    const id = String(nodeId || this.rootComponentId);
    const node = this.entityNodes.get(id);
    if (!node) return null;
    const isRoot = node.parentId === null;
    const blocks = this.blocks.filter(b => (b.entityId || this.rootComponentId) === id);
    const volume = blocks.reduce((sum, b) => sum + Math.pow(b.size || 1, 3), 0);
    this.rootGroup.updateMatrixWorld(true);
    const localPosition = isRoot ? new THREE.Vector3() : node.localPosition.clone();
    // The root node's stored local quaternion is intentionally identity because
    // its live transform belongs to rootGroup. Showing it in the inspector made
    // a rotated root look unrotated, so use the same value exposed by
    // self.getLocalRotation().
    const localQuaternion = isRoot ? this.quaternion.clone() : node.localQuaternion.clone();
    const worldPosition = isRoot
      ? this.position.clone()
      : node.group.getWorldPosition(new THREE.Vector3());
    const worldQuaternion = isRoot
      ? this.quaternion.clone()
      : node.group.getWorldQuaternion(new THREE.Quaternion());
    const localEuler = new THREE.Euler().setFromQuaternion(localQuaternion, 'YXZ');
    const defaults = this.getNodeDefaultBodyConfig(id);
    const liveBody = this.getRigidBody(id);
    const round = (value: number, digits = 2) => {
      const rounded = Number(Number(value || 0).toFixed(digits));
      return Object.is(rounded, -0) ? 0 : rounded;
    };
    const vector = (value: THREE.Vector3, digits = 2) => value.toArray().map(part => round(part, digits));
    const quaternion = (value: THREE.Quaternion) => value.toArray().map(part => round(part, 4));
    const runtimeBody = liveBody
      ? {
        bodyType: liveBody.type,
        mass: liveBody.mass,
        restitution: liveBody.restitution,
        friction: liveBody.friction,
        useGravity: this.getNodeGravityEnabled(id),
        collisionEnabled: this.getNodeCollisionEnabled(id),
        simulationEnabled: liveBody.simulationEnabled !== false,
        isOnGround: !!liveBody.isOnGround,
        position: vector(liveBody.position),
        quaternion: quaternion(liveBody.quaternion),
        centerOfMassLocal: vector(liveBody.centerOfMassLocal),
        velocity: vector(liveBody.velocity),
        angularVelocity: vector(liveBody.angularVelocity),
        speed: round(liveBody.velocity.length()),
        angularSpeed: round(liveBody.angularVelocity.length()),
        rpm: round(liveBody.angularVelocity.length() * 60 / (Math.PI * 2), 1)
      }
      : null;

    return {
      id: node.id,
      name: this.getComponentName(id),
      parentId: node.parentId,
      kind: node.parentId === null ? 'root' : 'child',
      bodyType: defaults?.bodyType || this.getNodeBodyType(id),
      mass: normalizeBodyMass(defaults?.mass) ?? defaultBodyMass(blocks),
      restitution: defaults?.restitution ?? this.restitution,
      friction: defaults?.friction ?? this.friction,
      useGravity: defaults?.useGravity ?? true,
      collisionEnabled: defaults?.collisionEnabled ?? true,
      runtimeBody,
      constraintCount: this.getConstraints(id).length,
      blockCount: blocks.length,
      volume: Number(volume.toFixed(2)),
      pivot: vector(node.pivotLocal),
      anchorQuaternion: quaternion(node.anchorQuaternion),
      restLocalPosition: isRoot ? null : vector(node.initialLocalPosition || node.localPosition),
      restLocalQuaternion: isRoot ? null : quaternion(node.initialLocalQuaternion || node.localQuaternion),
      localPosition: vector(localPosition),
      localQuaternion: quaternion(localQuaternion),
      worldPosition: vector(worldPosition),
      worldQuaternion: quaternion(worldQuaternion),
      localEuler: [
        round(localEuler.x * 180 / Math.PI, 1),
        round(localEuler.y * 180 / Math.PI, 1),
        round(localEuler.z * 180 / Math.PI, 1)
      ],
      rpm: round(node.localAngularVelocity.length() * 60 / (Math.PI * 2), 1),
      hasScript: !!(this.getNodeScript(id) && this.getNodeScript(id).trim().length > 0),
      isScriptEnabled: this.isNodeScriptEnabled(id),
      scriptError: this.nodeScriptErrors.get(id) || (isRoot ? this.scriptError : null) || null,
      stateKeyCount: Object.keys(this.getComponentState(id)).length
    };
  }

  /** Rename a globally unique non-root component id. */
  renameChildEntity(oldId: string, newId: string) {
    if (!oldId || !newId || oldId === newId) return false;
    const cleanNewId = String(newId).trim();
    if (!isValidComponentId(cleanNewId)
      || this.entityNodes.has(cleanNewId)
      || this.childDefinitions.has(cleanNewId)) return false;

    const node = this.entityNodes.get(oldId);
    const def = this.childDefinitions.get(oldId);
    if (!node || node.parentId === null) return false;

    // Update blocks
    for (const block of this.blocks) {
      if (block.entityId === oldId) block.entityId = cleanNewId;
    }

    // Update child definition
    if (def) {
      this.childDefinitions.delete(oldId);
      def.id = cleanNewId;
      this.childDefinitions.set(cleanNewId, def);
    }

    // Update scripts
    if (this.nodeScripts.has(oldId)) {
      const s = this.nodeScripts.get(oldId)!;
      this.nodeScripts.delete(oldId);
      this.nodeScripts.set(cleanNewId, s);
      this.scriptRuntimeClient.setScript(oldId, '');
      if (this.pendingScriptCompilation.delete(oldId)) this.pendingScriptCompilation.add(cleanNewId);
      else this.scriptRuntimeClient.setScript(cleanNewId, s || '');
    }
    if (this.compiledNodeScripts.has(oldId)) {
      const c = this.compiledNodeScripts.get(oldId)!;
      this.compiledNodeScripts.delete(oldId);
      this.compiledNodeScripts.set(cleanNewId, c);
    }
    if (this.nodeScriptErrors.has(oldId)) {
      this.nodeScriptErrors.set(cleanNewId, this.nodeScriptErrors.get(oldId)!);
      this.nodeScriptErrors.delete(oldId);
    }
    if (this.nodeScriptEnabled.has(oldId)) {
      const en = this.nodeScriptEnabled.get(oldId)!;
      this.nodeScriptEnabled.delete(oldId);
      this.nodeScriptEnabled.set(cleanNewId, en);
    }
    if (this.componentVariables.has(oldId)) {
      const state = this.componentVariables.get(oldId)!;
      this.componentVariables.delete(oldId);
      this.componentVariables.set(cleanNewId, state);
    }
    if (this.runtimeBodyConfigDefaults.has(oldId)) {
      const defaults = this.runtimeBodyConfigDefaults.get(oldId);
      this.runtimeBodyConfigDefaults.delete(oldId);
      this.runtimeBodyConfigDefaults.set(cleanNewId, defaults);
    }
    if (this.runtimeDecorations.has(oldId)) {
      this.runtimeDecorations.set(cleanNewId, this.runtimeDecorations.get(oldId)!);
      this.runtimeDecorations.delete(oldId);
    }

    // Update children's parentId
    for (const childDef of this.childDefinitions.values()) {
      if (childDef.parentId === oldId) childDef.parentId = cleanNewId;
    }
    for (const constraint of this.constraintDefinitions.values()) {
      if (constraint.bodyA === oldId) constraint.bodyA = cleanNewId;
      if (constraint.bodyB === oldId) constraint.bodyB = cleanNewId;
    }

    const wasSelected = this.selectedNodeId === oldId;
    const wasFocused = this.focusedHighlightNodeId === oldId;
    const renamedSubtreeIds = this.subtreeHighlightBoxes.length > 0
      && this.subtreeHighlightBoxes.every(entry => typeof entry.nodeId === 'string')
      && this.subtreeHighlightBoxes.some(entry => entry.nodeId === oldId)
      ? this.subtreeHighlightBoxes.map(entry => entry.nodeId === oldId ? cleanNewId : entry.nodeId)
      : null;
    this.rebuildEntityHierarchy();
    if (wasSelected) {
      this.setHighlightedNode(cleanNewId);
    }
    if (wasFocused) {
      this.setFocusHighlight(cleanNewId, true);
      this.updateGlueSelectionPulse();
    }
    if (renamedSubtreeIds) {
      this.highlightSubtree(renamedSubtreeIds);
    }
    return true;
  }

  restartScript() {
    if (this.scriptCode) {
      this.setScript(this.scriptCode);
    }
  }

  log(message: unknown, kind?: EntityOutputKind, nodeId?: string) {
    const text = String(message);
    this.output.append({ kind: kind ?? (text.startsWith('[ERR]') ? 'error' : text.startsWith('[WARN]') ? 'warning' : 'system'), text, nodeId });
    const timeStr = (this.scriptRuntime || 0).toFixed(2);
    this.scriptLogs.push(`[${timeStr}s] ${message}`);
    if (this.scriptLogs.length > 40) {
      this.scriptLogs.shift();
    }
  }

  // =========================================================================
  // PROGRAMMABLE FORCES API (force interface exposed to scripts)
  // =========================================================================

  /**
   * Apply a force in World Coordinates (Newtons)
   */
  applyForce(forceVec: unknown) {
    if (this.bodyType !== BodyType.DYNAMIC) return;
    const force = boundedBodyVector(forceVec);
    if (!force) return;
    this.appliedForces.add(force);
    this.clampControlOutput();
  }

  /**
   * Apply a force in Entity Local Coordinates (Newtons)
   * Local axes: +X Right, +Y Up, -Z Forward (head of ship)
   */
  applyLocalForce(localForceVec: unknown) {
    if (this.bodyType !== BodyType.DYNAMIC) return;
    const local = boundedBodyVector(localForceVec);
    if (!local) return;
    // Rotate to world coordinates
    local.applyQuaternion(this.quaternion);
    this.appliedForces.add(local);
    this.clampControlOutput();
  }

  /**
   * Apply a world-space force at an entity-local point. The off-center force
   * produces torque using tau = r x F, so translation and rotation share one
   * physically meaningful primitive.
   */
  applyForceAt(forceVec: unknown, localPosition: unknown) {
    if (this.bodyType !== BodyType.DYNAMIC) return;
    const force = boundedBodyVector(forceVec);
    const localPoint = boundedBodyVector(localPosition);
    if (!force || !localPoint) return;
    const worldLever = localPoint.sub(this.localCenter).applyQuaternion(this.quaternion);

    this.appliedForces.add(force);
    this.appliedTorques.add(worldLever.cross(force));
    this.clampControlOutput();
  }

  /**
   * Apply rotational Torque (N*m)
   * [torqueX (Pitch), torqueY (Yaw), torqueZ (Roll)]
   */
  applyTorque(torqueVec: unknown) {
    if (this.bodyType !== BodyType.DYNAMIC) return;
    const torque = boundedBodyVector(torqueVec);
    if (!torque) return;
    this.appliedTorques.add(torque);
    this.clampControlOutput();
  }

  clampControlOutput() {
    const forceLength = this.appliedForces.length();
    if (!Number.isFinite(forceLength)) {
      this.appliedForces.set(0, 0, 0);
    }
    else if (forceLength > this.maxForce) {
      this.appliedForces.multiplyScalar(this.maxForce / forceLength);
    }

    const torqueLength = this.appliedTorques.length();
    if (!Number.isFinite(torqueLength)) {
      this.appliedTorques.set(0, 0, 0);
    }
    else if (torqueLength > this.maxTorque) {
      this.appliedTorques.multiplyScalar(this.maxTorque / torqueLength);
    }

    this.powerUtilization = Math.max(
      this.appliedForces.length() / this.maxForce,
      this.appliedTorques.length() / this.maxTorque
    );
  }

  // =========================================================================
  // BOUNDS & MESH GENERATION
  // =========================================================================

  private static get COLLISION_REGION_SIZE(): number {
    return 32 * MICRO_DIVISIONS;
  }

  private static getCollisionRegionKey(x: number, y: number, z: number): string {
    const reg = Contraption.COLLISION_REGION_SIZE;
    return `${Math.floor(x / reg)},${Math.floor(y / reg)},${Math.floor(z / reg)}`;
  }

  buildCollisionCells() {
    this.nodeBlockBoundsCache = null;
    this.blockMap = new Map();
    const cells = new Map<string, { x: number; y: number; z: number; span: number }>();
    const entries = new Map<string, { x: number; y: number; z: number; span: number; entityId: string }>();
    for (const block of this.blocks) {
      const size = block.size || 1;
      const span = Math.max(1, Math.round(size / MICRO_SIZE));
      const x = Math.floor(block.localX / MICRO_SIZE + 1e-6);
      const y = Math.floor(block.localY / MICRO_SIZE + 1e-6);
      const z = Math.floor(block.localZ / MICRO_SIZE + 1e-6);
      const entityId = block.entityId || this.rootComponentId;
      // Whole voxels fill their 1x1 cell, micro voxels only their MICRO_SIZE cell.
      const cellKey = span > 1
        ? `s:${Math.floor(x / MICRO_DIVISIONS)},${Math.floor(y / MICRO_DIVISIONS)},${Math.floor(z / MICRO_DIVISIONS)}`
        : `m:${x},${y},${z}`;
      this.blockMap.set(cellKey, block.block);
      const boxKey = `${x},${y},${z}:${span}`;
      if (!cells.has(boxKey)) cells.set(boxKey, { x, y, z, span });
      const entryKey = `${entityId}:${boxKey}`;
      if (!entries.has(entryKey)) entries.set(entryKey, { x, y, z, span, entityId });
    }
    this.collisionCells = [...cells.values()];
    this.collisionEntries = [...entries.values()];
    this.collisionCellMap = cells;
    this.collisionEntryMap = entries;
    this.lastBlocksSet = new Set(this.blocks);

    // A voxel completely enclosed by six same-resolution neighbours cannot
    // reach an exterior terrain contact. Keeping a conservative surface set
    // avoids thousands of invisible terrain boxes in solid imported
    // structures. Entity/player narrow phase still uses the complete set so a
    // direct editor teleport into a solid can recover from deep penetration.
    const entryKeys = new Set(this.collisionEntries.map(entry => (
      `${entry.entityId}:${entry.x},${entry.y},${entry.z}:${entry.span}`
    )));
    this.collisionSurfaceSet = new Set<string>();
    for (const entry of this.collisionEntries) {
      const { entityId, x, y, z, span } = entry;
      const isEnclosed = [
        [x - span, y, z], [x + span, y, z],
        [x, y - span, z], [x, y + span, z],
        [x, y, z - span], [x, y, z + span]
      ].every(([nx, ny, nz]) => entryKeys.has(`${entityId}:${nx},${ny},${nz}:${span}`));
      if (!isEnclosed) {
        this.collisionSurfaceSet.add(`${entityId}:${x},${y},${z}:${span}`);
      }
    }
    this.collisionSurfaceEntries = this.collisionEntries.filter(entry => (
      this.collisionSurfaceSet.has(`${entry.entityId}:${entry.x},${entry.y},${entry.z}:${entry.span}`)
    ));

    this.collisionRegionPhysicsBoxes = new Map();
    this.collisionRegionTerrainBoxes = new Map();
    this.collisionRegionEntries = new Map();
    this.collisionRegionSurfaceEntries = new Map();

    for (const entry of this.collisionEntries) {
      const regKey = Contraption.getCollisionRegionKey(entry.x, entry.y, entry.z);
      let regMap = this.collisionRegionEntries.get(regKey);
      if (!regMap) this.collisionRegionEntries.set(regKey, regMap = new Map());
      const entryKey = `${entry.entityId}:${entry.x},${entry.y},${entry.z}:${entry.span}`;
      regMap.set(entryKey, entry);
      if (this.collisionSurfaceSet.has(entryKey)) {
        let regSurf = this.collisionRegionSurfaceEntries.get(regKey);
        if (!regSurf) this.collisionRegionSurfaceEntries.set(regKey, regSurf = new Map());
        regSurf.set(entryKey, entry);
      }
    }

    this.voxelCollisionRegionsAllDirty = true;
    this.dirtyCollisionRegions.clear();
    this.collisionCellCount = this.collisionCellMap.size;
    this.invalidateCollisionPoseCache?.();
  }

  updateCollisionIncremental(addedBlocks: RuntimeVoxel[] = [], removedBlocks: RuntimeVoxel[] = []) {
    if (!this.collisionEntryMap || !this.collisionCellMap || !this.collisionSurfaceSet || !this.collisionRegionEntries) {
      this.buildCollisionCells();
      return;
    }
    const dirtyRegions = this.dirtyCollisionRegions;

    for (const block of removedBlocks) {
      const size = block.size || 1;
      const span = Math.max(1, Math.round(size / MICRO_SIZE));
      const x = Math.floor(block.localX / MICRO_SIZE + 1e-6);
      const y = Math.floor(block.localY / MICRO_SIZE + 1e-6);
      const z = Math.floor(block.localZ / MICRO_SIZE + 1e-6);
      const entityId = block.entityId || this.rootComponentId;
      const cellKey = span > 1
        ? `s:${Math.floor(x / MICRO_DIVISIONS)},${Math.floor(y / MICRO_DIVISIONS)},${Math.floor(z / MICRO_DIVISIONS)}`
        : `m:${x},${y},${z}`;
      const boxKey = `${x},${y},${z}:${span}`;
      const entryKey = `${entityId}:${boxKey}`;

      this.blockMap?.delete(cellKey);
      this.collisionCellMap.delete(boxKey);
      this.collisionEntryMap.delete(entryKey);
      this.collisionSurfaceSet.delete(entryKey);

      const regKey = Contraption.getCollisionRegionKey(x, y, z);
      this.collisionRegionEntries?.get(regKey)?.delete(entryKey);
      this.collisionRegionSurfaceEntries?.get(regKey)?.delete(entryKey);
      dirtyRegions.add(regKey);

      const neighbors = [
        [x - span, y, z], [x + span, y, z],
        [x, y - span, z], [x, y + span, z],
        [x, y, z - span], [x, y, z + span]
      ];
      for (const [nx, ny, nz] of neighbors) {
        const nKey = `${entityId}:${nx},${ny},${nz}:${span}`;
        const nEntry = this.collisionEntryMap.get(nKey);
        if (nEntry) {
          this.collisionSurfaceSet.add(nKey);
          const nRegKey = Contraption.getCollisionRegionKey(nx, ny, nz);
          let nRegSurf = this.collisionRegionSurfaceEntries.get(nRegKey);
          if (!nRegSurf) this.collisionRegionSurfaceEntries.set(nRegKey, nRegSurf = new Map());
          nRegSurf.set(nKey, nEntry);
          dirtyRegions.add(nRegKey);
        }
      }
    }

    for (const block of addedBlocks) {
      const size = block.size || 1;
      const span = Math.max(1, Math.round(size / MICRO_SIZE));
      const x = Math.floor(block.localX / MICRO_SIZE + 1e-6);
      const y = Math.floor(block.localY / MICRO_SIZE + 1e-6);
      const z = Math.floor(block.localZ / MICRO_SIZE + 1e-6);
      const entityId = block.entityId || this.rootComponentId;
      const cellKey = span > 1
        ? `s:${Math.floor(x / MICRO_DIVISIONS)},${Math.floor(y / MICRO_DIVISIONS)},${Math.floor(z / MICRO_DIVISIONS)}`
        : `m:${x},${y},${z}`;
      const boxKey = `${x},${y},${z}:${span}`;
      const entryKey = `${entityId}:${boxKey}`;

      this.blockMap?.set(cellKey, block.block);
      const cellObj = { x, y, z, span };
      const entryObj = { x, y, z, span, entityId };
      this.collisionCellMap.set(boxKey, cellObj);
      this.collisionEntryMap.set(entryKey, entryObj);

      const regKey = Contraption.getCollisionRegionKey(x, y, z);
      let regMap = this.collisionRegionEntries.get(regKey);
      if (!regMap) this.collisionRegionEntries.set(regKey, regMap = new Map());
      regMap.set(entryKey, entryObj);
      dirtyRegions.add(regKey);

      const neighbors = [
        [x - span, y, z], [x + span, y, z],
        [x, y - span, z], [x, y + span, z],
        [x, y, z - span], [x, y, z + span]
      ];
      const allEnclosed = neighbors.every(([nx, ny, nz]) => (
        this.collisionEntryMap.has(`${entityId}:${nx},${ny},${nz}:${span}`)
      ));
      if (!allEnclosed) {
        this.collisionSurfaceSet.add(entryKey);
        let regSurf = this.collisionRegionSurfaceEntries.get(regKey);
        if (!regSurf) this.collisionRegionSurfaceEntries.set(regKey, regSurf = new Map());
        regSurf.set(entryKey, entryObj);
      } else {
        this.collisionSurfaceSet.delete(entryKey);
        this.collisionRegionSurfaceEntries?.get(regKey)?.delete(entryKey);
      }

      for (const [nx, ny, nz] of neighbors) {
        const nKey = `${entityId}:${nx},${ny},${nz}:${span}`;
        const nEntry = this.collisionEntryMap.get(nKey);
        if (nEntry) {
          const nRegKey = Contraption.getCollisionRegionKey(nx, ny, nz);
          const nEnclosed = [
            [nx - span, ny, nz], [nx + span, ny, nz],
            [nx, ny - span, nz], [nx, ny + span, nz],
            [nx, ny, nz - span], [nx, ny, nz + span]
          ].every(([nnx, nny, nnz]) => this.collisionEntryMap.has(`${entityId}:${nnx},${nny},${nnz}:${span}`));
          if (nEnclosed) {
            this.collisionSurfaceSet.delete(nKey);
            this.collisionRegionSurfaceEntries?.get(nRegKey)?.delete(nKey);
          } else {
            this.collisionSurfaceSet.add(nKey);
            let nRegSurf = this.collisionRegionSurfaceEntries.get(nRegKey);
            if (!nRegSurf) this.collisionRegionSurfaceEntries.set(nRegKey, nRegSurf = new Map());
            nRegSurf.set(nKey, nEntry);
          }
          dirtyRegions.add(nRegKey);
        }
      }
    }

    this._collisionCellsDirty = true;
    this._collisionEntriesDirty = true;
    this._collisionSurfaceEntriesDirty = true;
    this.collisionCellCount = this.collisionCellMap.size;
    this.invalidateCollisionPoseCache?.();
  }

  calculateBoundsAndCenter() {
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;

    if (this.collisionCellMap) {
      for (const cell of this.collisionCellMap.values()) {
        const x0 = cell.x * MICRO_SIZE, x1 = (cell.x + cell.span) * MICRO_SIZE;
        const y0 = cell.y * MICRO_SIZE, y1 = (cell.y + cell.span) * MICRO_SIZE;
        const z0 = cell.z * MICRO_SIZE, z1 = (cell.z + cell.span) * MICRO_SIZE;
        if (x0 < minX) minX = x0;
        if (y0 < minY) minY = y0;
        if (z0 < minZ) minZ = z0;
        if (x1 > maxX) maxX = x1;
        if (y1 > maxY) maxY = y1;
        if (z1 > maxZ) maxZ = z1;
      }
    } else {
      for (const cell of this.collisionCells) {
        const x0 = cell.x * MICRO_SIZE, x1 = (cell.x + cell.span) * MICRO_SIZE;
        const y0 = cell.y * MICRO_SIZE, y1 = (cell.y + cell.span) * MICRO_SIZE;
        const z0 = cell.z * MICRO_SIZE, z1 = (cell.z + cell.span) * MICRO_SIZE;
        if (x0 < minX) minX = x0;
        if (y0 < minY) minY = y0;
        if (z0 < minZ) minZ = z0;
        if (x1 > maxX) maxX = x1;
        if (y1 > maxY) maxY = y1;
        if (z1 > maxZ) maxZ = z1;
      }
    }

    if (!Number.isFinite(minX)) {
      minX = minY = minZ = 0;
      maxX = maxY = maxZ = 1;
    }

    this.minLocal = new THREE.Vector3(minX, minY, minZ);
    this.maxLocal = new THREE.Vector3(maxX, maxY, maxZ);
    this.size = new THREE.Vector3(
      this.maxLocal.x - this.minLocal.x,
      this.maxLocal.y - this.minLocal.y,
      this.maxLocal.z - this.minLocal.z
    );

    // Initial center offset from origin
    if (!this.localCenter) {
      this.localCenter = new THREE.Vector3(
        (this.minLocal.x + this.maxLocal.x) / 2,
        (this.minLocal.y + this.maxLocal.y) / 2,
        (this.minLocal.z + this.maxLocal.z) / 2
      );
    }

    this.boundingRadius = this.size.length() / 2;
  }

  updateBoundsIncremental(addedBlocks: RuntimeVoxel[] = [], removedBlocks: RuntimeVoxel[] = []) {
    if (!this.minLocal || !this.maxLocal) {
      this.calculateBoundsAndCenter();
      return;
    }
    let boundaryRemoved = false;
    for (const b of removedBlocks) {
      const size = b.size || 1;
      if (Math.abs(b.localX - this.minLocal.x) < 1e-4 ||
        Math.abs(b.localX + size - this.maxLocal.x) < 1e-4 ||
        Math.abs(b.localY - this.minLocal.y) < 1e-4 ||
        Math.abs(b.localY + size - this.maxLocal.y) < 1e-4 ||
        Math.abs(b.localZ - this.minLocal.z) < 1e-4 ||
        Math.abs(b.localZ + size - this.maxLocal.z) < 1e-4) {
        boundaryRemoved = true;
        break;
      }
    }
    if (boundaryRemoved) {
      if (this.pickingVoxelIndexes?.shape === this.collisionCellMap) {
        let indexedCount = 0;
        let minX = Infinity, minY = Infinity, minZ = Infinity;
        let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
        for (const idx of this.pickingVoxelIndexes.indexes.values()) {
          indexedCount += idx.size;
          if (idx.size === 0) continue;
          const b = idx.bounds;
          if (b.minX < minX) minX = b.minX;
          if (b.minY < minY) minY = b.minY;
          if (b.minZ < minZ) minZ = b.minZ;
          if (b.maxX > maxX) maxX = b.maxX;
          if (b.maxY > maxY) maxY = b.maxY;
          if (b.maxZ > maxZ) maxZ = b.maxZ;
        }
        if (indexedCount === this.blocks.length) {
          if (!Number.isFinite(minX)) {
            minX = minY = minZ = 0;
            maxX = maxY = maxZ = 1;
          }
          this.minLocal.set(minX, minY, minZ);
          this.maxLocal.set(maxX, maxY, maxZ);
          this.size.set(maxX - minX, maxY - minY, maxZ - minZ);
          this.boundingRadius = this.size.length() / 2;
          return;
        }
      }
      this.calculateBoundsAndCenter();
      return;
    }
    for (const b of addedBlocks) {
      const size = b.size || 1;
      this.minLocal.x = Math.min(this.minLocal.x, b.localX);
      this.minLocal.y = Math.min(this.minLocal.y, b.localY);
      this.minLocal.z = Math.min(this.minLocal.z, b.localZ);
      this.maxLocal.x = Math.max(this.maxLocal.x, b.localX + size);
      this.maxLocal.y = Math.max(this.maxLocal.y, b.localY + size);
      this.maxLocal.z = Math.max(this.maxLocal.z, b.localZ + size);
    }
    this.size.set(
      this.maxLocal.x - this.minLocal.x,
      this.maxLocal.y - this.minLocal.y,
      this.maxLocal.z - this.minLocal.z
    );
    this.boundingRadius = this.size.length() / 2;
  }

  getWorldCenter(): THREE.Vector3 {
    if (this.localCenter) {
      return this.localToWorld(this.localCenter.clone());
    }
    return this.position.clone();
  }

  initializeEntityHierarchy(childEntities: ChildDefinitionInput[] = []) {
    const definitions = Array.isArray(childEntities)
      ? childEntities
        .slice(0, MAX_ENTITY_COMPONENTS - 1)
        .sort((left, right) => compareComponentIds(left?.id, right?.id))
      : [];
    for (const definition of definitions) {
      const id = typeof definition?.id === 'string' ? definition.id : '';
      if (!isValidComponentId(id) || id === this.rootComponentId || this.childDefinitions.has(id)) continue;
      const requestedParent = String(definition.parentId || this.rootComponentId);
      const parentId = isValidComponentId(requestedParent) && requestedParent !== id
        ? requestedParent
        : this.rootComponentId;
      this.childDefinitions.set(id, this.normalizeChildDefinition(definition, id, parentId));

      // blockKeys is a constructor-only ownership selector, not runtime or
      // serialized component metadata.
      if (!Array.isArray(definition.blockKeys)) continue;
      const ownedCells = new Set(definition.blockKeys.map(key => Array.isArray(key) ? key.join(',') : String(key)));
      for (const block of this.blocks) {
        if (ownedCells.has(collisionCellKey(block))) block.entityId = id;
      }
    }

    if (this.getDecorationCount() > MAX_ENTITY_DECORATIONS) throw new Error('Entity exceeds the decoration limit.');
    this.rebuildEntityHierarchy();
  }

  disposeGroupChildren(group: THREE.Object3D | null | undefined) {
    if (!group) return;
    const geometries = new Set<THREE.BufferGeometry>();
    const materials = new Set<THREE.Material>();
    group.traverse(child => {
      if (child === group || !(child instanceof THREE.Mesh || child instanceof THREE.Line || child instanceof THREE.Points)) return;
      if (child instanceof THREE.InstancedMesh) child.dispose();
      if (child.geometry) geometries.add(child.geometry);
      if (child.material) {
        if (Array.isArray(child.material)) child.material.forEach(material => materials.add(material));
        else materials.add(child.material);
      }
    });
    for (const geometry of geometries) geometry.dispose();
    for (const material of materials) material.dispose();
    group.clear();
  }

  rebuildEntityHierarchy() {
    this.markDefinitionChanged();
    const previousBodies = this.rigidBodies || new Map();
    const previousState = new Map();
    for (const [id, node] of this.entityNodes || []) {
      previousState.set(id, {
        localPosition: node.localPosition?.clone(),
        localQuaternion: node.localQuaternion?.clone(),
        localAngularVelocity: node.localAngularVelocity?.clone()
      });
    }

    const prevSelectedNodeId = this.selectedNodeId;
    const prevFocusedNodeId = this.focusedHighlightNodeId;
    const prevGlueSelection = this.glueHighlightEntries.length > 0
      ? {
        nodeId: this.glueHighlightEntries[0].entityId,
        cellKeys: this.glueHighlightEntries.map(entry => `${entry.cell.x},${entry.cell.y},${entry.cell.z}`)
      }
      : null;
    const prevSubtreeNodeIds = this.subtreeHighlightBoxes.length > 0
      && this.subtreeHighlightBoxes.every(entry => typeof entry.nodeId === 'string')
      ? this.subtreeHighlightBoxes.map(entry => entry.nodeId)
      : [];

    if (this.nodeHighlightBox) this.setHighlightedNode(null);
    if (this.glueHighlightEntries.length > 0) this.clearGlueSelection();
    else if (this.focusedHighlightNodeId || this.focusHighlightEntries.length > 0) this.clearFocusHighlight();
    if (this.subtreeHighlightBoxes.length > 0) this.clearSubtreeHighlight();

    this.disposeGroupChildren(this.meshGroup);
    this.decorationGroups.clear();
    this.markDecorationCollisionDirty();
    this.entityNodes = new Map();
    this.childScriptApis.clear();

    const rootNode = {
      id: this.rootComponentId,
      parentId: null,
      // Rotation center defaults to entity-local COM; kinematic-root scripts may override it with setPivot.
      pivotLocal: (this.rootPivotOverride || this.localCenter).clone(),
      localPosition: new THREE.Vector3(),
      localQuaternion: new THREE.Quaternion(),
      anchorQuaternion: this.rootAnchorQuaternion.clone(),
      localAngularVelocity: new THREE.Vector3(),
      commandedThisFrame: false,
      initialLocalPosition: new THREE.Vector3(),
      initialLocalQuaternion: new THREE.Quaternion(),
      previousLocalPosition: new THREE.Vector3(),
      previousLocalQuaternion: new THREE.Quaternion(),
      group: this.meshGroup,
      children: new Set<string>(),
      bodyType: this.bodyType
    };
    this.entityNodes.set(this.rootComponentId, rootNode);

    const pending = [...this.childDefinitions.values()]
      .sort((left, right) => compareComponentIds(left.id, right.id));
    let guard = pending.length + 1;
    while (pending.length > 0 && guard-- > 0) {
      let progressed = false;
      for (let index = 0; index < pending.length;) {
        const definition = pending[index];
        const parent = this.entityNodes.get(definition.parentId || this.rootComponentId);
        if (!parent) {
          index += 1;
          continue;
        }

        const pivotLocal = asVector3(definition.pivot, this.localCenter);
        const defaultPosition = pivotLocal.clone().sub(parent.pivotLocal);
        const authoredLocalPosition = asVector3(definition.localPosition, defaultPosition);
        const authoredLocalQuaternion = asQuaternion(definition.localRotation);
        const saved = previousState.get(definition.id);
        const localPosition = saved?.localPosition
          || authoredLocalPosition.clone();
        const localQuaternion = saved?.localQuaternion
          || authoredLocalQuaternion.clone();
        const anchorQuaternion = asQuaternion(definition.anchorRotation);
        const group = new THREE.Group();
        group.name = `Entity_${definition.id}`;
        group.position.copy(localPosition);
        group.quaternion.copy(localQuaternion);
        parent.group.add(group);

        const node = {
          id: definition.id,
          parentId: parent.id,
          pivotLocal,
          localPosition,
          localQuaternion,
          anchorQuaternion,
          localAngularVelocity: saved?.localAngularVelocity || new THREE.Vector3(),
          commandedThisFrame: false,
          // Live rebuilds preserve the current animated pose, but Stop must
          // always return to the authored, grid-aligned construction pose.
          initialLocalPosition: authoredLocalPosition.clone(),
          initialLocalQuaternion: authoredLocalQuaternion.clone(),
          previousLocalPosition: localPosition.clone(),
          previousLocalQuaternion: localQuaternion.clone(),
          group,
          children: new Set<string>(),
          bodyType: normalizeBodyType(definition.bodyType, BodyType.KINEMATIC)
        };
        this.entityNodes.set(node.id, node);
        parent.children.add(node.id);
        pending.splice(index, 1);
        progressed = true;
      }
      if (!progressed) break;
    }

    // Invalid or cyclic parents fall back to root instead of making their
    // blocks disappear. The editor never creates cycles, but imported data
    // should remain inspectable.
    for (const definition of pending) {
      definition.parentId = this.rootComponentId;
      const pivotLocal = asVector3(definition.pivot, this.localCenter);
      const group = new THREE.Group();
      group.name = `Entity_${definition.id}`;
      group.position.copy(pivotLocal).sub(this.localCenter);
      this.meshGroup.add(group);
      const node = {
        id: definition.id,
        parentId: this.rootComponentId,
        pivotLocal,
        localPosition: group.position.clone(),
        localQuaternion: new THREE.Quaternion(),
        anchorQuaternion: asQuaternion(definition.anchorRotation),
        localAngularVelocity: new THREE.Vector3(),
        initialLocalPosition: group.position.clone(),
        initialLocalQuaternion: new THREE.Quaternion(),
        previousLocalPosition: group.position.clone(),
        previousLocalQuaternion: group.quaternion.clone(),
        group,
        children: new Set<string>(),
        bodyType: normalizeBodyType(definition.bodyType, BodyType.KINEMATIC)
      };
      this.entityNodes.set(node.id, node);
      rootNode.children.add(node.id);
    }

    for (const node of this.entityNodes.values()) {
      this.buildNodeChunkMeshes(node);
      this.rebuildDecorationMeshes(node.id);
    }

    if (!this.collisionCellMap) {
      this.buildCollisionCells();
    }
    this.updateTransform();
    this.rebuildRigidBodies(previousBodies);
    for (const node of this.entityNodes.values()) {
      node.group.updateWorldMatrix(true, false);
      node.previousWorldMatrix = node.group.matrixWorld.clone();
    }
    // Refresh the root self API after rebuilding nodes because old node closures are stale.
    this.scriptApi = this.getComponentApi(this.rootComponentId);
    if (this.isHighlighted || this.highlightBox) {
      this.createHighlightBox();
    }
    if (prevSelectedNodeId && this.entityNodes.has(prevSelectedNodeId)) {
      this.setHighlightedNode(prevSelectedNodeId);
    }
    if (prevGlueSelection && this.entityNodes.has(prevGlueSelection.nodeId)) {
      this.setGlueSelection(prevGlueSelection.nodeId, prevGlueSelection.cellKeys);
    } else if (prevFocusedNodeId && this.entityNodes.has(prevFocusedNodeId)) {
      this.setFocusHighlight(prevFocusedNodeId, true);
      this.updateGlueSelectionPulse();
    }
    if (prevSubtreeNodeIds.length > 0) {
      const remaining = prevSubtreeNodeIds.filter(id => this.entityNodes.has(id));
      if (remaining.length > 0) this.highlightSubtree(remaining);
    }
  }

  rebuildRigidBodies(previousBodies: Map<string, EntityRigidBody> = new Map()) {
    const nextBodies = new Map<string, EntityRigidBody>();
    this.rootGroup.updateMatrixWorld(true);

    for (const node of this.entityNodes.values()) {
      const previous = previousBodies.get(node.id);
      const isRoot = node.parentId === null;
      const definition = isRoot ? null : this.childDefinitions.get(node.id);
      const ownedBlocks = this.blocks.filter(block => (block.entityId || this.rootComponentId) === node.id);
      let volume = 0;
      const weightedCenter = new THREE.Vector3();
      let maxRadiusSq = 0;
      for (const block of ownedBlocks) {
        const size = block.size || 1;
        const blockVolume = Math.pow(size, 3);
        const center = new THREE.Vector3(
          block.localX + size / 2,
          block.localY + size / 2,
          block.localZ + size / 2
        );
        weightedCenter.addScaledVector(center, blockVolume);
        volume += blockVolume;
      }
      const centerEntity = volume > 0
        ? weightedCenter.divideScalar(volume)
        : node.pivotLocal.clone();
      const centerOfMassLocal = isRoot
        ? new THREE.Vector3()
        : centerEntity.sub(node.pivotLocal);
      for (const block of ownedBlocks) {
        const size = block.size || 1;
        const localCenter = new THREE.Vector3(
          block.localX + size / 2,
          block.localY + size / 2,
          block.localZ + size / 2
        ).sub(node.pivotLocal).sub(centerOfMassLocal);
        maxRadiusSq = Math.max(maxRadiusSq, localCenter.lengthSq() + size * size * 0.75);
      }

      node.blocks = new Set(ownedBlocks);
      node.volume = volume;
      node.weightedCenterSum = weightedCenter;
      node.maxRadiusSq = maxRadiusSq;

      const type = isRoot
        ? this.bodyType
        : normalizeBodyType(definition?.bodyType, BodyType.KINEMATIC);
      node.bodyType = type;
      node.group.updateWorldMatrix(true, false);
      const authoredPosition = isRoot
        ? this.position
        : node.group.localToWorld(centerOfMassLocal.clone());
      const authoredQuaternion = isRoot
        ? this.quaternion
        : node.group.getWorldQuaternion(new THREE.Quaternion());
      const configuredMass = isRoot
        ? this.massOverride
        : normalizeBodyMass(definition?.mass);
      const mass = configuredMass ?? defaultBodyMass(ownedBlocks);
      const inertia = mass * Math.max(0.5, maxRadiusSq * 0.4);

      const body: EntityRigidBody = {
        id: node.id,
        nodeId: node.id,
        type,
        position: isRoot
          ? this.position
          : (previous?.type === BodyType.DYNAMIC ? previous.position.clone() : authoredPosition.clone()),
        quaternion: isRoot
          ? this.quaternion
          : (previous?.type === BodyType.DYNAMIC ? previous.quaternion.clone() : authoredQuaternion.clone()),
        velocity: isRoot ? this.velocity : (previous?.velocity?.clone() || new THREE.Vector3()),
        angularVelocity: isRoot
          ? this.angularVelocity
          : (previous?.angularVelocity?.clone() || new THREE.Vector3()),
        appliedForces: isRoot
          ? this.appliedForces
          : (previous?.appliedForces?.clone() || new THREE.Vector3()),
        appliedTorques: isRoot
          ? this.appliedTorques
          : (previous?.appliedTorques?.clone() || new THREE.Vector3()),
        mass,
        inverseInertia: inertia > 1e-9 ? 1 / inertia : 0,
        restitution: isRoot
          ? this.restitution
          : clampUnit(definition?.restitution, this.restitution),
        friction: isRoot
          ? this.friction
          : clampUnit(definition?.friction, this.friction),
        linearDamping: isRoot ? this.linearDamping : 0.98,
        angularDamping: isRoot ? this.angularDamping : 0.92,
        centerOfMassLocal,
        previousKinematicPosition: previous?.previousKinematicPosition?.clone() || authoredPosition.clone(),
        previousKinematicQuaternion: previous?.previousKinematicQuaternion?.clone() || authoredQuaternion.clone(),
        isOnGround: previous?.isOnGround || false,
        simulationEnabled: this.physicsSimulationEnabled !== false
      };
      nextBodies.set(node.id, body);
    }

    this.rigidBodies = nextBodies;
    const rootBody = this.rigidBodies.get(this.rootComponentId);
    if (rootBody) {
      this.mass = rootBody.mass;
      this.maxForce = Math.max(80, this.mass * 65);
      this.maxTorque = Math.max(40, this.maxForce * Math.max(0.75, this.boundingRadius));
    }
    for (const body of this.rigidBodies.values()) {
      if (body.id !== this.rootComponentId && body.type === BodyType.DYNAMIC) this.syncBodyToNode(body);
    }

    // Imported or edited hierarchies can drop a body while retaining an old
    // joint definition. Keep the solver input self-consistent after every
    // hierarchy rebuild instead of leaving a permanently dangling constraint.
    for (const [id, constraint] of this.constraintDefinitions) {
      const hasBodyA = constraint.bodyA === null || this.rigidBodies.has(constraint.bodyA);
      const hasBodyB = this.rigidBodies.has(constraint.bodyB);
      if (!hasBodyA || !hasBodyB) this.constraintDefinitions.delete(id);
    }
  }

  updateNodeRigidBody(nodeId: string = this.rootComponentId, addedBlocks: RuntimeVoxel[] = [], removedBlocks: RuntimeVoxel[] = []) {
    const id = String(nodeId || this.rootComponentId);
    const node = this.entityNodes.get(id);
    if (!node) return;
    const isRoot = node.parentId === null;
    const definition = isRoot ? null : this.childDefinitions.get(node.id);

    if (node.volume === undefined || !node.blocks || !node.weightedCenterSum) {
      const ownedBlocks = this.blocks.filter(block => (block.entityId || this.rootComponentId) === node.id);
      node.blocks = new Set(ownedBlocks);
      node.volume = 0;
      node.weightedCenterSum = new THREE.Vector3();
      node.maxRadiusSq = 0;
      for (const block of ownedBlocks) {
        const size = block.size || 1;
        const blockVolume = Math.pow(size, 3);
        const center = new THREE.Vector3(
          block.localX + size / 2,
          block.localY + size / 2,
          block.localZ + size / 2
        );
        node.weightedCenterSum.addScaledVector(center, blockVolume);
        node.volume += blockVolume;
      }
      const centerEntity = node.volume > 0
        ? node.weightedCenterSum.clone().divideScalar(node.volume)
        : node.pivotLocal.clone();
      const centerOfMassLocal = isRoot
        ? new THREE.Vector3()
        : centerEntity.sub(node.pivotLocal);
      for (const block of ownedBlocks) {
        const size = block.size || 1;
        const localCenter = new THREE.Vector3(
          block.localX + size / 2,
          block.localY + size / 2,
          block.localZ + size / 2
        ).sub(node.pivotLocal).sub(centerOfMassLocal);
        node.maxRadiusSq = Math.max(node.maxRadiusSq, localCenter.lengthSq() + size * size * 0.75);
      }
    } else {
      for (const block of removedBlocks) {
        if ((block.entityId || this.rootComponentId) === node.id) {
          node.blocks.delete(block);
          const size = block.size || 1;
          const blockVolume = Math.pow(size, 3);
          node.volume = Math.max(0, node.volume - blockVolume);
          const center = new THREE.Vector3(
            block.localX + size / 2,
            block.localY + size / 2,
            block.localZ + size / 2
          );
          node.weightedCenterSum.addScaledVector(center, -blockVolume);
        }
      }
      for (const block of addedBlocks) {
        if ((block.entityId || this.rootComponentId) === node.id) {
          node.blocks.add(block);
          const size = block.size || 1;
          const blockVolume = Math.pow(size, 3);
          node.volume += blockVolume;
          const center = new THREE.Vector3(
            block.localX + size / 2,
            block.localY + size / 2,
            block.localZ + size / 2
          );
          node.weightedCenterSum.addScaledVector(center, blockVolume);
        }
      }
    }

    const centerEntity = node.volume > 0
      ? node.weightedCenterSum.clone().divideScalar(node.volume)
      : node.pivotLocal.clone();
    const centerOfMassLocal = isRoot
      ? new THREE.Vector3()
      : centerEntity.sub(node.pivotLocal);

    for (const block of addedBlocks) {
      if ((block.entityId || this.rootComponentId) === node.id) {
        const size = block.size || 1;
        const localCenter = new THREE.Vector3(
          block.localX + size / 2,
          block.localY + size / 2,
          block.localZ + size / 2
        ).sub(node.pivotLocal).sub(centerOfMassLocal);
        node.maxRadiusSq = Math.max(node.maxRadiusSq || 0, localCenter.lengthSq() + size * size * 0.75);
      }
    }

    const configuredMass = isRoot
      ? this.massOverride
      : normalizeBodyMass(definition?.mass);
    const mass = configuredMass ?? Math.max(MIN_BODY_MASS_KG, Number((node.volume * DEFAULT_BLOCK_MASS_KG).toFixed(3)));
    const inertia = mass * Math.max(0.5, (node.maxRadiusSq || 1) * 0.4);

    const body = this.rigidBodies.get(node.id);
    if (body) {
      body.mass = mass;
      body.inverseInertia = inertia > 1e-9 ? 1 / inertia : 0;
      body.centerOfMassLocal = centerOfMassLocal;
    }
    if (isRoot) {
      this.mass = mass;
      this.maxForce = Math.max(80, this.mass * 65);
      this.maxTorque = Math.max(40, this.maxForce * Math.max(0.75, this.boundingRadius));
    }
  }

  getRigidBody(nodeId: string = this.rootComponentId) {
    return this.rigidBodies.get(String(nodeId || this.rootComponentId)) || null;
  }

  getRigidBodies() {
    return [...this.rigidBodies.values()];
  }

  /** Current authored/runtime BodyConfig. A snapshot of this value becomes the
   * PB default the first time a script mutates one of its fields. */
  getCurrentNodeBodyConfig(nodeId: string = this.rootComponentId) {
    const id = String(nodeId || this.rootComponentId);
    const body = this.getRigidBody(id);
    if (!body) return null;
    const isRoot = this.entityNodes.get(id)?.parentId === null;
    const definition = isRoot ? null : this.childDefinitions.get(id);
    return {
      bodyType: body.type,
      mass: isRoot ? this.massOverride : normalizeBodyMass(definition?.mass),
      restitution: body.restitution,
      friction: body.friction,
      useGravity: isRoot ? this.useGravity : definition?.useGravity !== false,
      collisionEnabled: isRoot ? this.collisionEnabled : definition?.collisionEnabled !== false
    };
  }

  getNodeDefaultBodyConfig(nodeId: string = this.rootComponentId) {
    const id = String(nodeId || this.rootComponentId);
    const source = this.runtimeBodyConfigDefaults.get(id) || this.getCurrentNodeBodyConfig(id);
    return source ? { ...source } : null;
  }

  captureRuntimeBodyConfigDefault(nodeId: string = this.rootComponentId) {
    const id = String(nodeId || this.rootComponentId);
    if (!this.runtimeBodyConfigDefaults.has(id)) {
      const current = this.getCurrentNodeBodyConfig(id);
      if (current) this.runtimeBodyConfigDefaults.set(id, current);
    }
  }

  updateCapturedBodyConfigDefault(nodeId: string, patch: Partial<ReturnType<Contraption['getCurrentNodeBodyConfig']>>) {
    this.markDefinitionChanged();
    const saved = this.runtimeBodyConfigDefaults.get(String(nodeId || this.rootComponentId));
    if (saved) Object.assign(saved, patch);
  }

  getNodeBodyType(nodeId: string = this.rootComponentId): BodyTypeValue | null {
    return normalizeBodyType(this.getRigidBody(nodeId)?.type, null);
  }

  setNodeBodyType(nodeId: string, value: unknown, options: any = {}) {
    const id = String(nodeId || this.rootComponentId);
    const body = this.getRigidBody(id);
    const type = normalizeBodyType(value, null);
    if (!body || !type) return false;
    const enablingDynamics = type === BodyType.DYNAMIC && (body.type !== type
      || (!options.runtimeOnly && this.getNodeDefaultBodyConfig(id)?.bodyType !== type));
    if (options.runtimeOnly) {
      if (options.captureDefault !== false) this.captureRuntimeBodyConfigDefault(id);
    } else {
      this.updateCapturedBodyConfigDefault(id, { bodyType: type });
    }
    // A deliberate transition to dynamics enables gravity. Reapplying an
    // existing dynamic type preserves explicitly disabled gravity; runtime
    // changes are captured/restored alongside the body type on Stop.
    // Editor transport temporarily changes types without changing gravity.
    if (enablingDynamics && !options.preserveGravity) this.setNodeGravityEnabled(id, true, options);
    if (body.type === type) return true;

    if (body.id !== this.rootComponentId && body.type === BodyType.KINEMATIC && type === BodyType.DYNAMIC) {
      const node = this.entityNodes.get(id);
      node?.group?.updateWorldMatrix(true, false);
      if (node?.group) {
        body.position.copy(node.group.localToWorld(body.centerOfMassLocal.clone()));
        body.quaternion.copy(node.group.getWorldQuaternion(new THREE.Quaternion()));
      }
    }
    body.type = type;
    if (!options.preserveMotion) {
      body.velocity.set(0, 0, 0);
      body.angularVelocity.set(0, 0, 0);
      body.previousKinematicPosition.copy(body.position);
      body.previousKinematicQuaternion.copy(body.quaternion);
    }
    body.appliedForces.set(0, 0, 0);
    body.appliedTorques.set(0, 0, 0);
    const node = this.entityNodes.get(id);
    if (node) node.bodyType = type;
    if (id === this.rootComponentId) {
      this.bodyType = type;
    } else {
      const definition = this.childDefinitions.get(id);
      if (definition) definition.bodyType = type;
    }
    // Changing a child's body type changes the parent's attached collision
    // samples even when every component stays in the same pose.
    this.invalidateCollisionPoseCache();
    return true;
  }

  setBodyType(value: unknown) {
    return this.setNodeBodyType(this.rootComponentId, value) ? this.bodyType : null;
  }

  getNodeBodyMass(nodeId: string = this.rootComponentId) {
    return this.getRigidBody(nodeId)?.mass ?? null;
  }

  setNodeBodyMass(nodeId: string, value: unknown, options: any = {}) {
    const id = String(nodeId || this.rootComponentId);
    const body = this.getRigidBody(id);
    const mass = normalizeBodyMass(value);
    if (!body || mass === null) return null;
    if (options.runtimeOnly) {
      if (options.captureDefault !== false) this.captureRuntimeBodyConfigDefault(id);
    } else {
      this.updateCapturedBodyConfigDefault(id, { mass });
    }

    const previousMass = body.mass;
    body.mass = mass;
    if (body.inverseInertia > 0 && previousMass > 0) {
      // Shape is unchanged, so inertia scales linearly with mass.
      body.inverseInertia *= previousMass / mass;
    }

    if (id === this.rootComponentId) {
      this.massOverride = mass;
      this.mass = mass;
      this.maxForce = Math.max(80, this.mass * 65);
      this.maxTorque = Math.max(40, this.maxForce * Math.max(0.75, this.boundingRadius));
    } else {
      const definition = this.childDefinitions.get(id);
      if (definition) definition.mass = mass;
    }
    return mass;
  }

  getNodeBodyMaterial(nodeId: string = this.rootComponentId) {
    const body = this.getRigidBody(nodeId);
    return body ? Object.freeze({ restitution: body.restitution, friction: body.friction }) : null;
  }

  setNodeBodyMaterial(nodeId: string, material: any = {}, options: any = {}) {
    const id = String(nodeId || this.rootComponentId);
    const body = this.getRigidBody(id);
    if (!body) return null;
    if (options.runtimeOnly) {
      if (options.captureDefault !== false) this.captureRuntimeBodyConfigDefault(id);
    } else {
      const defaults: any = {};
      if (material.restitution !== undefined) defaults.restitution = clampUnit(material.restitution, body.restitution);
      if (material.friction !== undefined) defaults.friction = clampUnit(material.friction, body.friction);
      this.updateCapturedBodyConfigDefault(id, defaults);
    }
    if (material.restitution !== undefined) body.restitution = clampUnit(material.restitution, body.restitution);
    if (material.friction !== undefined) body.friction = clampUnit(material.friction, body.friction);
    if (id === this.rootComponentId) {
      this.restitution = body.restitution;
      this.friction = body.friction;
    } else {
      const definition = this.childDefinitions.get(id);
      if (definition) {
        definition.restitution = body.restitution;
        definition.friction = body.friction;
      }
    }
    return this.getNodeBodyMaterial(id);
  }

  getNodeGravityEnabled(nodeId: string = this.rootComponentId) {
    const id = String(nodeId || this.rootComponentId);
    if (!this.getRigidBody(id)) return null;
    return id === this.rootComponentId
      ? this.useGravity
      : this.childDefinitions.get(id)?.useGravity !== false;
  }

  setNodeGravityEnabled(nodeId: string, enabled: unknown, options: any = {}) {
    const id = String(nodeId || this.rootComponentId);
    if (!this.getRigidBody(id) || typeof enabled !== 'boolean') return null;
    if (options.runtimeOnly) {
      if (options.captureDefault !== false) this.captureRuntimeBodyConfigDefault(id);
    } else {
      this.updateCapturedBodyConfigDefault(id, { useGravity: enabled });
    }
    if (id === this.rootComponentId) this.useGravity = enabled;
    else {
      const definition = this.childDefinitions.get(id);
      if (!definition) return null;
      definition.useGravity = enabled;
    }
    return enabled;
  }

  getNodeCollisionEnabled(nodeId: string = this.rootComponentId) {
    const id = String(nodeId || this.rootComponentId);
    if (!this.getRigidBody(id)) return null;
    return id === this.rootComponentId
      ? this.collisionEnabled
      : this.childDefinitions.get(id)?.collisionEnabled !== false;
  }

  setNodeCollisionEnabled(nodeId: string, enabled: unknown, options: any = {}) {
    const id = String(nodeId || this.rootComponentId);
    if (!this.getRigidBody(id) || typeof enabled !== 'boolean') return null;
    if (options.runtimeOnly) {
      if (options.captureDefault !== false) this.captureRuntimeBodyConfigDefault(id);
    } else {
      this.updateCapturedBodyConfigDefault(id, { collisionEnabled: enabled });
    }
    const previous = this.getNodeCollisionEnabled(id);
    if (id === this.rootComponentId) this.collisionEnabled = enabled;
    else {
      const definition = this.childDefinitions.get(id);
      if (!definition) return null;
      definition.collisionEnabled = enabled;
    }
    if (previous !== enabled) this.invalidateCollisionPoseCache();
    return enabled;
  }

  restoreRuntimeBodyConfigDefaults(options: { preserveMotion?: boolean } = {}) {
    const preserveMotion = options.preserveMotion === true;
    for (const [id, defaults] of this.runtimeBodyConfigDefaults) {
      if (!this.getRigidBody(id)) continue;
      this.setNodeBodyType(id, defaults.bodyType, {
        runtimeOnly: true,
        captureDefault: false,
        preserveGravity: true,
        preserveMotion,
      });

      const ownedBlocks = this.blocks.filter(block => (block.entityId || this.rootComponentId) === id);
      const configuredMass = normalizeBodyMass(defaults.mass);
      const mass = configuredMass ?? defaultBodyMass(ownedBlocks);
      this.setNodeBodyMass(id, mass, { runtimeOnly: true, captureDefault: false });
      if (id === this.rootComponentId) this.massOverride = configuredMass;
      else {
        const definition = this.childDefinitions.get(id);
        if (definition) {
          if (configuredMass === null) delete definition.mass;
          else definition.mass = configuredMass;
        }
      }

      this.setNodeBodyMaterial(id, defaults, { runtimeOnly: true, captureDefault: false });
      this.setNodeGravityEnabled(id, defaults.useGravity, { runtimeOnly: true, captureDefault: false });
      this.setNodeCollisionEnabled(id, defaults.collisionEnabled, { runtimeOnly: true, captureDefault: false });
    }
    if (this.runtimeBodyConfigDefaults.size > 0) this.physicsWakeVersion++;
    this.runtimeBodyConfigDefaults.clear();
  }

  applyNodeBodyForce(nodeId: string, force: unknown) {
    const body = this.getRigidBody(nodeId);
    const safeForce = boundedBodyVector(force);
    if (!body || body.type !== BodyType.DYNAMIC || !safeForce) return false;
    body.appliedForces.add(safeForce);
    return true;
  }

  applyNodeBodyTorque(nodeId: string, torque: unknown) {
    const body = this.getRigidBody(nodeId);
    const safeTorque = boundedBodyVector(torque);
    if (!body || body.type !== BodyType.DYNAMIC || !safeTorque) return false;
    body.appliedTorques.add(safeTorque);
    return true;
  }

  syncKinematicBodies(dt: number, dynamicParentsOnly = false) {
    this.rootGroup.updateMatrixWorld(true);
    for (const body of this.rigidBodies.values()) {
      if (body.type !== BodyType.KINEMATIC) continue;
      const node = this.entityNodes.get(body.nodeId);
      if (!node) continue;
      let parentId = node.parentId;
      let carrier: EntityRigidBody | null = null;
      while (parentId) {
        const parent = this.getRigidBody(parentId);
        if (parent?.type === BodyType.DYNAMIC) { carrier = parent; break; }
        parentId = this.entityNodes.get(parentId)?.parentId || null;
      }
      if (dynamicParentsOnly && !carrier) continue;
      const position = body.id === this.rootComponentId
        ? this.position.clone()
        : node.group.localToWorld(body.centerOfMassLocal.clone());
      const quaternion = body.id === this.rootComponentId
        ? this.quaternion.clone()
        : node.group.getWorldQuaternion(new THREE.Quaternion());
      if (dt > 0 && carrier) {
        // Sample authored motion once per script tick, relative to the dynamic
        // carrier. Substeps refresh only its world frame; they must not replace
        // a spinning wheel's angular velocity with the chassis' velocity.
        if (!dynamicParentsOnly) {
          const parentNode = this.entityNodes.get(carrier.nodeId)!;
          const relative = parentNode.group.matrixWorld.clone().invert().multiply(node.group.matrixWorld);
          const previous = parentNode.previousWorldMatrix && node.previousWorldMatrix
            ? parentNode.previousWorldMatrix.clone().invert().multiply(node.previousWorldMatrix)
            : relative;
          const currentPosition = body.centerOfMassLocal.clone().applyMatrix4(relative);
          const previousPosition = body.centerOfMassLocal.clone().applyMatrix4(previous);
          this.kinematicCarrierMotion.set(body, {
            carrierId: carrier.id,
            velocity: currentPosition.sub(previousPosition).divideScalar(dt),
            angularVelocity: angularVelocityBetween(
              new THREE.Quaternion().setFromRotationMatrix(previous),
              new THREE.Quaternion().setFromRotationMatrix(relative), dt),
          });
        }
        body.velocity.copy(carrier.velocity).add(carrier.angularVelocity.clone().cross(position.clone().sub(carrier.position)));
        body.angularVelocity.copy(carrier.angularVelocity);
        const motion = this.kinematicCarrierMotion.get(body);
        if (motion?.carrierId === carrier.id) {
          body.velocity.add(motion.velocity.clone().applyQuaternion(carrier.quaternion));
          body.angularVelocity.add(motion.angularVelocity.clone().applyQuaternion(carrier.quaternion));
        }
      } else if (dt > 0) {
        body.velocity.copy(position).sub(body.previousKinematicPosition).divideScalar(dt);
        body.angularVelocity.copy(angularVelocityBetween(body.previousKinematicQuaternion, quaternion, dt));
      } else {
        this.kinematicCarrierMotion.delete(body);
        body.velocity.set(0, 0, 0);
        body.angularVelocity.set(0, 0, 0);
      }
      if (body.id !== this.rootComponentId) {
        body.position.copy(position);
        body.quaternion.copy(quaternion);
      }
      body.previousKinematicPosition.copy(position);
      body.previousKinematicQuaternion.copy(quaternion);
      body.appliedForces.set(0, 0, 0);
      body.appliedTorques.set(0, 0, 0);
    }
  }

  hasDrivenSurface(body: EntityRigidBody) {
    const motion = this.kinematicCarrierMotion.get(body);
    return !!motion && (motion.velocity.lengthSq() > 1e-10 || motion.angularVelocity.lengthSq() > 1e-10);
  }

  /** Scripted surface motion relative to its reacting dynamic ancestor. */
  getKinematicPointVelocityOffset(nodeId: string, point: THREE.Vector3) {
    const body = this.getRigidBody(nodeId);
    const motion = body && this.kinematicCarrierMotion.get(body);
    const carrier = motion && this.getRigidBody(motion.carrierId);
    if (!body || body.type !== BodyType.KINEMATIC || !motion || carrier?.type !== BodyType.DYNAMIC) return new THREE.Vector3();
    return motion.velocity.clone().applyQuaternion(carrier.quaternion).add(
      motion.angularVelocity.clone().applyQuaternion(carrier.quaternion).cross(point.clone().sub(body.position)));
  }

  syncBodyToNode(body: EntityRigidBody | null | undefined) {
    if (!body) return;
    if (body.id === this.rootComponentId) {
      this.updateTransform();
      return;
    }
    const node = this.entityNodes.get(body.nodeId);
    const parent = node && this.entityNodes.get(node.parentId || this.rootComponentId);
    if (!node || !parent) return;
    parent.group.updateWorldMatrix(true, false);
    const parentQuaternion = parent.group.getWorldQuaternion(new THREE.Quaternion());
    const pivotWorld = body.centerOfMassLocal.clone()
      .applyQuaternion(body.quaternion)
      .multiplyScalar(-1)
      .add(body.position);
    node.localPosition.copy(parent.group.worldToLocal(pivotWorld.clone()));
    node.localQuaternion.copy(parentQuaternion.invert().multiply(body.quaternion).normalize());
    const changed = !node.group.position.equals(node.localPosition)
      || !node.group.quaternion.equals(node.localQuaternion);
    node.group.position.copy(node.localPosition);
    node.group.quaternion.copy(node.localQuaternion);
    node.group.updateWorldMatrix(true, true);
    // Dynamic children are projected after updateTransform in a physics substep.
    // Their new poses must invalidate cached boxes even when the root is still.
    if (changed) this.invalidateCollisionPoseCache();
  }

  syncAllBodyTransforms() {
    this.updateTransform();
    for (const body of this.rigidBodies.values()) {
      if (body.id !== this.rootComponentId && body.type === BodyType.DYNAMIC) this.syncBodyToNode(body);
    }
  }

  initializeConstraints(constraints: ConstraintInput[] = []) {
    this.markDefinitionChanged();
    this.constraintDefinitions.clear();
    for (const definition of constraints) this.createConstraint(definition);
  }

  createConstraint(definition: ConstraintInput = {}) {
    const bodyBId = String(definition.bodyB || definition.nodeId || '');
    const bodyB = this.getRigidBody(bodyBId);
    const requestedBodyA = definition.bodyA !== undefined
      ? definition.bodyA
      : definition.parentId !== undefined
        ? definition.parentId
        : this.entityNodes.get(bodyBId)?.parentId ?? null;
    const bodyAId = requestedBodyA === null ? null : String(requestedBodyA || '');
    const bodyA = bodyAId === null ? null : this.getRigidBody(bodyAId);
    if (!bodyB || (bodyAId !== null && !bodyA) || bodyAId === bodyBId) return null;
    const type = definition.type === 'hinge' || definition.type === 'weld' ? definition.type : 'point';
    const hasExplicitId = definition.id !== undefined;
    if (hasExplicitId && !isValidConstraintId(definition.id)) return null;
    const preferredId = hasExplicitId
      ? String(definition.id)
      : `${type}_${bodyAId ?? 'external'}_${bodyBId}`;
    const id = uniqueInstalledConstraintId(preferredId, new Set(this.constraintDefinitions.keys()));

    const nodeB = this.entityNodes.get(bodyBId);
    const pivotWorld = nodeB?.group?.getWorldPosition(new THREE.Vector3()) || bodyB.position.clone();
    const toLocal = (body: EntityRigidBody, world: THREE.Vector3) => world.clone().sub(body.position).applyQuaternion(body.quaternion.clone().invert());
    const anchorA = Array.isArray(definition.anchorA)
      ? asVector3(definition.anchorA)
      : (bodyA ? toLocal(bodyA, pivotWorld) : pivotWorld.clone());
    const anchorB = Array.isArray(definition.anchorB)
      ? asVector3(definition.anchorB)
      : toLocal(bodyB, pivotWorld);
    const axisA = asVector3(definition.axisA, new THREE.Vector3(0, 0, 1)).normalize();
    const axisB = asVector3(definition.axisB, new THREE.Vector3(0, 0, 1)).normalize();
    const perpendicular = Math.abs(axisA.y) < 0.9
      ? new THREE.Vector3(0, 1, 0)
      : new THREE.Vector3(1, 0, 0);
    const referenceA = asVector3(definition.referenceA, perpendicular.clone().addScaledVector(axisA, -perpendicular.dot(axisA)).normalize());
    const referenceWorld = bodyA ? referenceA.clone().applyQuaternion(bodyA.quaternion) : referenceA.clone();
    const referenceB = asVector3(
      definition.referenceB,
      referenceWorld.applyQuaternion(bodyB.quaternion.clone().invert()).normalize()
    );
    const limitMin = Number(definition.limits?.min);
    const limitMax = Number(definition.limits?.max);
    const limits = Number.isFinite(limitMin) && Number.isFinite(limitMax)
      ? { min: Math.min(limitMin, limitMax), max: Math.max(limitMin, limitMax) }
      : null;
    const requestedStiffness = Number(definition.stiffness ?? 0.9);
    const constraint: RuntimeConstraint = {
      id,
      type,
      bodyA: bodyAId,
      bodyB: bodyBId,
      anchorA: anchorA.toArray(),
      anchorB: anchorB.toArray(),
      axisA: axisA.toArray(),
      axisB: axisB.toArray(),
      referenceA: referenceA.toArray(),
      referenceB: referenceB.toArray(),
      limits,
      stiffness: Number.isFinite(requestedStiffness)
        ? Math.max(0, Math.min(1, requestedStiffness))
        : 0.9,
      collideConnected: !!definition.collideConnected
    };
    this.constraintDefinitions.set(id, constraint);
    this.markDefinitionChanged();
    return constraint;
  }

  removeConstraint(id: string) {
    const removed = this.constraintDefinitions.delete(String(id || ''));
    if (removed) this.markDefinitionChanged();
    return removed;
  }

  getConstraints(nodeId: string | null = null) {
    const constraints = [...this.constraintDefinitions.values()]
      .filter(constraint => !nodeId || constraint.bodyA === nodeId || constraint.bodyB === nodeId)
      .sort((left, right) => compareIds(left.id, right.id))
      .map(constraint => ({ ...constraint, limits: constraint.limits ? { ...constraint.limits } : null }));
    return Object.freeze(constraints.map(constraint => Object.freeze(constraint)));
  }

  rebuildAfterBlockChange(type = 'change', nodeId: string | null = null, event: BlockChangeDetails | null = null, changes: { added: RuntimeVoxel[]; removed: RuntimeVoxel[] } | null = null) {
    this.markDefinitionChanged();
    const targetNodeId = String(nodeId || this.rootComponentId);

    const hasHierarchyChange = type === 'install' ||
      !this.entityNodes ||
      (this.childDefinitions.size !== (this.entityNodes ? this.entityNodes.size - 1 : 0));
    if (hasHierarchyChange) {
      this.buildCollisionCells();
      this.calculateBoundsAndCenter();
      this.voxelVolume = this.blocks.reduce((sum, block) => sum + Math.pow(block.size || 1, 3), 0);
      this.rebuildEntityHierarchy();
      if (!this.highlightBox) this.createHighlightBox();
      this.notifyBlocksChanged(type, nodeId, event);
      return;
    }

    // Fast path: Color change only
    if (type === 'color') {
      const targetNode = this.entityNodes.get(targetNodeId) || this.entityNodes.get(this.rootComponentId);
      if (targetNode) {
        const dirtyChunks = new Set<string>();
        if (event?.cell) {
          const [cx, cy, cz] = event.cell;
          // Painting can change opacity, exposing a face in an adjacent mesh.
          for (const [dx, dy, dz] of [[0, 0, 0], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
            dirtyChunks.add(`${Math.floor((cx + dx) / 8)},${Math.floor((cy + dy) / 8)},${Math.floor((cz + dz) / 8)}`);
          }
        } else {
          for (const key of targetNode.voxelChunks?.keys() || []) dirtyChunks.add(key);
        }
        this.updateNodeChunkMeshes(
          targetNode,
          dirtyChunks,
          [],
          [],
          event?.cell ? [event.cell[0], event.cell[1], event.cell[2]] as const : null
        );
      }
      this.notifyBlocksChanged(type, nodeId, event);
      return;
    }

    // Determine added and removed blocks
    let addedBlocks: RuntimeVoxel[] = [];
    let removedBlocks: RuntimeVoxel[] = [];
    if (changes && this.lastBlocksSet) {
      addedBlocks = changes.added;
      removedBlocks = changes.removed;
      for (const block of removedBlocks) this.lastBlocksSet.delete(block);
      for (const block of addedBlocks) this.lastBlocksSet.add(block);
    } else if (this.lastBlocksSet) {
      if (type === 'place' && event?.cell && this.blocks.length === this.lastBlocksSet.size + 1) {
        const lastB = this.blocks[this.blocks.length - 1];
        if (lastB && !this.lastBlocksSet.has(lastB)) {
          addedBlocks.push(lastB);
          this.lastBlocksSet.add(lastB);
        }
      } else if (type === 'remove' && this.blocks.length === this.lastBlocksSet.size - 1 && event?.cell) {
        const [cx, cy, cz] = event.cell;
        const microOffset = Array.isArray((event as any).microOffset) ? (event as any).microOffset : null;
        const tx = cx + (microOffset ? Number(microOffset[0] || 0) * MICRO_SIZE : 0);
        const ty = cy + (microOffset ? Number(microOffset[1] || 0) * MICRO_SIZE : 0);
        const tz = cz + (microOffset ? Number(microOffset[2] || 0) * MICRO_SIZE : 0);
        const bSize = event.size || 1;
        for (const b of this.lastBlocksSet) {
          if ((b.entityId || this.rootComponentId) === targetNodeId
            && Math.abs(b.localX - tx) < 1e-4 && Math.abs(b.localY - ty) < 1e-4 && Math.abs(b.localZ - tz) < 1e-4
            && Math.abs((b.size || 1) - bSize) < 1e-4
            && !this.blocks.includes(b)) {
            removedBlocks.push(b);
            this.lastBlocksSet.delete(b);
            break;
          }
        }
      }
      if (addedBlocks.length === 0 && removedBlocks.length === 0) {
        const currentSet = new Set(this.blocks);
        for (const b of this.blocks) {
          if (!this.lastBlocksSet.has(b)) addedBlocks.push(b);
        }
        for (const b of this.lastBlocksSet) {
          if (!currentSet.has(b)) removedBlocks.push(b);
        }
        this.lastBlocksSet = currentSet;
      }
    } else {
      this.lastBlocksSet = new Set(this.blocks);
    }

    if (addedBlocks.length === 0 && removedBlocks.length === 0 && !this.collisionCellMap) {
      this.buildCollisionCells();
    } else if (addedBlocks.length > 0 || removedBlocks.length > 0) {
      const removedCollisionEntries: any[] = [];
      for (const b of removedBlocks) {
        const entId = b.entityId || this.rootComponentId;
        const span = Math.max(1, Math.round((b.size || 1) / MICRO_SIZE));
        const x = Math.floor(b.localX / MICRO_SIZE + 1e-6);
        const y = Math.floor(b.localY / MICRO_SIZE + 1e-6);
        const z = Math.floor(b.localZ / MICRO_SIZE + 1e-6);
        const entryKey = `${entId}:${x},${y},${z}:${span}`;
        const entry = this.collisionEntryMap?.get(entryKey);
        if (entry) removedCollisionEntries.push({ entry, entityId: entId });
      }

      this.updateCollisionIncremental(addedBlocks, removedBlocks);

      if (this.collisionVoxelIndexes) {
        const addedByEnt = new Map<string, RuntimeVoxel[]>();
        for (const b of addedBlocks) {
          const entId = b.entityId || this.rootComponentId;
          let list = addedByEnt.get(entId);
          if (!list) addedByEnt.set(entId, list = []);
          list.push(b);
          if (!this.collisionVoxelIndexes.indexes.has(entId)) {
            this.collisionVoxelIndexes.indexes.set(entId, new ChunkedVoxelIndex());
          }
        }
        const removedByEnt = new Map<string, CollisionEntry[]>();
        for (const { entry, entityId } of removedCollisionEntries) {
          let list = removedByEnt.get(entityId);
          if (!list) removedByEnt.set(entityId, list = []);
          list.push(entry);
        }
        const touchedEnts = new Set<string>([...addedByEnt.keys(), ...removedByEnt.keys()]);
        for (const entId of touchedEnts) {
          const idx = this.collisionVoxelIndexes.indexes.get(entId);
          if (!idx) continue;
          const remList = removedByEnt.get(entId);
          const addList = addedByEnt.get(entId);
          idx.batchUpdate(() => {
            if (remList) for (const entry of remList) idx.remove(entry);
            if (addList) {
              for (const b of addList) {
                const span = Math.max(1, Math.round((b.size || 1) / MICRO_SIZE));
                const x = Math.floor(b.localX / MICRO_SIZE + 1e-6);
                const y = Math.floor(b.localY / MICRO_SIZE + 1e-6);
                const z = Math.floor(b.localZ / MICRO_SIZE + 1e-6);
                const entry = this.collisionEntryMap?.get(`${entId}:${x},${y},${z}:${span}`);
                if (entry) idx.add(entry, x * MICRO_SIZE, y * MICRO_SIZE, z * MICRO_SIZE, span * MICRO_SIZE);
              }
            }
          });
        }
        this.collisionVoxelIndexes.shape = this.collisionCellMap;
      }
      if (this.pickingVoxelIndexes) {
        const addedByEnt = new Map<string, RuntimeVoxel[]>();
        for (const b of addedBlocks) {
          const entId = b.entityId || this.rootComponentId;
          let list = addedByEnt.get(entId);
          if (!list) addedByEnt.set(entId, list = []);
          list.push(b);
          if (!this.pickingVoxelIndexes.indexes.has(entId)) {
            this.pickingVoxelIndexes.indexes.set(entId, new ChunkedVoxelIndex());
          }
        }
        const removedByEnt = new Map<string, RuntimeVoxel[]>();
        for (const b of removedBlocks) {
          const entId = b.entityId || this.rootComponentId;
          let list = removedByEnt.get(entId);
          if (!list) removedByEnt.set(entId, list = []);
          list.push(b);
        }
        const touchedEnts = new Set<string>([...addedByEnt.keys(), ...removedByEnt.keys()]);
        for (const entId of touchedEnts) {
          const idx = this.pickingVoxelIndexes.indexes.get(entId);
          if (!idx) continue;
          const remList = removedByEnt.get(entId);
          const addList = addedByEnt.get(entId);
          idx.batchUpdate(() => {
            if (remList) for (const b of remList) idx.remove(b);
            if (addList) for (const b of addList) idx.add(b, b.localX, b.localY, b.localZ, b.size || 1);
          });
        }
        this.pickingVoxelIndexes.shape = this.collisionCellMap;
      }
    }

    this.updateBoundsIncremental(addedBlocks, removedBlocks);
    this.updateNodeBlockBoundsIncremental(addedBlocks, removedBlocks);
    for (const b of addedBlocks) this.voxelVolume += Math.pow(b.size || 1, 3);
    for (const b of removedBlocks) this.voxelVolume = Math.max(0, this.voxelVolume - Math.pow(b.size || 1, 3));

    const affectedNodeIds = new Set<string>();
    for (const b of addedBlocks) affectedNodeIds.add(b.entityId || this.rootComponentId);
    for (const b of removedBlocks) affectedNodeIds.add(b.entityId || this.rootComponentId);
    if (nodeId) affectedNodeIds.add(nodeId);
    if (affectedNodeIds.size === 0) affectedNodeIds.add(this.rootComponentId);

    for (const affId of affectedNodeIds) {
      const node = this.entityNodes?.get(affId);
      if (!node) continue;
      const dirtyChunkKeys = new Set<string>();
      for (const b of [...addedBlocks, ...removedBlocks]) {
        if ((b.entityId || this.rootComponentId) === node.id) {
          const ck = `${Math.floor(b.localX / 8)},${Math.floor(b.localY / 8)},${Math.floor(b.localZ / 8)}`;
          dirtyChunkKeys.add(ck);
          const bSize = b.size || 1;
          for (const [dx, dy, dz] of [[-bSize, 0, 0], [bSize, 0, 0], [0, -bSize, 0], [0, bSize, 0], [0, 0, -bSize], [0, 0, bSize]]) {
            const nck = `${Math.floor((b.localX + dx) / 8)},${Math.floor((b.localY + dy) / 8)},${Math.floor((b.localZ + dz) / 8)}`;
            if (nck !== ck) dirtyChunkKeys.add(nck);
          }
        }
      }
      if (dirtyChunkKeys.size === 0) {
        for (const key of node.voxelChunks?.keys() || []) dirtyChunkKeys.add(key);
      }
      this.updateNodeChunkMeshes(node, dirtyChunkKeys, addedBlocks, removedBlocks);
      this.updateNodeRigidBody(node.id, addedBlocks, removedBlocks);
    }

    this.updateTransform();

    if (this.scriptStatus !== 'running') {
      this.appliedForces.set(0, 0, 0);
      this.appliedTorques.set(0, 0, 0);
      for (const node of this.entityNodes.values()) {
        if (node.parentId !== null) node.localAngularVelocity.set(0, 0, 0);
      }
    }
    this.refreshActiveHighlights();
    this.notifyBlocksChanged(type, nodeId, event);
  }

  private static sameNodeBounds(a: NodeBlockBounds | null | undefined, b: NodeBlockBounds | null | undefined): boolean {
    if (a === b) return true;
    if (!a || !b) return false;
    return Math.abs(a.min[0] - b.min[0]) < 1e-6 && Math.abs(a.min[1] - b.min[1]) < 1e-6 && Math.abs(a.min[2] - b.min[2]) < 1e-6
      && Math.abs(a.max[0] - b.max[0]) < 1e-6 && Math.abs(a.max[1] - b.max[1]) < 1e-6 && Math.abs(a.max[2] - b.max[2]) < 1e-6;
  }

  private updateNodeBlockBoundsIncremental(addedBlocks: RuntimeVoxel[] = [], removedBlocks: RuntimeVoxel[] = []) {
    const cache = this.nodeBlockBoundsCache;
    if (!cache || cache.blocks !== this.blocks) {
      this.nodeBlockBoundsCache = null;
      return;
    }
    for (let i = 0; i < removedBlocks.length; i++) {
      const b = removedBlocks[i];
      const owner = b.entityId || this.rootComponentId;
      const bounds = cache.bounds.get(owner);
      const size = b.size || 1;
      if (!bounds
        || Math.abs(b.localX - bounds.min[0]) < 1e-4 || Math.abs(b.localX + size - bounds.max[0]) < 1e-4
        || Math.abs(b.localY - bounds.min[1]) < 1e-4 || Math.abs(b.localY + size - bounds.max[1]) < 1e-4
        || Math.abs(b.localZ - bounds.min[2]) < 1e-4 || Math.abs(b.localZ + size - bounds.max[2]) < 1e-4) {
        this.nodeBlockBoundsCache = null;
        return;
      }
    }
    for (let i = 0; i < addedBlocks.length; i++) {
      const b = addedBlocks[i];
      const owner = b.entityId || this.rootComponentId;
      const size = b.size || 1;
      const existing = cache.bounds.get(owner);
      if (!existing) {
        const minX = b.localX, minY = b.localY, minZ = b.localZ;
        const maxX = b.localX + size, maxY = b.localY + size, maxZ = b.localZ + size;
        cache.bounds.set(owner, Object.freeze({
          min: Object.freeze([minX, minY, minZ]),
          max: Object.freeze([maxX, maxY, maxZ]),
          size: Object.freeze([maxX - minX, maxY - minY, maxZ - minZ]),
          center: Object.freeze([(minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2]),
        }));
      } else if (
        b.localX < existing.min[0] || b.localY < existing.min[1] || b.localZ < existing.min[2]
        || b.localX + size > existing.max[0] || b.localY + size > existing.max[1] || b.localZ + size > existing.max[2]
      ) {
        const minX = Math.min(existing.min[0], b.localX);
        const minY = Math.min(existing.min[1], b.localY);
        const minZ = Math.min(existing.min[2], b.localZ);
        const maxX = Math.max(existing.max[0], b.localX + size);
        const maxY = Math.max(existing.max[1], b.localY + size);
        const maxZ = Math.max(existing.max[2], b.localZ + size);
        cache.bounds.set(owner, Object.freeze({
          min: Object.freeze([minX, minY, minZ]),
          max: Object.freeze([maxX, maxY, maxZ]),
          size: Object.freeze([maxX - minX, maxY - minY, maxZ - minZ]),
          center: Object.freeze([(minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2]),
        }));
      }
    }
    cache.length = this.blocks.length;
  }

  /** Rebuild any active entity/component bounding-box highlights whose bounds changed. */
  refreshActiveHighlights() {
    if (this.isHighlighted || this.highlightBox) {
      this.createHighlightBox();
    }
    if (this.selectedNodeId) {
      if (!this.entityNodes.has(this.selectedNodeId)) {
        this.setHighlightedNode(null);
      } else {
        const nextBounds = this.getNodeBlocksBounds(this.selectedNodeId);
        if (!Contraption.sameNodeBounds(this.nodeHighlightBounds, nextBounds)) {
          this.setHighlightedNode(this.selectedNodeId);
        }
      }
    }
    if (this.focusedHighlightNodeId) {
      if (!this.entityNodes.has(this.focusedHighlightNodeId)) {
        this.clearFocusHighlight();
      } else {
        const subtreeIds = this.collectSubtreeNodeIds(this.focusedHighlightNodeId);
        const expected = new Map<string, NodeBlockBounds>();
        const rootBounds = this.getNodeBlocksBounds(this.focusedHighlightNodeId);
        if (rootBounds) expected.set(this.focusedHighlightNodeId, rootBounds);
        if (subtreeIds) {
          for (const childId of subtreeIds) {
            if (childId === this.focusedHighlightNodeId) continue;
            const childBounds = this.getNodeBlocksBounds(childId);
            if (childBounds) expected.set(childId, childBounds);
          }
        }
        let unchanged = expected.size === this.focusHighlightEntries.length;
        if (unchanged) {
          for (const entry of this.focusHighlightEntries) {
            if (!Contraption.sameNodeBounds(entry.bounds, expected.get(entry.ownerNode.id))) {
              unchanged = false;
              break;
            }
          }
        }
        if (!unchanged) {
          this.setFocusHighlight(this.focusedHighlightNodeId, true);
          this.updateGlueSelectionPulse();
        }
      }
    }
    if (this.subtreeHighlightBoxes.length > 0
      && this.subtreeHighlightBoxes.every(entry => typeof entry.nodeId === 'string')) {
      let needsRebuild = false;
      for (const entry of this.subtreeHighlightBoxes) {
        if (!this.entityNodes.has(entry.nodeId)
          || !Contraption.sameNodeBounds(entry.bounds, this.getNodeBlocksBounds(entry.nodeId))) {
          needsRebuild = true;
          break;
        }
      }
      if (needsRebuild) {
        const remaining = this.subtreeHighlightBoxes
          .map(entry => entry.nodeId)
          .filter(id => this.entityNodes.has(id));
        this.highlightSubtree(remaining);
      }
    }
  }

  /**
   * Record a block edit between render frames. Types are place, remove, color, and
   * subdivide. Scripts observe it through ctx.blocks.pressed(type?) on the next frame;
   * the event clears at frame end.
   */
  notifyBlocksChanged(type: string, nodeId: string | null = null, event: BlockChangeDetails | null = null) {
    this.blocksChangedThisFrame = true;
    this.lastBlocksChangedEvent = Object.freeze({
      type,
      nodeId,
      ...(event && typeof event === 'object' ? cloneScriptData(event, {}) : {}),
      blockCount: this.blocks.length
    });
  }

  /** Authored bounds change with geometry/ownership, not simulation poses.
   * Build all component bounds in one pass after an edit; snapshots then read
   * immutable cached values instead of scanning all voxels for every component. */
  getNodeBlocksBounds(nodeId: string): NodeBlockBounds | null {
    const id = String(nodeId || this.rootComponentId);
    if (!this.nodeBlockBoundsCache || this.nodeBlockBoundsCache.blocks !== this.blocks
      || this.nodeBlockBoundsCache.length !== this.blocks.length) {
      const bounds = new Map<string, NodeBlockBounds>();
      let builtFromIndex = false;
      if (this.pickingVoxelIndexes?.shape === this.collisionCellMap) {
        let indexedCount = 0;
        for (const idx of this.pickingVoxelIndexes.indexes.values()) indexedCount += idx.size;
        if (indexedCount === this.blocks.length) {
          for (const [owner, idx] of this.pickingVoxelIndexes.indexes) {
            if (idx.size === 0) continue;
            const { minX, minY, minZ, maxX, maxY, maxZ } = idx.bounds;
            bounds.set(owner, Object.freeze({
              min: Object.freeze([minX, minY, minZ]),
              max: Object.freeze([maxX, maxY, maxZ]),
              size: Object.freeze([maxX - minX, maxY - minY, maxZ - minZ]),
              center: Object.freeze([(minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2]),
            }));
          }
          builtFromIndex = true;
        }
      }
      if (!builtFromIndex) {
        const ranges = new Map<string, CollisionBounds>();
        for (const block of this.blocks) {
          const owner = block.entityId || this.rootComponentId;
          const size = block.size || 1;
          const range = ranges.get(owner);
          if (range) {
            range.minX = Math.min(range.minX, block.localX);
            range.minY = Math.min(range.minY, block.localY);
            range.minZ = Math.min(range.minZ, block.localZ);
            range.maxX = Math.max(range.maxX, block.localX + size);
            range.maxY = Math.max(range.maxY, block.localY + size);
            range.maxZ = Math.max(range.maxZ, block.localZ + size);
          } else ranges.set(owner, { minX: block.localX, minY: block.localY, minZ: block.localZ,
            maxX: block.localX + size, maxY: block.localY + size, maxZ: block.localZ + size });
        }
        for (const [owner, { minX, minY, minZ, maxX, maxY, maxZ }] of ranges) {
          bounds.set(owner, Object.freeze({
            min: Object.freeze([minX, minY, minZ]),
            max: Object.freeze([maxX, maxY, maxZ]),
            size: Object.freeze([maxX - minX, maxY - minY, maxZ - minZ]),
            center: Object.freeze([(minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2]),
          }));
        }
      }
      this.nodeBlockBoundsCache = { blocks: this.blocks, length: this.blocks.length, bounds };
    }
    return this.nodeBlockBoundsCache.bounds.get(id) || null;
  }

  /**
   * Default editor pivot: the entity root returns to its authored entity
   * center, while a child returns to the center of the voxels it directly
   * owns. Empty components keep their current pivot.
   */
  getDefaultComponentPivot(nodeId: string = this.rootComponentId) {
    const id = String(nodeId || this.rootComponentId);
    const node = this.entityNodes.get(id);
    if (!node) return null;
    if (node.parentId === null) return this.localCenter.clone();
    const bounds = this.getNodeBlocksBounds(id);
    return bounds?.center
      ? new THREE.Vector3().fromArray(bounds.center as [number, number, number])
      : node.pivotLocal.clone();
  }

  /** Restore a component pivot to its default center without moving its subtree. */
  resetComponentPivot(nodeId: string = this.rootComponentId, options: any = {}) {
    const id = String(nodeId || this.rootComponentId);
    const target = this.getDefaultComponentPivot(id);
    if (!target) return { ok: false, reason: 'component_not_found' };
    const isRoot = this.entityNodes.get(id)?.parentId === null;
    const hadRootOverride = isRoot && this.rootPivotOverride !== null;
    const result: any = this.setComponentPivot(id, target, options);
    if (!result.ok) return result;
    if (isRoot) this.rootPivotOverride = null;
    return hadRootOverride && !result.changed
      ? { ...result, changed: true, pivot: target.toArray() }
      : result;
  }

  createChildEntity(parentId: string, cellKeysOrBlocks: Iterable<RuntimeVoxel | string>, requestedId: string | null = null) {
    const parent = this.entityNodes.get(parentId);
    if (!parent || !cellKeysOrBlocks || this.childDefinitions.size >= MAX_ENTITY_COMPONENTS - 1) return null;
    if (requestedId !== null && !isValidComponentId(String(requestedId))) return null;

    let selectedBlocks = [];
    if (Array.isArray(cellKeysOrBlocks) && cellKeysOrBlocks.length > 0 && typeof cellKeysOrBlocks[0] === 'object' && cellKeysOrBlocks[0] !== null && 'localX' in cellKeysOrBlocks[0]) {
      const blockSet = new Set(cellKeysOrBlocks);
      selectedBlocks = this.blocks.filter(block => (
        (block.entityId || this.rootComponentId) === parentId && blockSet.has(block)
      ));
    } else if (cellKeysOrBlocks instanceof Set && cellKeysOrBlocks.size > 0 && typeof [...cellKeysOrBlocks][0] === 'object' && [...cellKeysOrBlocks][0] !== null && 'localX' in ([...cellKeysOrBlocks][0] as object)) {
      const blockSet = cellKeysOrBlocks;
      selectedBlocks = this.blocks.filter(block => (
        (block.entityId || this.rootComponentId) === parentId && blockSet.has(block)
      ));
    } else {
      const selectedCells = new Set([...cellKeysOrBlocks].map(String));
      selectedBlocks = this.blocks.filter(block => (
        (block.entityId || this.rootComponentId) === parentId && selectedCells.has(collisionCellKey(block))
      ));
    }
    if (selectedBlocks.length === 0) return null;

    const bounds = this.getPreparedChildBounds(selectedBlocks);
    return this.createChildEntityFromPrepared(parentId, selectedBlocks, bounds, requestedId);
  }

  private getPreparedChildBounds(selectedBlocks: readonly RuntimeVoxel[]) {
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (const b of selectedBlocks) {
      const s = b.size || 1;
      minX = Math.min(minX, b.localX);
      minY = Math.min(minY, b.localY);
      minZ = Math.min(minZ, b.localZ);
      maxX = Math.max(maxX, b.localX + s);
      maxY = Math.max(maxY, b.localY + s);
      maxZ = Math.max(maxZ, b.localZ + s);
    }
    return { minX, minY, minZ, maxX, maxY, maxZ };
  }

  /** Commit a child component after BulkEditJob has validated and bounded it. */
  createChildEntityFromPrepared(parentId: string, selectedBlocks: RuntimeVoxel[], bounds: CollisionBounds, requestedId: string | null = null) {
    const parent = this.entityNodes.get(parentId);
    if (!parent || !Array.isArray(selectedBlocks) || selectedBlocks.length === 0
      || this.childDefinitions.size >= MAX_ENTITY_COMPONENTS - 1) return null;
    if (requestedId !== null && !isValidComponentId(String(requestedId))) return null;
    if (!bounds || !Number.isFinite(bounds.minX) || !Number.isFinite(bounds.maxX)) return null;
    // Ownership and bounds were checked incrementally by BulkEditJob. The
    // entity remains stopped until this atomic hierarchy mutation completes.

    let id = String(requestedId || `child_${this.nextChildId++}`);
    while (this.entityNodes.has(id) || this.childDefinitions.has(id)) {
      id = `child_${this.nextChildId++}`;
    }

    const pivot = new THREE.Vector3(
      (bounds.minX + bounds.maxX) / 2,
      (bounds.minY + bounds.maxY) / 2,
      (bounds.minZ + bounds.maxZ) / 2
    );

    for (const block of selectedBlocks) block.entityId = id;
    this.childDefinitions.set(id, {
      id,
      parentId,
      pivot: pivot.toArray(),
      bodyType: BodyType.KINEMATIC,
      restitution: this.restitution,
      friction: this.friction,
      useGravity: true, collisionEnabled: true, seats: []
    });
    this.rebuildEntityHierarchy();
    return this.entityNodes.get(id) || null;
  }

  /** Whole-voxel (1x1) parent-cell keys of one component, used by the child
   *  selection UI. Collision itself runs on the finer 0.125 micro boxes. */
  getEntityCollisionCellKeys(nodeId: string, bounds: CollisionBounds | null = null) {
    const keys = new Set<string>();
    for (const block of this.blocks) {
      if ((block.entityId || this.rootComponentId) !== nodeId) continue;
      const x = Math.floor(block.localX + 1e-6);
      const y = Math.floor(block.localY + 1e-6);
      const z = Math.floor(block.localZ + 1e-6);
      if (bounds && (
        x < bounds.minX || x > bounds.maxX
        || y < bounds.minY || y > bounds.maxY
        || z < bounds.minZ || z > bounds.maxZ
      )) continue;
      keys.add(`${x},${y},${z}`);
    }
    return keys;
  }

  isEntityDescendantOf(nodeId: string, ancestorId: string) {
    let node = this.entityNodes.get(nodeId);
    while (node?.parentId) {
      if (node.parentId === ancestorId) return true;
      node = this.entityNodes.get(node.parentId);
    }
    return false;
  }

  setFocusHighlight(nodeId: string | null, force = false) {
    if (!force && nodeId === this.focusedHighlightNodeId) return;
    this.clearFocusHighlight();
    if (!nodeId) return;

    const node = this.entityNodes.get(nodeId);
    if (!node) return;
    this.focusedHighlightNodeId = nodeId;

    const materials = new Map<number, THREE.MeshStandardNodeMaterial>();
    this.focusHighlightMaterials = materials;
    this.focusHighlightGeometries = [];

    const createBoxForBounds = (ownerNode: EntityNode, bounds: NodeBlockBounds | null, isChild = false) => {
      if (!bounds) return;
      const sx = bounds.size[0];
      const sy = bounds.size[1];
      const sz = bounds.size[2];
      const cx = bounds.center[0] - ownerNode.pivotLocal.x;
      const cy = bounds.center[1] - ownerNode.pivotLocal.y;
      const cz = bounds.center[2] - ownerNode.pivotLocal.z;

      const outlineGeometry = new SelectionOutlineGeometry(sx, sy, sz);
      this.focusHighlightGeometries.push(outlineGeometry);

      const container = new THREE.Group();
      container.name = isChild ? 'ChildBreathingHighlight' : 'FocusedNodeHighlight';
      container.position.set(cx, cy, cz);
      const depth = componentOutlineDepth(this.entityNodes, ownerNode.id);
      let material = materials.get(depth);
      if (!material) {
        material = createSelectionOutlineMaterial(componentOutlineColor(this.entityNodes, ownerNode.id), this.subtleHover ? 0.4 : 0.95);
        materials.set(depth, material);
      }
      const outline = createSelectionOutline(outlineGeometry, material);
      outline.renderOrder = 23;
      container.add(outline);
      hookSceneMaterials(container);
      ownerNode.group.add(container);
      this.focusHighlightEntries.push({ container, ownerNode, isChild, bounds });
    };

    // 1. Focused node bounding box (non-descendant blocks of this node)
    createBoxForBounds(node, this.getNodeBlocksBounds(nodeId), false);

    // 2. Descendants keep their absolute-depth colors while their outlines pulse.
    const subtreeIds = this.collectSubtreeNodeIds(nodeId);
    if (subtreeIds) {
      for (const childId of subtreeIds) {
        if (childId === nodeId) continue;
        const childNode = this.entityNodes.get(childId);
        if (!childNode) continue;
        createBoxForBounds(childNode, this.getNodeBlocksBounds(childId), true);
      }
    }
  }

  clearFocusHighlight() {
    if (this.focusHighlightEntries) {
      for (const entry of this.focusHighlightEntries) entry.container.removeFromParent();
    }
    this.focusHighlightEntries = [];
    if (this.focusHighlightGeometries) {
      for (const geo of this.focusHighlightGeometries) geo.dispose();
    }
    this.focusHighlightGeometries = [];
    if (this.focusHighlightMaterials) {
      for (const mat of this.focusHighlightMaterials.values()) mat.dispose();
    }
    this.focusHighlightMaterials = null;
    this.focusedHighlightNodeId = null;
  }

  setGlueSelection(nodeId: string, cellKeys: Iterable<string>) {
    this.clearGlueSelection();
    const node = this.entityNodes.get(nodeId);
    if (!node || !cellKeys) return;

    // Show the focused node and descendants with their depth colors.
    this.setFocusHighlight(nodeId);

    const boxGeometry = new SelectionOutlineGeometry();
    const materials = { selectedLine: createSelectionOutlineMaterial(componentOutlineColor(this.entityNodes, nodeId)) };
    this.glueHighlightMaterials = materials;
    this.glueHighlightGeometries = { boxGeometry };

    for (const key of cellKeys) {
      const [x, y, z] = key.split(',').map(Number);
      const container = new THREE.Group();
      container.name = 'GluePendingChildHighlight';
      container.position.set(
        x + 0.5 - node.pivotLocal.x,
        y + 0.5 - node.pivotLocal.y,
        z + 0.5 - node.pivotLocal.z
      );
      const outline = createSelectionOutline(boxGeometry, materials.selectedLine);
      outline.renderOrder = 25;
      container.add(outline);
      node.group.add(container);
      this.glueHighlightEntries.push({ container, role: 'selected', cell: { x, y, z }, entityId: node.id });
    }
    this.glueSelectionGroup = node.group;
    this.updateGlueSelectionPulse();
  }

  clearGlueSelection() {
    for (const entry of this.glueHighlightEntries) entry.container.removeFromParent();
    this.glueHighlightEntries = [];
    this.glueHighlightGeometries?.boxGeometry?.dispose();
    if (this.glueHighlightMaterials) {
      for (const material of Object.values(this.glueHighlightMaterials)) material.dispose();
    }
    this.glueHighlightGeometries = null;
    this.glueHighlightMaterials = null;
    this.glueSelectionGroup = null;
    this.clearFocusHighlight();
  }

  updateGlueSelectionPulse() {
    const wave = (Math.sin(this.totalRuntime * 4.4) + 1) * 0.5;
    const counterWave = (Math.sin(this.totalRuntime * 4.4 + Math.PI * 0.55) + 1) * 0.5;
    if (this.glueHighlightMaterials) {
      this.glueHighlightMaterials.selectedLine.opacity = 0.52 + counterWave * 0.46;
    }
    if (this.focusHighlightMaterials) {
      const focusedDepth = componentOutlineDepth(this.entityNodes, this.focusedHighlightNodeId || this.rootComponentId);
      for (const [depth, material] of this.focusHighlightMaterials) {
        material.opacity = this.subtleHover ? 0.4 : depth === focusedDepth ? 0.7 + counterWave * 0.25 : 0.35 + wave * 0.60;
      }
    }
  }

  createVoxelMesh(...args: Parameters<typeof createVoxelMesh>) {
    return createVoxelMesh(...args);
  }

  buildNodeChunkMeshes(node: EntityNode) {
    buildNodeChunkMeshes(node, this.blocks, this.rootComponentId);
  }

  updateNodeChunkMeshes(node: EntityNode, dirtyChunkKeys: Set<string>, addedBlocks: RuntimeVoxel[] = [], removedBlocks: RuntimeVoxel[] = [], dirtyColorCell: readonly [number, number, number] | null = null) {
    updateNodeChunkMeshes(node, this.blocks, this.rootComponentId, dirtyChunkKeys, addedBlocks, removedBlocks, dirtyColorCell);
  }

  createHighlightBox() {
    const wasVisible = this.isHighlighted || (this.highlightBox?.material?.opacity > 0);
    if (!this.blocks || this.blocks.length === 0) {
      if (this.highlightBox) {
        this.highlightBox.removeFromParent();
        this.highlightBox.geometry?.dispose();
        this.highlightBox.material?.dispose();
        this.highlightBox = null;
      }
      return;
    }

    const currentCenter = new THREE.Vector3(
      (this.minLocal.x + this.maxLocal.x) / 2,
      (this.minLocal.y + this.maxLocal.y) / 2,
      (this.minLocal.z + this.maxLocal.z) / 2
    );
    const rootPivot = this.entityNodes?.get(this.rootComponentId)?.pivotLocal || this.rootPivotOverride || this.localCenter;
    const boxOffset = currentCenter.sub(rootPivot);
    const width = Math.max(0.1, this.size.x);
    const height = Math.max(0.1, this.size.y);
    const depth = Math.max(0.1, this.size.z);

    if (this.highlightBox) {
      this.highlightBox.position.copy(boxOffset);
      const params = (this.highlightBox.geometry as any)?.parameters;
      if (params && params.width === width && params.height === height && params.depth === depth) {
        return;
      }
      this.highlightBox.removeFromParent();
      this.highlightBox.geometry?.dispose();
      this.highlightBox.material?.dispose();
      this.highlightBox = null;
    }

    const geometry = new SelectionOutlineGeometry(width, height, depth);
    this.highlightBox = createSelectionOutline(geometry, createSelectionOutlineMaterial(COMPONENT_OUTLINE_COLORS[0], wasVisible ? 0.9 : 0));
    this.highlightBox.renderOrder = 30;
    this.highlightBox.position.copy(boxOffset);
    hookSceneMaterials(this.highlightBox);
    this.rootGroup.add(this.highlightBox);
  }

  flashAssemblyHighlight() {
    this.assemblyHighlightUntil = performance.now() + 1500;
    this.updateHighlightOpacity();
  }

  setHighlighted(highlighted: boolean, subtle = false) {
    if (this.subtleHover !== subtle) {
      this.subtleHover = subtle;
      this.updateGlueSelectionPulse();
    }
    this.isHighlighted = !!highlighted;
    this.updateHighlightOpacity();
  }

  private updateHighlightOpacity() {
    // The assembly flash fades independently of the current tool's hover state.
    const remaining = this.assemblyHighlightUntil ? this.assemblyHighlightUntil - performance.now() : 0;
    if (remaining <= 0) this.assemblyHighlightUntil = 0;
    if (this.highlightBox) {
      const hover = this.isHighlighted ? (this.subtleHover ? 0.4 : 0.9) : 0;
      const flash = 0.65 * Math.max(0, Math.min(1, remaining / 300));
      this.highlightBox.material.opacity = Math.max(hover, flash);
    }
  }

  getHierarchyTree() {
    const buildNode = (id: string): EntityHierarchyTree | null => {
      const node = this.entityNodes.get(id);
      if (!node) return null;
      const blocks = this.blocks.filter(b => (b.entityId || this.rootComponentId) === id);
      const voxelVolume = blocks.reduce((sum, b) => sum + Math.pow(b.size || 1, 3), 0);
      const childArray = [];
      if (node.children) {
        for (const childId of [...node.children].sort(compareComponentIds)) {
          const childTree = buildNode(childId);
          if (childTree) childArray.push(childTree);
        }
      }
      return {
        id: node.id,
        name: this.getComponentName(id),
        parentId: node.parentId,
        kind: node.parentId === null ? 'root' : 'child',
        bodyType: this.getNodeDefaultBodyConfig(id)?.bodyType || this.getNodeBodyType(id),
        blockCount: blocks.length,
        volume: Number(voxelVolume.toFixed(2)),
        pivot: [node.pivotLocal.x, node.pivotLocal.y, node.pivotLocal.z],
        localPosition: node.localPosition.toArray(),
        children: childArray
      };
    };

    return buildNode(this.rootComponentId);
  }

  setHighlightedNode(nodeId: string | null) {
    if (this.nodeHighlightBox) {
      this.nodeHighlightBox.removeFromParent();
      if (this.nodeHighlightGeometries) {
        for (const g of Object.values(this.nodeHighlightGeometries)) (g as any)?.dispose?.();
      }
      if (this.nodeHighlightMaterials) {
        for (const m of Object.values(this.nodeHighlightMaterials)) (m as any)?.dispose?.();
      }
      this.nodeHighlightBox = null;
      this.nodeHighlightBounds = null;
      this.nodeHighlightGeometries = null;
      this.nodeHighlightMaterials = null;
    }
    this.selectedNodeId = nodeId || null;
    if (!nodeId) return;

    const built = this.buildNodeHighlightBox(nodeId);
    if (built) {
      this.nodeHighlightBox = built.group;
      this.nodeHighlightBounds = built.bounds;
      this.nodeHighlightGeometries = built.geometries;
      this.nodeHighlightMaterials = built.materials;
    }
  }

  /**
   * Create highlight boxes for subtree nodes; each box follows its node.
   */
  highlightSubtree(nodeIds: string[]) {
    this.clearSubtreeHighlight();
    if (!nodeIds || nodeIds.length === 0) return;
    for (const id of nodeIds) {
      const built = this.buildNodeHighlightBox(id);
      if (!built) continue;
      this.subtreeHighlightBoxes.push({ nodeId: id, ...built });
    }
  }

  clearSubtreeHighlight() {
    for (const entry of this.subtreeHighlightBoxes) {
      entry.group.removeFromParent();
      if (entry.geometries) {
        for (const g of Object.values(entry.geometries)) (g as any)?.dispose?.();
      }
      if (entry.materials) {
        for (const m of Object.values(entry.materials)) (m as any)?.dispose?.();
      }
    }
    this.subtreeHighlightBoxes = [];
  }

  /**
   * Highlight concrete blocks selected by a two-point box. Each wireframe attaches
   * to its owning node group and follows entity transforms.
   */
  highlightBlocks(blockList: RuntimeVoxel[], { surface = true }: { surface?: boolean } = {}) {
    this.clearSubtreeHighlight();
    if (!blockList || blockList.length === 0) return;

    const nodeMap = new Map<string, any[]>();
    for (const b of blockList) {
      const nodeId = b.entityId || this.rootComponentId;
      let list = nodeMap.get(nodeId);
      if (!list) {
        list = [];
        nodeMap.set(nodeId, list);
      }
      list.push(b);
    }

    for (const [nodeId, blocks] of nodeMap) {
      const node = this.entityNodes.get(nodeId) || this.entityNodes.get(this.rootComponentId);
      if (!node) continue;

      let minX = Infinity, minY = Infinity, minZ = Infinity;
      let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
      for (const b of blocks) {
        const s = b.size || 1;
        if (b.localX < minX) minX = b.localX;
        if (b.localY < minY) minY = b.localY;
        if (b.localZ < minZ) minZ = b.localZ;
        if (b.localX + s > maxX) maxX = b.localX + s;
        if (b.localY + s > maxY) maxY = b.localY + s;
        if (b.localZ + s > maxZ) maxZ = b.localZ + s;
      }

      const sx = Math.max(0.001, maxX - minX);
      const sy = Math.max(0.001, maxY - minY);
      const sz = Math.max(0.001, maxZ - minZ);
      const pivot = node.pivotLocal;
      const cx = (minX + maxX) / 2 - pivot.x;
      const cy = (minY + maxY) / 2 - pivot.y;
      const cz = (minZ + maxZ) / 2 - pivot.z;

      const boxGeo = new SelectionOutlineGeometry(sx, sy, sz);
      const lineMat = createSelectionOutlineMaterial(componentOutlineColor(this.entityNodes, nodeId));
      const lines = createSelectionOutline(boxGeo, lineMat);
      lines.position.set(cx, cy, cz);
      lines.renderOrder = 33;
      const surfaceGeometry = surface ? buildSelectionHighlightGeometry(blocks.map(b => ({
        minX: b.localX, minY: b.localY, minZ: b.localZ,
        maxX: b.localX + (b.size || 1), maxY: b.localY + (b.size || 1), maxZ: b.localZ + (b.size || 1),
      })), { x: (minX + maxX) / 2, y: (minY + maxY) / 2, z: (minZ + maxZ) / 2 }) : null;
      const surfaceMaterial = surface ? createSelectionHighlightMaterial() : null;
      if (surfaceGeometry && surfaceMaterial) {
        const mesh = new THREE.Mesh(surfaceGeometry, surfaceMaterial);
        mesh.name = 'SelectedEntityVoxels';
        mesh.renderOrder = 32;
        lines.add(mesh);
      }
      node.group.add(lines);
      this.subtreeHighlightBoxes.push({ group: lines, geometries: { box: boxGeo, surfaceGeometry }, materials: { lineMat, surfaceMaterial } });
    }
  }

  /** Build a depth-colored highlight attached to one node, including its pivot. */
  buildNodeHighlightBox(nodeId: string) {
    const node = this.entityNodes.get(nodeId);
    if (!node) return null;

    const group = new THREE.Group();
    group.name = `NodeHighlight_${nodeId}`;
    group.position.set(0, 0, 0);

    const geometries: any = {};
    const materials: any = {};

    // Red pivot indicator dot at node origin (0, 0, 0)
    // Fixed 3px screen-space square point without wireframe or mesh distortion
    const pivotMat = new THREE.PointsNodeMaterial({
      color: 0xff2222,
      size: 3,
      sizeAttenuation: false,
      depthTest: false,
      depthWrite: false,
      transparent: true,
      opacity: 1.0
    });

    const pivotPoint = new THREE.Sprite(pivotMat);
    pivotPoint.name = `NodePivotPoint_${nodeId}`;
    pivotPoint.renderOrder = 99;
    pivotPoint.position.set(0, 0, 0);

    group.add(pivotPoint);

    materials.pivotMat = pivotMat;

    const bounds = this.getNodeBlocksBounds(nodeId);
    if (bounds) {
      const sx = bounds.size[0];
      const sy = bounds.size[1];
      const sz = bounds.size[2];
      const cx = bounds.center[0] - node.pivotLocal.x;
      const cy = bounds.center[1] - node.pivotLocal.y;
      const cz = bounds.center[2] - node.pivotLocal.z;

      const box = new SelectionOutlineGeometry(sx, sy, sz);
      const lineMat = createSelectionOutlineMaterial(componentOutlineColor(this.entityNodes, nodeId));
      const outline = createSelectionOutline(box, lineMat);
      outline.renderOrder = 32;
      outline.position.set(cx, cy, cz);
      group.add(outline);
      geometries.box = box;
      materials.lineMat = lineMat;
    }

    node.group.add(group);

    return { group, geometries, materials, bounds };
  }

  // =========================================================================
  // UPDATE LOOP (dispatch motion by mode)
  // =========================================================================

  update(dt: number, inputState: ScriptInputState | null = null, runtimeContext: ScriptRuntimeContext | null = null) {
    if (this.assemblyHighlightUntil) this.updateHighlightOpacity();
    if (this.serverManaged === true && this.serverExecutesLocally !== true) {
      // A replica is a moving collider, not an independent simulation. Its
      // history and transforms come from applyReplicaBodyPoses, and must not
      // be recaptured here before swept collision/render interpolation.
      // A stopped replica held by the wrench is integrated locally instead.
      // Capture each manual physics tick without granting script execution.
      if (this.isWrenchGrabbed) this.capturePreviousEntityTransforms();
      this.updateTransform();
      return;
    }
    this.capturePreviousEntityTransforms();
    this.totalRuntime += dt;

    if (this.nodeHighlightMaterials) {
      const pulse = (Math.sin(this.totalRuntime * 5.0) + 1) * 0.5;
      if (this.nodeHighlightMaterials.lineMat) {
        this.nodeHighlightMaterials.lineMat.opacity = 0.6 + pulse * 0.38;
      }
      if (this.nodeHighlightMaterials.pivotMat) {
        this.nodeHighlightMaterials.pivotMat.opacity = 0.85 + pulse * 0.15;
      }
    }

    // A controller may drive child entities regardless of the root motion mode.
    this.updateProgrammable(dt, inputState, runtimeContext);

    switch (this.mode) {
      case ContraptionMode.PROGRAMMABLE:
        break;

      case ContraptionMode.FREE_PHYSICS:
      case ContraptionMode.PROJECTILE:
      default:
        // Handled by physics engine
        break;
    }

    this.updateChildEntities(dt);
    // Kinematic-root spin integrates directly into entity orientation and,
    // like child kinematics, advances only on frames where the script commands it.
    if (this.bodyType === BodyType.KINEMATIC) {
      const rootNode = this.entityNodes.get(this.rootComponentId);
      if (rootNode?.commandedThisFrame) {
        const spinSpeed = rootNode.localAngularVelocity.length();
        if (spinSpeed > 1e-8) {
          const spinRotation = new THREE.Quaternion().setFromAxisAngle(
            rootNode.localAngularVelocity.clone().normalize(),
            spinSpeed * dt
          );
          this.quaternion.multiply(spinRotation).normalize();
        }
      }
      this.velocity.set(0, 0, 0);
      this.angularVelocity.set(0, 0, 0);
      this.appliedForces.set(0, 0, 0);
      this.appliedTorques.set(0, 0, 0);
    }
    this.updateGlueSelectionPulse();
    this.updateTransform();

    // Component command flags are consumed by updateChildEntities above, then
    // reset for the next frame. A component may only keep spinning while code
    // re-commands it each simulation update: no command this update (switch off, code
    // cleared, compile error) leaves its angular velocity at the default 0,
    // mirroring how forces are cleared by physics.
    for (const node of this.entityNodes.values()) {
      node.commandedThisFrame = false;
    }
    // Blocks-changed is an edge snapshot (ctx.blocks.pressed()). Edits happen
    // between simulation updates, so the flag survives one script evaluation.
    this.blocksChangedThisFrame = false;
  }

  updateChildEntities(dt: number) {
    for (const node of this.entityNodes.values()) {
      if (node.parentId === null) continue;
      if (node.bodyType !== BodyType.KINEMATIC) {
        node.localAngularVelocity.set(0, 0, 0);
        continue;
      }
      // A component only rotates while code actually commanded it this frame.
      // Turning the switch off, clearing its code, or a compile error in the
      // driving script all leave the angular velocity at its default of 0.
      if (!this.isNodeScriptEnabled(node.id) || !node.commandedThisFrame) {
        node.localAngularVelocity.set(0, 0, 0);
        continue;
      }
      const speed = node.localAngularVelocity.length();
      if (speed < 1e-8) continue;
      const rotation = new THREE.Quaternion().setFromAxisAngle(
        node.localAngularVelocity.clone().normalize(),
        speed * dt
      );
      node.localQuaternion.multiply(rotation).normalize();
      node.group.quaternion.copy(node.localQuaternion);
    }
  }

  capturePreviousEntityTransforms() {
    for (const group of this.decorationGroups.values()) captureDecorationTransforms(group);
    this.previousPosition.copy(this.position);
    this.previousQuaternion.copy(this.quaternion);
    this.rootGroup.updateMatrixWorld(true);
    let historyChanged = false;
    for (const node of this.entityNodes.values()) {
      node.previousLocalPosition ||= node.localPosition.clone();
      node.previousLocalQuaternion ||= node.localQuaternion.clone();
      node.previousLocalPosition.copy(node.localPosition);
      node.previousLocalQuaternion.copy(node.localQuaternion);
      node.group.updateWorldMatrix(true, false);
      if (!node.previousWorldMatrix || !node.previousWorldMatrix.equals(node.group.matrixWorld)) historyChanged = true;
      if (!node.previousWorldMatrix) node.previousWorldMatrix = new THREE.Matrix4();
      node.previousWorldMatrix.copy(node.group.matrixWorld);
    }
    // Even a newly stopped body needs one update to settle its swept history.
    if (historyChanged) this.invalidateCollisionPoseCache();
  }

  /** Project a received trajectory without running code, forces or constraints.
   * Contact velocity derives from the actual interpolated path, so a stopped
   * stream cannot keep pushing riders with a stale published velocity.
   */
  applyReplicaBodyPoses(poses: readonly { id: string; position: number[]; quaternion: number[]; collisionEnabled?: boolean }[], dt: number, options: any = {}) {
    if (this.serverManaged !== true || this.serverExecutesLocally === true) return false;
    if (this.physicsSimulationEnabled !== false) this.setPhysicsSimulationEnabled(false);
    this.scriptStatus = 'stopped';
    this.capturePreviousEntityTransforms();
    const previous = new Map([...this.rigidBodies.values()].map(body => [body.id, {
      position: body.position.clone(), quaternion: body.quaternion.clone(),
    }]));
    let resetCollisionHistory = options.resetHistory === true;
    for (const pose of poses) {
      const body = this.getRigidBody(pose.id);
      if (!body) continue;
      if (typeof pose.collisionEnabled === 'boolean') {
        this.setNodeCollisionEnabled(body.id, pose.collisionEnabled, { runtimeOnly: true });
      }
      body.position.fromArray(pose.position);
      body.quaternion.fromArray(pose.quaternion).normalize();
      body.simulationEnabled = false;
      body.appliedForces.set(0, 0, 0);
      body.appliedTorques.set(0, 0, 0);
      const old = previous.get(body.id)!;
      const reset = options.resetHistory === true || !(dt > 0) || body.position.distanceTo(old.position) > 8;
      resetCollisionHistory ||= reset;
      body.velocity.copy(body.position).sub(old.position).multiplyScalar(reset ? 0 : 1 / dt);
      const rotation = body.quaternion.clone().multiply(old.quaternion.clone().invert()).normalize();
      if (rotation.w < 0) rotation.set(-rotation.x, -rotation.y, -rotation.z, -rotation.w);
      const sine = Math.hypot(rotation.x, rotation.y, rotation.z);
      const scale = reset || sine < 1e-8 ? 0 : 2 * Math.atan2(sine, rotation.w) / (sine * dt);
      body.angularVelocity.set(rotation.x, rotation.y, rotation.z).multiplyScalar(scale);
      body.previousKinematicPosition.copy(reset ? body.position : old.position);
      body.previousKinematicQuaternion.copy(reset ? body.quaternion : old.quaternion);
    }
    // Kinematic children also have received poses (bearings, pistons, seats).
    // The ordinary solver projects only dynamic children; replicas must
    // project every child in parent-first hierarchy order instead.
    this.updateTransform();
    const project = (id: string) => {
      const node = this.entityNodes.get(id);
      if (!node) return;
      if (id !== this.rootComponentId) this.syncBodyToNode(this.getRigidBody(id));
      for (const childId of node.children) project(childId);
    };
    project(this.rootComponentId);
    this.updateTransform();
    if (resetCollisionHistory) this.capturePreviousEntityTransforms();
    return true;
  }

  getSerializableComponentStates() {
    const states: Record<string, unknown> = {};
    const entries = [...this.componentVariables.entries()]
      .sort(([left], [right]) => compareComponentIds(left, right));
    for (const [id, state] of entries) {
      states[id] = cloneScriptData(state, {});
    }
    return states;
  }

  buildScriptRuntimeSnapshot(dt: number, inputState: ScriptInputState | null, runtimeContext: ScriptRuntimeContext | null, time: number, tick: number) {
    const euler = new THREE.Euler().setFromQuaternion(this.quaternion, 'YXZ');
    const rawPlayers = Array.isArray(runtimeContext?.players) ? runtimeContext.players : [];
    const optionalVector = (value: unknown) => Array.isArray(value) && value.length >= 3
      ? value.slice(0, 3).map(part => Number(part) || 0)
      : null;
    const optionalNumber = (value: unknown) => Number.isFinite(Number(value)) ? Number(value) : null;
    const optionalBoolean = (value: unknown) => typeof value === 'boolean' ? value : null;
    const players = rawPlayers.map(player => {
      const requestedMass = Number(player?.mass);
      const eyePosition = optionalVector(player?.eyePosition || player?.position) || [0, 0, 0];
      return {
        id: String(player?.id || 'player'),
        position: [...eyePosition],
        eyePosition,
        feetPosition: optionalVector(player?.feetPosition),
        velocity: optionalVector(player?.velocity),
        yaw: optionalNumber(player?.yaw),
        pitch: optionalNumber(player?.pitch),
        isLocal: player?.isLocal === true,
        isOnGround: optionalBoolean(player?.isOnGround),
        isFlying: optionalBoolean(player?.isFlying),
        isCrouching: optionalBoolean(player?.isCrouching),
        isSprinting: optionalBoolean(player?.isSprinting),
        isInWater: optionalBoolean(player?.isInWater),
        ridingEntityId: player?.ridingEntityId == null ? null : String(player.ridingEntityId),
        ridingBodyId: player?.ridingBodyId == null ? null : String(player.ridingBodyId),
        avatarEntityId: player?.avatarEntityId == null ? null : String(player.avatarEntityId),
        mass: Number.isFinite(requestedMass) && requestedMass > 0
          ? requestedMass
          : PLAYER_MASS_KG
      };
    });
    const components = [...this.entityNodes.values()]
      .sort((left, right) => {
        if (left.parentId === null) return right.parentId === null ? 0 : -1;
        if (right.parentId === null) return 1;
        return compareComponentIds(left.id, right.id);
      })
      .map(node => {
        const body = this.getRigidBody(node.id);
        return {
          id: node.id,
          parentId: node.parentId,
          children: [...node.children].sort(compareComponentIds),
          worldPosition: this.getEntityNodeWorldPosition(node.id).toArray(),
          worldRotation: this.getEntityNodeWorldQuaternion(node.id).toArray(),
          localPosition: node.parentId === null ? [0, 0, 0] : node.localPosition.toArray(),
          localRotation: node.parentId === null ? this.quaternion.toArray() : node.localQuaternion.toArray(),
          pivot: node.pivotLocal.toArray(),
          seats: this.getComponentSeats(node.id).map(seat => ({
            position: [...seat.position],
            rotation: [...seat.rotation],
            fixedOrientation: seat.fixedOrientation
          })),
          bounds: this.getNodeBlocksBounds(node.id),
          constraints: this.getConstraints(node.id),
          decorations: this.getRuntimeComponentDecorations(node.id),
          body: {
            type: this.getNodeBodyType(node.id),
            mass: this.getNodeBodyMass(node.id),
            material: this.getNodeBodyMaterial(node.id),
            useGravity: this.getNodeGravityEnabled(node.id),
            collisionEnabled: this.getNodeCollisionEnabled(node.id),
            velocity: body?.velocity.toArray() || [0, 0, 0],
            angularVelocity: body?.angularVelocity.toArray() || [0, 0, 0]
          }
        };
      });
    let nearbyEntities: readonly unknown[] = [];
    try {
      if ([...this.nodeScripts.values()].some(code => code?.includes('ctx.world'))) {
        nearbyEntities = runtimeContext?.world?.entities?.(this.position.toArray(), 64) || [];
      }
    } catch (_) { }
    let selection: unknown = null;
    try {
      if ([...this.nodeScripts.values()].some(code => code?.includes('ctx.selection'))) {
        selection = runtimeContext?.selection?.get?.() || null;
      }
    } catch (_) { }
    const scriptOrder = [...this.compiledNodeScripts.keys()].sort((left, right) => {
      if (left === this.rootComponentId) return right === this.rootComponentId ? 0 : -1;
      if (right === this.rootComponentId) return 1;
      return compareComponentIds(left, right);
    });
    const messageBatch: EntityMessage[] = [];
    let messageBatchBytes = 0;
    for (const message of this.pendingEntityMessages) {
      if (messageBatch.length >= SCRIPT_MESSAGE_BATCH_LIMIT) break;
      const bytes = message.encoding === 'utf8'
        ? new TextEncoder().encode(message.payload).byteLength
        : message.payload.length;
      if (messageBatch.length && messageBatchBytes + bytes > SCRIPT_MESSAGE_BATCH_BYTES) break;
      messageBatch.push(message);
      messageBatchBytes += bytes;
    }
    this.pendingEntityMessageBatchSize = messageBatch.length;
    const clickedBlock = this.pendingClickedBlocks[0] || null;
    this.pendingClickedBlockBatch = clickedBlock;
    return cloneScriptData({
      entityId: this.publicId,
      rootComponentId: this.rootComponentId,
      time,
      deltaTime: dt,
      tick,
      commandSequence: this.scriptCommandSequence,
      position: this.position.toArray(),
      velocity: this.velocity.toArray(),
      rotation: [euler.x, euler.y, euler.z],
      angularVelocity: this.angularVelocity.toArray(),
      groundDistance: this.groundDistance,
      isOnGround: this.isOnGround === true,
      mass: this.mass,
      bodyType: this.bodyType,
      gravity: runtimeContext?.gravity || [0, -18, 0],
      limits: { maxForce: this.maxForce, maxTorque: this.maxTorque },
      input: {
        down: scriptInputCodes(inputState, 'down'),
        pressed: scriptInputCodes(inputState, 'pressed'),
        released: scriptInputCodes(inputState, 'released')
      },
      blocks: {
        changed: !!this.pendingScriptBlocksEvent,
        event: this.pendingScriptBlocksEvent || this.lastBlocksChangedEvent
      },
      players,
      driver: runtimeContext?.driver?.entityId === this.publicId
        ? {
          playerId: String(runtimeContext.driver.playerId || 'local'),
          componentId: String(runtimeContext.driver.componentId || this.rootComponentId),
          seatIndex: Math.max(0, Math.floor(Number(runtimeContext.driver.seatIndex) || 0))
        }
        : null,
      contacts: this.pendingScriptContacts.map(contact => {
        const { key: _key, ...visible } = contact;
        return visible;
      }),
      messages: messageBatch,
      clickedBlock,
      commandResults: this.pendingScriptCommandResults,
      components,
      states: this.getSerializableComponentStates(),
      enabled: Object.fromEntries(
        scriptOrder
          .map(id => [id, this.isNodeScriptEnabled(id)])
      ),
      scriptOrder,
      world: {
        info: runtimeContext?.world?.getInfo?.() || null,
        entities: nearbyEntities,
        size: [TORUS_SIZE_X, TORUS_SIZE_Z]
      },
      selection
    }, {}, 2 * 1024 * 1024);
  }

  syncComponentStatesFromWorker(states: Record<string, unknown> | undefined, frozenPaths: string[][] = []) {
    if (!states || typeof states !== 'object') return;
    for (const nodeId of this.entityNodes.keys()) {
      const next = cloneScriptData(states[nodeId], {});
      const target = this.getComponentState(nodeId);
      for (const key of Object.keys(target)) delete target[key];
      if (next && typeof next === 'object' && !Array.isArray(next)) Object.assign(target, next);
    }
    const sortedPaths = Array.isArray(frozenPaths)
      ? [...frozenPaths].sort((a, b) => b.length - a.length)
      : [];
    for (const path of sortedPaths) {
      if (!Array.isArray(path) || path.length < 2) continue;
      let value: unknown = this.componentVariables.get(String(path[0]));
      for (const key of path.slice(1)) value = value !== null && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined;
      if (value && typeof value === 'object') Object.freeze(value);
    }
  }

  resolveScriptCommandTarget(root: unknown, path: string) {
    let target = root;
    const parts = String(path || '').split('.');
    for (let index = 0; index < parts.length - 1; index++) {
      target = readRecord(target)[parts[index]];
    }
    const method = readRecord(target)[parts[parts.length - 1]];
    return typeof method === 'function' ? { target, method } : null;
  }

  /** Record one bounded physics observation for the next script snapshot. */
  recordScriptContact(contact: ScriptContact) {
    if (!this.isPhysicsSimulationEnabled()) return false;
    const normalized: ScriptContact | null = cloneScriptContact(contact);
    if (!normalized || typeof normalized !== 'object') return false;
    const position = Array.isArray(normalized.position) ? normalized.position : [0, 0, 0];
    const normal = Array.isArray(normalized.normal) ? normalized.normal : [0, 0, 0];
    const key = [
      normalized.kind,
      normalized.selfNodeId,
      normalized.otherEntityId,
      normalized.otherNodeId,
      normalized.playerId,
      ...position.map(value => Number(value).toFixed(2)),
      ...normal.map(value => Number(value).toFixed(2))
    ].join('|');
    normalized.key = key;
    const existing = this.pendingScriptContacts.findIndex(entry => entry?.key === key);
    if (existing >= 0) this.pendingScriptContacts.splice(existing, 1);
    this.pendingScriptContacts.push(Object.freeze(normalized));
    if (this.pendingScriptContacts.length > 32) this.pendingScriptContacts.shift();
    return true;
  }

  recordScriptCommandResult(command: ScriptCommand, result: unknown = undefined, error: unknown = null) {
    if (!command?.commandId) return;
    const rejected = !!error || result === false || (readRecord(result).ok === false);
    const detail = cloneScriptData(result, null, 16 * 1024);
    const receipt: Record<string, unknown> = {
      commandId: String(command.commandId),
      status: rejected ? 'rejected' : 'committed',
      scope: String(command.scope || ''),
      path: String(command.path || ''),
      nodeId: command.nodeId === null || command.nodeId === undefined
        ? null
        : String(command.nodeId)
    };
    if (detail && typeof detail === 'object') Object.assign(receipt, detail);
    if (error) receipt.reason = String(error instanceof Error ? error.message : error).slice(0, 500);
    else if (!receipt.reason) receipt.reason = rejected ? 'rejected' : 'committed';
    receipt.status = rejected ? 'rejected' : 'committed';
    receipt.commandId = String(command.commandId);
    this.pendingScriptCommandResults.push(Object.freeze(receipt));
    if (this.pendingScriptCommandResults.length > 256) this.pendingScriptCommandResults.shift();
    if (command.scope === 'messages' && command.path === 'send') {
      const args = command.args || [];
      this.output.append({ kind: 'message', direction: 'outgoing', sourceId: this.publicId,
        targetId: String(args[0] || ''), messageType: String(args[1] || ''), text: entityMessageText(args[2]),
        messageId: typeof receipt.messageId === 'string' ? receipt.messageId : undefined,
        nodeId: String(command.nodeId || this.rootComponentId),
        status: String(receipt.deliveryStatus || receipt.reason || receipt.status) });
    }
  }

  /** Queue one validated, ephemeral message for the next submitted root-script tick. */
  enqueueEntityMessage(input: unknown) {
    const message = readRecord(input);
    if (message.targetId !== this.publicId) return false;
    const messageId = String(message.messageId || '');
    const sourceId = String(message.sourceId || '');
    const targetId = String(message.targetId || '');
    const type = String(message.type || '');
    const encoding = message.encoding;
    if (!messageId || messageId.length > 64 || !sourceId || sourceId.length > 64
      || !targetId || targetId.length > 64 || !/^[a-z][a-z0-9._-]{0,15}$/.test(type)
      || (encoding !== 'utf8' && encoding !== 'protobuf')
      || (type === 'chat' && encoding !== 'utf8')
      || (encoding === 'protobuf' && !/\.v[1-9][0-9]*$/.test(type))) return false;

    let payload;
    let payloadBytes;
    if (encoding === 'utf8') {
      if (typeof message.payload !== 'string') return false;
      payload = message.payload;
      payloadBytes = new TextEncoder().encode(payload).byteLength;
    } else {
      if (!Array.isArray(message.payload) || message.payload.length > 4096
        || message.payload.some(byte => !Number.isInteger(byte) || byte < 0 || byte > 255)) return false;
      payload = message.payload.slice();
      payloadBytes = payload.length;
    }
    if (payloadBytes > 4096) return false;

    const entry: EntityMessage = Object.freeze(typeof payload === 'string'
      ? { messageId, sourceId, targetId, type, encoding: 'utf8', payload }
      : { messageId, sourceId, targetId, type, encoding: 'protobuf', payload });
    while (this.pendingEntityMessages.length >= 64
      || this.pendingEntityMessageBytes + payloadBytes > 256 * 1024) {
      const removed = this.pendingEntityMessages.shift();
      if (!removed) break;
      this.pendingEntityMessageBytes -= removed.encoding === 'utf8'
        ? new TextEncoder().encode(removed.payload).byteLength
        : removed.payload.length;
    }
    this.pendingEntityMessages.push(entry);
    this.pendingEntityMessageBytes += payloadBytes;
    this.output.append({ kind: 'message', direction: 'incoming', sourceId, targetId, messageId,
      messageType: type, text: entityMessageText(payload), status: 'received' });
    return true;
  }

  /** Native input is kept separate from script-authored messages. */
  enqueueClickedBlock(input: unknown) {
    const click = normalizeClickedBlock(input);
    if (!click || click.entityId !== this.publicId) return false;
    const key = JSON.stringify([click.playerId, click.eventId]);
    if (this.recentClickedBlockIds.has(key)) return false;
    if (this.pendingClickedBlocks.length >= 64) this.pendingClickedBlocks.shift();
    this.pendingClickedBlocks.push(Object.freeze(click));
    this.recentClickedBlockIds.add(key);
    if (this.recentClickedBlockIds.size > 256) this.recentClickedBlockIds.delete(this.recentClickedBlockIds.values().next().value!);
    return true;
  }

  capturePendingScriptEvents(inputState: ScriptInputState | null) {
    this.pendingScriptInputDown = scriptInputCodes(inputState, 'down');
    for (const code of scriptInputCodes(inputState, 'pressed')) {
      this.pendingScriptInputPressed.add(code);
    }
    for (const code of scriptInputCodes(inputState, 'released')) {
      this.pendingScriptInputReleased.add(code);
    }
    if (this.blocksChangedThisFrame) {
      this.pendingScriptBlocksEvent = this.lastBlocksChangedEvent;
    }
  }

  clearPendingScriptEvents() {
    this.pendingScriptInputPressed.clear();
    this.pendingScriptInputReleased.clear();
    this.pendingScriptBlocksEvent = null;
    this.pendingScriptContacts = [];
    this.pendingScriptCommandResults = [];
    const consumed = Math.min(this.pendingEntityMessageBatchSize, this.pendingEntityMessages.length);
    for (const message of this.pendingEntityMessages.splice(0, consumed)) {
      this.pendingEntityMessageBytes -= message.encoding === 'utf8'
        ? new TextEncoder().encode(message.payload).byteLength
        : message.payload.length;
    }
    this.pendingEntityMessageBytes = Math.max(0, this.pendingEntityMessageBytes);
    this.pendingEntityMessageBatchSize = 0;
    if (this.pendingClickedBlockBatch && this.pendingClickedBlocks[0] === this.pendingClickedBlockBatch) {
      this.pendingClickedBlocks.shift();
    }
    this.pendingClickedBlockBatch = null;
  }

  applyLatchedScriptCommands(runtimeContext: ScriptRuntimeContext | null) {
    if (this.scriptStatus === 'stopped' || this.isWrenchGrabbed) return;
    for (const command of this.latchedScriptCommands) {
      if (!this.isNodeScriptEnabled(String(command.nodeId || this.rootComponentId))) continue;
      const api = this.getChildScriptApi(String(command.nodeId || this.rootComponentId));
      const resolved = this.resolveScriptCommandTarget(api, command.path);
      const args = Array.isArray(command.args) ? command.args : [];
      try { resolved?.method.apply(resolved.target, args); } catch (_) { }
    }
    this.lastAppliedForce.copy(this.appliedForces);
    this.lastAppliedTorque.copy(this.appliedTorques);
  }

  applyScriptRuntimeResult(result: ScriptRuntimeResult | null, runtimeContext: ScriptRuntimeContext | null) {
    if (!result) return;
    this.lastInitializationTimeMs = Number(result.initializationMs) || 0;
    this.lastScriptTickTimeMs = Number(result.elapsedMs) || 0;
    this.lastExecutionTimeMs = Number(result.executionMs ?? result.elapsedMs) || 0;
    if (result.fatal) {
      const message = result.error || 'AssemblyScript/WASM runtime failed';
      this.scriptError = message;
      this.log(`[ERR] [runtime] ${message}`);
      // A fatal runtime result has already discarded this tick's state and
      // commands. Apply the same global Stop used by the UI so physics cannot
      // continue spending execution/hosting budget after the code has failed.
      this.stopAllNodeScripts();
      return;
    }

    if (result.errors?.length) {
      // Component exceptions are recoverable inside the WASM service so it can
      // report every diagnostic from the tick. At the entity boundary they are
      // still a global Stop: do not install returned state or execute commands
      // produced before/after the failing component.
      for (const entry of result.errors) {
        const nodeId = String(entry?.nodeId || this.rootComponentId);
        const message = String(entry?.error || 'AssemblyScript/WASM runtime error');
        this.nodeScriptErrors.set(nodeId, message);
        if (nodeId === this.rootComponentId) this.scriptError = message;
        this.log(`[ERR] [${nodeId}] Runtime error: ${message}`);
      }
      this.stopAllNodeScripts();
      return;
    }

    this.syncComponentStatesFromWorker(result.states, result.frozenStatePaths);
    for (const [nodeId, elapsed] of Object.entries(result.executionTimes || {})) {
      this.lastExecutionTimeMs = Math.max(this.lastExecutionTimeMs, Number(elapsed) || 0);
      if (this.recordScriptExecutionTime(nodeId, Number(elapsed) || 0)) return;
    }

    const commands = (result.commands || []).slice(0, 256);
    this.latchedScriptCommands = result.stopped
      ? []
      : commands
        .filter(command => command?.scope === 'component'
          && LATCHED_SCRIPT_COMPONENT_COMMANDS.has(command.path))
        .map(command => cloneScriptData(command, null) as ScriptCommand | null)
        .filter((command): command is ScriptCommand => command !== null);

    for (const command of commands) {
      const args = Array.isArray(command?.args) ? command.args : [];
      const executeResolved = (resolved: ReturnType<Contraption['resolveScriptCommandTarget']>) => {
        if (!resolved) {
          this.recordScriptCommandResult(command, false, 'unsupported_command');
          return;
        }
        try {
          const output = resolved.method.apply(resolved.target, args);
          this.recordScriptCommandResult(command, output);
        } catch (error) {
          this.recordScriptCommandResult(command, false, error);
        }
      };
      if (command?.scope === 'log') {
        this.log(String(args[0] ?? '').slice(0, 1000), 'console', String(command.nodeId || this.rootComponentId));
        continue;
      }
      if (command?.scope === 'control' && command.path === 'stop') {
        this.stopAllNodeScripts();
        break;
      }
      if (command?.scope === 'messages' && command.path === 'send') {
        const sendMessage = runtimeContext?.messages?.send;
        if (typeof sendMessage !== 'function') {
          this.recordScriptCommandResult(command, { ok: false, reason: 'message_transport_unavailable' });
          continue;
        }
        try {
          const outcome = sendMessage(this.publicId, ...args, {
            commandId: command.commandId,
            nodeId: command.nodeId === null || command.nodeId === undefined ? this.rootComponentId : String(command.nodeId),
          });
          if (readRecord(outcome).pending === true) continue;
          if (outcome && typeof readRecord(outcome).then === 'function') {
            Promise.resolve(outcome).then(result => {
              if (this.scriptStatus !== 'stopped') this.recordScriptCommandResult(command, result);
            }).catch(error => {
              if (this.scriptStatus !== 'stopped') this.recordScriptCommandResult(command, false, error);
            });
          } else {
            this.recordScriptCommandResult(command, outcome);
          }
        } catch (error) {
          this.recordScriptCommandResult(command, false, error);
        }
        continue;
      }
      if (command?.scope === 'component' && SCRIPT_COMPONENT_COMMANDS.has(command.path)) {
        const api = this.getChildScriptApi(String(command.nodeId || this.rootComponentId));
        const resolved = this.resolveScriptCommandTarget(api, command.path);
        executeResolved(resolved);
        continue;
      }
      if (command?.scope === 'world' && SCRIPT_WORLD_COMMANDS.has(command.path)) {
        const resolved = this.resolveScriptCommandTarget(runtimeContext?.world, command.path);
        executeResolved(resolved);
        continue;
      }
      if (command?.scope === 'selection' && SCRIPT_SELECTION_COMMANDS.has(command.path)) {
        const resolved = this.resolveScriptCommandTarget(runtimeContext?.selection, command.path);
        executeResolved(resolved);
        continue;
      }
      this.recordScriptCommandResult(command, false, 'unsupported_command');
    }

    // `stopped` is an out-of-band control result, so a full ordinary command
    // buffer cannot turn self.stop() into a silent no-op.
    if (result.stopped && this.scriptStatus !== 'stopped') {
      this.stopAllNodeScripts();
    }

    this.lastAppliedForce.copy(this.appliedForces);
    this.lastAppliedTorque.copy(this.appliedTorques);
  }

  updateProgrammable(dt: number, inputState: ScriptInputState | null, runtimeContext: ScriptRuntimeContext | null) {
    // The async compiler may complete components in any order. Never tick
    // a partial tree, including while loading a restored running snapshot.
    if (this.scriptStatus !== 'running' || this.isWrenchGrabbed || this.scriptRuntimeClient.compiling.size) {
      this.appliedForces.set(0, 0, 0);
      this.appliedTorques.set(0, 0, 0);
      return;
    }
    const hasEnabledScript = [...this.compiledNodeScripts.keys()]
      .some(nodeId => this.isNodeScriptEnabled(nodeId));
    if (!hasEnabledScript) {
      this.appliedForces.set(0, 0, 0);
      this.appliedTorques.set(0, 0, 0);
      return;
    }

    this.capturePendingScriptEvents(inputState);

    this.powerUtilization = 0;
    this.applyScriptRuntimeResult(this.scriptRuntimeClient.takePendingResult(), runtimeContext);
    if (this.scriptStatus !== 'running'
      || ![...this.compiledNodeScripts.keys()].some(nodeId => this.isNodeScriptEnabled(nodeId))) return;

    const nextTime = this.scriptRuntime + dt;
    const nextTick = this.tickCount + 1;
    const scheduledInput = {
      down: this.pendingScriptInputDown,
      pressed: [...this.pendingScriptInputPressed],
      released: [...this.pendingScriptInputReleased]
    };
    const snapshot = this.buildScriptRuntimeSnapshot(dt, scheduledInput, runtimeContext, nextTime, nextTick);
    const submission = this.scriptRuntimeClient.tick(snapshot, {
      // AssemblyScript/WASM runs on the page thread, but receives only this bounded host
      // callback rather than the mutable World/manager objects themselves.
      worldRaycast: runtimeContext?.world?.raycast,
      worldVoxelGet: runtimeContext?.world?.voxels?.get,
      worldMicroVoxelGet: runtimeContext?.world?.microVoxels?.get
    });
    if (!submission.submitted) {
      this.applyLatchedScriptCommands(runtimeContext);
      return;
    }
    this.scriptRuntime = nextTime;
    this.tickCount = nextTick;
    this.scriptCommandSequence += SCRIPT_COMMANDS_PER_FRAME;
    this.clearPendingScriptEvents();
    if (submission.result) this.applyScriptRuntimeResult(submission.result, runtimeContext);
  }

  recordScriptExecutionTime(nodeId: string, elapsedMs: number) {
    const id = String(nodeId || this.rootComponentId);
    if (!(elapsedMs > SLOW_SCRIPT_THRESHOLD_MS)) {
      this.slowScriptFrames.delete(id);
      return false;
    }

    const consecutive = (this.slowScriptFrames.get(id) || 0) + 1;
    this.slowScriptFrames.set(id, consecutive);
    if (consecutive === 1) {
      this.log(`[WARN] [${id}] Slow script frame: ${elapsedMs.toFixed(2)} ms (limit ${SLOW_SCRIPT_THRESHOLD_MS} ms)`);
    }
    if (consecutive < SLOW_SCRIPT_CONSECUTIVE_LIMIT) return false;

    const message = `Script exceeded ${SLOW_SCRIPT_THRESHOLD_MS} ms for ${SLOW_SCRIPT_CONSECUTIVE_LIMIT} consecutive frames and the entity was stopped`;
    this.nodeScriptErrors.set(id, message);
    this.slowScriptFrames.delete(id);
    if (id === this.rootComponentId) this.scriptError = message;
    this.log(`[ERR] [${id}] ${message}`);
    this.stopAllNodeScripts();
    return true;
  }

  getCenterOfMassWorld() {
    return this.position.clone();
  }

  /**
   * Node ids rigidly attached to `nodeId`'s body: descendants reachable
   * through kinematic (or body-less) parts only. Dynamic parts integrate on
   * their own, so their cells never count as the ancestor's collision shape.
   */
  getAttachedNodeIds(nodeId: string) {
    const attached = new Set([nodeId]);
    const stack = [nodeId];
    while (stack.length) {
      const id = stack.pop()!;
      const node = this.entityNodes.get(id);
      if (!node?.children) continue;
      for (const childId of node.children) {
        const body = this.rigidBodies?.get(childId);
        if (body && body.type === BodyType.DYNAMIC) continue;
        attached.add(childId);
        stack.push(childId);
      }
    }
    return attached;
  }

  /** Collision-disabled components remain editable and rendered but do not
   * become terrain, player, entity, or raycast collision shapes. */
  isNodeCollisionEnabled(nodeId: string) {
    if (this.collisionSimulationEnabled === false) return false;
    return this.getNodeCollisionEnabled(nodeId) !== false;
  }

  getCollisionSamplePoints(bodyId: string | null = null, includeAttached = false,
    heightRange?: { min: number; max: number }, terrainCells?: ReadonlySet<CollisionEntry | CollisionBox>): CollisionSamplePoint[] {
    const cacheKey = `${bodyId || '*'}:${includeAttached ? 1 : 0}`;
    const cached = this.collisionSamplePointCache.get(cacheKey);
    if (!terrainCells && cached?.version === this.collisionPoseVersion) return heightRange
      ? cached.points.filter(point => point.y >= heightRange.min && point.y <= heightRange.max) : cached.points;
    const packed = this.getPackedCollisionSamplePoints(bodyId, includeAttached, heightRange, terrainCells);
    if (packed) {
      if (!heightRange) this.collisionSamplePointCache.set(cacheKey, { version: this.collisionPoseVersion, points: packed });
      return packed;
    }
    const points: CollisionSamplePoint[] = [];
    const low = 0.001;
    const high = 0.999;
    const attached = bodyId && includeAttached ? this.getAttachedNodeIds(bodyId) : null;
    const nodeTransforms = new Map();

    const transformFor = (entityId: string) => {
      let transform = nodeTransforms.get(entityId);
      if (transform) return transform;
      const node = this.entityNodes.get(entityId) || this.entityNodes.get(this.rootComponentId);
      node?.group?.updateWorldMatrix?.(true, false);
      transform = node?.group
        ? { matrix: node.group.matrixWorld, pivot: node.pivotLocal }
        : null;
      nodeTransforms.set(entityId, transform);
      return transform;
    };

    const hasMicro = (this.collisionSurfaceEntries || this.collisionEntries || []).some(
      (cell) => (cell.span ?? MICRO_DIVISIONS) < MICRO_DIVISIONS
    );
    this.flushDecorationCollision();
    const decorationBoxes = this.decorationCollision.terrain;
    const sourceEntries: (CollisionEntry | CollisionBox)[] = hasMicro && this.collisionTerrainBoxes?.length
      ? this.collisionTerrainBoxes
      : [...(this.collisionSurfaceEntries || this.collisionEntries), ...decorationBoxes];

    for (const cell of sourceEntries) {
      if (bodyId && cell.entityId !== bodyId && (!attached || !attached.has(cell.entityId))) continue;
      if (!this.isNodeCollisionEnabled(cell.entityId)) continue;
      const transform = transformFor(cell.entityId);
      // Box corners in flat entity-local space, inset one millimetre so the
      // samples stay strictly inside the 0.125-quantized collision box.
      const [spanX, spanY, spanZ] = collisionShapeSpans(cell);
      const sx = spanX * MICRO_SIZE;
      const sy = spanY * MICRO_SIZE;
      const sz = spanZ * MICRO_SIZE;
      const x0 = cell.x * MICRO_SIZE, y0 = cell.y * MICRO_SIZE, z0 = cell.z * MICRO_SIZE;
      // Point probes provide the swept contact manifold; exact OBB-vs-terrain
      // SAT in ContraptionPhysics covers face-edge and edge-edge intersections
      // that no finite set of surface samples can represent reliably.
      for (let ix = 0; ix < 2; ix++) {
        for (let iy = 0; iy < 2; iy++) {
          for (let iz = 0; iz < 2; iz++) {
            const point = new THREE.Vector3(
              x0 + (ix ? high : low) * sx,
              y0 + (iy ? high : low) * sy,
              z0 + (iz ? high : low) * sz
            );
            if (transform) point.sub(transform.pivot).applyMatrix4(transform.matrix);
            else point.copy(this.localToWorld(point));
            points.push(Object.assign(point, { entityId: cell.entityId }));
          }
        }
      }

      // If this is a merged box spanning multiple microblocks, adaptively sample
      // top/bottom faces and edges with ~0.5m spacing so large surfaces don't miss terrain features.
      const nx = Math.max(1, Math.round(sx / 0.5));
      const nz = Math.max(1, Math.round(sz / 0.5));
      if ((hasMicro || !('span' in cell)) && (nx > 1 || nz > 1)) {
        for (const dy of [low, high]) {
          for (let ix = 0; ix <= nx; ix++) {
            for (let iz = 0; iz <= nz; iz++) {
              if ((ix === 0 || ix === nx) && (iz === 0 || iz === nz)) continue;
              const fx = ix === 0 ? low : ix === nx ? high : ix / nx;
              const fz = iz === 0 ? low : iz === nz ? high : iz / nz;
              const point = new THREE.Vector3(
                x0 + fx * sx,
                y0 + dy * sy,
                z0 + fz * sz
              );
              if (transform) point.sub(transform.pivot).applyMatrix4(transform.matrix);
              else point.copy(this.localToWorld(point));
              points.push(Object.assign(point, { entityId: cell.entityId }));
            }
          }
        }
        const ny = Math.max(1, Math.round(sy / 0.5));
        if (ny > 1) {
          for (let iy = 1; iy < ny; iy++) {
            const fy = iy / ny;
            for (const ix of [low, high]) {
              for (const iz of [low, high]) {
                const point = new THREE.Vector3(
                  x0 + ix * sx,
                  y0 + fy * sy,
                  z0 + iz * sz
                );
                if (transform) point.sub(transform.pivot).applyMatrix4(transform.matrix);
                else point.copy(this.localToWorld(point));
                points.push(Object.assign(point, { entityId: cell.entityId }));
              }
            }
          }
        }
      } else {
        // The two Y-face centres stabilize broad floor/ceiling contact without
        // biasing a wall manifold toward the bottom of the body. Keeping the
        // pair symmetric also prevents centred wall forces from inventing spin.
        for (const dy of [low, high]) {
          const faceCenter = new THREE.Vector3(
            x0 + 0.5 * sx,
            y0 + dy * sy,
            z0 + 0.5 * sz
          );
          if (transform) faceCenter.sub(transform.pivot).applyMatrix4(transform.matrix);
          else faceCenter.copy(this.localToWorld(faceCenter));
          points.push(Object.assign(faceCenter, { entityId: cell.entityId }));
        }
      }
    }

    this.collisionSamplePointCache.set(cacheKey, {
      version: this.collisionPoseVersion,
      points
    });
    return points;
  }

  private getPackedCollisionSamplePoints(bodyId: string | null, includeAttached: boolean,
    heightRange?: { min: number; max: number }, terrainCells?: ReadonlySet<CollisionEntry | CollisionBox>): CollisionSamplePoint[] | null {
    const kernels = getTerrainKernels();
    if (!kernels && !heightRange) return null;
    const surface = this.collisionSurfaceEntries || this.collisionEntries;
    const terrain = this.collisionTerrainBoxes;
    if (!this.collisionSampleTemplate || this.collisionSampleTemplate.surface !== surface
      || this.collisionSampleTemplate.terrain !== terrain) {
      const hasMicro = surface.some(cell => (cell.span ?? MICRO_DIVISIONS) < MICRO_DIVISIONS);
      // Standard-only models keep authored-cell probes; decoration footprints
      // are merged boxes in either case.
      const decorations = this.decorationCollision.terrain;
      const source = hasMicro && terrain?.length ? terrain
        : decorations.length ? [...surface, ...decorations] : surface;
      this.collisionSampleTemplate = { surface, terrain, data: createCollisionSampleTemplate(source, hasMicro) };
    }
    const template = this.collisionSampleTemplate.data;
    if (!template) return null;
    const attached = bodyId && includeAttached ? this.getAttachedNodeIds(bodyId) : null;
    const matrices = new Float64Array(template.entityIds.length * 20);
    for (let i = 0; i < template.entityIds.length; i++) {
      const id = template.entityIds[i];
      if (bodyId && id !== bodyId && !attached?.has(id)) continue;
      if (!this.isNodeCollisionEnabled(id)) continue;
      const node = this.entityNodes.get(id) || this.entityNodes.get(this.rootComponentId);
      if (!node?.group) return null;
      node.group.updateWorldMatrix(true, false);
      matrices.set(node.group.matrixWorld.elements, i * 20);
      matrices[i * 20 + 16] = node.pivotLocal.x;
      matrices[i * 20 + 17] = node.pivotLocal.y;
      matrices[i * 20 + 18] = node.pivotLocal.z;
      matrices[i * 20 + 19] = 1;
    }
    const points: CollisionSamplePoint[] = [];
    if (heightRange) {
      // Cull using the same swept height interval as the terrain solver before
      // allocating/translating tens of thousands of airborne wing samples.
      const { positions, owners } = template;
      // Micro models sample merged terrain boxes. Standard-only models retain
      // their authored-cell probes; a merged-box selection must not remove them.
      // Merged boxes (including decoration footprints) are the selected shapes.
      for (const range of template.ranges) {
        if (terrainCells && 'spanX' in range.cell && !terrainCells.has(range.cell)) continue;
        for (let i = range.start; i < range.end; i++) {
          const m = owners[i] * 20;
          if (!matrices[m + 19]) continue;
          const x = positions[i * 3] - matrices[m + 16];
          const y = positions[i * 3 + 1] - matrices[m + 17];
          const z = positions[i * 3 + 2] - matrices[m + 18];
          const worldY = matrices[m + 1] * x + matrices[m + 5] * y + matrices[m + 9] * z + matrices[m + 13];
          if (worldY < heightRange.min || worldY > heightRange.max) continue;
          points.push(Object.assign(new THREE.Vector3(
            matrices[m] * x + matrices[m + 4] * y + matrices[m + 8] * z + matrices[m + 12], worldY,
            matrices[m + 2] * x + matrices[m + 6] * y + matrices[m + 10] * z + matrices[m + 14]),
          { entityId: template.entityIds[owners[i]] }));
        }
      }
      return points;
    }
    const coordinates = kernels!.transformCollisionSamples(template.positions, template.owners, matrices);
    let output = 0;
    for (const owner of template.owners) {
      if (!matrices[owner * 20 + 19]) continue;
      points.push(Object.assign(new THREE.Vector3(coordinates[output], coordinates[output + 1], coordinates[output + 2]),
        { entityId: template.entityIds[owner] }));
      output += 3;
    }
    return points;
  }

  /** Exact merged collision bounds for the entity solver. */
  getPhysicsCollisionWorldAABBs() {
    return this.getCollisionWorldAABBs(false, true);
  }

  /** World-space bounds for both poses, preserving individual voxels by default for player collision. */
  getCollisionWorldAABBs(surfaceOnly = false, merged = false): EntityCollisionBounds[] {
    const cacheKey: 'all' | 'surface' | 'merged' = merged ? 'merged' : surfaceOnly ? 'surface' : 'all';
    if (
      this.collisionWorldAabbCache?.version === this.collisionPoseVersion
      && this.collisionWorldAabbCache[cacheKey]
    ) {
      return this.collisionWorldAabbCache[cacheKey]!;
    }
    const voxels: (CollisionEntry | CollisionBox)[] = merged ? this.collisionPhysicsBoxes : surfaceOnly
      ? (this.collisionSurfaceEntries || this.collisionEntries)
      : this.collisionEntries;
    const decorations = merged ? [] : this.getDecorationCollisionBoxes();
    const boxes = this.buildCollisionWorldAABBs(decorations.length ? [...voxels, ...decorations] : voxels);
    if (this.collisionWorldAabbCache?.version !== this.collisionPoseVersion) {
      this.collisionWorldAabbCache = { version: this.collisionPoseVersion };
    }
    this.collisionWorldAabbCache[cacheKey] = boxes;
    return boxes;
  }

  private buildCollisionWorldAABBs(entries: readonly (CollisionEntry | CollisionBox)[]): EntityCollisionBounds[] {
    const boxes: EntityCollisionBounds[] = [];
    const nodes = new Map<string, EntityNode | null>();
    const local = { minX: 0, minY: 0, minZ: 0, maxX: 0, maxY: 0, maxZ: 0 };
    const current = { ...local };
    const previous = { ...local };
    const corner = new THREE.Vector3();
    for (const cell of entries) {
      let node = nodes.get(cell.entityId);
      if (node === undefined) {
        if (!this.isNodeCollisionEnabled(cell.entityId)) continue;
        node = this.entityNodes.get(cell.entityId) || this.entityNodes.get(this.rootComponentId) || null;
        node?.group.updateWorldMatrix(true, false);
        nodes.set(cell.entityId, node);
      }
      const [spanX, spanY, spanZ] = collisionShapeSpans(cell);
      const pivot = node?.pivotLocal;
      local.minX = cell.x * MICRO_SIZE - (pivot?.x ?? 0);
      local.minY = cell.y * MICRO_SIZE - (pivot?.y ?? 0);
      local.minZ = cell.z * MICRO_SIZE - (pivot?.z ?? 0);
      local.maxX = (cell.x + spanX) * MICRO_SIZE - (pivot?.x ?? 0);
      local.maxY = (cell.y + spanY) * MICRO_SIZE - (pivot?.y ?? 0);
      local.maxZ = (cell.z + spanZ) * MICRO_SIZE - (pivot?.z ?? 0);
      if (node) {
        projectCollisionBounds(local, node.group.matrixWorld, current);
      } else {
        current.minX = current.minY = current.minZ = Infinity;
        current.maxX = current.maxY = current.maxZ = -Infinity;
        for (const x of [local.minX, local.maxX]) {
          for (const y of [local.minY, local.maxY]) {
            for (const z of [local.minZ, local.maxZ]) {
              const point = this.localToWorld(corner.set(x, y, z));
              current.minX = Math.min(current.minX, point.x);
              current.minY = Math.min(current.minY, point.y);
              current.minZ = Math.min(current.minZ, point.z);
              current.maxX = Math.max(current.maxX, point.x);
              current.maxY = Math.max(current.maxY, point.y);
              current.maxZ = Math.max(current.maxZ, point.z);
            }
          }
        }
      }
      if (node?.previousWorldMatrix) projectCollisionBounds(local, node.previousWorldMatrix, previous);
      const prior = node?.previousWorldMatrix ? previous : current;
      boxes.push({
        minX: Math.min(current.minX, prior.minX), minY: Math.min(current.minY, prior.minY), minZ: Math.min(current.minZ, prior.minZ),
        maxX: Math.max(current.maxX, prior.maxX), maxY: Math.max(current.maxY, prior.maxY), maxZ: Math.max(current.maxZ, prior.maxZ),
        currentMinX: current.minX, currentMinY: current.minY, currentMinZ: current.minZ,
        currentMaxX: current.maxX, currentMaxY: current.maxY, currentMaxZ: current.maxZ,
        previousMinX: Number.isFinite(prior.minX) ? prior.minX : current.minX,
        previousMinY: Number.isFinite(prior.minY) ? prior.minY : current.minY,
        previousMinZ: Number.isFinite(prior.minZ) ? prior.minZ : current.minZ,
        previousMaxX: Number.isFinite(prior.maxX) ? prior.maxX : current.maxX,
        previousMaxY: Number.isFinite(prior.maxY) ? prior.maxY : current.maxY,
        previousMaxZ: Number.isFinite(prior.maxZ) ? prior.maxZ : current.maxZ,
        cell,
        entityId: cell.entityId,
        bodyId: cell.entityId,
        contraption: this
      });
    }

    return boxes;
  }

  /** Query only the authored cells intersecting a player's swept bounds. */
  queryCollisionWorldAABBs(bounds: CollisionBounds) {
    const matches: (CollisionEntry | CollisionBox)[] = this.queryIndexedVoxels(true, (local, node, transformed) => (
      collisionBoundsOverlap(bounds, transformVoxelBounds(local, node, transformed, true))
    ));
    this.flushDecorationCollision();
    const transformed = { minX: 0, minY: 0, minZ: 0, maxX: 0, maxY: 0, maxZ: 0 };
    for (const [id, decoration] of this.decorationCollisionNodes) {
      if (!decoration.index || !this.isNodeCollisionEnabled(id)) continue;
      const node = this.entityNodes.get(id);
      if (!node) continue;
      node.group.updateWorldMatrix(true, false);
      for (const match of decoration.index.queryMatchingBounds(local => (
        collisionBoundsOverlap(bounds, transformVoxelBounds(local, node, transformed, true))
      ))) matches.push(match.box);
    }
    // Player Y/X/Z sweeps and post-physics recovery query the same pose. Reuse
    // transformed candidates instead of transforming sixteen corners per voxel
    // again for each pass; the local voxel tree still prunes distant geometry.
    if (this.collisionQueryAabbCache?.version !== this.collisionPoseVersion) {
      this.collisionQueryAabbCache = { version: this.collisionPoseVersion, boxes: new Map() };
    }
    const cache = this.collisionQueryAabbCache.boxes;
    const missing = matches.filter(cell => !cache.has(cell));
    for (const box of this.buildCollisionWorldAABBs(missing)) cache.set(box.cell, box);
    return matches.map(cell => cache.get(cell)!);
  }

  private queryIndexedVoxels(collision: true, intersects: VoxelBoundsTest): CollisionEntry[];
  private queryIndexedVoxels(collision: false, intersects: VoxelBoundsTest): RuntimeVoxel[];
  private queryIndexedVoxels(collision: boolean, intersects: VoxelBoundsTest): (CollisionEntry | RuntimeVoxel)[] {
    if (collision && this.collisionVoxelIndexes?.shape !== this.collisionCellMap) {
      this.collisionVoxelIndexes = { shape: this.collisionCellMap,
        indexes: buildEntityVoxelIndexes(this.collisionEntries, this.rootComponentId, true) };
    } else if (!collision && this.pickingVoxelIndexes?.shape !== this.collisionCellMap) {
      this.pickingVoxelIndexes = { shape: this.collisionCellMap,
        indexes: buildEntityVoxelIndexes(this.blocks, this.rootComponentId, false) };
    }
    const cached = collision ? this.collisionVoxelIndexes! : this.pickingVoxelIndexes!;
    const matches: IndexedVoxel<CollisionEntry | RuntimeVoxel>[] = [];
    const transformed = { minX: 0, minY: 0, minZ: 0, maxX: 0, maxY: 0, maxZ: 0 };
    for (const [id, index] of cached.indexes) {
      if (collision && !this.isNodeCollisionEnabled(id)) continue;
      const node = this.entityNodes.get(id) || this.entityNodes.get(this.rootComponentId);
      if (!node) continue;
      node.group.updateWorldMatrix(true, false);
      matches.push(...index.queryMatchingBounds(bounds => intersects(bounds, node, transformed)));
    }
    return matches.sort((a, b) => a.order - b.order).map(match => match.entry);
  }

  private raycastCandidateBlocks(origin: THREE.Vector3, direction: THREE.Vector3, maxDistance: number, bent = false) {
    const ray = new THREE.Ray(origin, direction.clone().normalize());
    const sphere = new THREE.Sphere();
    const delta = new THREE.Vector3();
    const box = new THREE.Box3();
    const point = new THREE.Vector3();
    return this.queryIndexedVoxels(false, (local, node, transformed) => {
      transformVoxelBounds(local, node, transformed);
      if (bent) {
        computeBentBoundsSphere(transformed, sphere);
        projectBentSphereForView(sphere, sphere);
        if (sphere.radius === Infinity) return true;
        const distance = delta.copy(sphere.center).sub(origin).dot(ray.direction);
        return distance >= -sphere.radius && distance <= maxDistance + sphere.radius
          && ray.distanceSqToPoint(sphere.center) <= sphere.radius * sphere.radius;
      }
      box.min.set(transformed.minX, transformed.minY, transformed.minZ);
      box.max.set(transformed.maxX, transformed.maxY, transformed.maxZ);
      return box.containsPoint(origin)
        || (ray.intersectBox(box, point) !== null && origin.distanceToSquared(point) <= maxDistance * maxDistance);
    });
  }

  raycastCollisionCells(rayOrigin: THREE.Vector3, rayDirection: THREE.Vector3, maxDistance: number = 30) {
    let closest = null;
    let closestDistance = maxDistance;
    const nodeRays = new Map();

    for (const block of this.raycastCandidateBlocks(rayOrigin, rayDirection, maxDistance)) {
      const entityId = block.entityId || this.rootComponentId;
      const node = this.entityNodes.get(entityId) || this.entityNodes.get(this.rootComponentId);
      if (!node) continue;

      let nodeRay = nodeRays.get(node.id);
      if (!nodeRay) {
        node.group.updateWorldMatrix(true, false);
        const localOrigin = node.group.worldToLocal(rayOrigin.clone());
        const worldRotation = node.group.getWorldQuaternion(new THREE.Quaternion());
        const localDirection = rayDirection.clone().applyQuaternion(worldRotation.invert()).normalize();
        nodeRay = { ray: new THREE.Ray(localOrigin, localDirection), node };
        nodeRays.set(node.id, nodeRay);
      }

      const size = block.size || 1;
      const min = new THREE.Vector3(block.localX, block.localY, block.localZ).sub(node.pivotLocal);
      const max = min.clone().addScalar(size);
      const localPoint = nodeRay.ray.intersectBox(new THREE.Box3(min, max), new THREE.Vector3());
      if (!localPoint) continue;

      const worldPoint = node.group.localToWorld(localPoint.clone());
      const distance = rayOrigin.distanceTo(worldPoint);
      if (distance <= closestDistance) {
        closestDistance = distance;

        // Calculate face normal in local node space
        const dMinX = Math.abs(localPoint.x - min.x);
        const dMaxX = Math.abs(localPoint.x - max.x);
        const dMinY = Math.abs(localPoint.y - min.y);
        const dMaxY = Math.abs(localPoint.y - max.y);
        const dMinZ = Math.abs(localPoint.z - min.z);
        const dMaxZ = Math.abs(localPoint.z - max.z);
        const minDist = Math.min(dMinX, dMaxX, dMinY, dMaxY, dMinZ, dMaxZ);
        const localNormal = new THREE.Vector3();
        if (minDist === dMinX) localNormal.set(-1, 0, 0);
        else if (minDist === dMaxX) localNormal.set(1, 0, 0);
        else if (minDist === dMinY) localNormal.set(0, -1, 0);
        else if (minDist === dMaxY) localNormal.set(0, 1, 0);
        else if (minDist === dMinZ) localNormal.set(0, 0, -1);
        else if (minDist === dMaxZ) localNormal.set(0, 0, 1);
        closest = this.buildCollisionRaycastHit(
          block, node, localPoint, worldPoint, distance, localNormal
        );
      }
    }
    return closest;
  }

  /**
   * Pick entity voxels in the same bent coordinate space used by the renderer.
   * Each face is split exactly like createVoxelMesh, then its transformed flat
   * vertices are passed through bendPoint just as the vertex shader does.
   */
  raycastBentCollisionCells(rayOriginBent: THREE.Vector3, rayDirectionBent: THREE.Vector3, maxDistance: number = 30) {
    const ray = new THREE.Ray(rayOriginBent.clone(), rayDirectionBent.clone().normalize());
    const barycentric = new THREE.Vector3();
    const flatCenter = new THREE.Vector3();
    const bentCenter = new THREE.Vector3();
    const centerDelta = new THREE.Vector3();
    const updatedNodes = new Set();
    let closest = null;
    let closestDistance = maxDistance;

    for (const block of this.raycastCandidateBlocks(rayOriginBent, rayDirectionBent, maxDistance, true)) {
      const node = this.entityNodes.get(block.entityId || this.rootComponentId)
        || this.entityNodes.get(this.rootComponentId);
      if (!node) continue;
      if (!updatedNodes.has(node)) {
        node.group.updateWorldMatrix(true, false);
        updatedNodes.add(node);
      }

      const size = block.size || 1;
      const baseX = block.localX - node.pivotLocal.x;
      const baseY = block.localY - node.pivotLocal.y;
      const baseZ = block.localZ - node.pivotLocal.z;
      // Most voxels are nowhere near the crosshair. A conservative bent-space
      // sphere avoids building twelve triangles for those cells. Its radius is
      // scaled by the local torus Jacobian so picking remains correct even for
      // flying entities far above the terrain, where tube-direction stretching
      // is larger than it is at normal building height.
      flatCenter.set(
        baseX + size / 2,
        baseY + size / 2,
        baseZ + size / 2
      ).applyMatrix4(node.group.matrixWorld);
      bendPointForView(flatCenter.x, flatCenter.y, flatCenter.z, bentCenter);
      const phi = torusTubeAngle(flatCenter.z);
      const cosine = Math.cos(phi);
      const localScale = (TORUS_R + TORUS_RHO * cosine) / TORUS_R;
      const rho = Math.min(TORUS_RHO + (flatCenter.y - TORUS_GREF) * localScale, TORUS_MAX_RHO);
      const thetaScale = Math.abs((TORUS_R + rho * cosine) / TORUS_R);
      const angleRate = (TORUS_R / TORUS_RHO + cosine)
        / Math.sqrt((TORUS_R / TORUS_RHO) ** 2 - 1) * TORUS_K_PHI;
      const phiScale = Math.abs(rho * angleRate);
      const radialShear = Math.abs((flatCenter.y - TORUS_GREF)
        * TORUS_RHO / TORUS_R * Math.sin(phi) * angleRate);
      const maxLocalScale = Math.max(1, thetaScale, localScale, phiScale) + radialShear;
      const pickRadius = size * Math.sqrt(3) * 0.5 * maxLocalScale * 1.02 + 0.02;
      const centerDistance = centerDelta.copy(bentCenter).sub(rayOriginBent).dot(ray.direction);
      if (centerDistance < -pickRadius || centerDistance > closestDistance + pickRadius) continue;
      if (ray.distanceSqToPoint(bentCenter) > pickRadius * pickRadius) continue;

      for (const face of COLLISION_RAYCAST_FACES) {
        for (const quad of visibleVoxelFaceQuads(block, face.normal, face.quad, node.meshCellMap)) {
          const localCorners = quad.map(([x, y, z]) => new THREE.Vector3(
            baseX + x * size,
            baseY + y * size,
            baseZ + z * size
          ));
          const flatCorners = localCorners.map(corner => corner.clone().applyMatrix4(node.group.matrixWorld));
          const bentCorners = flatCorners.map(corner => bendPointForView(corner.x, corner.y, corner.z));

          for (const [ia, ib, ic] of [[0, 1, 2], [0, 2, 3]]) {
            const bentPoint = new THREE.Vector3();
            if (!intersectCollisionTriangleInclusive(
              ray, bentCorners[ia], bentCorners[ib], bentCorners[ic], bentPoint, barycentric
            )) continue;
            const distance = rayOriginBent.distanceTo(bentPoint);
            if (distance > closestDistance) continue;
            const localPoint = localCorners[ia].clone().multiplyScalar(barycentric.x)
              .addScaledVector(localCorners[ib], barycentric.y)
              .addScaledVector(localCorners[ic], barycentric.z);
            const worldPoint = flatCorners[ia].clone().multiplyScalar(barycentric.x)
              .addScaledVector(flatCorners[ib], barycentric.y)
              .addScaledVector(flatCorners[ic], barycentric.z);
            const localNormal = new THREE.Vector3(...face.normal);

            closestDistance = distance;
            closest = this.buildCollisionRaycastHit(
              block, node, localPoint, worldPoint, distance, localNormal
            );
          }
        }
      }
    }

    return closest;
  }

  buildCollisionRaycastHit(block: RuntimeVoxel, node: EntityNode, localPoint: THREE.Vector3, worldPoint: THREE.Vector3, distance: number, localNormal: THREE.Vector3) {
    const size = block.size || 1;
    const worldNormal = localNormal.clone()
      .applyQuaternion(node.group.getWorldQuaternion(new THREE.Quaternion()))
      .normalize();
    const cellX = Math.floor(block.localX + 1e-6);
    const cellY = Math.floor(block.localY + 1e-6);
    const cellZ = Math.floor(block.localZ + 1e-6);
    const placeCell = {
      x: cellX + localNormal.x,
      y: cellY + localNormal.y,
      z: cellZ + localNormal.z
    };

    let placeMicroX, placeMicroY, placeMicroZ;
    if (size < 1) {
      placeMicroX = block.localX + localNormal.x * MICRO_SIZE;
      placeMicroY = block.localY + localNormal.y * MICRO_SIZE;
      placeMicroZ = block.localZ + localNormal.z * MICRO_SIZE;
    } else {
      const rawBlockLocal = localPoint.clone().add(node.pivotLocal);
      const clampMicro = (raw: number, base: number) => {
        const offset = Math.max(0, Math.min(MICRO_DIVISIONS - 1, Math.floor((raw - base) * MICRO_DIVISIONS)));
        return base + offset * MICRO_SIZE;
      };
      placeMicroX = localNormal.x !== 0
        ? (localNormal.x > 0 ? block.localX + 1 : block.localX - MICRO_SIZE)
        : clampMicro(rawBlockLocal.x, block.localX);
      placeMicroY = localNormal.y !== 0
        ? (localNormal.y > 0 ? block.localY + 1 : block.localY - MICRO_SIZE)
        : clampMicro(rawBlockLocal.y, block.localY);
      placeMicroZ = localNormal.z !== 0
        ? (localNormal.z > 0 ? block.localZ + 1 : block.localZ - MICRO_SIZE)
        : clampMicro(rawBlockLocal.z, block.localZ);
    }

    return {
      contraption: this,
      entityNode: node,
      entityId: node.id,
      distance,
      point: worldPoint,
      cell: { x: cellX, y: cellY, z: cellZ },
      block,
      kind: size < 1 ? 'micro' : 'standard',
      normal: localNormal,
      worldNormal,
      placeCell,
      placeMicroPos: {
        localX: Math.round(placeMicroX * MICRO_DIVISIONS) / MICRO_DIVISIONS,
        localY: Math.round(placeMicroY * MICRO_DIVISIONS) / MICRO_DIVISIONS,
        localZ: Math.round(placeMicroZ * MICRO_DIVISIONS) / MICRO_DIVISIONS
      },
      color: block.color,
      materialId: normalizeVoxelMaterialId(block.materialId)
    };
  }

  getBlockWorldCenter(block: RuntimeVoxel) {
    const size = block.size || 1;
    return this.entityLocalToWorld(block.entityId || this.rootComponentId, new THREE.Vector3(
      block.localX + size / 2,
      block.localY + size / 2,
      block.localZ + size / 2
    ));
  }

  /**
   * Return the world-axis-aligned bounds of the visible block after applying
   * the complete root -> child -> descendant transform chain.
   *
   * A transformed block cannot be represented by worldCenter +/- size / 2:
   * rotation makes its world extents wider on some axes. Selector range tests
   * use these eight transformed corners so moving/rotating nested components
   * remain selectable, including 0.125 micro voxels.
   */
  getBlockWorldBounds(block: RuntimeVoxel, target = new THREE.Box3()) {
    target.makeEmpty();
    const entityId = block.entityId || this.rootComponentId;
    const node = this.entityNodes.get(entityId) || this.entityNodes.get(this.rootComponentId);
    if (!node) return target;

    node.group.updateWorldMatrix(true, false);
    const size = block.size || 1;
    const corner = new THREE.Vector3();
    for (const dx of [0, size]) {
      for (const dy of [0, size]) {
        for (const dz of [0, size]) {
          corner.set(
            block.localX + dx - node.pivotLocal.x,
            block.localY + dy - node.pivotLocal.y,
            block.localZ + dz - node.pivotLocal.z
          ).applyMatrix4(node.group.matrixWorld);
          target.expandByPoint(corner);
        }
      }
    }
    return target;
  }

  updateTransform() {
    this.rootGroup.position.copy(this.position);
    this.rootGroup.quaternion.copy(this.quaternion);
    this.rootGroup.updateMatrixWorld(true);
    let changed = false;
    for (const node of this.entityNodes.values()) {
      const saved = this.collisionNodeTransforms.get(node);
      if (!saved) {
        this.collisionNodeTransforms.set(node, { matrix: node.group.matrixWorld.clone(), pivot: node.pivotLocal.clone() });
        changed = true;
      } else if (!saved.matrix.equals(node.group.matrixWorld) || !saved.pivot.equals(node.pivotLocal)) {
        saved.matrix.copy(node.group.matrixWorld);
        saved.pivot.copy(node.pivotLocal);
        changed = true;
      }
    }
    // Reuse pose caches across stationary ticks. No per-tick arrays or matrix
    // copies are needed; geometry and collision edits still invalidate explicitly.
    if (changed) this.invalidateCollisionPoseCache();
  }

  /** Apply a temporary presentation pose between the last two fixed entity
   * updates. Physics state is restored immediately after the Three.js render. */
  beginRenderInterpolation(alpha: number) {
    if (this.renderInterpolated) return;
    const amount = Math.max(0, Math.min(1, Number(alpha) || 0));
    this.renderSimulationPosition.copy(this.position);
    this.renderSimulationQuaternion.copy(this.quaternion);

    this.rootGroup.position.lerpVectors(
      this.previousPosition,
      this.renderSimulationPosition,
      amount
    );
    this.rootGroup.quaternion.slerpQuaternions(
      this.previousQuaternion,
      this.renderSimulationQuaternion,
      amount
    );
    for (const group of this.decorationGroups.values()) interpolateDecorationTransforms(group, amount);
    for (const node of this.entityNodes.values()) {
      if (node.parentId === null) continue;
      node.group.position.lerpVectors(
        node.previousLocalPosition || node.localPosition,
        node.localPosition,
        amount
      );
      node.group.quaternion.slerpQuaternions(
        node.previousLocalQuaternion || node.localQuaternion,
        node.localQuaternion,
        amount
      );
    }
    this.rootGroup.updateMatrixWorld(true);
    this.renderInterpolated = true;
  }

  endRenderInterpolation() {
    if (!this.renderInterpolated) return;
    this.rootGroup.position.copy(this.renderSimulationPosition);
    this.rootGroup.quaternion.copy(this.renderSimulationQuaternion);
    for (const group of this.decorationGroups.values()) restoreDecorationTransforms(group);
    for (const node of this.entityNodes.values()) {
      if (node.parentId === null) continue;
      node.group.position.copy(node.localPosition);
      node.group.quaternion.copy(node.localQuaternion);
    }
    this.rootGroup.updateMatrixWorld(true);
    this.renderInterpolated = false;
  }

  invalidateCollisionPoseCache() {
    this.collisionPoseVersion = (this.collisionPoseVersion || 0) + 1;
    this.collisionWorldAabbCache = null;
    this.collisionQueryAabbCache = null;
    this.collisionSamplePointCache?.clear();
  }

  /**
   * Pick a different periodic representative of this entity's flat
   * coordinates: shift every absolute flat coordinate by (dx, dz), where each
   * component is an integer multiple of the torus period. Bent rendering,
   * wrapped chunk ids, wrapped terrain lookups, and torus-distance queries are
   * all invariant to this shift, so it changes no physics. It exists so every
   * entity can be kept inside one common periodic window (the local
   * player's), where flat-space distance equals torus distance - without
   * that, entities on opposite sides of a seam are a whole period apart in
   * flat space and never collide.
   */
  shiftFlatCoordinates(dx: number, dz: number) {
    if (dx === 0 && dz === 0) return;
    if (this.position) {
      this.position.x += dx;
      this.position.z += dz;
    }
    if (this.previousPosition) {
      this.previousPosition.x += dx;
      this.previousPosition.z += dz;
    }
    if (this.renderSimulationPosition) {
      this.renderSimulationPosition.x += dx;
      this.renderSimulationPosition.z += dz;
    }
    for (const body of this.rigidBodies.values()) {
      if (body.position !== this.position) {
        body.position.x += dx;
        body.position.z += dz;
      }
      if (body.previousKinematicPosition) {
        body.previousKinematicPosition.x += dx;
        body.previousKinematicPosition.z += dz;
      }
    }
    for (const constraint of this.constraintDefinitions.values()) {
      // An external anchor is an absolute point; keep it in the same periodic
      // window as the entity it holds so the constraint stays consistent.
      if (constraint.bodyA === null && Array.isArray(constraint.anchorA)) {
        constraint.anchorA[0] += dx;
        constraint.anchorA[2] += dz;
      }
    }
    this.invalidateCollisionPoseCache();
  }

  dispose() {
    this.scriptRuntimeClient.dispose();
    this.setDecorationSelection(null);
    this.setHighlightedNode(null);
    this.clearGlueSelection();
    if (this.rootGroup && this.scene) {
      this.scene.remove(this.rootGroup);
      this.disposeGroupChildren(this.rootGroup);
    }
  }
}
