package endpointcheck

import (
	"fmt"
	"net/netip"
	"net/url"
	"regexp"
	"strconv"
	"strings"
)

var (
	unixHomePathRe    = regexp.MustCompile(`(?:^|[\s=:"'` + "`" + `])(/(?:Users|home)/([A-Za-z0-9._-]+)/[^\s"'` + "`" + `<>|*?${}]+)`)
	winHomePathRe     = regexp.MustCompile(`(?i)(?:^|[\s=:"'` + "`" + `])([A-Za-z]:[/\\]{1,2}Users[/\\]{1,2}[A-Za-z0-9._-]+[/\\]{1,2}[^\s"'` + "`" + `<>|*?${}]+)`)
	privateTempPathRe = regexp.MustCompile(`(?:^|[\s=:"'` + "`" + `])(/private/(?:var/folders|tmp)/[^\s"'` + "`" + `<>|*?${}]+)`)
	tildeHomePathRe   = regexp.MustCompile(`(?:^|[\s=:"'` + "`" + `])(~/([A-Za-z0-9._][^\s"'` + "`" + `<>|*?${}]*))`)
	systemPathRe      = regexp.MustCompile(`(?:^|[\s=:"'` + "`" + `])(/(?:var|opt|srv|mnt|Volumes|etc)/[^\s"'` + "`" + `<>|*?${}]+)`)

	uriCredRe = regexp.MustCompile(`([a-z][a-z0-9+.-]*)://([^/\s:@"'` + "`" + `$]+):([^/\s@"'` + "`" + `$]+)@([^/\s"'` + "`" + `]+)`)
	awsArnRe  = regexp.MustCompile(`arn:aws[a-z-]*:[a-z0-9-]+:[a-z0-9-]*:(\d{12}):`)

	ipv4Re          = regexp.MustCompile(`(?:^|[^0-9A-Za-z._-])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:$|[^0-9A-Za-z._-])`)
	bracketIPv6Re   = regexp.MustCompile(`\[([0-9a-fA-F:]+)\]`)
	hostPortRe      = regexp.MustCompile(`(?i)(?:^|[\s=:"'` + "`" + `])([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+):(\d{1,5})(?:$|[\s/"'` + "`" + `,;)])`)
	bareHostRe      = regexp.MustCompile(`(?i)^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$`)
	endpointURLRe   = regexp.MustCompile(`(?i)\b(?:https?|wss?|postgres(?:ql)?|mysql|rediss?|mongodb|amqp)://[^\s"'` + "`" + `<>]+`)
	hardcodedPortRe = regexp.MustCompile(`^(?:0\.0\.0\.0|localhost)?:(\d{2,5})$`)

	exemptSystemExact = map[string]bool{
		"/etc/os-release":      true,
		"/etc/hosts":           true,
		"/etc/ssl":             true,
		"/etc/resolv.conf":     true,
		"/etc/passwd":          true,
		"/var/run/docker.sock": true,
	}

	internalHostSuffixes = []string{
		".svc.cluster.local",
		".cluster.local",
		".home.arpa",
		".ngrok-free.app",
		".ngrok.io",
		".ngrok.app",
		".trycloudflare.com",
		".loca.lt",
		".ts.net",
		".internal",
		".local",
		".lan",
		".corp",
	}

	rfc2606Exact = map[string]bool{
		"example.com": true,
		"example.org": true,
		"example.net": true,
	}

	docDomains = []string{
		"w3.org",
		"json-schema.org",
		"schema.org",
		"github.com",
		"golang.org",
		"go.dev",
		"python.org",
		"npmjs.com",
		"mozilla.org",
		"ietf.org",
		"apache.org",
		"spdx.org",
	}
)

// IsDefaultName reports whether an identifier names a default constant or variable.
func IsDefaultName(name string) bool {
	return strings.HasPrefix(name, "Default") || strings.HasPrefix(name, "DEFAULT_") || name == "default" || name == "DEFAULT"
}

