/**
 * Texture lab: a dev page (/texturelab.html) comparing wall texture variants
 * (WallTextures.ts on top of WallDetail.ts) inside a real level, with the
 * game's lights, headlight, fog and bloom. The grid shows every variant from
 * the same camera flying along the level; click one for a full-screen view
 * with sliders. Each variant is one wall material: the same shader with a
 * different choice of texture layers for walls, floors and ceilings.
 */
import './style.css';
import {
  CatmullRomCurve3,
  Color,
  FogExp2,
  HemisphereLight,
  type Material,
  Mesh,
  type MeshBasicMaterial,
  MeshStandardMaterial,
  PerspectiveCamera,
  PointLight,
  Scene,
  SpotLight,
  Vector3,
} from 'three';
import { Door } from '../entities/Door';
import { StaticLights } from '../fx/StaticLights';
import { HEADLIGHT_TUNING } from '../game/Game';
import { Level } from '../level/Level';
import { loadLevel, loadLevelIndex } from '../level/LevelLoader';
import { buildLevelMesh } from '../level/LevelMesh';
import { createUntexturedWallMaterial, WALL_TEXTURE_STYLES } from '../render/Materials';
import { createRenderer } from '../render/Renderer';
import { applyWallDetail, setWallGlow, syncWallTextureTuning, WALL_TEXTURE_TUNING } from '../render/WallDetail';
import { bakeWallTextures, styleLayer, WALL_STYLES } from '../render/WallTextures';

interface Variant {
  id: string;
  name: string;
  note: string;
  /** Style ids for walls, floors, ceilings; null: no texture layer. */
  styles: [string, string, string] | null;
}

const same = (id: string): [string, string, string] => [id, id, id];
const styleNote = (id: string) => WALL_STYLES[styleLayer(id)].note;

const VARIANTS: Variant[] = [
  {
    id: 'untextured',
    name: 'Untextured',
    note: 'The game before textures (or with the Wall textures setting off): procedural plates, seams, rivets and vents.',
    styles: null,
  },
  {
    id: 'relief',
    name: 'Relief only',
    note: 'No texture: the existing seams, rivets and vents get real depth, so they catch the lights.',
    styles: same('flat'),
  },
  ...['brushed', 'hammered', 'ribbed', 'hex', 'perforated', 'worn', 'circuit'].map((id) => ({
    id,
    name: WALL_STYLES[styleLayer(id)].name,
    note: `${styleNote(id)} Same on every face, with the relief.`,
    styles: same(id),
  })),
  {
    id: 'mix-industrial',
    name: 'Mix · Industrial',
    note: 'Brushed walls, tread-plate floors, ribbed ceilings.',
    styles: ['brushed', 'tread', 'ribbed'],
  },
  {
    id: 'mix-hive',
    name: 'Mix · Hive',
    note: 'Hex-mesh walls, perforated floors, hammered ceilings.',
    styles: ['hex', 'perforated', 'hammered'],
  },
  {
    id: 'mix-neon',
    name: 'Mix · Neon',
    note: 'Circuit walls with glowing traces, tread-plate floors, perforated ceilings.',
    styles: ['circuit', 'tread', 'perforated'],
  },
  {
    id: 'mix-neon-hammered',
    name: 'Mix · Neon hammered',
    note: 'Mix · Neon on hammered metal: circuit traces over hammered walls, tread-plate floors, perforated ceilings.',
    styles: ['hammered-circuit', 'tread', 'perforated'],
  },
  {
    id: 'mix-neon-forge',
    name: 'Mix · Neon forge',
    note: 'Circuit traces over hammered walls, with hammered floors and ceilings.',
    styles: ['hammered-circuit', 'hammered', 'hammered'],
  },
];

const COLS = 4;
const TILE_ASPECT = 16 / 10;
/** Pixel ratio cap for the grid tiles. */
const TILE_PIXEL_RATIO = 2;
/** Width each grid tile is rendered at before being scaled down, so bloom looks as in the game. */
const RENDER_WIDTH = 1600;
const FLY_SPEED = 2.6;
const LIGHT_SCALE = 0.15;

const canvas = document.querySelector<HTMLCanvasElement>('#game')!;
const ui = document.querySelector<HTMLElement>('#lab')!;
const scene = new Scene();
const camera = new PerspectiveCamera(70, TILE_ASPECT, 0.05, 400);
const ctx = createRenderer(canvas, scene, camera);
ctx.renderer.info.autoReset = true;

// Ship lights, as in Game.
const h = HEADLIGHT_TUNING;
const headlight = new SpotLight(h.color, h.intensity, h.distance, h.angle, h.penumbra, h.decay);
headlight.position.set(0, -0.15, 0);
headlight.target.position.set(0, -0.15, -1);
camera.add(headlight, headlight.target, new PointLight(0xcfe3ff, h.fillIntensity, h.fillDistance, 1.0));
scene.add(camera);
const hemi = new HemisphereLight(0x3a4466, 0x0a0812, 0.35);
scene.add(hemi);

