import type {
  ChatCompletionRequest,
  TaskCategory,
  TaskClassification,
  TaskComplexity,
} from '@arbitergate/contracts';
import type { RoutingClock } from '../ports.js';

export interface TaskClassifierPort {
  classify(
    request: ChatCompletionRequest,
    options?: { explicitTaskCategory?: TaskCategory; clock?: RoutingClock }
  ): TaskClassification;
}

interface WeightedPattern {
  regex: RegExp;
  weight: number;
  signal: string;
}

const CATEGORY_PATTERNS: Record<Exclude<TaskCategory, 'general'>, WeightedPattern[]> = {
  tool_calling: [
    {
      regex: /\b(call tool|invoke function|use the tool|function call|lookup via tool|search tool)\b/i,
      weight: 2.2,
      signal: 'keyword:tool_invocation',
    },
  ],
  coding: [
    { regex: /```[\s\S]*?```/, weight: 2.8, signal: 'structure:code_fence' },
    {
      regex:
        /\b(refactor|typescript|javascript|python|golang|rust|java|sql|regex|compile|stack trace|unit test|dockerfile|kubernetes|webpack|eslint|async\/await|graphql|api endpoint|bug fix|debug)\b/i,
      weight: 2.2,
      signal: 'keyword:coding_terms',
    },
    {
      regex:
        /\b(implement a|write a function|fix this code|code review|class |interface |const |def |SELECT .+ FROM |CREATE TABLE)\b/i,
      weight: 2.0,
      signal: 'keyword:code_syntax',
    },
  ],
  classification: [
    {
      regex:
        /\b(classify|categorize|sentiment|label this|triage|intent detection|spam|ham|positive|negative|neutral|classifique|categorize|sentimento|triagem)\b/i,
      weight: 2.4,
      signal: 'keyword:classification',
    },
    {
      regex: /\b(choose one of|one of the following|return only the label|single label|routing tag)\b/i,
      weight: 2.0,
      signal: 'keyword:label_selection',
    },
  ],
  extraction: [
    {
      regex:
        /\b(extract|parse|named entities|key-value|invoice|receipt|structured json|fields from|extraia|extração|entidades|nota fiscal)\b/i,
      weight: 2.4,
      signal: 'keyword:extraction',
    },
    {
      regex: /\b(output json|return json|json object with|schema fields|convert to json)\b/i,
      weight: 1.8,
      signal: 'keyword:json_extraction',
    },
  ],
  summarization: [
    {
      regex:
        /\b(summarize|summary|tl;dr|tldr|bullet points|key takeaways|executive summary|condense|resuma|resumo|síntese|pontos principais)\b/i,
      weight: 2.6,
      signal: 'keyword:summarization',
    },
  ],
  reasoning: [
    {
      regex:
        /\b(prove|theorem|derive|step by step|step-by-step|trade-offs|tradeoffs|root cause|architecture design|system design|compare and contrast|big-o|time complexity|mathematical|logical fallacy|raciocine|arquitetura|causa raiz)\b/i,
      weight: 2.3,
      signal: 'keyword:reasoning',
    },
    {
      regex: /\b(analyze why|evaluate the risks|design a distributed|formal verification|invariant)\b/i,
      weight: 2.1,
      signal: 'keyword:deep_analysis',
    },
  ],
  creative: [
    {
      regex:
        /\b(write a story|poem|haiku|slogan|tagline|marketing copy|blog post|creative writing|brainstorm names|metaphor|história|poema|campanha)\b/i,
      weight: 2.5,
      signal: 'keyword:creative',
    },
  ],
};

function extractPlainText(request: ChatCompletionRequest): string {
  const parts: string[] = [];
  for (const msg of request.messages) {
    if (typeof msg.content === 'string') {
      parts.push(msg.content);
    } else if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block.type === 'text' && block.text) {
          parts.push(block.text);
        }
      }
    }
  }
  return parts.join('\n');
}

