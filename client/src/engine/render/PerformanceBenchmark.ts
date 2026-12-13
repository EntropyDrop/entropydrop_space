import {
  normalizeDistantSurfaceSettings,
  type DistantSurfaceSettings,
} from '@entropydrop/space-engine/render/DistantSurfaceLayer.ts';
import { isTouchCapableDevice } from '../controls/MobileInput.ts';
import { RESOLUTION_SCALE_PRESETS } from './AdaptiveResolution.ts';
import {
  LIGHTING_QUALITY_SETTING_KEY,
  type LightingQuality,
} from './LightingQuality.ts';
import { spacePreferenceKey } from '../../bootstrap/SpaceStorageNamespace.ts';

// Keep the existing key. Payload versions are validated separately, and
// fully configured users keep their choices until they request another test.
export const GRAPHICS_BENCHMARK_STORAGE_KEY = 'space_graphics_benchmark_v1';
export const GRAPHICS_BENCHMARK_VERSION = 2;

export const GRAPHICS_SETTING_STORAGE_KEYS = Object.freeze({
  lightingQuality: LIGHTING_QUALITY_SETTING_KEY,
  shadowsEnabled: 'space_setting_shadows',
  resolutionScale: 'space_setting_resolution_scale',
  renderDistance: 'space_setting_render_dist',
  particlesEnabled: 'space_setting_particles',
  distantSurfaceEnabled: 'space_setting_distant_surface_enabled',
  distantSurfaceSettings: 'space_setting_distant_surface',
});

export type PerformanceTier = 'low' | 'medium' | 'high' | 'ultra';
export type DeviceClass = 'desktop' | 'mobile';
export type BenchmarkResolutionScale = `${typeof RESOLUTION_SCALE_PRESETS[number]}`;

export interface GraphicsPreset {
  readonly terrainTier: PerformanceTier;
  readonly tier: PerformanceTier;
  readonly deviceClass: DeviceClass;
  readonly lightingQuality: LightingQuality;
  readonly shadowsEnabled: boolean;
  readonly resolutionScale: BenchmarkResolutionScale;
  readonly renderDistance: number;
  readonly particlesEnabled: boolean;
  readonly distantSurfaceEnabled: boolean;
  readonly distantSurfaceSettings: DistantSurfaceSettings;
}

export interface BenchmarkEnvironment {
  readonly deviceClass: DeviceClass;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly devicePixelRatio: number;
  readonly hardwareConcurrency: number | null;
  readonly deviceMemoryGiB: number | null;
  readonly maxTextureSize: number;
  readonly maxBufferSize: number;
  readonly isFallbackAdapter: boolean;
}

export type GpuTimingSource = 'timestamp' | 'queue' | 'unavailable';

export interface PerformanceBenchmarkMetrics {
  readonly timingSource: GpuTimingSource;
  readonly geometryPassMs: number;
  readonly terrainScore: number;
  readonly pixelScore: number;
  /** Median GPU pass time (ms) on the canonical HDR voxel workload. */
  readonly gpuPassMs: number;
  /** Effective full-resolution pixel count (respecting 2x DPR and 2560px HDR caps). */
  readonly targetPixels: number;
  /** GPU pass time scaled to the current display pixel budget (ms). */
  readonly viewportAdjustedGpuMs: number;
  /** Normalized CPU voxel-meshing micro-benchmark duration (ms per canonical unit). */
  readonly cpuTaskMs: number;
  /** Total wall-clock time spent running the benchmark (ms). */
  readonly durationMs: number;
  /** Composite 0-100 performance score (higher is faster). */
  readonly score: number;
  /** True when live WebGPU execution timing succeeded while the page was visible. */
  readonly gpuMeasured: boolean;
}

export interface StoredGraphicsBenchmarkRecord {
  readonly timingSource?: GpuTimingSource;
  readonly terrainTier?: PerformanceTier;
  readonly geometryPassMs?: number;
  readonly version: number;
  readonly completedAt: number;
  readonly deviceClass: DeviceClass;
  readonly tier: PerformanceTier;
  readonly score: number;
  readonly gpuPassMs: number;
  readonly cpuTaskMs: number;
  readonly gpuMeasured: boolean;
}

export interface GraphicsBenchmarkResult {
  readonly environment: BenchmarkEnvironment;
  readonly metrics: PerformanceBenchmarkMetrics;
  readonly preset: GraphicsPreset;
  readonly record: StoredGraphicsBenchmarkRecord;
}

export interface BenchmarkStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface GpuBenchmarkContext {
  readonly device?: any;
  readonly adapter?: any;
  readonly maxTextureSize?: number;
  setBenchmarkPaused?: (paused: boolean) => void;
}

export interface RunGraphicsBenchmarkOptions {
  readonly gpuContext?: GpuBenchmarkContext | null;
  readonly environment?: Partial<BenchmarkEnvironment>;
  readonly isVisible?: () => boolean;
  readonly now?: () => number;
  readonly yieldToMain?: () => Promise<void>;
  readonly onProgress?: (stage: 'gpu' | 'cpu' | 'apply') => void;
}

const VALID_TIERS: readonly PerformanceTier[] = ['low', 'medium', 'high', 'ultra'];
const VALID_DEVICE_CLASSES: readonly DeviceClass[] = ['desktop', 'mobile'];
const REFERENCE_PIXELS = 1920 * 1080;
const HDR_MAX_DIMENSION = 2560;
const MAX_DEVICE_PIXEL_RATIO = 2;

const GPU_TARGET_SIZE = 768;
const GPU_QUAD_INSTANCES = 2048;
const GPU_TERRAIN_FACES = 256 * 256 * 4;
const GPU_TIMEOUT_MS = 1200;
const GPU_MAX_BATCH_PASSES = 32;
const GPU_TARGET_BATCH_MS = 15;
const GPU_MAX_TOTAL_MS = 280;
// Even at the smallest mobile viewport a 28 ms fill pass scores below
// Medium, including the maximum CPU contribution to the composite score.
const GPU_SLOW_PROBE_MS = 28;
const GPU_BYTES_PER_ROW_ALIGNMENT = 256;

const CPU_CHUNK_EDGE = 16;
const CPU_CELL_COUNT = CPU_CHUNK_EDGE * CPU_CHUNK_EDGE * CPU_CHUNK_EDGE;
const CPU_TARGET_MS = 18;
const CPU_MIN_PASSES = 8;
const CPU_MAX_PASSES = 1024;
const CPU_CANONICAL_PASSES = 160;

