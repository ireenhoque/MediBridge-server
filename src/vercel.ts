import type { Application } from 'express';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createApp } from './app.js';
import { createAuth } from './config/auth.js';
import { connectDatabase } from './config/database.js';

let appPromise: Promise<Application> | null = null;

async function initializeApplication(): Promise<Application> {
  const { client, db } = await connectDatabase();
  const auth = createAuth(db, client);
  return createApp(auth, db);
}

/**
 * Lazily initializes and caches the Express application for warm serverless invocations.
 * Nothing connects to MongoDB or starts an HTTP listener at module import time.
 */
export function getVercelApp(): Promise<Application> {
  if (!appPromise) {
    appPromise = initializeApplication().catch((error) => {
      appPromise = null;
      throw error;
    });
  }
  return appPromise;
}

export function isVercelAppInitialized(): boolean {
  return appPromise !== null;
}

export function resetVercelAppCacheForTests(): void {
  appPromise = null;
}

export function createVercelHandler(options?: {
  getApp?: () => Promise<Application>;
}): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const getApp = options?.getApp ?? getVercelApp;
  return async (req, res) => {
    try {
      const app = await getApp();
      app(req as never, res as never);
    } catch (error) {
      console.error(
        'Serverless initialization failed:',
        error instanceof Error ? error.message : 'Unknown error',
      );
      if (!res.headersSent) {
        res.statusCode = 503;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            success: false,
            message: 'Service temporarily unavailable. Please try again shortly.',
          }),
        );
      }
    }
  };
}

export default createVercelHandler();
