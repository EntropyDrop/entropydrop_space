export const cameraWGSL = /* wgsl */ `
struct Camera {
  eye: vec4f, right: vec4f, up: vec4f, forward: vec4f, origin: vec4f, depth: vec4f,
};
fn bend(p: vec3f) -> vec3f {
  let r = 2607.5945876;
  let tube = 325.9493235;
  let theta = p.x * (6.283185307 / 16384.0);
  let half = p.z * (3.141592654 / 2048.0);
  let s = sin(half); let c = cos(half);
  let ratio = 9.0 / 7.0;
  let denom = c * c + ratio * s * s;
  let cp = (c * c - ratio * s * s) / denom;
  let sp = 2.0 * sqrt(ratio) * s * c / denom;
  let local = (r + tube * cp) / r;
  let rho = tube + (p.y - 16.0) * local;
  let radial = r + rho * cp;
  return vec3f(radial * cos(theta), rho * sp, radial * sin(theta));
}
fn project(p: vec3f, cam: Camera) -> vec4f {
  let delta = p - cam.eye.xyz;
  let d = dot(delta, cam.forward.xyz);
  return vec4f(dot(delta, cam.right.xyz) * cam.right.w, dot(delta, cam.up.xyz) * cam.up.w,
    d * cam.depth.x + cam.depth.y, d);
}
`;

export const renderWGSL = /* wgsl */ `
${cameraWGSL}
@group(0) @binding(0) var<storage, read> faces: array<vec4u>;
@group(0) @binding(1) var<uniform> camera: Camera;
@group(0) @binding(2) var<storage, read> selected: array<u32>;
struct Face { p: vec3f, u: vec3f, v: vec3f, color: vec3f };
fn faceOf(i: u32) -> Face {
  let rec = faces[selected[i]];
  let dir = (rec.z >> 16u) & 255u;
  let axis = dir >> 1u;
  let u = (axis + 1u) % 3u;
  let v = (axis + 2u) % 3u;
  var result: Face;
  result.p = vec3f(f32(rec.x & 65535u), f32(rec.x >> 16u), f32(rec.y & 65535u)) * 0.125;
  result.u = vec3f(); result.v = vec3f();
  result.u[u] = f32(rec.y >> 16u) * 0.125;
  result.v[v] = f32(rec.z & 65535u) * 0.125;
  let rgb = vec3f(f32(rec.w & 255u), f32((rec.w >> 8u) & 255u), f32((rec.w >> 16u) & 255u)) / 255.0;
  let shades = array<f32, 6>(0.78, 0.86, 0.63, 1.0, 0.74, 0.89);
  result.color = rgb * shades[dir];
  return result;
}
fn projectFace(p: vec3f) -> vec4f {
  if (camera.origin.w != 0.0) {
    return project(bend(p + camera.origin.xyz), camera);
  }
  return project(p, camera);
}
struct Out {
  @builtin(position) p: vec4f, @location(0) @interpolate(flat) color: vec3f,
};
@vertex fn quad(@builtin(vertex_index) vi: u32, @builtin(instance_index) face: u32) -> Out {
  let f = faceOf(face);
  let p = projectFace(f.p + f.u * f32(vi & 1u) + f.v * f32((vi >> 1u) & 1u));
  return Out(p, f.color);
}
@fragment fn color(in: Out) -> @location(0) vec4f { return vec4f(in.color, 1.0); }

struct TriangleOut {
  @builtin(position) p: vec4f, @location(0) @interpolate(flat) color: vec3f, @location(1) uv: vec2f,
};
fn trianglePosition(f: Face, vertex: u32) -> vec4f {
  let anchor = projectFace(f.p);
  // Extrapolate in homogeneous clip space from the three original corners.
  // The fourth corner only agrees for a planar face.
  if (vertex == 0u) { return anchor; }
  let endpoint = projectFace(f.p + select(f.u, f.v, vertex == 2u));
  return anchor + (endpoint - anchor) * 2.0;
}
@vertex fn triangle(@builtin(vertex_index) vi: u32, @builtin(instance_index) face: u32) -> TriangleOut {
  let uv = array<vec2f, 3>(vec2f(0.0), vec2f(2.0, 0.0), vec2f(0.0, 2.0))[vi];
  let f = faceOf(face);
  return TriangleOut(trianglePosition(f, vi), f.color, uv);
}
@fragment fn discardOutside(in: TriangleOut) -> @location(0) vec4f {
  if (any(in.uv > vec2f(1.0))) { discard; }
  return vec4f(in.color, 1.0);
}
`;

export const hardwareClipWGSL = /* wgsl */ `
enable clip_distances;
${renderWGSL}
struct ClipOut {
  @builtin(position) p: vec4f, @location(0) @interpolate(flat) color: vec3f,
  @builtin(clip_distances) distances: array<f32, 2>,
};
@vertex fn clipped(@builtin(vertex_index) vi: u32, @builtin(instance_index) face: u32) -> ClipOut {
  let uv = array<vec2f, 3>(vec2f(0.0), vec2f(2.0, 0.0), vec2f(0.0, 2.0))[vi];
  let f = faceOf(face);
  return ClipOut(trianglePosition(f, vi), f.color, array<f32, 2>(1.0 - uv.x, 1.0 - uv.y));
}
@fragment fn clipColor(@location(0) @interpolate(flat) color: vec3f) -> @location(0) vec4f {
  return vec4f(color, 1.0);
}
`;

