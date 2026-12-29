package qualityfixture

import "testing"

func TestQualityFixture(t *testing.T) {
	t.Run("with space in name", func(t *testing.T) {
		if TrivialAdd(1, 2) != 3 {
			t.Fatal("add failed")
		}
	})
	t.Run("another spaced case", func(t *testing.T) {
		if Classify(1, 2, 3, nil) != "all-positive" {
			t.Fatal("classify failed")
		}
	})
	t.Skip("skipped to exercise test skip detection")
}
