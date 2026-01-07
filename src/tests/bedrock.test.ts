import { describe, it, expect, vi } from 'vitest';
import { BedrockService } from '../bedrock';
import { Config } from '../config';
import { Auth } from '../auth';
import { Converter } from '../converter';

// Mock Dependencies
const mockConfig = {
    debugLog: false,
} as unknown as Config;
const mockAuth = {} as unknown as Auth;
const mockConverter = {
    bedrockToOpenaiChunk: (json: any, model: string, id: string) => ({
        id, model, choices: [{ delta: { content: 'test' } }]
    })
} as unknown as Converter;

describe('BedrockService - EventStream Processing', () => {
    const service = new BedrockService(mockConfig, mockAuth, mockConverter);

    it('should parse valid EventStream chunks', async () => {
        // Construct a fake EventStream Buffer
        // Structure: 
        // Prelude (8 bytes): TotalLen(4) + HeaderLen(4)
        // PreludeCRC (4 bytes) - We Mock skipped verification in code but parser reads 12 bytes
        // But code: buffer.slice(0, totalLen)
        // HeaderLen = 0 for simplicity (empty headers)
        // Headers (HeaderLen bytes)
        // Payload (TotalLen - 12 - 4 - HeaderLen) = (TotalLen - 16 bytes)
        // MessageCRC (4 bytes)

        // Let's manually construct a minimal "Message" with empty headers and dummy payload.
        // Actually our parser logic:
        // 1. Reads TotalLen (0-4)
        // 2. Reads HeaderLen (4-8)
        // 3. headersBlock = messageData.slice(12, 12+headerLen)
        // 4. payloadBlock = messageData.slice(12+headerLen, totalLen-4)
        
        // We need headers to trigger logic: :message-type=event, :content-type=application/json
        
        const encoder = new TextEncoder();
        
        // Headers construction
        // :message-type (7) = event
        // :content-type (7) = application/json
        // Helper to encode header: nameLen(1) + name + type(7) + valLen(2) + val
        const encodeHeader = (name: string, val: string) => {
            const bName = encoder.encode(name);
            const bVal = encoder.encode(val);
            const buf = new Uint8Array(1 + bName.length + 1 + 2 + bVal.length);
            let off = 0;
            buf[off++] = bName.length;
            buf.set(bName, off); off += bName.length;
            buf[off++] = 7; // String type
            new DataView(buf.buffer).setUint16(off, bVal.length, false); // BigEndian
            off += 2;
            buf.set(bVal, off);
            return buf;
        };
        
        const h1 = encodeHeader(':message-type', 'event');
        const h2 = encodeHeader(':content-type', 'application/json');
        
        const headers = new Uint8Array(h1.length + h2.length);
        headers.set(h1);
        headers.set(h2, h1.length);
        
        const payload = encoder.encode(JSON.stringify({ some: 'data' }));
        
        const totalLen = 12 + headers.length + payload.length + 4; // 12 prelude + headers + payload + 4 crc
        const headerLen = headers.length;
        
        const msg = new Uint8Array(totalLen);
        const view = new DataView(msg.buffer);
        
        // Prelude
        view.setUint32(0, totalLen, false);
        view.setUint32(4, headerLen, false);
        view.setUint32(8, 0, false); // PreludeCRC (ignored)
        
        // Headers
        msg.set(headers, 12);
        
        // Payload
        msg.set(payload, 12 + headerLen);
        
        // MessageCRC (ignored) at end
        view.setUint32(totalLen - 4, 0, false);
        
        // Setup Stream
        const { readable, writable } = new TransformStream();
        const writer = writable.getWriter();
        writer.write(msg);
        writer.close();
        
        // Output Stream to capture
        const { readable: outRead, writable: outWrite } = new TransformStream();
        const outReader = outRead.getReader();
        
        // Run
        service.processEventStream(readable, outWrite, 'model-id');
        
        // Verify output
        const decoder = new TextDecoder();
        let output = '';
        while (true) {
            const { done, value } = await outReader.read();
            if (done) break;
            output += decoder.decode(value);
        }
        
        expect(output).toContain('data: {'); // Contains JSON data
        expect(output).toContain('[DONE]');
    });
});
