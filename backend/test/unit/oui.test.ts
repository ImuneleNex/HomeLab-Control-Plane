import { describe, expect, it } from 'vitest';
import { lookupVendor, normalizeMac } from '../../src/discovery/oui.js';

describe('MAC OUI lookup', () => {
  it('normalizes MAC formats', () => {
    expect(normalizeMac('B8:27:EB:00:11:22')).toBe('b827eb001122');
    expect(normalizeMac('b8-27-eb-00-11-22')).toBe('b827eb001122');
    expect(normalizeMac('b827eb001122')).toBe('b827eb001122');
    expect(normalizeMac('not-a-mac')).toBeNull();
  });

  it('resolves common vendors', () => {
    expect(lookupVendor('B8:27:EB:00:00:00')).toBe('Raspberry Pi');
    expect(lookupVendor('DC:A6:32:00:00:00')).toBe('Raspberry Pi');
    expect(lookupVendor('00:0C:29:00:00:00')).toBe('VMware');
    expect(lookupVendor('3C:5A:EF:00:00:00')).toBe('Ubiquiti');
    expect(lookupVendor('A8:97:0A:00:00:00')).toBe('Intel');
    expect(lookupVendor('F4:0F:24:00:00:00')).toBe('Apple');
  });

  it('falls back to Unknown', () => {
    expect(lookupVendor('AA:BB:CC:00:00:00')).toBe('Unknown');
    expect(lookupVendor('')).toBe('');
  });
});
