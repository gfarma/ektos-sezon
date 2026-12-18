"""Modular hotel kit -> public/assets/models/kit.glb. Run: node tools/blender.mjs kit

Every KIT_* piece of src/config/kit.json "pieces" (KIT_baseboard is inside every wall piece) plus the door leaves.
Frames (three-space, node local, metres; GLB node frame == this frame):
- walls: half-wall x in [-cell/2, cell/2], y in [0, wallH], slab z in [0, wallT], room side at +Z. Trims (baseboard,
  chair rail, picture rail, casings) stand proud of the room face by <= 1.8 cm.
- KIT_floor: quad at y = 0 facing up; KIT_ceiling: quad at y = wallH facing down; both cell x cell, centred.
- KIT_pillar: centred on the grid vertex, full height. Its body is PILLAR_PROUD (3 mm) wider per side than
  pillar/2 = wallT, so it is never coplanar with the room face of a wall that runs into it (T-junctions, free wall
  ends, convex corners z-fought before). Its trims are the wall profiles mitred around it, 2 mm prouder and 1.5 mm
  taller per side than the wall trims, so they cover wall-trim ends without z-fighting.
- Trims stand proud of the wall face (z = wallT) by: baseboard 0.014 (y 0..0.10), chair rail 0.016 (y 0.875..0.925),
  picture rail 0.012 (y 2.3875..2.4125), casings 0.018 (around doorways), window stool 0.018, elevator surround
  0.016, exit casing 0.012; pillar trims 0.016 / 0.018 / 0.014 from the pillar's nominal face. A wall prop's back at
  wallT + gap clears every trim only with gap >= 0.019 (gap >= 0.017 if it stays off the trim bands).
- Door leaves: hinge axis at the origin, leaf x in [0, w], y in [0.01, 0.01 + h] (1 cm floor gap), centred on its
  thickness in z. Hardware on both faces (KIT_door_exit_leaf: push bar on +Z only). Doorway pieces carry
  ANCHOR_hinge_L_<piece> (x = -opening/2 + gap/2, at the edge line z = 0) and ANCHOR_hinge_R_<piece> (mirrored, 180 deg about
  Y), so a leaf parented to either anchor with an identity transform sits closed in the opening. Opening toward the
  piece's +Z (room side): rotate the leaf about its local Y by -angle on an L anchor, +angle on an R anchor.
- KIT_wall_arch: opening archW wide with vertical jambs up to archH (the arch springs there), so the collision
  rectangle archW x archH (floors.json kitExtra) lies entirely inside the visible opening; the arch rises above it.
- KIT_wall_elevator: opening elevatorW wide (floors.json kitExtra; doorW if absent) x doorH, solid for collision.
  Children KIT_elevator_leaf_L/R (each elevatorW/2 wide, origin at its bottom centre; slide L by -elevatorW/2 and
  R by +elevatorW/2 along x to open) and KIT_elevator_needle (floor indicator, rotate about its local Z).
  ANCHOR_call = centre of the call-button panel (x = elevatorW/2 + 0.20, y = 1.10, on its front face).
- KIT_wall_exit carries ANCHOR_sign = the FINAL pose of PROP_exit_sign's origin (y already = props.json
  exit_sign.mount): parent the sign to it with an identity transform and do NOT add the mount again.
- KIT_wall_stairs (wave 2): doorway opening in a steel fire door frame (7 cm face) whose legs run to the ceiling around
  a steel transom panel 3 mm proud over x in [-doorW/2, doorW/2], y in [doorH + 0.07, wallH]: the level's sign above
  the door (6 mm proud) and the exit sign go on it; no picture rail, plate or conduit crosses it (conduit and junction
  box sit beside the frame at x = doorW/2 + 0.12). ANCHOR_hinge_L/R_stairs like the doorway; ANCHOR_sign_stairs =
  the exit sign's final pose ON THE PANEL FACE (0, exit_sign.mount, wallT + 0.003). Its leaf is KIT_door_fire_leaf
  (same frame as KIT_door_leaf; push plates on both faces, so it may swing either way).
- Sign zones: nothing of a doorway-type piece stands in front of where the level hangs its plaques (generator.ts
  placeSign: 6 mm proud; door_out beside the opening from opening/2 + 0.10; door_above_out centred above the door).
  glb-props checks it from floors.json. Wave-1 doorway/double/exit pieces keep the picture rail (12 mm proud,
  y 2.3875..2.4125) across the door_above_out band: a sign there must stand >= 1.9 cm proud (see above).
- KIT_pool_basin (wave 2): water quad at kit.json poolWaterY over the basin floor at -poolDepth, x, z in
  [-cell/2, cell/2], placed at the cell centre like KIT_floor (the pool cell gets no KIT_floor).
- KIT_pool_side (wave 2): placed like a half-wall on an edge between a pool cell (+Z side) and a non-pool cell:
  coping z in [0, poolCoping] with its top at y = 0 on the edge line, tiled wall face down to -poolDepth. Straight
  runs and inner (concave) pool corners close; an OUTER (convex) pool corner would leave a poolCoping-square gap.
- Triangle budget (wave 2): every wall piece <= 600 triangles with its children (window <= 700).
AO is baked IN CONTEXT (floor and ceiling tiles, neighbour walls, the matching half-wall behind) into one atlas.
Floor and ceiling tiles bake to 1 (instanced in every cell, open or walled, so they cannot carry wall contact
shadows); hidden contact faces (wall backs on the edge line, slab ends) are filled with the median AO
(common.bake_ao), so a wall seen from outside or without its neighbour is not black.
"""
import math
import os
import sys

sys.dont_write_bytecode = True  # no __pycache__ inside the repo
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import bpy  # noqa: E402
import common as C  # noqa: E402

K = C.KIT
CELL, H, T = K["cell"], K["wallH"], K["wallT"]
DW, DH, DDW = K["doorW"], K["doorH"], K["doubleDoorW"]
WSILL, WH, WW = K["windowSill"], K["windowH"], K["windowW"]
PIL = K["pillar"]
HX = CELL / 2
# Door leaf geometry (contract request: move into kit.json; read from there when it appears).
LEAF_GAP_W = K.get("doorLeafGapW", 0.04)
LEAF_GAP_H = K.get("doorLeafGapH", 0.02)
LEAF_T = K.get("doorLeafT", 0.045)


def _kit_extra():
    try:
        return C.load_json("src/config/floors.json").get("kitExtra", {})
    except (OSError, ValueError):
        return {}


# Openings the level's collision/generator also uses (floors.json kitExtra until they move into kit.json).
KX = _kit_extra()
ARCH_W = K.get("archW", KX.get("archW", 2.0))
ARCH_H = K.get("archH", KX.get("archH", 2.4))
ELEV_W = K.get("elevatorW", KX.get("elevatorW", DW))
PILLAR_PROUD = 0.003  # pillar body beyond wallT per side: no coplanar faces with walls (z-fighting)

