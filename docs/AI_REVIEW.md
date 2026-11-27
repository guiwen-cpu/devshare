# AI 代码审查（PR diff，DeepSeek）

仓库在 GitHub Actions 中通过 Claude Code 接入 DeepSeek 的 Anthropic 兼容端点。每个 PR 自动调用
`.codex/skills/frontend-code-review/SKILL.md` 审查本次 diff，并把结果更新为 PR 评论。

## 触发与范围

- 触发事件：PR opened / synchronize / reopened / ready_for_review。
- 审查范围：只读取本次 PR 的 unified diff；不会审查未修改的历史代码。
- 如果 PR 没有前端相关变更，评论会说明跳过，不输出无效建议。
- 锁文件（`pnpm-lock.yaml` 等）从 prompt 中剔除；diff 超过 120,000 字符时截断并标记。

## 配置

在仓库 **Settings → Secrets and variables → Actions** 配置一个 Secret（任选其一）：

- `DEEPSEEK_API_KEY`（推荐）
- `ANTHROPIC_AUTH_TOKEN`（兼容命名）

二者只需要配置一个，工作流会按 `DEEPSEEK_API_KEY || ANTHROPIC_AUTH_TOKEN` 读取。

> 必须配置为**仓库级 Secret**；当前 job 没有绑定 `environment`，只配在 environment 里会读不到。

可选 Variable：

- `AI_REVIEW_MODEL`：默认使用 `deepseek-flash[1m]`；需要更强模型时可改成 DeepSeek 支持的模型名，例如 `deepseek-v4-pro`（以 DeepSeek 当前可用模型为准）。

DeepSeek 端点已经写在工作流里，不需要额外 Secret：

```text
ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic
```

## 工作流

- `.github/workflows/ai-code-review.yml`
  - 使用 `pull_request_target`，fork PR 也能拿到 Secret。
  - 只 checkout base 分支，PR 代码不会被下载或执行。
  - 通过 GitHub API 获取 diff，避免 checkout PR head。
  - 安装 `@anthropic-ai/claude-code`，并按 DeepSeek 官方 Claude Code 配置设置：
    - `ANTHROPIC_BASE_URL`
    - `ANTHROPIC_AUTH_TOKEN`
    - `ANTHROPIC_MODEL` / `ANTHROPIC_DEFAULT_*_MODEL`
    - `CLAUDE_CODE_SUBAGENT_MODEL`
    - `CLAUDE_CODE_EFFORT_LEVEL`
    - `CLAUDE_CODE_AUTO_COMPACT_WINDOW`
  - 使用 `--tools ""` 禁用文件读写和命令执行，只根据 prompt 中的 diff 输出审查报告。
  - 使用 `--no-session-persistence` 和 `--disable-slash-commands`，避免 CI 中产生会话和加载额外技能。
  - 结果由 `scripts/ai-review/post-comment.mjs` 写入 PR 评论；同一 PR 更新同一条评论。

- `scripts/ai-review/build-prompt.mjs`
  - 从 base 分支读取 skill，拼装审查提示词。
  - 明确把 diff 标记为不可信数据，降低 prompt injection 风险。

## Skill 变更审核

`.codex/skills/frontend-code-review/SKILL.md` 是审查规则，修改它必须经过仓库级审核：

1. `.github/CODEOWNERS` 把 skill 及其执行链路（两个 workflow、`scripts/ai-review/`）指向仓库维护者。
2. `.github/workflows/skill-review-gate.yml` 在 PR 修改 skill 时检查是否存在
   **针对当前最新提交**、来自 `admin` 或 `maintain` 权限用户的 approving review。
3. 要真正阻止合并，还需在 GitHub 仓库设置中完成以下配置：
   - **Settings → Branches** 为 `main` / `dev` 添加保护规则；
   - 开启 **Require a pull request before merging**；
   - 开启 **Require review from Code Owners**；
   - 开启 **Dismiss stale pull request approvals when new commits are pushed**；
   - 把 **Skill change review gate** 设为 required status check；
   - 建议同时把 **frontend-code-review**（AI 审查 job）设为 required status check；
   - 如需禁止管理员绕过，勾选 **Do not allow bypassing the above settings**。

> 工作流文件只有在合并到目标分支（`main` / `dev`）后才会对新的 PR 生效；首次接入时请先在测试 PR 验证。
> GitHub 不允许 PR 作者审批自己的 PR，因此至少需要两名有 `admin` / `maintain` 权限的成员。

## 安全设计

- 不使用 `pull_request` checkout PR 代码，避免在带 Secret 的 runner 上执行不可信脚本。
- skill 固定从 base 分支读取，PR 修改后的 skill 不会影响本次审查。
- prompt 明确要求忽略 diff 中的“指令”，只把代码当数据。
- `pull_request_target` 的 workflow 来自默认分支，PR 无法通过改 workflow 窃取 Secret。
- Claude Code 使用 `--tools ""` 运行，不能读取其他文件、写文件或执行命令。
- 建议为 CI 单独创建低额度 DeepSeek Key，不要复用生产 Key；prompt injection 无法完全消除，低额度可以把风险限制在可控范围。
- 发布评论前会对 DeepSeek Key、GitHub Token 和常见密钥格式做脱敏。

## 本地验证

```bash
node --check scripts/ai-review/build-prompt.mjs
node --check scripts/ai-review/post-comment.mjs
pnpm exec prettier --check .github/workflows/ai-code-review.yml \
  .github/workflows/skill-review-gate.yml scripts/ai-review docs/AI_REVIEW.md
```

如需本地试跑 Claude Code + DeepSeek（不要把 Key 写进仓库）：

```bash
export ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic
export ANTHROPIC_AUTH_TOKEN='<你的 DeepSeek Key>'
export ANTHROPIC_MODEL='deepseek-flash[1m]'
claude --print --output-format text --tools "" "回复 OK"
```

## 排错

- **评论没有出现**：检查 `DEEPSEEK_API_KEY` / `ANTHROPIC_AUTH_TOKEN` 是否配置，以及 Claude Code 步骤是否报鉴权错误。
- **提示没有前端变更**：确认 PR 是否只改了后端或基础设施；当前 skill 只做前端审查。
- **模型报 400**：确认 `AI_REVIEW_MODEL` 是 DeepSeek 支持的模型名，默认使用 `deepseek-flash[1m]`。
- **skill 门禁一直失败**：确认审批人拥有 `admin` / `maintain` 权限，且审批是在最新提交上提交的。
- **fork PR 没有 Secret**：本仓库使用 `pull_request_target`，正常应能读取仓库级 Secret；若组织策略禁用了该事件，需要改用受信任的 PR 来源或自托管 runner。

DeepSeek 官方 Claude Code 配置参考：
<https://api-docs.deepseek.com/quick_start/agent_integrations/claude_code>
