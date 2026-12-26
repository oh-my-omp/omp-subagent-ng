import { z } from "@oh-my-pi/pi-coding-agent";

export const KB_SCHEMA_VERSION = 1 as const;

export const kbEntrySchema = z.object({
	id: z.string().min(1),
	text: z.string().min(1),
	firstSeenAt: z.number(),
	lastConfirmedAt: z.number(),
	confirmCount: z.number().int().min(1),
});

export type KbEntry = z.infer<typeof kbEntrySchema>;

export const routingRowSchema = z.object({
	id: z.string().min(1),
	task: z.string().min(1),
	preferred: z.string().min(1),
	fallback: z.string().min(1),
	firstSeenAt: z.number(),
	lastConfirmedAt: z.number(),
	confirmCount: z.number().int().min(1),
});

export type RoutingRow = z.infer<typeof routingRowSchema>;

export const modelProfileSchema = z.object({
	modelId: z.string().min(1),
	entries: z.array(kbEntrySchema),
});

export type ModelProfile = z.infer<typeof modelProfileSchema>;

export const modelStoreSchema = z.object({
	schema: z.literal(KB_SCHEMA_VERSION),
	updatedAt: z.number(),
	principles: z.array(kbEntrySchema),
	routing: z.array(routingRowSchema),
	models: z.record(z.string(), modelProfileSchema),
});

export type ModelStore = z.infer<typeof modelStoreSchema>;

export const tipsStoreSchema = z.object({
	schema: z.literal(KB_SCHEMA_VERSION),
	updatedAt: z.number(),
	topics: z.record(z.string(), z.array(kbEntrySchema)),
});

export type TipsStore = z.infer<typeof tipsStoreSchema>;

export type TipScope = "global" | "project";

export const modelOpSchema = z.union([
	z.object({
		op: z.literal("add"),
		modelId: z.string().min(1),
		text: z.string().min(1),
	}),
	z.object({
		op: z.literal("replace"),
		modelId: z.string().min(1),
		targetId: z.string().min(1),
		text: z.string().min(1),
	}),
	z.object({
		op: z.literal("merge"),
		modelId: z.string().min(1),
		targetIds: z.array(z.string().min(1)).min(1),
		text: z.string().min(1),
	}),
	z.object({
		op: z.literal("drop"),
		modelId: z.string().min(1),
		targetIds: z.array(z.string().min(1)).min(1),
	}),
]);

export type ModelOp = z.infer<typeof modelOpSchema>;

export const routingOpSchema = z.union([
	z.object({
		op: z.literal("add"),
		task: z.string().min(1),
		preferred: z.string().min(1),
		fallback: z.string().min(1),
	}),
	z.object({
		op: z.literal("replace"),
		targetId: z.string().min(1),
		task: z.string().min(1),
		preferred: z.string().min(1),
		fallback: z.string().min(1),
	}),
	z.object({
		op: z.literal("drop"),
		targetIds: z.array(z.string().min(1)).min(1),
	}),
]);

export type RoutingOp = z.infer<typeof routingOpSchema>;

export const principleOpSchema = z.union([
	z.object({
		op: z.literal("add"),
		text: z.string().min(1),
	}),
	z.object({
		op: z.literal("replace"),
		targetId: z.string().min(1),
		text: z.string().min(1),
	}),
	z.object({
		op: z.literal("drop"),
		targetIds: z.array(z.string().min(1)).min(1),
	}),
]);

export type PrincipleOp = z.infer<typeof principleOpSchema>;

export const tipOpSchema = z.union([
	z.object({
		op: z.literal("add"),
		scope: z.enum(["global", "project"]),
		topic: z.string().min(1),
		text: z.string().min(1),
	}),
	z.object({
		op: z.literal("replace"),
		scope: z.enum(["global", "project"]),
		topic: z.string().min(1),
		targetId: z.string().min(1),
		text: z.string().min(1),
	}),
	z.object({
		op: z.literal("merge"),
		scope: z.enum(["global", "project"]),
		topic: z.string().min(1),
		targetIds: z.array(z.string().min(1)).min(1),
		text: z.string().min(1),
	}),
	z.object({
		op: z.literal("drop"),
		scope: z.enum(["global", "project"]),
		topic: z.string().min(1),
		targetIds: z.array(z.string().min(1)).min(1),
	}),
]);

export type TipOp = z.infer<typeof tipOpSchema>;

export const kbPatchSchema = z.object({
	modelOps: z.array(modelOpSchema).optional(),
	routingOps: z.array(routingOpSchema).optional(),
	principleOps: z.array(principleOpSchema).optional(),
	tipOps: z.array(tipOpSchema).optional(),
});

export type KbPatch = z.infer<typeof kbPatchSchema>;

export interface RejectedPatchItem {
	readonly kind: "model" | "routing" | "principle" | "tip";
	readonly op: string;
	readonly reason: string;
}

export interface DowngradedTipItem {
	readonly topic: string;
	readonly text: string;
	readonly reason: string;
}

export interface CommitReport {
	readonly appliedModels: number;
	readonly appliedRouting: number;
	readonly appliedPrinciples: number;
	readonly appliedGlobalTips: number;
	readonly appliedProjectTips: number;
	readonly downgradedToProject: readonly DowngradedTipItem[];
	readonly rejected: readonly RejectedPatchItem[];
}

export function emptyModelStore(now = 0): ModelStore {
	return { schema: KB_SCHEMA_VERSION, updatedAt: now, principles: [], routing: [], models: {} };
}

export function emptyTipsStore(now = 0): TipsStore {
	return { schema: KB_SCHEMA_VERSION, updatedAt: now, topics: {} };
}
