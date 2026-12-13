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
  if (!Object.hasOwn(scores, profile)) throw Error('Unknown graphics profile');
  const env = detectBenchmarkEnvironment(store.getSnapshot().sceneRenderer?.getPerformanceBenchmarkContext?.());
  const preset = selectGraphicsPreset({
    score: scores[profile as PerformanceTier], targetPixels: computeEffectiveTargetPixels(env), gpuMeasured: true,
  }, env);
  if (preset.tier !== profile) throw Error('The device cannot support the requested benchmark tier.');
  store.applyGraphicsPreset(preset, { persist: false, overwriteExisting: true });
  return { profile, preset };
}
