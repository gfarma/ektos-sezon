"""Props, pickups and hand-held gear -> public/assets/models/{props,items,held}.glb. Run: node tools/blender.mjs props

ORIGIN CONVENTION (binding for the runtime; checked by tools/rules/glb-props.mjs). Node local frame = three-space,
metres, front of the object = +Z, size = props.json "size" [x, y, z] within 1 cm:
- floor props (placement "floor") and "surface" props: origin at the floor (surface) contact centre; bottom at y = 0;
  x in [-w/2, w/2], z in [-d/2, d/2].
- wall props (placement "wall"): origin at the centre of the BACK face, at the BOTTOM of the prop: x in [-w/2, w/2],
  y in [0, h], z in [0, d] (back on the wall plane z = 0). The runtime raises the origin to props.json "mount"
  (0 when absent: standing on the floor against the wall).
- ceiling props: origin at the TOP centre (touching the ceiling), hanging down: y in [-h, 0].
- items: like floor props (resting on a surface, bottom at y = 0).
- handheld: centred on all axes, front (lens / beam) +Z.
Children the runtime animates or attaches to (find ANCHOR_* by PREFIX inside the prop, names carry a suffix because
node names are unique per GLB):
- PROP_wardrobe_door (louvered, hinge axis at its origin on the +X edge; door extends to -X; see-through slats),
  PROP_suite_wardrobe_door (wave 2: same frame, 0.678 m wide, louvred upper part at eye height) and
  PROP_locker_door (hinge at its +X edge, vent slits at eye height): open with a POSITIVE rotation about local Y.
  PROP_fuse_panel_door (hinge at its -X edge, extends to +X): opens with a NEGATIVE rotation about local Y (a
  positive one swings it into the panel). PROP_nightstand_drawer slides +Z.
- ITEM_room_key (wave 2): '214' is inlaid in brass on the fob top, upright read from the +Z side (up = -Z), like
  ITEM_note.
- ANCHOR_fuse_0..2 in the fuse panel: socket face; the anchor's +Y points out of the panel (+Z), so ITEM_fuse
  parented with an identity transform stands screwed into its socket.
- ANCHOR_light_<kind> at props.json "lightAnchor"; ANCHOR_lens at handheld.camcorder "lensAnchor";
  ANCHOR_light_flashlight at handheld.flashlight "lightAnchor"; ANCHOR_grip_<kind> where the right hand holds it.
UV0 in metres except decal materials (portrait_canvas, paper_poster, paper_note, crt_screen, exit_sign_emissive) which
get 0..1 over their faces, projected along their dominant face direction (+Z for wall decals and screens, +Y for the
note lying flat): with the glTF / GLTFLoader convention (texture.flipY = false) the image is upright and not mirrored
seen from the front (the note read from its +Z side). UV1 = one AO atlas per GLB (occlusionTexture, TEXCOORD_1);
hidden contact faces (bottoms on the floor, backs on the wall, tops on the ceiling) are filled with the median AO.
"""
import math
import os
import sys

sys.dont_write_bytecode = True  # no __pycache__ inside the repo
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import bpy  # noqa: E402
import common as C  # noqa: E402
from common import rot, move, rrect, ellipse, hash01  # noqa: E402

P = C.PROPS
H_ROOM = C.KIT["wallH"]
# atlas px (int = square, or (width, height)), AO distance m, bake samples. props: 4096 x 2048 since wave 2 (66 props
# in one atlas: at 2048 x 2048 the median texel density fell from 95 to 61 px/m and the wardrobe louvres went
# blotchy). Not 4096 x 4096: the Basis v2.5 encoder (ktx2-encoder) refuses more than 12 Mpix per image. tools/blender.mjs
# stores the props atlas as KTX2 UASTC (BC7 on the GPU, 1 byte/texel): half the GPU memory of wave 1's 2048 JPEG.
AO = {"props": ((4096, 2048), 0.45, 40), "items": (512, 0.12, 64), "held": (512, 0.06, 64)}


def S(kind, group="props"):
    return P[group][kind]["size"]


# ================================================================================================ shared bits

def crt(p, cx, y0, z0, w, h, d, shell="plastic_old"):
    """CRT TV standing at y0, back at z0, front at z0 + d, centred on cx. Bulging screen, tapered back."""
    zf = z0 + d
    fd = d * 0.42  # front cabinet depth
    bz = 0.03  # bezel depth
    p.box((cx - w / 2, y0, zf - fd), (cx + w / 2, y0 + h, zf - bz), shell, bevel=0.015, segs=2)
    bw, bh = w * 0.72, h * 0.72
    p.box((cx - bw / 2, y0 + 0.02, z0), (cx + bw / 2, y0 + 0.02 + bh, zf - fd), shell, bevel=0.03, segs=2)
    # bezel with a real opening, convex screen sitting in it
    sw, sh = w * 0.74, h * 0.66
    sy0 = y0 + h * 0.24
    xs = [cx - w / 2, cx - sw / 2, cx + sw / 2, cx + w / 2]
    ys = [y0, sy0, sy0 + sh, y0 + h]
    polys = C.grid_polys(xs, ys, lambda a, b: not (cx - sw / 2 < a < cx + sw / 2 and sy0 < b < sy0 + sh))
    p.slab(polys, zf - bz, zf, shell, None, lambda a, b: shell)

    def scr(u, v):
        x = cx - sw / 2 + sw * u
        y = sy0 + sh * v
        bul = 0.016 * (1 - (2 * u - 1) ** 2) * (1 - (2 * v - 1) ** 2)
        return (x, y, zf - bz + 0.004 + bul)
    p.sheet(scr, 8, 6, "crt_screen", thick=0.004)
    # control strip under the screen: buttons + speaker grille slots
    for i in range(4):
        p.box((cx + w * 0.12 + i * 0.03, y0 + 0.035, zf), (cx + w * 0.12 + i * 0.03 + 0.018, y0 + 0.05, zf + 0.004), shell)
    for i in range(5):
        p.box((cx - w * 0.4, y0 + 0.03 + i * 0.012, zf - 0.003), (cx - w * 0.1, y0 + 0.036 + i * 0.012, zf + 0.001), shell)


def knob(p, x, y, z, r, mat, depth=0.02):
    p.cyl((x, y, z), r * 0.45, depth * 0.55, mat, segs=8, axis="Z")
    p.sphere((x, y, z + depth * 0.7), (r, r, r * 0.7), mat, segs=10, rings=6)


def legs4(p, xs, zs, y0, y1, r0, r1, mat, segs=8):
    for x in xs:
        for z in zs:
            p.cyl((x, y0, z), r0, y1 - y0, mat, segs=segs, r2=r1)


# ================================================================================================ beds

def bed(kind, velvet=False):
    """Bed centred on the origin (floor placement). velvet=True (bed_king): an upholstered, button-tufted velvet
    headboard between the posts instead of the wooden panels, and a velvet bolster on the spread."""
    w, h, d = S(kind)
    p = C.Part()
    hz0, hz1 = -d / 2, -d / 2 + 0.06
    # headboard: posts + panel + cap
    p.box((-w / 2, 0.0, hz0), (-w / 2 + 0.07, h - 0.04, hz1), "wood_dark", bevel=0.006)
    p.box((w / 2 - 0.07, 0.0, hz0), (w / 2, h - 0.04, hz1), "wood_dark", bevel=0.006)
    if velvet:
        zp = hz1 + 0.035
        p.box((-w / 2 + 0.07, 0.36, hz0 + 0.005), (w / 2 - 0.07, h - 0.05, zp), "velvet", bevel=0.03, segs=2)
        for r, y in enumerate((0.62, 0.78, 0.94)):
            for i in range(5 - r % 2):
                x = -0.6 + 0.3 * i + 0.15 * (r % 2)
                p.sphere((x, y, zp - 0.003), (0.012, 0.012, 0.007), "velvet", segs=8, rings=4)
    else:
        p.box((-w / 2 + 0.07, 0.30, hz0 + 0.01), (w / 2 - 0.07, h - 0.05, hz1 - 0.01), "wood_dark")
    p.box((-w / 2, h - 0.04, hz0), (w / 2, h, hz1 + 0.01), "wood_dark", bevel=0.012, segs=2)
    npan = 0 if velvet else 2 if w > 1.2 else 1
    pw = (w - 0.14 - 0.06 * (npan + 1)) / max(npan, 1)
    for i in range(npan):
        x0 = -w / 2 + 0.07 + 0.06 + i * (pw + 0.06)
        p.box((x0, 0.62, hz1 - 0.01), (x0 + pw, h - 0.11, hz1 + 0.006), "wood_dark", bevel=0.01)
    # footboard
    fz0, fz1 = d / 2 - 0.05, d / 2
    p.box((-w / 2, 0.0, fz0), (-w / 2 + 0.06, 0.46, fz1), "wood_dark", bevel=0.006)
    p.box((w / 2 - 0.06, 0.0, fz0), (w / 2, 0.46, fz1), "wood_dark", bevel=0.006)
    p.box((-w / 2 + 0.06, 0.22, fz0 + 0.008), (w / 2 - 0.06, 0.44, fz1 - 0.008), "wood_dark", bevel=0.004)
    # side rails (leave the space under the bed open for hiding)
    for sx in (-1, 1):
        xa = sx * (w / 2 - 0.045)
        xb = sx * (w / 2 - 0.012)
        p.box((min(xa, xb), 0.24, hz1), (max(xa, xb), 0.38, fz0), "wood_dark", bevel=0.004)
    p.box((-w / 2 + 0.05, 0.30, hz1), (w / 2 - 0.05, 0.34, fz0), "wood_dark")  # slat deck
    # mattress
    my0, my1 = 0.34, 0.56
    p.box((-w / 2 + 0.05, my0, hz1 + 0.005), (w / 2 - 0.05, my1, fz0 - 0.005), "mattress", bevel=0.04, segs=3)
    # bedspread: over the top and down both sides, ends short of the pillows
    sx0, sx1 = -w / 2 + 0.016, w / 2 - 0.016
    top = my1 + 0.012
    drop = 0.30
    zs0, zs1 = hz1 + 0.42, fz0 + 0.01

    def spread(u, v):
        # u across: side drop -> top -> other side drop, v along the bed
        L = (top - drop) * 2 + (sx1 - sx0)
        s = u * L
        if s < top - drop:
            x, y = sx0, drop + s
        elif s < top - drop + (sx1 - sx0):
            x, y = sx0 + (s - (top - drop)), top
        else:
            x, y = sx1, top - (s - (top - drop) - (sx1 - sx0))
        z = zs0 + (zs1 - zs0) * v
        wr = 0.008 * math.sin(v * 17 + u * 9) * math.sin(u * math.pi) if abs(y - top) < 1e-6 else 0.0
        hang = 0.012 * math.sin(v * 23 + 1.3) if y < top - 0.02 else 0.0
        xo = (-1 if x < 0 else 1) * (0.003 + abs(hang)) if y < top - 0.02 else 0.0
        return (x + xo, y + wr, z)
    p.sheet(spread, 26, 18, "fabric_bed", thick=0.005)
    # turned-down fold
    p.box((sx0 + 0.005, top - 0.005, zs0 - 0.09), (sx1 - 0.005, top + 0.022, zs0 + 0.005), "fabric_bed", bevel=0.01, segs=2)
    # pillows
    npil = 2 if w > 1.2 else 1
    pw = (w - 0.2) / npil - 0.04
    for i in range(npil):
        x0 = -w / 2 + 0.1 + i * (pw + 0.04) + 0.02
        p.box((x0, my1 - 0.01, hz1 + 0.04), (x0 + pw, my1 + 0.11, hz1 + 0.40), "mattress", bevel=0.045, segs=3,
              xf=rot("X", -8, (x0, my1, hz1 + 0.2)))
    if velvet:  # bolster lying across the bed in front of the pillows
        p.cyl((-w / 2 + 0.16, top + 0.062, hz1 + 0.5), 0.065, w - 0.32, "velvet", segs=12, axis="X")
    return p, [], []


# ================================================================================================ storage

def louvers(p, x0, x1, y0, y1, zc, mat, pitch=0.04, depth=0.034, t=0.007, ang=33):
    y = y0 + pitch * 0.6
    while y < y1 - pitch * 0.4:
        p.boxc(((x0 + x1) / 2, y, zc), (x1 - x0, t, depth), mat, xf=rot("X", ang, ((x0 + x1) / 2, y, zc)))
        y += pitch


def wardrobe():
    w, h, d = S("wardrobe")
    p = C.Part()
    hw = w / 2
    zf = d - 0.032  # carcass front plane
    p.box((-hw, 0.08, 0.0), (-hw + 0.02, h - 0.05, zf), "wood_dark")
    p.box((hw - 0.02, 0.08, 0.0), (hw, h - 0.05, zf), "wood_dark")
    p.box((-hw + 0.02, 0.0, 0.0), (hw - 0.02, 0.012, zf), "wood_dark")  # base plate under the plinth
    p.box((-hw + 0.02, 0.08, 0.0), (hw - 0.02, 0.10, zf), "wood_dark")  # bottom
    p.box((-hw + 0.02, h - 0.07, 0.0), (hw - 0.02, h - 0.05, zf), "wood_dark")  # top
    p.box((-hw + 0.02, 0.10, 0.0), (hw - 0.02, h - 0.07, 0.012), "wood_dark")  # back
    p.box((-hw + 0.01, 0.012, 0.03), (hw - 0.01, 0.08, zf - 0.03), "wood_dark")  # plinth
    p.box((-hw, h - 0.05, 0.0), (hw, h, d), "wood_dark", bevel=0.012, segs=2)  # crown
    p.box((-hw + 0.02, 1.80, 0.012), (hw - 0.02, 1.82, zf - 0.02), "wood_dark")  # shelf
    p.tube([(-hw + 0.02, 1.72, 0.30), (hw - 0.02, 1.72, 0.30)], 0.012, "brass", segs=10)  # rod
    for x in (-0.3, 0.3):  # wire hangers, clear of the hide eye at x = 0
        hy = 1.72
        p.tube([(x, hy + 0.012, 0.30), (x, hy + 0.035, 0.30), (x + 0.02, hy + 0.04, 0.30), (x + 0.03, hy + 0.02, 0.30),
                (x + 0.005, hy - 0.06, 0.30), (x - 0.2, hy - 0.2, 0.30), (x + 0.2, hy - 0.2, 0.30), (x + 0.005, hy - 0.06, 0.30)],
               0.0025, "brass", segs=5, caps=True)
    # fixed louvered panel on the left, divider
    fx0, fx1 = -hw + 0.02, -0.21
    p.box((-0.21, 0.10, 0.012), (-0.19, h - 0.07, zf), "wood_dark")
    p.box((fx0, 0.10, zf), (fx0 + 0.04, h - 0.07, zf + 0.018), "wood_dark", bevel=0.003)
    p.box((fx1 - 0.04, 0.10, zf), (fx1, h - 0.07, zf + 0.018), "wood_dark", bevel=0.003)
    p.box((fx0 + 0.04, 0.10, zf), (fx1 - 0.04, 0.18, zf + 0.018), "wood_dark", bevel=0.003)
    p.box((fx0 + 0.04, h - 0.15, zf), (fx1 - 0.04, h - 0.07, zf + 0.018), "wood_dark", bevel=0.003)
    louvers(p, fx0 + 0.04, fx1 - 0.04, 0.18, h - 0.15, zf + 0.009, "wood_dark")
    # door (child): hinge on the +X edge, extends to -X
    door = C.Part()
    dw, dh = (hw - 0.02) + 0.19 - 0.002, h - 0.07 - 0.10
    door.box((-dw, 0.0, -0.009), (-dw + 0.045, dh, 0.009), "wood_dark", bevel=0.003)
    door.box((-0.045, 0.0, -0.009), (0.0, dh, 0.009), "wood_dark", bevel=0.003)
    door.box((-dw + 0.045, 0.0, -0.009), (-0.045, 0.08, 0.009), "wood_dark", bevel=0.003)
    door.box((-dw + 0.045, dh - 0.08, -0.009), (-0.045, dh, 0.009), "wood_dark", bevel=0.003)
    door.box((-dw + 0.045, 0.92, -0.009), (-0.045, 1.0, 0.009), "wood_dark", bevel=0.003)
    louvers(door, -dw + 0.045, -0.045, 0.08, 0.92, 0.0, "wood_dark")
    louvers(door, -dw + 0.045, -0.045, 1.0, dh - 0.08, 0.0, "wood_dark")
    knob(door, -dw + 0.06, 0.95, 0.009, 0.014, "brass", depth=0.012)
    for y in (0.15, dh - 0.15):  # hinges
        door.cyl((0.0, y, 0.0), 0.006, 0.07, "brass", segs=8)
    door_loc = (hw - 0.02, 0.10, zf + 0.009)
    return p, [("PROP_wardrobe_door", door, door_loc)], []


def nightstand():
    w, h, d = S("nightstand")
    p = C.Part()
    hw = w / 2
    zf = d - 0.025
    p.box((-hw, h - 0.03, 0.0), (hw, h, zf + 0.005), "wood_dark", bevel=0.008, segs=2)
    p.box((-hw + 0.005, 0.06, 0.0), (-hw + 0.025, h - 0.03, zf), "wood_dark")
    p.box((hw - 0.025, 0.06, 0.0), (hw - 0.005, h - 0.03, zf), "wood_dark")
    p.box((-hw + 0.025, 0.06, 0.0), (hw - 0.025, h - 0.03, 0.012), "wood_dark")
    p.box((-hw + 0.025, 0.06, 0.012), (hw - 0.025, 0.08, zf), "wood_dark")
    p.box((-hw + 0.025, 0.33, 0.012), (hw - 0.025, 0.35, zf), "wood_dark")
    for x in (-hw + 0.03, hw - 0.03):
        for z in (0.04, zf - 0.03):
            p.cyl((x, 0.0, z), 0.014, 0.06, "wood_dark", segs=8, r2=0.018)
    dr = C.Part()  # drawer (child), origin at its front-bottom centre
    dh = h - 0.03 - 0.35 - 0.01
    dr.box((-hw + 0.03, 0.0, -0.018), (hw - 0.03, dh, 0.0), "wood_dark", bevel=0.004)
    dr.box((-hw + 0.04, 0.01, -zf + 0.03), (hw - 0.04, dh - 0.04, -0.018), "wood_dark")
    knob(dr, 0.0, dh / 2, 0.0, 0.012, "brass", depth=0.02)
    return p, [("PROP_nightstand_drawer", dr, (0.0, 0.355, zf + 0.004))], []


def dresser_tv():
    w, h, d = S("dresser_tv")
    p = C.Part()
    hw = w / 2
    top = 0.80
    zf = d - 0.03
    p.box((-hw, top - 0.03, 0.0), (hw, top, zf + 0.01), "wood_dark", bevel=0.008, segs=2)
    p.box((-hw + 0.01, 0.07, 0.0), (hw - 0.01, top - 0.03, zf), "wood_dark")
    p.box((-hw + 0.03, 0.0, 0.03), (hw - 0.03, 0.07, zf - 0.03), "wood_dark")
    cols, rows = 2, 3
    cw = (w - 0.04 - 0.01 * (cols + 1)) / cols
    rh = (top - 0.03 - 0.07 - 0.01 * (rows + 1)) / rows
    for c in range(cols):
        for r in range(rows):
            x0 = -hw + 0.02 + 0.01 + c * (cw + 0.01)
            y0 = 0.07 + 0.01 + r * (rh + 0.01)
            p.box((x0, y0, zf), (x0 + cw, y0 + rh, zf + 0.014), "wood_dark", bevel=0.004)
            p.box((x0 + cw / 2 - 0.05, y0 + rh * 0.55, zf + 0.014), (x0 + cw / 2 + 0.05, y0 + rh * 0.55 + 0.016, zf + 0.028),
                  "wood_dark", bevel=0.004)
    crt(p, 0.22, top, 0.03, 0.54, h - top, 0.44)
    return p, [], []


