import {
  PolicyDocumentSchema,
  type DataSensitivity,
  type DefaultStrategyPolicy,
  type ExecutionTier,
  type HardConstraintPolicy,
  type PolicyCondition,
  type PolicyDocument,
  type ProviderType,
  type RoutingPolicy,
  type RoutingStrategy,
  type SoftPreferencePolicy,
  type TaskCategory,
} from '@arbitergate/contracts';

/**
 * Trusted policy evaluation context.
 * Threat Model T-02 (Prompt Injection Isolation):
 * Contains ONLY authenticated context, trusted HTTP headers, and structural request signals —
 * NEVER raw prompt text or model outputs.
 */
export interface PolicyEvaluationContext {
  projectId: string;
  environment: string;
  sensitivity?: DataSensitivity;
  taskCategory?: TaskCategory;
  requiresToolCalling: boolean;
  requiresStructuredOutput: boolean;
  requiresStreaming: boolean;
  estimatedInputTokens: number;
}

export interface PolicyConflict {
  code:
    | 'DUPLICATE_POLICY_ID'
    | 'CONFLICTING_EXECUTION_TIERS'
    | 'EXECUTION_PROVIDER_MISMATCH'
    | 'EMPTY_PROVIDER_INTERSECTION'
    | 'ALL_ALLOWED_PROVIDERS_BLOCKED'
    | 'EMPTY_MODEL_INTERSECTION'
    | 'ALL_ALLOWED_MODELS_BLOCKED';
  policyIds: string[];
  message: string;
}

export class PolicyValidationError extends Error {
  readonly conflicts: PolicyConflict[];

  constructor(conflicts: PolicyConflict[]) {
    super(
      `Invalid routing policy configuration (${conflicts.length} conflict(s)): ${conflicts
        .map((c) => `[${c.code}] ${c.message}`)
        .join('; ')}`
    );
    this.name = 'PolicyValidationError';
    this.conflicts = conflicts;
  }
}

export interface EvaluatedPolicies {
  hardConstraints: HardConstraintPolicy[];
  softPreferences: SoftPreferencePolicy[];
  defaultStrategy: RoutingStrategy;
  defaultStrategyPolicy?: DefaultStrategyPolicy;
}

const PROVIDER_EXECUTION_CAPABILITY: Record<ProviderType, ExecutionTier | 'both'> = {
  ollama: 'local',
  openai: 'cloud',
  deepseek: 'cloud',
  anthropic: 'cloud',
  gemini: 'cloud',
  'openai-compatible': 'both',
};

function providerSupportsExecution(provider: ProviderType, tier: ExecutionTier): boolean {
  const cap = PROVIDER_EXECUTION_CAPABILITY[provider];
  return cap === 'both' || cap === tier;
}

function toArray<T>(val: T | T[] | undefined): T[] | undefined {
  if (val === undefined) return undefined;
  return Array.isArray(val) ? val : [val];
}

function arrayIntersects<T>(a: T[] | undefined, b: T[] | undefined): boolean {
  if (!a || !b) return true;
  const setB = new Set(b);
  return a.some((item) => setB.has(item));
}

function conditionsCanOverlap(a?: PolicyCondition, b?: PolicyCondition): boolean {
  if (!a || !b) return true;
  if (a.projectId && b.projectId && a.projectId !== b.projectId) return false;
  if (a.environment && b.environment && a.environment !== b.environment) return false;
  if (!arrayIntersects(toArray(a.sensitivity), toArray(b.sensitivity))) return false;
  if (!arrayIntersects(toArray(a.taskCategory), toArray(b.taskCategory))) return false;
  if (
    a.requiresToolCalling !== undefined &&
    b.requiresToolCalling !== undefined &&
    a.requiresToolCalling !== b.requiresToolCalling
  ) {
    return false;
  }
  if (
    a.requiresStructuredOutput !== undefined &&
    b.requiresStructuredOutput !== undefined &&
    a.requiresStructuredOutput !== b.requiresStructuredOutput
  ) {
    return false;
  }
  if (
    a.requiresStreaming !== undefined &&
    b.requiresStreaming !== undefined &&
    a.requiresStreaming !== b.requiresStreaming
  ) {
    return false;
  }
  return true;
}

