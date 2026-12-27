import 'dotenv/config';
import * as Sentry from '@sentry/node';
import { buildSentryOptions } from './lib/sentry-options';

Sentry.init(buildSentryOptions());

import { createServer } from 'http';
import app from './app';
import { logger } from './lib/logger';
import { prisma } from './lib/prisma';
import { attachRealtimeWebSocket } from './services/realtime-transcription';

// Fail fast: E2E_AUTH_BYPASS must never be enabled in production
if (process.env.E2E_AUTH_BYPASS === 'true' && process.env.NODE_ENV === 'production') {
  throw new Error(
    'FATAL: E2E_AUTH_BYPASS=true is set in a production environment. ' +
    'This disables all authentication and security controls. ' +
    'Remove E2E_AUTH_BYPASS from the production environment variables.'
  );
}

// Field encryption in production.
// During the pre-launch test phase we deliberately run without a key so that
// conversation content stays plaintext and can be inspected directly in the DB
// for prompt debugging. When FIELD_ENCRYPTION_KEY is unset the encryption
// middleware passes all fields through unchanged (see prisma-encryption-middleware.ts).
// Set REQUIRE_FIELD_ENCRYPTION=true to re-enable fail-fast enforcement before launch.
if (!process.env.FIELD_ENCRYPTION_KEY && process.env.NODE_ENV === 'production') {
  if (process.env.REQUIRE_FIELD_ENCRYPTION === 'true') {
    throw new Error(
      'FATAL: FIELD_ENCRYPTION_KEY is not set but REQUIRE_FIELD_ENCRYPTION=true. ' +
      'All sensitive fields (messages, empathy drafts, conversation summaries) would be stored as plaintext. ' +
      'Generate a key with: openssl rand -base64 32'
    );
  }
  console.warn(
    '[WARN] FIELD_ENCRYPTION_KEY is not set in production — sensitive fields ' +
    '(messages, empathy drafts, conversation summaries) are stored as PLAINTEXT. ' +
    'This is intentional for the test phase; set FIELD_ENCRYPTION_KEY (and optionally ' +
    'REQUIRE_FIELD_ENCRYPTION=true) before launch.'
  );
}

const PORT = process.env.PORT || 3000;

// Create HTTP server from Express app (required for WebSocket upgrade handling)
const server = createServer(app);

// Attach /realtime WebSocket endpoint for real-time transcription
attachRealtimeWebSocket(server);

server.listen(PORT, () => {
  logger.info(`Server running on port ${PORT}`);
});

function shutdown(signal: string) {
  logger.info(`${signal} received — shutting down gracefully`);
  server.close(async () => {
    logger.info('HTTP server closed');
    await prisma.$disconnect();
    await Sentry.close(2000);
    process.exit(0);
  });

  // Force exit after 10 s if connections don't drain
  setTimeout(() => {
    logger.warn('Graceful shutdown timed out — forcing exit');
    process.exit(1);
  }, 10_000);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
