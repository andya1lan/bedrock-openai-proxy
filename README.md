# Bedrock OpenAI Proxy Worker

[English](README.md) | [中文](README_CN.md)

A Cloudflare Worker that acts as an OpenAI-compatible and Anthropic-compatible proxy for the AWS Bedrock Converse API. It allows you to use AWS Bedrock models (like Claude 4/4.5) with clients that support the OpenAI API or the Anthropic Messages API standard.

### Features

- **OpenAI Compatibility**: Supports `/v1/chat/completions` endpoint.
- **Anthropic Messages API Compatibility**: Supports `/v1/messages` endpoint, allowing Anthropic SDK clients to use Bedrock as the backend.
- **Dual Modes**:
  - **Official AWS Mode**: Signs requests using AWS SigV4 (requires AWS Access Keys).
  - **Proxy Mode**: Forwards requests to a compatible reverse proxy with Bearer Token auth.
  - **Cross-Region Inference**: Supports using Inference Profile IDs (e.g., `us.anthropic...`) or ARNs as model IDs.
- **Streaming Support**:
  - Supports `stream: true` requests.
  - **Smart Fallback**: If the upstream proxy sends a JSON response for a stream request, the worker automatically simulates an SSE stream for the client.
  - **Stream Optimizer**: Implements a "Typewriter Effect" optimizer for smoother text rendering.
- **Multimodal**: Supports Image input (automatically converts base64/URL images to Bedrock format).
- **Tool Use**: Supports OpenAI Function Calling format.
- **ShadowFetch**: Uses Cloudflare Sockets to bypass default header injection for cleaner upstream requests.

### Configuration

Copy `wrangler.toml.example` to `wrangler.toml` and configure the following variables:

```toml
[vars]
# --- General ---
DEFAULT_MODEL = "anthropic.claude-sonnet-4-5-20250929-v1:0"
ENABLE_STREAMING = true       # Enable/Disable streaming features
DEBUG_LOG = "false"           # Set to "true" for verbose Cloudflare logs

# --- Official AWS Mode ---
AWS_REGION = "us-east-1"
# AWS_ACCESS_KEY_ID = "..."       # Recommended: Use `wrangler secret put`
# AWS_SECRET_ACCESS_KEY = "..."   # Recommended: Use `wrangler secret put`

# --- Proxy Mode (Optional) ---
# If set, these override AWS Mode
# PROXY_ENDPOINT = "https://your-proxy-domain.com"
# PROXY_API_KEY = "your-bearer-token"
```

### Anthropic Messages API

The `/v1/messages` endpoint accepts requests in the [Anthropic Messages API](https://docs.anthropic.com/en/api/messages) format and proxies them to Bedrock Converse API.

**Supported features:**

- System prompts (string and structured block format)
- Multimodal content (text, images)
- Tool use / function calling
- Streaming (`stream: true`) and non-streaming responses
- `top_k`, `temperature`, `top_p`, `stop_sequences`, `max_tokens`
- `tool_choice` (`auto`, `any`, `tool`)

**Authentication:** Clients can authenticate via `x-api-key` header or `Authorization: Bearer` header, matching the `API_KEY` secret.

**Example request:**

```bash
curl -X POST https://your-worker.workers.dev/v1/messages \
  -H "x-api-key: sk-my-secret-key" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "claude-sonnet-4",
    "max_tokens": 1024,
    "messages": [
      {"role": "user", "content": "Hello, Claude!"}
    ]
  }'
```

**Streaming example:**

```bash
curl -X POST https://your-worker.workers.dev/v1/messages \
  -H "x-api-key: sk-my-secret-key" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "claude-sonnet-4",
    "max_tokens": 1024,
    "stream": true,
    "messages": [
      {"role": "user", "content": "Hello, Claude!"}
    ]
  }'
```

The streaming response uses the same SSE event format as the Anthropic API (`message_start`, `content_block_start`, `content_block_delta`, `content_block_stop`, `message_delta`, `message_stop`).

### Security

To protect your worker from unauthorized access, set a client-side API Key:

1. Set the secret:  
   `npx wrangler secret put API_KEY`
2. Enter your desired key (e.g., `sk-my-secret-key`).
3. Clients must include the header: `Authorization: Bearer sk-my-secret-key`.

### Development & Deployment

**Local Development:**

```bash
npm install
npm run dev
```

**Run Tests:**

```bash
npm test
```

**Deploy to Cloudflare:**

```bash
npm run deploy
```
