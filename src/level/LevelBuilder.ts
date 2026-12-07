import { Quaternion, Vector3 } from 'three';
import { BOX_SIGNS, OPPOSITE, partnerVertex, SIDE_VERTS } from './geometry';
import type {
  DoorData,
  KeyColor,
  KeyData,
  LevelData,
  LevelTheme,
  LightData,
  PickupData,
  PickupKind,
  ReactorData,
  RobotData,
  RobotType,
  SegmentData,
  TargetData,
  Vec3,
} from './types';

/** A reactor pylon in a segment of its own (e.g. a neighbouring room cell). */
export interface PylonPlacement {
  segment: number;
  offset?: Vec3;
}

export interface ExtrudeOptions {
  /** Distance the new face is pushed out along the side's outward normal. */
  length: number;
  /** Scale of the new face around its centre (1 = same size). */
  scale?: number;
  /** Extra world-space offset applied to the new face (ramps, bends). */
  shift?: Vec3;
  /** Accent colour; defaults to the parent's. */
  color?: number;
  /**
   * Rotates the new face about `axis` through its centre, and pushes it
   * along the bisector of the old and new normals. Keeps faces flat only
   * when `axis` is parallel to an edge of the face and `scale` is 1: use
   * `curve()`, which picks the axis.
   */
  turn?: { axis: Vec3; degrees: number };
}

export interface CurveOptions {
  /** World direction the tunnel turns towards (e.g. [0, 1, 0] to climb). */
  towards: Vec3;
  /** Total turn, spread evenly over the steps. */
  degrees: number;
  steps: number;
  /** Length of each step along its centre line. */
  length: number;
  color?: number;
}

/**
 * Small DSL for authoring cube-segment levels in code: start with a box,
 * then grow tunnels by extruding sides.
 */
export class LevelBuilder {
  readonly vertices: Vector3[] = [];
  readonly segments: SegmentData[] = [];
  private readonly lights: LightData[] = [];
  private readonly doors: DoorData[] = [];
  private readonly keys: KeyData[] = [];
  private readonly pickups: PickupData[] = [];
  private readonly targets: TargetData[] = [];
  private readonly robots: RobotData[] = [];
  private reactorData: ReactorData | null = null;
  private themeData: LevelTheme | undefined;

  addBox(center: Vec3, size: Vec3, color: number): number {
    const verts = BOX_SIGNS.map(([sx, sy, sz]) =>
      this.addVertex(
        new Vector3(center[0] + (sx * size[0]) / 2, center[1] + (sy * size[1]) / 2, center[2] + (sz * size[2]) / 2),
      ),
    );
    return this.addSegment(verts, color);
  }

  extrude(seg: number, side: number, opts: ExtrudeOptions): number {
    const parent = this.segments[seg];
    if (parent.children[side] !== -1) {
      throw new Error(`Segment ${seg} side ${side} is already connected`);
    }
    const sideVerts = SIDE_VERTS[side];
    const quad = sideVerts.map((lv) => this.vertices[parent.verts[lv]]);
    const faceCenter = quad.reduce((acc, v) => acc.add(v), new Vector3()).multiplyScalar(0.25);
    const normal = this.outwardNormal(seg, quad, faceCenter);
    const scale = opts.scale ?? 1;
    const shift = new Vector3(...(opts.shift ?? [0, 0, 0]));
    const rot = new Quaternion();
    const push = normal.clone();
    if (opts.turn) {
      const axis = new Vector3(...opts.turn.axis).normalize();
      rot.setFromAxisAngle(axis, (opts.turn.degrees * Math.PI) / 180);
      push.add(normal.clone().applyQuaternion(rot)).normalize();
    }

    const verts = new Array<number>(8);
    for (const lv of sideVerts) {
      const shared = parent.verts[lv];
      verts[partnerVertex(side, lv)] = shared;
      const p = this.vertices[shared]
        .clone()
        .sub(faceCenter)
        .applyQuaternion(rot)
        .multiplyScalar(scale)
        .add(faceCenter)
        .addScaledVector(push, opts.length)
        .add(shift);
      verts[lv] = this.addVertex(p);
    }
    const child = this.addSegment(verts, opts.color ?? parent.color);
    parent.children[side] = child;
    this.segments[child].children[OPPOSITE[side]] = seg;
    return child;
  }

  /** Chain several extrusions along the same side. Returns the last segment. */
  tunnel(seg: number, side: number, steps: ExtrudeOptions[]): number {
    return steps.reduce((s, opts) => this.extrude(s, side, opts), seg);
  }

  /**
   * A bending tunnel: `steps` extrusions along `side`, each turning by an
   * equal share of `degrees` towards `towards`. The turn axis is the face
   * edge most perpendicular to `towards`, so every face stays flat even on
   * a sheared grid. Returns the new segments, first to last.
   */
  curve(seg: number, side: number, opts: CurveOptions): number[] {
    const quad = SIDE_VERTS[side].map((lv) => this.vertices[this.segments[seg].verts[lv]]);
    const faceCenter = quad.reduce((acc, v) => acc.add(v), new Vector3()).multiplyScalar(0.25);
    const normal = this.outwardNormal(seg, quad, faceCenter);
    const towards = new Vector3(...opts.towards).normalize();
    const edges = [new Vector3().subVectors(quad[1], quad[0]), new Vector3().subVectors(quad[3], quad[0])].map((e) =>
      e.normalize(),
    );
    const axis = Math.abs(edges[0].dot(towards)) < Math.abs(edges[1].dot(towards)) ? edges[0] : edges[1];
    // A positive rotation about `axis` swings the normal towards axis × normal.
    if (new Vector3().crossVectors(axis, normal).dot(towards) < 0) axis.negate();
    const turn = { axis: axis.toArray() as Vec3, degrees: opts.degrees / opts.steps };
    const out: number[] = [];
    let s = seg;
    for (let i = 0; i < opts.steps; i++) {
      s = this.extrude(s, side, { length: opts.length, turn, color: opts.color });
      out.push(s);
    }
    return out;
  }

