export interface SpaceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  getBytes?(key: string): Uint8Array | null;
  setBytes?(key: string, value: Uint8Array): void;
  removeItem(key: string): void;
  /** Atomically commit related snapshots. A null value removes the key. */
  commit?(changes: ReadonlyMap<string, string | null>): void | Promise<void>;
  readonly degraded?: 'memory' | 'fallback';
  readonly recoveryKeys?: readonly string[];
  onWriteError?: (error: unknown) => void;
  /** Resolves after queued IndexedDB writes commit; rejects if any write failed. */
  whenIdle?(): Promise<void>;
}