# Trim profiles (visual modelling dimensions, not gameplay numbers)
BASE_H, BASE_P = 0.10, 0.014
CHAIR_Y, CHAIR_H, CHAIR_P = 0.90, 0.05, 0.016
PIC_Y, PIC_H, PIC_P = 2.40, 0.025, 0.012
CAS_W, CAS_P = 0.07, 0.018
AO_SIZE = 2048
AO_DIST = 0.7


# ------------------------------------------------------------------------------------------------ trims

def prof_base(p=BASE_P, h=BASE_H):
    return [(T, 0.0), (T + p, 0.0), (T + p, h - 0.012), (T + p - 0.006, h), (T, h)]


def prof_chair(p=CHAIR_P, y=CHAIR_Y, h=CHAIR_H):
    y0 = y - h / 2
    return [(T, y0), (T + p - 0.006, y0), (T + p, y0 + 0.014), (T + p, y0 + h - 0.014), (T + p - 0.006, y0 + h), (T, y0 + h)]


def prof_pic(p=PIC_P, y=PIC_Y, h=PIC_H):
    y0 = y - h / 2
    return [(T, y0), (T + p - 0.004, y0), (T + p, y0 + 0.008), (T + p, y0 + h), (T, y0 + h)]


def runs(p, ranges, prof, mat="trim"):
    for (xa, xb) in ranges:
        if xb - xa > 0.005:
            p.extrude(prof, xa, xb, mat, axis="X")


def gaps(cuts):
    """[-HX, HX] minus the given (a, b) intervals -> list of ranges."""
    out, x = [], -HX
    for (a, b) in sorted(cuts):
        if a > x:
            out.append((x, a))
        x = max(x, b)
    if x < HX:
        out.append((x, HX))
    return out


def trims(p, base_cut=(), chair_cut=(), pic_cut=()):
    runs(p, gaps(base_cut), prof_base())
    runs(p, gaps(chair_cut), prof_chair())
    runs(p, gaps(pic_cut), prof_pic())


def side_mat_factory(opening_mat="wall"):
    def side(a, b):
        if abs(a[1]) < 1e-6 and abs(b[1]) < 1e-6:
            return None  # on the floor
        if abs(a[1] - H) < 1e-6 and abs(b[1] - H) < 1e-6:
            return None  # under the ceiling
        if abs(abs(a[0]) - HX) < 1e-6 and abs(abs(b[0]) - HX) < 1e-6:
            return "wall"  # wall ends
        return opening_mat
    return side


def wall_slab(p, holes, opening_mat="wall"):
    xs, ys = {-HX, HX}, {0.0, H}
    for (x0, x1, y0, y1) in holes:
        xs |= {x0, x1}
        ys |= {y0, y1}

    def solid(cx, cy):
        return not any(x0 < cx < x1 and y0 < cy < y1 for (x0, x1, y0, y1) in holes)
    p.slab(C.grid_polys(sorted(xs), sorted(ys), solid), 0.0, T, "wall", "wall", side_mat_factory(opening_mat))


def casing(p, x0, x1, y1, mat="trim", w=CAS_W, pr=CAS_P, y0=0.0):
    """Door/window casing on the room face around an opening (legs from y0, head above y1)."""
    p.box((x0 - w, y0, T), (x0, y1, T + pr), mat, bevel=0.003)
    p.box((x1, y0, T), (x1 + w, y1, T + pr), mat, bevel=0.003)
    p.box((x0 - w, y1, T), (x1 + w, y1 + w, T + pr), mat, bevel=0.003)


def chbar(p, axis, a0, a1, c0, c1, z0, z1, mat, ch=0.004):
    """Bar along 'X' or 'Y' from a0 to a1, cross-section c0..c1 (x for a Y bar, y for an X bar) by z0..z1, its two
    +Z (room side) long edges chamfered by ch: 20 triangles where a bevelled box costs 44."""
    if axis == "Y":
        poly = [(c0, z0), (c1, z0), (c1, z1 - ch), (c1 - ch, z1), (c0 + ch, z1), (c0, z1 - ch)]
    else:
        poly = [(z0, c0), (z1 - ch, c0), (z1, c0 + ch), (z1, c1 - ch), (z1 - ch, c1), (z0, c1)]
    p.extrude(poly, a0, a1, mat, axis=axis)


def casing_lite(p, x0, x1, y1, y0, mat="trim", w=CAS_W, pr=CAS_P):
    """casing() from chamfered extrusions (60 triangles instead of 132), for pieces repeated many times per level."""
    chbar(p, "Y", y0, y1, x0 - w, x0, T, T + pr, mat)
    chbar(p, "Y", y0, y1, x1, x1 + w, T, T + pr, mat)
    chbar(p, "X", x0 - w, x1 + w, y1, y1 + w, T, T + pr, mat)


# ------------------------------------------------------------------------------------------------ pieces

def piece_floor():
    p = C.Part()
    p.poly_faces([(-HX, 0, HX), (HX, 0, HX), (HX, 0, -HX), (-HX, 0, -HX)], [[0, 1, 2, 3]], "floor", recalc=False)
    return p


def piece_ceiling():
    p = C.Part()
    p.poly_faces([(-HX, H, -HX), (HX, H, -HX), (HX, H, HX), (-HX, H, HX)], [[0, 1, 2, 3]], "ceiling", recalc=False)
    return p


def piece_wall():
    p = C.Part()
    wall_slab(p, [])
    trims(p)
    return p


def piece_doorway():
    p = C.Part()
    x0, x1 = -DW / 2, DW / 2
    wall_slab(p, [(x0, x1, 0.0, DH)], opening_mat="trim")
    casing(p, x0, x1, DH)
    cut = (x0 - CAS_W, x1 + CAS_W)
    trims(p, base_cut=[cut], chair_cut=[cut])
    return p


def piece_double():
    p = C.Part()
    x0, x1 = -DDW / 2, DDW / 2
    wall_slab(p, [(x0, x1, 0.0, DH)], opening_mat="trim")
    casing(p, x0, x1, DH, w=0.09)
    cut = (x0 - 0.09, x1 + 0.09)
    trims(p, base_cut=[cut], chair_cut=[cut])
    return p


def piece_exit():
    p = C.Part()
    x0, x1 = -DW / 2, DW / 2
    wall_slab(p, [(x0, x1, 0.0, DH)], opening_mat="metal_painted")
    casing(p, x0, x1, DH, mat="metal_painted", w=0.06, pr=0.012)
    # sign mount plate + surface conduit to the ceiling
    p.box((-0.23, 2.32, T), (0.23, 2.58, T + 0.010), "metal_painted", bevel=0.002)
    p.tube([(0.19, 2.58, T + 0.008), (0.19, H, T + 0.008)], 0.008, "metal_painted", segs=8, caps=False)
    p.box((0.17, 2.70, T), (0.21, 2.74, T + 0.017), "metal_painted", bevel=0.002)  # conduit clamp
    cut = (x0 - 0.06, x1 + 0.06)
    trims(p, base_cut=[cut], chair_cut=[cut], pic_cut=[(-0.25, 0.25)])
    return p


