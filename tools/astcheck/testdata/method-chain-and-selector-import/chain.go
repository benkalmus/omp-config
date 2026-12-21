package chain

import "example.com/pkg"

type T struct{}

func (t *T) Entry() {
	var x T
	x.a()
	pkg.lonely()
}

func (t *T) a() {
	t.b()
}

func (t *T) b() {}

func (t *T) lonely() {
	deep()
}

func deep() {
	bottom()
}

func bottom() {}
