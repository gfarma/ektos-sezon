"""Shared helpers for the EKTOS SEZON kit and prop builders (Blender 5.1 headless).

Run through tools/blender.mjs, never by hand. Conventions (binding, SPEC.md):
- Metres. Builders work in THREE-SPACE coordinates (x right, y up, z = front of the piece). A Part keeps its geometry
  in three-space and is rotated once into Blender's Z-up frame when it becomes an object: blender = Rx(+90deg) * three,
  i.e. (x, y, z) -> (x, -z, y). The glTF exporter (+Y up) maps it back, so a GLB node's local frame IS three-space and
  every prop "front" (+Z three) is -Y in Blender.
- UV0 ("UVMap") = metres: box projection in the node's local frame, 1 UV unit = 1 m (v = height for vertical faces).
  Exception: DECAL materials (canvas, poster, note, screen, sign face) get 0..1 over their faces so one image fits,
  projected along the axis carrying most of their area (_decal_axis: +Z wins near ties, then +Y), upright and not
  mirrored seen from the front with texture.flipY = false (checked by tools/rules/glb-props.mjs).
- Determinism: faces are appended in a canonical order with deterministic winding (orient_faces) and UV1 is a
  pure-Python unwrap + pack, so a rebuild from the same sources writes byte-identical GLBs (measured under load).
- UV1 ("UV1") = non-overlapping lightmap UVs, packed jointly for every exported mesh of one GLB into ONE AO atlas by a
  deterministic pure-Python unwrap + shelf pack (lightmap_uvs), so a rebuild from the same sources gives the same UV1.
  Every material of that GLB gets the atlas as glTF occlusionTexture on TEXCOORD_1 (three: material.aoMap, channel 1).
- Material names = 'M_' + material id (props.json "mats" / kit.json slots). They are placeholders: the runtime
  replaces materials BY NAME. Placeholder colours below exist only so previews and a raw GLB read sensibly.
- Nothing below y = 0 in the node frame for floor-standing pieces (GAME.md 6).

Also runnable as a script: blender -b --python blender/common.py -- preview <file.glb> <outdir> [px]
renders every KIT_/PROP_/ITEM_/HELD_ root node of a GLB from two 3/4 views with EEVEE (AO multiplied into the
base colour so the bake is visible) and prints PREVIEW=OK. tools/blender.mjs turns the PNGs into contact sheets.
"""
import json
import math
import os
import sys
import time

import bmesh
import bpy
from mathutils import Matrix, Vector

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
# ES_MODELS_OUT (set by tools/blender.mjs from its own environment) redirects the GLBs, e.g. for a rebuild whose sha256
# is compared with the shipped files without touching them.
MODELS_DIR = (os.environ.get("ES_MODELS_OUT") or os.path.join(REPO, "public", "assets", "models")).replace("\\", "/")

# Pipeline settings (not gameplay numbers).
BAKE_SAMPLES = 64
BAKE_MARGIN_PX = 6
UV1_ISLAND_MARGIN = 0.003  # fraction of the atlas between islands
SHARP_ANGLE_DEG = 40.0  # edges sharper than this get split normals

# Materials whose UV0 is a 0..1 image fit instead of metres.
DECAL_MATS = {"portrait_canvas", "paper_poster", "paper_note", "crt_screen", "exit_sign_emissive"}

# Placeholder look for previews only: (rgb, metallic, roughness, alpha, emission strength).
PLACEHOLDER = {
    "wall": ((0.55, 0.50, 0.42), 0.0, 0.85, 1.0, 0.0),
    "floor": ((0.30, 0.12, 0.10), 0.0, 0.9, 1.0, 0.0),
    "ceiling": ((0.75, 0.73, 0.68), 0.0, 0.9, 1.0, 0.0),
    "trim": ((0.25, 0.14, 0.08), 0.0, 0.55, 1.0, 0.0),
    "frame": ((0.32, 0.20, 0.12), 0.0, 0.6, 1.0, 0.0),
    "glass": ((0.55, 0.62, 0.60), 0.0, 0.15, 0.35, 0.0),
    "curtain": ((0.45, 0.35, 0.22), 0.0, 0.95, 1.0, 0.0),
    "brick": ((0.50, 0.22, 0.15), 0.0, 0.9, 1.0, 0.0),
    "wood_dark": ((0.16, 0.08, 0.04), 0.0, 0.45, 1.0, 0.0),
    "wood_panel": ((0.26, 0.14, 0.07), 0.0, 0.5, 1.0, 0.0),
    "wood_frame": ((0.30, 0.18, 0.06), 0.3, 0.4, 1.0, 0.0),
    "brass": ((0.70, 0.52, 0.22), 1.0, 0.35, 1.0, 0.0),
    "fabric_bed": ((0.55, 0.40, 0.30), 0.0, 0.95, 1.0, 0.0),
    "fabric_chair": ((0.45, 0.25, 0.20), 0.0, 0.95, 1.0, 0.0),
    "fabric_carpet_red": ((0.40, 0.05, 0.06), 0.0, 0.95, 1.0, 0.0),
    "fabric_linen": ((0.80, 0.78, 0.72), 0.0, 0.95, 1.0, 0.0),
    "mattress": ((0.75, 0.72, 0.62), 0.0, 0.9, 1.0, 0.0),
    "plastic_old": ((0.62, 0.58, 0.50), 0.0, 0.5, 1.0, 0.0),
    "plastic_white": ((0.85, 0.85, 0.82), 0.0, 0.45, 1.0, 0.0),
    "crt_screen": ((0.05, 0.07, 0.07), 0.0, 0.1, 1.0, 0.0),
    "leather_old": ((0.22, 0.10, 0.06), 0.0, 0.6, 1.0, 0.0),
    "glass_dirty": ((0.55, 0.58, 0.50), 0.0, 0.25, 0.4, 0.0),
    "marble_top": ((0.75, 0.72, 0.68), 0.0, 0.25, 1.0, 0.0),
    "metal_painted": ((0.35, 0.40, 0.38), 0.6, 0.5, 1.0, 0.0),
    "metal_rust": ((0.38, 0.18, 0.08), 0.5, 0.8, 1.0, 0.0),
    "metal_chrome": ((0.80, 0.80, 0.80), 1.0, 0.2, 1.0, 0.0),
    "wood_frame_gold": ((0.6, 0.45, 0.2), 1.0, 0.4, 1.0, 0.0),
    "portrait_canvas": ((0.30, 0.25, 0.20), 0.0, 0.8, 1.0, 0.0),
    "ceramic": ((0.85, 0.82, 0.75), 0.0, 0.3, 1.0, 0.0),
    "plant_dry": ((0.35, 0.28, 0.15), 0.0, 0.9, 1.0, 0.0),
    "porcelain": ((0.90, 0.90, 0.88), 0.0, 0.15, 1.0, 0.0),
    "mirror_dirty": ((0.70, 0.72, 0.70), 1.0, 0.1, 1.0, 0.0),
    "cardboard": ((0.55, 0.42, 0.28), 0.0, 0.9, 1.0, 0.0),
    "paper_poster": ((0.70, 0.62, 0.50), 0.0, 0.8, 1.0, 0.0),
    "paper_note": ((0.85, 0.82, 0.72), 0.0, 0.8, 1.0, 0.0),
    "mannequin_plastic": ((0.80, 0.74, 0.66), 0.0, 0.35, 1.0, 0.0),
    "plastic_white_lounger": ((0.9, 0.9, 0.88), 0.0, 0.4, 1.0, 0.0),
    "fluo_tube": ((0.9, 0.95, 0.9), 0.0, 0.3, 1.0, 1.0),
    "exit_sign_emissive": ((0.1, 0.8, 0.3), 0.0, 0.3, 1.0, 1.0),
    # wave 2 (M5 floors)
    "steel_kitchen": ((0.62, 0.63, 0.62), 1.0, 0.35, 1.0, 0.0),
    "sauna_wood": ((0.55, 0.36, 0.20), 0.0, 0.7, 1.0, 0.0),
    "wood_lacquer_black": ((0.03, 0.03, 0.03), 0.0, 0.15, 1.0, 0.0),
    "ivory": ((0.88, 0.85, 0.74), 0.0, 0.3, 1.0, 0.0),
    "velvet": ((0.30, 0.06, 0.10), 0.0, 0.9, 1.0, 0.0),
    "pool_water": ((0.10, 0.30, 0.32), 0.0, 0.05, 0.6, 0.0),
    "pool_tile": ((0.45, 0.65, 0.70), 0.0, 0.3, 1.0, 0.0),
}


