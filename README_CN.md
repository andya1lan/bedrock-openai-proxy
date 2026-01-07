# Bedrock OpenAI Proxy Worker

[English](README.md) | [中文](README_CN.md)

这是一个 Cloudflare Worker 项目，作为 AWS Bedrock Converse API 的 OpenAI 兼容代理。通过它，你可以使用支持 OpenAI API 标准的客户端来调用 AWS Bedrock 模型（如 Claude 4/4.5）。

### 功能特性

- **OpenAI 兼容**: 支持 `/v1/chat/completions` 接口。
- **双模式支持**:
  - **官方 AWS 模式**: 使用 AWS SigV4 签名请求 (需要 AWS Access Keys)。
  - **反代模式 (Proxy Mode)**: 将请求转发到兼容的反向代理服务器，支持 Bearer Token 认证。此时会自动跳过模型名称映射，直接透传 `model` 参数。
  - **跨区域推理 (Cross-Region)**: 支持使用 Inference Profile ID (如 `us.anthropic...`) 或 ARN 作为模型 ID。
- **流式传输支持**:
  - 支持 `stream: true` 请求。
  - **智能回退**: 如果上游反代对流式请求返回了 JSON (非流式) 响应，Worker 会自动模拟 SSE 流式推送，确保客户端体验一致。
  - **流式优化器**: 内置 "打字机效果" 优化器，使输出更平滑。
- **多模态支持**: 支持图片输入 (自动将 Base64 或 URL 图片转换为 Bedrock 格式)。
- **工具调用 (Tool Use)**: 支持 OpenAI Function Calling 格式转换。
- **ShadowFetch**: 使用 Cloudflare Sockets 发送请求，避免默认 fetch 注入多余的 Cloudflare Headers。

### 配置说明

复制 `wrangler.toml.example` 为 `wrangler.toml` 并配置以下变量：

```toml
[vars]
# --- 通用配置 ---
DEFAULT_MODEL = "anthropic.claude-sonnet-4-5-20250929-v1:0"
ENABLE_STREAMING = true       # 启用/禁用流式功能
DEBUG_LOG = "false"           # 设置为 "true" 可在后台查看详细日志

# --- 官方 AWS 模式 ---
AWS_REGION = "us-east-1"
# AWS_ACCESS_KEY_ID = "..."       # 建议使用 `wrangler secret put` 设置
# AWS_SECRET_ACCESS_KEY = "..."   # 建议使用 `wrangler secret put` 设置

# --- 反代模式 (可选) ---
# 如果设置了 Endpoint，Worker 将优先使用反代模式
# PROXY_ENDPOINT = "https://your-proxy-domain.com"
# PROXY_API_KEY = "your-bearer-token"
```

### 安全配置 (Security)

为了防止未授权访问，建议设置客户端 API Key：

1. 设置密钥：  
   `npx wrangler secret put API_KEY`
2. 输入你想要的密钥 (例如 `sk-my-secret-key`)。
3. 客户端请求必须包含 Header: `Authorization: Bearer sk-my-secret-key`。

### 开发与部署

**本地开发:**

```bash
npm install
npm run dev
```

**运行测试:**

```bash
npm test
```

**部署到 Cloudflare:**

```bash
npm run deploy
```
