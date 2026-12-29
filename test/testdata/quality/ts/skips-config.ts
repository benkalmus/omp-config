declare function stressTest(name: string, fn: () => void): void;

test.skip("unconditional skip", () => {});
test.runIf(false)("never runs", () => {});
it.skipIf(true)("skipped registration", () => {});
stressTest("stress case", () => {});
test.runIf(process.env.CI)("dynamic env control", () => {});
const flag = true;
it.skipIf(flag)("dynamic variable control", () => {});
