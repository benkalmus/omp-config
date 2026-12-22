package sample

import ctxpkg "context"

type sliceEntry struct {
	name string
}

func useSlice(entries []sliceEntry) int {
	return len(entries)
}

func callSlice() int {
	return useSlice([]sliceEntry{{name: "x"}})
}

type switchEntry struct {
	name string
}

func useSwitch(entry switchEntry) int {
	return len(entry.name)
}

func makeSwitch() any {
	return switchEntry{name: "x"}
}

func inspectSwitch(value any) bool {
	switch value.(type) {
	case switchEntry:
		return true
	}
	return false
}

type conversionEntry struct {
	name string
}

type ConversionSource struct {
	name string
}

func useConversion(entry conversionEntry) int {
	return len(entry.name)
}

func makeConversion() any {
	return conversionEntry{name: "x"}
}

func convertValue(source ConversionSource) any {
	return conversionEntry(source)
}

type literalEntry struct {
	name string
}

func useLiteral(entry literalEntry) int {
	return len(entry.name)
}

func makeLiteral() any {
	return literalEntry{name: "x"}
}

func callbackWithLiteral() {
	_ = func(entry literalEntry) int {
		return len(entry.name)
	}
}

type localTypeEntry struct {
	name string
}

func useLocalType(entry localTypeEntry) int {
	return len(entry.name)
}

func makeLocalType() any {
	return localTypeEntry{name: "x"}
}

func aliasLocalType() any {
	type localAlias = localTypeEntry
	return localAlias{name: "x"}
}

func aliasedWide(ctx ctxpkg.Context, a, b, c, d, e, f, g int) int {
	return a + b + c + d + e + f + g
}
