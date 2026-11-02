import { describe, expect, it } from 'vitest'
import {
  clearResumeCheckpoint,
  isStaleCheckpointError,
  multipartPartSize,
  parseResumeRecord,
  readResumeCheckpoint,
  resumePercent,
  resumeStorageKey,
  serializeResumeRecord,
  toResumeCheckpoint,
  uploadFingerprint,
  writeResumeCheckpoint,
  RESUME_MAX_AGE_MS,
  type CheckpointStore,
  type ResumeCheckpoint,
} from './uploadResume'

const NOW = 1_700_000_000_000

const file = {
  name: 'lecture.mp4',
  size: 10 * 1024 * 1024,
  lastModified: 1_690_000_000_000,
  type: 'video/mp4',
}

const checkpoint: ResumeCheckpoint = {
  name: 'uploads/videos/2026/11/2f1c4c0e-1b3f-4c45-9d1b-8c1f0a2b3c4d.mp4',
  uploadId: 'upload-1',
  fileSize: file.size,
  partSize: 1024 * 1024,
  doneParts: [
    { number: 1, etag: 'e1' },
    { number: 3, etag: 'e3' },
  ],
}

function memoryStore(): CheckpointStore {
  const entries = new Map<string, string>()
  return {
    getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => void entries.set(key, value),
    removeItem: (key) => void entries.delete(key),
  }
}

describe('uploadFingerprint', () => {
  it('is stable for the same file', () => {
    expect(uploadFingerprint(file)).toBe(uploadFingerprint({ ...file }))
  })

  it('changes with size, name, type and lastModified', () => {
    expect(uploadFingerprint(file, '')).not.toBe(uploadFingerprint({ ...file, size: 11 }, ''))
    expect(uploadFingerprint(file, '')).not.toBe(uploadFingerprint({ ...file, name: 'b.mp4' }, ''))
    expect(uploadFingerprint(file, '')).not.toBe(
      uploadFingerprint({ ...file, type: 'video/webm' }, ''),
    )
    expect(uploadFingerprint(file, '')).not.toBe(
      uploadFingerprint({ ...file, lastModified: 1 }, ''),
    )
  })

  it('keys separate accounts apart', () => {
    expect(uploadFingerprint(file, 'u1')).not.toBe(uploadFingerprint(file, 'u2'))
  })
})

describe('resumeStorageKey', () => {
  it('keeps image and video records apart', () => {
    const fingerprint = uploadFingerprint(file)
    expect(resumeStorageKey('image', fingerprint)).not.toBe(resumeStorageKey('video', fingerprint))
  })
})

describe('multipartPartSize', () => {
  it('uses the 1MB floor for small and invalid sizes', () => {
    expect(multipartPartSize(0)).toBe(1024 * 1024)
    expect(multipartPartSize(Number.NaN)).toBe(1024 * 1024)
    expect(multipartPartSize(100 * 1024 * 1024)).toBe(1024 * 1024)
  })

  it('grows so a 4GB file stays under 1000 parts', () => {
    const size = 4 * 1024 * 1024 * 1024
    const partSize = multipartPartSize(size)
    expect(partSize).toBe(5 * 1024 * 1024)
    expect(Math.ceil(size / partSize)).toBeLessThanOrEqual(1000)
  })
})

describe('toResumeCheckpoint', () => {
  it('keeps serializable fields and drops the File', () => {
    const result = toResumeCheckpoint({ ...checkpoint, file: { name: 'x' } })
    expect(result).toEqual(checkpoint)
    expect(result).not.toHaveProperty('file')
  })

  it('copies doneParts so later SDK mutations do not leak in', () => {
    const source = { ...checkpoint, doneParts: [...checkpoint.doneParts] }
    const result = toResumeCheckpoint(source)
    source.doneParts.push({ number: 9, etag: 'e9' })
    expect(result?.doneParts).toHaveLength(2)
  })

  it('rejects broken shapes', () => {
    expect(toResumeCheckpoint(null)).toBeNull()
    expect(toResumeCheckpoint({ ...checkpoint, uploadId: '' })).toBeNull()
    expect(toResumeCheckpoint({ ...checkpoint, fileSize: 0 })).toBeNull()
    expect(toResumeCheckpoint({ ...checkpoint, partSize: Number.POSITIVE_INFINITY })).toBeNull()
    expect(toResumeCheckpoint({ ...checkpoint, doneParts: 'nope' })).toBeNull()
    expect(toResumeCheckpoint({ ...checkpoint, doneParts: [{ number: 1 }] })).toBeNull()
  })
})

