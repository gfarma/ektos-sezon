// First-person viewmodel: flashlight in the lower right, camcorder lower left that comes up while RMB is held.
// Lives on LAYER.VIEWMODEL (the camcorder view does not render it). Everything is scaled toward the camera by
// client.json viewmodel.scale: a smaller object closer to the eye looks identical but never pokes through walls
// (the capsule keeps walls >= player radius away from the eye).
import * as THREE from 'three';
import { CLIENT, DEG } from '../config';
import { LAYER, setLayer } from '../../render/layers';

const V = CLIENT.viewmodel;

function vec(a: number[]): THREE.Vector3 { return new THREE.Vector3(a[0], a[1], a[2]); }

/** Program cache key of the self-light patch (every hand/tool material shares it: one program per parameter set). */
export const VM_LIFT_KEY = 'es-vm-lift-2';
const VM_FRAG_DECL = `
uniform float vmAmbient;
uniform float vmBounce;
uniform vec3 vmSrc;
uniform float vmWrap;
uniform float vmUnder;
uniform float vmLight;
`;
/**
 * Self-light, after the emissive map: a faint floor plus the beam's bounce, lit like a soft diffuse light from the
 * lit spot ahead (vmSrc, view space). It uses the shaded albedo (diffuseColor = colour x map) and the mapped normal,
 * so the worn texture and the form of the hands and tools survive: faces toward the spot brighten, faces toward the
 * eye stay in shade. The floor is shaded too (wave 4: a flat floor read as a pale cut-out in a dark room): full on
 * faces turned up, vmUnder of it on faces turned down.
 */
const VM_FRAG_MAIN = `
{
  vec3 vmL = normalize( vmSrc + vViewPosition );
  float vmN = clamp( ( dot( normal, vmL ) + vmWrap ) / ( 1.0 + vmWrap ), 0.0, 1.0 );
  float vmUp = clamp( dot( normal, normalize( ( viewMatrix * vec4( 0.0, 1.0, 0.0, 0.0 ) ).xyz ) ) * 0.5 + 0.5, 0.0, 1.0 );
  totalEmissiveRadiance += diffuseColor.rgb * ( vmAmbient * mix( vmUnder, 1.0, vmUp ) + vmBounce * vmN );
}
`;
export interface LiftUniforms {
  vmAmbient: { value: number };
  vmBounce: { value: number };
  vmSrc: { value: THREE.Vector3 };
  vmWrap: { value: number };
  vmUnder: { value: number };
  vmLight: { value: number };
}
/**
 * After the scene's lights: they reach the hands and tools at vmLight of their strength (wave 4). The tools are drawn
 * scaled toward the eye and the skin is paler than the hotel's dark carpets and wallpaper, so in a dim room the same
 * fixture and ambient light left a pale forearm 3-5x brighter than the room around it (measured: lobby, flashlight
 * off, hand p90 40 vs room p90 8): a cut-out. The beam's bounce (above, in the emissive) is not scaled: in the
 * flashlight's light they stay readable.
 */
const VM_LIGHTS_END = `
reflectedLight.directDiffuse *= vmLight;
reflectedLight.directSpecular *= vmLight;
reflectedLight.indirectDiffuse *= vmLight;
reflectedLight.indirectSpecular *= vmLight;
`;
/** The shader patch on a parsed program (exported for tests). Throws if a chunk it follows is missing. */
export function patchLift(shader: { uniforms: Record<string, unknown>; fragmentShader: string }, u: LiftUniforms): void {
  const at = '#include <emissivemap_fragment>';
  const lightsEnd = '#include <lights_fragment_end>';
  if (!shader.fragmentShader.includes(at)) throw new Error('viewmodel lift: no emissivemap_fragment in the shader');
  if (!shader.fragmentShader.includes(lightsEnd)) throw new Error('viewmodel lift: no lights_fragment_end in the shader');
  Object.assign(shader.uniforms, u);
  shader.fragmentShader = shader.fragmentShader
    .replace('#include <common>', `#include <common>${VM_FRAG_DECL}`)
    .replace(at, `${at}${VM_FRAG_MAIN}`)
    .replace(lightsEnd, `${lightsEnd}${VM_LIGHTS_END}`);
}

