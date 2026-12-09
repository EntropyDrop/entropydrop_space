import { renderWGSL, hardwareClipWGSL, reductionWGSL, cullWGSL } from './shaders.mjs';

const WIDTH = 1024, HEIGHT = 512, MIPS = 10;
const CLEAR = [25, 48, 70];
const colorFormat = 'rgba8unorm', depthFormat = 'depth32float';
const read = async (name, format) => {
  const response = await fetch('/data/' + name);
  if (!response.ok) throw Error('Missing fixture ' + name);
  return format === 'json' ? response.json() : response.arrayBuffer();
};
const dot = (a, b) => a.reduce((sum, x, i) => sum + x * b[i], 0);
const subtract = (a, b) => a.map((x, i) => x - b[i]);
const norm = a => { const m = Math.hypot(...a); return a.map(x => x / m); };
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

function bend([x, y, z]) {
  const tube = 2048 / (2 * Math.PI), ring = 16384 / (2 * Math.PI);
  const theta = x * 2 * Math.PI / 16384, half = z * Math.PI / 2048;
  const c = Math.cos(half), s = Math.sin(half), r = 9 / 7;
  const denom = c * c + r * s * s, cp = (c * c - r * s * s) / denom, sp = 2 * Math.sqrt(r) * s * c / denom;
  const rho = tube + (y - 16) * (ring + tube * cp) / ring;
  const radial = ring + rho * cp;
  return [radial * Math.cos(theta), rho * sp, radial * Math.sin(theta)];
}

function cameraData(origin, from, to, curved, fov = 65) {
  const locate = p => curved ? bend(p.map((x, i) => x + origin[i])) : p;
  const eye = locate(from), target = locate(to);
  const upAtEye = subtract(locate([from[0], from[1] + 1, from[2]]), eye);
  const forward = norm(subtract(target, eye)), right = norm(cross(forward, upAtEye)), up = cross(right, forward);
  const fy = 1 / Math.tan(fov * Math.PI / 360), near = .05, far = 1500;
  return new Float32Array([...eye, 0, ...right, fy * HEIGHT / WIDTH, ...up, fy, ...forward, 0,
    ...origin, +curved, far / (far - near), -far * near / (far - near), 0, 0]);
}

const bufferBinding = (binding, visibility, type) => ({ binding, visibility, buffer: { type } });
const textureBinding = (binding, sampleType) => ({ binding, visibility: GPUShaderStage.COMPUTE, texture: { sampleType } });
const bind = (device, layout, resources) => device.createBindGroup({ layout,
  entries: resources.map((resource, binding) => ({ binding, resource })) });
const resource = buffer => ({ buffer });

function histogram(values) {
  const sorted = values.toSorted((a, b) => a - b);
  return { p50: sorted[Math.ceil(sorted.length / 2) - 1], p95: sorted[Math.ceil(sorted.length * .95) - 1], samples: values };
}

