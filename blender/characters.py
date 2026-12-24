"""EKTOS SEZON - the skinned characters and the first-person arms, built procedurally (no hand edits, no clips).

    blender -b --factory-startup --python-exit-code 1 --python blender/characters.py -- \
        [--out public/assets/models/characters.glb] [--rig src/client/avatar/rig.json] \
        [--preview <dir>] [--autoweights-probe] [--plant-fail]

Output
  characters.glb  CHR_survivor  (armature) > CHR_survivor_body, CHR_survivor_face_normal, CHR_survivor_face_wrong,
                                             CHR_survivor_part_<hood|beanie|backpack|scarf|cap>
                  CHR_clerk     (armature) > CHR_clerk_body, CHR_clerk_face_normal, CHR_clerk_face_wrong
                  CHR_pool_lady (armature) > CHR_pool_lady_body (robe, swimsuit, bare feet, wet hair over the face)
                  CHR_mannequin (armature) > CHR_mannequin_body (featureless dummy with seams)
                  CHR_fp_arms   (empty)    > CHR_fp_arm_<R|L> (plain mesh) > ANCHOR_fp_hand_<R|L> (the held item's grip)
                  Skins on, no animations. Each armature has exactly the 22 bones in BONES.
                  *_face_normal / *_face_wrong (wave 4): each is a WHOLE realistic head (skull, face, ears, neck down
                  into the collar, two eyeball caps): sculpted as a signed distance field, baked (Cycles) into a
                  1024 colour map and a 1024 tangent normal map, decimated to <= 3k triangles (build_realistic_head).
                  The wrong (camcorder) head is the same mesh warped (eyes lower and further apart, the smile stretched,
                  the lower face slid) with its own colour map, darker eyes, the shared normal map. Only the heads
                  carry maps; the survivor's colour map holds multipliers (the client applies the outfit's skin).
  rig.json        what the GLB cannot carry, per rig (survivor, clerk, lady, mannequin): head length (top of head),
                  eye point, hand grip anchors. Written by this script; never edited by hand.
  --preview       Eevee renders: lineup, every face variant, the heads, the first-person arms holding held.glb items.

Conventions
  Blender: Z up, characters face -Y, their LEFT is +X. glTF/three: (x, y, z) -> (x, z, -y): face +Z, left +X.
  Rest pose: A-pose (arms ARM_DOWN_DEG below horizontal, palms toward the thighs, thumbs forward), feet flat,
  shoe soles at z = 0. Root bone at the floor origin.
  Weights: computed here from bone segments (chain projection with smooth blends at joints), max 4 per vertex,
  normalised. --autoweights-probe runs ARMATURE_AUTO on a copy and prints how it fared (see the log).
Prints CHARACTERS=OK at the end (the wrapper reads the log file for it).
"""
import json
import math
import os
import re
import struct
import sys

import bmesh
import bpy
import numpy as np
from mathutils import Vector
from mathutils.bvhtree import BVHTree

ARGS = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []


def arg(name, default=None):
    if name in ARGS:
        i = ARGS.index(name)
        if i + 1 < len(ARGS) and not ARGS[i + 1].startswith("--"):
            return ARGS[i + 1]
        return True
    return default


REPO = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
OUT_GLB = arg("--out", os.path.join(REPO, "public", "assets", "models", "characters.glb"))
OUT_RIG = arg("--rig", os.path.join(REPO, "src", "client", "avatar", "rig.json"))
PREVIEW = arg("--preview")
AUTOPROBE = arg("--autoweights-probe")
PLANT_FAIL = "--plant-fail" in ARGS
HEADS_ONLY_PREVIEW = "--heads-preview-only" in ARGS  # test hook: a failing check must leave the previous outputs untouched

BONES = [
    "root", "pelvis", "spine", "chest", "neck", "head",
    "shoulder_L", "shoulder_R", "upperarm_L", "upperarm_R", "forearm_L", "forearm_R", "hand_L", "hand_R",
    "thigh_L", "thigh_R", "shin_L", "shin_R", "foot_L", "foot_R", "toe_L", "toe_R",
]
PARENT = {
    "root": None, "pelvis": "root", "spine": "pelvis", "chest": "spine", "neck": "chest", "head": "neck",
}
for _s in ("L", "R"):
    PARENT.update({
        f"shoulder_{_s}": "chest", f"upperarm_{_s}": f"shoulder_{_s}", f"forearm_{_s}": f"upperarm_{_s}",
        f"hand_{_s}": f"forearm_{_s}", f"thigh_{_s}": "pelvis", f"shin_{_s}": f"thigh_{_s}",
        f"foot_{_s}": f"shin_{_s}", f"toe_{_s}": f"foot_{_s}",
    })

ARM_DOWN_DEG = 50.0
GRIP_TILT_DEG = 65.0
UP = Vector((0, 0, 1))
FWD = Vector((0, -1, 0))  # character forward in Blender


# ───────────────────────────── small math ─────────────────────────────

def smoothstep(e0, e1, x):
    if e0 == e1:
        return 1.0 if x >= e1 else 0.0
    t = max(0.0, min(1.0, (x - e0) / (e1 - e0)))
    return t * t * (3 - 2 * t)


def spow(c, e):
    return math.copysign(abs(c) ** (2.0 / e), c)


def lerp(a, b, t):
    return a + (b - a) * t


def newell(pts):
    n = Vector((0, 0, 0))
    for i, p in enumerate(pts):
        q = pts[(i + 1) % len(pts)]
        n.x += (p.y - q.y) * (p.z + q.z)
        n.y += (p.z - q.z) * (p.x + q.x)
        n.z += (p.x - q.x) * (p.y + q.y)
    return n


def to_three(v):
    return [round(v.x, 5), round(v.z, 5), round(-v.y, 5)]


def srgb(hexstr):
    h = hexstr.lstrip("#")
    out = []
    for i in (0, 2, 4):
        c = int(h[i:i + 2], 16) / 255.0
        out.append(c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4)
    return out


def norm_w(w):
    items = sorted(((k, v) for k, v in w.items() if v > 1e-4), key=lambda kv: -kv[1])[:4]
    s = sum(v for _, v in items)
    if s <= 0:
        raise RuntimeError("vertex without weights")
    items = [(k, v / s) for k, v in items if v / s >= 0.01]
    s = sum(v for _, v in items)
    return {k: v / s for k, v in items}


def mix_w(a, b, t):
    """(1-t)*a + t*b over weight dicts"""
    out = {k: v * (1 - t) for k, v in a.items()}
    for k, v in b.items():
        out[k] = out.get(k, 0.0) + v * t
    return out


def chain_weights(p, chain, radii):
    """chain: [(bone, a, b), ...] consecutive segments (b_i == a_{i+1} is the joint). The vertex belongs to the
    segment between the joint planes it lies between; within radii[j] of joint j it blends smoothly."""
    n = len(chain)
    s = []
    for j in range(n - 1):
        _, a0, jp = chain[j]
        _, _, b1 = chain[j + 1]
        d = (jp - a0).normalized() + (b1 - jp).normalized()
        d = d.normalized() if d.length > 1e-6 else (b1 - jp).normalized()
        s.append((p - jp).dot(d))
    idx = sum(1 for v in s if v > 0)
    w = {chain[idx][0]: 1.0}
    if idx > 0:
        t = smoothstep(-radii[idx - 1], radii[idx - 1], s[idx - 1])
        w = mix_w({chain[idx - 1][0]: 1.0}, {chain[idx][0]: 1.0}, t)
    if idx < n - 1:
        t = smoothstep(-radii[idx], radii[idx], s[idx])
        if t > 0:
            w = mix_w(w, {chain[idx + 1][0]: 1.0}, t)
    return w


# ───────────────────────────── mesh builder ─────────────────────────────

class MB:
    """Collects vertices (with bone weights), faces (with material + an interior reference point that fixes the
    winding so every normal points outward) and per-face smooth flags."""

    def __init__(self, name):
        self.name = name
        self.co, self.w, self.faces, self.fm, self.fs = [], [], [], [], []
        self.sections = {}

    def v(self, p, w):
        self.co.append(Vector(p))
        self.w.append(norm_w(w))
        return len(self.co) - 1

    def face(self, ids, mat, ref, smooth=True):
        pts = [self.co[i] for i in ids]
        c = sum(pts, Vector()) / len(pts)
        if newell(pts).dot(c - ref) < 0:
            ids = list(reversed(ids))
        self.faces.append(list(ids))
        self.fm.append(mat)
        self.fs.append(smooth)

    def mark(self):
        return (len(self.co), len(self.faces))

    def section(self, name, start):
        self.sections[name] = (start, self.mark())

    def bvh(self, name):
        (v0, f0), (v1, f1) = self.sections[name]
        verts = [self.co[i] for i in range(v0, v1)]
        polys = [[i - v0 for i in self.faces[k]] for k in range(f0, f1)]
        return BVHTree.FromPolygons(verts, polys)

    def tris(self):
        return sum(len(f) - 2 for f in self.faces)


def ring(center, ax, ay, rx, ry_pos, ry_neg, e, n, phase=0.0):
    pts = []
    for k in range(n):
        a = 2 * math.pi * k / n + phase
        cx, sy = spow(math.cos(a), e), spow(math.sin(a), e)
        pts.append(center + ax * (rx * cx) + ay * ((ry_pos if sy >= 0 else ry_neg) * sy))
    return pts


def loft(mb, rings, centers, band_mats, wfn, cap0=None, cap1=None, smooth=True):
    """rings: list of point lists (same count); centers: ring centres; band_mats[i]: material of the band between
    ring i and i+1; cap0/cap1: material of the end discs (None = open)."""
    ids = [[mb.v(p, wfn(p)) for p in r] for r in rings]
    n = len(rings[0])
    m = len(rings)
    for i in range(m - 1):
        c0, c1 = centers[i], centers[i + 1]
        flat = False
        prev = centers[i - 1] if i > 0 else c0
        nxt = centers[i + 2] if i + 2 < m else c1
        tdir = nxt - prev
        tdir = tdir.normalized() if tdir.length > 1e-9 else Vector((0, 0, 1))
        if abs((c1 - c0).dot(tdir)) < 1e-4:
            # zero-length step (hem/cuff): the annulus faces against the side the tube widens toward
            r0 = sum((p - c0).length for p in rings[i]) / n
            r1 = sum((p - c1).length for p in rings[i + 1]) / n
            ref = c0 + tdir * (0.05 if r1 > r0 else -0.05)
            flat = True
        else:
            ref = (c0 + c1) * 0.5
        for k in range(n):
            a, b = ids[i][k], ids[i][(k + 1) % n]
            c, d = ids[i + 1][(k + 1) % n], ids[i + 1][k]
            mb.face([a, b, c, d], band_mats[i], ref, smooth=smooth and not flat)
    for cap, ri, rj in ((cap0, 0, 1), (cap1, m - 1, m - 2)):
        if cap is None:
            continue
        cc = sum(rings[ri], Vector()) / n
        ci = mb.v(cc, wfn(cc))
        inner = centers[rj]
        for k in range(n):
            mb.face([ids[ri][k], ids[ri][(k + 1) % n], ci], cap, inner, smooth=False)
    return ids


def frame_for(d, hint):
    d = d.normalized()
    x = hint - d * hint.dot(d)
    if x.length < 1e-6:
        x = Vector((1, 0, 0)) - d * d.x
    x.normalize()
    y = d.cross(x)
    return x, y


def tube(mb, pts, radii, mats, wfn, n, hint=Vector((1, 0, 0)), ry_scale=1.0, cap0=None, cap1=None, e=2.0):
    """Circular-ish tube through pts (list of Vectors) with radii; mats per band."""
    rings, centers = [], []
    for i, c in enumerate(pts):
        if i == 0:
            d = pts[1] - pts[0]
        elif i == len(pts) - 1:
            d = pts[-1] - pts[-2]
        else:
            d = pts[i + 1] - pts[i - 1]
            if d.length < 1e-6:
                d = pts[i] - pts[i - 1] if (pts[i] - pts[i - 1]).length > 1e-6 else pts[i + 1] - pts[i]
        ax, ay = frame_for(d, hint)
        r = radii[i]
        rings.append(ring(c, ax, ay, r, r * ry_scale, r * ry_scale, e, n))
        centers.append(c)
    return loft(mb, rings, centers, mats, wfn, cap0, cap1)


def ellipsoid(mb, center, axes, radii, mat, wfn, nu=10, nv=6, ref=None, smooth=True):
    """UV ellipsoid; axes = (ax, ay, az) unit vectors, radii = (rx, ry, rz)."""
    ax, ay, az = axes
    rx, ry, rz = radii
    top = mb.v(center + az * rz, wfn(center + az * rz))
    bot = mb.v(center - az * rz, wfn(center - az * rz))
    rows = []
    for j in range(1, nv):
        th = math.pi * j / nv
        row = []
        for i in range(nu):
            ph = 2 * math.pi * i / nu
            p = center + ax * (rx * math.sin(th) * math.cos(ph)) + ay * (ry * math.sin(th) * math.sin(ph)) + az * (rz * math.cos(th))
            row.append(mb.v(p, wfn(p)))
        rows.append(row)
    ref = center if ref is None else ref
    for i in range(nu):
        mb.face([top, rows[0][i], rows[0][(i + 1) % nu]], mat, ref, smooth)
        mb.face([bot, rows[-1][(i + 1) % nu], rows[-1][i]], mat, ref, smooth)
    for j in range(len(rows) - 1):
        for i in range(nu):
            mb.face([rows[j][i], rows[j][(i + 1) % nu], rows[j + 1][(i + 1) % nu], rows[j + 1][i]], mat, ref, smooth)


# ───────────────────────────── projections for decals (face features, buttons, V-neck) ─────────────────────────────

class CylProj:
    """u = arc length around the vertical axis through `center` (0 = straight forward, +u toward the character's
    LEFT = +X), v = height above center. Rays go outward from the axis."""

    def __init__(self, bvh, center, r0):
        self.bvh, self.center, self.r0 = bvh, center, r0

    def hit(self, u, v):
        th = u / self.r0
        d = Vector((math.sin(th), -math.cos(th), 0.0))
        o = self.center + Vector((0, 0, v))
        loc, nrm, _i, _d = self.bvh.ray_cast(o, d, 1.0)
        if loc is None:
            raise RuntimeError(f"decal ray missed at u={u:.3f} v={v:.3f}")
        if nrm.dot(d) < 0:
            nrm = -nrm
        return loc, nrm


class FrontProj:
    """u = x, v = z; rays from the front (-Y) toward +Y."""

    def __init__(self, bvh):
        self.bvh = bvh

    def hit(self, u, v):
        o = Vector((u, -1.0, v))
        loc, nrm, _i, _d = self.bvh.ray_cast(o, Vector((0, 1, 0)), 2.0)
        if loc is None:
            raise RuntimeError(f"front decal ray missed at u={u:.3f} v={v:.3f}")
        if nrm.y > 0:
            nrm = -nrm
        return loc, nrm


def decal_grid(mb, proj, pts2, faces2, mat, wfn, offset):
    """2D points projected onto a surface (plus offset along the normal)."""
    ids = []
    refs = []
    for (u, v) in pts2:
        loc, nrm = proj.hit(u, v)
        p = loc + nrm * offset
        ids.append(mb.v(p, wfn(loc)))
        refs.append(loc - nrm * 0.05)
    for f in faces2:
        ref = sum((refs[i] for i in f), Vector()) / len(f)
        mb.face([ids[i] for i in f], mat, ref, True)
    return ids


def decal_ellipse(mb, proj, cu, cv, ru, rv, mat, wfn, offset, seg=12, rings_n=2, rot=0.0):
    pts = [(cu, cv)]
    cr, sr = math.cos(rot), math.sin(rot)
    for r in range(1, rings_n + 1):
        f = r / rings_n
        for k in range(seg):
            a = 2 * math.pi * k / seg
            x, y = ru * f * math.cos(a), rv * f * math.sin(a)
            pts.append((cu + x * cr - y * sr, cv + x * sr + y * cr))
    faces = []
    for k in range(seg):
        faces.append([0, 1 + k, 1 + (k + 1) % seg])
    for r in range(1, rings_n):
        b0, b1 = 1 + (r - 1) * seg, 1 + r * seg
        for k in range(seg):
            faces.append([b0 + k, b0 + (k + 1) % seg, b1 + (k + 1) % seg, b1 + k])
    return decal_grid(mb, proj, pts, faces, mat, wfn, offset)


def resample(curve, widths, step=0.004):
    """Subdivide a 2D polyline so a projected strip follows the surface instead of cutting under it."""
    out_c, out_w = [curve[0]], [widths[0]]
    for i in range(len(curve) - 1):
        (u0, v0), (u1, v1) = curve[i], curve[i + 1]
        n = max(1, int(math.ceil(math.hypot(u1 - u0, v1 - v0) / step)))
        for k in range(1, n + 1):
            t = k / n
            out_c.append((u0 + (u1 - u0) * t, v0 + (v1 - v0) * t))
            out_w.append(widths[i] + (widths[i + 1] - widths[i]) * t)
    return out_c, out_w


def decal_band(mb, proj, curve, widths, mat, wfn, offset):
    """A strip along a 2D polyline; widths[i] = full width at point i (perpendicular in the uv plane)."""
    curve, widths = resample(curve, widths)
    pts, faces = [], []
    n = len(curve)
    for i, (u, v) in enumerate(curve):
        if i == 0:
            du, dv = curve[1][0] - u, curve[1][1] - v
        elif i == n - 1:
            du, dv = u - curve[i - 1][0], v - curve[i - 1][1]
        else:
            du, dv = curve[i + 1][0] - curve[i - 1][0], curve[i + 1][1] - curve[i - 1][1]
        ln = math.hypot(du, dv) or 1.0
        nu, nv = -dv / ln, du / ln
        h = widths[i] * 0.5
        pts.append((u + nu * h, v + nv * h))
        pts.append((u - nu * h, v - nv * h))
    for i in range(n - 1):
        faces.append([2 * i, 2 * i + 1, 2 * i + 3, 2 * i + 2])
    return decal_grid(mb, proj, pts, faces, mat, wfn, offset)


def decal_box(mb, proj, poly2, mat, wfn, offset, thick, subdiv=2):
    """Convex outline (2D) as a thin raised plate following the surface: top + side walls."""
    cu = sum(p[0] for p in poly2) / len(poly2)
    cv = sum(p[1] for p in poly2) / len(poly2)
    rings_uv = []
    for r in range(1, subdiv + 1):
        f = r / subdiv
        rings_uv.append([(cu + (u - cu) * f, cv + (v - cv) * f) for (u, v) in poly2])
    n = len(poly2)
    hits_c = proj.hit(cu, cv)
    top_c = mb.v(hits_c[0] + hits_c[1] * (offset + thick), wfn(hits_c[0]))
    ref = hits_c[0] - hits_c[1] * 0.05
    top_rings, base_ring = [], []
    for ri, rr in enumerate(rings_uv):
        row = []
        for (u, v) in rr:
            loc, nrm = proj.hit(u, v)
            row.append(mb.v(loc + nrm * (offset + thick), wfn(loc)))
            if ri == len(rings_uv) - 1:
                base_ring.append(mb.v(loc + nrm * offset * 0.5, wfn(loc)))
        top_rings.append(row)
    for k in range(n):
        mb.face([top_c, top_rings[0][k], top_rings[0][(k + 1) % n]], mat, ref, False)
    for r in range(len(top_rings) - 1):
        for k in range(n):
            mb.face([top_rings[r][k], top_rings[r][(k + 1) % n], top_rings[r + 1][(k + 1) % n], top_rings[r + 1][k]], mat, ref, False)
    outer = top_rings[-1]
    for k in range(n):
        mb.face([outer[k], outer[(k + 1) % n], base_ring[(k + 1) % n], base_ring[k]], mat, ref, False)


def button(mb, proj, u, v, r, h, mat, wfn, seg=8):
    loc, nrm = proj.hit(u, v)
    ax, ay = frame_for(nrm, Vector((0, 0, 1)))
    base = [loc + nrm * 0.0005 + (ax * math.cos(2 * math.pi * k / seg) + ay * math.sin(2 * math.pi * k / seg)) * r for k in range(seg)]
    top = [loc + nrm * h + (ax * math.cos(2 * math.pi * k / seg) + ay * math.sin(2 * math.pi * k / seg)) * r * 0.75 for k in range(seg)]
    w = wfn(loc)
    bi = [mb.v(p, w) for p in base]
    ti = [mb.v(p, w) for p in top]
    tc = mb.v(loc + nrm * (h * 1.15), w)
    ref = loc - nrm * 0.02
    for k in range(seg):
        mb.face([bi[k], bi[(k + 1) % seg], ti[(k + 1) % seg], ti[k]], mat, ref, True)
        mb.face([ti[k], ti[(k + 1) % seg], tc], mat, ref, True)


# ───────────────────────────── characters: parameters ─────────────────────────────

SURVIVOR = dict(
    obj="CHR_survivor", key="survivor", height=1.75,
    ankle_z=0.085, shin=0.41, thigh=0.405, hip_x=0.092, pelvis_up=0.03,
    torso=0.53, spine_at=0.17, chest_at=0.45, neck=0.11, head_len=0.18,
    shoulder_x=0.175, shoulder_drop=0.05, clav_in=0.03,
    upperarm=0.285, forearm=0.255, hand=0.185,
    foot_fwd=0.125, ball_z=0.025, toe_len=0.07,
    head=dict(c=(0.0, 0.0, 1.640), rx=0.076, ry_f=0.098, ry_b=0.104, rz_t=0.110, rz_b=0.115, jaw=0.30),
    mats={
        "M_skin": ("#c99a7c", 0.55, 0.0), "M_jacket": ("#2b3a4f", 0.62, 0.0), "M_pants": ("#34425a", 0.85, 0.0),
        "M_shoes": ("#3a3836", 0.6, 0.0), "M_hair": ("#2a1d15", 0.7, 0.0), "M_accent": ("#9c2b2b", 0.7, 0.0),
        "M_eye": ("#1a1414", 0.35, 0.0), "M_gear": ("#1d1f22", 0.7, 0.0),
        "M_skin_wrong": ("#b9bcb8", 0.6, 0.0), "M_void": ("#000000", 1.0, 0.0), "M_socket": ("#262422", 0.95, 0.0),
        "M_lip_wrong": ("#8d8a88", 0.6, 0.0),
    },
    # build_realistic_head: the local head frame's origin (between the eyeballs) in the character's space
    head_origin=(0.0, -0.079, 1.628),
)

CLERK = dict(
    obj="CHR_clerk", key="clerk", height=2.05,
    ankle_z=0.10, shin=0.50, thigh=0.51, hip_x=0.097, pelvis_up=0.035,
    torso=0.567, spine_at=0.17, chest_at=0.45, neck=0.148, head_len=0.19,
    shoulder_x=0.169, shoulder_drop=0.055, clav_in=0.03,
    upperarm=0.334, forearm=0.3435, hand=0.26,
    foot_fwd=0.15, ball_z=0.022, toe_len=0.085,
    head=dict(c=(0.0, 0.0, 1.945), rx=0.071, ry_f=0.100, ry_b=0.104, rz_t=0.105, rz_b=0.125, jaw=0.34),
    mats={
        "M_skin": ("#a19b92", 0.40, 0.0), "M_uniform": ("#5a2a2c", 0.8, 0.0), "M_shirt": ("#d3cbb8", 0.75, 0.0),
        "M_hair": ("#1c1a18", 0.58, 0.0), "M_eye": ("#090808", 0.3, 0.0), "M_mouth": ("#8c5f58", 0.55, 0.0),
        "M_brass": ("#b08d3c", 0.35, 0.9), "M_trousers": ("#211f22", 0.8, 0.0), "M_shoes": ("#0c0c0d", 0.22, 0.0),
        "M_sclera": ("#d8d1c2", 0.4, 0.0),
        "M_skin_wrong": ("#8c8d86", 0.6, 0.0),
    },
    # the camcorder face (BRIEF 10) is the realistic head warped (head_clerk()['warp']); origin as the survivor's
    head_origin=(0.0, -0.081, 1.927),
)

# The Lady at the Pool: 1.70 m, barefoot, a faded hotel bathrobe over a modest one-piece, long wet hair over the face.
# Her whole body is camcorder-only (monsters.json visibleTo); under night vision only luminance survives, so the
# read is a pale figure, a white robe and a black curtain of hair.
LADY = dict(
    obj="CHR_pool_lady", key="lady", height=1.70,
    ankle_z=0.075, shin=0.40, thigh=0.40, hip_x=0.085, pelvis_up=0.03,
    torso=0.50, spine_at=0.17, chest_at=0.45, neck=0.115, head_len=0.18,
    shoulder_x=0.158, shoulder_drop=0.05, clav_in=0.03,
    upperarm=0.27, forearm=0.245, hand=0.175,
    foot_fwd=0.118, ball_z=0.02, toe_len=0.058,
    head=dict(c=(0.0, 0.0, 1.590), rx=0.069, ry_f=0.092, ry_b=0.097, rz_t=0.110, rz_b=0.112, jaw=0.33),
    mats={
        "M_skin": ("#a9b9c3", 0.42, 0.0), "M_hair": ("#08090a", 0.32, 0.0), "M_robe": ("#d3cfc3", 0.93, 0.0),
        "M_robe_dark": ("#b7b2a4", 0.93, 0.0), "M_swim": ("#2b4650", 0.55, 0.0), "M_eye": ("#040404", 0.9, 0.0),
        "M_mouth": ("#5d6268", 0.6, 0.0),
    },
)

# The Mannequins: a featureless boutique dummy, rigged like the humans (same 22 bones). No face, no ears, no hair;
# seams where a shop mannequin comes apart (neck, waist, upper arms, wrists).
MANNEQUIN = dict(
    obj="CHR_mannequin", key="mannequin", height=1.85,
    ankle_z=0.08, shin=0.45, thigh=0.45, hip_x=0.088, pelvis_up=0.03,
    torso=0.55, spine_at=0.17, chest_at=0.45, neck=0.11, head_len=0.18,
    shoulder_x=0.168, shoulder_drop=0.05, clav_in=0.03,
    upperarm=0.30, forearm=0.27, hand=0.18,
    foot_fwd=0.13, ball_z=0.022, toe_len=0.064,
    head=dict(c=(0.0, 0.0, 1.745), rx=0.067, ry_f=0.088, ry_b=0.094, rz_t=0.105, rz_b=0.125, jaw=0.42),
    mats={"M_plastic": ("#d8c2b3", 0.6, 0.0), "M_seam": ("#57524b", 0.6, 0.0)},
)

# First-person arms (viewmodel): two forearms + hands built around the held items' grips. Colours are the
# survivor's slots (the client recolours M_jacket / M_accent / M_skin by outfit like the avatar).
FP_ARMS = dict(
    obj="CHR_fp_arms",
    mats={"M_skin": ("#c99a7c", 0.55, 0.0), "M_jacket": ("#2b3a4f", 0.62, 0.0), "M_accent": ("#9c2b2b", 0.7, 0.0)},
    barrel_r=0.018,            # held.glb HELD_flashlight handle radius around ANCHOR_grip_flashlight (measured)
    cam_side=0.012,            # held.glb HELD_camcorder side face (x 0.045) minus ANCHOR_grip_camcorder x (0.033)
    cam_bottom=-0.045,         # camcorder bottom (y -0.055) relative to its grip anchor (y -0.010)
    forearm_dir_R=(-0.30, -0.50, -0.81), forearm_dir_L=(0.30, -0.50, -0.81),   # grip space: x = item left, y up, z fwd
    forearm_len=0.34,
)


