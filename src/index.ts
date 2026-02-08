/**
 * Memo Private-First Backend
 * E2EE sync via Cloudflare R2
 */

import { Hono } from 'hono';
import { cors } from 'hono/cors';
import type {
  Env,
  User,
  EncryptedMemoPayload,
  SyncManifest,
  SyncChangesResponse,
  BatchUploadRequest,
  BatchUploadResponse,
  WrappedKeyPayload,
} from './types';
import {
  authenticateRequest,
  handleGoogleAuth,
  handleAppleAuth,
} from './services/auth';

const app = new Hono<{ Bindings: Env; Variables: { user: User } }>();

// ============================================================
// Middleware
// ============================================================

// CORS for iOS app
app.use('*', cors({
  origin: '*',
  allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization'],
}));

// Auth middleware for protected routes
const authMiddleware = async (c: any, next: any) => {
  const result = await authenticateRequest(c.req.raw, c.env);
  if (!result.success || !result.user) {
    return c.json({ error: result.error || 'Unauthorized' }, 401);
  }
  c.set('user', result.user);
  await next();
};

// ============================================================
// Health Check
// ============================================================

app.get('/', (c) => {
  return c.json({
    name: 'memo-pf',
    version: '1.0.0',
    status: 'ok',
  });
});

// ============================================================
// Auth Routes
// ============================================================

app.post('/auth/google', async (c) => {
  return handleGoogleAuth(c.req.raw, c.env);
});

app.post('/auth/apple', async (c) => {
  return handleAppleAuth(c.req.raw, c.env);
});

// ============================================================
// User Keys Routes
// ============================================================

// Upload wrapped DEK
app.put('/api/user/keys', authMiddleware, async (c) => {
  const user = c.get('user');
  const body = await c.req.json<WrappedKeyPayload>();

  if (!body.wrappedDEK || !body.keyVersion) {
    return c.json({ error: 'Missing wrappedDEK or keyVersion' }, 400);
  }

  const keyPath = `${user.id}/keys/dek.enc`;
  await c.env.R2.put(keyPath, JSON.stringify(body), {
    httpMetadata: { contentType: 'application/json' },
  });

  return c.json({ success: true });
});

// Download wrapped DEK (for new device setup)
app.get('/api/user/keys', authMiddleware, async (c) => {
  const user = c.get('user');
  const keyPath = `${user.id}/keys/dek.enc`;

  const object = await c.env.R2.get(keyPath);
  if (!object) {
    return c.json({ error: 'No keys found' }, 404);
  }

  const payload = await object.json<WrappedKeyPayload>();
  return c.json(payload);
});

// ============================================================
// Memo Routes
// ============================================================

// Upload encrypted memo
app.put('/api/memos/:id', authMiddleware, async (c) => {
  const user = c.get('user');
  const memoId = c.req.param('id');
  const body = await c.req.json<EncryptedMemoPayload>();

  if (!body.payload) {
    return c.json({ error: 'Missing payload' }, 400);
  }

  const memoPath = `${user.id}/memos/${memoId}.enc`;
  await c.env.R2.put(memoPath, JSON.stringify(body), {
    httpMetadata: { contentType: 'application/json' },
  });

  // Update manifest
  await updateManifest(c.env.R2, user.id, memoId, body.updatedAt, body.deleted);

  return c.json({ success: true, id: memoId });
});

// Download encrypted memo
app.get('/api/memos/:id', authMiddleware, async (c) => {
  const user = c.get('user');
  const memoId = c.req.param('id');
  const memoPath = `${user.id}/memos/${memoId}.enc`;

  const object = await c.env.R2.get(memoPath);
  if (!object) {
    return c.json({ error: 'Memo not found' }, 404);
  }

  const payload = await object.json<EncryptedMemoPayload>();
  return c.json(payload);
});

// Delete memo (soft delete)
app.delete('/api/memos/:id', authMiddleware, async (c) => {
  const user = c.get('user');
  const memoId = c.req.param('id');

  // Mark as deleted in manifest
  await updateManifest(c.env.R2, user.id, memoId, Date.now(), true);

  // Optionally delete the actual file (or keep for recovery)
  // await c.env.R2.delete(`${user.id}/memos/${memoId}.enc`);

  return c.json({ success: true });
});