/** Frees a procedural stand-in (its own geometry and materials). */
function freeTree(root: THREE.Object3D): void {
  root.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh) return;
    m.geometry.dispose();
    (Array.isArray(m.material) ? m.material : [m.material]).forEach((x) => x.dispose());
  });
}

/** Procedural stand-ins, replaced by HELD_flashlight / HELD_camcorder from held.glb when it loads. */
function makeFlashlight(): THREE.Object3D {
  const g = new THREE.Group();
  const body = new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.018, 0.17, 12), new THREE.MeshStandardMaterial({ color: 0x1a1c1f, roughness: 0.5, metalness: 0.6 }));
  body.rotation.x = Math.PI / 2;
  const head = new THREE.Mesh(new THREE.CylinderGeometry(0.026, 0.02, 0.05, 14), new THREE.MeshStandardMaterial({ color: 0x23262a, roughness: 0.4, metalness: 0.7 }));
  head.rotation.x = Math.PI / 2; head.position.z = -0.1;
  const lens = new THREE.Mesh(new THREE.CircleGeometry(0.023, 16), new THREE.MeshStandardMaterial({ color: 0x222222, emissive: 0xfff1d6, emissiveIntensity: 0 }));
  lens.position.z = -0.126; lens.rotation.y = Math.PI; lens.name = 'lens';
  const hand = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.05, 0.09), new THREE.MeshStandardMaterial({ color: 0x9a7560, roughness: 0.8 }));
  hand.position.set(0.005, -0.012, 0.02);
  g.add(body, head, lens, hand);
  return g;
}

function makeCamcorder(): THREE.Object3D {
  const g = new THREE.Group();
  const body = new THREE.Mesh(new THREE.BoxGeometry(0.085, 0.1, 0.19), new THREE.MeshStandardMaterial({ color: 0x1c1c1e, roughness: 0.65 }));
  const lens = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.032, 0.05, 16), new THREE.MeshStandardMaterial({ color: 0x0b0b0c, roughness: 0.3, metalness: 0.5 }));
  lens.rotation.x = Math.PI / 2; lens.position.set(0, 0.01, -0.115);
  const screen = new THREE.Mesh(new THREE.BoxGeometry(0.008, 0.055, 0.075), new THREE.MeshStandardMaterial({ color: 0x0c140c, emissive: 0x112211, emissiveIntensity: 0.4 }));
  screen.position.set(-0.048, 0.01, 0.01);
  const led = new THREE.Mesh(new THREE.SphereGeometry(0.004, 8, 6), new THREE.MeshStandardMaterial({ color: 0x220000, emissive: 0xff1010, emissiveIntensity: 0 }));
  led.position.set(0.03, 0.045, -0.08); led.name = 'led';
  const hand = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.075, 0.1), new THREE.MeshStandardMaterial({ color: 0x9a7560, roughness: 0.8 }));
  hand.position.set(0.06, -0.01, 0.02);
  g.add(body, lens, screen, led, hand);
  return g;
}

export class ViewModel {
  readonly root = new THREE.Group();
  private flash = new THREE.Group();
  private cam = new THREE.Group();
  private flashModel: THREE.Object3D;
  private camModel: THREE.Object3D;
  private raise = 0;
  private swing = -1;
  private sway = new THREE.Vector2();
  private lensMat: THREE.MeshStandardMaterial | null = null;
  private ledMat: THREE.MeshStandardMaterial | null = null;
  /** something the models came with that frees itself (the first-person arms' materials) */
  private owned: { dispose(): void } | null = null;
  /** the lifted (cloned, shader-patched) materials */
  private lifted: THREE.MeshStandardMaterial[] = [];
  private liftNow = -1;
  /** shared by every lifted material's program: one write per frame lights them all */
  readonly liftUniforms: LiftUniforms = {
    vmAmbient: { value: V.ambient },
    vmBounce: { value: 0 },
    vmSrc: { value: new THREE.Vector3(0, 0, -V.bounce.srcMinM * V.scale) },
    vmWrap: { value: V.bounce.wrap },
    vmUnder: { value: V.ambientUnder },
    vmLight: { value: V.light },
  };

  constructor() {
    this.root.name = 'viewmodel';
    this.flashModel = makeFlashlight();
    this.camModel = makeCamcorder();
    this.flash.add(this.flashModel);
    this.cam.add(this.camModel);
    this.root.add(this.flash, this.cam);
    this.root.scale.setScalar(V.scale);
    this.findMats();
    setLayer(this.root, LAYER.VIEWMODEL);
    this.root.traverse((o) => { o.frustumCulled = false; o.castShadow = false; o.receiveShadow = false; });
  }

