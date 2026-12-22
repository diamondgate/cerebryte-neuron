import { describe, expect, it } from 'vitest';
import { errorName } from './error-name.js';

describe('errorName', () => {
  it("gives an Error's name", () => {
    expect(errorName(new TypeError('carries request bytes'))).toBe('TypeError');
  });

  it('gives the type of a thrown value that is not an Error', () => {
    expect(errorName('text')).toBe('string');
    expect(errorName(undefined)).toBe('undefined');
  });

  it('never throws, even when the name getter does', () => {
    const hostile = new Error('x');
    Object.defineProperty(hostile, 'name', {
      get() {
        throw new Error('boom');
      },
    });
    expect(errorName(hostile)).toBe('unknown');
  });

  it('never logs a name that is not a short token', () => {
    const named = (name: unknown) => Object.assign(new Error('x'), { name });
    expect(errorName(named('has space and request bytes'))).toBe('Error');
    expect(errorName(named('x'.repeat(65)))).toBe('Error');
    expect(errorName(named(42))).toBe('Error');
  });
});