def joints(P):
    s = {}
    hip_z = P["ankle_z"] + P["shin"] + P["thigh"]
    pel = hip_z + P["pelvis_up"]
    neck_base = pel + P["torso"]
    head_base = neck_base + P["neck"]
    top = head_base + P["head_len"]
    s["hip_z"], s["neck_base"], s["head_base"], s["top"] = hip_z, neck_base, head_base, top
    B = {}
    B["root"] = (Vector((0, 0, 0)), Vector((0, 0, 0.1)))
    B["pelvis"] = (Vector((0, 0, pel)), Vector((0, 0, pel + P["torso"] * P["spine_at"])))
    B["spine"] = (B["pelvis"][1].copy(), Vector((0, 0, pel + P["torso"] * P["chest_at"])))
    B["chest"] = (B["spine"][1].copy(), Vector((0, 0, neck_base)))
    B["neck"] = (Vector((0, 0, neck_base)), Vector((0, 0.0, head_base)))
    B["head"] = (Vector((0, 0, head_base)), Vector((0, 0, top)))
    a = math.radians(ARM_DOWN_DEG)
    for side, sx in (("L", 1.0), ("R", -1.0)):
        sj = Vector((sx * P["shoulder_x"], 0.0, neck_base - P["shoulder_drop"]))
        B[f"shoulder_{side}"] = (Vector((sx * P["clav_in"], -0.01, neck_base - 0.03)), sj.copy())
        d = Vector((sx * math.cos(a), 0.0, -math.sin(a)))
        el = sj + d * P["upperarm"]
        wr = el + d * P["forearm"]
        tip = wr + d * P["hand"]
        B[f"upperarm_{side}"] = (sj.copy(), el)
        B[f"forearm_{side}"] = (el.copy(), wr)
        B[f"hand_{side}"] = (wr.copy(), tip)
        hx = sx * P["hip_x"]
        hip = Vector((hx, 0.0, hip_z))
        knee = Vector((hx + sx * 0.003, -0.012, P["ankle_z"] + P["shin"]))
        ank = Vector((hx + sx * 0.006, 0.0, P["ankle_z"]))
        ball = Vector((ank.x + sx * 0.004, -P["foot_fwd"], P["ball_z"]))
        toe = Vector((ball.x, -P["foot_fwd"] - P["toe_len"], P["ball_z"] * 0.8))
        B[f"thigh_{side}"] = (hip, knee)
        B[f"shin_{side}"] = (knee.copy(), ank)
        B[f"foot_{side}"] = (ank.copy(), ball)
        B[f"toe_{side}"] = (ball.copy(), toe)
    s["B"] = B
    if abs(top - P["height"]) > 0.001:
        raise RuntimeError(f"{P['obj']}: skeleton top {top:.4f} != height {P['height']}")
    return s


def make_armature(P, J):
    arm = bpy.data.armatures.new(P["obj"] + "_armature")
    rig = bpy.data.objects.new(P["obj"], arm)
    bpy.context.scene.collection.objects.link(rig)
    bpy.context.view_layer.objects.active = rig
    rig.select_set(True)
    bpy.ops.object.mode_set(mode="EDIT")
    ebs = {}
    for name in BONES:
        eb = arm.edit_bones.new(name)
        h, t = J["B"][name]
        eb.head, eb.tail = h, t
        eb.roll = 0.0
        eb.use_deform = True
        ebs[name] = eb
    for name in BONES:
        if PARENT[name]:
            ebs[name].parent = ebs[PARENT[name]]
            ebs[name].use_connect = False
    bpy.ops.object.mode_set(mode="OBJECT")
    return rig


# ───────────────────────────── weights per body region ─────────────────────────────

class Weights:
    def __init__(self, P, J):
        self.P, self.J, self.B = P, J, J["B"]

    def seg(self, name):
        return self.B[name]

    def torso(self, p):
        B = self.B
        chain = [("pelvis",) + B["pelvis"], ("spine",) + B["spine"], ("chest",) + B["chest"], ("neck",) + B["neck"]]
        w = chain_weights(p, chain, [0.05, 0.06, 0.03])
        hip_z = self.J["hip_z"]
        for side, sx in (("L", 1.0), ("R", -1.0)):
            lat = smoothstep(0.015, 0.09, sx * p.x)
            low = smoothstep(hip_z + 0.05, hip_z - 0.06, p.z)
            k = 0.85 * lat * low
            if k > 0:
                w = mix_w(w, {f"thigh_{side}": 1.0}, k)
            sj = B[f"upperarm_{side}"][0]
            lat2 = smoothstep(sj.x * sx - 0.08, sj.x * sx + 0.0, sx * p.x)
            hi = smoothstep(sj.z - 0.16, sj.z - 0.04, p.z)
            k2 = 0.8 * lat2 * hi
            if k2 > 0:
                w = mix_w(w, {f"shoulder_{side}": 0.7, f"upperarm_{side}": 0.3}, k2)
        return w

    def arm(self, side):
        B = self.B
        chain = [(f"shoulder_{side}",) + B[f"shoulder_{side}"], (f"upperarm_{side}",) + B[f"upperarm_{side}"],
                 (f"forearm_{side}",) + B[f"forearm_{side}"], (f"hand_{side}",) + B[f"hand_{side}"]]
        return lambda p: chain_weights(p, chain, [0.05, 0.045, 0.03])

    def leg(self, side):
        """trouser leg: pelvis -> thigh -> shin; the hem below the ankle stays with the shin"""
        B = self.B
        hip = B[f"thigh_{side}"][0]
        chain = [("pelvis", hip + Vector((0, 0, 0.15)), hip), (f"thigh_{side}",) + B[f"thigh_{side}"],
                 (f"shin_{side}",) + B[f"shin_{side}"]]
        return lambda p: chain_weights(p, chain, [0.06, 0.05])

    def shoe(self, side):
        B = self.B
        chain = [(f"foot_{side}",) + B[f"foot_{side}"], (f"toe_{side}",) + B[f"toe_{side}"]]
        return lambda p: chain_weights(p, chain, [0.022])

    def neck(self, p):
        B = self.B
        chain = [("chest",) + B["chest"], ("neck",) + B["neck"], ("head",) + B["head"]]
        return chain_weights(p, chain, [0.03, 0.035])

    @staticmethod
    def rigid(name):
        return lambda p: {name: 1.0}


# ───────────────────────────── body parts ─────────────────────────────

def build_torso(mb, W, stations, e=2.6, n=20):
    rings, centers, mats = [], [], []
    for (z, rx, yf, yb, mat) in stations:
        c = Vector((0, (yb - yf) * 0.15, z))
        rings.append(ring(c, Vector((1, 0, 0)), Vector((0, 1, 0)), rx, yb, yf, e, n))
        centers.append(c)
        mats.append(mat)
    loft(mb, rings, centers, mats[:-1], W.torso, cap0=mats[0], cap1=mats[-1])


def build_limb(mb, wfn, chain_pts, stations, n, hint, ry_scale=1.0, dome=False):
    """stations: (dist along the polyline chain_pts from its start, radius, mat-of-band-after).
    dome: the start is a rounded shoulder instead of a flat disc (raised arms at the catch show it)."""
    if dome:
        d0, r0, m0 = stations[0]
        d1 = stations[1][0]
        stations = [(d0 - 0.10 * d1, r0 * 0.42, m0), (d0 + 0.06 * d1, r0 * 0.78, m0), (d0 + 0.38 * d1, r0 * 1.06, m0)] + list(stations[1:])
    seglens = [(chain_pts[i + 1] - chain_pts[i]).length for i in range(len(chain_pts) - 1)]

    def at(dist):
        if dist <= 0:
            d = (chain_pts[1] - chain_pts[0]).normalized()
            return chain_pts[0] + d * dist
        acc = 0.0
        for i, L in enumerate(seglens):
            if dist <= acc + L or i == len(seglens) - 1:
                t = (dist - acc) / L
                return chain_pts[i].lerp(chain_pts[i + 1], t)
            acc += L
        return chain_pts[-1]

    pts = [at(s[0]) for s in stations]
    radii = [s[1] for s in stations]
    mats = [s[2] for s in stations[:-1]]
    tube(mb, pts, radii, mats, wfn, n, hint=hint, ry_scale=ry_scale, cap0=stations[0][2], cap1=stations[-1][2])


def build_shoe(mb, W, side, J, P, prof, mat, n=12):
    """prof: (y offset from the ankle (+ = back), half width, top height, bottom lift)."""
    ank = J["B"][f"foot_{side}"][0]
    sx = 1.0 if side == "L" else -1.0
    wfn = W.shoe(side)
    rings, centers = [], []
    for (dy, hw, top, lift) in prof:
        cx = ank.x + sx * 0.004
        zc = lift + (top - lift) * 0.38
        pts = []
        for k in range(n):
            a = 2 * math.pi * k / n
            x = cx + hw * spow(math.cos(a), 2.6)
            s = math.sin(a)
            if s >= 0:
                z = zc + (top - zc) * abs(s) ** (2.0 / 2.4)
            else:
                z = lift + (zc - lift) * (1.0 - abs(s) ** (2.0 / 5.0))
            pts.append(Vector((x, ank.y + dy, z)))
        rings.append(pts)
        centers.append(Vector((cx, ank.y + dy, zc)))
    loft(mb, rings, centers, [mat] * (len(rings) - 1), wfn, cap0=mat, cap1=mat)


def hand_frame(J, side):
    h, t = J["B"][f"hand_{side}"]
    d = (t - h).normalized()
    sx = 1.0 if side == "L" else -1.0
    a = math.radians(ARM_DOWN_DEG)
    n = Vector((-sx * math.sin(a), 0.0, -math.cos(a)))  # palm faces this way (toward the thigh)
    f = FWD.copy()                                       # thumb side
    return h, d, n, f


def build_hand(mb, J, side, scale, mat):
    w0, d, n, f = hand_frame(J, side)
    wfn = Weights.rigid(f"hand_{side}")
    L = scale
    # palm + fingers (a mitten curled toward the palm)
    st = [(-0.035, 0.030, 0.016, 0.0), (0.0, 0.034, 0.017, 0.0), (0.045, 0.041, 0.016, 0.0), (0.090, 0.043, 0.015, 0.002),
          (0.120, 0.041, 0.013, 0.010), (0.150, 0.037, 0.011, 0.022), (0.172, 0.032, 0.010, 0.034), (0.182, 0.024, 0.008, 0.040)]
    rings, centers = [], []
    for (t, hw, ht, curl) in st:
        c = w0 + d * (t * L) + n * (curl * L)
        rings.append(ring(c, f, n, hw * L, ht * L, ht * L, 2.3, 10))
        centers.append(c)
    loft(mb, rings, centers, [mat] * (len(rings) - 1), wfn, cap0=mat, cap1=mat)
    # thumb
    base = w0 + d * (0.035 * L) + f * (0.030 * L) + n * (0.006 * L)
    tdir = (f * 0.55 + d * 0.75 + n * 0.25).normalized()
    pts = [base, base + tdir * (0.035 * L), base + tdir * (0.062 * L) + n * (0.008 * L)]
    tube(mb, pts, [0.012 * L, 0.0105 * L, 0.008 * L], [mat, mat], wfn, 8, hint=n, cap0=mat, cap1=mat)
    # grip anchors (where a held item's own ANCHOR_grip_* goes; item forward = +Z of the anchor):
    #  R (flashlight) power grip: the barrel lies diagonally across the palm, GRIP_TILT_DEG from the thumb axis
    #    toward the fingers, so it can point ahead while the forearm points forward-down;
    #  L (camcorder) side grip: palm on the camcorder's side, fingers along it, thumb on top.
    if side == "R":
        b = math.radians(GRIP_TILT_DEG)
        fwd = f * math.cos(b) + d * math.sin(b)
        up = f * math.sin(b) - d * math.cos(b)
        return {"pos": w0 + d * (0.100 * L) + n * (0.030 * L), "fwd": fwd, "up": up, "kind": "power"}
    return {"pos": w0 + d * (0.085 * L) + n * (0.022 * L), "fwd": d.copy(), "up": f.copy(), "kind": "side"}


def build_long_hand(mb, J, side, scale, mat):
    """The Clerk's hand: a narrow palm and four separate fingers, too long, with swollen knuckles, loosely curled.
    A mitten read as a pale paddle from across a room."""
    w0, d, n, f = hand_frame(J, side)
    wfn = Weights.rigid(f"hand_{side}")
    L = scale
    st = [(-0.035, 0.028, 0.015), (0.0, 0.031, 0.016), (0.045, 0.036, 0.013), (0.082, 0.037, 0.011), (0.094, 0.033, 0.008)]
    rings, centers = [], []
    for (t, hw, ht) in st:
        c = w0 + d * (t * L)
        rings.append(ring(c, f, n, hw * L, ht * L, ht * L, 2.3, 10))
        centers.append(c)
    loft(mb, rings, centers, [mat] * (len(rings) - 1), wfn, cap0=mat, cap1=mat)
    # fingers, thumb side first: (across the palm, knuckle at, length, how far it splays)
    for across, root, length, splay in ((0.027, 0.084, 0.128, 0.10), (0.009, 0.090, 0.148, 0.03),
                                        (-0.009, 0.088, 0.138, -0.03), (-0.026, 0.080, 0.108, -0.12)):
        base = w0 + d * (root * L) + f * (across * L)
        along = (d + f * splay).normalized()
        pts, radii = [], []
        for k, curl, r in ((0.0, 0.0, 0.0098), (0.30, 0.006, 0.0068), (0.38, 0.010, 0.0090), (0.66, 0.026, 0.0058),
                           (0.73, 0.032, 0.0076), (0.92, 0.052, 0.0054), (1.0, 0.062, 0.0032)):
            pts.append(base + along * (k * length * L) + n * (curl * L))
            radii.append(r * L)
        tube(mb, pts, radii, [mat] * (len(pts) - 1), wfn, 7, hint=n, cap0=mat, cap1=mat)
    base = w0 + d * (0.030 * L) + f * (0.028 * L) + n * (0.006 * L)
    tdir = (f * 0.60 + d * 0.72 + n * 0.22).normalized()
    pts = [base, base + tdir * (0.036 * L), base + tdir * (0.046 * L), base + tdir * (0.092 * L) + n * (0.014 * L)]
    tube(mb, pts, [0.0118 * L, 0.0082 * L, 0.0096 * L, 0.0040 * L], [mat] * 3, wfn, 7, hint=n, cap0=mat, cap1=mat)
    # the same anchors as build_hand (rig.json): he holds nothing, the contract stays
    if side == "R":
        b = math.radians(GRIP_TILT_DEG)
        fwd = f * math.cos(b) + d * math.sin(b)
        up = f * math.sin(b) - d * math.cos(b)
        return {"pos": w0 + d * (0.100 * L) + n * (0.030 * L), "fwd": fwd, "up": up, "kind": "power"}
    return {"pos": w0 + d * (0.085 * L) + n * (0.022 * L), "fwd": d.copy(), "up": f.copy(), "kind": "side"}


def head_shape(H):
    c = Vector(H["c"])

    def f(nv):
        x, y, z = nv.x, nv.y, nv.z
        px = spow(x, 2.15) * H["rx"]
        py = spow(y, 2.15) * (H["ry_f"] if y < 0 else H["ry_b"])
        pz = z * (H["rz_t"] if z >= 0 else H["rz_b"])
        if z < 0:
            t = -z
            px *= 1.0 - H["jaw"] * t ** 1.6
            if y > 0:
                py *= 1.0 - 0.45 * t
            else:
                py *= 1.0 - 0.18 * t ** 2
        else:
            px *= 1.0 + 0.04 * z  # slightly wider skull
        return c + Vector((px, py, pz))
    return f


def sphere_dirs(nu, nv):
    dirs = [Vector((0, 0, 1))]
    for j in range(1, nv):
        th = math.pi * j / nv
        for i in range(nu):
            ph = 2 * math.pi * i / nu
            dirs.append(Vector((math.sin(th) * math.cos(ph), math.sin(th) * math.sin(ph), math.cos(th))))
    dirs.append(Vector((0, 0, -1)))
    faces = []
    for i in range(nu):
        faces.append([0, 1 + i, 1 + (i + 1) % nu])
    for j in range(nv - 2):
        b0, b1 = 1 + j * nu, 1 + (j + 1) * nu
        for i in range(nu):
            faces.append([b0 + i, b0 + (i + 1) % nu, b1 + (i + 1) % nu, b1 + i])
    last = len(dirs) - 1
    b = 1 + (nv - 2) * nu
    for i in range(nu):
        faces.append([last, b + (i + 1) % nu, b + i])
    return dirs, faces


def shell(mb, shape, center, dirs, faces, scale, add, lo, mat, wfn, smooth=True, hi=None):
    """A shell over a shape(dir) surface, pushed out by scale/add, covering lo(dir) <= dir.z <= hi(dir).
    Faces that straddle a line keep their outside vertices moved onto the line along their meridian, so the
    edge follows the line smoothly instead of the sphere's face stairs."""
    def inside(d):
        return lo(d) <= d.z <= (hi(d) if hi else 2.0)

    def clip(d):
        z = min(max(d.z, lo(d)), hi(d) if hi else 2.0)
        xy = math.hypot(d.x, d.y)
        if xy < 1e-9:
            return d
        r = math.sqrt(max(0.0, 1.0 - z * z))
        return Vector((d.x / xy * r, d.y / xy * r, z))

    idmap = {}
    for f in faces:
        if not any(inside(dirs[i]) for i in f):
            continue
        ids = []
        for i in f:
            if i not in idmap:
                d = dirs[i] if inside(dirs[i]) else clip(dirs[i])
                p = shape(d)
                p = center + (p - center) * scale
                p = p + (p - center).normalized() * add
                idmap[i] = mb.v(p, wfn(p))
            ids.append(idmap[i])
        if len(set(ids)) < 3 or len({tuple(round(c, 6) for c in mb.co[i]) for i in ids}) < 3:
            continue
        mb.face(ids, mat, center, smooth)


# the hair shell: finer than the hats' (a chord between two border vertices 18 deg apart sank ~0.9 mm into the convex
# scalp: the skin poked through along the hairline in a zigzag); its border sits HAIR_EDGE over the scalp, more than
# the chord sag at 11 deg (~0.35 mm), so it never crosses the skin
HAIR_DIRS = (32, 16)
HAIR_EDGE = 0.0006


def hair_lumps(d):
    """smooth deterministic bumps over the sphere of directions, about -1..1: hair is not a turned cap"""
    return (math.sin(7.1 * d.x + 1.9 * d.z + 0.6) * math.sin(6.3 * d.y - 2.3 * d.x + 1.1)
            + 0.6 * math.sin(11.3 * d.z + 4.1 * d.y + 2.0) * math.sin(9.7 * d.x + 0.4)) / 1.3


def hair_shell(mb, shape, center, dirs, faces, scale, add, lo, mat, wfn, band=0.10, edge_add=-0.0015, hi=None,
               vol=0.0, lump=0.0):
    """shell() whose thickness tapers to edge_add over `band` (in dir.z) above the hairline lo(dir): the hair lies on
    the scalp at its edge instead of ending in a step; edge_add < 0 sinks the very edge under the skin, so the
    hairline seen is where the shell crosses the scalp (smooth) and not the shell's stepped border. vol (m) adds
    volume toward the crown, lump (m) gentle bumps (hair_lumps), both zero at the edge."""
    def inside(d):
        return lo(d) <= d.z <= (hi(d) if hi else 2.0)

    def clip(d):
        z = min(max(d.z, lo(d)), hi(d) if hi else 2.0)
        xy = math.hypot(d.x, d.y)
        if xy < 1e-9:
            return d
        r = math.sqrt(max(0.0, 1.0 - z * z))
        return Vector((d.x / xy * r, d.y / xy * r, z))

    idmap = {}
    for f in faces:
        if not any(inside(dirs[i]) for i in f):
            continue
        ids = []
        for i in f:
            if i not in idmap:
                d = dirs[i] if inside(dirs[i]) else clip(dirs[i])
                w = smoothstep(lo(d), lo(d) + band, d.z)
                p = shape(d)
                p = center + (p - center) * (1.0 + (scale - 1.0) * w)
                extra = vol * smoothstep(lo(d) + band, lo(d) + band + 0.45, d.z) + lump * hair_lumps(d) * w
                p = p + (p - center).normalized() * (edge_add + (add - edge_add) * w + extra)
                idmap[i] = mb.v(p, wfn(p))
            ids.append(idmap[i])
        if len(set(ids)) < 3 or len({tuple(round(c, 6) for c in mb.co[i]) for i in ids}) < 3:
            continue
        mb.face(ids, mat, center, True)


def build_head(mb, P, mat_skin):
    H = P["head"]
    shape = head_shape(H)
    c = Vector(H["c"])
    dirs, faces = sphere_dirs(20, 14)
    wfn = Weights.rigid("head")
    start = mb.mark()
    ids = [mb.v(shape(d), wfn(None)) for d in dirs]
    for f in faces:
        mb.face([ids[i] for i in f], mat_skin, c, True)
    mb.section("head", start)
    return shape, c, dirs, faces


def build_ears(mb, P, mat, size=1.0):
    H = P["head"]
    c = Vector(H["c"])
    wfn = Weights.rigid("head")
    for sx in (1.0, -1.0):
        ec = c + Vector((sx * (H["rx"] * 0.97), 0.008, -0.008))
        ax = Vector((sx, 0.25, 0)).normalized()
        ay = Vector((0, 1, 0)) - ax * ax.y
        ay.normalize()
        az = ax.cross(ay)
        ellipsoid(mb, ec, (ax, ay, az), (0.011 * size, 0.019 * size, 0.030 * size), mat, wfn, 8, 6, ref=ec - ax * 0.01)


def hairline(front, side, back, temple=0.0):
    """threshold on dir.z as a function of the azimuth: front (-Y), sides, back (+Y); temple raises it a little
    either side of the forehead (a hairline is not a cap's rim)"""
    def h(d):
        xy = math.hypot(d.x, d.y) or 1e-6
        fr = max(0.0, -d.y / xy)
        bk = max(0.0, d.y / xy)
        az = math.atan2(abs(d.x), -d.y)
        return side + (front - side) * fr ** 1.5 + (back - side) * bk ** 1.2 + temple * math.exp(-((az - 0.75) / 0.22) ** 2)
    return h


def hair_line_of(H, raise_=True):
    """the hairline of H: painted (raise_=False) or the hair shell's border (shell_raise higher)"""
    hh = H["hair"]
    r = hh["shell_raise"] if raise_ else 0.0
    return hairline(hh["line"][0] + r, hh["line"][1] + r, hh["line"][2] + r, hh.get("temple", 0.0))


def nose(mb, proj, u, v, size, mat, wfn, tilt=0.0):
    loc, nrm = proj.hit(u, v)
    fwd = nrm.copy()
    up = Vector((math.sin(tilt), 0, math.cos(tilt)))
    up = (up - fwd * up.dot(fwd)).normalized()
    side = up.cross(fwd).normalized()
    c = loc + fwd * (0.004 * size) - up * (0.004 * size)
    ellipsoid(mb, c, (side, fwd, up), (0.0105 * size, 0.0125 * size, 0.024 * size), mat, wfn, 8, 6, ref=loc - fwd * 0.02)
    # tip ball
    c2 = loc + fwd * (0.010 * size) - up * (0.016 * size)
    ellipsoid(mb, c2, (side, fwd, up), (0.0105 * size, 0.0095 * size, 0.0085 * size), mat, wfn, 8, 5, ref=loc - fwd * 0.02)


def smile(mb, proj, v0, half_w, corner_rise, lip_up, lip_lo, seam_w, seam_ext, mat_lip, mat_seam, wfn, n=11,
          split_open=0.0, skew=0.0, u0=0.0, lift=0.0):
    curve, wu, wl, ws = [], [], [], []
    for i in range(n):
        u = -half_w + 2 * half_w * i / (n - 1)
        t = u / half_w
        v = v0 + corner_rise * t * t + skew * t
        curve.append((u0 + u, v))
        taper = 1.0 - 0.75 * abs(t) ** 2.2
        wu.append((u0 + u, v + lip_up * 0.5 * taper, lip_up * taper))
        wl.append((u0 + u, v - lip_lo * 0.5 * taper, lip_lo * taper))
    decal_band(mb, proj, [(a, b) for (a, b, _) in wu], [c for (_, _, c) in wu], mat_lip, wfn, 0.0012 + lift)
    decal_band(mb, proj, [(a, b) for (a, b, _) in wl], [c for (_, _, c) in wl], mat_lip, wfn, 0.0012 + lift)
    # seam: longer than the lips by seam_ext on each side, following the same curve
    sc, sw = [], []
    m = n + 4
    for i in range(m):
        u = -(half_w + seam_ext) + 2 * (half_w + seam_ext) * i / (m - 1)
        t = u / half_w
        v = v0 + corner_rise * t * t + skew * t
        sc.append((u0 + u, v))
        sw.append(seam_w * (1.0 - 0.6 * min(1.0, abs(t)) ** 3) + split_open * max(0.0, 1.0 - abs(t) * 1.4))
    decal_band(mb, proj, sc, sw, mat_seam, wfn, 0.0020 + lift)


# ───────────────────────────── realistic heads (wave 4) ─────────────────────────────
# The survivor's and the Clerk's heads are sculpted as a signed distance field (numpy): skull, brow, cheekbones,
# jaw, nose, lips, eyelids around a real eyeball socket, ears, neck. The field is meshed with surface nets (~1 mm),
# painted per vertex (skin variation, lips, brows, sockets), ambient occlusion is baked into that paint (Cycles),
# then a symmetric decimation gives the game mesh (<= 3k triangles with the eyes), which gets its own UV layout and
# two baked maps: a tangent-space normal map (forms + pores) and a colour map. The camcorder ("wrong") head is the
# SAME mesh and UVs warped (eyes lower and further apart, the smile stretched, the lower face slid) with its own
# colour bake; it shares the normal map. Eyeballs are separate caps with a painted iris and a wet material.
# Local head frame: origin between the eyeball centres, +x = the character's left, +y = back, +z = up (metres).

F32 = np.float32


def _len(v):
    return np.sqrt(np.einsum("ij,ij->i", v, v))


def smin(a, b, k):
    if k <= 0:
        return np.minimum(a, b)
    h = np.maximum(k - np.abs(a - b), 0.0) / k
    return np.minimum(a, b) - h * h * k * 0.25


def smax(a, b, k):
    return -smin(-a, -b, k)


def axes_rows(fwd, up=(0, 0, 1)):
    """rows = (side, fwd, up) of a frame: local = (P - c) @ M.T"""
    f = np.asarray(fwd, float)
    f = f / np.linalg.norm(f)
    u = np.asarray(up, float)
    u = u - f * u.dot(f)
    u = u / np.linalg.norm(u)
    return np.array([np.cross(u, f), f, u])


def sd_ellipsoid(P, c, r, M=None):
    q = P - np.asarray(c, F32)
    if M is not None:
        q = q @ np.asarray(M, F32).T
    r = np.asarray(r, F32)
    k0 = _len(q / r)
    k1 = _len(q / (r * r))
    return k0 * (k0 - 1.0) / np.maximum(k1, 1e-9)


def sd_sphere(P, c, r):
    return _len(P - np.asarray(c, F32)) - r


def sd_capsule(P, a, b, ra, rb=None):
    a = np.asarray(a, F32)
    b = np.asarray(b, F32)
    rb = ra if rb is None else rb
    pa = P - a
    ba = b - a
    h = np.clip(pa @ ba / float(ba @ ba), 0.0, 1.0)
    return _len(pa - h[:, None] * ba) - (ra + (rb - ra) * h)


