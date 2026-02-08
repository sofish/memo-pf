# Memo Private-First API

> Phase 2: Cloudflare Workers + R2 Backend for E2EE Sync

---

## Overview

This API provides encrypted memo storage and sync using Cloudflare R2. All memo content is end-to-end encrypted on the client - the server only sees encrypted blobs and plaintext metadata (timestamps, deletion status).

**Base URL:** `https://memo-pf.sofish.workers.dev`

---

## Authentication

All protected endpoints require a Bearer token in the Authorization header:

```
Authorization: Bearer <session_token>
```

Session tokens are obtained via Google or Apple OAuth endpoints.

---

## Endpoints

### Health Check

```
GET /
```

**Response:**
```json
{
  "name": "memo-pf",
  "version": "1.0.0",
  "status": "ok"
}
```

---

## Auth Endpoints

### Google OAuth

```
POST /auth/google
```

Exchange Google OAuth credentials for a session token.

**Request Body:**
```json
{
  "access_token": "google_access_token"
}
```

Or with authorization code:
```json
{
  "code": "authorization_code",
  "redirect_uri": "your_redirect_uri",
  "code_verifier": "pkce_verifier"
}
```

**Response:**
```json
{
  "token": "session_token",
  "user": {
    "id": "user_uuid",
    "email": "user@example.com",
    "name": "User Name",
    "picture": "https://..."
  }
}
```

---

### Apple Sign In

```
POST /auth/apple
```

Verify Apple identity token and create session.

**Request Body:**
```json
{
  "identityToken": "apple_identity_token",
  "email": "user@example.com",
  "name": "User Name"
}
```

**Response:**
```json
{
  "token": "session_token",
  "user": {
    "id": "user_uuid",
    "email": "user@example.com",
    "name": "User Name"
  }
}
```

---

## Key Management

### Upload Wrapped DEK

```
PUT /api/user/keys
Authorization: Bearer <token>
```

Store the wrapped Data Encryption Key for cross-device sync.

**Request Body:**
```json
{
  "keyVersion": 1,
  "wrappedDEK": "base64_encoded_wrapped_dek",
  "createdAt": "2024-01-15T10:30:00Z"
}
```

**Response:**
```json
{
  "success": true
}
```

---

### Download Wrapped DEK

```
GET /api/user/keys
Authorization: Bearer <token>
```

Retrieve wrapped DEK for new device setup.

**Response:**
```json
{
  "keyVersion": 1,
  "wrappedDEK": "base64_encoded_wrapped_dek",
  "createdAt": "2024-01-15T10:30:00Z"
}
```

**Error (404):** No keys found for user.

---

## Memo CRUD

### Upload Encrypted Memo

```
PUT /api/memos/:id
Authorization: Bearer <token>
```

Upload an encrypted memo blob.

**Request Body:**
```json
{
  "id": "memo_uuid",
  "updatedAt": 1705312900000,
  "deleted": false,
  "payload": {
    "keyVersion": 1,
    "nonce": "base64_24_bytes",
    "ciphertext": "base64_encrypted_content"
  }
}
```

**Response:**
```json
{
  "success": true,
  "id": "memo_uuid"
}
```

---

### Download Encrypted Memo

```
GET /api/memos/:id
Authorization: Bearer <token>
```

**Response:**
```json
{
  "id": "memo_uuid",
  "updatedAt": 1705312900000,
  "deleted": false,
  "payload": {
    "keyVersion": 1,
    "nonce": "base64_24_bytes",
    "ciphertext": "base64_encrypted_content"
  }
}
```

**Error (404):** Memo not found.

---

### Delete Memo

```
DELETE /api/memos/:id
Authorization: Bearer <token>
```

Soft delete a memo (marks as deleted in manifest).

**Response:**
```json
{
  "success": true
}
```

---

## Sync Endpoints

### Get Changes

```
GET /api/sync/changes?since=<timestamp>
Authorization: Bearer <token>
```

Get list of memo IDs changed since the given timestamp.

**Query Parameters:**
- `since` - Unix timestamp in milliseconds (default: 0)

**Response:**
```json
{
  "changes": [
    {
      "id": "memo_abc",
      "updatedAt": 1705312900000,
      "deleted": false
    },
    {
      "id": "memo_xyz",
      "updatedAt": 1705312950000,
      "deleted": true
    }
  ],
  "serverTime": 1705313000000
}
```

