import { DoubleSide, MeshBasicMaterial, MeshStandardMaterial } from 'three';
import { applyWallDetail } from './WallDetail';
import { bakeWallTextures, styleLayer, WALL_STYLES, type WallTextureSet } from './WallTextures';

/**
 * Texture styles of the game's walls, floors and ceilings (ids from
 * WALL_STYLES; compare them on /texturelab.html). Only these are baked.
 */
export const WALL_TEXTURE_STYLES: readonly [string, string, string] = ['hammered-circuit', 'tread', 'perforated'];
/** Texels per side of a texture tile. */
const WALL_TEXTURE_SIZE = 512;

let wallTextures: WallTextureSet | null = null;
/** Baked on first use and kept for the session (shared by every level). */
function gameWallTextures(): WallTextureSet {
  wallTextures ??= bakeWallTextures(
    WALL_TEXTURE_SIZE,
    WALL_TEXTURE_STYLES.map((id) => WALL_STYLES[styleLayer(id)]),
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

export function createDoorMaterial(): MeshStandardMaterial {
  return new MeshStandardMaterial({
    vertexColors: true,
    flatShading: true,
    roughness: 0.4,
    metalness: 0.6,
  });
}

/** Unlit HDR material for LEDs; vertex colours > 1 feed the bloom pass. */
export function createLedMaterial(): MeshBasicMaterial {
  return new MeshBasicMaterial({ vertexColors: true, toneMapped: false, side: DoubleSide });
}
