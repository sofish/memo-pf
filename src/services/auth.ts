/**
 * Authentication Service for Private-First Backend
 * Simplified from memo app - focuses on token verification
 */

import type { Env, User, AuthResult, SessionPayload } from '../types';

const GOOGLE_USERINFO_URL = 'https://www.googleapis.com/oauth2/v2/userinfo';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DEFAULT_SESSION_TTL_DAYS = 30;

function getSessionTtlMs(env: Env): number {
  const days = parseInt(env.SESSION_TTL_DAYS || String(DEFAULT_SESSION_TTL_DAYS));
  return days * 24 * 60 * 60 * 1000;
}

// ============================================================
// Session Token Management
// ============================================================

export async function createSessionToken(userId: string, email: string, env: Env): Promise<string> {
  if (!env.SESSION_SECRET_CURRENT) {
    throw new Error('SESSION_SECRET_CURRENT is not configured');
  }

  const payload: SessionPayload = {
    userId,
    email,
    exp: Date.now() + getSessionTtlMs(env),
  };

  const payloadStr = JSON.stringify(payload);
  const payloadBase64 = btoa(payloadStr);

  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(env.SESSION_SECRET_CURRENT),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );

  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(payloadBase64)
  );

  const signatureBase64 = btoa(String.fromCharCode(...new Uint8Array(signature)));
  return `${payloadBase64}.${signatureBase64}`;
}

async function verifySessionTokenWithSecret(token: string, secret: string): Promise<SessionPayload | null> {
  const parts = token.split('.');
  if (parts.length !== 2) return null;

  const [payloadBase64, signatureBase64] = parts;

  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify']
  );

  const signature = Uint8Array.from(atob(signatureBase64), c => c.charCodeAt(0));

  const valid = await crypto.subtle.verify(
    'HMAC',
    key,
    signature,
    new TextEncoder().encode(payloadBase64)
  );

  if (!valid) return null;

  try {
    const payload = JSON.parse(atob(payloadBase64)) as SessionPayload;
    if (payload.exp < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

export async function verifySessionToken(token: string, env: Env): Promise<SessionPayload | null> {
  if (!env.SESSION_SECRET_CURRENT) {
    console.error('[Auth] SESSION_SECRET_CURRENT is not configured');
    return null;
  }

  const currentPayload = await verifySessionTokenWithSecret(token, env.SESSION_SECRET_CURRENT);
  if (currentPayload) return currentPayload;

  if (env.SESSION_SECRET_PREVIOUS) {
    const previousPayload = await verifySessionTokenWithSecret(token, env.SESSION_SECRET_PREVIOUS);
    if (previousPayload) return previousPayload;
  }

  return null;
}

// ============================================================
// Request Authentication
// ============================================================

export async function authenticateRequest(request: Request, env: Env): Promise<AuthResult> {
  const authHeader = request.headers.get('Authorization');

  if (!authHeader?.startsWith('Bearer ')) {
    return { success: false, error: 'Missing authorization header' };
  }

  const token = authHeader.slice(7);

  try {
    const payload = await verifySessionToken(token, env);
    if (!payload) {
      return { success: false, error: 'Invalid token' };
    }

    // Load user from R2 meta (or just return from token)
    const user: User = {
      id: payload.userId,
      email: payload.email,
    };

    return { success: true, user };
  } catch (error) {
    console.error('[Auth] Token verification failed:', error);
    return { success: false, error: 'Token verification failed' };
  }
}

// ============================================================
// Google Auth (for iOS client)
// ============================================================

export async function handleGoogleAuth(request: Request, env: Env): Promise<Response> {
  try {
    const body = await request.json() as {
      code?: string;
      redirect_uri?: string;
      code_verifier?: string;
      // Alternative: direct access token
      access_token?: string;
    };

    let accessToken = body.access_token;

    // If code provided, exchange for access token
    if (!accessToken && body.code && body.redirect_uri) {
      const tokenResponse = await fetch(GOOGLE_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code: body.code,
          client_id: env.GOOGLE_CLIENT_ID,
          client_secret: env.GOOGLE_CLIENT_SECRET,
          redirect_uri: body.redirect_uri,
          ...(body.code_verifier && { code_verifier: body.code_verifier }),
          grant_type: 'authorization_code',
        }),
      });

      if (!tokenResponse.ok) {
        const errText = await tokenResponse.text();
        console.error('[GoogleAuth] Token exchange failed:', errText);
        return jsonError('Token exchange failed', 401);
      }

      const tokens = await tokenResponse.json() as { access_token: string };
      accessToken = tokens.access_token;
    }

    if (!accessToken) {
      return jsonError('Missing access_token or code', 400);
    }

    // Verify by fetching user info
    const userInfoResponse = await fetch(GOOGLE_USERINFO_URL, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    if (!userInfoResponse.ok) {
      return jsonError('Invalid token', 401);
    }

    const googleUser = await userInfoResponse.json() as {
      id: string;
      email: string;
      name?: string;
      picture?: string;
    };

    if (!googleUser.email) {
      return jsonError('Failed to get user email', 400);
    }

    // Generate stable userId from email
    const userId = await generateUserId(googleUser.email);

    // Ensure user exists in R2
    await ensureUserExists(env.R2, userId, googleUser.email);

    // Create session token
    const token = await createSessionToken(userId, googleUser.email, env);

    return new Response(JSON.stringify({
      token,
      user: {
        id: userId,
        email: googleUser.email,
        name: googleUser.name,
        picture: googleUser.picture,
      },
    }), {
      headers: { 'Content-Type': 'application/json' },
    });
  } catch (error) {
    console.error('[GoogleAuth] Error:', error);
    return jsonError('Authentication failed', 500);
  }
}

