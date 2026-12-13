/** GPU time covered by render/compute passes. Count overlap once and omit
 * CPU submission gaps between GPU passes. */
export function coveredGpuMs(times: BigUint64Array): number | null {
  if (!times.length || times.length % 2) return null;
  const intervals: [bigint, bigint][] = [];
  for (let i = 0; i < times.length; i += 2) {
    if (times[i + 1] < times[i]) return null;
    intervals.push([times[i], times[i + 1]]);
  }
  intervals.sort((a,b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  let end = 0n, sum = 0n;
  for (const [a,b] of intervals) if (b > end) {
    sum += b - (a > end ? a : end);
    end = b;
  }
  return sum > 0n ? Number(sum) / 1e6 : null;
}

const QUERIES = 128;

/** One asynchronous readback in flight. Three r183 caches pass descriptors,
 * so restore the method and remove our writes before the next frame. */
export class GpuFrameSampler {
  private query?: GPUQuerySet;
  private resolve?: GPUBuffer;
  private read?: GPUBuffer;
  private pending = false;
  private failed = false;
  private latest: number | null = null;
  private generation = 0;
  private frame = 0;
  samples = 0;
  get available() { return !this.failed; }
  take() { const ms = this.latest; this.latest = null; return ms; }
  reset() { this.generation++; this.latest = null; this.frame = 0; }
  dispose() {
    this.reset(); this.failed = true;
    this.query?.destroy(); this.resolve?.destroy(); this.read?.destroy();
  }

  begin(backend: any): (() => void) | undefined {
    if (this.failed || this.pending || this.frame++ % 4 !== 0 || backend.trackTimestamp) return;
    const device: GPUDevice = backend.device;
    const original = backend.initTimestampQuery;
    const inherited = !Object.hasOwn(backend, 'initTimestampQuery');
    if (!device?.features?.has('timestamp-query') || typeof original !== 'function') {
      this.failed = true; return;
    }
    try {
      this.query ??= device.createQuerySet({ type: 'timestamp', count: QUERIES });
      this.resolve ??= device.createBuffer({ size: QUERIES * 8, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
      this.read ??= device.createBuffer({ size: QUERIES * 8, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    } catch { this.dispose(); return; }
    const query = this.query, resolve = this.resolve, read = this.read;
    const used = new Set<GPURenderPassDescriptor | GPUComputePassDescriptor>();
    let count = 0, overflow = false;
    backend.initTimestampQuery = function(type: string, uid: string | number, descriptor: GPURenderPassDescriptor | GPUComputePassDescriptor) {
      original.call(this, type, uid, descriptor);
      if (count >= QUERIES || (descriptor.timestampWrites && descriptor.timestampWrites.querySet !== query)) {
        overflow = true; return;
      }
      descriptor.timestampWrites = { querySet: query, beginningOfPassWriteIndex: count++, endOfPassWriteIndex: count++ };
      used.add(descriptor);
    };
    const generation = this.generation;
    return () => {
      if (inherited) delete backend.initTimestampQuery;
      else backend.initTimestampQuery = original;
      for (const descriptor of used) if (descriptor.timestampWrites?.querySet === query) delete descriptor.timestampWrites;
      if (!count || overflow) { this.dispose(); return; }
      try {
        const encoder = device.createCommandEncoder();
        encoder.resolveQuerySet(query, 0, count, resolve, 0);
        encoder.copyBufferToBuffer(resolve, 0, read, 0, count * 8);
        device.queue.submit([encoder.finish()]);
        this.pending = true;
        void read.mapAsync(GPUMapMode.READ, 0, count * 8).then(() => {
          if (generation === this.generation) {
            this.latest = coveredGpuMs(new BigUint64Array(read.getMappedRange(0, count * 8)));
            if (this.latest !== null) this.samples++;
          }
        }).catch(() => this.dispose()).finally(() => {
          if (read.mapState === 'mapped') read.unmap();
          this.pending = false;
        });
      } catch { this.dispose(); }
    };
  }
}