// Canonical WebGPU micro-benchmark shader: exercises instanced torus-bent vertex
// math, depth-tested overdraw (back-to-front so Early-Z does not skip shading),
// PBR-like lighting, Fresnel, atmospheric haze, and rgba16float HDR writes.
const BENCHMARK_WGSL = /* wgsl */ `
struct BenchUniform {
  params: vec4f,
};

@group(0) @binding(0) var<uniform> uBench: BenchUniform;

struct VertexOutput {
  @builtin(position) position: vec4f,
  @location(0) localUv: vec2f,
  @location(1) worldPos: vec3f,
  @location(2) normal: vec3f,
  @location(3) tint: vec3f,
};

@vertex
fn vs_main(
  @builtin(vertex_index) vid: u32,
  @builtin(instance_index) iid: u32,
) -> VertexOutput {
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0),
    vec2f( 1.0, -1.0),
    vec2f( 1.0,  1.0),
    vec2f(-1.0, -1.0),
    vec2f( 1.0,  1.0),
    vec2f(-1.0,  1.0),
  );
  let corner = corners[vid];
  let inst = f32(iid);
  // The terrain path trades overdraw and lighting for many tiny quads.
  let terrain = uBench.params.z > 0.0;
  let grid = select(16.0, 256.0, terrain);
  let layer = floor(inst / (grid * grid));
  let slot = inst - layer * grid * grid;
  let gx = floor(slot / grid);
  let gz = slot - gx * grid;
  let passPhase = uBench.params.x * 0.13 + uBench.params.y;

  // Tile quads across NDC with slight jitter per layer for consistent ~7x overdraw.
  let offsetX = ((gx + 0.5) / grid) * 2.0 - 1.0 + sin(layer * 1.7 + passPhase) * 0.04;
  let offsetY = ((gz + 0.5) / grid) * 2.0 - 1.0 + cos(layer * 1.3 - passPhase) * 0.04;
  let halfSize = select(0.085, 1.0 / grid, terrain);
  let px = offsetX + corner.x * halfSize;
  let py = offsetY + corner.y * halfSize;

  // Torus-like trigonometric bend in vertex stage.
  let theta = px * 0.45 + passPhase * 0.25;
  let phi = py * 0.45 - layer * 0.11;
  let ct = cos(theta);
  let st = sin(theta);
  let cp = cos(phi);
  let sp = sin(phi);
  let bent = vec3f(ct * (4.0 + cp), sp, st * (4.0 + cp));
  let n = normalize(vec3f(ct * cp, sp, st * cp) + vec3f(corner.x * 0.12, corner.y * 0.12, 0.25));

  // Monotonically decreasing Z (back-to-front) so depth testing stays deterministic.
  let total = select(${GPU_QUAD_INSTANCES}.0, ${GPU_TERRAIN_FACES}.0, terrain);
  let depth = clamp(0.95 - (inst / total) * 0.88, 0.04, 0.98);

  var out: VertexOutput;
  out.position = vec4f(px, py, depth, 1.0);
  out.localUv = corner * 0.5 + vec2f(0.5, 0.5);
  out.worldPos = bent;
  out.normal = n;
  out.tint = vec3f(
    0.35 + 0.55 * fract(sin(inst * 12.9898 + uBench.params.x) * 43758.5453),
    0.40 + 0.50 * fract(sin(inst * 78.2330 + uBench.params.y) * 24634.6345),
    0.38 + 0.52 * fract(sin(inst * 39.4250 + layer) * 15731.7431),
  );
  return out;
}

@fragment
fn fs_main(in: VertexOutput) -> @location(0) vec4f {
  if (uBench.params.z > 0.0) {
    return vec4f(in.tint * (0.6 + 0.25 * in.normal.y + 0.02 * in.worldPos.z), 1.0);
  }
  let n = normalize(in.normal);
  let viewDir = normalize(vec3f(0.25, 0.45, 0.85) - in.worldPos * 0.05);
  let sunDir = normalize(vec3f(0.52, 0.78, 0.34));
  let fillDir = normalize(vec3f(-0.6, 0.5, -0.65));

  var accum = vec3f(0.0);
  let phase = uBench.params.x * 0.07;
  for (var i: i32 = 0; i < 8; i = i + 1) {
    let fi = f32(i) + 1.0;
    let ripple = sin(in.worldPos.x * fi + phase) * cos(in.worldPos.z * fi - in.localUv.x * 6.28318);
    let perturbedN = normalize(n + vec3f(ripple * 0.08, cos(in.localUv.y * 6.28318 * fi) * 0.06, ripple * 0.05));
    let ndl = max(dot(perturbedN, sunDir), 0.0);
    let fill = max(dot(perturbedN, fillDir), 0.0) * 0.25;
    let halfVec = normalize(sunDir + viewDir);
    let ndh = max(dot(perturbedN, halfVec), 0.0);
    let ndh2 = ndh * ndh;
    let ndh4 = ndh2 * ndh2;
    let ndh8 = ndh4 * ndh4;
    let spec = ndh8 * ndh8 * 0.35;
    let om = 1.0 - clamp(dot(perturbedN, viewDir), 0.0, 1.0);
    let om2 = om * om;
    let fresnel = om2 * om2 * 0.22;
    let hemi = mix(vec3f(0.28, 0.34, 0.22), vec3f(0.62, 0.78, 0.96), perturbedN.y * 0.5 + 0.5);
    accum = accum + (in.tint * (ndl * 1.35 + fill) + hemi * 0.22 + vec3f(spec + fresnel)) * (1.0 / 8.0);
  }

  // Distance fog + HDR tone curve approximation.
  let dist = length(in.worldPos);
  let haze = 1.0 - exp(-dist * 0.045);
  let fogged = mix(accum, vec3f(0.45, 0.70, 0.98), clamp(haze * 0.35, 0.0, 0.5));
  let mapped = fogged / (fogged + vec3f(1.0));
  return vec4f(mapped, 1.0);
}
`;

export function defaultYieldToMain(): Promise<void> {
  const schedulerApi = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
  if (typeof schedulerApi?.yield === 'function') {
    return schedulerApi.yield();
  }
  return new Promise(resolve => {
    setTimeout(resolve, 0);
  });
}

