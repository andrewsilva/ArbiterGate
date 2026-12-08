import {
  ModelDescriptorSchema,
  type ExecutionTier,
  type ModelDescriptor,
  type ProviderType,
} from '@arbitergate/contracts';

export interface TokenCostEstimate {
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  pricingVersion: string;
}

export class ModelRegistry {
  private readonly models = new Map<string, ModelDescriptor>();

  constructor(initialModels: ModelDescriptor[] = []) {
    for (const model of initialModels) {
      this.register(model);
    }
  }

  register(input: ModelDescriptor): ModelDescriptor {
    const validated = ModelDescriptorSchema.parse(input);
    this.models.set(validated.id, validated);
    return validated;
  }

  unregister(modelId: string): boolean {
    return this.models.delete(modelId);
  }

  get(modelId: string): ModelDescriptor | undefined {
    return this.models.get(modelId);
  }

  /**
   * Resolves a model by canonical ID (`provider/model`) or unambiguous `providerModelId` alias.
   */
  resolve(requestedModel: string): ModelDescriptor | undefined {
    const exact = this.models.get(requestedModel);
    if (exact) {
      return exact;
    }

    const aliasMatches: ModelDescriptor[] = [];
    for (const descriptor of this.models.values()) {
      if (descriptor.providerModelId === requestedModel) {
        aliasMatches.push(descriptor);
      }
    }
    return aliasMatches.length === 1 ? aliasMatches[0] : undefined;
  }

  listAll(): ModelDescriptor[] {
    return Array.from(this.models.values()).sort((a, b) => {
      if (b.priority !== a.priority) {
        return b.priority - a.priority;
      }
      return a.id.localeCompare(b.id);
    });
  }

  listEnabled(): ModelDescriptor[] {
    return this.listAll().filter((m) => m.enabled);
  }

  listByExecution(execution: ExecutionTier): ModelDescriptor[] {
    return this.listAll().filter((m) => m.capabilities.execution === execution);
  }

  listByProvider(provider: ProviderType): ModelDescriptor[] {
    return this.listAll().filter((m) => m.provider === provider);
  }

  size(): number {
    return this.models.size;
  }

  estimateCost(
    model: ModelDescriptor,
    estimatedInputTokens: number,
    estimatedOutputTokens: number
  ): TokenCostEstimate {
    const inputTokens = Math.max(0, Math.round(estimatedInputTokens));
    const outputTokens = Math.max(0, Math.round(estimatedOutputTokens));
    const inputCost = (inputTokens / 1_000_000) * model.pricing.inputPer1MUsd;
    const outputCost = (outputTokens / 1_000_000) * model.pricing.outputPer1MUsd;
    const estimatedCostUsd = Math.round((inputCost + outputCost) * 1e9) / 1e9;

    return {
      inputTokens,
      outputTokens,
      estimatedCostUsd,
      pricingVersion: model.pricing.version,
    };
  }
}