def sd_polyline(P, pts, radii):
    d = None
    for i in range(len(pts) - 1):
        e = sd_capsule(P, pts[i], pts[i + 1], radii[i], radii[i + 1])
        d = e if d is None else np.minimum(d, e)
    return d


class Box:
    """influence box of a feature (padded): it is evaluated only for points inside"""

    def __init__(self, lo, hi, pad=0.02):
        self.lo = np.asarray(lo, F32) - pad
        self.hi = np.asarray(hi, F32) + pad

    def mask(self, P):
        return np.all((P >= self.lo) & (P <= self.hi), axis=1)


def sdf_apply(d, P, box, fn, op, k):
    m = box.mask(P)
    if not m.any():
        return d
    v = fn(P[m])
    if op == "union":
        d[m] = smin(d[m], v, k)
    else:
        d[m] = smax(d[m], -v, k)
    return d


def mirrored(fn):
    """a left-side feature (x > 0) evaluated on both sides"""
    def g(Q):
        Q = Q.copy()
        Q[:, 0] = np.abs(Q[:, 0])
        return fn(Q)
    return g


def lid_curves(E):
    A0, A1 = E["a_med"], E["a_lat"]

    def curves(a):
        t = np.clip((a - (A0 + A1) * 0.5) / ((A1 - A0) * 0.5), -1.0, 1.0)
        tilt = E["tilt"] * t
        up = E["up"] * np.power(np.maximum(1.0 - t * t, 0.0), E["up_pow"]) * (1.0 - E["up_skew"] * t) + tilt
        lo = -E["lo"] * np.power(np.maximum(1.0 - t * t, 0.0), E["lo_pow"]) * (1.0 + E["lo_skew"] * t) + tilt
        return t, up, lo
    return curves


def eye_angles(Q, e):
    """about the left eye centre e: a (+ = lateral), b (+ = up), radius"""
    v = Q - np.asarray(e, F32)
    r = _len(v)
    return np.arctan2(v[:, 0], -v[:, 1]), np.arcsin(np.clip(v[:, 2] / np.maximum(r, 1e-9), -1, 1)), r


def lip_curves(M):
    w = M["half_w"]
    up, upr, lo, lor, ln = [], [], [], [], []
    for i in range(9):
        s = -1.0 + 2.0 * i / 8
        rise = M["corner_rise"] * s * s
        yb = M["y0"] + M["y_curve"] * s * s
        taper = max(0.0, 1.0 - abs(s) ** M["taper_pow"])
        bow = M["bow"] * math.exp(-((abs(s) - 0.22) / 0.16) ** 2) - M["bow"] * 0.6 * math.exp(-(s / 0.08) ** 2)
        up.append((s * w, yb + M["up_dy"], M["z0"] + M["up_dz"] + rise + bow * taper))
        upr.append(M["up_r"] * taper ** 0.6 + 0.0008)
        lo.append((s * w, yb + M["lo_dy"], M["z0"] - M["lo_dz"] + rise))
        lor.append(M["lo_r"] * taper ** 0.55 + 0.0008)
    for i in range(13):
        s = -1.0 + 2.0 * i / 12
        ln.append((s * w, M["y0"] + M["y_curve"] * s * s + M["up_dy"] - M["up_r"] * (1 - abs(s) ** 2), M["z0"] + M["corner_rise"] * s * s))
    return up, upr, lo, lor, ln


def lip_dist(Q, M):
    """distance to the upper and the lower lip: tubes along lip_curves, flattened front-to-back by lip_ys (lips are
    wedges, not sausages); divided by lip_ys so the field stays a distance bound"""
    up, upr, lo, lor, _ln = lip_curves(M)
    ys = M["lip_ys"]
    S = np.array([1.0, ys, 1.0], F32)
    sc = lambda pts: [(p[0], p[1] * ys, p[2]) for p in pts]  # noqa: E731
    Qs = Q * S
    return sd_polyline(Qs, sc(up), upr) / ys, sd_polyline(Qs, sc(lo), lor) / ys


def ear_rows(E):
    """rows (a: toward the back of the ear, h: up it, n: out of its face) of the LEFT ear"""
    fl, tb = math.radians(E["flare_deg"]), math.radians(E["tilt_deg"])
    n = np.array([math.cos(fl), -math.sin(fl), 0.0])
    h = np.array([0.0, math.sin(tb), math.cos(tb)])
    h = h - n * h.dot(n)
    h /= np.linalg.norm(h)
    a = np.cross(h, n)
    if a[1] < 0:
        a = -a
    return np.array([a, h, n])


def ear_sdf(Q, E):
    s = E.get("scale", 1.0)
    q = (Q - np.asarray(E["c"], F32)) @ np.asarray(ear_rows(E), F32).T / s
    plate = sd_ellipsoid(q, (0.003, 0.007, 0.0), (0.0145, 0.023, 0.0045))
    plate = smin(plate, sd_ellipsoid(q, (0.0015, -0.019, 0.0), (0.0095, 0.0105, 0.004)), 0.006)
    pts, rr = [], []
    for i in range(14):
        th = math.radians(165 - 235 * i / 13)
        pts.append((0.0035 + 0.0125 * math.cos(th), 0.006 + 0.022 * math.sin(th), 0.0035 + 0.0005 * math.cos(th)))
        rr.append(0.0030 if i > 1 else 0.0022)
    ear = smin(plate, sd_polyline(q, pts, rr), 0.0025)
    ah = [(0.0075, -0.012, 0.0045), (0.0085, -0.002, 0.0052), (0.0065, 0.009, 0.0050), (0.0015, 0.016, 0.0042), (-0.004, 0.018, 0.0035)]
    ear = smin(ear, sd_polyline(q, ah, [0.0022, 0.0024, 0.0022, 0.0018, 0.0014]), 0.002)
    ear = smax(ear, -sd_ellipsoid(q, (-0.0005, -0.0035, 0.0085), (0.0075, 0.0095, 0.0068)), 0.0025)
    sc = [(0.011, -0.010, 0.0075), (0.0125, 0.004, 0.0075), (0.0085, 0.017, 0.0075), (0.001, 0.0225, 0.0072)]
    ear = smax(ear, -sd_polyline(q, sc, [0.0016, 0.0018, 0.0018, 0.0015]), 0.0015)
    ear = smin(ear, sd_ellipsoid(q, (-0.0095, -0.007, 0.004), (0.0032, 0.0048, 0.0030)), 0.002)
    ear = smin(ear, sd_ellipsoid(q, (-0.008, 0.0, -0.004), (0.006, 0.020, 0.006)), 0.004)
    return ear * s


def skull_sdf(H):
    """cranium + forehead + face mass: what hair, hats and hoods sit on (no ears, nose or brows)"""
    def f(P):
        P = np.asarray(P, F32)
        C, Fc = H["cranium"], H["face"]
        d = smin(sd_ellipsoid(P, C["back_c"], C["back_r"]), sd_ellipsoid(P, C["front_c"], C["front_r"]), C["k"])
        return smin(d, sd_ellipsoid(P, Fc["mid_c"], Fc["mid_r"]), Fc["k"])
    return f


def neck_sdf(H):
    def f(P):
        N = H["neck"]
        neck = sd_capsule(P, N["top"], N["bot"], N["r"][0], N["r"][1])
        neck = smin(neck, sd_capsule(P, N["throat_top"], N["throat_bot"], N["throat_r"]), 0.02)
        for sx in (1.0, -1.0):
            a, b = N["scm_top"], N["scm_bot"]
            neck = smin(neck, sd_capsule(P, (sx * a[0], a[1], a[2]), (sx * b[0], b[1], b[2]), N["scm_r"], N["scm_r"] * 0.8), 0.012)
        if N.get("adam_r"):
            neck = smin(neck, sd_ellipsoid(P, N["adam_c"], N["adam_r"]), 0.008)
        return neck
    return f


def temple_sub(H, d, P):
    T = H.get("temple")
    if T:
        d = sdf_apply(d, P, Box((-0.09, -0.02, -0.02), (0.09, 0.07, 0.06)), mirrored(lambda Q: sd_ellipsoid(Q, T["c"], T["r"])), "sub", T["k"])
    return d


def scalp_sdf(H):
    """what the hair lies on: the skull, the back of the neck blended in (the nape), the temples' hollows"""
    skull, neck = skull_sdf(H), neck_sdf(H)

    def f(P):
        P = np.asarray(P, F32)
        return temple_sub(H, smin(skull(P), neck(P), H["neck"]["k"]), P)
    return f


def head_sdf(H, core=False):
    E = H["eye"]
    e = np.array([E["x"], 0.0, 0.0])
    re = E["r"]
    curves = lid_curves(E)
    skull = skull_sdf(H)
    neck = neck_sdf(H)

    def f(P):
        P = np.asarray(P, F32)
        z = P[:, 2]
        Fc = H["face"]
        d = smin(skull(P), sd_ellipsoid(P, Fc["low_c"], Fc["low_r"]), Fc["k"])
        J = H["jaw"]
        jaw = None
        for sx in (1.0, -1.0):
            g = (sx * J["gonion"][0], J["gonion"][1], J["gonion"][2])
            cf = (sx * J["chin_side"][0], J["chin_side"][1], J["chin_side"][2])
            co = (sx * J["condyle"][0], J["condyle"][1], J["condyle"][2])
            part = smin(sd_capsule(P, g, cf, J["r_body"][0], J["r_body"][1]), sd_capsule(P, g, co, J["r_ramus"], J["r_ramus"] * 0.85), 0.01)
            jaw = part if jaw is None else smin(jaw, part, 0.01)
        cs = J["chin_side"]
        jaw = smin(jaw, sd_capsule(P, (-cs[0], cs[1], cs[2]), cs, J["r_body"][1]), 0.012)
        jaw = smin(jaw, sd_ellipsoid(P, J["chin_c"], J["chin_r"]), 0.010)
        d = smin(d, jaw, J["k"])
        N = H["neck"]
        d = smin(d, neck(P), N["k"])
        d = np.maximum(d, N["cut_z"] - z)
        d = temple_sub(H, d, P)
        B = H["brow"]
        d = sdf_apply(d, P, Box((-0.07, -0.05, -0.01), (0.07, 0.02, 0.045)), mirrored(lambda Q: sd_polyline(Q, B["pts"], B["radii"])), "union", B["k"])
        d = sdf_apply(d, P, Box((-0.06, -0.04, -0.01), (0.06, 0.02, 0.03)), mirrored(lambda Q: sd_ellipsoid(Q, B["fat_c"], B["fat_r"])), "union", B["fat_k"])
        K = H["cheek"]
        d = sdf_apply(d, P, Box((-0.075, -0.05, -0.07), (0.075, 0.03, 0.01)),
                      mirrored(lambda Q: sd_ellipsoid(Q, K["bone_c"], K["bone_r"], K["bone_M"])), "union", K["bone_k"])
        d = sdf_apply(d, P, Box((-0.065, -0.05, -0.08), (0.065, 0.02, 0.0)),
                      mirrored(lambda Q: sd_ellipsoid(Q, K["pad_c"], K["pad_r"], K["pad_M"])), "union", K["pad_k"])
        d = sdf_apply(d, P, Box((-0.07, -0.03, -0.09), (0.07, 0.06, -0.03)),
                      mirrored(lambda Q: sd_ellipsoid(Q, K["bucc_c"], K["bucc_r"])), "union", K["bucc_k"])
        M = H["mouth"]
        bm_ = Box((-0.065, -0.05, -0.11), (0.065, 0.045, -0.03))
        d = sdf_apply(d, P, bm_, lambda Q: sd_ellipsoid(Q, M["muzzle_c"], M["muzzle_r"]), "union", M["muzzle_k"])
        if M.get("smile_r"):
            d = sdf_apply(d, P, bm_, mirrored(lambda Q: sd_ellipsoid(Q, M["smile_c"], M["smile_r"])), "union", M["smile_k"])
        d = sdf_apply(d, P, bm_, lambda Q: lip_dist(Q, M)[0], "union", M["lip_k"])
        d = sdf_apply(d, P, bm_, lambda Q: lip_dist(Q, M)[1], "union", M["lip_k"])
        # the skin between the nose and the upper lip, and the philtrum's shallow groove in it
        d = sdf_apply(d, P, bm_, lambda Q: sd_ellipsoid(Q, M["philtrum_c"], M["philtrum_r"]), "union", 0.006)
        if M["groove_r"][0] > 0.0005:
            d = sdf_apply(d, P, bm_, lambda Q: sd_ellipsoid(Q, M["groove_c"], M["groove_r"]), "sub", 0.002)
        d = sdf_apply(d, P, bm_, mirrored(lambda Q: sd_sphere(Q, M["corner_c"], M["corner_r"])), "sub", M["corner_k"])
        d = sdf_apply(d, P, bm_, lambda Q: sd_ellipsoid(Q, M["sulcus_c"], M["sulcus_r"]), "sub", M["sulcus_k"])
        Nz = H["nose"]
        bn = Box((-0.035, -0.06, -0.06), (0.035, 0.0, 0.012))
        if Nz.get("nasion_r"):
            d = sdf_apply(d, P, bn, lambda Q: sd_ellipsoid(Q, Nz["nasion_c"], Nz["nasion_r"]), "sub", Nz["nasion_k"])
        xs = np.array([Nz["bridge_xs"], 1, 1], F32)
        d = sdf_apply(d, P, bn, lambda Q: sd_capsule(Q * xs, Nz["root"], Nz["dorsum"], Nz["bridge_r"][0], Nz["bridge_r"][1]), "union", Nz["bridge_k"])
        d = sdf_apply(d, P, bn, lambda Q: sd_ellipsoid(Q, Nz["base_c"], Nz["base_r"]), "union", Nz["base_k"])
        d = sdf_apply(d, P, bn, lambda Q: sd_ellipsoid(Q, Nz["tip_c"], Nz["tip_r"]), "union", Nz["tip_k"])
        d = sdf_apply(d, P, bn, mirrored(lambda Q: sd_ellipsoid(Q, Nz["ala_c"], Nz["ala_r"], Nz["ala_M"])), "union", Nz["ala_k"])
        d = sdf_apply(d, P, bn, lambda Q: sd_capsule(Q, Nz["col_a"], Nz["col_b"], Nz["col_r"]), "union", 0.006)
        d = sdf_apply(d, P, bn, mirrored(lambda Q: sd_ellipsoid(Q, Nz["nostril_c"], Nz["nostril_r"], Nz["nostril_M"])), "sub", Nz["nostril_k"])
        d = sdf_apply(d, P, Box((-0.105, 0.02, -0.075), (0.105, 0.13, 0.035)), mirrored(lambda Q: ear_sdf(Q, H["ear"])), "union", H["ear"]["k"])
        be = Box((-0.065, -0.04, -0.035), (0.065, 0.03, 0.035))
        O = H["orbit"]
        d = sdf_apply(d, P, be, mirrored(lambda Q: sd_ellipsoid(Q, O["c"], O["r"])), "sub", O["k"])

        def almond(Q):
            a, b, r = eye_angles(Q, e)
            t, up_, lo_ = curves(a)
            inside = np.maximum(b - up_, lo_ - b) * r
            beyond = (np.abs(a - (E["a_med"] + E["a_lat"]) * 0.5) - (E["a_lat"] - E["a_med"]) * 0.5) * r
            return np.where(np.abs(t) >= 1.0, np.maximum(inside, beyond), inside), r, a, t, up_, lo_, b

        def socket(Q):
            # the opening: the almond's cone, cut only through the lids and the skin just in front of them. Unbounded,
            # its tips ran on along the corners' angles: through the bridge of the nose into the other eye's cone and
            # out through the temple (a slit 13 mm deep across the face at eye height, read as spectacles).
            inside, r, _a, t, *_ = almond(Q)
            reach = re + E["gap"] + E["lid_t"] + E["cut_e"] + E["cut_c"] * np.power(np.maximum(1.0 - t * t, 0.0), 0.75)
            cone = np.maximum(np.maximum(np.maximum(inside, re * 0.6 - r), Q[:, 1] - e[1]), r - reach)
            # the cavity the eyeball sits in: just over the eyeball (cav_t), so it cannot break out through the skin
            # beside the lids' corners (it did at lid_t: a dark slot past the outer corner)
            return np.minimum(r - (re + E["gap"] + E["cav_t"]), cone)
        d = sdf_apply(d, P, be, mirrored(socket), "sub", E["socket_k"])

        def lids(Q):
            inside, r, a, *_ = almond(Q)
            lid = smax(np.abs(r - (re + E["gap"] + E["lid_t"] * 0.5)) - E["lid_t"] * 0.5, -inside, E["margin_k"])
            lid = np.maximum(lid, (E["shell_cos"] + (Q[:, 1] - e[1]) / np.maximum(r, 1e-9)) * 0.02)
            lat = np.maximum(a - (E["a_lat"] + E["shell_ext"]), (E["a_med"] - E["shell_ext"]) - a) * r
            return smax(lid, lat, E["shell_side_k"])
        d = sdf_apply(d, P, be, mirrored(lids), "union", E["lid_k"])

        def crease(Q):
            _i, r, a, t, up_, lo_, b = almond(Q)
            g = np.sqrt(((b - (up_ + E["crease_db"])) * r) ** 2 + (r - (re + E["gap"] + E["lid_t"] + E["crease_dr"])) ** 2) - E["crease_r"]
            return g + np.clip((np.abs(t) - 0.70) / 0.25, 0.0, 1.0) ** 2 * 0.004
        d = sdf_apply(d, P, be, mirrored(crease), "sub", E["crease_k"])

        def tear(Q):
            _i, r, a, t, up_, lo_, b = almond(Q)
            g = np.sqrt(((b - (lo_ - E["tear_db"])) * r) ** 2 + (r - (re + E["gap"] + E["lid_t"] + E["tear_dr"])) ** 2) - E["tear_r"]
            return g + (np.clip((-t - 0.75) / 0.2, 0.0, 1.0) ** 2 + np.clip((t - 0.35) / 0.3, 0.0, 1.0) ** 2) * 0.004
        d = sdf_apply(d, P, be, mirrored(tear), "sub", E["tear_k"])
        return d
    if core:
        return f
    M = H["mouth"]
    pts, radii = mouth_line(f, M)
    bm2 = Box((-0.065, -0.05, -0.11), (0.065, 0.045, -0.03))

    def g(P):
        P = np.asarray(P, F32)
        return sdf_apply(f(P), P, bm2, lambda Q: sd_polyline(Q, pts, radii), "sub", M["line_k"])
    return g


_CORE = {}


def head_sdf_core_cache(H):
    """the head's field without the mouth line (what mouth_line marches on), cached per parameter set"""
    key = id(H)
    if key not in _CORE:
        _CORE[key] = head_sdf(H, core=True)
    return _CORE[key]


SCULPT_NOTCH_MAX = 0.004    # m: the deepest valley allowed across the face between the eyes (the nasion is ~2 mm)


def sculpt_checks(H, name):
    """the sculpt's own failure modes, measured on the field: a valley across the face between the eyes (the eye
    openings once ran on through the bridge of the nose: a 13 mm slit, read as spectacles) and skin in front of the
    eyeball inside the opening (an opening cut too short: a blind eye) -> (fails, stats)"""
    f = head_sdf(H, core=True)
    E = H["eye"]
    ys = np.arange(-0.07, 0.03, 0.0001).astype(F32)
    zs = np.arange(0.020, -0.0151, -0.0005)
    worst, at = 0.0, None
    for x in (0.0, 0.003, 0.006, 0.009):          # the bridge, medial to both inner corners
        prof = []
        for z in zs:
            v = f(np.stack([np.full_like(ys, x), ys, np.full_like(ys, z)], -1))
            prof.append(float(ys[int(np.argmax(v < 0))]))
        prof = np.array(prof)
        for i in range(1, len(prof) - 1):
            depth = prof[i] - max(prof[:i].min(), prof[i + 1:].min())
            if depth > worst:
                worst, at = depth, (x, float(zs[i]))
    curves = lid_curves(E)
    mid, half = (E["a_med"] + E["a_lat"]) * 0.5, (E["a_lat"] - E["a_med"]) * 0.5
    rs = np.arange(E["r"] + E["gap"] + E["lid_t"] + 0.0008, E["r"] + 0.011, 0.0004)   # the lids and the skin just over them
    rays = blocked = 0
    for t in np.linspace(-0.7, 0.7, 15):
        a = mid + t * half
        _t, up_, lo_ = curves(np.array([a]))
        for k in np.linspace(0.2, 0.8, 5):
            b = float(lo_[0] + (up_[0] - lo_[0]) * k)
            dv = np.array([math.sin(a) * math.cos(b), -math.cos(a) * math.cos(b), math.sin(b)])
            pts = (np.array([E["x"], 0.0, 0.0])[None, :] + rs[:, None] * dv[None, :]).astype(F32)
            rays += 1
            blocked += int((f(pts) < 0).any())
    fails = []
    if worst > SCULPT_NOTCH_MAX:
        fails.append(f"{name}: a valley {worst * 1000:.1f} mm deep across the face at x={at[0] * 1000:.0f} mm "
                     f"z={at[1] * 1000:.1f} mm (> {SCULPT_NOTCH_MAX * 1000:.0f} mm)")
    if blocked:
        fails.append(f"{name}: skin in front of the eyeball on {blocked}/{rays} rays through the opening")
    return fails, {"notchMm": round(worst * 1000, 2), "notchAt": at, "eyeRays": rays, "eyeBlocked": blocked}


def mouth_line(f, M):
    """the mouth's line where the lips meet, ON the sculpted surface: for each point along the smile curve the front
    surface is found by marching f along +y, and the groove's tube sits line_inset behind it (a tube placed by guess
    inside the head would cut a tunnel, one in front of it would cut nothing)"""
    w = M["half_w"]
    ys = np.arange(-0.06, 0.02, 0.0001)
    pts, radii = [], []
    n = 15
    for i in range(n):
        s_ = -M["line_ext"] + 2 * M["line_ext"] * i / (n - 1)
        x = s_ * w
        z = M["z0"] + M["corner_rise"] * min(1.0, s_ * s_) + M["corner_hook"] * max(0.0, abs(s_) - 1.0)
        v = f(np.stack([np.full_like(ys, x), ys, np.full_like(ys, z)], -1).astype(F32))
        k = int(np.argmax(v < 0))
        pts.append((x, float(ys[k]) + M["line_inset"], z))
        radii.append(M["line_r"] * (1.0 - 0.45 * min(1.0, abs(s_)) ** 3))
    return pts, radii


