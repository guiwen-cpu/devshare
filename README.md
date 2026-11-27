# DevShare（技享）开发者技术分享社区（monorepo）

从 0 到 1 实现的技术内容社区：Vue 3 + Nuxt 4（SSR）+ NestJS + PostgreSQL + Redis + Meilisearch，Docker 容器化部署，面向国内云 + CDN 上线。22

线上访问：https://devshare.bond

## 功能

- **内容**：文章发布 / 草稿 / 编辑 / 删除、Markdown 渲染、标签与封面、最新与热门信息流、点赞收藏评论、关注关系；
- **发现**：文章与作者全文检索（Meilisearch，DB 兜底）、热门榜（时间衰减 + 互动加权）；
- **课程**：首页「精品课程」板块（分类 tab + 加载更多）、课程详情（含课程视频：后台弹窗直传 OSS，详情页自定义播放器支持拖拽进度 / 倍速 / 全屏 / 续播）、公益免费报名、报名记录入口（顶栏用户菜单「我的课程」与课程详情页侧栏，落到个人主页「课程」tab `/user/:id?tab=courses`）、后台课程与讲师管理（增删改查 / 上下架 / 报名名单 / 课程视频上传）；
- **运营**：首页顶部 Banner 轮播内容全部来自后台配置（标题 / 副标题 / 图片 / 跳转地址 / 排序 / 启用），未配置启用项时首页顶部整块不显示；
- **账号**：注册登录、刷新令牌、个人资料与头像、中英双语；
- **上传**：图片与课程视频都由浏览器 SDK 直传阿里云 OSS（服务端只签发 STS 临时凭证，文件体不经过 Node 与 nginx），图片展示时按需经 OSS 图片处理输出 WebP；未配置 OSS 时所有上传入口置灰，没有本地磁盘兜底。

## 技术栈

| 层   | 选型                                                                                     |
| ---- | ---------------------------------------------------------------------------------------- |
| 前端 | Nuxt 4（Vue 3 + Vite + TS）、Tailwind CSS v4、vue-i18n、TanStack Query、TanStack Virtual |
| 后端 | NestJS 11、Prisma ORM                                                                    |
| 数据 | PostgreSQL 16（主库）、Redis 7（缓存/计数/刷新令牌）、Meilisearch（搜索）                |
| 部署 | Docker Compose、Nginx、阿里云（ECS + OSS + CDN + ACR）、Let's Encrypt                    |

## 目录结构

```
apps/
  web/    # Nuxt 前端（SSR 首页 + 文章详情，其余 SPA）
  api/    # NestJS 后端（/api/v1）
packages/
  shared/ # 共享 TS 类型与常量
deploy/   # Nginx 配置
docs/     # PRD、设计规范、部署手册
```

## 本地开发

要求：Node ≥ 22.12、pnpm ≥ 10。Windows 可使用 nvm-windows，macOS / Linux 可使用 nvm；使用 nvm 时执行 `nvm use 22.14.0` 切换 Node 版本。

先根据操作系统完成 Node 切换和环境变量初始化。

**Windows（PowerShell）**

```powershell
# 0. 让终端使用 Node 22（若 `node -v` 仍是旧版本）
$env:Path = 'D:\node22;' + $env:Path
node -v   # 应输出 v22.x

# 1. 准备环境变量（先复制 .env，再启动容器）
Copy-Item .env.example .env                    # 仓库根目录环境变量
Copy-Item apps/api/.env.example apps/api/.env  # API 本地环境变量（已 gitignore）
```

**macOS / Linux（Bash / Zsh）**

```bash
# 0. 使用 nvm 切换 Node 22（未安装 nvm 时跳过，确保 node -v 为 v22.x）
nvm use 22.14.0
node -v

# 1. 准备环境变量（先复制 .env，再启动容器）
cp .env.example .env
cp apps/api/.env.example apps/api/.env
```

环境变量准备完成后，在仓库根目录执行以下通用步骤：

```bash
# 2. 安装依赖
pnpm install

# 3. 启动依赖（PostgreSQL / Redis / Meilisearch）
docker compose up -d postgres redis meilisearch
docker compose ps   # 三个服务都应为 running

# 4. 初始化数据库
pnpm --filter @devshare/api prisma:migrate
pnpm --filter @devshare/api prisma:seed

# 5. 同时启动前后端（web: 3000 / api: 3001）
pnpm dev
```

如果修改了根 `.env` 里的 `POSTGRES_PASSWORD`，必须同步修改 `apps/api/.env` 里 `DATABASE_URL` 的密码，否则数据库认证失败。

图片 / 视频上传走浏览器直传阿里云 OSS（没有本地磁盘兜底）。本地要验收上传，需在 `.env` 填好 `OSS_*` 与 `OSS_STS_ROLE_ARN`，详见 `docs/LOCAL_DEV.md`。

浏览器本地访问 `http://localhost:3000`，API 文档在 `http://localhost:3001/api/docs`。

线上访问：https://devshare.bond

常用脚本：

- `pnpm dev` — 并行启动 web + api
- `pnpm build` — 构建 shared + api + web
- `pnpm test` — 后端 Jest + 前端 Vitest
- `pnpm db:migrate` / `pnpm db:seed` — 数据库迁移与种子数据
- `pnpm docker:up` — 一键构建并启动全部容器

## API 文档

本地启动 api 后访问 `http://localhost:3001/api/docs`（Swagger UI）。

## CI

- PR 会自动执行 `Lint & Test` 和 `AI Code Review`；AI 审查通过 Claude Code + DeepSeek 只读取本次 diff，并调用 `.codex/skills/frontend-code-review/SKILL.md`。
- 修改该 skill 需要仓库维护者审核（`CODEOWNERS` + `Skill change review gate`），详见 [docs/AI_REVIEW.md](docs/AI_REVIEW.md)。

## 部署

阿里云部署全流程（域名、备案、ECS、OSS、CDN、ACR）见 [docs/DEPLOY.md](docs/DEPLOY.md)。

## 文档

- [需求分析 PRD](docs/PRD.md)
- [设计规范（品牌/组件）](docs/DESIGN.md)
- [Nuxt 学习指南（前端）](docs/NUXT_GUIDE.md)
- [后端学习指南（前端视角）](docs/BACKEND_GUIDE.md)
- [文章正文 XSS 防线（Markdown 白名单净化）](docs/MARKDOWN_XSS.md)
- [本地开发启动指南](docs/LOCAL_DEV.md)
- [开发问题汇总（踩坑记录）](docs/PITFALLS.md)
- [AI 代码审查（PR diff）](docs/AI_REVIEW.md)
- [部署手册](docs/DEPLOY.md)