# --------------------------------------------------------------------------------------------- config + scene

def load_json(rel):
    with open(os.path.join(REPO, rel), "r", encoding="utf-8") as f:
        return json.load(f)


KIT = load_json("src/config/kit.json")
PROPS = load_json("src/config/props.json")


def script_args():
    return sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []


def reset_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    for m in list(bpy.data.materials):
        bpy.data.materials.remove(m)


def log(*a):
    print("[common]", *a, flush=True)


# --------------------------------------------------------------------------------------------- materials

def material(mid):
    """Get or create the placeholder material 'M_<mid>' (exact name; the runtime swaps it by name)."""
    name = "M_" + mid
    m = bpy.data.materials.get(name)
    if m:
        return m
    m = bpy.data.materials.new(name)
    rgb, metal, rough, alpha, emit = PLACEHOLDER.get(mid, ((0.5, 0.5, 0.5), 0.0, 0.7, 1.0, 0.0))
    bsdf = m.node_tree.nodes["Principled BSDF"]
    bsdf.inputs["Base Color"].default_value = (*rgb, 1.0)
    bsdf.inputs["Metallic"].default_value = metal
    bsdf.inputs["Roughness"].default_value = rough
    if alpha < 1.0:
        bsdf.inputs["Alpha"].default_value = alpha
        m.surface_render_method = "BLENDED"
    if emit > 0:
        bsdf.inputs["Emission Color"].default_value = (*rgb, 1.0)
        bsdf.inputs["Emission Strength"].default_value = emit
    m.diffuse_color = (*rgb, 1.0)
    return m


# --------------------------------------------------------------------------------------------- geometry

THREE_TO_BLENDER = Matrix.Rotation(math.radians(90.0), 4, "X")  # (x, y, z) -> (x, -z, y)
STATS = {"closed_checked": 0, "flipped": 0}  # normals guard counters, printed by report_nodes


def T(x, y, z):
    """Three-space point -> Blender point."""
    return THREE_TO_BLENDER @ Vector((x, y, z))


def rot(axis, deg, pivot=(0.0, 0.0, 0.0)):
    """Rotation matrix in three-space about an axis ('X'|'Y'|'Z') through pivot."""
    p = Vector(pivot)
    return Matrix.Translation(p) @ Matrix.Rotation(math.radians(deg), 4, axis) @ Matrix.Translation(-p)


def move(dx, dy, dz):
    return Matrix.Translation(Vector((dx, dy, dz)))


def scale_m(sx, sy, sz, pivot=(0.0, 0.0, 0.0)):
    p = Vector(pivot)
    s = Matrix.Diagonal(Vector((sx, sy, sz, 1.0)))
    return Matrix.Translation(p) @ s @ Matrix.Translation(-p)


def orient_faces(bm):
    """Consistent outward face winding, DETERMINISTIC (replaces bmesh.ops.recalc_face_normals, which wound the faces
    of a flattened sphere differently from run to run when the machine was loaded). Per edge-connected component:
    breadth-first from its lowest-index face, every neighbour is made to run the shared edge the opposite way; then
    a closed component must enclose a positive signed volume, an open one must face away from its own centre
    (area-weighted). STATS counts the closed components checked and the ones turned inside out."""
    bm.faces.ensure_lookup_table()
    bm.faces.index_update()
    seen = [False] * len(bm.faces)
    for f0 in bm.faces:
        if seen[f0.index]:
            continue
        seen[f0.index] = True
        comp, qi = [f0], 0
        while qi < len(comp):
            f = comp[qi]
            qi += 1
            for lp in list(f.loops):
                e = lp.edge
                for g in list(e.link_faces):  # materialised: flipping g rewires the radial cycle being walked
                    if seen[g.index]:
                        continue
                    lg = next(x for x in g.loops if x.edge is e)
                    if lg.vert is lp.vert:  # both faces run the shared edge the same way: g is wound backwards
                        g.normal_flip()
                    seen[g.index] = True
                    comp.append(g)
        for f in comp:
            f.normal_update()
        closed = all(len(e.link_faces) == 2 for f in comp for e in f.edges)
        if closed:
            score = 0.0
            for f in comp:
                vs = [v.co for v in f.verts]
                for i in range(1, len(vs) - 1):
                    score += vs[0].dot(vs[i].cross(vs[i + 1])) / 6.0
        else:
            area = sum(f.calc_area() for f in comp)
            cen = Vector((0.0, 0.0, 0.0))
            for f in comp:
                cen += f.calc_center_median() * f.calc_area()
            cen /= max(area, 1e-12)
            score = sum(f.normal.dot(f.calc_center_median() - cen) * f.calc_area() for f in comp)
        if score < 0:
            for f in comp:
                f.normal_flip()
                f.normal_update()
            if closed:
                STATS["flipped"] += 1
        if closed:
            STATS["closed_checked"] += 1


