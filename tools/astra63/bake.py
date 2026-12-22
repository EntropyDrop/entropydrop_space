"""Bake portable, editable voxel stamps from the orchard meshes. Requires NumPy, SciPy and Numba.
Usage: python3 tools/astra63/bake.py <extract directory> <output.ts>
"""
import base64
import json
import math
import sys
import zlib
from pathlib import Path

import numpy as np
from numba import njit
from scipy import ndimage as ndi

root, output = map(Path, sys.argv[1:])
source = json.loads((root / 'index.json').read_text())
colors = [0]
parts = {}
# The Blender camera is 24 m above the surface. Fit the panorama into the
# game's 40 degree vertical view, keeping actual heights and lateral spacing.
DEPTH, EYE, LAKE = .70, 35.62, 12
# Each box encloses one portrait or the two hands at the shared spindle.
RELIEF_ORIGINS = np.array([[-389,117,-112],[-383,119,-137],[-384,135,-124]])
RELIEF_SIDE = 12


def palette(rgb, material=0):
    r, g, b = np.clip(np.rint(rgb), 0, 255).astype(int).tolist()
    val = (r << 24) + (g << 16) + (b << 8) + material + 1
    if val not in colors:
        colors.append(val)
    return colors.index(val)


def finish(name, section):
    r, g, b, m = source['materials'][name]
    typ = 0
    if name in ('opal', 'pilot', 'filament', 'light guide', 'optic fringe'):
        return palette([255, 186, 83], 158 if name in ('opal', 'filament') else 118)
    if name == 'signal' and section == 10:
        return palette([152,72,44])
    if name in ('lamp', 'beacon', 'signal'):
        # Painted navigation lights in daylight. The robot iris is self-lit.
        typ = 0
    elif name.startswith('low-e glass'):
        return palette([r-5, g+21, b+38], 36)
    elif section == 6 and name in ('train red', 'train trim'):
        return palette([241,70,39])
    elif section == 6 and name in ('passenger glass','windscreen','cab reflection'):
        return palette([r+25,g+48,b+60], 18)
    elif section == 6 and name in ('silver','nickel','rail cap','steel','rail side','cement'):
        # The guideway is sunlit concrete with a brushed aluminium nosing.
        # Preserve that bright edge when the thin rails occupy the same cell.
        return palette([min(255,r+65),min(250,g+64),min(245,b+69)])
    elif section == 6 and name in ('rail foot','rail soffit','joint','running rail'):
        return palette([184,170,151] if name in ('rail soffit','running rail') else [139,133,128])
    elif 'water jets' in name or 'spray' in name.lower():
        typ = 52
    elif name.startswith('Pomona'):
        return palette([r*1.42, g*.83, b*.6])
    elif name.startswith('Birch   /'):
        return palette([228, 216, 178])
    elif name.startswith('Betula'):
        return palette([r*.43, g*.57, b*.15])
    elif name in ('alumina', 'porcelain'):
        return palette([243, 236, 220])
    elif name in ('sun mirror', 'orbital silver', 'sphere · hand polish'):
        return palette([94, 99, 106], 210)
    elif name in ('orbital copper', 'polished pins'):
        return palette([209, 138, 60], 208)
    elif name == 'armillary bronze':
        return palette([183,136,84], 207)
    elif section == 5 and name in ('carved shadow','eye shadow','hair recess'):
        return palette({'carved shadow': [106,108,113], 'eye shadow': [130,132,135],
                        'hair recess': [122,117,114]}[name])
    elif section == 5 and m >= .4:
        typ = 207
    elif m > .68 and (name in ('brass', 'silver', 'nickel', 'steel', 'gold') or section in [11, 15]):
        typ = 206
        r, g, b = r*.78, g*.8, b*.83
    return palette([r,g,b], typ)


@njit
def shell(v, triangles, materials, out):
    # A common lattice on each triangle keeps thin cables, fingertips, lattice
    # ribs and open clothing surfaces. Sample even degenerate fillets once.
    for k in range(len(triangles)):
        i, j, l = triangles[k]
        m = materials[k]
        if not m:
            continue
        a = v[i]
        ab = v[j]-a
        ac = v[l]-a
        n = max(1, int(math.ceil(max(np.linalg.norm(ab),np.linalg.norm(ac))*2.5)))
        for s in range(n+1):
            p = a + ab*(s/n)
            for t in range(n-s+1):
                x = int(p[0]+ac[0]*(t/n))
                y = int(p[1]+ac[1]*(t/n))
                z = int(p[2]+ac[2]*(t/n))
                if 0 <= x < out.shape[0] and 0 <= y < out.shape[1] and 0 <= z < out.shape[2]:
                    out[x,y,z] = m


