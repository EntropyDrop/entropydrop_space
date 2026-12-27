import * as THREE from 'three/webgpu';
import type { VoxelRayTracing } from './VoxelRayTracing.ts';
import {
  Break,
  Fn,
  If,
  Loop,
  abs,
  clamp,
  cross,
  dot,
  float,
  floor,
  ivec2,
  max,
  min,
  mix,
  pow,
  reflect,
  smoothstep,
  texture,
  textureLoad,
  uv,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';

export interface VoxelMetalSSROptions {
  scene: any;
  /** Ultra already reconstructs these for atmosphere and contact shading. */
  surface?: { texel: any; depth: any; position: any };
  sceneTexture: THREE.Texture;
  depthTexture: THREE.DepthTexture;
  resolution: any;
  projection: any;
  inverseProjection: any;
  enabled?: any;
  rayTracing?: VoxelRayTracing | null;
}

/**
 * Screen-space reflections for metallic voxels (encoded as negative HDR alpha
 * `-(0.1 + polish)` in `sceneTarget.a`).
 *
 * - Zero raymarching cost on non-metal pixels (`scene.a >= -0.05` early-out).
 * - Uses `textureLoad(depthTexture, ivec2)` so the exact same TSL graph works on
 *   both single-sampled targets (Ultra / FXAA) and multisampled targets (Medium & High / MSAA).
 * - Seamless fallback to the material-level HDR procedural sky/cloud/horizon IBL
 *   whenever a reflected ray misses screen bounds or points behind the camera.
 */
export function applyVoxelMetalSSR({
  scene,
  surface,
  sceneTexture,
  depthTexture,
  resolution,
  projection,
  inverseProjection,
  enabled = float(1),
  rayTracing,
}: VoxelMetalSSROptions) {
  return Fn(() => {
    const result = scene.rgb.toVar();
    const isMetal = scene.a.lessThan(-0.05).and(enabled.greaterThan(0.5));

    If(isMetal, () => {
      const polish = clamp(scene.a.negate().sub(0.1), 0, 1);

      // Skip raymarching on matte Cast metal (0% polish) where roughness is 0.72.
      If(polish.greaterThan(0.05), () => {
        const res = vec2(resolution);
        const maxTexel = res.sub(1);
        const texelOf = (point: any) => clamp(floor(point.mul(res)), vec2(0), maxTexel);
        const depthAtTexel = (texel: any) => textureLoad(depthTexture, ivec2(texel.x, texel.y)).r;
        const viewZAtDepth = (d: any) => {
          const q = inverseProjection.mul(vec4(0, 0, d, 1));
          return q.z.div(q.w);
        };
        const positionAtTexel = (texel: any, depth = depthAtTexel(texel)) => {
          const point = texel.add(0.5).div(res);
          const clip = vec4(point.x.mul(2).sub(1), point.y.mul(-2).add(1), depth, 1);
          const p = inverseProjection.mul(clip);
          return p.xyz.div(p.w);
        };

        const centerTexel = surface?.texel ?? texelOf(uv());
        const centerDepth = surface?.depth ?? depthAtTexel(centerTexel).toVar();

        If(centerDepth.lessThan(0.999999), () => {
          const center = surface?.position ?? positionAtTexel(centerTexel, centerDepth);
          const viewDepth = center.z.negate();

          // Keep SSR within the near/mid interaction range so nearby chrome monuments & spheres reflect crisply.
          If(viewDepth.greaterThan(0.15).and(viewDepth.lessThan(220.0)), () => {
            const neighbor = (offset: any) => positionAtTexel(clamp(centerTexel.add(offset), vec2(0), maxTexel));
            const l = neighbor(vec2(-1, 0));
            const r = neighbor(vec2(1, 0));
            const b = neighbor(vec2(0, 1));
            const t = neighbor(vec2(0, -1));

            const dlZ = abs(l.z.sub(center.z));
            const drZ = abs(r.z.sub(center.z));
            const dbZ = abs(b.z.sub(center.z));
            const dtZ = abs(t.z.sub(center.z));

            const dx: any = dlZ.lessThan(drZ).select(center.sub(l), r.sub(center));
            const dy: any = dbZ.lessThan(dtZ).select(center.sub(b), t.sub(center));

            const viewDir = center.normalize();
            const rawNormal = cross(dx, dy).add(vec3(0, 0, 0.0000001)).normalize();
            const normal = dot(rawNormal, viewDir).greaterThan(0).select(rawNormal.negate(), rawNormal);

            // Attenuate thin 1px silhouette slivers where both depth neighbors jump across edges.
            const edgeLimit = max(viewDepth.mul(0.065), 0.14);
            const normalTrust = smoothstep(
              edgeLimit.mul(2.4),
              edgeLimit,
              max(min(dlZ, drZ), min(dbZ, dtZ)),
            );

            const reflDir = reflect(viewDir, normal).normalize();
            // Tint reflections by the metal's chromaticity (preserving Chrome silver,
            // Gold warmth, Copper richness, and Gunmetal smoked-chrome contrast) with
            // Fresnel brightening toward pure mirror white at grazing angles.
            const maxC = max(max(scene.r, scene.g), max(scene.b, 0.001));
            const chroma = clamp(scene.rgb.div(maxC), 0.14, 1.0);
            const bodyBrightness = smoothstep(0.025, 0.22, maxC);
            const nDotV = clamp(dot(normal, viewDir.negate()), 0, 1);
            const fresnel = pow(max(nDotV.oneMinus(), 0.0001), 3.5);
            const reflTint = mix(
              chroma.mul(mix(0.52, 1.0, bodyBrightness)),
              vec3(1.0),
              fresnel.mul(0.55).add(0.16),
            );

            const polishWeight = smoothstep(0.05, 0.95, polish);

            // Trace only the part of a reflection that the screen cannot resolve.
            const missing = rayTracing ? float(1).toVar() : null;
            // Reflections pointing back behind the camera cannot be resolved in screen space.
            const dirFade = smoothstep(0.28, -0.04, reflDir.z);

            If(normalTrust.greaterThan(0.02).and(dirFade.greaterThan(0.02)), () => {
              const startBias = max(viewDepth.mul(0.012), 0.035);
              const rayOrigin = center.add(normal.mul(startBias));
              const maxDist = clamp(viewDepth.mul(2.8), 18.0, 64.0);

              const hitFound = float(0).toVar();
              const hitUv = vec2(0.5).toVar();
              const hitDistance = float(0).toVar();
              const prevDist = float(0).toVar();

              // 32 nonlinear steps: dense near contact seams (5 cm..3 m), reaching 18..64 m.
              Loop(32, ({ i }) => {
                const stepFrac = float(i).add(1.0).div(32.0);
                const dist = float(0.04).add(
                  maxDist.mul(stepFrac.mul(stepFrac).mul(stepFrac.mul(0.45).add(0.55))),
                );
                const q = rayOrigin.add(reflDir.mul(dist));

                If(q.z.greaterThanEqual(-0.12), () => {
                  Break();
                });

                const clip = projection.mul(vec4(q, 1));
                const ndc = clip.xyz.div(clip.w);
                const sampleUv = vec2(ndc.x.mul(0.5).add(0.5), float(0.5).sub(ndc.y.mul(0.5)));

                const inBounds = sampleUv.x.greaterThanEqual(0.0)
                  .and(sampleUv.y.greaterThanEqual(0.0))
                  .and(sampleUv.x.lessThanEqual(1.0))
                  .and(sampleUv.y.lessThanEqual(1.0));

                If(inBounds.not(), () => {
                  Break();
                });

                const sampleDepth = depthAtTexel(texelOf(sampleUv));
                If(sampleDepth.lessThan(0.999999), () => {
                  const sceneZ = viewZAtDepth(sampleDepth);
                  const depthDelta = sceneZ.sub(q.z);
                  const stepLen = dist.sub(prevDist);
                  const thickness = max(float(0.32), stepLen.mul(1.85).add(abs(sceneZ).mul(0.03)));

                  If(depthDelta.greaterThan(0.0).and(depthDelta.lessThan(thickness)), () => {
                    // 5-step binary refinement eliminates stepping bands on flat mirrors.
                    const lo = prevDist.toVar();
                    const hi = dist.toVar();
                    const refinedUv = sampleUv.toVar();
                    const refinedDelta = depthDelta.toVar();
                    const refinedZ = sceneZ.toVar();

                    Loop(5, () => {
                      const mid = lo.add(hi).mul(0.5);
                      const mq = rayOrigin.add(reflDir.mul(mid));
                      const mClip = projection.mul(vec4(mq, 1));
                      const mNdc = mClip.xyz.div(mClip.w);
                      const mUv = vec2(mNdc.x.mul(0.5).add(0.5), float(0.5).sub(mNdc.y.mul(0.5)));
                      const mDepth = depthAtTexel(texelOf(mUv));
                      const mSceneZ = viewZAtDepth(mDepth);
                      const mDelta = mSceneZ.sub(mq.z);
                      const crossed = mDepth.lessThan(0.999999).and(mDelta.greaterThan(0.0));
                      If(crossed, () => {
                        hi.assign(mid);
                        refinedUv.assign(mUv);
                        refinedDelta.assign(mDelta);
                        refinedZ.assign(mSceneZ);
                      }).Else(() => {
                        lo.assign(mid);
                      });
                    });

                    const refinedLimit = max(float(0.28), abs(refinedZ).mul(0.045));
                    If(refinedDelta.greaterThan(-0.08).and(refinedDelta.lessThan(refinedLimit)), () => {
                      hitFound.assign(1);
                      hitUv.assign(refinedUv);
                      hitDistance.assign(hi);
                      Break();
                    });
                  });
                });

                prevDist.assign(dist);
              });

              If(hitFound.greaterThan(0.5), () => {
                const roughness = float(0.03).add(pow(max(polish.oneMinus(), 0.0001), 1.45).mul(0.69));
                // Distance- & roughness-scaled soft reflection filter: razor-sharp on Chrome,
                // progressively softened on Polished and Brushed metals.
                const blurPx = roughness.mul(roughness).mul(26.0).mul(clamp(hitDistance.div(5.0), 0.25, 1.6));
                const blurOffset = vec2(blurPx).div(res);

                const sampleScene = (point: any) => (texture(sceneTexture, point).level(float(0)) as any).rgb;
                const c0 = sampleScene(hitUv);
                const c1 = sampleScene(clamp(hitUv.add(vec2(blurOffset.x, 0)), vec2(0.001), vec2(0.999)));
                const c2 = sampleScene(clamp(hitUv.sub(vec2(blurOffset.x, 0)), vec2(0.001), vec2(0.999)));
                const c3 = sampleScene(clamp(hitUv.add(vec2(0, blurOffset.y)), vec2(0.001), vec2(0.999)));
                const c4 = sampleScene(clamp(hitUv.sub(vec2(0, blurOffset.y)), vec2(0.001), vec2(0.999)));
                const softRefl = c0.mul(0.36).add(c1.add(c2).add(c3).add(c4).mul(0.16));
                const reflectedColor = mix(c0, softRefl, smoothstep(0.04, 0.16, roughness));

                // Smoothly fade near screen borders, far range, and grazing behind-camera rays.
                const edgeDist = min(min(hitUv.x, hitUv.x.oneMinus()), min(hitUv.y, hitUv.y.oneMinus()));
                const edgeFade = smoothstep(0.0, 0.08, edgeDist);
                const distFade = smoothstep(maxDist, maxDist.mul(0.65), hitDistance);
                const hitConfidence = edgeFade.mul(dirFade).mul(distFade).mul(normalTrust);

                const ssrBlend = hitConfidence
                  .mul(mix(0.24, 0.96, polishWeight))
                  .mul(mix(0.88, 1.0, fresnel));

                if (missing) missing.assign(hitConfidence.oneMinus());
                result.assign(mix(scene.rgb, reflectedColor.mul(reflTint), ssrBlend));
              });
            });

            if (rayTracing && missing) {
              If(missing.greaterThan(0.001).and(normalTrust.greaterThan(0.02)).and(viewDepth.lessThan(18)), () => {
                const traced = rayTracing.reflection(center, normal, reflDir).toVar();
                const blend = missing.mul(traced.a).mul(normalTrust).mul(polishWeight).mul(0.86);
                // Keep the resolved screen contribution, replacing only the
                // remaining environment lighting with off-screen terrain.
                result.addAssign(traced.rgb.mul(reflTint).sub(scene.rgb).mul(blend));
              });
            }
          });
        });
      });
    });

    return result;
  })();
}
