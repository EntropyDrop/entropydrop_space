import * as THREE from 'three/webgpu';
import { Fn, If, Loop, Break, uv, texture, textureLoad, uniform, vec2, vec3, vec4, ivec2, float, int, outputStruct, property,
  max, min, abs, dot, cross, mix, clamp, select, smoothstep, exp, exp2, log2, pow, sin, cos, sqrt, floor, fract, renderOutput } from 'three/tsl';
import type { SpaceRenderer } from './SpaceRenderer.ts';
import { BoundedBloom, EMISSIVE_BLOOM_STRENGTH, emissiveBloomColor, emissiveCoverage } from './EmissiveBloom.ts';
import { applyVoxelMetalSSR } from './VoxelMetalSSR.ts';
import { AstraMetal } from './AstraMetal.ts';
import { DistantSun } from './DistantSun.ts';
import { VoxelRayTracing } from './VoxelRayTracing.ts';
import type { WorldLook } from './WorldLook.ts';

const ATMOSPHERE_BLOOM_STRENGTH = .06;
const DAYLIGHT_HAZE = [.78,.58,.38] as const;
const DAYLIGHT_SHAFTS = [1,.72,.38] as const;
const fullscreen = (node: any, name: string) => {
  const material = Object.assign(new THREE.NodeMaterial(), { name, depthTest: false, depthWrite: false, toneMapped: false });
  material.fragmentNode = node;
  return material;
};

/** Native WebGPU HDR chain; depth reconstruction uses WebGPU's [0,1] clip Z. */
export class CinematicEffects {
  readonly sceneTarget = new THREE.RenderTarget(1, 1, {
    type: THREE.HalfFloatType, depthTexture: new THREE.DepthTexture(1,1,THREE.UnsignedIntType),
  });
  readonly atmosphereTarget = new THREE.RenderTarget(1,1,{type:THREE.HalfFloatType,depthBuffer:false});
  readonly secondaryTarget: THREE.RenderTarget;
  readonly casting: AstraMetal | null;
  readonly distantSun: DistantSun | null;
  readonly rayTracing: VoxelRayTracing | null;
  readonly displayTarget = new THREE.RenderTarget(1,1,{depthBuffer:false});
  readonly resolution = uniform(new THREE.Vector2(1,1));
  readonly secondaryResolution = uniform(new THREE.Vector2(1,1));
  readonly projection = uniform(new THREE.Matrix4());
  readonly inverseProjection = uniform(new THREE.Matrix4());
  readonly cameraWorld = uniform(new THREE.Matrix4());
  readonly surfaceUp = uniform(new THREE.Vector3(0,1,0));
  readonly sunDirection = uniform(new THREE.Vector3(0,1,0));
  readonly sunUv = uniform(new THREE.Vector2());
  readonly sunVisibility = uniform(0);
  readonly hazeColor = uniform(new THREE.Vector3(.24,.40,.62));
  readonly sunHazeColor = uniform(new THREE.Vector3(...DAYLIGHT_HAZE));
  readonly shaftColor = uniform(new THREE.Vector3(...DAYLIGHT_SHAFTS));
  readonly bloomScale = uniform(1);
  readonly emissionScale = uniform(1);
  readonly hazeDensity = uniform(.00012);
  readonly hazeStrength = uniform(.32);
  readonly saturation = uniform(1.12);
  readonly atmosphere: THREE.NodeMaterial;
  readonly secondary: THREE.NodeMaterial;
  readonly output: THREE.NodeMaterial;
  readonly bloom: BoundedBloom;
  readonly antialias: THREE.Node<'vec4'>;
  private readonly quad = new THREE.QuadMesh();
  private pipeline: THREE.RenderPipeline | null = null;
  private secondaryScale = .5;
  private readonly size = new THREE.Vector2();
  private readonly projectedSun = new THREE.Vector3();
  private disposed = false;