def grid_eval(f, lo, hi, h, B=6, chunk=300000, margin=1.6):
    """f on a coarse lattice (every B cells), then every fine point of the blocks within margin x the block diagonal
    of the surface (f is a distance bound: no surface is missed). Far blocks hold +-threshold."""
    lo = np.asarray(lo, float)
    nbk = np.ceil((np.asarray(hi, float) - lo) / (h * B)).astype(int)
    n = nbk * B + 1
    cx = [lo[a] + np.arange(nbk[a] + 1) * B * h for a in range(3)]
    CX, CY, CZ = np.meshgrid(cx[0], cx[1], cx[2], indexing="ij")
    Fc = f(np.stack([CX, CY, CZ], -1).reshape(-1, 3).astype(F32)).reshape(CX.shape)
    thr = margin * B * h * math.sqrt(3.0)
    near_c = np.abs(Fc) < thr
    sgn = Fc < 0
    shp = tuple(nbk)
    near, mixed, allin = np.zeros(shp, bool), np.zeros(shp, bool), np.ones(shp, bool)
    for dx in (0, 1):
        for dy in (0, 1):
            for dz in (0, 1):
                sl = (slice(dx, dx + nbk[0]), slice(dy, dy + nbk[1]), slice(dz, dz + nbk[2]))
                near |= near_c[sl]
                allin &= sgn[sl]
                mixed |= sgn[sl] != sgn[:nbk[0], :nbk[1], :nbk[2]]
    near |= mixed
    F = np.empty(tuple(n), F32)
    blk = np.where(allin, -thr, thr).astype(F32)
    F[:-1, :-1, :-1] = np.repeat(np.repeat(np.repeat(blk, B, 0), B, 1), B, 2)
    F[-1, :, :] = thr
    F[:, -1, :] = thr
    F[:, :, -1] = thr
    bi = np.argwhere(near)
    off = np.stack(np.meshgrid(np.arange(B + 1), np.arange(B + 1), np.arange(B + 1), indexing="ij"), -1).reshape(-1, 3)
    step = max(1, chunk // len(off))
    for s0 in range(0, len(bi), step):
        idx = (bi[s0:s0 + step, None, :] * B + off[None, :, :]).reshape(-1, 3)
        F[idx[:, 0], idx[:, 1], idx[:, 2]] = f((lo + idx * h).astype(F32))
    return F, lo


def surface_nets(F, origin, h):
    """one vertex per sign-changing cell (mean of its edge crossings), one quad per sign-changing edge"""
    s = F < 0
    cnt = np.zeros(tuple(np.array(F.shape) - 1), F32)
    pc = [np.zeros_like(cnt) for _ in range(3)]
    masks = []
    for ax in range(3):
        a0 = [slice(None)] * 3
        a1 = [slice(None)] * 3
        a0[ax] = slice(None, -1)
        a1[ax] = slice(1, None)
        m = s[tuple(a0)] != s[tuple(a1)]
        F0, F1 = F[tuple(a0)], F[tuple(a1)]
        t = np.where(m, F0 / np.where(m, F0 - F1, 1.0), 0.0).astype(F32)
        mf = m.astype(F32)
        o = [b for b in range(3) if b != ax]

        def corners(arr):
            out = []
            for d0 in (0, 1):
                for d1 in (0, 1):
                    sl = [slice(None)] * 3
                    sl[o[0]] = slice(d0, arr.shape[o[0]] - 1 + d0)
                    sl[o[1]] = slice(d1, arr.shape[o[1]] - 1 + d1)
                    out.append(((d0, d1), arr[tuple(sl)]))
            return out
        for (d0, d1), part in corners(mf):
            cnt += part
            if d0:
                pc[o[0]] += part
            if d1:
                pc[o[1]] += part
        for _dd, part in corners(t):
            pc[ax] += part
        masks.append(m)
    idx = np.nonzero(cnt > 0)
    ids = -np.ones(cnt.shape, np.int64)
    ids[idx] = np.arange(len(idx[0]))
    c = cnt[idx]
    V = np.stack([idx[0] + pc[0][idx] / c, idx[1] + pc[1][idx] / c, idx[2] + pc[2][idx] / c], -1) * h + np.asarray(origin)
    quads = []
    e = np.nonzero(masks[0][:, 1:-1, 1:-1])
    i, j, k = e[0], e[1] + 1, e[2] + 1
    q = np.stack([ids[i, j - 1, k - 1], ids[i, j, k - 1], ids[i, j, k], ids[i, j - 1, k]], -1)
    fl = ~s[i, j, k]
    q[fl] = q[fl][:, ::-1]
    quads.append(q)
    e = np.nonzero(masks[1][1:-1, :, 1:-1])
    i, j, k = e[0] + 1, e[1], e[2] + 1
    q = np.stack([ids[i - 1, j, k - 1], ids[i - 1, j, k], ids[i, j, k], ids[i, j, k - 1]], -1)
    fl = ~s[i, j, k]
    q[fl] = q[fl][:, ::-1]
    quads.append(q)
    e = np.nonzero(masks[2][1:-1, 1:-1, :])
    i, j, k = e[0] + 1, e[1] + 1, e[2]
    q = np.stack([ids[i - 1, j - 1, k], ids[i, j - 1, k], ids[i, j, k], ids[i - 1, j, k]], -1)
    fl = ~s[i, j, k]
    q[fl] = q[fl][:, ::-1]
    quads.append(q)
    return V.astype(np.float64), np.concatenate(quads)


def sdf_project(V, f, h, iters=2):
    """Newton steps onto the zero set (tetrahedral gradient), each step clamped to half a cell"""
    eps = h * 0.25
    T = np.array([[1, -1, -1], [-1, -1, 1], [-1, 1, -1], [1, 1, 1]], float)
    for _ in range(iters):
        vals = [f((V + t * eps).astype(F32)).astype(np.float64) for t in T]
        dd = sum(vals) * 0.25
        g = sum(v[:, None] * t[None, :] for v, t in zip(vals, T)) / (4 * eps)
        gl = np.maximum((g * g).sum(1), 1e-12)
        V = V - g * (np.clip(dd, -h * 0.5, h * 0.5) / gl)[:, None]
    return V


def ray_shape(sdf, center, rmax=0.2, steps=64):
    """shape(dir) -> the first zero of sdf along the ray center + t*dir (bisection), for shells over the skull"""
    c = np.asarray(center, float)
    cache = {}

    def shape(dv):
        key = (round(dv.x, 7), round(dv.y, 7), round(dv.z, 7))
        if key in cache:
            return cache[key].copy()
        d = np.array(key)
        d /= np.linalg.norm(d)
        ts = np.linspace(0.0, rmax, steps)
        v = sdf((c[None, :] + ts[:, None] * d[None, :]).astype(F32))
        k = int(np.argmax(v > 0))
        a, b = ts[k - 1], ts[k]
        for _ in range(30):
            m = 0.5 * (a + b)
            if sdf((c + m * d)[None, :].astype(F32))[0] > 0:
                b = m
            else:
                a = m
        p = Vector(tuple(c + 0.5 * (a + b) * d))
        cache[key] = p
        return p.copy()
    return shape


# ── parameters: a neutral adult survivor; the Clerk derives from it ──

HEAD_SURVIVOR = dict(
    cranium=dict(back_c=(0, 0.090, 0.036), back_r=(0.0765, 0.087, 0.082),
                 front_c=(0, 0.045, 0.034), front_r=(0.066, 0.064, 0.080), k=0.03),
    face=dict(mid_c=(0, 0.036, -0.030), mid_r=(0.056, 0.052, 0.045),
              low_c=(0, 0.030, -0.072), low_r=(0.043, 0.044, 0.031), k=0.03),
    jaw=dict(gonion=(0.052, 0.054, -0.076), chin_side=(0.014, -0.006, -0.103), condyle=(0.054, 0.075, -0.018),
             r_body=(0.0095, 0.0105), r_ramus=0.010, chin_c=(0, -0.010, -0.099), chin_r=(0.0175, 0.011, 0.013), k=0.03),
    neck=dict(top=(0, 0.085, -0.04), bot=(0, 0.090, -0.17), r=(0.050, 0.047),
              throat_top=(0, 0.052, -0.108), throat_bot=(0, 0.072, -0.17), throat_r=0.030,
              scm_top=(0.048, 0.085, -0.045), scm_bot=(0.020, 0.060, -0.165), scm_r=0.012,
              adam_c=None, adam_r=None, k=0.03, cut_z=-0.16),
    temple=None,
    brow=dict(pts=[(0.006, -0.0125, 0.0150), (0.026, -0.0115, 0.0185), (0.044, -0.0050, 0.0170), (0.056, 0.0060, 0.0100)],
              radii=[0.0068, 0.0062, 0.0055, 0.0045], k=0.018,
              fat_c=(0.033, -0.0075, 0.0105), fat_r=(0.015, 0.0065, 0.0055), fat_k=0.006),
    cheek=dict(bone_c=(0.046, 0.006, -0.019), bone_r=(0.016, 0.010, 0.010), bone_M=axes_rows((0.6, -1, 0)), bone_k=0.02,
               pad_c=(0.028, -0.002, -0.045), pad_r=(0.019, 0.012, 0.021), pad_M=axes_rows((0.3, -1, 0)), pad_k=0.02,
               bucc_c=(0.037, 0.020, -0.062), bucc_r=(0.014, 0.024, 0.022), bucc_k=0.02),
    mouth=dict(z0=-0.068, half_w=0.025, y0=-0.0185, y_curve=0.012,
               up_dy=-0.0031, up_dz=0.0040, up_r=0.0056, lo_dy=-0.0026, lo_dz=0.0052, lo_r=0.0063,
               corner_rise=0.0005, bow=0.0012, taper_pow=2.2, lip_ys=1.45,
               line_ext=1.06, line_inset=0.0004, line_r=0.0009, line_k=0.0007, corner_hook=0.002,
               muzzle_c=(0, -0.002, -0.067), muzzle_r=(0.026, 0.016, 0.021), muzzle_k=0.018, lip_k=0.0035,
               philtrum_c=(0, -0.0125, -0.0575), philtrum_r=(0.016, 0.0105, 0.0100),
               groove_c=(0, -0.0290, -0.0605), groove_r=(0.0, 0.0, 0.0),
               corner_c=(0.0262, -0.0068, -0.0685), corner_r=0.0016, corner_k=0.003,
               sulcus_c=(0.0, -0.0300, -0.0855), sulcus_r=(0.016, 0.0085, 0.0045), sulcus_k=0.006),
    nose=dict(root=(0, -0.0120, 0.002), dorsum=(0, -0.0335, -0.034), bridge_r=(0.0052, 0.0078), bridge_xs=1.2, bridge_k=0.010,
              base_c=(0, -0.0215, -0.0405), base_r=(0.0150, 0.0095, 0.0105), base_k=0.008,
              tip_c=(0, -0.0330, -0.0405), tip_r=(0.0085, 0.0080, 0.0080), tip_k=0.009,
              ala_c=(0.0120, -0.0210, -0.0448), ala_r=(0.0052, 0.0075, 0.0050), ala_M=axes_rows((0.45, -1, 0)), ala_k=0.004,
              col_a=(0, -0.032, -0.0465), col_b=(0, -0.0215, -0.0495), col_r=0.0034,
              nostril_c=(0.0068, -0.0278, -0.0505), nostril_r=(0.0022, 0.0034, 0.0013), nostril_M=axes_rows((0.15, -1, 0.25)),
              nostril_k=0.002, nasion_c=(0, -0.0255, 0.005), nasion_r=(0.010, 0.0045, 0.008), nasion_k=0.006),
    orbit=dict(c=(0.032, -0.010, 0.001), r=(0.019, 0.010, 0.014), k=0.008),
    ear=dict(c=(0.071, 0.083, -0.010), flare_deg=25.0, tilt_deg=15.0, k=0.003),
    eye=dict(x=0.032, r=0.0122, gap=0.0003, lid_t=0.0025, a_med=-1.30, a_lat=1.38, up=0.34, lo=0.40,
             up_pow=0.65, lo_pow=0.85, up_skew=0.22, lo_skew=-0.05, tilt=0.05,
             socket_k=0.003, margin_k=0.0012, shell_cos=-0.2, lid_k=0.0055, shell_ext=0.12, shell_side_k=0.004,
             crease_db=0.30, crease_dr=0.0012, crease_r=0.0010, crease_k=0.0015,
             tear_db=0.30, tear_dr=0.0012, tear_r=0.0007, tear_k=0.004, iris_r=0.0058, pupil_r=0.0024,
             cut_e=0.0025, cut_c=0.009, cav_t=0.0010, cap_dr=0.0006),
    # paint (multipliers on the material colour) and the camcorder head's warp, both in the local frame
    paint=dict(lip=(0.84, 0.60, 0.60), seam=(0.62, 0.50, 0.50), ring=(0.93, 0.89, 0.91), margin=(0.92, 0.82, 0.81), brow=(0.34, 0.30, 0.28),
               beard=(0.88, 0.89, 0.93), beard_k=0.6, forehead_lines=0.15, neck_lines=0.3, ao_floor=0.25,
               brow_z=0.0205, brow_th=0.0040, hair_strength=1.0, hair_col=(0.34, 0.29, 0.26), cheek=(0.95, 0.86, 0.86), ao=0.42,
               wrong_ring=(0.24, 0.23, 0.25), wrong_lip=(0.66, 0.58, 0.58), wrong_seam=(0.26, 0.23, 0.23), wrong_ao=0.9,
               wrong_eye_dark=0.85, wrong_seam_w=1.8),
    warp=dict(eye=(0.0, 0.0, 0.0), eye_sigma=0.016,
              corner=(0.0115, -0.003, 0.0075), corner_sigma=0.012, cheek=(0.002, -0.001, 0.0035),
              slide=(0.0, 0.0), slide_rot_deg=0.0),
    skin_rgb=None, roughness=0.52, eye_iris=(0.20, 0.13, 0.08),
    # hairline(front, side, back) of the painted hairline, seen from center (local frame = the old egg head's centre);
    # the hair shell starts shell_raise higher in dir.z
    hair=dict(line=(0.50, 0.10, -0.78), center=(0.0, 0.079, 0.012), shell_raise=0.04, vol=0.0015, lump=0.0010, temple=0.06),
)


def head_clerk():
    """the Clerk: long gaunt face, eyes a little too far apart, a closed-lip smile a little too wide that never
    reaches the eyes, a long thin neck with an Adam's apple, waxy grey-pale skin"""
    H = json.loads(json.dumps(HEAD_SURVIVOR, default=lambda o: o.tolist()))
    for k in ("bone_M", "pad_M"):
        H["cheek"][k] = np.array(H["cheek"][k])
    for k in ("ala_M", "nostril_M"):
        H["nose"][k] = np.array(H["nose"][k])
    H["cranium"]["back_r"] = [0.073, 0.088, 0.084]
    H["cranium"]["front_r"] = [0.063, 0.064, 0.082]
    H["face"]["mid_r"] = [0.053, 0.052, 0.048]
    H["face"]["low_c"] = [0, 0.032, -0.078]
    H["face"]["low_r"] = [0.039, 0.044, 0.033]
    H["jaw"].update(gonion=[0.045, 0.058, -0.084], chin_side=[0.010, -0.006, -0.113], chin_c=[0, -0.011, -0.108],
                    chin_r=[0.014, 0.011, 0.013], r_body=[0.0085, 0.0095])
    H["neck"].update(top=[0, 0.086, -0.05], bot=[0, 0.090, -0.215], r=[0.046, 0.045], throat_top=[0, 0.054, -0.118],
                     throat_bot=[0, 0.070, -0.215], throat_r=0.028, scm_top=[0.045, 0.086, -0.05], scm_bot=[0.019, 0.058, -0.21],
                     scm_r=0.011, adam_c=[0, 0.039, -0.150], adam_r=[0.0062, 0.0055, 0.0095], cut_z=-0.205)
    H["temple"] = dict(c=[0.071, 0.026, 0.020], r=[0.005, 0.020, 0.020], k=0.025)
    H["cheek"].update(bone_c=[0.047, 0.004, -0.019], bone_r=[0.016, 0.010, 0.010],
                      pad_c=[0.030, -0.004, -0.050], pad_r=[0.017, 0.011, 0.018], bucc_r=[0.009, 0.020, 0.018])
    # the smile: wider, corners up and tucked into small pits, lips pressed thin
    H["mouth"].update(line_ext=1.04, corner_hook=0.0006, line_r=0.0010,
                      z0=-0.074, half_w=0.0315, y_curve=0.0150, corner_rise=0.0050, up_r=0.0044, lo_r=0.0050, lip_ys=1.6,
                      up_dz=0.0036, lo_dz=0.0044, bow=0.0009, corner_c=[0.0330, -0.0045, -0.0695], corner_r=0.0017,
                      corner_k=0.0035, muzzle_c=[0, -0.002, -0.073], sulcus_c=[0.0, -0.0290, -0.0915],
                      smile_c=[0.033, -0.009, -0.062], smile_r=[0.012, 0.0075, 0.010], smile_k=0.008,
                      philtrum_c=[0, -0.0125, -0.0615], philtrum_r=[0.017, 0.0105, 0.0110],
                      groove_c=[0, -0.0290, -0.0645], groove_r=[0.0, 0.0, 0.0])
    H["nose"].update(dorsum=[0, -0.0345, -0.037], tip_c=[0, -0.0340, -0.0435], base_c=[0, -0.0215, -0.0430],
                     ala_c=[0.0118, -0.0210, -0.0475], col_a=[0, -0.032, -0.0495], col_b=[0, -0.0215, -0.0525],
                     nostril_c=[0.0067, -0.0278, -0.0535])
    H["eye"].update(x=0.0345, up=0.35, lo=0.38)
    H["orbit"]["c"] = [0.0345, -0.010, 0.001]
    H["brow"]["fat_c"] = [0.0355, -0.0075, 0.0105]
    H["ear"].update(c=[0.068, 0.084, -0.014], scale=1.06)
    H["paint"].update(lip=(0.80, 0.66, 0.68), seam=(0.66, 0.58, 0.58), cheek=(0.98, 0.94, 0.94), ring=(0.86, 0.83, 0.87),
                      brow=(0.30, 0.29, 0.29), beard=(0.86, 0.88, 0.92), beard_k=0.9, forehead_lines=0.30, neck_lines=0.5, ao=0.5,
                      brow_th=0.0030, margin=(0.92, 0.86, 0.86), hair_col=tuple(srgb("#1c1a18")), wrong_ring=(0.22, 0.21, 0.23),
                      wrong_eye_dark=0.85)
    H["warp"].update(eye=(0.0045, 0.0, -0.0055), eye_sigma=0.017, corner=(0.0080, -0.001, 0.0035),
                     corner_sigma=0.012, cheek=(0.001, 0.0, 0.002), slide=(-0.0030, 0.0016), slide_rot_deg=2.5)
    H["skin_rgb"] = "#a19b92"
    H["hair"] = dict(line=(0.48, 0.05, -0.78), center=(0.0, 0.081, 0.018), shell_raise=0.04, vol=0.0035, lump=0.0016, temple=0.07)
    H["roughness"] = 0.40
    H["eye_iris"] = (0.11, 0.09, 0.08)
    return H


HEAD_TRI_MARGIN = 24
SURVIVOR_WRONG_TRIS = 820


def ray_shape_world(H, hc, O):
    """shape(dir) for shell(): the scalp (skull + nape, scalp_sdf) seen from hc (world), for hair and hats"""
    sh = ray_shape(scalp_sdf(H), np.array(hc) - np.array(O))
    return lambda dv: sh(dv) + Vector(O)


def head_weights(W, O, p_world):
    """rigid on the head above the jaw/skull-base line; the neck below it blends chest/neck/head like the body's neck"""
    pl = p_world - O
    zj = -0.125 + min(max(pl.y - 0.02, 0.0), 0.10) * 0.75
    t = smoothstep(zj - 0.02, zj + 0.012, pl.z)
    if t >= 0.999:
        return {"head": 1.0}
    return mix_w(W.neck(p_world), {"head": 1.0}, t)

# ── Blender side: high poly, paint, AO, decimate, UV, bakes, eyeballs, the warped camcorder head ──

HEAD_GRID = 0.0011          # surface-nets cell (m): the sculpt's resolution
HEAD_TEX = 1024             # colour / normal map size per head
EYE_TEX = 256
EYE_SEG, EYE_RING = 14, 6
EYE_TRIS = 2 * (EYE_SEG + (EYE_RING - 1) * EYE_SEG * 2)   # two eyeball caps
TEX_DIR = os.path.join(REPO, "blender", "_logs", "heads")
HEAD_TRI_CAP = 3000         # per head mesh, eyes included
BAKE_CAGE, BAKE_RAY = 0.005, 0.012   # high -> low bake rays (m): deep corners (mouth pits, eye corners) missed at 3/8 mm


def mesh_object(name, V, faces):
    me = bpy.data.meshes.new(name)
    me.vertices.add(len(V))
    me.vertices.foreach_set("co", np.asarray(V, np.float32).ravel())
    n = faces.shape[1]
    me.loops.add(len(faces) * n)
    me.loops.foreach_set("vertex_index", faces.astype(np.int32).ravel())
    me.polygons.add(len(faces))
    me.polygons.foreach_set("loop_start", np.arange(0, len(faces) * n, n, dtype=np.int32))
    me.polygons.foreach_set("loop_total", np.full(len(faces), n, np.int32))
    me.update(calc_edges=True)
    me.validate()
    me.polygons.foreach_set("use_smooth", np.ones(len(faces), bool))
    ob = bpy.data.objects.new(name, me)
    bpy.context.scene.collection.objects.link(ob)
    return ob


def soft(x, a, b):
    t = np.clip((x - a) / (b - a), 0, 1)
    return t * t * (3 - 2 * t)


def head_paint(V, H, wrong):
    """per-vertex colour multipliers (1 = the material colour) and the eyebrow mask, local frame"""
    Pp = H["paint"]
    E = H["eye"]
    x, y, z = V[:, 0], V[:, 1], V[:, 2]
    ax = np.abs(x)
    col = np.ones((len(V), 3))

    def mul(mask, rgb):
        for c in range(3):
            col[:, c] *= 1.0 - mask * (1.0 - rgb[c])
    M = H["mouth"]
    _up, _upr, _lw, _lwr, ln = lip_curves(M)
    V32 = V.astype(F32)
    du, dl = lip_dist(V32, M)
    front = soft(-(y - (M["y0"] + M["y_curve"] * (x / M["half_w"]) ** 2)), -0.001, 0.003)
    lip = np.maximum(soft(-du, -0.0024, 0.0009), soft(-dl, -0.0024, 0.0009)) * front * soft(-(ax - M["half_w"] * 1.02), 0, 0.005)
    mul(lip, Pp["wrong_lip"] if wrong else Pp["lip"])
    # the mouth line: where the two lips meet (as close to one as to the other, and touching both), darkest at the
    # corners, which tuck into small shadowed pits
    lpts, _lr = mouth_line(head_sdf_core_cache(H), M)
    dln = sd_polyline(V32, lpts, [0.0] * len(lpts))
    # (the camcorder head's line is wider: night vision's gain and curve flatten a 1 mm line to nothing)
    sw = Pp["wrong_seam_w"] if wrong else 1.0
    seam = soft(-dln, -0.0016 * sw, -0.0004 * sw) * soft(-(ax - M["half_w"] * 1.02), 0.0, 0.003)
    corner = soft(-np.minimum(np.linalg.norm(V - np.asarray(M["corner_c"]), axis=1),
                              np.linalg.norm(V - np.asarray(M["corner_c"]) * [-1, 1, 1], axis=1)), -0.0040, -0.0008)
    mul(np.maximum(seam, corner * 0.6), Pp["wrong_seam"] if wrong else Pp["seam"])
    eL = np.array([E["x"], 0.0, 0.0])
    rE = np.minimum(np.linalg.norm(V - eL, axis=1), np.linalg.norm(V - eL * [-1, 1, 1], axis=1))
    mul(soft(-rE, -0.025, -0.016), Pp["wrong_ring"] if wrong else Pp["ring"])
    mul(soft(-rE, -(E["r"] + E["gap"] + E["lid_t"] * 0.6), -(E["r"] + E["gap"] + 0.0002)), Pp["margin"])
    car = np.array([E["x"] - 0.0125, -0.006, -0.001])
    mul(soft(-np.minimum(np.linalg.norm(V - car, axis=1), np.linalg.norm(V - car * [-1, 1, 1], axis=1)), -0.004, -0.0015), (0.86, 0.55, 0.55))
    ck = np.c_[ax, y, z] - np.array([0.035, -0.005, -0.035])
    mul(soft(-np.linalg.norm(ck, axis=1), -0.025, -0.005) * 0.6, Pp["cheek"])
    mul(soft(-np.linalg.norm(V - np.array([0, -0.033, -0.042]), axis=1), -0.014, -0.004) * 0.6, (0.95, 0.83, 0.83))
    er = np.c_[ax, y, z] - np.asarray(H["ear"]["c"])
    mul(soft(-np.linalg.norm(er, axis=1), -0.035, -0.015) * 0.7, (0.93, 0.81, 0.81))
    # eyebrow band (the hairs themselves come from the bake shader's stroke noise)
    bx = np.clip(ax - (E["x"] - 0.032), 0.008, 0.058)
    bz = Pp["brow_z"] + 0.006 * np.sin(np.clip((bx - 0.008) / 0.05, 0, 1) * math.pi * 0.85) - 0.004 * soft(bx, 0.045, 0.058)
    th = Pp["brow_th"] * (1.0 - 0.55 * soft(bx, 0.02, 0.058))
    brow = soft(-np.abs(z - bz), -th, -th * 0.25) * soft(ax, 0.006, 0.012) * soft(-ax, -(0.060 + E["x"] - 0.032), -(0.050 + E["x"] - 0.032)) * soft(-y, -0.02, 0.0)
    # the hairline is painted (soft, broken by strands in the bake shader); the hair shell's border sits above it
    hl = hair_line_of(H, raise_=False)
    dv = V - np.asarray(H["hair"]["center"])
    dv /= np.linalg.norm(dv, axis=1)[:, None]
    hz = np.array([dz - hl(Vector((dx, dy, dz))) for dx, dy, dz in dv])
    hair = soft(hz, -0.035, 0.022) * Pp["hair_strength"]
    # an adult's shaved beard: a faint cool shadow over the upper lip, chin and jaw (not on the lips)
    beard = soft(-z, 0.050, 0.058) * soft(z, -0.128, -0.112) * soft(-y, -0.07, -0.03) * (1.0 - lip) * soft(-(ax - 0.060), 0.0, 0.012)
    beard *= np.maximum(soft(-z, 0.058, 0.066), soft(ax, 0.012, 0.030))       # the philtrum's centre stays lighter
    mul(beard * Pp["beard_k"], Pp["beard"])
    if wrong:
        # the camcorder head: the eye area sinks into shadow
        mul(soft(-rE, -0.020, -0.012) * Pp["wrong_eye_dark"], (0.35, 0.33, 0.35))
    # wrinkle masks for the bake shader's bump: forehead lines (R), neck lines (G)
    fore = soft(z, 0.028, 0.040) * soft(-z, -0.075, -0.062) * soft(-ax, -0.055, -0.035) * soft(-y, -0.03, 0.0) * Pp["forehead_lines"]
    neckl = soft(-z, 0.115, 0.13) * soft(z, H["neck"]["cut_z"] + 0.01, H["neck"]["cut_z"] + 0.04) * soft(-y, -0.075, -0.04) * Pp["neck_lines"]
    return col, brow, hair, fore, neckl


def eye_cap(name, c, r, nseg=EYE_SEG, nring=EYE_RING, maxdeg=100.0):
    """the visible front of an eyeball: a spherical cap with a 0.7 mm cornea bulge; UV = planar polar (iris at 0.5)"""
    maxang = math.radians(maxdeg)
    verts = [Vector(c) + Vector((0, -r - 0.0007, 0))]
    uvs = [(0.5, 0.5)]
    for j in range(1, nring + 1):
        th = maxang * j / nring
        for i in range(nseg):
            ph = 2 * math.pi * i / nseg
            rr = r + (0.0007 * (1 - (math.sin(th) / math.sin(math.radians(40))) ** 2) if th < math.radians(40) else 0.0)
            verts.append(Vector(c) + Vector((math.sin(th) * math.cos(ph), -math.cos(th), math.sin(th) * math.sin(ph))) * rr)
            uvs.append((0.5 + 0.5 * (th / maxang) * math.cos(ph), 0.5 + 0.5 * (th / maxang) * math.sin(ph)))
    # wound so the normals point out of the eyeball, toward the viewer (three culls back faces)
    faces = [[0, 1 + i, 1 + (i + 1) % nseg] for i in range(nseg)]
    for j in range(nring - 1):
        b0, b1 = 1 + j * nseg, 1 + (j + 1) * nseg
        faces += [[b0 + i, b1 + i, b1 + (i + 1) % nseg, b0 + (i + 1) % nseg] for i in range(nseg)]
    return verts, uvs, faces


def eye_image(name, H, dark=0.0):
    """iris, pupil, limbal ring, sclera with faint vessels, the upper lid's shadow (numpy -> JPEG)"""
    size = EYE_TEX
    E = H["eye"]
    rng = np.random.default_rng(1998)
    g = (np.arange(size) + 0.5) / size
    U, Vv = np.meshgrid(g, g, indexing="xy")
    maxang = math.radians(100)
    th = np.hypot(U - 0.5, Vv - 0.5) * 2 * maxang
    ph = np.arctan2(Vv - 0.5, U - 0.5)
    rho = np.sin(np.minimum(th, math.pi / 2)) * E["r"]
    img = np.zeros((size, size, 3)) + np.array([0.80, 0.77, 0.72])
    edge = np.clip((th - 0.6) / 0.8, 0, 1)
    img *= (1 - 0.18 * edge)[..., None]
    img[..., 1:] *= (1 - 0.10 * edge)[..., None]
    fx = np.fft.fftfreq(size)
    noise = np.real(np.fft.ifft2(np.fft.fft2(rng.random((size, size))) * np.exp(-(fx[:, None] ** 2 + fx[None, :] ** 2) * (size / 18.0) ** 2)))
    noise = (noise - noise.mean()) / (noise.std() + 1e-9)
    vessel = np.clip(1 - np.abs(noise) * 6, 0, 1) * np.clip((th - 0.75) / 0.5, 0, 1) * np.clip((1.15 - th) / 0.2, 0, 1)
    img[..., 1] *= 1 - 0.18 * vessel
    img[..., 2] *= 1 - 0.18 * vessel
    ri, rp = E["iris_r"], E["pupil_r"]
    rad = (rho - rp) / (ri - rp)
    fib = 0.75 + 0.25 * np.sin(ph * 70 + noise * 3) * np.sin(ph * 23 + 1.3)
    iris = np.array(H["eye_iris"])[None, None, :] * (fib * (0.8 + 0.5 * np.exp(-((rad - 0.25) / 0.12) ** 2)))[..., None]
    iris *= (1 - 0.55 * np.clip((rad - 0.82) / 0.18, 0, 1))[..., None]
    img = np.where((rho < ri)[..., None], iris, img)
    img = np.where((rho >= ri)[..., None], img * (0.55 + 0.45 * np.clip((rho - ri) / 0.0006, 0, 1))[..., None], img)
    img = np.where((rho < rp)[..., None], 0.012, img)
    img *= (1 - 0.45 * np.clip((np.sin(th) * np.sin(ph) - 0.25) / 0.45, 0, 1))[..., None]
    if dark:
        img = img * (1 - dark) + np.array([0.03, 0.03, 0.03]) * dark
    im = bpy.data.images.new(name, size, size, alpha=False)
    im.pixels.foreach_set(np.c_[np.clip(img, 0, 1).reshape(-1, 3), np.ones(size * size)].astype(np.float32).ravel())
    return save_image(im, name, "JPEG")


def save_image(im, name, fmt):
    """write to blender/_logs/heads and re-load from disk, so the glTF exporter embeds the exact file bytes"""
    os.makedirs(TEX_DIR, exist_ok=True)
    ext = "jpg" if fmt == "JPEG" else "png"
    path = os.path.join(TEX_DIR, f"{name}.{ext}")
    im.filepath_raw = path
    im.file_format = fmt
    im.save(filepath=path, quality=92 if fmt == "JPEG" else 0)
    cs = im.colorspace_settings.name
    bpy.data.images.remove(im)
    out = bpy.data.images.load(path)
    out.name = name
    out.colorspace_settings.name = cs
    return out


FACE_ISLAND_X = 0.068       # m: half-width of the face's UV island (was 0.060: the seam ran down the cheeks)
SOCKET_UV = 0.982           # the packed islands are scaled into [0, SOCKET_UV]; the socket faces sample the corner
SOCKET_RGB = (0.14, 0.11, 0.10)          # sRGB: the eye socket seen past the eyeball (multiplier for recoloured heads)
SOCKET_RGB_WRONG = (0.05, 0.045, 0.045)
NORMAL_MIN_Z = 0.42         # a baked tangent normal tilts at most ~65 deg: steeper texels are bake rays gone astray


def socket_faces(bm, E):
    """faces of the eyeball's cavity wall (behind the lids, facing the eyeball's centre). Seen past the eyeball's
    edge; their bake is garbage (cage rays inside the cavity), so they sample one dark flat texel block instead"""
    rim = E["r"] + E["gap"] + E["cav_t"] + 0.0012
    out = []
    for fc in bm.faces:
        c = fc.calc_center_median()
        for sx in (1.0, -1.0):
            to_e = Vector((sx * E["x"], 0.0, 0.0)) - c
            if to_e.length < rim and fc.normal.dot(to_e.normalized()) > 0.5:
                out.append(fc)
                break
    return out


def drop_front_lining(lp, E):
    """the lids' inner lining in FRONT of the eyeball (what the decimation left of it): the game's eyeball sits right
    on it, and the two z-fought in a jagged dark line along the lid margins -> faces removed. (The cavity wall behind
    the eyeball stays: it is what shows past the eyeball's edge.)"""
    bm = bmesh.new()
    bm.from_mesh(lp.data)
    bm.normal_update()
    kill = [fc for fc in socket_faces(bm, E) if fc.calc_center_median().y < -0.003]
    bmesh.ops.delete(bm, geom=kill, context="FACES")
    bm.to_mesh(lp.data)
    bm.free()
    return len(kill)


def unwrap_head(lp, E):
    """seams around the face, each ear and down the middle of the rest; angle-based unwrap; the face island gets
    1.6x the texel density; lone faces the unwrapper blew up are shrunk back; packed into the square, then into
    [0, SOCKET_UV]; the eye sockets' faces collapse onto the free corner. -> (loose faces removed, socket faces)"""
    bm = bmesh.new()
    bm.from_mesh(lp.data)
    bmesh.ops.dissolve_degenerate(bm, dist=1e-5, edges=bm.edges[:])
    seen, small = set(), []
    for f0 in bm.faces:
        if f0.index in seen:
            continue
        comp, stack = [], [f0]
        seen.add(f0.index)
        while stack:
            fc = stack.pop()
            comp.append(fc)
            for e in fc.edges:
                for g in e.link_faces:
                    if g.index not in seen:
                        seen.add(g.index)
                        stack.append(g)
        if len(comp) < 40:
            small += comp
    bmesh.ops.delete(bm, geom=small, context="FACES")
    bm.faces.ensure_lookup_table()
    bm.faces.index_update()

    def region(c):
        if abs(c.x) > 0.058 and ((abs(c.x) - 0.072) ** 2 + (c.y - 0.083) ** 2 + (c.z + 0.012) ** 2) < 0.036 ** 2:
            return 1 if c.x > 0 else 2
        # the face island reaches back past the cheekbones: its seam (tangent frames and bake margins meet there)
        # stays off the cheeks the catch looks at
        if (c.x / FACE_ISLAND_X) ** 2 + ((c.z + 0.025) / 0.095) ** 2 < 1.0 and c.y < 0.045:
            return 0
        return 3 if c.x >= 0 else 4
    reg = {fc.index: region(fc.calc_center_median()) for fc in bm.faces}
    for _ in range(3):
        for fc in bm.faces:
            nb = [reg[g.index] for e in fc.edges for g in e.link_faces if g is not fc]
            if nb and reg[fc.index] not in nb:
                reg[fc.index] = max(sorted(set(nb)), key=nb.count)
    for e in bm.edges:
        fs = e.link_faces
        e.seam = len(fs) == 2 and reg[fs[0].index] != reg[fs[1].index]
    bm.to_mesh(lp.data)
    bm.free()
    for o in bpy.context.scene.objects:
        o.select_set(False)
    lp.select_set(True)
    bpy.context.view_layer.objects.active = lp
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="SELECT")
    bpy.ops.uv.unwrap(method="ANGLE_BASED", margin=0.01)
    bpy.ops.uv.average_islands_scale()
    bpy.ops.object.mode_set(mode="OBJECT")
    bm = bmesh.new()
    bm.from_mesh(lp.data)
    uv = bm.loops.layers.uv.active
    ratios = []
    for fc in bm.faces:
        pts = [l_[uv].uv for l_ in fc.loops]
        a2 = 0.5 * abs(sum(pts[k].x * pts[(k + 1) % len(pts)].y - pts[(k + 1) % len(pts)].x * pts[k].y for k in range(len(pts))))
        ratios.append(a2 / max(fc.calc_area(), 1e-12))
    med = float(np.median(ratios))

    def lone(fc):
        """no neighbour shares this face's UVs across an edge: the face is an island of its own"""
        for lp_ in fc.loops:
            other = lp_.link_loop_radial_next
            if other is lp_:
                continue
            a0, a1 = lp_[uv].uv, lp_.link_loop_next[uv].uv
            b0, b1 = other.link_loop_next[uv].uv, other[uv].uv
            if (a0 - b0).length < 1e-6 and (a1 - b1).length < 1e-6:
                return False
        return True
    for fc, rt in zip(bm.faces, ratios):
        # only lone faces: rescaling a face inside an island tears it from its neighbours (a dark notch in the bake)
        if (rt > 8 * med or rt < med / 50) and lone(fc):
            s = math.sqrt(med / max(rt, 1e-12))
            cx = sum(l_[uv].uv.x for l_ in fc.loops) / len(fc.loops)
            cy = sum(l_[uv].uv.y for l_ in fc.loops) / len(fc.loops)
            for l_ in fc.loops:
                l_[uv].uv.x = cx + (l_[uv].uv.x - cx) * s
                l_[uv].uv.y = cy + (l_[uv].uv.y - cy) * s
    face_loops = [l_ for fc in bm.faces if reg[fc.index] == 0 for l_ in fc.loops]
    cu = sum(l_[uv].uv.x for l_ in face_loops) / len(face_loops)
    cv = sum(l_[uv].uv.y for l_ in face_loops) / len(face_loops)
    for l_ in face_loops:
        l_[uv].uv.x = cu + (l_[uv].uv.x - cu) * 1.6
        l_[uv].uv.y = cv + (l_[uv].uv.y - cv) * 1.6
    bm.to_mesh(lp.data)
    bm.free()
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="SELECT")
    bpy.ops.uv.select_all(action="SELECT")
    bpy.ops.uv.pack_islands(rotate=True, scale=True, margin=0.006)
    bpy.ops.object.mode_set(mode="OBJECT")
    bm = bmesh.new()
    bm.from_mesh(lp.data)
    uv = bm.loops.layers.uv.active
    bm.normal_update()
    sock = {fc.index for fc in socket_faces(bm, E)}
    corner = (1.0 + SOCKET_UV) * 0.5
    for fc in bm.faces:
        n = len(fc.loops)
        for k, l_ in enumerate(fc.loops):
            u_, v_ = l_[uv].uv.x, l_[uv].uv.y
            if fc.index in sock:       # each its own small polygon in the corner block (never zero-area: tangents)
                a = 2.0 * math.pi * k / n
                l_[uv].uv = (corner + 0.005 * math.cos(a), corner + 0.005 * math.sin(a))
            else:
                l_[uv].uv = (u_ * SOCKET_UV, v_ * SOCKET_UV)
    bm.to_mesh(lp.data)
    bm.free()
    return small, len(sock)