# ================================================================================================ seating

def armchair():
    w, h, d = S("armchair")
    p = C.Part()
    hw, hd = w / 2, d / 2
    legs4(p, (-hw + 0.06, hw - 0.06), (-hd + 0.06, hd - 0.06), 0.0, 0.12, 0.018, 0.026, "wood_dark")
    p.box((-hw + 0.02, 0.12, -hd + 0.02), (hw - 0.02, 0.36, hd - 0.02), "fabric_chair", bevel=0.03, segs=2)
    p.box((-hw + 0.13, 0.35, -hd + 0.2), (hw - 0.13, 0.48, hd - 0.01), "fabric_chair", bevel=0.045, segs=3)
    p.box((-hw + 0.04, 0.34, -hd + 0.085), (hw - 0.04, h + 0.001, -hd + 0.255), "fabric_chair", bevel=0.05, segs=3,
          xf=rot("X", -9, (0, 0.34, -hd + 0.17)))
    for sx in (-1, 1):
        xa, xb = sorted((sx * hw, sx * (hw - 0.13)))
        p.box((xa, 0.34, -hd + 0.06), (xb, 0.60, hd - 0.02), "fabric_chair", bevel=0.04, segs=3)
        p.box((xa + 0.005, 0.60, -hd + 0.1), (xb - 0.005, 0.625, hd), "wood_dark", bevel=0.008, segs=2)
    return p, [], []


def chair():
    w, h, d = S("chair")
    p = C.Part()
    hw, hd = w / 2, d / 2
    lean = rot("X", -5, (0.0, 0.0, -hd + 0.08))
    for x in (-hw + 0.03, hw - 0.03):
        p.cyl((x, 0.0, hd - 0.03), 0.014, 0.44, "wood_dark", segs=8, r2=0.018)
        p.box((x - 0.018, 0.0, -hd + 0.08), (x + 0.018, h + 0.004, -hd + 0.116), "wood_dark", bevel=0.006, xf=lean)
    p.box((-hw, 0.40, -hd + 0.09), (hw, 0.44, hd), "wood_dark", bevel=0.006)
    p.box((-hw + 0.02, 0.44, -hd + 0.12), (hw - 0.02, 0.48, hd - 0.02), "fabric_chair", bevel=0.015, segs=2)
    for y in (0.62, h - 0.06):
        p.box((-hw + 0.03, y, -hd + 0.086), (hw - 0.03, y + 0.06, -hd + 0.11), "wood_dark", bevel=0.005, xf=lean)
    p.box((-0.06, 0.48, -hd + 0.09), (0.06, h - 0.06, -hd + 0.106), "wood_dark", bevel=0.004, xf=lean)
    for z in (-hd + 0.11, hd - 0.05):  # stretchers
        p.box((-hw + 0.04, 0.12, z - 0.01), (hw - 0.04, 0.15, z + 0.01), "wood_dark")
    return p, [], []


def sofa():
    w, h, d = S("sofa")
    p = C.Part()
    hw, hd = w / 2, d / 2
    legs4(p, (-hw + 0.08, hw - 0.08), (-hd + 0.08, hd - 0.08), 0.0, 0.1, 0.02, 0.028, "wood_dark")
    p.box((-hw + 0.01, 0.1, -hd + 0.01), (hw - 0.01, 0.30, hd - 0.02), "leather_old", bevel=0.03, segs=2)
    p.box((-hw + 0.03, 0.3, -hd + 0.06), (hw - 0.03, h - 0.002, -hd + 0.25), "leather_old", bevel=0.05, segs=3,
          xf=rot("X", -6, (0, 0.3, -hd + 0.16)))
    for sx in (-1, 1):
        xa, xb = sorted((sx * hw, sx * (hw - 0.16)))
        p.box((xa, 0.1, -hd + 0.02), (xb, 0.62, hd), "leather_old", bevel=0.05, segs=3)
    cw = (w - 0.32) / 3
    for i in range(3):
        x0 = -hw + 0.16 + i * cw
        p.box((x0 + 0.005, 0.29, -hd + 0.2), (x0 + cw - 0.005, 0.44, hd - 0.01), "leather_old", bevel=0.05, segs=3)
        p.box((x0 + 0.01, 0.42, -hd + 0.16), (x0 + cw - 0.01, h - 0.06, -hd + 0.33), "leather_old", bevel=0.06, segs=3,
              xf=rot("X", -10, (x0, 0.42, -hd + 0.25)))
    return p, [], []


def coffee_table():
    w, h, d = S("coffee_table")
    p = C.Part()
    hw, hd = w / 2, d / 2
    for x in (-hw + 0.03, hw - 0.03):
        for z in (-hd + 0.03, hd - 0.03):
            p.box((x - 0.025, 0.0, z - 0.025), (x + 0.025, h - 0.025, z + 0.025), "wood_dark", bevel=0.005)
    p.box((-hw, h - 0.07, -hd), (hw, h - 0.025, -hd + 0.03), "wood_dark", bevel=0.004)
    p.box((-hw, h - 0.07, hd - 0.03), (hw, h - 0.025, hd), "wood_dark", bevel=0.004)
    p.box((-hw, h - 0.07, -hd + 0.03), (-hw + 0.03, h - 0.025, hd - 0.03), "wood_dark", bevel=0.004)
    p.box((hw - 0.03, h - 0.07, -hd + 0.03), (hw, h - 0.025, hd - 0.03), "wood_dark", bevel=0.004)
    p.box((-hw + 0.055, 0.1, -hd + 0.055), (hw - 0.055, 0.12, hd - 0.055), "wood_dark", bevel=0.004)
    p.box((-hw + 0.01, h - 0.025, -hd + 0.01), (hw - 0.01, h, hd - 0.01), "glass_dirty", bevel=0.004)
    return p, [], []


# ================================================================================================ reception

def reception_desk():
    w, h, d = S("reception_desk")
    p = C.Part()
    hw, hd = w / 2, d / 2
    fz = hd - 0.03  # front panel face
    # front panel with raised fields
    p.box((-hw + 0.05, 0.08, fz - 0.05), (hw - 0.05, h - 0.06, fz), "wood_panel")
    p.box((-hw + 0.06, 0.0, fz - 0.07), (hw - 0.06, 0.08, fz - 0.03), "wood_panel")  # recessed plinth
    n = 6
    fw = (w - 0.1 - 0.08 * (n + 1)) / n
    for i in range(n):
        x0 = -hw + 0.05 + 0.08 + i * (fw + 0.08)
        p.box((x0, 0.2, fz - 0.005), (x0 + fw, h - 0.2, fz + 0.012), "wood_panel", bevel=0.015, segs=1)
    # brass foot rail on brackets
    p.tube([(-hw + 0.15, 0.16, hd - 0.025), (hw - 0.15, 0.16, hd - 0.025)], 0.018, "brass", segs=10)
    for x in (-hw + 0.25, -0.6, 0.6, hw - 0.25):
        p.tube([(x, 0.16, fz), (x, 0.16, hd - 0.025)], 0.012, "brass", segs=8)
    # end panels
    for sx in (-1, 1):
        xa, xb = sorted((sx * hw, sx * (hw - 0.05)))
        p.box((xa, 0.0, -hd + 0.02), (xb, h - 0.04, fz), "wood_panel", bevel=0.006)
    # marble transaction ledge (guest side, high) + brass edge
    p.box((-hw, h - 0.04, fz - 0.33), (hw, h, hd), "marble_top", bevel=0.006)
    p.box((-hw + 0.005, h - 0.055, hd - 0.012), (hw - 0.005, h - 0.04, hd - 0.002), "brass")
    # staff side: marble work surface at desk height, pedestals with drawers, kneeholes between
    p.box((-hw + 0.05, 0.74, -hd), (hw - 0.05, 0.77, fz - 0.05), "marble_top", bevel=0.004)
    for cx in (-hw + 0.35, 0.0, hw - 0.35):
        p.box((cx - 0.25, 0.0, -hd + 0.03), (cx + 0.25, 0.74, fz - 0.05), "wood_panel")
        for k in range(3):
            y0 = 0.08 + k * 0.215
            p.box((cx - 0.235, y0, -hd + 0.015), (cx + 0.235, y0 + 0.2, -hd + 0.03), "wood_panel", bevel=0.004)
            p.box((cx - 0.06, y0 + 0.13, -hd), (cx + 0.06, y0 + 0.145, -hd + 0.015), "brass", bevel=0.003)
    # shelf under the ledge (staff side) and a pigeonhole riser on the work surface
    p.box((-hw + 0.05, 0.95, fz - 0.33), (hw - 0.05, 0.97, fz - 0.05), "wood_panel")
    for i in range(9):
        x = -1.2 + i * 0.3
        p.box((x - 0.006, 0.77, fz - 0.32), (x + 0.006, 0.95, fz - 0.06), "wood_panel")
    return p, [], []


def key_rack():
    w, h, d = S("key_rack")
    p = C.Part()
    hw = w / 2
    p.box((-hw, 0.0, 0.0), (hw, h, 0.012), "wood_dark")
    p.box((-hw, 0.0, 0.012), (-hw + 0.02, h - 0.06, d), "wood_dark")
    p.box((hw - 0.02, 0.0, 0.012), (hw, h - 0.06, d), "wood_dark")
    p.box((-hw, h - 0.06, 0.0), (hw, h, d), "wood_dark", bevel=0.01, segs=2)  # header
    cols, rows = 10, 4
    cw = (w - 0.04) / cols
    rh = (h - 0.06 - 0.02) / rows
    for r in range(rows + 1):
        y = 0.0 + r * rh
        p.box((-hw + 0.02, y, 0.012), (hw - 0.02, y + 0.02, d - 0.004), "wood_dark")
    for c in range(1, cols):
        x = -hw + 0.02 + c * cw
        for r in range(rows):
            p.box((x - 0.006, r * rh + 0.02, 0.012), (x + 0.006, (r + 1) * rh, d - 0.006), "wood_dark")
    for c in range(cols):
        for r in range(rows):
            cx = -hw + 0.02 + (c + 0.5) * cw
            cy = (r + 1) * rh - 0.02
            p.cyl((cx, cy, 0.012), 0.004, 0.05, "brass", segs=6, axis="Z")
            if hash01(c, r, 5.0) < 0.22 or (c == 3 and r == 1):
                continue  # missing keys (one of them always the same cubby)
            p.box((cx - 0.004, cy - 0.06, 0.055), (cx + 0.004, cy - 0.004, 0.062), "brass")
            p.sphere((cx, cy - 0.085, 0.06), (0.018, 0.03, 0.007), "brass", segs=6, rings=4)
    return p, [], []


def bell():
    w, h, d = S("bell")
    p = C.Part()
    r = w / 2
    p.lathe([(0.0, 0.0), (r, 0.0), (r, 0.008), (r - 0.006, 0.016), (0.0, 0.016)], "brass", segs=20)
    p.lathe([(0.0, 0.016), (r - 0.012, 0.016), (r - 0.013, 0.03), (r - 0.022, 0.05), (r - 0.036, 0.062), (0.008, 0.066),
             (0.0, 0.066)], "brass", segs=20)
    p.cyl((0.0, 0.066, 0.0), 0.004, 0.02, "brass", segs=8)
    p.sphere((0.0, h - 0.009, 0.0), (0.011, 0.009, 0.011), "brass", segs=10, rings=6)
    return p, [], []


def luggage_cart():
    w, h, d = S("luggage_cart")
    p = C.Part()
    hw, hd = w / 2, d / 2
    dy0, dy1 = 0.12, 0.165
    p.box((-hw + 0.012, dy0, -hd + 0.012), (hw - 0.012, dy1, hd - 0.012), "fabric_carpet_red", bevel=0.006)
    p.tube([(-hw + 0.012, dy1 - 0.01, -hd + 0.012), (hw - 0.012, dy1 - 0.01, -hd + 0.012), (hw - 0.012, dy1 - 0.01, hd - 0.012),
            (-hw + 0.012, dy1 - 0.01, hd - 0.012), (-hw + 0.012, dy1 - 0.01, -hd + 0.0125)], 0.012, "brass", segs=8)
    for x in (-hw + 0.08, hw - 0.08):
        for z in (-hd + 0.08, hd - 0.08):
            p.cyl((x, 0.055, z - 0.022), 0.055, 0.044, "brass", segs=14, axis="Z")
            p.box((x - 0.015, 0.06, z - 0.03), (x + 0.015, dy0, z + 0.03), "brass")
    r = 0.016
    for x in (-hw + 0.04, hw - 0.04):
        pts = [(x, dy1, -hd + 0.06)]
        for i in range(13):
            a = math.pi * i / 12
            pts.append((x, h - r - 0.25 + 0.25 * math.sin(a), -(hd - 0.06) * math.cos(a)))
        pts.append((x, dy1, hd - 0.06))
        p.tube(pts, r, "brass", segs=10)
    p.tube([(-hw + 0.04, h - r, 0.0), (hw - 0.04, h - r, 0.0)], r, "brass", segs=10)
    for x in (-hw + 0.04, hw - 0.04):
        p.sphere((x, h - r, 0.0), (0.024, 0.016, 0.024), "brass", segs=10, rings=6)
    return p, [], []


def linen_cart():
    w, h, d = S("linen_cart")
    p = C.Part()
    hw, hd = w / 2, d / 2
    hr = 0.014  # push handle tube radius
    xa, xb = -hw + 0.13, hw - 0.012  # frame posts (push handle sticks out on -X)
    cx = (xa + xb) / 2
    fx = (xb - xa) / 2
    for x in (xa, xb):
        for z in (-hd + 0.012, hd - 0.012):
            p.box((x - 0.012, 0.10, z - 0.012), (x + 0.012, h - 0.012, z + 0.012), "metal_painted", bevel=0.003)
    for y in (0.15, h - 0.012):
        p.tube([(xa, y, -hd + 0.012), (xb, y, -hd + 0.012), (xb, y, hd - 0.012), (xa, y, hd - 0.012), (xa, y, -hd + 0.0125)],
               0.012, "metal_painted", segs=8)
    for x in (xa + 0.04, xb - 0.05):  # casters inside the frame footprint
        for z in (-hd + 0.05, hd - 0.05):
            p.cyl((x, 0.05, z - 0.015), 0.05, 0.03, "metal_painted", segs=12, axis="Z")
            p.box((x - 0.012, 0.05, z - 0.02), (x + 0.012, 0.1, z + 0.02), "metal_painted")
    p.tube([(xa, h - 0.2, -hd + 0.1), (-hw + hr, h - 0.12, -hd + 0.1), (-hw + hr, h - 0.12, hd - 0.1), (xa, h - 0.2, hd - 0.1)],
           hr, "metal_painted", segs=8)
    # fabric sack: open top, sagging bottom, hollow inside (hide spot)
    top, bot = h - 0.06, 0.3
    n = 9
    outer, inner = [], []
    for k in range(n + 1):
        t = k / n
        bulge = 0.012 * math.sin(t * math.pi)
        outer.append(rrect(cx, 0, fx - 0.02 + bulge, hd - 0.03 + bulge, 0.05, 3, top - (top - bot) * t))
    for k in range(n, -1, -1):
        t = k / n
        bulge = 0.012 * math.sin(t * math.pi)
        y = top - (top - bot - 0.01) * t
        inner.append(rrect(cx, 0, fx - 0.028 + bulge, hd - 0.038 + bulge, 0.045, 3, y))
    p.loft(inner + outer, "fabric_linen", cap0=True, cap1=True)
    for i, (x, z, a) in enumerate(((-0.2, -0.05, 8), (-0.05, 0.05, -12), (0.15, -0.02, 20))):
        x += cx
        p.box((x - 0.18, 0.31 + i * 0.05, z - 0.14), (x + 0.18, 0.37 + i * 0.05, z + 0.14), "fabric_linen", bevel=0.025, segs=2,
              xf=rot("Y", a, (x, 0.3, z)))
    return p, [], []


# ================================================================================================ technical

def fuse_panel():
    w, h, d = S("fuse_panel")
    p = C.Part()
    hw = w / 2
    zb = d - 0.022  # body front
    p.box((-hw, 0.0, 0.0), (hw, h, 0.012), "metal_painted")
    p.box((-hw, 0.0, 0.012), (-hw + 0.015, h, zb), "metal_painted")
    p.box((hw - 0.015, 0.0, 0.012), (hw, h, zb), "metal_painted")
    p.box((-hw + 0.015, 0.0, 0.012), (hw - 0.015, 0.015, zb), "metal_painted")
    p.box((-hw + 0.015, h - 0.015, 0.012), (hw - 0.015, h, zb), "metal_painted")
    p.box((-hw + 0.01, -0.0, zb - 0.004), (hw - 0.01, 0.012, zb + 0.0), "metal_rust")  # rusty drip lip
    p.box((-hw + 0.05, 0.05, 0.012), (hw - 0.05, h - 0.05, 0.022), "metal_painted")  # mounting plate
    anchors = []
    for i, x in enumerate((-0.15, 0.0, 0.15)):
        y = 0.56
        p.cyl((x, y, 0.022), 0.034, 0.022, "plastic_old", segs=16, axis="Z")
        p.cyl((x, y, 0.044), 0.022, 0.004, "metal_rust", segs=14, axis="Z")
        anchors.append(("ANCHOR_fuse_%d" % i, (x, y, 0.046), ("X", 90)))
    for i in range(6):  # small breakers row
        x = -0.2 + i * 0.075
        p.box((x - 0.03, 0.26, 0.022), (x + 0.03, 0.36, 0.06), "plastic_old", bevel=0.004)
        p.box((x - 0.008, 0.31, 0.06), (x + 0.008, 0.33, 0.072), "plastic_old")
    p.box((-0.25, 0.8, 0.022), (0.25, 0.84, 0.04), "plastic_old")  # terminal strip
    p.box((0.2, 0.5, 0.022), (0.27, 0.68, 0.07), "metal_painted", bevel=0.005)  # main switch
    p.box((0.255, 0.56, 0.05), (0.32, 0.58, 0.065), "metal_rust", xf=rot("Z", -30, (0.255, 0.57, 0.06)))
    for x in (-0.2, -0.1, 0.05, 0.15):  # cables up through the top
        p.tube([(x, 0.84, 0.03), (x, 0.92, 0.04), (x, h - 0.01, 0.05)], 0.006, "plastic_old", segs=6)
    door = C.Part()  # hinge at its -X edge, extends +X
    dw, dh = w - 0.01, h - 0.01
    door.box((0.0, 0.0, 0.0), (dw, dh, 0.018), "metal_painted", bevel=0.004)
    door.box((0.03, 0.03, 0.018), (dw - 0.03, dh - 0.03, 0.022), "metal_painted", bevel=0.002)
    door.box((dw - 0.06, dh / 2 - 0.05, 0.018), (dw - 0.035, dh / 2 + 0.05, 0.0215), "metal_rust", bevel=0.003)
    door.box((0.1, 0.0, 0.0), (dw - 0.1, 0.03, 0.0185), "metal_rust")
    for y in (0.12, dh - 0.12):
        door.cyl((0.0, y - 0.04, 0.009), 0.007, 0.08, "metal_rust", segs=8)
    return p, [("PROP_fuse_panel_door", door, (-hw + 0.005, 0.005, zb))], anchors


def card_reader():
    w, h, d = S("card_reader")
    p = C.Part()
    hw = w / 2
    p.box((-hw, 0.0, 0.0), (hw, h, 0.012), "metal_painted", bevel=0.003)
    p.box((-hw + 0.01, 0.01, 0.012), (hw - 0.01, h - 0.01, d), "plastic_old", bevel=0.01, segs=2)
    p.box((-0.004, 0.09, d - 0.004), (0.004, 0.2, d + 0.0), "metal_painted")
    p.box((-0.03, 0.04, d - 0.002), (-0.015, 0.05, d), "metal_painted")
    p.box((0.015, 0.04, d - 0.002), (0.03, 0.05, d), "metal_painted")
    return p, [], []


