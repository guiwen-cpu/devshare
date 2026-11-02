import {
  UPLOAD_CACHE_CONTROL,
  type ImageUploadConfig,
  type OssUploadSts,
  type VideoUploadConfig,
} from '@devshare/shared'
import { useApi } from '~/composables/useApi'
import { useAuthStore } from '~/stores/auth'
import {
  clearResumeCheckpoint,
  isStaleCheckpointError,
  multipartPartSize,
  readResumeCheckpoint,
  resumePercent,
  resumeStorageKey,
  toResumeCheckpoint,
  uploadFingerprint,
  writeResumeCheckpoint,
  type CheckpointStore,
  type ResumeCheckpoint,
} from '~/utils/uploadResume'
import { isAllowedVideoMime } from '~/utils/video'

/// 续传记录的落盘节流：4GB 文件也有上千个分片，逐片写 localStorage 反而拖慢上传
const CHECKPOINT_SAVE_INTERVAL_MS = 1500

/// 一次上传的续传上下文：本地记录的位置 + 上次留下的进度（可能没有）
interface ResumeTarget {
  storageKey: string
  checkpoint: ResumeCheckpoint | null
}

export function useUpload() {
  const api = useApi()
  const i18n = useI18n()
  const toast = useToast()

  /// 只有浏览器才有 localStorage；这些函数只在点击上传后调用，SSR 阶段碰不到
  function resumeStore(): CheckpointStore | null {
    return typeof localStorage === 'undefined' ? null : localStorage
  }

  /**
   * 按「上传类型 + 当前用户 + 文件指纹」定位一条本地续传记录。
   * 带上用户 id 是为了同一台机器上换账号登录时，两边不会互相接上对方的半截文件。
   */
  function prepareResume(kind: 'image' | 'video', file: File): ResumeTarget {
    const owner = String(useAuthStore().user?.id ?? '')
    const storageKey = resumeStorageKey(kind, uploadFingerprint(file, owner))
    return { storageKey, checkpoint: readResumeCheckpoint(resumeStore(), storageKey, Date.now()) }
  }

  /// 图片上传配置（登录即可读）：是否启用 / 体积上限 / 允许格式
  function fetchImageConfig(): Promise<ImageUploadConfig> {
    return api.get<ImageUploadConfig>('/uploads/image/config')
  }

  /// 视频上传配置（是否启用 / 体积上限 / 允许格式），仅管理员可读
  function fetchVideoConfig(): Promise<VideoUploadConfig> {
    return api.get<VideoUploadConfig>('/uploads/video/config')
  }

  /**
   * 浏览器直传 OSS：用 ali-oss SDK + 后端签发的 STS 临时凭证上传，
   * 文件体不经过 Node 与 nginx，所以上限只取决于 OSS 策略，不受 nginx client_max_body_size
   * 与 multer 内存缓冲限制；SDK 还会给出进度、失败重试，并在凭证快过期时自动续签。
   * 图片与视频走的是同一段逻辑，只有签凭证的接口不同。
   *
   * 断点续传：SDK 的 multipartUpload 接受 checkpoint（uploadId + 已完成分片），
   * 并在每传完一片时把它回填进 progress 回调。这里把这个 checkpoint 按文件指纹存进
   * localStorage，刷新 / 关页面后用户重新选中同一个文件，就能从断点接着传。
   */
  async function putToOss(
    target: ResumeTarget,
    stsEndpoint: string,
    sts: OssUploadSts,
    mimetype: string,
    file: File,
    onProgress?: (percent: number) => void,
  ): Promise<string> {
    // SDK 体积不小（min 版 gzip 后仍有 170KB+），只有真的上传时才用得上，
    // 动态 import 让它单独成 chunk，不进首屏
    const { default: OSS } = await import('ali-oss')

    const store = resumeStore()
    const { storageKey } = target
    // 对象名或体积对不上就不能续：分片号是按体积切的，接错文件会拼出一个坏对象
    const resume =
      target.checkpoint &&
      target.checkpoint.name === sts.key &&
      target.checkpoint.fileSize === file.size
        ? target.checkpoint
        : null
    if (target.checkpoint && !resume) clearResumeCheckpoint(store, storageKey)

    const client = new OSS({
      region: sts.region,
      bucket: sts.bucket,
      accessKeyId: sts.accessKeyId,
      accessKeySecret: sts.accessKeySecret,
      stsToken: sts.securityToken,
      // secure 默认是 false（SDK 会走 http），HTTPS 站点上会被浏览器当成混合内容拦掉，显式打开
      secure: true,
      // 凭证过期前 SDK 会自动调这里续签。必须带上第一次签发的 key：后端的会话策略只放行
      // 这一个对象，换成新 key 的话策略会指向别的对象，正在上传的分片会立刻签名失败。
      refreshSTSToken: async () => {
        const next = await api.post<OssUploadSts>(stsEndpoint, {
          mimetype,
          key: sts.key,
        })
        return {
          accessKeyId: next.accessKeyId,
          accessKeySecret: next.accessKeySecret,
          stsToken: next.securityToken,
        }
      },
      refreshSTSTokenInterval: 300_000,
    })

    let lastSavedAt = 0

    /// progress 每传完一片回调一次：节流后把最新 checkpoint 落盘，刷新页面才有得续
    function track(checkpoint: unknown) {
      const now = Date.now()
      if (lastSavedAt && now - lastSavedAt < CHECKPOINT_SAVE_INTERVAL_MS) return
      const next = toResumeCheckpoint(checkpoint)
      // 只认属于本次对象的记录，别把别的上传写进这个位置
      if (!next || next.name !== sts.key) return
      lastSavedAt = now
      writeResumeCheckpoint(store, storageKey, next, now)
    }

    // multipartUpload：分片并行上传，progress 回调第一个参数是 0~1 的完成比例（收尾时补 1）。
    // 小于 100KB 的文件 SDK 会直接走一次 put（此时没有 checkpoint），图片基本都落在这一档。
    async function run(from: ResumeCheckpoint | null): Promise<void> {
      lastSavedAt = 0
      await client.multipartUpload(sts.key, file, {
        // Content-Type 由 SDK 从 mime 推导；缓存头只能通过 headers 带（对象元数据在请求里写入）
        mime: mimetype,
        headers: { 'Cache-Control': UPLOAD_CACHE_CONTROL },
        // 分片大小跟着文件走：4GB 也从 4096 片压到 1000 片以内，记录更小
        partSize: multipartPartSize(file.size),
        // 续传时 SDK 从 checkpoint 取 file / uploadId / doneParts，
        // 用户重新选中的文件要在这里塞回去
        ...(from ? { checkpoint: { ...from, file } } : {}),
        progress: (percent: number, checkpoint: unknown) => {
          track(checkpoint)
          if (onProgress) onProgress(Math.round(percent * 100))
        },
      })
    }

    try {
      // 续传起点不是 0：让进度条直接从上次的位置开始，而不是先闪一下 0%
      if (resume && onProgress) onProgress(resumePercent(resume))
      await run(resume)
    } catch (error) {
      // uploadId 过期 / 分片被生命周期清掉：记录已经没有意义，丢掉从头传一次
      if (!resume || !isStaleCheckpointError(error)) throw error
      clearResumeCheckpoint(store, storageKey)
      await run(null)
    }

    clearResumeCheckpoint(store, storageKey)
    if (onProgress) onProgress(100)
    return sts.publicUrl + '/' + sts.key
  }

  /**
   * 上传图片：原图直传 OSS，服务端不再转码。
   * 展示时由 OSS 图片处理（IMG）按需输出 WebP，见 composables/useAssetUrl.ts。
   * 返回的地址可以直接放进 <img :src>。
   */
  async function uploadImage(file: File, onProgress?: (percent: number) => void): Promise<string> {
    const config = await fetchImageConfig()
    if (!config.enabled) {
      toast.error(i18n.t('errors.IMAGE_UPLOAD_DISABLED'))
      throw new Error('IMAGE_UPLOAD_DISABLED')
    }
    if (!config.accept.includes(file.type)) {
      toast.error(i18n.t('errors.UNSUPPORTED_FILE_TYPE'))
      throw new Error('UNSUPPORTED_FILE_TYPE')
    }
    if (file.size > config.maxBytes) {
      toast.error(i18n.t('errors.UPLOAD_TOO_LARGE'))
      throw new Error('UPLOAD_TOO_LARGE')
    }

    const target = prepareResume('image', file)
    if (target.checkpoint) toast.info(i18n.t('common.uploadResumed'))
    const sts = await api.post<OssUploadSts>('/uploads/image/sts', {
      mimetype: file.type,
      // 有半截文件就把首次签发的对象名带回去：服务端会把凭证继续钉在同一个 key 上，
      // 否则续的是新对象，之前传完的分片就白传了
      key: target.checkpoint?.name,
    })

    try {
      return await putToOss(target, '/uploads/image/sts', sts, file.type, file, onProgress)
    } catch (error) {
      toast.error(i18n.t('common.error'))
      throw error
    }
  }

  async function uploadImages(files: File[]): Promise<string[]> {
    const urls: string[] = []
    for (const file of files) {
      urls.push(await uploadImage(file))
    }
    return urls
  }

  async function uploadVideo(file: File, onProgress?: (percent: number) => void): Promise<string> {
    const config = await fetchVideoConfig()
    if (!config.enabled) {
      toast.error(i18n.t('errors.VIDEO_UPLOAD_DISABLED'))
      throw new Error('VIDEO_UPLOAD_DISABLED')
    }
    if (!isAllowedVideoMime(file.type, config.accept)) {
      toast.error(i18n.t('errors.UNSUPPORTED_FILE_TYPE'))
      throw new Error('UNSUPPORTED_FILE_TYPE')
    }
    if (file.size > config.maxBytes) {
      toast.error(i18n.t('errors.UPLOAD_TOO_LARGE'))
      throw new Error('UPLOAD_TOO_LARGE')
    }

    const target = prepareResume('video', file)
    if (target.checkpoint) toast.info(i18n.t('common.uploadResumed'))
    const sts = await api.post<OssUploadSts>('/uploads/video/sts', {
      mimetype: file.type,
      // 同上：续传必须复用首次签发的对象名
      key: target.checkpoint?.name,
    })

    try {
      return await putToOss(target, '/uploads/video/sts', sts, file.type, file, onProgress)
    } catch (error) {
      toast.error(i18n.t('common.error'))
      throw error
    }
  }

  return {
    fetchImageConfig,
    fetchVideoConfig,
    uploadImage,
    uploadImages,
    uploadVideo,
  }
}
