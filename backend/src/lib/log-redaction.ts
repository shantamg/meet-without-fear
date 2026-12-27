/**
 * Some errors quote the data they failed on: JSON.parse shows a snippet of its
 * input and Prisma validation prints the whole query. Here that data is session
 * content, so the message is replaced before it can be logged.
 */
const CONTENT_QUOTING_ERRORS = new Set(['SyntaxError', 'PrismaClientValidationError']);

/** Remove `error`'s message from `text` (a log line or stack) if it may quote content. */
export function redactErrorText(error: { name?: unknown; message?: unknown }, text: string): string {
  if (!CONTENT_QUOTING_ERRORS.has(String(error.name)) || !error.message) return text;
  return text.split(String(error.message)).join(`[${String(error.name)} message withheld]`);
}
