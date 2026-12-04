import { z } from "zod";

/**
 * Config accepted from Content Portal for an integration-managed campaign.
 * Deliberately a NARROW subset of app/api/automations/route.ts's own schema:
 * no postId / matchAnyPost / pendingNextReel / isActive — those are entirely
 * server-controlled for integration-managed rows (see automation-service.ts),
 * and no opening-DM / follow-gate / follow-up fields — "Multi-step automation
 * can be considered later" (E1 report, section 1). Accepting any of the
 * server-controlled fields from the request body is a 400, not a silent
 * ignore, so a caller never has a false impression its request took effect.
 */
export const externalAutomationConfigSchema = z
  .object({
    name: z.string().min(1).max(100),
    keywords: z.array(z.string().min(1).max(50)).max(10).default([]),
    matchAnyWord: z.boolean().default(false),
    wholeWordMatch: z.boolean().default(true),
    dmMessage: z.string().min(1).max(1000),
    publicReplyEnabled: z.boolean().default(false),
    publicReplyMessage: z.string().max(1000).optional().nullable(),
    publicReplyMessages: z.array(z.string().max(1000)).max(10).default([]),
    requireFollow: z.boolean().default(false),
    followPromptMessage: z.string().max(1000).optional().nullable(),
    followPromptButtonLabel: z.string().max(20).optional().nullable(),
    linkButtonLabel: z.string().max(20).optional().nullable(),
    trackedDestinationUrl: z.string().url().optional().nullable(),
    // Caller-supplied ordering token (Content Portal's own PostAutomation.configVersion) —
    // entirely optional, for full backward compatibility with any existing consumer that never
    // sends it (see updateAutomationConfig in automation-service.ts for the compare-and-swap
    // semantics this enables once present). Never required, never defaulted.
    callerRevision: z.number().int().nonnegative().optional(),
  })
  .strict()
  .refine((d) => d.matchAnyWord || d.keywords.length >= 1, {
    message: "Add at least one keyword, or set matchAnyWord",
    path: ["keywords"],
  });

export type ExternalAutomationConfig = z.infer<
  typeof externalAutomationConfigSchema
>;

export const prepareAutomationRequestSchema = z.object({
  externalRef: z.string().min(1).max(200),
  instagramAccountId: z.string().min(1),
  config: externalAutomationConfigSchema,
});

export const updateAutomationRequestSchema = z.object({
  config: externalAutomationConfigSchema,
});

export const activateAutomationRequestSchema = z.object({
  publishedUrl: z.string().url(),
  // Supporting context only (E1 §6/§9 requirement: never used as, or in place
  // of, the resolved native media id — see resolve-media.ts).
  publishedAt: z.string().datetime().optional(),
});