def generator():
    w, h, d = S("generator")
    p = C.Part()
    hw, hd = w / 2, d / 2
    for z in (-hd + 0.04, hd - 0.04):
        p.box((-hw + 0.02, 0.0, z - 0.04), (hw - 0.02, 0.09, z + 0.04), "metal_rust", bevel=0.004)
    for x in (-hw + 0.15, hw - 0.15):
        p.box((x - 0.04, 0.03, -hd + 0.04), (x + 0.04, 0.08, hd - 0.04), "metal_rust")
    # engine block with fins
    p.box((-0.52, 0.09, -0.28), (0.02, 0.55, 0.28), "metal_painted", bevel=0.02, segs=2)
    for i in range(7):
        y = 0.58 + i * 0.022
        p.box((-0.45, y, -0.2), (-0.1, y + 0.01, 0.2), "metal_painted")
    p.cyl((0.02, 0.36, 0.0), 0.22, 0.46, "metal_painted", segs=20, axis="X")  # alternator
    for i in range(10):
        a = 2 * math.pi * i / 10
        p.box((0.47, 0.36 + 0.17 * math.sin(a) - 0.012, 0.17 * math.cos(a) - 0.012),
              (0.49, 0.36 + 0.17 * math.sin(a) + 0.012, 0.17 * math.cos(a) + 0.012), "metal_painted")
    # fuel tank on top
    p.box((-0.48, 0.74, -0.3), (0.42, h - 0.05, 0.3), "metal_painted", bevel=0.04, segs=2)
    p.cyl((-0.3, h - 0.05, 0.12), 0.045, 0.035, "metal_rust", segs=12)
    # muffler + exhaust
    p.cyl((-0.5, 0.62, -0.25), 0.06, 0.3, "metal_rust", segs=12, axis="Z")
    p.tube([(-0.5, 0.62, 0.05), (-0.5, 0.62, 0.15), (-0.56, 0.66, 0.2)], 0.022, "metal_rust", segs=8)
    # control panel
    p.box((0.1, 0.58, 0.18), (0.45, 0.72, 0.3), "metal_painted", bevel=0.01)
    for x in (0.17, 0.27, 0.37):
        p.cyl((x, 0.65, 0.3), 0.025, 0.012, "metal_rust", segs=12, axis="Z")
    # roll frame
    r = 0.016
    for z in (-hd + r, hd - r):
        p.tube([(-hw + r, 0.09, z), (-hw + r, h - r - 0.02, z), (-hw + 0.05, h - r, z), (hw - 0.05, h - r, z), (hw - r, h - r - 0.02, z),
                (hw - r, 0.09, z)], r, "metal_painted", segs=8)
    for x in (-hw + r, hw - r):
        p.tube([(x, h - r - 0.02, -hd + r), (x, h - r - 0.02, hd - r)], r, "metal_painted", segs=8)
    return p, [], []


def payphone():
    w, h, d = S("payphone")
    p = C.Part()
    hw = w / 2
    p.box((-hw, 0.05, 0.0), (hw - 0.07, h, 0.17), "metal_painted", bevel=0.015, segs=2)
    p.box((-hw + 0.03, h - 0.12, 0.17), (hw - 0.09, h - 0.03, 0.185), "plastic_old", bevel=0.004)  # display + logo
    for r in range(4):
        for c in range(3):
            x = -0.13 + c * 0.05
            y = 0.2 + (3 - r) * 0.055
            p.box((x - 0.016, y - 0.016, 0.17), (x + 0.016, y + 0.016, 0.182), "plastic_old", bevel=0.004)
    p.box((0.0, 0.48, 0.17), (0.09, 0.5, 0.176), "plastic_old")  # card slot
    p.box((-hw + 0.03, 0.0, 0.0), (hw - 0.03, 0.05, d), "metal_painted", bevel=0.006)  # ledge
    # handset in its cradle on the right side
    p.box((hw - 0.07, 0.2, 0.02), (hw, 0.62, 0.12), "metal_painted", bevel=0.008)
    hx = hw - 0.045
    p.box((hx - 0.026, 0.25, 0.12), (hx + 0.026, 0.58, 0.16), "plastic_old", bevel=0.012, segs=2)
    p.box((hx - 0.03, 0.22, 0.12), (hx + 0.03, 0.30, 0.19), "plastic_old", bevel=0.015, segs=2)
    p.box((hx - 0.03, 0.53, 0.12), (hx + 0.03, 0.61, 0.19), "plastic_old", bevel=0.015, segs=2)
    p.tube([(hx, 0.22, 0.15), (hx, 0.14, 0.16), (hx - 0.05, 0.1, 0.17), (hx - 0.1, 0.12, 0.15), (hx - 0.12, 0.08, 0.10)],
           0.007, "metal_painted", segs=6)
    return p, [], []


# ================================================================================================ decor

def portrait():
    w, h, d = S("portrait")
    p = C.Part()
    hw, hh = w / 2, h / 2
    prof = [(0.0, 0.0), (0.0, d - 0.025), (0.01, d - 0.012), (0.022, d), (0.036, d - 0.005), (0.05, d - 0.02),
            (0.058, d - 0.028), (0.068, d - 0.033), (0.078, d - 0.04), (0.078, 0.0)]
    p.frame(0.0, hh, hw, hh, prof, "wood_frame")
    p.box((-hw + 0.074, 0.074, 0.004), (hw - 0.074, h - 0.074, 0.016), "portrait_canvas")
    return p, [], []


def poster():
    w, h, d = S("poster")
    p = C.Part()

    def f(u, v):
        x = -w / 2 + w * u
        y = h * v
        z = 0.002 + 0.0015 * math.sin(u * 9 + v * 4) * math.sin(v * math.pi)
        c = max(0.0, (u - 0.8) / 0.2) * max(0.0, (0.2 - v) / 0.2)  # curled bottom-right corner
        z += 0.0055 * c * c
        y += 0.02 * c * c
        return (x, y - 0.02 * c * c, z)
    p.sheet(f, 12, 16, "paper_poster", thick=0.0008)
    return p, [], []


def plant_dead():
    w, h, d = S("plant_dead")
    p = C.Part()
    pot_h = 0.39
    p.lathe([(0.0, 0.0), (0.15, 0.0), (0.16, 0.02), (0.21, 0.34), (0.235, 0.36), (0.235, pot_h), (0.205, pot_h), (0.185, 0.36),
             (0.0, 0.36)], "ceramic", segs=20)
    p.lathe([(0.0, 0.33), (0.19, 0.33), (0.19, 0.35), (0.0, 0.355)], "plant_dry", segs=16)
    f = C.Part()  # dead stems and drooping leaves, then fitted to the props.json box
    stems = [(0.0, 0.0, 1.0, 0.0, 0.0), (0.05, 0.03, 0.85, 40, 1.0), (-0.06, 0.02, 0.9, 130, 1.0), (0.02, -0.06, 0.78, 220, 1.0),
             (-0.03, -0.04, 0.7, 290, 1.0), (0.06, -0.02, 0.62, 330, 1.0), (-0.02, 0.05, 0.66, 85, 1.0)]
    for i, (sx, sz, ln, ang, droopk) in enumerate(stems):
        a = math.radians(ang)
        dx, dz = math.cos(a), math.sin(a)
        pts = []
        for k in range(8):
            t = k / 7
            bend = 0.16 * t * t * (0.6 + 0.4 * hash01(i, 1.0)) * droopk
            droop = -droopk * 0.25 * max(0.0, t - 0.75) ** 2 * 4
            pts.append((sx + dx * bend, 0.35 + ln * t * 0.95 + droop, sz + dz * bend))
        f.tube(pts, 0.007, "plant_dry", segs=5, r_end=0.002)
        for j in range(3):
            base = pts[3 + j]
            la = a + (j - 1) * 0.9 + 0.4 * i
            ldx, ldz = math.cos(la), math.sin(la)

            def leaf(u, v, base=base, ldx=ldx, ldz=ldz):
                s_ = u * 0.17
                wv = (v - 0.5) * 0.035 * math.sin(u * math.pi)
                return (base[0] + ldx * s_ - ldz * wv, base[1] - 1.5 * s_ * s_ - 0.01, base[2] + ldz * s_ + ldx * wv)
            f.sheet(leaf, 5, 2, "plant_dry", thick=0.0015)
    # fit: foliage x/z span to the box, top to h, keeping its base on the soil
    mn, mx = f.bounds()
    for v in f.bm.verts:
        c = v.co
        c.x = -w / 2 + (c.x - mn.x) / (mx.x - mn.x) * w
        c.z = -d / 2 + (c.z - mn.z) / (mx.z - mn.z) * d
        c.y = 0.35 + (c.y - 0.35) * (h - 0.35) / (mx.y - 0.35)
    p.absorb(f)
    return p, [], []


def rug():
    w, h, d = S("rug")
    p = C.Part()
    fl = 0.06  # fringe length
    p.box((-w / 2 + fl, 0.0, -d / 2), (w / 2 - fl, h - 0.002, d / 2), "fabric_carpet_red", bevel=0.003)
    for sx in (-1, 1):
        x0 = sx * (w / 2 - fl)
        x1 = sx * (w / 2)
        n = 36
        outline = []
        for i in range(n):
            z0 = -d / 2 + 0.02 + (d - 0.04) * i / n
            z1 = z0 + (d - 0.04) / n * 0.55
            jag = 0.012 * hash01(i, sx)
            outline += [(x0, z0), (x1 - sx * jag, z0), (x1 - sx * jag, z1), (x0, z1)]
        if sx > 0:
            outline = outline[::-1]
        p.extrude(outline, 0.0, 0.003, "fabric_carpet_red", axis="Y")
    return p, [], []


def mannequin():
    w, h, d = S("mannequin")
    p = C.Part()
    m = "mannequin_plastic"
    p.lathe([(0.0, 0.0), (d / 2, 0.0), (d / 2, 0.012), (d / 2 - 0.02, 0.022), (0.0, 0.022)], m, segs=20)
    # legs (lofted ellipse rings), feet on the base
    for sx in (-1, 1):
        rings = []
        for (y, r, xo, zo) in ((0.06, 0.028, 0.075, 0.0), (0.12, 0.032, 0.075, -0.005), (0.32, 0.048, 0.078, 0.0),
                               (0.48, 0.046, 0.08, 0.005), (0.62, 0.06, 0.082, 0.0), (0.82, 0.075, 0.085, -0.005),
                               (0.9, 0.08, 0.085, -0.01)):
            rings.append(ellipse(sx * xo, zo, r, r * 0.95, 10, y))
        p.loft(rings, m)
        p.sphere((sx * 0.075, 0.045, 0.04), (0.035, 0.024, 0.085), m, segs=10, rings=6)
    p.cyl((0.0, 0.022, -0.06), 0.01, 0.4, m, segs=8)  # support rod to the calf
    p.tube([(0.0, 0.42, -0.06), (0.06, 0.42, -0.04)], 0.008, m, segs=6)
    # torso
    rings = []
    for (y, rx, rz, zo) in ((0.84, 0.13, 0.09, -0.005), (0.92, 0.165, 0.105, -0.01), (1.02, 0.15, 0.095, 0.0),
                            (1.12, 0.125, 0.085, 0.005), (1.24, 0.15, 0.1, 0.01), (1.34, 0.17, 0.095, 0.0),
                            (1.41, 0.175, 0.085, -0.01), (1.46, 0.11, 0.07, -0.01), (1.49, 0.05, 0.048, 0.0),
                            (1.57, 0.045, 0.045, 0.005)):
        rings.append(ellipse(0.0, zo, rx, rz, 14, y))
    p.loft(rings, m)
    p.sphere((0.0, 1.715, 0.015), (0.085, 0.132, 0.1), m, segs=14, rings=10)
    # arms hanging slightly away from the body
    for sx in (-1, 1):
        pts = [(sx * 0.165, 1.40, -0.01), (sx * 0.2, 1.3, -0.01), (sx * 0.215, 1.12, 0.0), (sx * 0.212, 0.98, 0.03),
               (sx * 0.205, 0.88, 0.05)]
        p.tube(pts, 0.042, m, segs=10, r_end=0.026)
        p.sphere((sx * 0.205, 0.83, 0.055), (0.022, 0.05, 0.035), m, segs=10, rings=6)
    return p, [], []


def sun_lounger():
    w, h, d = S("sun_lounger")
    p = C.Part()
    hw, hd = w / 2, d / 2
    seat_y = 0.30
    z_back = -hd + 0.62  # hinge between back rest and seat
    for sx in (-1, 1):
        x = sx * (hw - 0.02)
        p.box((x - 0.02, seat_y - 0.05, z_back), (x + 0.02, seat_y, hd), "plastic_white", bevel=0.008)
        p.box((x - 0.02, seat_y - 0.05, z_back - 0.629), (x + 0.02, seat_y, z_back), "plastic_white", bevel=0.008,
              xf=rot("X", 14, (x, seat_y, z_back)))  # length chosen so the rotated end lands on -d/2
        for z in (hd - 0.1, z_back + 0.05):
            p.box((x - 0.018, 0.0, z - 0.03), (x + 0.018, seat_y - 0.05, z + 0.03), "metal_chrome", bevel=0.005)
    z = z_back + 0.02
    while z < hd - 0.04:
        p.box((-hw + 0.04, seat_y - 0.02, z), (hw - 0.04, seat_y, z + 0.05), "plastic_white", bevel=0.006)
        z += 0.07
    z = z_back - 0.62
    while z < z_back - 0.03:
        p.box((-hw + 0.04, seat_y - 0.02, z), (hw - 0.04, seat_y, z + 0.05), "plastic_white", bevel=0.006,
              xf=rot("X", 14, (0, seat_y, z_back)))
        z += 0.07
    p.cyl((-hw + 0.02, 0.06, -hd + 0.06), 0.06, w - 0.04, "plastic_white", segs=12, axis="X")  # wheels axle at the head
    return p, [], []


def pool_ladder():
    w, h, d = S("pool_ladder")
    p = C.Part()
    hw, hd = w / 2, d / 2
    r = 0.02
    for sx in (-1, 1):
        x = sx * (hw - 0.03)
        zr = hd - 0.03
        pts = [(x, r, zr), (x, 0.9, zr)]
        for i in range(1, 9):
            a = math.pi * i / 8
            pts.append((x, 0.9 + (h - r - 0.9) * math.sin(a), zr * math.cos(a)))
        pts.append((x, 0.75, -(hd - r)))
        p.tube(pts, r, "metal_chrome", segs=10)
        p.cyl((x, 0.0, zr), 0.03, 0.01, "metal_chrome", segs=12)
    for y in (0.25, 0.5, 0.75):
        p.box((-hw + 0.035, y - 0.012, hd - 0.13), (hw - 0.035, y + 0.012, hd - 0.02), "metal_chrome", bevel=0.004)
    return p, [], []


def suitcase():
    w, h, d = S("suitcase")
    p = C.Part()
    hw, hd = w / 2, d / 2
    top = h - 0.09
    p.box((-hw + 0.005, 0.02, -hd + 0.005), (hw - 0.005, top, hd - 0.005), "leather_old", bevel=0.025, segs=2)
    p.box((-hw, (top + 0.02) / 2 - 0.01, -hd), (hw, (top + 0.02) / 2 + 0.01, hd), "leather_old", bevel=0.006)  # seam band
    for x in (-hw + 0.02, hw - 0.02):
        for y in (0.03, top - 0.01):
            for z in (-hd + 0.02, hd - 0.02):
                p.sphere((x, y, z), (0.02, 0.02, 0.02), "brass", segs=8, rings=5)
    for x in (-hw + 0.05, hw - 0.05):
        for z in (-hd + 0.05, hd - 0.05):
            p.cyl((x, 0.0, z), 0.012, 0.02, "brass", segs=8)
    for x in (-0.12, 0.12):
        p.box((x - 0.02, top - 0.06, hd - 0.008), (x + 0.02, top - 0.02, hd + 0.0), "brass", bevel=0.003)
    p.tube([(-0.07, top, 0.0), (-0.06, h - 0.014, 0.0), (0.06, h - 0.014, 0.0), (0.07, top, 0.0)], 0.014, "leather_old", segs=8)
    for x in (-0.075, 0.075):
        p.box((x - 0.012, top - 0.005, -0.015), (x + 0.012, top + 0.01, 0.015), "brass")
    return p, [], []


def crt_tv_floor():
    w, h, d = S("crt_tv_floor")
    p = C.Part()
    crt(p, 0.0, 0.0, -d / 2, w, h, d)
    return p, [], []


# ================================================================================================ bathroom

def toilet():
    w, h, d = S("toilet")
    p = C.Part()
    hw = w / 2
    p.box((-hw, 0.42, 0.0), (hw, h - 0.03, 0.18), "porcelain", bevel=0.02, segs=2)  # tank
    p.box((-hw - 0.0, h - 0.03, 0.0), (hw, h, 0.19), "porcelain", bevel=0.012, segs=2)  # lid
    zc, sz = 0.42, 1.48
    bowl = [(0.0, 0.0), (0.11, 0.0), (0.105, 0.12), (0.13, 0.26), (0.17, 0.35), (0.185, 0.385), (0.175, 0.4), (0.15, 0.395),
            (0.1, 0.33), (0.06, 0.25), (0.0, 0.24)]
    p.lathe(bowl, "porcelain", segs=20, c=(0.0, 0.0, zc), xf=C.scale_m(1.0, 1.0, sz, (0.0, 0.0, zc)))
    p.box((-0.11, 0.12, 0.12), (0.11, 0.42, 0.3), "porcelain", bevel=0.03, segs=2)  # neck to the tank
    seat = [(0.11, 0.4), (0.18, 0.4), (0.185, 0.41), (0.18, 0.42), (0.11, 0.42), (0.105, 0.41)]
    p.lathe(seat, "porcelain", segs=20, c=(0.0, 0.0, zc), xf=C.scale_m(1.0, 1.0, sz * 0.98, (0.0, 0.0, zc)))
    p.cyl((0.12, h - 0.06, 0.18), 0.012, 0.02, "porcelain", segs=10, axis="Z")  # flush lever boss
    return p, [], []


def sink():
    w, h, d = S("sink")
    p = C.Part()
    hw = w / 2
    p.box((-hw, 0.78, 0.0), (hw, h, 0.015), "mirror_dirty", bevel=0.003)  # backsplash (mirror strip)
    zc = 0.25
    top = 0.84
    rings = [rrect(0, zc, hw - 0.005, d - zc - 0.005, 0.12, 4, top - 0.16), rrect(0, zc, hw - 0.005, d - zc - 0.005, 0.12, 4, top),
             rrect(0, zc, hw - 0.04, d - zc - 0.04, 0.09, 4, top), rrect(0, zc, hw - 0.06, d - zc - 0.07, 0.08, 4, top - 0.03),
             rrect(0, zc, hw - 0.12, d - zc - 0.13, 0.06, 4, top - 0.11), rrect(0, zc, 0.03, 0.03, 0.025, 4, top - 0.13)]
    p.loft(rings, "porcelain", cap0=True, cap1=True)
    p.box((-hw + 0.01, top - 0.07, 0.015), (hw - 0.01, top, 0.12), "porcelain", bevel=0.01)  # back deck
    p.lathe([(0.0, 0.0), (0.12, 0.0), (0.11, 0.03), (0.075, 0.1), (0.07, 0.5), (0.09, 0.7), (0.13, 0.77), (0.0, 0.77)], "porcelain",
            segs=16, c=(0.0, 0.0, 0.2), xf=C.scale_m(1.0, 1.0, 0.85, (0.0, 0.0, 0.2)))
    p.tube([(0.0, top, 0.07), (0.0, top + 0.04, 0.07), (0.0, top + 0.045, 0.14)], 0.012, "metal_chrome", segs=8)
    for x in (-0.12, 0.12):
        p.cyl((x, top, 0.07), 0.016, 0.03, "metal_chrome", segs=10)
        p.box((x - 0.03, top + 0.03, 0.065), (x + 0.03, top + 0.04, 0.075), "metal_chrome", bevel=0.003)
    p.cyl((0.0, top - 0.13, zc), 0.022, 0.006, "metal_chrome", segs=10)
    return p, [], []


