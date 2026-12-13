// PostChain: the whole post-processing stack, built with pmndrs postprocessing.
//
// Passes:   RenderPass (HalfFloat, linear HDR)  →  ONE EffectPass (merged shader)  →  screen
// Effect order inside the EffectPass (postprocessing sorts by attributes, then registration order):
//   SignalEffect (convolution+depth: warp/tear/chroma/barrel/blocks/bleed/hunter blur)
//   DepthAOEffect (High only, depth)          HunterVisionEffect (depth: desat, dark, depth fade, vignette)
//   BloomEffect (Medium/High, mipmap blur, ADD, threshold so only emissives bloom)
//   ToneMappingEffect (render.json toneMapping; the only tone curve in the game — renderer.toneMapping is off)
//   CamcorderEffect (night vision / plain camcorder, display-referred)
//   MonsterProximityEffect (desat, tint, band noise)
//   GradeEffect (downed, flashes, vignette, then in display space: brightness gamma → grain) → sRGB encode by the
//   EffectMaterial
//
// Every state change (camcorder, proximity, hunter, downed, flash, brightness) is a UNIFORM: no recompiles while
// playing. Only setQuality() rebuilds the EffectPass (bloom/AO on or off).
// The camera's layers follow the visual mode (eye / camcorder / hunter) — set here so they can never disagree.
// PostChain OWNS the camera layers during a round: switch modes with setCamcorder() / setHunterVision(), not with
// layers.setCameraMode(). render() checks the mask every frame: a layer change made elsewhere is reported once
// (console.warn) and undone, so the picture and the visible layers cannot drift apart.
// render() reports the whole frame in renderer.info (scene + shadow maps + every post pass): it resets the counters
// once and suspends autoReset while the composer runs, then restores the renderer's setting.
import * as THREE from 'three';
import {
  BlendFunction, BloomEffect, EffectComposer, EffectPass, RenderPass, ToneMappingEffect, ToneMappingMode,
  type Effect,
} from 'postprocessing';
import type { QualityPreset } from '../core/config';
import { type CameraMode, cameraModeMask, setCameraMode } from './layers';
import type { RenderContext } from './renderer';
import RCFG from './render.json';
import { SignalEffect } from './effects/signal';
import { CamcorderEffect } from './effects/camcorder';
import { MonsterProximityEffect } from './effects/proximity';
import { HunterVisionEffect } from './effects/hunter';
import { GradeEffect } from './effects/grade';
import { DepthAOEffect } from './effects/ao';
import { hash01 } from './flicker';

export interface CamcorderState { on: boolean; battery: number; nightVision: boolean }
export type FlashKind = 'catch' | 'scare' | 'static';

const P = RCFG.post;
const FLASH_KINDS: readonly FlashKind[] = ['catch', 'scare', 'static'];

function toneMappingMode(id: string = RCFG.renderer.toneMapping): ToneMappingMode {
  return id === 'agx' ? ToneMappingMode.AGX : ToneMappingMode.ACES_FILMIC;
}

function approach(cur: number, target: number, maxStep: number): number {
  if (maxStep <= 0) return cur;
  return cur < target ? Math.min(target, cur + maxStep) : Math.max(target, cur - maxStep);
}

export class PostChain {
  readonly composer: EffectComposer;
  private readonly rc: RenderContext;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly renderPass: RenderPass;
  private effectPass: EffectPass | null = null;

  // shared uniforms
  private readonly uTime = new THREE.Uniform(0);
  private readonly uGlitch = new THREE.Uniform(0);
  private readonly uBandCfg = new THREE.Uniform(new THREE.Vector4(P.tape.bandCount, P.tape.bandHeight, P.tape.bandSpeed, 0));

  private readonly signal: SignalEffect;
  private readonly hunterFx: HunterVisionEffect;
  private readonly camFx: CamcorderEffect;
  private readonly proxFx: MonsterProximityEffect;
  private readonly grade: GradeEffect;
  private toneFx: ToneMappingEffect;
  private bloom: BloomEffect | null = null;
  private ao: DepthAOEffect | null = null;
  private aoOverride: boolean | null = null;

