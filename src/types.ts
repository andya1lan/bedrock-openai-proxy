export interface Env {
  AWS_REGION?: string;
  AWS_ACCESS_KEY_ID?: string;
  AWS_SECRET_ACCESS_KEY?: string;
  PROXY_ENDPOINT?: string;
  PROXY_API_KEY?: string;
  DEFAULT_MODEL?: string;
  ENABLE_STREAMING?: boolean;
  DEBUG_LOG?: boolean;
  API_KEY?: string; // Client-side API Key for protection
}

// OpenAI Types
export interface OpenAIResult {
  role: string;
  content: string | null;
}

export interface OpenAIMessage {
  role: string;
  content: string | any[];
  name?: string;
  tool_calls?: any[];
  tool_call_id?: string;
}

export interface OpenAIRequest {
  model: string;
  messages: OpenAIMessage[];
  stream?: boolean;
  max_tokens?: number;
  temperature?: number;
  top_p?: number;
  stop?: string | string[];
  tools?: any[];
  tool_choice?: any;
}

// Anthropic Messages API Types
export interface AnthropicRequest {
  model: string;
  messages: AnthropicMessage[];
  system?: string | AnthropicSystemBlock[];
  max_tokens: number;
  temperature?: number;
  top_p?: number;
  top_k?: number;
  stop_sequences?: string[];
  stream?: boolean;
  tools?: AnthropicTool[];
  tool_choice?: AnthropicToolChoice;
  thinking?: AnthropicThinkingConfig;
  metadata?: { user_id?: string };
}

export interface AnthropicMessage {
  role: 'user' | 'assistant';
  content: string | AnthropicContentBlock[];
}

export type AnthropicContentBlock =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string; signature?: string }
  | { type: 'redacted_thinking'; data: string }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } | { type: 'url'; url: string } }
  | { type: 'tool_use'; id: string; name: string; input: any }
  | { type: 'tool_result'; tool_use_id: string; content?: string | AnthropicContentBlock[]; is_error?: boolean };

export interface AnthropicSystemBlock {
  type: 'text';
  text: string;
  cache_control?: { type: string };
}

export interface AnthropicTool {
  name: string;
  description?: string;
  input_schema: any;
}

// "none" means do not use any tools (omit toolChoice from Bedrock request)
export type AnthropicToolChoice =
  | { type: 'auto' }
  | { type: 'any' }
  | { type: 'none' }
  | { type: 'tool'; name: string };

export interface AnthropicThinkingConfig {
  type: string;
  budget_tokens?: number;
  effort?: string;
}

// Bedrock Converse Types (Simplified)
export interface BedrockConverseRequest {
  modelId: string;
  messages: any[];
  system?: any[];
  inferenceConfig?: {
    maxTokens?: number;
    temperature?: number;
    topP?: number;
    stopSequences?: string[];
  };
  toolConfig?: {
    tools: any[];
    toolChoice?: any;
  };
  additionalModelRequestFields?: any;
}