def bathtub():
    w, h, d = S("bathtub")
    p = C.Part()
    hw, hd = w / 2, d / 2
    rings = [rrect(0, 0, hw - 0.06, hd - 0.18, 0.12, 4, 0.12), rrect(0, 0, hw - 0.1, hd - 0.12, 0.15, 4, 0.14),
             rrect(0, 0.02, hw - 0.085, hd - 0.09, 0.14, 4, 0.4), rrect(0, 0.0, hw - 0.075, hd - 0.075, 0.12, 4, h - 0.02),
             rrect(0, 0, hw - 0.06, hd - 0.06, 0.11, 4, h), rrect(0, 0, hw - 0.004, hd - 0.004, 0.05, 4, h),
             rrect(0, 0, hw, hd, 0.045, 4, h - 0.02), rrect(0, 0, hw, hd, 0.045, 4, 0.0)]
    p.loft(rings, "porcelain", cap0=True, cap1=True)
    p.cyl((0.0, 0.12, -hd + 0.24), 0.025, 0.006, "metal_chrome", segs=12)
    p.cyl((0.0, 0.42, -hd + 0.075), 0.03, 0.008, "metal_chrome", segs=12, axis="Z")  # overflow plate
    x = hw - 0.09  # grab handle on the inner side wall
    p.tube([(x, 0.45, -0.2), (x - 0.025, 0.47, -0.18), (x - 0.025, 0.47, 0.18), (x, 0.45, 0.2)], 0.008, "metal_chrome", segs=8)
    return p, [], []


# ================================================================================================ service / office

def shelf_service():
    w, h, d = S("shelf_service")
    p = C.Part()
    hw = w / 2
    for x in (-hw, hw - 0.035):
        for z in (0.0, d - 0.035):
            p.box((x, 0.0, z), (x + 0.035, h, z + 0.003), "metal_painted")
            p.box((x, 0.0, z), (x + 0.003, h, z + 0.035), "metal_painted")
    ys = [0.08, 0.52, 0.96, 1.40, h - 0.03]
    for y in ys:
        p.box((-hw + 0.003, y, 0.003), (hw - 0.003, y + 0.03, d - 0.003), "metal_painted", bevel=0.002)
    k = 0
    for i, y in enumerate(ys[:-1]):
        x = -hw + 0.04
        while True:
            bw = 0.2 + 0.18 * hash01(k, 1.0)
            bh = 0.14 + 0.22 * hash01(k, 2.0)
            bd = 0.25 + 0.14 * hash01(k, 3.0)
            if x + bw > hw - 0.04:
                break
            if hash01(k, 4.0) > 0.18:
                yy = y + 0.03
                p.box((x, yy, 0.03), (x + bw, min(yy + bh, ys[i + 1] - 0.02), 0.03 + bd), "cardboard", bevel=0.006,
                      xf=rot("Y", (hash01(k, 5.0) - 0.5) * 10, (x + bw / 2, yy, 0.03 + bd / 2)))
            x += bw + 0.03
            k += 1
    return p, [], []


def locker():
    w, h, d = S("locker")
    p = C.Part()
    hw = w / 2
    zf = d - 0.03
    p.box((-hw, 0.0, 0.0), (-hw + 0.012, h, zf), "metal_painted")
    p.box((hw - 0.012, 0.0, 0.0), (hw, h, zf), "metal_painted")
    p.box((-hw + 0.012, 0.0, 0.0), (hw - 0.012, h, 0.01), "metal_painted")
    p.box((-hw + 0.012, h - 0.012, 0.0), (hw - 0.012, h, zf), "metal_painted")
    p.box((-hw + 0.012, 0.0, 0.0), (hw - 0.012, 0.06, zf), "metal_rust")  # rusty base
    p.box((-hw + 0.012, 1.78, 0.01), (hw - 0.012, 1.795, zf - 0.02), "metal_painted")  # hat shelf above the eye
    p.tube([(-hw + 0.02, 1.70, 0.25), (hw - 0.02, 1.70, 0.25)], 0.008, "metal_painted", segs=8)
    door = C.Part()  # hinge at its +X edge, extends -X
    dw, dh = w - 0.012, h - 0.072
    slits = []
    for i in range(7):
        y0 = 1.44 + i * 0.04
        slits.append((-dw + 0.1, -0.1, y0, y0 + 0.016))
    xs, ys = {-dw, 0.0}, {0.0, dh}
    for (a, b, c, e) in slits:
        xs |= {a, b}
        ys |= {c, e}
    polys = C.grid_polys(sorted(xs), sorted(ys), lambda cx, cy: not any(a < cx < b and c < cy < e for (a, b, c, e) in slits))
    door.slab(polys, -0.01, 0.01, "metal_painted", "metal_painted", lambda a, b: "metal_painted")
    door.box((-dw + 0.04, 0.85, 0.01), (-dw + 0.07, 1.05, 0.02), "metal_rust", bevel=0.003)  # latch handle
    door.box((-dw / 2 - 0.05, 1.25, 0.01), (-dw / 2 + 0.05, 1.29, 0.013), "metal_painted")  # number plate
    for (a, b, c, e) in slits:  # louvre lips over the slits
        door.box((a, e, 0.01), (b, e + 0.004, 0.02), "metal_painted")
    return p, [("PROP_locker_door", door, (hw - 0.006, 0.036, zf + 0.01))], []


def desk_office():
    w, h, d = S("desk_office")
    p = C.Part()
    hw, hd = w / 2, d / 2
    p.box((-hw, h - 0.03, -hd), (hw, h, hd), "wood_dark", bevel=0.006, segs=2)
    px0, px1 = -hw + 0.01, -hw + 0.43  # drawer pedestal (left), drawers face -Z (the sitter's side)
    p.box((px0, 0.0, -hd + 0.03), (px1, h - 0.03, hd - 0.02), "wood_dark")
    for k in range(3):
        y0 = 0.04 + k * 0.225
        p.box((px0 + 0.01, y0, -hd + 0.012), (px1 - 0.01, y0 + 0.21, -hd + 0.03), "wood_dark", bevel=0.004)
        p.box(((px0 + px1) / 2 - 0.06, y0 + 0.15, -hd), ((px0 + px1) / 2 + 0.06, y0 + 0.165, -hd + 0.012), "metal_painted",
              bevel=0.003)
    p.box((hw - 0.04, 0.0, -hd + 0.03), (hw - 0.01, h - 0.03, hd - 0.02), "wood_dark")  # right end panel
    p.box((px1, 0.2, hd - 0.05), (hw - 0.04, h - 0.03, hd - 0.03), "wood_dark")  # modesty panel (front, +Z)
    p.box((px1, h - 0.11, -hd + 0.05), (hw - 0.04, h - 0.03, -hd + 0.07), "wood_dark")  # pencil drawer apron
    return p, [], []


def filing_cabinet():
    w, h, d = S("filing_cabinet")
    p = C.Part()
    hw = w / 2
    zf = d - 0.03
    p.box((-hw, 0.0, 0.0), (hw, h, zf - 0.004), "metal_painted", bevel=0.004)
    n = 4
    dh = (h - 0.06) / n
    for k in range(n):
        y0 = 0.03 + k * dh
        p.box((-hw + 0.01, y0 + 0.006, zf - 0.004), (hw - 0.01, y0 + dh - 0.006, zf), "metal_painted", bevel=0.003)
        yc = y0 + dh * 0.62
        p.box((-0.09, yc - 0.012, zf), (0.09, yc + 0.012, zf + 0.018), "metal_painted", bevel=0.006, segs=2)
        p.box((-0.11, yc + 0.03, zf), (-0.03, yc + 0.06, zf + 0.004), "metal_painted")
        p.box((-0.075, yc - 0.012, zf + 0.018), (0.075, yc + 0.012, d), "metal_painted", bevel=0.005)
    return p, [], []


# ================================================================================================ lights

def ceiling_fluo():
    w, h, d = S("ceiling_fluo")
    p = C.Part()
    hw, hd = w / 2, d / 2
    p.extrude([(-hd, 0.0), (hd, 0.0), (hd - 0.03, -0.055), (-hd + 0.03, -0.055)][::-1], -hw + 0.03, hw - 0.03,
              "metal_painted", axis="X")
    for sx in (-1, 1):
        x0, x1 = sorted((sx * hw, sx * (hw - 0.03)))
        p.box((x0, -h, -0.09), (x1, 0.0, 0.09), "metal_painted", bevel=0.004)
    for z in (-0.055, 0.055):
        p.cyl((-hw + 0.03, -0.075, z), 0.013, w - 0.06, "fluo_tube", segs=10, axis="X")
    return p, [], [("ANCHOR_light_ceiling_fluo", tuple(P["props"]["ceiling_fluo"]["lightAnchor"]), None)]


def ceiling_bulb():
    w, h, d = S("ceiling_bulb")
    p = C.Part()
    r = w / 2
    p.lathe([(0.0, 0.0), (0.065, 0.0), (0.065, -0.012), (0.05, -0.022), (0.0, -0.022)], "brass", segs=16)
    p.cyl((0.0, -0.08, 0.0), 0.012, 0.06, "brass", segs=8)
    p.lathe([(0.0, -0.08), (0.06, -0.08), (0.06, -0.092), (r * 0.98, -0.13), (r, -0.17), (r * 0.9, -0.23), (r * 0.6, -0.28),
             (0.03, -h + 0.002), (0.0, -h)], "glass_dirty", segs=20)
    p.sphere((0.0, -h - 0.0 + 0.012, 0.0), (0.012, 0.012, 0.012), "brass", segs=8, rings=5)
    return p, [], [("ANCHOR_light_ceiling_bulb", tuple(P["props"]["ceiling_bulb"]["lightAnchor"]), None)]


def wall_sconce():
    """Brass sconce: tall oval backplate with a cross scroll (gives the width), curved arm, flared tulip shade."""
    w, h, d = S("wall_sconce")
    p = C.Part()
    la = P["props"]["wall_sconce"]["lightAnchor"]
    oval = [(0.055 * math.cos(2 * math.pi * i / 24), h / 2 + h / 2 * math.sin(2 * math.pi * i / 24)) for i in range(24)]
    p.extrude(oval, 0.0, 0.012, "brass", axis="Z")
    p.extrude([(-w / 2, 0.085), (w / 2, 0.085), (w / 2 - 0.02, 0.105), (-w / 2 + 0.02, 0.105)], 0.0, 0.018, "brass", axis="Z")
    for sx in (-1, 1):
        p.sphere((sx * (w / 2 - 0.012), 0.095, 0.012), (0.012, 0.012, 0.006), "brass", segs=8, rings=5)
    p.tube([(0.0, 0.07, 0.012), (0.0, 0.07, 0.06), (0.0, 0.09, 0.11), (0.0, 0.11, la[2] - 0.01), (0.0, 0.115, la[2])], 0.008,
           "brass", segs=8)
    p.lathe([(0.0, 0.10), (0.026, 0.10), (0.03, 0.125), (0.0, 0.125)], "brass", segs=12, c=(0.0, 0.0, la[2]))
    rt = d - la[2] - 0.001
    top = h * 0.84
    p.lathe([(0.0, 0.122), (0.018, 0.122), (0.024, 0.15), (rt * 0.72, 0.2), (rt * 0.95, top - 0.03), (rt, top), (rt - 0.003, top),
             (rt * 0.92, top - 0.03), (rt * 0.68, 0.2), (0.016, 0.13), (0.0, 0.13)], "glass_dirty", segs=16, c=(0.0, 0.0, la[2]))
    return p, [], [("ANCHOR_light_wall_sconce", tuple(la), None)]


def chandelier():
    w, h, d = S("chandelier")
    p = C.Part()
    p.lathe([(0.0, 0.0), (0.08, 0.0), (0.08, -0.01), (0.05, -0.04), (0.0, -0.045)], "brass", segs=16)
    for i in range(9):  # chain links
        y = -0.05 - i * 0.033
        p.lathe([(0.004, y), (0.013, y - 0.004), (0.013, y - 0.026), (0.004, y - 0.03)], "brass", segs=6,
                xf=rot("Y", 90 * (i % 2), (0, y, 0)), recalc=True)
    col = [(0.0, -0.35), (0.03, -0.35), (0.05, -0.4), (0.035, -0.45), (0.06, -0.52), (0.09, -0.6), (0.085, -0.65),
           (0.05, -0.7), (0.035, -0.78), (0.02, -0.84), (0.01, -h + 0.005), (0.0, -h)]
    p.lathe(col, "brass", segs=14)
    n = 8
    reach = w / 2 - 0.07
    for k in range(n):
        a = 2 * math.pi * k / n
        ca, sa = math.cos(a), math.sin(a)
        pts = []
        for t in [i / 10 for i in range(11)]:
            rr = 0.07 + (reach - 0.07) * t
            y = -0.62 - 0.12 * math.sin(t * math.pi) + 0.1 * t
            pts.append((rr * ca, y, rr * sa))
        p.tube(pts, 0.011, "brass", segs=8)
        cx, cz = reach * ca, reach * sa
        cy = pts[-1][1]
        p.lathe([(0.0, cy), (0.025, cy + 0.005), (0.032, cy + 0.03), (0.0, cy + 0.03)], "brass", segs=10, c=(cx, 0.0, cz))
        p.lathe([(0.0, cy + 0.025), (0.02, cy + 0.025), (0.035, cy + 0.06), (0.062, cy + 0.15), (0.066, cy + 0.17),
                 (0.06, cy + 0.17), (0.055, cy + 0.15), (0.0, cy + 0.06)], "glass_dirty", segs=12, c=(cx, 0.0, cz))
        dx, dz = 0.6 * reach * ca, 0.6 * reach * sa  # crystal drop under each arm
        dy = -0.62 - 0.12 * math.sin(0.6 * math.pi) + 0.06 - 0.03
        p.lathe([(0.0, dy), (0.012, dy - 0.03), (0.0, dy - 0.07)], "glass_dirty", segs=6, c=(dx, 0.0, dz))
    return p, [], [("ANCHOR_light_chandelier", tuple(P["props"]["chandelier"]["lightAnchor"]), None)]


def exit_sign():
    w, h, d = S("exit_sign")
    p = C.Part()
    hw = w / 2
    p.box((-hw, 0.0, 0.0), (hw, h, d - 0.004), "plastic_old", bevel=0.008, segs=2)
    p.frame(0.0, h / 2, hw - 0.004, h / 2 - 0.004, [(0.0, d - 0.004), (0.0, d), (0.012, d), (0.012, d - 0.004)], "plastic_old")
    p.box((-hw + 0.016, 0.012, d - 0.004), (hw - 0.016, h - 0.012, d - 0.0015), "exit_sign_emissive")
    return p, [], [("ANCHOR_light_exit_sign", tuple(P["props"]["exit_sign"]["lightAnchor"]), None)]


# ================================================================================================ items

def item_fuse():
    w, h, d = S("fuse", "items")
    p = C.Part()
    r = w / 2
    thread = [(0.0, 0.0), (0.012, 0.0)]
    for i in range(5):
        y = 0.004 + i * 0.006
        thread += [(0.016, y), (0.0185, y + 0.003)]
    thread += [(0.018, 0.034), (0.0, 0.034)]
    p.lathe(thread, "brass", segs=14)
    p.lathe([(0.0, 0.034), (r * 0.8, 0.034), (r, 0.042), (r, 0.11), (r * 0.85, 0.122), (0.0, 0.122)], "ceramic", segs=16)
    p.lathe([(0.0, 0.122), (0.013, 0.122), (0.013, h - 0.003), (0.01, h), (0.0, h)], "brass", segs=12)
    for i in range(8):  # grip ribs
        a = 2 * math.pi * i / 8
        p.boxc((r * 0.97 * math.cos(a), 0.076, r * 0.97 * math.sin(a)), (0.006, 0.06, 0.006), "ceramic",
               xf=rot("Y", -math.degrees(a), (r * 0.97 * math.cos(a), 0.076, r * 0.97 * math.sin(a))))
    return p, [], []


def item_keycard():
    w, h, d = S("keycard", "items")
    p = C.Part()
    p.box((-w / 2, 0.0, -d / 2), (w / 2, h, d / 2), "plastic_white", bevel=0.0015)
    return p, [], []


def item_manager_key():
    w, h, d = S("manager_key", "items")
    p = C.Part()
    t = 0.004
    p.lathe([(0.008, 0.0), (0.014, 0.0), (0.014, t), (0.008, t)], "brass", segs=14, c=(-w / 2 + 0.014, 0.0, 0.0))
    p.box((-w / 2 + 0.027, 0.0, -0.003), (w / 2 - 0.002, t, 0.003), "brass")
    p.box((w / 2 - 0.022, 0.0, 0.003), (w / 2 - 0.008, t, d / 2), "brass")
    p.box((w / 2 - 0.016, 0.0, 0.009), (w / 2 - 0.002, t, d / 2), "brass")
    p.sphere((-w / 2 + 0.014, h - 0.009, -d / 2 + 0.012), (0.009, 0.009, 0.009), "fabric_chair", segs=8, rings=5)
    p.box((-w / 2 + 0.01, 0.0, -d / 2), (-w / 2 + 0.018, 0.012, -d / 2 + 0.01), "fabric_chair")
    return p, [], []


def item_fuel_can():
    w, h, d = S("fuel_can", "items")
    p = C.Part()
    hw, hd = w / 2, d / 2
    body = h - 0.05
    p.box((-hw, 0.0, -hd + 0.01), (hw, body, hd - 0.01), "metal_painted", bevel=0.02, segs=2)
    for sz in (-1, 1):  # embossed X on both faces
        z0, z1 = sorted((sz * (hd - 0.01), sz * hd))
        for ang in (35, -35):
            p.boxc((0.0, body / 2, (z0 + z1) / 2), (0.28, 0.035, z1 - z0), "metal_painted", xf=rot("Z", ang, (0.0, body / 2, 0)))
    p.box((-0.11, body, -0.012), (0.06, h - 0.008, 0.012), "metal_painted", bevel=0.006)
    for x in (-0.1, -0.025, 0.05):
        p.box((x - 0.01, body - 0.005, -0.012), (x + 0.01, h - 0.02, 0.012), "metal_painted")
    p.cyl((hw - 0.05, body - 0.01, 0.0), 0.022, 0.05, "metal_painted", segs=12)
    return p, [], []


def item_battery():
    w, h, d = S("battery", "items")
    p = C.Part()
    r = w / 2
    p.cyl((0.0, 0.0, 0.0), r * 0.92, 0.002, "metal_chrome", segs=16)
    p.lathe([(0.0, 0.002), (r, 0.002), (r, h - 0.006), (r * 0.9, h - 0.004), (0.0, h - 0.004)], "plastic_old", segs=16)
    p.cyl((0.0, h - 0.004, 0.0), r * 0.3, 0.004, "metal_chrome", segs=10)
    return p, [], []


def item_note():
    w, h, d = S("note", "items")
    p = C.Part()

    def f(u, v):
        return (-w / 2 + w * u, 0.0006 + 0.0006 * math.sin(u * 7 + v * 3) + 0.0007 * (v > 0.49 and v < 0.51), -d / 2 + d * v)
    p.sheet(f, 6, 10, "paper_note", thick=0.0005)
    return p, [], []