def bad_tangent_faces(me):
    me.calc_tangents(uvmap=me.uv_layers.active.name)
    t = np.empty(len(me.loops) * 3, np.float32)
    me.loops.foreach_get("tangent", t)
    bad_loop = np.linalg.norm(t.reshape(-1, 3), axis=1) < 0.5
    me.free_tangents()
    return {p.index for p in me.polygons if bad_loop[p.loop_start:p.loop_start + p.loop_total].any()}


def fix_tangentless(ob, O, E):
    """faces at the eyes whose loops get no tangent (UV slivers the decimation or the camcorder warp left at a lid's
    corner): they sample the socket's corner block instead (dark, flat normal), each with its own small UV polygon,
    so every exported tangent is a unit vector (deleting them opened holes) -> how many were remapped"""
    me = ob.data
    bad = bad_tangent_faces(me)
    if not bad:
        return 0
    corner = (1.0 + SOCKET_UV) * 0.5
    uvl = me.uv_layers.active.data
    n = 0
    for p in me.polygons:
        if p.index not in bad:
            continue
        c = Vector(p.center) - Vector(O)
        if min((c - Vector((sx * E["x"], 0.0, 0.0))).length for sx in (1.0, -1.0)) >= 0.022:
            continue
        for k in range(p.loop_total):
            a = 2.0 * math.pi * k / p.loop_total
            uvl[p.loop_start + k].uv = (corner + 0.005 * math.cos(a), corner + 0.005 * math.sin(a))
        n += 1
    return n


def finish_maps(imgs, recoloured):
    """after the bakes: the socket corner block (dark colour, flat normal); astray normals clamped (NORMAL_MIN_Z)"""
    for k_, im in imgs.items():
        w, h = im.size
        px = np.empty(w * h * 4, np.float32)
        im.pixels.foreach_get(px)
        px = px.reshape(h, w, 4)
        c0 = int(SOCKET_UV * w) + 1
        if k_ == "normal":
            n = px[..., :3] * 2.0 - 1.0
            nz = n[..., 2]
            bad = nz < NORMAL_MIN_Z
            if bad.any():
                xy = n[..., :2]
                lxy = np.maximum(np.linalg.norm(xy, axis=-1), 1e-6)
                sxy = math.sqrt(1.0 - NORMAL_MIN_Z ** 2)
                fixed = np.concatenate([xy / lxy[..., None] * sxy, np.full(nz.shape + (1,), NORMAL_MIN_Z, np.float32)], -1)
                n = np.where(bad[..., None], fixed, n)
            px[..., :3] = n * 0.5 + 0.5
            px[c0:, c0:, :3] = (0.5, 0.5, 1.0)
            im["clamped"] = int(bad.sum())
        else:
            px[c0:, c0:, :3] = SOCKET_RGB_WRONG if k_ == "albedo_w" else SOCKET_RGB
        im.pixels.foreach_set(px.ravel())


def head_warp(Vl, H):
    """the camcorder head: the same mesh made wrong (local frame). Eyes lower and further apart, the smile's corners
    pulled out and up, the lower face slid down and turned a little: smooth gaussian fields, nothing torn"""
    Wp = H["warp"]
    E = H["eye"]
    out = Vl.copy()
    for sx in (1.0, -1.0):
        e = np.array([sx * E["x"], 0.0, 0.0])
        g = np.exp(-np.sum((Vl - e) ** 2, 1) / (2 * Wp["eye_sigma"] ** 2))
        out += g[:, None] * np.array([sx * Wp["eye"][0], Wp["eye"][1], Wp["eye"][2]])
        M = H["mouth"]
        cc = np.array([sx * M["half_w"], M["y0"] + M["y_curve"], M["z0"] + M["corner_rise"]])
        g = np.exp(-np.sum((Vl - cc) ** 2, 1) / (2 * Wp["corner_sigma"] ** 2))
        out += g[:, None] * np.array([sx * Wp["corner"][0], Wp["corner"][1], Wp["corner"][2]])
        ck = np.array([sx * 0.030, -0.004, -0.045])
        g = np.exp(-np.sum((Vl - ck) ** 2, 1) / (2 * 0.015 ** 2))
        out += g[:, None] * np.array([sx * Wp["cheek"][0], Wp["cheek"][1], Wp["cheek"][2]])
    # the lower face slides: down, toward one side, and turns a little about the nose (front only, fading out)
    fr = soft(-(Vl[:, 1]), -0.045, -0.005) * soft(-(Vl[:, 2]), 0.0, 0.035) * soft(Vl[:, 2], -0.14, -0.10)
    a = math.radians(Wp["slide_rot_deg"])
    px, pz = Vl[:, 0], Vl[:, 2] + 0.04
    rx = px * math.cos(a) - pz * math.sin(a) - px
    rz = px * math.sin(a) + pz * math.cos(a) - pz
    out[:, 0] += fr * (Wp["slide"][1] + rx)
    out[:, 2] += fr * (Wp["slide"][0] + rz)
    return out


def bake_material_hp(hp, H, attr):
    """the high poly's bake shader: painted multipliers x mottling, eyebrow hair strokes, pores as bump"""
    m = bpy.data.materials.new(f"HP_{attr}")
    nt = m.node_tree
    bs = nt.nodes["Principled BSDF"]
    ca = nt.nodes.new("ShaderNodeVertexColor")
    ca.layer_name = attr
    tc = nt.nodes.new("ShaderNodeTexCoord")
    noi = nt.nodes.new("ShaderNodeTexNoise")
    noi.inputs["Scale"].default_value = 60.0
    noi.inputs["Detail"].default_value = 4.0
    nt.links.new(tc.outputs["Object"], noi.inputs["Vector"])
    mr = nt.nodes.new("ShaderNodeMapRange")
    mr.inputs["To Min"].default_value = 0.88
    mr.inputs["To Max"].default_value = 1.04
    nt.links.new(noi.outputs["Fac"], mr.inputs["Value"])
    mul = nt.nodes.new("ShaderNodeMix")
    mul.data_type = "RGBA"
    mul.blend_type = "MULTIPLY"
    mul.inputs["Factor"].default_value = 1.0
    nt.links.new(ca.outputs["Color"], mul.inputs["A"])
    nt.links.new(mr.outputs["Result"], mul.inputs["B"])
    # brow hairs: noise stretched along the brow (x), thresholded, masked by the painted band
    bmask = nt.nodes.new("ShaderNodeVertexColor")
    bmask.layer_name = "brow"
    sx = nt.nodes.new("ShaderNodeMapping")
    sx.inputs["Scale"].default_value = (90.0, 900.0, 1400.0)
    sx.inputs["Rotation"].default_value = (0.0, 0.35, 0.0)
    nt.links.new(tc.outputs["Object"], sx.inputs["Vector"])
    hn = nt.nodes.new("ShaderNodeTexNoise")
    hn.inputs["Scale"].default_value = 1.0
    hn.inputs["Detail"].default_value = 2.0
    nt.links.new(sx.outputs["Vector"], hn.inputs["Vector"])
    hr = nt.nodes.new("ShaderNodeMapRange")
    hr.inputs["From Min"].default_value = 0.40
    hr.inputs["From Max"].default_value = 0.62
    nt.links.new(hn.outputs["Fac"], hr.inputs["Value"])
    hm = nt.nodes.new("ShaderNodeMath")
    hm.operation = "MULTIPLY"
    nt.links.new(hr.outputs["Result"], hm.inputs[0])
    sepb = nt.nodes.new("ShaderNodeSeparateColor")
    nt.links.new(bmask.outputs["Color"], sepb.inputs["Color"])
    nt.links.new(sepb.outputs["Red"], hm.inputs[1])
    mixb = nt.nodes.new("ShaderNodeMix")
    mixb.data_type = "RGBA"
    nt.links.new(hm.outputs["Value"], mixb.inputs["Factor"])
    nt.links.new(mul.outputs["Result"], mixb.inputs["A"])
    mixb.inputs["B"].default_value = (*H["paint"]["brow"], 1.0)
    # scalp hair along the hairline: strands running back over the head (noise stretched along y/z), G channel
    sep = nt.nodes.new("ShaderNodeSeparateColor")
    nt.links.new(bmask.outputs["Color"], sep.inputs["Color"])
    hx = nt.nodes.new("ShaderNodeMapping")
    hx.inputs["Scale"].default_value = (1300.0, 120.0, 160.0)
    nt.links.new(tc.outputs["Object"], hx.inputs["Vector"])
    hn2 = nt.nodes.new("ShaderNodeTexNoise")
    hn2.inputs["Scale"].default_value = 1.0
    hn2.inputs["Detail"].default_value = 3.0
    nt.links.new(hx.outputs["Vector"], hn2.inputs["Vector"])
    hr2 = nt.nodes.new("ShaderNodeMapRange")
    hr2.inputs["From Min"].default_value = 0.30
    hr2.inputs["From Max"].default_value = 0.55
    nt.links.new(hn2.outputs["Fac"], hr2.inputs["Value"])
    ramp = nt.nodes.new("ShaderNodeMapRange")          # the hair mask itself: dense where it is 1, strands at its edge
    ramp.inputs["From Min"].default_value = 0.0
    ramp.inputs["From Max"].default_value = 1.0
    nt.links.new(sep.outputs["Green"], ramp.inputs["Value"])
    hmx = nt.nodes.new("ShaderNodeMath")
    hmx.operation = "MULTIPLY"
    nt.links.new(hr2.outputs["Result"], hmx.inputs[0])
    nt.links.new(ramp.outputs["Result"], hmx.inputs[1])
    hmax = nt.nodes.new("ShaderNodeMath")
    hmax.operation = "MAXIMUM"
    nt.links.new(hmx.outputs["Value"], hmax.inputs[0])
    sq = nt.nodes.new("ShaderNodeMath")
    sq.operation = "POWER"
    sq.inputs[1].default_value = 3.0
    nt.links.new(sep.outputs["Green"], sq.inputs[0])
    nt.links.new(sq.outputs["Value"], hmax.inputs[1])
    mixh = nt.nodes.new("ShaderNodeMix")
    mixh.data_type = "RGBA"
    nt.links.new(hmax.outputs["Value"], mixh.inputs["Factor"])
    nt.links.new(mixb.outputs["Result"], mixh.inputs["A"])
    mixh.inputs["B"].default_value = (*H["paint"]["hair_col"], 1.0)
    nt.links.new(mixh.outputs["Result"], bs.inputs["Base Color"])
    pore = nt.nodes.new("ShaderNodeTexVoronoi")
    pore.inputs["Scale"].default_value = 1400.0
    nt.links.new(tc.outputs["Object"], pore.inputs["Vector"])
    pn = nt.nodes.new("ShaderNodeTexNoise")
    pn.inputs["Scale"].default_value = 500.0
    pn.inputs["Detail"].default_value = 6.0
    nt.links.new(tc.outputs["Object"], pn.inputs["Vector"])
    add = nt.nodes.new("ShaderNodeMath")
    add.operation = "ADD"
    nt.links.new(pore.outputs["Distance"], add.inputs[0])
    nt.links.new(pn.outputs["Fac"], add.inputs[1])
    # orange peel (4 mm), forehead lines (bands along z, wavy), neck lines: all added to the pores' height
    op = nt.nodes.new("ShaderNodeTexNoise")
    op.inputs["Scale"].default_value = 260.0
    op.inputs["Detail"].default_value = 3.0
    nt.links.new(tc.outputs["Object"], op.inputs["Vector"])
    opm = nt.nodes.new("ShaderNodeMath")
    opm.operation = "MULTIPLY"
    opm.inputs[1].default_value = 1.4
    nt.links.new(op.outputs["Fac"], opm.inputs[0])
    wmask = nt.nodes.new("ShaderNodeVertexColor")
    wmask.layer_name = "wrinkle"
    wsep = nt.nodes.new("ShaderNodeSeparateColor")
    nt.links.new(wmask.outputs["Color"], wsep.inputs["Color"])
    total = opm.outputs["Value"]
    for ch, scale, dist, depth in (("Red", 105.0, 3.0, -2.5), ("Green", 140.0, 2.0, -2.0)):
        wv = nt.nodes.new("ShaderNodeTexWave")
        wv.wave_type = "BANDS"
        wv.bands_direction = "Z"
        wv.wave_profile = "SIN"
        wv.inputs["Scale"].default_value = scale
        wv.inputs["Distortion"].default_value = dist
        wv.inputs["Detail"].default_value = 2.0
        nt.links.new(tc.outputs["Object"], wv.inputs["Vector"])
        sh = nt.nodes.new("ShaderNodeMath")
        sh.operation = "POWER"
        sh.inputs[1].default_value = 6.0
        nt.links.new(wv.outputs["Fac"], sh.inputs[0])
        mm = nt.nodes.new("ShaderNodeMath")
        mm.operation = "MULTIPLY"
        nt.links.new(sh.outputs["Value"], mm.inputs[0])
        nt.links.new(wsep.outputs[ch], mm.inputs[1])
        md = nt.nodes.new("ShaderNodeMath")
        md.operation = "MULTIPLY"
        md.inputs[1].default_value = depth
        nt.links.new(mm.outputs["Value"], md.inputs[0])
        ad = nt.nodes.new("ShaderNodeMath")
        ad.operation = "ADD"
        nt.links.new(total, ad.inputs[0])
        nt.links.new(md.outputs["Value"], ad.inputs[1])
        total = ad.outputs["Value"]
    a2 = nt.nodes.new("ShaderNodeMath")
    a2.operation = "ADD"
    nt.links.new(add.outputs["Value"], a2.inputs[0])
    nt.links.new(total, a2.inputs[1])
    bump = nt.nodes.new("ShaderNodeBump")
    bump.inputs["Strength"].default_value = 0.20
    bump.inputs["Distance"].default_value = 0.00015
    nt.links.new(a2.outputs["Value"], bump.inputs["Height"])
    nt.links.new(bump.outputs["Normal"], bs.inputs["Normal"])
    return m


