/**
 * Type definitions for Memo Private-First backend
 */

// ============================================================
// Environment Bindings
// ============================================================

export interface Env {
  R2: R2Bucket;

  // Google OAuth
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;

  // Apple Sign-In
  APPLE_SERVICES_ID?: string;
  IOS_BUNDLE_ID?: string;

  // Session
  SESSION_SECRET_CURRENT: string;
  SESSION_SECRET_PREVIOUS?: string;
  SESSION_TTL_DAYS?: string;

  // App config
  APP_DOMAIN?: string;
  IOS_APP_SCHEMA?: string;
}

// ============================================================
// Auth Types
// ============================================================

export interface User {
  id: string;
  email: string;
  name?: string;
  picture?: string;
}

export interface AuthResult {
  success: boolean;
  user?: User;
  error?: string;
}

export interface SessionPayload {
  userId: string;
  email: string;
  exp: number;
}

// ============================================================
// R2 Storage Structure
// ============================================================

/**
 * R2 key patterns:
 * {userId}/meta.json           - User metadata (email, createdAt)
 * {userId}/keys/dek.enc        - Wrapped DEK
 * {userId}/memos/{memoId}.enc  - Encrypted memo blob
 * {userId}/manifest.json       - Change tracking (memoId -> updatedAt)
 */

export interface UserMeta {
  email: string;
  createdAt: string;
  lastSyncAt?: string;
}

export interface SyncManifest {
  version: number;
  memos: Record<string, MemoManifestEntry>;
  lastUpdatedAt: string;
}

export interface MemoManifestEntry {
  updatedAt: number;  // Unix timestamp ms
  deleted: boolean;
}

// ============================================================
// API Types
// ============================================================

export interface EncryptedMemoPayload {
  id: string;
  updatedAt: number;  // Unix timestamp ms
  deleted: boolean;
  payload: {
    keyVersion: number;
    nonce: string;      // Base64
    ciphertext: string; // Base64
  };
}

export interface SyncChangesResponse {
  changes: Array<{
    id: string;
    updatedAt: number;
    deleted: boolean;
  }>;
  serverTime: number;
}

export interface BatchUploadRequest {
  memos: EncryptedMemoPayload[];
}

export interface BatchUploadResponse {
  uploaded: string[];
  failed: Array<{ id: string; error: string }>;
}

export interface WrappedKeyPayload {
  keyVersion: number;
  wrappedDEK: string;  // Base64
  createdAt: string;
}