function resolveDefaultStorage(): BenchmarkStorageLike | null {
  try {
    return typeof globalThis.localStorage === 'undefined' ? null : globalThis.localStorage;
  } catch {
    return null;
  }
}

export function isValidBenchmarkRecord(value: unknown): value is StoredGraphicsBenchmarkRecord {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return candidate.version === GRAPHICS_BENCHMARK_VERSION
    && typeof candidate.completedAt === 'number' && Number.isFinite(candidate.completedAt)
    && VALID_DEVICE_CLASSES.includes(candidate.deviceClass as DeviceClass)
    && VALID_TIERS.includes(candidate.tier as PerformanceTier)
    && typeof candidate.score === 'number' && Number.isFinite(candidate.score)
    && typeof candidate.gpuPassMs === 'number' && Number.isFinite(candidate.gpuPassMs)
    && typeof candidate.cpuTaskMs === 'number' && Number.isFinite(candidate.cpuTaskMs)
    && candidate.score >= 0 && candidate.score <= 100
    && candidate.gpuPassMs >= 0 && candidate.cpuTaskMs >= 0
    && (candidate.terrainTier === undefined || VALID_TIERS.includes(candidate.terrainTier as PerformanceTier))
    && (candidate.timingSource === undefined || (typeof candidate.timingSource === 'string'
      && ['timestamp', 'queue', 'unavailable'].includes(candidate.timingSource)))
    && (candidate.geometryPassMs === undefined || (typeof candidate.geometryPassMs === 'number'
      && Number.isFinite(candidate.geometryPassMs) && candidate.geometryPassMs >= 0))
    && typeof candidate.gpuMeasured === 'boolean';
}

export function readStoredBenchmarkRecord(
  storage: BenchmarkStorageLike | null = resolveDefaultStorage(),
): StoredGraphicsBenchmarkRecord | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(spacePreferenceKey(GRAPHICS_BENCHMARK_STORAGE_KEY));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return isValidBenchmarkRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function saveStoredBenchmarkRecord(
  record: StoredGraphicsBenchmarkRecord,
  storage: BenchmarkStorageLike | null = resolveDefaultStorage(),
): boolean {
  if (!storage || !isValidBenchmarkRecord(record)) return false;
  try {
    storage.setItem(spacePreferenceKey(GRAPHICS_BENCHMARK_STORAGE_KEY), JSON.stringify(record));
    return true;
  } catch {
    return false;
  }
}

export function hasAllGraphicsPreferencesSaved(
  storage: BenchmarkStorageLike | null = resolveDefaultStorage(),
): boolean {
  if (!storage) return false;
  try {
    return Object.values(GRAPHICS_SETTING_STORAGE_KEYS).every(
      key => storage.getItem(spacePreferenceKey(key)) !== null,
    );
  } catch {
    return false;
  }
}

/**
 * First-entry gate: returns true only when no completed benchmark record exists
 * and at least one graphics rendering setting has not been explicitly saved yet.
 * Second and subsequent game entries skip the benchmark completely.
 */
export function needsFirstEntryGraphicsBenchmark(
  storage: BenchmarkStorageLike | null = resolveDefaultStorage(),
): boolean {
  if (!storage) return true;
  if (readStoredBenchmarkRecord(storage) !== null) return false;
  if (hasAllGraphicsPreferencesSaved(storage)) return false;
  return true;
}

export function detectBenchmarkEnvironment(
  gpuContext?: GpuBenchmarkContext | null,
  overrides: Partial<BenchmarkEnvironment> = {},
): BenchmarkEnvironment {
  const deviceClass: DeviceClass = overrides.deviceClass
    ?? (isTouchCapableDevice() ? 'mobile' : 'desktop');
  const rawWidth = overrides.viewportWidth
    ?? (typeof window !== 'undefined' ? window.innerWidth : (deviceClass === 'mobile' ? 844 : 1440));
  const rawHeight = overrides.viewportHeight
    ?? (typeof window !== 'undefined' ? window.innerHeight : (deviceClass === 'mobile' ? 390 : 900));
  const viewportWidth = Number.isFinite(rawWidth) && rawWidth > 0 ? rawWidth : (deviceClass === 'mobile' ? 844 : 1440);
  const viewportHeight = Number.isFinite(rawHeight) && rawHeight > 0 ? rawHeight : (deviceClass === 'mobile' ? 390 : 900);
  const rawDpr = overrides.devicePixelRatio
    ?? (typeof window !== 'undefined' ? window.devicePixelRatio : 1);
  const devicePixelRatio = Number.isFinite(rawDpr) && rawDpr > 0 ? rawDpr : 1;

  const nav = typeof navigator !== 'undefined'
    ? (navigator as Navigator & { deviceMemory?: number })
    : undefined;
  const rawConcurrency = overrides.hardwareConcurrency !== undefined
    ? overrides.hardwareConcurrency
    : (typeof nav?.hardwareConcurrency === 'number' && Number.isFinite(nav.hardwareConcurrency)
      ? nav.hardwareConcurrency : null);
  const rawMemory = overrides.deviceMemoryGiB !== undefined
    ? overrides.deviceMemoryGiB
    : (typeof nav?.deviceMemory === 'number' && Number.isFinite(nav.deviceMemory)
      ? nav.deviceMemory : null);

  const deviceLimits = gpuContext?.device?.limits;
  const maxTextureSize = overrides.maxTextureSize
    ?? Number(gpuContext?.maxTextureSize ?? deviceLimits?.maxTextureDimension2D ?? 8192);
  const maxBufferSize = overrides.maxBufferSize
    ?? Math.min(Number(deviceLimits?.maxBufferSize ?? 256 * 1024 * 1024),
      Number(deviceLimits?.maxStorageBufferBindingSize ?? Infinity));
  const adapter = gpuContext?.adapter;
  const isFallbackAdapter = overrides.isFallbackAdapter
    ?? Boolean(gpuContext?.device?.adapterInfo?.isFallbackAdapter ?? adapter?.info?.isFallbackAdapter ?? adapter?.isFallbackAdapter ?? false);

  return {
    deviceClass,
    viewportWidth,
    viewportHeight,
    devicePixelRatio,
    hardwareConcurrency: rawConcurrency !== null && rawConcurrency > 0 ? rawConcurrency : null,
    deviceMemoryGiB: rawMemory !== null && rawMemory > 0 ? rawMemory : null,
    maxTextureSize: Number.isFinite(maxTextureSize) && maxTextureSize > 0 ? maxTextureSize : 8192,
    maxBufferSize: Number.isFinite(maxBufferSize) && maxBufferSize > 0 ? maxBufferSize : 256 * 1024 * 1024,
    isFallbackAdapter,
  };
}

