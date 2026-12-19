// Atmosphere: exponential fog (quality.fogDensity), floating dust (one Points draw) that is only visible where a
// spotlight cone hits it — computed per particle in the vertex shader from the flashlight's and the IR light's
// position/direction/angle/intensity — and, on High, soft additive light shafts under working fixtures (one
// InstancedMesh draw), flickering with the same fixtureFlicker() as the lights.
// Nothing goes below the floor (atmosphere.floorY): dust fills [floor + floorMargin, floor + box height) whatever the
// camera height (crouched, under a bed), and a shaft is shortened when its fixture hangs lower than its length.
import * as THREE from 'three';
import { QUALITY, type QualityPreset } from '../core/config';
import { Rng } from '../core/rng';
import { fixtureDark, fixtureFlicker, flickerSeed } from './flicker';
import type { FixtureLike } from './lights';
import RCFG from './render.json';
import { glslFloat as f } from './effects/glsl';

const A = RCFG.atmosphere;
const DU = A.dust;

const dustVert = /* glsl */ `
attribute vec4 aSeed;
uniform vec3 uCam;
uniform vec3 uBox;
uniform float uTime;
uniform vec3 uDrift;
uniform float uSwirl;
uniform float uSizeM;
uniform float uPxPerM;
uniform float uMinPx;
uniform float uMaxPx;
uniform float uBase;
uniform float uFogFade;
uniform vec3 uSpotPos[2];
uniform vec3 uSpotDir[2];
uniform vec4 uSpotCfg[2];   // cos outer, cos inner, range, level
varying float vBright;
void main() {
  vec3 p = aSeed.xyz * uBox + uDrift * uTime;
  float ph = aSeed.w * 6.2831853;
  p += uSwirl * vec3(sin(uTime * ${f(DU.swirlRate[0])} + ph), sin(uTime * ${f(DU.swirlRate[1])} + ph * 1.7), cos(uTime * ${f(DU.swirlRate[2])} + ph * 2.3));
  vec3 rel = mod(p - uCam + uBox * 0.5, uBox) - uBox * 0.5;
  vec3 world = uCam + rel;
  // vertical: anchored to the floor, not the camera (motes never go below it)
  world.y = ${f(A.floorY + A.floorMargin)} + mod(p.y, uBox.y - ${f(A.floorMargin)});
  float beam = 0.0;
  for (int i = 0; i < 2; i++) {
    vec3 d = world - uSpotPos[i];
    float dist = length(d);
    float cosA = dot(d / max(dist, 1e-4), uSpotDir[i]);
    float cone = smoothstep(uSpotCfg[i].x, uSpotCfg[i].y, cosA);
    float rangeF = clamp(1.0 - pow(dist / uSpotCfg[i].z, 4.0), 0.0, 1.0);
    beam += cone * rangeF * rangeF * uSpotCfg[i].w / max(dist * dist, ${f(DU.spotMinDist2)});
  }
  // a beam-lit mote saturates softly at beamMax: a faint speck in the beam, never a white sparkle brighter than a
  // pickup's glint (wave-4 review: motes at 233-255 luma beside a fuse at 193-225)
  float b = uBase + ${f(DU.beamMax)} * (1.0 - exp(-beam / ${f(DU.beamMax)}));
  vec4 mv = viewMatrix * vec4(world, 1.0);
  float depth = -mv.z;
  b *= exp(-depth / uFogFade) * smoothstep(${f(DU.nearFadeM[0])}, ${f(DU.nearFadeM[1])}, depth);
  // a mote low over the floor, lit by the beam, read as an item's glint (wave-3 playtest): they fade out near it
  b *= smoothstep(${f(A.floorY + DU.floorFadeM[0])}, ${f(A.floorY + DU.floorFadeM[1])}, world.y);
  float size = uSizeM * uPxPerM / max(depth, 0.05);
  float sz = clamp(size, uMinPx, uMaxPx);
  // energy-conserving clamp: a mote drawn bigger than it is gets dimmer (out-of-focus near motes)
  vBright = b * (${f(DU.twinkleMin)} + ${f(1 - DU.twinkleMin)} * sin(uTime * ${f(DU.twinkleRate)} + ph * 7.0))
    * min(1.0, (size * size) / (sz * sz) + ${f(DU.blurDimFloor)});
  gl_PointSize = sz;
  gl_Position = projectionMatrix * mv;
}
`;
const dustFrag = /* glsl */ `
uniform vec3 uColor;
varying float vBright;
void main() {
  vec2 c = gl_PointCoord - 0.5;
  float a = smoothstep(0.5, 0.05, length(c));
  gl_FragColor = vec4(uColor * (vBright * a), 1.0);
}
`;

