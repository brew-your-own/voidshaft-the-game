import { Color, Group, Mesh, type MeshBasicMaterial, Vector3 } from 'three';
import { bilerp } from '../level/geometry';
import type { DoorState } from '../level/Level';
import type { KeyColor } from '../level/types';
import { type BareDetail, WallSink } from '../level/wallPanels';
import { distanceToTris } from '../physics/Collision';
import { GeometrySink, mulberry32 } from '../render/GeometrySink';
import { createDoorMaterial, createLedMaterial } from '../render/Materials';
import { KEY_PALETTE, PALETTE } from '../render/palette';

export const DOOR_TUNING = {
  openTime: 0.55, // seconds for a full open/close
  triggerDistance: 3.2, // ship-to-door distance that opens it
  holdTime: 2.5, // seconds it stays open once the ship leaves
  thickness: 0.12,
};

export type DoorEvent = 'opened' | 'locked' | null;

type Phase = 'closed' | 'opening' | 'open' | 'closing';

/** Look of the door leaves: interlocking teeth, armour plates, a split lock emblem. */
export const DOOR_LOOK = {
  /** Depth of the teeth along the meeting edge (m), capped by the door width. */
  toothDepth: 0.24,
  /** Height of one tooth (m). */
  toothPitch: 0.9,
  /** Emblem radius (m), capped by the door size. */
  emblemRadius: 0.9,
  /** Armour plate grid targets and spacing (m). */
  plateWidth: 1.1,
  plateHeight: 1.0,
  plateGap: 0.09,
  plateRaise: 0.05,
  plateBevel: 0.07,
  /** Share of plates that are vents rather than raised armour. */
  ventChance: 0.3,
  /** HDR multiplier of the door LEDs (× key colour). */
  glow: 2.2,
  /** Locked-door flash: decay time (s) and pulse rate (Hz). */
  flashTime: 0.9,
  flashRate: 7,
};

/** Seam LED: offset from the meeting edge and width (m). */
const EDGE_LED_OFFSET = 0.09;
const EDGE_LED_WIDTH = 0.05;
const RING_SEGMENTS = 14;

/** Deterministic hash in [0, 1) for per-plate variety (rebuilds must not shift it). */
function hash3(a: number, b: number, c: number): number {
  let h = Math.imul(a + 0x9e37, 0x85ebca6b) ^ Math.imul(b + 0x7f4a, 0xc2b2ae35) ^ Math.imul(c + 0x1656, 0x27d4eb2f);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h ^= h >>> 13;
  return (h >>> 0) / 4294967296;
}

/** Piecewise-linear profile of the meeting edge: [y, z] breakpoints, z = tooth offset (m). */
function toothProfile(
  height: number,
  depth: number,
  pitch: number,
  flatLo: number,
  flatHi: number,
): [number, number][] {
  const pts: [number, number][] = [[0, 0]];
  const teeth = (y0: number, y1: number, sign: number) => {
    const n = Math.max(1, Math.round((y1 - y0) / pitch));
    const step = (y1 - y0) / n;
    for (let i = 0; i < n; i++) {
      const s = (i % 2 === 0 ? 1 : -1) * sign;
      pts.push([y0 + step * (i + 0.5), s * depth], [y0 + step * (i + 1), 0]);
    }
  };
  if (flatHi > flatLo) {
    if (flatLo > 0.2) teeth(0, flatLo, 1);
    else pts.push([flatLo, 0]);
    pts.push([flatHi, 0]);
    if (height - flatHi > 0.2) teeth(flatHi, height, -1);
    else pts.push([height, 0]);
  } else {
    teeth(0, height, 1);
  }
  return pts;
}

/**
 * A two-leaf door in a portal. Leaves retract sideways into the frame;
 * the door blocks movement until fully open. The leaves meet on a toothed
 * edge around a round lock emblem in the key colour, split between them.
 */
