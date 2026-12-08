import { createHash } from 'node:crypto';
import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
  DataSensitivity,
} from '@arbitergate/contracts';

export type ResponseCacheMode = 'exact' | 'semantic';

export interface ResponseCacheLookupInput {
  projectId: string;
  modelId: string;
  request: ChatCompletionRequest;
  sensitivity?: DataSensitivity;
  policyFingerprint?: string;
  bypass?: boolean;
}

export interface ResponseCacheHit {
  status: 'hit';
  matchType: 'exact' | 'semantic';
  similarity: number;
  response: ChatCompletionResponse;
}

export interface ResponseCacheMiss {
  status: 'miss' | 'bypass';
  reason?: string;
}

export type ResponseCacheLookupResult = ResponseCacheHit | ResponseCacheMiss;

export interface ResponseCacheStats {
  mode: ResponseCacheMode;
  hits: number;
  exactHits: number;
  semanticHits: number;
  misses: number;
  bypasses: number;
  stores: number;
  evictions: number;
  entries: number;
  hitRate: number;
}

export interface ResponseCachePort {
  lookup(input: ResponseCacheLookupInput): ResponseCacheLookupResult;
  store(input: ResponseCacheLookupInput, response: ChatCompletionResponse): boolean;
  getStats(): ResponseCacheStats;
  clear(): void;
}

export interface InMemoryResponseCacheOptions {
  mode?: ResponseCacheMode;
  maxEntries?: number;
  ttlMs?: number;
  /** Cosine similarity threshold for semantic mode (0..1, default 0.90). */
  similarityThreshold?: number;
  /** Maximum request temperature eligible for caching (default 0.2). */
  maxTemperature?: number;
  /** Default false: confidential/restricted requests are NEVER cached. */
  allowConfidentialCache?: boolean;
  nowMs?: () => number;
}

interface CacheEntry {
  exactKey: string;
  partitionKey: string;
  normalizedText: string;
  vector: Map<string, number>;
  vectorNorm: number;
  response: ChatCompletionResponse;
  expiresAtMs: number;
}

function extractCanonicalText(request: ChatCompletionRequest): string {
  const parts: string[] = [];
  for (const msg of request.messages) {
    const content =
      typeof msg.content === 'string'
        ? msg.content
        : Array.isArray(msg.content)
          ? msg.content
              .flatMap((p) => (p.type === 'text' ? [p.text] : []))
              .join(' ')
          : '';
    parts.push(`${msg.role}:${content.trim().replace(/\s+/g, ' ')}`);
  }
  return parts.join('\n');
}

function buildTokenVector(text: string): { vector: Map<string, number>; norm: number } {
  const cleaned = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const tokens = cleaned.length > 0 ? cleaned.split(' ') : [];
  const vector = new Map<string, number>();

  // Unigrams (weight 1.0) + Bigrams (weight 1.25) capture both vocabulary and word order
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    vector.set(tok, (vector.get(tok) ?? 0) + 1);
    if (i + 1 < tokens.length) {
      const bigram = `${tok}_${tokens[i + 1]!}`;
      vector.set(bigram, (vector.get(bigram) ?? 0) + 1.25);
    }
  }

  let sumSq = 0;
  for (const v of vector.values()) {
    sumSq += v * v;
  }
  return { vector, norm: Math.sqrt(sumSq) };
}

function cosineSimilarity(
  a: Map<string, number>,
  normA: number,
  b: Map<string, number>,
  normB: number
): number {
  if (normA === 0 || normB === 0) return 0;
  let dot = 0;
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a];
  for (const [key, val] of smaller.entries()) {
    const other = larger.get(key);
    if (other !== undefined) {
      dot += val * other;
    }
  }
  return dot / (normA * normB);
}

function computePartitionKey(input: ResponseCacheLookupInput): string {
  const payload = JSON.stringify({
    projectId: input.projectId,
    modelId: input.modelId,
    sensitivity: input.sensitivity ?? 'public',
    policyFingerprint: input.policyFingerprint ?? '',
    responseFormat: input.request.response_format ?? null,
    tools: input.request.tools?.map((t) => t.function.name) ?? [],
    maxTokens: input.request.max_tokens ?? null,
  });
  return createHash('sha256').update(payload).digest('hex').slice(0, 32);
}

function computeExactKey(partitionKey: string, canonicalText: string): string {
  return createHash('sha256').update(`${partitionKey}\n${canonicalText}`).digest('hex');
}

/**
 * Experimental Project-Scoped Exact & Lightweight Semantic Response Cache (Phase 5).
 *
 * Security & correctness guarantees:
 * - Strict tenant isolation: partitionKey includes projectId, modelId, sensitivity, and policyFingerprint.
 * - Confidential & restricted requests are bypassed by default (never stored or served).
 * - Streaming and high-temperature (> maxTemperature) requests are bypassed.
 * - Bounded LRU + TTL prevents unbounded memory growth.
 */
export class InMemoryResponseCache implements ResponseCachePort {
  private readonly mode: ResponseCacheMode;
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly similarityThreshold: number;
  private readonly maxTemperature: number;
  private readonly allowConfidentialCache: boolean;
  private readonly nowMs: () => number;

