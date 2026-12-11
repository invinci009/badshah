import 'server-only'
import { randomUUID } from 'crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { getAdminStorage } from './admin'
import {
  formatStorageUploadFailure,
  isBucketMissingError,
  sanitizeBaseUrl,
  sanitizeEnvValue,
  sanitizeHeaderSecret,
} from './storage-helpers'

// ==============================================================================
// High-Speed Storage Engine (Supabase Storage Primary + Firebase Storage Fallback)
// Prioritizes active Supabase Storage (cached client singleton) to avoid
// multi-second cold-start GCS 404 failures, while supporting Firebase fallback
// (or primary when STORAGE_PRIMARY=firebase).
// ==============================================================================

const SUPABASE_BUCKET = 'menu-items'
const FIREBASE_MISSING_TTL_MS = 10 * 60 * 1000

interface CachedSupabaseClient {
  cacheKey: string
  supabase: SupabaseClient
  url: string
  bucket: string
}

declare global {
  var __rp_firebaseBucketMissingAt: number | undefined
  var __rp_supabaseStorageCache: CachedSupabaseClient | undefined
}

function isFirebasePrimaryConfigured(): boolean {
  return process.env.STORAGE_PRIMARY?.trim().toLowerCase() === 'firebase'
}

function isFirebaseBucketKnownMissing(): boolean {
  const missingAt = globalThis.__rp_firebaseBucketMissingAt
  if (!missingAt) return false
  if (Date.now() - missingAt < FIREBASE_MISSING_TTL_MS) return true
  globalThis.__rp_firebaseBucketMissingAt = undefined
  return false
}

function getStorageBucket() {
  const bucketName = sanitizeEnvValue(process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET)
  if (!bucketName) {
    throw new Error('NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET is not set.')
  }
  return getAdminStorage().bucket(bucketName)
}

async function getSupabaseClient(): Promise<CachedSupabaseClient | null> {
  const supabaseUrl = sanitizeBaseUrl(process.env.NEXT_PUBLIC_SUPABASE_URL)
  const supabaseKey =
    sanitizeHeaderSecret(process.env.SUPABASE_SERVICE_ROLE_KEY) ||
    sanitizeHeaderSecret(process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY)

  if (!supabaseUrl || !supabaseKey) {
    return null
  }

  const cacheKey = `${supabaseUrl}|${supabaseKey}`
  if (globalThis.__rp_supabaseStorageCache?.cacheKey === cacheKey) {
    return globalThis.__rp_supabaseStorageCache
  }

  const { createClient } = await import('@supabase/supabase-js')
  const cached: CachedSupabaseClient = {
    cacheKey,
    supabase: createClient(supabaseUrl, supabaseKey),
    url: supabaseUrl,
    bucket: SUPABASE_BUCKET,
  }
  globalThis.__rp_supabaseStorageCache = cached
  return cached
}

async function uploadToSupabaseStorage(
  cleanPath: string,
  data: Buffer,
  contentType: string
): Promise<string> {
  const client = await getSupabaseClient()
  if (!client) {
    throw new Error('Supabase storage credentials not configured')
  }

  const { error } = await client.supabase.storage
    .from(client.bucket)
    .upload(cleanPath, data, {
      contentType,
      upsert: true,
      cacheControl: '31536000',
    })

  if (error) {
    throw new Error(`Supabase Storage upload error: ${error.message}`)
  }

  const { data: pubData } = client.supabase.storage
    .from(client.bucket)
    .getPublicUrl(cleanPath)
  return pubData.publicUrl
}

async function uploadToFirebaseStorage(
  cleanPath: string,
  data: Buffer,
  contentType: string
): Promise<string> {
  if (isFirebaseBucketKnownMissing()) {
    throw new Error('Firebase Storage bucket not provisioned (cached 404)')
  }

  try {
    const bucket = getStorageBucket()
    const file = bucket.file(cleanPath)
    const downloadToken = randomUUID()

    await file.save(data, {
      resumable: false,
      metadata: {
        contentType,
        cacheControl: 'public, max-age=31536000',
        metadata: {
          firebaseStorageDownloadTokens: downloadToken,
        },
      },
    })

    await file.makePublic().catch(() => {})

    const encodedPath = encodeURIComponent(cleanPath)
    return `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/${encodedPath}?alt=media&token=${downloadToken}`
  } catch (error: unknown) {
    if (isBucketMissingError(error)) {
      globalThis.__rp_firebaseBucketMissingAt = Date.now()
    }
    throw error
  }
}

/**
 * Upload a file to Storage (Supabase primary for minimal latency, with Firebase fallback).
 */