def piece_window():
    """Window half-wall, built lean because a level holds about 60 of them (wave 1: 3,028 triangles, 2,080 of them in
    two 28 x 8 cloth sheets): one mitred frame sweep, two crossing glazing bars, panes without edge faces (the frame
    hides them; only the broken pane's jagged edge gets faces), chamfered extrusions instead of bevelled boxes, and two
    pleated curtain strips (a fold under every ring sampled at six phases, a soft torn hem) inside the reveal."""
    p = C.Part()
    x0, x1, y0, y1 = -WW / 2, WW / 2, WSILL, WSILL + WH
    wall_slab(p, [(x0, x1, y0, y1)])
    fw = 0.05
    fz0, fz1 = 0.012, 0.058
    # frame: a closed (inset, z) loop swept around the opening, chamfered on its room-side inner edge
    p.frame(0.0, (y0 + y1) / 2, WW / 2, WH / 2, [(0.0, fz0), (fw, fz0), (fw, fz1 - 0.008), (fw - 0.008, fz1), (0.0, fz1)],
            "frame")
    ty0, ty1 = 1.82, 1.86
    chbar(p, "Y", y0 + fw, y1 - fw, -0.025, 0.025, fz0, fz1, "frame")  # mullion
    chbar(p, "X", x0 + fw, x1 - fw, ty0, ty1, fz0, fz1, "frame")  # transom
    gz0, gz1 = 0.033, 0.037
    panes = [[(x0 + fw, y0 + fw), (-0.025, y0 + fw), (-0.025, ty0), (x0 + fw, ty0)],
             [(x0 + fw, ty1), (-0.025, ty1), (-0.025, y1 - fw), (x0 + fw, y1 - fw)],
             [(0.025, ty1), (x1 - fw, ty1), (x1 - fw, y1 - fw), (0.025, y1 - fw)]]
    p.slab(panes, gz0, gz1, "glass", "glass", lambda a, b: None)
    # lower right pane broken: jagged missing corner (edge faces only along the break)
    xa, xb, ya, yb = 0.025, x1 - fw, y0 + fw, ty0
    pane = [(xa, ya), (xb, ya), (xb, 1.30), (0.58, 1.37), (0.63, 1.46), (0.50, 1.53), (0.56, 1.62), (0.44, 1.70),
            (0.50, yb), (xa, yb)]

    def on_frame(q):
        return abs(q[0] - xa) < 1e-6 or abs(q[0] - xb) < 1e-6 or abs(q[1] - ya) < 1e-6 or abs(q[1] - yb) < 1e-6
    p.slab([pane], gz0, gz1, "glass", "glass", lambda a, b: None if (on_frame(a) and on_frame(b)) else "glass")
    # inside: bullnosed stool, apron, casing
    zs0, zs1 = 0.058, T + 0.018
    p.extrude([(zs0, y0), (zs1 - 0.004, y0), (zs1, y0 + 0.006), (zs1, y0 + 0.019), (zs1 - 0.004, y0 + 0.025), (zs0, y0 + 0.025)],
              x0 - 0.10, x1 + 0.10, "trim", axis="X")
    p.box((x0 - 0.07, y0 - 0.07, T), (x1 + 0.07, y0, T + 0.012), "trim")
    casing_lite(p, x0, x1, y1, y0 + 0.025)
    # curtain rod + ring sleeves + two pleated curtains inside the reveal
    ry, rz = y1 - 0.03, 0.086
    p.tube([(x0, ry, rz), (x1, ry, rz)], 0.007, "brass", segs=6)
    for k in range(7):
        p.cyl((x0 + 0.05 + k * 0.095 - 0.006, ry, rz), 0.011, 0.012, "brass", segs=6, axis="X", caps=False)

    ring_x0, fold = x0 + 0.05, 0.095  # first ring sleeve, ring spacing = fold period

    def curtain(xl, xr, top, length, rag, seed):
        """Pleated strip hanging from the rod. Folds of period `fold` with a crest (toward the room) under every ring,
        sampled at six phases (columns 1.6 cm apart), so the smooth normals (common.SOFT_MATS) turn up to about 45 deg
        and the folds read under a flashlight; each fold's depth varies (12..19 mm), relaxes to 70 % at the hem and
        the folds drift sideways a little on the way down. The hem is torn cloth: tongues 6..14 cm wide with soft
        bottoms (a slow wave, a 6 mm scallop per fold, 4 mm jitter) between narrow tears 5..20 cm deep whose tips sit
        on a column, not per-column teeth. Front and back skins 3 mm apart, closed at the two side edges only: no top
        face (hidden under the rod) and no hem face, whose smoothing tilted the front skin's normals (wave-2 review:
        the folds shaded flat, the hem was a sawtooth)."""
        zc, amp, th = 0.080, 0.016, 0.003
        step = fold / 6
        k = math.floor((xl - ring_x0) / step) + 1
        xs = [xl]
        while ring_x0 + k * step < xr - 0.25 * step:
            if ring_x0 + k * step > xl + 0.25 * step:
                xs.append(ring_x0 + k * step)
            k += 1
        xs.append(xr)
        n = len(xs)

        def depth(x):  # fold depth, varying smoothly from crest to crest
            c = (x - ring_x0) / fold
            j = math.floor(c)
            t = c - j
            t = t * t * (3 - 2 * t)
            return amp * (0.75 + 0.45 * ((1 - t) * C.hash01(j, seed) + t * C.hash01(j + 1, seed)))
        tears = {}  # column index -> (depth m, half-width in columns)
        k = 2 + int(3 * C.hash01(seed, 7.0))
        while k < n - 2:
            tears[k] = (0.05 + 0.15 * C.hash01(k, seed + 1.3), 1.3 + 1.2 * C.hash01(k, seed + 2.7))
            k += 4 + int(5 * C.hash01(k, seed + 4.1))

        def tear_cut(i):
            return max([d * max(0.0, 1.0 - abs(i - c) / hw) ** 1.3 for c, (d, hw) in tears.items()] + [0.0])
        verts, faces = [], []
        for i, x in enumerate(xs):
            u = (x - xl) / (xr - xl)
            ph = math.cos(2 * math.pi * (x - ring_x0) / fold)
            s = depth(x) * ph
            ln = (length + rag * (0.6 * math.sin(u * 5.3 + seed) + 0.4 * math.sin(u * 13.7 + 2.1 * seed))
                  + 0.006 * ph + 0.004 * (2 * C.hash01(i, seed + 0.5) - 1) - tear_cut(i))
            xb = x + 0.012 * math.sin(u * 4.1 + seed)  # folds drift sideways toward the hem
            verts += [(x, top, zc + s), (xb, top - ln, zc + 0.7 * s), (x, top, zc + s - th), (xb, top - ln, zc + 0.7 * s - th)]
        for i in range(n - 1):
            a, b = 4 * i, 4 * (i + 1)
            faces += [[a, a + 1, b + 1, b], [a + 2, b + 2, b + 3, a + 3]]  # front (+Z), back (-Z)
        e = 4 * (n - 1)
        faces += [[0, 2, 3, 1], [e, e + 1, e + 3, e + 2]]  # side edges (-X, +X)
        p.poly_faces(verts, faces, "curtain", recalc=False)
    curtain(x0 + 0.03, -0.12, y1 - 0.035, 1.02, 0.06, 1.0)
    curtain(0.42, x1 - 0.03, y1 - 0.035, 0.55, 0.05, 4.0)
    cut = (x0 - 0.10, x1 + 0.10)
    trims(p, chair_cut=[cut])
    return p


