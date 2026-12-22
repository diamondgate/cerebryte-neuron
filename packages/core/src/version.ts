/** Neuron's version, as packages/core/package.json gives it. */
export const VERSION = '0.0.0';

/**
 * The engine commit Neuron's protocol code is written against: the commit spec/engine/PIN.json
 * pins. Compiled in, never read at run time; a test fails when the two differ, so move it with the
 * pin.
 */
export const ENGINE_COMMIT = '69fc033069dff4a870667037dc8b62e38f8c693e';
