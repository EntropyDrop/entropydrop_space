import {
  DEFAULT_DISTANT_SURFACE_SETTINGS,
  normalizeDistantSurfaceSettings,
  type DistantSurfaceSettings,
} from '@entropydrop/space-engine/render/DistantSurfaceLayer.ts';
import { isTouchCapableDevice } from '../controls/MobileInput.ts';
import { RESOLUTION_SCALE_PRESETS } from './AdaptiveResolution.ts';
import {
  DEFAULT_LIGHTING_QUALITY,
  LIGHTING_QUALITY_SETTING_KEY,
  type LightingQuality,
} from './LightingQuality.ts';
import { spacePreferenceKey } from '../../bootstrap/SpaceStorageNamespace.ts';

export const GRAPHICS_BENCHMARK_STORAGE_KEY = 'space_graphics_benchmark_v1';
export const GRAPHICS_BENCHMARK_VERSION = 1;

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

export interface PerformanceBenchmarkMetrics {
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
const GPU_MAX_BATCH_PASSES = 32;
const GPU_TARGET_BATCH_MS = 36;
const GPU_MAX_TOTAL_MS = 280;
const GPU_SLOW_PROBE_MS = 45;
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
  let layer = floor(inst / 256.0);
  let slot = inst - layer * 256.0;
  let gx = floor(slot / 16.0);
  let gz = slot - gx * 16.0;
  let passPhase = uBench.params.x * 0.13 + uBench.params.y;

  // Tile quads across NDC with slight jitter per layer for consistent ~7x overdraw.
  let offsetX = ((gx + 0.5) / 16.0) * 2.0 - 1.0 + sin(layer * 1.7 + passPhase) * 0.04;
  let offsetY = ((gz + 0.5) / 16.0) * 2.0 - 1.0 + cos(layer * 1.3 - passPhase) * 0.04;
  let halfSize = 0.085;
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
  let depth = clamp(0.95 - (inst / ${GPU_QUAD_INSTANCES}.0) * 0.88, 0.04, 0.98);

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
    ?? Number(deviceLimits?.maxBufferSize ?? 256 * 1024 * 1024);
  const adapter = gpuContext?.adapter;
  const isFallbackAdapter = overrides.isFallbackAdapter
    ?? Boolean(adapter?.info?.isFallbackAdapter ?? adapter?.isFallbackAdapter ?? false);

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

  let passes = 0;
  const startedAt = now();
  let elapsed = 0;
  while (passes < CPU_MAX_PASSES) {
    checksum = (checksum + runChunkPass(passes + 3)) | 0;
    passes++;
    elapsed = now() - startedAt;
    if (passes >= CPU_MIN_PASSES && elapsed >= CPU_TARGET_MS) break;
  }