CALL_X, CALL_Y = ELEV_W / 2 + 0.20, 1.10  # call-button panel centre (where level/view.ts puts the call point)


def piece_elevator():
    """Lean since wave 2 (890 -> under 600 triangles with its children): chamfered extrusions for the marble
    surround, a 12-step dial, single-quad ticks, plain boxes where a 2 mm bevel was invisible."""
    p = C.Part()
    x0, x1 = -ELEV_W / 2, ELEV_W / 2
    wall_slab(p, [(x0, x1, 0.0, DH)], opening_mat="marble_top")
    # marble surround
    sw = 0.10
    chbar(p, "Y", 0.0, DH + sw, x0 - sw, x0, T, T + 0.016, "marble_top")
    chbar(p, "Y", 0.0, DH + sw, x1, x1 + sw, T, T + 0.016, "marble_top")
    chbar(p, "X", x0, x1, DH, DH + sw, T, T + 0.016, "marble_top")
    # shaft back plate and threshold
    p.box((x0, 0.0, 0.0), (x1, DH, 0.004), "metal_painted")
    p.box((x0, 0.0, 0.004), (x1, 0.006, T + 0.012), "metal_chrome")
    # floor indicator: brass half-dial
    cy = DH + sw + 0.07
    arc = [(0.15 * math.cos(math.pi * i / 12), cy + 0.15 * math.sin(math.pi * i / 12)) for i in range(13)]
    p.extrude(arc, T, T + 0.008, "brass", axis="Z")
    p.box((-0.16, cy - 0.012, T), (0.16, cy, T + 0.010), "brass")
    for i in range(7):  # floor ticks: single quads 1 mm proud of the dial face
        a = math.pi * (0.12 + 0.76 * i / 6)
        r_, t_ = C.Vector((math.cos(a), math.sin(a), 0.0)) * 0.006, C.Vector((-math.sin(a), math.cos(a), 0.0)) * 0.006
        c_ = C.Vector((0.125 * math.cos(a), cy + 0.125 * math.sin(a), T + 0.009))
        p.poly_faces([c_ - r_ - t_, c_ + r_ - t_, c_ + r_ + t_, c_ - r_ + t_], [[0, 1, 2, 3]], "metal_painted", recalc=False)
    # call panel
    p.box((CALL_X - 0.04, CALL_Y - 0.10, T), (CALL_X + 0.04, CALL_Y + 0.10, T + 0.006), "brass")
    p.cyl((CALL_X, CALL_Y - 0.04, T + 0.006), 0.012, 0.006, "plastic_white", segs=8, axis="Z")
    p.cyl((CALL_X, CALL_Y + 0.04, T + 0.006), 0.012, 0.006, "plastic_white", segs=8, axis="Z")
    cut = (x0 - sw, x1 + sw)
    trims(p, base_cut=[cut], chair_cut=[cut], pic_cut=[(-0.2, 0.2), cut])
    return p, cy


def elevator_leaf(side):
    p = C.Part()
    w = ELEV_W / 2
    c_ = 0.002  # octagonal section (all four long edges chamfered) extruded up: 28 triangles
    p.extrude([(-w / 2 + c_, -0.015), (w / 2 - c_, -0.015), (w / 2, -0.015 + c_), (w / 2, 0.015 - c_), (w / 2 - c_, 0.015),
               (-w / 2 + c_, 0.015), (-w / 2, 0.015 - c_), (-w / 2, -0.015 + c_)], 0.004, DH - 0.004, "metal_chrome", axis="Y")
    # brushed panel lines (shallow grooves read in AO) on both faces
    for y in (0.75, 1.5):
        p.box((-w / 2 + 0.03, y - 0.004, 0.015), (w / 2 - 0.03, y + 0.004, 0.017), "metal_chrome")
        p.box((-w / 2 + 0.03, y - 0.004, -0.017), (w / 2 - 0.03, y + 0.004, -0.015), "metal_chrome")
    return p


def elevator_needle():
    p = C.Part()
    p.box((-0.004, 0.0, 0.0), (0.004, 0.115, 0.003), "metal_painted")
    p.cyl((0.0, 0.0, 0.0), 0.012, 0.006, "brass", segs=8, axis="Z")
    return p


# ------------------------------------------------------------------------------------------------ wave 2 pieces

POOL_D = K.get("poolDepth", 1.6)
POOL_WATER_Y = K.get("poolWaterY", -0.35)
POOL_COPING = K.get("poolCoping", 0.3)  # contract request: kit.json poolCoping (kit.json text says "0.3 m")
# Fire door frame face width = the wood doorway casing's (CAS_W). The level hangs door_out plaques from doorW/2 + 0.10
# (level/generator.ts placeSign), so the frame's outer edge (doorW/2 + FIRE_FW = 0.57) stays 3 cm clear of them (the
# wave-2 0.11 face covered their inner centimetre).
FIRE_FW = 0.07
# Steel transom panel between the frame legs above the head, 3 mm proud: the level's door_above_out plaques (6 mm
# proud, up to 0.75 wide over a stair door) and the exit sign sit on it, clear of the picture rail, which stops at the
# frame legs. ANCHOR_sign_stairs is on its face.
TRANSOM_P = 0.003
STAIRS_JBOX_X = DW / 2 + FIRE_FW + 0.05  # conduit + junction box beside the frame, outside every sign zone


