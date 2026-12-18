import { MongoClient, type Db } from 'mongodb';
import mongoose from 'mongoose';
import { env } from './env.js';

let mongoClient: MongoClient | null = null;
let mongoDb: Db | null = null;
let isConnected = false;
let connectPromise: Promise<DatabaseConnectionResult> | null = null;

export interface DatabaseConnectionResult {
  client: MongoClient;
  db: Db;
}

async function ensureUserCollectionIndexes(db: Db): Promise<void> {
  await db.collection('user').createIndexes([
    { key: { createdAt: -1, _id: -1 }, name: 'admin_user_createdAt_desc_id_desc' },
    { key: { role: 1, createdAt: -1, _id: -1 }, name: 'admin_user_role_createdAt_desc_id_desc' },
  ]);
}

async function performConnect(uriOverride?: string): Promise<DatabaseConnectionResult> {
  if (isConnected && mongoClient && mongoDb && mongoose.connection.readyState === 1) {
    return { client: mongoClient, db: mongoDb };
  }

  const uri = uriOverride ?? env.MONGODB_URI;
  if (!uri) {
    throw new Error('MONGODB_URI is required to connect to MongoDB.');
  }

  const parsedUri = new URL(uri);
  const dbName = parsedUri.pathname.replace(/^\//, '') || 'medibridge_app';

  try {
    if (!mongoClient) {
      mongoClient = new MongoClient(uri);
      await mongoClient.connect();
      mongoDb = mongoClient.db(dbName);
      await mongoDb.command({ ping: 1 });
      await ensureUserCollectionIndexes(mongoDb);
    }

    if (mongoose.connection.readyState !== 1) {
      await mongoose.connect(uri, { dbName });
    }

    isConnected = true;
    return { client: mongoClient, db: mongoDb! };
  } catch (error) {
    await closeDatabase().catch(() => undefined);
    throw error;
  }
}

/**
 * Connects both the native MongoDB driver (for Better Auth) and Mongoose (for domain models).
 * Reuses the module-level connection across calls (important for Vercel serverless invocations)
 * and deduplicates concurrent connection attempts.
 */
export async function connectDatabase(uriOverride?: string): Promise<DatabaseConnectionResult> {
  if (isConnected && mongoClient && mongoDb && mongoose.connection.readyState === 1) {
    return { client: mongoClient, db: mongoDb };
  }

  if (!connectPromise) {
    connectPromise = performConnect(uriOverride).finally(() => {
      connectPromise = null;
    });
  }

  return connectPromise;
}

export function getMongoClient(): MongoClient {
  if (!mongoClient) {
    throw new Error('MongoClient has not been initialized. Call connectDatabase() first.');
  }
  return mongoClient;
}

export function getMongoDb(): Db {
  if (!mongoDb) {
    throw new Error('MongoDB database has not been initialized. Call connectDatabase() first.');
  }
  return mongoDb;
}

export async function closeDatabase(): Promise<void> {
  isConnected = false;

  try {
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
  } finally {
    if (mongoClient) {
      const client = mongoClient;
      mongoClient = null;
      mongoDb = null;
      await client.close().catch(() => undefined);
    }
  }
}
