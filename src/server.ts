import { createApp } from './app.js';
import { env } from './config/env.js';
import { logger } from './lib/logger.js';
import { prisma } from './lib/prisma.js';
import { startReminders } from './lib/reminders.js';
import { startReconciliation } from './modules/payments/payments.service.js';

async function main() {
  const app = createApp();

  const server = app.listen(env.PORT, () => {
    logger.info(`🚀 Link Local API listening on http://localhost:${env.PORT}${env.API_PREFIX}`);
    logger.info(`Payments: ${env.PAYMENTS_MODE}`);
  });
  startReconciliation();
  startReminders();

  const shutdown = async (signal: string) => {
    logger.info(`${signal} received, shutting down...`);
    server.close(async () => {
      await prisma.$disconnect();
      process.exit(0);
    });
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  logger.error({ err }, 'Failed to start server');
  process.exit(1);
});