  private readonly entries = new Map<string, CacheEntry>();

  private exactHits = 0;
  private semanticHits = 0;
  private misses = 0;
  private bypasses = 0;
  private stores = 0;
  private evictions = 0;

  constructor(options: InMemoryResponseCacheOptions = {}) {
    this.mode = options.mode ?? 'exact';
    this.maxEntries = Math.max(1, options.maxEntries ?? 1_000);
    this.ttlMs = Math.max(1_000, options.ttlMs ?? 5 * 60 * 1_000);
    this.similarityThreshold = Math.min(1, Math.max(0.5, options.similarityThreshold ?? 0.9));
    this.maxTemperature = options.maxTemperature ?? 0.2;
    this.allowConfidentialCache = options.allowConfidentialCache ?? false;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  private checkBypassReason(input: ResponseCacheLookupInput): string | null {
    if (input.bypass) return 'explicit_bypass';
    if (input.request.stream === true) return 'streaming_not_cached';
    if (
      !this.allowConfidentialCache &&
      (input.sensitivity === 'restricted' || input.sensitivity === 'confidential')
    ) {
      return 'sensitive_data_not_cached';
    }
    if (
      input.request.temperature !== undefined &&
      input.request.temperature > this.maxTemperature
    ) {
      return 'temperature_too_high';
    }
    return null;
  }

  private pruneExpired(now: number): void {
    for (const [key, entry] of this.entries.entries()) {
      if (entry.expiresAtMs <= now) {
        this.entries.delete(key);
      }
    }
  }

  lookup(input: ResponseCacheLookupInput): ResponseCacheLookupResult {
    const bypassReason = this.checkBypassReason(input);
    if (bypassReason) {
      this.bypasses++;
      return { status: 'bypass', reason: bypassReason };
    }

    const now = this.nowMs();
    const partitionKey = computePartitionKey(input);
    const canonicalText = extractCanonicalText(input.request);
    const exactKey = computeExactKey(partitionKey, canonicalText);

    // 1. Exact O(1) lookup
    const exact = this.entries.get(exactKey);
    if (exact) {
      if (exact.expiresAtMs > now) {
        // Refresh LRU order
        this.entries.delete(exactKey);
        this.entries.set(exactKey, exact);
        this.exactHits++;
        return {
          status: 'hit',
          matchType: 'exact',
          similarity: 1,
          response: structuredClone(exact.response),
        };
      }
      this.entries.delete(exactKey);
    }

    // 2. Semantic lookup (strictly within same tenant + model + policy partition)
    if (this.mode === 'semantic') {
      const { vector, norm } = buildTokenVector(canonicalText);
      let bestEntry: CacheEntry | undefined;
      let bestSim = 0;

      for (const entry of this.entries.values()) {
        if (entry.partitionKey !== partitionKey) continue;
        if (entry.expiresAtMs <= now) continue;
        const sim = cosineSimilarity(vector, norm, entry.vector, entry.vectorNorm);
        if (sim >= this.similarityThreshold && sim > bestSim) {
          bestSim = sim;
          bestEntry = entry;
        }
      }

      if (bestEntry) {
        this.entries.delete(bestEntry.exactKey);
        this.entries.set(bestEntry.exactKey, bestEntry);
        this.semanticHits++;
        return {
          status: 'hit',
          matchType: 'semantic',
          similarity: Math.round(bestSim * 10_000) / 10_000,
          response: structuredClone(bestEntry.response),
        };
      }
    }

    this.misses++;
    return { status: 'miss' };
  }

  store(input: ResponseCacheLookupInput, response: ChatCompletionResponse): boolean {
    if (this.checkBypassReason(input) !== null) {
      return false;
    }

    const now = this.nowMs();
    this.pruneExpired(now);

    const partitionKey = computePartitionKey(input);
    const canonicalText = extractCanonicalText(input.request);
    const exactKey = computeExactKey(partitionKey, canonicalText);
    const { vector, norm } = buildTokenVector(canonicalText);

    if (this.entries.has(exactKey)) {
      this.entries.delete(exactKey);
    } else if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
        this.evictions++;
      }
    }

    this.entries.set(exactKey, {
      exactKey,
      partitionKey,
      normalizedText: canonicalText,
      vector,
      vectorNorm: norm,
      response: structuredClone(response),
      expiresAtMs: now + this.ttlMs,
    });
    this.stores++;
    return true;
  }

  getStats(): ResponseCacheStats {
    const hits = this.exactHits + this.semanticHits;
    const lookups = hits + this.misses;
    return {
      mode: this.mode,
      hits,
      exactHits: this.exactHits,
      semanticHits: this.semanticHits,
      misses: this.misses,
      bypasses: this.bypasses,
      stores: this.stores,
      evictions: this.evictions,
      entries: this.entries.size,
      hitRate: lookups > 0 ? Math.round((hits / lookups) * 10_000) / 10_000 : 0,
    };
  }

  clear(): void {
    this.entries.clear();
  }
}
