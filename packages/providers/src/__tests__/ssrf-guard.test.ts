import { describe, expect, it } from 'vitest';
import { ProviderError, assertSafeEndpointUrl } from '../index.js';

describe('SSRF URL Guard', () => {
  it('allows public HTTPS provider endpoints', () => {
    expect(assertSafeEndpointUrl('https://api.openai.com/v1/chat/completions').hostname).toBe(
      'api.openai.com'
    );
    expect(assertSafeEndpointUrl('https://api.deepseek.com/v1/chat/completions').hostname).toBe(
      'api.deepseek.com'
    );
    expect(assertSafeEndpointUrl('https://api.anthropic.com/v1/messages').hostname).toBe(
      'api.anthropic.com'
    );
  });

  it('blocks non-http/https schemes and embedded credentials', () => {
    expect(() => assertSafeEndpointUrl('file:///etc/passwd')).toThrow(ProviderError);
    expect(() => assertSafeEndpointUrl('ftp://example.com/file')).toThrow(ProviderError);
    expect(() => assertSafeEndpointUrl('gopher://127.0.0.1:6379/_INFO')).toThrow(ProviderError);
    expect(() => assertSafeEndpointUrl('https://user:secret@api.openai.com/v1')).toThrow(
      ProviderError
    );
  });

  it('always blocks cloud metadata endpoints even when private hosts are allowlisted', () => {
    const metadataUrls = [
      'http://169.254.169.254/latest/meta-data/',
      'http://169.254.170.2/v2/credentials',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://[fd00:ec2::254]/latest/meta-data/',
      'http://[::ffff:169.254.169.254]/latest/meta-data/',
    ];

    for (const url of metadataUrls) {
      expect(() =>
        assertSafeEndpointUrl(url, {
          allowPrivateHosts: true,
          allowedPrivateHosts: ['169.254.169.254', 'metadata.google.internal'],
        })
      ).toThrow(ProviderError);
    }
  });

  it('blocks loopback and private RFC1918 CIDRs by default', () => {
    const privateUrls = [
      'http://127.0.0.1:11434/api/chat',
      'http://localhost:11434/api/chat',
      'http://10.0.0.5:8000/v1/chat/completions',
      'http://172.16.0.10:8000/v1/chat/completions',
      'http://192.168.1.50:8000/v1/chat/completions',
      'http://[::1]:11434/api/chat',
      'http://[fc00::1]:8000/v1/chat/completions',
    ];

    for (const url of privateUrls) {
      expect(() => assertSafeEndpointUrl(url)).toThrow(ProviderError);
    }
  });

  it('allows explicitly allowlisted private hosts for local Ollama', () => {
    const parsed = assertSafeEndpointUrl('http://127.0.0.1:11434/api/chat', {
      allowedPrivateHosts: ['127.0.0.1', 'localhost'],
    });
    expect(parsed.port).toBe('11434');

    expect(() =>
      assertSafeEndpointUrl('http://192.168.1.50:11434/api/chat', {
        allowedPrivateHosts: ['127.0.0.1', 'localhost'],
      })
    ).toThrow(ProviderError);
  });
});
