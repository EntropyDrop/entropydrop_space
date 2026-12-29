/** Reuse exact geometry intersections only after validating every previously
 * read cell, including empty cells and face neighbours. This deliberately avoids
 * relying on incomplete edit/publication revision signals. */
export class BentRayCache<Value, Result> {
  readonly stats = { hits: 0, misses: 0 };
  private key: number[] = [];
  private coordinates: number[] = [];
  private values: Value[] = [];
  private valid = false;
  private result!: Result;
  private epoch: number | undefined;
  private samples?: RaySamples<Value>;

  beginSamples() {
    if (this.samples) return this.samples.reset();
    return this.samples = new RaySamples<Value>();
  }

  /**
   * `epoch`, when given, must change whenever anything `read` can observe
   * changes. An unchanged epoch reuses the result without re-reading cells.
   */
  run(key: readonly number[], read: (x: number, y: number, z: number) => Value,
    compute: (read: (x: number, y: number, z: number) => Value) => Result,
    clone: (result: Result) => Result, epoch?: number): Result {
    const sameRay = key.length === this.key.length && key.every((v, i) => v === this.key[i]);
    if (sameRay && this.valid && epoch !== undefined && epoch === this.epoch) {
      this.stats.hits++; return clone(this.result);
    }
    // Moving rays use the original path without recording thousands of cells.
    // Admit a ray only after it repeats; still evaluate the first two queries.
    if (!sameRay) {
      this.key = key.slice(); this.valid = false; this.stats.misses++;
      return compute(read);
    }
    let unchanged = this.valid;
    if (unchanged) for (let i = 0; i < this.values.length; i++) {
      const at = i * 3;
      if (read(this.coordinates[at], this.coordinates[at + 1], this.coordinates[at + 2]) !== this.values[i]) {
        unchanged = false; break;
      }
    }
    if (unchanged) { this.stats.hits++; this.epoch = epoch; return clone(this.result); }
    this.stats.misses++; this.valid = false;
    this.coordinates.length = this.values.length = 0;
    const result = compute((x, y, z) => {
      const value = read(x, y, z);
      this.coordinates.push(x, y, z); this.values.push(value); return value;
    });
    this.key = key.slice(); this.result = clone(result); this.valid = true; this.epoch = epoch;
    return result;
  }
}

/** Temporary numeric voxel lookups for a single aim ray. A moving ray
 * typically touches hundreds of empty cells at adjacent heights. Reuse
 * the table, never the contents, with a Map for dense or long rays. */
export class RaySamples<T> {
  private readonly keys = new Float64Array(4096).fill(-1);
  private readonly values: (T | undefined)[] = new Array(4096);
  private readonly used = new Uint16Array(this.keys.length);
  private count = 0;
  private overflow?: Map<number, T>;

  reset() {
    // Wrapped voxel IDs are non-negative, including the halo (y=-1).
    // A full Array.fill can replace the backing store on V8. Clear the
    // slots this ray touched, including references and cached misses.
    while (this.count) {
      const i = this.used[--this.count];
      this.keys[i] = -1;
      this.values[i] = undefined;
    }
    if (this.overflow?.size) this.overflow.clear();
    return this;
  }

  private slot(key: number) {
    // Fold the high bits of the wrapped cell index into the bucket.
    let i = Math.imul(key ^ Math.floor(key / 4294967296), 0x9e3779b1) >>> 20;
    for (let n = 0; n < 8; n++, i = (i + 1) & 4095) {
      if (this.keys[i] === key || this.keys[i] === -1) return i;
    }
    return -1;
  }

  has(key: number) {
    const i = this.slot(key);
    return i >= 0 ? this.keys[i] === key : !!this.overflow?.has(key);
  }

  get(key: number) {
    const i = this.slot(key);
    return i < 0 ? this.overflow?.get(key) : this.keys[i] === key ? this.values[i] : undefined;
  }

  set(key: number, value: T) {
    const i = this.slot(key);
    if (i < 0) (this.overflow ??= new Map()).set(key, value);
    else {
      if (this.keys[i] === -1) this.used[this.count++] = i;
      this.keys[i] = key;
      this.values[i] = value;
    }
  }
}