const shaftVert = /* glsl */ `
attribute float aLevel;
attribute vec3 aColor;
varying vec3 vWorldPos;
varying vec3 vWorldNormal;
varying float vY;
varying float vLevel;
varying vec3 vColor;
void main() {
  mat4 m = modelMatrix;
#ifdef USE_INSTANCING
  m = modelMatrix * instanceMatrix;
#endif
  vec4 wp = m * vec4(position, 1.0);
  vWorldPos = wp.xyz;
  vWorldNormal = normalize(mat3(m) * normal);
  vY = position.y;
  vLevel = aLevel;
  vColor = aColor;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;
const shaftFrag = /* glsl */ `
uniform float uOpacity;
uniform float uLength;
uniform float uEdgePower;
varying vec3 vWorldPos;
varying vec3 vWorldNormal;
varying float vY;
varying float vLevel;
varying vec3 vColor;
void main() {
  vec3 V = normalize(cameraPosition - vWorldPos);
  float facing = pow(abs(dot(normalize(vWorldNormal), V)), uEdgePower);
  float down = clamp(-vY / uLength, 0.0, 1.0);
  float fall = (1.0 - down) * (1.0 - down) * smoothstep(0.0, ${f(A.shafts.topFade)}, down);
  gl_FragColor = vec4(vColor * (uOpacity * vLevel * facing * fall), 1.0);
}
`;

interface ShaftFixture { f: FixtureLike; seed: number }

export class Atmosphere {
  readonly fog: THREE.FogExp2;
  readonly dust: THREE.Points<THREE.BufferGeometry, THREE.ShaderMaterial>;
  readonly shafts: THREE.InstancedMesh<THREE.CylinderGeometry, THREE.ShaderMaterial> | null;
  private readonly scene: THREE.Scene;
  private spots: [THREE.SpotLight | null, THREE.SpotLight | null] = [null, null];
  private fixtures: ShaftFixture[] = [];
  private shaftList: ShaftFixture[] = [];
  private shaftTimer = 0;
  private clock = 0;
  private readonly tmp = new THREE.Vector3();
  private readonly tmpQ = new THREE.Quaternion();
  private readonly tmpM = new THREE.Matrix4();
  private readonly scale = new THREE.Vector3(1, 1, 1);
  private readonly tmpC = new THREE.Color();
  private readonly tmpV2 = new THREE.Vector2();

  constructor(scene: THREE.Scene, quality: QualityPreset) {
    this.scene = scene;
    this.fog = new THREE.FogExp2(new THREE.Color(A.fogColor).getHex(), quality.fogDensity);
    scene.fog = this.fog;

    // Dust: allocated for the largest preset so a quality change only changes drawRange (no new buffers).
    const maxDust = Math.max(QUALITY.low.dust, QUALITY.medium.dust, QUALITY.high.dust, quality.dust, 1);
    const seeds = new Float32Array(maxDust * 4);
    const rng = new Rng(A.dust.seed);
    for (let i = 0; i < seeds.length; i++) seeds[i] = rng.next();
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(maxDust * 3), 3));
    geo.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 4));
    geo.setDrawRange(0, quality.dust);
    const d = A.dust;
    const mat = new THREE.ShaderMaterial({
      vertexShader: dustVert,
      fragmentShader: dustFrag,
      uniforms: {
        uCam: { value: new THREE.Vector3() },
        uBox: { value: new THREE.Vector3().fromArray(d.box) },
        uTime: { value: 0 },
        uDrift: { value: new THREE.Vector3().fromArray(d.drift) },
        uSwirl: { value: d.swirl },
        uSizeM: { value: d.sizeM },
        uPxPerM: { value: 500 },
        uMinPx: { value: d.minPx },
        uMaxPx: { value: d.maxPx },
        uBase: { value: d.base },
        uFogFade: { value: d.fogFade },
        uSpotPos: { value: [new THREE.Vector3(), new THREE.Vector3()] },
        uSpotDir: { value: [new THREE.Vector3(0, 0, -1), new THREE.Vector3(0, 0, -1)] },
        uSpotCfg: { value: [new THREE.Vector4(1, 1, 1, 0), new THREE.Vector4(1, 1, 1, 0)] },
        uColor: { value: new THREE.Color(1, 0.96, 0.9) },
      },
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      fog: false,
    });
    this.dust = new THREE.Points(geo, mat);
    this.dust.frustumCulled = false;
    // Point sizes are in drawing-buffer pixels: derive pixels-per-metre from the buffer height and the projection.
    this.dust.onBeforeRender = (renderer, _scene, cam): void => {
      renderer.getDrawingBufferSize(this.tmpV2);
      const p = (cam as THREE.PerspectiveCamera).projectionMatrix.elements[5];
      this.dust.material.uniforms.uPxPerM.value = p * 0.5 * this.tmpV2.y;
    };
    this.dust.renderOrder = 11;
    this.dust.name = 'Dust';
    scene.add(this.dust);

    if (quality.lightShafts) {
      const s = A.shafts;
      const cg = new THREE.CylinderGeometry(s.radiusTop, s.radiusBottom, s.length, 20, 1, true);
      cg.translate(0, -s.length / 2, 0); // top ring at the fixture, opening downward
      const sm = new THREE.ShaderMaterial({
        vertexShader: shaftVert,
        fragmentShader: shaftFrag,
        uniforms: { uOpacity: { value: s.opacity }, uLength: { value: s.length }, uEdgePower: { value: s.edgePower } },
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        side: THREE.DoubleSide,
        fog: false,
      });
      const im = new THREE.InstancedMesh(cg, sm, s.max);
      im.geometry.setAttribute('aLevel', new THREE.InstancedBufferAttribute(new Float32Array(s.max), 1));
      im.geometry.setAttribute('aColor', new THREE.InstancedBufferAttribute(new Float32Array(s.max * 3), 3));
      im.count = 0;
      im.frustumCulled = false;
      im.renderOrder = 9;
      im.name = 'LightShafts';
      scene.add(im);
      this.shafts = im;
    } else {
      this.shafts = null;
    }
  }

  /** Which spotlights light the dust: [flashlight, camcorder IR]. */
  setSpotlights(flashlight: THREE.SpotLight | null, ir: THREE.SpotLight | null = null): void {
    this.spots = [flashlight, ir];
  }

  /** Fixtures for light shafts (High). Same list as LightPool.setFixtures; re-send on light events. */
  setFixtures(list: FixtureLike[]): void {
    const seeds = new Map(this.fixtures.map((s) => [s.f.id, s.seed]));
    this.fixtures = list.map((f) => ({ f, seed: seeds.get(f.id) ?? flickerSeed(f.id) }));
    this.shaftTimer = 0;
  }

  /** Fog density follows the preset; dust count is capped by the buffer allocated at construction. */
  setQuality(q: QualityPreset): void {
    this.fog.density = q.fogDensity;
    const cap = (this.dust.geometry.getAttribute('aSeed') as THREE.BufferAttribute).count;
    this.dust.geometry.setDrawRange(0, Math.min(q.dust, cap));
  }

  update(dt: number, camera: THREE.Camera, flashlightOn: boolean, time?: number): void {
    this.clock += dt;
    const t = time ?? this.clock;
    const u = this.dust.material.uniforms;
    camera.getWorldPosition(u.uCam.value as THREE.Vector3);
    u.uTime.value = t;
    for (let i = 0; i < 2; i++) {
      const l = this.spots[i];
      const cfg = (u.uSpotCfg.value as THREE.Vector4[])[i];
      const gain = i === 0 ? A.dust.beamGain : A.dust.irGain;
      const on = l !== null && (i === 1 || flashlightOn);
      if (!l || !on) { cfg.w = 0; continue; }
      (u.uSpotPos.value as THREE.Vector3[])[i].setFromMatrixPosition(l.matrixWorld);
      l.target.getWorldPosition(this.tmp);
      (u.uSpotDir.value as THREE.Vector3[])[i].subVectors(this.tmp, (u.uSpotPos.value as THREE.Vector3[])[i]).normalize();
      cfg.set(Math.cos(l.angle), Math.cos(l.angle * (1 - l.penumbra)), l.distance > 0 ? l.distance : 1e3, l.intensity * gain);
    }

    if (this.shafts) this.updateShafts(dt, camera, t);
  }

  private updateShafts(dt: number, camera: THREE.Camera, t: number): void {
    const im = this.shafts!;
    this.shaftTimer -= dt;
    if (this.shaftTimer <= 0) {
      this.shaftTimer = RCFG.lights.assignIntervalS;
      camera.getWorldPosition(this.tmp);
      const c = this.tmp;
      this.shaftList = this.fixtures
        .filter((s) => !fixtureDark(s.seed, s.f.mode)) // a fixture switched off keeps its shaft while it fades
        .map((s) => ({ s, d: (s.f.pos.x - c.x) ** 2 + (s.f.pos.y - c.y) ** 2 + (s.f.pos.z - c.z) ** 2 }))
        .sort((a, b) => a.d - b.d || (a.s.f.id < b.s.f.id ? -1 : 1))
        .slice(0, A.shafts.max)
        .map((x) => x.s);
      for (let i = 0; i < this.shaftList.length; i++) {
        const s = this.shaftList[i];
        // shorten the shaft so its open end stays above the floor
        this.scale.set(1, Math.min(1, Math.max(0, s.f.pos.y - A.floorY - A.floorMargin) / A.shafts.length), 1);
        this.tmpM.compose(this.tmp.set(s.f.pos.x, s.f.pos.y, s.f.pos.z), this.tmpQ.identity(), this.scale);
        im.setMatrixAt(i, this.tmpM);
      }
      im.count = this.shaftList.length;
      im.instanceMatrix.needsUpdate = true;
    }
    const lv = im.geometry.getAttribute('aLevel') as THREE.InstancedBufferAttribute;
    const col = im.geometry.getAttribute('aColor') as THREE.InstancedBufferAttribute;
    for (let i = 0; i < this.shaftList.length; i++) {
      const s = this.shaftList[i];
      lv.setX(i, fixtureFlicker(s.seed, s.f.mode, t));
      this.tmpC.setHex(s.f.color);
      col.setXYZ(i, this.tmpC.r, this.tmpC.g, this.tmpC.b);
    }
    lv.needsUpdate = true;
    col.needsUpdate = true;
  }

  dispose(): void {
    this.dust.removeFromParent();
    this.dust.geometry.dispose();
    this.dust.material.dispose();
    if (this.shafts) {
      this.shafts.removeFromParent();
      this.shafts.geometry.dispose();
      this.shafts.material.dispose();
      this.shafts.dispose();
    }
    if (this.scene.fog === this.fog) this.scene.fog = null;
  }
}
