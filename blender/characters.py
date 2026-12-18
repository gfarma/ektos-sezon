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
                  Skins on, no animations, no textures. Each armature has exactly the 22 bones in BONES.
                  *_face_wrong: the camcorder face (build_wrong_face): an ashen grey mask over the head and a grey
                  sleeve down the neck into the collar (no colour seam at the jaw), black hollows too far apart and
                  at different heights, a smile split almost ear to ear, the features slid off the face.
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

import bpy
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
PLANT_FAIL = "--plant-fail" in ARGS  # test hook: a failing check must leave the previous outputs untouched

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
    # the Guest in 214's camcorder face (build_wrong_face); u/v in metres on the head (u + = character's left)
    wrong=dict(eye_L=(0.040, -0.010, 0.16, (0.0, 0.0)), eye_R=(0.044, -0.022, -0.12, (0.003, -0.003)),
               eye_r=(0.021, 0.017), socket_scale=(1.3, 1.4), nose=(0.0, -0.036, 0.8, 0.28),
               slide=(0.009, -0.007, 0.09),
               smile=dict(v0=-0.074, half_w=0.086, corner_rise=0.034, lip_up=0.0026, lip_lo=0.0030, seam_w=0.0050,
                          seam_ext=0.010, split_open=0.021, skew=0.003, n=19),
               mask_add=0.0006, mask_tuck=0.05, ear_size=1.03, decal_lift=0.0016),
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
        "M_skin": ("#c9bfad", 0.5, 0.0), "M_uniform": ("#5a2a2c", 0.8, 0.0), "M_shirt": ("#d3cbb8", 0.75, 0.0),
        "M_hair": ("#1c1a18", 0.45, 0.0), "M_eye": ("#090808", 0.3, 0.0), "M_mouth": ("#8c5f58", 0.55, 0.0),
        "M_brass": ("#b08d3c", 0.35, 0.9), "M_trousers": ("#211f22", 0.8, 0.0), "M_shoes": ("#0c0c0d", 0.22, 0.0),
        "M_sclera": ("#d8d1c2", 0.4, 0.0),
        "M_skin_wrong": ("#a9aaa2", 0.6, 0.0), "M_void": ("#000000", 1.0, 0.0), "M_socket": ("#262422", 0.95, 0.0),
        "M_lip_wrong": ("#8d8a88", 0.6, 0.0),
    },
    # the camcorder face (BRIEF 10), build_wrong_face; the normal face is build_face('normal')
    wrong=dict(eye_L=(0.042, 0.004, 0.18, (0.0, 0.0)), eye_R=(0.046, -0.010, -0.10, (0.003, -0.003)),
               eye_r=(0.023, 0.0185), socket_scale=(1.3, 1.4), nose=(0.0, -0.032, 0.9, 0.28),
               slide=(0.010, -0.008, 0.10),
               smile=dict(v0=-0.066, half_w=0.088, corner_rise=0.036, lip_up=0.0028, lip_lo=0.0032, seam_w=0.0050,
                          seam_ext=0.010, split_open=0.023, skew=0.004, n=19),
               mask_add=0.0006, mask_tuck=0.05, ear_size=1.08 * 1.03, decal_lift=0.0016),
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


def build_limb(mb, wfn, chain_pts, stations, n, hint, ry_scale=1.0):
    """stations: (dist along the polyline chain_pts from its start, radius, mat-of-band-after)."""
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


def hairline(front, side, back):
    """threshold on dir.z as a function of the azimuth: front (-Y), sides, back (+Y)"""
    def h(d):
        xy = math.hypot(d.x, d.y) or 1e-6
        fr = max(0.0, -d.y / xy)
        bk = max(0.0, d.y / xy)
        return side + (front - side) * fr ** 1.5 + (back - side) * bk ** 1.2
    return h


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


def neck_sleeve(fm, W, pts, radii, ry_scale, add=0.0010):
    """the camcorder face's grey skin over the body's neck tube (same path, add metres out, neck weights): its lower
    end is inside the collar, so the grey never meets the warm skin where it can be seen"""
    tube(fm, pts, [r + add for r in radii], ["M_skin_wrong"] * (len(pts) - 1), W.neck, 12, hint=Vector((1, 0, 0)),
         ry_scale=ry_scale)