// FormatHardcodedPathMessage returns the standard remediation message for no-hardcoded-path.
func FormatHardcodedPathMessage(path string) string {
	return fmt.Sprintf(
		"hardcoded path %q; inject paths via environment variables, config, or CLI/function arguments instead of hardcoding user or system paths (/Users, /home, ~/, /var, /opt, /srv, /etc)",
		path,
	)
}

var (
	unixHomeSkip  = map[string]bool{"linuxbrew": true}
	tildeHomeSkip = map[string]bool{"...": true}
)

func firstSubmatchSkip(re *regexp.Regexp, text string, skip map[string]bool) (string, bool) {
	for _, m := range re.FindAllStringSubmatch(text, -1) {
		if len(m) >= 3 && !skip[m[2]] {
			return m[1], true
		}
	}
	return "", false
}

// FindUserHomePath returns the first hardcoded user/home path in text.
func FindUserHomePath(text string) (string, bool) {
	if text == "" || strings.Contains(text, "://") {
		return "", false
	}
	if hit, ok := firstSubmatchSkip(unixHomePathRe, text, unixHomeSkip); ok {
		return hit, true
	}
	for _, re := range []*regexp.Regexp{winHomePathRe, privateTempPathRe} {
		if m := re.FindStringSubmatch(text); len(m) >= 2 {
			return m[1], true
		}
	}
	return firstSubmatchSkip(tildeHomePathRe, text, tildeHomeSkip)
}

func isExemptSystemPath(p string) bool {
	clean := strings.TrimRight(p, "/")
	if exemptSystemExact[clean] || strings.HasPrefix(clean, "/etc/ssl/") {
		return true
	}
	return strings.HasPrefix(clean, "/dev/") || strings.HasPrefix(clean, "/proc/") || strings.HasPrefix(clean, "/sys/")
}

// FindSystemPath returns the first non-exempt hardcoded system/deployment path in text.
func FindSystemPath(text string) (string, bool) {
	if text == "" || strings.Contains(text, "://") || strings.HasPrefix(strings.TrimSpace(text), "#!") {
		return "", false
	}
	for _, m := range systemPathRe.FindAllStringSubmatch(text, -1) {
		if len(m) >= 2 && !isExemptSystemPath(m[1]) {
			return m[1], true
		}
	}
	return "", false
}

func hasPlaceholderToken(s string) bool {
	return strings.ContainsAny(s, "<>{}$") ||
		strings.Contains(s, "%s") ||
		strings.Contains(s, "%v") ||
		strings.Contains(s, "%q") ||
		strings.Contains(s, "%d")
}

// CheckCredential reports inline URI credentials or hardcoded 12-digit AWS ARN account IDs.
func CheckCredential(text string) (string, bool) {
	if text == "" {
		return "", false
	}
	if m := uriCredRe.FindStringSubmatch(text); len(m) >= 5 {
		user, pass, hostPort := m[2], m[3], m[4]
		host := strings.ToLower(strings.Split(hostPort, ":")[0])
		if !hasPlaceholderToken(user) && !hasPlaceholderToken(pass) && !isRFC2606Host(host) {
			return "hardcoded credential in URI; inject credentials via environment variables or a secret manager instead of embedding user:password@ in URLs", true
		}
	}
	for _, m := range awsArnRe.FindAllStringSubmatch(text, -1) {
		if len(m) >= 2 && m[1] != "000000000000" && m[1] != "123456789012" {
			return fmt.Sprintf("hardcoded AWS account ID %q in ARN; inject account IDs or ARNs via environment variables or config", m[1]), true
		}
	}
	return "", false
}