  private quality: QualityPreset;
  private cam: CamcorderState = { on: false, battery: 1, nightVision: true };
  private proximity = 0;
  private hunter = false;
  private downedTarget = 0;
  private downed = 0;
  private gamma: number = P.brightness.default;
  private flashes: Record<FlashKind, { rem: number; dur: number }> = {
    catch: { rem: 0, dur: 1 }, scare: { rem: 0, dur: 1 }, static: { rem: 0, dur: 1 },
  };
  private camToggle = { rem: 0, dur: 1 };
  private time = 0;
  private appliedMode: CameraMode | null = null;
  private warnedLayers = false;
  private lastBuf = new THREE.Vector2();
  private readonly tmpBuf = new THREE.Vector2();
  private readonly unsubscribe: () => void;

  constructor(rc: RenderContext, scene: THREE.Scene, camera: THREE.PerspectiveCamera) {
    this.rc = rc;
    this.scene = scene;
    this.camera = camera;
    this.quality = rc.quality;
    this.composer = new EffectComposer(rc.renderer, {
      frameBufferType: THREE.HalfFloatType,
      multisampling: rc.quality.antialias ? RCFG.renderer.msaaSamples : 0,
    });
    this.renderPass = new RenderPass(scene, camera);
    this.composer.addPass(this.renderPass);

    const shared = { time: this.uTime, glitch: this.uGlitch, bandCfg: this.uBandCfg };
    this.signal = new SignalEffect(shared);
    this.hunterFx = new HunterVisionEffect();
    this.camFx = new CamcorderEffect(this.uTime);
    this.proxFx = new MonsterProximityEffect(shared);
    this.grade = new GradeEffect(this.uTime);
    this.toneFx = new ToneMappingEffect({ mode: toneMappingMode() });
    this.initStaticUniforms();
    this.buildEffectPass();
    this.applyCameraMode();
    this.unsubscribe = rc.onChange((what) => { if (what === 'quality') this.setQuality(rc.quality); });
  }

  private initStaticUniforms(): void {
    const t = P.tape;
    this.signal.tapeCfg.set(t.warpAmp, t.warpFreq, t.bandShift, t.lineJitter);
    const c = P.camcorder;
    this.camFx.nv.set(c.nvGain, c.nvCurve, c.nvFloor, c.nvGrain);
    this.camFx.nvTint.fromArray(c.nvTint);
    this.camFx.plain.set(c.plainGrain, c.plainDesaturate, c.plainLift, 0);
    this.camFx.scan.set(c.scanlines, c.scanlineCount, c.interlace, c.vignette);
    const pr = P.proximity;
    this.proxFx.tint.fromArray(pr.tint);
    const h = P.hunter;
    this.hunterFx.a.set(0, h.fadeStartM, h.fadeEndM, h.exposure);
    this.hunterFx.b.set(h.desaturate, h.vignette, h.vignetteRadius, 0);
    this.hunterFx.tint.fromArray(h.tint);
    this.hunterFx.pierce.fromArray(h.lightPierce);
    const d = P.downed;
    this.grade.down.set(0, d.desaturate, d.darken, d.pulseDepth);
    this.grade.down2.set(d.pulseHz, d.vignette, 0, 0);
    this.grade.downTint.fromArray(d.tint);
  }

  private buildEffectPass(): void {
    const q = this.quality;
    if (this.effectPass) {
      this.composer.removePass(this.effectPass);
      // EffectPass.dispose() also disposes its effects: harmless for the custom ones (they own no GPU resources and
      // are reused), and bloom/AO are rebuilt below anyway. It also unhooks the effects' change listeners.
      this.effectPass.dispose();
    }
    this.bloom = q.bloom
      ? new BloomEffect({
        blendFunction: BlendFunction.ADD,
        mipmapBlur: true,
        luminanceThreshold: P.bloom.threshold,
        luminanceSmoothing: P.bloom.smoothing,
        intensity: P.bloom.intensity,
        radius: P.bloom.radius,
        levels: P.bloom.levels,
      })
      : null;
    this.ao = q.ssao && (this.aoOverride ?? P.ao.enabled) ? new DepthAOEffect(this.camera, P.ao.samples) : null;
    if (this.ao) this.ao.ao.set(P.ao.radius, P.ao.intensity, P.ao.bias, P.ao.maxDistance);
    const effects: Effect[] = [this.signal];
    if (this.ao) effects.push(this.ao);
    effects.push(this.hunterFx);
    if (this.bloom) effects.push(this.bloom);
    effects.push(this.toneFx, this.camFx, this.proxFx, this.grade);
    this.effectPass = new EffectPass(this.camera, ...effects);
    this.composer.addPass(this.effectPass);
    this.composer.multisampling = q.antialias ? RCFG.renderer.msaaSamples : 0;
  }

