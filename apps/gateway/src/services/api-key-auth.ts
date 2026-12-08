import { createHash, timingSafeEqual } from 'node:crypto';

export interface ApiKeyEntry {
  id: string;
  projectId: string;
  secret: string;
}

export interface AuthContext {
  keyId: string;
  projectId: string;
}

interface HashedKeyRecord {
  id: string;
  projectId: string;
  digest: Buffer;
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

export class ApiKeyAuthenticator {
  private readonly records: HashedKeyRecord[];

  constructor(entries: ApiKeyEntry[]) {
    this.records = entries
      .filter((entry) => entry.secret.trim().length > 0)
      .map((entry) => ({
        id: entry.id,
        projectId: entry.projectId,
        digest: sha256(entry.secret.trim()),
      }));
  }

  hasConfiguredKeys(): boolean {
    return this.records.length > 0;
  }

  verify(rawToken: string | undefined): AuthContext | null {
    if (!rawToken || this.records.length === 0) {
      return null;
    }
    const candidateDigest = sha256(rawToken.trim());
    let matched: AuthContext | null = null;

    // Constant-time scan over all configured keys to avoid timing leaks on key count/position.
    for (const record of this.records) {
      if (timingSafeEqual(candidateDigest, record.digest)) {
        matched = { keyId: record.id, projectId: record.projectId };
      }
    }

    return matched;
  }

  extractTokenFromHeaders(headers: {
    authorization?: string;
    'x-api-key'?: string;
  }): string | undefined {
    const authHeader = headers.authorization;
    if (typeof authHeader === 'string') {
      const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
      if (match?.[1]) {
        return match[1].trim();
      }
    }
    const xApiKey = headers['x-api-key'];
    if (typeof xApiKey === 'string' && xApiKey.trim().length > 0) {
      return xApiKey.trim();
    }
    return undefined;
  }
}