async function createLab(device, hardware, timestamp) {
  const VS = GPUShaderStage.VERTEX, CS = GPUShaderStage.COMPUTE;
  const tasks = new Map();
  const makeBuffer = (size, usage, data) => {
    if (size > device.limits.maxBufferSize || ((usage & GPUBufferUsage.STORAGE) && size > device.limits.maxStorageBufferBindingSize)) {
      throw Error('Fixture exceeds an adapter buffer limit');
    }
    const b = device.createBuffer({ size: Math.max(4, size), usage });
    if (data) device.queue.writeBuffer(b, 0, data);
    return b;
  };
  const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST, uniform = GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST;
  async function shader(label, code) {
    const module = device.createShaderModule({ label, code });
    const info = await module.getCompilationInfo();
    const errors = info.messages.filter(m => m.type === 'error');
    if (errors.length) throw Error(label + ': ' + errors.map(m => m.lineNum + ': ' + m.message).join('\n'));
    return module;
  }
  const module = await shader('terrain geometry', renderWGSL);
  const clip = hardware ? await shader('hardware clipping', hardwareClipWGSL) : null;
  const renderLayout = device.createBindGroupLayout({ entries: [
    bufferBinding(0, VS, 'read-only-storage'), bufferBinding(1, VS, 'uniform'), bufferBinding(2, VS, 'read-only-storage'),
  ] });
  const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [renderLayout] });
  async function renderPipeline(shader, entryPoint, fragment) {
    return device.createRenderPipelineAsync({ layout: pipelineLayout,
      vertex: { module: shader, entryPoint }, fragment: { module: shader, entryPoint: fragment, targets: [{ format: colorFormat }] },
      primitive: { topology: 'triangle-list' }, depthStencil: { format: depthFormat, depthWriteEnabled: true, depthCompare: 'less' } });
  }
  const [quad, discard, clipped, ...reduce] = await Promise.all([
    renderPipeline(module, 'quad', 'color'), renderPipeline(module, 'triangle', 'discardOutside'),
    clip ? renderPipeline(clip, 'clipped', 'clipColor') : Promise.resolve(null),
    ...[true, false].map(async first => {
      const layout = device.createBindGroupLayout({ entries: [textureBinding(0, first ? 'depth' : 'unfilterable-float'),
        { binding: 1, visibility: CS, storageTexture: { access: 'write-only', format: 'r32float' } }] });
      const reduce = await shader(first ? 'depth downsample' : 'mip downsample', reductionWGSL(first));
      return { layout, pipeline: await device.createComputePipelineAsync({
        layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }), compute: { module: reduce, entryPoint: 'reduce' },
      }) };
    }),
  ]);
  const cullLayout = device.createBindGroupLayout({ entries: [
    bufferBinding(0, CS, 'read-only-storage'), bufferBinding(1, CS, 'uniform'), bufferBinding(2, CS, 'storage'),
    bufferBinding(3, CS, 'storage'), textureBinding(4, 'unfilterable-float'), bufferBinding(5, CS, 'uniform'),
    bufferBinding(6, CS, 'storage'),
  ] });
  const cullPipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [cullLayout] });
  const cullingShader = await shader('terrain culling', cullWGSL);
  const [classify, gather] = await Promise.all(['classify', 'gather'].map(entryPoint =>
    device.createComputePipelineAsync({ layout: cullPipelineLayout, compute: { module: cullingShader, entryPoint } })));
  const camera = makeBuffer(96, uniform);
  const index = makeBuffer(12, GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST, new Uint16Array([0, 1, 3, 0, 3, 2]));
  const color = device.createTexture({ size: [WIDTH, HEIGHT], format: colorFormat,
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
  const depth = device.createTexture({ size: [WIDTH, HEIGHT], format: depthFormat,
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC });
  const pyramid = device.createTexture({ size: [WIDTH / 2, HEIGHT / 2], mipLevelCount: MIPS, format: 'r32float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING });
  const mips = Array.from({ length: MIPS }, (_, i) => pyramid.createView({ baseMipLevel: i, mipLevelCount: 1 }));
  const depthView = depth.createView(), colorView = color.createView();
  const reductions = mips.map((target, i) => {
    const { layout, pipeline } = reduce[+(i !== 0)];
    return { pipeline, group: bind(device, layout, [i === 0 ? depthView : mips[i - 1], target]),
      x: Math.ceil(Math.max(1, WIDTH >> (i + 1)) / 8), y: Math.ceil(Math.max(1, HEIGHT >> (i + 1)) / 8) };
  });
  const query = timestamp ? device.createQuerySet({ type: 'timestamp', count: 2 }) : null;
  const queryResolve = query ? makeBuffer(16, GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC) : null;
  const queryRead = query ? makeBuffer(16, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ) : null;
  const pixelRead = makeBuffer(WIDTH * HEIGHT * 8 + 16, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
  const frustumMode = makeBuffer(16, uniform, new Uint32Array(4)), hizMode = makeBuffer(16, uniform, new Uint32Array([1, 0, 0, 0]));

  function addScene(meta, data) {
    const faces = makeBuffer(data.byteLength, storage, data);
    const directList = makeBuffer(meta.count * 4, storage);
    const visibleList = makeBuffer(meta.count * 4, storage);
    const bounds = makeBuffer(48 * meta.clusters.length, storage);
    const surviving = makeBuffer(4 * meta.clusters.length, storage);
    const args = makeBuffer(20, storage | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_SRC, new Uint32Array([6, 0, 0, 0, 0]));
    const direct = bind(device, renderLayout, [faces, camera, directList].map(resource));
    const indirect = bind(device, renderLayout, [faces, camera, visibleList].map(resource));
    const groups = Object.fromEntries(Object.entries({ frustum: frustumMode, hiz: hizMode }).map(([key, mode]) =>
      [key, bind(device, cullLayout, [...[bounds, camera, visibleList, args].map(resource), pyramid.createView(),
        resource(mode), resource(surviving)])]));
    tasks.set(meta.name, { ...meta, args, directList, bounds, direct, indirect, groups,
      seedFaces: 0, faces: meta.count });
  }

  function prepare(name, from, to, curved, seedCount, fov, include = () => true) {
    const s = tasks.get(name), data = cameraData(s.origin, from, to, curved, fov);
    device.queue.writeBuffer(camera, 0, data);
    const eye = [...data.subarray(0, 3)], forward = [...data.subarray(12, 15)];
    const boxes = s.clusters.map(c => curved ? c.bent : c.flat);
    const close = boxes.map((bound, i) => {
      const center = bound.slice(0, 3).map((x, a) => (x + bound[a + 3]) / 2);
      const delta = subtract(center, eye);
      const d = dot(delta, forward);
      const radius = Math.hypot(...subtract(bound.slice(3), bound.slice(0, 3))) / 2;
      return { i, d: d < -radius ? Infinity : Math.max(0, Math.hypot(...delta) - radius * .6) };
    }).sort((a, b) => a.d - b.d);
    const seeds = new Set(close.slice(0, seedCount).filter(c => Number.isFinite(c.d)).map(c => c.i));
    const order = [...seeds, ...s.clusters.keys()].filter((v, i) => (i < seeds.size || !seeds.has(v)) && include(s.clusters[v]));
    const all = new Uint32Array(s.faces), dataBox = new ArrayBuffer(48 * s.clusters.length);
    const floats = new Float32Array(dataBox), integers = new Uint32Array(dataBox);
    let p = 0;
    s.seedFaces = 0;
    for (const i of order) {
      const { first, count } = s.clusters[i];
      for (let j = 0; j < count; j++) all[p++] = first + j;
      if (seeds.has(i)) s.seedFaces += count;
      floats.set(boxes[i].slice(0, 3), i * 12);
      floats.set(boxes[i].slice(3), i * 12 + 4);
      integers.set([first, count, +seeds.has(i), 0], i * 12 + 8);
    }
    device.queue.writeBuffer(s.directList, 0, all);
    device.queue.writeBuffer(s.bounds, 0, dataBox);
    s.drawFaces = p;
    return s;
  }

  function pass(encoder, clear, timing) {
    return encoder.beginRenderPass({
      colorAttachments: [{ view: colorView, clearValue: { r: CLEAR[0] / 255, g: CLEAR[1] / 255,
        b: CLEAR[2] / 255, a: 1 }, loadOp: clear ? 'clear' : 'load', storeOp: 'store' }],
      depthStencilAttachment: { view: depthView, depthClearValue: 1, depthLoadOp: clear ? 'clear' : 'load', depthStoreOp: 'store' },
      timestampWrites: query && (timing.start || timing.end) ? { querySet: query,
        ...(timing.start ? { beginningOfPassWriteIndex: 0 } : {}), ...(timing.end ? { endOfPassWriteIndex: 1 } : {}) } : undefined,
    });
  }
  function encode(encoder, s, mode, timing = {}) {
    if (mode === 'frustum' || mode === 'hiz') {
      const occluders = pass(encoder, true, { start: timing.start });
      occluders.setPipeline(quad); occluders.setIndexBuffer(index, 'uint16'); occluders.setBindGroup(0, s.direct);
      occluders.drawIndexed(6, s.seedFaces);
      occluders.end();
      const compute = encoder.beginComputePass();
      if (mode === 'hiz') for (const { pipeline, group, x, y } of reductions) {
        compute.setPipeline(pipeline); compute.setBindGroup(0, group); compute.dispatchWorkgroups(x, y);
      }
      compute.setPipeline(classify); compute.setBindGroup(0, s.groups[mode]);
      compute.dispatchWorkgroups(Math.ceil(s.clusters.length / 64));
      compute.setPipeline(gather); compute.dispatchWorkgroups(s.clusters.length);
      compute.end();
      const remaining = pass(encoder, false, { end: timing.end });
      remaining.setPipeline(quad); remaining.setIndexBuffer(index, 'uint16'); remaining.setBindGroup(0, s.indirect);
      remaining.drawIndexedIndirect(s.args, 0);
      remaining.end();
      return;
    }
    const target = pass(encoder, mode !== 'overlay', timing);
    target.setBindGroup(0, s.direct);
    if (mode === 'discard' || mode === 'hardware') {
      target.setPipeline(mode === 'hardware' ? clipped : discard);
      target.draw(3, s.drawFaces);
    } else {
      target.setPipeline(quad); target.setIndexBuffer(index, 'uint16');
      target.drawIndexed(6, s.drawFaces);
    }
    target.end();
  }

  async function capture(s, mode, overlays = []) {
    device.pushErrorScope('validation');
    const encoder = device.createCommandEncoder();
    encode(encoder, s, mode);
    for (const overlay of overlays) encode(encoder, overlay, 'overlay');
    const layout = { buffer: pixelRead, bytesPerRow: WIDTH * 4, rowsPerImage: HEIGHT };
    encoder.copyTextureToBuffer({ texture: color }, layout, [WIDTH, HEIGHT]);
    encoder.copyTextureToBuffer({ texture: depth, aspect: 'depth-only' },
      { ...layout, offset: WIDTH * HEIGHT * 4 }, [WIDTH, HEIGHT]);
    if (mode === 'frustum' || mode === 'hiz') encoder.copyBufferToBuffer(s.args, 4, pixelRead, WIDTH * HEIGHT * 8, 4);
    device.queue.submit([encoder.finish()]);
    const error = await device.popErrorScope();
    if (error) throw Error(error.message);
    await pixelRead.mapAsync(GPUMapMode.READ);
    const copy = pixelRead.getMappedRange().slice(0);
    pixelRead.unmap();
    return { pixels: new Uint8ClampedArray(copy, 0, WIDTH * HEIGHT * 4),
      depths: new Float32Array(copy, WIDTH * HEIGHT * 4, WIDTH * HEIGHT),
      submitted: mode === 'frustum' || mode === 'hiz' ? new Uint32Array(copy, WIDTH * HEIGHT * 8, 1)[0] + s.seedFaces
        : s.drawFaces + overlays.reduce((sum, overlay) => sum + overlay.drawFaces, 0) };
  }

  async function time(s, mode, frames, overlays) {
    const encoder = device.createCommandEncoder();
    for (let i = 0; i < frames; i++) {
      encode(encoder, s, mode, { start: i === 0, end: !overlays.length && i === frames - 1 });
      for (const [j, overlay] of overlays.entries()) encode(encoder, overlay, 'overlay',
        { end: i === frames - 1 && j === overlays.length - 1 });
    }
    if (query) {
      encoder.resolveQuerySet(query, 0, 2, queryResolve, 0);
      encoder.copyBufferToBuffer(queryResolve, 0, queryRead, 0, 16);
    }
    const start = performance.now();
    device.queue.submit([encoder.finish()]);
    if (!query) { await device.queue.onSubmittedWorkDone(); return (performance.now() - start) / frames; }
    await queryRead.mapAsync(GPUMapMode.READ);
    const [first, last] = new BigUint64Array(queryRead.getMappedRange());
    queryRead.unmap();
    if (last <= first) throw Error('Non-positive GPU timestamp interval');
    return Number(last - first) / 1e6 / frames;
  }
  async function timings(s, modes, stacks = {}) {
    const recorded = Object.fromEntries(modes.map(m => [m, []]));
    for (let round = -3; round < 13; round++) {
      const order = Array.from(modes);
      if (round % 2) order.reverse();
      order.push(...Array.from(order).reverse());
      for (const mode of order) {
        const value = await time(s, stacks[mode] ? 'reference' : mode, 12, stacks[mode] ?? []);
        if (round >= 0) recorded[mode].push(value);
      }
    }
    return Object.fromEntries(Object.entries(recorded).map(([name, values]) => [name, histogram(values)]));
  }
  return { addScene, prepare, capture, timings };
}

function png(pixels) {
  const canvas = document.createElement('canvas');
  canvas.width = WIDTH; canvas.height = HEIGHT;
  canvas.getContext('2d').putImageData(new ImageData(pixels, WIDTH, HEIGHT), 0, 0);
  return canvas.toDataURL('image/png').split(',')[1];
}

function differences(a, b) {
  let changedPixels = 0, changedOverTwo = 0, missing = 0, added = 0, depthChanged = 0, depthOverEpsilon = 0, foreground = 0;
  for (let i = 0; i < a.depths.length; i++) {
    const pixel = i * 4;
    const rgb = Math.max(Math.abs(a.pixels[pixel] - b.pixels[pixel]),
      Math.abs(a.pixels[pixel + 1] - b.pixels[pixel + 1]), Math.abs(a.pixels[pixel + 2] - b.pixels[pixel + 2]));
    changedPixels += +(rgb > 0); changedOverTwo += +(rgb > 2);
    foreground += +(a.depths[i] !== 1);
    missing += +(a.depths[i] !== 1 && b.depths[i] === 1);
    added += +(a.depths[i] === 1 && b.depths[i] !== 1);
    depthChanged += +(a.depths[i] !== b.depths[i]);
    depthOverEpsilon += +(Math.abs(a.depths[i] - b.depths[i]) > 0.00001);
  }
  return { changedPixels, changedOverTwo, missing, added, depthChanged, depthOverEpsilon, foreground, submitted: b.submitted };
}

function landmarks(ground, candidate, truth) {
  let missingSkyline = 0, restored = 0, falseSkyline = 0, candidateOcclusion = 0;
  for (let i = 0; i < ground.depths.length; i++) {
    if (ground.depths[i] !== 1) continue;
    if (truth.depths[i] !== 1) { missingSkyline++; restored += +(candidate.depths[i] !== 1); }
    else falseSkyline += +(candidate.depths[i] !== 1);
  }
  for (let i = 0; i < ground.depths.length; i++) {
    candidateOcclusion += +(ground.depths[i] !== 1 && candidate.depths[i] < ground.depths[i] - .00001);
  }
  return { missingSkyline, restored, recall: restored / missingSkyline, falseSkyline,
    precision: restored / (restored + falseSkyline), candidateOcclusion };
}

export async function run(emit = () => {}) {
  const adapter = await navigator.gpu?.requestAdapter();
  if (!adapter) throw Error('No WebGPU adapter on this browser');
  const hardware = adapter.features.has('clip-distances'), timestamp = adapter.features.has('timestamp-query');
  const device = await adapter.requestDevice({ requiredFeatures: [
    ...(hardware ? ['clip-distances'] : []), ...(timestamp ? ['timestamp-query'] : []),
  ] });
  const errors = [];
  device.addEventListener('uncapturederror', e => errors.push(e.error.message));
  void device.lost.then(info => { if (info.reason !== 'destroyed') errors.push(info.message || 'Device lost'); });
  device.pushErrorScope('validation');
  const lab = await createLab(device, hardware, timestamp);
  const meta = await read('scenes.json', 'json');
  for (const scene of [meta.sky.reference, meta.sky.ground, meta.sky.landmark4, meta.sky.landmark8, meta.copper, meta.aether]) {
    lab.addScene(scene, await read(scene.name + '.bin'));
  }
  lab.addScene({ ...meta.sky.reference, name: 'sky-near' }, await read('sky-reference.bin'));
  const setup = await device.popErrorScope();
  if (setup) throw Error(setup.message);
  const images = {}, sky = [], geometry = [];
  const skyViews = [
    { name: 'spawn-east', from: [128, 52, 128], to: [460, 84, 393] },
    { name: 'spawn-north', from: [128, 45, 128], to: [132, 65, 35] },
    { name: 'arriving', from: [264, 66, 308], to: [472, 86, 409] },
  ];
  for (const view of skyViews) {
    const settings = [view.from, view.to, true, 0, 70];
    const ground = lab.prepare('sky-ground', ...settings);
    const nearCluster = ({ flat: [x0, , z0, x1, , z1] }) => {
      const [x, , z] = view.from;
      return Math.hypot(Math.max(x0 - x, 0, x - x1), Math.max(z0 - z, 0, z - z1)) < 48;
    };
    const near = lab.prepare('sky-near', ...settings, nearCluster);
    const four = lab.prepare('sky-landmarks-4', ...settings, cluster => !nearCluster(cluster));
    const eight = lab.prepare('sky-landmarks-8', ...settings, cluster => !nearCluster(cluster));
    const truth = lab.prepare('sky-reference', ...settings);
    const a = await lab.capture(ground, 'reference', [near]);
    const b = await lab.capture(ground, 'reference', [near, four]);
    const d = await lab.capture(ground, 'reference', [near, eight]);
    const c = await lab.capture(truth, 'reference');
    const stacks = { reference: [near], landmark4: [near, four], landmark8: [near, eight] };
    sky.push({ name: view.name, landmark4: landmarks(a, b, c), landmark8: landmarks(a, d, c),
      timing: await lab.timings(ground, Object.keys(stacks), stacks) });
    images['sky-' + view.name + '-ground'] = png(a.pixels);
    images['sky-' + view.name + '-landmarks-4'] = png(b.pixels);
    images['sky-' + view.name + '-landmarks-8'] = png(d.pixels);
    images['sky-' + view.name + '-reference'] = png(c.pixels);
    await emit('Skyweave ' + view.name);
  }
  const views = [
    { name: 'copper-street', scene: 'copper', from: [264, 2.67, 264], to: [264, 16, 150] },
    { name: 'copper-enclosed', scene: 'copper', from: [258, 38, 275], to: [261, 41, 142] },
    { name: 'copper-street-turn', scene: 'copper', from: [273, 40, 262], to: [420, 48, 264] },
    { name: 'copper-roofs', scene: 'copper', from: [238, 96, 240], to: [376, 69, 356] },
    { name: 'aether-across-seam', scene: 'aether-seam', from: [100, 116, 108], to: [199, 78, 198] },
    { name: 'aether-seam-turn', scene: 'aether-seam', from: [138, 105, 146], to: [30, 75, 130] },
  ];
  const variants = ['reference', 'discard', ...(hardware ? ['hardware'] : []), 'frustum', 'hiz'];
  for (const view of views) for (const curved of [false, true]) {
    const caseName = view.name + (curved ? '-torus' : '-flat');
    const s = lab.prepare(view.scene, view.from, view.to, curved, 12, 65);
    const a = await lab.capture(s, 'reference');
    if (!a.depths.some(depth => depth < 1)) throw Error('Empty terrain fixture: ' + caseName);
    const variantsResult = {};
    for (const mode of variants.slice(1)) {
      const b = await lab.capture(s, mode);
      variantsResult[mode] = differences(a, b);
      if (view.name.endsWith('street') || view.name === 'aether-across-seam') images[caseName + '-' + mode] = png(b.pixels);
    }
    if (view.name.endsWith('street') || view.name === 'aether-across-seam') images[caseName + '-reference'] = png(a.pixels);
    geometry.push({ caseName, view, curved, faces: s.faces, seedFaces: s.seedFaces, results: variantsResult,
      timing: await lab.timings(s, variants) });
    await emit(caseName);
  }
  const moving = [];
  for (const scene of ['copper', 'aether-seam']) for (let i = 0; i <= 12; i++) {
    const t = i / 12;
    const from = scene === 'copper' ? [259 + 12 * t, 9 + 7 * t, 264 + 18 * t] : [98 + 78 * t, 122 - 15 * t, 104 + 57 * t];
    const to = scene === 'copper' ? [230 + 188 * t, 18 + 26 * t, 150 + t * 240]
      : [195 - 118 * t, 70, 199 - 76 * t];
    // Change which bricks are resident halfway through the path. Use the
    // same newly available set for the reference and current-frame depth.
    const available = cluster => i >= 6 || cluster.first % 3 !== 0;
    const fixture = lab.prepare(scene, from, to, true, 12, 65, available);
    const reference = await lab.capture(fixture, 'reference');
    const compared = await lab.capture(fixture, 'hiz');
    moving.push({ scene, step: i, ...differences(reference, compared) });
  }
  await emit('26 moving and residency probes');
  if (errors.length) throw Error(errors.join('\n'));
  device.destroy();
  return { hardwareClip: hardware, clock: timestamp ? 'GPU timestamps' : 'submitted-and-completed wall clock',
    width: WIDTH, height: HEIGHT, adapter: { vendor: adapter.info.vendor, architecture: adapter.info.architecture },
    sky, geometry, moving, fixtures: { sky: Object.fromEntries(Object.entries(meta.sky).map(([key, value]) =>
      [key, typeof value === 'object' ? { count: value.count, bytes: value.bytes, gzip: value.gzip } : value])) }, images };
}
