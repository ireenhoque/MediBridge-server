import mongoose from 'mongoose';
import { env } from './env';

/**
 * Connects to MongoDB Atlas using Mongoose.
 * Skips connection if MONGODB_URI is not configured in Stage 0 local check.
 */
export async function connectDatabase(): Promise<void> {
  if (!env.MONGODB_URI) {
    console.warn('MONGODB_URI is not set. Skipping database connection.');
    return;
  }

  await mongoose.connect(env.MONGODB_URI);
  console.log('Connected to MongoDB');
}
