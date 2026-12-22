import * as THREE from 'three/webgpu';
import { Fn, If, abs, clamp, dot, float, max, mix, pow, reflect, smoothstep, texture3D, uniform, vec3 } from 'three/tsl';
import { getWorldProjection, TORUS_SPAWN_X, TORUS_SPAWN_Z } from '@entropydrop/space-engine/torus/TorusWorld.ts';
import { castingField, portraitField } from '@entropydrop/space-engine/worldgen/astra63/AstraStamps.ts';

/** The silhouette, depth, occlusion, base colour and SSR still come from
 * ordinary player-editable voxels. Optical polish on the two large castings
 * uses a wider normal footprint than a single axis-aligned block face. */
export class AstraMetal {
  private readonly field = castingField();
  private readonly volume: THREE.Data3DTexture;
  private readonly relief = portraitField();
  private readonly fine: THREE.Data3DTexture;
  private readonly flat = uniform(0).onRenderUpdate(() => getWorldProjection() === 'flat' ? 1 : 0);

  constructor() {
    const { samples, size: [w,h,d] } = this.field;
    this.volume = new THREE.Data3DTexture(samples, w, h, d);
    this.volume.name = 'Space.Astra.CastingDensity';
    this.volume.format = THREE.RedFormat;
    this.volume.minFilter = this.volume.magFilter = THREE.LinearFilter;
    this.volume.needsUpdate = true;
    const dim = this.relief.side*8;
    this.fine = new THREE.Data3DTexture(this.relief.samples,dim,dim,dim*this.relief.origins.length);
    this.fine.name = 'Space.Astra.ReliefDensity';
    this.fine.format = THREE.RedFormat;
    this.fine.minFilter = this.fine.magFilter = THREE.LinearFilter;
    this.fine.needsUpdate = true;
  }

  shade(base: THREE.Node<'vec3'>, alpha: THREE.Node<'float'>, world: THREE.Node<'vec3'>,
    ray: THREE.Node<'vec3'>, sun: THREE.Node<'vec3'>, distance: THREE.Node<'float'>) {
    const { origin: [x,y,z], size: [w,h,d] } = this.field;
    return Fn(() => {
      const result = base.toVar();
      // Negative alpha is the engine's metal tag. Empty cells, newly painted
      // non-metal faces, sky, plinth and shadows receive no extra radiance.
      If(alpha.lessThan(-.05).and(this.flat.greaterThan(.5)), () => {
        const p = world.sub(vec3(TORUS_SPAWN_X,0,TORUS_SPAWN_Z));
        const q = p.sub(vec3(x,y,z)).mul(2).div(vec3(w,h,d));
        const mask = abs(q.sub(.5));
        const normal = vec3(0).toVar(), weight = float(0).toVar();
        If(max(mask.x,max(mask.y,mask.z)).lessThan(.5), () => {
          // Trilinear central differences across a 1 m diameter preserve the
          // small chisel marks in SSR and resolve the larger garment folds.
          const density = (u: THREE.Node<'vec3'>) => texture3D(this.volume,u,0).r.mul(255/31);
          const gradient = (v: THREE.Node<'vec3'>) => density(q.sub(v)).sub(density(q.add(v)));
          const n = vec3(gradient(vec3(1/w,0,0)),gradient(vec3(0,1/h,0)),gradient(vec3(0,0,1/d))).toVar();
          // Three detail boxes share one atlas. Cross-fade the normal field
          // both at the boundaries and at the distant-geometry handoff.
          const { origins, side } = this.relief;
          If(distance.lessThan(200), () => {
            for (const [index, origin] of origins.entries()) {
              const local = p.sub(vec3(origin[0],origin[1],origin[2])).div(side);
              const ext = abs(local.sub(.5));
              const edge = max(ext.x,max(ext.y,ext.z));
              If(edge.lessThan(.47), () => {
                const fine = (v: THREE.Node<'vec3'>) => {
                  const atlas = local.add(v).add(vec3(0,0,index)).div(vec3(1,1,origins.length));
                  return texture3D(this.fine,atlas,0).r.mul(255/31);
                };
                const delta = (v: THREE.Node<'vec3'>) => fine(v.negate()).sub(fine(v));
                const u = 1/(8*side);
                const detail = vec3(delta(vec3(u,0,0)),delta(vec3(0,u,0)),delta(vec3(0,0,u)));
                const blend = smoothstep(.39,.47,edge).oneMinus().mul(smoothstep(85,200,distance).oneMinus())
                  .mul(smoothstep(.018,.17,detail.length()));
                n.assign(mix(n,detail,blend));
              });
            }
          });
          weight.assign(smoothstep(.028,.31,n.length()));
          normal.assign(n.div(max(n.length(),.001)));
        }).Else(() => {
          // The suspended heliostat has an ellipsoidal envelope matching the
          // survey's depth scale. Restrict it to the surviving metal shell.
          const mirror = (offset: THREE.Node<'vec3'>, radius: THREE.Node<'vec3'>) => {
            const orb = p.sub(offset).div(radius);
            If(abs(orb.length().sub(1)).lessThan(.22), () => {
              normal.assign(orb.div(radius).normalize());
              weight.assign(.95);
            });
          };
          mirror(vec3(-345.7,54.3,60.45),vec3(6.4,9.1,9.1));
          mirror(vec3(-124.85,28.82,-89.29),vec3(1.89,2.695,2.62));
        });
        If(weight.greaterThan(.001), () => {
          const reflected = reflect(ray,normal);
          const band = smoothstep(-.18,.18,reflected.y);
          const sky = mix(vec3(1.15,1.26,1.41),vec3(.22,.41,.8),clamp(reflected.y,0,1));
          const ground = mix(vec3(.32,.25,.17),vec3(.085,.083,.065),smoothstep(-.6,-.05,reflected.y));
          const solar = clamp(dot(reflected,sun),0,1);
          const light = clamp(dot(normal,sun),0,1);
          const edge = pow(clamp(abs(dot(ray,normal)),0,1).oneMinus(),3);
          const metal = mix(ground,sky,band).mul(light.mul(.76).add(.36))
            .add(vec3(1,.83,.56).mul(pow(solar,22).mul(2.6).add(pow(solar,182).mul(9))))
            .add(vec3(.65,.7,.87).mul(edge).mul(.7));
          const finish = clamp(alpha.negate().sub(.1),0,1);
          result.assign(mix(base,base.mul(.59).add(metal.mul(finish.mul(.55).add(.44))),weight));
        });
      });
      return result;
    })();
  }

  dispose() {
    this.volume.dispose();
    this.fine.dispose();
  }
}