export async function uploadFile(
  path: string,
  data: Buffer,
  contentType: string
): Promise<string> {
  const cleanPath = path.replace(/^\/+/, '')

  if (isFirebasePrimaryConfigured()) {
    try {
      return await uploadToFirebaseStorage(cleanPath, data, contentType)
    } catch (firebaseError: unknown) {
      try {
        return await uploadToSupabaseStorage(cleanPath, data, contentType)
      } catch (supabaseError: unknown) {
        console.error('All storage options failed:', { firebaseError, supabaseError })
        throw new Error(formatStorageUploadFailure(firebaseError, supabaseError))
      }
    }
  }

  // Fast path: upload directly to active Supabase Storage (skips dead GCS roundtrips)
  let supabaseError: unknown = null
  const supabaseClient = await getSupabaseClient()
  if (supabaseClient) {
    try {
      return await uploadToSupabaseStorage(cleanPath, data, contentType)
    } catch (err: unknown) {
      supabaseError = err
      console.warn('Supabase Storage upload failed, attempting Firebase fallback:', err)
    }
  }

  try {
    return await uploadToFirebaseStorage(cleanPath, data, contentType)
  } catch (firebaseError: unknown) {
    console.error('All storage options failed:', { firebaseError, supabaseError })
    throw new Error(
      formatStorageUploadFailure(
        firebaseError,
        supabaseError ?? new Error('Supabase storage credentials not configured')
      )
    )
  }
}

/**
 * Delete a file from Storage.
 */
export async function deleteFile(path: string): Promise<void> {
  const cleanPath = path.replace(/^\/+/, '')

  try {
    const client = await getSupabaseClient()
    if (client) {
      await client.supabase.storage.from(client.bucket).remove([cleanPath])
    }
  } catch (err) {
    console.warn('Supabase storage delete warning:', err)
  }

  if (isFirebasePrimaryConfigured() && !isFirebaseBucketKnownMissing()) {
    try {
      const bucket = getStorageBucket()
      const file = bucket.file(cleanPath)
      await file.delete().catch(() => {})
    } catch (err) {
      console.warn('Firebase storage delete warning:', err)
    }
  }
}

/**
 * Check if a file exists in Storage.
 */
export async function fileExists(path: string): Promise<boolean> {
  const cleanPath = path.replace(/^\/+/, '')

  try {
    const client = await getSupabaseClient()
    if (client) {
      const lastSlash = cleanPath.lastIndexOf('/')
      const dir = lastSlash === -1 ? '' : cleanPath.slice(0, lastSlash)
      const filename = lastSlash === -1 ? cleanPath : cleanPath.slice(lastSlash + 1)
      const { data } = await client.supabase.storage
        .from(client.bucket)
        .list(dir, { search: filename })
      if (data?.some((item) => item.name === filename)) return true
    }
  } catch {
    // fall through to Firebase check if configured
  }

  if (isFirebasePrimaryConfigured() && !isFirebaseBucketKnownMissing()) {
    try {
      const bucket = getStorageBucket()
      const file = bucket.file(cleanPath)
      const [exists] = await file.exists()
      return exists
    } catch {
      return false
    }
  }

  return false
}

/**
 * Get a public URL for a file.
 */
export function getPublicUrl(path: string): string {
  const cleanPath = path.replace(/^\/+/, '')
  const supabaseUrl = sanitizeBaseUrl(process.env.NEXT_PUBLIC_SUPABASE_URL)
  if (!isFirebasePrimaryConfigured() && supabaseUrl) {
    return `${supabaseUrl}/storage/v1/object/public/${SUPABASE_BUCKET}/${cleanPath}`
  }
  const bucketName =
    sanitizeEnvValue(process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET) || 'default'
  const encodedPath = encodeURIComponent(cleanPath)
  return `https://firebasestorage.googleapis.com/v0/b/${bucketName}/o/${encodedPath}?alt=media`
}

/**
 * Generate a signed URL for temporary access to a file.
 */
export async function getSignedUrl(path: string, expiresInMinutes = 60): Promise<string> {
  const cleanPath = path.replace(/^\/+/, '')

  if (!isFirebasePrimaryConfigured()) {
    try {
      const client = await getSupabaseClient()
      if (client) {
        const { data } = await client.supabase.storage
          .from(client.bucket)
          .createSignedUrl(cleanPath, expiresInMinutes * 60)
        if (data?.signedUrl) return data.signedUrl
      }
    } catch {
      // fall back below
    }
  }

  if (!isFirebaseBucketKnownMissing()) {
    try {
      const bucket = getStorageBucket()
      const file = bucket.file(cleanPath)
      const [url] = await file.getSignedUrl({
        action: 'read',
        expires: Date.now() + expiresInMinutes * 60 * 1000,
      })
      return url
    } catch {
      // fall back to public URL
    }
  }

  return getPublicUrl(path)
}
