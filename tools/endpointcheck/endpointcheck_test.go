package endpointcheck

import "testing"

func TestCheckEndpoint(t *testing.T) {
	tests := []struct {
		name          string
		input         string
		allowAdvisory bool
		wantSev       string
	}{
		{name: "private-ip-with-port", input: "192.168.1.50:8080", allowAdvisory: true, wantSev: "error"},
		{name: "internal-url", input: "https://api.internal:8443/v1", allowAdvisory: true, wantSev: "error"},
		{name: "loopback-exempt", input: "127.0.0.1:8080", allowAdvisory: true, wantSev: ""},
		{name: "rfc5737-exempt", input: "192.0.2.10", allowAdvisory: true, wantSev: ""},
		{name: "version-string-exempt", input: "v1.2.3.4", allowAdvisory: true, wantSev: ""},
		{name: "w3-spec-exempt", input: "http://www.w3.org/2000/svg", allowAdvisory: true, wantSev: ""},
		{name: "prod-url-advisory", input: "https://api.acme-prod.com/v1", allowAdvisory: true, wantSev: "advisory"},
		{name: "prod-url-prose-exempt", input: "see https://api.acme-prod.com/v1 for docs", allowAdvisory: true, wantSev: ""},
		{name: "prod-url-interpolated-exempt", input: "https://${API_HOST}/v1", allowAdvisory: true, wantSev: ""},
		{name: "bracketed-timestamp-not-ipv6", input: "[12:30]", allowAdvisory: true, wantSev: ""},
		{name: "bracketed-colon-not-ipv6", input: "[:]", allowAdvisory: true, wantSev: ""},
		{name: "private-cidr-exempt", input: "10.0.0.0/8", allowAdvisory: true, wantSev: ""},
		{name: "bare-dotted-key-advisory-not-error", input: "error.internal", allowAdvisory: true, wantSev: "advisory"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			sev, msg, ok := CheckEndpoint(tt.input, tt.allowAdvisory)
			if sev != tt.wantSev || ok != (tt.wantSev != "") || (ok && msg == "") {
				t.Fatalf("CheckEndpoint(%q) = (%q, %q, %v), want sev=%q", tt.input, sev, msg, ok, tt.wantSev)
			}
		})
	}
}

func TestCheckPathsCredentialsAndPorts(t *testing.T) {
	if _, ok := FindSystemPath("/tmp/work"); ok {
		t.Fatal("/tmp/work must be allowed")
	}
	if _, ok := FindSystemPath("/etc/os-release"); ok {
		t.Fatal("/etc/os-release must be exempt")
	}
	if _, ok := FindSystemPath("/var/lib/app/db"); !ok {
		t.Fatal("/var/lib/app/db must be flagged")
	}
	if _, ok := CheckCredential("postgres://admin:s3cr3t@db.prod/app"); !ok {
		t.Fatal("URI credential must be flagged")
	}
	if _, ok := CheckCredential("postgres://<user>:<pass>@db.prod/app"); ok {
		t.Fatal("placeholder URI credential must be exempt")
	}
	if _, ok := CheckCredential("arn:aws:s3::987654321098:bucket"); !ok {
		t.Fatal("AWS ARN account ID must be flagged")
	}
	if _, ok := CheckCredential("arn:aws:s3::123456789012:bucket"); ok {
		t.Fatal("exempt AWS ARN account ID must pass")
	}
	if _, ok := CheckHardcodedPort(":8080"); !ok {
		t.Fatal(":8080 must be flagged")
	}
	if _, ok := CheckHardcodedPort(":0"); ok {
		t.Fatal(":0 must be exempt")
	}
}
