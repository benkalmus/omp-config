package a

type bagA struct {
	value int
}

func useBagA(bag bagA) int {
	return bag.value
}

func callBagA() int {
	return useBagA(bagA{value: 1})
}