const t0 = performance.now();
const textures = bakeWallTextures(512);
const bakeMs = Math.round(performance.now() - t0);

const materials: Material[] = VARIANTS.map((v) =>
  v.styles
    ? applyWallDetail(
        new MeshStandardMaterial({ vertexColors: true, flatShading: true, roughness: 0.5, metalness: 0.45 }),
        {
          map: textures.map,
          glow: textures.glow,
          layers: v.styles.map(styleLayer) as [number, number, number],
        },
      )
    : createUntexturedWallMaterial(),
);

// --- UI ----------------------------------------------------------------------

ui.innerHTML = `
  <header>
    <div class="title">VOIDSHAFT TEXTURE LAB<small>Wall texture variants on the procedural plates · baked in ${bakeMs} ms</small></div>
    <label class="level">LEVEL <select></select></label>
    <label class="level leds">WALL LEDS <input type="range" min="0" max="1" step="0.05"><output></output></label>
    <div class="help">Click a variant for a close-up · Space: pause the flight</div>
  </header>
  <div class="grid"></div>
  <div class="focus-ui">
    <div class="note"><h2></h2><p></p><div class="layers"></div>
      <div class="help">Drag to look · W/S fly, A/D strafe · Space: pause · hold C: compare with UNTEXTURED · ← → next/previous · Esc: back</div>
    </div>
    <div class="sliders"></div>
  </div>`;
const grid = ui.querySelector<HTMLElement>('.grid')!;
const select = ui.querySelector<HTMLSelectElement>('select')!;
const noteEl = ui.querySelector<HTMLElement>('.note')!;

const tiles = VARIANTS.map((v, i) => {
  const el = document.createElement('button');
  el.className = `tile${v.styles ? '' : ' current'}`;
  const inGame = v.styles?.every((id, k) => id === WALL_TEXTURE_STYLES[k]);
  el.innerHTML = `<canvas></canvas><span>${v.name.toUpperCase()}${inGame ? ' · IN GAME' : ''}</span>`;
  el.addEventListener('click', () => focus(i));
  grid.appendChild(el);
  return { el, ctx2d: el.querySelector('canvas')!.getContext('2d')! };
});

type TuningKey = keyof typeof WALL_TEXTURE_TUNING;
const SLIDERS: [TuningKey, string, number, number, number][] = [
  ['scale', 'Tile size (m)', 0.25, 3, 0.05],
  ['normal', 'Normal strength', 0, 3, 0.05],
  ['roughness', 'Roughness variation', 0, 2, 0.05],
  ['albedo', 'Albedo variation', 0, 2, 0.05],
  ['glow', 'Glow', 0, 4, 0.05],
  ['bump', 'Seam relief', 0, 3, 0.05],
];
const sliderBox = ui.querySelector<HTMLElement>('.sliders')!;
for (const [key, label, min, max, step] of SLIDERS) {
  const row = document.createElement('label');
  row.innerHTML = `<span>${label}</span><input type="range" min="${min}" max="${max}" step="${step}"><output></output>`;
  const input = row.querySelector('input')!;
  const out = row.querySelector('output')!;
  input.value = String(WALL_TEXTURE_TUNING[key]);
  out.textContent = input.value;
  input.addEventListener('input', () => {
    WALL_TEXTURE_TUNING[key] = Number(input.value);
    out.textContent = input.value;
    syncWallTextureTuning();
  });
  sliderBox.appendChild(row);
}
const copy = document.createElement('button');
copy.textContent = 'COPY TUNING';
copy.addEventListener('click', () => {
  void navigator.clipboard.writeText(JSON.stringify(WALL_TEXTURE_TUNING, null, 2));
  copy.textContent = 'COPIED';
  setTimeout(() => (copy.textContent = 'COPY TUNING'), 1200);
});
sliderBox.appendChild(copy);

// Wall LEDs, as the game's setting: LED strips and dots plus the glow on the
// walls (neon seams, hazard stripes, glowing texture lines).
let wallLeds = 1;
let ledMaterial: MeshBasicMaterial | null = null;
const ledRow = document.createElement('label');
ledRow.innerHTML = '<span>Wall LEDs</span><input type="range" min="0" max="1" step="0.05"><output></output>';
sliderBox.insertBefore(ledRow, copy);
const ledInputs = [ui.querySelector<HTMLLabelElement>('header .leds')!, ledRow];