def build_realistic_head(key, P, W, rig, H, O, tri_target, skin_hex, wrong_skin_hex, recoloured, wrong_tri_target=None):
    """-> (normal head object, wrong head object, eye midpoint (world), skull shape(dir) for shells, stats).
    Both objects: the head mesh + its two eyeball caps, skinned to rig (head above the jaw line, the neck blended
    like the body's neck). Materials: M_skin / M_skin_wrong (colour map, normal map) and M_eyeball / M_eyeball_wrong.
    recoloured: the client multiplies the colour map by the outfit's skin (survivor), so the map holds multipliers
    only; otherwise (the Clerk) the skin colour is baked into the map.
    wrong_tri_target: the camcorder head is the warped mesh decimated further to this many triangles (UVs carried
    by the decimation, same maps), where the budget cannot hold two full heads (the survivor)."""
    O = Vector(O)
    E = H["eye"]
    f = head_sdf(H)
    h = HEAD_GRID
    nx = int(math.ceil(0.105 / h))
    F, org = grid_eval(f, (-(nx + 0.5) * h, -0.075, H["neck"]["cut_z"] - 0.004), ((nx + 0.5) * h, 0.19, 0.13), h)
    V, Q = surface_nets(F, org, h)
    del F
    V = sdf_project(V, f, h)
    # the socket wall behind the eyeball and the neck's flat bottom are never seen
    eL = np.array([E["x"], 0.0, 0.0])
    rmin = np.minimum(np.linalg.norm(V - eL, axis=1), np.linalg.norm(V - eL * [-1, 1, 1], axis=1))
    hide = (rmin < E["r"] + E["gap"] + 0.0007) | (V[:, 2] < H["neck"]["cut_z"] + 0.5 * h)
    Q = Q[~hide[Q].all(axis=1)]
    used = np.unique(Q)
    remap = -np.ones(len(V), np.int64)
    remap[used] = np.arange(len(used))
    V, Q = V[used], remap[Q]
    hp = mesh_object(f"HP_{key}", V, Q)
    stats = {"hpVerts": len(V), "hpQuads": len(Q)}
    skin = np.array(srgb(skin_hex)) if not recoloured else np.ones(3)
    skin_w = np.array(srgb(wrong_skin_hex)) if not recoloured else np.ones(3)
    for name, wrong in (("albedo_n", False), ("albedo_w", True)):
        col, brow, hair, fore, neckl = head_paint(V, H, wrong)
        col = col * (skin_w if wrong else skin)[None, :]
        a = hp.data.color_attributes.new(name, "FLOAT_COLOR", "POINT")
        a.data.foreach_set("color", np.c_[col, np.ones(len(col))].astype(np.float32).ravel())
    b = hp.data.color_attributes.new("brow", "FLOAT_COLOR", "POINT")
    b.data.foreach_set("color", np.c_[brow, hair, brow, np.ones(len(brow))].astype(np.float32).ravel())
    wr = hp.data.color_attributes.new("wrinkle", "FLOAT_COLOR", "POINT")
    wr.data.foreach_set("color", np.c_[fore, neckl, np.zeros(len(fore)), np.ones(len(fore))].astype(np.float32).ravel())
    # eyeballs (occluders for the AO; their caps go into both head meshes)
    caps = []
    for sx in (1.0, -1.0):
        # the game's eyeball is cap_dr larger than the sculpt's: its facets press into the lids' inner side, so no
        # sliver of socket shows between lid and eye (it did, as a jagged dark line along the margins)
        verts, uvs, faces = eye_cap(f"EYE_{key}", (sx * E["x"], 0.0, 0.0), E["r"] + E["cap_dr"])
        caps.append((verts, uvs, faces))
    occ = []
    for verts, _uvs, faces in caps:
        me = bpy.data.meshes.new("EYEOCC")
        me.from_pydata([tuple(v) for v in verts], [], faces)
        o = bpy.data.objects.new("EYEOCC", me)
        bpy.context.scene.collection.objects.link(o)
        occ.append(o)
    sc = bpy.context.scene
    sc.render.engine = "CYCLES"
    sc.cycles.device = "CPU"
    sc.cycles.seed = 0
    if sc.world is None:
        sc.world = bpy.data.worlds.new("W")
    sc.world.light_settings.distance = 0.025
    ao = hp.data.color_attributes.new("ao", "FLOAT_COLOR", "POINT")
    hp.data.color_attributes.active_color = ao
    hp.data.materials.append(bpy.data.materials.new("HP_ao"))
    sc.cycles.samples = 48
    for o in sc.objects:
        o.select_set(False)
    hp.select_set(True)
    bpy.context.view_layer.objects.active = hp
    bpy.ops.object.bake(type="AO", target="VERTEX_COLORS")
    aov = np.empty(len(V) * 4, np.float32)
    ao.data.foreach_get("color", aov)
    aov = aov.reshape(-1, 4)[:, 0]
    for name, k in (("albedo_n", H["paint"]["ao"]), ("albedo_w", H["paint"]["wrong_ao"])):
        a = hp.data.color_attributes[name]
        c = np.empty(len(V) * 4, np.float32)
        a.data.foreach_get("color", c)
        c = c.reshape(-1, 4)
        c[:, :3] *= (1 - k * (1 - np.maximum(aov, H["paint"]["ao_floor"])))[:, None]
        a.data.foreach_set("color", c.ravel())
    for o in occ:
        bpy.data.objects.remove(o)
    # the game mesh: symmetric decimation of a copy
    lp = hp.copy()
    lp.data = hp.data.copy()
    lp.name = f"LP_{key}"
    sc.collection.objects.link(lp)
    for a in list(lp.data.color_attributes):
        lp.data.color_attributes.remove(a)
    lp.data.materials.clear()
    mod = lp.modifiers.new("dec", "DECIMATE")
    mod.decimate_type = "COLLAPSE"
    mod.ratio = tri_target / sum(len(p.vertices) - 2 for p in lp.data.polygons)
    mod.use_symmetry = True
    mod.symmetry_axis = "X"
    for o in sc.objects:
        o.select_set(False)
    lp.select_set(True)
    bpy.context.view_layer.objects.active = lp
    bpy.ops.object.modifier_apply(modifier="dec")
    stats["frontLiningRemoved"] = drop_front_lining(lp, E)
    loose, nsock = unwrap_head(lp, E)
    stats["looseRemoved"], stats["socketFaces"] = len(loose), nsock
    # bakes: normal (high -> low), colour (normal and wrong paint) onto the same UVs
    imgs = {}
    for k_, cs in (("normal", "Non-Color"), ("albedo_n", "sRGB"), ("albedo_w", "sRGB")):
        im = bpy.data.images.new(f"{key}_{k_}", HEAD_TEX, HEAD_TEX, alpha=False)
        im.colorspace_settings.name = cs
        imgs[k_] = im
    bake_m = bpy.data.materials.new(f"LPBAKE_{key}")
    lp.data.materials.append(bake_m)
    tnodes = {}
    for k_, im in imgs.items():
        n = bake_m.node_tree.nodes.new("ShaderNodeTexImage")
        n.image = im
        tnodes[k_] = n
    hp.data.materials.clear()
    sc.cycles.samples = 6
    sc.render.bake.margin = 12
    for o in sc.objects:
        o.select_set(False)
    hp.select_set(True)
    lp.select_set(True)
    bpy.context.view_layer.objects.active = lp
    for k_, attr in (("normal", "albedo_n"), ("albedo_n", "albedo_n"), ("albedo_w", "albedo_w")):
        hp.data.materials.clear()
        hp.data.materials.append(bake_material_hp(hp, H, attr))
        bake_m.node_tree.nodes.active = tnodes[k_]
        if k_ == "normal":
            bpy.ops.object.bake(type="NORMAL", normal_space="TANGENT", use_selected_to_active=True, cage_extrusion=BAKE_CAGE, max_ray_distance=BAKE_RAY)
        else:
            bpy.ops.object.bake(type="DIFFUSE", pass_filter={"COLOR"}, use_selected_to_active=True, cage_extrusion=BAKE_CAGE, max_ray_distance=BAKE_RAY)
    finish_maps(imgs, recoloured)
    stats["normalsClamped"] = imgs["normal"]["clamped"]
    files = {k_: save_image(im, f"{key}_{k_}", "PNG" if k_ == "normal" else "JPEG") for k_, im in imgs.items()}
    bpy.data.objects.remove(hp)
    lp.data.materials.clear()
    # the low poly in the character's space; eyes appended; both variants
    Vl = np.empty(len(lp.data.vertices) * 3, np.float32)
    lp.data.vertices.foreach_get("co", Vl)
    Vl = Vl.reshape(-1, 3).astype(np.float64)
    stats["headTris"] = sum(len(p.vertices) - 2 for p in lp.data.polygons)
    eye_files = {False: eye_image(f"{key}_eye", H), True: eye_image(f"{key}_eye_wrong", H, dark=H["paint"]["wrong_eye_dark"])}
    out = []
    for wrong in (False, True):
        Vw = head_warp(Vl, H) if wrong else Vl
        ob = lp.copy()
        ob.data = lp.data.copy()
        ob.name = f"{P['obj']}_face_{'wrong' if wrong else 'normal'}"
        ob.data.name = ob.name
        sc.collection.objects.link(ob)
        ob.data.vertices.foreach_set("co", (Vw + np.array(O)).astype(np.float32).ravel())
        ob.data.update()
        if wrong and wrong_tri_target:
            dm = ob.modifiers.new("dec", "DECIMATE")
            dm.decimate_type = "COLLAPSE"
            dm.ratio = wrong_tri_target / max(1, sum(len(p.vertices) - 2 for p in ob.data.polygons))
            for o in sc.objects:
                o.select_set(False)
            ob.select_set(True)
            bpy.context.view_layer.objects.active = ob
            bpy.ops.object.modifier_apply(modifier="dec")
        bm = bmesh.new()
        bm.from_mesh(ob.data)
        uvl = bm.loops.layers.uv.active
        for (verts, uvs, faces), sx in zip(caps, (1.0, -1.0)):
            ec = np.array([sx * E["x"], 0.0, 0.0])
            shift = (head_warp(ec[None, :], H)[0] - ec) if wrong else np.zeros(3)
            bv = [bm.verts.new(tuple(np.array(v) + shift + np.array(O))) for v in verts]
            for fc in faces:
                nf = bm.faces.new([bv[i] for i in fc])
                nf.smooth = True
                nf.material_index = 1
                for l_ in nf.loops:
                    l_[uvl].uv = uvs[bv.index(l_.vert)]
        bm.normal_update()
        bm.to_mesh(ob.data)
        bm.free()
        stats["tangentFacesRemapped" + ("Wrong" if wrong else "")] = fix_tangentless(ob, O, E)
        skin_m = bpy.data.materials.new("M_skin_wrong" if wrong else "M_skin")
        nt = skin_m.node_tree
        bs = nt.nodes["Principled BSDF"]
        ti = nt.nodes.new("ShaderNodeTexImage")
        ti.image = files["albedo_w" if wrong else "albedo_n"]
        nt.links.new(ti.outputs["Color"], bs.inputs["Base Color"])
        tn = nt.nodes.new("ShaderNodeTexImage")
        tn.image = files["normal"]
        nm = nt.nodes.new("ShaderNodeNormalMap")
        nt.links.new(tn.outputs["Color"], nm.inputs["Color"])
        nt.links.new(nm.outputs["Normal"], bs.inputs["Normal"])
        bs.inputs["Roughness"].default_value = H["roughness"]
        eye_m = bpy.data.materials.new("M_eyeball_wrong" if wrong else "M_eyeball")
        en = eye_m.node_tree
        eb = en.nodes["Principled BSDF"]
        te = en.nodes.new("ShaderNodeTexImage")
        te.image = eye_files[wrong]
        en.links.new(te.outputs["Color"], eb.inputs["Base Color"])
        eb.inputs["Roughness"].default_value = 0.06 if not wrong else 0.25
        ob.data.materials.append(skin_m)
        ob.data.materials.append(eye_m)
        ob.parent = rig
        modn = ob.modifiers.new("Armature", "ARMATURE")
        modn.object = rig
        groups = {name: ob.vertex_groups.new(name=name) for name in BONES}
        co = np.empty(len(ob.data.vertices) * 3, np.float32)
        ob.data.vertices.foreach_get("co", co)
        for i, p in enumerate(co.reshape(-1, 3)):
            for bn, val in norm_w(head_weights(W, O, Vector(p))).items():
                groups[bn].add([i], val, "REPLACE")
        ob["tris"] = sum(len(p.vertices) - 2 for p in ob.data.polygons)
        out.append(ob)
    bpy.data.objects.remove(lp)
    eye_world = O + Vector((0.0, -E["r"], 0.0))
    shape = ray_shape(skull_sdf(H), np.array(P["head"]["c"]) - np.array(O))

    def shape_world(dv):
        return shape(dv) + O
    stats["normalTris"] = out[0]["tris"]
    stats["wrongTris"] = out[1]["tris"]
    return out[0], out[1], eye_world, shape_world, stats


# ───────────────────────────── the survivor ─────────────────────────────

def build_survivor():
    P = SURVIVOR
    J = joints(P)
    rig = make_armature(P, J)
    W = Weights(P, J)
    mb = MB(P["obj"] + "_body")
    B = J["B"]

    torso = [
        (0.818, 0.060, 0.050, 0.060, "M_pants"),
        (0.848, 0.135, 0.085, 0.100, "M_pants"),
        (0.888, 0.160, 0.095, 0.115, "M_pants"),
        (0.912, 0.161, 0.096, 0.112, "M_jacket"),
        (0.912, 0.180, 0.116, 0.126, "M_jacket"),
        (0.960, 0.178, 0.118, 0.123, "M_jacket"),
        (1.040, 0.170, 0.118, 0.113, "M_jacket"),
        (1.150, 0.178, 0.128, 0.110, "M_jacket"),
        (1.270, 0.187, 0.132, 0.112, "M_jacket"),
        (1.360, 0.192, 0.120, 0.110, "M_jacket"),
        (1.420, 0.170, 0.098, 0.100, "M_jacket"),
        (1.455, 0.115, 0.074, 0.080, "M_accent"),
        (1.470, 0.078, 0.064, 0.068, "M_accent"),
        (1.515, 0.072, 0.060, 0.064, "M_accent"),
    ]
    build_torso(mb, W, torso)
    mb.section("torso", (0, 0))

    # legs: from inside the hips to the ankle, jeans hem over the shoe
    for side in ("L", "R"):
        hip, knee = B[f"thigh_{side}"]
        ank = B[f"shin_{side}"][1]
        top = hip + Vector((0, 0, 0.07))
        pts = [top, hip, knee, ank]
        L0 = (hip - top).length
        L1 = (knee - hip).length
        st = [(0.0, 0.070, "M_pants"), (L0, 0.090, "M_pants"), (L0 + 0.10, 0.083, "M_pants"),
              (L0 + 0.22, 0.073, "M_pants"), (L0 + 0.33, 0.062, "M_pants"), (L0 + L1, 0.057, "M_pants"),
              (L0 + L1 + 0.07, 0.061, "M_pants"), (L0 + L1 + 0.17, 0.058, "M_pants"),
              (L0 + L1 + 0.28, 0.052, "M_pants"), (L0 + L1 + 0.36, 0.053, "M_pants"), (L0 + L1 + 0.395, 0.055, "M_pants"),
              (L0 + L1 + 0.418, 0.057, "M_pants")]
        build_limb(mb, W.leg(side), pts, st, 12, hint=Vector((1, 0, 0)), ry_scale=1.06)

    # arms: puffy sleeves, accent cuff
    for side in ("L", "R"):
        sh = B[f"shoulder_{side}"][1]
        el = B[f"upperarm_{side}"][1]
        wr = B[f"forearm_{side}"][1]
        ins = sh + (sh - el).normalized() * 0.06
        pts = [ins, sh, el, wr]
        L1 = (el - sh).length
        st = [(0.0, 0.050, "M_jacket"), (0.06, 0.066, "M_jacket"), (0.12, 0.064, "M_jacket"), (0.22, 0.059, "M_jacket"),
              (0.06 + L1, 0.055, "M_jacket"), (0.06 + L1 + 0.09, 0.054, "M_jacket"), (0.06 + L1 + 0.19, 0.048, "M_accent"),
              (0.06 + L1 + 0.225, 0.049, "M_accent"), (0.06 + L1 + 0.245, 0.046, "M_accent")]
        build_limb(mb, W.arm(side), pts, st, 12, hint=FWD, dome=True)

    grips = {}
    for side in ("L", "R"):
        grips[side] = build_hand(mb, J, side, 1.0, "M_skin")

    prof = [(0.068, 0.026, 0.045, 0.006), (0.062, 0.038, 0.070, 0.002), (0.040, 0.045, 0.085, 0.0),
            (0.000, 0.047, 0.088, 0.0), (-0.045, 0.050, 0.076, 0.0), (-0.095, 0.054, 0.060, 0.0),
            (-0.130, 0.055, 0.052, 0.0), (-0.165, 0.050, 0.045, 0.0015), (-0.188, 0.040, 0.037, 0.004),
            (-0.201, 0.022, 0.028, 0.007)]
    for side in ("L", "R"):
        build_shoe(mb, W, side, J, P, prof, "M_shoes")

    # the head and neck are their own meshes (build_realistic_head); the body keeps the hair, laid over the skull
    nb = J["neck_base"]
    hc = Vector(P["head"]["c"])
    H = HEAD_SURVIVOR
    O = Vector(P["head_origin"])
    shape = ray_shape_world(H, hc, O)
    dirs, faces = sphere_dirs(20, 14)
    # the hair is weighted like the skin under it (head_weights): at the nape the neck bends it with the skin
    hairw = lambda p: norm_w(head_weights(W, O, p))  # noqa: E731
    hdirs, hfaces = sphere_dirs(*HAIR_DIRS)
    hair_shell(mb, shape, hc, hdirs, hfaces, 1.050, 0.002, hair_line_of(H), "M_hair", hairw, band=0.12, edge_add=HAIR_EDGE,
               vol=H["hair"]["vol"], lump=H["hair"]["lump"])
    body_obj = finish(mb, rig, P)
    parts = build_survivor_parts(P, J, W, shape, hc, dirs, faces, rig)
    # the heads take what the budget leaves (two heads: the player's face and the Guest in 214's camcorder face)
    # (the player's face, everyone sees it, gets the triangles; the Guest in 214's camcorder face is that mesh
    # warped and decimated to SURVIVOR_WRONG_TRIS: it is only seen through the camcorder's noise)
    rest = tri_count(body_obj) + sum(tri_count(o) for o in parts)
    target = min(HEAD_TRI_CAP - EYE_TRIS, BUDGET[P["obj"]] - rest - HEAD_TRI_MARGIN - SURVIVOR_WRONG_TRIS - 2 * EYE_TRIS)
    normal, wrong, eye, _shape, st = build_realistic_head("survivor", P, W, rig, H, O, target, "#ffffff", "#ffffff", True,
                                                          wrong_tri_target=SURVIVOR_WRONG_TRIS)
    print(f"HEAD survivor target={target} {st}")
    return rig, P, J, [body_obj, normal, wrong] + parts, grips, eye


def build_survivor_parts(P, J, W, shape, hc, dirs, faces, rig):
    objs = []
    headw = Weights.rigid("head")
    nb = J["neck_base"]

    # beanie: shell over the skull down to the brows + a folded band
    mb = MB(P["obj"] + "_part_beanie")
    shell(mb, shape, hc, dirs, faces, 1.10, 0.004, hairline(0.36, 0.0, -0.30), "M_accent", headw)
    shell(mb, shape, hc, dirs, faces, 1.135, 0.004, hairline(0.36, 0.0, -0.30), "M_accent", headw, hi=hairline(0.62, 0.32, 0.0))
    objs.append(finish(mb, rig, P))

    # cap: crown shell + a brim in front
    mb = MB(P["obj"] + "_part_cap")
    shell(mb, shape, hc, dirs, faces, 1.085, 0.003, hairline(0.34, 0.22, -0.05), "M_accent", headw)
    H = P["head"]
    bz = hc.z + 0.036
    by = hc.y - H["ry_f"] * 0.93
    brim_pts = []
    for i in range(9):
        a = math.radians(-70 + 140 * i / 8)
        brim_pts.append((math.sin(a) * 0.082, math.cos(a)))
    top_ids, bot_ids = [], []
    for (x, ca) in brim_pts:
        p_in = Vector((x, by + 0.03 - 0.02 * (1 - ca), bz + 0.008))
        p_out = Vector((x * 1.02, by - 0.065 * ca + 0.01, bz - 0.012 * ca))
        top_ids.append((mb.v(p_in, headw(p_in)), mb.v(p_out, headw(p_out))))
        p_in2 = p_in - Vector((0, 0, 0.006))
        p_out2 = p_out - Vector((0, 0, 0.006))
        bot_ids.append((mb.v(p_in2, headw(p_in2)), mb.v(p_out2, headw(p_out2))))
    refb = Vector((0, by - 0.02, bz - 0.003))
    for i in range(len(brim_pts) - 1):
        a0, a1 = top_ids[i]
        b0, b1 = top_ids[i + 1]
        mb.face([a0, b0, b1, a1], "M_accent", refb - Vector((0, 0, 0.02)), True)
        c0, c1 = bot_ids[i]
        d0, d1 = bot_ids[i + 1]
        mb.face([c0, c1, d1, d0], "M_accent", refb + Vector((0, 0, 0.02)), True)
        mb.face([a1, b1, d1, c1], "M_accent", refb, False)
    objs.append(finish(mb, rig, P))

    # hood (down): a rolled collar around the back of the neck + the hood body lying on the upper back
    mb = MB(P["obj"] + "_part_hood")
    path = []
    for i in range(11):
        a = math.radians(-68 + 136 * i / 10)
        path.append(Vector((math.sin(a) * 0.098, math.cos(a) * 0.088 + 0.012, nb + 0.02 - 0.03 * math.cos(a))))
    radii = [0.022 + 0.016 * math.cos(math.radians(-68 + 136 * i / 10)) ** 2 for i in range(11)]
    # the two ends run out into the collar (cut flat they were two bright discs under the face at the catch)
    end0, end1 = path[0] + (path[0] - path[1]) * 0.7 + Vector((0, 0.004, -0.045)), path[-1] + (path[-1] - path[-2]) * 0.7 + Vector((0, 0.004, -0.045))
    mid0, mid1 = path[0] + (path[0] - path[1]) * 0.35 + Vector((0, 0.001, -0.018)), path[-1] + (path[-1] - path[-2]) * 0.35 + Vector((0, 0.001, -0.018))
    path = [end0, mid0] + path + [mid1, end1]
    radii = [0.004, radii[0] * 0.68] + radii + [radii[-1] * 0.68, 0.004]
    tube(mb, path, radii, ["M_jacket"] * 14, W.torso, 10, hint=UP, ry_scale=0.8, cap0="M_jacket", cap1="M_jacket")
    hb = Vector((0, 0.128, nb - 0.085))
    ellipsoid(mb, hb, (Vector((1, 0, 0)), Vector((0, 1, 0.12)).normalized(), Vector((0, -0.12, 1)).normalized()),
              (0.115, 0.030, 0.095), "M_jacket", W.torso, 12, 7)
    objs.append(finish(mb, rig, P))

    # backpack: rounded box on the back + two straps over the shoulders
    mb = MB(P["obj"] + "_part_backpack")
    chestw = Weights.rigid("chest")
    rings, centers = [], []
    for (z, rx, d) in [(1.040, 0.115, 0.050), (1.060, 0.135, 0.070), (1.200, 0.140, 0.078), (1.350, 0.132, 0.072),
                       (1.400, 0.110, 0.055), (1.415, 0.080, 0.030)]:
        c = Vector((0, 0.108 + d, z))
        rings.append(ring(c, Vector((1, 0, 0)), Vector((0, 1, 0)), rx, d, d, 3.2, 16))
        centers.append(c)
    loft(mb, rings, centers, ["M_accent"] * 5, chestw, cap0="M_accent", cap1="M_accent")
    for sx in (1.0, -1.0):
        sp = [Vector((sx * 0.085, 0.135, 1.385)), Vector((sx * 0.100, 0.085, 1.455)), Vector((sx * 0.105, 0.0, 1.478)),
              Vector((sx * 0.112, -0.085, 1.450)), Vector((sx * 0.120, -0.135, 1.340)), Vector((sx * 0.135, -0.132, 1.220)),
              Vector((sx * 0.150, -0.112, 1.120))]
        rings, centers = [], []
        for i, p in enumerate(sp):
            d = (sp[min(i + 1, len(sp) - 1)] - sp[max(i - 1, 0)]).normalized()
            # strap lies on the body: its flat side faces away from the torso axis
            out = Vector((p.x * 0.3, p.y, 0.0))
            out = (out - d * out.dot(d)).normalized()
            wv = d.cross(out).normalized()
            rings.append([p + wv * 0.021 + out * 0.005, p - wv * 0.021 + out * 0.005, p - wv * 0.021 - out * 0.004, p + wv * 0.021 - out * 0.004])
            centers.append(p)
        loft(mb, rings, centers, ["M_gear"] * (len(sp) - 1), chestw, cap0="M_gear", cap1="M_gear", smooth=False)
    objs.append(finish(mb, rig, P))

    # scarf: thick ring around the neck + a tail hanging on the chest
    mb = MB(P["obj"] + "_part_scarf")
    path = []
    for i in range(16):
        a = 2 * math.pi * i / 16
        path.append(Vector((math.sin(a) * 0.080, -math.cos(a) * 0.074 + 0.008, nb + 0.035 - 0.012 * math.cos(a))))
    rings, centers = [], []
    for i, p in enumerate(path):
        d = (path[(i + 1) % 16] - path[(i - 1) % 16]).normalized()
        ax, ay = frame_for(d, UP)
        rings.append(ring(p, ax, ay, 0.030, 0.024, 0.024, 2.2, 8))
        centers.append(p)
    rings.append(rings[0])
    centers.append(centers[0])
    # closed loop: reuse loft over the 17 rings (last duplicates first; the seam is invisible under the tail)
    loft(mb, rings, centers, ["M_accent"] * 16, W.neck)
    tail = [Vector((0.035, -0.090, nb + 0.01)), Vector((0.045, -0.118, nb - 0.06)), Vector((0.050, -0.128, nb - 0.16)),
            Vector((0.052, -0.130, nb - 0.25))]
    rings, centers = [], []
    for p in tail:
        rings.append(ring(p, Vector((1, 0, 0)), Vector((0, 1, 0)), 0.034, 0.008, 0.008, 3.0, 8))
        centers.append(p)
    loft(mb, rings, centers, ["M_accent"] * 3, W.torso, cap0="M_accent", cap1="M_accent")
    objs.append(finish(mb, rig, P))
    return objs


# ───────────────────────────── the clerk ─────────────────────────────