/**
 * Computes the effective HDR scene pixel budget at 1x resolution scale,
 * matching SceneRenderer's 2x DPR cap and EmissiveBloom/CinematicEffects'
 * 2560px max dimension cap, with an orientation-invariant floor so a narrow
 * initial window cannot falsely inflate the tier.
 */
export function computeEffectiveTargetPixels(env: BenchmarkEnvironment): number {
  const cappedDpr = Math.max(0.5, Math.min(env.devicePixelRatio || 1, MAX_DEVICE_PIXEL_RATIO));
  const rawW = Math.max(1, Math.round(env.viewportWidth * cappedDpr));
  const rawH = Math.max(1, Math.round(env.viewportHeight * cappedDpr));
  const hdrScale = Math.min(1, HDR_MAX_DIMENSION / Math.max(rawW, rawH));
  const effectiveW = Math.max(1, Math.round(rawW * hdrScale));
  const effectiveH = Math.max(1, Math.round(rawH * hdrScale));
  const floorPixels = env.deviceClass === 'mobile' ? 800 * 450 : 1280 * 720;
  return Math.max(floorPixels, effectiveW * effectiveH);
}

/**
 * Deterministic CPU micro-benchmark mirroring Space's voxel face culling and
 * torus coordinate transforms. Executes in ~15-25 ms without heap churn.
 */
export function measureCpuPerformance(now: () => number = () => performance.now()): {
  cpuTaskMs: number;
  checksum: number;
} {
  const cells = new Uint8Array(CPU_CELL_COUNT);
  for (let y = 0; y < CPU_CHUNK_EDGE; y++) {
    const yOff = y * CPU_CHUNK_EDGE * CPU_CHUNK_EDGE;
    for (let z = 0; z < CPU_CHUNK_EDGE; z++) {
      const zOff = yOff + z * CPU_CHUNK_EDGE;
      for (let x = 0; x < CPU_CHUNK_EDGE; x++) {
        const wave = ((x * 17 + z * 31) ^ (y * 13)) & 31;
        cells[zOff + x] = y < 8 + (wave & 3) ? (wave === 0 ? 0 : 1) : 0;
      }
    }
  }

  const runChunkPass = (seed: number): number => {
    let exposed = 0;
    let bendAcc = 0;
    const stepY = CPU_CHUNK_EDGE * CPU_CHUNK_EDGE;
    for (let y = 1; y < CPU_CHUNK_EDGE - 1; y++) {
      const yOff = y * stepY;
      for (let z = 1; z < CPU_CHUNK_EDGE - 1; z++) {
        const row = yOff + z * CPU_CHUNK_EDGE;
        for (let x = 1; x < CPU_CHUNK_EDGE - 1; x++) {
          const idx = row + x;
          if (cells[idx] === 0) continue;
          const openFaces =
            (cells[idx - 1] === 0 ? 1 : 0)
            + (cells[idx + 1] === 0 ? 1 : 0)
            + (cells[idx - CPU_CHUNK_EDGE] === 0 ? 1 : 0)
            + (cells[idx + CPU_CHUNK_EDGE] === 0 ? 1 : 0)
            + (cells[idx - stepY] === 0 ? 1 : 0)
            + (cells[idx + stepY] === 0 ? 1 : 0);
          if (openFaces > 0) {
            exposed += openFaces;
            const angle = (x + seed) * 0.015625;
            bendAcc += Math.cos(angle) * (y + 1) + Math.sin(angle) * (z + 1);
          }
        }
      }
    }
    return exposed + Math.round(bendAcc * 0.001);
  };

  // Warm up JIT tiering before measuring.
  let checksum = runChunkPass(1) + runChunkPass(2);

  // Batch the clock reads. An isolated GC or scheduling pause should not
  // permanently downgrade the CPU estimate on first entry.
  const samples: number[] = [];
  const startedAt = now();
  let last = startedAt, samplePasses = 0;
  for (let pass = 0; pass < CPU_MAX_PASSES; pass += CPU_MIN_PASSES) {
    for (let i = 0; i < CPU_MIN_PASSES; i++) checksum = (checksum + runChunkPass(pass + i + 3)) | 0;
    const end = now();
    // Coarse timers may return the same value for several groups. Count
    // all of their work instead of charging a whole clock tick to one group.
    samplePasses += CPU_MIN_PASSES;
    if (end - last >= 1) {
      samples.push((end - last) / samplePasses);
      last = end;
      samplePasses = 0;
    }
    if (end - startedAt >= CPU_TARGET_MS) break;
  }
  const cpuTaskMs = samples.length ? median(samples) * CPU_CANONICAL_PASSES : 40;
  return { cpuTaskMs, checksum };
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) * 0.5;
}

/**
 * Executes a short, self-contained offscreen WebGPU render benchmark on the
 * live GPUDevice. All WebGPU resource creation and submissions are guarded by
 * out-of-memory and validation error scopes and destroyed unconditionally.
 */
