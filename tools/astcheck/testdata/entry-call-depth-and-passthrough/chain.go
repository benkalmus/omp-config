package chain

func Entry() int {
	return stepOne()
}

func stepOne() int {
	return stepTwo()
}

func stepTwo() int {
	return 42
}
