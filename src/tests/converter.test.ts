import { describe, it, expect } from 'vitest';
import { Converter } from '../converter';
import { Config } from '../config';
import { OpenAIRequest } from '../types';

describe('Converter', () => {
  // Mock Config
  const mockConfig = {
    mapModel: (m: string) => m,
    enableStreaming: true,
    awsRegion: 'us-east-1',
  } as unknown as Config;

  const converter = new Converter(mockConfig);

  it('should convert System Prompt correctly', async () => {
    const req: OpenAIRequest = {
      model: 'claude-3-sonnet',
      messages: [
        { role: 'system', content: 'Be helpful' },
        { role: 'user', content: 'Hello' }
      ]
    };
    
    const bedrockReq = await converter.openaiToBedrockRequest(req);
    expect(bedrockReq.system).toBeDefined();
    expect(bedrockReq.system?.[0].text).toBe('Be helpful');
    expect(bedrockReq.messages.length).toBe(1); // Only user message remains
    expect(bedrockReq.messages[0].role).toBe('user');
  });

  it('should handle tools', async () => {
      const req: OpenAIRequest = {
          model: 'claude-3-sonnet',
          messages: [{ role: 'user', content: 'What is the weather?' }],
          tools: [{
              type: 'function',
              function: {
                  name: 'get_weather',
                  description: 'Get weather',
                  parameters: { type: 'object', properties: {} }
              }
          }]
      };

      const bedrockReq = await converter.openaiToBedrockRequest(req);
      expect(bedrockReq.toolConfig).toBeDefined();
      expect(bedrockReq.toolConfig?.tools[0].toolSpec?.name).toBe('get_weather');
  });
});