export async function measureWebGpuPerformance(
  device: any,
  options: {
    isVisible?: () => boolean;
    now?: () => number;
    yieldToMain?: () => Promise<void>;
  } = {},
): Promise<{
  gpuPassMs: number; samples: number[]; geometryPassMs: number; geometrySamples: number[];
  measured: boolean; timingSource: GpuTimingSource;
}> {
  const unavailable = { gpuPassMs: 0, samples: [], geometryPassMs: 0, geometrySamples: [],
    measured: false, timingSource: 'unavailable' as const };
  const isVisible = options.isVisible
    ?? (() => typeof document === 'undefined' || document.visibilityState !== 'hidden');
  const now = options.now ?? (() => performance.now());
  const yieldToMain = options.yieldToMain ?? defaultYieldToMain;

  if (
    !device
    || typeof device.createShaderModule !== 'function'
    || typeof device.createRenderPipelineAsync !== 'function'
    || typeof device.createTexture !== 'function'
    || typeof device.createBuffer !== 'function'
    || typeof device.createCommandEncoder !== 'function'
    || typeof device.queue?.submit !== 'function'
    || !isVisible()
  ) {
    return unavailable;
  }

  const TextureUsage = (globalThis as any).GPUTextureUsage ?? {
    COPY_SRC: 0x01,
    RENDER_ATTACHMENT: 0x10,
  };
  const BufferUsage = (globalThis as any).GPUBufferUsage ?? {
    MAP_READ: 0x01,
    COPY_DST: 0x08,
    UNIFORM: 0x40, COPY_SRC: 0x04, QUERY_RESOLVE: 0x200,
  };
  const ShaderStage = (globalThis as any).GPUShaderStage ?? {
    VERTEX: 0x1,
    FRAGMENT: 0x2,
  };
  const MapMode = (globalThis as any).GPUMapMode ?? {
    READ: 0x1,
  };

  let colorTexture: any = null;
  let depthTexture: any = null;
  let uniformBuffer: any = null;
  let readbackBuffer: any = null;
  let query: GPUQuerySet | undefined;
  let resolve: GPUBuffer | undefined;
  let openErrorScopes = 0;
  // Bound cold compilation and stalled readbacks as well as the sampling
  // loop. Keep the timeout inside the resource owner so cleanup still runs.
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Graphics calibration timed out')), GPU_TIMEOUT_MS);
  });
  const bounded = <T>(promise: Promise<T>): Promise<T> => Promise.race([promise, timeout]);

  const pushScope = (filter: 'out-of-memory' | 'validation') => {
    if (typeof device.pushErrorScope === 'function' && typeof device.popErrorScope === 'function') {
      device.pushErrorScope(filter);
      openErrorScopes++;
    }
  };
  const popScope = (): Promise<unknown> => {
    if (openErrorScopes <= 0 || typeof device.popErrorScope !== 'function') {
      return Promise.resolve(null);
    }
    openErrorScopes--;
    return Promise.resolve(device.popErrorScope()).catch(() => null);
  };

  try {
    const stride = Math.max(
      GPU_BYTES_PER_ROW_ALIGNMENT,
      Number(device.limits?.minUniformBufferOffsetAlignment) || GPU_BYTES_PER_ROW_ALIGNMENT,
    );
    const uniformBytes = stride * GPU_MAX_BATCH_PASSES * 2;
    const maxBufferBytes = Number(device.limits?.maxBufferSize) || 256 * 1024 * 1024;
    const maxTextureDim = Number(device.limits?.maxTextureDimension2D) || 8192;
    if (uniformBytes > maxBufferBytes || GPU_TARGET_SIZE > maxTextureDim) {
      return unavailable;
    }

    pushScope('out-of-memory');
    pushScope('validation');

    const shaderModule = device.createShaderModule({
      label: 'Space.PerfBench.Shader',
      code: BENCHMARK_WGSL,
    });
    const bindGroupLayout = device.createBindGroupLayout({
      label: 'Space.PerfBench.BGL',
      entries: [{
        binding: 0,
        visibility: ShaderStage.VERTEX | ShaderStage.FRAGMENT,
        buffer: {
          type: 'uniform',
          hasDynamicOffset: true,
          minBindingSize: 16,
        },
      }],
    });
    const pipelineLayout = device.createPipelineLayout({
      label: 'Space.PerfBench.Layout',
      bindGroupLayouts: [bindGroupLayout],
    });
    const pipeline = await bounded(device.createRenderPipelineAsync({
      label: 'Space.PerfBench.Pipeline',
      layout: pipelineLayout,
      vertex: { module: shaderModule, entryPoint: 'vs_main' },
      fragment: {
        module: shaderModule,
        entryPoint: 'fs_main',
        targets: [{ format: 'rgba16float' }],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: {
        format: 'depth24plus',
        depthWriteEnabled: true,
        depthCompare: 'less',
      },
    }));

    colorTexture = device.createTexture({
      label: 'Space.PerfBench.Color',
      size: [GPU_TARGET_SIZE, GPU_TARGET_SIZE, 1],
      format: 'rgba16float',
      usage: TextureUsage.RENDER_ATTACHMENT | TextureUsage.COPY_SRC,
    });
    depthTexture = device.createTexture({
      label: 'Space.PerfBench.Depth',
      size: [GPU_TARGET_SIZE, GPU_TARGET_SIZE, 1],
      format: 'depth24plus',
      usage: TextureUsage.RENDER_ATTACHMENT,
    });
    uniformBuffer = device.createBuffer({
      label: 'Space.PerfBench.Uniforms',
      size: uniformBytes,
      usage: BufferUsage.UNIFORM | BufferUsage.COPY_DST,
    });
    readbackBuffer = device.createBuffer({
      label: 'Space.PerfBench.Readback',
      size: GPU_BYTES_PER_ROW_ALIGNMENT,
      usage: BufferUsage.COPY_DST | BufferUsage.MAP_READ,
    });

    if (device.features?.has('timestamp-query') && device.createQuerySet) {
      query = device.createQuerySet({ type: 'timestamp', count: 2 });
      resolve = device.createBuffer({ label: 'Space.PerfBench.Resolve', size: 16,
        usage: BufferUsage.QUERY_RESOLVE | BufferUsage.COPY_SRC });
    }
    const uniformInit = new Float32Array(uniformBytes / 4);
    for (let slot = 0; slot < GPU_MAX_BATCH_PASSES * 2; slot++) {
      const base = (slot * stride) / 4;
      uniformInit[base] = slot + 1;
      uniformInit[base + 1] = (slot % 7) * 0.37;
      uniformInit[base + 2] = Number(slot >= GPU_MAX_BATCH_PASSES);
      uniformInit[base + 3] = 1;
    }
    device.queue.writeBuffer(uniformBuffer, 0, uniformInit);

    const bindGroup = device.createBindGroup({
      label: 'Space.PerfBench.BG',
      layout: bindGroupLayout,
      entries: [{
        binding: 0,
        resource: { buffer: uniformBuffer, offset: 0, size: 16 },
      }],
    });

    // Pop in reverse order (validation inner, out-of-memory outer).
    const [setupValidation, setupOom] = await bounded(Promise.all([popScope(), popScope()]));
    if (setupValidation || setupOom) {
      return unavailable;
    }

    const colorView = colorTexture.createView();
    const depthView = depthTexture.createView();

    const runBatch = async (passCount: number, terrain: boolean) => {
      if (!isVisible()) return null;
      const count = Math.max(1, Math.min(GPU_MAX_BATCH_PASSES, passCount));
      pushScope('validation');
      const encoder = device.createCommandEncoder({ label: 'Space.PerfBench.Encoder' });
      for (let i = 0; i < count; i++) {
        const pass = encoder.beginRenderPass({
          timestampWrites: query && (i === 0 || i === count - 1) ? {
            querySet: query,
            beginningOfPassWriteIndex: i === 0 ? 0 : undefined,
            endOfPassWriteIndex: i === count - 1 ? 1 : undefined,
          } : undefined,
          colorAttachments: [{
            view: colorView,
            clearValue: { r: 0.08, g: 0.12, b: 0.18, a: 1 },
            loadOp: 'clear',
            storeOp: 'store',
          }],
          depthStencilAttachment: {
            view: depthView,
            depthClearValue: 1,
            depthLoadOp: 'clear',
            depthStoreOp: 'discard',
          },
        });
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, bindGroup, [(i + (terrain ? GPU_MAX_BATCH_PASSES : 0)) * stride]);
        pass.draw(6, terrain ? GPU_TERRAIN_FACES : GPU_QUAD_INSTANCES, 0, 0);
        pass.end();
      }
      // Force tile-based mobile GPUs to complete color output before synchronization.
      encoder.copyTextureToBuffer(
        { texture: colorTexture, origin: [GPU_TARGET_SIZE >> 1, GPU_TARGET_SIZE >> 1, 0] },
        { buffer: readbackBuffer, bytesPerRow: GPU_BYTES_PER_ROW_ALIGNMENT, rowsPerImage: 1 },
        [1, 1, 1],
      );
      if (query && resolve) {
        encoder.resolveQuerySet(query, 0, 2, resolve, 0);
        // One RGBA16F pixel occupies bytes 0..7. Reuse the aligned readback.
        encoder.copyBufferToBuffer(resolve, 0, readbackBuffer, 8, 16);
      }
      const commandBuffer = encoder.finish();
      const startedAt = now();
      device.queue.submit([commandBuffer]);
      const validationPromise = popScope();
      let gpuMs = 0;
      if (typeof readbackBuffer.mapAsync === 'function') {
        // mapAsync already waits for this command buffer. A separate queue
        // drain includes other work and adds an unnecessary browser round trip.
        await bounded(readbackBuffer.mapAsync(MapMode.READ));
        if (query) {
          const times = new BigUint64Array(readbackBuffer.getMappedRange(8, 16));
          if (times[1] > times[0]) gpuMs = Number(times[1] - times[0]) / 1e6;
        }
        readbackBuffer.unmap();
      } else if (device.queue.onSubmittedWorkDone) await bounded(device.queue.onSubmittedWorkDone());
      else return null;
      const wallMs = now() - startedAt;
      // A single warm-up or sizing pass can finish within one clock tick.
      // Only the timed batches below need a positive duration.
      if (await bounded(validationPromise) || !isVisible() || !Number.isFinite(wallMs) || wallMs < 0) return null;
      return { wallMs, gpuMs: gpuMs <= wallMs + 1 ? gpuMs : 0 };
    };

    const started = now();
    const sample = async (terrain: boolean) => {
      if (!await runBatch(1, terrain)) return null; // cold pipeline and frequency warm-up
      await bounded(yieldToMain());
      const probe = await runBatch(1, terrain);
      if (!probe) return null;
      const count = probe.wallMs >= GPU_SLOW_PROBE_MS ? 1
        : Math.min(GPU_MAX_BATCH_PASSES, Math.max(2, Math.round(GPU_TARGET_BATCH_MS / Math.max(.4, probe.wallMs))));
      const rows = count === 1 ? [probe] : [];
      let limit = count === 1 ? 2 : 3;
      while (rows.length < limit && (!rows.length || now() - started < GPU_MAX_TOTAL_MS)) {
        await bounded(yieldToMain());
        const row = await runBatch(count, terrain);
        if (!row) return null;
        rows.push(row);
        // Cold GPUs may still be raising their clock speed. Take at most
        // two extra batches when the first three disagree by over 20%.
        if (rows.length === 3) {
          const useGpu = rows.every(r => r.gpuMs > 0);
          const times = rows.map(r => useGpu ? r.gpuMs : r.wallMs);
          if (Math.max(...times) > Math.min(...times) * 1.2) limit = 5;
        }
      }
      return rows.map(row => ({ wall: row.wallMs / count, gpu: row.gpuMs / count }));
    };
    const color = await sample(false);
    if (!color) return unavailable;
    // A clearly slow fill probe is already sufficient for Low. Avoid a
    // large vertex workload on a device that is struggling to enter.
    const skipGeometry = median(color.map(r => r.gpu || r.wall)) >= GPU_SLOW_PROBE_MS;
    if (!skipGeometry && now() - started >= GPU_MAX_TOTAL_MS) return unavailable;
    const geometry = skipGeometry ? [] : await sample(true);
    if (!geometry || !isVisible()) return unavailable;
    // Never mix queue and GPU time in a score, even if one counter was zero.
    const timed = [...color, ...geometry].every(r => r.gpu > 0);
    const samples = color.map(r => timed ? r.gpu : r.wall);
    const geometrySamples = geometry.map(r => timed ? r.gpu : r.wall);
    if (samples.some(ms => ms <= 0) || geometrySamples.some(ms => ms <= 0)) return unavailable;
    return { gpuPassMs: median(samples), samples, measured: true,
      geometryPassMs: geometrySamples.length ? median(geometrySamples) : 0, geometrySamples,
      timingSource: timed ? 'timestamp' : 'queue' };
  } catch {
    return unavailable;
  } finally {
    clearTimeout(timer!);
    while (openErrorScopes > 0) void popScope();
    query?.destroy();
    resolve?.destroy();
    try { readbackBuffer?.unmap?.(); } catch { /* ignore unmapped buffer */ }
    try { readbackBuffer?.destroy?.(); } catch { /* ignore */ }
    try { uniformBuffer?.destroy?.(); } catch { /* ignore */ }
    try { colorTexture?.destroy?.(); } catch { /* ignore */ }
    try { depthTexture?.destroy?.(); } catch { /* ignore */ }
  }
}