def build_wrong_face(fm, P, proj, shape, hc, dirs, faces, hair_hi, wfn):
    """The face only the camcorder sees (BRIEF 10): a greyer skin mask over the whole head below the hair, black
    eye hollows too far apart and at different heights, a smile split almost ear to ear, every feature slid a
    little off the face (down and to the character's left, rotated). Uncanny, no blood. Parameters: P['wrong']."""
    Wf = P["wrong"]
    # greyer skin: a shell 0.8 mm over the head, tucked under the hair (hair_hi raised), and greyer ears on top
    lift = Wf["mask_tuck"]
    shell(fm, shape, hc, dirs, faces, 1.0, Wf["mask_add"], lambda d: -2.0, "M_skin_wrong", wfn,
          hi=lambda d: hair_hi(d) + lift)
    build_ears(fm, P, "M_skin_wrong", Wf["ear_size"])
    du, dv, rot = Wf["slide"]
    cr, sr = math.cos(rot), math.sin(rot)

    def slid(u, v, extra=(0.0, 0.0)):
        """the feature layout slides off the face: rotate about the face centre, then shift"""
        return (u * cr - v * sr + du + extra[0], u * sr + v * cr + dv + extra[1])
    # black hollows: a dark socket ring under each void; the right eye sits lower and slid further than the left
    for sx, (eu, ev, erot, slide2) in (( 1.0, Wf["eye_L"]), (-1.0, Wf["eye_R"])):
        cu, cv = slid(sx * eu, ev, slide2)
        ru, rv = Wf["eye_r"]
        su, sv = Wf["socket_scale"]
        # decals sit well above the mask: a flat decal triangle across a crease of the head dips ~0.8 mm
        decal_ellipse(fm, proj, cu, cv - rv * 0.15, ru * su, rv * sv, "M_socket", wfn, Wf["decal_lift"] + 0.0004, seg=16, rings_n=3, rot=erot)
        decal_ellipse(fm, proj, cu, cv, ru, rv, "M_void", wfn, Wf["decal_lift"] + 0.0010, seg=16, rings_n=3, rot=erot)
    nu, nv_, nsize, ntilt = Wf["nose"]
    nc = slid(nu, nv_)
    nose(fm, proj, nc[0], nc[1], nsize, "M_skin_wrong", wfn, tilt=ntilt)
    S = Wf["smile"]
    # the smile is laid along the slid frame: sample its centre curve there, then hand it to smile() through skew
    v0 = slid(0.0, S["v0"])[1]
    smile(fm, proj, v0, S["half_w"], S["corner_rise"], S["lip_up"], S["lip_lo"], S["seam_w"], S["seam_ext"],
          "M_lip_wrong", "M_void", wfn, n=S["n"], split_open=S["split_open"], skew=S["skew"] + math.tan(rot) * S["half_w"],
          u0=slid(0.0, S["v0"])[0], lift=Wf["decal_lift"])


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
        build_limb(mb, W.arm(side), pts, st, 12, hint=FWD)

    grips = {}
    for side in ("L", "R"):
        grips[side] = build_hand(mb, J, side, 1.0, "M_skin")

    prof = [(0.068, 0.026, 0.045, 0.006), (0.062, 0.038, 0.070, 0.002), (0.040, 0.045, 0.085, 0.0),
            (0.000, 0.047, 0.088, 0.0), (-0.045, 0.050, 0.076, 0.0), (-0.095, 0.054, 0.060, 0.0),
            (-0.130, 0.055, 0.052, 0.0), (-0.165, 0.050, 0.045, 0.0015), (-0.188, 0.040, 0.037, 0.004),
            (-0.201, 0.022, 0.028, 0.007)]
    for side in ("L", "R"):
        build_shoe(mb, W, side, J, P, prof, "M_shoes")

    # neck
    nb = J["neck_base"]
    tube(mb, [Vector((0, 0.008, nb - 0.05)), Vector((0, 0.008, nb + 0.04)), Vector((0, 0.004, J["head_base"] + 0.04))],
         [0.050, 0.048, 0.046], ["M_skin", "M_skin"], W.neck, 12, hint=Vector((1, 0, 0)), ry_scale=1.08)

    shape, hc, dirs, faces = build_head(mb, P, "M_skin")
    build_ears(mb, P, "M_skin")
    headw = Weights.rigid("head")
    # hair: a shell over the skull above the hairline
    hair_line = hairline(0.55, 0.12, -0.50)
    shell(mb, shape, hc, dirs, faces, 1.055, 0.002, hair_line, "M_hair", headw)
    proj = CylProj(mb.bvh("head"), hc, 0.080)
    body_obj = finish(mb, rig, P)

    # faces are their own meshes (layers per role: a player's normal face is seen by everyone; the Guest in 214
    # wears it on EYE_ONLY and the wrong one on CAM_ONLY)
    ev = -0.015
    fm = MB(f"{P['obj']}_face_normal")
    for sx in (1.0, -1.0):
        decal_ellipse(fm, proj, sx * 0.031, ev, 0.0115, 0.0052, "M_eye", headw, 0.0012, seg=10, rings_n=1)
        decal_band(fm, proj, [(sx * 0.014, ev + 0.020), (sx * 0.030, ev + 0.024), (sx * 0.046, ev + 0.020)],
                   [0.0045, 0.0055, 0.0035], "M_hair", headw, 0.0014)
    nose(fm, proj, 0.0, ev - 0.012, 0.85, "M_skin", headw)
    decal_band(fm, proj, [(-0.020, -0.073), (-0.008, -0.0755), (0.008, -0.0755), (0.020, -0.073)],
               [0.0025, 0.0035, 0.0035, 0.0025], "M_eye", headw, 0.0012)
    face_objs = [finish(fm, rig, P)]
    wm = MB(f"{P['obj']}_face_wrong")
    build_wrong_face(wm, P, proj, shape, hc, dirs, faces, hair_line, headw)
    # the grey goes down the neck under the collar: no colour seam at the jaw
    neck_sleeve(wm, W, [Vector((0, 0.008, nb - 0.05)), Vector((0, 0.008, nb + 0.04)), Vector((0, 0.004, J["head_base"] + 0.04))],
                [0.050, 0.048, 0.046], 1.08)
    face_objs.append(finish(wm, rig, P))

    eye_l = proj.hit(0.031, ev)[0]
    eye_r = proj.hit(-0.031, ev)[0]
    eye = (eye_l + eye_r) * 0.5

    parts = build_survivor_parts(P, J, W, shape, hc, dirs, faces, rig)
    return rig, P, J, [body_obj] + face_objs + parts, grips, eye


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
        a = math.radians(-115 + 230 * i / 10)
        path.append(Vector((math.sin(a) * 0.098, math.cos(a) * 0.088 + 0.012, nb + 0.02 - 0.03 * math.cos(a))))
    radii = [0.022 + 0.016 * math.cos(math.radians(-115 + 230 * i / 10)) ** 2 for i in range(11)]
    tube(mb, path, radii, ["M_jacket"] * 10, W.torso, 10, hint=UP, ry_scale=0.8, cap0="M_jacket", cap1="M_jacket")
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
        build_limb(mb, W.arm(side), pts, st, 12, hint=FWD)

    grips = {}
    for side in ("L", "R"):
        grips[side] = build_hand(mb, J, side, 1.2 * 1.1714, "M_skin")

    prof = [(0.070, 0.024, 0.045, 0.005), (0.064, 0.034, 0.075, 0.001), (0.040, 0.040, 0.094, 0.0),
            (0.000, 0.042, 0.098, 0.0), (-0.050, 0.044, 0.068, 0.0), (-0.110, 0.046, 0.046, 0.0),
            (-0.150, 0.045, 0.040, 0.0), (-0.190, 0.038, 0.033, 0.001), (-0.220, 0.026, 0.026, 0.003),
            (-0.236, 0.012, 0.020, 0.005)]
    for side in ("L", "R"):
        build_shoe(mb, W, side, J, P, prof, "M_shoes")

    # long thin neck + shirt collar
    tube(mb, [Vector((0, 0.008, nb - 0.05)), Vector((0, 0.008, nb + 0.06)), Vector((0, 0.004, J["head_base"] + 0.045))],
         [0.042, 0.040, 0.039], ["M_skin", "M_skin"], W.neck, 12, hint=Vector((1, 0, 0)), ry_scale=1.08)
    tube(mb, [Vector((0, 0.006, nb - 0.02)), Vector((0, 0.006, nb + 0.035))], [0.053, 0.047], ["M_shirt"],
         W.neck, 14, hint=Vector((1, 0, 0)), ry_scale=1.06, cap0="M_shirt")

    shape, hc, dirs, faces = build_head(mb, P, "M_skin")
    build_ears(mb, P, "M_skin", 1.08)
    headw = Weights.rigid("head")
    hair_line = hairline(0.62, 0.18, -0.42)
    shell(mb, shape, hc, dirs, faces, 1.035, 0.002, hair_line, "M_hair", headw)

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

    faces_objs = []
    proj = CylProj(mb.bvh("head"), hc, 0.078)
    fm = MB(f"{P['obj']}_face_normal")
    build_face(fm, proj, "normal", headw)
    faces_objs.append(finish(fm, rig, P))
    fm = MB(f"{P['obj']}_face_wrong")
    build_wrong_face(fm, P, proj, shape, hc, dirs, faces, hair_line, headw)
    # the grey goes down the long neck into the shirt collar: no colour seam at the jaw
    neck_sleeve(fm, W, [Vector((0, 0.008, nb - 0.05)), Vector((0, 0.008, nb + 0.06)), Vector((0, 0.004, J["head_base"] + 0.045))],
                [0.042, 0.040, 0.039], 1.08)
    faces_objs.append(finish(fm, rig, P))

    ev = -0.010
    eye_l = proj.hit(0.030, ev)[0]
    eye_r = proj.hit(-0.030, ev)[0]
    return rig, P, J, [obj] + faces_objs, grips, (eye_l + eye_r) * 0.5


