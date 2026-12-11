import 'server-only'
import { randomUUID } from 'crypto'
import { getAdminStorage } from './admin'
import {
  formatStorageUploadFailure,
  isBucketMissingError,
  sanitizeBaseUrl,
  sanitizeEnvValue,
  sanitizeHeaderSecret,
} from './storage-helpers'

// ==============================================================================
// Resilient Storage Engine (Firebase Storage + Supabase Storage Fallback)
// Ensures menu item images and assets upload reliably without failing if
// Firebase Storage is not yet initialized or exceeds free tier quotas.
// ==============================================================================

const SUPABASE_BUCKET = 'menu-items'
const FIREBASE_MISSING_TTL_MS = 10 * 60 * 1000 // Skip missing bucket checks for 10 min

declare global {
  var __rp_firebaseBucketMissingAt: number | undefined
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

async function getSupabaseClient() {
  const supabaseUrl = sanitizeBaseUrl(process.env.NEXT_PUBLIC_SUPABASE_URL)
  const supabaseKey =
    sanitizeHeaderSecret(process.env.SUPABASE_SERVICE_ROLE_KEY) ||
    sanitizeHeaderSecret(process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY)

  if (!supabaseUrl || !supabaseKey) {
    return null
  }

  const { createClient } = await import('@supabase/supabase-js')
  return {
    supabase: createClient(supabaseUrl, supabaseKey),
    url: supabaseUrl,
    bucket: SUPABASE_BUCKET,
  }
}

/**
 * Upload to Supabase Storage as a resilient zero-quota-cost fallback.
 */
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
    .upload(cleanPath, data, { contentType, upsert: true })

  if (error) {
    throw new Error(`Supabase Storage upload error: ${error.message}`)
  }

  const { data: pubData } = client.supabase.storage
    .from(client.bucket)
    .getPublicUrl(cleanPath)
  return pubData.publicUrl
}

/**
 * Upload a file to Storage (Firebase Storage when provisioned, with resilient Supabase fallback).
 */
export async function uploadFile(
  path: string,
  data: Buffer,
  contentType: string
): Promise<string> {
  const cleanPath = path.replace(/^\/+/, '')
  let firebaseError: unknown = null

  // 1. Try Firebase Storage unless bucket was recently confirmed missing
  if (!isFirebaseBucketKnownMissing()) {
    try {
      const bucket = getStorageBucket()
      const file = bucket.file(cleanPath)
      const downloadToken = randomUUID()

      await file.save(data, {
        metadata: {
          contentType,
          metadata: {
            firebaseStorageDownloadTokens: downloadToken,
          },
        },
      })

      // Attempt public access for standard GCS ACLs if allowed
      await file.makePublic().catch(() => {})

      const encodedPath = encodeURIComponent(cleanPath)
      return `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/${encodedPath}?alt=media&token=${downloadToken}`
    } catch (error: unknown) {
      firebaseError = error
      if (isBucketMissingError(error)) {
        globalThis.__rp_firebaseBucketMissingAt = Date.now()
      }
      console.warn(
        'Firebase Storage unavailable or uninitialized. Falling back to Supabase Storage...',
        error instanceof Error ? error.message : error
      )
    }
  }

  // 2. Resilient fallback / primary active bucket in Supabase Storage
  try {
    const fallbackUrl = await uploadToSupabaseStorage(cleanPath, data, contentType)
    return fallbackUrl
  } catch (fallbackError: unknown) {
    console.error('All storage options failed:', { firebaseError, fallbackError })
    throw new Error(formatStorageUploadFailure(firebaseError, fallbackError))
  }
}

/**
 * Delete a file from Storage.
 */
export async function deleteFile(path: string): Promise<void> {
  const cleanPath = path.replace(/^\/+/, '')

  if (!isFirebaseBucketKnownMissing()) {
    try {
      const bucket = getStorageBucket()
      const file = bucket.file(cleanPath)
      await file.delete().catch(() => {})
    } catch (err) {
      console.warn('Firebase storage delete warning:', err)
    }
  }

  try {
    const client = await getSupabaseClient()
    if (client) {
      await client.supabase.storage.from(client.bucket).remove([cleanPath])
    }
  } catch (err) {
    console.warn('Supabase storage delete warning:', err)
  }
}

/**
 * Check if a file exists in Storage.
 */
export async function fileExists(path: string): Promise<boolean> {
  const cleanPath = path.replace(/^\/+/, '')

  if (!isFirebaseBucketKnownMissing()) {
    try {
      const bucket = getStorageBucket()
      const file = bucket.file(cleanPath)
      const [exists] = await file.exists()
      if (exists) return true
    } catch {
      // continue to Supabase check
    }
  }

  try {
    const client = await getSupabaseClient()
    if (client) {
      const lastSlash = cleanPath.lastIndexOf('/')
      const dir = lastSlash === -1 ? '' : cleanPath.slice(0, lastSlash)
      const filename = lastSlash === -1 ? cleanPath : cleanPath.slice(lastSlash + 1)
      const { data } = await client.supabase.storage
        .from(client.bucket)
        .list(dir, { search: filename })
      return Boolean(data?.some((item) => item.name === filename))
    }
  } catch {
    // continue
  }

  return false
}

/**
 * Get a public URL for a file.
 */
export function getPublicUrl(path: string): string {
  const cleanPath = path.replace(/^\/+/, '')
  const supabaseUrl = sanitizeBaseUrl(process.env.NEXT_PUBLIC_SUPABASE_URL)
  if (isFirebaseBucketKnownMissing() && supabaseUrl) {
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
      // fall back to Supabase signed URL
    }
  }

  try {
    const client = await getSupabaseClient()
    if (client) {
      const { data } = await client.supabase.storage
        .from(client.bucket)
        .createSignedUrl(cleanPath, expiresInMinutes * 60)
      if (data?.signedUrl) return data.signedUrl
    }
  } catch {
    // fall back to public URL
  }

  return getPublicUrl(path)
}