  const safeElapsed = Math.max(0.05, elapsed);
  const cpuTaskMs = (safeElapsed / passes) * CPU_CANONICAL_PASSES;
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
): Promise<{ gpuPassMs: number; samples: number[]; measured: boolean }> {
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
    return { gpuPassMs: 0, samples: [], measured: false };
  }

  const TextureUsage = (globalThis as any).GPUTextureUsage ?? {
    COPY_SRC: 0x01,
    RENDER_ATTACHMENT: 0x10,
  };
  const BufferUsage = (globalThis as any).GPUBufferUsage ?? {
    MAP_READ: 0x01,
    COPY_DST: 0x08,
    UNIFORM: 0x40,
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
  let openErrorScopes = 0;

  const pushScope = (filter: 'out-of-memory' | 'validation') => {
    if (typeof device.pushErrorScope === 'function') {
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
    const uniformBytes = stride * GPU_MAX_BATCH_PASSES;
    const maxBufferBytes = Number(device.limits?.maxBufferSize) || 256 * 1024 * 1024;
    const maxTextureDim = Number(device.limits?.maxTextureDimension2D) || 8192;
    if (uniformBytes > maxBufferBytes || GPU_TARGET_SIZE > maxTextureDim) {
      return { gpuPassMs: 0, samples: [], measured: false };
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
    const pipeline = await device.createRenderPipelineAsync({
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
    });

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

    const uniformInit = new Float32Array(uniformBytes / 4);
    for (let slot = 0; slot < GPU_MAX_BATCH_PASSES; slot++) {
      const base = (slot * stride) / 4;
      uniformInit[base] = slot + 1;
      uniformInit[base + 1] = (slot % 7) * 0.37;
      uniformInit[base + 2] = 0;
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
    const setupValidation = await popScope();
    const setupOom = await popScope();
    if (setupValidation || setupOom) {
      return { gpuPassMs: 0, samples: [], measured: false };
    }

    const colorView = colorTexture.createView();
    const depthView = depthTexture.createView();

    const runBatch = async (passCount: number): Promise<number | null> => {
      if (!isVisible()) return null;
      const count = Math.max(1, Math.min(GPU_MAX_BATCH_PASSES, passCount));
      pushScope('validation');
      const encoder = device.createCommandEncoder({ label: 'Space.PerfBench.Encoder' });
      for (let i = 0; i < count; i++) {
        const pass = encoder.beginRenderPass({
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
        pass.setBindGroup(0, bindGroup, [i * stride]);
        pass.draw(6, GPU_QUAD_INSTANCES, 0, 0);
        pass.end();
      }
      // Force tile-based mobile GPUs to complete color output before synchronization.
      encoder.copyTextureToBuffer(
        { texture: colorTexture, origin: [GPU_TARGET_SIZE >> 1, GPU_TARGET_SIZE >> 1, 0] },
        { buffer: readbackBuffer, bytesPerRow: GPU_BYTES_PER_ROW_ALIGNMENT, rowsPerImage: 1 },
        [1, 1, 1],
      );
      const commandBuffer = encoder.finish();
      const startedAt = now();
      device.queue.submit([commandBuffer]);
      const validationPromise = popScope();
      if (typeof device.queue.onSubmittedWorkDone === 'function') {
        await device.queue.onSubmittedWorkDone();
      }
      if (typeof readbackBuffer.mapAsync === 'function') {
        await readbackBuffer.mapAsync(MapMode.READ);
        readbackBuffer.unmap?.();
      }
      const elapsedMs = now() - startedAt;
      const validationError = await validationPromise;
      if (validationError || !isVisible() || !Number.isFinite(elapsedMs) || elapsedMs <= 0) {
        return null;
      }
      return elapsedMs;
    };

    const benchStartedAt = now();
    // 1. Warm up pipeline and GPU clock frequency (not scored).
    const warmup = await runBatch(1);
    if (warmup === null) return { gpuPassMs: 0, samples: [], measured: false };
    await yieldToMain();

    // 2. Single-pass probe to pick an adaptive batch count that amortizes IPC
    //    overhead on fast GPUs while preventing stalls on weak GPUs.
    const probeMs = await runBatch(1);
    if (probeMs === null) return { gpuPassMs: 0, samples: [], measured: false };

    const batchPasses = probeMs >= GPU_SLOW_PROBE_MS
      ? 1
      : Math.max(2, Math.min(GPU_MAX_BATCH_PASSES, Math.round(GPU_TARGET_BATCH_MS / Math.max(0.4, probeMs))));
    const targetBatches = probeMs >= GPU_SLOW_PROBE_MS ? 2 : 3;

    const samples: number[] = [];
    if (batchPasses === 1) samples.push(probeMs);

    while (samples.length < targetBatches) {
      if (samples.length > 0 && now() - benchStartedAt >= GPU_MAX_TOTAL_MS) break;
      await yieldToMain();
      const batchMs = await runBatch(batchPasses);
      if (batchMs === null) return { gpuPassMs: 0, samples: [], measured: false };
      samples.push(batchMs / batchPasses);
    }

    if (samples.length === 0) {
      return { gpuPassMs: 0, samples: [], measured: false };
    }
    return { gpuPassMs: median(samples), samples, measured: true };
  } catch {
    return { gpuPassMs: 0, samples: [], measured: false };
  } finally {
    while (openErrorScopes > 0) {
      await popScope();
    }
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
  gpuMeasured: boolean;
  cpuTaskMs: number;
  durationMs: number;
  environment: BenchmarkEnvironment;
}): PerformanceBenchmarkMetrics {
  const targetPixels = computeEffectiveTargetPixels(input.environment);
  const pixelFactor = 0.35 + 0.65 * (targetPixels / REFERENCE_PIXELS);
  const cpuScore = scoreCpuTaskMs(input.cpuTaskMs);

  let viewportAdjustedGpuMs = 0;
  let score: number;
  if (input.gpuMeasured && input.gpuPassMs > 0) {
    viewportAdjustedGpuMs = input.gpuPassMs * pixelFactor;
    const gpuScore = scoreGpuPassMs(viewportAdjustedGpuMs);
    const weighted = gpuScore * 0.78 + cpuScore * 0.22;
    // Prevent a strong CPU from masking a slow GPU (or vice versa).
    score = clampScore(Math.min(weighted, gpuScore + 12, cpuScore + 22));
  } else {
    score = estimateFallbackScore(cpuScore, input.environment);
  }

  return {
    gpuPassMs: Number(input.gpuPassMs.toFixed(3)),
    targetPixels,
    viewportAdjustedGpuMs: Number(viewportAdjustedGpuMs.toFixed(3)),
    cpuTaskMs: Number(input.cpuTaskMs.toFixed(2)),
    durationMs: Math.round(Math.max(0, input.durationMs)),
    score,
    gpuMeasured: input.gpuMeasured,
  };
}

function capTier(tier: PerformanceTier, ceiling: PerformanceTier): PerformanceTier {
  return VALID_TIERS.indexOf(tier) > VALID_TIERS.indexOf(ceiling) ? ceiling : tier;
}

export function classifyPerformanceTier(
  metrics: Pick<PerformanceBenchmarkMetrics, 'score' | 'gpuMeasured'>,
  env: BenchmarkEnvironment,
): PerformanceTier {
  if (env.isFallbackAdapter || env.maxTextureSize < 2048) {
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

  if (!metrics.gpuMeasured) {
    tier = capTier(tier, 'medium');
  }
  if (env.deviceMemoryGiB !== null) {
    if (env.deviceMemoryGiB <= 2) tier = 'low';
    else if (env.deviceMemoryGiB <= 4 && env.deviceClass === 'mobile') tier = capTier(tier, 'medium');
  }
  return tier;
}

/**
 * Selects optimal default rendering parameters for both mobile and desktop
 * devices from the measured benchmark metrics and hardware constraints.
 */
export function selectGraphicsPreset(
  metrics: Pick<PerformanceBenchmarkMetrics, 'score' | 'targetPixels' | 'gpuMeasured'>,
  env: BenchmarkEnvironment,
): GraphicsPreset {
  const tier = classifyPerformanceTier(metrics, env);
  const cappedDpr = Math.max(0.5, Math.min(env.devicePixelRatio || 1, MAX_DEVICE_PIXEL_RATIO));
  const memoryTight = env.deviceMemoryGiB !== null && env.deviceMemoryGiB <= 4;

  if (env.deviceClass === 'mobile') {
    const mobilePresets: Record<PerformanceTier, Omit<GraphicsPreset, 'tier' | 'deviceClass'>> = {
      low: {
        lightingQuality: 'low',
        shadowsEnabled: false,
        resolutionScale: metrics.score < 22 && cappedDpr >= 1.5 ? '0.25' : '0.5',
        renderDistance: 4,
        particlesEnabled: false,
        distantSurfaceEnabled: true,
        distantSurfaceSettings: normalizeDistantSurfaceSettings({
          ...DEFAULT_DISTANT_SURFACE_SETTINGS,
          subdivisionSizePx2: 160,
          renderDistanceChunks: 1024,
          dataBudgetMiB: 64,
          geometryBudgetMiB: 48,
        }),
      },
      medium: {
        lightingQuality: 'medium',
        shadowsEnabled: false,
        resolutionScale: cappedDpr >= 1.5 ? '0.5' : '1',
        renderDistance: 6,
        particlesEnabled: true,
        distantSurfaceEnabled: true,
        distantSurfaceSettings: normalizeDistantSurfaceSettings({
          ...DEFAULT_DISTANT_SURFACE_SETTINGS,
          subdivisionSizePx2: 112,
          renderDistanceChunks: 1536,
          dataBudgetMiB: memoryTight ? 96 : 128,
          geometryBudgetMiB: 64,
        }),
      },
      high: {
        lightingQuality: 'medium',
        shadowsEnabled: true,
        resolutionScale: cappedDpr >= 1.5 ? '0.5' : '1',
        renderDistance: 7,
        particlesEnabled: true,
        distantSurfaceEnabled: true,
        distantSurfaceSettings: normalizeDistantSurfaceSettings({
          ...DEFAULT_DISTANT_SURFACE_SETTINGS,
          subdivisionSizePx2: 80,
          renderDistanceChunks: 2048,
          dataBudgetMiB: memoryTight ? 128 : 192,
          geometryBudgetMiB: 96,
        }),
      },
      ultra: {
        // High lighting + shadows keeps mobile tablets and flagship phones cool
        // and within mobile Safari/Chrome memory budgets while looking rich.
        lightingQuality: 'high',
        shadowsEnabled: true,
        resolutionScale: metrics.targetPixels > 2_600_000 && cappedDpr >= 1.5 ? '0.5' : '1',
        renderDistance: 8,
        particlesEnabled: true,
        distantSurfaceEnabled: true,
        distantSurfaceSettings: normalizeDistantSurfaceSettings({
          ...DEFAULT_DISTANT_SURFACE_SETTINGS,
          subdivisionSizePx2: 64,
          renderDistanceChunks: 2048,
          dataBudgetMiB: memoryTight ? 160 : 256,
          geometryBudgetMiB: 128,
        }),
      },
    };
    return { tier, deviceClass: 'mobile', ...mobilePresets[tier] };
  }

  const desktopPresets: Record<PerformanceTier, Omit<GraphicsPreset, 'tier' | 'deviceClass'>> = {
    low: {
      lightingQuality: 'low',
      shadowsEnabled: false,
      resolutionScale: metrics.score < 20 && cappedDpr >= 1.5 ? '0.25' : '0.5',
      renderDistance: 6,
      particlesEnabled: false,
      distantSurfaceEnabled: true,
      distantSurfaceSettings: normalizeDistantSurfaceSettings({
        ...DEFAULT_DISTANT_SURFACE_SETTINGS,
        subdivisionSizePx2: 128,
        renderDistanceChunks: 1024,
        dataBudgetMiB: 192,
        geometryBudgetMiB: 64,
      }),
    },
    medium: {
      lightingQuality: DEFAULT_LIGHTING_QUALITY,
      shadowsEnabled: false,
      resolutionScale: metrics.targetPixels > 3_000_000 && cappedDpr >= 1.5 && metrics.score < 48 ? '0.5' : '1',
      renderDistance: 8,
      particlesEnabled: true,
      distantSurfaceEnabled: true,
      distantSurfaceSettings: normalizeDistantSurfaceSettings({
        ...DEFAULT_DISTANT_SURFACE_SETTINGS,
        subdivisionSizePx2: 64,
        renderDistanceChunks: 2048,
        dataBudgetMiB: memoryTight ? 256 : 384,
        geometryBudgetMiB: 128,
      }),
    },
    high: {
      lightingQuality: 'high',
      shadowsEnabled: true,
      resolutionScale: '1',
      renderDistance: 10,
      particlesEnabled: true,
      distantSurfaceEnabled: true,
      distantSurfaceSettings: normalizeDistantSurfaceSettings({
        ...DEFAULT_DISTANT_SURFACE_SETTINGS,
        subdivisionSizePx2: 64,
        renderDistanceChunks: 2048,
        dataBudgetMiB: memoryTight ? 320 : 512,
        geometryBudgetMiB: 192,
      }),
    },
    ultra: {
      lightingQuality: 'ultra',
      shadowsEnabled: true,
      resolutionScale: '1',
      renderDistance: 12,
      particlesEnabled: true,
      distantSurfaceEnabled: true,
      distantSurfaceSettings: normalizeDistantSurfaceSettings({
        ...DEFAULT_DISTANT_SURFACE_SETTINGS,
        subdivisionSizePx2: 48,
        renderDistanceChunks: 2048,
        dataBudgetMiB: 512,
        geometryBudgetMiB: 256,
      }),
    },
  };
  return { tier, deviceClass: 'desktop', ...desktopPresets[tier] };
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
    if (!environment.isFallbackAdapter && options.gpuContext?.device) {
      const gpuResult = await measureWebGpuPerformance(options.gpuContext.device, {
        isVisible: options.isVisible,
        now,
        yieldToMain,
      });
      gpuPassMs = gpuResult.gpuPassMs;
      gpuMeasured = gpuResult.measured;
    }

    options.onProgress?.('cpu');
    await yieldToMain();
    const cpuResult = measureCpuPerformance(now);

    const metrics = computeBenchmarkMetrics({
      gpuPassMs,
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
