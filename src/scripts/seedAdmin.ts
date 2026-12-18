import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Db } from 'mongodb';
import { createAuth, type AuthInstance } from '../config/auth.js';
import { closeDatabase, connectDatabase } from '../config/database.js';
import { env } from '../config/env.js';

export interface SeedAdminOptions {
  name?: string;
  email?: string;
  password?: string;
  auth?: AuthInstance;
  db?: Db;
}

export interface SeedAdminResult {
  status: 'created' | 'updated' | 'already_exists';
  email: string;
}

export async function seedAdmin(options: SeedAdminOptions = {}): Promise<SeedAdminResult> {
  const name = options.name ?? env.ADMIN_NAME;
  const email = (options.email ?? env.ADMIN_EMAIL ?? '').trim().toLowerCase();
  const password = options.password ?? env.ADMIN_PASSWORD;

  if (!email || !password) {
    throw new Error('ADMIN_EMAIL and ADMIN_PASSWORD must be configured to seed the admin.');
  }

  let db = options.db;
  let auth = options.auth;
  let mongoClient: import('mongodb').MongoClient | undefined;
  let managedConnection = false;
  let authInitialized = false;

  if (!db) {
    const conn = await connectDatabase();
    db = conn.db;
    mongoClient = conn.client;
    managedConnection = true;
  } else if (!auth) {
    throw new Error('AuthInstance must be provided when passing a custom Db.');
  }

  try {
    const usersCollection = db.collection('user');
    const existing = await usersCollection.findOne({ email });

    if (existing) {
      if (existing.role === 'admin') {
        return { status: 'already_exists', email };
      }

      await usersCollection.updateOne(
        { _id: existing._id },
        {
          $set: {
            role: 'admin',
            verificationStatus: 'none',
            emailVerified: true,
            updatedAt: new Date(),
          },
        },
      );
      return { status: 'updated', email };
    }

    if (!auth) {
      auth = createAuth(db, mongoClient);
    }
    await auth.$context;
    authInitialized = true;

    const created = await auth.api.signUpEmail({
      body: {
        name,
        email,
        password,
      },
    });

    if (!created || !created.user) {
      throw new Error('Better Auth did not return a created user.');
    }

    await usersCollection.updateOne(
      { email },
      {
        $set: {
          role: 'admin',
          verificationStatus: 'none',
          emailVerified: true,
          updatedAt: new Date(),
        },
      },
    );

    return { status: 'created', email };
  } finally {
    if (managedConnection) {
      if (authInitialized) {
        // Allow Better Auth's fire-and-forget MongoDB index setup to finish before closing the client
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 1500));
      }
      await closeDatabase();
    }
  }
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);

if (isDirectRun) {
  seedAdmin()
    .then((result) => {
      console.log(`Admin seed result [${result.status}] for ${result.email}`);
      process.exit(0);
    })
    .catch((error) => {
      console.error(
        'Admin seed failed:',
        error instanceof Error ? error.message : 'Unknown error',
      );
      process.exit(1);
    });
}
