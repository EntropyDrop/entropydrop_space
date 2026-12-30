import { BackSide, Color, DataTexture, LinearFilter, MeshBasicNodeMaterial, NoBlending, RedFormat, RepeatWrapping, Vector3 } from 'three/webgpu';
import { Fn, If, vec2, vec3, float, uniform, reference, texture, positionGeometry, varying,
  dot, fract, floor, mix, min, max, pow, sqrt, smoothstep, clamp } from 'three/tsl';
import { DEFAULT_WORLD_LOOK, SKY_STYLE } from './WorldLook.ts';

// Sin-free polynomial hashes avoid transcendental SFU stalls on full-screen sky passes.
const cloudHash12 = Fn(([pIn]: [any]) => {
  const p3 = fract(vec3(pIn.xyx).mul(.1031)).toVar();
  p3.addAssign(dot(p3, p3.yzx.add(33.33)));
  return fract(p3.x.add(p3.y).mul(p3.z));
});

const cloudHash22 = Fn(([pIn]: [any]) => {
  const p3 = fract(vec3(pIn.xyx).mul(vec3(.1031, .1030, .0973))).toVar();
  p3.addAssign(dot(p3, p3.yzx.add(33.33)));
  return fract(p3.xx.add(p3.yz).mul(p3.zy));
});

const cloudNoise = Fn(([point]: [any]) => {
  const p = vec2(point);
  const cell = floor(p), fr = fract(p), f = fr.mul(fr).mul(float(3).sub(fr.mul(2)));
  return mix(mix(cloudHash12(cell), cloudHash12(cell.add(vec2(1, 0))), f.x),
    mix(cloudHash12(cell.add(vec2(0, 1))), cloudHash12(cell.add(1)), f.x), f.y);
});

// A single 64 KiB lattice replaces four hashes per noise lookup on the
// daylight dome. Only random values are stored. Wind, light and cloud shapes
// are evaluated continuously in the local sky frame.
function skyNoise(material: MeshBasicNodeMaterial) {
  const size = 256, data = new Uint8Array(size * size);
  let seed = 0x532b814f;
  for (let i = 0; i < data.length; i++) {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    data[i] = seed >>> 24;
  }
  const lattice = new DataTexture(data, size, size, RedFormat);
  lattice.wrapS = lattice.wrapT = RepeatWrapping;
  lattice.minFilter = lattice.magFilter = LinearFilter;
  lattice.needsUpdate = true;
  material.addEventListener('dispose', () => lattice.dispose());
  return (p: any) => {
    const cell = floor(p), f = fract(p);
    const uv = cell.add(f.mul(f).mul(float(3).sub(f.mul(2)))).add(.5).div(size);
    return texture(lattice, uv, float(0)).r;
  };
}

const cloudFbm = (point: any, octaves = 5, noise: (p: any) => any = cloudNoise) => {
  const p = vec2(point).toVar(), value = float(0).toVar();
  let weight = .5;
  for (let i = 0; i < octaves; i++) {
    value.addAssign(noise(p).mul(weight));
    p.assign(vec2(p.x.mul(1.6).add(p.y.mul(1.2)), p.x.mul(-1.2).add(p.y.mul(1.6))).add(vec2(11.3, 7.1)));
    weight *= .5;
  }
  return value;
};

/** Rounded billows: one minus the distance to the nearest jittered feature point. */
const cloudBillow = Fn(([point]: [any]) => {
  const p = vec2(point), cell = floor(p), f = fract(p);
  const best = float(4).toVar();
  for (let y = -1; y <= 1; y++) for (let x = -1; x <= 1; x++) {
    const c = cell.add(vec2(x, y));
    const d = vec2(x, y).add(cloudHash22(c).mul(.8).add(.1)).sub(f);
    best.assign(min(best, dot(d, d)));
  }
  return clamp(float(1).sub(sqrt(best).mul(1.25)), 0, 1);
});

