// Request validation errors as people and programs read them: each line names the field, and an unknown field or
// kind is spelled out. For a body with several shapes (a plan), only the shape its `kind` picks is checked.
import type { ErrorObject } from 'ajv';
import { formatErrors } from '../contracts/validate.js';

interface Tagged {
  discriminator?: { propertyName: string };
  oneOf?: { properties?: Record<string, { const?: string; enum?: readonly string[] }> }[];
}

export function requestProblems(errors: ErrorObject[], body: unknown): string[] {
  return errors.flatMap((e) => {
    if (e.keyword !== 'discriminator') return formatErrors([e]);
    const schema = body as Tagged;
    const tag = schema.discriminator?.propertyName ?? 'kind';
    const allowed = (schema.oneOf ?? []).flatMap((s) => s.properties?.[tag]?.enum ?? [s.properties?.[tag]?.const ?? '']);
    return [`/${tag}: must be one of ${allowed.join(', ')}`];
  });
}
