import { problemsOf } from "../run.ts";

const HOME = `${import.meta.dir}/..`;
const example = (await Bun.file(`${HOME}/guide.md`).text()).match(/```ts\n([\s\S]*?)```/)?.[1];
if (!example) throw new Error("the guide has no example");
await Bun.write(`${HOME}/typed-cases/guide.ts`, example);

const [good, guide, bad, runner] = await Promise.all(["good", "guide", "bad"].map((name) => problemsOf(`${HOME}/typed-cases/${name}.ts`)).concat(problemsOf(`${HOME}/run.ts`)));
const badLines = [...new Set([...(bad ?? "").matchAll(/bad\.ts\((\d+),/g)].map((match) => Number(match[1])))];
console.log(JSON.stringify({ good, guide, runner, badLines }));
