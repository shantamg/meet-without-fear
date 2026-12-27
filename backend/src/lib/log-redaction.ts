/**
 * Some errors quote the data they failed on: JSON.parse shows a snippet of its
 * input, Prisma validation prints the whole query, Zod repeats a rejected value
 * and Express repeats a path parameter it cannot decode (a URIError). Here that
 * data can be session content, so the message is replaced before it is logged.
 *
 * This covers the error it is given and nothing else: not its `cause`, not
 * errors nested in other arguments, not text a caller already put in a string.
 */
const CONTENT_QUOTING_ERRORS = new Set(['SyntaxError', 'PrismaClientValidationError', 'ZodError', 'URIError']);

/** Used when an error cannot be read, so it is unknown what its text holds. */
const UNREADABLE = '[log line withheld: unreadable error]';

/** True when `error`'s message may quote content. Throws if its name cannot be read. */
const mayQuoteContent = (error: unknown): boolean =>
  CONTENT_QUOTING_ERRORS.has((error as { name?: unknown } | null | undefined)?.name as string);

/** Remove `error`'s message from `text` (a log line or stack) if it may quote content. Never throws. */
export function redactErrorText(error: unknown, text: string): string {
  try {
    if (!mayQuoteContent(error)) return text;
    const { name, message } = error as { name: string; message?: unknown };
    if (message === undefined || message === '') return text;
    if (typeof message !== 'string') return UNREADABLE;
    return text.split(message).join(`[${name} message withheld]`);
  } catch {
    return UNREADABLE;
  }
}

/**
 * Names of the fields such an error carries besides its message, which can hold
 * the same data (Zod's `issues`, body-parser's `body`). Never throws.
 */
export function contentFieldsOf(error: unknown): string[] {
  try {
    return mayQuoteContent(error) ? Object.keys(error as object) : [];
  } catch {
    return [];
  }
}

/** `value` if it is one of the `known` labels. For values a model or a client filled in. */
export function knownLabel(value: unknown, known: readonly string[]): string {
  return known.includes(value as string) ? (value as string) : 'unrecognized';
}

/**
 * The length of a real string or array. Model output and unvalidated JSON are
 * only cast to a type, so a "string" may be an object whose `length` is text.
 * Never throws, and a number it returns is always a possible array length.
 */
export function safeCount(value: unknown): number | 'invalid' {
  try {
    if (typeof value !== 'string' && !Array.isArray(value)) return 'invalid';
    const length: unknown = value.length; // a proxy over an array can answer with anything
    return Number.isInteger(length) && (length as number) >= 0 && (length as number) <= 0xffffffff
      ? (length as number)
      : 'invalid';
  } catch {
    return 'invalid';
  }
}

const KNOWN_ERROR_CLASSES = [
  'Error', 'TypeError', 'RangeError', 'SyntaxError', 'AbortError', 'TimeoutError', 'AppError', 'ZodError',
  'PrismaClientKnownRequestError', 'PrismaClientUnknownRequestError', 'PrismaClientValidationError',
  'PrismaClientInitializationError', 'PrismaClientRustPanicError',
];

/** What to log in a plain field about an error whose text may quote data. Never throws. */
export function errorForLog(error: unknown): { errorClass: string; errorCode?: string } {
  try {
    const { name, code } = (error ?? {}) as { name?: unknown; code?: unknown };
    return {
      errorClass: knownLabel(name, KNOWN_ERROR_CLASSES),
      ...(typeof code === 'string' && /^P\d{4}$/.test(code) && { errorCode: code }), // Prisma's codes
    };
  } catch {
    return { errorClass: 'unrecognized' };
  }
}

/** False for a value that throws when put into a string. */
export function isPrintable(value: unknown): boolean {
  try {
    void `${value}`;
    return true;
  } catch {
    return false;
  }
}