// ============================================================
// Apple Auth (for iOS client)
// ============================================================

interface AppleTokenPayload {
  iss: string;
  aud: string;
  exp: number;
  sub: string;
  email?: string;
}

interface AppleJWK {
  kty: string;
  kid: string;
  use: string;
  alg: string;
  n: string;
  e: string;
}

let appleKeysCache: { keys: AppleJWK[]; exp: number } | null = null;

async function getApplePublicKeys(): Promise<AppleJWK[]> {
  if (appleKeysCache && appleKeysCache.exp > Date.now()) {
    return appleKeysCache.keys;
  }

  const response = await fetch('https://appleid.apple.com/auth/keys');
  if (!response.ok) {
    throw new Error('Failed to fetch Apple public keys');
  }

  const data = await response.json() as { keys: AppleJWK[] };
  appleKeysCache = {
    keys: data.keys,
    exp: Date.now() + 24 * 60 * 60 * 1000,
  };

  return data.keys;
}

async function verifyAppleToken(token: string, env: Env): Promise<AppleTokenPayload | null> {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;

    const headerJson = atob(parts[0].replace(/-/g, '+').replace(/_/g, '/'));
    const header = JSON.parse(headerJson) as { kid: string };

    const keys = await getApplePublicKeys();
    const key = keys.find(k => k.kid === header.kid);

    if (!key) {
      console.error('[AppleAuth] Key not found for kid:', header.kid);
      return null;
    }

    // Import public key
    const cryptoKey = await crypto.subtle.importKey(
      'jwk',
      { kty: key.kty, n: key.n, e: key.e, alg: key.alg, use: key.use },
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify']
    );

    // Verify signature
    const signatureBase64 = parts[2].replace(/-/g, '+').replace(/_/g, '/');
    const signature = Uint8Array.from(atob(signatureBase64), c => c.charCodeAt(0));
    const signedData = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);

    const isValid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', cryptoKey, signature, signedData);
    if (!isValid) return null;

    // Parse payload
    const payloadJson = atob(parts[1].replace(/-/g, '+').replace(/_/g, '/'));
    const payload = JSON.parse(payloadJson) as AppleTokenPayload;

    // Verify issuer
    if (payload.iss !== 'https://appleid.apple.com') return null;

    // Verify audience
    const validAudiences = [env.IOS_BUNDLE_ID, env.APPLE_SERVICES_ID].filter(Boolean);
    if (!validAudiences.includes(payload.aud)) {
      console.error('[AppleAuth] Invalid audience:', payload.aud);
      return null;
    }

    // Verify expiration
    if (payload.exp * 1000 < Date.now()) return null;

    return payload;
  } catch (error) {
    console.error('[AppleAuth] Token verification error:', error);
    return null;
  }
}

export async function handleAppleAuth(request: Request, env: Env): Promise<Response> {
  try {
    const body = await request.json() as {
      identityToken: string;
      email?: string;
      name?: string;
    };

    if (!body.identityToken) {
      return jsonError('Missing identity token', 400);
    }

    const applePayload = await verifyAppleToken(body.identityToken, env);
    if (!applePayload) {
      return jsonError('Invalid Apple token', 401);
    }

    const email = applePayload.email || body.email;
    if (!email) {
      return jsonError('No email available', 400);
    }

    // Generate stable userId
    const userId = await generateUserId(email);

    // Ensure user exists in R2
    await ensureUserExists(env.R2, userId, email);

    // Create session token
    const token = await createSessionToken(userId, email, env);

    return new Response(JSON.stringify({
      token,
      user: {
        id: userId,
        email,
        name: body.name,
      },
    }), {
      headers: { 'Content-Type': 'application/json' },
    });
  } catch (error) {
    console.error('[AppleAuth] Error:', error);
    return jsonError('Authentication failed', 500);
  }
}

// ============================================================
// Helpers
// ============================================================

async function generateUserId(email: string): Promise<string> {
  // Generate stable UUID-like ID from email
  const data = new TextEncoder().encode(email.toLowerCase());
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = new Uint8Array(hashBuffer);

  // Format as UUID v5-like
  const hex = Array.from(hashArray.slice(0, 16))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');

  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

async function ensureUserExists(r2: R2Bucket, userId: string, email: string): Promise<void> {
  const metaKey = `${userId}/meta.json`;
  const existing = await r2.get(metaKey);

  if (!existing) {
    const meta = {
      email,
      createdAt: new Date().toISOString(),
    };
    await r2.put(metaKey, JSON.stringify(meta), {
      httpMetadata: { contentType: 'application/json' },
    });
  }
}

function jsonError(message: string, status: number): Response {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}