  /**
   * Swap in the GLB models (node names from props.json handheld). Keeps the stand-ins when a node is missing.
   * The GLB materials are Blender placeholders named M_<materialId>; `material(id)` returns the real PBR material
   * (render/materials.ts getMaterial) so the tools are textured and lit like the world, not flat grey.
   */
  useModels(flashlight: THREE.Object3D | null, camcorder: THREE.Object3D | null, material?: (id: string) => THREE.Material | null, owned?: { dispose(): void } | null): void {
    this.owned = owned ?? null;
    // the stand-ins it replaces were never drawn: free them
    if (flashlight) { this.flash.remove(this.flashModel); freeTree(this.flashModel); this.flashModel = flashlight; this.flash.add(flashlight); }
    if (camcorder) { this.cam.remove(this.camModel); freeTree(this.camModel); this.camModel = camcorder; this.cam.add(camcorder); }
    if (material) {
      this.root.traverse((o) => {
        const mesh = o as THREE.Mesh;
        // the forearms keep their own outfit-coloured materials (avatar/fparms)
        if (!mesh.isMesh || o.userData.fpArm) return;
        const swap = (m: THREE.Material): THREE.Material => {
          const id = m.name.startsWith('M_') ? m.name.slice(2) : '';
          const real = id ? material(id) : null;
          return real ? real.clone() : m;
        };
        mesh.material = Array.isArray(mesh.material) ? mesh.material.map(swap) : swap(mesh.material);
      });
    }
    this.findMats();
    setLayer(this.root, LAYER.VIEWMODEL);
    this.root.traverse((o) => { o.frustumCulled = false; o.castShadow = false; o.receiveShadow = false; });
  }

