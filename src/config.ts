import { Env } from './types';

export const MODEL_MAPPING: Record<string, string> = {
  'claude-sonnet-4': 'anthropic.claude-sonnet-4-20250514-v1:0',
  'claude-sonnet-4-5': 'anthropic.claude-sonnet-4-5-20250929-v1:0',
  'claude-opus-4-1': 'anthropic.claude-opus-4-1-20250805-v1:0',
  'claude-opus-4-5': 'anthropic.claude-opus-4-5-20251101-v1:0',
};

export class Config {
  env: Env;

  constructor(env: Env) {
    this.env = env;
  }

  get awsRegion(): string {
    return this.env.AWS_REGION || 'us-east-1';
  }

  get accessKeyId(): string | undefined {
    return this.env.AWS_ACCESS_KEY_ID;
  }

  get secretAccessKey(): string | undefined {
    return this.env.AWS_SECRET_ACCESS_KEY;
  }

  get proxyEndpoint(): string | undefined {
    return this.env.PROXY_ENDPOINT;
  }

  get proxyApiKey(): string | undefined {
    return this.env.PROXY_API_KEY;
  }

  get enableStreaming(): boolean {
    const val = this.env.ENABLE_STREAMING;
    if (typeof val === 'boolean') return val;
    if (typeof val === 'string') return val.toLowerCase() !== 'false';
    return true; // Default to true
  }
  
  get debugLog(): boolean {
    return this.env.DEBUG_LOG === 'true';
  }

  mapModel(openaiModel: string): string {
    if (this.proxyEndpoint) {
        return openaiModel;
    }
    return MODEL_MAPPING[openaiModel] || this.env.DEFAULT_MODEL || openaiModel;
  }
}
