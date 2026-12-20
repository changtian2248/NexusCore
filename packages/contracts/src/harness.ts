import { z } from "zod";

export const AUTH_STATES = ["configured", "missing", "blocked", "unknown"] as const;
export type AuthState = (typeof AUTH_STATES)[number];

export const AVAILABILITIES = [
  "ready",
  "not_installed",
  "not_configured",
  "blocked",
  "unsupported",
] as const;
export type Availability = (typeof AVAILABILITIES)[number];

export const harnessCapabilitiesSchema = z.object({
  streaming: z.boolean(),
  resume: z.boolean(),
  cancel: z.boolean(),
  models: z.boolean(),
  slots: z.boolean(),
  profiles: z.boolean(),
  permission_modes: z.array(z.string()),
  efforts: z.array(z.string()),
});

export type HarnessCapabilities = z.infer<typeof harnessCapabilitiesSchema>;

export const harnessModelSchema = z.object({
  id: z.string(),
  label: z.string(),
  is_default: z.boolean().optional(),
});

export type HarnessModel = z.infer<typeof harnessModelSchema>;

export const harnessDescriptorSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  installed: z.boolean(),
  version: z.string().nullable(),
  auth_state: z.enum(AUTH_STATES),
  availability: z.enum(AVAILABILITIES),
  unavailable_reason: z.string().nullable(),
  capabilities: harnessCapabilitiesSchema,
  models: z.array(harnessModelSchema),
});

export type HarnessDescriptor = z.infer<typeof harnessDescriptorSchema>;
