package sample

func Check(a, b bool) int {
	if a && b {
		for i := 0; i < 3; i++ {
			if i == 1 {
				return i
			}
		}
	}
	return 0
}
