// SlotUploads: partial GPU uploads for the fixed per-slot buffers of NoiseRings and DecalPool.
//
// three.js uploads an attribute's updateRanges on the next render that draws it, merging them, and then clears them
// itself. So every write between two renders must ADD its range. Clearing the ranges before adding one (the first
// version did) dropped every earlier write of the same frame: two noises of one host tick put only the last one on
// the GPU. Other rules here:
// - Writes never allocate. The range objects come from a fixed pool. Only this class pushes ranges onto the
//   attribute, in pool order, so pool[ranges.length] is never already queued.
// - The queue is bounded. Ranges pile up while the mesh is not drawn (hidden, or not on the camera's layers), and
//   three never clears them then. Once `maxRanges` are queued they collapse into one whole-buffer upload.
// Ranges count array elements: slot i of an attribute with itemSize s and k items per slot is (i * k * s, k * s).
import type * as THREE from 'three';

interface Range { start: number; count: number }

export class SlotUploads {
  private readonly attr: THREE.BufferAttribute;
  private readonly pool: Range[];

  /** `maxRanges`: queued ranges before the queue collapses into one whole-buffer upload (e.g. the slot count). */
  constructor(attr: THREE.BufferAttribute, maxRanges: number) {
    this.attr = attr;
    const n = Math.max(1, Math.floor(maxRanges));
    this.pool = Array.from({ length: n }, () => ({ start: 0, count: 0 }));
  }

  /** queue() in items: `count` items (itemSize elements each) from item `first`. */
  queueItems(first: number, count: number): void {
    const k = this.attr.itemSize;
    this.queue(first * k, count * k);
  }

  /** Upload `count` elements from element `start` on the next render, together with every write queued before. */
  queue(start: number, count: number): void {
    const a = this.attr;
    const r = a.updateRanges as Range[];
    a.needsUpdate = true;
    if (r.length === 1 && r[0].start === 0 && r[0].count === a.array.length) return; // the whole buffer is queued
    if (r.length >= this.pool.length) { this.queueAll(); return; }
    const o = this.pool[r.length];
    o.start = start;
    o.count = count;
    r.push(o);
  }

  /** Upload the whole buffer on the next render (replaces the queued ranges). */
  queueAll(): void {
    const a = this.attr;
    const r = a.updateRanges as Range[];
    r.length = 0;
    const o = this.pool[0];
    o.start = 0;
    o.count = a.array.length;
    r.push(o);
    a.needsUpdate = true;
  }
}
