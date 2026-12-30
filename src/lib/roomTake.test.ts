import { expect, it } from 'vitest';
import { takeWav } from './roomTake';

it('retains float samples and rate across blocks without clipping', () => {
  const wav = takeWav([new Float32Array([0, -0.5]), new Float32Array([1.25])], 48000);
  const view = new DataView(wav);
  expect(view.getUint16(20, true)).toBe(3);
  expect(view.getUint32(24, true)).toBe(48000);
  expect(view.getUint32(40, true)).toBe(12);
  expect([...new Float32Array(wav, 44)]).toEqual([0, -0.5, 1.25]);
  expect(() => takeWav([], 48000)).toThrow();
});
