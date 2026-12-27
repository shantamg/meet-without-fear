import { Writable } from 'stream';
import { inspect } from 'util';
import winston from 'winston';
import { logger } from '../lib/logger';

/**
 * Record everything that would leave the process through `logger`.
 *
 * Two views are kept: the lines winston emits, and the raw non-error arguments
 * passed to each call. Winston drops a plain string second argument today, so
 * the emitted lines alone would miss `logger.info('label:', userText)`.
 */
export function captureLogs(): { text: () => Promise<string>; restore: () => void } {
  const captured: string[] = [];
  const transport = new winston.transports.Stream({
    stream: new Writable({
      write(chunk, _encoding, done) {
        captured.push(String(chunk));
        done();
      },
    }),
  });

  const silencedBefore = logger.transports.map((t) => [t, t.silent] as const);
  logger.transports.forEach((t) => { t.silent = true; });
  const loggerSilentBefore = logger.silent;
  logger.silent = false;
  logger.add(transport);

  const methods = ['error', 'warn', 'info', 'debug'] as const;
  const originals = methods.map((method) => [method, logger[method]] as const);
  for (const [method, original] of originals) {
    (logger as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => {
      // Error text is judged on the emitted line, where the logger may redact it.
      captured.push(...args.filter((arg) => !(arg as Error)?.stack).map((arg) => inspect(arg, { depth: 8 })));
      return (original as (...a: unknown[]) => unknown).apply(logger, args);
    };
  }

  return {
    text: async () => {
      await new Promise((resolve) => setImmediate(resolve));
      return captured.join('\n');
    },
    restore: () => {
      for (const [method, original] of originals) {
        (logger as unknown as Record<string, unknown>)[method] = original;
      }
      logger.remove(transport);
      logger.silent = loggerSilentBefore;
      silencedBefore.forEach(([t, silent]) => { t.silent = silent; });
    },
  };
}
