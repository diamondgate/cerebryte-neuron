import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigError } from './config.js';
import { constantTimeEqual, operatorCheck, operatorToken, parseOperatorToken } from './operator.js';

/** Throwaway tokens, made for these tests alone. */
const BASE64URL = 'MARKER7f3aX'.padEnd(43, 'Qz_-');
const HEX = 'abcdef0123456789'.repeat(4);

const valid = [
  ['43 base64url characters', BASE64URL],
  ['512 base64url characters', 'A'.repeat(512)],
  ['64 hex digits', HEX],
  ['64 hex digits in uppercase', HEX.toUpperCase()],
] as const;

const invalid = [
  ['the empty string', ''],
  ['42 base64url characters', BASE64URL.slice(1)],
  ['513 base64url characters', 'A'.repeat(513)],
  ['63 hex digits', HEX.slice(1)],
  ['43 hex digits', HEX.slice(0, 43)],
  ['a space within it', `${BASE64URL.slice(0, 20)} ${BASE64URL.slice(20)}`],
  ['a leading space', ` ${BASE64URL}`],
  ['a trailing newline', `${BASE64URL}\n`],
  ['a tab within it', `${BASE64URL.slice(0, 20)}\t${BASE64URL.slice(20)}`],
  ['base64 padding', `${BASE64URL}=`],
  ['base64 rather than base64url', `${BASE64URL.slice(0, 40)}+/+/`],
  ['a non-ASCII letter', `${BASE64URL}é`],
  ['a Bearer prefix', `Bearer ${BASE64URL}`],
] as const;

const notText = [[null], [42], [{ toString: () => BASE64URL }]] as const;

afterEach(() => {
  vi.restoreAllMocks();
});

describe('parseOperatorToken', () => {
  it('gives no token when the deployment gives none', () => {
    expect(parseOperatorToken(undefined)).toBeUndefined();
  });

  it.each(valid)('takes %s', (_, token) => {
    expect(parseOperatorToken(token)).toBe(token);
  });

  it.each(invalid)('refuses %s, without quoting it', (_, token) => {
    expect(() => parseOperatorToken(token)).toThrow(ConfigError);
    try {
      parseOperatorToken(token);
    } catch (error) {
      const { message, stack = '' } = error as Error;
      for (const text of [message, stack]) {
        expect(text).not.toContain('MARKER');
        expect(text).not.toContain('abcdef');
        expect(text).not.toContain('AAAAAAAA');
      }
    }
  });

  it.each(notText)('refuses %o, which is not text', (v) => {
    expect(() => parseOperatorToken(v)).toThrow(ConfigError);
  });
});

describe('operatorToken', () => {
  it('gives no token, and none invalid, when the deployment gives none', () => {
    expect(operatorToken(undefined)).toStrictEqual({ token: undefined, invalid: false });
  });

  it.each(valid)('takes %s', (_, token) => {
    expect(operatorToken(token)).toStrictEqual({ token, invalid: false });
  });

  it.each([...invalid, ...notText.map(([v]) => [`${String(v)}, which is not text`, v] as const)])(
    'gives no token for %s, and says it was invalid, without throwing',
    (_, value) => {
      expect(operatorToken(value)).toStrictEqual({ token: undefined, invalid: true });
    },
  );
});

describe('constantTimeEqual', () => {
  const bytes = (...values: number[]) => Uint8Array.from(values);

  it('is true for the same bytes, and false for any one byte or bit that differs', () => {
    const a = new Uint8Array(32).map((_, i) => i * 7);
    expect(constantTimeEqual(a, a.slice())).toBe(true);
    for (let i = 0; i < a.length; i++) {
      for (const bit of [0x01, 0x80]) {
        const b = a.slice();
        b[i] = (b[i] ?? 0) ^ bit;
        expect(constantTimeEqual(a, b)).toBe(false);
      }
    }
  });

  it('is false for different lengths, a prefix included', () => {
    expect(constantTimeEqual(bytes(1, 2, 3), bytes(1, 2))).toBe(false);
    expect(constantTimeEqual(bytes(), bytes(0))).toBe(false);
  });

  it('is true for two empty arrays', () => {
    expect(constantTimeEqual(bytes(), bytes())).toBe(true);
  });
});

