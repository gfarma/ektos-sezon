// characters.glb read back with @gltf-transform/core (not with the tool that wrote it). The checks live in ONE place,
// tools/rules/characters-glb.mjs (also run by `npm run check`); this test prints the measured numbers and proves the
// planted violations are caught.
import { describe, expect, it } from 'vitest';
import { NodeIO } from '@gltf-transform/core';

interface Report {
  node: string; skins: number; joints: string[]; meshes: string[]; tris: number; verts: number; badWeights: number;
  maxWeightErr: number; headTopY: number; headAxisY: number; restMinY: number; restMaxY: number; mats: string[];
}
interface RuleModule {
  check(doc: unknown, cfg: unknown): { checked: number; violations: string[]; reports: Report[]; heads: Array<{ node: string; tris: number; uv: boolean; tangent: boolean; badTangents: number; mats: Array<{ name: string; color: number[] | null; normal: number[] | null }> }> };
  configs(): unknown;
  selftest(): Promise<{ checked: number; violations: string[] }>;
}
// untyped dynamic import: the rule is plain .mjs outside src/
const rule = (await import(/* @vite-ignore */ `../../../tools/rules/${'characters-glb.mjs'}`)) as RuleModule;

describe('characters.glb read back with gltf-transform', () => {
  it('contract holds (bones, weights, skeleton height, floor, budgets, parts, material slots)', async () => {
    const doc = await new NodeIO().read('public/assets/models/characters.glb');
    const r = rule.check(doc, rule.configs());
    for (const x of r.reports) {
      console.log(`[glb] ${x.node} skins=${x.skins} joints=${x.joints.length} tris=${x.tris} verts=${x.verts} badWeights=${x.badWeights} ` +
        `maxWeightErr=${x.maxWeightErr.toExponential(2)} headTopY=${x.headTopY.toFixed(4)} headAxisY=${x.headAxisY.toFixed(4)} ` +
        `restY=[${x.restMinY.toFixed(4)}, ${x.restMaxY.toFixed(4)}] meshes=${x.meshes.join(',')} mats=${x.mats.join(',')}`);
    }
    for (const h of r.heads) console.log(`[glb] head ${h.node} tris=${h.tris} uv=${h.uv} tangent=${h.tangent} badTangents=${h.badTangents} maps=${h.mats.map((m) => `${m.name}:${m.color?.join('x') ?? '-'}/${m.normal?.join('x') ?? '-'}`).join(' ')}`);
    console.log(`[glb] checked=${r.checked} violations=${r.violations.length}`);
    expect(r.checked).toBeGreaterThan(60);
    expect(r.violations).toEqual([]);
  });
  it('planted violations are caught (a check that cannot fail is not a check)', async () => {
    const r = await rule.selftest();
    console.log(`[glb] PLANTED: ${r.violations.length} violations\n  ${r.violations.join('\n  ')}`);
    expect(r.violations.some((v) => v.includes('rest lowest vertex'))).toBe(true);
    expect(r.violations.some((v) => v.includes('weights not summing'))).toBe(true);
    expect(r.violations.some((v) => v.includes('joints ['))).toBe(true);
    expect(r.violations.some((v) => v.includes('part scarf missing'))).toBe(true);
    expect(r.violations.some((v) => v.startsWith('CHR_survivor: rest lowest vertex'))).toBe(true);
    expect(r.violations.some((v) => v.startsWith('CHR_clerk: skinned mesh node transform'))).toBe(true);
    expect(r.violations.some((v) => v.includes('Blender suffix'))).toBe(true);
    // wave 2 plants
    expect(r.violations.some((v) => v.startsWith('CHR_survivor: CHR_survivor_face_wrong missing'))).toBe(true);
    expect(r.violations.some((v) => v.startsWith('CHR_pool_lady: skeleton height'))).toBe(true);
    expect(r.violations.some((v) => v.includes('no ANCHOR_fp_hand_L child'))).toBe(true);
    expect(r.violations.some((v) => v.includes('pool_lady.model') && v.includes('no such node'))).toBe(true);
    // wave 4 plants: the realistic heads
    expect(r.violations.some((v) => v.startsWith('CHR_clerk_face_normal: skin material') && v.includes('normal map'))).toBe(true);
    expect(r.violations.some((v) => v.startsWith('CHR_survivor_face_normal: a primitive without TEXCOORD_0'))).toBe(true);
    expect(r.violations.some((v) => v.startsWith('CHR_clerk_face_wrong: no eyeball material'))).toBe(true);
    expect(r.violations.some((v) => v.startsWith('CHR_clerk_face_normal:') && v.includes('tangents not finite'))).toBe(true);
  });
});