@njit
def surface(verts, triangles, heights):
    # Sample triangular terrain at the exact centres of the game cells.
    for i,j,k in triangles:
        u0, d0, h0 = verts[i]
        u1, d1, h1 = verts[j]
        u2, d2, h2 = verts[k]
        det = (u1-u0)*(d2-d0) - (d1-d0)*(u2-u0)
        if abs(det) < 1e-9:
            continue
        for u in range(max(-448,math.ceil(min(u0,u1,u2))), min(447,math.floor(max(u0,u1,u2)))+1):
            for d in range(max(0,math.ceil(min(d0,d1,d2))), min(639,math.floor(max(d0,d1,d2)))+1):
                a = ((u-u0)*(d2-d0)-(d-d0)*(u2-u0))/det
                b = ((d-d0)*(u1-u0)-(u-u0)*(d1-d0))/det
                if min(a,b,1-a-b) > -1e-6:
                    heights[d,u+448] = max(heights[d,u+448], h0+a*(h1-h0)+b*(h2-h0))


def transform(v, sec):
    # Keep both bronze figures in a rigid local frame. Enlarge the micro
    # foreground so that robot fingers and apples survive the 1/8 m lattice.
    scale = 6.05 if sec == 15 else 3.52 if sec == 14 else 1
    p = v.astype(np.float64)
    p[:,1] = ((p[:,1]-544) + 544*DEPTH) if sec == 5 else p[:,1]*DEPTH
    p[:,2] = EYE + (p[:,2]-24)*scale if sec in (14,15) else p[:,2]+LAKE
    p[:,0:2] *= scale
    if sec == 15:
        p[:,0] += .38
    return np.column_stack((.5-p[:,1], p[:,2], .5-p[:,0]))


