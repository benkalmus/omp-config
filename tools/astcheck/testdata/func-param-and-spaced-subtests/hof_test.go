package hof

import "testing"

type runner struct{}

func (runner) Run(name string, fn func()) {}

func TestApply(t *testing.T) {
	t.Run("good-case", func(t *testing.T) {})
	t.Run("bad spaced case", func(t *testing.T) {})
	other := runner{}
	other.Run("not a subtest", func() {})
}
