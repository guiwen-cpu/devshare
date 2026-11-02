// ============================================================================
// uploadResume.ts —— 大文件断点续传的本地记录
//
// ali-oss 的 multipartUpload 自带 checkpoint：把 uploadId 和已完成分片喂回去，
// 就能从断点接着传。但 checkpoint 里的 File 对象没法序列化，刷新页面后必须由用户
// 重新选中同一个文件。所以这里做三件事：
//   1. 用「上传类型 + 用户 + 文件指纹」给每个文件一个稳定的 localStorage 位置；
//   2. 只序列化能持久化的字段（File 由续传时重新选中）；
//   3. 读回来的东西一律校验，坏记录当没传过，别让脏数据把上传搞崩。
// ============================================================================

/// 与 File 形状兼容的最小子集：测试里不必构造真的 File
export interface UploadFileLike {
  name: string
  size: number
  lastModified: number
  type: string
}

/// 已上传分片的引用，形状与 OSS multipart 的 ETag 列表一致
export interface DonePart {
  number: number
  etag: string
}

/// checkpoint 里可以序列化的部分（不含 File）
export interface ResumeCheckpoint {
  name: string
  uploadId: string
  fileSize: number
  partSize: number
  doneParts: DonePart[]
}

/// localStorage 的极小子集，测试里用 Map 包一层即可
export interface CheckpointStore {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

/// 本地记录最多留 7 天：再久的话 OSS 上的 uploadId 与已完成分片多半已被
/// bucket 生命周期规则清掉，喂回去只会换来一次 NoSuchUpload
export const RESUME_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

/// SDK 默认 1MB 一片，4GB 文件就是 4096 片，doneParts 序列化后接近 200KB。
/// 按体积把分片数压到 1000 以内，本地记录更小、进度回调也更少。
const TARGET_MAX_PARTS = 1000
const MIN_PART_SIZE = 1024 * 1024

/// OSS 单对象的硬上限：分片数最多 10000
const OSS_MAX_PARTS = 10_000

const STORAGE_PREFIX = 'devshare:upload'

function isPositiveNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

function isDonePart(value: unknown): value is DonePart {
  if (!value || typeof value !== 'object') return false
  const part = value as { number?: unknown; etag?: unknown }
  return (
    typeof part.number === 'number' &&
    Number.isInteger(part.number) &&
    part.number >= 1 &&
    typeof part.etag === 'string' &&
    part.etag.length > 0
  )
}

/**
 * 文件指纹：同一个文件被再次选中时应得到同一个值。
 * owner 放在最前面，同一台机器上换账号登录时两边不会互相接上对方的半截文件。
 * lastModified 也参与计算，同名不同内容的文件才不会混在一起。
 */
export function uploadFingerprint(file: UploadFileLike, owner = ''): string {
  return [owner, file.type, file.size, file.lastModified, file.name].join('|')
}

/// 本地记录的键：图片与视频分开存，互不覆盖
export function resumeStorageKey(kind: 'image' | 'video', fingerprint: string): string {
  return `${STORAGE_PREFIX}:${kind}:${fingerprint}`
}

/// 分片大小：至少 1MB，并让分片数不超过 TARGET_MAX_PARTS（OSS 上限 10000，留足余量）
export function multipartPartSize(fileSize: number): number {
  if (!isPositiveNumber(fileSize)) return MIN_PART_SIZE
  const needed = Math.ceil(fileSize / TARGET_MAX_PARTS / MIN_PART_SIZE) * MIN_PART_SIZE
  return Math.max(MIN_PART_SIZE, needed)
}

/**
 * 把 SDK progress 回调里的 checkpoint 转成可持久化的记录。
 * 形状不对（缺 uploadId、分片列表坏掉……）一律返回 null——宁可从头传，也不写脏数据。
 */
export function toResumeCheckpoint(source: unknown): ResumeCheckpoint | null {
  if (!source || typeof source !== 'object') return null
  const value = source as {
    name?: unknown
    uploadId?: unknown
    fileSize?: unknown
    partSize?: unknown
    doneParts?: unknown
  }

  if (typeof value.name !== 'string' || value.name.length === 0) return null
  if (typeof value.uploadId !== 'string' || value.uploadId.length === 0) return null
  if (!isPositiveNumber(value.fileSize) || !isPositiveNumber(value.partSize)) return null
  if (!Array.isArray(value.doneParts) || value.doneParts.length > OSS_MAX_PARTS) return null
  if (!value.doneParts.every(isDonePart)) return null

  // 复制一份：SDK 会继续改动自己的 doneParts 数组，存下来的快照不能被牵连
  return {
    name: value.name,
    uploadId: value.uploadId,
    fileSize: value.fileSize,
    partSize: value.partSize,
    doneParts: value.doneParts.map((part) => ({ number: part.number, etag: part.etag })),
  }
}

/// 写进 localStorage 的格式：记录本身 + 写入时间（用来判断是否过期）
export function serializeResumeRecord(checkpoint: ResumeCheckpoint, now: number): string {
  return JSON.stringify({ checkpoint, savedAt: now })
}

/// 解析并校验一条记录；过期、损坏、形状不对都返回 null
export function parseResumeRecord(
  raw: string | null,
  now: number,
  maxAgeMs: number = RESUME_MAX_AGE_MS,
): ResumeCheckpoint | null {
  if (!raw) return null

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }

