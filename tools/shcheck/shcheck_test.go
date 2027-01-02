package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func writeTestFiles(t *testing.T, files map[string]string) string {
	t.Helper()
	dir := t.TempDir()
	for rel, content := range files {
		full := filepath.Join(dir, rel)
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", rel, err)
		}
		if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
			t.Fatalf("write %s: %v", rel, err)
		}
	}
	return dir
}

func analyzeTestDir(t *testing.T, dir string) Report {
	t.Helper()
	opts := cliOptions{
		dir:          dir,
		unit:         ".",
		reference:    "unit",
		timeoutMs:    15000,
		minFileCog:   12,
		splitFileCog: 60,
	}
	rep, err := runAnalysis(opts)
	if err != nil {
		t.Fatalf("runAnalysis failed: %v", err)
	}
	return rep
}

func findRule(findings []RuleFinding, rule string) (RuleFinding, bool) {
	for _, f := range findings {
		if f.Rule == rule {
			return f, true
		}
	}
	return RuleFinding{}, false
}

func countRuleErrors(findings []RuleFinding) int {
	n := 0
	for _, f := range findings {
		if f.Severity == "error" {
			n++
		}
	}
	return n
}

func TestBuildCollabClean(t *testing.T) {
	toolsDir, err := filepath.Abs("..")
	if err != nil {
		t.Fatalf("resolve tools dir: %v", err)
	}
	opts := cliOptions{
		dir:          toolsDir,
		unit:         ".",
		reference:    "unit",
		shallow:      true,
		fileFilter:   "build-collab.sh",
		timeoutMs:    15000,
		minFileCog:   12,
		splitFileCog: 60,
	}
	rep, err := runAnalysis(opts)
	if err != nil {
		t.Fatalf("runAnalysis build-collab.sh: %v", err)
	}
	if rep.Summary.FilesLoaded == 0 {
		t.Fatalf("expected build-collab.sh to be loaded")
	}
	if errs := countRuleErrors(rep.RuleFindings); errs != 0 {
		t.Fatalf("expected 0 error findings on build-collab.sh, got %d: %+v", errs, rep.RuleFindings)
	}
	if rep.Summary.HotspotCount != 0 {
		t.Fatalf("expected 0 hotspots on build-collab.sh, got %d", rep.Summary.HotspotCount)
	}
}

func TestDiscoveryShebangAndZshExclusion(t *testing.T) {
	tests := []struct {
		name      string
		files     map[string]string
		wantCount int
		wantRule  string
	}{
		{
			name: "skips-zsh-even-with-sh-extension",
			files: map[string]string{
				"init.sh":  "#!/usr/bin/env zsh\necho hi\n",
				"plainzsh": "#!/bin/zsh\necho hi\n",
				"ok.sh":    "#!/usr/bin/env bash\nset -euo pipefail\necho ok\n",
			},
			wantCount: 1,
		},
		{
			name: "loads-extensionless-shell-shebangs",
			files: map[string]string{
				"run-bash":   "#!/usr/bin/env -S bash\nset -euo pipefail\necho 1\n",
				"run-dash":   "#!/bin/dash\nset -eu\necho 2\n",
				"run-ksh":    "#!/usr/bin/ksh\nset -euo pipefail\necho 3\n",
				"run-sh":     "#!/bin/sh\nset -eu\necho 4\n",
				"run-bats":   "#!/usr/bin/env bats\n@test \"ok\" { true; }\n",
				"not-shell":  "#!/usr/bin/env python3\nprint(1)\n",
				"plain-text": "hello world\n",
			},
			wantCount: 5,
		},
		{
			name: "reports-syntax-error-without-crashing",
			files: map[string]string{
				"broken.sh": "#!/usr/bin/env bash\nif [[ -n \"$x\" ]]; then\n  echo missing fi\n",
			},
			wantCount: 1,
			wantRule:  "sh-syntax",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			dir := writeTestFiles(t, tt.files)
			rep := analyzeTestDir(t, dir)
			if rep.Summary.FilesLoaded != tt.wantCount {
				t.Fatalf("filesLoaded = %d, want %d", rep.Summary.FilesLoaded, tt.wantCount)
			}
			if tt.wantRule != "" {
				f, ok := findRule(rep.RuleFindings, tt.wantRule)
				if !ok || f.Severity != "error" || f.Source != "shcheck:syntax" {
					t.Fatalf("expected %s error finding, got %+v", tt.wantRule, rep.RuleFindings)
				}
			}
		})
	}
}

