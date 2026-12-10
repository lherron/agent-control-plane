import type { MobileImageType } from './mobile-image-input-store.js'

export function matchesMobileImageSignature(
  bytes: Uint8Array,
  contentType: MobileImageType
): boolean {
  const magic =
    contentType === 'image/png'
      ? [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
      : [0xff, 0xd8, 0xff]
  return magic.every((byte, index) => bytes[index] === byte)
}