// ============================================================
// Sync Routes
// ============================================================

// Get changes since timestamp
app.get('/api/sync/changes', authMiddleware, async (c) => {
  const user = c.get('user');
  const since = parseInt(c.req.query('since') || '0');

  const manifest = await getManifest(c.env.R2, user.id);

  const changes = Object.entries(manifest.memos)
    .filter(([_, entry]) => entry.updatedAt > since)
    .map(([id, entry]) => ({
      id,
      updatedAt: entry.updatedAt,
      deleted: entry.deleted,
    }))
    .sort((a, b) => a.updatedAt - b.updatedAt);

  const response: SyncChangesResponse = {
    changes,
    serverTime: Date.now(),
  };

  return c.json(response);
});

// Batch upload memos
app.post('/api/sync/batch', authMiddleware, async (c) => {
  const user = c.get('user');
  const body = await c.req.json<BatchUploadRequest>();

  if (!body.memos || !Array.isArray(body.memos)) {
    return c.json({ error: 'Missing memos array' }, 400);
  }

  const uploaded: string[] = [];
  const failed: Array<{ id: string; error: string }> = [];

  for (const memo of body.memos.slice(0, 100)) { // Max 100 per batch
    try {
      const memoPath = `${user.id}/memos/${memo.id}.enc`;
      await c.env.R2.put(memoPath, JSON.stringify(memo), {
        httpMetadata: { contentType: 'application/json' },
      });
      uploaded.push(memo.id);
    } catch (error) {
      failed.push({ id: memo.id, error: String(error) });
    }
  }

  // Batch update manifest
  const manifest = await getManifest(c.env.R2, user.id);
  for (const memo of body.memos) {
    manifest.memos[memo.id] = {
      updatedAt: memo.updatedAt,
      deleted: memo.deleted,
    };
  }
  manifest.lastUpdatedAt = new Date().toISOString();
  await saveManifest(c.env.R2, user.id, manifest);

  const response: BatchUploadResponse = { uploaded, failed };
  return c.json(response);
});

// Batch download memos
app.get('/api/sync/download', authMiddleware, async (c) => {
  const user = c.get('user');
  const idsParam = c.req.query('ids');

  if (!idsParam) {
    return c.json({ error: 'Missing ids parameter' }, 400);
  }

  const ids = idsParam.split(',').slice(0, 100); // Max 100
  const memos: EncryptedMemoPayload[] = [];

  for (const id of ids) {
    const memoPath = `${user.id}/memos/${id}.enc`;
    const object = await c.env.R2.get(memoPath);
    if (object) {
      const memo = await object.json<EncryptedMemoPayload>();
      memos.push(memo);
    }
  }

  return c.json({ memos });
});

// ============================================================
// Manifest Helpers
// ============================================================

async function getManifest(r2: R2Bucket, userId: string): Promise<SyncManifest> {
  const manifestPath = `${userId}/manifest.json`;
  const object = await r2.get(manifestPath);

  if (object) {
    return object.json<SyncManifest>();
  }

  return {
    version: 1,
    memos: {},
    lastUpdatedAt: new Date().toISOString(),
  };
}

async function saveManifest(r2: R2Bucket, userId: string, manifest: SyncManifest): Promise<void> {
  const manifestPath = `${userId}/manifest.json`;
  await r2.put(manifestPath, JSON.stringify(manifest), {
    httpMetadata: { contentType: 'application/json' },
  });
}

async function updateManifest(
  r2: R2Bucket,
  userId: string,
  memoId: string,
  updatedAt: number,
  deleted: boolean
): Promise<void> {
  const manifest = await getManifest(r2, userId);
  manifest.memos[memoId] = { updatedAt, deleted };
  manifest.lastUpdatedAt = new Date().toISOString();
  await saveManifest(r2, userId, manifest);
}

// ============================================================
// Export
// ============================================================

export default app;