func TestMetricsAndScriptHotspot(t *testing.T) {
	lines := []string{
		"#!/usr/bin/env bash",
		"set -euo pipefail",
		"# shellcheck disable=SC2034",
		"a=1",
	}
	for i := range 12 {
		lines = append(lines,
			"if [[ \"$a\" == \"1\" ]]; then",
			"  if [[ \"$a\" == \"2\" ]]; then",
			"    echo \""+string(rune('a'+i))+"\"",
			"  fi",
			"fi",
		)
	}
	hotspotSrc := strings.Join(lines, "\n") + "\n"

	funcSrc := strings.Join([]string{
		"#!/usr/bin/env bash",
		"set -euo pipefail",
		"leaf() { local pair=\"$1:$2\"; printf '%s\\n' \"$pair\"; }",
		"wrap() { leaf \"$@\"; }",
		"dead_helper() { echo unused; }",
		"main() { wrap a b; }",
		"main \"$@\"",
	}, "\n") + "\n"

	dir := writeTestFiles(t, map[string]string{
		"hot.sh":   hotspotSrc,
		"funcs.sh": funcSrc,
	})
	rep := analyzeTestDir(t, dir)

	if rep.Summary.SuppressionCount != 1 {
		t.Fatalf("suppressionCount = %d, want 1", rep.Summary.SuppressionCount)
	}
	if rep.Summary.DeadPrivateCount != 1 || rep.DeadPrivate[0].Name != "dead_helper" {
		t.Fatalf("deadPrivate = %+v, want [dead_helper]", rep.DeadPrivate)
	}
	if rep.Summary.PassThroughCount != 1 {
		t.Fatalf("passThroughCount = %d, want 1", rep.Summary.PassThroughCount)
	}
	foundScript := false
	for _, fn := range rep.Functions {
		if fn.File == "hot.sh" && fn.Name == "<script>" {
			foundScript = true
			if fn.Cyclomatic <= 10 || fn.Cognitive <= 15 {
				t.Fatalf("expected <script> hotspot metrics, got %+v", fn)
			}
		}
		if fn.File == "funcs.sh" && fn.Name == "leaf" && fn.ParamCount != 2 {
			t.Fatalf("leaf paramCount = %d, want 2", fn.ParamCount)
		}
		if fn.File == "funcs.sh" && fn.Name == "main" && fn.MaxDepth != 2 {
			t.Fatalf("main maxDepth = %d, want 2", fn.MaxDepth)
		}
	}
	if !foundScript {
		t.Fatalf("expected <script> pseudo-function for hot.sh, got %+v", rep.Functions)
	}
}

func TestDupCodeFindings(t *testing.T) {
	body := strings.Join([]string{
		"  local x=\"$1\"",
		"  if [[ -z \"$x\" ]]; then",
		"    echo missing",
		"    return 1",
		"  fi",
		"  printf '%s\\n' \"$x\"",
		"  echo done",
	}, "\n")
	src := strings.Join([]string{
		"#!/usr/bin/env bash",
		"set -euo pipefail",
		"alpha() {",
		body,
		"}",
		"beta() {",
		body,
		"}",
		"guards() {",
		"  if [[ -n \"$1\" ]]; then echo 1; fi",
		"  if [[ -n \"$1\" ]]; then echo 2; fi",
		"  if [[ -n \"$1\" ]]; then echo 3; fi",
		"}",
		"alpha a; beta b; guards c",
	}, "\n") + "\n"

	dir := writeTestFiles(t, map[string]string{"dup.sh": src})
	rep := analyzeTestDir(t, dir)

	foundExact := false
	foundGuard := false
	for _, f := range rep.RuleFindings {
		if f.Rule == "dup-code" && f.Source == "shcheck:dup-code:exact-body" {
			foundExact = true
			if f.SpanA == nil || f.SpanB == nil || f.Severity != "error" {
				t.Fatalf("exact-body missing spans or severity: %+v", f)
			}
		}
		if f.Rule == "dup-code" && f.Source == "shcheck:dup-code:repeated-guard" {
			foundGuard = true
			if f.Value != 3 || f.Severity != "advisory" {
				t.Fatalf("repeated-guard unexpected value/severity: %+v", f)
			}
		}
	}
	if !foundExact || !foundGuard {
		t.Fatalf("expected exact-body and repeated-guard findings, got %+v", rep.RuleFindings)
	}
}