  constructor(enableRayTracing = false, look?: Readonly<WorldLook>) {
    this.distantSun = look?.distantShadows ? new DistantSun() : null;
    this.casting = look?.astraMetal ? new AstraMetal() : null;
    const rays = this.rayTracing = enableRayTracing ? new VoxelRayTracing() : null;
    // RT folds bounce and occlusion into the existing half-resolution pass.
    // Only the scalar sun shafts need an extra attachment. They use ordinary
    // bilinear filtering, unlike the depth-aware reconstruction of irradiance.
    this.secondaryTarget = new THREE.RenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false,
      count: rays ? 2 : 1, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
    // Point reads for the bilateral filter use textureLoad. Far surfaces
    // and sky can filter the shaft channel with one hardware bilinear tap.
    if (!rays) this.secondaryTarget.texture.magFilter = this.secondaryTarget.texture.minFilter = THREE.LinearFilter;
    const indirect = rays ? property('vec4') : null;
    if (rays) {
      const shaft = this.secondaryTarget.textures[1];
      shaft.name = 'Space.UltraRT.Shafts';
      shaft.format = THREE.RedFormat;
      shaft.minFilter = shaft.magFilter = THREE.LinearFilter;
    }
    this.sceneTarget.texture.name = 'Space.Ultra.SceneHDR';
    this.sceneTarget.texture.userData.voxelEmissionMask = true;
    this.atmosphereTarget.texture.name = 'Space.Ultra.AtmosphereHDR';
    this.secondaryTarget.texture.name = 'Space.Ultra.Secondary';
    this.displayTarget.texture.name = 'Space.Ultra.Display';
    const colorAt = (point: any) => texture(this.sceneTarget.texture, point);
    // Depth is point-sampled, so positions are reconstructed per depth texel.
    // The half-resolution AO pass sits exactly on full-resolution texel
    // borders: offsetting its UV by one texel let float rounding pick the same
    // texel as the centre for some rows, giving a zero tangent, a broken
    // normal and false occlusion in a three-row cycle (stripes on flat roofs
    // and ground). Neighbours are therefore taken as integer texel offsets.
    const texelOf = (point: any) => clamp(floor(point.mul(this.resolution)), vec2(0), this.resolution.sub(1));
    const depthAtTexel = (index: any) => textureLoad(this.sceneTarget.depthTexture!, ivec2(index.x, index.y)).r;
    const positionAtTexel = (texelIndex: any, depth = depthAtTexel(texelIndex)) => {
      const point = texelIndex.add(.5).div(this.resolution);
      // Texture UV is top-left in WebGPU; the camera projection's Y points up.
      const clip = vec4(point.x.mul(2).sub(1), point.y.mul(-2).add(1), depth, 1);
      const p = this.inverseProjection.mul(clip);
      return p.xyz.div(p.w);
    };
    const surfaceAtPixel = () => {
      const texel = texelOf(uv()).toVar(), depth = depthAtTexel(texel).toVar();
      return { texel, depth, position: positionAtTexel(texel, depth).toVar() };
    };
    const inBounds = (point: any) => point.x.greaterThanEqual(0).and(point.y.greaterThanEqual(0))
      .and(point.x.lessThanEqual(1)).and(point.y.lessThanEqual(1));
    const contact = (center: any, centerTexel: any) => Fn(() => {
      const result = float(1).toVar();
      If(center.z.negate().greaterThanEqual(.8).and(center.z.negate().lessThanEqual(180)), () => {
        const texel = vec2(1).div(this.resolution).toVar();
        const neighbor = (offset: any) => positionAtTexel(clamp(centerTexel.add(offset), vec2(0), this.resolution.sub(1)));
        const l = neighbor(vec2(-1,0)), r = neighbor(vec2(1,0));
        const b = neighbor(vec2(0,1)), t = neighbor(vec2(0,-1));
        const dx = abs(l.z.sub(center.z)).lessThan(abs(r.z.sub(center.z))).select(center.sub(l),r.sub(center));
        const dy = abs(b.z.sub(center.z)).lessThan(abs(t.z.sub(center.z))).select(center.sub(b),t.sub(center));
        // Pin the four depth reads and tangent reconstruction outside the
        // 12-tap loop. TSL otherwise emits them inside every accepted tap.
        const normal = cross(dx,dy).add(vec3(0,0,.0000001)).normalize().toVar();
        if (rays && indirect) indirect.assign(rays.indirect(center, normal));
        const pixels = clamp(float(1.3).mul(this.resolution.y).div(center.z.negate().mul(vec4(this.inverseProjection.element(int(1))).y).mul(2)),2,72).toVar();
        const occlusion = float(0).toVar();
        const jitter = fract(fract(dot(floor(uv().mul(this.secondaryResolution)), vec2(.06711056, .00583715))).mul(52.9829189));
        const angleOffset = jitter.mul(6.2831853).toVar();
        // A fixed golden-angle rotation advances the same 12 disk taps.
        // Evaluate sin/cos once per pixel and keep the direction in registers.
        const direction = vec2(cos(angleOffset), sin(angleOffset)).toVar();
        const angle = 2.399963;
        Loop(12, ({i}) => {
          const ring = sqrt(float(i).add(.5).div(12));
          const sampleUv = uv().add(direction.mul(ring).mul(pixels).mul(texel)).toVar();
          direction.assign(direction.mul(Math.cos(angle))
            .add(vec2(direction.y.negate(), direction.x).mul(Math.sin(angle))));
          const sampleTexel = texelOf(sampleUv).toVar(), sampleDepth = depthAtTexel(sampleTexel).toVar();
          If(inBounds(sampleUv).and(sampleDepth.lessThan(.999999)), () => {
            const p = positionAtTexel(sampleTexel, sampleDepth), delta = p.sub(center), distance = delta.length();
            If(p.z.negate().greaterThanEqual(.8), () => {
              occlusion.addAssign(max(dot(normal,delta.div(max(distance,.0001))).sub(.2),0)
                .mul(smoothstep(.15,1.3,distance).oneMinus()));
            });
          });
        });
        result.assign(clamp(occlusion.mul(2/12).oneMinus(),.6,1));
      });
      return result;
    })();
    const shafts = Fn(() => {
      const illumination = float(0).toVar();
      If(this.sunVisibility.greaterThan(0), () => {
        const jitter = fract(fract(dot(floor(uv().mul(this.secondaryResolution)), vec2(.06711056, .00583715))).mul(52.9829189));
        const step = this.sunUv.sub(uv()).mul(.94/12).toVar(), p = uv().add(step.mul(jitter)).toVar(), decay = float(1).toVar();
        Loop(12, () => {
          p.addAssign(step);
          If(inBounds(p), () => {
            If(depthAtTexel(texelOf(p)).greaterThanEqual(.999999), () => {
              const proximity = max(p.sub(this.sunUv).mul(vec2(this.resolution.x.div(this.resolution.y),1)).length().div(.85).oneMinus(),0);
              const skyColor = (colorAt(p).level(float(0)) as any).rgb;
              const transmission = smoothstep(.3,1.4,dot(skyColor,vec3(.2126,.7152,.0722)));
              illumination.addAssign(proximity.mul(proximity).mul(decay).mul(transmission));
            });
          });
          decay.mulAssign(.931225);
        });
      });
      return illumination.mul(.028).mul(this.sunVisibility);
    })();
    const secondary = Fn(() => {
      if (indirect) indirect.assign(vec4(0));
      const { position: p, depth: sceneDepth, texel } = surfaceAtPixel();
      const ao = sceneDepth.lessThan(.999999).select(contact(p, texel),1).toVar();
      const depth = log2(max(p.z.negate(),0).add(1));
      if (indirect) return vec4(indirect.rgb.add(ao.mul(indirect.a.oneMinus())),depth);
      return vec4(ao,shafts,depth,1);
    })();
    this.secondary = fullscreen(rays ? outputStruct(secondary, shafts) : secondary, 'Space.Ultra.Secondary');
    const secondaryAt = (position: any, litSurface: any) => Fn(() => {
      const ambient = vec3(0).toVar(), weight = float(0).toVar(), shaft = float(0).toVar();
      // Only depths <= 180 m can carry non-neutral AO/indirect light.
      // Beyond 512 m their bilateral weights are below 2^-190 (zero in
      // f32). Sky and distant surfaces still receive unattenuated shafts.
      const needsAmbient = litSurface.and(position.z.negate().lessThanEqual(512));
      If(needsAmbient, () => {
        const grid = uv().mul(this.secondaryResolution).sub(.5), base = floor(grid), fraction = fract(grid);
        const depth = log2(max(position.z.negate(),0).add(1));
        for (let y = 0; y < 2; y++) for (let x = 0; x < 2; x++) {
          const offset = vec2(x,y);
          const sample = clamp(base.add(offset), vec2(0), this.secondaryResolution.sub(1));
          const effect = textureLoad(this.secondaryTarget.texture, ivec2(sample.x, sample.y));
          const blend = fraction.oneMinus().mul(offset.oneMinus()).add(fraction.mul(offset)), spatial = blend.x.mul(blend.y);
          const bilateral = spatial.mul(exp2(abs((rays ? effect.a : effect.b).sub(depth)).mul(-128)));
          ambient.addAssign((rays ? effect.rgb : effect.rrr).mul(bilateral));
          weight.addAssign(bilateral);
          if (!rays) shaft.addAssign(effect.g.mul(spatial));
        }
      });
      if (!rays) If(needsAmbient.not().and(this.sunVisibility.greaterThan(0)), () => {
        shaft.assign((texture(this.secondaryTarget.texture, uv()).level(float(0)) as any).g);
      });
      if (rays) If(this.sunVisibility.greaterThan(0), () => {
        shaft.assign(texture(this.secondaryTarget.textures[1],uv()).r);
      });
      return vec4(weight.greaterThan(.0001).select(ambient.div(max(weight,.0001)),vec3(1)),shaft);
    })();
    this.atmosphere = fullscreen(Fn(() => {
      const scene = colorAt(uv()), coverage = clamp(scene.a.sub(1),0,1);
      const surface = surfaceAtPixel(), p = surface.position;
      const color = applyVoxelMetalSSR({
        scene,
        surface,
        sceneTexture: this.sceneTarget.texture,
        depthTexture: this.sceneTarget.depthTexture!,
        resolution: this.resolution,
        projection: this.projection,
        inverseProjection: this.inverseProjection,
        rayTracing: rays,
      }).toVar();
      const ray = this.cameraWorld.mul(vec4(p,0)).xyz.normalize();
      // Reuse one depth-aware reconstruction for shading and shafts.
      const litSurface = surface.depth.lessThan(.999999).and(p.z.negate().greaterThan(.8)).toVar();
      const effects = secondaryAt(p, litSurface).toVar();
      If(litSurface, () => {
        const world = this.cameraWorld.mul(vec4(p,1)).xyz;
        if (this.casting) color.assign(this.casting.shade(color, scene.a, world, ray, this.sunDirection, p.length()));
        color.mulAssign(mix(effects.rgb,vec3(1),coverage));
        const distance = p.length(), elevation = dot(ray,this.surfaceUp);
        if (this.distantSun) {
          color.mulAssign(this.distantSun.attenuation(world, distance, coverage));
        }
        const mist = exp(max(elevation.mul(distance).add(12),0).mul(-.012));
        const haze = exp(distance.mul(mist.mul(.0005).add(this.hazeDensity)).negate()).oneMinus().mul(this.hazeStrength);
        const hazeColor = mix(this.hazeColor,this.sunHazeColor,pow(max(dot(ray,this.sunDirection),0),8));
        color.assign(mix(color,hazeColor,haze.mul(coverage.oneMinus())));
      });
      color.mulAssign(mix(1, this.emissionScale, coverage));
      const luminance = dot(color,vec3(.2126,.7152,.0722)).toVar();
      color.assign(mix(vec3(luminance),color,this.saturation));
      color.mulAssign(mix(vec3(.91,.97,1.06),vec3(1.035,1.015,.96),smoothstep(.05,.9,luminance)));
      If(p.z.negate().greaterThan(.8).and(this.sunVisibility.greaterThan(0)), () => {
        color.addAssign(this.shaftColor.mul(effects.w).mul(coverage.oneMinus()));
      });
      return vec4(max(color,vec3(0)),1);
    })(), 'Space.Ultra.Atmosphere');
    const scene = colorAt(uv()), atmosphere = texture(this.atmosphereTarget.texture);
    const highlights = atmosphere.rgb.mul(smoothstep(1.5,1.51,dot(atmosphere.rgb,vec3(.2126,.7152,.0722))));
    const bloomSource = highlights.mul(emissiveCoverage(scene).oneMinus())
      .add(emissiveBloomColor(scene).mul(this.bloomScale).mul(EMISSIVE_BLOOM_STRENGTH / ATMOSPHERE_BLOOM_STRENGTH));
    this.bloom = new BoundedBloom(vec4(bloomSource,1),ATMOSPHERE_BLOOM_STRENGTH,1280);
    this.output = fullscreen(Fn(() => {
      const color = renderOutput(vec4(atmosphere.rgb.add(this.bloom.rgb),1),THREE.AgXToneMapping,THREE.SRGBColorSpace).rgb.toVar();
      color.assign(clamp(color.sub(.5).mul(1.08).add(.5),0,1));
      color.assign(mix(vec3(dot(color,vec3(.2126,.7152,.0722))),color,1.12));
      const edge = uv().mul(2).sub(1);
      color.mulAssign(dot(edge,edge).mul(.035).oneMinus());
      const clamped = clamp(color,0,1);
      // Pack perceptual luma into displayTarget.a so FXAA early-outs in 5 cardinal fetches.
      return vec4(clamped, dot(clamped, vec3(.299,.587,.114)));
    })(), 'Space.Ultra.Output');
    const displayTex = this.displayTarget.texture;
    this.antialias = Fn(() => {
      const p = uv(), inv = vec2(1).div(this.resolution);
      const ix = inv.x, iy = inv.y, nix = ix.negate(), niy = iy.negate();
      const mSample = texture(displayTex, p);
      const outRgb = mSample.rgb.toVar();
      const lM = mSample.a;
      const lN = texture(displayTex, p.add(vec2(0, niy))).a;
      const lS = texture(displayTex, p.add(vec2(0, iy))).a;
      const lW = texture(displayTex, p.add(vec2(nix, 0))).a;
      const lE = texture(displayTex, p.add(vec2(ix, 0))).a;
      const hi = max(lM, max(max(lN, lS), max(lW, lE)));
      const lo = min(lM, min(min(lN, lS), min(lW, lE)));
      const contrast = hi.sub(lo);
      If(contrast.greaterThanEqual(max(float(.0312), hi.mul(.063))), () => {
        const lNW = texture(displayTex, p.add(vec2(nix, niy))).a;
        const lNE = texture(displayTex, p.add(vec2(ix, niy))).a;
        const lSW = texture(displayTex, p.add(vec2(nix, iy))).a;
        const lSE = texture(displayTex, p.add(vec2(ix, iy))).a;
        const filt = abs(lN.add(lS).add(lW).add(lE).mul(2).add(lNW.add(lNE).add(lSW).add(lSE)).mul(1 / 12).sub(lM));
        const subpix = smoothstep(0, 1, clamp(filt.div(max(contrast, .0001)), 0, 1));
        const pixelBlend = subpix.mul(subpix);
        const horiz = abs(lN.add(lS).sub(lM.mul(2))).mul(2).add(abs(lNE.add(lSE).sub(lE.mul(2)))).add(abs(lNW.add(lSW).sub(lW.mul(2))));
        const vert = abs(lW.add(lE).sub(lM.mul(2))).mul(2).add(abs(lSW.add(lSE).sub(lS.mul(2)))).add(abs(lNW.add(lNE).sub(lN.mul(2))));
        const isH = horiz.greaterThanEqual(vert);
        const pL = select(isH, lS, lE), nL = select(isH, lN, lW);
        const pG = abs(pL.sub(lM)), nG = abs(nL.sub(lM));
        const negStep = pG.lessThan(nG);
        const pixelStep = select(isH, iy, ix).mul(select(negStep, float(-1), float(1)));
        const oppL = select(negStep, nL, pL), gradThresh = select(negStep, nG, pG).mul(.25);
        const edgeL = lM.add(oppL).mul(.5);
        const uvEdge = select(isH, vec2(p.x, p.y.add(pixelStep.mul(.5))), vec2(p.x.add(pixelStep.mul(.5)), p.y));
        const edgeStep = select(isH, vec2(ix, 0), vec2(0, iy));
        const puv = uvEdge.add(edgeStep).toVar();
        const pDelta = texture(displayTex, puv).a.sub(edgeL).toVar();
        const pEnd = abs(pDelta).greaterThanEqual(gradThresh).toVar();
        Loop(3, ({ i }) => {
          If(pEnd, () => { Break(); });
          const mult = float(i).add(1.5);
          puv.addAssign(edgeStep.mul(mult));
          pDelta.assign(texture(displayTex, puv).a.sub(edgeL));
          pEnd.assign(abs(pDelta).greaterThanEqual(gradThresh));
        });
        If(pEnd.not(), () => { puv.addAssign(edgeStep.mul(4)); });
        const nuv = uvEdge.sub(edgeStep).toVar();
        const nDelta = texture(displayTex, nuv).a.sub(edgeL).toVar();
        const nEnd = abs(nDelta).greaterThanEqual(gradThresh).toVar();
        Loop(3, ({ i }) => {
          If(nEnd, () => { Break(); });
          const mult = float(i).add(1.5);
          nuv.subAssign(edgeStep.mul(mult));
          nDelta.assign(texture(displayTex, nuv).a.sub(edgeL));
          nEnd.assign(abs(nDelta).greaterThanEqual(gradThresh));
        });
        If(nEnd.not(), () => { nuv.subAssign(edgeStep.mul(4)); });
        const pDist = select(isH, puv.x.sub(p.x), puv.y.sub(p.y));
        const nDist = select(isH, p.x.sub(nuv.x), p.y.sub(nuv.y));
        const useP = pDist.lessThanEqual(nDist);
        const shortDist = select(useP, pDist, nDist);
        const deltaPos = select(useP, pDelta, nDelta).greaterThanEqual(0);
        const centerPos = lM.sub(edgeL).greaterThanEqual(0);
        const sameSign = deltaPos.and(centerPos).or(deltaPos.not().and(centerPos.not()));
        const edgeBlend = select(sameSign, float(0),
          float(.5).sub(shortDist.div(max(pDist.add(nDist), .00001))));
        const finalOffset = pixelStep.mul(max(pixelBlend, edgeBlend));
        const finalUv = select(isH, vec2(p.x, p.y.add(finalOffset)), vec2(p.x.add(finalOffset), p.y));
        outRgb.assign(texture(displayTex, finalUv).rgb);
      });
      return vec4(outRgb, 1);
    })();
  }

