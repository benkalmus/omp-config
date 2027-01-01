#!/usr/bin/env bash
set -euo pipefail

# Build the collab web guest and local relay from the release matching the
# installed omp. Keep this in step with omp: run `make collab` after an update.

dest="${OMP_COLLAB_DIR:-$HOME/.local/share/omp-collab}"
cache="${XDG_CACHE_HOME:-$HOME/.cache}/omp-collab-build"
repo="https://github.com/can1357/oh-my-pi"

raw_version="$(omp --version)"
version="${raw_version#omp/}"
if [[ -z "$version" || "$version" == "$raw_version" ]]; then
	echo "build-collab: cannot parse omp version: $raw_version" >&2
	exit 1
fi

tag="v$version"
tarball="$cache/$tag.tar.gz"
srcdir="$cache/oh-my-pi-$version"

mkdir -p "$cache" "$dest"
if [[ ! -d "$srcdir" ]]; then
	if [[ ! -f "$tarball" ]]; then
		curl -fsSL "$repo/archive/refs/tags/$tag.tar.gz" -o "$tarball"
	fi
	tar -xzf "$tarball" -C "$cache"
fi

relay="$srcdir/packages/collab-web/scripts/local-relay.ts"
if ! grep -q 'hostname: "127.0.0.1"' "$relay"; then
	perl -0pi -e 's/const server = Bun\.serve\(\{\n\t\tport,/const server = Bun.serve({\n\t\thostname: "127.0.0.1",\n\t\tport,/' "$relay"
fi
if ! grep -q 'hostname: "127.0.0.1"' "$relay"; then
	echo "build-collab: loopback binding patch did not apply to $relay" >&2
	exit 1
fi

cd "$srcdir"
bun install --frozen-lockfile --ignore-scripts
cd packages/collab-web
bun run build
bun build --compile scripts/local-relay.ts --outfile "$dest/omp-collab-relay.new"

rm -r "$dest/web" 2>/dev/null || true
cp -R dist "$dest/web"
mv "$dest/omp-collab-relay.new" "$dest/omp-collab-relay"
printf '%s\n' "$version" > "$dest/VERSION.tmp"
mv "$dest/VERSION.tmp" "$dest/VERSION"
echo "Built omp collab $version in $dest"
