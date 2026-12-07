import { DoubleSide, MeshBasicMaterial, MeshStandardMaterial } from 'three';
import { applyWallDetail } from './WallDetail';
import { bakeWallTextures, styleLayer, WALL_STYLES, type WallTextureSet } from './WallTextures';

/**
 * Texture styles of the game's walls, floors and ceilings (ids from
 * WALL_STYLES; compare them on /texturelab.html). Only these are baked.
 */
export const WALL_TEXTURE_STYLES: readonly [string, string, string] = ['hammered-circuit', 'tread', 'perforated'];
/** Texture style of the door leaves. */
export const DOOR_TEXTURE_STYLE = 'hammered';
/** Array layer of DOOR_TEXTURE_STYLE, baked after the wall styles. */
const DOOR_LAYER = 3;
/** Texels per side of a texture tile. */
const WALL_TEXTURE_SIZE = 512;

let wallTextures: WallTextureSet | null = null;
/** Baked on first use and kept for the session (shared by every level). */
function gameWallTextures(): WallTextureSet {
  wallTextures ??= bakeWallTextures(
    WALL_TEXTURE_SIZE,
    [...WALL_TEXTURE_STYLES, DOOR_TEXTURE_STYLE].map((id) => WALL_STYLES[styleLayer(id)]),
  );
  return wallTextures;
}

/**
 * Single place where surface materials are created, so textures can be
 * introduced later without touching mesh-building code.
 */
const wallBase = () =>
  new MeshStandardMaterial({
    vertexColors: true,
    flatShading: true,
    roughness: 0.5,
    metalness: 0.45,
  });

/**
 * Level walls: vertex colours plus the procedural plate detail of
 * WallDetail.ts, fed by the attributes LevelMesh writes (wallUv, wallPanel,
 * wallAccent), and the texture layer of WALL_TEXTURE_STYLES. Geometry
 * without the attributes renders as plain panels.
 */
export function createWallMaterial(): MeshStandardMaterial {
  const t = gameWallTextures();
  return applyWallDetail(wallBase(), { map: t.map, glow: t.glow, layers: [0, 1, 2] });
}

/** Walls with the procedural detail but no texture layer (the look before textures). */
export function createUntexturedWallMaterial(): MeshStandardMaterial {
  return applyWallDetail(wallBase());
}

/**
 * Door leaves: vertex colours plus the DOOR_TEXTURE_STYLE layer, on faces
 * written with WallSink.bareFace (no plate detail: doors model their own).
 */
export function createDoorMaterial(): MeshStandardMaterial {
  const t = gameWallTextures();
  return applyWallDetail(
    new MeshStandardMaterial({
      vertexColors: true,
      flatShading: true,
      roughness: 0.4,
      metalness: 0.6,
    }),
    { map: t.map, glow: t.glow, layers: [DOOR_LAYER, DOOR_LAYER, DOOR_LAYER] },
  );
}

/** Unlit HDR material for LEDs; vertex colours > 1 feed the bloom pass. */
export function createLedMaterial(): MeshBasicMaterial {
  return new MeshBasicMaterial({ vertexColors: true, toneMapped: false, side: DoubleSide });
}
