import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

describe("omomp-check workflow", () => {
	test("selects matching oh-my-omp/shared transit branch with main fallback instead of hardcoding main", () => {
		const raw = readFileSync(join(import.meta.dir, "..", ".github", "workflows", "omomp-check.yml"), "utf8");
		const parsed = Bun.YAML.parse(raw) as {
			jobs?: {
				check?: {
					steps?: {
						id?: string;
						uses?: string;
						env?: Record<string, string>;
						run?: string;
						with?: Record<string, unknown>;
					}[];
				};
			};
		};
		const steps = parsed.jobs?.check?.steps ?? [];
		const pick = steps.find((step) => step.id === "shared");
		expect(pick?.env?.BRANCH).toBe("${{ startsWith(github.head_ref, 'tree/') && github.head_ref || github.base_ref || github.ref_name }}");
		expect(pick?.run).toContain("ref=main");
		expect(pick?.run).toContain('git ls-remote --exit-code --heads https://github.com/oh-my-omp/shared "refs/heads/$BRANCH"');
		const checkoutShared = steps.find((step) => step.with?.repository === "oh-my-omp/shared");
		expect(checkoutShared?.with?.ref).toBe("${{ steps.shared.outputs.ref }}");
		expect(checkoutShared?.with?.ref).not.toBe("main");
	});
});
