// client.json names things other modules own (sound ids, floor materials, hide kinds, director scare kinds).
// Two descriptions of the same thing drift apart silently, so these checks fail when they do (GAME.md §3).
import { describe, expect, it } from 'vitest';
import audioJson from '../config/audio.json';
import floorsJson from '../config/floors.json';
import directorJson from '../config/director.json';
import propsJson from '../config/props.json';
import huntJson from '../config/hunt.json';
import { MONSTERS } from '../core/config';
import { CLIENT } from './config';
import { stepSoundFor } from './present';

const SOUNDS = new Set(Object.keys((audioJson as { sounds: Record<string, unknown> }).sounds));

function floorMaterials(): string[] {
  const out = new Set<string>();
  const walk = (v: unknown, key = ''): void => {
    if (typeof v === 'string' && key === 'floor') out.add(v);
    else if (Array.isArray(v)) v.forEach((x) => walk(x));
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, k);
  };
  walk(floorsJson);
  return [...out].sort();
}

describe('client.json references', () => {
  it('every sound id the client plays exists in audio.json', () => {
    const ids: Array<[string, string]> = [];
    for (const [k, v] of Object.entries(CLIENT.sfx)) ids.push([`sfx.${k}`, v]);
    for (const [k, v] of Object.entries(CLIENT.hideSounds as Record<string, string[]>)) v.forEach((x, i) => ids.push([`hideSounds.${k}[${i}]`, x]));
    for (const [k, v] of Object.entries(CLIENT.scareSounds as Record<string, string>)) if (v) ids.push([`scareSounds.${k}`, v]);
    for (const [n, id] of CLIENT.footsteps.surfaces as [string, string][]) ids.push([`footsteps.${n}`, id]);
    ids.push(['footsteps.default', CLIENT.footsteps.default]);
    for (const [k, v] of Object.entries(CLIENT.abilitySounds as Record<string, string>)) if (!k.startsWith('_')) ids.push([`abilitySounds.${k}`, v]);
    for (const [k, v] of Object.entries(CLIENT.abilityReplacedSounds as Record<string, string>)) if (!k.startsWith('_')) ids.push([`abilityReplacedSounds.${k}`, v]);
    for (const [k, v] of Object.entries(CLIENT.monsterCues.moveSounds as Record<string, string>)) ids.push([`monsterCues.moveSounds.${k}`, v]);
    for (const [k, v] of Object.entries(CLIENT.monsterCues.nearSounds as Record<string, { id: string }>)) ids.push([`monsterCues.nearSounds.${k}`, v.id]);
    for (const [k, m] of Object.entries(MONSTERS as unknown as Record<string, { sounds?: Record<string, string> }>)) {
      for (const [s, id] of Object.entries(m.sounds ?? {})) if (id) ids.push([`monsters.${k}.sounds.${s}`, id]);
    }
    const missing = ids.filter(([, id]) => !SOUNDS.has(id)).map(([w, id]) => `${w} = ${id}`);
    expect(ids.length).toBeGreaterThan(20);
    expect(missing).toEqual([]);
  });

  it('every floor material in floors.json has its own step sound (concrete is the only default)', () => {
    const mats = floorMaterials();
    expect(mats.length).toBeGreaterThan(2);
    const fallback = mats.filter((m) => stepSoundFor(m) === CLIENT.footsteps.default && !m.includes('concrete'));
    expect(fallback).toEqual([]);
  });

  it('ability sounds only for abilities everyone is told about; monster cues only for real kinds', () => {
    const abilities = huntJson.abilities as Record<string, { announce: string }>;
    const keyed = (o: Record<string, unknown>) => Object.keys(o).filter((k) => !k.startsWith('_'));
    const bad = [...keyed(CLIENT.abilitySounds), ...keyed(CLIENT.abilityReplacedSounds)].filter((id) => abilities[id]?.announce !== 'all');
    expect(keyed(CLIENT.abilitySounds).length).toBeGreaterThan(0);
    // a sound for a hunter-only ability (swap, drip, fake_ping) would tell every survivor what the monster did
    expect(bad).toEqual([]);
    // planted: a hunter-only ability is caught by the same filter
    expect(['swap'].filter((id) => abilities[id]?.announce !== 'all')).toEqual(['swap']);
    const kinds = new Set(Object.keys(MONSTERS));
    const cueKinds = [...Object.keys(CLIENT.monsterCues.moveSounds), ...Object.keys(CLIENT.monsterCues.nearSounds)];
    expect(cueKinds.filter((k) => !kinds.has(k))).toEqual([]);
  });

  it('scare kinds the client maps exist in director.json', () => {
    const kinds = new Set(Object.keys(directorJson.scares.kinds));
    const mine = [...Object.keys(CLIENT.scareSounds), ...CLIENT.scareFlicker.kinds, CLIENT.scareFootstepsBehind.kind, CLIENT.hush.kind, ...Object.keys(CLIENT.scareRepeat)];
    expect(mine.filter((k) => !kinds.has(k))).toEqual([]);
    // and the params the client reads are the ones the director sends
    const kc = directorJson.scares.kinds as Record<string, { params?: Record<string, unknown> }>;
    expect(Object.keys(kc[CLIENT.scareFootstepsBehind.kind].params ?? {})).toContain(CLIENT.scareFootstepsBehind.param);
    expect(Object.keys(kc[CLIENT.hush.kind].params ?? {})).toContain(CLIENT.hush.param);
    for (const [k, r] of Object.entries(CLIENT.scareRepeat as Record<string, { param: string }>)) expect(Object.keys(kc[k].params ?? {})).toContain(r.param);
  });

  it('hide view limits and sounds cover every hide kind props.json can produce', () => {
    const kinds = new Set<string>();
    for (const p of Object.values(propsJson.props as Record<string, { hide?: { kind: string } }>)) if (p.hide) kinds.add(p.hide.kind);
    expect(kinds.size).toBeGreaterThan(2);
    const limits = CLIENT.hide.limits as Record<string, unknown>;
    const sounds = CLIENT.hideSounds as Record<string, unknown>;
    expect([...kinds].filter((k) => !limits[k] || !sounds[k])).toEqual([]);
  });
});