export class Door {
  readonly object = new Group();
  private phase: Phase = 'closed';
  private hold = 0;
  private readonly wallMesh: Mesh;
  private readonly ledMesh: Mesh;
  private renderedAmount = -1;
  private readonly accent: Color;
  private readonly shades: Color[];
  private readonly body: Color;
  private readonly dark: Color;
  private readonly ledMaterial: MeshBasicMaterial;
  private flash = 0;
  private clock = 0;
  /** Texture offset and glow colour of the leaves' texture layer. */
  private readonly bare: BareDetail;

  constructor(readonly state: DoorState) {
    this.accent = new Color(state.key ? KEY_PALETTE[state.key] : PALETTE.cyan);
    const rng = mulberry32(state.index * 7919 + 17);
    this.shades = Array.from({ length: 32 }, () =>
      new Color(PALETTE.wall).multiplyScalar(1.5 + rng() * 0.6).lerp(this.accent, 0.1),
    );
    this.body = new Color(PALETTE.wall).multiplyScalar(0.8).lerp(this.accent, 0.05);
    this.dark = new Color(PALETTE.wall).multiplyScalar(0.35);
    this.bare = { seed: hash3(state.index, 3, 5), accent: this.accent };
    this.wallMesh = new Mesh(undefined, createDoorMaterial());
    this.ledMaterial = createLedMaterial();
    this.ledMesh = new Mesh(undefined, this.ledMaterial);
    this.object.add(this.wallMesh, this.ledMesh);
    this.object.name = `door-${state.index}`;
    this.rebuild();
  }

  get key(): KeyColor | null {
    return this.state.key;
  }

  /**
   * Advances the door. `shipPos`/`radius` describe the player ship and
   * `hasKey` whether it carries this door's key. `blocked` keeps an open
   * door from closing on something else in the doorway (robots).
   */
  update(dt: number, shipPos: Vector3, radius: number, hasKey: boolean, blocked = false): DoorEvent {
    const s = this.state;
    const dist = distanceToTris(shipPos, s.tris);
    const near = dist < DOOR_TUNING.triggerDistance;
    const overlapping = dist < radius + 0.35;
    const speed = dt / DOOR_TUNING.openTime;
    // Exit doors have no key but stay sealed until the caller says otherwise.
    const allowed = hasKey || (s.key === null && !s.exit);
    let event: DoorEvent = null;

    switch (this.phase) {
      case 'closed':
        if (near) {
          if (allowed) {
            this.phase = 'opening';
            event = 'opened';
          } else event = 'locked';
        }
        break;
      case 'opening':
        s.openAmount = Math.min(1, s.openAmount + speed);
        if (s.openAmount >= 1) {
          this.phase = 'open';
          this.hold = DOOR_TUNING.holdTime;
        }
        break;
      case 'open':
        if (near) this.hold = DOOR_TUNING.holdTime;
        else this.hold -= dt;
        if (this.hold <= 0 && !overlapping && !blocked) this.phase = 'closing';
        break;
      case 'closing':
        // Never close on the ship: re-open instead.
        if (overlapping || blocked || (near && allowed)) {
          this.phase = 'opening';
          break;
        }
        s.openAmount = Math.max(0, s.openAmount - speed);
        if (s.openAmount <= 0) this.phase = 'closed';
        break;
    }
    s.solid = s.openAmount < 0.98;
    if (s.openAmount !== this.renderedAmount) this.rebuild();

    // A locked door flashes its LEDs when bumped.
    this.clock += dt;
    if (event === 'locked' && this.flash <= 0.3) this.flash = 1;
    this.flash = Math.max(0, this.flash - dt / DOOR_LOOK.flashTime);
    const pulse = 0.5 + 0.5 * Math.cos(this.clock * DOOR_LOOK.flashRate * Math.PI * 2);
    this.ledMaterial.color.setScalar(1 + 2.5 * this.flash * pulse - 0.6 * this.flash * (1 - pulse));
    return event;
  }

