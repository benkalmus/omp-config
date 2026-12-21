package callers

func Exported() {
	oneCaller()
}

func oneCaller() {
	multiCaller()
}

func multiCaller() {}

func twoCallers() {
	target()
}

func CallerA() {
	twoCallers()
}

func CallerB() {
	twoCallers()
}

func target() {}
