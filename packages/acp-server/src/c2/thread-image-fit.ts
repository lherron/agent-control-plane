import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { MobileImageType, ThoughtImagePlan } from '../mobile-image-input-store.js'
import { ThreadRequestError } from './thread-records.js'

export const MAX_THOUGHT_IMAGE_BYTES = 512 * 1024
export type FittedThoughtImage = ThoughtImagePlan & { bytes: Buffer }

const MAX_SOURCE_PIXELS = 40_000_000
const run = promisify(execFile)
const fitOptions = [
  [2048, 90],
  [2048, 84],
  [1800, 86],
  [1600, 83],
  [1440, 78],
  [1280, 65],
  [1024, 60],
  // Even 1024px can exceed the byte limit for noisy square images.
  [896, 55],
  [640, 50],
] as const

async function sips(args: string[]) {
  try {
    const { stdout, stderr } = await run('/usr/bin/sips', args, {
      timeout: 5000,
      maxBuffer: 16 * 1024,
    })
    if (stderr.trim()) throw new ThreadRequestError('invalid_thought_image', 415)
    return stdout
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
      throw new ThreadRequestError('thought_image_processing_unavailable', 503)
    throw new ThreadRequestError('invalid_thought_image', 415)
  }
}

async function inspect(path: string, contentType: MobileImageType) {
  const result = await sips([
    '-g',
    'format',
    '-g',
    'pixelWidth',
    '-g',
    'pixelHeight',
    '-g',
    'orientation',
    path,
  ])
  const format = /^ {2}format: (\w+)$/m.exec(result)?.[1]
  const width = Number(/^ {2}pixelWidth: (\d+)$/m.exec(result)?.[1])
  const height = Number(/^ {2}pixelHeight: (\d+)$/m.exec(result)?.[1])
  const orientation = Number(/^ {2}orientation: (\d+)$/m.exec(result)?.[1])
  if (format !== contentType.slice('image/'.length) || !(width > 0 && height > 0))
    throw new ThreadRequestError('invalid_thought_image', 415)
  return orientation >= 5 && orientation <= 8 ? { width: height, height: width } : { width, height }
}

function describe(
  bytes: Buffer,
  contentType: MobileImageType,
  size: { width: number; height: number }
) {
  return {
    bytes,
    contentType,
    ...size,
    sizeBytes: bytes.length,
    checksum: createHash('sha256').update(bytes).digest('hex'),
  }
}

/** Validate a phone photo and describe it at its original size. */
export async function originalThoughtImage(
  bytes: Buffer,
  contentType: MobileImageType
): Promise<FittedThoughtImage> {
  const dir = await mkdtemp(join(tmpdir(), 'acp-thought-image-'))
  try {
    const source = join(dir, contentType === 'image/png' ? 'source.png' : 'source.jpg')
    await writeFile(source, bytes, { mode: 0o600 })
    const size = await inspect(source, contentType)
    if (size.width * size.height > MAX_SOURCE_PIXELS)
      throw new ThreadRequestError('thought_image_dimensions_too_large', 413)
    return describe(bytes, contentType, size)
  } finally {
    await rm(dir, { force: true, recursive: true })
  }
}

/** Shrink a stored original to at most 512 KiB for thread-list views. */
export async function fitThoughtImage(
  bytes: Buffer,
  contentType: MobileImageType
): Promise<FittedThoughtImage> {
  const dir = await mkdtemp(join(tmpdir(), 'acp-thought-image-'))
  try {
    const source = join(dir, contentType === 'image/png' ? 'source.png' : 'source.jpg')
    const output = join(dir, 'fitted.jpg')
    await writeFile(source, bytes, { mode: 0o600 })
    const size = await inspect(source, contentType)
    if (size.width * size.height > MAX_SOURCE_PIXELS)
      throw new ThreadRequestError('thought_image_dimensions_too_large', 413)
    const side = Math.max(size.width, size.height)
    for (const [maxSide, quality] of fitOptions) {
      await sips([
        ...(side > maxSide ? ['-Z', String(maxSide)] : []),
        '-s',
        'format',
        'jpeg',
        '-s',
        'formatOptions',
        String(quality),
        source,
        '--out',
        output,
      ])
      if (bytes.length <= MAX_THOUGHT_IMAGE_BYTES) return describe(bytes, contentType, size)
      const fitted = await readFile(output)
      if (fitted.length <= MAX_THOUGHT_IMAGE_BYTES)
        return describe(fitted, 'image/jpeg', await inspect(output, 'image/jpeg'))
    }
    throw new ThreadRequestError('thought_image_cannot_fit', 413)
  } finally {
    await rm(dir, { force: true, recursive: true })
  }
}
