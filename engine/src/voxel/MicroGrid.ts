/** Canonical construction grid shared by editing, simulation and serialization. */
export const MICRO_DIVISIONS = 8;
export const MICRO_SIZE = 0.125;
export const MICRO_CELLS_PER_BLOCK = MICRO_DIVISIONS ** 3;
/** A 2 m mesh and collision partition bounds the cost of a single edit. */
export const MICRO_MESH_CHUNK_SIZE = 2 * MICRO_DIVISIONS;