function clampScore(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}

/**
 * Logarithmic GPU timing-to-score curve (0-100), calibrated against live WebGPU hardware:
 *  <= 1.0 ms adjusted -> ~88-100 (flagship desktop / Apple Silicon Pro-Max at 1080p)
 *  ~2.0 ms adjusted   -> ~71     (dedicated GPU / M-series Retina / flagship mobile)
 *  ~6.0 ms adjusted   -> ~43     (mid-range laptop iGPU / modern phone)
 *  ~14 ms adjusted    -> ~21     (weak iGPU / budget phone)
 *  >= 30 ms adjusted  -> ~2-10   (low-end / software rasterizer)
 */
export function scoreGpuPassMs(viewportAdjustedGpuMs: number): number {
  const safeMs = Math.max(0.2, Number(viewportAdjustedGpuMs) || 30);
  const raw = 88 - 17.5 * Math.log2(safeMs);
  return clampScore(raw);
}

/**
 * Logarithmic CPU timing-to-score curve (0-100) for the canonical chunk kernel:
 *  <= 5 ms  -> ~90-100
 *  ~10 ms   -> ~73
 *  ~24 ms   -> ~52
 *  >= 60 ms -> ~25-31
 */
export function scoreCpuTaskMs(cpuTaskMs: number): number {
  const safeMs = Math.max(1, Number(cpuTaskMs) || 40);
  const raw = 128 - 16.5 * Math.log2(safeMs);
  return clampScore(raw);
}