describe('operatorCheck', () => {
  const check = operatorCheck(BASE64URL);

  it('passes the token, presented as a Bearer token in any case', async () => {
    for (const scheme of ['Bearer', 'bearer', 'BEARER', 'bEaReR']) {
      expect(await check(`${scheme} ${BASE64URL}`)).toBe(true);
    }
    expect(await operatorCheck(HEX)(`Bearer ${HEX}`)).toBe(true);
  });

  it.each([
    ['no header', null],
    ['an empty header', ''],
    ['the scheme alone', 'Bearer'],
    ['the scheme and a space', 'Bearer '],
    ['the token without a scheme', BASE64URL],
    ['another scheme', `Basic ${btoa(`operator:${BASE64URL}`)}`],
    ['the token under another scheme', `Token ${BASE64URL}`],
    ['a scheme that only starts as Bearer', `Bearerx ${BASE64URL}`],
    ['two spaces', `Bearer  ${BASE64URL}`],
    ['a tab', `Bearer\t${BASE64URL}`],
    ['a trailing space', `Bearer ${BASE64URL} `],
    ['a space within the token', `Bearer ${BASE64URL.slice(0, 20)} ${BASE64URL.slice(20)}`],
    ['the token twice', `Bearer ${BASE64URL}, Bearer ${BASE64URL}`],
    ['the token in another case', `Bearer ${BASE64URL.toLowerCase()}`],
    ['the token less its last character', `Bearer ${BASE64URL.slice(0, -1)}`],
    ['the token and one more character', `Bearer ${BASE64URL}A`],
    ['the token with base64 padding', `Bearer ${BASE64URL}=`],
    ['a wrong token', `Bearer ${'B'.repeat(43)}`],
  ])('refuses %s', async (_, header) => {
    expect(await check(header)).toBe(false);
  });

  it('passes nothing without a token', async () => {
    const none = operatorCheck(undefined);
    for (const header of [null, '', 'Bearer ', `Bearer ${BASE64URL}`, 'Bearer undefined']) {
      expect(await none(header)).toBe(false);
    }
  });

  /** What each call of the digest hashed, as text. */
  const hashed = (digest: { mock: { calls: unknown[][] } }) =>
    digest.mock.calls.map(([, data]) => new TextDecoder().decode(data as Uint8Array));

  it('hashes the configured token once, and each presented token once', async () => {
    const digest = vi.spyOn(globalThis.crypto.subtle, 'digest');
    const once = operatorCheck(BASE64URL);
    expect(hashed(digest)).toStrictEqual([BASE64URL]);
    await once(`Bearer ${BASE64URL}`);
    await once(`Bearer ${'B'.repeat(43)}`);
    expect(hashed(digest)).toStrictEqual([BASE64URL, BASE64URL, 'B'.repeat(43)]);
  });

  const malformed = [
    ['no header', null],
    ['an empty header', ''],
    ['a 10 KB header', `Bearer ${'A'.repeat(10 * 1024)}`],
    ['a token of 513 characters', `Bearer ${'A'.repeat(513)}`],
    ['another scheme', `Basic ${BASE64URL}`],
    ['no token', 'Bearer '],
    ['two spaces', `Bearer  ${BASE64URL}`],
    ['a space within the token', `Bearer ${BASE64URL.slice(0, 20)} ${BASE64URL.slice(20)}`],
  ] as const;

  it.each(malformed)(
    'refuses %s, hashing exactly once, a fixed stand-in and never the header',
    async (_, header) => {
      const once = operatorCheck(BASE64URL);
      const digest = vi.spyOn(globalThis.crypto.subtle, 'digest');
      expect(await once(header)).toBe(false);
      expect(digest).toHaveBeenCalledTimes(1);
      const [standIn = ''] = hashed(digest);
      expect(standIn.length).toBeLessThanOrEqual(512);
      expect(standIn).not.toContain(BASE64URL.slice(0, 11));
      // The stand-in is no token: it can never be configured, nor presented.
      expect(operatorToken(standIn)).toStrictEqual({ token: undefined, invalid: true });
      expect(await once(`Bearer ${standIn}`)).toBe(false);
    },
  );

  it('hashes the same stand-in for every malformed header', async () => {
    const once = operatorCheck(BASE64URL);
    const digest = vi.spyOn(globalThis.crypto.subtle, 'digest');
    for (const [, header] of malformed) await once(header);
    expect(new Set(hashed(digest)).size).toBe(1);
  });

  it.each([
    ...malformed,
    ['the token', `Bearer ${BASE64URL}`],
    ['a wrong token', 'Bearer x'],
  ] as const)(
    'without a token, hashes the stand-in once when it starts, then refuses %s hashing once',
    async (_, header) => {
      const digest = vi.spyOn(globalThis.crypto.subtle, 'digest');
      const none = operatorCheck(undefined);
      expect(digest).toHaveBeenCalledTimes(1);
      expect(await none(header)).toBe(false);
      expect(digest).toHaveBeenCalledTimes(2);
    },
  );

  it('refuses the stand-in itself without a token, though its digest matches', async () => {
    const digest = vi.spyOn(globalThis.crypto.subtle, 'digest');
    const none = operatorCheck(undefined);
    const [standIn = ''] = hashed(digest);
    expect(await none(null)).toBe(false);
    expect(await none(`Bearer ${standIn}`)).toBe(false);
  });

  it('passes a token of 512 characters', async () => {
    const longest = 'A'.repeat(512);
    expect(await operatorCheck(longest)(`Bearer ${longest}`)).toBe(true);
  });

  it.each([
    ['a token', BASE64URL],
    ['no token', undefined],
  ])('refuses everything, without throwing, when a digest fails, with %s', async (_, token) => {
    vi.spyOn(globalThis.crypto.subtle, 'digest').mockRejectedValue(new Error('MARKER-7f3a'));
    const failing = operatorCheck(token);
    for (const header of [`Bearer ${BASE64URL}`, null, `Bearer ${'A'.repeat(10 * 1024)}`]) {
      expect(await failing(header)).toBe(false);
    }
  });

  it.each([...invalid, ['a value that is not text', 42 as never] as const])(
    'takes %s as no token, without throwing: it passes nothing, the value itself included',
    async (_, token) => {
      const ignored = operatorCheck(token);
      for (const header of [
        null,
        `Bearer ${token}`,
        `Bearer ${String(token).trim()}`,
        `Bearer ${BASE64URL}`,
        `Bearer ${HEX}`,
      ]) {
        expect(await ignored(header)).toBe(false);
      }
    },
  );

  it.each([
    ['too short', 'MARKER7f3a'],
    ['the empty string', ''],
    ['63 hex digits', HEX.slice(1)],
  ])(
    'with an invalid token, %s, hashes the stand-in as without a token, never the token',
    async (_, token) => {
      const none = vi.spyOn(globalThis.crypto.subtle, 'digest');
      await operatorCheck(undefined)(`Bearer ${BASE64URL}`);
      const expected = hashed(none);
      none.mockRestore();
      const digest = vi.spyOn(globalThis.crypto.subtle, 'digest');
      const ignored = operatorCheck(token);
      expect(digest).toHaveBeenCalledTimes(1);
      expect(await ignored(`Bearer ${BASE64URL}`)).toBe(false);
      expect(hashed(digest)).toStrictEqual(expected);
    },
  );
});