---

### Batch Upload

```
POST /api/sync/batch
Authorization: Bearer <token>
```

Upload multiple encrypted memos in one request (max 100).

**Request Body:**
```json
{
  "memos": [
    {
      "id": "memo_1",
      "updatedAt": 1705312900000,
      "deleted": false,
      "payload": {
        "keyVersion": 1,
        "nonce": "base64...",
        "ciphertext": "base64..."
      }
    },
    {
      "id": "memo_2",
      "updatedAt": 1705312950000,
      "deleted": false,
      "payload": {
        "keyVersion": 1,
        "nonce": "base64...",
        "ciphertext": "base64..."
      }
    }
  ]
}
```

**Response:**
```json
{
  "uploaded": ["memo_1", "memo_2"],
  "failed": []
}
```

---

### Batch Download

```
GET /api/sync/download?ids=<comma_separated_ids>
Authorization: Bearer <token>
```

Download multiple encrypted memos (max 100).

**Query Parameters:**
- `ids` - Comma-separated memo IDs

**Response:**
```json
{
  "memos": [
    {
      "id": "memo_1",
      "updatedAt": 1705312900000,
      "deleted": false,
      "payload": {
        "keyVersion": 1,
        "nonce": "base64...",
        "ciphertext": "base64..."
      }
    }
  ]
}
```

---

## R2 Storage Structure

```
memo-private-first/
└── {user_id}/
    ├── meta.json              # User metadata
    ├── keys/
    │   └── dek.enc            # Wrapped DEK
    ├── memos/
    │   ├── {memo_id_1}.enc    # Encrypted memo
    │   ├── {memo_id_2}.enc
    │   └── ...
    └── manifest.json          # Sync manifest
```

### manifest.json

```json
{
  "version": 1,
  "memos": {
    "memo_id_1": {
      "updatedAt": 1705312900000,
      "deleted": false
    },
    "memo_id_2": {
      "updatedAt": 1705312950000,
      "deleted": true
    }
  },
  "lastUpdatedAt": "2024-01-15T10:30:00Z"
}
```

---

## Encrypted Payload Format

All memo content is encrypted using XChaCha20-Poly1305:

```json
{
  "keyVersion": 1,
  "nonce": "base64_encoded_24_bytes",
  "ciphertext": "base64_encoded_encrypted_content"
}
```

### Plaintext Content Structure (before encryption)

```json
{
  "text": "memo content",
  "pinned": false,
  "archived": false,
  "tags": ["work", "idea"],
  "tasks": [
    {
      "id": "task_uuid",
      "title": "Task title",
      "status": "todo",
      "scheduled_at": "2024-01-15T09:00:00Z",
      "due_at": null,
      "completed_at": null,
      "recurrence": null,
      "created_at": "2024-01-10T08:00:00Z",
      "updated_at": "2024-01-15T09:00:00Z"
    }
  ],
  "source": {
    "app": "ios",
    "device": "iPhone 15",
    "context": null
  },
  "created_at": "2024-01-10T08:00:00Z"
}
```

---

## Error Responses

All errors follow this format:

```json
{
  "error": "Error message"
}
```

| Status | Meaning |
|--------|---------|
| 400 | Bad Request - Invalid parameters |
| 401 | Unauthorized - Missing or invalid token |
| 404 | Not Found - Resource doesn't exist |
| 500 | Server Error |

---

## Sync Flow

### Initial Sync (New Device)

1. Authenticate with Google/Apple → get session token
2. `GET /api/user/keys` → download wrapped DEK
3. Unwrap DEK using KEK derived from userId
4. `GET /api/sync/changes?since=0` → get all memo IDs
5. `GET /api/sync/download?ids=...` → download encrypted memos
6. Decrypt each memo locally

### Incremental Sync

1. `GET /api/sync/changes?since=<lastSyncTime>` → get changed IDs
2. Download changed memos
3. Upload local changes via `POST /api/sync/batch`
4. Conflict resolution: Last-Write-Wins (compare updatedAt)

---

## Security

- **E2EE**: All memo content is encrypted client-side
- **Server sees**: memo count, sizes, timestamps, deletion status
- **Server cannot see**: memo text, tasks, tags, attachments
- **Key derivation**: `KEK = Argon2id(userId, SHA256(userId))`
- **Encryption**: XChaCha20-Poly1305 (libsodium)
