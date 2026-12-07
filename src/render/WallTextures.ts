import {
  DataArrayTexture,
  LinearFilter,
  LinearMipmapLinearFilter,
  RedFormat,
  RepeatWrapping,
  RGBAFormat,
  UnsignedByteType,
} from 'three';
import { mulberry32 } from './GeometrySink';

/**
 * Tileable wall surface maps, generated in code (no image files). Each style
 * is a function of (u, v) in [0, 1)² that returns a height and roughness,
 * albedo and glow factors; `bakeWallStyles` turns them into texels. The wall
 * shader samples them in metres (WallDetail.ts), on top of the procedural
 * plates, seams and rivets.
 *
 * Texel layout of the main map (RGBA8): rg tangent-space normal (0.5 flat),
 * b roughness factor and a albedo factor (both 0.5 neutral, so the shader
 * multiplies by 0.5 + value). The glow map (R8) masks emissive lines drawn in
 * the segment colour.
 */

export interface StyleSample {
  /** Height in millimetres for a 1 m tile; only its slopes matter. */
  h: number;
  /** Roughness factor, 0.5 neutral. */
  r: number;
  /** Albedo factor, 0.5 neutral. */
  a: number;
  /** Glow mask, 0..1. */
  g: number;
}

export interface WallStyle {
  id: string;
  name: string;
  note: string;
  /** Called once per texel; `out` is reset to neutral before each call. */
  sample: (u: number, v: number, out: StyleSample) => void;
}

export interface BakedStyle {
  /** size × size × 4 bytes. */
  map: Uint8Array;
  /** size × size bytes. */
  glow: Uint8Array;
}

// ---------------------------------------------------------------------------
// Periodic noise helpers. All take coordinates in [0, 1) and integer
// frequencies, so the result wraps at the tile border.