  private rebuild(): void {
    const s = this.state;
    const t = s.openAmount;
    this.renderedAmount = t;
    this.object.visible = t < 0.995;
    if (!this.object.visible) return;

    const L = DOOR_LOOK;
    const q = s.quad;
    const lenU = (q[0].distanceTo(q[1]) + q[3].distanceTo(q[2])) / 2;
    const lenV = (q[0].distanceTo(q[3]) + q[1].distanceTo(q[2])) / 2;
    const leafW = lenU / 2;
    const xMax = 0.5 * (1 - t) * lenU; // how much of each leaf sticks out of the frame
    const half = DOOR_TUNING.thickness / 2;
    const yc = lenV / 2;
    const R = Math.min(L.emblemRadius, lenV * 0.17, leafW * 0.4);
    const depth = Math.min(L.toothDepth, leafW * 0.12);
    const profile = toothProfile(lenV, depth, L.toothPitch, yc - R - 0.12, yc + R + 0.12);
    // Leaf faces carry leaf-local metres as texture coordinates, so the texture slides with the leaf.
    const walls = new WallSink();
    const leds = new GeometrySink();
    const bare = this.bare;
    const glow = this.accent.clone().multiplyScalar(L.glow);
    const hot = this.accent
      .clone()
      .lerp(new Color(1, 1, 1), 0.3)
      .multiplyScalar(L.glow * 0.85);
    const p = new Vector3();

    for (const leaf of [0, 1]) {
      // Leaf-local x runs from the meeting edge into the leaf; the leading
      // edge sits at x = −z for leaf A and +z for leaf B, so teeth interlock.
      const edgeX = (z: number) => (leaf === 0 ? -z : z);
      const toU = (x: number) => (leaf === 0 ? xMax - x : lenU - xMax + x) / lenU;
      for (const face of [1, -1]) {
        const inside = s.center.clone().addScaledVector(s.normal, face * 100);
        const at = (x: number, y: number, lift: number) =>
          bilerp(q, toU(Math.min(x, xMax)), y / lenV).addScaledVector(s.normal, face * (half + lift));
        // Positions past the frame are clamped to it; texture coordinates must follow.
        const clampUv = ([x, y]: readonly [number, number]): [number, number] => [Math.min(x, xMax), y];
        const quad: QuadFn = Object.assign(
          (sink: GeometrySink, pts: [number, number][], lift: number, color: Color) => {
            const corners = pts.map(([x, y]) => at(x, y, lift));
            if (sink instanceof WallSink) sink.bareFace(corners, pts.map(clampUv), color, inside, bare);
            else sink.quad(corners[0], corners[1], corners[2], corners[3], color, inside);
          },
          {
            mixed: (
              sink: GeometrySink,
              a: [number, number],
              b: [number, number],
              c: [number, number],
              d: [number, number],
              lift: number,
              color: Color,
            ) => {
              const corners = [at(a[0], a[1], 0), at(b[0], b[1], 0), at(c[0], c[1], lift), at(d[0], d[1], lift)];
              if (sink instanceof WallSink) sink.bareFace(corners, [a, b, c, d].map(clampUv), color, inside, bare);
              else sink.quad(corners[0], corners[1], corners[2], corners[3], color, inside);
            },
          },
        );

        // Leaf body: one strip per tooth segment, from the edge to the frame.
        for (let k = 0; k + 1 < profile.length; k++) {
          const [y0, z0] = profile[k],
            [y1, z1] = profile[k + 1];
          const e0 = edgeX(z0),
            e1 = edgeX(z1);
          if (Math.min(e0, e1) >= xMax) continue;
          quad(
            walls,
            [
              [e0, y0],
              [xMax, y0],
              [xMax, y1],
              [e1, y1],
            ],
            0,
            this.body,
          );
          // Seam LED tracing the teeth (the emblem ring covers the flat middle).
          if (z0 === 0 && z1 === 0) continue;
          const o = EDGE_LED_OFFSET,
            w = EDGE_LED_WIDTH;
          quad(
            leds,
            [
              [e0 + o, y0],
              [e0 + o + w, y0],
              [e1 + o + w, y1],
              [e1 + o, y1],
            ],
            0.015,
            glow,
          );
        }

        // Armour plates and vents on a grid that moves with the leaf.
        const x0 = depth + EDGE_LED_OFFSET + EDGE_LED_WIDTH + 0.12;
        const usable = leafW - 0.1 - x0;
        const cols = Math.max(1, Math.round(usable / L.plateWidth));
        const rows = Math.max(1, Math.round((lenV - 0.2) / L.plateHeight));
        const cw = usable / cols,
          rh = (lenV - 0.2) / rows,
          g = L.plateGap / 2;
        for (let i = 0; i < cols; i++) {
          for (let j = 0; j < rows; j++) {
            const ax = x0 + i * cw + g,
              bx = x0 + (i + 1) * cw - g;
            const ay = 0.1 + j * rh + g,
              by = 0.1 + (j + 1) * rh - g;
            if (ax >= xMax) continue;
            // Keep clear of the emblem.
            const dx = Math.max(ax, 0),
              dy = Math.max(ay - yc, 0, yc - by);
            if (dx * dx + dy * dy < (R + 0.12) ** 2) continue;
            const h = hash3(s.index, leaf * 64 + i, j);
            if (h < L.ventChance) this.vent(walls, quad, ax, ay, bx, by, h);
            else this.plate(walls, quad, ax, ay, bx, by, this.shades[Math.floor(h * 997) % this.shades.length]);
          }
        }

        // Lock emblem: a raised half hub with a glowing half ring and a bar.
        if (R > 0.15) {
          const hubLift = 0.08;
          const ringIn = R * 0.68,
            ringOut = R * 0.82,
            ringIn2 = R * 0.4,
            ringOut2 = R * 0.48;
          const ang = (k: number) => -Math.PI / 2 + (Math.PI * k) / RING_SEGMENTS;
          const pt = (r: number, a: number): [number, number] => [r * Math.cos(a), yc + r * Math.sin(a)];
          const centre = at(0, yc, hubLift);
          for (let k = 0; k < RING_SEGMENTS; k++) {
            const a0 = ang(k),
              a1 = ang(k + 1);
            const [ox0, oy0] = pt(R, a0),
              [ox1, oy1] = pt(R, a1);
            walls.bareFace(
              [centre, at(ox0, oy0, hubLift), at(ox1, oy1, hubLift)],
              [
                [0, yc],
                [ox0, oy0],
                [ox1, oy1],
              ],
              this.dark,
              inside,
              bare,
            );
            // Rim of the hub, facing outwards from the emblem centre.
            p.copy(at(ox0 + ox1, oy0 + oy1 - yc, 0));
            // Rim texture: across the rim (x) and around the hub (arc length, y).
            const s0 = R * (k / RING_SEGMENTS) * Math.PI,
              s1 = R * ((k + 1) / RING_SEGMENTS) * Math.PI;
            walls.bareFace(
              [at(ox0, oy0, 0), at(ox1, oy1, 0), at(ox1, oy1, hubLift), at(ox0, oy0, hubLift)],
              [
                [0, s0],
                [0, s1],
                [hubLift, s1],
                [hubLift, s0],
              ],
              this.shades[1],
              p,
              bare,
            );
            quad(leds, [pt(ringIn, a0), pt(ringOut, a0), pt(ringOut, a1), pt(ringIn, a1)], hubLift + 0.01, glow);
            quad(leds, [pt(ringIn2, a0), pt(ringOut2, a0), pt(ringOut2, a1), pt(ringIn2, a1)], hubLift + 0.01, hot);
          }
          const bw = R * 0.08;
          quad(
            leds,
            [
              [0, yc - bw],
              [ringIn2, yc - bw],
              [ringIn2, yc + bw],
              [0, yc + bw],
            ],
            hubLift + 0.012,
            hot,
          );
        }
      }

      // Toothed edge faces (facing the gap) so leaves have thickness when ajar.
      for (let k = 0; k + 1 < profile.length; k++) {
        const [y0, z0] = profile[k],
          [y1, z1] = profile[k + 1];
        const e0 = Math.min(edgeX(z0), xMax),
          e1 = Math.min(edgeX(z1), xMax);
        if (e0 >= xMax && e1 >= xMax) continue;
        const edge = (x: number, y: number, side: number) =>
          bilerp(q, toU(x), y / lenV).addScaledVector(s.normal, side * half);
        const gap = bilerp(q, toU(Math.min(e0, e1) - 1), (y0 + y1) / 2 / lenV);
        walls.bareFace(
          [edge(e0, y0, 1), edge(e1, y1, 1), edge(e1, y1, -1), edge(e0, y0, -1)],
          [
            [half, y0],
            [half, y1],
            [-half, y1],
            [-half, y0],
          ],
          this.shades[0],
          gap,
          bare,
        );
      }
    }

    this.wallMesh.geometry.dispose();
    this.ledMesh.geometry.dispose();
    this.wallMesh.geometry = walls.toGeometry(true);
    this.ledMesh.geometry = leds.toGeometry(false);
  }

