// Brain registry: monsters.json 'brain' name -> class. A new monster behaviour is a new class in this table,
// never an if-chain on the monster kind. 'hunter' is complete; 'statue' and 'mimic' are M5 stubs.
import type { EntityId, MonsterAIState, MonsterKind, MonsterSnap, PlayerId, Vec3 } from '../types';
import { monsterConfig, monsterKinds } from '../params';
import { copy } from '../geom';
import { HunterBrain, type BrainInit } from './hunter';
import type { AIWorld, HeardNoise, MonsterBrain, MonsterDebug } from './world';

/** M5 stub for the Mannequins: holds still where it stands (pose 'frozen'), never hunts. */
export class StatueBrain implements MonsterBrain {
  readonly id: EntityId;
  readonly kind: MonsterKind;
  readonly brainName: string = 'statue';
  pos: Vec3;
  yaw: number;
  controlledBy: PlayerId | null = null;
  readonly ai: MonsterAIState = 'dormant';
  readonly dragging: PlayerId | null = null;

  constructor(init: BrainInit) { this.id = init.id; this.kind = init.kind; this.pos = copy(init.pos); this.yaw = init.yaw; }
  hearingMult(): number { return monsterConfig(this.kind).senses.hearing; }
  update(_w: AIWorld, _dt: number, _heard: readonly HeardNoise[]): void { /* stub */ }
  onHideEnter(): void { /* stub */ }
  onHideExit(): void { /* stub */ }
  forget(): void { /* stub */ }
  setControlled(pos: Vec3, yaw: number): void { this.pos = copy(pos); this.yaw = yaw; }
  snapshot(): MonsterSnap {
    return { id: this.id, kind: this.kind, pos: copy(this.pos), yaw: this.yaw, headYaw: 0, headPitch: 0, pose: 'frozen', ai: this.ai, targetId: null, controlledBy: this.controlledBy, dragging: null };
  }
  debug(): MonsterDebug {
    const c = monsterConfig(this.kind).senses;
    return {
      id: this.id, kind: this.kind, brain: this.brainName, ai: this.ai, pose: 'frozen', pos: copy(this.pos), yaw: this.yaw, headYaw: 0,
      targetId: null, goal: null, path: [], notice: {}, sight: {}, lastKnown: {}, heard: [], motion: 'still', stateT: 0, detail: { stub: true },
      senses: { fovDeg: c.sightFovDeg, range: c.sightRange, peripheralFovDeg: c.peripheralFovDeg, peripheralRange: c.peripheralRange, hearing: c.hearing },
    };
  }
}

/** M5 stub for the Guest in 214: hunts like the hunter until the imitation behaviours exist. */
export class MimicBrain extends HunterBrain {
  override readonly brainName: string = 'mimic';
}

export type BrainCtor = new (init: BrainInit) => MonsterBrain;

export const BRAINS: Readonly<Record<string, BrainCtor>> = {
  hunter: HunterBrain,
  statue: StatueBrain,
  mimic: MimicBrain,
};

export function createBrain(kind: MonsterKind, init: BrainInit): MonsterBrain {
  const name = monsterConfig(kind).brain;
  const Ctor = BRAINS[name];
  if (!Ctor) throw new Error(`monsters.json ${kind}: brain '${name}' is not registered in sim/ai/brains.ts`);
  return new Ctor(init);
}

/** Config validation: every monster's brain is registered and can be constructed. Returns the list of problems. */
export function validateMonsterBrains(): string[] {
  const problems: string[] = [];
  for (const kind of monsterKinds()) {
    const name = monsterConfig(kind).brain;
    if (!BRAINS[name]) { problems.push(`${kind}: brain '${name}' not registered`); continue; }
    try {
      new BRAINS[name]({ id: 'm1', kind, pos: { x: 0, y: 0, z: 0 }, yaw: 0, rng: { float: () => 0, chance: () => false } as never });
    } catch (e) { problems.push(`${kind}: ${(e as Error).message}`); }
  }
  return problems;
}