function hash2(x: number, y: number, seed: number): number {
  let h = Math.imul(x | 0, 0x27d4eb2d) ^ Math.imul(y | 0, 0x165667b1) ^ Math.imul(seed | 0, 0x9e3779b9);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

const mod = (a: number, n: number) => ((a % n) + n) % n;
const smooth = (t: number) => t * t * (3 - 2 * t);
const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
export function smoothstep(e0: number, e1: number, x: number): number {
  return smooth(clamp01((x - e0) / (e1 - e0)));
}

/** Value noise in [0, 1), periodic with `fx` cells along u and `fy` along v. */
export function valueNoise(u: number, v: number, fx: number, fy: number, seed: number): number {
  const x = u * fx,
    y = v * fy;
  const ix = Math.floor(x),
    iy = Math.floor(y);
  const tx = smooth(x - ix),
    ty = smooth(y - iy);
  const x0 = mod(ix, fx),
    x1 = mod(ix + 1, fx),
    y0 = mod(iy, fy),
    y1 = mod(iy + 1, fy);
  const a = hash2(x0, y0, seed),
    b = hash2(x1, y0, seed),
    c = hash2(x0, y1, seed),
    d = hash2(x1, y1, seed);
  return a + (b - a) * tx + (c - a) * ty + (a - b - c + d) * tx * ty;
}

/** Fractal value noise in [0, 1), periodic; frequency doubles each octave. */
export function fbm(u: number, v: number, freq: number, octaves: number, seed: number): number {
  let sum = 0,
    amp = 0.5,
    norm = 0;
  for (let o = 0; o < octaves; o++) {
    sum += amp * valueNoise(u, v, freq << o, freq << o, seed + o * 101);
    norm += amp;
    amp *= 0.5;
  }
  return sum / norm;
}

/** Distances (in cells) to the nearest and second-nearest feature points of a periodic Worley grid. */
function worley(u: number, v: number, freq: number, seed: number, out: { d1: number; d2: number; id: number }): void {
  const x = u * freq,
    y = v * freq;
  const ix = Math.floor(x),
    iy = Math.floor(y);
  let d1 = 9,
    d2 = 9,
    id = 0;
  for (let j = -1; j <= 1; j++) {
    for (let i = -1; i <= 1; i++) {
      const cx = mod(ix + i, freq),
        cy = mod(iy + j, freq);
      const px = ix + i + hash2(cx, cy, seed),
        py = iy + j + hash2(cx, cy, seed + 7);
      const d = Math.hypot(px - x, py - y);
      if (d < d1) {
        d2 = d1;
        d1 = d;
        id = hash2(cx, cy, seed + 13);
      } else if (d < d2) d2 = d;
    }
  }
  out.d1 = d1;
  out.d2 = d2;
  out.id = id;
}

/** Distance from (px, py) to the segment a→b. */
function segDist(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax,
    dy = by - ay;
  const t = clamp01(((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy || 1));
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
}

// ---------------------------------------------------------------------------
// Styles. Index 0 is neutral (flat, no change) so the shader can turn the
// texture off per face without a branch.

interface Seg {
  ax: number;
  ay: number;
  bx: number;
  by: number;
  glow: boolean;
}

/** Scratches: short random strokes, mostly along one direction. */
function makeScratches(count: number, seed: number): Seg[] {
  const rng = mulberry32(seed);
  const segs: Seg[] = [];
  for (let i = 0; i < count; i++) {
    const ax = rng(),
      ay = rng();
    const len = 0.03 + rng() ** 2 * 0.25;
    const ang = (rng() < 0.7 ? 0.3 : rng() * Math.PI) + (rng() - 0.5) * 0.4;
    segs.push({ ax, ay, bx: ax + Math.cos(ang) * len, by: ay + Math.sin(ang) * len, glow: false });
  }
  return segs;
}

/** Circuit traces: random Manhattan walks on a grid of `n` cells, with pads at both ends. */
function makeTraces(n: number, count: number, seed: number): { segs: Seg[]; pads: [number, number, boolean][] } {
  const rng = mulberry32(seed);
  const segs: Seg[] = [];
  const pads: [number, number, boolean][] = [];
  const dirs = [
    [1, 0],
    [0, 1],
    [-1, 0],
    [0, -1],
  ];
  for (let t = 0; t < count; t++) {
    let x = Math.floor(rng() * n),
      y = Math.floor(rng() * n);
    let d = Math.floor(rng() * 4);
    const glow = rng() < 0.35;
    pads.push([(x + 0.5) / n, (y + 0.5) / n, glow]);
    const steps = 3 + Math.floor(rng() * 6);
    for (let s = 0; s < steps; s++) {
      const run = 1 + Math.floor(rng() * 4);
      const nx = x + dirs[d][0] * run,
        ny = y + dirs[d][1] * run;
      segs.push({ ax: (x + 0.5) / n, ay: (y + 0.5) / n, bx: (nx + 0.5) / n, by: (ny + 0.5) / n, glow });
      x = nx;
      y = ny;
      d = (d + (rng() < 0.5 ? 1 : 3)) % 4;
    }
    pads.push([(x + 0.5) / n, (y + 0.5) / n, glow]);
  }
  return { segs, pads };
}

/** Smallest distance from (u, v) to any segment, over the 9 periodic copies. */
function nearestSeg(u: number, v: number, segs: readonly Seg[], maxD: number): { d: number; glow: boolean } {
  let best = 9,
    glow = false;
  for (const s of segs) {
    const minx = Math.min(s.ax, s.bx) - maxD,
      maxx = Math.max(s.ax, s.bx) + maxD;
    const miny = Math.min(s.ay, s.by) - maxD,
      maxy = Math.max(s.ay, s.by) + maxD;
    for (let oy = -1; oy <= 1; oy++) {
      const py = v + oy;
      if (py < miny || py > maxy) continue;
      for (let ox = -1; ox <= 1; ox++) {
        const px = u + ox;
        if (px < minx || px > maxx) continue;
        const d = segDist(px, py, s.ax, s.ay, s.bx, s.by);
        if (d < best) {
          best = d;
          glow = s.glow;
        }
      }
    }
  }
  return { d: best, glow };
}

const W = { d1: 0, d2: 0, id: 0 };

interface CircuitSample {
  /** Trace coverage, 0..1. */
  trace: number;
  /** Whether the nearest trace is one of the glowing ones. */
  glows: boolean;
  /** Glow mask (thinner than the trace). */
  glow: number;
}
const C: CircuitSample = { trace: 0, glows: false, glow: 0 };

/** Texels per side of the bake in progress (styles are sampled at its texel centres). */
let bakeSize = 512;

interface DistanceField {
  /** Distance (tile units) to the nearest trace or pad; 9 when far. */
  d: Float32Array;
  /** 1 where that nearest trace is a glowing one. */
  glow: Uint8Array;
}
const circuitFields = new Map<number, DistanceField>();
const PAD_RADIUS = 0.006;
/** Beyond this distance a trace adds nothing (its soft edge ends at 0.0055). */
const TRACE_REACH = 0.008;

/**
 * Distances to the circuit traces at every texel centre of a size × size
 * tile, drawn shape by shape over their bounding boxes (wrapping at the
 * border). Much faster than testing every trace at every texel.
 */
function circuitField(size: number): DistanceField {
  let f = circuitFields.get(size);
  if (f) return f;
  f = { d: new Float32Array(size * size).fill(9), glow: new Uint8Array(size * size) };
  const field = f;
  const draw = (
    minx: number,
    maxx: number,
    miny: number,
    maxy: number,
    glow: boolean,
    dist: (u: number, v: number) => number,
  ) => {
    const x0 = Math.floor((minx - TRACE_REACH) * size),
      x1 = Math.ceil((maxx + TRACE_REACH) * size);
    const y0 = Math.floor((miny - TRACE_REACH) * size),
      y1 = Math.ceil((maxy + TRACE_REACH) * size);
    for (let y = y0; y <= y1; y++) {
      const row = mod(y, size) * size;
      for (let x = x0; x <= x1; x++) {
        const d = dist((x + 0.5) / size, (y + 0.5) / size);
        const i = row + mod(x, size);
        if (d < field.d[i]) {
          field.d[i] = d;
          field.glow[i] = glow ? 1 : 0;
        }
      }
    }
  };
  for (const s of traces.segs) {
    draw(Math.min(s.ax, s.bx), Math.max(s.ax, s.bx), Math.min(s.ay, s.by), Math.max(s.ay, s.by), s.glow, (u, v) =>
      segDist(u, v, s.ax, s.ay, s.bx, s.by),
    );
  }
  for (const [px, py, g] of traces.pads) {
    const r = PAD_RADIUS;
    draw(px - r, px + r, py - r, py + r, g, (u, v) => Math.max(0, Math.hypot(u - px, v - py) - r));
  }
  circuitFields.set(size, f);
  return f;
}

/** Nearest circuit trace or pad at the texel centre (u, v) of the bake in progress. */
function circuitAt(u: number, v: number, out: CircuitSample): void {
  const f = circuitField(bakeSize);
  const i =
    Math.min(bakeSize - 1, Math.floor(v * bakeSize)) * bakeSize + Math.min(bakeSize - 1, Math.floor(u * bakeSize));
  const d = f.d[i];
  const glow = f.glow[i] === 1;
  out.trace = 1 - smoothstep(0.0035, 0.0055, d);
  out.glows = glow;
  out.glow = glow ? 1 - smoothstep(0.0012, 0.0025, d) : 0;
}
const SQRT3 = Math.sqrt(3);

const scratches = makeScratches(160, 77);
const traces = makeTraces(32, 34, 91);

export const WALL_STYLES: readonly WallStyle[] = [
  {
    id: 'flat',
    name: 'Flat',
    note: 'Neutral layer: the texture changes nothing.',
    sample: () => {},
  },
  {
    id: 'brushed',
    name: 'Brushed metal',
    note: 'Fine streaks along the panel, with streaky sheen.',
    sample: (u, v, o) => {
      const streak = valueNoise(u, v, 3, 256, 1) * 0.6 + valueNoise(u, v, 7, 512, 2) * 0.4;
      o.h = streak * 0.05;
      o.r = 0.5 + (valueNoise(u, v, 4, 96, 3) - 0.5) * 0.35;
      o.a = 0.5 + (valueNoise(u, v, 2, 48, 4) - 0.5) * 0.12 + (fbm(u, v, 4, 3, 5) - 0.5) * 0.1;
    },
  },
  {
    id: 'hammered',
    name: 'Hammered',
    note: 'Overlapping shallow dents that catch the headlight.',
    sample: (u, v, o) => {
      worley(u, v, 14, 11, W);
      o.h = W.d1 * W.d1 * 1.4 + fbm(u, v, 32, 2, 12) * 0.05;
      o.r = 0.5 + (W.id - 0.5) * 0.2;
      o.a = 0.5 + (W.id - 0.5) * 0.08 - (1 - smoothstep(0, 0.5, W.d2 - W.d1)) * 0.06;
    },
  },
  {
    id: 'tread',
    name: 'Tread plate',
    note: 'Raised diamonds in alternating directions, worn shiny on top.',
    sample: (u, v, o) => {
      const n = 10;
      const ix = Math.floor(u * n),
        iy = Math.floor(v * n);
      let x = u * n - ix - 0.5,
        y = v * n - iy - 0.5;
      if ((ix + iy) % 2) [x, y] = [y, x];
      const rx = (x + y) * Math.SQRT1_2,
        ry = (x - y) * Math.SQRT1_2;
      const shape = Math.abs(rx) / 0.36 + Math.abs(ry) / 0.09;
      const top = 1 - smoothstep(0.75, 1.05, shape);
      o.h = top * 1.2 + fbm(u, v, 16, 3, 21) * 0.08;
      o.r = 0.5 - top * 0.18 + (fbm(u, v, 8, 3, 22) - 0.5) * 0.15;
      o.a = 0.5 + top * 0.12 + (fbm(u, v, 4, 4, 23) - 0.5) * 0.12;
    },
  },
  {
    id: 'ribbed',
    name: 'Ribbed',
    note: 'Corrugated ridges across the panel, polished crests.',
    sample: (u, v, o) => {
      const s = (v * 12) % 1;
      const crest = smoothstep(0.12, 0.3, s) * (1 - smoothstep(0.7, 0.88, s));
      o.h = crest * 1.6;
      o.r = 0.5 - crest * 0.15 + (valueNoise(u, v, 64, 12, 31) - 0.5) * 0.1;
      o.a = 0.42 + crest * 0.12 + (fbm(u, v, 4, 3, 32) - 0.5) * 0.08;
    },
  },
  {
    id: 'hex',
    name: 'Hex mesh',
    note: 'Honeycomb cells with sunken grooves; each cell a slightly different shade.',
    sample: (u, v, o) => {
      // Pointy-top hexagons, 12 across and 14 rows (rows stretched by 1 %).
      const cols = 12,
        rows = 14;
      const px = u * cols * SQRT3,
        py = v * rows * 1.5;
      let best = 9,
        bx = 0,
        by = 0,
        bid = 0;
      const r0 = Math.floor(py / 1.5);
      for (let r = r0 - 1; r <= r0 + 1; r++) {
        const shift = mod(r, 2) * 0.5;
        const c0 = Math.floor(px / SQRT3 - shift);
        for (let c = c0 - 1; c <= c0 + 1; c++) {
          const cx = SQRT3 * (c + shift),
            cy = 1.5 * r;
          const d = (px - cx) ** 2 + (py - cy) ** 2;
          if (d < best) {
            best = d;
            bx = px - cx;
            by = py - cy;
            bid = hash2(mod(c, cols), mod(r, rows), 41);
          }
        }
      }
      const hexD = Math.max(
        Math.abs(bx),
        Math.abs(0.5 * bx + (SQRT3 / 2) * by),
        Math.abs(-0.5 * bx + (SQRT3 / 2) * by),
      );
      const edge = SQRT3 / 2 - hexD;
      const groove = 1 - smoothstep(0.02, 0.12, edge);
      o.h = -groove * 0.9 + bid * 0.15;
      o.r = 0.5 + groove * 0.2 + (bid - 0.5) * 0.15;
      o.a = 0.5 - groove * 0.2 + (bid - 0.5) * 0.1;
    },
  },
  {
    id: 'perforated',
    name: 'Perforated',
    note: 'Staggered round holes, dark inside.',
    sample: (u, v, o) => {
      const n = 16;
      const y = v * n;
      const iy = Math.floor(y);
      const x = u * n + (iy % 2) * 0.5;
      const dx = x - Math.floor(x) - 0.5,
        dy = y - iy - 0.5;
      const d = Math.hypot(dx, dy);
      const hole = 1 - smoothstep(0.24, 0.3, d);
      const rim = smoothstep(0.24, 0.3, d) * (1 - smoothstep(0.3, 0.4, d));
      o.h = -hole * 1.5 + rim * 0.15;
      o.r = 0.5 + hole * 0.3 + (fbm(u, v, 8, 3, 51) - 0.5) * 0.1;
      o.a = 0.5 - hole * 0.42 + (fbm(u, v, 4, 3, 52) - 0.5) * 0.08;
    },
  },
  {
    id: 'worn',
    name: 'Worn',
    note: 'Grime blotches and bright scratches; same metal, more history.',
    sample: (u, v, o) => {
      const grime = fbm(u, v, 3, 5, 61);
      const s = nearestSeg(u, v, scratches, 0.004);
      const scratch = 1 - smoothstep(0.0006, 0.0022, s.d);
      o.h = (fbm(u, v, 16, 3, 62) - 0.5) * 0.12 - scratch * 0.08;
      o.r = 0.5 + smoothstep(0.45, 0.75, grime) * 0.2 - scratch * 0.25;
      o.a = 0.5 - smoothstep(0.45, 0.8, grime) * 0.28 + scratch * 0.3;
    },
  },
  {
    id: 'circuit',
    name: 'Circuit',
    note: 'Raised traces and pads; a third of them glow in the segment colour.',
    sample: (u, v, o) => {
      circuitAt(u, v, C);
      o.h = C.trace * 0.25 + (fbm(u, v, 8, 3, 71) - 0.5) * 0.05;
      o.r = 0.5 - C.trace * 0.15;
      o.a = 0.5 + C.trace * (C.glows ? 0.05 : 0.18);
      o.g = C.glow;
    },
  },
  {
    id: 'hammered-circuit',
    name: 'Hammered circuit',
    note: 'Circuit traces laid over hammered metal; the glowing ones stay.',
    sample: (u, v, o) => {
      WALL_STYLES[styleLayer('hammered')].sample(u, v, o);
      circuitAt(u, v, C);
      // Traces sit on the dents: raised a little, flatter and shinier.
      o.h += C.trace * 0.3;
      o.r = o.r + (0.5 - C.trace * 0.15 - o.r) * C.trace;
      o.a = o.a + (0.5 + (C.glows ? 0.05 : 0.18) - o.a) * C.trace;
      o.g = C.glow;
    },
  },
];

/** Layer index of a style by id; throws for an unknown id. */
export function styleLayer(id: string): number {
  const i = WALL_STYLES.findIndex((s) => s.id === id);
  if (i < 0) throw new Error(`unknown wall style ${id}`);
  return i;
}

const toByte = (x: number) => Math.round(clamp01(x) * 255);

/** Renders one style into texels: normals from the height slopes. */
export function bakeWallStyle(style: WallStyle, size: number): BakedStyle {
  const n = size * size;
  const height = new Float32Array(n);
  const map = new Uint8Array(n * 4);
  const glow = new Uint8Array(n);
  const s: StyleSample = { h: 0, r: 0.5, a: 0.5, g: 0 };
  bakeSize = size;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      s.h = 0;
      s.r = 0.5;
      s.a = 0.5;
      s.g = 0;
      style.sample((x + 0.5) / size, (y + 0.5) / size, s);
      const i = y * size + x;
      height[i] = s.h;
      map[i * 4 + 2] = toByte(s.r);
      map[i * 4 + 3] = toByte(s.a);
      glow[i] = toByte(s.g);
    }
  }
  // Slope in mm per mm for a 1 m tile: Δh(mm) / (1000 mm / size).
  const k = size / 1000 / 2;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      const dx = (height[y * size + ((x + 1) % size)] - height[y * size + ((x + size - 1) % size)]) * k;
      const dy = (height[((y + 1) % size) * size + x] - height[((y + size - 1) % size) * size + x]) * k;
      const len = Math.hypot(dx, dy, 1);
      map[i * 4] = toByte((-dx / len) * 0.5 + 0.5);
      map[i * 4 + 1] = toByte((-dy / len) * 0.5 + 0.5);
    }
  }
  return { map, glow };
}

