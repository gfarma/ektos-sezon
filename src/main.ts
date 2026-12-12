// M0 test room: a dark room, a flashlight, an FPS counter. Replaced by the game in M1.
import * as THREE from 'three';

const app = document.getElementById('app')!;
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 1.5));
renderer.setSize(innerWidth, innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.AgXToneMapping;
app.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x000000);
scene.fog = new THREE.FogExp2(0x020203, 0.09);
scene.add(new THREE.HemisphereLight(0x223344, 0x050505, 0.06));

const camera = new THREE.PerspectiveCamera(75, innerWidth / innerHeight, 0.05, 60);
camera.position.set(0, 1.62, 3);
scene.add(camera);

const wallMat = new THREE.MeshStandardMaterial({ color: 0x8a8070, roughness: 0.9 });
const floorMat = new THREE.MeshStandardMaterial({ color: 0x3a2a22, roughness: 0.8 });
const room = new THREE.Group();
const W = 8, D = 10, H = 2.9;
const floor = new THREE.Mesh(new THREE.PlaneGeometry(W, D), floorMat);
floor.rotation.x = -Math.PI / 2; floor.receiveShadow = true; room.add(floor);
const ceil = new THREE.Mesh(new THREE.PlaneGeometry(W, D), wallMat);
ceil.rotation.x = Math.PI / 2; ceil.position.y = H; room.add(ceil);
for (const [x, z, ry, w] of [[0, -D / 2, 0, W], [0, D / 2, Math.PI, W], [-W / 2, 0, Math.PI / 2, D], [W / 2, 0, -Math.PI / 2, D]] as const) {
  const m = new THREE.Mesh(new THREE.PlaneGeometry(w, H), wallMat);
  m.position.set(x, H / 2, z); m.rotation.y = ry; m.receiveShadow = true; room.add(m);
}
for (let i = 0; i < 6; i++) {
  const b = new THREE.Mesh(new THREE.BoxGeometry(0.6 + Math.random(), 0.5 + Math.random() * 1.4, 0.6 + Math.random()), wallMat);
  b.position.set((Math.random() - 0.5) * (W - 2), 0, (Math.random() - 0.5) * (D - 2));
  b.position.y = (b.geometry as THREE.BoxGeometry).parameters.height / 2;
  b.castShadow = b.receiveShadow = true; room.add(b);
}
scene.add(room);

const flashlight = new THREE.SpotLight(0xfff1d6, 40, 18, THREE.MathUtils.degToRad(24), 0.45, 2);
flashlight.castShadow = true;
flashlight.shadow.mapSize.set(1024, 1024);
flashlight.shadow.camera.near = 0.1;
flashlight.position.set(0.18, -0.2, 0);
camera.add(flashlight); camera.add(flashlight.target);
flashlight.target.position.set(0, -0.15, -1);

const keys = new Set<string>();
let yaw = 0, pitch = 0;
addEventListener('keydown', (e) => { keys.add(e.code); if (e.code === 'KeyF') flashlight.visible = !flashlight.visible; });
addEventListener('keyup', (e) => keys.delete(e.code));
const hint = document.createElement('div');
hint.id = 'hint'; hint.innerHTML = '<div>ΕΚΤΟΣ ΣΕΖΟΝ — δοκιμαστικό δωμάτιο<br><br>Κλικ για να ξεκινήσεις · WASD κίνηση · F φακός</div>';
document.body.appendChild(hint);
hint.addEventListener('click', () => renderer.domElement.requestPointerLock());
document.addEventListener('pointerlockchange', () => { hint.style.display = document.pointerLockElement ? 'none' : 'grid'; });
addEventListener('mousemove', (e) => {
  if (!document.pointerLockElement) return;
  yaw -= e.movementX * 0.0022; pitch = THREE.MathUtils.clamp(pitch - e.movementY * 0.0022, -1.4, 1.4);
});
addEventListener('resize', () => { camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix(); renderer.setSize(innerWidth, innerHeight); });

const fpsEl = document.createElement('div'); fpsEl.id = 'fps'; document.body.appendChild(fpsEl);
let frames = 0, acc = 0;
const clock = new THREE.Clock();
renderer.setAnimationLoop(() => {
  const dt = Math.min(clock.getDelta(), 0.1);
  frames++; acc += dt; if (acc >= 0.5) { fpsEl.textContent = `${Math.round(frames / acc)} fps`; frames = 0; acc = 0; }
  const f = (keys.has('KeyW') ? 1 : 0) - (keys.has('KeyS') ? 1 : 0);
  const s = (keys.has('KeyD') ? 1 : 0) - (keys.has('KeyA') ? 1 : 0);
  const speed = keys.has('ShiftLeft') ? 4.2 : 2.2;
  camera.position.x += (-Math.sin(yaw) * f + Math.cos(yaw) * s) * speed * dt;
  camera.position.z += (-Math.cos(yaw) * f - Math.sin(yaw) * s) * speed * dt;
  camera.position.x = THREE.MathUtils.clamp(camera.position.x, -W / 2 + 0.3, W / 2 - 0.3);
  camera.position.z = THREE.MathUtils.clamp(camera.position.z, -D / 2 + 0.3, D / 2 - 0.3);
  camera.rotation.set(pitch, yaw, 0, 'YXZ');
  renderer.render(scene, camera);
});
