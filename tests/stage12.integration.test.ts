import 'dotenv/config';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createAuth, type AuthInstance } from '../src/config/auth.js';
import { closeDatabase, connectDatabase } from '../src/config/database.js';
import { Department } from '../src/modules/departments/department.model.js';
import { DoctorProfile } from '../src/modules/doctors/doctor.model.js';
import {
  createImgbbGateway,
  ImageUploadServiceError,
  MAX_PROFILE_IMAGE_BYTES,
  type ImageUploadGateway,
} from '../src/modules/users/imgbb.service.js';
import { UserProfile } from '../src/modules/users/userProfile.model.js';
import { seedDepartments } from '../src/scripts/seedDepartments.js';

const REQUIRED_TEST_DB = 'medibridge_test';

function getSafeTestUri(): string {
  const uri = process.env.MONGODB_TEST_URI;
  if (!uri) throw new Error('MONGODB_TEST_URI is not set.');
  const parsed = new URL(uri);
  const dbName = parsed.pathname.replace(/^\//, '');
  if (dbName !== REQUIRED_TEST_DB) {
    throw new Error(`Refusing to run tests: expected "${REQUIRED_TEST_DB}", got "${dbName}".`);
  }
  return uri;
}

function extractCookieHeader(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');
}

// Valid minimal 12+ byte PNG magic header + payload
const VALID_PNG_BUFFER = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  0x49, 0x48, 0x44, 0x52,
]);

// Valid minimal 12+ byte JPEG magic header + payload
const VALID_JPEG_BUFFER = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);

