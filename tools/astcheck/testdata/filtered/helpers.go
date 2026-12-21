package sample

func helperA() int {
	return helperB()
}

func helperB() int {
	return helperC()
}

func helperC() int {
	return 1
}

func wide(a, b, c bool) int {
	if a && b {
		return 1
	}
	if b || c {
		return 2
	}
	return 0
}