  if (!parsed || typeof parsed !== 'object') return null
  const { savedAt, checkpoint } = parsed as { savedAt?: unknown; checkpoint?: unknown }
  if (typeof savedAt !== 'number' || !Number.isFinite(savedAt)) return null
  // 时钟被调过（savedAt 在未来）时也放行，免得把还算新鲜的记录误判成过期
  if (now - savedAt > maxAgeMs) return null

  const valid = toResumeCheckpoint(checkpoint)
  if (!valid) return null
  return valid
}

/// 读取记录。store 为 null（SSR / 隐私模式禁用了本地存储）时直接当作没有
export function readResumeCheckpoint(
  store: CheckpointStore | null,
  storageKey: string,
  now: number,
  maxAgeMs: number = RESUME_MAX_AGE_MS,
): ResumeCheckpoint | null {
  if (!store) return null
  try {
    return parseResumeRecord(store.getItem(storageKey), now, maxAgeMs)
  } catch {
    return null
  }
}

/// 写记录。写不进去（配额满、隐私模式）就算了，续传是锦上添花，不能挡住上传本身
export function writeResumeCheckpoint(
  store: CheckpointStore | null,
  storageKey: string,
  checkpoint: ResumeCheckpoint,
  now: number,
): void {
  if (!store) return
  try {
    store.setItem(storageKey, serializeResumeRecord(checkpoint, now))
  } catch {
    /* localStorage 写满或不可用：放弃这一次续传能力 */
  }
}

export function clearResumeCheckpoint(store: CheckpointStore | null, storageKey: string): void {
  if (!store) return
  try {
    store.removeItem(storageKey)
  } catch {
    /* 同上 */
  }
}

/// 续传起点百分比：已完成分片数 / 总片数。封顶 99，收尾时再补 100
export function resumePercent(checkpoint: ResumeCheckpoint): number {
  const total = Math.ceil(checkpoint.fileSize / checkpoint.partSize)
  if (!isPositiveNumber(total)) return 0
  return Math.max(0, Math.min(99, Math.round((checkpoint.doneParts.length / total) * 100)))
}

/**
 * 续传是否已经失效：uploadId 被 OSS 回收、已完成分片被生命周期清掉，
 * 或者 SDK 把「分片 404」包成了 name 为 abort 的普通对象。
 * 命中这些信号就丢掉本地记录、从头传一次，而不是把错误抛给用户。
 */
export function isStaleCheckpointError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const { name, code, status } = error as { name?: unknown; code?: unknown; status?: unknown }
  if (name === 'abort') return true
  if (code === 'NoSuchUpload' || code === 'InvalidPart' || code === 'InvalidPartOrder') return true
  return status === 404
}