describe('Stage 12 — ImageBB Profile Image Upload', () => {
  let server: Server | undefined;
  let baseUrl = '';
  let auth: AuthInstance;
  let db: Awaited<ReturnType<typeof connectDatabase>>['db'];

  let patient1Cookie = '';
  let patient2Cookie = '';
  let operatorCookie = '';

  let mockBehavior: 'success' | 'missing_key' | 'provider_error' | 'malformed' | 'http_url' = 'success';
  let uploadCounter = 0;

  const mockImageUploadGateway: ImageUploadGateway = {
    async uploadImage(input) {
      if (mockBehavior === 'missing_key') {
        throw new ImageUploadServiceError(
          'Profile image upload is currently unavailable because ImageBB is not configured.',
          503,
        );
      }
      if (mockBehavior === 'provider_error') {
        throw new ImageUploadServiceError(
          'Unable to upload image to ImageBB right now. Please try again.',
          502,
        );
      }
      if (mockBehavior === 'malformed') {
        throw new ImageUploadServiceError(
          'ImageBB returned an invalid upload response.',
          502,
        );
      }
      if (mockBehavior === 'http_url') {
        const httpGateway = createImgbbGateway({
          apiKey: 'test-imgbb-key',
          fetchFn: (async () =>
            new Response(
              JSON.stringify({
                success: true,
                data: { url: 'http://i.ibb.co/insecure/avatar.png' },
              }),
              { status: 200 },
            )) as typeof fetch,
        });
        return httpGateway.uploadImage(input);
      }

      uploadCounter += 1;
      return { url: `https://i.ibb.co/mock-hash-${uploadCounter}/avatar.png` };
    },
  };

  beforeAll(async () => {
    const uri = getSafeTestUri();
    const conn = await connectDatabase(uri);
    db = conn.db;

    for (const col of ['user', 'session', 'account', 'verification']) {
      await db.collection(col).deleteMany({});
    }
    await UserProfile.deleteMany({});
    await Department.deleteMany({});
    await DoctorProfile.deleteMany({});

    auth = createAuth(conn.db, conn.client);
    const app = createApp(auth, conn.db, { imageUploadGateway: mockImageUploadGateway });

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const address = server?.address();
        if (address && typeof address === 'object') {
          baseUrl = `http://127.0.0.1:${address.port}`;
        }
        resolve();
      });
    });

    await seedDepartments();

    const p1 = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Patient S12 One',
        email: 'p1_s12@medibridge.demo',
        password: 'PatientPassword1',
        role: 'patient',
      }),
    });
    patient1Cookie = extractCookieHeader(p1);

    await fetch(`${baseUrl}/api/users/profile`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: patient1Cookie },
      body: JSON.stringify({ phone: '+8801700000012', bio: 'No known allergies' }),
    });

    const p2 = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Patient S12 Two',
        email: 'p2_s12@medibridge.demo',
        password: 'PatientPassword1',
        role: 'patient',
      }),
    });
    patient2Cookie = extractCookieHeader(p2);

    const op = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Dr. S12 Specialist',
        email: 'op_s12@medibridge.demo',
        password: 'DoctorPassword1',
        role: 'operator',
      }),
    });
    operatorCookie = extractCookieHeader(op);

    await fetch(`${baseUrl}/api/doctors/me`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: operatorCookie },
      body: JSON.stringify({
        fullName: 'Dr. S12 Specialist',
        departmentSlug: 'cardiology',
        specialty: 'Cardiology',
        qualifications: 'MBBS, FCPS',
        experienceYears: 8,
        registrationNumber: 'BMDC-12001',
        consultationFee: 1200,
        location: 'Dhaka',
        clinicName: 'MediBridge Clinic',
        bio: 'Senior cardiologist.',
        languages: ['English'],
        consultationType: 'both',
      }),
    });
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await closeDatabase().catch(() => undefined);
  });

  it('Rejects unauthenticated uploads (401)', async () => {
    const res = await fetch(`${baseUrl}/api/users/profile-image`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png' },
      body: VALID_PNG_BUFFER,
    });
    expect(res.status).toBe(401);
  });

  it('Rejects unsupported MIME types, JSON URLs, empty bodies, and spoofed magic bytes (400)', async () => {
    const jsonUrlRes = await fetch(`${baseUrl}/api/users/profile-image`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: patient1Cookie },
      body: JSON.stringify({ imageUrl: 'https://evil.example.com/avatar.png' }),
    });
    expect(jsonUrlRes.status).toBe(400);

    const svgRes = await fetch(`${baseUrl}/api/users/profile-image`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/svg+xml', Cookie: patient1Cookie },
      body: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    });
    expect(svgRes.status).toBe(400);

    const emptyRes = await fetch(`${baseUrl}/api/users/profile-image`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png', Cookie: patient1Cookie },
      body: Buffer.alloc(0),
    });
    expect(emptyRes.status).toBe(400);

    const spoofedRes = await fetch(`${baseUrl}/api/users/profile-image`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png', Cookie: patient1Cookie },
      body: Buffer.from('not-actually-a-png-file-payload'),
    });
    expect(spoofedRes.status).toBe(400);
  });

  it('Rejects oversized image uploads (> 4 MB, below Vercel body limit) with 413', async () => {
    expect(MAX_PROFILE_IMAGE_BYTES).toBe(4 * 1024 * 1024);

    const oversized = Buffer.alloc(MAX_PROFILE_IMAGE_BYTES + 1024, 0x00);
    VALID_PNG_BUFFER.copy(oversized, 0);

    const res = await fetch(`${baseUrl}/api/users/profile-image`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png', Cookie: patient1Cookie },
      body: oversized,
    });
    expect(res.status).toBe(413);
    const json = (await res.json()) as { message: string };
    expect(json.message).toContain('4 MB');
  });

  it('Handles missing ImageBB API key (503) safely without leaking secrets', async () => {
    mockBehavior = 'missing_key';
    const res = await fetch(`${baseUrl}/api/users/profile-image`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png', Cookie: patient1Cookie },
      body: VALID_PNG_BUFFER,
    });
    expect(res.status).toBe(503);
    const text = await res.text();
    expect(text).not.toContain('IMGBB_API_KEY');
    mockBehavior = 'success';
  });

  it('Uploads valid image, persists URL on user and DoctorProfile, and preserves existing profile data & ownership', async () => {
    mockBehavior = 'success';

    // 1. Patient 1 uploads a PNG
    const p1Upload = await fetch(`${baseUrl}/api/users/profile-image`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png', Cookie: patient1Cookie },
      body: VALID_PNG_BUFFER,
    });
    expect(p1Upload.status).toBe(200);
    const p1Json = (await p1Upload.json()) as { success: boolean; data: { imageUrl: string } };
    expect(p1Json.success).toBe(true);
    expect(p1Json.data.imageUrl).toMatch(/^https:\/\/i\.ibb\.co\//);

    const p1Me = await fetch(`${baseUrl}/api/users/me`, {
      headers: { Cookie: patient1Cookie },
    });
    const p1MeJson = (await p1Me.json()) as {
      data: { name: string; phone: string; bio: string; image: string | null };
    };
    expect(p1MeJson.data.image).toBe(p1Json.data.imageUrl);
    expect(p1MeJson.data.name).toBe('Patient S12 One');
    expect(p1MeJson.data.phone).toBe('+8801700000012');
    expect(p1MeJson.data.bio).toBe('No known allergies');

    // Ownership isolation: Patient 2 still has no image
    const p2Me = await fetch(`${baseUrl}/api/users/me`, {
      headers: { Cookie: patient2Cookie },
    });
    const p2MeJson = (await p2Me.json()) as { data: { image: string | null } };
    expect(p2MeJson.data.image).toBeNull();

    // 2. Operator uploads a JPEG -> updates user.image AND DoctorProfile.profileImage
    const opUpload = await fetch(`${baseUrl}/api/users/profile-image`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/jpeg', Cookie: operatorCookie },
      body: VALID_JPEG_BUFFER,
    });
    expect(opUpload.status).toBe(200);
    const opJson = (await opUpload.json()) as { success: boolean; data: { imageUrl: string } };

    const docRes = await fetch(`${baseUrl}/api/doctors/me`, {
      headers: { Cookie: operatorCookie },
    });
    const docJson = (await docRes.json()) as {
      data: { fullName: string; specialty: string; consultationFee: number; profileImage?: string };
    };
    expect(docJson.data.profileImage).toBe(opJson.data.imageUrl);
    expect(docJson.data.fullName).toBe('Dr. S12 Specialist');
    expect(docJson.data.specialty).toBe('Cardiology');
    expect(docJson.data.consultationFee).toBe(1200);
  });

  it('Handles ImageBB provider errors and malformed responses (502) without overwriting existing image', async () => {
    const beforeMe = await fetch(`${baseUrl}/api/users/me`, {
      headers: { Cookie: patient1Cookie },
    });
    const beforeUrl = ((await beforeMe.json()) as { data: { image: string | null } }).data.image;
    expect(beforeUrl).toBeTruthy();

    for (const behavior of ['provider_error', 'malformed', 'http_url'] as const) {
      mockBehavior = behavior;
      const res = await fetch(`${baseUrl}/api/users/profile-image`, {
        method: 'POST',
        headers: { 'Content-Type': 'image/png', Cookie: patient1Cookie },
        body: VALID_PNG_BUFFER,
      });
      expect(res.status).toBe(502);
    }

    const afterMe = await fetch(`${baseUrl}/api/users/me`, {
      headers: { Cookie: patient1Cookie },
    });
    const afterUrl = ((await afterMe.json()) as { data: { image: string | null } }).data.image;
    expect(afterUrl).toBe(beforeUrl);

    mockBehavior = 'success';
  });

  it('Unit-tests createImgbbGateway for missing key, provider error, malformed response, and success', async () => {
    const missingGateway = createImgbbGateway({ apiKey: 'your-imgbb-api-key' });
    await expect(
      missingGateway.uploadImage({ buffer: VALID_PNG_BUFFER, mimeType: 'image/png' }),
    ).rejects.toMatchObject({ statusCode: 503 });

    const secretKey = 'super-secret-imgbb-key-123';

    const failGateway = createImgbbGateway({
      apiKey: secretKey,
      fetchFn: (async () =>
        new Response(JSON.stringify({ error: 'bad' }), { status: 500 })) as typeof fetch,
    });
    await expect(
      failGateway.uploadImage({ buffer: VALID_PNG_BUFFER, mimeType: 'image/png' }),
    ).rejects.toMatchObject({ statusCode: 502 });

    const maintenanceGateway = createImgbbGateway({
      apiKey: secretKey,
      fetchFn: (async () =>
        new Response(
          JSON.stringify({
            status_code: 400,
            error: { message: 'Imgbb is currently down for maintenance.', code: 100 },
          }),
          { status: 400 },
        )) as typeof fetch,
    });
    await expect(
      maintenanceGateway.uploadImage({ buffer: VALID_PNG_BUFFER, mimeType: 'image/png' }),
    ).rejects.toMatchObject({
      statusCode: 503,
      message: 'ImageBB is temporarily down for maintenance. Please try again later.',
    });

    const malformedGateway = createImgbbGateway({
      apiKey: secretKey,
      fetchFn: (async () =>
        new Response(JSON.stringify({ success: true, data: { url: 'not-a-url' } }), {
          status: 200,
        })) as typeof fetch,
    });
    await expect(
      malformedGateway.uploadImage({ buffer: VALID_PNG_BUFFER, mimeType: 'image/png' }),
    ).rejects.toMatchObject({ statusCode: 502 });

    const httpOnlyGateway = createImgbbGateway({
      apiKey: secretKey,
      fetchFn: (async () =>
        new Response(
          JSON.stringify({ success: true, data: { url: 'http://i.ibb.co/insecure/photo.png' } }),
          { status: 200 },
        )) as typeof fetch,
    });
    await expect(
      httpOnlyGateway.uploadImage({ buffer: VALID_PNG_BUFFER, mimeType: 'image/png' }),
    ).rejects.toMatchObject({ statusCode: 502 });

    const okGateway = createImgbbGateway({
      apiKey: secretKey,
      fetchFn: (async (_url, init) => {
        expect(_url).toBe('https://api.imgbb.com/1/upload');
        expect(init?.method).toBe('POST');
        return new Response(
          JSON.stringify({
            success: true,
            data: { url: 'https://i.ibb.co/real-mock/photo.png' },
          }),
          { status: 200 },
        );
      }) as typeof fetch,
    });
    const uploaded = await okGateway.uploadImage({
      buffer: VALID_PNG_BUFFER,
      mimeType: 'image/png',
    });
    expect(uploaded.url).toBe('https://i.ibb.co/real-mock/photo.png');
  });
});
