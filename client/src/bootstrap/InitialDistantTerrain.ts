import type { World } from '@entropydrop/space-engine/voxel/World.ts';
import { SurfaceSnapshotUnavailableError } from './SpaceSurfaceSnapshot.ts';
import type { SpaceSurfaceSnapshotRemote, SurfaceStreamOptions, SurfaceStreamProgress } from './SpaceSurfaceSnapshot.ts';

interface InitialDistantTerrainOptions {
  remote: SpaceSurfaceSnapshotRemote | null;
  world: Pick<World, 'distantSurface' | 'installSurfaceZone' | 'removeSurfaceZone'
    | 'finalizeSurfaceConnections'>;
  getDataBudgetBytes?: () => number;
  drawFrame(): void;
  preparePipelines(): Promise<void>;
  waitForGpu(): Promise<void>;
  reportProgress?: (value: number, message: string) => void;
  /**
   * Overlap with another entry stage (the near AOI): manifests, cache reads
   * and downloads start at once, while loading frames, shader preparation and
   * progress messages wait for this promise. A rejection cancels the preload.
   */
  framesAfter?: Promise<unknown>;
  installMissingOverview?: () => void;
}

const INITIAL_DISTANT_OVERVIEW_TIMEOUT_MS = 15_000;

function nextLoadingFrame(): Promise<void> {
  return new Promise(resolve => {
    if (typeof requestAnimationFrame === 'function'
      && (typeof document === 'undefined' || document.visibilityState !== 'hidden')) {
      // Occluded windows can pause frames while still reporting visible.
      let settled = false;
      const finish = () => { if (!settled) { settled = true; clearTimeout(timer); resolve(); } };
      const timer = setTimeout(finish, 100);
      requestAnimationFrame(finish);
    } else {
      setTimeout(resolve, 16);
    }
  });
}

function formatBytes(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
    : `${(bytes / 1024).toFixed(1)} KiB`;
}

function describeDataProgress({ loadedZones, totalZones, details }: SurfaceStreamProgress): string {
  if (!details) return `Zones ready: ${loadedZones}/${totalZones}`;
  return `Zones ready: ${loadedZones}/${totalZones}`
    + `\nData (uncompressed): ${formatBytes(details.processedBytes)} / ${formatBytes(details.totalBytes)}`
    + `\nCache: ${details.cacheHits} files (${formatBytes(details.cacheBytes)})`
    + ` · Fetched: ${details.downloadedFiles} files (${formatBytes(details.downloadedBytes)} uncompressed)`
    + `\nReading cache: ${details.reading} · Downloading: ${details.downloading}`
    + ` · Verifying: ${details.verifying} · Preparing: ${details.preparing}`;
}

function describeProgress(progress: SurfaceStreamProgress): string {
  const { loadedZones, totalZones, details } = progress;
  if (!details) return `Loading distant terrain (${loadedZones}/${totalZones} zones)…`;
  if (details.phase === 'manifest') return 'Fetching distant terrain list…';
  if (details.phase === 'complete' || details.totalFiles === 0) {
    return `Checking distant terrain readiness (${loadedZones}/${totalZones} zones)…`;
  }
  const percent = Math.floor(details.completedFiles / details.totalFiles * 100);
  const files = ` (${details.completedFiles}/${details.totalFiles} files · ${percent}%)`;
  return `Loading distant terrain overview${files}…\n${describeDataProgress(progress)}`;
}