function checkHardConstraintSelfConflicts(policy: HardConstraintPolicy): PolicyConflict[] {
  const conflicts: PolicyConflict[] = [];
  const req = policy.require;

  if (req.execution && req.allowedProviders) {
    const compatible = req.allowedProviders.filter((p) =>
      providerSupportsExecution(p, req.execution!)
    );
    if (compatible.length === 0) {
      conflicts.push({
        code: 'EXECUTION_PROVIDER_MISMATCH',
        policyIds: [policy.id],
        message: `Policy "${policy.id}" requires execution="${req.execution}" but allowedProviders=[${req.allowedProviders.join(', ')}] contains no compatible provider.`,
      });
    }
  }

  if (req.allowedProviders && req.blockedProviders) {
    const blocked = new Set(req.blockedProviders);
    const remaining = req.allowedProviders.filter((p) => !blocked.has(p));
    if (remaining.length === 0) {
      conflicts.push({
        code: 'ALL_ALLOWED_PROVIDERS_BLOCKED',
        policyIds: [policy.id],
        message: `Policy "${policy.id}" blocks every provider listed in its own allowedProviders.`,
      });
    }
  }

  if (req.allowedModels && req.blockedModels) {
    const blocked = new Set(req.blockedModels);
    const remaining = req.allowedModels.filter((m) => !blocked.has(m));
    if (remaining.length === 0) {
      conflicts.push({
        code: 'ALL_ALLOWED_MODELS_BLOCKED',
        policyIds: [policy.id],
        message: `Policy "${policy.id}" blocks every model listed in its own allowedModels.`,
      });
    }
  }

  return conflicts;
}

function checkPairwiseHardConflicts(
  a: HardConstraintPolicy,
  b: HardConstraintPolicy
): PolicyConflict[] {
  if (!conditionsCanOverlap(a.when, b.when)) {
    return [];
  }

  const conflicts: PolicyConflict[] = [];
  const ids = [a.id, b.id];

  if (a.require.execution && b.require.execution && a.require.execution !== b.require.execution) {
    conflicts.push({
      code: 'CONFLICTING_EXECUTION_TIERS',
      policyIds: ids,
      message: `Overlapping hard constraints "${a.id}" (execution=${a.require.execution}) and "${b.id}" (execution=${b.require.execution}) cannot be satisfied simultaneously.`,
    });
  }

  if (a.require.execution && b.require.allowedProviders) {
    if (!b.require.allowedProviders.some((p) => providerSupportsExecution(p, a.require.execution!))) {
      conflicts.push({
        code: 'EXECUTION_PROVIDER_MISMATCH',
        policyIds: ids,
        message: `Overlapping hard constraints "${a.id}" (execution=${a.require.execution}) and "${b.id}" (allowedProviders=[${b.require.allowedProviders.join(', ')}]) have no compatible provider.`,
      });
    }
  }

  if (b.require.execution && a.require.allowedProviders) {
    if (!a.require.allowedProviders.some((p) => providerSupportsExecution(p, b.require.execution!))) {
      conflicts.push({
        code: 'EXECUTION_PROVIDER_MISMATCH',
        policyIds: ids,
        message: `Overlapping hard constraints "${b.id}" (execution=${b.require.execution}) and "${a.id}" (allowedProviders=[${a.require.allowedProviders.join(', ')}]) have no compatible provider.`,
      });
    }
  }

  if (a.require.allowedProviders && b.require.allowedProviders) {
    const setB = new Set(b.require.allowedProviders);
    const inter = a.require.allowedProviders.filter((p) => setB.has(p));
    if (inter.length === 0) {
      conflicts.push({
        code: 'EMPTY_PROVIDER_INTERSECTION',
        policyIds: ids,
        message: `Overlapping hard constraints "${a.id}" and "${b.id}" have disjoint allowedProviders.`,
      });
    }
  }

  if (a.require.allowedProviders && b.require.blockedProviders) {
    const blocked = new Set(b.require.blockedProviders);
    if (a.require.allowedProviders.every((p) => blocked.has(p))) {
      conflicts.push({
        code: 'ALL_ALLOWED_PROVIDERS_BLOCKED',
        policyIds: ids,
        message: `Hard constraint "${b.id}" blocks all providers allowed by "${a.id}".`,
      });
    }
  }

  if (b.require.allowedProviders && a.require.blockedProviders) {
    const blocked = new Set(a.require.blockedProviders);
    if (b.require.allowedProviders.every((p) => blocked.has(p))) {
      conflicts.push({
        code: 'ALL_ALLOWED_PROVIDERS_BLOCKED',
        policyIds: ids,
        message: `Hard constraint "${a.id}" blocks all providers allowed by "${b.id}".`,
      });
    }
  }

  if (a.require.allowedModels && b.require.allowedModels) {
    const setB = new Set(b.require.allowedModels);
    const inter = a.require.allowedModels.filter((m) => setB.has(m));
    if (inter.length === 0) {
      conflicts.push({
        code: 'EMPTY_MODEL_INTERSECTION',
        policyIds: ids,
        message: `Overlapping hard constraints "${a.id}" and "${b.id}" have disjoint allowedModels.`,
      });
    }
  }

  if (a.require.allowedModels && b.require.blockedModels) {
    const blocked = new Set(b.require.blockedModels);
    if (a.require.allowedModels.every((m) => blocked.has(m))) {
      conflicts.push({
        code: 'ALL_ALLOWED_MODELS_BLOCKED',
        policyIds: ids,
        message: `Hard constraint "${b.id}" blocks all models allowed by "${a.id}".`,
      });
    }
  }

  if (b.require.allowedModels && a.require.blockedModels) {
    const blocked = new Set(a.require.blockedModels);
    if (b.require.allowedModels.every((m) => blocked.has(m))) {
      conflicts.push({
        code: 'ALL_ALLOWED_MODELS_BLOCKED',
        policyIds: ids,
        message: `Hard constraint "${a.id}" blocks all models allowed by "${b.id}".`,
      });
    }
  }

  return conflicts;
}