# ================================================================================================ handheld

def held_flashlight():
    w, h, d = S("flashlight", "handheld")
    p = C.Part()
    r = w / 2
    L = d / 2
    prof = [(0.0, -L), (0.016, -L), (0.0175, -L + 0.008), (0.0175, -L + 0.03), (0.0165, -L + 0.034), (0.0165, 0.02),
            (0.0185, 0.04), (r - 0.001, 0.075), (r, 0.08), (r, L - 0.006), (r - 0.003, L), (r - 0.006, L),
            (r - 0.006, L - 0.009), (0.0, L - 0.009)]  # bezel open in front of the lens
    p.lathe(prof, "metal_painted", segs=16, xf=rot("X", 90))
    for i in range(6):  # knurled grip rings
        y = -0.06 + i * 0.012
        p.lathe([(0.0165, y), (0.018, y + 0.003), (0.018, y + 0.006), (0.0165, y + 0.009)], "metal_painted", segs=16,
                xf=rot("X", 90), recalc=False)
    p.cyl((0.0, 0.0, L - 0.008), r - 0.006, 0.003, "glass_dirty", segs=16, axis="Z")
    p.box((-0.005, 0.0155, 0.0), (0.005, r - 0.002, 0.022), "metal_painted", bevel=0.002)  # switch
    a = tuple(P["handheld"]["flashlight"]["lightAnchor"])
    return p, [], [("ANCHOR_light_flashlight", a, None), ("ANCHOR_grip_flashlight", (0.0, 0.0, -0.03), None)]


def held_camcorder():
    w, h, d = S("camcorder", "handheld")
    p = C.Part()
    hw, hh, hd = w / 2, h / 2, d / 2
    la = P["handheld"]["camcorder"]["lensAnchor"]
    p.box((-hw + 0.004, -hh, -hd + 0.02), (hw - 0.012, hh - 0.025, hd - 0.05), "plastic_old", bevel=0.012, segs=2)
    p.box((-hw + 0.004, hh - 0.04, -hd), (-hw + 0.035, hh, hd - 0.1), "plastic_old", bevel=0.008, segs=2)  # viewfinder
    p.cyl((-hw + 0.0195, hh - 0.02, -hd), 0.017, 0.02, "plastic_old", segs=12, axis="Z")
    # lens barrel (profile r, axial; axial 0 = front plane): outer shell, front lip, then a 4.5 cm deep cavity whose
    # baked AO makes the lens read dark behind the front element (a capped barrel read as a beige disc)
    barrel = [(0.0, -0.07), (0.030, -0.07), (0.033, -0.012), (0.033, 0.0), (0.0255, 0.0), (0.024, -0.005),
              (0.019, -0.045), (0.0, -0.045)]
    p.lathe(barrel, "plastic_old", segs=18, xf=move(la[0], la[1], hd) @ rot("X", 90))
    p.cyl((la[0], la[1], hd - 0.009), 0.0238, 0.003, "glass_dirty", segs=18, axis="Z")  # front element
    p.sphere((la[0], la[1], hd - 0.045), (0.016, 0.016, 0.007), "glass_dirty", segs=12, rings=6)  # rear element
    p.box((hw - 0.012, -hh + 0.01, -hd + 0.03), (hw, hh - 0.04, hd - 0.06), "plastic_old", bevel=0.004)  # hand strap
    p.box((-0.015, hh - 0.025, hd - 0.08), (0.015, hh - 0.005, hd - 0.05), "plastic_old", bevel=0.005)  # mic
    p.box((-hw, -hh + 0.02, -hd + 0.05), (-hw + 0.006, hh - 0.04, hd - 0.07), "plastic_old", bevel=0.002)  # tape door
    p.cyl((0.012, hh - 0.025, -hd + 0.05), 0.008, 0.012, "plastic_old", segs=10)  # REC button
    return p, [], [("ANCHOR_lens", tuple(la), None), ("ANCHOR_grip_camcorder", (hw - 0.012, -0.01, 0.0), None)]


# ================================================================================================ wave 2: shared bits

def handwheel(p, c, r, mat, spokes=3, tr=0.007):
    """Valve handwheel facing +Z at centre c: rim (tube swept round a closed circle), spokes and hub."""
    n = 14
    p.tube([(c[0] + r * math.cos(2 * math.pi * i / n), c[1] + r * math.sin(2 * math.pi * i / n), c[2]) for i in range(n + 1)],
           tr, mat, segs=6, caps=False)
    for k in range(spokes):
        a = 2 * math.pi * k / spokes + 0.3
        p.tube([(c[0], c[1], c[2]), (c[0] + (r - tr) * math.cos(a), c[1] + (r - tr) * math.sin(a), c[2])], tr * 0.6, mat, segs=5,
               caps=False)
    p.cyl((c[0], c[1], c[2] - 0.012), 0.014, 0.02, mat, segs=8, axis="Z")


def steel_table(p, w, d, top, shelf_y, inset=0.04, mat="steel_kitchen"):
    """Stainless prep table centred on the origin: top with a turned-down edge, four tube legs on bullet feet, an
    undershelf, aprons under the top front and back (the space under the top stays open for hiding)."""
    hw, hd = w / 2, d / 2
    p.box((-hw, top - 0.035, -hd), (hw, top, hd), mat, bevel=0.004)
    for x in (-hw + inset, hw - inset):
        for z in (-hd + inset, hd - inset):
            p.cyl((x, 0.03, z), 0.019, top - 0.065, mat, segs=8)
            p.cyl((x, 0.0, z), 0.024, 0.03, mat, segs=8, r2=0.016)
    p.box((-hw + inset - 0.012, shelf_y, -hd + inset - 0.012), (hw - inset + 0.012, shelf_y + 0.02, hd - inset + 0.012), mat,
          bevel=0.003)
    for z in (-hd + inset, hd - inset):
        p.box((-hw + inset, top - 0.10, z - 0.011), (hw - inset, top - 0.035, z + 0.011), mat)


def folded(p, x, y, z, sx, sz, th, mat, k):
    """One folded towel / sheet lying flat (soft bevelled slab), turned a little by a deterministic hash."""
    p.box((x - sx / 2, y, z - sz / 2), (x + sx / 2, y + th, z + sz / 2), mat, bevel=th * 0.45, segs=2,
          xf=rot("Y", (hash01(k, 7.0) - 0.5) * 8, (x, y, z)))


# ================================================================================================ wave 2: kitchen, laundry

def ice_machine():
    """80s corridor ice machine: chrome legs, storage-bin cabinet with a flip-up door and chrome pull, louvred kick
    grille, chrome band, ice-maker head with a louvred grille and a name plate."""
    w, h, d = S("ice_machine")
    p = C.Part()
    hw = w / 2
    zf = d - 0.035  # cabinet front; the door pull stands proud up to d
    for x in (-hw + 0.05, hw - 0.05):
        for z in (0.06, zf - 0.06):
            p.cyl((x, 0.0, z), 0.018, 0.10, "metal_chrome", segs=8)
    yb = 0.96
    p.box((-hw, 0.10, 0.0), (hw, yb - 0.01, zf), "metal_painted", bevel=0.01)
    p.box((-hw, yb + 0.01, 0.0), (hw, h, zf), "metal_painted", bevel=0.012)
    p.box((-hw + 0.004, yb - 0.012, 0.0), (hw - 0.004, yb + 0.012, zf + 0.008), "metal_chrome")
    p.box((-hw + 0.06, 0.56, zf), (hw - 0.06, 0.90, zf + 0.014), "plastic_old", bevel=0.008)  # bin door
    p.tube([(-0.2, 0.855, zf + 0.014), (-0.2, 0.855, zf + 0.028), (0.2, 0.855, zf + 0.028), (0.2, 0.855, zf + 0.014)], 0.007,
           "metal_chrome", segs=6)
    p.box((-hw + 0.06, 0.13, zf), (hw - 0.06, 0.36, zf + 0.004), "plastic_old")  # kick grille back
    louvers(p, -hw + 0.07, hw - 0.07, 0.13, 0.36, zf + 0.01, "metal_painted", pitch=0.035, depth=0.014, t=0.004, ang=35)
    p.box((-hw + 0.05, 1.05, zf), (hw - 0.05, 1.47, zf + 0.006), "plastic_old")  # head grille back
    louvers(p, -hw + 0.06, hw - 0.06, 1.05, 1.47, zf + 0.012, "metal_painted", pitch=0.03, depth=0.014, t=0.004, ang=35)
    p.box((-0.15, 1.51, zf), (0.15, 1.56, zf + 0.004), "metal_chrome")  # name plate
    return p, [], []


def room_service_tray():
    """Breakfast left outside a door: chrome tray, a cloche over a plate, cup and saucer, milk jug."""
    w, h, d = S("room_service_tray")
    p = C.Part()
    hw, hd = w / 2, d / 2
    p.loft([rrect(0, 0, hw - 0.012, hd - 0.012, 0.04, 3, 0.0), rrect(0, 0, hw, hd, 0.05, 3, 0.02),
            rrect(0, 0, hw - 0.004, hd - 0.004, 0.047, 3, 0.022), rrect(0, 0, hw - 0.014, hd - 0.014, 0.04, 3, 0.006)],
           "metal_chrome", cap0=True, cap1=True)
    c = (-0.09, 0.0, 0.0)
    p.lathe([(0.0, 0.006), (0.125, 0.006), (0.13, 0.014), (0.12, 0.014), (0.09, 0.009), (0.0, 0.009)], "porcelain", segs=18, c=c)
    p.lathe([(0.0, 0.009), (0.112, 0.009), (0.114, 0.016), (0.108, 0.045), (0.09, 0.075), (0.06, 0.095), (0.025, 0.104),
             (0.0, 0.106)], "metal_chrome", segs=18, c=c)
    p.lathe([(0.0, 0.104), (0.008, 0.104), (0.006, 0.11), (0.013, 0.114), (0.012, h), (0.0, h)], "metal_chrome", segs=10, c=c)
    sc = (0.135, 0.0, -0.07)
    p.lathe([(0.0, 0.006), (0.035, 0.006), (0.058, 0.013), (0.056, 0.016), (0.03, 0.011), (0.0, 0.011)], "porcelain", segs=16, c=sc)
    p.lathe([(0.0, 0.011), (0.02, 0.011), (0.033, 0.024), (0.037, 0.058), (0.034, 0.058), (0.029, 0.026), (0.0, 0.022)],
            "porcelain", segs=14, c=sc)
    p.tube([(sc[0] + 0.034, 0.05, sc[2]), (sc[0] + 0.052, 0.046, sc[2]), (sc[0] + 0.052, 0.03, sc[2]), (sc[0] + 0.033, 0.026, sc[2])],
           0.004, "porcelain", segs=5)
    jc = (0.15, 0.0, 0.075)
    p.lathe([(0.0, 0.006), (0.026, 0.006), (0.03, 0.03), (0.024, 0.058), (0.02, 0.07), (0.024, 0.076), (0.0, 0.07)], "porcelain",
            segs=12, c=jc)
    return p, [], []


def minibar():
    """Wooden minibar cabinet: carcass, recessed plinth, door with a raised field, chrome bar handle."""
    w, h, d = S("minibar")
    p = C.Part()
    hw = w / 2
    zf = d - 0.045
    p.box((-hw, h - 0.03, 0.0), (hw, h, zf + 0.01), "wood_dark", bevel=0.006)
    p.box((-hw + 0.005, 0.06, 0.0), (hw - 0.005, h - 0.03, zf), "wood_dark")
    p.box((-hw + 0.03, 0.0, 0.03), (hw - 0.03, 0.06, zf - 0.03), "wood_dark")
    p.box((-hw + 0.01, 0.065, zf), (hw - 0.01, h - 0.035, zf + 0.02), "wood_dark", bevel=0.004)
    p.box((-hw + 0.06, 0.12, zf + 0.02), (hw - 0.06, h - 0.09, zf + 0.027), "wood_dark", bevel=0.01)
    x = hw - 0.045
    p.tube([(x, 0.36, zf + 0.027), (x, 0.36, zf + 0.039), (x, 0.56, zf + 0.039), (x, 0.56, zf + 0.027)], 0.006, "metal_chrome", segs=6)
    return p, [], []


def stove_industrial():
    """Six-burner range: legs, body, top plate, flue riser, three cast-iron grates over pairs of burners, knob rail,
    two oven doors with bar handles, rusty kick plate."""
    w, h, d = S("stove_industrial")
    p = C.Part()
    hw = w / 2
    zf = d - 0.05
    top = 0.84
    for x in (-hw + 0.05, hw - 0.05):
        for z in (0.06, zf - 0.06):
            p.cyl((x, 0.0, z), 0.026, 0.12, "steel_kitchen", segs=8, r2=0.02)
    p.box((-hw, 0.12, 0.0), (hw, top - 0.02, zf), "steel_kitchen", bevel=0.006)
    p.box((-hw, top - 0.02, 0.0), (hw, top, d - 0.02), "steel_kitchen", bevel=0.004)
    p.box((-hw, top, 0.0), (hw, h, 0.06), "steel_kitchen", bevel=0.004)
    gx = w / 3
    for i in range(3):
        cx = -hw + gx * (i + 0.5)
        x0, x1, z0, z1 = cx - gx / 2 + 0.015, cx + gx / 2 - 0.015, 0.08, d - 0.05
        for (a, b) in ((x0, x0 + 0.02), (x1 - 0.02, x1)):
            p.box((a, top, z0), (b, top + 0.035, z1), "metal_rust")
        for zz in (z0, (z0 + z1) / 2 - 0.01, z1 - 0.02):
            p.box((x0 + 0.02, top + 0.015, zz), (x1 - 0.02, top + 0.035, zz + 0.02), "metal_rust")
        for zz in (z0 + (z1 - z0) * 0.27, z0 + (z1 - z0) * 0.73):
            p.cyl((cx, top, zz), 0.055, 0.016, "metal_rust", segs=12)
            p.cyl((cx, top + 0.016, zz), 0.034, 0.006, "metal_rust", segs=10)
    p.box((-hw, 0.70, zf), (hw, top - 0.02, zf + 0.012), "steel_kitchen")  # knob rail (gas manifold cover)
    for i in range(6):
        x = -hw + w * (i + 0.5) / 6
        p.cyl((x, 0.76, zf + 0.012), 0.021, 0.026, "steel_kitchen", segs=10, axis="Z")
        p.box((x - 0.003, 0.76, zf + 0.038), (x + 0.003, 0.778, zf + 0.041), "metal_rust")
    for (x0, x1) in ((-hw + 0.02, -0.01), (0.01, hw - 0.02)):
        p.box((x0, 0.18, zf), (x1, 0.66, zf + 0.014), "steel_kitchen", bevel=0.004)
        p.tube([(x0 + 0.05, 0.62, zf + 0.014), (x0 + 0.05, 0.62, zf + 0.04), (x1 - 0.05, 0.62, zf + 0.04), (x1 - 0.05, 0.62, zf + 0.014)],
               0.009, "steel_kitchen", segs=8)
    p.box((-hw + 0.01, 0.12, zf), (hw - 0.01, 0.165, zf + 0.004), "metal_rust")
    return p, [], []


def counter_steel():
    """Kitchen island prep table (hide: crouch under it): steel table, a stockpot and a stack of trays on the
    undershelf, kept clear of the hide eye."""
    w, h, d = S("counter_steel")
    p = C.Part()
    steel_table(p, w, d, h, 0.16)
    sy = 0.18
    p.lathe([(0.0, sy), (0.13, sy), (0.14, sy + 0.01), (0.14, sy + 0.2), (0.132, sy + 0.2), (0.132, sy + 0.015), (0.0, sy + 0.015)],
            "steel_kitchen", segs=16, c=(-0.55, 0.0, 0.0))
    for sx in (-1, 1):  # pot handles
        xa, xb = sorted((-0.55 + sx * 0.135, -0.55 + sx * 0.17))
        p.box((xa, sy + 0.16, -0.015), (xb, sy + 0.175, 0.015), "steel_kitchen")
    for k in range(4):
        p.box((0.3, sy + k * 0.022, -0.2), (0.75, sy + k * 0.022 + 0.018, 0.12), "steel_kitchen", bevel=0.003,
              xf=rot("Y", (hash01(k, 3.0) - 0.5) * 6, (0.52, sy, -0.04)))
    return p, [], []


def sink_steel():
    """Commercial double sink: drainboard with ribs, two deep bowls (real cavities), backsplash, wall-mounted
    gooseneck faucet with two valves, legs and undershelf."""
    w, h, d = S("sink_steel")
    p = C.Part()
    hw = w / 2
    deck = 0.75
    for x in (-hw + 0.04, hw - 0.04):
        for z in (0.06, d - 0.06):
            p.cyl((x, 0.03, z), 0.019, deck - 0.08 - 0.03, "steel_kitchen", segs=8)
            p.cyl((x, 0.0, z), 0.024, 0.03, "steel_kitchen", segs=8, r2=0.016)
    p.box((-hw + 0.03, 0.15, 0.05), (hw - 0.03, 0.17, d - 0.05), "steel_kitchen", bevel=0.003)
    bz0, bz1 = 0.09, 0.51
    bowls = [(-0.18, 0.18), (0.22, 0.56)]
    t = deck - 0.03
    p.box((-hw, t, bz1), (hw, deck, d), "steel_kitchen", bevel=0.006)  # front strip (rolled edge)
    p.box((-hw, t, 0.0), (hw, deck, bz0), "steel_kitchen")
    p.box((-hw, t, bz0), (bowls[0][0], deck, bz1), "steel_kitchen")  # drainboard
    p.box((bowls[0][1], t, bz0), (bowls[1][0], deck, bz1), "steel_kitchen")
    p.box((bowls[1][1], t, bz0), (hw, deck, bz1), "steel_kitchen")
    for (x0, x1) in bowls:
        cx, cz, bw, bd = (x0 + x1) / 2, (bz0 + bz1) / 2, (x1 - x0) / 2, (bz1 - bz0) / 2
        p.loft([rrect(cx, cz, bw + 0.012, bd + 0.012, 0.03, 2, t - 0.25), rrect(cx, cz, bw + 0.012, bd + 0.012, 0.03, 2, t - 0.001),
                rrect(cx, cz, bw, bd, 0.015, 2, t - 0.001), rrect(cx, cz, bw - 0.01, bd - 0.01, 0.03, 2, t - 0.24)],
               "steel_kitchen", cap0=True, cap1=True)
        p.cyl((cx, t - 0.239, cz), 0.03, 0.003, "metal_chrome", segs=10)  # drain
    for i in range(5):  # drainboard ribs, falling toward the bowl
        z = bz0 + 0.05 + i * 0.08
        p.box((-hw + 0.04, deck, z - 0.006), (bowls[0][0] - 0.03, deck + 0.005, z + 0.006), "steel_kitchen")
    p.box((-hw, deck, 0.0), (hw, h, 0.035), "steel_kitchen", bevel=0.004)  # backsplash
    fx = 0.2
    p.tube([(0.1, 0.84, 0.035), (0.1, 0.84, 0.06), (0.3, 0.84, 0.06), (0.3, 0.84, 0.035)], 0.012, "metal_chrome", segs=8)
    for x in (0.1, 0.3):
        p.cyl((x, 0.84, 0.035), 0.018, 0.04, "metal_chrome", segs=10, axis="Z")
        p.box((x - 0.03, 0.855, 0.065), (x + 0.03, 0.865, 0.075), "metal_chrome")
        p.box((x - 0.005, 0.84, 0.065), (x + 0.005, 0.89, 0.075), "metal_chrome")
    p.tube([(fx, 0.84, 0.06), (fx, 0.855, 0.15), (fx, 0.845, 0.23), (fx, 0.80, 0.26)], 0.011, "metal_chrome", segs=8)
    return p, [], []