export function createSkyUniforms() {
  return {
    uSkyColor: { value: new Color(DEFAULT_WORLD_LOOK.skyColor) },
    uHoleColor: { value: new Color(DEFAULT_WORLD_LOOK.holeColor) },
    uLimbColor: { value: new Color(DEFAULT_WORLD_LOOK.limbColor) },
    uHoleDir: { value: new Vector3(1, 0, 0) },
    uSunDir: { value: new Vector3(0, 1, 0) },
    uGradientStrength: { value: 0.55 },
    uSunGlow: { value: 0 },
    uCinematic: { value: 0 },
    uSurfaceUp: { value: new Vector3(0, 1, 0) },
    uEast: { value: new Vector3(1, 0, 0) },
    uNorth: { value: new Vector3(0, 0, 1) },
    uTime: { value: 0 },
    uStyled: { value: SKY_STYLE.daylight as number },
    uDaylightClouds: { value: 1 },
    uZenith: { value: new Vector3(...DEFAULT_WORLD_LOOK.zenith) },
    uHorizon: { value: new Vector3(...DEFAULT_WORLD_LOOK.horizon) },
    uCloudCover: { value: DEFAULT_WORLD_LOOK.cloudCover },
    uCloudScale: { value: DEFAULT_WORLD_LOOK.cloudScale },
  };
}