export function validatePolicies(policies: RoutingPolicy[]): PolicyConflict[] {
  const conflicts: PolicyConflict[] = [];
  const seenIds = new Set<string>();

  for (const policy of policies) {
    if (seenIds.has(policy.id)) {
      conflicts.push({
        code: 'DUPLICATE_POLICY_ID',
        policyIds: [policy.id],
        message: `Duplicate policy id "${policy.id}".`,
      });
    }
    seenIds.add(policy.id);
  }

  const enabledHard = policies.filter(
    (p): p is HardConstraintPolicy => p.enabled && p.tier === 'hard_constraint'
  );

  for (const policy of enabledHard) {
    conflicts.push(...checkHardConstraintSelfConflicts(policy));
  }

  for (let i = 0; i < enabledHard.length; i++) {
    for (let j = i + 1; j < enabledHard.length; j++) {
      conflicts.push(...checkPairwiseHardConflicts(enabledHard[i]!, enabledHard[j]!));
    }
  }

  return conflicts;
}

function matchesCondition(
  condition: PolicyCondition | undefined,
  ctx: PolicyEvaluationContext
): boolean {
  if (!condition) {
    return true;
  }
  if (condition.projectId !== undefined && condition.projectId !== ctx.projectId) {
    return false;
  }
  if (condition.environment !== undefined && condition.environment !== ctx.environment) {
    return false;
  }
  if (condition.sensitivity !== undefined) {
    const allowed = toArray(condition.sensitivity)!;
    if (!ctx.sensitivity || !allowed.includes(ctx.sensitivity)) {
      return false;
    }
  }
  if (condition.taskCategory !== undefined) {
    const allowed = toArray(condition.taskCategory)!;
    if (!ctx.taskCategory || !allowed.includes(ctx.taskCategory)) {
      return false;
    }
  }
  if (
    condition.requiresToolCalling !== undefined &&
    condition.requiresToolCalling !== ctx.requiresToolCalling
  ) {
    return false;
  }
  if (
    condition.requiresStructuredOutput !== undefined &&
    condition.requiresStructuredOutput !== ctx.requiresStructuredOutput
  ) {
    return false;
  }
  if (
    condition.requiresStreaming !== undefined &&
    condition.requiresStreaming !== ctx.requiresStreaming
  ) {
    return false;
  }
  if (
    condition.minContextTokens !== undefined &&
    ctx.estimatedInputTokens < condition.minContextTokens
  ) {
    return false;
  }
  return true;
}

