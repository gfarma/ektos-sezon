// Node-only helper for the avatar tests: a GLB read with @gltf-transform, its textures dropped (three's GLTFLoader
// cannot decode images in Node), then parsed by GLTFLoader. Geometry, skins, node names and material names/factors
// are unchanged; only the image maps are gone. Not imported by the game.
import { NodeIO } from '@gltf-transform/core';
import { parseGLB } from './assets';

export async function parseGLBFileNoTextures(path: string): ReturnType<typeof parseGLB> {
  const io = new NodeIO();
  const doc = await io.read(path);
  for (const t of doc.getRoot().listTextures()) t.dispose();
  const bytes = await io.writeBinary(doc);
  return parseGLB(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
}
