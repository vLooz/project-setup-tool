import { ValidationError } from './errors.js';

/** Frankfurt. The agreed default for every new project. */
export const DEFAULT_REGION = 'eu-central-1';

/** Supabase region codes this tool will provision in: European regions only. */
export const EUROPEAN_REGIONS: Readonly<Record<string, string>> = {
  'eu-central-1': 'Frankfurt',
  'eu-central-2': 'Zurich',
  'eu-west-1': 'Ireland',
  'eu-west-2': 'London',
  'eu-west-3': 'Paris',
  'eu-north-1': 'Stockholm',
};

export function resolveRegion(region: string | undefined, fallback: string = DEFAULT_REGION): string {
  const code = region ?? fallback;
  if (!Object.hasOwn(EUROPEAN_REGIONS, code)) {
    throw new ValidationError(
      `Region "${code}" is not allowed. Use one of: ${Object.keys(EUROPEAN_REGIONS).join(', ')}.`,
    );
  }
  return code;
}
