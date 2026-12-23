package b

type bagB struct {
	value int
}

func useBagB(bag bagB) int {
	return bag.value
}

func callBagB() int {
	return useBagB(bagB{value: 2})
}
