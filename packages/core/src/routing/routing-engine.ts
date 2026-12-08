import { randomUUID } from 'node:crypto';
import type {
  AppliedPolicy,
  CapabilityName,
  ChatCompletionRequest,
  EliminatedCandidate,
  EliminationReasonCode,
  HardConstraintPolicy,
  ModelDescriptor,
  RoutingDecisionTrace,
  RoutingStrategy,
  SoftPreferencePolicy,
} from '@arbitergate/contracts';
import {
  DeterministicTaskClassifier,
  type TaskClassifierPort,
} from '../classification/task-classifier.js';
import type { PolicyEngine } from '../policies/policy-engine.js';
import type {
  EvaluationProfilePort,
  IdGenerator,
  ModelHealthPort,
  RoutingClock,
} from '../ports.js';
import type { ModelRegistry } from '../registry/model-registry.js';
import {
  normalizeInferenceRequest,
  type NormalizedInferenceRequest,
  type TrustedRequestContext,
} from './request-normalizer.js';

export interface RoutingEngineOptions {
  registry: ModelRegistry;
  policyEngine: PolicyEngine;
  healthPort?: ModelHealthPort;
  evaluationProfilePort?: EvaluationProfilePort;
  taskClassifier?: TaskClassifierPort;
  clock?: RoutingClock;
  idGenerator?: IdGenerator;
}

export interface RoutingDecisionSuccess {
  ok: true;
  httpStatus: 200;
  selectedModel: ModelDescriptor;
  fallbackModels: ModelDescriptor[];
  trace: RoutingDecisionTrace;
}

export interface RoutingDecisionFailure {
  ok: false;
  httpStatus: 404 | 422 | 503;
  errorCode:
    | 'model_not_found'
    | 'no_policy_compliant_model'
    | 'all_compliant_models_unavailable';
  errorMessage: string;
  trace: RoutingDecisionTrace;
}

export type RoutingDecisionResult = RoutingDecisionSuccess | RoutingDecisionFailure;

interface CandidateEvaluation {
  descriptor: ModelDescriptor;
  estimatedCostUsd: number;
  p95LatencyMs: number;
}

const DEFAULT_CLOCK: RoutingClock = {
  nowMs: () => performance.now(),
  nowIso: () => new Date().toISOString(),
};

