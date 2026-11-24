import { describe, expect, it } from 'vitest';
import { compare } from '../../src/modules/automation/automation.service.js';

describe('automation condition compare (P2.6)', () => {
  it('supports every documented operator (symbolic and word forms)', () => {
    expect(compare(10, '>', 5)).toBe(true);
    expect(compare(10, '<', 20)).toBe(true);
    expect(compare(10, '>=', 10)).toBe(true);
    expect(compare(10, '<=', 10)).toBe(true);
    expect(compare(10, '==', 10)).toBe(true);
    expect(compare(10, '!=', 20)).toBe(true);

    expect(compare(10, 'gt', 5)).toBe(true);
    expect(compare(10, 'lt', 20)).toBe(true);
    expect(compare(10, 'gte', 10)).toBe(true);
    expect(compare(10, 'lte', 10)).toBe(true);
    expect(compare(10, 'eq', 10)).toBe(true);
    expect(compare(10, 'neq', 20)).toBe(true);
  });

  it('returns false for the negative cases', () => {
    expect(compare(10, '!=', 10)).toBe(false);
    expect(compare(10, 'neq', 10)).toBe(false);
    expect(compare(10, 'eq', 20)).toBe(false);
    expect(compare(10, '>', 20)).toBe(false);
    expect(compare(10, '<', 5)).toBe(false);
    expect(compare(10, '>=', 11)).toBe(false);
    expect(compare(10, '<=', 9)).toBe(false);
  });

  it('returns false for unknown operators', () => {
    expect(compare(10, '~=', 10)).toBe(false);
  });
});