  setAtmosphere(look: Readonly<WorldLook>) {
    this.hazeColor.value.set(...look.hazeColor);
    this.sunHazeColor.value.fromArray(look.sunHazeColor ?? DAYLIGHT_HAZE);
    this.shaftColor.value.fromArray(look.shaftColor ?? DAYLIGHT_SHAFTS);
    this.bloomScale.value = look.bloomScale ?? 1;
    this.emissionScale.value = look.emissionScale ?? 1;
    this.hazeDensity.value = look.hazeDensity;
    this.hazeStrength.value = look.hazeStrength;
    this.saturation.value = 1.12 * look.saturation;
  }

  setSize(width: number, height: number) {
    const scale = Math.min(1,2560/Math.max(width,height));
    width = Math.max(64,Math.round(width*scale)); height = Math.max(64,Math.round(height*scale));
    this.secondaryTarget.setSize(Math.ceil(width*this.secondaryScale),Math.ceil(height*this.secondaryScale));
    this.secondaryResolution.value.set(this.secondaryTarget.width,this.secondaryTarget.height);
    for(const target of [this.sceneTarget,this.atmosphereTarget,this.displayTarget]) target.setSize(width,height);
    this.resolution.value.set(width,height);
  }
  setSecondaryResolutionScale(scale: .5 | 1) { this.secondaryScale=scale; this.setSize(this.sceneTarget.width,this.sceneTarget.height); }
  getSecondaryResolutionScale() { return this.secondaryScale; }
  render(renderer: SpaceRenderer, scene: THREE.Scene, camera: THREE.PerspectiveCamera,
    sunDirection: THREE.Vector3, surfaceUp: THREE.Vector3) {
    renderer.getDrawingBufferSize(this.size); this.setSize(this.size.x,this.size.y);
    this.projection.value.copy(camera.projectionMatrix);
    this.inverseProjection.value.copy(camera.projectionMatrixInverse); this.cameraWorld.value.copy(camera.matrixWorld);
    this.surfaceUp.value.copy(surfaceUp); this.sunDirection.value.copy(sunDirection);
    this.projectedSun.copy(camera.position).addScaledVector(sunDirection,1000).applyMatrix4(camera.matrixWorldInverse);
    if(this.projectedSun.z<-.001) {
      this.projectedSun.applyMatrix4(camera.projectionMatrix);
      this.sunUv.value.set(this.projectedSun.x*.5+.5,.5-this.projectedSun.y*.5);
      this.sunVisibility.value=1-THREE.MathUtils.smoothstep(Math.max(Math.abs(this.projectedSun.x),Math.abs(this.projectedSun.y)),.9,1.6);
    } else { this.sunUv.value.set(.5,.5); this.sunVisibility.value=0; }
    const previous=renderer.getRenderTarget(), autoClear=renderer.autoClear;
    const toneMapping=renderer.toneMapping, outputColorSpace=renderer.outputColorSpace;
    try {
      renderer.autoClear=true; renderer.setRenderTarget(this.sceneTarget); renderer.render(scene,camera);
      const draw=(target: THREE.RenderTarget, material: THREE.NodeMaterial) => { renderer.setRenderTarget(target); this.quad.material=material; this.quad.render(renderer); };
      draw(this.secondaryTarget,this.secondary);
      draw(this.atmosphereTarget,this.atmosphere); draw(this.displayTarget,this.output);
      this.pipeline ??= new THREE.RenderPipeline(renderer,this.antialias);
      this.pipeline.outputColorTransform=false;
      renderer.setRenderTarget(previous); this.pipeline.render();
    } finally { renderer.setRenderTarget(previous); renderer.autoClear=autoClear; renderer.toneMapping=toneMapping; renderer.outputColorSpace=outputColorSpace; }
  }
  dispose() {
    if(this.disposed) return; this.disposed=true;
    this.sceneTarget.depthTexture?.dispose();
    for(const target of [this.sceneTarget,this.atmosphereTarget,this.secondaryTarget,this.displayTarget]) target.dispose();
    for(const material of [this.atmosphere,this.secondary,this.output]) material.dispose();
    this.rayTracing?.dispose();
    this.distantSun?.dispose();
    this.casting?.dispose();
    this.bloom.dispose(); this.pipeline?.dispose();
  }
}
