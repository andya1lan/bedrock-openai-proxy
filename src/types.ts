export interface Env {
  AWS_REGION?: string;
  AWS_ACCESS_KEY_ID?: string;
  AWS_SECRET_ACCESS_KEY?: string;
  PROXY_ENDPOINT?: string;
  PROXY_API_KEY?: string;
  DEFAULT_MODEL?: string;
  ENABLE_STREAMING?: string | boolean; // "true" or "false" or boolean
  DEBUG_LOG?: string;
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