export interface WallTextureSet {
  /** RGBA: normal xy, roughness, albedo; one layer per style. */
  map: DataArrayTexture;
  /** R: glow mask; one layer per style. */
  glow: DataArrayTexture;
}

function arrayTexture(data: Uint8Array, size: number, layers: number, red: boolean): DataArrayTexture {
  const t = new DataArrayTexture(data, size, size, layers);
  t.format = red ? RedFormat : RGBAFormat;
  t.type = UnsignedByteType;
  t.wrapS = t.wrapT = RepeatWrapping;
  t.magFilter = LinearFilter;
  t.minFilter = LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  // Tunnel walls are mostly seen at grazing angles.
  t.anisotropy = 8;
  t.needsUpdate = true;
  return t;
}

/** Bakes every style into two array textures (map and glow), layer i = WALL_STYLES[i]. */
export function bakeWallTextures(size = 512, styles: readonly WallStyle[] = WALL_STYLES): WallTextureSet {
  const map = new Uint8Array(size * size * 4 * styles.length);
  const glow = new Uint8Array(size * size * styles.length);
  styles.forEach((style, i) => {
    const b = bakeWallStyle(style, size);
    map.set(b.map, i * size * size * 4);
    glow.set(b.glow, i * size * size);
  });
  return { map: arrayTexture(map, size, styles.length, false), glow: arrayTexture(glow, size, styles.length, true) };
}
