import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { type Checkout, checkoutOf, covers, passingChecks } from "../_shared/checkout-checks.ts";
import { errorText } from "../_shared/errors.ts";
import type { BoundaryVerdict } from "./boundary.ts";
import { assignmentGated } from "./brief.ts";

const RUN_IT =
	"Run the brief's Verification as a `flow` command box now, keep the checkout unchanged until it has exited 0, then yield again. When it cannot run here at all, end with `yield` `error` naming the blocker and the command that failed.";

const describe = (checkout: Checkout): string => (checkout.kind === "git" ? `git tree \`${checkout.tree}\`` : "a checkout outside git");

export async function handBackVerdict(ctx: Pick<ExtensionContext, "sessionManager">): Promise<BoundaryVerdict> {
	const init = ctx.sessionManager.getBranch().find((entry) => entry.type === "session_init");
	if (init?.type !== "session_init" || !assignmentGated(init.task)) return { kind: "allow" };
	const block = (why: string): BoundaryVerdict => ({
		kind: "block",
		reason: `Cannot submit final yield: this brief changes files and names a verification (# Hand-back condition), and ${why} ${RUN_IT}`,
	});
	const sessionFile = ctx.sessionManager.getSessionFile();
	if (sessionFile === undefined) return block("this session has no transcript file to hold its passing command boxes.");
	let current: Checkout;
	try {
		current = await checkoutOf(ctx.sessionManager.getCwd());
	} catch (error) {
		return block(`the checkout as it stands could not be read: ${errorText(error)}.`);
	}
	const checks = await passingChecks(sessionFile);
	if (checks.some((check) => covers(check, current))) return { kind: "allow" };
	return block(
		checks.length === 0
			? `no \`flow\` command box has exited 0 in this session; the checkout is ${describe(current)}.`
			: `the checkout changed after the last passing \`flow\` command box (\`${checks.at(-1)?.box}\`: \`${checks.at(-1)?.command}\`); it is now ${describe(current)}.`,
	);
}