class Part:
    """Geometry accumulator in three-space. Each primitive is built in a scratch bmesh, optionally transformed
    (xf = 4x4 Matrix in three-space), normals fixed, then appended with its material slot."""

    def __init__(self):
        self.bm = bmesh.new()
        self.uv = self.bm.loops.layers.uv.new("UVMap")
        self.fixed = self.bm.faces.layers.int.new("fixed_uv")  # 1 = keep the UV given by the primitive
        self.mats = []

    # -- plumbing
    def mi(self, mid):
        if mid not in self.mats:
            self.mats.append(mid)
        return self.mats.index(mid)

    def _merge(self, src, mid, xf=None, recalc=True, smooth=True, src_uv=None):
        if xf is not None:
            bmesh.ops.transform(src, matrix=xf, verts=src.verts[:])
        if recalc:
            orient_faces(src)
        idx = self.mi(mid)
        # Canonical order: some bmesh operators (create_uvsphere, measured) emit their faces in a different order
        # from run to run under load. Vertices and faces are appended sorted by position, and every face starts at
        # its smallest vertex (same winding), so the mesh, its triangulation and UV1 are identical on every rebuild.
        def vk(v):
            return (round(v.co.x, 6), round(v.co.y, 6), round(v.co.z, 6))
        src.verts.index_update()
        vmap = {}
        for v in sorted(src.verts, key=lambda v: (vk(v), v.index)):
            vmap[v] = self.bm.verts.new(v.co)
        ordered = []
        for f in src.faces:
            loops = list(f.loops)
            keys = [vk(lp.vert) for lp in loops]
            i0 = min(range(len(keys)), key=lambda i: keys[i])
            ordered.append((tuple(keys[i0:] + keys[:i0]), loops[i0:] + loops[:i0]))
        ordered.sort(key=lambda t: t[0])
        new_faces = []
        for _k, loops in ordered:
            try:
                nf = self.bm.faces.new([vmap[lp.vert] for lp in loops])
            except ValueError:
                continue
            nf.material_index = idx
            nf.smooth = smooth
            if src_uv is not None:
                nf[self.fixed] = 1
                for l_src, l_dst in zip(loops, nf.loops):
                    l_dst[self.uv].uv = l_src[src_uv].uv
            new_faces.append(nf)
        src.free()
        return new_faces

    # -- primitives (all coordinates three-space, metres)
    def box(self, mn, mx, mid, bevel=0.0, segs=1, xf=None):
        mn, mx = Vector(mn), Vector(mx)
        size = mx - mn
        if min(size) <= 0:
            raise ValueError("degenerate box %s %s" % (tuple(mn), tuple(mx)))
        src = bmesh.new()
        bmesh.ops.create_cube(src, size=1.0)
        for v in src.verts:
            v.co = Vector((mn.x + (v.co.x + 0.5) * size.x, mn.y + (v.co.y + 0.5) * size.y, mn.z + (v.co.z + 0.5) * size.z))
        if bevel > 0:
            b = min(bevel, min(size) * 0.45)
            bmesh.ops.bevel(src, geom=src.edges[:] + src.verts[:], offset=b, segments=segs, affect="EDGES",
                            profile=0.5, clamp_overlap=True)
        return self._merge(src, mid, xf)

    def boxc(self, c, s, mid, **kw):
        """Box by centre and size."""
        c, s = Vector(c), Vector(s)
        return self.box(c - s / 2, c + s / 2, mid, **kw)

    def cyl(self, base, r, h, mid, segs=16, r2=None, axis="Y", caps=True, xf=None):
        """Cylinder/frustum from base centre along +axis (three-space 'X'|'Y'|'Z'), radius r (bottom) .. r2 (top)."""
        src = bmesh.new()
        bmesh.ops.create_cone(src, cap_ends=caps, cap_tris=False, segments=segs, radius1=r,
                              radius2=(r if r2 is None else r2), depth=h)
        bmesh.ops.translate(src, vec=Vector((0, 0, h / 2)), verts=src.verts[:])  # base at z=0, along +z
        if axis == "Y":
            m = Matrix.Rotation(math.radians(-90), 4, "X")  # +z -> +y
        elif axis == "X":
            m = Matrix.Rotation(math.radians(90), 4, "Y")  # +z -> +x
        elif axis == "-Y":
            m = Matrix.Rotation(math.radians(90), 4, "X")
        elif axis == "-X":
            m = Matrix.Rotation(math.radians(-90), 4, "Y")
        elif axis == "-Z":
            m = Matrix.Rotation(math.radians(180), 4, "X")
        else:
            m = Matrix.Identity(4)
        bmesh.ops.transform(src, matrix=Matrix.Translation(Vector(base)) @ m, verts=src.verts[:])
        return self._merge(src, mid, xf)

    def sphere(self, c, radii, mid, segs=12, rings=8, xf=None):
        src = bmesh.new()
        bmesh.ops.create_uvsphere(src, u_segments=segs, v_segments=rings, radius=1.0)
        r = Vector(radii) if hasattr(radii, "__len__") else Vector((radii, radii, radii))
        for v in src.verts:
            v.co = Vector((c[0] + v.co.x * r.x, c[1] + v.co.z * r.y, c[2] + v.co.y * r.z))
        return self._merge(src, mid, xf)

    def lathe(self, profile, mid, segs=16, c=(0, 0, 0), xf=None, close=True, recalc=True, arc=360.0, a0=0.0,
              loop=False):
        """Revolve [(r, y), ...] (bottom to top) about the vertical axis through c. r == 0 makes a pole.
        loop=True: the profile is a CLOSED loop (no pole), its last ring is joined back to the first and no caps are
        made: a closed torus-topology shell (lamp shade, porthole ring), which orient_faces orients by its volume."""
        if loop:
            close = False
        src = bmesh.new()
        full = abs(arc - 360.0) < 1e-6
        n = segs if full else segs + 1
        rings = []
        for (r, y) in profile:
            if r <= 1e-6:
                rings.append([src.verts.new((c[0], c[1] + y, c[2]))])
                continue
            ring = []
            for i in range(n):
                a = math.radians(a0 + arc * i / segs)
                ring.append(src.verts.new((c[0] + r * math.sin(a), c[1] + y, c[2] + r * math.cos(a))))
            rings.append(ring)
        if loop:
            rings.append(rings[0])  # the same vertices: topologically closed
        for k in range(len(rings) - 1):
            ra, rb = rings[k], rings[k + 1]
            for i in range(n if full else n - 1):
                j = (i + 1) % n
                if len(ra) == 1 and len(rb) == 1:
                    continue
                if len(ra) == 1:
                    src.faces.new([ra[0], rb[j], rb[i]])
                elif len(rb) == 1:
                    src.faces.new([ra[i], ra[j], rb[0]])
                else:
                    src.faces.new([ra[i], ra[j], rb[j], rb[i]])
        if close and full:
            for ring in (rings[0], rings[-1]):
                if len(ring) > 2:
                    src.faces.new(ring)
        return self._merge(src, mid, xf, recalc=recalc)

    def extrude(self, poly, a0, a1, mid, axis="Z", xf=None):
        """Extrude a 2D polygon. axis 'Z': poly is (x, y), extruded z in [a0, a1]; 'X': poly is (z, y), x in [a0, a1];
        'Y': poly is (x, z), y in [a0, a1]."""
        src = bmesh.new()

        def P(p, a):
            if axis == "Z":
                return (p[0], p[1], a)
            if axis == "X":
                return (a, p[1], p[0])
            return (p[0], a, p[1])

        bot = [src.verts.new(P(p, a0)) for p in poly]
        top = [src.verts.new(P(p, a1)) for p in poly]
        src.faces.new(bot)
        src.faces.new(top)
        n = len(poly)
        for i in range(n):
            j = (i + 1) % n
            src.faces.new([bot[i], bot[j], top[j], top[i]])
        return self._merge(src, mid, xf)

    def tube(self, pts, r, mid, segs=10, caps=True, xf=None, r_end=None):
        """Sweep a circle along a polyline (parallel-transport frames)."""
        pts = [Vector(p) for p in pts]
        src = bmesh.new()
        rings = []
        t_prev = (pts[1] - pts[0]).normalized()
        ref = Vector((0, 1, 0)) if abs(t_prev.y) < 0.9 else Vector((1, 0, 0))
        nrm = t_prev.cross(ref).normalized()
        for k, p in enumerate(pts):
            if k == 0:
                t = (pts[1] - pts[0]).normalized()
            elif k == len(pts) - 1:
                t = (pts[k] - pts[k - 1]).normalized()
            else:
                t = ((pts[k] - pts[k - 1]).normalized() + (pts[k + 1] - pts[k]).normalized()).normalized()
            # parallel transport of the normal
            axis = t_prev.cross(t)
            if axis.length > 1e-8:
                ang = t_prev.angle(t)
                nrm = (Matrix.Rotation(ang, 3, axis.normalized()) @ nrm).normalized()
            t_prev = t
            bin_ = t.cross(nrm).normalized()
            rr = r if r_end is None else r + (r_end - r) * k / (len(pts) - 1)
            # mitre scale at joints keeps the tube radius constant on bends
            ring = []
            for i in range(segs):
                a = 2 * math.pi * i / segs
                ring.append(src.verts.new(p + (nrm * math.cos(a) + bin_ * math.sin(a)) * rr))
            rings.append(ring)
        for k in range(len(rings) - 1):
            for i in range(segs):
                j = (i + 1) % segs
                src.faces.new([rings[k][i], rings[k][j], rings[k + 1][j], rings[k + 1][i]])
        if caps:
            src.faces.new(rings[0])
            src.faces.new(rings[-1])
        return self._merge(src, mid, xf)

    def sheet(self, fn, nu, nv, mid, thick=0.004, xf=None, uv_scale=None):
        """Parametric cloth/paper sheet fn(u, v) -> (x, y, z), u, v in [0, 1], given a thickness (two skins + rim).
        UV0 is the parametric grid scaled to metres (arc length), so cloth textures flow without seams."""
        src = bmesh.new()
        uvl = src.loops.layers.uv.new("UVMap")
        P = [[Vector(fn(i / nu, j / nv)) for j in range(nv + 1)] for i in range(nu + 1)]
        # vertex normals of the front skin
        N = [[None] * (nv + 1) for _ in range(nu + 1)]
        for i in range(nu + 1):
            for j in range(nv + 1):
                du = P[min(i + 1, nu)][j] - P[max(i - 1, 0)][j]
                dv = P[i][min(j + 1, nv)] - P[i][max(j - 1, 0)]
                n = du.cross(dv)
                N[i][j] = n.normalized() if n.length > 1e-9 else Vector((0, 0, 1))
        # metre UVs from mean arc lengths
        lu = sum((P[i + 1][nv // 2] - P[i][nv // 2]).length for i in range(nu))
        lv = sum((P[nu // 2][j + 1] - P[nu // 2][j]).length for j in range(nv))
        if uv_scale:
            lu, lv = uv_scale
        F = [[src.verts.new(P[i][j]) for j in range(nv + 1)] for i in range(nu + 1)]
        B = [[src.verts.new(P[i][j] - N[i][j] * thick) for j in range(nv + 1)] for i in range(nu + 1)]

        def quad(vs, uvs):
            f = src.faces.new(vs)
            for l, uv in zip(f.loops, uvs):
                l[uvl].uv = uv

        for i in range(nu):
            for j in range(nv):
                u0, u1, v0, v1 = i / nu * lu, (i + 1) / nu * lu, j / nv * lv, (j + 1) / nv * lv
                quad([F[i][j], F[i + 1][j], F[i + 1][j + 1], F[i][j + 1]], [(u0, v0), (u1, v0), (u1, v1), (u0, v1)])
                quad([B[i][j + 1], B[i + 1][j + 1], B[i + 1][j], B[i][j]], [(u0, v1), (u1, v1), (u1, v0), (u0, v0)])
        rim = []
        for i in range(nu):
            rim.append(((i, 0), (i + 1, 0)))
            rim.append(((i + 1, nv), (i, nv)))
        for j in range(nv):
            rim.append(((nu, j), (nu, j + 1)))
            rim.append(((0, j + 1), (0, j)))
        for (a, b) in rim:
            quad([F[a[0]][a[1]], B[a[0]][a[1]], B[b[0]][b[1]], F[b[0]][b[1]]], [(0, 0), (0, thick), (0.01, thick), (0.01, 0)])
        # orientation: front skin normal = du x dv
        return self._merge(src, mid, xf, recalc=False, src_uv=uvl)

    def loft(self, rings, mid, cap0=True, cap1=True, xf=None, recalc=True):
        """Skin closed 3D rings (same point count) in order; optional ngon caps at both ends."""
        src = bmesh.new()
        R = [[src.verts.new(p) for p in ring] for ring in rings]
        n = len(rings[0])
        for k in range(len(R) - 1):
            for i in range(n):
                j = (i + 1) % n
                src.faces.new([R[k][i], R[k][j], R[k + 1][j], R[k + 1][i]])
        if cap0:
            src.faces.new(R[0][::-1])
        if cap1:
            src.faces.new(R[-1])
        return self._merge(src, mid, xf, recalc=recalc)

    def frame(self, cx, cy, hw, hh, profile, mid, xf=None):
        """Mitred picture-frame sweep around a rectangle in the xy-plane: profile [(inset, z), ...] is a CLOSED loop;
        each profile point becomes a rectangle ring inset from (hw, hh); rings are skinned (corners mitre themselves)."""
        rings = []
        for (d, z) in profile:
            a, b = hw - d, hh - d
            rings.append([(cx - a, cy - b, z), (cx + a, cy - b, z), (cx + a, cy + b, z), (cx - a, cy + b, z)])
        rings.append(rings[0])
        src = bmesh.new()
        R = [[src.verts.new(p) for p in ring] for ring in rings[:-1]]
        R.append(R[0])
        for k in range(len(R) - 1):
            for i in range(4):
                j = (i + 1) % 4
                src.faces.new([R[k][i], R[k][j], R[k + 1][j], R[k + 1][i]])
        return self._merge(src, mid, xf)

    def poly_faces(self, verts, faces, mid, xf=None, recalc=True):
        """Raw geometry: verts [(x,y,z)], faces [[i, ...]]."""
        src = bmesh.new()
        vs = [src.verts.new(v) for v in verts]
        for f in faces:
            src.faces.new([vs[i] for i in f])
        return self._merge(src, mid, xf, recalc=recalc)

    def slab(self, polys, z0, z1, front, back, side_mat=None, xf=None):
        """Solid plate between z0 (back) and z1 (front) whose face is tiled by CCW 2D polygons (x, y) that share
        exact vertices (a conforming tiling, so no T-junction cracks). Boundary edges get side faces with the material
        side_mat(a, b) returns (None = no face, e.g. hidden floor/top edges). Back faces skipped if back is None."""
        def key(p):
            return (round(p[0], 5), round(p[1], 5))
        verts, faces, vf, vb = [], [], {}, {}

        def V(p, z, d):
            k = key(p)
            if k not in d:
                d[k] = len(verts)
                verts.append((k[0], k[1], z))
            return d[k]
        edges = {}
        for poly in polys:
            faces.append(([V(p, z1, vf) for p in poly], front))
            if back:
                faces.append(([V(p, z0, vb) for p in reversed(poly)], back))
            for i in range(len(poly)):
                a, b = key(poly[i]), key(poly[(i + 1) % len(poly)])
                edges[(a, b)] = edges.get((a, b), 0) + 1
        for (a, b) in edges:
            if (b, a) in edges:
                continue
            m = side_mat(a, b) if side_mat else front
            if m is None:
                continue
            faces.append(([vf[a], V(a, z0, vb), V(b, z0, vb), vf[b]], m))
        out = []
        by_mat = {}
        for f, m in faces:
            by_mat.setdefault(m, []).append(f)
        for m, fs in by_mat.items():
            used = sorted({i for f in fs for i in f})
            remap = {i: k for k, i in enumerate(used)}
            out += self.poly_faces([verts[i] for i in used], [[remap[i] for i in f] for f in fs], m, xf=xf, recalc=False)
        return out

    def annulus(self, c, r0, r1, t0, t1, mid, segs=16, axis="Z", back=True, xf=None):
        """Flat washer between radii r0 < r1 around the 3D centre c, thickness t0..t1 along the axis from c ('Z': faces
        +Z, z in [c.z + t0, c.z + t1]; 'Y': lies flat facing +Y, y in [c.y + t0, c.y + t1]). Built with slab: front,
        optional back, inner and outer rims (closed when back=True)."""
        polys = []
        for i in range(segs):
            a, b = 2 * math.pi * i / segs, 2 * math.pi * (i + 1) / segs
            polys.append([(c[0] + r0 * math.cos(a), c[1] + r0 * math.sin(a)), (c[0] + r1 * math.cos(a), c[1] + r1 * math.sin(a)),
                          (c[0] + r1 * math.cos(b), c[1] + r1 * math.sin(b)), (c[0] + r0 * math.cos(b), c[1] + r0 * math.sin(b))])
        m = rot("X", -90, c) if axis == "Y" else None
        if xf is not None:
            m = xf if m is None else xf @ m
        return self.slab(polys, c[2] + t0, c[2] + t1, mid, mid if back else None, lambda a_, b_: mid, xf=m)

    def absorb(self, other):
        """Append another Part's faces (materials, fixed UVs kept); `other` is consumed."""
        vmap = {}
        for v in other.bm.verts:
            vmap[v] = self.bm.verts.new(v.co)
        for f in other.bm.faces:
            try:
                nf = self.bm.faces.new([vmap[v] for v in f.verts])
            except ValueError:
                continue
            nf.material_index = self.mi(other.mats[f.material_index])
            nf.smooth = f.smooth
            nf[self.fixed] = f[other.fixed]
            for la, lb in zip(f.loops, nf.loops):
                lb[self.uv].uv = la[other.uv].uv
        other.bm.free()

    def flip_last(self, faces):
        for f in faces:
            f.normal_flip()

    # -- queries
    def bounds(self):
        xs = [v.co for v in self.bm.verts]
        mn = Vector((min(p.x for p in xs), min(p.y for p in xs), min(p.z for p in xs)))
        mx = Vector((max(p.x for p in xs), max(p.y for p in xs), max(p.z for p in xs)))
        return mn, mx

    def tris(self):
        return sum(len(f.verts) - 2 for f in self.bm.faces)


def grid_polys(xs, ys, solid):
    """Conforming rectangle tiling: cells between consecutive xs/ys where solid(cx, cy) is True (CCW quads)."""
    out = []
    for i in range(len(xs) - 1):
        for j in range(len(ys) - 1):
            cx, cy = (xs[i] + xs[i + 1]) / 2, (ys[j] + ys[j + 1]) / 2
            if solid(cx, cy):
                out.append([(xs[i], ys[j]), (xs[i + 1], ys[j]), (xs[i + 1], ys[j + 1]), (xs[i], ys[j + 1])])
    return out


def rrect(cx, cz, hw, hd, r, nc=4, y=0.0):
    """Rounded rectangle ring in the xz-plane at height y (3D points, CCW seen from +Y), corner radius r."""
    r = max(1e-4, min(r, hw - 1e-4, hd - 1e-4))
    pts = []
    for (qx, qz, a0) in ((1, 1, 0), (-1, 1, 90), (-1, -1, 180), (1, -1, 270)):
        ccx, ccz = cx + qx * (hw - r), cz + qz * (hd - r)
        for i in range(nc + 1):
            a = math.radians(a0 + 90.0 * i / nc)
            pts.append((ccx + r * math.cos(a), y, ccz + r * math.sin(a)))
    return pts


def ellipse(cx, cz, rx, rz, n=16, y=0.0):
    return [(cx + rx * math.cos(2 * math.pi * i / n), y, cz + rz * math.sin(2 * math.pi * i / n)) for i in range(n)]


def hash01(*a):
    """Deterministic pseudo-random 0..1 from numbers (no RNG state): modelling noise is identical on every rebuild."""
    s = 0.0
    for k, v in enumerate(a):
        s += v * (12.9898 + 7.233 * k)
    x = math.sin(s) * 43758.5453
    return x - math.floor(x)


def _uv_box(n, co):
    ax, ay, az = abs(n.x), abs(n.y), abs(n.z)
    if ay >= ax and ay >= az:
        return (co.x, -co.z if n.y > 0 else co.z)
    if ax >= az:
        return (-co.z if n.x > 0 else co.z, co.y)
    return (co.x if n.z > 0 else -co.x, co.y)


# Decal projection axes in order of preference (three-space): wall decals face +Z, items lying flat face +Y.
DECAL_AXES = [Vector((0, 0, 1)), Vector((0, 1, 0)), Vector((1, 0, 0)), Vector((-1, 0, 0)), Vector((0, -1, 0)),
              Vector((0, 0, -1))]


def _decal_axis(faces, near_tie=0.8):
    """Projection axis of a decal: the axis direction whose faces carry the most area. A two-skinned sheet has
    (nearly) equal front and back areas, so near ties (>= near_tie x the best) go to the earlier axis in DECAL_AXES.
    (A summed normal cancels on two-skinned sheets and picked an arbitrary axis: streaked / mirrored decals.)"""
    area = [0.0] * len(DECAL_AXES)
    for f in faces:
        k = max(range(len(DECAL_AXES)), key=lambda i: f.normal.dot(DECAL_AXES[i]))
        area[k] += f.calc_area()
    top = max(area)
    return next(DECAL_AXES[i] for i in range(len(DECAL_AXES)) if area[i] >= near_tie * top)


def _assign_uv0(part):
    bm, uv, fixed = part.bm, part.uv, part.fixed
    decal_idx = {part.mats.index(m) for m in part.mats if m in DECAL_MATS}
    decal_faces = {}
    for f in bm.faces:
        if f.material_index in decal_idx:
            decal_faces.setdefault(f.material_index, []).append(f)
            continue
        if f[fixed]:
            continue
        n = f.normal
        for l in f.loops:
            l[uv].uv = _uv_box(n, l.vert.co)
    for idx, faces in decal_faces.items():
        n = _decal_axis(faces)
        coords = [(l, _uv_box(n, l.vert.co)) for f in faces for l in f.loops]
        us = [c[1][0] for c in coords]
        vs = [c[1][1] for c in coords]
        u0, u1, v0, v1 = min(us), max(us), min(vs), max(vs)
        for l, (u, v) in coords:
            l[uv].uv = ((u - u0) / max(u1 - u0, 1e-6), (v - v0) / max(v1 - v0, 1e-6))


# Cloth drawn with few, deep folds: edges between two faces of these materials always shade smooth (a pleat strip of
# zigzag columns reads as soft folds, not as a faceted accordion).
SOFT_MATS = {"curtain"}


def _mark_sharp(bm, angle_deg, soft=()):
    lim = math.radians(angle_deg)
    for e in bm.edges:
        if len(e.link_faces) != 2:
            e.smooth = False
            continue
        f0, f1 = e.link_faces
        same = f0.material_index == f1.material_index
        e.smooth = same and (f0.material_index in soft or f0.normal.angle(f1.normal, 0.0) <= lim)


def make_object(name, part, parent=None, loc=(0.0, 0.0, 0.0), collection=None):
    """Turn a Part (three-space) into a Blender mesh object named exactly `name`. loc is three-space, relative
    to the parent (the parent is assumed unrotated). Returns the object."""
    bm = part.bm
    bm.normal_update()
    _assign_uv0(part)
    _mark_sharp(bm, SHARP_ANGLE_DEG, {part.mats.index(m) for m in part.mats if m in SOFT_MATS})
    bmesh.ops.transform(bm, matrix=THREE_TO_BLENDER, verts=bm.verts[:])
    bm.normal_update()
    me = bpy.data.meshes.new(name)
    bm.to_mesh(me)
    bm.free()
    for mid in part.mats:
        me.materials.append(material(mid))
    me.update()
    ob = bpy.data.objects.new(name, me)
    if ob.name != name:
        raise RuntimeError("object name clash: wanted %s got %s" % (name, ob.name))
    (collection or bpy.context.scene.collection).objects.link(ob)
    if parent is not None:
        ob.parent = parent
    ob.location = T(*loc)
    wn = ob.modifiers.new("WeightedNormal", "WEIGHTED_NORMAL")
    wn.mode = "FACE_AREA"
    wn.keep_sharp = True
    wn.weight = 50
    return ob


def make_empty(name, parent, loc, rot_three=None):
    """ANCHOR_* attach point. loc three-space in the parent's frame. rot_three = (axis, deg) rotation in three-space
    applied to the anchor's local axes (e.g. ('X', 90) makes the anchor's +Y point along the parent's +Z)."""
    ob = bpy.data.objects.new(name, None)
    if ob.name != name:
        raise RuntimeError("empty name clash: " + name)
    bpy.context.scene.collection.objects.link(ob)
    ob.empty_display_size = 0.05
    ob.parent = parent
    m = Matrix.Translation(T(*loc))
    if rot_three is not None:
        r3 = Matrix.Rotation(math.radians(rot_three[1]), 4, rot_three[0])
        m = m @ THREE_TO_BLENDER @ r3 @ THREE_TO_BLENDER.inverted()
    ob.matrix_parent_inverse = Matrix.Identity(4)
    ob.matrix_basis = m
    return ob


def descendants(ob):
    out = [ob]
    for c in ob.children:
        out += descendants(c)
    return out


def mesh_tris(ob):
    me = ob.data
    me.calc_loop_triangles()
    return len(me.loop_triangles)


def local_bounds(root):
    """Bounds of root + descendants in root's local frame, three-space. Returns (min, max) Vectors."""
    bpy.context.view_layer.update()
    inv = root.matrix_world.inverted()
    pts = []
    for o in descendants(root):
        if o.type != "MESH":
            continue
        m = inv @ o.matrix_world
        for v in o.data.vertices:
            pts.append(THREE_TO_BLENDER.inverted() @ (m @ v.co))
    mn = Vector((min(p.x for p in pts), min(p.y for p in pts), min(p.z for p in pts)))
    mx = Vector((max(p.x for p in pts), max(p.y for p in pts), max(p.z for p in pts)))
    return mn, mx


# --------------------------------------------------------------------------------------------- lightmap UV + AO

def _select_only(objs, active=None):
    bpy.context.view_layer.update()
    for o in bpy.context.view_layer.objects:
        if o is not None:
            o.select_set(False)
    for o in objs:
        o.select_set(True)
    bpy.context.view_layer.objects.active = active or objs[0]


def _uv1_stats(mesh_objs, hidden):
    """Median texel density (UV1 units per metre) over visible faces, and the share of UV1 area on hidden faces."""
    dens, uv_hid, uv_all = [], 0.0, 0.0
    inv = THREE_TO_BLENDER.inverted()
    for o in mesh_objs:
        bm = bmesh.new()
        bm.from_mesh(o.data)
        uvl = bm.loops.layers.uv["UV1"]
        for f in bm.faces:
            a3 = f.calc_area()
            pts = [l[uvl].uv for l in f.loops]
            a2 = abs(sum(pts[i].x * pts[(i + 1) % len(pts)].y - pts[(i + 1) % len(pts)].x * pts[i].y
                         for i in range(len(pts)))) / 2
            uv_all += a2
            if hidden and hidden(o, inv @ f.calc_center_median(), (inv.to_3x3() @ f.normal)):
                uv_hid += a2
            elif a3 > 1e-6:
                dens.append(math.sqrt(a2 / a3))
        bm.free()
    dens.sort()
    return (dens[len(dens) // 2] if dens else 0.0), (uv_hid / uv_all if uv_all else 0.0)


HIDDEN_FACES = {}  # object name -> set of polygon indices marked hidden by lightmap_uvs (bake_ao fills them)


def _hull(pts):
    """Convex hull (monotone chain) of 2D points, CCW."""
    pts = sorted(set(pts))
    if len(pts) <= 2:
        return pts

    def cross(o, a, b):
        return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
    lo, up = [], []
    for q in pts:
        while len(lo) >= 2 and cross(lo[-2], lo[-1], q) <= 0:
            lo.pop()
        lo.append(q)
    for q in reversed(pts):
        while len(up) >= 2 and cross(up[-2], up[-1], q) <= 0:
            up.pop()
        up.append(q)
    return lo[:-1] + up[:-1]


def _min_rect_angle(hull):
    """Rotation (radians) that makes the minimum-area bounding rectangle of a convex hull axis-aligned."""
    best_a, best = 0.0, None
    for i in range(len(hull)):
        (x0, y0), (x1, y1) = hull[i], hull[(i + 1) % len(hull)]
        if abs(x1 - x0) + abs(y1 - y0) < 1e-12:
            continue
        a = -math.atan2(y1 - y0, x1 - x0)
        c, s_ = math.cos(a), math.sin(a)
        xs = [c * x - s_ * y for x, y in hull]
        ys = [s_ * x + c * y for x, y in hull]
        area = (max(xs) - min(xs)) * (max(ys) - min(ys))
        if best is None or area < best - 1e-12:
            best, best_a = area, a
    return best_a


def _shelf_pack(dims, s, m, width=1.0):
    """Shelf packing of (w, h) boxes (sorted by height, descending) scaled by s with margin m into a width x 1 domain
    (width = atlas aspect, 1.0 = the unit square). Returns (fits, [(x, y)])."""
    x = y = shelf = 0.0
    pos = []
    for (w, h) in dims:
        W, Hh = w * s + m, h * s + m
        if x > 0.0 and x + W > width:
            y += shelf
            x = shelf = 0.0
        pos.append((x, y))
        x += W
        shelf = max(shelf, Hh)
    return (y + shelf <= 1.0 and all(w * s + m <= width for (w, _h) in dims)), pos


def atlas_wh(size):
    """Atlas size as (width, height) px: an int is a square atlas."""
    return (size, size) if isinstance(size, int) else (int(size[0]), int(size[1]))


def lightmap_uvs(mesh_objs, angle_deg=60.0, hidden=None, hidden_scale=0.08, size=2048, margin_px=6):
    """Add 'UV1' to every mesh and unwrap them TOGETHER into one non-overlapping 0..1 layout (shared texel density).
    DETERMINISTIC (pure Python): Blender's smart_project / pack_islands gave different layouts from identical sources
    when the machine was loaded (measured: 4 concurrent runs -> 4 different UV1 hashes), so rebuilds were not
    comparable. Faces are grown into islands across shared edges while their normal stays within angle_deg of the
    seed face, each island is projected along its area-weighted normal (metres), turned to its minimum-area bounding
    rectangle, and all islands are shelf-packed with one scale (binary search) and margin_px pixels between them.
    hidden(obj, centre_three, normal_three) -> True marks contact faces nobody sees (a wall's back on the edge line,
    a bottom on the floor): they never share an island with visible faces, their islands shrink to hidden_scale so
    the atlas goes to visible surfaces, and bake_ao fills them with a neutral value (HIDDEN_FACES).
    size: int (square) or (width, height) px. A wide atlas is packed into an aspect x 1 domain of square texels and its
    u divided by the aspect, so texels stay square in metres; a square atlas runs exactly the arithmetic it always did."""
    t0 = time.time()
    lim = math.cos(math.radians(angle_deg))
    inv = THREE_TO_BLENDER.inverted()
    sw, sh = atlas_wh(size)
    aspect = sw / float(sh)
    m = margin_px / float(sh)
    HIDDEN_FACES.clear()
    islands = []  # (w, h, uv layer, [(loop, x, y)]) in metres, island-local, min corner at 0
    bms = []
    flipped = 0
    for o in mesh_objs:
        me = o.data
        if "UV1" not in me.uv_layers:
            me.uv_layers.new(name="UV1")
        bm = bmesh.new()
        bm.from_mesh(me)
        bm.faces.ensure_lookup_table()
        bm.normal_update()
        uvl = bm.loops.layers.uv["UV1"]
        hid = [bool(hidden) and bool(hidden(o, inv @ f.calc_center_median(), inv.to_3x3() @ f.normal)) for f in bm.faces]
        if any(hid):
            HIDDEN_FACES[o.name] = {i for i, h in enumerate(hid) if h}
        cid = [-1] * len(bm.faces)
        for f in bm.faces:
            if cid[f.index] >= 0:
                continue
            seed_n, k = f.normal.copy(), len(islands)
            cid[f.index] = k
            members, qi = [f], 0
            while qi < len(members):
                g = members[qi]
                qi += 1
                for e in g.edges:
                    for h in e.link_faces:
                        if cid[h.index] < 0 and hid[h.index] == hid[f.index] and h.normal.dot(seed_n) >= lim:
                            cid[h.index] = k
                            members.append(h)
            n = Vector((0.0, 0.0, 0.0))
            for g in members:
                n += g.normal * g.calc_area()
            n = n.normalized() if n.length > 1e-12 else seed_n
            if any(g.normal.dot(n) < 0.05 for g in members):
                n = seed_n
            ref = Vector((0.0, 0.0, 1.0)) if abs(n.z) < 0.9 else Vector((1.0, 0.0, 0.0))
            tu = n.cross(ref).normalized()
            tv = n.cross(tu)
            loops = [(l, l.vert.co.dot(tu), l.vert.co.dot(tv)) for g in members for l in g.loops]
            a = _min_rect_angle(_hull([(round(x, 7), round(y, 7)) for _l, x, y in loops]))
            c, s_ = math.cos(a), math.sin(a)
            loops = [(l, c * x - s_ * y, s_ * x + c * y) for l, x, y in loops]
            x0 = min(x for _l, x, _y in loops)
            y0 = min(y for _l, _x, y in loops)
            loops = [(l, x - x0, y - y0) for l, x, y in loops]
            w = max(max(x for _l, x, _y in loops), 1e-4)
            hh = max(max(y for _l, _x, y in loops), 1e-4)
            if hh > w:  # lay islands flat: shelves stay low
                loops = [(l, y, w - x) for l, x, y in loops]
                w, hh = hh, w
            sc = hidden_scale if hid[f.index] else 1.0
            islands.append((w * sc, hh * sc, uvl, [(l, x * sc, y * sc) for l, x, y in loops]))
        bms.append((o, bm, uvl))
    order = sorted(range(len(islands)), key=lambda i: (-round(islands[i][1], 9), -round(islands[i][0], 9), i))
    dims = [(islands[i][0], islands[i][1]) for i in order]
    lo, hi = 0.0, (1.0 if aspect == 1.0 else math.sqrt(aspect)) / math.sqrt(max(sum(w * h for w, h in dims), 1e-12))
    for _ in range(40):
        mid = (lo + hi) / 2
        if _shelf_pack(dims, mid, m, aspect)[0]:
            lo = mid
        else:
            hi = mid
    ok, pos = _shelf_pack(dims, lo, m, aspect)
    if not ok:
        raise RuntimeError("UV1 packing failed")
    for (px, py), i in zip(pos, order):
        uvl = islands[i][2]
        for l, x, y in islands[i][3]:
            if aspect == 1.0:
                l[uvl].uv = (px + m / 2 + x * lo, py + m / 2 + y * lo)
            else:
                l[uvl].uv = ((px + m / 2 + x * lo) / aspect, py + m / 2 + y * lo)
    for o, bm, uvl in bms:
        for f in bm.faces:  # an island never folds: every face keeps the orientation of its projection
            uv = [l[uvl].uv for l in f.loops]
            ar = sum(uv[i].x * uv[(i + 1) % len(uv)].y - uv[(i + 1) % len(uv)].x * uv[i].y for i in range(len(uv)))
            flipped += ar < 0
        bm.to_mesh(o.data)
        bm.free()
    for o in mesh_objs:
        o.data.uv_layers.active = o.data.uv_layers["UVMap"]
        o.data.uv_layers["UVMap"].active_render = True
    # sanity: every UV1 coordinate inside 0..1
    bad = 0
    for o in mesh_objs:
        for d in o.data.uv_layers["UV1"].data:
            if not (-1e-4 <= d.uv.x <= 1.0001 and -1e-4 <= d.uv.y <= 1.0001):
                bad += 1
    dens, hid_share = _uv1_stats(mesh_objs, hidden)
    used = sum(w * h for w, h in dims) * lo * lo / aspect
    log("lightmap_uvs: %d meshes, %d islands, %.1fs, hidden faces %d (UV1 share %.3f), median density %.4f UV1/m "
        "(= %.0f px/m at %s), atlas fill %.3f, folded faces %d, UV1 outside 0..1: %d" % (
            len(mesh_objs), len(islands), time.time() - t0, sum(len(v) for v in HIDDEN_FACES.values()), hid_share,
            dens, dens * math.sqrt(sw * sh), sw if sw == sh else "%dx%d" % (sw, sh), used, flipped, bad))
    if bad:
        raise RuntimeError("UV1 outside 0..1")


def _gltf_output_group():
    name = "glTF Material Output"
    g = bpy.data.node_groups.get(name)
    if g:
        return g
    g = bpy.data.node_groups.new(name, "ShaderNodeTree")
    g.interface.new_socket("Occlusion", in_out="INPUT", socket_type="NodeSocketFloat")
    th = g.interface.new_socket("Thickness", in_out="INPUT", socket_type="NodeSocketFloat")
    th.default_value = 0.0
    g.nodes.new("NodeGroupOutput")
    gi = g.nodes.new("NodeGroupInput")
    gi.location = (-200, 0)
    return g


def _materials_of(objs):
    out = []
    for o in objs:
        if o.type != "MESH":
            continue
        for m in o.data.materials:
            if m and m not in out:
                out.append(m)
    return out


def wire_ao(mats, img):
    """Every material gets (or re-targets) an 'AO' image node on UV1 -> Separate Color R -> glTF Occlusion."""
    g = _gltf_output_group()
    for m in mats:
        nt = m.node_tree
        tex = nt.nodes.get("AO")
        if tex is None:
            tex = nt.nodes.new("ShaderNodeTexImage")
            tex.name = "AO"
            tex.location = (-900, -400)
            uvn = nt.nodes.new("ShaderNodeUVMap")
            uvn.name = "AO_UV"
            uvn.uv_map = "UV1"
            uvn.location = (-1100, -400)
            nt.links.new(uvn.outputs["UV"], tex.inputs["Vector"])
            sep = nt.nodes.new("ShaderNodeSeparateColor")
            sep.name = "AO_SEP"
            sep.location = (-600, -400)
            nt.links.new(tex.outputs["Color"], sep.inputs["Color"])
            grp = nt.nodes.new("ShaderNodeGroup")
            grp.name = "glTF Material Output"
            grp.node_tree = g
            grp.location = (-300, -400)
            nt.links.new(sep.outputs["Red"], grp.inputs["Occlusion"])
        tex.image = img
        tex.interpolation = "Linear"
        nt.nodes.active = tex


def _raster_uv1(mesh_objs, size):
    """Per-pixel coverage counts of the UV1 triangles: (visible, hidden) int16 arrays [row = v, col = u], pixel
    centres strictly inside a triangle (shared edges are not counted twice). size: int or (width, height)."""
    import numpy as np
    sw, sh = atlas_wh(size)
    vis = np.zeros((sh, sw), np.int16)
    hid = np.zeros((sh, sw), np.int16)
    for o in mesh_objs:
        me = o.data
        me.calc_loop_triangles()
        uv = me.uv_layers["UV1"].data
        hset = HIDDEN_FACES.get(o.name, ())
        for lt in me.loop_triangles:
            a, b, c = [(uv[li].uv.x * sw - 0.5, uv[li].uv.y * sh - 0.5) for li in lt.loops]
            area = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
            if abs(area) < 1e-12:
                continue
            x0 = max(0, int(math.floor(min(a[0], b[0], c[0]))))
            x1 = min(sw - 1, int(math.ceil(max(a[0], b[0], c[0]))))
            y0 = max(0, int(math.floor(min(a[1], b[1], c[1]))))
            y1 = min(sh - 1, int(math.ceil(max(a[1], b[1], c[1]))))
            if x1 < x0 or y1 < y0:
                continue
            gx = np.arange(x0, x1 + 1, dtype=np.float64)[None, :]
            gy = np.arange(y0, y1 + 1, dtype=np.float64)[:, None]
            sg = 1.0 if area > 0 else -1.0
            w0 = sg * ((c[0] - b[0]) * (gy - b[1]) - (c[1] - b[1]) * (gx - b[0]))
            w1 = sg * ((a[0] - c[0]) * (gy - c[1]) - (a[1] - c[1]) * (gx - c[0]))
            w2 = sg * ((b[0] - a[0]) * (gy - a[1]) - (b[1] - a[1]) * (gx - a[0]))
            tgt = hid if lt.polygon_index in hset else vis
            tgt[y0:y1 + 1, x0:x1 + 1] += ((w0 > 0) & (w1 > 0) & (w2 > 0)).astype(np.int16)
    return vis, hid


def _dilate(mask, r):
    import numpy as np
    out = mask.copy()
    for _ in range(r):
        p = np.pad(out, 1)
        out = p[1:-1, 1:-1] | p[:-2, 1:-1] | p[2:, 1:-1] | p[1:-1, :-2] | p[1:-1, 2:]
    return out


def bake_ao(mesh_objs, size, name, distance, samples=BAKE_SAMPLES):
    """Cycles CPU AO bake of every mesh in mesh_objs into ONE image via their UV1 layouts. Context geometry (anything
    else visible in the scene) occludes but is not baked. Then a coverage-aware 3x3 filter removes sampling grain."""
    import numpy as np

    t0 = time.time()
    sc = bpy.context.scene
    sc.render.engine = "CYCLES"
    sc.cycles.device = "CPU"
    sc.cycles.samples = samples
    sc.cycles.use_denoising = False
    if sc.world is None:
        sc.world = bpy.data.worlds.new("World")
    sc.world.light_settings.distance = distance
    sc.render.bake.margin = BAKE_MARGIN_PX
    sc.render.bake.margin_type = "EXTEND"
    sw, sh = atlas_wh(size)
    img = bpy.data.images.new(name, sw, sh, alpha=False)
    img.colorspace_settings.name = "Non-Color"
    mats = _materials_of(mesh_objs)
    wire_ao(mats, img)
    _select_only(mesh_objs)
    bpy.ops.object.bake(type="AO", use_clear=True, margin=BAKE_MARGIN_PX, margin_type="EXTEND", uv_layer="UV1",
                        target="IMAGE_TEXTURES", use_selected_to_active=False)
    px = np.empty(sw * sh * 4, dtype=np.float32)
    img.pixels.foreach_get(px)
    px = px.reshape(sh, sw, 4)
    ao = px[:, :, 0].copy()
    covered = ao > 1e-4
    coverage = float(covered.mean())
    # noise estimate before/after: mean |ao - 3x3 mean| over covered pixels
    def box3(a):
        p = np.pad(a, 1, mode="edge")
        return sum(p[1 + dy:1 + dy + sh, 1 + dx:1 + dx + sw] for dy in (-1, 0, 1) for dx in (-1, 0, 1))
    w = covered.astype(np.float32)
    num = box3(ao * w)
    den = box3(w)
    filt = np.where(covered & (den > 0), num / np.maximum(den, 1e-6), ao)
    noise_before = float(np.abs(ao - filt)[covered].mean()) if covered.any() else 0.0
    # Hidden contact faces (lightmap_uvs) bake to ~0 against their flush occluder. They are not seen in a closed
    # layout, but an exterior wall's back IS seen from outside, and black islands bleed into neighbours at low mips:
    # fill them (plus a 2 px ring that stays clear of visible islands) with the median AO of the visible texels.
    vis_cnt, hid_cnt = _raster_uv1(mesh_objs, size)
    vis, hid = vis_cnt > 0, hid_cnt > 0
    overlap = int(((vis_cnt + hid_cnt) >= 2).sum())
    fill_val = float(np.median(filt[vis])) if vis.any() else 1.0
    hid_before = float(filt[hid & ~vis].mean()) if (hid & ~vis).any() else -1.0
    region = (hid | (_dilate(hid, 2) & ~_dilate(vis, 2))) & ~vis
    filt[region] = fill_val
    STATS["ao_" + name] = {"overlap_px": overlap, "hidden_px": int(hid.sum()), "hidden_before": hid_before,
                           "fill": fill_val, "filled_px": int(region.sum()), "visible_px": int(vis.sum())}
    px[:, :, 0] = px[:, :, 1] = px[:, :, 2] = filt
    px[:, :, 3] = 1.0
    img.pixels.foreach_set(px.ravel())
    img.update()
    img.pack()
    log("bake_ao %s: %spx %d samples dist %.2f, %d meshes, %d materials, coverage %.3f, mean AO %.3f, "
        "grain |ao-box3| %.4f, UV1 overlap %d px, visible %d px, hidden %d px (AO %.3f before fill) filled %d px "
        "with %.3f, %.1fs" % (name, sw if sw == sh else "%dx%d" % (sw, sh), samples, distance, len(mesh_objs), len(mats), coverage,
                              float(filt[vis].mean()) if vis.any() else 0, noise_before, overlap, int(vis.sum()),
                              int(hid.sum()), hid_before, int(region.sum()), fill_val, time.time() - t0))
    return img


# --------------------------------------------------------------------------------------------- export

def export_glb(path, roots):
    """Export roots + all descendants (meshes and ANCHOR empties) as GLB, +Y up, modifiers applied, JPEG AO."""
    objs = []
    for r in roots:
        objs += descendants(r)
    _select_only(objs, roots[0])
    os.makedirs(os.path.dirname(path), exist_ok=True)
    bpy.ops.export_scene.gltf(
        filepath=path, export_format="GLB", use_selection=True, export_yup=True, export_apply=True,
        export_texcoords=True, export_normals=True, export_tangents=False, export_materials="EXPORT",
        export_image_format="JPEG", export_jpeg_quality=90, export_cameras=False, export_lights=False,
        export_animations=False, export_extras=False, export_vertex_color="NONE", export_skins=False,
        export_morph=False)
    log("exported %s (%d objects, %.1f KB)" % (path, len(objs), os.path.getsize(path) / 1024.0))


def report_nodes(roots, expected=None):
    """Print per-node size/tris; return max bbox error (cm) against expected {name: (min, max)}."""
    worst = 0.0
    total = 0
    for r in roots:
        mn, mx = local_bounds(r)
        tris = sum(mesh_tris(o) for o in descendants(r) if o.type == "MESH")
        total += tris
        err = ""
        if expected and r.name in expected:
            emn, emx = expected[r.name]
            e = max(max(abs(mn[i] - emn[i]), abs(mx[i] - emx[i])) for i in range(3)) * 100
            worst = max(worst, e)
            err = " err %.2fcm%s" % (e, " OVER1CM" if e > 1.0 else "")
        print("NODE %-28s min(%.3f %.3f %.3f) max(%.3f %.3f %.3f) tris %d%s" % (
            r.name, mn.x, mn.y, mn.z, mx.x, mx.y, mx.z, tris, err))
    print("NODES total tris %d, worst bbox err %.2f cm; closed primitives checked %d, inverted+flipped %d" % (
        total, worst, STATS["closed_checked"], STATS["flipped"]))
    return worst


# --------------------------------------------------------------------------------------------- context helpers

def context_plane(name, mn, mx, coll=None):
    """Non-exported occluder box (three-space) for baking in context."""
    p = Part()
    p.box(mn, mx, "ctx")
    return make_object(name, p, collection=coll)


# --------------------------------------------------------------------------------------------- preview (script mode)

def _preview(glb, outdir, px):
    reset_scene()
    bpy.ops.import_scene.gltf(filepath=glb)
    sc = bpy.context.scene
    sc.render.engine = "BLENDER_EEVEE"
    sc.render.resolution_x = px
    sc.render.resolution_y = px
    sc.render.film_transparent = False
    sc.render.image_settings.media_type = "IMAGE"
    sc.render.image_settings.file_format = "PNG"
    sc.view_settings.view_transform = "Standard"
    w = bpy.data.worlds.new("W")
    sc.world = w
    bg = w.node_tree.nodes["Background"]
    bg.inputs["Color"].default_value = (0.32, 0.33, 0.36, 1)
    bg.inputs["Strength"].default_value = 0.9
    # AO into base colour so the bake is visible in the preview
    for m in bpy.data.materials:
        nt = m.node_tree
        bsdf = next((n for n in nt.nodes if n.type == "BSDF_PRINCIPLED"), None)
        img_node = None
        for n in nt.nodes:
            if n.type == "GROUP" and n.node_tree and "glTF" in n.node_tree.name and n.inputs.get("Occlusion"):
                if n.inputs["Occlusion"].is_linked:
                    src = n.inputs["Occlusion"].links[0].from_node
                    while src and src.type != "TEX_IMAGE" and src.inputs and src.inputs[0].is_linked:
                        src = src.inputs[0].links[0].from_node
                    if src and src.type == "TEX_IMAGE":
                        img_node = src
        if bsdf and img_node:
            base = bsdf.inputs["Base Color"]
            mix = nt.nodes.new("ShaderNodeMix")
            mix.data_type = "RGBA"
            mix.blend_type = "MULTIPLY"
            mix.inputs["Factor"].default_value = 1.0
            if base.is_linked:
                nt.links.new(base.links[0].from_socket, mix.inputs["A"])
            else:
                mix.inputs["A"].default_value = base.default_value
            nt.links.new(img_node.outputs["Color"], mix.inputs["B"])
            nt.links.new(mix.outputs["Result"], base)
    sun = bpy.data.objects.new("Sun", bpy.data.lights.new("Sun", "SUN"))
    sun.data.energy = 2.5
    sun.rotation_euler = (math.radians(50), math.radians(10), math.radians(35))
    sc.collection.objects.link(sun)
    cam = bpy.data.objects.new("Cam", bpy.data.cameras.new("Cam"))
    cam.data.type = "ORTHO"
    sc.collection.objects.link(cam)
    sc.camera = cam
    roots = [o for o in sc.objects if o.parent is None and o.name.split("_")[0] in ("KIT", "PROP", "ITEM", "HELD")]
    os.makedirs(outdir, exist_ok=True)
    # a floor grid under everything (grey, 10 cm squares visible through AO? keep plain)
    for r in roots:
        mine = set(descendants(r))
        for o in sc.objects:
            if o.type in ("MESH", "EMPTY"):
                o.hide_render = o not in mine
        bpy.context.view_layer.update()
        pts = []
        for o in descendants(r):
            if o.type == "MESH":
                pts += [o.matrix_world @ v.co for v in o.data.vertices]
        mn = Vector((min(p.x for p in pts), min(p.y for p in pts), min(p.z for p in pts)))
        mx = Vector((max(p.x for p in pts), max(p.y for p in pts), max(p.z for p in pts)))
        c = (mn + mx) / 2
        ext = (mx - mn).length
        for tag, d in (("a", Vector((0.9, -1.4, 0.75))), ("b", Vector((-1.1, 1.0, 0.55)))):
            d = d.normalized()
            cam.location = c + d * (ext * 2 + 1)
            cam.rotation_euler = (-d).to_track_quat("-Z", "Y").to_euler()
            cam.data.ortho_scale = ext * 1.08
            cam.data.clip_end = ext * 6 + 10
            sc.render.filepath = os.path.join(outdir, "%s_%s.png" % (r.name, tag)).replace("\\", "/")
            bpy.ops.render.render(write_still=True)
    print("PREVIEW rendered %d nodes" % len(roots))


if __name__ == "__main__":
    a = script_args()
    if a and a[0] == "preview":
        _preview(a[1], a[2], int(a[3]) if len(a) > 3 else 320)
        print("PREVIEW=OK")
