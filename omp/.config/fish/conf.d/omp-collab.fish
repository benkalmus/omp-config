# Trust the local Caddy CA for omp's collab WebSocket over the tailnet.
set -l omp_collab_ca "$HOME/.local/share/omp-collab/caddy/pki/authorities/local/root.crt"
if test -f "$omp_collab_ca"
	set -q NODE_EXTRA_CA_CERTS; or set -gx NODE_EXTRA_CA_CERTS "$omp_collab_ca"
end
