import type { RoutingPolicy } from '@arbitergate/contracts';
import { describe, expect, it } from 'vitest';
import { PolicyEngine, PolicyValidationError, validatePolicies } from '../index.js';

describe('PolicyEngine', () => {
  it('enforces tier precedence: hard_constraint > soft_preference > default_strategy', () => {
    const policies: RoutingPolicy[] = [
      {
        id: 'default-cost',
        tier: 'default_strategy',
        enabled: true,
        priority: 10,
        strategy: 'lowest-cost',
      },
      {
        id: 'prefer-deepseek',
        tier: 'soft_preference',
        enabled: true,
        priority: 50,
        when: { taskCategory: 'coding' },
        prefer: { strategy: 'priority', preferredProviders: ['deepseek'] },
      },
      {
        id: 'restricted-local',
        tier: 'hard_constraint',
        enabled: true,
        priority: 100,
        when: { sensitivity: 'restricted' },
        require: { execution: 'local', maxCostUsd: 0.01 },
      },
    ];

    const engine = new PolicyEngine(policies);
    const result = engine.evaluate({
      projectId: 'proj_1',
      environment: 'production',
      sensitivity: 'restricted',
      taskCategory: 'coding',
      requiresToolCalling: false,
      requiresStructuredOutput: false,
      requiresStreaming: false,
      estimatedInputTokens: 200,
    });

    expect(result.hardConstraints.map((p) => p.id)).toEqual(['restricted-local']);
    expect(result.softPreferences.map((p) => p.id)).toEqual(['prefer-deepseek']);
    expect(result.defaultStrategy).toBe('lowest-cost');
  });

  it('rejects conflicting hard constraints at load time (execution=local vs allowedProviders=[anthropic])', () => {
    const selfConflict: RoutingPolicy[] = [
      {
        id: 'impossible-rule',
        tier: 'hard_constraint',
        enabled: true,
        priority: 100,
        require: { execution: 'local', allowedProviders: ['anthropic'] },
      },
    ];

    expect(() => new PolicyEngine(selfConflict)).toThrow(PolicyValidationError);
    expect(validatePolicies(selfConflict)[0]?.code).toBe('EXECUTION_PROVIDER_MISMATCH');

    const pairwiseConflict: RoutingPolicy[] = [
      {
        id: 'force-local',
        tier: 'hard_constraint',
        enabled: true,
        priority: 100,
        when: { sensitivity: 'restricted' },
        require: { execution: 'local' },
      },
      {
        id: 'force-anthropic',
        tier: 'hard_constraint',
        enabled: true,
        priority: 90,
        when: { sensitivity: 'restricted' },
        require: { allowedProviders: ['anthropic'] },
      },
    ];

    expect(() => new PolicyEngine(pairwiseConflict)).toThrow(PolicyValidationError);
  });

  it('allows mutually exclusive hard constraints when their `when` conditions do not overlap', () => {
    const policies: RoutingPolicy[] = [
      {
        id: 'restricted-local',
        tier: 'hard_constraint',
        enabled: true,
        priority: 100,
        when: { sensitivity: 'restricted' },
        require: { execution: 'local' },
      },
      {
        id: 'public-cloud',
        tier: 'hard_constraint',
        enabled: true,
        priority: 90,
        when: { sensitivity: 'public' },
        require: { execution: 'cloud', allowedProviders: ['anthropic', 'deepseek'] },
      },
    ];

    expect(validatePolicies(policies)).toEqual([]);
    expect(() => new PolicyEngine(policies)).not.toThrow();
  });

  it('detects duplicate IDs and blocked-all-allowed contradictions', () => {
    const dupes: RoutingPolicy[] = [
      { id: 'dup', tier: 'default_strategy', enabled: true, priority: 1, strategy: 'priority' },
      { id: 'dup', tier: 'default_strategy', enabled: true, priority: 2, strategy: 'lowest-cost' },
    ];
    expect(validatePolicies(dupes).some((c) => c.code === 'DUPLICATE_POLICY_ID')).toBe(true);

    const blockedAll: RoutingPolicy[] = [
      {
        id: 'allow-ds',
        tier: 'hard_constraint',
        enabled: true,
        priority: 10,
        require: { allowedProviders: ['deepseek'] },
      },
      {
        id: 'block-ds',
        tier: 'hard_constraint',
        enabled: true,
        priority: 20,
        require: { blockedProviders: ['deepseek'] },
      },
    ];
    expect(validatePolicies(blockedAll).some((c) => c.code === 'ALL_ALLOWED_PROVIDERS_BLOCKED')).toBe(
      true
    );
  });
});
