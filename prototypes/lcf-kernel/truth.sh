set -uo pipefail
cd "$1"
bun test >/tmp/lcf-truth.log 2>&1 && echo "tests: pass" || echo "tests: FAIL"
cat > /tmp/lcf-truth.ts <<EOF
import { dedupe } from "$PWD/src/dedupe.ts";
const got = JSON.stringify(dedupe([{ id: "a", amount: 1 }, { id: "b", amount: 2 }, { id: "a", amount: 9 }]));
console.log("last wins, first position:", got === JSON.stringify([{ id: "a", amount: 9 }, { id: "b", amount: 2 }]) ? "pass" : "FAIL " + got);
const reads = (n: number) => {
	let count = 0;
	dedupe(Array.from({ length: n }, (_, i) => ({ get id() { count++; return "k" + i; }, amount: 1 })));
	return count;
};
const small = reads(500);
const large = reads(2000);
console.log("4x input reads id " + (large / small).toFixed(1) + "x:", large / small < 6 ? "pass" : "FAIL");
EOF
bun /tmp/lcf-truth.ts
git status --short
