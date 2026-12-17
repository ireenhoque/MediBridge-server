import { createApp } from './app.js';
import { createAuth } from './config/auth.js';
import { closeDatabase, connectDatabase } from './config/database.js';
import { env } from './config/env.js';

async function bootstrap(): Promise<void> {
  const { client, db } = await connectDatabase();
  const auth = createAuth(db, client);
  const app = createApp(auth, db);

  const server = app.listen(env.PORT, () => {
    console.log(`MediBridge server listening on port ${env.PORT}`);
  });

  const shutdown = async (signal: string) => {
    console.log(`Received ${signal}. Shutting down gracefully...`);
    server.close(async () => {
      await closeDatabase();
      process.exit(0);
    });
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

bootstrap().catch((error) => {
  console.error('Failed to start server:', error);
  process.exit(1);
});
