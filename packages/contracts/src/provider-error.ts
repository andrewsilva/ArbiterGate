import { z } from 'zod';
import { ProviderTypeSchema } from './model.js';

export const ProviderErrorCodeSchema = z.enum([
  'rate_limit',
  'timeout',
  'upstream_5xx',
  'auth_error',
  'invalid_request',
  'model_not_found',
  'ssrf_blocked',
  'network_error',
  'stream_aborted',
  'stream_error',
]);
export type ProviderErrorCode = z.infer<typeof ProviderErrorCodeSchema>;

export const NormalizedProviderErrorSchema = z.object({
  code: ProviderErrorCodeSchema,
  provider: ProviderTypeSchema,
  httpStatus: z.number().int().min(400).max(599),
  retryable: z.boolean(),
  message: z.string().min(1),
  upstreamStatus: z.number().int().optional(),
  retryAfterMs: z.number().nonnegative().optional(),
});
export type NormalizedProviderError = z.infer<typeof NormalizedProviderErrorSchema>;