function setWallLeds(v: number): void {
  wallLeds = v;
  setWallGlow(v);
  if (ledMaterial) {
    ledMaterial.color.setScalar(v);
    ledMaterial.visible = v > 0;
  }
  const text = v === 0 ? 'Off' : `${Math.round(v * 100)}%`;
  for (const row of ledInputs) {
    row.querySelector('input')!.value = String(v);
    row.querySelector('output')!.textContent = text;
  }
}
for (const row of ledInputs) {
  const input = row.querySelector('input')!;
  input.addEventListener('input', () => setWallLeds(Number(input.value)));
}
setWallLeds(wallLeds);

// --- Level -------------------------------------------------------------------

let wallMeshes: Mesh[] = [];
let lights: StaticLights | null = null;
let levelRoot: { removeFromParent(): void } | null = null;
let doorObjects: { removeFromParent(): void }[] = [];
let curve: CatmullRomCurve3 | null = null;
let pathLength = 1;

/** A long walk through the level that stays on one side of every door. */
function flightPath(level: Level): Vector3[] {
  const passable = (seg: number, side: number) => !level.doorAt(seg, side);
  // Farthest segment from 0, then the farthest from that: a long corridor-like path.
  const far = (from: number) => {
    const dist = new Map([[from, 0]]);
    const queue = [from];
    let last = from;
    while (queue.length) {
      const s = queue.shift()!;
      last = s;
      level.segments[s].children.forEach((c, side) => {
        if (c >= 0 && !dist.has(c) && passable(s, side)) {
          dist.set(c, dist.get(s)! + 1);
          queue.push(c);
        }
      });
    }
    return last;
  };
  const a = far(0);
  const b = far(a);
  const path = level.findPath(a, b, passable) ?? [0];
  return path.map((s) => level.segments[s].center.clone());
}

async function openLevel(id: string): Promise<void> {
  const data = await loadLevel(id);
  const level = new Level(data);
  levelRoot?.removeFromParent();
  for (const d of doorObjects) d.removeFromParent();
  if (lights) lights.object.removeFromParent();

  const theme = data.theme;
  scene.background = new Color(0x020206).lerp(new Color(theme?.fog ?? 0x020206), 0.5);
  scene.fog = new FogExp2(theme?.fog ?? 0x05040c, 0.012);
  hemi.color.set(theme?.ambient ?? 0x3a4466);

  const meshes = buildLevelMesh(level);
  ledMaterial = meshes.ledMaterial;
  setWallLeds(wallLeds);
  scene.add(meshes.root);
  levelRoot = meshes.root;
  wallMeshes = [];
  meshes.root.traverse((o) => {
    if (o instanceof Mesh && (o.material as Material).userData.wallDetail) wallMeshes.push(o);
  });
  const doors = level.doors.map((d) => new Door(d));
  doorObjects = doors.map((d) => d.object);
  for (const d of doors) scene.add(d.object);
  lights = new StaticLights(data.lights, LIGHT_SCALE);
  scene.add(lights.object);

  const pts = flightPath(level);
  if (pts.length < 2) pts.push(pts[0].clone().add(new Vector3(0, 0, -1)));
  curve = new CatmullRomCurve3(pts, false, 'centripetal');
  pathLength = curve.getLength();
  travel = 0;
  freeFly = false;
  placeCamera();
  lights.update(1, camera.position);
  lights.update(1, camera.position);
}

// --- Camera ------------------------------------------------------------------

let travel = 0;
let direction = 1;
let paused = false;
let freeFly = false;
let yaw = 0;
let pitch = 0;
const keys = new Set<string>();
const ahead = new Vector3();

function placeCamera(): void {
  if (!curve) return;
  const t = travel / pathLength;
  curve.getPointAt(t, camera.position);
  curve.getPointAt(Math.min(1, Math.max(0, t + direction * 0.01)), ahead);
  if (ahead.distanceToSquared(camera.position) < 1e-6) ahead.copy(camera.position).add(new Vector3(0, 0, -1));
  camera.up.set(0, 1, 0);
  camera.lookAt(ahead);
  camera.rotateY(yaw);
  camera.rotateX(pitch);
}

function step(dt: number): void {
  const move = (keys.has('KeyW') ? 1 : 0) - (keys.has('KeyS') ? 1 : 0);
  const strafe = (keys.has('KeyD') ? 1 : 0) - (keys.has('KeyA') ? 1 : 0);
  if (focused >= 0 && (move || strafe)) freeFly = true;
  if (freeFly) {
    camera.translateZ(-move * FLY_SPEED * 1.5 * dt);
    camera.translateX(strafe * FLY_SPEED * 1.5 * dt);
  } else {
    if (!paused) {
      travel += direction * FLY_SPEED * dt;
      if (travel > pathLength || travel < 0) {
        direction = -direction;
        travel = Math.min(pathLength, Math.max(0, travel));
      }
    }
    placeCamera();
  }
  lights?.update(dt, camera.position);
}

