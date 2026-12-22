import { describe, expect, it } from 'vitest';
import pin from '../../../spec/engine/PIN.json' with { type: 'json' };
import core from '../package.json' with { type: 'json' };
import { ENGINE_COMMIT, VERSION } from './version.js';

describe('the compiled-in versions', () => {
  it("are core's package version", () => {
    expect(VERSION).toBe(core.version);
  });

  it('name the engine commit spec/engine/PIN.json pins (move ENGINE_COMMIT with the pin)', () => {
    expect(ENGINE_COMMIT).toBe(pin.commit);
  });
});