// CheckHardcodedPort reports socket/bind literals like ":8080", "0.0.0.0:8080", or "localhost:3000".
func CheckHardcodedPort(text string) (string, bool) {
	trimmed := strings.TrimSpace(text)
	m := hardcodedPortRe.FindStringSubmatch(trimmed)
	if len(m) < 2 {
		return "", false
	}
	port, err := strconv.Atoi(m[1])
	if err != nil || port < 1 || port > 65535 {
		return "", false
	}
	return fmt.Sprintf("hardcoded listen/bind port %q; inject port or listen address via environment variables, config, or CLI flags instead of hardcoding it in function logic", trimmed), true
}

func isRFC2606Host(host string) bool {
	h := strings.ToLower(strings.TrimSuffix(host, "."))
	if rfc2606Exact[h] {
		return true
	}
	for domain := range rfc2606Exact {
		if strings.HasSuffix(h, "."+domain) {
			return true
		}
	}
	return strings.HasSuffix(h, ".invalid") || strings.HasSuffix(h, ".test")
}

func isDocDomain(host string) bool {
	h := strings.ToLower(strings.TrimSuffix(host, "."))
	for _, d := range docDomains {
		if h == d || strings.HasSuffix(h, "."+d) {
			return true
		}
	}
	return false
}

func isInternalHostname(host string) bool {
	h := strings.ToLower(strings.TrimSuffix(host, "."))
	if h == "" || h == "localhost" || isRFC2606Host(h) {
		return false
	}
	if h == "env.local" || h == "rc.local" {
		return false
	}
	for _, suf := range internalHostSuffixes {
		if strings.HasSuffix(h, suf) && len(h) > len(suf) {
			return true
		}
	}
	return false
}

func parseIPv4Octets(m []string) ([4]int, bool) {
	var oct [4]int
	for i := range 4 {
		v, err := strconv.Atoi(m[i+1])
		if err != nil || v < 0 || v > 255 {
			return oct, false
		}
		oct[i] = v
	}
	return oct, true
}

var rfc5737Prefixes = [][3]int{
	{192, 0, 2},
	{198, 51, 100},
	{203, 0, 113},
}

func isExemptIPv4(oct [4]int) bool {
	if oct[0] == 127 || oct == [4]int{0, 0, 0, 0} || oct == [4]int{255, 255, 255, 255} {
		return true
	}
	prefix := [3]int{oct[0], oct[1], oct[2]}
	for _, p := range rfc5737Prefixes {
		if prefix == p {
			return true
		}
	}
	return false
}

func isPrivateIPv4(oct [4]int) bool {
	switch oct[0] {
	case 10:
		return true
	case 192:
		return oct[1] == 168
	case 169:
		return oct[1] == 254
	case 172:
		return oct[1] >= 16 && oct[1] <= 31
	case 100:
		return oct[1] >= 64 && oct[1] <= 127
	}
	return false
}

func isPublicIPContext(text, ip string, startIdx, endIdx int) bool {
	if strings.TrimSpace(text) == ip {
		return true
	}
	if startIdx >= 3 && strings.Contains(text[:startIdx], "://") {
		return true
	}
	if endIdx < len(text) && text[endIdx] == ':' {
		rest := text[endIdx+1:]
		if len(rest) > 0 && rest[0] >= '0' && rest[0] <= '9' {
			return true
		}
	}
	return false
}

func isExemptIPv6(addr string) bool {
	return addr == "::1" || addr == "::" || strings.HasPrefix(addr, "2001:db8:")
}

func isCIDRSuffix(text string, endIdx int) bool {
	if endIdx >= len(text) || text[endIdx] != '/' {
		return false
	}
	rest := text[endIdx+1:]
	digits := 0
	for digits < len(rest) && rest[digits] >= '0' && rest[digits] <= '9' {
		digits++
	}
	if digits == 0 || digits > 2 {
		return false
	}
	prefix, err := strconv.Atoi(rest[:digits])
	return err == nil && prefix >= 0 && prefix <= 32
}