def sculpt(a, steps=4):
    # Closed volumes are merged before the surface is reduced. Soft ambient
    # occlusion and exposed edges alter the albedo of the casting, never the
    # camera-dependent reflections (the engine still shades all metal).
    inner = ndi.binary_closing(a > 0)
    if steps == 8:
        # The arms and necks cross the crop boundary. Cap the padded cut
        # planes before the interior fill, then discard the 2 m margin.
        for axis in range(3):
            sections = np.moveaxis(inner,axis,0)
            for edge in (1,-2):
                sections[edge] = ndi.binary_fill_holes(ndi.binary_closing(sections[edge]))
    mask = ndi.binary_fill_holes(inner) | (a > 0)
    selected = mask & ~ndi.binary_erosion(mask)
    b = np.where(selected, a, 0)
    b[selected & (b == 0)] = palette([116,118,121], 206)
    # An actual solid core, represented by ordinary construction blocks.
    full = mask.reshape(tuple(j for n in a.shape for j in (n//steps,steps))).all(axis=(1,3,5))
    b[full.repeat(steps,0).repeat(steps,1).repeat(steps,2)] = 0
    coords = np.nonzero(b)
    blur = ndi.gaussian_filter(mask.astype('f'), .82 if steps==8 else 1.26)
    delta = [ndi.sobel(blur, axis=ax)[coords] for ax in range(3)]
    nx, ny, nz = -np.array(delta)/np.maximum(np.linalg.norm(delta,axis=0), .001)
    occlusion = ndi.gaussian_filter(mask.astype('f'), 4)[coords]
    light = np.clip((.24*nx+.62*ny-.74*nz),-1,1)
    # The upper facets of the casting are burnished. The recessed drapery
    # carries a darker patina, with highlights on the raised trim.
    shade = np.clip(.42 + .39*light + .93*(.46-occlusion) + .10*ny, .02, .99)
    shade = np.floor(shade*13).astype(int)
    silver = np.array([palette([19+14*i,19+13*i,22+12*i], 202+round(i/1.6)) for i in range(13)])
    tint = b[coords]
    # Preserve the original accent materials in the creases and eye sockets.
    accents = ['orbital copper','polished pins','orbital silver','carved shadow','eye shadow','hair recess']
    keep = np.isin(tint,[finish(n,5) for n in accents])
    b[coords] = np.where(keep,tint,silver[shade])
    # Half-metre density for the whole group, eighth-metre for small reliefs.
    density = blur if steps==8 else blur.reshape(tuple(j for n in a.shape for j in (n//2,2))).mean(axis=(1,3,5))
    density = np.rint(np.clip(density,0,1)*31).astype('u1')
    return b, full.astype(np.uint16)*palette([59,61,64],204), density


def reliefs(meshes, field):
    volumes = []
    for index,origin in enumerate(RELIEF_ORIGINS):
        lo = origin - 2
        hi = origin + RELIEF_SIDE + 2
        a = np.zeros((int(hi[0]-lo[0])*8,)*3,dtype='uint16')
        for v,tris,mt in meshes:
            if (v.max(axis=0)<lo).any() or (v.min(axis=0)>=hi).any():
                continue
            vertices = v[tris]
            keep = (vertices.max(axis=1)>=lo).all(axis=1) & (vertices.min(axis=1)<hi).all(axis=1)
            shell((v-lo)*8,tris[keep],mt[keep],a)
        skin,core,density = sculpt(a,8)
        crop = np.s_[16:-16,16:-16,16:-16]
        parts[f'relief{index}'] = (origin,8,skin[crop])
        parts[f'reliefCore{index}'] = (origin,1,core[2:-2,2:-2,2:-2])
        volumes.append(density[crop])
    field['relief'] = compressed(np.concatenate(volumes,axis=2).tobytes(order='F'))


def raster(key, steps, meshes, field):
    verts = np.vstack([v[0] for v in meshes])
    origin = np.floor(verts.min(axis=0)).astype(int)-1
    dims = (np.ceil(verts.max(axis=0)).astype(int) + 2 - origin)*steps
    if np.prod(dims) > 75000000:
        raise ValueError((key,dims))
    a = np.zeros(dims, dtype='uint16')
    for v, tris, mt in meshes:
        shell((v-origin)*steps,tris,mt,a)
    if key == 'train':
        # A single red belt beneath an ivory sill. The wheel housing, skirt
        # and two pinstripes otherwise merge into a single broad red panel.
        for row in a:
            ya,za = np.nonzero(row)
            if len(ya) == 0:
                continue
            red = row == finish('train red',6)
            y = np.arange(len(row))[:,None] - ya.min()
            row[red & (y >= 5)] = finish('train white',6)
            row[red & (y <= 1)] = finish('rail foot',6)
    if key == 'monument':
        a, core, density = sculpt(a)
        field.update(origin=origin.tolist(), size=list(density.shape),
                     data=compressed(density.tobytes(order='F')))
        parts['core'] = (origin, 1, core)
        reliefs(meshes,field)
    return origin, steps, a


def compressed(buf):
    return base64.b64encode(zlib.compress(buf,9)).decode('ascii')


def pack(positions, values, rate):
    # The longest axis is run-length encoded. Positions are absolute micro
    # coordinates relative to the spawn, even for the metre-size building kit.
    keys = np.lexsort((positions[:,1],positions[:,2],positions[:,0]))
    xyz, val = positions[keys],values[keys]
    edge = np.any(np.diff(xyz,axis=0) != [0,8//rate,0],axis=1) | (val[:-1] != val[1:])
    starts = np.r_[0,1+np.where(edge)[0]]
    counts = np.diff(np.r_[starts,len(val)])
    a = np.column_stack((xyz[starts],counts,val[starts])).T.astype('<i2')
    return compressed(a.tobytes())


def build():
    heights = np.full((640,896),-5,dtype='f')
    groups, field = {}, {}
    for sec, name, file, names in source['objects']:
        data = np.load(root / file)
        v,tri = data['positions'],data['triangles']
        if name.startswith(('Near shore ', 'Peninsula ', 'Orchard hill ', 'Uplands ', 'The bluff   /   ledge')):
            h = v.copy()
            h[:,1] *= DEPTH
            surface(h,tri,heights)
            continue
        if name.startswith('Promenade   /   lawn texture'):
            continue
        rate, key = 1, file
        if sec == 5 and 'plinth' not in name:
            rate, key = 4, 'monument'
        elif name.startswith(('Glasshouse   /   tinted panes', 'Glasshouse   /   paired geodesic ribs')):
            rate, key = 4, 'glasshouse'
        elif sec == 6 and ('63 • ' in name or 'Flexible bellows' in name):
            rate, key = 4, 'train'
        elif sec == 14:
            rate, key = 8, 'orchard'
        elif sec == 15:
            rate, key = 8, 'robot'
        elif name.startswith('Armillary fountain   /   orbits'):
            rate, key = 4, 'armillary'
        elif name.startswith('Sloop '):
            rate, key = 4, 'sloop'
        elif name.startswith(('Floating dock', 'Armillary fountain   /   water jets')):
            rate = 4
        elif name.startswith('Promenade   /   topiary'):
            rate = 2
        elif sec == 6 or name.startswith(('Armillary fountain', 'Boulevard ', 'Benches ', 'Music pavilion', 'At leisure')):
            rate = 2
        indices = np.array([finish(n,sec) for n in names],dtype='uint16')[data['indices']]
        vertices = transform(v,sec)
        if name.startswith('02  /  Ceramic panels'):
            # The gap between the chassis and the shell is thinner than a
            # micro cell. Give the porcelain enough clearance to read cleanly.
            center = np.array([-34.43,34.52,19.13])
            vertices = center + (vertices-center)*1.065
            white = indices == finish('porcelain',sec)
            trim = np.isin(indices,[finish(n,sec) for n in ('ruby','enamel_red','signal')])
            order = np.argsort(np.where(trim,2,white.astype(int)),kind='stable')
            tri,indices = tri[order],indices[order]
        if name.startswith('01  /  Continuous concrete box girder'):
            trim = np.isin(indices,[finish(n,sec) for n in ('rail cap','rail side')])
            order = np.argsort(trim,kind='stable')
            tri,indices = tri[order],indices[order]
        if key == 'train':
            windows = np.isin(indices,[finish(n,sec) for n in ('windscreen','cab reflection','passenger glass')])
            trim = indices == finish('train red',sec)
            white = indices == finish('train white',sec)
            order = np.argsort(np.select([windows,trim,white],[3,2,1]),kind='stable')
            tri,indices = tri[order],indices[order]
        groups.setdefault((key,rate),[]).append((vertices,tri,indices))
    # Derive renderable world data, independent of the input file at runtime.
    stamps = {}
    for (name,rate),meshes in groups.items():
        origin,step,part = raster(name,rate,meshes,field)
        parts[name] = (origin,step,part)
    for name,(origin,rate,part) in parts.items():
        local = np.nonzero(part)
        xyz = np.stack(local,axis=1)*(8//rate) + 8*origin
        value = part[local]
        select = (xyz[:,1]>=0)&(xyz[:,1]<2048)
        xyz,value = xyz[select],value[select]
        if not len(value):
            continue
        group = 'detail' if name.startswith('relief') else 'garden'
        if name in ('glasshouse','train','armillary','sloop'):
            group = 'landmark'
        if name in ('monument','core'):
            # Keep a 25 cm proxy for distant mips. When the near chunk is
            # resident it is replaced by the fine editable portrait blocks.
            group = 'monument'
            proxy = np.zeros(len(xyz),dtype=bool)
            for low in RELIEF_ORIGINS*8:
                proxy |= ((xyz >= low) & (xyz < low+RELIEF_SIDE*8)).all(axis=1)
            stamps.setdefault(('proxy',rate),[]).append((xyz[proxy],value[proxy]))
            xyz,value = xyz[~proxy],value[~proxy]
        stamps.setdefault((group,rate),[]).append((xyz,value))
    def chunks(s):
        return ' +\n    '.join(repr(s[i:i+2048]) for i in range(0,len(s),2048))

    lines=['// Generated by tools/astra63/bake.py. This is 3D voxel data, in arrays of signed 16-bit runs.',
           '// Each run holds the lower corner in micro units, its vertical length and a palette index.',
           "export type AstraPart = 'garden' | 'monument' | 'landmark' | 'proxy' | 'detail';",
           'export const ASTRA_STAMPS: readonly { part: AstraPart; rate: number; data: string }[] = [']
    for (group,rate),arr in stamps.items():
        pos = np.concatenate([q[0] for q in arr])
        value = np.concatenate([q[1] for q in arr])
        data = pack(pos,value,rate)
        print(group,rate,'voxels',len(value),'bytes',len(data))
        lines.append(f"  {{ part: '{group}', rate: {rate}, data: {chunks(data)} }},")
    lines.extend(['];', 'export const ASTRA_PALETTE = new Uint32Array(['])
    for i in range(0,len(colors),12):
        lines.append('  '+', '.join(hex(v) for v in colors[i:i+12])+',')
    lines.append(']);')
    g = np.clip(np.rint((heights+5)*4),0,255).astype('u1')
    lines.append("export const ASTRA_HEIGHTS: string = "+chunks(compressed(g.tobytes()))+";")
    trees=[]
    for kind,u,d,w,b,h in source['trees']:
        trees.append([round(-d*DEPTH*4),round(-u*4),round(h*4),round((w+b)*2),
                      ['Cypress','Linden','Shrub','Fir'].index(kind)])
    lines.append("export const ASTRA_TREES: string = "+chunks(compressed(np.array(trees,dtype='<i2').tobytes()))+";")
    lines.append(f"export const ASTRA_FIELD = {{ origin: {field['origin']}, size: {field['size']},")
    lines.append("  data: "+chunks(field['data'])+" };")
    lines.append(f"export const ASTRA_RELIEF = {{ origins: {RELIEF_ORIGINS.tolist()}, side: {RELIEF_SIDE},")
    lines.append("  data: "+chunks(field['relief'])+" };")
    print('field',field['origin'],field['size'],len(field['data']),len(field['relief']))
    output.write_text('\n'.join(lines)+'\n')
    print(output,output.stat().st_size,"bytes")



if __name__ == '__main__':
    build()
