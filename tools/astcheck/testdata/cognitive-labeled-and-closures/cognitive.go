package cognitive

func F(a, b, c bool) {
outer:
	for {
		if a && b && c {
			defer func() {
				if a {
					return
				}
			}()
			break outer
		}
		return
	}
}
