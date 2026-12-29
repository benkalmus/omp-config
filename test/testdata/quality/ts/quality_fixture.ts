/**
 * TypeScript side of the cross-language quality conformance corpus.
 * Category labels name what each declaration exercises.
 */

// trivial: cyclomatic complexity 1.
export function TrivialAdd(a: number, b: number): number {
  return a + b;
}

// high complexity: if / else-if / for with boolean chain.
export function Classify(a: number, b: number, c: number, tags: string[]): string {
  if (a > 0 && b > 0 && c > 0) {
    return "all-positive";
  } else if (a > 0 || b > 0) {
    return "some-positive";
  } else if (a < 0) {
    return "a-negative";
  }
  let count = 0;
  for (const tag of tags) {
    if (tag === "x" || tag === "y") {
      count += 1;
    } else if (tag === "z" && count > 2) {
      count += 2;
    }
  }
  while (count > 10) {
    count -= 3;
  }
  if (count > 3) {
    return "many";
  }
  return "few";
}

// UseWrapScore gives the private wrapper exactly one caller.
export function UseWrapScore(a: number): number {
  return wrapScore(a);
}

// one-call wrapper: forwards to helperScore.
function wrapScore(a: number): number {
  return helperScore(a);
}

// UseDoubleWrapScore gives the two-call wrapper exactly one caller.
export function UseDoubleWrapScore(a: number): number {
  return doubleWrapScore(a);
}

// two-call wrapper: calls its helper twice, so it is not a pass-through.
function doubleWrapScore(a: number): number {
  return helperScore(a) + helperScore(a + 1);
}

function helperScore(a: number): number {
  return a * 2;
}

// dead: never referenced anywhere.
function deadUnreferenced(): number {
  return 42;
}

// referenced from a callback, so it must not be reported dead.
function callbackReferenced(): number {
  return 7;
}

export function UseCallbacks(values: number[]): number {
  const fn = (): number => callbackReferenced();
  return values.reduce((sum, v) => sum + v + fn(), 0);
}

// single-use field-only parameter bag (not exported, one signature occurrence).
interface _Bag {
  base: number;
  delta: number;
}

export function ApplyBag(bag: _Bag): number {
  return bag.base + bag.delta;
}

// ordinary record with a method signature, so it must not be flagged as a parameter bag.
interface ScoreLedger {
  total: number;
  add(v: number): void;
}

export function UseLedger(ledger: ScoreLedger, v: number): number {
  ledger.add(v);
  return ledger.total;
}

// plain ternary: parser and complexity handling must not recurse through it.
export function TernaryGate(a: number, b: number, c: number): string {
  return a > 0 ? (b > 0 ? "ab" : c > 0 ? "ac" : "a") : "neither";
}

// nested closures and boolean short-circuits.
export function NestedClosureScore(values: number[]): number {
  return values.reduce((outer, value) => {
    const score = (candidate: number): number => (candidate > 0 ? candidate * 2 : 0);
    return outer + (value !== 0 && score(value) > 3 ? score(value) : 0);
  }, 0);
}

// try/catch/finally, including a thrown error path.
export function TryBranchScore(value: unknown): number {
  try {
    if (typeof value !== "number") {
      throw new Error("expected a number");
    }
    return value;
  } catch (error) {
    return error instanceof Error ? 0 : -1;
  } finally {
    void 0;
  }
}

declare const Injectable: (marker: string) => ClassDecorator;

// serialization/framework boundary: decorated field-only class must not be a parameter bag.
@Injectable("container")
class _FrameworkBag {
  base!: number;
  delta!: number;
}

export function UseFrameworkBag(bag: _FrameworkBag): number {
  return bag.base + bag.delta;
}

export interface ReportingNamespace {
  title: string;
}

// namespace/interface merging for merged declaration handling.
export namespace ReportingNamespace {
  export const marker = "reporting";
}

export function UseMergedDeclaration(report: ReportingNamespace): string {
  return `${ReportingNamespace.marker}:${report.title}`;
}

// dynamic imports must stay inside the module graph.
export async function LoadReexports(): Promise<typeof import("./reexports")> {
  return await import("./reexports");
}

// suppression directive for the conformance corpus.
// @ts-ignore - intentional suppression for the conformance corpus
export const SuppressedExample: number = "not a number" as unknown as number;

// default export role for the conformance corpus.
export default TrivialAdd;