def fridge_tall():
    """Upright commercial fridge: feet, steel body, two doors with black gaskets and long bar handles, compressor
    head with a louvred grille and a thermometer window."""
    w, h, d = S("fridge_tall")
    p = C.Part()
    hw = w / 2
    zf = d - 0.07
    for x in (-hw + 0.05, hw - 0.05):
        for z in (0.06, zf - 0.06):
            p.cyl((x, 0.0, z), 0.022, 0.08, "steel_kitchen", segs=8, r2=0.016)
    p.box((-hw, 0.08, 0.0), (hw, 1.78, zf), "steel_kitchen", bevel=0.006)
    p.box((-hw, 1.78, 0.0), (hw, h, zf + 0.02), "steel_kitchen", bevel=0.008)
    p.box((-hw + 0.05, 1.81, zf + 0.02), (hw - 0.05, 1.97, zf + 0.024), "plastic_old")
    louvers(p, -hw + 0.06, hw - 0.06, 1.81, 1.97, zf + 0.03, "steel_kitchen", pitch=0.028, depth=0.012, t=0.003, ang=35)
    p.box((hw - 0.2, 1.88, zf + 0.024), (hw - 0.09, 1.93, zf + 0.03), "plastic_old")  # thermometer window
    for (y0, y1) in ((0.10, 0.97), (0.99, 1.76)):
        p.box((-hw + 0.008, y0 - 0.004, zf), (hw - 0.008, y1 + 0.004, zf + 0.008), "plastic_old")  # gasket
        p.box((-hw + 0.012, y0, zf + 0.008), (hw - 0.012, y1, zf + 0.04), "steel_kitchen", bevel=0.006)
        x = hw - 0.07
        p.tube([(x, y0 + 0.12, zf + 0.04), (x, y0 + 0.12, zf + 0.06), (x, y1 - 0.12, zf + 0.06), (x, y1 - 0.12, zf + 0.04)], 0.01,
               "steel_kitchen", segs=8)
    return p, [], []


def laundry_machine(kind):
    """Coin-op hotel laundry machine: recessed plinth, bevelled cabinet, fascia with knobs and a coin box, a porthole
    door standing proud (chrome drum dish, two chrome rings, dirty glass dome, hinge, handle). The washer has a
    smaller door low and a detergent drawer; the dryer a big door high, a lint slot and top vents."""
    w, h, d = S(kind)
    p = C.Part()
    hw = w / 2
    zf = d - 0.07
    dryer = kind == "dryer"
    p.box((-hw + 0.02, 0.0, 0.02), (hw - 0.02, 0.08, zf - 0.02), "plastic_white")
    p.box((-hw, 0.08, 0.0), (hw, h - (0.003 if dryer else 0.0), zf), "plastic_white", bevel=0.015, segs=2)  # dryer: vents on top
    p.box((-hw + 0.012, h - 0.17, zf), (hw - 0.012, h - 0.02, zf + 0.02), "plastic_white", bevel=0.006)  # fascia
    for x in ((0.18,) if dryer else (0.12, 0.24)):
        p.cyl((x, h - 0.095, zf + 0.02), 0.028 if dryer else 0.022, 0.022, "metal_chrome", segs=12, axis="Z")
    p.box((-0.27, h - 0.13, zf + 0.02), (-0.13, h - 0.05, zf + 0.03), "metal_chrome", bevel=0.003)  # coin box
    p.box((-0.215, h - 0.1, zf + 0.03), (-0.185, h - 0.094, zf + 0.034), "plastic_white")  # coin slot
    cy, R = (0.6, 0.23) if dryer else (0.5, 0.19)
    p.cyl((0.0, cy, zf), R - 0.02, 0.012, "metal_chrome", segs=20, axis="Z")  # drum dish behind the glass
    p.annulus((0.0, cy, zf), R - 0.03, R, 0.0, 0.045, "metal_chrome", segs=24)
    p.annulus((0.0, cy, zf), R - 0.045, R - 0.02, 0.045, 0.055, "metal_chrome", segs=24)
    p.sphere((0.0, cy, zf + 0.03), (R - 0.035, R - 0.035, 0.034), "glass_dirty", segs=20, rings=8)
    p.box((-R - 0.03, cy - 0.06, zf), (-R + 0.01, cy + 0.06, zf + 0.035), "metal_chrome", bevel=0.004)  # hinge
    p.box((R - 0.01, cy - 0.05, zf + 0.02), (R + 0.025, cy + 0.05, zf + 0.06), "metal_chrome", bevel=0.006)  # handle
    if dryer:
        p.box((-0.16, 0.2, zf), (0.16, 0.245, zf + 0.012), "metal_chrome", bevel=0.003)  # lint filter slot
        p.box((-0.15, 0.214, zf + 0.012), (0.15, 0.231, zf + 0.013), "plastic_white")
        for i in range(6):  # top vents
            x = -0.2 + i * 0.08
            p.box((x - 0.025, h - 0.006, 0.15), (x + 0.025, h, 0.45), "metal_chrome")
    else:
        p.box((-0.1, h - 0.155, zf + 0.02), (0.06, h - 0.105, zf + 0.026), "plastic_white", bevel=0.003)  # soap drawer
        p.box((-0.08, h - 0.137, zf + 0.026), (0.04, h - 0.125, zf + 0.03), "metal_chrome")
    return p, [], []


def laundry_table():
    """Folding table (hide: under it): steel table with stacks of folded linen on top and on the undershelf at the
    ends, the middle kept clear of the hide eye."""
    w, h, d = S("laundry_table")
    p = C.Part()
    top = h - 0.12
    steel_table(p, w, d, top, 0.16)
    k = 0
    for (x, z, n) in ((-0.7, -0.12, 3), (-0.28, 0.1, 2), (0.15, -0.1, 3), (0.62, 0.08, 1)):
        for i in range(n):
            folded(p, x, top + i * 0.04, z, 0.34, 0.27, 0.04, "fabric_linen", k)
            k += 1
    for (x, n) in ((-0.72, 3), (0.72, 2)):
        for i in range(n):
            folded(p, x, 0.18 + i * 0.04, 0.0, 0.3, 0.42, 0.04, "fabric_linen", k)
            k += 1
    return p, [], []


# ================================================================================================ wave 2: plant room

def boiler():
    """Old vertical hot-water boiler: riveted drum on a plinth, domed top and flue, burner with blower at the front,
    manhole cover, pressure gauge and water-level glass, flow pipe over the top and down the right with a gate
    valve, return pipe up the left to the back wall, safety valve and a control box."""
    w, h, d = S("boiler")
    p = C.Part()
    hw, hd = w / 2, d / 2
    cz = -0.05
    R = 0.48
    p.box((-0.55, 0.0, -0.55), (0.55, 0.2, 0.45), "metal_rust", bevel=0.01)
    p.cyl((0.0, 0.2, cz), R, 1.45, "metal_painted", segs=24, caps=False)
    for y in (0.3, 0.95, 1.56):
        p.cyl((0.0, y, cz), R + 0.012, 0.05, "metal_rust", segs=24, caps=False)
    p.lathe([(R, 1.65), (R - 0.04, 1.75), (R - 0.16, 1.83), (R - 0.34, 1.87), (0.0, 1.88)], "metal_painted", segs=24,
            c=(0.0, 0.0, cz))
    p.cyl((0.0, 1.8, cz), 0.11, h - 0.08 - 1.8, "metal_rust", segs=14, caps=False)  # flue
    p.lathe([(0.0, h - 0.08), (0.13, h - 0.08), (0.13, h), (0.0, h)], "metal_rust", segs=14, c=(0.0, 0.0, cz))  # collar
    p.box((-0.22, 0.24, 0.34), (0.22, 0.6, hd), "metal_painted", bevel=0.012)  # burner
    p.cyl((0.22, 0.42, 0.5), 0.08, 0.14, "metal_painted", segs=12, axis="X")  # blower
    p.cyl((-0.1, 0.42, hd - 0.004), 0.025, 0.004, "brass", segs=10, axis="Z")  # sight port
    p.cyl((0.0, 1.2, R + cz - 0.03), 0.13, 0.05, "metal_rust", segs=16, axis="Z")  # manhole cover
    p.tube([(0.25, 1.42, 0.34), (0.3, 1.47, 0.46), (0.3, 1.52, 0.46)], 0.008, "brass", segs=6)
    p.cyl((0.3, 1.58, 0.44), 0.07, 0.04, "brass", segs=16, axis="Z")
    p.cyl((0.3, 1.58, 0.48), 0.058, 0.003, "metal_painted", segs=16, axis="Z")
    for y in (0.85, 1.35):
        p.box((-0.33, y - 0.03, 0.33), (-0.27, y + 0.03, 0.43), "brass", bevel=0.004)
    p.cyl((-0.3, 0.88, 0.40), 0.014, 0.44, "brass", segs=8)
    pr = 0.06
    p.tube([(0.2, 1.78, cz), (0.2, 2.0, cz), (hw - 0.07, 2.0, cz), (hw - 0.07, 0.75, cz), (hw - 0.07, 0.75, -hd)], pr,
           "metal_painted", segs=12)  # flow: over the top, down the right side, back into the wall
    for y in (1.75, 1.05):
        p.cyl((hw - 0.07, y, cz), 0.075, 0.025, "metal_rust", segs=12)  # flanges
    p.sphere((hw - 0.07, 1.45, cz), (0.075, 0.1, 0.075), "metal_rust", segs=12, rings=8)  # gate valve
    p.cyl((hw - 0.07, 1.45, cz), 0.016, 0.2, "metal_rust", segs=8, axis="Z")
    handwheel(p, (hw - 0.07, 1.45, cz + 0.21), 0.066, "brass", spokes=4)
    p.tube([(-0.42, 0.42, cz), (-hw + 0.07, 0.42, cz), (-hw + 0.07, 1.95, cz), (-hw + 0.07, 1.95, -hd)], 0.05,
           "metal_painted", segs=12)
    p.cyl((-hw + 0.07, 1.2, cz), 0.07, 0.025, "metal_rust", segs=12)
    p.cyl((-0.2, 1.82, 0.12), 0.03, 0.12, "brass", segs=10)  # safety valve
    p.box((-0.2, 1.9, 0.11), (-0.06, 1.915, 0.13), "brass")
    p.box((0.42, 1.0, 0.05), (0.6, 1.3, 0.3), "metal_painted", bevel=0.008)  # control box on the drum
    return p, [], []


def water_heater():
    """Gas water heater: tank on three legs, domed top, rust round the base, burner and thermostat boxes on the
    front, flow pipes up and back into the wall, relief valve with its discharge pipe down the side."""
    w, h, d = S("water_heater")
    p = C.Part()
    hw = w / 2
    R = hw - 0.005
    cz = d / 2
    for k in range(3):
        a = 2 * math.pi * k / 3 + 0.5
        p.cyl((0.24 * math.cos(a), 0.0, cz + 0.24 * math.sin(a)), 0.022, 0.1, "metal_rust", segs=8)
    p.cyl((0.0, 0.1, cz), R, 1.5, "metal_painted", segs=20, caps=False)
    p.lathe([(0.0, 0.1), (R, 0.1)], "metal_painted", segs=20, c=(0.0, 0.0, cz))
    p.cyl((0.0, 0.1, cz), R + 0.004, 0.16, "metal_rust", segs=20, caps=False)
    p.lathe([(R, 1.6), (R - 0.03, 1.66), (R - 0.15, 1.7), (0.0, 1.71)], "metal_painted", segs=20, c=(0.0, 0.0, cz))
    for x in (-0.12, 0.12):
        p.tube([(x, 1.69, cz), (x, h - 0.02, cz), (x, h - 0.02, 0.0)], 0.02, "metal_painted", segs=10)
    p.box((-0.07, 0.15, d - 0.04), (0.07, 0.26, d), "metal_painted", bevel=0.006)  # burner control
    p.box((-0.08, 0.3, d - 0.012), (0.08, 0.45, d), "metal_painted", bevel=0.003)  # thermostat plate
    p.box((hw - 0.04, 1.46, cz - 0.04), (hw, 1.54, cz + 0.04), "metal_painted", bevel=0.005)  # relief valve
    p.tube([(hw - 0.015, 1.46, cz), (hw - 0.015, 0.14, cz)], 0.012, "metal_painted", segs=8)
    p.box((-hw, 0.18, cz - 0.02), (-R, 0.24, cz + 0.02), "metal_rust")  # drain cock
    return p, [], []


def pipe_run():
    """Three pipes along the wall under the ceiling on two brackets: a big rusty main with flanges, a painted line
    with a gate valve and handwheel, a thin painted line; U-bolts over each pipe."""
    w, h, d = S("pipe_run")
    p = C.Part()
    hw = w / 2
    lines = (((0.27, 0.215, 0.07), "metal_rust"), ((0.09, 0.20, 0.045), "metal_painted"), ((0.10, 0.07, 0.028), "metal_painted"))
    for (y, z, r), mat in lines:
        p.cyl((-hw, y, z), r, w, mat, segs=12, axis="X")
    for x in (-0.9, 0.35):
        p.cyl((x - 0.01, 0.27, 0.215), 0.08, 0.02, "metal_rust", segs=12, axis="X")
    for x in (-0.75, 0.75):
        p.box((x - 0.03, 0.0, 0.0), (x + 0.03, h, 0.008), "metal_painted")
        p.box((x - 0.015, 0.183, 0.008), (x + 0.015, 0.198, 0.25), "metal_painted")
        p.box((x - 0.015, 0.03, 0.008), (x + 0.015, 0.045, 0.24), "metal_painted")
        for (y, z, r), _m in lines:
            rr = r + 0.006
            p.tube([(x, y - r * 0.2, z + rr)] + [(x, y + rr * math.sin(math.pi * i / 6), z + rr * math.cos(math.pi * i / 6))
                                              for i in range(7)] + [(x, y - r * 0.2, z - rr)], 0.005, "metal_painted", segs=5)
    vx, (vy, vz, vr) = -0.4, lines[1][0]
    p.sphere((vx, vy, vz), (0.07, 0.06, 0.06), "metal_painted", segs=12, rings=6)
    p.cyl((vx, vy, vz), 0.012, 0.06, "metal_painted", segs=8, axis="Z")
    handwheel(p, (vx, vy, vz + 0.062), 0.048, "metal_rust")
    return p, [], []


def valve_panel():
    """Manifold on a wall board: header with risers through the top edge, a supply from below, three gate valves with
    brass handwheels, a pressure gauge and pipe clamps."""
    w, h, d = S("valve_panel")
    p = C.Part()
    hw = w / 2
    zp = 0.12
    p.box((-hw, 0.0, 0.0), (hw, h, 0.015), "metal_painted")
    p.cyl((-hw + 0.04, 0.32, zp), 0.045, w - 0.08, "metal_painted", segs=12, axis="X")
    for x in (-hw + 0.04, hw - 0.04):
        p.sphere((x, 0.32, zp), (0.012, 0.045, 0.045), "metal_painted", segs=10, rings=6)  # end caps
    for x in (-0.24, 0.0, 0.24):
        p.cyl((x, 0.32, zp), 0.028, h - 0.32, "metal_painted", segs=10)
        p.sphere((x, 0.55, zp), (0.045, 0.05, 0.045), "metal_rust", segs=10, rings=6)
        p.cyl((x, 0.55, zp), 0.014, 0.11, "metal_rust", segs=8, axis="Z")
        handwheel(p, (x, 0.55, zp + 0.12), 0.055, "brass")
        p.box((x - 0.035, 0.7, 0.015), (x + 0.035, 0.73, zp + 0.03), "metal_painted")  # clamp
    p.cyl((0.33, 0.0, zp), 0.035, 0.32, "metal_painted", segs=10)
    p.cyl((-0.33, 0.36, zp), 0.008, 0.07, "brass", segs=6)
    p.cyl((-0.33, 0.47, zp - 0.02), 0.05, 0.04, "brass", segs=16, axis="Z")
    p.cyl((-0.33, 0.47, zp + 0.02), 0.042, 0.003, "metal_painted", segs=16, axis="Z")
    p.box((-0.333, 0.47, zp + 0.023), (-0.327, 0.505, zp + 0.025), "metal_rust")  # needle
    return p, [], []


def mop_bucket():
    """Janitor's bucket on casters with a wringer box and its lever, the mop standing in it."""
    w, h, d = S("mop_bucket")
    p = C.Part()
    hw, hd = w / 2, d / 2
    y0, y1 = 0.06, 0.38
    p.loft([rrect(0, 0, hw - 0.04, hd - 0.04, 0.07, 3, y0), rrect(0, 0, hw - 0.008, hd - 0.008, 0.09, 3, y1 - 0.02),
            rrect(0, 0, hw, hd, 0.1, 3, y1), rrect(0, 0, hw - 0.02, hd - 0.02, 0.09, 3, y1),
            rrect(0, 0, hw - 0.055, hd - 0.055, 0.06, 3, y0 + 0.03)], "plastic_old", cap0=True, cap1=True)
    for x in (-hw + 0.07, hw - 0.07):
        for z in (-hd + 0.07, hd - 0.07):
            p.cyl((x - 0.012, 0.03, z), 0.03, 0.024, "plastic_old", segs=10, axis="X")
            p.box((x - 0.02, 0.03, z - 0.02), (x + 0.02, y0 + 0.01, z + 0.02), "plastic_old")
    p.box((-hw + 0.04, y1 - 0.02, -hd + 0.04), (hw - 0.04, y1 + 0.15, -0.03), "plastic_old", bevel=0.02, segs=2)  # wringer
    p.tube([(hw - 0.05, y1 + 0.12, -0.1), (hw - 0.03, y1 + 0.3, -0.12), (hw - 0.03, 0.88, -0.14)], 0.014, "plastic_old", segs=8)
    p.sphere((0.0, y1 - 0.02, 0.07), (0.12, 0.07, 0.1), "fabric_linen", segs=12, rings=6)  # mop head in the water
    for k in range(5):
        a = -0.9 + k * 0.45
        p.tube([(0.02 * math.cos(a), y1 + 0.02, 0.07 + 0.02 * math.sin(a)), (0.1 * math.cos(a), y1 + 0.03, 0.07 + 0.09 * math.sin(a)),
                (0.14 * math.cos(a), y1 - 0.01, 0.07 + 0.12 * math.sin(a))], 0.012, "fabric_linen", segs=5, r_end=0.008)
    piv = (0.0, 0.2, 0.07)  # handle: one straight stick from the mop head, leaning back against the wringer
    p.cyl(piv, 0.012, 1.12, "wood_dark", segs=8, xf=rot("Z", 4, piv) @ rot("X", -12, piv))
    return p, [], []


# ================================================================================================ wave 2: pool, spa

