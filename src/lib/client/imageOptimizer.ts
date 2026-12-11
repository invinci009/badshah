/**
 * Fast client-side image compression and resizing for menu dish photos.
 * Shrinks multi-megabyte camera photos (3-5MB) down to crisp ~50-110KB WebP
 * before sending over the network, dramatically accelerating uploads and
 * speeding up diner menu loads.
 */

export function computeTargetDimensions(
  width: number,
  height: number,
  maxDimension = 1200
): { width: number; height: number } {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return { width: maxDimension, height: maxDimension }
  }
  const longest = Math.max(width, height)
  if (longest <= maxDimension) {
    return { width: Math.round(width), height: Math.round(height) }
  }
  const scale = maxDimension / longest
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  }
}

function replaceFileExtension(name: string, newExt: string): string {
  const base = name.replace(/\.[^/.]+$/, '') || 'dish'
  return `${base}.${newExt}`
}

async function decodeImageDimensions(file: File): Promise<{
  source: CanvasImageSource
  width: number
  height: number
  cleanup: () => void
}> {
  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(file)
    return {
      source: bitmap,
      width: bitmap.width,
      height: bitmap.height,
      cleanup: () => bitmap.close?.(),
    }
  }

  const objectUrl = URL.createObjectURL(file)
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image()
      el.onload = () => resolve(el)
      el.onerror = () => reject(new Error('Image decode failed'))
      el.src = objectUrl
    })
    return {
      source: img,
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      cleanup: () => URL.revokeObjectURL(objectUrl),
    }
  } catch (err) {
    URL.revokeObjectURL(objectUrl)
    throw err
  }
}

function encodeCanvas(
  canvas: HTMLCanvasElement,
  mimeType: string,
  quality: number
): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mimeType, quality)
  })
}

export async function optimizeImageForUpload(
  file: File,
  options?: { maxDimension?: number; quality?: number; minBytesToCompress?: number }
): Promise<File> {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return file
  }

  const mime = file.type.toLowerCase()
  const maxDimension = options?.maxDimension ?? 1200
  const quality = options?.quality ?? 0.82
  const minBytes = options?.minBytesToCompress ?? 90 * 1024 // Skip already-tiny files (< 90KB)

  // Preserve vector graphics, animated GIFs, non-images, and already-tiny files
  if (
    !mime.startsWith('image/') ||
    mime === 'image/svg+xml' ||
    mime === 'image/gif' ||
    file.size <= minBytes
  ) {
    return file
  }

  let decoded: Awaited<ReturnType<typeof decodeImageDimensions>> | null = null
  try {
    decoded = await decodeImageDimensions(file)
    const { width, height } = computeTargetDimensions(
      decoded.width,
      decoded.height,
      maxDimension
    )

    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) return file

    ctx.imageSmoothingEnabled = true
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(decoded.source, 0, 0, width, height)

    let blob = await encodeCanvas(canvas, 'image/webp', quality)
    let targetMime = 'image/webp'
    let ext = 'webp'

    if (!blob || blob.type !== 'image/webp') {
      blob = await encodeCanvas(canvas, 'image/jpeg', 0.84)
      targetMime = 'image/jpeg'
      ext = 'jpg'
    }

    if (!blob || blob.size >= file.size) {
      return file
    }

    return new File([blob], replaceFileExtension(file.name, ext), {
      type: targetMime,
      lastModified: Date.now(),
    })
  } catch {
    return file
  } finally {
    decoded?.cleanup()
  }
}