  /**
   * Self-light of the hands and tools (materials are cloned: GLB materials stay untouched): a faint floor so the
   * silhouettes read in the dark, plus the beam's bounce (setLift) — no light may be added mid-round, so the light
   * the lit wall in front throws back onto the hands is a shader term (patchLift) on their own textured albedo,
   * shaded by their normals, never a flat colour.
   */
  private liftMaterials(): void {
    this.lifted = [];
    const u = this.liftUniforms;
    this.root.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh || o.name === 'lens' || o.name === 'led') return;
      const list = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      const next = list.map((m) => {
        const sm = m as THREE.MeshStandardMaterial;
        if (!sm.isMeshStandardMaterial) return m;
        if (sm.userData.vmLifted) { this.lifted.push(sm); return m; }
        const c = sm.clone();
        c.userData.vmLifted = true;
        c.onBeforeCompile = (shader) => patchLift(shader, u);
        c.customProgramCacheKey = () => VM_LIFT_KEY;
        this.lifted.push(c);
        return c;
      });
      mesh.material = Array.isArray(mesh.material) ? next : next[0];
    });
    this.liftNow = -1;
    this.setLift(0, null);
  }

  /**
   * Self-light level = ambient + bounce (0.. viewmodel.bounce.max x the beam's level); the bounce comes from the lit
   * spot `at` metres ahead along the view (never nearer than viewmodel.bounce.srcMinM: the tools are drawn scaled
   * toward the eye, so a spot nearer than their apparent depth would light them from behind).
   */
  private setLift(bounce: number, at: number | null): void {
    const u = this.liftUniforms;
    u.vmBounce.value = Math.max(0, bounce);
    u.vmSrc.value.set(0, 0, -Math.max(V.bounce.srcMinM, at ?? V.bounce.rayM) * V.scale);
    this.liftNow = V.ambient + u.vmBounce.value;
  }

  /** The self-light in force now (tests): ambient + bounce. */
  get lift(): number { return this.liftNow; }

  /** The materials carrying the self-light patch (tests). */
  get liftedMaterials(): readonly THREE.MeshStandardMaterial[] { return this.lifted; }

  private findMats(): void {
    this.liftMaterials();
    this.lensMat = null; this.ledMat = null;
    this.root.traverse((o) => {
      const m = (o as THREE.Mesh).material as THREE.MeshStandardMaterial | undefined;
      if (!m || !(m as THREE.MeshStandardMaterial).isMeshStandardMaterial) return;
      if (o.name === 'lens') this.lensMat = m;
      if (o.name === 'led') this.ledMat = m;
    });
  }

  slap(): void { this.swing = 0; }

  /**
   * @param raised camcorder held up (RMB)
   * @param lookDelta yaw/pitch change this frame (radians) for sway
   * @param bob head-bob offsets (metres)
   */
  update(dt: number, s: { visible: boolean; raised: boolean; flashOn: boolean; recording: boolean; lookDYaw: number; lookDPitch: number; bobX: number; bobY: number; bounce?: number; bounceAt?: number | null }): void {
    this.root.visible = s.visible;
    this.setLift(s.bounce ?? 0, s.bounceAt ?? null);
    const target = s.raised ? 1 : 0;
    const step = dt / Math.max(1e-3, V.raiseS);
    this.raise = target > this.raise ? Math.min(target, this.raise + step) : Math.max(target, this.raise - step);
    // sway lags the look
    const sx = Math.max(-V.swayMax, Math.min(V.swayMax, s.lookDYaw / Math.max(dt, 1e-3) * V.swayLook));
    const sy = Math.max(-V.swayMax, Math.min(V.swayMax, -s.lookDPitch / Math.max(dt, 1e-3) * V.swayLook));
    this.sway.x += (sx - this.sway.x) * Math.min(1, V.swayLerp * dt);
    this.sway.y += (sy - this.sway.y) * Math.min(1, V.swayLerp * dt);
    const bx = s.bobX * V.bobFactor, by = s.bobY * V.bobFactor;

    // flashlight
    const fp = vec(V.flashlight.pos);
    this.flash.position.set(fp.x + this.sway.x + bx, fp.y + this.sway.y + by, fp.z);
    this.flash.rotation.set(V.flashlight.rot[0], V.flashlight.rot[1], V.flashlight.rot[2]);
    if (this.swing >= 0) {
      this.swing += dt / CLIENT.slap.swingS;
      const k = Math.sin(Math.min(1, this.swing) * Math.PI);
      this.flash.rotation.y += k * CLIENT.slap.swingDeg * DEG;
      this.flash.rotation.z -= k * CLIENT.slap.swingDeg * 0.4 * DEG;
      this.flash.position.x -= k * 0.12;
      if (this.swing >= 1) this.swing = -1;
    }
    // camcorder: an ease-out lift (fast off the hip, settling at the eye) reads as a quick, solid raise; lowering
    // runs the same curve back (it drops away slowly at first, then falls)
    const k = this.raisedPose;
    const a = vec(V.camcorderDown.pos), b = vec(V.camcorderUp.pos);
    this.cam.position.copy(a.lerp(b, k)).add(new THREE.Vector3(this.sway.x + bx * 0.5, this.sway.y + by * 0.5, 0));
    const ra = V.camcorderDown.rot, rb = V.camcorderUp.rot;
    this.cam.rotation.set(ra[0] + (rb[0] - ra[0]) * k, ra[1] + (rb[1] - ra[1]) * k, ra[2] + (rb[2] - ra[2]) * k);
    // the camcorder hangs out of view at the hip and only appears while it is being raised
    this.cam.visible = this.raise > V.camcorderShowAbove && this.raise < 0.999;
    if (this.lensMat) this.lensMat.emissiveIntensity = s.flashOn ? 2.5 : 0;
    if (this.ledMat) this.ledMat.emissiveIntensity = s.recording ? 3 : 0;
  }

  /** Time through the raise, 0..1 (linear). */
  get raisedFraction(): number { return this.raise; }

  /** Where the camcorder is on its way to the eye, 0..1 (the eased curve: viewmodel.raiseEasePow); the caller switches
   *  the post chain to the camcorder view once it passes viewmodel.camcorderViewAt. */
  get raisedPose(): number { return 1 - Math.pow(1 - this.raise, V.raiseEasePow); }

  /** The camcorder model is drawn now (on its way up or down). */
  get camcorderShown(): boolean { return this.cam.visible && this.root.visible; }

  dispose(): void {
    this.root.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh) return;
      // the arms' geometry belongs to characters.glb (shared with every avatar): only their material copies go
      if (!o.userData.fpArm) m.geometry.dispose();
      (Array.isArray(m.material) ? m.material : [m.material]).forEach((x) => x.dispose());
    });
    this.owned?.dispose();
    this.owned = null;
  }
}
