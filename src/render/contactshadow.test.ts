import { describe, expect, it } from 'vitest';
import { LAYER } from './layers';
import { bodyContact, CONTACT, contactAlpha } from './contactshadow';

describe('contact shadow', () => {
  it('dark in the middle, gone at the edge of its quad, never darker further out', () => {
    for (const p of [2, 4]) {
      expect(contactAlpha(0, 0, p)).toBe(1);
      expect(contactAlpha(1, 0, p)).toBe(0);
      let prev = 1;
      for (let u = 0; u <= 1; u += 0.05) { const a = contactAlpha(u, u / 2, p); expect(a).toBeLessThanOrEqual(prev); prev = a; }
    }
  });

  it('a body\'s shadow lies just above the floor on the body\'s own layer and casts none of its own', () => {
    const m = bodyContact(LAYER.CAM_ONLY);
    expect(m.position.y).toBeCloseTo(CONTACT.liftM);
    expect(m.layers.mask).toBe(1 << LAYER.CAM_ONLY);
    expect(m.castShadow).toBe(false);
  });
});
