import type { World } from '@entropydrop/space-engine/voxel/World.ts';
import { createSpaceSurfaceSnapshotRemote } from '../bootstrap/SpaceSurfaceSnapshot.ts';
import { TERRAIN_GENERATOR_MATCHED } from '@entropydrop/space-engine/worldgen/MatchedTerrainSpec.ts';
import { offlineSurfacePlan, type OfflineSurfaceMode } from './OfflineSurfacePlan.ts';

/** Real volumetric snapshots, real streaming/LOD/disk-cache path, no server calls. */
export function startOfflineSurface(world: World, mode: OfflineSurfaceMode = 'bounded', boundedZones?: [number, number][]) {
  const matched = world.terrainGen.version === TERRAIN_GENERATOR_MATCHED;
  if (mode === 'repeat' && world.terrainGen.version >= 11 && world.terrainGen.version <= 13) mode = 'bounded';
  const plan = offlineSurfacePlan(mode, matched, boundedZones);
  const status = { generated: 0, total: plan.total, installed: 0, complete: false,
    mode, downloads: 0, passes: 0, fineZones: 0, error: '', progress: '', paused: false, polling: false };
  const installed = new Set<string>();
  const fineZones = new Set<string>();
  const payloads = new Map<string, Uint8Array>(), zones: any[] = [];
  const templates = new Map<number, Uint8Array>();
  const aliases = new Map<string, { size: number; x: number; z: number }>();
  let stopped = false;
  const worker = new Worker(new URL('./OfflineSurfaceWorker.ts', import.meta.url), { type: 'module' });
  const seed = world.terrainGen.seed, version = world.terrainGen.version;
  const root = `/__space_offline_surface__/${version}/${seed}/`;
  const remote = createSpaceSurfaceSnapshotRemote(location.origin, '', `${root}manifest`, seed, version,
    (async input => {
      const path = new URL(String(input)).pathname;
      if (path === `${root}manifest`) return Response.json({ schema_version: 7, samples_per_chunk_axis: 16,
        zone_size_chunks: 32, width_chunks: 1024, length_chunks: 128,
        complete: status.generated === 128, zones });
      const alias = aliases.get(path);
      const source = alias ? templates.get(alias.size) : payloads.get(path);
      if (!source) return new Response(null, { status: 404 });
      // Give the snapshot worker its own buffer. Building a Response from
      // an ArrayBuffer would copy each multi-MiB template again before the
      // reader sees it, adding a pause unrelated to the renderer.
      const bytes = source.slice();
      if (alias) {
        const view = new DataView(bytes.buffer);
        view.setUint16(8, alias.x, true); view.setUint16(10, alias.z, true);
      }
      status.downloads++;
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(bytes); controller.close(); },
      }));
    }) as typeof fetch);
  worker.onmessage = ({ data }) => {
    if (data.template) {
      for (const level of data.template) templates.set(level.size, level.bytes);
      return;
    }
    if (data.progress) { status.progress = data.progress; return; }
    if (data.error) { status.error = data.error; worker.terminate(); return; }
    if (data.complete) { worker.terminate(); return; }
    const entries = data.levels.map(({ size, bytes, digest, byteLength }: { size: number; bytes?: Uint8Array; digest: string; byteLength: number }) => {
      const url = `${root}${data.zoneX}/${data.zoneZ}/${size}`;
      if (bytes) payloads.set(url, bytes);
      else aliases.set(url, { size, x: data.zoneX, z: data.zoneZ });
      return { sample_size: size, digest, byte_length: bytes?.length ?? byteLength, url };
    });
    zones.push({ zone_x: data.zoneX, zone_z: data.zoneZ, revision: 1, source_terrain_revision: 0,
      ...entries[0], lods: entries.slice(1) });
    status.generated++;
  };
  worker.onerror = event => { status.error = event.message; worker.terminate(); };
  worker.postMessage({ seed, version, repeatWorld: plan.repeatWorld, zones: plan.zones });
  const poll = async () => {
    try {
      if (zones.length && !status.paused) {
        status.polling = true;
        await remote.loadAll(zone => {
          world.installSurfaceZone(zone);
          const key = `${zone.zoneX},${zone.zoneZ}`;
          installed.add(key);
          status.installed = installed.size;
          if (zone.sampleSize === 1) fineZones.add(key); else fineZones.delete(key);
          status.fineZones = fineZones.size;
        }, undefined, {
          streamVoxelBlobs: true,
          getZoneDemand: (x, z) => world.distantSurface.getZoneDemand(x, z),
          getDataBudgetBytes: () => world.getDistantSurfaceSettings().dataBudgetMiB * 1024 * 1024,
        });
        await world.finalizeSurfaceConnections(false);
        status.passes++;
        status.complete = status.generated === plan.total && installed.size === plan.total;
        status.error = '';
      }
    } catch (error) { status.error = String(error); }
    finally { status.polling = false; }
    if (!stopped) setTimeout(poll, 1000);
  };
  void poll();
  window.addEventListener('pagehide', () => { stopped = true; worker.terminate(); }, { once: true });
  return status;
}
