// Package qualityfixture holds the Go side of the cross-language quality conformance corpus.
// Category labels name what each declaration exercises.
package qualityfixture

// trivial: cyclomatic complexity 1.
func TrivialAdd(a int, b int) int {
	return a + b
}

// high complexity: if / else-if / for with boolean chain.
func Classify(a int, b int, c int, tags []string) string {
	if a > 0 && b > 0 && c > 0 {
		return "all-positive"
	} else if a > 0 || b > 0 {
		return "some-positive"
	} else if a < 0 {
		return "a-negative"
	}
	count := 0
	for _, tag := range tags {
		if tag == "x" || tag == "y" {
			count++
		} else if tag == "z" && count > 2 {
			count += 2
		}
	}
	if count > 3 {
		return "many"
	}
	return "few"
}

// UseWrapScore gives the private wrapper exactly one caller.
func UseWrapScore(a int) int {
	return wrapScore(a)
}

// one-call wrapper: forwards to helperScore.
func wrapScore(a int) int {
	return helperScore(a)
}

// UseDoubleWrapScore gives the two-call wrapper exactly one caller.
func UseDoubleWrapScore(a int) int {
	return doubleWrapScore(a)
}

// two-call wrapper: calls its helper twice, so it is not a pass-through.
func doubleWrapScore(a int) int {
	return helperScore(a) + helperScore(a+1)
}

func helperScore(a int) int {
	return a * 2
}

// dead: never referenced anywhere.
func deadUnreferenced() int {
	return 42
}

// referenced from a callback, so it must not be reported dead.
func callbackReferenced() int {
	return 7
}

// UseCallbacks invokes callbackReferenced through a function value.
func UseCallbacks(values []int) int {
	fn := func() int { return callbackReferenced() }
	total := 0
	for _, v := range values {
		total += v + fn()
	}
	return total
}

// single-use field-only parameter bag (untagged, so it qualifies).
type scoreBag struct {
	base  int
	delta int
}

// ApplyScoreBag consumes scoreBag exactly once in a signature.
func ApplyScoreBag(bag scoreBag) int {
	return bag.base + bag.delta
}

// ordinary record with a method, so it must not be flagged as a parameter bag.
type ScoreLedger struct {
	total int
}

// Add records a value into the ledger.
func (l *ScoreLedger) Add(v int) {
	l.total += v
}

// Total returns the ledger total.
func (l *ScoreLedger) Total() int {
	return l.total
}

//nolint:gocritic // suppression directive for the conformance corpus
func SuppressedExample(a int) int {
	return a + 1
}