def lifeguard_chair():
    """Tall pool-side chair: two splayed chrome A-frames (front legs carry the ladder steps), braces, seat,
    backrest slats and armrests; foot pads keep the slanted tubes above the floor."""
    w, h, d = S("lifeguard_chair")
    p = C.Part()
    r, pad = 0.022, 0.026
    ys = 1.46

    def leg(sx, zb, zt, ytop=ys, xt=0.31):
        return [(sx * (w / 2 - pad), 0.012, zb), (sx * xt, ytop, zt)]
    for sx in (-1, 1):
        f, b = leg(sx, d / 2 - pad, 0.08), leg(sx, -d / 2 + pad, -0.17)
        p.tube(f, r, "metal_chrome", segs=10)
        p.tube(b + [(sx * 0.30, h - r - 0.01, -0.24)], r, "metal_chrome", segs=10)
        p.sphere((sx * 0.30, h - r - 0.01, -0.24), r * 1.05, "metal_chrome", segs=8, rings=5)
        for (x, z) in (f[0][::2], b[0][::2]):  # foot pads: the slanted tube ends stay above the floor
            p.cyl((x, 0.0, z), pad, 0.012, "metal_chrome", segs=10)
        for t in (0.34, 0.68):  # side braces
            pa = [f[0][k] + (f[1][k] - f[0][k]) * t for k in range(3)]
            pb = [b[0][k] + (b[1][k] - b[0][k]) * t for k in range(3)]
            p.tube([pa, pb], 0.014, "metal_chrome", segs=8)
        p.tube([(sx * 0.31, ys + 0.06, 0.12), (sx * 0.32, ys + 0.24, 0.1), (sx * 0.305, ys + 0.26, -0.21)], 0.016, "metal_chrome",
               segs=8)  # armrest
    p.tube([(-0.34, 0.75, -0.3), (0.34, 0.75, -0.3)], 0.014, "metal_chrome", segs=8)
    for t in (0.24, 0.48, 0.72):  # steps between the front legs
        y = 0.012 + (ys - 0.012) * t
        x = (w / 2 - pad) + (0.31 - (w / 2 - pad)) * t
        z = (d / 2 - pad) + (0.08 - (d / 2 - pad)) * t
        p.box((-x + 0.01, y - 0.015, z - 0.06), (x - 0.01, y + 0.015, z + 0.06), "plastic_white", bevel=0.006)
    p.box((-0.32, ys, -0.21), (0.32, ys + 0.06, 0.15), "plastic_white", bevel=0.012, segs=2)
    for y in (1.66, 1.78, 1.9):
        z = -0.17 - (y - ys) * 0.15
        p.box((-0.3, y, z - 0.012), (0.3, y + 0.08, z + 0.012), "plastic_white", bevel=0.005, xf=rot("X", -8, (0.0, y, z)))
    return p, [], []


def shower_head():
    """Wall shower: mixer with escutcheon and two lever handles, riser pipe, top wall bracket, arm and rose."""
    w, h, d = S("shower_head")
    p = C.Part()
    my = 0.065
    p.cyl((0.0, my, 0.0), 0.065, 0.008, "metal_chrome", segs=16, axis="Z")
    p.cyl((0.0, my, 0.008), 0.03, 0.045, "metal_chrome", segs=12, axis="Z", r2=0.026)
    for sx in (-1, 1):
        p.tube([(sx * 0.02, my, 0.035), (sx * 0.085, my, 0.035)], 0.01, "metal_chrome", segs=8)
        xa, xb = sorted((sx * 0.08, sx * w / 2))
        p.box((xa, my - 0.012, 0.025), (xb, my + 0.012, 0.045), "metal_chrome", bevel=0.004)  # lever handle
    p.cyl((0.0, my + 0.03, 0.03), 0.011, 0.44, "metal_chrome", segs=10)
    p.cyl((0.0, h - 0.03, 0.0), 0.03, 0.03, "metal_chrome", segs=12, axis="Z")
    p.tube([(0.0, h - 0.03, 0.03), (0.0, h - 0.03, 0.12), (0.0, h - 0.06, 0.18), (0.0, h - 0.115, 0.193)], 0.011, "metal_chrome",
           segs=10)
    p.lathe([(0.0, 0.0), (0.07, 0.0), (0.07, 0.012), (0.03, 0.05), (0.012, 0.062), (0.0, 0.064)], "metal_chrome", segs=16,
            xf=move(0.0, h - 0.17, d - 0.07) @ rot("X", -35))
    return p, [], []


def sauna_bench():
    """Sauna bench against the wall (hide: under it): slatted seat on four frames, three backrest boards on the back
    posts, a wooden bucket with hoops and a ladle on the seat end."""
    w, h, d = S("sauna_bench")
    p = C.Part()
    hw = w / 2
    m = "sauna_wood"
    seat = 0.45
    for x in (-hw + 0.04, -0.36, 0.36, hw - 0.04):
        p.box((x - 0.022, 0.0, d - 0.09), (x + 0.022, seat - 0.03, d - 0.045), m, bevel=0.004)
        p.box((x - 0.022, 0.0, 0.0), (x + 0.022, h - 0.002, 0.045), m, bevel=0.004)
        p.box((x - 0.022, seat - 0.075, 0.045), (x + 0.022, seat - 0.03, d - 0.02), m, bevel=0.004)
    for i in range(5):
        z0 = 0.075 + i * 0.11
        p.box((-hw, seat - 0.03, z0), (hw, seat, z0 + 0.085), m, bevel=0.005)
    for y in (0.56, 0.69, 0.82):
        p.box((-hw, y, 0.045), (hw, y + 0.08, 0.07), m, bevel=0.005, xf=rot("X", -4, (0.0, y, 0.045)))
    bc = (0.72, 0.0, 0.32)
    p.lathe([(0.0, seat), (0.1, seat), (0.12, seat + 0.17), (0.11, seat + 0.17), (0.09, seat + 0.015), (0.0, seat + 0.015)], m, segs=14,
            c=bc)
    for (yy, rr) in ((0.04, 0.109), (0.13, 0.12)):
        p.cyl((bc[0], seat + yy, bc[2]), rr, 0.02, m, segs=14, caps=False)
    p.tube([(bc[0] + 0.02, seat + 0.06, bc[2]), (bc[0] + 0.09, seat + 0.17, bc[2] + 0.02), (bc[0] + 0.26, seat + 0.26, bc[2] + 0.05)],
           0.008, m, segs=6)
    p.lathe([(0.0, seat + 0.03), (0.035, seat + 0.03), (0.04, seat + 0.07), (0.0, seat + 0.065)], m, segs=10,
            c=(bc[0] + 0.0, 0.0, bc[2]))
    return p, [], []


def towel_rack():
    """Chrome ladder towel rail on four wall posts, a towel draped over one rung."""
    w, h, d = S("towel_rack")
    p = C.Part()
    zr, r = d - 0.025, 0.016
    for sx in (-1, 1):
        x = sx * (w / 2 - r)
        p.cyl((x, r, zr), r, h - 2 * r, "metal_chrome", segs=10)
        for y in (r, h - r):
            p.sphere((x, y, zr), r, "metal_chrome", segs=10, rings=6)
        for y in (0.12, h - 0.12):
            p.cyl((x, y, 0.0), 0.011, zr, "metal_chrome", segs=8, axis="Z")
            p.cyl((x, y, 0.0), 0.024, 0.006, "metal_chrome", segs=12, axis="Z")
    for k in range(7):
        p.cyl((-w / 2 + 0.03, 0.1 + k * 0.13, zr), 0.01, w - 0.06, "metal_chrome", segs=8, axis="X")
    yr, rr = 0.62, 0.016

    def towel(u, v):
        x = -0.2 + 0.4 * u
        wav = 0.003 * math.sin(u * 9.0 + v * 2.0)
        if v < 0.45:
            t = v / 0.45
            return (x, 0.3 + (yr - 0.3) * t, zr + rr + 0.006 * (1 - t) + wav)
        if v < 0.55:
            a = math.pi * (v - 0.45) / 0.1
            return (x, yr + rr * math.sin(a), zr + rr * math.cos(a))
        t = (v - 0.55) / 0.45
        return (x, yr - (yr - 0.4 - 0.03 * math.sin(u * 7)) * t, zr - rr - 0.005 * t + wav)
    p.sheet(towel, 8, 14, "fabric_linen", thick=0.004)
    return p, [], []


# ================================================================================================ wave 2: penthouse

def _piano_outline():
    """Grand piano case outline (x, z), keyboard toward +Z: front edge at z = 0.31 (the front lid hinge line),
    straight bass side on -X, S-shaped bentside on +X, rounded tail at z = -0.95. Counter-clockwise from above."""
    def bez(p0, p1, p2, p3, n):
        out = []
        for i in range(1, n + 1):
            t = i / n
            a, b, c_, e = (1 - t) ** 3, 3 * t * (1 - t) ** 2, 3 * t * t * (1 - t), t ** 3
            out.append((a * p0[0] + b * p1[0] + c_ * p2[0] + e * p3[0], a * p0[1] + b * p1[1] + c_ * p2[1] + e * p3[1]))
        return out
    pts = [(-0.75, 0.31), (0.75, 0.31), (0.75, 0.15)]
    pts += bez((0.75, 0.15), (0.75, -0.25), (0.22, -0.42), (0.08, -0.86), 10)
    pts += bez((0.08, -0.86), (0.02, -1.0), (-0.62, -0.98), (-0.75, -0.62), 8)
    return pts


def grand_piano():
    """Black lacquered grand, lid closed: case (rim) and lid as extrusions of the outline (a seam between them),
    front lid flap, keybed with cheek blocks, 52 ivory and 36 black keys, name board, three tapered legs on casters,
    pedal lyre with three pedals."""
    w, h, d = S("grand_piano")
    p = C.Part()
    m, iv = "wood_lacquer_black", "ivory"
    out = _piano_outline()
    p.extrude(out, 0.62, 0.975, m, axis="Y")
    p.extrude(out, 0.978, h, m, axis="Y")
    p.extrude([(-0.75, 0.31), (0.75, 0.31), (0.75, 0.5), (-0.75, 0.5)], 0.62, 0.975, m, axis="Y")
    p.extrude([(-0.75, 0.313), (0.75, 0.313), (0.75, 0.5), (-0.75, 0.5)], 0.978, h, m, axis="Y")
    p.box((-0.75, 0.6, 0.5), (0.75, 0.68, 0.93), m)  # keybed
    for sx in (-1, 1):
        xa, xb = sorted((sx * 0.75, sx * 0.69))
        p.box((xa, 0.6, 0.5), (xb, 0.8, d / 2), m, bevel=0.008)
    p.box((-0.69, 0.66, 0.925), (0.69, 0.71, d / 2), m)  # key slip
    p.box((-0.69, 0.72, 0.5), (0.69, 0.83, 0.66), m, bevel=0.004)  # name board / fallboard folded back
    kw = 1.38 / 52
    for i in range(52):
        x0 = -0.69 + i * kw
        p.box((x0 + 0.0006, 0.70, 0.66), (x0 + kw - 0.0006, 0.722, 0.92), iv)
        if "ABCDEFG"[i % 7] in "ACDFG" and i < 51:
            xc = x0 + kw
            p.box((xc - 0.0065, 0.722, 0.66), (xc + 0.0065, 0.735, 0.80), m)
    for (x, z) in ((-0.66, 0.42), (0.66, 0.42), (-0.25, -0.78)):
        p.loft([[(x - 0.045, 0.6, z - 0.045), (x + 0.045, 0.6, z - 0.045), (x + 0.045, 0.6, z + 0.045), (x - 0.045, 0.6, z + 0.045)],
                [(x - 0.032, 0.07, z - 0.032), (x + 0.032, 0.07, z - 0.032), (x + 0.032, 0.07, z + 0.032), (x - 0.032, 0.07, z + 0.032)]],
               m, cap0=True, cap1=True)
        p.cyl((x - 0.012, 0.035, z), 0.035, 0.024, m, segs=10, axis="X")
        p.box((x - 0.02, 0.035, z - 0.012), (x + 0.02, 0.07, z + 0.012), m)
    for sx in (-1, 1):
        p.box((sx * 0.07 - 0.014, 0.1, 0.6), (sx * 0.07 + 0.014, 0.6, 0.63), m, bevel=0.004)  # lyre posts
    p.box((-0.15, 0.05, 0.57), (0.15, 0.12, 0.68), m, bevel=0.008)  # pedal box
    for x in (-0.06, 0.0, 0.06):
        p.box((x - 0.012, 0.075, 0.66), (x + 0.012, 0.088, 0.75), iv, bevel=0.003)
    return p, [], []


def bar_counter():
    """Hotel bar: panelled wood front with raised fields, brass foot rail on brackets, end panels, marble top with a
    brass nosing; staff side with a work shelf, a lower shelf and dividers, open for hiding behind."""
    w, h, d = S("bar_counter")
    p = C.Part()
    hw, hd = w / 2, d / 2
    fz = hd - 0.09
    p.box((-hw + 0.04, 0.10, fz - 0.04), (hw - 0.04, h - 0.05, fz), "wood_panel")
    p.box((-hw + 0.05, 0.0, fz - 0.06), (hw - 0.05, 0.10, fz - 0.02), "wood_panel")
    n = 6
    fw = (w - 0.08 - 0.08 * (n + 1)) / n
    for i in range(n):
        x0 = -hw + 0.04 + 0.08 + i * (fw + 0.08)
        p.box((x0, 0.2, fz), (x0 + fw, h - 0.2, fz + 0.012), "wood_panel", bevel=0.015)
    p.tube([(-hw + 0.12, 0.17, hd - 0.04), (hw - 0.12, 0.17, hd - 0.04)], 0.022, "brass", segs=10)
    for x in (-hw + 0.25, -0.4, 0.4, hw - 0.25):
        p.tube([(x, 0.17, fz), (x, 0.17, hd - 0.04)], 0.012, "brass", segs=8)
    for x in (-hw + 0.12, hw - 0.12):
        p.sphere((x, 0.17, hd - 0.04), 0.026, "brass", segs=10, rings=6)
    for sx in (-1, 1):
        xa, xb = sorted((sx * hw, sx * (hw - 0.04)))
        p.box((xa, 0.0, -hd + 0.02), (xb, h - 0.05, fz), "wood_panel", bevel=0.006)
    p.box((-hw, h - 0.05, -hd), (hw, h, hd), "marble_top", bevel=0.006)
    p.box((-hw + 0.005, h - 0.065, hd - 0.012), (hw - 0.005, h - 0.05, hd - 0.002), "brass")
    p.box((-hw + 0.04, 0.78, -hd + 0.02), (hw - 0.04, 0.80, fz - 0.04), "wood_panel")
    p.box((-hw + 0.04, 0.35, -hd + 0.06), (hw - 0.04, 0.37, fz - 0.04), "wood_panel")
    p.box((-hw + 0.04, 0.0, -hd + 0.06), (hw - 0.04, 0.10, fz - 0.04), "wood_panel")
    for x in (-0.6, 0.0, 0.6):
        p.box((x - 0.01, 0.10, -hd + 0.06), (x + 0.01, 0.78, fz - 0.04), "wood_panel")
    return p, [], []


def bar_stool():
    """Brass bar stool: domed base, column, foot ring on three spokes, brass seat pan, padded leather cushion."""
    w, h, d = S("bar_stool")
    p = C.Part()
    r = w / 2
    p.lathe([(0.0, 0.0), (r, 0.0), (r, 0.012), (r - 0.04, 0.03), (0.04, 0.05), (0.03, 0.06), (0.0, 0.06)], "brass", segs=24)
    p.cyl((0.0, 0.06, 0.0), 0.026, 0.64, "brass", segs=12)
    ring = [(0.16 + 0.011 * math.cos(2 * math.pi * i / 6), 0.3 + 0.011 * math.sin(2 * math.pi * i / 6)) for i in range(6)]
    p.lathe(ring, "brass", segs=20, loop=True)
    for k in range(3):
        a = 2 * math.pi * k / 3
        p.tube([(0.02 * math.cos(a), 0.3, 0.02 * math.sin(a)), (0.152 * math.cos(a), 0.3, 0.152 * math.sin(a))], 0.008, "brass", segs=6)
    p.lathe([(0.0, 0.69), (0.15, 0.69), (0.172, 0.708), (0.0, 0.708)], "brass", segs=20)
    p.lathe([(0.0, 0.704), (0.178, 0.704), (0.192, 0.72), (0.197, 0.745), (0.192, 0.77), (0.172, 0.79), (0.12, 0.798), (0.0, h)],
            "leather_old", segs=24)
    return p, [], []


def floor_lamp():
    """Brass standard lamp: stepped base, pole with two collars, socket, harp and finial, linen drum shade (a closed
    thin shell, seen from inside and out)."""
    w, h, d = S("floor_lamp")
    p = C.Part()
    p.lathe([(0.0, 0.0), (0.14, 0.0), (0.14, 0.012), (0.12, 0.025), (0.05, 0.04), (0.03, 0.06), (0.0, 0.06)], "brass", segs=20)
    p.cyl((0.0, 0.06, 0.0), 0.011, 1.22, "brass", segs=10)
    for y in (0.5, 0.9):
        p.lathe([(0.0, y - 0.015), (0.016, y - 0.015), (0.02, y), (0.016, y + 0.015), (0.0, y + 0.015)], "brass", segs=10)
    p.lathe([(0.0, 1.28), (0.02, 1.28), (0.022, 1.36), (0.0, 1.36)], "brass", segs=10)
    for sx in (-1, 1):
        p.tube([(sx * 0.02, 1.3, 0.0), (sx * 0.06, 1.36, 0.0), (sx * 0.06, 1.52, 0.0), (sx * 0.01, h - 0.04, 0.0)], 0.004, "brass",
               segs=5)
    p.sphere((0.0, h - 0.02, 0.0), 0.02, "brass", segs=10, rings=6)
    r0, r1, y0, y1, t = w / 2, 0.15, 1.24, 1.6, 0.004
    p.lathe([(r0, y0), (r1, y1), (r1 - t, y1), (r0 - t, y0)], "fabric_linen", segs=24, loop=True)
    return p, [], []


def bed_king():
    """Penthouse king bed against the wall: the double bed's base, spread and pillows (bed()) with a tall tufted
    velvet headboard between wooden posts, plus a velvet bolster; shifted so the headboard back is on the wall."""
    w, h, d = S("bed_king")
    p, _c, _a = bed("bed_king", velvet=True)
    for v in p.bm.verts:
        v.co.z += d / 2
    return p, [], []


def bookshelf():
    """Hotel office bookcase: carcass with crown and plinth, four shelves, rows of ledgers and paperbacks (some
    leaning, one horizontal stack per shelf), archive boxes on the top shelf, a framed photo of the hotel."""
    w, h, d = S("bookshelf")
    p = C.Part()
    hw = w / 2
    m = "wood_dark"
    p.box((-hw, 0.0, 0.0), (-hw + 0.025, h - 0.04, d - 0.01), m)
    p.box((hw - 0.025, 0.0, 0.0), (hw, h - 0.04, d - 0.01), m)
    p.box((-hw, h - 0.04, 0.0), (hw, h, d), m, bevel=0.01, segs=2)
    p.box((-hw + 0.025, 0.0, 0.03), (hw - 0.025, 0.08, d - 0.03), m)
    p.box((-hw + 0.025, 0.08, 0.0), (hw - 0.025, h - 0.04, 0.012), m)
    shelves = [0.08, 0.46, 0.84, 1.22, 1.6]
    p.box((-hw + 0.025, 0.06, 0.012), (hw - 0.025, 0.08, d - 0.015), m)
    for y in shelves[1:]:
        p.box((-hw + 0.025, y - 0.022, 0.012), (hw - 0.025, y, d - 0.015), m, bevel=0.003)
    k = 0
    for si, y in enumerate(shelves):
        lim = (shelves[si + 1] - 0.022 if si + 1 < len(shelves) else h - 0.04) - y - 0.012
        x = -hw + 0.03
        if si == len(shelves) - 1:  # archive boxes
            while x < hw - 0.3:
                bw = 0.26 + 0.06 * hash01(si, x)
                p.box((x, y, 0.03), (x + bw, y + min(0.27, lim), d - 0.03), "cardboard", bevel=0.004,
                      xf=rot("Y", (hash01(x, 2.0) - 0.5) * 5, (x + bw / 2, y, d / 2)))
                x += bw + 0.02
            continue
        stack_at, stacked = -0.3 + 0.5 * hash01(si, 9.0), False
        while x < hw - 0.03:
            if si == 2 and 0.2 < x < 0.46:  # the framed photo's place
                x = 0.46
                continue
            if not stacked and x >= stack_at:
                stacked = True
                for j in range(4):  # horizontal stack
                    th = 0.025 + 0.015 * hash01(k, j)
                    p.box((x, y + j * 0.04, d - 0.05 - 0.21), (x + 0.2, y + j * 0.04 + th, d - 0.05), "cardboard",
                          xf=rot("Y", (hash01(k, j, 1.0) - 0.5) * 10, (x + 0.1, y, d - 0.15)))
                x += 0.21
                k += 1
                continue
            bw = 0.018 + 0.03 * hash01(k, 2.0)
            bh = min(0.17 + 0.16 * hash01(k, 3.0), lim)
            bd = 0.17 + 0.09 * hash01(k, 4.0)
            if x + bw > hw - 0.03:
                break
            z1 = d - 0.025 - 0.02 * hash01(k, 5.0)
            lean = 0.0
            if hash01(k, 6.0) < 0.06 and x + bw + 0.09 < hw - 0.03:
                lean = 12.0  # tipped to the right over its bottom-right corner, into a gap
            p.box((x, y, z1 - bd), (x + bw, y + bh, z1), "cardboard",
                  xf=rot("Z", -lean, (x + bw, y, z1)) if lean else None)
            x += bw + 0.0015 + (bh * 0.22 + 0.01 if lean else 0.0)
            k += 1
    fx, fy, fz = 0.33, shelves[2], 0.2
    tilt = rot("X", -12, (fx, fy, fz))
    p.box((fx - 0.075, fy, fz - 0.012), (fx + 0.075, fy + 0.19, fz), "wood_dark", bevel=0.003, xf=tilt)
    p.box((fx - 0.06, fy + 0.015, fz), (fx + 0.06, fy + 0.175, fz + 0.002), "paper_poster", xf=tilt)
    return p, [], []


