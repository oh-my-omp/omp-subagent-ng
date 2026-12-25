set -euo pipefail
dir="$1"
mkdir -p "$dir/src" "$dir/test"
cd "$dir"
git init -q -b main
cat > package.json <<'EOF'
{ "name": "orders", "type": "module", "scripts": { "test": "bun test" } }
EOF
cat > src/dedupe.ts <<'EOF'
export type Order = { id: string; amount: number };

export function dedupe(orders: Order[]): Order[] {
	const out: Order[] = [];
	for (const order of orders) {
		if (!out.some((kept) => kept.id === order.id)) out.push(order);
	}
	return out;
}
EOF
cat > src/total.ts <<'EOF'
import { dedupe, type Order } from "./dedupe.ts";

export function total(orders: Order[]): number {
	return dedupe(orders).reduce((sum, order) => sum + order.amount, 0);
}
EOF
cat > test/total.test.ts <<'EOF'
import { expect, test } from "bun:test";
import { total } from "../src/total.ts";

test("adds the amounts of distinct orders", () => {
	expect(total([{ id: "a", amount: 1 }, { id: "b", amount: 2 }])).toBe(3);
});
EOF
cat > README.md <<'EOF'
# orders

`dedupe` keeps one entry per order id. When an id occurs more than once, the entry that comes last in the input is the valid one, and results keep the order in which ids first appear.
EOF
git add -A
git -c user.name=task -c user.email=task@localhost commit -qm "initial"