function estimateComplexity(
  request: ChatCompletionRequest,
  text: string,
  category: TaskCategory
): TaskComplexity {
  const approxTokens = Math.ceil(text.length / 4);
  const messageCount = request.messages.length;
  const hasTools = Boolean(request.tools && request.tools.length > 0);
  const hasJsonSchema = request.response_format?.type === 'json_schema';
  const hasCodeFence = /```[\s\S]*?```/.test(text);

  let complexityPoints = 0;
  if (approxTokens > 800) complexityPoints += 2;
  else if (approxTokens > 200) complexityPoints += 1;

  if (messageCount >= 6) complexityPoints += 1;
  if (hasTools) complexityPoints += 1;
  if (hasJsonSchema) complexityPoints += 1;
  if (hasCodeFence) complexityPoints += 1;
  if (category === 'reasoning' || category === 'coding') complexityPoints += 1;
  if ((request.max_tokens ?? 0) >= 1500) complexityPoints += 1;

  if (complexityPoints >= 3) return 'high';
  if (complexityPoints >= 1) return 'medium';
  return 'low';
}

/**
 * Deterministic, zero-dependency, sub-millisecond task & complexity classifier (Phase 5).
 *
 * Security invariant (ADR-0005 / Threat Model T-02):
 * Prompt-derived classification is strictly a non-authoritative routing hint (used for
 * evaluation_driven scoring / capability weighting) and NEVER weakens hard_constraint policies.
 */
export class DeterministicTaskClassifier implements TaskClassifierPort {
  classify(
    request: ChatCompletionRequest,
    options?: { explicitTaskCategory?: TaskCategory; clock?: RoutingClock }
  ): TaskClassification {
    const nowMs = options?.clock ? () => options.clock!.nowMs() : () => performance.now();
    const start = nowMs();
    const text = extractPlainText(request);

    if (options?.explicitTaskCategory) {
      const complexity = estimateComplexity(request, text, options.explicitTaskCategory);
      return {
        category: options.explicitTaskCategory,
        complexity,
        confidence: 1,
        source: 'explicit_header',
        signals: [`header:x-arbiter-task=${options.explicitTaskCategory}`],
        latencyMs: Math.round((nowMs() - start) * 1000) / 1000,
      };
    }

    const scores = new Map<TaskCategory, number>([
      ['tool_calling', 0],
      ['coding', 0],
      ['classification', 0],
      ['extraction', 0],
      ['summarization', 0],
      ['reasoning', 0],
      ['creative', 0],
      ['general', 0.5],
    ]);
    const matchedSignals: string[] = [];

    // Deterministic structural signals (highest reliability)
    if (request.tools && request.tools.length > 0) {
      scores.set('tool_calling', (scores.get('tool_calling') ?? 0) + 4.0);
      matchedSignals.push(`structure:tools_count=${request.tools.length}`);
    }
    if (
      request.response_format?.type === 'json_schema' ||
      request.response_format?.type === 'json_object'
    ) {
      scores.set('extraction', (scores.get('extraction') ?? 0) + 1.8);
      matchedSignals.push(`structure:response_format=${request.response_format.type}`);
    }

    // Weighted lexical & structural heuristics
    for (const [category, patterns] of Object.entries(CATEGORY_PATTERNS) as Array<
      [Exclude<TaskCategory, 'general'>, WeightedPattern[]]
    >) {
      for (const pattern of patterns) {
        if (pattern.regex.test(text)) {
          scores.set(category, (scores.get(category) ?? 0) + pattern.weight);
          matchedSignals.push(`${category}:${pattern.signal}`);
        }
      }
    }

    // Deterministic tie-breaking order
    const ordered: Array<[TaskCategory, number]> = [...scores.entries()].sort((a, b) => {
      if (b[1] !== a[1]) return b[1] - a[1];
      return a[0].localeCompare(b[0]);
    });

    const [topCategory, topScore] = ordered[0] ?? ['general', 0.5];
    const secondScore = ordered[1]?.[1] ?? 0;

    let confidence: number;
    if (topCategory === 'general') {
      confidence = 0.55;
      matchedSignals.push('fallback:general');
    } else {
      const margin = Math.max(0, topScore - secondScore);
      confidence = Math.min(0.98, Math.round((0.55 + Math.min(0.43, margin * 0.12)) * 100) / 100);
    }

    const complexity = estimateComplexity(request, text, topCategory);
    const source =
      matchedSignals.some((s) => s.startsWith('structure:')) &&
      !matchedSignals.some((s) => s.includes(':keyword:'))
        ? 'deterministic'
        : 'lightweight_scorer';

    return {
      category: topCategory,
      complexity,
      confidence,
      source,
      signals: matchedSignals.slice(0, 8),
      latencyMs: Math.round((nowMs() - start) * 1000) / 1000,
    };
  }
}