def piece_stairs():
    """Stairwell door: the doorway opening (doorW x doorH) in a heavy pressed-steel fire door frame (7 cm face with a
    raised stop bead along the opening, 1.8 cm proud at most like every trim) whose legs run up to the ceiling around
    a flush steel transom panel above the head (the level's sign above the door goes on it; no rail or plate crosses
    it), steel lining in the reveal, a surface conduit to a junction box beside the frame, hinge anchors like the
    doorway. Its leaf is KIT_door_fire_leaf."""
    p = C.Part()
    x0, x1 = -DW / 2, DW / 2
    wall_slab(p, [(x0, x1, 0.0, DH)], opening_mat="metal_painted")
    f = FIRE_FW

    def section(e, s):
        """(across, z) section of the frame face, stepped 1.0 / 1.4 / 1.8 cm proud toward the opening; e = the opening
        edge, s = +1 when the face grows toward +across."""
        return [(e, T), (e + s * f, T), (e + s * f, T + 0.006), (e + s * (f - 0.006), T + 0.010), (e + s * 0.055, T + 0.010),
                (e + s * 0.050, T + 0.014), (e + s * 0.032, T + 0.014), (e + s * 0.027, T + 0.018), (e, T + 0.018)]
    for e, s in ((x0, -1), (x1, 1)):  # legs, floor to ceiling (the head and the transom panel sit between them)
        poly = section(e, s)
        p.extrude(poly if s < 0 else poly[::-1], 0.0, H, "metal_painted", axis="Y")
    p.extrude([(z, y) for (y, z) in section(DH, 1)], x0, x1, "metal_painted", axis="X")
    # transom panel: front face only (its edges are under the legs, the head and the ceiling)
    zp = T + TRANSOM_P
    p.poly_faces([(x0, DH + f, zp), (x1, DH + f, zp), (x1, H, zp), (x0, H, zp)], [[0, 1, 2, 3]], "metal_painted", recalc=False)
    # surface conduit from the ceiling to a junction box beside the frame, above the picture rail
    jx = STAIRS_JBOX_X
    p.box((jx - 0.035, 2.45, T), (jx + 0.035, 2.53, T + 0.016), "metal_painted")
    p.tube([(jx, 2.53, T + 0.008), (jx, H, T + 0.008)], 0.008, "metal_painted", segs=6, caps=False)
    p.box((jx - 0.02, 2.68, T), (jx + 0.02, 2.72, T + 0.017), "metal_painted")  # conduit clamp
    cut = (x0 - f, x1 + f)
    trims(p, base_cut=[cut], chair_cut=[cut], pic_cut=[cut])
    return p


def fire_leaf():
    """Stairwell fire door leaf, same frame as KIT_door_leaf (hinge axis at the origin, x in [0, w], 1 cm floor gap):
    pressed-steel slab with a wired-glass vision panel in glazing beads, push plates and kick plates on BOTH faces (it
    may swing either way), three hinge knuckles on the hinge edge and an overhead closer on the +Z head."""
    p = C.Part()
    w = DW - LEAF_GAP_W
    h0 = LEAF_GAP_H / 2
    h1 = h0 + DH - LEAF_GAP_H
    t = LEAF_T / 2
    vx0, vx1, vy0, vy1 = w / 2 - 0.09, w / 2 + 0.09, 1.22, 1.82
    polys = C.grid_polys([0.0, vx0, vx1, w], [h0, vy0, vy1, h1], lambda cx, cy: not (vx0 < cx < vx1 and vy0 < cy < vy1))
    p.slab(polys, -t, t, "metal_painted", "metal_painted", lambda a, b: "metal_painted")
    p.slab([[(vx0, vy0), (vx1, vy0), (vx1, vy1), (vx0, vy1)]], -0.003, 0.003, "glass", "glass", lambda a, b: None)
    hw, hh, cy = (vx1 - vx0) / 2 + 0.014, (vy1 - vy0) / 2 + 0.014, (vy0 + vy1) / 2
    for sg in (1, -1):  # glazing beads, overlapping the glass edge by 4 mm
        p.frame(w / 2, cy, hw, hh, [(0.0, sg * t), (0.018, sg * t), (0.018, sg * (t + 0.004)), (0.006, sg * (t + 0.008)),
                                    (0.0, sg * (t + 0.006))], "metal_painted")
        za, zb = sorted((sg * t, sg * (t + 0.002)))
        p.box((w - 0.17, 1.00, za), (w - 0.07, 1.32, zb), "metal_chrome")  # push plate
        p.box((0.03, h0 + 0.02, za), (w - 0.03, 0.27, zb), "metal_chrome")  # kick plate
    for y in (0.22, 1.05, 1.88):  # hinge knuckles on the hinge edge
        p.cyl((0.0, y, 0.0), 0.007, 0.09, "metal_chrome", segs=8)
    p.box((0.08, 1.95, t), (0.36, 2.02, t + 0.045), "metal_painted", bevel=0.006)  # closer
    return p


def piece_pool_basin():
    """One pool cell: water surface quad at poolWaterY (M_pool_water) over the basin floor quad at -poolDepth
    (M_pool_tile), both facing up, x, z in [-cell/2, cell/2], no side walls (KIT_pool_side makes the edges)."""
    p = C.Part()
    for y, m in ((POOL_WATER_Y, "pool_water"), (-POOL_D, "pool_tile")):
        p.poly_faces([(-HX, y, HX), (HX, y, HX), (HX, y, -HX), (-HX, y, -HX)], [[0, 1, 2, 3]], m, recalc=False)
    return p


def piece_pool_side():
    """Edge of a pool cell, placed like a half-wall (edge line z = 0, +Z into the pool cell): a bullnosed stone coping
    over z in [0, poolCoping] whose top is at y = 0 on the edge line (flush with the walkable floor) and falls 8 mm
    toward the water, then the tiled wall face 5 cm under the coping's nose down to -poolDepth with a small cove into
    the basin floor. The coping top FALLS (not flat) so two pieces meeting at an inner corner intersect along the
    diagonal instead of z-fighting over their 0.3 x 0.3 m overlap. The wall face is one-sided (behind it is earth
    under the neighbour's floor); at an inner corner each face's end is hidden behind the other one."""
    p = C.Part()
    cw, th = POOL_COPING, 0.05
    k = 0.008 / cw

    def ytop(z):
        return -k * z
    p.extrude([(0.0, -th), (cw - 0.015, -th), (cw - 0.004, -th + 0.006), (cw, -th + 0.018), (cw, ytop(cw) - 0.012),
               (cw - 0.004, ytop(cw) - 0.003), (cw - 0.012, ytop(cw - 0.012)), (0.0, 0.0)], -HX, HX, "marble_top", axis="X")
    zf, cove = cw - 0.05, 0.05
    p.poly_faces([(-HX, -POOL_D + cove, zf), (HX, -POOL_D + cove, zf), (HX, -th, zf), (-HX, -th, zf)], [[0, 1, 2, 3]],
                 "pool_tile", recalc=False)
    p.poly_faces([(-HX, -POOL_D, zf + cove), (HX, -POOL_D, zf + cove), (HX, -POOL_D + cove, zf), (-HX, -POOL_D + cove, zf)],
                 [[0, 1, 2, 3]], "pool_tile", recalc=False)
    return p