function estimateFallbackScore(cpuScore: number, env: BenchmarkEnvironment): number {
  let score = env.deviceClass === 'mobile' ? 42 : 52;
  if (env.hardwareConcurrency !== null) {
    if (env.hardwareConcurrency >= 10) score += 8;
    else if (env.hardwareConcurrency <= 4) score -= 12;
  }
  if (env.deviceMemoryGiB !== null) {
    if (env.deviceMemoryGiB >= 8) score += 6;
    else if (env.deviceMemoryGiB <= 2) score -= 20;
    else if (env.deviceMemoryGiB <= 4) score -= 10;
  }
  // Blend with measured CPU score, capped conservatively when GPU was not measured.
  return clampScore(Math.min(58, score * 0.6 + cpuScore * 0.4));
}

export function computeBenchmarkMetrics(input: {
  gpuPassMs: number;
  geometryPassMs?: number;
  timingSource?: GpuTimingSource;
  gpuMeasured: boolean;
  cpuTaskMs: number;
  durationMs: number;
  environment: BenchmarkEnvironment;
}): PerformanceBenchmarkMetrics {
  const targetPixels = computeEffectiveTargetPixels(input.environment);
  const pixelFactor = 0.35 + 0.65 * (targetPixels / REFERENCE_PIXELS);
  const cpuTaskMs = Number.isFinite(input.cpuTaskMs) && input.cpuTaskMs > 0 ? input.cpuTaskMs : 40;
  const cpuScore = scoreCpuTaskMs(cpuTaskMs);
  const gpuMeasured = input.gpuMeasured && Number.isFinite(input.gpuPassMs) && input.gpuPassMs > 0;
  const gpuPassMs = gpuMeasured ? input.gpuPassMs : 0;
  const geometry = input.geometryPassMs ?? 0;
  const geometryPassMs = gpuMeasured && Number.isFinite(geometry) && geometry > 0 ? geometry : 0;
  const viewportAdjustedGpuMs = gpuPassMs * pixelFactor;
  const pixelScore = gpuMeasured ? scoreGpuPassMs(viewportAdjustedGpuMs) : 0;
  let score = estimateFallbackScore(cpuScore, input.environment);
  let terrainScore = score;
  if (gpuMeasured) {
    // The grid has a fixed face count independent of DPR. Reserve roughly
    // 2 ms of an 8.33 ms frame for a quarter-million faces on a fast GPU.
    const geometryScore = geometryPassMs ? scoreGpuPassMs(geometryPassMs * .85) : pixelScore;
    terrainScore = clampScore(Math.min(.72 * geometryScore + .28 * cpuScore, geometryScore + 8, cpuScore + 22));
    score = clampScore(Math.min(pixelScore * .78 + cpuScore * .22, pixelScore + 12, cpuScore + 22, terrainScore + 14));
  }

  return {
    gpuPassMs: Number(gpuPassMs.toFixed(3)),
    geometryPassMs: Number(geometryPassMs.toFixed(3)),
    timingSource: gpuMeasured ? input.timingSource ?? 'queue' : 'unavailable',
    pixelScore, terrainScore, targetPixels,
    viewportAdjustedGpuMs: Number(viewportAdjustedGpuMs.toFixed(3)),
    cpuTaskMs: Number(cpuTaskMs.toFixed(2)),
    durationMs: Math.round(Math.max(0, input.durationMs)),
    score, gpuMeasured,
  };
}

function capTier(tier: PerformanceTier, ceiling: PerformanceTier): PerformanceTier {
  return VALID_TIERS.indexOf(tier) > VALID_TIERS.indexOf(ceiling) ? ceiling : tier;
}

export function classifyPerformanceTier(
  metrics: Pick<PerformanceBenchmarkMetrics, 'score' | 'gpuMeasured'>,
  env: BenchmarkEnvironment,
): PerformanceTier {
  if (env.isFallbackAdapter || env.maxTextureSize < 2048 || env.maxBufferSize < 32 * 1024 * 1024) {
    return 'low';
  }

  let tier: PerformanceTier;
  if (env.deviceClass === 'mobile') {
    if (metrics.score >= 84) tier = 'ultra';
    else if (metrics.score >= 64) tier = 'high';
    else if (metrics.score >= 42) tier = 'medium';
    else tier = 'low';
  } else {
    if (metrics.score >= 80) tier = 'ultra';
    else if (metrics.score >= 58) tier = 'high';
    else if (metrics.score >= 38) tier = 'medium';
    else tier = 'low';
  }

  if (env.maxTextureSize < 4096) tier = capTier(tier, 'high');
  if (env.maxBufferSize < 64 * 1024 * 1024) tier = capTier(tier, 'medium');
  if (!metrics.gpuMeasured) {
    tier = capTier(tier, 'medium');
  }
  if (env.deviceMemoryGiB !== null) {
    if (env.deviceMemoryGiB <= 2) tier = 'low';
    else if (env.deviceMemoryGiB <= 4) tier = capTier(tier, 'medium');
  }
  return tier;
}

