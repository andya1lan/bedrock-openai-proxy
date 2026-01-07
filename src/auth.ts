import { AwsClient } from 'aws4fetch';
import { Config } from './config';

export class Auth {
  config: Config;

  constructor(config: Config) {
    this.config = config;
  }

  async signRequest(url: string, options: RequestInit, serviceOverride?: string): Promise<RequestInit> {
    // If Proxy Mode is active (endpoint is set), use Bearer Token
    if (this.config.proxyEndpoint) {
      const headers = new Headers(options.headers);
      if (this.config.proxyApiKey) {
        headers.set('Authorization', `Bearer ${this.config.proxyApiKey}`);
      }
      return {
        ...options,
        headers,
      };
    }

    // Default: Official AWS Mode (SigV4)
    if (!this.config.accessKeyId || !this.config.secretAccessKey) {
      throw new Error('AWS Credentials not found and no Proxy Endpoint configured.');
    }

    const client = new AwsClient({
      accessKeyId: this.config.accessKeyId,
      secretAccessKey: this.config.secretAccessKey,
      region: this.config.awsRegion,
      service: serviceOverride || 'bedrock',
    });

    const signed = await client.sign(url, options);
    return {
      ...options,
      headers: signed.headers,
    };
  }
}