/** Prepare available overview coverage; the gameplay poll handles refinement. */
export async function preloadInitialDistantTerrain({
  remote, world, drawFrame, preparePipelines, waitForGpu, reportProgress, framesAfter, installMissingOverview, getDataBudgetBytes,
}: InitialDistantTerrainOptions): Promise<void> {
  if (!remote || !world.distantSurface.isEnabled()) return;
  // The overlapped stage owns the progress line until it finishes.
  let reporting = !framesAfter;
  if (reporting) reportProgress?.(94, 'Loading distant terrain overview…');
  // Establish camera demand before the first snapshot pass selects its mips.
  drawFrame();
  let prepared = false, stopped = false, failed = false;
  let failure: unknown;
  const startedAt = performance.now();
  let value = 94, message = 'Loading distant terrain overview…', lastReportAt = -Infinity;
  let lastDataSummary = '';
  let latestProgress: SurfaceStreamProgress | undefined;
  const report = (force = false) => {
    if (stopped || !reporting || (!force && performance.now() - lastReportAt < 150)) return;
    lastReportAt = performance.now();
    reportProgress?.(value, `${message}\nElapsed: ${Math.floor((lastReportAt - startedAt) / 1000)}s`);
  };
  const setStage = (nextValue: number, title: string) => {
    value = Math.max(value, nextValue);
    message = title + (lastDataSummary ? `\n${lastDataSummary}` : '');
    report(true);
  };
  const controller = new AbortController();
  const deadline = AbortSignal.timeout(INITIAL_DISTANT_OVERVIEW_TIMEOUT_MS);
  const options: SurfaceStreamOptions = {
    overviewOnly: true,
    getDataBudgetBytes,
    signal: AbortSignal.any([controller.signal, deadline]),
    getZoneDemand: (x, z) => world.distantSurface.getZoneDemand(x, z),
    onProgress: progress => {
      if (stopped) return;
      const { loadedZones, totalZones, details } = progress;
      const ratio = totalZones > 0 ? loadedZones / totalZones : 0;
      value = Math.max(value, 94 + Math.min(1, ratio) * 3);
      message = describeProgress(progress);
      if (details?.totalFiles && details.phase === 'overview') {
        lastDataSummary = describeDataProgress(progress);
      } else if (details && lastDataSummary) {
        message += `\n${lastDataSummary}`;
      }
      const phaseChanged = latestProgress?.details?.phase !== details?.phase;
      latestProgress = progress;
      report(phaseChanged);
    },
  };
  // Refresh elapsed time even while cache I/O, server retries or shaders wait.
  const progressTimer = setInterval(() => report(), 250);
  // Keep rendering while network and connection builders yield. Worker source
  // transfers and bounded GPU publication need these frames to make progress.
  void (async () => {
    let coverageComplete = false;
    try {
      const result = await remote.loadAll(
        zone => { if (!stopped) world.installSurfaceZone(zone); },
        (x, z) => { if (!stopped) world.removeSurfaceZone(x, z); },
        options,
      );
      coverageComplete = result.coverageComplete;
    } catch (error) {
      if (stopped) return;
      if (error !== deadline.reason && !(error instanceof SurfaceSnapshotUnavailableError)) throw error;
    }
    if (stopped) return;
    if (!coverageComplete && installMissingOverview) {
      setStage(value, 'Preparing a whole-world terrain overview…');
      installMissingOverview();
    }
    setStage(98, 'Preparing distant terrain for play…');
    await world.finalizeSurfaceConnections();
    prepared = true;
    setStage(98, 'Finishing distant terrain meshes and uploads…');
  })().catch(error => { failure = error; failed = true; });

  let settledFrames = 0;
  try {
    if (framesAfter) {
      await framesAfter;
      if (failed) throw failure;
      reporting = true;
      value = Math.max(value, 94);
      report(true);
    }
    while (true) {
      await nextLoadingFrame();
      if (failed) throw failure;
      drawFrame();
      if (world.distantSurface.preparationError) {
        throw new Error(world.distantSurface.preparationError);
      }
      settledFrames = prepared && !world.distantSurface.hasPendingWork ? settledFrames + 1 : 0;
      if (settledFrames < 2) continue;
      setStage(99, 'Preparing terrain shaders…');
      await preparePipelines();
      // Submit the restored spawn view after compilation and wait for it too.
      drawFrame();
      setStage(99, 'Finishing terrain rendering…');
      await waitForGpu();
      if (world.distantSurface.preparationError) {
        throw new Error(world.distantSurface.preparationError);
      }
      if (!world.distantSurface.hasPendingWork) return;
      setStage(99, 'Finishing distant terrain meshes and uploads…');
      settledFrames = 0;
    }
  } finally {
    stopped = true;
    controller.abort();
    clearInterval(progressTimer);
  }
}
