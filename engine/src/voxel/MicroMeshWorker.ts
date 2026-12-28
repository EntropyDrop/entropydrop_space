/// <reference lib="webworker" />

import { buildMicroMeshSnapshot, type MicroMeshRequest, type MicroMeshResult } from './MicroMeshSnapshot.ts';

const scope = self as unknown as DedicatedWorkerGlobalScope;
let linear: Float64Array | undefined;
scope.onmessage = (event: MessageEvent<MicroMeshRequest>) => {
  const request = event.data;
  try {
    if (request.linear) linear = request.linear;
    if (!linear) throw Error('Missing micro mesh color table');
    const mesh = buildMicroMeshSnapshot({ ...request, linear });
    const result: MicroMeshResult = { requestId: request.requestId, mesh };
    scope.postMessage(result, [mesh.positions.buffer]);
  } catch (error) {
    const result: MicroMeshResult = { requestId: request.requestId, error: String(error) };
    scope.postMessage(result);
  }
};