func TestBatsAndTestRules(t *testing.T) {
	batsSrc := strings.Join([]string{
		"#!/usr/bin/env bats",
		"@test \"normal bats description with spaces\" {",
		"  run my_cmd arg1",
		"}",
		"@test \"second call\" {",
		"  run my_cmd arg2",
		"}",
		"@test \"third call\" {",
		"  skip \"not ready\"",
		"  run my_cmd arg3",
		"}",
	}, "\n") + "\n"

	dir := writeTestFiles(t, map[string]string{"suite.bats": batsSrc})
	rep := analyzeTestDir(t, dir)

	if len(rep.TestFunctions) != 3 {
		t.Fatalf("testFunctions = %d, want 3", len(rep.TestFunctions))
	}
	if rep.Summary.TestSkipCount != 1 {
		t.Fatalf("testSkipCount = %d, want 1", rep.Summary.TestSkipCount)
	}
	if rep.Summary.SpacedSubtestCount != 0 {
		t.Fatalf("expected 0 spacedSubtests for normal Bats @test, got %+v", rep.SpacedSubtests)
	}
	f, ok := findRule(rep.RuleFindings, "unmerged-target-tests")
	if !ok || f.Severity != "advisory" || f.Value != 3 {
		t.Fatalf("expected unmerged-target-tests advisory with value 3, got %+v", rep.RuleFindings)
	}
}