def piece_damaged():
    """Plain wall with a ragged patch of plaster gone (exposed brick 2.2 cm behind the plaster face), a missing
    baseboard piece and a snapped chair rail."""
    from mathutils.geometry import tessellate_polygon
    p = C.Part()
    cxb, cyb, rxb, ryb = 0.25, 1.30, 0.55, 0.45
    n = 56
    hole = []
    for i in range(n):
        a = 2 * math.pi * i / n
        r = 1.0 + 0.16 * math.sin(3 * a + 1.0) + 0.09 * math.sin(7 * a + 2.0) + 0.05 * math.sin(13 * a + 0.4)
        r += 0.07 * (C.hash01(i, 3.0) - 0.5)
        hole.append((cxb + rxb * r * math.cos(a), cyb + ryb * r * math.sin(a)))
    outer = [(-HX, 0.0), (HX, 0.0), (HX, H), (-HX, H)]
    pts = outer + hole
    tris = tessellate_polygon([[(x, y, 0.0) for (x, y) in outer], [(x, y, 0.0) for (x, y) in hole]])
    verts = [(x, y, T) for (x, y) in pts]
    p.poly_faces(verts, [list(t) for t in tris], "wall", recalc=False)
    # tessellate_polygon winding is not guaranteed: make every plaster face point +Z (room side)
    for f in p.bm.faces:
        if f.material_index == p.mi("wall"):
            f.normal_update()
            if f.normal.z < 0:
                f.normal_flip()
    p.poly_faces([(-HX, 0, 0), (-HX, H, 0), (HX, H, 0), (HX, 0, 0)], [[0, 1, 2, 3]], "wall", recalc=False)  # back
    p.poly_faces([(-HX, 0, 0), (-HX, 0, T), (-HX, H, T), (-HX, H, 0)], [[0, 1, 2, 3]], "wall", recalc=False)  # -X end
    p.poly_faces([(HX, 0, T), (HX, 0, 0), (HX, H, 0), (HX, H, T)], [[0, 1, 2, 3]], "wall", recalc=False)  # +X end
    bz = T - 0.022
    # broken plaster edge: walls of the hole, facing inward (toward the hole centre)
    edge_v, edge_f = [], []
    for i in range(n):
        (xa, ya), (xb, yb) = hole[i], hole[(i + 1) % n]
        k = len(edge_v)
        edge_v += [(xa, ya, T), (xb, yb, T), (xb, yb, bz), (xa, ya, bz)]
        edge_f.append([k, k + 1, k + 2, k + 3])
    faces = p.poly_faces(edge_v, edge_f, "wall", recalc=False)
    for f in faces:
        f.normal_update()
        mid = f.calc_center_median()
        to_c = C.Vector((cxb - mid.x, cyb - mid.y, 0.0))
        if f.normal.dot(to_c) < 0:
            f.normal_flip()
    bf = p.poly_faces([(x, y, bz) for (x, y) in hole], [list(range(n))], "brick", recalc=False)
    for f in bf:
        f.normal_update()
        if f.normal.z < 0:
            f.normal_flip()
    trims(p, base_cut=[(-0.35, 0.18)], chair_cut=[(-0.08, 0.62)])
    return p


def piece_arch():
    """Vertical jambs at x = +-archW/2 up to archH, then a flat elliptic arch whose band stays 8 cm under the
    ceiling: the level's collision opening (archW x archH rectangle) is entirely inside the visible opening."""
    p = C.Part()
    w = 0.07  # archivolt band width
    a, spring = ARCH_W / 2, ARCH_H
    rise = max(0.10, min(0.30, H - spring - w - 0.08))
    n = 16
    pts = [(-a * math.cos(math.pi * i / n), spring + rise * math.sin(math.pi * i / n)) for i in range(n + 1)]
    polys = [[(-HX, 0.0), (-a, 0.0), (-a, spring), (-HX, spring)], [(-HX, spring), (-a, spring), (-a, H), (-HX, H)],
             [(a, 0.0), (HX, 0.0), (HX, spring), (a, spring)], [(a, spring), (HX, spring), (HX, H), (a, H)]]
    for i in range(n):
        (xa, ya), (xb, yb) = pts[i], pts[i + 1]
        polys.append([(xa, ya), (xb, yb), (xb, H), (xa, H)])
    p.slab(polys, 0.0, T, "wall", "wall", side_mat_factory("wall"))
    # archivolt trim following the opening
    band = [[(-a - w, 0.0), (-a, 0.0), (-a, spring), (-a - w, spring)], [(a, 0.0), (a + w, 0.0), (a + w, spring), (a, spring)]]
    for i in range(n):
        t0, t1 = math.pi * (1 - i / n), math.pi * (1 - (i + 1) / n)
        i0 = (a * math.cos(t0), spring + rise * math.sin(t0))
        i1 = (a * math.cos(t1), spring + rise * math.sin(t1))
        o0 = ((a + w) * math.cos(t0), spring + (rise + w) * math.sin(t0))
        o1 = ((a + w) * math.cos(t1), spring + (rise + w) * math.sin(t1))
        band.append([i1, o1, o0, i0])  # CCW
    p.slab(band, T, T + 0.016, "trim", None, lambda a_, b_: "trim")
    cut = (-a - w, a + w)
    trims(p, base_cut=[cut], chair_cut=[cut], pic_cut=[cut])
    return p


def piece_pillar():
    p = C.Part()
    h = PIL / 2 + PILLAR_PROUD
    p.box((-h, 0.0, -h), (h, H, h), "wall")
    # the wall trim profiles (z = distance from the pillar centre; T = the nominal face) mitred around the pillar,
    # 2 mm prouder and 1.5 mm taller per side than the wall trims they cover
    rings = (prof_base(p=BASE_P + 0.002, h=BASE_H + 0.0015), prof_chair(p=CHAIR_P + 0.002, h=CHAIR_H + 0.003),
             prof_pic(p=PIC_P + 0.002, h=PIC_H + 0.003))
    for prof in rings:
        p.frame(0.0, 0.0, PIL / 2, PIL / 2, [(PIL / 2 - z, y) for (z, y) in prof], "trim", xf=C.rot("X", -90))
    return p


def lever(p, x, y, zf, sgn):
    """Brass lever handle on a backplate, on the face at z = zf (sgn = +1 front, -1 back), lever toward the hinge."""
    p.box((x - 0.022, y - 0.12, min(zf, zf + sgn * 0.006)), (x + 0.022, y + 0.10, max(zf, zf + sgn * 0.006)), "brass", bevel=0.003)
    z1 = zf + sgn * 0.006
    p.cyl((x, y, z1), 0.016, 0.012, "brass", segs=12, axis="Z" if sgn > 0 else "-Z", r2=0.012)
    p.tube([(x, y, z1 + sgn * 0.010), (x, y, z1 + sgn * 0.045), (x - 0.02, y, z1 + sgn * 0.055), (x - 0.12, y, z1 + sgn * 0.058)],
           0.009, "brass", segs=10)
    p.sphere((x, y - 0.07, z1 + sgn * 0.001), (0.006, 0.010, 0.002), "wood_dark", segs=8, rings=4)  # keyhole


