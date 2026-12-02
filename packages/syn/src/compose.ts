import { z } from 'zod';

const environment = z.union([
  z.array(z.string()),
  z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
]);

export const ComposeFileSchema = z
  .object({
    services: z.record(
      z.string(),
      z
        .object({
          command: z.union([z.string(), z.array(z.string())]).optional(),
          environment: environment.optional(),
        })
        .loose(),
    ),
  })
  .loose();
export type ComposeFile = z.infer<typeof ComposeFileSchema>;
export type ComposeService = ComposeFile['services'][string];

/** Compose environment as KEY -> raw value (null when only the key is listed). */
export function composeEnvironment(service: ComposeService): Map<string, string | null> {
  const result = new Map<string, string | null>();
  const declared = service.environment;
  if (declared === undefined) return result;
  if (Array.isArray(declared)) {
    for (const entry of declared) {
      const separator = entry.indexOf('=');
      if (separator === -1) result.set(entry, null);
      else result.set(entry.slice(0, separator), entry.slice(separator + 1));
    }
    return result;
  }
  for (const [key, value] of Object.entries(declared)) result.set(key, value === null ? null : String(value));
  return result;
}