  /** Raised, bevelled armour plate. */
  private plate(walls: GeometrySink, quad: QuadFn, ax: number, ay: number, bx: number, by: number, color: Color): void {
    const { plateRaise: r, plateBevel: b } = DOOR_LOOK;
    const top = color.clone().multiplyScalar(1.15);
    quad(
      walls,
      [
        [ax + b, ay + b],
        [bx - b, ay + b],
        [bx - b, by - b],
        [ax + b, by - b],
      ],
      r,
      top,
    );
    // Bevels: the lift of each corner differs, so build them from both levels.
    const o: [number, number][] = [
      [ax, ay],
      [bx, ay],
      [bx, by],
      [ax, by],
    ];
    const i: [number, number][] = [
      [ax + b, ay + b],
      [bx - b, ay + b],
      [bx - b, by - b],
      [ax + b, by - b],
    ];
    for (let k = 0; k < 4; k++) {
      const n = (k + 1) % 4;
      quad.mixed(walls, o[k], o[n], i[n], i[k], r, k % 2 === 0 ? color : color.clone().multiplyScalar(0.8));
    }
  }

  /** Recessed vent: a dark panel crossed by slats. */
  private vent(walls: GeometrySink, quad: QuadFn, ax: number, ay: number, bx: number, by: number, h: number): void {
    quad(
      walls,
      [
        [ax, ay],
        [bx, ay],
        [bx, by],
        [ax, by],
      ],
      0.004,
      this.dark,
    );
    const slats = Math.max(3, Math.round((by - ay) / 0.16));
    const step = (by - ay - 0.1) / slats;
    const slat = this.shades[Math.floor(h * 31) % this.shades.length];
    for (let k = 0; k < slats; k++) {
      const y = ay + 0.05 + step * (k + 0.25);
      quad(
        walls,
        [
          [ax + 0.08, y],
          [bx - 0.08, y],
          [bx - 0.08, y + step * 0.45],
          [ax + 0.08, y + step * 0.45],
        ],
        0.02,
        slat,
      );
    }
  }
}

type QuadFn = ((sink: GeometrySink, pts: [number, number][], lift: number, color: Color) => void) & {
  /** Quad whose first two corners sit on the leaf and last two at `lift`. */
  mixed: (
    sink: GeometrySink,
    a: [number, number],
    b: [number, number],
    c: [number, number],
    d: [number, number],
    lift: number,
    color: Color,
  ) => void;
};