  /** Tuning tools only (rebuilds the pass): force SSAO on/off for presets with quality.ssao; null = render.json. */
  setAOOverride(on: boolean | null): void {
    this.aoOverride = on;
    this.buildEffectPass();
  }

  /** Tuning tools only (recompiles the pass): switch the tone curve ('agx' | 'aces'). The game uses render.json. */
  setToneMapping(id: 'agx' | 'aces'): void {
    this.toneFx.mode = toneMappingMode(id);
  }

  setQuality(q: QualityPreset): void {
    if (q === this.quality) return;
    this.quality = q;
    this.buildEffectPass();
  }

  setCamcorder(s: CamcorderState): void {
    if (s.on !== this.cam.on) this.camToggle = { rem: P.camcorder.toggleStaticS, dur: P.camcorder.toggleStaticS };
    this.cam.on = s.on;
    this.cam.battery = s.battery;
    this.cam.nightVision = s.nightVision;
    this.applyCameraMode();
  }

  setProximity(f01: number): void {
    this.proximity = THREE.MathUtils.clamp(f01, 0, 1);
  }

  setHunterVision(on: boolean): void {
    this.hunter = on;
    this.applyCameraMode();
  }

  setDowned(on: boolean): void {
    this.downedTarget = on ? 1 : 0;
  }

  /** Start a flash envelope of `seconds`. `elapsedS` (optional) starts it part-way (deterministic captures). */
  flash(kind: FlashKind, seconds: number, elapsedS = 0): void {
    const s = Math.max(1e-3, seconds);
    this.flashes[kind] = { rem: Math.max(0, s - elapsedS), dur: s };
  }

  /** Brightness calibration: display gamma (> 1 brightens shadows), clamped to render.json post.brightness. */
  setBrightness(gamma: number): void {
    this.gamma = THREE.MathUtils.clamp(gamma, P.brightness.min, P.brightness.max);
  }

  /** The mode the camera layers are in (derived from hunter > camcorder > eye). */
  get cameraMode(): CameraMode {
    return this.hunter ? 'hunter' : this.cam.on ? 'camcorder' : 'eye';
  }

  /** Deterministic captures: set the effect clock (grain, bands, pulses) and snap smoothed values to their targets. */
  setTime(t: number): void { this.time = t; }
  settle(): void { this.downed = this.downedTarget; }

  /**
   * Compile every program the round can need (each camera mode with its layer set) so the first camcorder raise or
   * mode change does not hitch. Returns renderer.info.programs.length afterwards.
   */
  prewarm(): number {
    const cam = this.cam;
    const hunter = this.hunter;
    // Shadow depth materials compile on the first shadow-map render; dark lights skip theirs (autoUpdate off), so
    // ask every shadow-casting light for one update now.
    this.scene.traverse((o) => {
      const l = o as THREE.Light & { shadow?: THREE.LightShadow };
      if (l.isLight && l.castShadow && l.shadow) l.shadow.needsUpdate = true;
    });
    for (const m of ['eye', 'camcorder', 'hunter'] as const) {
      this.hunter = m === 'hunter';
      this.cam = { ...cam, on: m === 'camcorder' };
      this.applyCameraMode();
      this.render(0);
    }
    this.hunter = hunter;
    this.cam = cam;
    this.camToggle.rem = 0;
    this.applyCameraMode();
    // compile() also covers objects that are hidden right now (traverse, not traverseVisible), e.g. a dark
    // flashlight's cone or items not spawned yet.
    this.rc.renderer.compile(this.scene, this.camera);
    return this.rc.renderer.info.programs?.length ?? 0;
  }

  /** Sets the camera layers when the derived mode changes (not every call: the client calls setCamcorder per frame). */
  private applyCameraMode(): void {
    const m = this.cameraMode;
    if (m === this.appliedMode) return;
    this.appliedMode = m;
    setCameraMode(this.camera, m);
  }

  private envelope(f: { rem: number; dur: number }, shape: number): number {
    return f.rem > 0 ? Math.pow(f.rem / f.dur, shape) : 0;
  }