def door_leaf():
    p = C.Part()
    w, h0 = DW - LEAF_GAP_W, LEAF_GAP_H / 2
    h1 = h0 + DH - LEAF_GAP_H
    t = LEAF_T / 2
    sw = 0.12
    p.box((0.0, h0, -t), (sw, h1, t), "wood_dark", bevel=0.003)
    p.box((w - sw, h0, -t), (w, h1, t), "wood_dark", bevel=0.003)
    rails = [(h0, 0.23), (0.95, 1.10), (1.48, 1.66), (1.95, h1)]
    for (ya, yb) in rails:
        p.box((sw, ya, -t), (w - sw, yb, t), "wood_dark", bevel=0.003)
    mx0, mx1 = w / 2 - 0.03, w / 2 + 0.03
    rows = [(rails[i][1], rails[i + 1][0]) for i in range(3)]
    for (ya, yb) in rows:
        p.box((mx0, ya, -t), (mx1, yb, t), "wood_dark", bevel=0.003)
        for (xa, xb) in ((sw, mx0), (mx1, w - sw)):
            p.box((xa, ya, -0.0145), (xb, yb, 0.0145), "wood_dark")  # recessed field
            p.box((xa + 0.025, ya + 0.025, -0.019), (xb - 0.025, yb - 0.025, 0.019), "wood_dark", bevel=0.012)  # raised
    for sgn in (1, -1):
        lever(p, w - 0.065, 1.02, sgn * t, sgn)
    p.cyl((w / 2, 1.80, -t - 0.002), 0.011, LEAF_T + 0.004, "brass", segs=12, axis="Z")  # peephole
    return p


def double_leaf():
    p = C.Part()
    w = (DDW - LEAF_GAP_W) / 2 - 0.005
    h0 = LEAF_GAP_H / 2
    h1 = h0 + DH - LEAF_GAP_H
    t = LEAF_T / 2
    sw = 0.10
    p.box((0.0, h0, -t), (sw, h1, t), "wood_dark", bevel=0.003)
    p.box((w - sw, h0, -t), (w, h1, t), "wood_dark", bevel=0.003)
    rails = [(h0, 0.30), (0.78, 0.90), (1.98, h1)]
    for (ya, yb) in rails:
        p.box((sw, ya, -t), (w - sw, yb, t), "wood_dark", bevel=0.003)
    # lower raised panel
    p.box((sw, 0.30, -0.0145), (w - sw, 0.78, 0.0145), "wood_dark")
    p.box((sw + 0.03, 0.33, -0.019), (w - sw - 0.03, 0.75, 0.019), "wood_dark", bevel=0.012)
    # glazed upper part: 2 x 3 lites
    gx0, gx1, gy0, gy1 = sw, w - sw, 0.90, 1.98
    p.box((gx0, gy0, -0.003), (gx1, gy1, 0.003), "glass")
    bar = 0.03
    xm = (gx0 + gx1) / 2
    p.box((xm - bar / 2, gy0, -0.016), (xm + bar / 2, gy1, 0.016), "wood_dark", bevel=0.003)
    for k in (1, 2):
        ym = gy0 + (gy1 - gy0) * k / 3
        p.box((gx0, ym - bar / 2, -0.016), (xm - bar / 2, ym + bar / 2, 0.016), "wood_dark", bevel=0.003)
        p.box((xm + bar / 2, ym - bar / 2, -0.016), (gx1, ym + bar / 2, 0.016), "wood_dark", bevel=0.003)
    # brass push plates and kick plates on both faces
    for sgn in (1, -1):
        za, zb = sorted((sgn * t, sgn * (t + 0.003)))
        p.box((w - 0.09, 1.05, za), (w - 0.02, 1.35, zb), "brass", bevel=0.001)
        p.box((0.02, h0 + 0.02, za), (w - 0.02, 0.24, zb), "brass", bevel=0.001)
    return p


def exit_leaf():
    p = C.Part()
    w = DW - LEAF_GAP_W
    h0 = LEAF_GAP_H / 2
    h1 = h0 + DH - LEAF_GAP_H
    t = LEAF_T / 2
    p.box((0.0, h0, -t), (w, h1, t), "metal_painted", bevel=0.004, segs=2)
    # push bar (panic hardware) on the +Z face
    for (xa, xb) in ((0.08, 0.16), (w - 0.16, w - 0.08)):
        p.box((xa, 0.96, t), (xb, 1.07, t + 0.065), "metal_painted", bevel=0.006, segs=2)
    p.box((0.16, 0.985, t + 0.025), (w - 0.16, 1.045, t + 0.06), "metal_chrome", bevel=0.006, segs=2)
    p.box((0.03, h0 + 0.02, t), (w - 0.03, 0.27, t + 0.002), "metal_chrome")  # kick plate
    # door closer on the head of the +Z face
    p.box((0.10, 1.93, t), (0.38, 2.01, t + 0.05), "metal_painted", bevel=0.008, segs=2)
    return p


# ------------------------------------------------------------------------------------------------ build

def build():
    C.reset_scene()
    roots = {}

    def add(name, part, **kw):
        ob = C.make_object(name, part, **kw)
        roots[name] = ob
        return ob

    add("KIT_floor", piece_floor())
    add("KIT_ceiling", piece_ceiling())
    add("KIT_wall", piece_wall())
    add("KIT_wall_window", piece_window())
    dw = add("KIT_wall_doorway", piece_doorway())
    db = add("KIT_wall_double", piece_double())
    ex = add("KIT_wall_exit", piece_exit())
    ep, dial_y = piece_elevator()
    el = add("KIT_wall_elevator", ep)
    add("KIT_wall_damaged", piece_damaged())
    add("KIT_wall_arch", piece_arch())
    add("KIT_pillar", piece_pillar())
    leaf = add("KIT_door_leaf", door_leaf())
    add("KIT_door_double_leaf", double_leaf())
    add("KIT_door_exit_leaf", exit_leaf())
    st = add("KIT_wall_stairs", piece_stairs())
    add("KIT_door_fire_leaf", fire_leaf())
    add("KIT_pool_basin", piece_pool_basin())
    add("KIT_pool_side", piece_pool_side())
    C.make_object("KIT_elevator_leaf_L", elevator_leaf("L"), parent=el, loc=(-ELEV_W / 4, 0.0, 0.05))
    C.make_object("KIT_elevator_leaf_R", elevator_leaf("R"), parent=el, loc=(ELEV_W / 4, 0.0, 0.05))
    C.make_object("KIT_elevator_needle", elevator_needle(), parent=el, loc=(0.0, dial_y, T + 0.008))
    # Node names are unique per GLB (Blender object names), so anchors carry the piece as a suffix:
    # the runtime finds them by PREFIX inside the piece (ANCHOR_hinge_L*, ANCHOR_hinge_R*).
    for ob, ow, tag in ((dw, DW, "doorway"), (ex, DW, "exit"), (db, DDW, "double"), (st, DW, "stairs")):
        C.make_empty("ANCHOR_hinge_L_" + tag, ob, (-ow / 2 + LEAF_GAP_W / 2, 0.0, 0.0))
        C.make_empty("ANCHOR_hinge_R_" + tag, ob, (ow / 2 - LEAF_GAP_W / 2, 0.0, 0.0), rot_three=("Y", 180))
    sign_mount = C.PROPS["props"]["exit_sign"].get("mount", 2.35)
    C.make_empty("ANCHOR_sign", ex, (0.0, sign_mount, T + 0.010))
    C.make_empty("ANCHOR_sign_stairs", st, (0.0, sign_mount, T + TRANSOM_P))  # on the transom panel's face
    C.make_empty("ANCHOR_call", el, (CALL_X, CALL_Y, T + 0.006))
    C.make_empty("ANCHOR_plaque", leaf, ((DW - LEAF_GAP_W) / 2, 1.57, LEAF_T / 2 + 0.001))
    return roots