/** Procedural clouds and both sky quality modes share the scene HDR pipeline. */
export function createSkyMaterial(values: ReturnType<typeof createSkyUniforms>) {
  const v = ({ value }: { value: Vector3 | Color }) => value instanceof Color ? vec3(uniform(value)) : uniform(value);
  const f = (entry: { value: number }) => float(reference('value', 'float', entry));
  // Draw right after opaque terrain bundles (via transparent queue with NoBlending and
  // negative renderOrder) so hardware Early-Z skips terrain-occluded sky fragments while
  // keeping cleared depth = 1.0 intact for HDR sun shafts and atmosphere reconstruction.
  const material = new MeshBasicNodeMaterial({
    side: BackSide,
    transparent: true,
    blending: NoBlending,
    depthTest: true,
    depthWrite: false,
    fog: false,
  });
  const noise = skyNoise(material);
  const fbm = (point: any, octaves: number) => cloudFbm(point, octaves, noise);
  material.colorNode = Fn(() => {
    const dir = varying(positionGeometry.normalize()).normalize(), sun = v(values.uSunDir), up = v(values.uSurfaceUp);
    const sunDot = clamp(dot(dir, sun), 0, 1), height = dot(dir, up);
    const style = f(values.uStyled), color = vec3(0).toVar();
    If(style.equal(SKY_STYLE.cumulus).or(style.equal(SKY_STYLE.banks)), () => {
      // World-styled daylight: deep zenith, luminous horizon and towering fair-weather cumulus.
      color.assign(mix(v(values.uHorizon), v(values.uZenith), pow(clamp(height, 0, 1), .55)));
      color.assign(mix(color, mix(v(values.uHorizon), v(values.uZenith), .35), smoothstep(0, -.5, height)));
      color.addAssign(vec3(1, .72, .42).mul(pow(sunDot, 6)).mul(.16));
      color.addAssign(vec3(1, .8, .56).mul(pow(sunDot, 80)).mul(.9));
      color.addAssign(vec3(1, .9, .7).mul(smoothstep(.9994, .9998, sunDot)).mul(10));
      If(style.equal(SKY_STYLE.banks).and(height.greaterThan(.005)), () => {
        // Project onto the sky dome instead of a horizontal sheet. The
        // angular scale stays finite at the horizon and the banks retain
        // vertical relief when viewed from the opposite side of the lake.
        const east = v(values.uEast), north = v(values.uNorth), time = f(values.uTime);
        const local = vec2(dot(dir,east), dot(dir,north));
        const wind = vec2(time.mul(.003),time.mul(-.006));
        const p = local.div(height.add(.92)).mul(f(values.uCloudScale).mul(8.7)).add(wind).add(vec2(16.5, 4.5));
        const towardsLight = local.mul(-.68).add(vec2(dot(sun,east),dot(sun,north)).mul(.43));
        const envelope = (q: any) => cloudFbm(q.mul(.87), 4).mul(.72)
          .add(cloudBillow(q.mul(1.7)).mul(.16)).add(cloudNoise(q.mul(.43)).mul(.12));
        const band = smoothstep(.075,.2,height).oneMinus().mul(.085);
        const shape = envelope(p).add(band).sub(f(values.uCloudCover));
        If(shape.greaterThan(-.13), () => {
          const detail = cloudFbm(p.mul(6.4).add(16), 5);
          const density = shape.add(detail.sub(.5).mul(.3));
          const mask = smoothstep(-.025,.061,density).mul(smoothstep(.012,.1,height));
          const sunward = envelope(p.add(towardsLight.mul(.14))).add(band).sub(f(values.uCloudCover));
          const lit = clamp(density.sub(sunward).mul(5.9).add(.49), 0, 1);
          const silver = smoothstep(-.04,.082,sunward).oneMinus().mul(.7);
          const bright = mix(vec3(.46,.56,.74), vec3(1.92,1.87,1.82), lit);
          const cloud = bright.add(vec3(1,.91,.79).mul(silver))
            .add(vec3(1,.77,.56).mul(pow(sunDot, 10)).mul(.55));
          color.assign(mix(color, cloud, mask.mul(.96)));
        });
        const mist = smoothstep(.58,.8,cloudFbm(p.mul(vec2(5,1.5)).add(wind).add(41),4));
        color.assign(mix(color,vec3(1.18,1.3,1.56),mist.mul(.29)));
      }).ElseIf(height.greaterThan(.012), () => {
        const time = f(values.uTime), east = v(values.uEast), north = v(values.uNorth);
        const wind = vec2(time.mul(.004), time.mul(.0015));
        const plane = vec2(dot(dir, east), dot(dir, north)).div(max(height, .012));
        const cloudUv = plane.mul(f(values.uCloudScale)).add(wind);
        const cover = f(values.uCloudCover), bias = cover.mul(.5).add(.72);
        const baseNoise = cloudNoise(cloudUv.mul(.55).add(vec2(3.7, 8.1))).mul(.9).sub(bias);
        const density = float(-1).toVar();
        If(baseNoise.greaterThan(-.78), () => {
          const coarse = baseNoise.add(cloudBillow(cloudUv.mul(1.7)).mul(.55));
          If(coarse.greaterThan(-.23), () => {
            density.assign(coarse.add(cloudBillow(cloudUv.mul(4.3).add(vec2(9.2, 1.7))).mul(.22)));
          });
        });
        If(density.greaterThan(0), () => {
          // Projected outward = lower on the cloud (its flat base); inward = towards its sunlit crown.
          const radial = plane.div(max(plane.length(), .001)).mul(.06);
          const shapeLight = (p: any) => cloudNoise(p.mul(.55).add(vec2(3.7, 8.1))).mul(.9)
            .add(cloudBillow(p.mul(1.7)).mul(.55)).add(.10).sub(bias);
          const crown = shapeLight(cloudUv.sub(radial)), base = shapeLight(cloudUv.add(radial));
          const cloud = smoothstep(0, .06, density).mul(smoothstep(.012, .1, height));
          // Crowns glow white, the flat bases seen from below fall into blue-grey shade.
          const lit = clamp(density.sub(crown).mul(9).add(.6), 0, 1);
          const under = clamp(density.sub(base).mul(9).add(.15), 0, 1).mul(lit.oneMinus().mul(.5).add(.5));
          const core = smoothstep(.04, .32, density).mul(height.mul(.6).add(.25));
          const bright = mix(vec3(1.02, 1.04, 1.06), vec3(1.42, 1.39, 1.32), lit);
          const cloudColor = mix(bright, vec3(.5, .58, .72), clamp(under.mul(.75).add(core.mul(.45)), 0, .85)).toVar();
          cloudColor.addAssign(vec3(1, .78, .5).mul(pow(sunDot, 10)).mul(.3));
          // Distant clouds melt into the horizon haze.
          const fade = smoothstep(.012, .22, height);
          color.assign(mix(color, mix(v(values.uHorizon).mul(1.1), cloudColor, fade), cloud.mul(.96)));
        });
      });
    }).ElseIf(f(values.uCinematic).greaterThan(.5), () => {
      color.assign(mix(v(values.uHorizon), v(values.uZenith), pow(max(height,0),.42).mul(smoothstep(0,.075,height))));
      color.addAssign(vec3(1, .56, .22).mul(pow(sunDot, 8)).mul(.26));
      color.addAssign(vec3(1, .69, .35).mul(pow(sunDot, 96)).mul(1.35));
      color.addAssign(vec3(1, .86, .59).mul(smoothstep(.99945, .99978, sunDot)).mul(12));
      // Both cloud layers have zero opacity below this elevation.
      If(height.greaterThan(.08), () => {
        const time = f(values.uTime), east = v(values.uEast), north = v(values.uNorth);
        const wind = vec2(time.mul(.008), time.mul(.003));
        const cloudUv = vec2(dot(dir, east), dot(dir, north)).div(height).mul(f(values.uCloudScale)).add(wind);
        const broad = noise(cloudUv.mul(.42).add(13));
        const density = fbm(cloudUv, 5).mul(.78).add(broad.mul(.22));
        // Skip self-shadowing FBM on clear-sky pixels where cloud opacity is zero.
        If(density.greaterThan(.48), () => {
          const cloud = smoothstep(.48, .63, density).mul(smoothstep(.08, .24, height));
          const lit = fbm(cloudUv.add(vec2(dot(sun, east), dot(sun, north)).mul(.16)), 3).mul(.78).add(broad.mul(.22));
          const silver = clamp(density.sub(lit).mul(7).add(.35), 0, 1);
          const cloudColor = mix(vec3(.26, .4, .63), vec3(1.62, 1.55, 1.4), silver)
            .add(vec3(1, .69, .36).mul(pow(sunDot, 16)).mul(cloud.oneMinus()).mul(.8));
          color.assign(mix(color, cloudColor, cloud.mul(.96)));
        });
        const wisps = smoothstep(.62, .79, fbm(cloudUv.mul(vec2(.5, 2.4)).add(wind.mul(.6)).add(29), 3));
        color.assign(mix(color, vec3(1.25, 1.3, 1.4), wisps.mul(.22).mul(smoothstep(.08, .3, height))));
      });
    }).Else(() => {
      // Daylight on the standard presets. Preserve the torus hole cue while
      // giving the sky a brighter horizon and a blue falloff below the islands.
      const strength = f(values.uGradientStrength);
      const hole = smoothstep(.15,.95,dot(dir,v(values.uHoleDir))).mul(strength);
      const lower = mix(v(values.uSkyColor),v(values.uHoleColor),hole);
      const horizon = mix(lower,v(values.uLimbColor),smoothstep(-.65,0,height).mul(.42));
      color.assign(mix(horizon, v(values.uZenith), pow(clamp(height,0,1),.39).mul(smoothstep(0,.095,height))));
      color.addAssign(vec3(1,.64,.32).mul(pow(sunDot,7)).mul(.18));
      color.addAssign(vec3(1,.76,.45).mul(pow(sunDot,85)).mul(f(values.uSunGlow).mul(6)));
      color.addAssign(vec3(1,.9,.65).mul(smoothstep(.99937,.99963,sunDot)).mul(6));
      If(f(values.uDaylightClouds).greaterThan(.5).and(height.greaterThan(.055)), () => {
        // A finite projection keeps the smallest wisps from aliasing at the
        // horizon. Sample the coarse field again toward the light for relief.
        const east = v(values.uEast), north = v(values.uNorth);
        const wind = vec2(.008,.003).mul(f(values.uTime));
        const p = vec2(dot(dir,east),dot(dir,north)).div(height.add(.34)).mul(f(values.uCloudScale).mul(1.75)).add(wind);
        const field = fbm(p,4).add(noise(p.mul(19)).sub(.5).mul(.064));
        const mask = smoothstep(f(values.uCloudCover),f(values.uCloudCover).add(.057),field)
          .mul(smoothstep(.055,.25,height));
        If(mask.greaterThan(0), () => {
          const offset = vec2(dot(sun,east),dot(sun,north)).mul(.18);
          // The two-octave sum carries 4/5 of the density field's weight.
          const light = clamp(field.sub(fbm(p.add(offset),2).mul(1.25)).mul(4).add(.27),0,1);
          const shade = mix(vec3(.23,.39,.64),vec3(1.56,1.47,1.32),light);
          const rim = smoothstep(.5,.61,field).oneMinus().mul(pow(sunDot,6));
          color.assign(mix(color,shade.add(vec3(1,.76,.5).mul(rim)),mask.mul(.89)));
        });
      });
    });
    // Below the floating terrain, let the sky fall away into a soft cloud
    // deck. The downward projection fades out well before the horizon.
    If(style.equal(SKY_STYLE.daylight).and(f(values.uDaylightClouds).greaterThan(.5)).and(height.lessThan(-.035)), () => {
      const local = vec2(dot(dir,v(values.uEast)),dot(dir,v(values.uNorth)));
      const p = local.mul(2.4).div(height.negate().add(.2)).add(vec2(.004,.0015).mul(f(values.uTime)));
      const mist = smoothstep(.36,.68,fbm(p.add(27),5));
      const sea = mix(vec3(.056,.21,.56),vec3(.94,1.15,1.37),mist);
      color.assign(mix(color,sea,smoothstep(.035,.52,height.negate()).mul(.68)));
    });
    return color;
  })();
  return material;
}
