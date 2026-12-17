import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Db } from 'mongodb';
import { createAuth, validatePasswordStrength, type AuthInstance } from '../config/auth.js';
import { closeDatabase, connectDatabase } from '../config/database.js';
import { env } from '../config/env.js';

export interface ResetAdminPasswordOptions {
  email?: string;
  newPassword: string;
  auth?: AuthInstance;
  db?: Db;
}

export interface ResetAdminPasswordResult {
  email: string;
  sessionsRevoked: boolean;
}

export async function resetAdminPassword(
  options: ResetAdminPasswordOptions,
): Promise<ResetAdminPasswordResult> {
  const email = (options.email ?? env.ADMIN_EMAIL ?? '').trim().toLowerCase();
  if (!email) {
    throw new Error('ADMIN_EMAIL must be configured to reset the admin password.');
  }

  const passwordError = validatePasswordStrength(options.newPassword);
  if (passwordError) {
    throw new Error(passwordError);
  }
  if (options.newPassword.length > 128) {
    throw new Error('Password must not exceed 128 characters.');
  }

  let db = options.db;
  let auth = options.auth;
  let managedConnection = false;

  if (!db || !auth) {
    const conn = await connectDatabase();
    db = conn.db;
    auth = createAuth(conn.db, conn.client);
    managedConnection = true;
  }

  try {
    const usersCollection = db.collection('user');
    const existing = await usersCollection.findOne({ email });

    if (!existing) {
      throw new Error(`Admin account not found for ${email}.`);
    }

    if (existing.role !== 'admin') {
      throw new Error(`Account ${email} does not have the admin role.`);
    }

    const userId = String(existing.id ?? existing._id);
    const ctx = await auth.$context;
    const hashedPassword = await ctx.password.hash(options.newPassword);

    const credentialAccount = await ctx.internalAdapter.findCredentialAccount(userId);
    if (credentialAccount) {
      await ctx.internalAdapter.updatePassword(userId, hashedPassword);
    } else {
      await ctx.internalAdapter.createAccount({
        userId,
        providerId: 'credential',
        accountId: userId,
        password: hashedPassword,
      });
    }

    await ctx.internalAdapter.deleteUserSessions(userId);

    return {
      email,
      sessionsRevoked: true,
    };
  } finally {
    if (managedConnection) {
      await closeDatabase().catch(() => undefined);
    }
  }
}

async function promptHidden(promptText: string): Promise<string> {
  if (!process.stdin.isTTY) {
    throw new Error('Interactive TTY terminal is required for hidden password entry.');
  }

  process.stdout.write(promptText);

  return new Promise<string>((resolve, reject) => {
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    let value = '';

    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');

    const cleanup = () => {
      stdin.removeListener('data', onData);
      stdin.setRawMode(Boolean(wasRaw));
      stdin.pause();
    };

    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\u0003') {
          cleanup();
          process.stdout.write('\n');
          reject(new Error('Password entry cancelled.'));
          return;
        }
        if (ch === '\r' || ch === '\n') {
          cleanup();
          process.stdout.write('\n');
          resolve(value);
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          if (value.length > 0) {
            value = value.slice(0, -1);
          }
          continue;
        }
        value += ch;
      }
    };

    stdin.on('data', onData);
  });
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);

if (isDirectRun) {
  (async () => {
    const targetEmail = (env.ADMIN_EMAIL ?? '').trim().toLowerCase();
    if (!targetEmail) {
      throw new Error('ADMIN_EMAIL is not configured in server/.env.');
    }

    console.log(`Admin password reset target: ${targetEmail}`);
    const newPassword = await promptHidden('Enter new admin password: ');
    const confirmPassword = await promptHidden('Confirm new admin password: ');

    if (newPassword !== confirmPassword) {
      throw new Error('Passwords do not match.');
    }

    const result = await resetAdminPassword({ newPassword });
    console.log(
      `Admin password reset succeeded for ${result.email} (existing sessions revoked).`,
    );
    process.exit(0);
  })().catch((error) => {
    console.error(
      'Admin password reset failed:',
      error instanceof Error ? error.message : 'Unknown error',
    );
    process.exit(1);
  });
}