def context_for(name, ob, coll):
    """Occluders around a piece placed at the origin of its bake slot (three-space, relative)."""
    ctx = []
    walls = name.startswith("KIT_wall")
    if name in ("KIT_floor", "KIT_ceiling", "KIT_pool_basin"):
        pass  # coplanar neighbour tiles cannot occlude a plane; a coplanar occluder only adds self-hit noise
    elif name == "KIT_pool_side":
        # basin floor under the pool cell + the neighbouring pool sides along the run (coping and wall); the water is
        # not an occluder for ambient light, and the walkable floor behind the edge line is level with the coping
        cw, zf = POOL_COPING, POOL_COPING - 0.05
        ctx.append(((-3 * HX, -POOL_D - 0.05, 0.0), (3 * HX, -POOL_D, CELL)))
        for sx in (-1, 1):
            xa, xb = sorted((sx * HX, sx * 3 * HX))
            ctx.append(((xa, -0.05, 0.0), (xb, 0.0, cw)))
            ctx.append(((xa, -POOL_D, 0.0), (xb, -0.05, zf)))
    elif name.startswith("KIT_door"):
        ctx.append(((-1.5, -0.05, -1.5), (2.5, 0.0, 1.5)))
    else:
        ctx.append(((-3 * HX, -0.05, -CELL), (3 * HX, 0.0, CELL)))  # floor, both cells
        ctx.append(((-3 * HX, H, -CELL), (3 * HX, H + 0.05, CELL)))  # ceiling
    if walls:
        ctx.append(((-3 * HX, 0.0, 0.0), (-HX, H, T)))  # neighbours along the run
        ctx.append(((HX, 0.0, 0.0), (3 * HX, H, T)))
    return ctx


def back_half(name):
    """Hole list of the matching half-wall behind (None = nothing behind: window to the outside, exit, shaft)."""
    return {
        "KIT_wall": [], "KIT_wall_damaged": [],
        "KIT_wall_doorway": [(-DW / 2, DW / 2, 0.0, DH)],
        "KIT_wall_double": [(-DDW / 2, DDW / 2, 0.0, DH)],
        "KIT_wall_stairs": [(-DW / 2, DW / 2, 0.0, DH)],
    }.get(name)


def main():
    roots = build()
    expected = {}
    for n in roots:
        if n == "KIT_floor":
            expected[n] = ((-HX, 0, -HX), (HX, 0, HX))
        elif n == "KIT_ceiling":
            expected[n] = ((-HX, H, -HX), (HX, H, HX))
        elif n == "KIT_pillar":
            expected[n] = ((-PIL / 2, 0, -PIL / 2), (PIL / 2, H, PIL / 2))
        elif n.startswith("KIT_wall"):
            expected[n] = ((-HX, 0, 0), (HX, H, T))
        elif n == "KIT_pool_basin":
            expected[n] = ((-HX, -POOL_D, -HX), (HX, POOL_WATER_Y, HX))
        elif n == "KIT_pool_side":
            expected[n] = ((-HX, -POOL_D, 0), (HX, 0, POOL_COPING))
    C.report_nodes(list(roots.values()), expected)

    meshes = [o for r in roots.values() for o in C.descendants(r) if o.type == "MESH"]
    def hidden(ob, c, n):
        # a half-wall's back on the edge line is covered by the neighbour's half-wall (or faces the void), its slab
        # ends by the next piece or the pillar: small islands, filled with the median AO after the bake.
        # The pool coping's back (under the neighbour's floor) and its ends (against the next pool side) likewise.
        if ob.name == "KIT_pool_side":
            return (abs(c.z) < 0.003 and n.z < -0.9) or (abs(abs(c.x) - HX) < 0.003 and abs(n.x) > 0.9)
        if not ob.name.startswith("KIT_wall") or ob.parent is not None:
            return False
        return (abs(c.z) < 0.003 and n.z < -0.9) or (abs(abs(c.x) - HX) < 0.003 and abs(n.x) > 0.9 and c.z < T + 1e-3)

    C.lightmap_uvs(meshes, hidden=None if "--no-shrink" in sys.argv else hidden, size=AO_SIZE)

    # bake slots: pieces 12 m apart along X, each with its own context
    coll = bpy.data.collections.new("CTX")
    bpy.context.scene.collection.children.link(coll)
    for k, (name, ob) in enumerate(roots.items()):
        ox = k * 12.0
        ob.location = C.T(ox, 0.0, 0.0)
        for i, (mn, mx) in enumerate(context_for(name, ob, coll)):
            C.context_plane("CTX_%s_%d" % (name, i), (mn[0] + ox, mn[1], mn[2]), (mx[0] + ox, mx[1], mx[2]), coll)
        holes = back_half(name)
        if holes is not None:
            p = C.Part()
            xs, ys = {-HX, HX}, {0.0, H}
            for (x0, x1, y0, y1) in holes:
                xs |= {x0, x1}
                ys |= {y0, y1}
            p.slab(C.grid_polys(sorted(xs), sorted(ys), lambda cx, cy: not any(
                x0 < cx < x1 and y0 < cy < y1 for (x0, x1, y0, y1) in holes)), -T, 0.0, "ctx", "ctx")
            C.make_object("CTX_%s_back" % name, p, loc=(ox, 0.0, 0.0), collection=coll)
    img = C.bake_ao(meshes, AO_SIZE, "AO_kit", AO_DIST)
    for ob in roots.values():
        ob.location = (0.0, 0.0, 0.0)
    for o in [o for o in bpy.data.objects if o.name.startswith("CTX_")]:
        bpy.data.objects.remove(o)
    bpy.data.collections.remove(coll)
    bpy.context.view_layer.update()
    if "--save-ao" in sys.argv:
        out = sys.argv[sys.argv.index("--save-ao") + 1]
        img.filepath_raw = out
        img.file_format = "PNG"
        img.save()
    C.export_glb(os.path.join(C.MODELS_DIR, "kit.glb").replace("\\", "/"), list(roots.values()))
    C.report_nodes(list(roots.values()), expected)
    print("KIT=OK")


main()