  private updateUniforms(dt: number): void {
    const q = this.quality;
    for (const k of FLASH_KINDS) this.flashes[k].rem = Math.max(0, this.flashes[k].rem - dt);
    this.camToggle.rem = Math.max(0, this.camToggle.rem - dt);
    this.downed = approach(this.downed, this.downedTarget, P.downed.fadePerS * dt);
    this.uTime.value = this.time;

    const F = P.flash;
    const eCatch = this.envelope(this.flashes.catch, F.catchShape);
    const eStatic = this.envelope(this.flashes.static, F.staticShape);
    const eScare = this.envelope(this.flashes.scare, F.scareShape);
    const eToggle = this.envelope(this.camToggle, 1);

    const prox = Math.pow(this.proximity, P.proximity.curve);
    const glitch = Math.min(1, Math.pow(this.proximity, P.tape.curve) + eCatch * F.catchGlitch);
    this.uGlitch.value = glitch;
    // Tracking bands are thin when the monster is far and widen as it closes in (shared by Signal + Proximity).
    this.uBandCfg.value.y = P.tape.bandHeight * (P.tape.bandMinScale + (1 - P.tape.bandMinScale) * glitch);

    const camOn = this.cam.on && !this.hunter;
    const nv = camOn && this.cam.nightVision;
    const C = P.camcorder;
    // Signal: chroma split (tape + scare), radial CA (Medium/High lens), camcorder barrel/blocks/bleed, hunter blur.
    this.signal.chroma.set(
      P.tape.split * glitch + F.scareSplit * eScare,
      q.chromatic && !this.hunter ? P.lens.chromatic : 0,
      camOn ? C.barrel : 0,
      camOn && !nv ? C.bleed : 0,
    );
    this.signal.blocks.set(camOn ? Math.min(1, C.blocks * (1 + C.blockGlitchGain * glitch)) : 0, C.blockPx, C.bleedMix, 0);
    const H = P.hunter;
    this.signal.huntBlur.set(this.hunter ? 1 : 0, H.sharpM, H.blurM, H.blurPx);
    this.hunterFx.a.x = this.hunter ? 1 : 0;

    // Camcorder: low battery flickers the whole picture.
    let level = 1;
    if (camOn && this.cam.battery < C.lowBattery) {
      const depth = C.flickerDepth * (1 - this.cam.battery / C.lowBattery);
      const k = Math.floor(this.time * C.flickerHz);
      level = 1 - depth * (hash01(0x5eed, k) < C.flickerDuty ? 1 : C.flickerPartial);
    }
    this.camFx.a.set(camOn ? 1 : 0, nv ? 1 : 0, level, 0);

    this.proxFx.prox.set(prox, P.proximity.desaturate, P.proximity.darken, P.proximity.bandNoise);

    if (this.bloom) {
      this.bloom.intensity = P.bloom.intensity * (this.hunter ? P.bloom.hunterScale : 1) * (camOn ? P.bloom.camcorderScale : 1);
    }

    this.grade.down.x = this.downed;
    this.grade.flash.set(
      Math.min(1, Math.max(eCatch * F.catchStatic, eStatic * F.staticAmount, eToggle * F.staticAmount)),
      eScare,
      F.scareGain,
      F.scareLift,
    );
    // Vignette on every preset (same visibility for every player, and free inside the merged pass);
    // film grain only where chromatic aberration is on (Medium/High).
    this.grade.lens.set(P.lens.vignette, P.lens.vignetteRadius, q.chromatic ? P.lens.grain : 0, P.lens.grainKnee);
    this.grade.gamma.value = this.gamma;
  }

  render(dt: number): void {
    this.time += dt;
    const r = this.rc.renderer;
    r.getDrawingBufferSize(this.tmpBuf);
    if (!this.tmpBuf.equals(this.lastBuf)) {
      this.lastBuf.copy(this.tmpBuf);
      this.composer.setSize(this.rc.width, this.rc.height, false); // follows renderer.setPixelRatio/setSize done by the RenderContext
    }
    this.updateUniforms(dt);
    if (this.appliedMode && this.camera.layers.mask !== cameraModeMask(this.appliedMode)) {
      if (!this.warnedLayers) {
        this.warnedLayers = true;
        console.warn(`PostChain: camera layers were changed outside PostChain (mask ${this.camera.layers.mask}); restoring '${this.appliedMode}'. Use setCamcorder()/setHunterVision().`);
      }
      setCameraMode(this.camera, this.appliedMode);
    }
    const auto = r.info.autoReset;
    r.info.autoReset = false;
    r.info.reset();
    this.composer.render(dt);
    r.info.autoReset = auto;
  }

  dispose(): void {
    this.unsubscribe();
    this.composer.dispose();
  }
}
