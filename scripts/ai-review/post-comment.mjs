// 把 Claude Code 的审查结果发布到 PR 评论。
// 同一 PR 反复 push 时更新同一条评论，避免刷屏。
import { appendFileSync, readFileSync } from 'node:fs'

const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN
const repo = process.env.GITHUB_REPOSITORY
const prNumber = process.env.PR_NUMBER
const reviewPath = process.env.REVIEW_PATH
const headSha = process.env.HEAD_SHA ?? ''
const runUrl = process.env.RUN_URL ?? ''
const apiUrl = (process.env.GITHUB_API_URL ?? 'https://api.github.com').replace(/\/$/, '')

if (!token) throw new Error('缺少 GITHUB_TOKEN')
if (!repo) throw new Error('缺少 GITHUB_REPOSITORY')
if (!prNumber) throw new Error('缺少 PR_NUMBER')
if (!reviewPath) throw new Error('缺少 REVIEW_PATH')

const marker = '<!-- devshare-ai-review -->'
const maxBodyBytes = 55000
const secretValues = [
  process.env.DEEPSEEK_API_KEY,
  process.env.ANTHROPIC_AUTH_TOKEN,
  process.env.GITHUB_TOKEN,
  process.env.GH_TOKEN,
].filter(Boolean)
let review = redactSecrets(readFileSync(reviewPath, 'utf8').trim())

if (!review) throw new Error('AI 审查结果为空，未发布评论')

const truncatedReview = truncateUtf8(review, maxBodyBytes)
review = truncatedReview.text
const truncated = truncatedReview.truncated

const shortSha = headSha.slice(0, 12)
const body = [
  marker,
  '## AI 代码审查（frontend-code-review）',
  '',
  `> 审查范围：仅本次 PR diff${shortSha ? ` · 提交 \`${shortSha}\`` : ''}`,
  ...(truncated ? ['', '> 审查内容超过评论长度限制，已截断。'] : []),
  '',
  review,
  '',
  '---',
  `<sub>由 GitHub Actions 调用 Claude Code + DeepSeek + \`.codex/skills/frontend-code-review/SKILL.md\` 自动生成${
    runUrl ? ` · [运行日志](${runUrl})` : ''
  }</sub>`,
].join('\n')

const existing = await findExistingComment()
if (existing) {
  await github(`/repos/${repo}/issues/comments/${existing.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ body }),
  })
  console.log(`已更新 PR #${prNumber} 的 AI 审查评论`)
} else {
  await github(`/repos/${repo}/issues/${prNumber}/comments`, {
    method: 'POST',
    body: JSON.stringify({ body }),
  })
  console.log(`已创建 PR #${prNumber} 的 AI 审查评论`)
}

if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${body}\n`, 'utf8')
}

function truncateUtf8(text, maxBytes) {
  const buffer = Buffer.from(text, 'utf8')
  if (buffer.length <= maxBytes) return { text, truncated: false }

  let end = maxBytes
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end -= 1
  return { text: buffer.subarray(0, end).toString('utf8').trimEnd(), truncated: true }
}

function redactSecrets(text) {
  let result = text
  for (const secret of secretValues) {
    if (secret.length >= 8) result = result.split(secret).join('[REDACTED]')
  }
  return result
    .replace(/sk-[A-Za-z0-9_-]{20,}/g, '[REDACTED]')
    .replace(/gh[pousr]_[A-Za-z0-9_]{20,}/g, '[REDACTED]')
    .replace(/github_pat_[A-Za-z0-9_]{20,}/g, '[REDACTED]')
}

async function findExistingComment() {
  for (let page = 1; page <= 10; page += 1) {
    const comments = await github(
      `/repos/${repo}/issues/${prNumber}/comments?per_page=100&page=${page}`,
    )
    const found = comments.find((comment) => comment.body?.includes(marker))
    if (found) return found
    if (comments.length < 100) return undefined
  }
  return undefined
}

async function github(path, init = {}) {
  const response = await fetch(`${apiUrl}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'devshare-ai-review',
      ...(init.headers ?? {}),
    },
  })

  if (!response.ok) {
    const detail = await response.text()
    throw new Error(`${init.method ?? 'GET'} ${path} -> ${response.status}: ${detail}`)
  }

  return response.json()
}
