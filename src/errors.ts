import type { PartialResources, Provider, StepName } from './types.js';

export class ValidationError extends Error {
  override name = 'ValidationError';
}

function detailOf(body: unknown): string {
  if (body && typeof body === 'object') {
    const b = body as Record<string, unknown>;
    const nested = b.error && typeof b.error === 'object' ? (b.error as Record<string, unknown>).message : undefined;
    const msg = typeof b.message === 'string' ? b.message : typeof nested === 'string' ? nested : undefined;
    if (msg) return `: ${msg.slice(0, 200)}`;
  }
  return '';
}

/** A provider API answered with an error. Never carries request headers or bodies. */
export class ApiError extends Error {
  override name = 'ApiError';
  constructor(
    readonly provider: Provider,
    readonly status: number,
    readonly method: string,
    readonly path: string,
    readonly body: unknown,
  ) {
    super(`${provider} ${method} ${path} failed with ${status}${detailOf(body)}`);
  }
}

export class ConflictError extends Error {
  override name = 'ConflictError';
}

export class NotFoundError extends Error {
  override name = 'NotFoundError';
}

/** A safety limit (project count, parallel provisioning) was hit. */
export class LimitError extends Error {
  override name = 'LimitError';
}

export class TimeoutError extends Error {
  override name = 'TimeoutError';
}

/**
 * A step failed part-way. `partial` lists what already exists, so a person or a
 * later cleanup can deal with it. Nothing is deleted automatically.
 */
export class ProvisionError extends Error {
  override name = 'ProvisionError';
  constructor(
    readonly step: StepName,
    readonly partial: PartialResources,
    override readonly cause: unknown,
  ) {
    super(`Provisioning failed at "${step}": ${cause instanceof Error ? cause.message : String(cause)}`);
  }
}