def build_face(fm, proj, variant, wfn):
    """the clerk's naked-eye face (the camcorder one is build_wrong_face)"""
    if variant != "normal":
        raise RuntimeError(f"build_face: unknown variant {variant}")
    ev = -0.010
    for sx in (1.0, -1.0):
        decal_ellipse(fm, proj, sx * 0.030, ev, 0.0135, 0.0058, "M_sclera", wfn, 0.0010, seg=12, rings_n=1)
        decal_ellipse(fm, proj, sx * 0.029, ev, 0.0052, 0.0052, "M_eye", wfn, 0.0016, seg=10, rings_n=1)
        decal_band(fm, proj, [(sx * 0.014, ev + 0.020), (sx * 0.030, ev + 0.025), (sx * 0.047, ev + 0.021)],
                   [0.0042, 0.0050, 0.0032], "M_hair", wfn, 0.0014)
    nose(fm, proj, 0.0, ev - 0.014, 1.05, "M_skin", wfn)
    # fixed closed-lip smile, about 60 % wider than a human mouth
    smile(fm, proj, -0.070, 0.040, 0.012, 0.0042, 0.0050, 0.0016, 0.004, "M_mouth", "M_eye", wfn)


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
        build_limb(mb, W.arm(side), pts, st, 12, hint=FWD)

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
        build_limb(mb, W.arm(side), pts, st, 12, hint=FWD)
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
        filepath=tmp_glb, export_format="GLB", use_selection=False, export_texcoords=False, export_normals=True,
        export_tangents=False, export_materials="EXPORT", export_vertex_color="NONE", export_yup=True,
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
        render_preview(PREVIEW, [(b[0], b[1]) for b in built], fp_root)
    print("CHARACTERS=OK")


main()
