module github.com/benkalmus/omp-config/tools/shcheck

go 1.26.0

require (
	github.com/benkalmus/omp-config/tools/endpointcheck v0.0.0
	mvdan.cc/sh/v3 v3.15.0
)

replace github.com/benkalmus/omp-config/tools/endpointcheck => ../endpointcheck