let dragging = false;
canvas.addEventListener('pointerdown', (e) => {
  dragging = true;
  canvas.setPointerCapture(e.pointerId);
});
canvas.addEventListener('pointerup', () => (dragging = false));
canvas.addEventListener('pointermove', (e) => {
  if (!dragging) return;
  if (freeFly) {
    camera.rotateY(-e.movementX * 0.004);
    camera.rotateX(-e.movementY * 0.004);
  } else {
    yaw -= e.movementX * 0.004;
    pitch = Math.max(-1.2, Math.min(1.2, pitch - e.movementY * 0.004));
  }
});

// --- Modes -------------------------------------------------------------------

let focused = -1;

function focus(i: number): void {
  focused = i;
  ui.classList.toggle('focus', i >= 0);
  if (i < 0) {
    freeFly = false;
    yaw = pitch = 0;
  } else {
    const v = VARIANTS[i];
    noteEl.querySelector('h2')!.textContent = v.name.toUpperCase();
    noteEl.querySelector('p')!.textContent = v.note;
    noteEl.querySelector('.layers')!.textContent = v.styles
      ? `walls: ${v.styles[0]} · floors: ${v.styles[1]} · ceilings: ${v.styles[2]}`
      : 'no texture layer';
  }
  layout();
}

function layout(): void {
  ctx.resize();
  if (focused >= 0) return;
  const gap = 10;
  const w = Math.floor((window.innerWidth - gap * (COLS + 1)) / COLS);
  const hgt = Math.floor(w / TILE_ASPECT);
  const ratio = Math.min(window.devicePixelRatio || 1, TILE_PIXEL_RATIO);
  // Bloom blurs over a fixed number of pixels, so a small render glows far
  // more than the game does. Render at a game-like size and scale down.
  const renderW = Math.max(RENDER_WIDTH, w * ratio);
  ctx.renderer.setPixelRatio(1);
  ctx.composer.setPixelRatio(1);
  ctx.renderer.setSize(renderW, Math.round(renderW / TILE_ASPECT), false);
  ctx.composer.setSize(renderW, Math.round(renderW / TILE_ASPECT));
  camera.aspect = TILE_ASPECT;
  camera.updateProjectionMatrix();
  for (const t of tiles) {
    const c = t.ctx2d.canvas;
    c.width = Math.round(w * ratio);
    c.height = Math.round(hgt * ratio);
    t.ctx2d.imageSmoothingQuality = 'high';
    c.style.width = `${w}px`;
    c.style.height = `${hgt}px`;
  }
}
window.addEventListener('resize', layout);

window.addEventListener('keydown', (e) => {
  if (e.target instanceof HTMLSelectElement) return;
  keys.add(e.code);
  if (e.code === 'Escape') focus(-1);
  if (e.code === 'Space') {
    paused = !paused;
    e.preventDefault();
  }
  if (focused >= 0 && (e.code === 'ArrowRight' || e.code === 'ArrowLeft')) {
    focus((focused + (e.code === 'ArrowRight' ? 1 : VARIANTS.length - 1)) % VARIANTS.length);
  }
});
window.addEventListener('keyup', (e) => keys.delete(e.code));
window.addEventListener('blur', () => keys.clear());

function useMaterial(m: Material): void {
  for (const mesh of wallMeshes) mesh.material = m;
}

let last = performance.now();
function frame(now: number): void {
  const dt = Math.min(0.05, (now - last) / 1000);
  last = now;
  step(dt);
  if (focused >= 0) {
    useMaterial(materials[keys.has('KeyC') ? 0 : focused]);
    ctx.composer.render(dt);
  } else {
    // One full render per variant, copied into its tile before the browser presents the canvas.
    VARIANTS.forEach((_, i) => {
      useMaterial(materials[i]);
      ctx.composer.render(dt);
      const t = tiles[i].ctx2d;
      t.drawImage(canvas, 0, 0, t.canvas.width, t.canvas.height);
    });
  }
  requestAnimationFrame(frame);
}

// --- Start -------------------------------------------------------------------

const summaries = await loadLevelIndex();
for (const s of summaries) {
  const o = document.createElement('option');
  o.value = s.id;
  o.textContent = s.name;
  select.appendChild(o);
}
const initial = new URLSearchParams(location.search).get('level') ?? 'level02';
select.value = summaries.some((s) => s.id === initial) ? initial : (summaries[0]?.id ?? 'level01');
select.addEventListener('change', () => {
  void openLevel(select.value);
  select.blur();
});
await openLevel(select.value);
layout();
requestAnimationFrame(frame);

if (import.meta.env.DEV) {
  (window as unknown as { lab: unknown }).lab = {
    ctx,
    scene,
    camera,
    focus,
    VARIANTS,
    WALL_TEXTURE_TUNING,
    syncWallTextureTuning,
  };
}