def build_clerk():
    P = CLERK
    J = joints(P)
    rig = make_armature(P, J)
    W = Weights(P, J)
    mb = MB(P["obj"] + "_body")
    B = J["B"]
    nb = J["neck_base"]

    torso = [
        (1.030, 0.050, 0.045, 0.050, "M_trousers"),
        (1.060, 0.118, 0.070, 0.085, "M_trousers"),
        (1.100, 0.138, 0.080, 0.097, "M_trousers"),
        (1.122, 0.139, 0.080, 0.095, "M_uniform"),
        (1.122, 0.150, 0.091, 0.104, "M_uniform"),
        (1.170, 0.146, 0.090, 0.100, "M_uniform"),
        (1.270, 0.126, 0.086, 0.086, "M_uniform"),
        (1.380, 0.137, 0.096, 0.087, "M_uniform"),
        (1.500, 0.152, 0.103, 0.090, "M_uniform"),
        (1.600, 0.156, 0.093, 0.088, "M_uniform"),
        (1.655, 0.134, 0.076, 0.078, "M_uniform"),
        (1.692, 0.082, 0.058, 0.061, "M_uniform"),
        (nb + 0.003, 0.054, 0.047, 0.051, "M_uniform"),
    ]
    build_torso(mb, W, torso)
    tstart = (0, 0)
    mb.section("torso", tstart)

    for side in ("L", "R"):
        hip, knee = B[f"thigh_{side}"]
        ank = B[f"shin_{side}"][1]
        top = hip + Vector((0, 0, 0.07))
        pts = [top, hip, knee, ank]
        L0 = (hip - top).length
        L1 = (knee - hip).length
        st = [(0.0, 0.058, "M_trousers"), (L0, 0.074, "M_trousers"), (L0 + 0.12, 0.066, "M_trousers"),
              (L0 + 0.28, 0.056, "M_trousers"), (L0 + 0.42, 0.048, "M_trousers"), (L0 + L1, 0.046, "M_trousers"),
              (L0 + L1 + 0.10, 0.049, "M_trousers"), (L0 + L1 + 0.22, 0.045, "M_trousers"),
              (L0 + L1 + 0.36, 0.041, "M_trousers"), (L0 + L1 + 0.45, 0.044, "M_trousers"), (L0 + L1 + 0.485, 0.046, "M_trousers"),
              (L0 + L1 + 0.505, 0.047, "M_trousers")]
        build_limb(mb, W.leg(side), pts, st, 12, hint=Vector((1, 0, 0)), ry_scale=1.05)

    for side in ("L", "R"):
        sh = B[f"shoulder_{side}"][1]
        el = B[f"upperarm_{side}"][1]
        wr = B[f"forearm_{side}"][1]
        ins = sh + (sh - el).normalized() * 0.055
        pts = [ins, sh, el, wr]
        L1 = (el - sh).length
        L2 = (wr - el).length
        e0 = 0.055 + L1
        st = [(0.0, 0.042, "M_uniform"), (0.055, 0.051, "M_uniform"), (0.12, 0.047, "M_uniform"), (0.25, 0.042, "M_uniform"),
              (e0, 0.039, "M_uniform"), (e0 + 0.12, 0.038, "M_uniform"), (e0 + L2 - 0.045, 0.034, "M_uniform"),
              (e0 + L2 - 0.045, 0.031, "M_shirt"), (e0 + L2 - 0.010, 0.031, "M_shirt")]
        build_limb(mb, W.arm(side), pts, st, 12, hint=FWD, dome=True)

    grips = {}
    for side in ("L", "R"):
        grips[side] = build_long_hand(mb, J, side, 1.2 * 1.1714, "M_skin")

    prof = [(0.070, 0.024, 0.045, 0.005), (0.064, 0.034, 0.075, 0.001), (0.040, 0.040, 0.094, 0.0),
            (0.000, 0.042, 0.098, 0.0), (-0.050, 0.044, 0.068, 0.0), (-0.110, 0.046, 0.046, 0.0),
            (-0.150, 0.045, 0.040, 0.0), (-0.190, 0.038, 0.033, 0.001), (-0.220, 0.026, 0.026, 0.003),
            (-0.236, 0.012, 0.020, 0.005)]
    for side in ("L", "R"):
        build_shoe(mb, W, side, J, P, prof, "M_shoes")

    # shirt collar (the long thin neck is part of the head mesh, down into the collar)
    tube(mb, [Vector((0, 0.002, nb - 0.02)), Vector((0, 0.002, nb + 0.058))], [0.054, 0.050], ["M_shirt"],
         W.neck, 14, hint=Vector((1, 0, 0)), ry_scale=1.10, cap0="M_shirt")
    hc = Vector(P["head"]["c"])
    H = head_clerk()
    O = Vector(P["head_origin"])
    shape = ray_shape_world(H, hc, O)
    dirs, faces = sphere_dirs(20, 14)
    hairw = lambda p: norm_w(head_weights(W, O, p))  # noqa: E731
    hdirs, hfaces = sphere_dirs(*HAIR_DIRS)
    hair_shell(mb, shape, hc, hdirs, hfaces, 1.034, 0.0015, hair_line_of(H), "M_hair", hairw, band=0.14, edge_add=HAIR_EDGE,
               vol=H["hair"]["vol"], lump=H["hair"]["lump"])

    # uniform details on the torso front: shirt V, tie, brass buttons, name tag, cuff buttons
    fp = FrontProj(mb.bvh("torso"))
    vt, vb, vm = nb - 0.012, nb - 0.215, nb - 0.10
    xm = 0.050 * (vm - vb) / (vt - vb)
    decal_grid(mb, fp, [(-0.050, vt), (0.050, vt), (0.0, vb), (-xm, vm), (xm, vm), (0.0, vt)],
               [[0, 5, 2, 3], [5, 1, 4, 2]], "M_shirt", W.torso, 0.0015)
    decal_band(mb, fp, [(0.0, nb - 0.022), (0.0, nb - 0.05), (0.0, nb - 0.12), (0.0, nb - 0.205)],
               [0.020, 0.013, 0.017, 0.022], "M_trousers", W.torso, 0.0026)
    for i in range(4):
        button(mb, fp, 0.0, nb - 0.25 - i * 0.085, 0.0085, 0.0055, "M_brass", W.torso)
    decal_box(mb, fp, [(0.050, nb - 0.165), (0.112, nb - 0.165), (0.112, nb - 0.188), (0.050, nb - 0.188)],
              "M_brass", W.torso, 0.0015, 0.0025)
    obj = finish(mb, rig, P)

    rest = tri_count(obj)
    target = min(HEAD_TRI_CAP - EYE_TRIS, (BUDGET[P["obj"]] - rest - HEAD_TRI_MARGIN) // 2 - EYE_TRIS)
    normal, wrong, eye, _shape, st = build_realistic_head("clerk", P, W, rig, H, O, target, H["skin_rgb"], CLERK["mats"]["M_skin_wrong"][0], False)
    print(f"HEAD clerk target={target} {st}")
    return rig, P, J, [obj, normal, wrong], grips, eye


# ───────────────────────────── shared helpers for the wave-2 bodies ─────────────────────────────

def open_sheet(mb, rows, mat, wfn, axis_x=0.0, axis_y=0.0):
    """Quads between consecutive rows of points (no wrap); normals face away from the vertical axis at
    (axis_x, axis_y). The material is double-sided in the GLB, so the inside of an open garment renders too."""
    ids = [[mb.v(p, wfn(p)) for p in r] for r in rows]
    for i in range(len(rows) - 1):
        for j in range(len(rows[i]) - 1):
            a, b, c, d = ids[i][j], ids[i][j + 1], ids[i + 1][j + 1], ids[i + 1][j]
            zc = (rows[i][j].z + rows[i + 1][j].z) * 0.5
            mb.face([a, b, c, d], mat, Vector((axis_x, axis_y, zc)), True)
    return ids


def ring_loop(mb, path, tube_r, mat, wfn, m=6, hint=UP):
    """A closed tube along a closed path (seams, belts)."""
    n = len(path)
    rings, centers = [], []
    for i, p in enumerate(path):
        d = (path[(i + 1) % n] - path[(i - 1) % n]).normalized()
        ax, ay = frame_for(d, hint)
        rings.append(ring(p, ax, ay, tube_r, tube_r, tube_r, 2.0, m))
        centers.append(p)
    rings.append(rings[0])
    centers.append(centers[0])
    loft(mb, rings, centers, [mat] * n, wfn)


def ellipse_path(z, rx, yf, yb, n=24, cy=0.0, e=2.0):
    """horizontal loop at height z: x = rx sin a, y = front (-yf) .. back (+yb); a = 0 is the front"""
    out = []
    for k in range(n):
        a = 2 * math.pi * k / n
        s, c = math.sin(a), math.cos(a)
        out.append(Vector((rx * spow(s, e), cy - (yf if c >= 0 else yb) * spow(c, e), z)))
    return out


def decal_strip(mb, proj, z0, z1, xl, xr, mat, wfn, offset, nz=8, nx=4):
    """a grid between two boundary curves x = xl(z) .. xr(z), projected onto a surface (follows its curvature)"""
    pts, faces = [], []
    for i in range(nz + 1):
        z = z0 + (z1 - z0) * i / nz
        a, b = xl(z), xr(z)
        for j in range(nx + 1):
            pts.append((a + (b - a) * j / nx, z))
    for i in range(nz):
        for j in range(nx):
            k = i * (nx + 1) + j
            faces.append([k, k + 1, k + nx + 2, k + nx + 1])
    return decal_grid(mb, proj, pts, faces, mat, wfn, offset)


def station_at(stations, z):
    """interpolated (rx, yf, yb) of a torso station list at height z (clamped)"""
    st = sorted(stations, key=lambda s: s[0])
    if z <= st[0][0]:
        return st[0][1:4]
    for a, b in zip(st, st[1:]):
        if a[0] <= z <= b[0]:
            t = 0.0 if b[0] == a[0] else (z - a[0]) / (b[0] - a[0])
            return tuple(lerp(a[k], b[k], t) for k in (1, 2, 3))
    return st[-1][1:4]


def ellipse_radius(rx, yf, yb, phi):
    """distance from the axis to an ellipse (x half-axis rx, front yf, back yb) in direction phi (0 = front -Y)"""
    s, c = math.sin(phi), math.cos(phi)
    ry = yf if c >= 0 else yb
    return 1.0 / math.sqrt((s / rx) ** 2 + (c / ry) ** 2)


# ───────────────────────────── the Lady at the Pool ─────────────────────────────

def build_wet_hair(mb, P, J, shape, hc, torso, extra_r):
    """Long wet hair in clumps: each clump starts on the scalp and falls straight down from the widest part of
    the body under it (it never tucks back in), so a curtain hangs over the face and down the chest. Weights:
    head at the root, blending into the chest below the chin (a hanging head bends the hair, it does not swing
    it through the chest). extra_r(z, phi) -> extra body radius (collar, nose)."""
    H = P["head"]
    nb, hb = J["neck_base"], J["head_base"]
    chin = hc.z - H["rz_b"] * 0.85
    head_tab = {}

    def head_r(z, phi):
        key = round(phi, 4)
        tab = head_tab.get(key)
        if tab is None:
            tab = []
            for k in range(73):
                e = -math.pi / 2 + math.pi * k / 72
                d = Vector((math.cos(e) * math.sin(phi), -math.cos(e) * math.cos(phi), math.sin(e)))
                p = shape(d)
                tab.append((p.z, p.x * math.sin(phi) - p.y * math.cos(phi)))
            head_tab[key] = tab
        best = 0.0
        for (pz, r) in tab:
            if abs(pz - z) < 0.012:
                best = max(best, r)
        return best

    def body_r(z, phi):
        r = head_r(z, phi)
        if nb - 0.06 <= z <= hb + 0.05:
            r = max(r, 0.046)
        if z <= nb + 0.004:
            r = max(r, ellipse_radius(*station_at(torso, z), phi) * 1.06)
        return r + extra_r(z, phi)

    def wfn(p):
        t = smoothstep(chin, chin - 0.14, p.z)
        return mix_w({"head": 1.0}, {"chest": 1.0}, t) if t > 0 else {"head": 1.0}

    # (azimuth deg, root elevation deg, end z, width, thickness)
    clumps = []
    for i, a in enumerate((-36, -25, -14, -4, 6, 16, 27, 37)):            # the curtain over the face
        clumps.append((a, 62 - (i % 3) * 4, 1.22 + 0.035 * ((i * 7) % 3), 0.030, 0.008))
    for a in (-43, 43):                                                  # in front of the shoulders
        clumps.append((a, 50, 1.27, 0.030, 0.008))
    for a in (-62, 62, -78, 78):                                         # over the ears, ending above the collar
        clumps.append((a, 44, nb + 0.115, 0.030, 0.008))
    for i, a in enumerate(range(100, 261, 16)):                          # down the back
        clumps.append((a, 44 - (i % 2) * 8, 1.12 + 0.03 * (i % 3), 0.038, 0.009))
    n_ring = 6
    # back clumps fall BEHIND the shoulders: below the neck their azimuth turns toward the spine by back_bend
    # (else they slide out along the shoulder slope and splay like legs), lying on the body at that azimuth
    back_bend, bend_top, bend_low = 0.6, nb + 0.07, nb - 0.10

    def drape_r(z_top, z, phi_k):
        """the widest body radius at azimuth phi_k from z_top down to z (the hair drapes, then hangs)"""
        r, zz = 0.0, z_top
        while zz >= z - 0.012:
            r = max(r, body_r(zz, phi_k))
            zz -= 0.012
        return r + 0.010

    for ci, (az, el, zend, wdt, thk) in enumerate(clumps):
        phi = math.radians(az)
        u = Vector((math.sin(phi), -math.cos(phi), 0.0))
        tang = Vector((math.cos(phi), math.sin(phi), 0.0))
        e = math.radians(el)
        root = shape(Vector((math.cos(e) * u.x, math.cos(e) * u.y, math.sin(e))))
        r_root = root.x * u.x + root.y * u.y
        bend = back_bend if 90 < az < 270 else 0.0
        steps = 11
        pts, rr, frames = [], r_root, []
        for k in range(steps):
            t = k / (steps - 1)
            z = root.z + (zend - root.z) * t
            if bend > 0.0:
                phk = phi + (math.pi - phi) * bend * smoothstep(bend_top, bend_low, z)
                uk = Vector((math.sin(phk), -math.cos(phk), 0.0))
                tk = Vector((math.cos(phk), math.sin(phk), 0.0))
                rk = max(r_root, drape_r(root.z, z, phk))
            else:
                # the widest body radius between the root and here (the hair drapes, then hangs)
                for zz in (z + 0.012, z, z - 0.012):
                    rr = max(rr, body_r(zz, phi) + 0.010)
                uk, tk, rk = u, tang, rr
            wob = 0.004 * math.sin(ci * 1.7 + t * 5.0) * t
            pts.append(Vector((0, 0, z)) + uk * rk + tk * wob)
            frames.append((uk, tk))
        pts[0] = root - u * 0.004 + Vector((0, 0, 0.0))
        rings, centers = [], []
        for k, p in enumerate(pts):
            t = k / (steps - 1)
            w = wdt * (0.55 + 0.45 * smoothstep(0.0, 0.15, t)) * (1.0 - 0.5 * t ** 1.6)
            th = thk * (1.0 - 0.5 * t)
            uk, tk = frames[k]
            rings.append(ring(p, tk, uk, w * 0.5, th * 0.5, th * 0.5, 2.0, n_ring))
            centers.append(p)
        loft(mb, rings, centers, ["M_hair"] * (steps - 1), wfn, cap0="M_hair", cap1="M_hair")


def build_lady():
    P = LADY
    J = joints(P)
    rig = make_armature(P, J)
    W = Weights(P, J)
    mb = MB(P["obj"] + "_body")
    B = J["B"]
    nb = J["neck_base"]

    torso = [
        (0.835, 0.050, 0.045, 0.055, "M_swim"),
        (0.865, 0.132, 0.078, 0.098, "M_swim"),
        (0.905, 0.157, 0.090, 0.112, "M_swim"),
        (0.960, 0.147, 0.086, 0.100, "M_swim"),
        (0.995, 0.140, 0.083, 0.094, "M_robe"),
        (0.995, 0.150, 0.093, 0.104, "M_robe"),
        (1.050, 0.146, 0.092, 0.100, "M_robe"),
        (1.140, 0.152, 0.104, 0.098, "M_robe"),
        (1.220, 0.160, 0.116, 0.098, "M_robe"),
        (1.290, 0.165, 0.110, 0.096, "M_robe"),
        (1.345, 0.163, 0.094, 0.092, "M_robe"),
        (1.385, 0.118, 0.074, 0.078, "M_robe"),
        (nb + 0.003, 0.060, 0.052, 0.056, "M_robe"),
    ]
    build_torso(mb, W, torso)
    mb.section("torso", (0, 0))

    # robe front: a V opening (skin above the swimsuit's neckline, the swimsuit below) and raised lapels
    fp = FrontProj(mb.bvh("torso"))
    zt, zb, zn = nb - 0.014, 1.030, 1.262
    xw = lambda z: 0.004 + 0.050 * (z - zb) / (zt - zb)  # noqa: E731
    decal_strip(mb, fp, zn, zt, lambda z: -xw(z), xw, "M_skin", W.torso, 0.0016, nz=6, nx=4)
    decal_strip(mb, fp, zb, zn, lambda z: -xw(z), xw, "M_swim", W.torso, 0.0016, nz=8, nx=3)
    for sx in (1.0, -1.0):
        decal_band(mb, fp, [(sx * (xw(zt) + 0.006), zt), (sx * (xw(zb) + 0.006), zb)], [0.020, 0.012],
                   "M_robe_dark", W.torso, 0.0035)
    # belt + knot + tails
    belt = ellipse_path(1.010, 0.154, 0.097, 0.107, n=28, e=2.4)
    ring_loop(mb, belt, 0.010, "M_robe_dark", W.torso)
    kc = Vector((0.050, -0.104, 1.004))
    ellipsoid(mb, kc, (Vector((1, 0, 0)), Vector((0, 1, 0)), Vector((0, 0, 1))), (0.024, 0.014, 0.018), "M_robe_dark",
              W.torso, 10, 6)
    for k, (dx, zend) in enumerate(((0.030, 0.80), (0.064, 0.84))):
        tail = [kc + Vector((dx - 0.05, -0.004, -0.01)), Vector((dx + 0.004, -0.118 - 0.004 * k, 0.93)),
                Vector((dx + 0.008, -0.128 - 0.004 * k, zend))]
        rings, centers = [], []
        for p in tail:
            rings.append(ring(p, Vector((1, 0, 0)), Vector((0, 1, 0)), 0.016, 0.004, 0.004, 2.6, 8))
            centers.append(p)
        loft(mb, rings, centers, ["M_robe_dark"] * 2, W.torso, cap0="M_robe_dark", cap1="M_robe_dark")

    # robe skirt: hangs open at the front below the belt; the flaps follow the thighs toward the hem
    sk = [(1.004, 0.156, 0.099, 0.110, 0.03), (0.940, 0.176, 0.110, 0.128, 0.07), (0.870, 0.190, 0.120, 0.140, 0.12),
          (0.780, 0.198, 0.130, 0.146, 0.18), (0.680, 0.205, 0.140, 0.150, 0.24), (0.600, 0.210, 0.146, 0.153, 0.28),
          (0.535, 0.214, 0.151, 0.155, 0.31)]
    z_top, z_hem = sk[0][0], sk[-1][0]

    def skirt_w(p):
        h = smoothstep(z_top - 0.02, z_hem + 0.10, p.z)
        rx = station_at([(s[0], s[1], s[2], s[3]) for s in sk], p.z)[0]
        f = max(-1.0, min(1.0, p.x / (0.55 * rx)))
        wl, wr = h * 0.85 * (0.5 + 0.5 * f), h * 0.85 * (0.5 - 0.5 * f)
        w = {"pelvis": max(0.0, 1.0 - wl - wr)}
        if wl > 0:
            w["thigh_L"] = wl
        if wr > 0:
            w["thigh_R"] = wr
        return w
    rows = []
    ncol = 26
    for (z, rx, yf, yb, gap) in sk:
        row = []
        for j in range(ncol + 1):
            a = gap + (2 * math.pi - 2 * gap) * j / ncol
            s, c = math.sin(a), math.cos(a)
            row.append(Vector((rx * s, -(yf if c >= 0 else yb) * c, z)))
        rows.append(row)
    open_sheet(mb, rows, "M_robe", skirt_w)

    # bare legs
    for side in ("L", "R"):
        hip, knee = B[f"thigh_{side}"]
        ank = B[f"shin_{side}"][1]
        top = hip + Vector((0, 0, 0.07))
        pts = [top, hip, knee, ank]
        L0 = (hip - top).length
        L1 = (knee - hip).length
        L2 = (ank - knee).length
        st = [(0.0, 0.064, "M_swim"), (L0, 0.078, "M_skin"), (L0 + 0.10, 0.069, "M_skin"),
              (L0 + 0.22, 0.058, "M_skin"), (L0 + 0.33, 0.048, "M_skin"), (L0 + L1, 0.043, "M_skin"),
              (L0 + L1 + 0.08, 0.049, "M_skin"), (L0 + L1 + 0.18, 0.044, "M_skin"),
              (L0 + L1 + 0.30, 0.033, "M_skin"), (L0 + L1 + L2 - 0.03, 0.029, "M_skin"), (L0 + L1 + L2, 0.029, "M_skin")]
        build_limb(mb, W.leg(side), pts, st, 12, hint=Vector((1, 0, 0)), ry_scale=1.06)

    # arms: wide three-quarter robe sleeves, bare forearms
    for side in ("L", "R"):
        sh = B[f"shoulder_{side}"][1]
        el = B[f"upperarm_{side}"][1]
        wr = B[f"forearm_{side}"][1]
        ins = sh + (sh - el).normalized() * 0.05
        pts = [ins, sh, el, wr]
        L1 = (el - sh).length
        L2 = (wr - el).length
        e0 = 0.05 + L1
        st = [(0.0, 0.046, "M_robe"), (0.05, 0.060, "M_robe"), (0.12, 0.058, "M_robe"), (0.22, 0.055, "M_robe"),
              (e0, 0.056, "M_robe"), (e0 + 0.07, 0.061, "M_robe"), (e0 + 0.07, 0.030, "M_skin"),
              (e0 + 0.14, 0.030, "M_skin"), (e0 + L2 - 0.03, 0.024, "M_skin"), (e0 + L2, 0.023, "M_skin")]
        build_limb(mb, W.arm(side), pts, st, 12, hint=FWD, dome=True)

    grips = {}
    for side in ("L", "R"):
        grips[side] = build_hand(mb, J, side, 0.95, "M_skin")

    # bare feet (soles at z = 0)
    prof = [(0.058, 0.019, 0.040, 0.007), (0.052, 0.029, 0.062, 0.002), (0.032, 0.033, 0.076, 0.0),
            (0.000, 0.033, 0.079, 0.0), (-0.040, 0.035, 0.060, 0.0), (-0.085, 0.039, 0.043, 0.0),
            (-0.115, 0.040, 0.034, 0.0), (-0.142, 0.036, 0.027, 0.001), (-0.160, 0.027, 0.021, 0.003),
            (-0.172, 0.014, 0.015, 0.005)]
    for side in ("L", "R"):
        build_shoe(mb, W, side, J, P, prof, "M_skin")

    # neck + the robe's rolled shawl collar
    tube(mb, [Vector((0, 0.008, nb - 0.05)), Vector((0, 0.008, nb + 0.05)), Vector((0, 0.004, J["head_base"] + 0.04))],
         [0.041, 0.038, 0.037], ["M_skin", "M_skin"], W.neck, 12, hint=Vector((1, 0, 0)), ry_scale=1.08)
    path = []
    for i in range(13):
        a = math.radians(-128 + 256 * i / 12)
        path.append(Vector((math.sin(a) * 0.080, math.cos(a) * 0.070 + 0.008, nb - 0.004 - 0.050 * max(0.0, -math.cos(a)))))
    radii = [0.012 + 0.010 * max(0.0, math.cos(math.radians(-128 + 256 * i / 12))) for i in range(13)]
    tube(mb, path, radii, ["M_robe"] * 12, W.torso, 10, hint=UP, ry_scale=0.8, cap0="M_robe", cap1="M_robe")

    shape, hc, dirs, faces = build_head(mb, P, "M_skin")
    build_ears(mb, P, "M_skin", 0.95)
    headw = Weights.rigid("head")
    shell(mb, shape, hc, dirs, faces, 1.03, 0.002, hairline(0.42, 0.02, -0.60), "M_hair", headw)
    proj = CylProj(mb.bvh("head"), hc, 0.076)
    ev = -0.012
    # the face behind the hair: sunken dark eyes, a thin grey mouth
    for sx in (1.0, -1.0):
        decal_ellipse(mb, proj, sx * 0.029, ev, 0.0135, 0.0095, "M_eye", headw, 0.0014, seg=12, rings_n=2, rot=sx * 0.12)
    nose(mb, proj, 0.0, ev - 0.014, 0.8, "M_skin", headw)
    decal_band(mb, proj, [(-0.022, -0.060), (0.0, -0.064), (0.022, -0.060)], [0.0020, 0.0030, 0.0020], "M_mouth", headw, 0.0012)

    def extra(z, phi):
        e = 0.0
        if abs(z - (nb + 0.0)) < 0.05:
            e = max(e, 0.030)                       # the collar roll
        if abs(phi) < math.radians(25) and hc.z - 0.07 < z < hc.z + 0.02:
            e = max(e, 0.020)                       # the nose
        return e
    build_wet_hair(mb, P, J, shape, hc, [(s[0], s[1], s[2], s[3]) for s in torso], extra)

    obj = finish(mb, rig, P)
    eye = (proj.hit(0.029, ev)[0] + proj.hit(-0.029, ev)[0]) * 0.5
    return rig, P, J, [obj], grips, eye


# ───────────────────────────── the Mannequins ─────────────────────────────

def build_mannequin():
    P = MANNEQUIN
    J = joints(P)
    rig = make_armature(P, J)
    W = Weights(P, J)
    mb = MB(P["obj"] + "_body")
    B = J["B"]
    nb = J["neck_base"]
    torso = [
        (0.955, 0.050, 0.045, 0.055, "M_plastic"),
        (0.985, 0.128, 0.074, 0.094, "M_plastic"),
        (1.030, 0.152, 0.086, 0.106, "M_plastic"),
        (1.090, 0.140, 0.080, 0.094, "M_plastic"),
        (1.150, 0.128, 0.077, 0.084, "M_plastic"),
        (1.250, 0.138, 0.090, 0.084, "M_plastic"),
        (1.350, 0.155, 0.104, 0.087, "M_plastic"),
        (1.440, 0.166, 0.097, 0.089, "M_plastic"),
        (1.500, 0.162, 0.084, 0.084, "M_plastic"),
        (1.535, 0.118, 0.066, 0.070, "M_plastic"),
        (nb + 0.003, 0.050, 0.046, 0.048, "M_plastic"),
    ]
    build_torso(mb, W, torso)
    mb.section("torso", (0, 0))
    # waist seam (where the torso comes apart)
    zw = 1.120
    rx, yf, yb = station_at(torso, zw)
    ring_loop(mb, ellipse_path(zw, rx * 1.012, yf * 1.015, yb * 1.015, n=28, e=2.6), 0.0032, "M_seam", W.torso)

    for side in ("L", "R"):
        hip, knee = B[f"thigh_{side}"]
        ank = B[f"shin_{side}"][1]
        top = hip + Vector((0, 0, 0.07))
        pts = [top, hip, knee, ank]
        L0 = (hip - top).length
        L1 = (knee - hip).length
        L2 = (ank - knee).length
        st = [(0.0, 0.066, "M_plastic"), (L0, 0.079, "M_plastic"), (L0 + 0.12, 0.070, "M_plastic"),
              (L0 + 0.28, 0.057, "M_plastic"), (L0 + L1 - 0.04, 0.047, "M_plastic"), (L0 + L1, 0.046, "M_plastic"),
              (L0 + L1 + 0.09, 0.051, "M_plastic"), (L0 + L1 + 0.22, 0.044, "M_plastic"),
              (L0 + L1 + 0.36, 0.032, "M_plastic"), (L0 + L1 + L2 - 0.02, 0.031, "M_plastic"), (L0 + L1 + L2, 0.031, "M_plastic")]
        build_limb(mb, W.leg(side), pts, st, 12, hint=Vector((1, 0, 0)), ry_scale=1.05)

    for side in ("L", "R"):
        sh = B[f"shoulder_{side}"][1]
        el = B[f"upperarm_{side}"][1]
        wr = B[f"forearm_{side}"][1]
        ins = sh + (sh - el).normalized() * 0.05
        pts = [ins, sh, el, wr]
        L1 = (el - sh).length
        L2 = (wr - el).length
        e0 = 0.05 + L1
        st = [(0.0, 0.040, "M_plastic"), (0.05, 0.048, "M_plastic"), (0.14, 0.044, "M_plastic"), (0.26, 0.039, "M_plastic"),
              (e0, 0.034, "M_plastic"), (e0 + 0.10, 0.035, "M_plastic"), (e0 + L2 - 0.02, 0.025, "M_plastic"),
              (e0 + L2, 0.024, "M_plastic")]
        build_limb(mb, W.arm(side), pts, st, 12, hint=FWD, dome=True)
        # seams: upper arm (detachable arm) and wrist
        for dist, r, wfn_bone in ((0.10, 0.0465, None), (e0 + L2 - 0.012, 0.0258, None)):
            d = (el - sh).normalized() if dist < e0 else (wr - el).normalized()
            c = sh + (el - sh).normalized() * (dist - 0.05) if dist < e0 else el + d * (dist - e0)
            ax, ay = frame_for(d, FWD)
            loop = [c + ax * (r * math.cos(2 * math.pi * k / 20)) + ay * (r * math.sin(2 * math.pi * k / 20)) for k in range(20)]
            ring_loop(mb, loop, 0.0026, "M_seam", W.arm(side), m=5, hint=d)

    grips = {}
    for side in ("L", "R"):
        grips[side] = build_hand(mb, J, side, 1.0, "M_plastic")

    prof = [(0.060, 0.020, 0.042, 0.007), (0.054, 0.031, 0.066, 0.002), (0.034, 0.035, 0.080, 0.0),
            (0.000, 0.035, 0.084, 0.0), (-0.045, 0.037, 0.064, 0.0), (-0.092, 0.041, 0.046, 0.0),
            (-0.124, 0.042, 0.036, 0.0), (-0.154, 0.038, 0.028, 0.001), (-0.173, 0.028, 0.022, 0.003),
            (-0.186, 0.015, 0.016, 0.005)]
    for side in ("L", "R"):
        build_shoe(mb, W, side, J, P, prof, "M_plastic")

    tube(mb, [Vector((0, 0.006, nb - 0.05)), Vector((0, 0.006, nb + 0.05)), Vector((0, 0.003, J["head_base"] + 0.05))],
         [0.042, 0.039, 0.037], ["M_plastic", "M_plastic"], W.neck, 12, hint=Vector((1, 0, 0)), ry_scale=1.06)
    ring_loop(mb, ellipse_path(nb + 0.020, 0.0405, 0.0432, 0.0432, n=20, cy=0.006), 0.0026, "M_seam", W.neck, m=5)
    shape, hc, dirs, faces = build_head(mb, P, "M_plastic")
    proj = CylProj(mb.bvh("head"), hc, 0.075)
    obj = finish(mb, rig, P)
    eye = (proj.hit(0.03, -0.01)[0] + proj.hit(-0.03, -0.01)[0]) * 0.5
    return rig, P, J, [obj], grips, eye


# ───────────────────────────── first-person arms ─────────────────────────────

def G(x, y, z):
    """grip space (three axes: x = item left, y = up, z = item forward) -> Blender (glTF export maps it back)"""
    return Vector((x, -z, y))


def build_fp_arm(side):
    """One forearm + hand around its held item, in grip space (ANCHOR_grip_<item> of held.glb at the origin).
    R: a fist around the flashlight barrel (thumb over the top, fingers curled under). L: palm flat on the
    camcorder's left side, fingers forward along it, thumb on top. The forearm leaves down and back toward the
    camera, out of the bottom of the view."""
    F = FP_ARMS
    mb = MB(f"{F['obj'].replace('arms', 'arm')}_{side}")
    w0 = lambda p: {"root": 1.0}  # noqa: E731 (static mesh: weights are unused)
    if side == "R":
        rb = F["barrel_r"]
        # fingers: arcs around the barrel axis (z) under it, index at the front
        for z, rf, a0 in ((0.027, 0.0085, 112), (0.008, 0.0092, 108), (-0.012, 0.0088, 110), (-0.031, 0.0076, 116)):
            rc = rb + rf + 0.0012
            pts, radii = [], []
            for k in range(8):
                a = math.radians(a0 + 182 * k / 7)
                rk = rc + (0.006 if k == 0 else 0.0)
                pts.append(G(-rk * math.sin(a), rk * math.cos(a), z))
                radii.append(rf * (1.08 if k < 3 else 1.0 - 0.18 * (k - 2) / 5))
            tube(mb, pts, radii, ["M_skin"] * 7, w0, 8, hint=G(0, 0, 1), cap0="M_skin", cap1="M_skin")
        # back of the hand: from the knuckle row (right of the barrel, a little low) back and down to the wrist
        kc = G(-(rb + 0.021), -0.012, -0.002)
        wr = G(-(rb + 0.045), -0.054, -0.050)
        d = (kc - wr).normalized()
        across = G(0, 0, 1) - d * G(0, 0, 1).dot(d)
        across.normalize()
        thick = d.cross(across).normalized()
        rings, centers = [], []
        for t, hw, ht in ((0.0, 0.027, 0.020), (0.35, 0.033, 0.019), (0.75, 0.040, 0.016), (1.0, 0.039, 0.013), (1.07, 0.033, 0.011)):
            c = wr.lerp(kc, t)
            rings.append(ring(c, across, thick, hw, ht, ht, 2.6, 12))
            centers.append(c)
        loft(mb, rings, centers, ["M_skin"] * 4, w0, cap0="M_skin", cap1="M_skin")
        # thumb over the top of the barrel
        tp = [G(-(rb + 0.018), -0.004, -0.034), G(-(rb + 0.008), rb + 0.006, -0.020), G(-0.006, rb + 0.0095, -0.004),
              G(0.007, rb + 0.0065, 0.010)]
        tube(mb, tp, [0.0125, 0.011, 0.0095, 0.0080], ["M_skin"] * 3, w0, 8, hint=G(0, 1, 0), cap0="M_skin", cap1="M_skin")
        wrist = wr
    else:
        s, bot = F["cam_side"], F["cam_bottom"]
        # support grip: the palm under the camcorder's left half, fingers curling up its left side, the thumb
        # lying forward under the right half
        pc = G(s - 0.024, bot - 0.012, -0.006)
        rings, centers = [], []
        for z, hx, hy in ((-0.056, 0.022, 0.014), (-0.040, 0.030, 0.013), (-0.006, 0.033, 0.012), (0.024, 0.031, 0.011), (0.038, 0.026, 0.009)):
            c = pc + G(0, 0, z + 0.006)
            rings.append(ring(c, G(1, 0, 0), G(0, 1, 0), hx, hy, hy, 2.8, 12))
            centers.append(c)
        loft(mb, rings, centers, ["M_skin"] * 4, w0, cap0="M_skin", cap1="M_skin")
        for z, rf in ((0.030, 0.0084), (0.011, 0.0090), (-0.008, 0.0087), (-0.026, 0.0076)):
            fp = [G(s - 0.004, bot - 0.012, z), G(s + 0.008, bot - 0.008, z), G(s + rf + 0.0015, bot + 0.008, z),
                  G(s + rf + 0.0012, bot + 0.030, z + 0.002), G(s + rf, bot + 0.046, z + 0.004)]
            tube(mb, fp, [rf, rf, rf * 0.97, rf * 0.9, rf * 0.8], ["M_skin"] * 4, w0, 8, hint=G(0, 0, 1), cap0="M_skin", cap1="M_skin")
        tp = [G(s - 0.046, bot - 0.012, -0.026), G(s - 0.054, bot - 0.0105, 0.000), G(s - 0.056, bot - 0.0095, 0.024)]
        tube(mb, tp, [0.0115, 0.0100, 0.0085], ["M_skin"] * 2, w0, 8, hint=G(0, 1, 0), cap0="M_skin", cap1="M_skin")
        wrist = G(s - 0.014, bot - 0.024, -0.060)
    # forearm: wrist (skin) -> cuff (accent) -> sleeve (jacket)
    fd = Vector(F["forearm_dir_" + side])
    fdir = G(fd.x, fd.y, fd.z).normalized()
    L = F["forearm_len"]
    pts = [wrist + fdir * t for t in (-0.012, 0.0, 0.035, 0.050, 0.050, 0.085, 0.20, L)]
    radii = [0.022, 0.026, 0.028, 0.029, 0.040, 0.043, 0.049, 0.053]
    mats = ["M_skin", "M_skin", "M_skin", "M_accent", "M_accent", "M_jacket", "M_jacket"]
    tube(mb, pts, radii, mats, w0, 14, hint=G(0, 1, 0), cap0="M_skin", cap1="M_jacket")
    return mb, wrist + fdir * L


def finish_static(mb, mats, parent=None, origin=Vector()):
    """A plain (unskinned) mesh object; vertices are stored relative to `origin`, which becomes its location."""
    me = bpy.data.meshes.new(mb.name)
    me.from_pydata([tuple(c - origin) for c in mb.co], [], mb.faces)
    used = []
    for m in mb.fm:
        if m not in used:
            used.append(m)
    for m in used:
        me.materials.append(material(m, mats[m]))
    me.polygons.foreach_set("material_index", [used.index(m) for m in mb.fm])
    me.polygons.foreach_set("use_smooth", [bool(s) for s in mb.fs])
    me.validate()
    me.update()
    ob = bpy.data.objects.new(mb.name, me)
    bpy.context.scene.collection.objects.link(ob)
    if parent is not None:
        ob.parent = parent
    ob.location = origin
    ob["tris"] = mb.tris()
    return ob


def build_fp_arms():
    """CHR_fp_arms (empty) > CHR_fp_arm_<R|L> (mesh, origin at the forearm's far end) > ANCHOR_fp_hand_<R|L>
    (empty at the grip: identity rotation, so its frame is the held item's: +Z three = item forward)."""
    F = FP_ARMS
    root = bpy.data.objects.new(F["obj"], None)
    bpy.context.scene.collection.objects.link(root)
    arms, anchors = [], []
    for side, offx in (("R", -0.30), ("L", 0.30)):
        mb, far = build_fp_arm(side)
        # place each arm beside the other in the file (the runtime re-roots it at its anchor)
        shift = Vector((offx, 0.0, 1.2))
        ob = finish_static(mb, F["mats"], root, origin=far)
        ob.location = far + shift
        anc = bpy.data.objects.new(f"ANCHOR_fp_hand_{side}", None)
        bpy.context.scene.collection.objects.link(anc)
        anc.parent = ob
        anc.location = -far            # the grip (grip-space origin) in the arm's local space
        anc.empty_display_size = 0.03
        arms.append(ob)
        anchors.append(anc)
    return root, arms, anchors


# ───────────────────────────── materials, objects, checks ─────────────────────────────

MATS = {}


def material(name, spec):
    key = name + spec[0]
    if key in MATS:
        return MATS[key]
    m = bpy.data.materials.new(name)
    col = srgb(spec[0]) + [1.0]
    m.diffuse_color = col
    bsdf = m.node_tree.nodes.get("Principled BSDF")
    bsdf.inputs["Base Color"].default_value = col
    bsdf.inputs["Roughness"].default_value = spec[1]
    bsdf.inputs["Metallic"].default_value = spec[2]
    MATS[key] = m
    return m


def finish(mb, rig, P):
    me = bpy.data.meshes.new(mb.name)
    me.from_pydata([tuple(c) for c in mb.co], [], mb.faces)
    used = []
    for m in mb.fm:
        if m not in used:
            used.append(m)
    for m in used:
        me.materials.append(material(m, P["mats"][m]))
    me.polygons.foreach_set("material_index", [used.index(m) for m in mb.fm])
    me.polygons.foreach_set("use_smooth", [bool(s) for s in mb.fs])
    me.validate()
    me.update()
    ob = bpy.data.objects.new(mb.name, me)
    bpy.context.scene.collection.objects.link(ob)
    ob.parent = rig
    mod = ob.modifiers.new("Armature", "ARMATURE")
    mod.object = rig
    groups = {name: ob.vertex_groups.new(name=name) for name in BONES}
    for i, w in enumerate(mb.w):
        for b, val in w.items():
            groups[b].add([i], val, "REPLACE")
    if len(me.vertices) != len(mb.co):
        raise RuntimeError(f"{mb.name}: validate() changed the vertex count {len(mb.co)} -> {len(me.vertices)}")
    ob["tris"] = mb.tris()
    return ob


def tri_count(ob):
    me = ob.data
    me.calc_loop_triangles()
    return len(me.loop_triangles)


def check_character(rig, objs, P, J):
    names = sorted(b.name for b in rig.data.bones)
    if names != sorted(BONES):
        raise RuntimeError(f"{P['obj']}: bones {names}")
    tris = sum(tri_count(o) for o in objs)
    zmin, zmax = 1e9, -1e9
    bad_sum, unweighted, nverts = 0, 0, 0
    for o in objs:
        gi = {g.index: g.name for g in o.vertex_groups}
        for v in o.data.vertices:
            nverts += 1
            co = o.matrix_world @ v.co
            zmin, zmax = min(zmin, co.z), max(zmax, co.z)
            s = sum(g.weight for g in v.groups if gi[g.group] in BONES)
            if len(v.groups) == 0:
                unweighted += 1
            elif abs(s - 1.0) > 0.002:
                bad_sum += 1
    top = rig.data.bones["head"].tail_local.z
    print(f"CHECK {P['obj']}: bones=22 skeletonTop={top:.4f} tris={tris} verts={nverts} meshZ=[{zmin:.4f},{zmax:.4f}] "
          f"weightSumOff={bad_sum} unweighted={unweighted}")
    for o in objs:
        print(f"  {o.name}: tris={tri_count(o)} mats={[m.name for m in o.data.materials]}")
    return dict(tris=tris, zmin=zmin, zmax=zmax, bad=bad_sum + unweighted, top=top)


def autoweights_probe(rig, body):
    """Does ARMATURE_AUTO work headless on this geometry? Run it on a copy without groups and report."""
    me = body.data.copy()
    ob = bpy.data.objects.new("PROBE_auto", me)
    bpy.context.scene.collection.objects.link(ob)
    for o in bpy.context.scene.objects:
        o.select_set(False)
    ob.select_set(True)
    rig.select_set(True)
    bpy.context.view_layer.objects.active = rig
    try:
        res = bpy.ops.object.parent_set(type="ARMATURE_AUTO")
    except Exception as ex:  # noqa: BLE001
        res = f"EXC {ex}"
    zero = sum(1 for v in ob.data.vertices if sum(g.weight for g in v.groups) < 1e-4)
    hand_on_head = 0
    gi = {g.index: g.name for g in ob.vertex_groups}
    for v in ob.data.vertices:
        if v.co.z > rig.data.bones["head"].head_local.z + 0.02:
            for g in v.groups:
                if gi[g.group] != "head" and g.weight > 0.2:
                    hand_on_head += 1
                    break
    print(f"AUTOWEIGHTS probe: result={res} groups={len(ob.vertex_groups)} verts={len(ob.data.vertices)} "
          f"zeroWeight={zero} headVertsWithOtherBones>0.2={hand_on_head}")
    bpy.data.objects.remove(ob)


def render_preview(outdir, chars, fp_root):
    """Eevee previews: lineup (front, side, 3/4, back), a close-up of every face variant and head, and the first-
    person arms holding the real held.glb items placed on their anchors (imported here, removed afterwards)."""
    os.makedirs(outdir, exist_ok=True)
    sc = bpy.context.scene
    sc.render.engine = "BLENDER_EEVEE"
    sc.render.resolution_x, sc.render.resolution_y = 1600, 900
    sc.render.film_transparent = False
    if sc.world is None:
        sc.world = bpy.data.worlds.new("W")
    bg = sc.world.node_tree.nodes.get("Background") if sc.world.node_tree else None
    if bg:
        bg.inputs[0].default_value = (0.18, 0.18, 0.2, 1)
        bg.inputs[1].default_value = 0.6
    cam = bpy.data.objects.new("PCAM", bpy.data.cameras.new("PCAM"))
    cam.data.lens = 50
    sc.collection.objects.link(cam)
    key = bpy.data.objects.new("PKEY", bpy.data.lights.new("PKEY", "SUN"))
    key.data.energy = 3.0
    key.rotation_euler = (math.radians(50), 0, math.radians(-35))
    sc.collection.objects.link(key)
    sc.camera = cam

    def shot(name, loc, tgt, lens):
        cam.data.lens = lens
        cam.location = Vector(loc)
        cam.rotation_euler = (Vector(tgt) - cam.location).to_track_quat("-Z", "Y").to_euler()
        sc.render.filepath = os.path.join(outdir, name)
        bpy.ops.render.render(write_still=True)

    n = len(chars)
    gap = 0.8
    xs = [(i - (n - 1) / 2) * gap for i in range(n)]
    for (rig, _P), x in zip(chars, xs):
        rig.location.x = x
    fp_root.hide_render = True
    for o in fp_root.children_recursive:
        o.hide_render = True
    views = {"front": (0, -7.5, 1.15), "side": (7.5, 0, 1.15), "threequarter": (-5.0, -5.8, 1.6), "back": (0, 7.5, 1.2)}
    for name, loc in views.items():
        shot(f"preview_{name}.png", loc, (0, 0, 1.0), 50)
    # every face variant, and the heads of the bodies without face meshes
    sc.render.resolution_x, sc.render.resolution_y = 900, 900
    for (rig, P), x in zip(chars, xs):
        hc = Vector(P["head"]["c"]) + Vector((x, 0, 0))
        loc = hc + Vector((-0.22, -0.62, 0.04))
        faces = [o for o in rig.children if "_face_" in o.name]
        if not faces:
            shot(f"preview_head_{P['key']}.png", loc, hc - Vector((0, 0, 0.03)), 85)
            shot(f"preview_head_{P['key']}_front.png", hc + Vector((0.0, -0.75, -0.02)), hc - Vector((0, 0, 0.06)), 70)
            continue
        for show in faces:
            for o in faces:
                o.hide_render = o is not show
            label = show.name.split("_face_")[1]
            shot(f"preview_face_{P['key']}_{label}.png", loc, hc - Vector((0, 0, 0.02)), 85)
            shot(f"preview_face_{P['key']}_{label}_front.png", hc + Vector((0.0, -0.70, -0.01)), hc - Vector((0, 0, 0.025)), 85)
        for o in faces:
            o.hide_render = False
    for rig, _P in chars:
        rig.location.x = 0
    # first-person arms with the real held items
    for o in [fp_root] + list(fp_root.children_recursive):
        o.hide_render = False
    for rig, _P in chars:
        rig.hide_render = True
        for o in rig.children:
            o.hide_render = True
    held = os.path.join(REPO, "public", "assets", "models", "held.glb")
    imported = []
    if os.path.exists(held):
        before = set(bpy.data.objects)
        bpy.ops.import_scene.gltf(filepath=held)
        imported = [o for o in bpy.data.objects if o not in before]
        bpy.context.view_layer.update()
        for item, grip, side in (("HELD_flashlight", "ANCHOR_grip_flashlight", "R"), ("HELD_camcorder", "ANCHOR_grip_camcorder", "L")):
            it = bpy.data.objects.get(item)
            gp = bpy.data.objects.get(grip)
            an = bpy.data.objects.get(f"ANCHOR_fp_hand_{side}")
            if it and gp and an:
                rel = it.matrix_world.inverted() @ gp.matrix_world
                it.matrix_world = an.matrix_world @ rel.inverted()
        bpy.context.view_layer.update()
    else:
        print(f"PREVIEW: {held} missing, arms rendered without items")
    sc.render.resolution_x, sc.render.resolution_y = 1200, 900
    c = Vector((0.0, 0.0, 1.2))
    # behind and above each hand, roughly where the first-person camera sits
    shot("preview_fp_R.png", c + Vector((-0.30 - 0.06, 0.36, 0.20)), c + Vector((-0.30, 0.0, 0.0)), 35)
    shot("preview_fp_L.png", c + Vector((0.30 + 0.06, 0.36, 0.20)), c + Vector((0.30, 0.0, 0.0)), 35)
    shot("preview_fp_side.png", c + Vector((0.9, -0.35, 0.25)), c, 40)
    shot("preview_fp_below.png", c + Vector((0.1, -0.5, -0.45)), c, 40)
    for o in imported:
        bpy.data.objects.remove(o, do_unlink=True)
    sc.camera = None
    for o in (cam, key):
        bpy.data.objects.remove(o)


def render_heads_preview(outdir, chars):
    """EEVEE close-ups of every head (normal and camcorder), a dark room lit only by a flashlight held at the
    viewer's chest (from below) or beside the viewer (from the side), at 0.5, 1.5 and 4 m; plus a soft studio front"""
    os.makedirs(outdir, exist_ok=True)
    sc = bpy.context.scene
    sc.render.engine = "BLENDER_EEVEE"
    sc.render.resolution_x, sc.render.resolution_y = 960, 720
    if sc.world is None:
        sc.world = bpy.data.worlds.new("W")
    bg = sc.world.node_tree.nodes.get("Background")
    cam = bpy.data.objects.new("HCAM", bpy.data.cameras.new("HCAM"))
    cam.data.clip_start = 0.02
    sc.collection.objects.link(cam)
    sc.camera = cam
    spot = bpy.data.objects.new("HSPOT", bpy.data.lights.new("HSPOT", "SPOT"))
    spot.data.spot_size = math.radians(55)
    spot.data.spot_blend = 0.5
    spot.data.shadow_soft_size = 0.015
    sc.collection.objects.link(spot)
    fill = bpy.data.objects.new("HFILL", bpy.data.lights.new("HFILL", "AREA"))
    fill.data.size = 1.0
    sc.collection.objects.link(fill)
    hidden = []
    for rig, _P in chars:
        for o in [rig] + list(rig.children):
            hidden.append((o, o.hide_render))
    # the survivor's colour map holds multipliers (the client applies the outfit's skin): preview with a sample skin
    for rig, P in chars:
        if P["key"] != "survivor":
            continue
        for o in rig.children:
            if "_face_" not in o.name:
                continue
            for m in o.data.materials:
                if not m.name.startswith("M_skin"):
                    continue
                nt = m.node_tree
                bs = nt.nodes["Principled BSDF"]
                link = bs.inputs["Base Color"].links[0]
                mx = nt.nodes.new("ShaderNodeMix")
                mx.data_type = "RGBA"
                mx.blend_type = "MULTIPLY"
                mx.inputs["Factor"].default_value = 1.0
                mx.inputs["B"].default_value = (*srgb("#a9a6a0" if "wrong" in m.name else "#c99a7c"), 1.0)
                nt.links.new(link.from_socket, mx.inputs["A"])
                nt.links.new(mx.outputs["Result"], bs.inputs["Base Color"])
            for pn in ("hood", "beanie", "backpack", "scarf", "cap"):
                po = bpy.data.objects.get(f"CHR_survivor_part_{pn}")
                if po:
                    hidden.append((po, po.hide_render))
    for rig, P in chars:
        faces = [o for o in rig.children if "_face_" in o.name]
        if not faces:
            continue
        O = Vector(P["head_origin"])
        for show in faces:
            for r2, _p in chars:
                for o in [r2] + list(r2.children):
                    o.hide_render = r2 is not rig or ("_face_" in o.name and o is not show) or "_part_" in o.name
            label = show.name.split("_face_")[1]
            for dist in (0.5, 1.5, 4.0):
                for light in ("below", "side", "studio"):
                    if light == "studio" and dist != 0.5:
                        continue
                    eye = O + Vector((0.0, -dist, -0.02 * min(dist, 1.0)))
                    cam.location = eye
                    tgt = O + Vector((0, 0, -0.035))
                    cam.rotation_euler = (tgt - eye).to_track_quat("-Z", "Y").to_euler()
                    cam.data.lens = 50 * max(1.0, dist / 0.5) ** 0.9 if dist < 4 else 160
                    if light == "studio":
                        bg.inputs[0].default_value = (0.2, 0.2, 0.22, 1)
                        bg.inputs[1].default_value = 0.4
                        spot.location = O + Vector((-0.5, -0.8, 0.5))
                        spot.data.energy = 30
                        fill.location = O + Vector((0.6, -0.5, 0.2))
                        fill.data.energy = 12
                    else:
                        bg.inputs[0].default_value = (0.004, 0.004, 0.005, 1)
                        bg.inputs[1].default_value = 1.0
                        off = Vector((0.06, 0.05, -0.32)) if light == "below" else Vector((-0.45 * min(dist, 1.5), 0.25, 0.0))
                        spot.location = eye + off
                        spot.data.energy = 2.0 * dist * dist + 1.0
                        fill.data.energy = 0.0
                    spot.rotation_euler = (tgt - spot.location).to_track_quat("-Z", "Y").to_euler()
                    fill.rotation_euler = (tgt - fill.location).to_track_quat("-Z", "Y").to_euler()
                    sc.render.filepath = os.path.join(outdir, f"head_{P['key']}_{label}_{light}_{dist:g}m.png")
                    bpy.ops.render.render(write_still=True)
    for o, hr in hidden:
        o.hide_render = hr
    sc.camera = None
    for o in (cam, spot, fill):
        bpy.data.objects.remove(o)


def strip_material_suffixes(path):
    """Blender names the second character's slots 'M_skin.001' (names are unique per .blend); in the GLB both
    characters carry the plain slot names. Rewrites the JSON chunk in place (deterministic); returns the renames."""
    with open(path, "rb") as fh:
        data = fh.read()
    magic, version, _total = struct.unpack_from("<III", data, 0)
    jlen, jtype = struct.unpack_from("<II", data, 12)
    if magic != 0x46546C67 or jtype != 0x4E4F534A:
        raise RuntimeError(f"{path}: not a GLB with a JSON chunk")
    doc = json.loads(data[20:20 + jlen].decode("utf-8"))
    renamed = []
    for m in doc.get("materials", []):
        n = m.get("name", "")
        plain = re.sub(r"\.\d+$", "", n)
        if plain != n:
            renamed.append((n, plain))
            m["name"] = plain
    js = json.dumps(doc, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    js += b" " * (-len(js) % 4)
    rest = data[20 + jlen:]
    out = struct.pack("<III", magic, version, 12 + 8 + len(js) + len(rest)) + struct.pack("<II", len(js), jtype) + js + rest
    with open(path, "wb") as fh:
        fh.write(out)
    return renamed


BUDGET = {"CHR_survivor": 8000, "CHR_clerk": 9000, "CHR_pool_lady": 9000, "CHR_mannequin": 6000}
FP_BUDGET = 3000


def check_fp_arms(root, arms, anchors):
    """first-person arms: two plain meshes (no skin), one ANCHOR_fp_hand_<side> under each"""
    fails = []
    tris = 0
    for ob, anc in zip(arms, anchors):
        t = tri_count(ob)
        tris += t
        mods = [m.type for m in ob.modifiers]
        print(f"  {ob.name}: tris={t} mats={[m.name for m in ob.data.materials]} anchor={anc.name} "
              f"anchorWorld={tuple(round(v, 4) for v in anc.matrix_world.translation)} mods={mods}")
        if anc.parent is not ob:
            fails.append(f"{anc.name} is not a child of {ob.name}")
        if mods:
            fails.append(f"{ob.name} has modifiers {mods} (must be a plain mesh)")
    print(f"CHECK {root.name}: arms={len(arms)} tris={tris}")
    if tris > FP_BUDGET:
        fails.append(f"{root.name} tris {tris} > {FP_BUDGET}")
    return fails


def main():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    print("BL", bpy.app.version_string, "background", bpy.app.background)
    built = [build_survivor(), build_clerk(), build_lady(), build_mannequin()]
    fp_root, fp_arms, fp_anchors = build_fp_arms()
    bpy.context.view_layer.update()
    fails = []
    for H, name in ((HEAD_SURVIVOR, "survivor head"), (head_clerk(), "clerk head")):
        sf, st = sculpt_checks(H, name)
        print(f"SCULPT {name}: {st}")
        fails += sf
    for rig, P, J, objs, _grips, _eye in built:
        r = check_character(rig, objs, P, J)
        if r["tris"] > BUDGET[P["obj"]]:
            fails.append(f"{P['obj']} tris {r['tris']} > {BUDGET[P['obj']]}")
        if abs(r["top"] - P["height"]) > 0.001:
            fails.append(f"{P['obj']} skeleton top {r['top']:.4f}")
        if abs(r["zmin"]) > 0.0005:
            fails.append(f"{P['obj']} rest lowest vertex z={r['zmin']:.5f} (soles must sit at 0)")
        if r["bad"]:
            fails.append(f"{P['obj']} {r['bad']} vertices with bad weights")
    fails += check_fp_arms(fp_root, fp_arms, fp_anchors)
    for rig, P, J, objs, _grips, _eye in built:
        for o in objs:
            if "_face_" in o.name:
                t = tri_count(o)
                imgs = sorted({n.image.name for m in o.data.materials for n in m.node_tree.nodes if n.type == "TEX_IMAGE" and n.image})
                print(f"HEADMESH {o.name}: tris={t} images={imgs}")
                if t > HEAD_TRI_CAP:
                    fails.append(f"{o.name} tris {t} > {HEAD_TRI_CAP}")
                if len(imgs) < 3:
                    fails.append(f"{o.name}: {len(imgs)} images (want colour, normal, eye)")
    if AUTOPROBE:
        autoweights_probe(built[0][0], built[0][3][0])

    rigjson = {
        "_doc": "GENERATED by blender/characters.py - do not edit. Model space of each character in three.js axes "
                "(+Y up, +Z forward, +X = character's left), rest A-pose, floor at y = 0. headLength: head bone length "
                "(its tail is the top of the head). eye: midpoint between the eyes on the face surface. grip: hand "
                "attach anchor (pos, item forward axis, item up axis) at rest; the runtime converts it into the hand "
                "bone's space. grip R = power grip (flashlight barrel diagonal across the palm, gripTiltDeg from the thumb "
                "axis toward the fingers), grip L = side grip (palm on the camcorder's side, fingers along it).",
        "gripTiltDeg": GRIP_TILT_DEG,
        "armDownDeg": ARM_DOWN_DEG,
    }
    for rig, P, J, objs, grips, eye in built:
        rigjson[P["key"]] = {
            "node": P["obj"],
            "height": round(J["top"], 4),
            "headLength": round(P["head_len"], 4),
            "eye": to_three(eye),
            "grip": {side: {"kind": g["kind"], "pos": to_three(g["pos"]), "fwd": to_three(g["fwd"]), "up": to_three(g["up"])}
                     for side, g in grips.items()},
        }
    # outputs are written beside their targets and moved into place only when every check passed: a failing build
    # (exit 1) leaves the previous characters.glb / rig.json untouched
    tmp_rig = OUT_RIG + ".tmp"
    tmp_glb = OUT_GLB[:-4] + ".tmp.glb" if OUT_GLB.endswith(".glb") else OUT_GLB + ".tmp.glb"
    os.makedirs(os.path.dirname(OUT_RIG), exist_ok=True)
    with open(tmp_rig, "w", encoding="utf-8") as fh:
        json.dump(rigjson, fh, indent=2)
        fh.write("\n")

    os.makedirs(os.path.dirname(OUT_GLB), exist_ok=True)
    for o in bpy.context.scene.objects:
        o.select_set(False)
    bpy.ops.export_scene.gltf(
        filepath=tmp_glb, export_format="GLB", use_selection=False, export_texcoords=True, export_normals=True,
        export_tangents=True, export_materials="EXPORT", export_image_format="AUTO", export_vertex_color="NONE", export_yup=True,
        export_apply=False, export_animations=False, export_skins=True, export_influence_nb=4,
        export_all_influences=False, export_morph=False, export_def_bones=False, export_extras=False,
        export_cameras=False, export_lights=False, export_rest_position_armature=True,
        export_armature_object_remove=False)
    if PLANT_FAIL:
        fails.append("planted failure (--plant-fail)")
    if not os.path.exists(tmp_glb):
        fails.append(f"exporter wrote no {tmp_glb}")
        size = 0
    else:
        renamed = strip_material_suffixes(tmp_glb)
        print("MATERIAL NAMES", ", ".join(f"{a}->{b}" for a, b in renamed) or "unchanged")
        size = os.path.getsize(tmp_glb)
    if size < 50_000:
        fails.append(f"GLB suspiciously small: {size} bytes")
    if fails:
        for f in fails:
            print("FAIL", f)
        for t in (tmp_glb, tmp_rig):
            if os.path.exists(t):
                os.remove(t)
        print(f"NOT WRITTEN {OUT_GLB} / {OUT_RIG} (previous files kept)")
        print("CHARACTERS=FAIL")
        sys.exit(1)
    os.replace(tmp_glb, OUT_GLB)
    os.replace(tmp_rig, OUT_RIG)
    print(f"EXPORT {OUT_GLB} bytes={size}")
    print(f"RIG {OUT_RIG}")
    if PREVIEW:
        # after the export: the preview moves objects and imports held.glb (removed again); nothing is re-exported
        render_heads_preview(PREVIEW, [(b[0], b[1]) for b in built])
        if not HEADS_ONLY_PREVIEW:
            render_preview(PREVIEW, [(b[0], b[1]) for b in built], fp_root)
    print("CHARACTERS=OK")


if __name__ == "__main__":
    main()
