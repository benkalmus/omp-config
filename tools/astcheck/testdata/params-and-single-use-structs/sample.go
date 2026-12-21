package sample

import "context"

type oneShotBag struct {
	a int
	b string
}

type dtoRecord struct {
	ID string `json:"id"`
}

type scopeCheck struct {
	limit int
}

func (s scopeCheck) validateA() bool { return s.limit > 0 }
func (s scopeCheck) validateB() bool { return s.limit < 10 }

type bodyOnlyData struct {
	key string
	val int
}

type singleBodySortEntry struct {
	key   string
	score int
}

type multiCallerOpts struct {
	flag bool
}

type sharedItem struct {
	key string
}

type holder struct {
	items []sharedItem
}

type ExportedOptions struct {
	Name string
}

func wideHelper(ctx context.Context, a, b, c, d, e, f, g int) int {
	return a + b + c + d + e + f + g
}

func callerForBag() int {
	return useBag(oneShotBag{a: 1, b: "x"})
}

func useBag(b oneShotBag) int {
	return b.a
}

func useBodyDataA() int {
	d := bodyOnlyData{key: "a", val: 1}
	return d.val
}

func useBodyDataB() int {
	items := []bodyOnlyData{{key: "b", val: 2}}
	return len(items)
}

func rankOnce() int {
	entries := []singleBodySortEntry{{key: "a", score: 1}}
	return len(entries)
}

func runWithOpts(o multiCallerOpts) bool {
	return o.flag
}

func callerOptsA() bool {
	return runWithOpts(multiCallerOpts{flag: true})
}

func callerOptsB() bool {
	return runWithOpts(multiCallerOpts{flag: false})
}

func useDTO(r dtoRecord) string {
	return r.ID
}

func UseOptions(o ExportedOptions) string {
	return o.Name
}

func UseHolder(h holder) int {
	return len(h.items)
}

func makeHolder() holder {
	return holder{items: []sharedItem{{key: "k"}}}
}