export function reductionWGSL(first) {
  return /* wgsl */ `
@group(0) @binding(0) var source: ${first ? 'texture_depth_2d' : 'texture_2d<f32>'};
@group(0) @binding(1) var destination: texture_storage_2d<r32float, write>;
fn readDepth(p: vec2i) -> f32 { return textureLoad(source, p, 0)${first ? '' : '.x'}; }
@compute @workgroup_size(8, 8)
fn reduce(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= textureDimensions(destination))) { return; }
  let end = vec2i(textureDimensions(source)) - 1;
  let base = vec2i(id.xy) * 2;
  let a = readDepth(min(base, end));
  let b = readDepth(min(base + vec2i(1, 0), end));
  let c = readDepth(min(base + vec2i(0, 1), end));
  let d = readDepth(min(base + vec2i(1, 1), end));
  textureStore(destination, vec2i(id.xy), vec4f(max(max(a, b), max(c, d))));
}
`;
}

export const cullWGSL = /* wgsl */ `
${cameraWGSL}
struct Bounds { lo: vec4f, hi: vec4f, range: vec4u };
struct Args { indices: u32, count: u32, first: u32, base: i32, instance: u32 };
@group(0) @binding(0) var<storage, read> boxes: array<Bounds>;
@group(0) @binding(1) var<uniform> camera: Camera;
@group(0) @binding(2) var<storage, read_write> selected: array<u32>;
@group(0) @binding(3) var<storage, read_write> args: Args;
@group(0) @binding(4) var pyramid: texture_2d<f32>;
@group(0) @binding(5) var<uniform> useDepth: vec4u;
@group(0) @binding(6) var<storage, read_write> survivingCounts: array<u32>;
var<workgroup> offset: u32;
fn visible(box: Bounds) -> bool {
  var reject = vec4<bool>(true);
  var behind = true;
  var pastFar = true;
  var near = true;
  var lo = vec3f(1e8); var hi = vec3f(-1e8);
  for (var i = 0u; i < 8u; i++) {
    let mask = vec3u(i & 1u, (i >> 1u) & 1u, (i >> 2u) & 1u);
    let p = project(select(box.lo.xyz, box.hi.xyz, mask != vec3u()), camera);
    let sides = vec4f(p.x, -p.x, p.y, -p.y) < vec4f(-p.w);
    reject = vec4<bool>(reject.x && sides.x, reject.y && sides.y, reject.z && sides.z, reject.w && sides.w);
    behind = behind && p.z < 0.0;
    pastFar = pastFar && p.z > p.w;
    near = near && p.z > 0.0;
    if (p.w > 0.0) {
      let ndc = p.xyz / p.w;
      lo = min(lo, ndc); hi = max(hi, ndc);
    }
  }
  if (any(reject) || behind || pastFar) { return false; }
  if (useDepth.x == 0u || !near) { return true; }
  let full = vec2f(textureDimensions(pyramid, 0)) * 2.0;
  let minUV = vec2f(lo.x * 0.5 + 0.5, 0.5 - hi.y * 0.5);
  let maxUV = vec2f(hi.x * 0.5 + 0.5, 0.5 - lo.y * 0.5);
  let a = clamp(minUV - 1.0 / full, vec2f(0.0), vec2f(1.0));
  let b = clamp(maxUV + 1.0 / full, vec2f(0.0), vec2f(1.0));
  let span = (b - a) * full;
  let level = clamp(i32(ceil(log2(max(1.0, max(span.x, span.y))))) - 1, 0, i32(textureNumLevels(pyramid)) - 1);
  let size = vec2i(textureDimensions(pyramid, level));
  let start = min(vec2i(a * vec2f(size)), size - 1);
  let end = min(vec2i(b * vec2f(size)), size - 1);
  var farthest = 0.0;
  for (var y = start.y; y <= end.y; y++) {
    for (var x = start.x; x <= end.x; x++) {
      farthest = max(farthest, textureLoad(pyramid, vec2i(x, y), level).x);
    }
  }
  return lo.z <= farthest + 0.00001;
}
@compute @workgroup_size(64)
fn classify(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= arrayLength(&boxes)) { return; }
  let box = boxes[id.x];
  survivingCounts[id.x] = select(0u, box.range.y, box.range.z == 0u && visible(box));
}
@compute @workgroup_size(64)
fn gather(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let box = boxes[group.x];
  let count = survivingCounts[group.x];
  if (lane == 0u) {
    // Preserve reference ordering at shared edges with equal depth.
    var first = 0u;
    for (var i = 0u; i < group.x; i++) {
      first += survivingCounts[i];
    }
    offset = first;
    if (group.x + 1u == arrayLength(&boxes)) { args.count = first + count; }
  }
  workgroupBarrier();
  for (var i = lane; i < count; i += 64u) {
    selected[offset + i] = box.range.x + i;
  }
}
`;
