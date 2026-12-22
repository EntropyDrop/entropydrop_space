"""Extract world-space triangles and material parameters from Astra63_Orchard.blend.
Run with Blender in background mode. No images, camera buffers or lighting data are read.
"""
import json
import sys
from pathlib import Path

import bpy
import numpy as np

out = Path(sys.argv[sys.argv.index("--") + 1])
out.mkdir(parents=True, exist_ok=True)
deps = bpy.context.evaluated_depsgraph_get()
meshes, trees, materials = [], [], {}


def material(slot):
    m = slot.material
    if m is None:
        return "stone"
    if m.name not in materials:
        rgb, metal = m.diffuse_color[:3], m.metallic
        if m.node_tree is not None:
            for n in m.node_tree.nodes:
                if n.type == 'BSDF_PRINCIPLED':
                    rgb = n.inputs['Base Color'].default_value[:3]
                    metal = n.inputs['Metallic'].default_value
                    break
        colors = [int(round(255 * min(1.0, max(0, v)) ** (1/2.2))) for v in rgb]
        materials[m.name] = [*colors, round(metal, 2)]
    return m.name


for collection in bpy.data.collections:
    if not collection.name[:2].isdigit():
        continue
    section = int(collection.name[:2])
    if section not in range(2, 17):
        continue
    for o in collection.objects:
        if o.hide_render or o.type not in {'MESH', 'CURVE'}:
            continue
        obj = o.evaluated_get(deps)
        transform = np.array(obj.matrix_world, np.float64)
        if '/' in collection.name:
            # A tree is planted at the root of the actual instance. Recreate the crown
            # procedurally instead of storing thousands of copies of the same foliage.
            kind = collection.name.split('/')[1].split()[0]
            box = np.array(obj.bound_box) @ transform[:3, :3].T + transform[:3, 3]
            size = box.max(axis=0) - box.min(axis=0)
            center = (box.max(axis=0) + box.min(axis=0)) / 2
            trees.append([kind, *np.round(center[:2], 3), *np.round(size, 3)])
            continue
        # The lake, fine grass, and shrubs have their own in-engine render/generation paths.
        if section == 9 or o.name.startswith(('Lake ', 'Glacial erratic', 'Distant canopy')):
            continue
        if section == 14 and not o.name.startswith(('Silver birch', 'King fruit')):
            continue
        if section == 16 and not o.name.startswith('Orchard hill'):
            continue
        m = obj.to_mesh()
        try:
            verts = np.empty(len(m.vertices)*3, dtype=np.float32)
            m.vertices.foreach_get('co', verts)
            verts = verts.reshape((-1,3)) @ transform[:3,:3].T + transform[:3,3]
            tris = np.empty(len(m.loop_triangles)*3, dtype=np.int32)
            mats = np.empty(len(m.loop_triangles), dtype=np.int32)
            m.loop_triangles.foreach_get('vertices', tris)
            m.loop_triangles.foreach_get('material_index', mats)
            path = f'mesh{len(meshes)}.npz'
            np.savez(out / path, positions=verts.astype(np.float32), triangles=tris.reshape((-1,3)), indices=mats)
            meshes.append([section, o.name, path, [material(s) for s in obj.material_slots]])
        finally:
            obj.to_mesh_clear()
(out / 'index.json').write_text(json.dumps(dict(objects=meshes, trees=trees, materials=materials)))
print(f"{len(meshes)} parts, {len(trees)} trees, {len(materials)} materials")
