// Stands in for @sentry/node in tests (see moduleNameMapper in jest.config.js).
// lib/logger.ts calls Sentry only when SENTRY_DSN is set, which tests never do,
// but loading the real package takes about 150 ms in every suite.
export const captureException = (): string => '';
export const captureMessage = (): string => '';