  addLight(seg: number, color: number, intensity = 40, distance = 30, offset: Vec3 = [0, 0, 0]): void {
    const c = this.center(seg);
    this.lights.push({
      position: [c.x + offset[0], c.y + offset[1], c.z + offset[2]],
      color,
      intensity,
      distance,
    });
  }

  /** Places a door in an existing portal. */
  door(seg: number, side: number, key: KeyColor | null = null): void {
    if (this.segments[seg].children[side] < 0) {
      throw new Error(`Segment ${seg} side ${side} is a wall, not a portal`);
    }
    const child = this.segments[seg].children[side];
    const taken = this.doors.some(
      (d) => (d.segment === seg && d.side === side) || (d.segment === child && d.side === OPPOSITE[side]),
    );
    if (taken) throw new Error(`Portal ${seg}:${side} already has a door`);
    this.doors.push({ segment: seg, side, key });
  }

  /** Places a powerup at the segment centre (plus offset). */
  pickup(seg: number, kind: PickupKind, offset: Vec3 = [0, 0, 0]): void {
    this.pickups.push({ kind, segment: seg, position: this.at(seg, offset) });
  }

  /** Places a practice target at the segment centre (plus offset). */
  target(seg: number, offset: Vec3 = [0, 0, 0]): void {
    this.targets.push({ segment: seg, position: this.at(seg, offset) });
  }

  /**
   * Places the reactor at the segment centre (plus offset), with shield
   * pylons at offsets from the reactor.
   */
  reactor(seg: number, offset: Vec3, pylons: (Vec3 | PylonPlacement)[], countdown: number): void {
    const p = this.at(seg, offset);
    this.reactorData = {
      segment: seg,
      position: p,
      countdown,
      pylons: pylons.map((o) =>
        Array.isArray(o)
          ? { segment: seg, position: [p[0] + o[0], p[1] + o[1], p[2] + o[2]] as Vec3 }
          : { segment: o.segment, position: this.at(o.segment, o.offset ?? [0, 0, 0]) },
      ),
    };
  }

  /** Optional fog and ambient colours for the level. */
  theme(theme: LevelTheme): void {
    this.themeData = { ...theme };
  }

  /**
   * Links two existing segments whose faces already coincide: `side` of `a`
   * must share its four vertices with the opposite side of `b`.
   */
  link(a: number, side: number, b: number): void {
    const sa = this.segments[a],
      sb = this.segments[b];
    if (sa.children[side] !== -1 || sb.children[OPPOSITE[side]] !== -1) {
      throw new Error(`Portal ${a}:${side} → ${b} is already connected`);
    }
    for (const lv of SIDE_VERTS[side]) {
      if (sa.verts[lv] !== sb.verts[partnerVertex(side, lv)]) {
        throw new Error(`Segments ${a} and ${b} do not share side ${side}`);
      }
    }
    sa.children[side] = b;
    sb.children[OPPOSITE[side]] = a;
  }

  /** Marks the door on `side` of `seg` as the level exit (adds the door). */
  exit(seg: number, side: number): void {
    this.door(seg, side);
    this.doors[this.doors.length - 1].exit = true;
  }

  /** Places a robot at the segment centre (plus offset). */
  robot(seg: number, type: RobotType, offset: Vec3 = [0, 0, 0]): void {
    this.robots.push({ type, segment: seg, position: this.at(seg, offset) });
  }

  /** Places a key pickup at the segment centre (plus offset). */
  key(seg: number, color: KeyColor, offset: Vec3 = [0, 0, 0]): void {
    this.keys.push({ color, segment: seg, position: this.at(seg, offset) });
  }

  private at(seg: number, offset: Vec3): Vec3 {
    const c = this.center(seg);
    return [c.x + offset[0], c.y + offset[1], c.z + offset[2]];
  }

  center(seg: number): Vector3 {
    return this.segments[seg].verts.reduce((acc, i) => acc.add(this.vertices[i]), new Vector3()).multiplyScalar(1 / 8);
  }

  build(name: string, startSeg: number, forward: Vec3): LevelData {
    const c = this.center(startSeg);
    return {
      name,
      vertices: this.vertices.map((v) => [v.x, v.y, v.z] as Vec3),
      segments: this.segments.map((s) => ({ ...s, verts: [...s.verts], children: [...s.children] })),
      playerStart: { segment: startSeg, position: [c.x, c.y, c.z], forward },
      lights: [...this.lights],
      doors: [...this.doors],
      keys: [...this.keys],
      pickups: [...this.pickups],
      targets: [...this.targets],
      robots: [...this.robots],
      reactor: this.reactorData,
      ...(this.themeData ? { theme: this.themeData } : {}),
    };
  }

  private outwardNormal(seg: number, quad: Vector3[], faceCenter: Vector3): Vector3 {
    const n = new Vector3().subVectors(quad[2], quad[0]).cross(new Vector3().subVectors(quad[3], quad[1])).normalize();
    if (n.dot(new Vector3().subVectors(faceCenter, this.center(seg))) < 0) n.negate();
    return n;
  }

  /** Adds a vertex; returns its index. */
  addVertex(v: Vector3): number {
    this.vertices.push(v);
    return this.vertices.length - 1;
  }

  /** Adds a segment from 8 vertex indices in the local layout of `types.ts`. */
  addSegment(verts: number[], color: number): number {
    this.segments.push({ verts, children: [-1, -1, -1, -1, -1, -1], color });
    return this.segments.length - 1;
  }
}