export const DEFAULT_SECURITY_POLICIES: RoutingPolicy[] = [
  {
    id: 'restricted-local-only',
    description: 'Fail-closed local-only execution for restricted sensitivity requests (Threat Model T-01).',
    tier: 'hard_constraint',
    enabled: true,
    priority: 1000,
    when: { sensitivity: 'restricted' },
    require: { execution: 'local' },
  },
];

export class PolicyEngine {
  private policies: RoutingPolicy[];
  private readonly fallbackDefaultStrategy: RoutingStrategy;

  constructor(
    policies: RoutingPolicy[] = DEFAULT_SECURITY_POLICIES,
    options: { fallbackDefaultStrategy?: RoutingStrategy } = {}
  ) {
    this.policies = [];
    this.replacePolicies(policies);
    this.fallbackDefaultStrategy = options.fallbackDefaultStrategy ?? 'explicit';
  }

  static fromDocument(
    doc: PolicyDocument,
    options?: { fallbackDefaultStrategy?: RoutingStrategy }
  ): PolicyEngine {
    const parsed = PolicyDocumentSchema.parse(doc);
    return new PolicyEngine(parsed.policies, options);
  }

  listPolicies(): RoutingPolicy[] {
    return [...this.policies];
  }

  /**
   * Atomically validates and replaces the active policy set.
   * Throws `PolicyValidationError` on any conflict without mutating existing live policies.
   */
  replacePolicies(policies: RoutingPolicy[]): RoutingPolicy[] {
    const validatedDoc = PolicyDocumentSchema.parse({ version: '1.0', policies });
    const conflicts = validatePolicies(validatedDoc.policies);
    if (conflicts.length > 0) {
      throw new PolicyValidationError(conflicts);
    }
    this.policies = [...validatedDoc.policies].sort((a, b) => {
      if (b.priority !== a.priority) {
        return b.priority - a.priority;
      }
      return a.id.localeCompare(b.id);
    });
    return this.listPolicies();
  }

  /**
   * Atomically creates or updates a single policy by ID after full conflict validation.
   */
  upsertPolicy(policy: RoutingPolicy): RoutingPolicy[] {
    const next = this.policies.filter((p) => p.id !== policy.id);
    next.push(policy);
    return this.replacePolicies(next);
  }

  /**
   * Removes a policy by ID. Returns true if removed, false if not found.
   */
  deletePolicy(policyId: string): boolean {
    const next = this.policies.filter((p) => p.id !== policyId);
    if (next.length === this.policies.length) {
      return false;
    }
    this.replacePolicies(next);
    return true;
  }

  evaluate(context: PolicyEvaluationContext): EvaluatedPolicies {
    const hardConstraints: HardConstraintPolicy[] = [];
    const softPreferences: SoftPreferencePolicy[] = [];
    const defaultStrategies: DefaultStrategyPolicy[] = [];

    for (const policy of this.policies) {
      if (!policy.enabled) {
        continue;
      }
      if (!matchesCondition(policy.when, context)) {
        continue;
      }

      if (policy.tier === 'hard_constraint') {
        hardConstraints.push(policy);
      } else if (policy.tier === 'soft_preference') {
        softPreferences.push(policy);
      } else {
        defaultStrategies.push(policy);
      }
    }

    const winningDefault = defaultStrategies[0];
    return {
      hardConstraints,
      softPreferences,
      defaultStrategy: winningDefault?.strategy ?? this.fallbackDefaultStrategy,
      ...(winningDefault ? { defaultStrategyPolicy: winningDefault } : {}),
    };
  }
}
