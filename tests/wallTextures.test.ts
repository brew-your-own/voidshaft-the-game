import { ShaderLib } from 'three';
import { describe, expect, it } from 'vitest';
import { patchWallShader } from '../src/render/WallDetail';
import { bakeWallStyle, bakeWallTextures, fbm, styleLayer, valueNoise, WALL_STYLES } from '../src/render/WallTextures';

describe('wall texture noise', () => {
  it('wraps at the tile border', () => {
    for (const v of [0.1, 0.37, 0.8]) {
      expect(valueNoise(1e-9, v, 4, 64, 3)).toBeCloseTo(valueNoise(1 - 1e-9, v, 4, 64, 3), 5);
      expect(fbm(v, 1e-9, 3, 4, 9)).toBeCloseTo(fbm(v, 1 - 1e-9, 3, 4, 9), 5);
    }
  });
});

describe('bakeWallStyle', () => {
  const size = 32;
  it('leaves the flat layer neutral', () => {
    const { map, glow } = bakeWallStyle(WALL_STYLES[styleLayer('flat')], size);
    for (let i = 0; i < size * size; i++) {
      expect(map[i * 4]).toBe(128);
      expect(map[i * 4 + 1]).toBe(128);
      expect(map[i * 4 + 2]).toBe(128);
      expect(map[i * 4 + 3]).toBe(128);
      expect(glow[i]).toBe(0);
    }
  });

  it('gives only the circuit styles a glow mask', () => {
    for (const style of WALL_STYLES) {
      const { glow } = bakeWallStyle(style, 256); // glow lines are ~1 texel wide at 512
      expect(glow.some((g) => g > 0)).toBe(style.id.includes('circuit'));
    }
  });

  it('packs every style into one array layer each', () => {
    const set = bakeWallTextures(size);
    expect(set.map.image.depth).toBe(WALL_STYLES.length);
    expect(set.glow.image.depth).toBe(WALL_STYLES.length);
  });
});

describe('patchWallShader with textures', () => {
  it('fills every texture hook and perturbs the normal', () => {
    const shader = { vertexShader: ShaderLib.physical.vertexShader, fragmentShader: ShaderLib.physical.fragmentShader };
    patchWallShader(shader, true);
    const frag = shader.fragmentShader;
    expect(frag).toContain('uniform sampler2DArray uWallTex;');
    expect(frag).not.toMatch(/\/\*TEX_[A-Z]+\*\//);
    expect(frag.indexOf('normal = normalize(T *')).toBeGreaterThan(frag.indexOf('#include <normal_fragment_maps>'));
  });

  it('leaves the plain shader without texture code', () => {
    const shader = { vertexShader: ShaderLib.physical.vertexShader, fragmentShader: ShaderLib.physical.fragmentShader };
    patchWallShader(shader);
    expect(shader.fragmentShader).not.toContain('uWallTex');
  });
});
