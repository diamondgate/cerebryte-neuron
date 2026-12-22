/**
 * A thrown value's name, safe to log: an Error's `name` when it is a short token, else a fixed
 * word. Never its message or stack, which could carry what a request sent, and never throws, even
 * for an error whose `name` getter throws or returns something other than a short token.
 */
export function errorName(error: unknown): string {
  try {
    if (error instanceof Error) {
      const name: unknown = error.name;
      if (typeof name === 'string' && /^[A-Za-z_$][\w$]{0,63}$/.test(name)) return name;
      return 'Error';
    }
    return typeof error;
  } catch {
    return 'unknown';
  }
}