describe('parseResumeRecord', () => {
  it('round-trips a fresh record', () => {
    expect(parseResumeRecord(serializeResumeRecord(checkpoint, NOW), NOW)).toEqual(checkpoint)
  })

  it('drops records older than the max age', () => {
    const raw = serializeResumeRecord(checkpoint, NOW - RESUME_MAX_AGE_MS - 1)
    expect(parseResumeRecord(raw, NOW)).toBeNull()
  })

  it('tolerates a clock that moved backwards', () => {
    const raw = serializeResumeRecord(checkpoint, NOW + 60_000)
    expect(parseResumeRecord(raw, NOW)).toEqual(checkpoint)
  })

  it('rejects garbage', () => {
    expect(parseResumeRecord(null, NOW)).toBeNull()
    expect(parseResumeRecord('{', NOW)).toBeNull()
    expect(parseResumeRecord('[]', NOW)).toBeNull()
    expect(parseResumeRecord(JSON.stringify({ checkpoint }), NOW)).toBeNull()
    expect(parseResumeRecord(JSON.stringify({ checkpoint, savedAt: NOW }), NOW)).toEqual(checkpoint)
  })
})

describe('storage helpers', () => {
  it('writes, reads and clears a record', () => {
    const store = memoryStore()
    const key = 'devshare:upload:video:demo'

    expect(readResumeCheckpoint(store, key, NOW)).toBeNull()
    writeResumeCheckpoint(store, key, checkpoint, NOW)
    expect(readResumeCheckpoint(store, key, NOW)).toEqual(checkpoint)
    clearResumeCheckpoint(store, key)
    expect(readResumeCheckpoint(store, key, NOW)).toBeNull()
  })

  it('treats a missing or throwing store as empty', () => {
    expect(readResumeCheckpoint(null, 'k', NOW)).toBeNull()
    writeResumeCheckpoint(null, 'k', checkpoint, NOW)
    clearResumeCheckpoint(null, 'k')

    const broken: CheckpointStore = {
      getItem: () => {
        throw new Error('blocked')
      },
      setItem: () => {
        throw new Error('quota')
      },
      removeItem: () => {
        throw new Error('blocked')
      },
    }
    expect(readResumeCheckpoint(broken, 'k', NOW)).toBeNull()
    expect(() => writeResumeCheckpoint(broken, 'k', checkpoint, NOW)).not.toThrow()
    expect(() => clearResumeCheckpoint(broken, 'k')).not.toThrow()
  })
})

describe('resumePercent', () => {
  it('reports the finished fraction', () => {
    expect(resumePercent(checkpoint)).toBe(20)
  })

  it('caps at 99 so the final 100 still comes from the upload', () => {
    expect(
      resumePercent({
        ...checkpoint,
        doneParts: Array.from({ length: 10 }, (_, i) => ({ number: i + 1, etag: 'e' })),
      }),
    ).toBe(99)
  })

  it('falls back to 0 on nonsense sizes', () => {
    expect(resumePercent({ ...checkpoint, fileSize: 0 })).toBe(0)
  })
})

describe('isStaleCheckpointError', () => {
  it('recognises an OSS upload that no longer exists', () => {
    expect(isStaleCheckpointError({ name: 'abort' })).toBe(true)
    expect(isStaleCheckpointError({ code: 'NoSuchUpload' })).toBe(true)
    expect(isStaleCheckpointError({ code: 'InvalidPart' })).toBe(true)
    expect(isStaleCheckpointError({ code: 'InvalidPartOrder' })).toBe(true)
    expect(isStaleCheckpointError({ status: 404 })).toBe(true)
  })

  it('leaves real failures alone', () => {
    expect(isStaleCheckpointError(new Error('network down'))).toBe(false)
    expect(isStaleCheckpointError({ code: 'AccessDenied', status: 403 })).toBe(false)
    expect(isStaleCheckpointError(null)).toBe(false)
  })
})