func TestDesignAndAgentBashRulesTrigger(t *testing.T) {
	homeBad := strings.Join([]string{"", "Users", "alice", "repo"}, "/")
	tildeBad := "~" + "/.config/app"
	bigHdocLines := make([]string, 0, 56)
	bigHdocLines = append(bigHdocLines, "#!/usr/bin/env bash", "set -euo pipefail", "cat <<'EOF'")
	for range 52 {
		bigHdocLines = append(bigHdocLines, "line")
	}
	bigHdocLines = append(bigHdocLines, "EOF")

	tests := []struct {
		name     string
		files    map[string]string
		wantRule string
		wantSev  string
	}{
		{
			name: "no-hardcoded-path-mac",
			files: map[string]string{
				"p.sh": "#!/usr/bin/env bash\nset -euo pipefail\necho \"" + homeBad + "\"\n",
			},
			wantRule: "no-hardcoded-path",
			wantSev:  "error",
		},
		{
			name: "no-hardcoded-path-tilde",
			files: map[string]string{
				"p.sh": "#!/usr/bin/env bash\nset -euo pipefail\necho \"" + tildeBad + "\"\n",
			},
			wantRule: "no-hardcoded-path",
			wantSev:  "error",
		},
		{
			name: "large-string-literal",
			files: map[string]string{
				"s.sh": strings.Join(bigHdocLines, "\n") + "\n",
			},
			wantRule: "large-string-literal",
			wantSev:  "error",
		},
		{
			name: "mode-param-error",
			files: map[string]string{
				"m.sh": "#!/usr/bin/env bash\nset -euo pipefail\nrun_it() { if [[ \"$1\" == \"true\" ]]; then echo a; fi; }\nrun_it true\nrun_it false\n",
			},
			wantRule: "mode-param",
			wantSev:  "error",
		},
		{
			name: "single-caller-leaf",
			files: map[string]string{
				"l.sh": "#!/usr/bin/env bash\nset -euo pipefail\nhelper() { echo hi; }\nmain() { helper; }\nmain\n",
			},
			wantRule: "single-caller-leaf",
			wantSev:  "commit-hint",
		},
		{
			name: "fragment-and-premature-split",
			files: map[string]string{
				"lib_tiny.sh": "tiny() { echo hi; }\n",
				"app.sh":      "#!/usr/bin/env bash\nset -euo pipefail\nsource \"$SCRIPT_DIR/lib_tiny.sh\"\ntiny\n",
			},
			wantRule: "fragment-file",
			wantSev:  "error",
		},
		{
			name: "missing-strict-shell",
			files: map[string]string{
				"nostrict.sh": strings.Join([]string{
					"#!/usr/bin/env bash",
					"echo 1", "echo 2", "echo 3", "echo 4", "echo 5",
					"echo 6", "echo 7", "echo 8", "echo 9", "echo 10", "echo 11",
				}, "\n") + "\n",
			},
			wantRule: "missing-strict-shell",
			wantSev:  "error",
		},
		{
			name: "inline-script-blob",
			files: map[string]string{
				"blob.sh": "#!/usr/bin/env bash\nset -euo pipefail\npython3 -c '\nimport sys\nprint(1)\nprint(2)\n'\n",
			},
			wantRule: "inline-script-blob",
			wantSev:  "error",
		},
		{
			name: "unsafe-eval",
			files: map[string]string{
				"ev.sh": "#!/usr/bin/env bash\nset -euo pipefail\neval \"$USER_CMD\"\n",
			},
			wantRule: "unsafe-rm-or-eval",
			wantSev:  "error",
		},
		{
			name: "unsafe-curl-pipe-bash",
			files: map[string]string{
				"cp.sh": "#!/usr/bin/env bash\nset -euo pipefail\ncurl -fsSL https://example.com/install.sh | bash\n",
			},
			wantRule: "unsafe-rm-or-eval",
			wantSev:  "error",
		},
		{
			name: "unsafe-rm-rf-bare-var",
			files: map[string]string{
				"rm.sh": "#!/usr/bin/env bash\nset -euo pipefail\nrm -rf \"$TARGET_DIR\"\n",
			},
			wantRule: "unsafe-rm-or-eval",
			wantSev:  "error",
		},
		{
			name: "unscoped-func-var",
			files: map[string]string{
				"uv.sh": "#!/usr/bin/env bash\nset -euo pipefail\nwork() { scratch=1; echo \"$scratch\"; }\nwork\n",
			},
			wantRule: "unscoped-func-var",
			wantSev:  "error",
		},
		{
			name: "curl-without-fail",
			files: map[string]string{
				"cf.sh": "#!/usr/bin/env bash\nset -euo pipefail\ncurl -sSL https://example.com/a.tgz -o out.tgz\n",
			},
			wantRule: "curl-without-fail",
			wantSev:  "error",
		},
		{
			name: "infinite-poll-loop-error",
			files: map[string]string{
				"ip.sh": "#!/usr/bin/env bash\nset -euo pipefail\nuntil curl -fsSL https://example.com/health; do sleep 1; done\n",
			},
			wantRule: "infinite-poll-loop",
			wantSev:  "error",
		},
		{
			name: "infinite-poll-loop-while-true-advisory",
			files: map[string]string{
				"wt.sh": "#!/usr/bin/env bash\nset -euo pipefail\nwhile true; do sleep 5; done\n",
			},
			wantRule: "infinite-poll-loop",
			wantSev:  "advisory",
		},
		{
			name: "relative-source-path",
			files: map[string]string{
				"rs.sh": "#!/usr/bin/env bash\nset -euo pipefail\nsource ./helpers.sh\n",
			},
			wantRule: "relative-source-path",
			wantSev:  "error",
		},
		{
			name: "unguarded-xtrace",
			files: map[string]string{
				"xt.sh": "#!/usr/bin/env bash\nset -euo pipefail\nset -x\necho hi\n",
			},
			wantRule: "unguarded-xtrace",
			wantSev:  "advisory",
		},
		{
			name: "untracked-temp-path-mktemp",
			files: map[string]string{
				"tm.sh": "#!/usr/bin/env bash\nset -euo pipefail\ntmpdir=\"$(mktemp -d)\"\necho \"$tmpdir\"\n",
			},
			wantRule: "untracked-temp-path",
			wantSev:  "advisory",
		},
		{
			name: "swallowed-error-pipeline",
			files: map[string]string{
				"sw.sh": "#!/usr/bin/env bash\nset -euo pipefail\nprintf 'a\\n' | grep b || true\n",
			},
			wantRule: "swallowed-error",
			wantSev:  "advisory",
		},
		{
			name: "unsafe-rm-glob-suffix",
			files: map[string]string{
				"rmglob.sh": "#!/usr/bin/env bash\nset -euo pipefail\nrm -rf \"$TARGET_DIR\"/*\n",
			},
			wantRule: "unsafe-rm-or-eval",
			wantSev:  "error",
		},
		{
			name: "unsafe-rm-reassigned-var-not-cleared-by-earlier-const",
			files: map[string]string{
				"rmre.sh": "#!/usr/bin/env bash\nset -euo pipefail\nd=\"build\"\nd=\"$1\"\nrm -rf \"$d\"\n",
			},
			wantRule: "unsafe-rm-or-eval",
			wantSev:  "error",
		},
		{
			name: "job-slot-throttle-loop-is-advisory-not-error",
			files: map[string]string{
				"slot.sh": "#!/usr/bin/env bash\nset -euo pipefail\nwait_slot() {\n\twhile [ \"$(jobs -r | wc -l)\" -ge 4 ]; do\n\t\tsleep 0.1\n\tdone\n}\nwait_slot\n",
			},
			wantRule: "infinite-poll-loop",
			wantSev:  "advisory",
		},
		{
			name: "wide-return-tuple-flags-four-var-read-from-private-helper",
			files: map[string]string{
				"tuple.sh": "#!/usr/bin/env bash\nset -euo pipefail\n_build_plan() {\n\tprintf '%s %s %s %s\\n' \"$1\" us-east-1 prod 8080\n}\nrun_deploy() {\n\tlocal host region env port\n\tread -r host region env port <<< \"$(_build_plan api)\"\n\tprintf '%s:%s:%s:%s\\n' \"$host\" \"$region\" \"$env\" \"$port\"\n}\nrun_deploy\n",
			},
			wantRule: "wide-return-tuple",
			wantSev:  "advisory",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			dir := writeTestFiles(t, tt.files)
			rep := analyzeTestDir(t, dir)
			f, ok := findRule(rep.RuleFindings, tt.wantRule)
			if !ok {
				t.Fatalf("expected rule %q, got findings: %+v", tt.wantRule, rep.RuleFindings)
			}
			if f.Severity != tt.wantSev {
				t.Fatalf("rule %q severity = %q, want %q", tt.wantRule, f.Severity, tt.wantSev)
			}
		})
	}
}