func findBlockingIPv4(text string) (string, bool) {
	for _, idx := range ipv4Re.FindAllStringSubmatchIndex(text, -1) {
		parts := []string{
			text[idx[0]:idx[1]],
			text[idx[2]:idx[3]],
			text[idx[4]:idx[5]],
			text[idx[6]:idx[7]],
			text[idx[8]:idx[9]],
		}
		oct, ok := parseIPv4Octets(parts)
		if !ok || isExemptIPv4(oct) || isCIDRSuffix(text, idx[9]) {
			continue
		}
		ip := text[idx[2]:idx[9]]
		if isPrivateIPv4(oct) || (oct[0] > 0 && isPublicIPContext(text, ip, idx[2], idx[9])) {
			return ip, true
		}
	}
	return "", false
}

func findBlockingIP(text string) (string, bool) {
	if ip, ok := findBlockingIPv4(text); ok {
		return ip, true
	}
	for _, m := range bracketIPv6Re.FindAllStringSubmatch(strings.TrimSpace(text), -1) {
		parsed, err := netip.ParseAddr(m[1])
		if err != nil || !parsed.Is6() {
			continue
		}
		if !isExemptIPv6(strings.ToLower(parsed.String())) {
			return m[0], true
		}
	}
	return "", false
}

func findBlockingHost(text string) (string, bool) {
	for _, m := range endpointURLRe.FindAllString(text, -1) {
		if u, err := url.Parse(m); err == nil && isInternalHostname(u.Hostname()) {
			return u.Hostname(), true
		}
	}
	for _, m := range hostPortRe.FindAllStringSubmatch(text, -1) {
		if len(m) >= 2 && isInternalHostname(m[1]) {
			return m[1], true
		}
	}
	return "", false
}

func isExemptAdvisoryHost(host string) bool {
	h := strings.ToLower(strings.Trim(host, "[]"))
	if h == "" || h == "localhost" || isExemptIPv6(h) || isRFC2606Host(h) || isDocDomain(h) {
		return true
	}
	m := ipv4Re.FindStringSubmatch(h)
	if len(m) < 5 {
		return false
	}
	oct, ok := parseIPv4Octets(m)
	return ok && isExemptIPv4(oct)
}

func checkAdvisoryEndpoint(text string) (string, bool) {
	trimmed := strings.TrimSpace(text)
	if strings.ContainsAny(trimmed, " \t\n\r") || hasPlaceholderToken(trimmed) {
		return "", false
	}
	if bareHostRe.MatchString(trimmed) && isInternalHostname(trimmed) {
		return fmt.Sprintf("possible hardcoded internal hostname %q; inject service hostnames via environment variables, config, or service discovery", trimmed), true
	}
	rawURL := endpointURLRe.FindString(trimmed)
	if rawURL == "" {
		return "", false
	}
	u, err := url.Parse(rawURL)
	if err != nil || isExemptAdvisoryHost(u.Hostname()) {
		return "", false
	}
	return fmt.Sprintf("hardcoded endpoint URL %q in function logic; inject base URLs via environment variables, config, or top-level Default* constants", rawURL), true
}

// CheckEndpoint classifies hardcoded IP/internal-host endpoints (error) and hardcoded URLs (advisory).
func CheckEndpoint(text string, allowAdvisory bool) (string, string, bool) {
	if text == "" {
		return "", "", false
	}
	if ip, ok := findBlockingIP(text); ok {
		return "error", fmt.Sprintf("hardcoded IP endpoint %q; inject host/endpoint addresses via environment variables, config, or CLI flags", ip), true
	}
	if host, ok := findBlockingHost(text); ok {
		return "error", fmt.Sprintf("hardcoded internal/ephemeral host %q; inject service endpoints via environment variables, config, or service discovery", host), true
	}
	if !allowAdvisory {
		return "", "", false
	}
	if msg, ok := checkAdvisoryEndpoint(text); ok {
		return "advisory", msg, true
	}
	return "", "", false
}
