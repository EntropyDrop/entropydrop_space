import {
  computeEffectiveTargetPixels, detectBenchmarkEnvironment, selectGraphicsPreset,
  type BenchmarkStorageLike, type PerformanceTier,
} from '../engine/render/PerformanceBenchmark.ts';
import type { SpaceUiStore } from '../ui/react/store/SpaceUiStore.ts';

/** Reuse the first-entry path before terrain preload, isolated from the
 * developer's real settings. Forced presets compare workloads on one GPU. */
export async function applyBenchmarkProfile(store: SpaceUiStore, profile: string) {
  if (profile === 'auto') {
    const values = new Map<string, string>();
    const storage: BenchmarkStorageLike = {
      getItem: key => values.get(key) ?? null,
      setItem: (key, value) => { values.set(key, value); },
    };
    const result = await store.runGraphicsPerformanceBenchmark({ storage });
    if (!result?.metrics.gpuMeasured) throw Error('First entry did not measure the GPU.');
    const repeat = await store.runGraphicsPerformanceBenchmark({ storage });
    if (repeat !== null) throw Error('Calibration ran twice.');
    return { profile, ...result, repeatSkipped: true };
  }
  const scores: Record<PerformanceTier, number> = { low: 28, medium: 50, high: 70, ultra: 95 };
  const requestedTier = profile === 'ultra-rt' ? 'ultra' : profile;
  if (!Object.hasOwn(scores, requestedTier)) throw Error('Unknown graphics profile');
  const env = detectBenchmarkEnvironment(store.getSnapshot().sceneRenderer?.getPerformanceBenchmarkContext?.());
  const recommended = selectGraphicsPreset({
    score: scores[requestedTier as PerformanceTier], targetPixels: computeEffectiveTargetPixels(env), gpuMeasured: true,
  }, env);
  if (recommended.tier !== requestedTier) throw Error('The device cannot support the requested benchmark tier.');
  // Ray tracing is an explicit lighting option, never an automatic calibration result.
  const preset = profile === 'ultra-rt' ? { ...recommended, lightingQuality: 'ultra-rt' as const } : recommended;
  store.applyGraphicsPreset(preset, { persist: false, overwriteExisting: true });
  return { profile, preset };
}