const DEFAULT_ID_GENERATOR: IdGenerator = {
  nextDecisionId: () => `dec_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
};

function defaultBaselineLatencyMs(model: ModelDescriptor): number {
  return model.capabilities.execution === 'local' ? 350 : 900;
}

function hasCapability(model: ModelDescriptor, capability: CapabilityName): boolean {
  switch (capability) {
    case 'streaming':
      return model.capabilities.streaming;
    case 'tool_calling':
      return model.capabilities.toolCalling;
    case 'structured_output':
      return model.capabilities.structuredOutput;
    case 'vision':
      return model.capabilities.vision;
    case 'reasoning':
      return model.capabilities.reasoning;
  }
}

function capabilityEliminationReason(capability: CapabilityName): EliminationReasonCode {
  switch (capability) {
    case 'streaming':
      return 'CAPABILITY_STREAMING_UNSUPPORTED';
    case 'tool_calling':
      return 'CAPABILITY_TOOL_CALLING_UNSUPPORTED';
    case 'structured_output':
      return 'CAPABILITY_STRUCTURED_OUTPUT_UNSUPPORTED';
    case 'vision':
      return 'CAPABILITY_VISION_UNSUPPORTED';
    case 'reasoning':
      return 'POLICY_MODEL_NOT_ALLOWED';
  }
}

function checkHardConstraintForModel(
  model: ModelDescriptor,
  costUsd: number,
  latencyMs: number,
  policy: HardConstraintPolicy
): { reason: EliminationReasonCode; detail: string } | null {
  const req = policy.require;

  if (req.execution && model.capabilities.execution !== req.execution) {
    return {
      reason:
        req.execution === 'local'
          ? 'POLICY_EXECUTION_LOCAL_REQUIRED'
          : 'POLICY_EXECUTION_CLOUD_REQUIRED',
      detail: `Model execution "${model.capabilities.execution}" violates required "${req.execution}".`,
    };
  }

  if (req.allowedProviders && !req.allowedProviders.includes(model.provider)) {
    return {
      reason: 'POLICY_PROVIDER_NOT_ALLOWED',
      detail: `Provider "${model.provider}" is not in allowedProviders.`,
    };
  }

  if (req.blockedProviders && req.blockedProviders.includes(model.provider)) {
    return {
      reason: 'POLICY_PROVIDER_BLOCKED',
      detail: `Provider "${model.provider}" is blocked by policy.`,
    };
  }

  if (
    req.allowedModels &&
    !req.allowedModels.includes(model.id) &&
    !req.allowedModels.includes(model.providerModelId)
  ) {
    return {
      reason: 'POLICY_MODEL_NOT_ALLOWED',
      detail: `Model "${model.id}" is not in allowedModels.`,
    };
  }

  if (
    req.blockedModels &&
    (req.blockedModels.includes(model.id) || req.blockedModels.includes(model.providerModelId))
  ) {
    return {
      reason: 'POLICY_MODEL_BLOCKED',
      detail: `Model "${model.id}" is blocked by policy.`,
    };
  }

  if (req.capabilities) {
    for (const cap of req.capabilities) {
      if (!hasCapability(model, cap)) {
        return {
          reason: capabilityEliminationReason(cap),
          detail: `Model "${model.id}" lacks required capability "${cap}".`,
        };
      }
    }
  }

  if (req.maxCostUsd !== undefined && costUsd > req.maxCostUsd) {
    return {
      reason: 'POLICY_MAX_COST_EXCEEDED',
      detail: `Estimated cost $${costUsd.toFixed(6)} exceeds maxCostUsd $${req.maxCostUsd}.`,
    };
  }

  if (req.maxLatencyMs !== undefined && latencyMs > req.maxLatencyMs) {
    return {
      reason: 'POLICY_MAX_LATENCY_EXCEEDED',
      detail: `Expected latency ${latencyMs}ms exceeds maxLatencyMs ${req.maxLatencyMs}ms.`,
    };
  }

  return null;
}

function checkRequestCapabilities(
  model: ModelDescriptor,
  normalized: NormalizedInferenceRequest
): { reason: EliminationReasonCode; detail: string } | null {
  if (normalized.requiresStreaming && !model.capabilities.streaming) {
    return {
      reason: 'CAPABILITY_STREAMING_UNSUPPORTED',
      detail: `Model "${model.id}" does not support streaming.`,
    };
  }
  if (normalized.requiresToolCalling && !model.capabilities.toolCalling) {
    return {
      reason: 'CAPABILITY_TOOL_CALLING_UNSUPPORTED',
      detail: `Model "${model.id}" does not support tool calling.`,
    };
  }
  if (normalized.requiresStructuredOutput && !model.capabilities.structuredOutput) {
    return {
      reason: 'CAPABILITY_STRUCTURED_OUTPUT_UNSUPPORTED',
      detail: `Model "${model.id}" does not support structured output.`,
    };
  }
  if (normalized.requiresVision && !model.capabilities.vision) {
    return {
      reason: 'CAPABILITY_VISION_UNSUPPORTED',
      detail: `Model "${model.id}" does not support vision inputs.`,
    };
  }
  const requiredContext = normalized.estimatedInputTokens + normalized.estimatedOutputTokens;
  if (requiredContext > model.capabilities.contextWindow) {
    return {
      reason: 'CAPABILITY_CONTEXT_WINDOW_EXCEEDED',
      detail: `Estimated request tokens (${requiredContext}) exceed context window (${model.capabilities.contextWindow}).`,
    };
  }
  return null;
}

function softPreferenceBonus(
  model: ModelDescriptor,
  softPreferences: SoftPreferencePolicy[]
): number {
  let bonus = 0;
  for (const pref of softPreferences) {
    if (pref.prefer.preferredModels?.includes(model.id)) {
      bonus += 0.05;
    }
    if (pref.prefer.preferredProviders?.includes(model.provider)) {
      bonus += 0.025;
    }
  }
  return Math.min(0.15, bonus);
}

function scoreCandidates(
  strategy: RoutingStrategy,
  candidates: CandidateEvaluation[],
  softPreferences: SoftPreferencePolicy[],
  normalized: NormalizedInferenceRequest
): Array<{ candidate: CandidateEvaluation; score: number }> {
  const maxCost = Math.max(...candidates.map((c) => c.estimatedCostUsd), 0.000001);
  const maxLatency = Math.max(...candidates.map((c) => c.p95LatencyMs), 1);
  const maxPriority = Math.max(...candidates.map((c) => Math.abs(c.descriptor.priority)), 1);
  const maxContext = Math.max(...candidates.map((c) => c.descriptor.capabilities.contextWindow), 1);

  return candidates
    .map((candidate) => {
      const m = candidate.descriptor;
      const bonus = softPreferenceBonus(m, softPreferences);
      let baseScore: number;

      switch (strategy) {
        case 'lowest-cost': {
          // 1.0 for $0, linearly decreasing toward 0.0 for highest-cost candidate
          baseScore = 1 - candidate.estimatedCostUsd / (maxCost * 1.01);
          break;
        }
        case 'lowest-latency': {
          baseScore = 1 - candidate.p95LatencyMs / (maxLatency * 1.01);
          break;
        }
        case 'local-first': {
          const localityScore = m.capabilities.execution === 'local' ? 0.8 : 0.2;
          const costFactor = (1 - candidate.estimatedCostUsd / (maxCost * 1.01)) * 0.15;
          const prioFactor = ((m.priority + maxPriority) / (2 * maxPriority)) * 0.05;
          baseScore = localityScore + costFactor + prioFactor;
          break;
        }
        case 'capability-based': {
          let capPoints = 0;
          if (m.capabilities.streaming) capPoints += 1;
          if (m.capabilities.toolCalling) capPoints += normalized.requiresToolCalling ? 3 : 1;
          if (m.capabilities.structuredOutput)
            capPoints += normalized.requiresStructuredOutput ? 3 : 1;
          if (m.capabilities.vision) capPoints += normalized.requiresVision ? 3 : 1;
          if (m.capabilities.reasoning)
            capPoints += normalized.taskCategory === 'reasoning' ? 3 : 1;
          const contextFactor = m.capabilities.contextWindow / maxContext;
          baseScore = (capPoints / 13) * 0.8 + contextFactor * 0.2;
          break;
        }
        case 'priority':
        case 'explicit':
        case 'evaluation_driven': {
          baseScore = (m.priority + maxPriority) / (2 * maxPriority);
          break;
        }
      }

      const roundedScore = Math.round(Math.min(1, Math.max(0, baseScore + bonus)) * 10_000) / 10_000;
      return { candidate, score: roundedScore };
    })
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (b.candidate.descriptor.priority !== a.candidate.descriptor.priority) {
        return b.candidate.descriptor.priority - a.candidate.descriptor.priority;
      }
      if (a.candidate.estimatedCostUsd !== b.candidate.estimatedCostUsd) {
        return a.candidate.estimatedCostUsd - b.candidate.estimatedCostUsd;
      }
      return a.candidate.descriptor.id.localeCompare(b.candidate.descriptor.id);
    });
}

/**
 * Deterministic 9-stage Routing Engine (Stages 1–8 produce a pure RoutingDecisionResult + trace;
 * Stage 9 execution runs in the gateway/resilience composition layer using `[selectedModel, ...fallbackModels]`).
 */
export class RoutingEngine {
  private readonly registry: ModelRegistry;
  private readonly policyEngine: PolicyEngine;
  private readonly healthPort?: ModelHealthPort;
  private readonly evaluationProfilePort?: EvaluationProfilePort;
  private readonly taskClassifier: TaskClassifierPort;
  private readonly clock: RoutingClock;
  private readonly idGenerator: IdGenerator;

  constructor(options: RoutingEngineOptions) {
    this.registry = options.registry;
    this.policyEngine = options.policyEngine;
    this.healthPort = options.healthPort;
    this.evaluationProfilePort = options.evaluationProfilePort;
    this.taskClassifier = options.taskClassifier ?? new DeterministicTaskClassifier();
    this.clock = options.clock ?? DEFAULT_CLOCK;
    this.idGenerator = options.idGenerator ?? DEFAULT_ID_GENERATOR;
  }

  route(rawRequest: ChatCompletionRequest, context: TrustedRequestContext): RoutingDecisionResult {
    const startMs = this.clock.nowMs();
    const decisionId = this.idGenerator.nextDecisionId();
    const timestamp = this.clock.nowIso();

    // Stage 1: Validate, Normalize & Classify Request
    const normalized = normalizeInferenceRequest(rawRequest, context);
    const taskClassification = this.taskClassifier.classify(rawRequest, {
      ...(normalized.taskCategory !== undefined
        ? { explicitTaskCategory: normalized.taskCategory }
        : {}),
      clock: this.clock,
    });
    const effectiveTaskCategory = normalized.taskCategory ?? taskClassification.category;

    // Stage 2: Resolve Applicable Policies (strictly from trusted context — T-02; never prompt-derived taskClassification)
    const evaluatedPolicies = this.policyEngine.evaluate({
      projectId: normalized.projectId,
      environment: normalized.environment,
      ...(normalized.sensitivity !== undefined ? { sensitivity: normalized.sensitivity } : {}),
      ...(normalized.taskCategory !== undefined ? { taskCategory: normalized.taskCategory } : {}),
      requiresToolCalling: normalized.requiresToolCalling,
      requiresStructuredOutput: normalized.requiresStructuredOutput,
      requiresStreaming: normalized.requiresStreaming,
      estimatedInputTokens: normalized.estimatedInputTokens,
    });

    const appliedPolicies: AppliedPolicy[] = [];
    const eliminatedCandidates: EliminatedCandidate[] = [];

    // Resolve active routing strategy
    const topSoftStrategy = evaluatedPolicies.softPreferences.find((p) => p.prefer.strategy);
    let strategy: RoutingStrategy;
    if (normalized.explicitStrategy) {
      strategy = normalized.explicitStrategy;
    } else if (topSoftStrategy?.prefer.strategy) {
      strategy = topSoftStrategy.prefer.strategy;
    } else if (normalized.requestedModel === 'auto') {
      strategy =
        evaluatedPolicies.defaultStrategy === 'explicit'
          ? 'priority'
          : evaluatedPolicies.defaultStrategy;
    } else {
      strategy = evaluatedPolicies.defaultStrategy;
    }

    const allModels = this.registry.listAll();
    const policyAndCapSurvivors: CandidateEvaluation[] = [];

    for (const model of allModels) {
      // Disabled check
      if (!model.enabled) {
        eliminatedCandidates.push({
          modelId: model.id,
          reason: 'MODEL_DISABLED',
          detail: 'Model is disabled in registry.',
        });
        continue;
      }

      const costEst = this.registry.estimateCost(
        model,
        normalized.estimatedInputTokens,
        normalized.estimatedOutputTokens
      );
      const health = this.healthPort?.getHealth(model.id);
      const p95LatencyMs = health?.p95LatencyMs ?? defaultBaselineLatencyMs(model);

      // Stage 3: Enforce Hard Constraints (intersected, fail-closed)
      let hardFailed = false;
      for (const policy of evaluatedPolicies.hardConstraints) {
        const violation = checkHardConstraintForModel(
          model,
          costEst.estimatedCostUsd,
          p95LatencyMs,
          policy
        );
        if (violation) {
          eliminatedCandidates.push({
            modelId: model.id,
            reason: violation.reason,
            policyId: policy.id,
            detail: violation.detail,
          });
          hardFailed = true;
          break;
        }
      }
      if (hardFailed) {
        continue;
      }

      // Request-level ceilings (trusted headers / hints)
      if (normalized.maxCostUsd !== undefined && costEst.estimatedCostUsd > normalized.maxCostUsd) {
        eliminatedCandidates.push({
          modelId: model.id,
          reason: 'POLICY_MAX_COST_EXCEEDED',
          detail: `Estimated cost $${costEst.estimatedCostUsd.toFixed(6)} exceeds request maxCostUsd $${normalized.maxCostUsd}.`,
        });
        continue;
      }
      if (normalized.maxLatencyMs !== undefined && p95LatencyMs > normalized.maxLatencyMs) {
        eliminatedCandidates.push({
          modelId: model.id,
          reason: 'POLICY_MAX_LATENCY_EXCEEDED',
          detail: `Expected latency ${p95LatencyMs}ms exceeds request maxLatencyMs ${normalized.maxLatencyMs}ms.`,
        });
        continue;
      }

      // Stage 4: Capability Filtering
      const capViolation = checkRequestCapabilities(model, normalized);
      if (capViolation) {
        eliminatedCandidates.push({
          modelId: model.id,
          reason: capViolation.reason,
          detail: capViolation.detail,
        });
        continue;
      }

      policyAndCapSurvivors.push({
        descriptor: model,
        estimatedCostUsd: costEst.estimatedCostUsd,
        p95LatencyMs,
      });
    }

    for (const hard of evaluatedPolicies.hardConstraints) {
      appliedPolicies.push({
        id: hard.id,
        tier: 'hard_constraint',
        effect: hard.require.execution
          ? `enforced_execution_${hard.require.execution}`
          : 'enforced_hard_constraint',
      });
    }

    // Stage 5: Operational Health Filtering
    const healthySurvivors: CandidateEvaluation[] = [];
    for (const candidate of policyAndCapSurvivors) {
      const modelId = candidate.descriptor.id;
      const health = this.healthPort?.getHealth(modelId);
      const isSimulatedUnavailable =
        normalized.unavailableModels.has(modelId) ||
        normalized.unavailableModels.has(candidate.descriptor.providerModelId);
      const isCircuitOpen =
        isSimulatedUnavailable ||
        health?.circuitState === 'OPEN' ||
        health?.available === false;

      if (isCircuitOpen) {
        eliminatedCandidates.push({
          modelId,
          reason: 'CIRCUIT_OPEN',
          detail: isSimulatedUnavailable
            ? 'Model marked unavailable in simulation.'
            : 'Model circuit breaker is OPEN or endpoint unavailable.',
        });
        continue;
      }

      healthySurvivors.push(candidate);
    }

    // Record soft preferences & default strategy applied
    for (const soft of evaluatedPolicies.softPreferences) {
      appliedPolicies.push({
        id: soft.id,
        tier: 'soft_preference',
        effect: soft.prefer.strategy
          ? `preferred_strategy_${soft.prefer.strategy}`
          : 'applied_preference_weighting',
      });
    }
    if (evaluatedPolicies.defaultStrategyPolicy && !normalized.explicitStrategy && !topSoftStrategy) {
      appliedPolicies.push({
        id: evaluatedPolicies.defaultStrategyPolicy.id,
        tier: 'default_strategy',
        effect: `default_strategy_${evaluatedPolicies.defaultStrategyPolicy.strategy}`,
      });
    }

    const buildTrace = (
      selected: RoutingDecisionTrace['selected'],
      fallbackOrder: string[],
      extras?: { evaluationProfileVersion?: string; fallbackReason?: string }
    ): RoutingDecisionTrace => ({
      decisionId,
      requestId: normalized.requestId,
      timestamp,
      strategy,
      taskCategory: effectiveTaskCategory,
      taskClassification,
      ...(normalized.sensitivity !== undefined ? { sensitivity: normalized.sensitivity } : {}),
      selected,
      fallbackOrder,
      appliedPolicies,
      eliminatedCandidates,
      ...(extras?.evaluationProfileVersion
        ? { evaluationProfileVersion: extras.evaluationProfileVersion }
        : {}),
      ...(extras?.fallbackReason ? { fallbackReason: extras.fallbackReason } : {}),
      decisionLatencyMs: Math.round((this.clock.nowMs() - startMs) * 1000) / 1000,
    });

    // Handle explicit strategy when a concrete model was requested
    if (strategy === 'explicit' && normalized.requestedModel !== 'auto') {
      const registeredTarget = this.registry.resolve(normalized.requestedModel);
      if (!registeredTarget) {
        return {
          ok: false,
          httpStatus: 404,
          errorCode: 'model_not_found',
          errorMessage: `Model "${normalized.requestedModel}" is not registered in ArbiterGate.`,
          trace: buildTrace(null, []),
        };
      }

      const survivingTarget = healthySurvivors.find(
        (c) => c.descriptor.id === registeredTarget.id
      );

      if (!survivingTarget) {
        const elimination = eliminatedCandidates.find((e) => e.modelId === registeredTarget.id);
        const isUnavailable = elimination?.reason === 'CIRCUIT_OPEN';
        return {
          ok: false,
          httpStatus: isUnavailable ? 503 : 422,
          errorCode: isUnavailable
            ? 'all_compliant_models_unavailable'
            : 'no_policy_compliant_model',
          errorMessage: isUnavailable
            ? `Requested model "${registeredTarget.id}" is currently unavailable (circuit OPEN).`
            : `Requested model "${registeredTarget.id}" violates active routing policy or capability constraints (${elimination?.reason ?? 'POLICY_MODEL_NOT_ALLOWED'}).`,
          trace: buildTrace(null, []),
        };
      }

      // Explicit strategy pins execution strictly to the requested model (no silent cross-model fallback)
      return {
        ok: true,
        httpStatus: 200,
        selectedModel: survivingTarget.descriptor,
        fallbackModels: [],
        trace: buildTrace(
          {
            modelId: survivingTarget.descriptor.id,
            provider: survivingTarget.descriptor.provider,
            execution: survivingTarget.descriptor.capabilities.execution,
            estimatedCostUsd: survivingTarget.estimatedCostUsd,
            score: 1,
          },
          []
        ),
      };
    }

    // Fail-closed when zero candidates survive Steps 3–5
    if (healthySurvivors.length === 0) {
      const allUnavailable = policyAndCapSurvivors.length > 0;
      return {
        ok: false,
        httpStatus: allUnavailable ? 503 : 422,
        errorCode: allUnavailable
          ? 'all_compliant_models_unavailable'
          : 'no_policy_compliant_model',
        errorMessage: allUnavailable
          ? 'All policy-compliant models are currently unavailable (circuit OPEN).'
          : 'No registered model satisfies active hard constraints and request capabilities.',
        trace: buildTrace(null, []),
      };
    }

    // Stage 6: Candidate Scoring (with closed-loop evaluation_driven support when profile exists)
    let evaluationProfileVersion: string | undefined;
    let fallbackReason: string | undefined;
    let ranked: Array<{ candidate: CandidateEvaluation; score: number }>;

    if (strategy === 'evaluation_driven') {
      const profile = this.evaluationProfilePort?.getProfile();
      const taskCategory = effectiveTaskCategory;
      const evalPref = evaluatedPolicies.softPreferences.find(
        (p) => p.prefer.strategy === 'evaluation_driven'
      )?.prefer;
      const minPassRate = evalPref?.minPassRate ?? 0.85;
      const minSampleSize = evalPref?.minSampleSize ?? 5;
      const optimizeFor = evalPref?.optimizeFor ?? 'cost';

      const evalQualified: Array<{
        candidate: CandidateEvaluation;
        passRate: number;
        adjustedPassRate: number;
        avgScore: number;
      }> = [];

      if (profile && taskCategory) {
        evaluationProfileVersion = profile.version;
        for (const candidate of healthySurvivors) {
          const metric = this.evaluationProfilePort?.getMetric(
            candidate.descriptor.id,
            taskCategory
          );
          if (!metric) continue;
          if (metric.sampleSize < minSampleSize) {
            eliminatedCandidates.push({
              modelId: candidate.descriptor.id,
              reason: 'EVAL_SAMPLE_SIZE_INSUFFICIENT',
              detail: `Sample size ${metric.sampleSize} < ${minSampleSize}.`,
            });
            continue;
          }
          if (metric.passRate < minPassRate) {
            eliminatedCandidates.push({
              modelId: candidate.descriptor.id,
              reason: 'EVAL_PASS_RATE_BELOW_THRESHOLD',
              detail: `Pass rate ${metric.passRate} < ${minPassRate}.`,
            });
            continue;
          }
          const confidenceWeight = Math.min(1, metric.sampleSize / Math.max(minSampleSize * 2, 10));
          const adjustedPassRate =
            minPassRate + (metric.passRate - minPassRate) * confidenceWeight;
          evalQualified.push({
            candidate,
            passRate: metric.passRate,
            adjustedPassRate,
            avgScore: metric.avgScore,
          });
        }
      }

      if (evalQualified.length > 0) {
        const maxCost = Math.max(
          ...evalQualified.map((q) => q.candidate.estimatedCostUsd),
          0.000001
        );
        const maxLatency = Math.max(
          ...evalQualified.map((q) => q.candidate.p95LatencyMs),
          1
        );
        ranked = evalQualified
          .map((q) => {
            let objectiveScore: number;
            if (optimizeFor === 'quality') {
              objectiveScore = q.avgScore * 0.6 + q.adjustedPassRate * 0.4;
            } else if (optimizeFor === 'latency') {
              objectiveScore =
                (1 - q.candidate.p95LatencyMs / (maxLatency * 1.01)) * 0.7 +
                q.adjustedPassRate * 0.3;
            } else if (optimizeFor === 'balanced') {
              const costScore = 1 - q.candidate.estimatedCostUsd / (maxCost * 1.01);
              objectiveScore = q.avgScore * 0.5 + costScore * 0.5;
            } else {
              const costScore = 1 - q.candidate.estimatedCostUsd / (maxCost * 1.01);
              objectiveScore = costScore * 0.75 + q.adjustedPassRate * 0.25;
            }
            return {
              candidate: q.candidate,
              score: Math.round(Math.min(1, Math.max(0, objectiveScore)) * 10_000) / 10_000,
            };
          })
          .sort((a, b) => {
            if (b.score !== a.score) return b.score - a.score;
            if (a.candidate.estimatedCostUsd !== b.candidate.estimatedCostUsd) {
              return a.candidate.estimatedCostUsd - b.candidate.estimatedCostUsd;
            }
            return a.candidate.descriptor.id.localeCompare(b.candidate.descriptor.id);
          });
      } else {
        fallbackReason = 'NO_EVAL_PROFILE_FOR_TASK';
        const secondary = evalPref?.secondaryStrategy ?? 'lowest-cost';
        ranked = scoreCandidates(
          secondary,
          healthySurvivors,
          evaluatedPolicies.softPreferences,
          { ...normalized, taskCategory: effectiveTaskCategory }
        );
      }
    } else {
      ranked = scoreCandidates(
        strategy,
        healthySurvivors,
        evaluatedPolicies.softPreferences,
        { ...normalized, taskCategory: effectiveTaskCategory }
      );
    }

    // Stage 7 & 8: Select Primary + Policy-Safe Fallback List + Emit RoutingDecisionTrace
    const winner = ranked[0]!;
    const fallbacks = ranked.slice(1);

    return {
      ok: true,
      httpStatus: 200,
      selectedModel: winner.candidate.descriptor,
      fallbackModels: fallbacks.map((f) => f.candidate.descriptor),
      trace: buildTrace(
        {
          modelId: winner.candidate.descriptor.id,
          provider: winner.candidate.descriptor.provider,
          execution: winner.candidate.descriptor.capabilities.execution,
          estimatedCostUsd: winner.candidate.estimatedCostUsd,
          score: winner.score,
        },
        fallbacks.map((f) => f.candidate.descriptor.id),
        {
          ...(evaluationProfileVersion ? { evaluationProfileVersion } : {}),
          ...(fallbackReason ? { fallbackReason } : {}),
        }
      ),
    };
  }
}