// Near radius, projected cell area, source cache and resident geometry are
// chosen together. Reducing the radius alone moves work into the far renderer.
const TERRAIN_PRESETS = {
  desktop: {
    low:    { radius: 6,  area: 128, data: 192, geometry: 64 },
    medium: { radius: 8,  area: 80,  data: 384, geometry: 128 },
    high:   { radius: 10, area: 64,  data: 512, geometry: 192 },
    ultra:  { radius: 12, area: 48,  data: 512, geometry: 256 },
  },
  mobile: {
    low:    { radius: 4, area: 160, data: 64,  geometry: 48 },
    medium: { radius: 6, area: 112, data: 128, geometry: 64 },
    high:   { radius: 7, area: 80,  data: 192, geometry: 96 },
    ultra:  { radius: 8, area: 64,  data: 256, geometry: 128 },
  },
} as const;

export function terrainSettingsForTier(tier: PerformanceTier, env: Pick<BenchmarkEnvironment, 'deviceClass' | 'deviceMemoryGiB'>) {
  const { area, data, geometry } = TERRAIN_PRESETS[env.deviceClass][tier];
  const memoryTight = env.deviceMemoryGiB !== null && env.deviceMemoryGiB <= 4;
  const mobile = env.deviceClass === 'mobile';
  return normalizeDistantSurfaceSettings({
    subdivisionSizePx2: area,
    renderDistanceChunks: tier === 'low' ? 1024 : mobile && tier === 'medium' ? 1536 : 2048,
    dataBudgetMiB: memoryTight ? Math.min(data, mobile ? 96 : 256) : data,
    geometryBudgetMiB: geometry,
    adaptiveLod: tier === 'low' || tier === 'medium',
    textureProxyBatching: tier === 'low' || memoryTight ? 0 : 1,
  });
}

export function selectGraphicsPreset(
  metrics: Pick<PerformanceBenchmarkMetrics, 'score' | 'targetPixels' | 'gpuMeasured'>
    & Partial<Pick<PerformanceBenchmarkMetrics, 'terrainScore' | 'pixelScore' | 'geometryPassMs'>>,
  env: BenchmarkEnvironment,
): GraphicsPreset {
  const tier = classifyPerformanceTier(metrics, env);
  const terrainTier = metrics.geometryPassMs ? capTier(classifyPerformanceTier({
    score: metrics.terrainScore ?? metrics.score, gpuMeasured: metrics.gpuMeasured,
  }, env), tier) : tier;
  const mobile = env.deviceClass === 'mobile';
  const hiDpi = env.devicePixelRatio >= 1.5;
  const pixelScore = metrics.gpuMeasured ? metrics.pixelScore ?? metrics.score : metrics.score;
  const memoryTight = env.deviceMemoryGiB !== null && env.deviceMemoryGiB <= 4;
  let resolutionScale: BenchmarkResolutionScale = '1';
  if (tier === 'low') {
    // Native pixels remain useful when geometry alone is the bottleneck.
    const pixelHeadroom = !mobile && metrics.geometryPassMs && pixelScore >= 65
      && !memoryTight && !env.isFallbackAdapter && env.maxTextureSize >= 4096;
    if (!pixelHeadroom) resolutionScale = pixelScore < (mobile ? 22 : 20) && hiDpi ? '0.25' : '0.5';
  } else if (hiDpi && (mobile ? tier !== 'ultra' || metrics.targetPixels > 2_600_000
    : tier === 'medium' && metrics.targetPixels > 3_000_000 && pixelScore < 48)) {
    resolutionScale = '0.5';
  }
  // Mobile Ultra avoids the desktop cinematic post-processing chain.
  const lightingQuality = mobile
    ? ({ low: 'low', medium: 'medium', high: 'medium', ultra: 'high' } as const)[tier] : tier;
  return {
    tier, terrainTier, deviceClass: env.deviceClass, lightingQuality, resolutionScale,
    shadowsEnabled: tier === 'high' || tier === 'ultra',
    particlesEnabled: tier !== 'low',
    renderDistance: TERRAIN_PRESETS[env.deviceClass][terrainTier].radius,
    distantSurfaceEnabled: true,
    distantSurfaceSettings: terrainSettingsForTier(terrainTier, env),
  };
}

export function formatPerformanceTierLabel(tier: PerformanceTier): string {
  switch (tier) {
    case 'low': return 'Low';
    case 'medium': return 'Medium';
    case 'high': return 'High';
    case 'ultra': return 'Ultra';
  }
}

export async function runGraphicsPerformanceBenchmark(
  options: RunGraphicsBenchmarkOptions = {},
): Promise<GraphicsBenchmarkResult> {
  const now = options.now ?? (() => performance.now());
  const yieldToMain = options.yieldToMain ?? defaultYieldToMain;
  const startedAt = now();
  const environment = detectBenchmarkEnvironment(options.gpuContext, options.environment);

  options.gpuContext?.setBenchmarkPaused?.(true);
  try {
    options.onProgress?.('gpu');
    await yieldToMain();

    let gpuPassMs = 0;
    let gpuMeasured = false;
    let geometryPassMs = 0;
    let timingSource: GpuTimingSource = 'unavailable';
    if (!environment.isFallbackAdapter && options.gpuContext?.device) {
      const gpuResult = await measureWebGpuPerformance(options.gpuContext.device, {
        isVisible: options.isVisible,
        now,
        yieldToMain,
      });
      gpuPassMs = gpuResult.gpuPassMs;
      geometryPassMs = gpuResult.geometryPassMs;
      timingSource = gpuResult.timingSource;
      gpuMeasured = gpuResult.measured;
    }

    options.onProgress?.('cpu');
    await yieldToMain();
    const cpuResult = measureCpuPerformance(now);

    const metrics = computeBenchmarkMetrics({
      gpuPassMs, geometryPassMs, timingSource,
      gpuMeasured,
      cpuTaskMs: cpuResult.cpuTaskMs,
      durationMs: now() - startedAt,
      environment,
    });
    const preset = selectGraphicsPreset(metrics, environment);
    const record: StoredGraphicsBenchmarkRecord = {
      version: GRAPHICS_BENCHMARK_VERSION,
      completedAt: Date.now(),
      deviceClass: environment.deviceClass,
      tier: preset.tier,
      terrainTier: preset.terrainTier,
      timingSource: metrics.timingSource,
      geometryPassMs: metrics.geometryPassMs,
      score: metrics.score,
      gpuPassMs: metrics.gpuPassMs,
      cpuTaskMs: metrics.cpuTaskMs,
      gpuMeasured: metrics.gpuMeasured,
    };

    options.onProgress?.('apply');
    return { environment, metrics, preset, record };
  } finally {
    options.gpuContext?.setBenchmarkPaused?.(false);
  }
}
