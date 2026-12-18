import { env, isImgbbConfigured } from '../../config/env.js';

export const ALLOWED_IMAGE_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
] as const;

export type AllowedImageMimeType = (typeof ALLOWED_IMAGE_MIME_TYPES)[number];

// Vercel rejects request bodies above ~4.5 MB before they reach the function.
// Cap the image at 4 MiB (4,194,304 bytes) to leave headroom for request headers
// (and any multipart framing if the upload transport changes).
export const MAX_PROFILE_IMAGE_BYTES = 4 * 1024 * 1024; // 4 MB
export const MAX_PROFILE_IMAGE_SIZE_LABEL = '4 MB';
export const DEFAULT_IMGBB_TIMEOUT_MS = 15_000;

export class ImageUploadServiceError extends Error {
  public readonly statusCode: number;

  constructor(message: string, statusCode = 502) {
    super(message);
    this.statusCode = statusCode;
    this.name = 'ImageUploadServiceError';
  }
}

export interface ImageUploadGateway {
  uploadImage(input: {
    buffer: Buffer;
    mimeType: AllowedImageMimeType;
  }): Promise<{ url: string }>;
}

export interface ImgbbGatewayOptions {
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  apiKey?: string;
}

export function isAllowedImageMimeType(value: string): value is AllowedImageMimeType {
  return (ALLOWED_IMAGE_MIME_TYPES as readonly string[]).includes(value);
}

/**
 * Validates the magic bytes of the uploaded buffer against the declared MIME type
 * so spoofed Content-Type headers are rejected before contacting ImageBB.
 */
export function hasValidImageMagicBytes(
  buffer: Buffer,
  mimeType: AllowedImageMimeType,
): boolean {
  if (buffer.length < 12) return false;

  if (mimeType === 'image/jpeg') {
    return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }

  if (mimeType === 'image/png') {
    return (
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47 &&
      buffer[4] === 0x0d &&
      buffer[5] === 0x0a &&
      buffer[6] === 0x1a &&
      buffer[7] === 0x0a
    );
  }

  if (mimeType === 'image/webp') {
    return (
      buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }

  return false;
}

export function createImgbbGateway(options: ImgbbGatewayOptions = {}): ImageUploadGateway {
  const timeoutMs = options.timeoutMs ?? DEFAULT_IMGBB_TIMEOUT_MS;
  const fetchFn = options.fetchFn ?? fetch;

  return {
    async uploadImage({ buffer }) {
      const apiKey = options.apiKey ?? env.IMGBB_API_KEY;
      const configured = options.apiKey
        ? !options.apiKey.startsWith('your-')
        : isImgbbConfigured;

      if (!configured || !apiKey) {
        throw new ImageUploadServiceError(
          'Profile image upload is currently unavailable because ImageBB is not configured.',
          503,
        );
      }

      const formData = new FormData();
      formData.append('key', apiKey);
      formData.append('image', buffer.toString('base64'));

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const response = await fetchFn('https://api.imgbb.com/1/upload', {
          method: 'POST',
          body: formData,
          signal: controller.signal,
        });

        if (!response.ok) {
          let providerMsg = '';
          try {
            const errJson = (await response.json()) as { error?: { message?: unknown } };
            if (typeof errJson?.error?.message === 'string') {
              providerMsg = errJson.error.message.toLowerCase();
            }
          } catch {
            // Ignore non-JSON error body
          }
          if (providerMsg.includes('maintenance')) {
            throw new ImageUploadServiceError(
              'ImageBB is temporarily down for maintenance. Please try again later.',
              503,
            );
          }
          throw new ImageUploadServiceError(
            'Unable to upload image to ImageBB right now. Please try again.',
            502,
          );
        }

        let payload: unknown;
        try {
          payload = await response.json();
        } catch {
          throw new ImageUploadServiceError(
            'ImageBB returned an unreadable response.',
            502,
          );
        }

        if (!payload || typeof payload !== 'object') {
          throw new ImageUploadServiceError(
            'ImageBB returned a malformed response.',
            502,
          );
        }

        const record = payload as {
          success?: unknown;
          data?: { url?: unknown; display_url?: unknown };
        };

        const rawUrl =
          typeof record.data?.url === 'string'
            ? record.data.url
            : typeof record.data?.display_url === 'string'
              ? record.data.display_url
              : null;

        if (record.success !== true || !rawUrl) {
          throw new ImageUploadServiceError(
            'ImageBB returned an invalid upload response.',
            502,
          );
        }

        let parsedUrl: URL;
        try {
          parsedUrl = new URL(rawUrl);
        } catch {
          throw new ImageUploadServiceError(
            'ImageBB returned an invalid image URL.',
            502,
          );
        }

        if (parsedUrl.protocol !== 'https:') {
          throw new ImageUploadServiceError(
            'ImageBB returned an unsupported image URL protocol.',
            502,
          );
        }

        return { url: parsedUrl.toString() };
      } catch (err) {
        if (err instanceof ImageUploadServiceError) {
          throw err;
        }
        if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
          throw new ImageUploadServiceError(
            'Image upload timed out. Please try again shortly.',
            504,
          );
        }
        throw new ImageUploadServiceError(
          'Unable to upload image right now. Please try again.',
          502,
        );
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