func TestSafeExemptPatternsPass(t *testing.T) {
	linuxbrew := strings.Join([]string{"", "home", "linuxbrew", ".linuxbrew", "bin"}, "/")
	src := strings.Join([]string{
		"#!/usr/bin/env bash",
		"set -euo pipefail",
		"eval \"$(brew shellenv)\"",
		"echo \"" + linuxbrew + "\"",
		"perl -0pi -e 's/foo/bar/' file.txt",
		"rm -rf \"${TARGET_DIR:?missing}\"",
		"if [[ -n \"${SAFE_DIR:-}\" ]]; then rm -rf \"$SAFE_DIR\"; fi",
		"outdir=\".build/linux-amd64/e2e-tests\"",
		"rm -rf \"$outdir\"",
		"source \"$REPO_ROOT/common.env\"",
		"curl -fsSL https://example.com/a.tgz -o out.tgz",
		"curl -sSL https://example.com/a -o out -w '%{http_code}'",
		"if [[ -n \"${DEBUG:-}\" ]]; then set -x; fi",
		"tmpdir=\"$(mktemp -d)\"",
		"cleanup() { rm -r \"$tmpdir\"; }",
		"trap cleanup EXIT",
		"# expected failure when pattern absent",
		"printf 'a\\n' | grep b || true",
		"i=0",
		"until curl -fsSL https://example.com/h; do ((i++)); sleep 1; done",
		"source \"$SCRIPT_DIR/common.sh\"",
		"resolve_account() { account=\"prod\"; region=\"eu\"; }",
		"read_account() { local copied=\"$region\"; echo \"$account $copied\"; }",
		"ensure_shard_input() { if [[ -z \"${shard_input:-}\" ]]; then shard_input=\"sh-0-1\"; fi; }",
		"resolve_account",
		"read_account",
		"ensure_shard_input",
		"work() { local item=1; echo \"$item\"; }",
		"work",
	}, "\n") + "\n"

	dir := writeTestFiles(t, map[string]string{"clean.sh": src})
	rep := analyzeTestDir(t, dir)
	if errs := countRuleErrors(rep.RuleFindings); errs != 0 {
		t.Fatalf("expected 0 error findings on clean script, got %+v", rep.RuleFindings)
	}
	for _, f := range rep.RuleFindings {
		if f.Rule == "unguarded-xtrace" || f.Rule == "untracked-temp-path" || f.Rule == "swallowed-error" {
			t.Fatalf("unexpected advisory %q on exempt pattern: %+v", f.Rule, f)
		}
	}
}

func TestAnalyzeDirSkipsExternalDepsAndNestedGitRepos(t *testing.T) {
	// Setup
	dir := writeTestFiles(t, map[string]string{
		"main.sh":                "#!/usr/bin/env bash\nmain_fn() { echo ok; }\nmain_fn\n",
		"third_party/lib/ext.sh": "#!/usr/bin/env bash\next_fn() { echo ext; }\next_fn\n",
		"deps/sub/.git/HEAD":     "ref: refs/heads/main\n",
		"deps/sub/nested.sh":     "#!/usr/bin/env bash\nnested_fn() { echo nested; }\nnested_fn\n",
	})

	// Action
	rep := analyzeTestDir(t, dir)

	// Assert
	if len(rep.Functions) != 1 || rep.Functions[0].Name != "main_fn" {
		t.Fatalf("expected only main_fn from project root, got %+v", rep.Functions)
	}
}