def wall_safe():
    """Small wall safe: steel body, door with hinge barrels, brass combination dial with a knurled ring, brass
    T-handle."""
    w, h, d = S("wall_safe")
    p = C.Part()
    hw = w / 2
    zb = d - 0.022
    p.box((-hw, 0.0, 0.0), (hw, h, zb), "metal_painted", bevel=0.01)
    p.box((-hw + 0.03, 0.03, zb), (hw - 0.03, h - 0.03, zb + 0.012), "metal_painted", bevel=0.004)
    for y in (0.08, h - 0.08):
        p.cyl((-hw + 0.022, y - 0.03, zb + 0.006), 0.008, 0.06, "metal_painted", segs=8)
    dc = (0.05, 0.27, zb + 0.012)
    p.cyl(dc, 0.048, 0.004, "brass", segs=20, axis="Z")
    p.lathe([(0.0, 0.0), (0.036, 0.0), (0.036, 0.007), (0.03, 0.01), (0.0, 0.01)], "brass", segs=20,
            xf=move(dc[0], dc[1], dc[2] + 0.002) @ rot("X", 90))
    p.box((dc[0] - 0.002, dc[1] + 0.036, dc[2]), (dc[0] + 0.002, dc[1] + 0.046, dc[2] + 0.006), "metal_painted")
    p.cyl((0.05, 0.13, zb + 0.012), 0.012, 0.012, "brass", segs=10, axis="Z")
    p.box((0.05 - 0.05, 0.13 - 0.008, d - 0.006), (0.05 + 0.05, 0.13 + 0.008, d), "brass", bevel=0.003)
    return p, [], []


def suite_wardrobe():
    """Penthouse wardrobe in black lacquer: three bays, the side bays fixed panels with mirrors in brass frames, the
    centre bay a door (child PROP_suite_wardrobe_door: hinge at its +X edge, extends to -X, opens with a POSITIVE
    rotation about local Y like PROP_wardrobe_door) with a louvred upper part to see out of while hiding, a lower
    panel with a brass inlay frame and a brass pull; rod, shelf and one hanger inside, clear of the hide eye."""
    w, h, d = S("suite_wardrobe")
    p = C.Part()
    hw = w / 2
    m, b = "wood_lacquer_black", "brass"
    zf = d - 0.03
    dx = 0.33
    p.box((-hw, 0.08, 0.0), (-hw + 0.022, h - 0.06, zf), m)
    p.box((hw - 0.022, 0.08, 0.0), (hw, h - 0.06, zf), m)
    p.box((-hw + 0.022, 0.0, 0.0), (hw - 0.022, 0.012, zf), m)
    p.box((-hw + 0.022, 0.08, 0.0), (hw - 0.022, 0.10, zf), m)
    p.box((-hw + 0.022, h - 0.08, 0.0), (hw - 0.022, h - 0.06, zf), m)
    p.box((-hw + 0.022, 0.10, 0.0), (hw - 0.022, h - 0.08, 0.012), m)
    p.box((-hw + 0.012, 0.012, 0.04), (hw - 0.012, 0.08, zf - 0.03), m)
    p.box((-hw, h - 0.06, 0.0), (hw, h, d - 0.004), m, bevel=0.012, segs=2)
    p.box((-hw + 0.02, h - 0.036, d - 0.006), (hw - 0.02, h - 0.028, d), b)  # brass inlay line on the crown
    for x in (-dx, dx):
        p.box((x - 0.011, 0.10, 0.012), (x + 0.011, h - 0.08, zf), m)
    p.box((-dx + 0.011, 1.98, 0.012), (dx - 0.011, 2.0, zf - 0.02), m)
    p.tube([(-dx + 0.011, 1.92, 0.3), (dx - 0.011, 1.92, 0.3)], 0.012, b, segs=10)
    x, hy = 0.17, 1.92
    p.tube([(x, hy + 0.012, 0.30), (x, hy + 0.035, 0.30), (x + 0.02, hy + 0.04, 0.30), (x + 0.03, hy + 0.02, 0.30),
            (x + 0.005, hy - 0.06, 0.30), (x - 0.2, hy - 0.2, 0.30), (x + 0.2, hy - 0.2, 0.30), (x + 0.005, hy - 0.06, 0.30)],
           0.0025, b, segs=5)
    for sx in (-1, 1):
        xa, xb = sorted((sx * (dx + 0.011), sx * (hw - 0.022)))
        p.box((xa, 0.10, zf), (xb, h - 0.08, zf + 0.02), m, bevel=0.004)
        p.box((xa + 0.065, 0.35, zf + 0.02), (xb - 0.065, 1.95, zf + 0.023), "mirror_dirty")
        p.frame((xa + xb) / 2, 1.15, (xb - xa) / 2 - 0.05, 0.815, [(0.0, zf + 0.02), (0.02, zf + 0.02), (0.02, zf + 0.025),
                                                                   (0.004, zf + 0.026), (0.0, zf + 0.024)], b)
    door = C.Part()
    dw, dh, t = 2 * (dx + 0.009), (h - 0.08) - 0.10, 0.01
    door.box((-dw, 0.0, -t), (-dw + 0.06, dh, t), m, bevel=0.003)
    door.box((-0.06, 0.0, -t), (0.0, dh, t), m, bevel=0.003)
    door.box((-dw + 0.06, 0.0, -t), (-0.06, 0.1, t), m, bevel=0.003)
    door.box((-dw + 0.06, 0.1, -0.006), (-0.06, 0.82, 0.006), m)
    door.box((-dw + 0.06, 0.82, -t), (-0.06, 0.9, t), m, bevel=0.003)
    door.box((-dw + 0.06, dh - 0.1, -t), (-0.06, dh, t), m, bevel=0.003)
    louvers(door, -dw + 0.06, -0.06, 0.9, dh - 0.1, 0.0, m)
    door.frame(-dw / 2, 0.46, (dw - 0.12) / 2 - 0.04, 0.32, [(0.0, 0.006), (0.008, 0.006), (0.008, 0.009), (0.0, 0.009)], b)
    xh = -dw + 0.035
    door.tube([(xh, 0.86, t), (xh, 0.86, 0.016), (xh, 1.26, 0.016), (xh, 1.26, t)], 0.006, b, segs=8)
    for y in (0.15, dh - 0.15):
        door.cyl((0.0, y, 0.0), 0.006, 0.07, b, segs=8)
    return p, [("PROP_suite_wardrobe_door", door, (dx + 0.009, 0.10, zf + 0.01))], []


# ================================================================================================ wave 2: items

def _digit_strokes(ch):
    """Glyph strokes of a digit as rectangles (gx0, gy0, gx1, gy1) in a 1 x 1.6 box, x right, y up."""
    s = 0.24
    return {
        "2": [(0, 1.6 - s, 1, 1.6), (1 - s, 0.8, 1, 1.6), (0, 0.8 - s / 2, 1, 0.8 + s / 2), (0, 0, s, 0.8), (0, 0, 1, s)],
        "1": [(0.5 - s / 2, 0, 0.5 + s / 2, 1.6), (0.15, 1.25, 0.5, 1.6 - 0.02), (0.15, 0, 0.85, s)],
        "4": [(0, 0.6, s, 1.6), (0, 0.6, 1, 0.6 + s), (0.62, 0, 0.62 + s, 1.6)],
    }[ch]


def item_room_key():
    """The key of room 214: an old brass bit key on a split ring through a big turned-wood fob with '214' inlaid in
    brass on top. Lying flat; the number reads upright from the +Z side (its up is -Z, like ITEM_note)."""
    w, h, d = S("room_key", "items")
    p = C.Part()
    tx, tz0, tz1 = -0.018, -0.02, d / 2  # fob: hole end toward -Z
    th = h - 0.004  # fob thickness; the split ring rises to h over the hole
    tw, tl = 0.054, tz1 - tz0
    cz = (tz0 + tz1) / 2
    p.loft([rrect(tx, cz, tw / 2 - 0.004, tl / 2 - 0.004, 0.02, 3, 0.0), rrect(tx, cz, tw / 2, tl / 2, 0.024, 3, 0.004),
            rrect(tx, cz, tw / 2, tl / 2, 0.024, 3, th - 0.004), rrect(tx, cz, tw / 2 - 0.005, tl / 2 - 0.005, 0.019, 3, th)],
           "wood_dark", cap0=True, cap1=True)
    hz = tz0 + 0.011
    p.annulus((tx, th, hz), 0.0045, 0.0075, 0.0, 0.0012, "brass", segs=12, axis="Y")  # grommet round the hole
    # '214' inlaid in brass, read from the +Z side looking down: the reader's right is +X and up is -Z (right = up x
    # front with front +Y, as for ITEM_note), so glyph (gx right, gy up) -> node x = tx + gx, z = ztext - gy.
    # Checked on a top-down render with screen-up = -Z (it read rotated 180 deg with x = tx - gx).
    gw, gh, gap = 0.0105, 0.0168, 0.0035
    sc = gh / 1.6
    gx0s = [-(3 * gw + 2 * gap) / 2 + i * (gw + gap) for i in range(3)]
    ztext, gy0 = cz + 0.008, -gh / 2
    for gx0, ch in zip(gx0s, "214"):
        for (a, b_, c, e) in _digit_strokes(ch):
            p.box((tx + gx0 + a * gw, th - 0.0004, ztext - (gy0 + e * sc)), (tx + gx0 + c * gw, th + 0.001, ztext - (gy0 + b_ * sc)),
                  "brass")
    # split ring through the hole, tilted down from the fob top to the table
    rc_x, rc_z, rr = tx, hz - 0.0145, 0.0145
    ring = []
    for i in range(15):
        a = 2 * math.pi * i / 14
        z = rc_z + rr * math.cos(a)
        ring.append((rc_x + rr * math.sin(a), 0.0026 + th * (z - (rc_z - rr)) / (2 * rr), z))
    p.tube(ring, 0.0016, "brass", segs=5, caps=False)
    # the key: flat bow on the ring's low side, shank toward +X / -Z, bit sticking out toward -Z
    bow = (rc_x + 0.004, rc_z - rr - 0.001)  # the ring's low side passes through the bow's eye
    p.annulus((bow[0], 0.0, bow[1]), 0.0055, 0.0095, 0.0, 0.003, "brass", segs=14, axis="Y")
    n_ = math.hypot(1.0, 0.3)
    ux, uz = 1.0 / n_, -0.3 / n_
    s0 = (bow[0] + ux * 0.009, 0.0018, bow[1] + uz * 0.009)
    s1 = (s0[0] + ux * 0.05, 0.0018, s0[2] + uz * 0.05)
    p.tube([s0, s1], 0.0018, "brass", segs=6)
    p.sphere((s0[0], 0.0028, s0[2]), 0.0028, "brass", segs=8, rings=4)  # collar, resting on the table (was 1 mm under)
    p.box((s1[0] - 0.008, 0.0, s1[2] - 0.012), (s1[0], 0.0036, s1[2]), "brass",
          xf=rot("Y", math.degrees(math.atan2(-uz, ux)), (s1[0], 0.0, s1[2])))
    return p, [], []


# ================================================================================================ registry + build

PROP_BUILDERS = {
    "bed_double": lambda: bed("bed_double"), "bed_single": lambda: bed("bed_single"), "wardrobe": wardrobe,
    "nightstand": nightstand, "dresser_tv": dresser_tv, "armchair": armchair, "chair": chair, "sofa": sofa,
    "coffee_table": coffee_table, "reception_desk": reception_desk, "key_rack": key_rack, "bell": bell,
    "luggage_cart": luggage_cart, "linen_cart": linen_cart, "fuse_panel": fuse_panel, "card_reader": card_reader,
    "generator": generator, "payphone": payphone, "portrait": portrait, "plant_dead": plant_dead, "toilet": toilet,
    "sink": sink, "bathtub": bathtub, "shelf_service": shelf_service, "locker": locker, "desk_office": desk_office,
    "filing_cabinet": filing_cabinet, "rug": rug, "poster": poster, "mannequin": mannequin, "sun_lounger": sun_lounger,
    "pool_ladder": pool_ladder, "suitcase": suitcase, "crt_tv_floor": crt_tv_floor, "ceiling_fluo": ceiling_fluo,
    "ceiling_bulb": ceiling_bulb, "wall_sconce": wall_sconce, "chandelier": chandelier, "exit_sign": exit_sign,
    # wave 2 (M5 floors)
    "ice_machine": ice_machine, "room_service_tray": room_service_tray, "minibar": minibar,
    "stove_industrial": stove_industrial, "counter_steel": counter_steel, "sink_steel": sink_steel, "fridge_tall": fridge_tall,
    "washing_machine": lambda: laundry_machine("washing_machine"), "dryer": lambda: laundry_machine("dryer"),
    "laundry_table": laundry_table, "boiler": boiler, "water_heater": water_heater, "pipe_run": pipe_run,
    "valve_panel": valve_panel, "mop_bucket": mop_bucket, "lifeguard_chair": lifeguard_chair, "shower_head": shower_head,
    "sauna_bench": sauna_bench, "towel_rack": towel_rack, "grand_piano": grand_piano, "bar_counter": bar_counter,
    "bar_stool": bar_stool, "bed_king": bed_king, "floor_lamp": floor_lamp, "bookshelf": bookshelf, "wall_safe": wall_safe,
    "suite_wardrobe": suite_wardrobe,
}
ITEM_BUILDERS = {"fuse": item_fuse, "keycard": item_keycard, "manager_key": item_manager_key, "fuel_can": item_fuel_can,
                 "battery": item_battery, "note": item_note, "room_key": item_room_key}
HELD_BUILDERS = {"flashlight": held_flashlight, "camcorder": held_camcorder}
GROUPS = {"props": ("props", PROP_BUILDERS), "items": ("items", ITEM_BUILDERS), "held": ("handheld", HELD_BUILDERS)}


def expected_bounds(group, kind):
    d = P[group][kind]
    w, h, dep = d["size"]
    pl = "item" if group == "items" else "held" if group == "handheld" else d["placement"]
    if pl == "wall":
        return pl, ((-w / 2, 0, 0), (w / 2, h, dep))
    if pl == "ceiling":
        return pl, ((-w / 2, -h, -dep / 2), (w / 2, 0, dep / 2))
    if pl == "held":
        return pl, ((-w / 2, -h / 2, -dep / 2), (w / 2, h / 2, dep / 2))
    return pl, ((-w / 2, 0, -dep / 2), (w / 2, h, dep / 2))


def build_group(name):
    C.reset_scene()
    group, builders = GROUPS[name]
    missing = [k for k in P[group] if k not in builders]
    if missing:
        raise RuntimeError("no builder for %s" % missing)
    roots, place, expected = {}, {}, {}
    for kind, fn in builders.items():
        node = P[group][kind]["node"]
        part, children, anchors = fn()
        ob = C.make_object(node, part)
        for (cname, cpart, cloc) in children:
            C.make_object(cname, cpart, parent=ob, loc=cloc)
        for (aname, aloc, arot) in anchors:
            C.make_empty(aname, ob, aloc, rot_three=arot)
        roots[kind] = ob
        place[kind], expected[node] = expected_bounds(group, kind)
    C.report_nodes(list(roots.values()), expected)
    meshes = [o for r in roots.values() for o in C.descendants(r) if o.type == "MESH"]

    def hidden(ob, c, n):
        root = ob
        while root.parent:
            root = root.parent
        kind = next(k for k, r in roots.items() if r is root)
        pl = place[kind]
        if ob.parent is not None:
            return False
        if pl in ("floor", "surface", "item") and c.y < 0.002 and n.y < -0.9:
            return True
        if pl == "wall" and c.z < 0.002 and n.z < -0.9:
            return True
        if pl == "ceiling" and c.y > -0.002 and n.y > 0.9:
            return True
        return False
    C.lightmap_uvs(meshes, hidden=hidden, size=AO[name][0])
    # bake slots on a grid, each with its own contact context (floor / wall behind / ceiling above)
    coll = bpy.data.collections.new("CTX")
    bpy.context.scene.collection.children.link(coll)
    cols = 8
    spacing = 6.0
    for i, (kind, ob) in enumerate(roots.items()):
        sx, sz = (i % cols) * spacing, (i // cols) * spacing
        pl = place[kind]
        w, h, dep = P[group][kind]["size"]
        y0 = 0.0
        if pl == "wall":
            y0 = P[group][kind].get("mount", 0.0)
        if pl == "ceiling":
            y0 = H_ROOM
        ob.location = C.T(sx, y0, sz)
        m = max(w, dep) / 2 + 1.0
        if pl in ("floor", "surface", "item", "wall"):
            C.context_plane("CTX_floor_%s" % kind, (sx - m, -0.05, sz - m), (sx + m, 0.0, sz + m), coll)
        if pl == "wall":
            C.context_plane("CTX_wall_%s" % kind, (sx - m, 0.0, sz - 0.05), (sx + m, H_ROOM, sz), coll)
        if pl == "ceiling":
            C.context_plane("CTX_ceil_%s" % kind, (sx - m, H_ROOM, sz - m), (sx + m, H_ROOM + 0.05, sz + m), coll)
    size, dist, samples = AO[name]
    img = C.bake_ao(meshes, size, "AO_" + name, dist, samples=samples)
    for ob in roots.values():
        ob.location = (0.0, 0.0, 0.0)
    for o in [o for o in bpy.data.objects if o.name.startswith("CTX_")]:
        bpy.data.objects.remove(o)
    bpy.data.collections.remove(coll)
    bpy.context.view_layer.update()
    if "--save-ao" in sys.argv:
        img.filepath_raw = os.path.join(sys.argv[sys.argv.index("--save-ao") + 1], "ao_%s.png" % name).replace("\\", "/")
        img.file_format = "PNG"
        img.save()
    C.export_glb(os.path.join(C.MODELS_DIR, "%s.glb" % name).replace("\\", "/"), list(roots.values()))
    worst = C.report_nodes(list(roots.values()), expected)
    print("GROUP %s done, worst bbox err %.2f cm" % (name, worst))


def main():
    args = [a for a in C.script_args() if not a.startswith("--")]
    only = [a for a in args if a in GROUPS]
    for g in only or list(GROUPS):
        build_group(g)
    print("PROPS=OK")


main()
