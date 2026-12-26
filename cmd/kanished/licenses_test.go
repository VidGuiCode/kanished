package main

import (
	"bytes"
	"cmp"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/VidGuiCode/kanished"
)

var updateNotices = flag.Bool("update", false, "write THIRD-PARTY-NOTICES")

const noticesIntro = `Third-party notices of Kanished

Kanished itself is under the MIT licence (file LICENSE). The kanished programs for all systems together also contain
the parts listed first below. After the list come their licence texts and notices, word for word. Some of these files
also name things that are not in Kanished, for example tests and tools of the part.

The web app inside the program has no third-party code.

The container image also has the list of certificate authorities /etc/ssl/certs/ca-certificates.crt. It comes unchanged
from the package ca-certificates of Alpine Linux, which makes it from the list of Mozilla. It is under the Mozilla
Public License 2.0 (https://mozilla.org/MPL/2.0/). Its source: https://gitlab.alpinelinux.org/alpine/ca-certificates

`

// goPackage is what "go list -json" says about a package.
type goPackage struct {
	Dir      string
	Standard bool
	Module   *struct {
		Path, Version, Dir string
		Main               bool
	}
	GoFiles, HFiles, SFiles []string
}

var (
	noticeFile = regexp.MustCompile(`(?i)^(licen[cs]e|copying|copyright|notice|patents)([-._].*)?$`)
	comment    = regexp.MustCompile(`(?s:/\*.*?\*/)|(?m:^[ \t]*//.*\n)+`)
	commentTag = regexp.MustCompile(`(?m)^[ \t]*(//|/\*-?|\*/|\*)[ \t]?|[ \t]*(\*/)?[ \t]*$`)
	goHeader   = regexp.MustCompile(`(?i)copyright (\(c\) )?[0-9, -]+ The Go Authors.*`)
	copyrights = regexp.MustCompile(`(?i)copyright|©`)
	grant      = regexp.MustCompile(`(?i)licen[cs]e|permission|permitted|freely|redistribut`)
	fullText   = regexp.MustCompile(`(?i)permission is (hereby )?granted|redistribution and use in source`)
	function   = regexp.MustCompile(`(?m)^func `)
	boxed      = regexp.MustCompile(`(?s)={20,}\n(.*?)={20,}`)
)

// thirdPartyNotices returns the text of THIRD-PARTY-NOTICES for a program made of pkgs. A module without a licence
// file is an error.
func thirdPartyNotices(pkgs []goPackage, goRoot, goVersion string) (string, error) {
	goName := "Go (runtime and standard library) " + goVersion
	parts := map[string]string{goName: ""} // name and version → texts of its licence files
	sources := map[string][]string{}       // text → where it stands
	add := func(text, source string) {
		text = strings.Trim(strings.ReplaceAll(text, "\r\n", "\n"), "\n") + "\n"
		if !slices.Contains(sources[text], source) {
			sources[text] = append(sources[text], source)
		}
	}
	seen := map[string]bool{} // folders and files
	// addDir takes the licence files of dir and of the folders above it, up to root.
	addDir := func(name, root, dir string) error {
		for ; !seen[dir]; dir = filepath.Dir(dir) {
			seen[dir] = true
			rel, err := filepath.Rel(root, dir)
			if err != nil || !filepath.IsLocal(rel) {
				return fmt.Errorf("%s is not inside %s", dir, root)
			}
			entries, err := os.ReadDir(dir)
			if err != nil {
				return err
			}
			for _, e := range entries {
				// Go says in this file that it is only for programs built with GOEXPERIMENT=boringcrypto.
				boring := name == goName && filepath.ToSlash(rel) == "src/crypto/internal/boring"
				if e.IsDir() || strings.HasSuffix(e.Name(), ".go") || !noticeFile.MatchString(e.Name()) || boring {
					continue
				}
				text, err := os.ReadFile(filepath.Join(dir, e.Name()))
				if err != nil {
					return err
				}
				parts[name] += strings.ReplaceAll(string(text), "\r\n", "\n") + "\n"
				add(string(text), name+": "+filepath.ToSlash(filepath.Join(rel, e.Name())))
			}
			if rel == "." {
				return nil
			}
		}
		return nil
	}
	for _, p := range pkgs {
		if p.Module != nil && p.Module.Main {
			continue
		}
		name, root := goName, goRoot
		if !p.Standard {
			if p.Module == nil {
				return "", fmt.Errorf("the package in %s has no module", p.Dir)
			}
			name, root = p.Module.Path+" "+p.Module.Version, p.Module.Dir
		}
		parts[name] += "" // in the list also when no licence file is found
		if err := addDir(name, root, p.Dir); err != nil {
			return "", err
		}
		// Go and some modules have code of others whose notice stands only in the source file.
		for _, f := range slices.Concat(p.GoFiles, p.HFiles, p.SFiles) {
			path := filepath.Join(p.Dir, f)
			if seen[path] {
				continue
			}
			seen[path] = true
			src, err := os.ReadFile(path)
			if err != nil {
				return "", err
			}
			// The sources of modernc.org have the comments of system headers, but only constants and types from them.
			if !p.Standard && !function.Match(src) {
				continue
			}
			rel, err := filepath.Rel(root, path)
			if err != nil {
				return "", err
			}
			for _, c := range comment.FindAllString(string(src), -1) {
				rest := goHeader.ReplaceAllString(c, "")
				if !copyrights.MatchString(rest) || !grant.MatchString(rest) {
					continue
				}
				// The short headers of a module only point to its licence file.
				if !p.Standard && !fullText.MatchString(rest) {
					continue
				}
				c = commentTag.ReplaceAllString(c, "")
				if m := boxed.FindStringSubmatch(c); m != nil && copyrights.MatchString(m[1]) {
					c = m[1] // the rest of the comment explains the calculation
				}
				if !strings.Contains(parts[name], strings.Trim(c, "\n")) {
					add(c, name+": "+filepath.ToSlash(rel))
				}
			}
		}
	}

	var b strings.Builder
	b.WriteString(noticesIntro)
	var names []string
	for name, texts := range parts {
		if texts == "" {
			return "", fmt.Errorf("%s has no licence file", name)
		}
		names = append(names, name)
	}
	slices.Sort(names)
	for _, name := range names {
		b.WriteString("- " + name + "\n")
	}
	type section struct{ source, text string }
	var sections []section
	for text, from := range sources {
		slices.Sort(from)
		sections = append(sections, section{strings.Join(from, "\n"), text})
	}
	slices.SortFunc(sections, func(a, b section) int {
		return cmp.Or(cmp.Compare(a.source, b.source), cmp.Compare(a.text, b.text))
	})
	for _, s := range sections {
		line := strings.Repeat("=", 100)
		b.WriteString("\n" + line + "\n" + s.source + "\n" + line + "\n\n" + s.text)
	}
	return b.String(), nil
}

// TestThirdPartyNotices fails when THIRD-PARTY-NOTICES does not fit the modules and the Go version of the programs.
// With -update it writes the file.
func TestThirdPartyNotices(t *testing.T) {
	read := func(path string) string {
		t.Helper()
		b, err := os.ReadFile(filepath.Join("..", "..", path))
		if err != nil {
			t.Fatal(err)
		}
		return string(b)
	}
	release := read(".github/workflows/release.yml")
	goLine := regexp.MustCompile(`(?m)^go (\S+)$`).FindStringSubmatch(read("go.mod"))
	platforms := regexp.MustCompile(`goos: (\w+), goarch: (\w+)`).FindAllStringSubmatch(release, -1)
	if goLine == nil || len(platforms) == 0 {
		t.Fatal("no Go version in go.mod, or no platforms in release.yml")
	}
	if !strings.Contains(read("Dockerfile"), "\nARG GO_IMAGE=golang:"+goLine[1]+"-") {
		t.Errorf("Dockerfile: GO_IMAGE is not Go %s, the version of go.mod and THIRD-PARTY-NOTICES", goLine[1])
	}
	if !strings.Contains(release, " dist/* LICENSE THIRD-PARTY-NOTICES ") {
		t.Error("release.yml: the licences do not go along with the programs")
	}
	goCommand := func(goos, goarch string, args ...string) []byte {
		t.Helper()
		cmd := exec.Command("go", args...)
		// The version of go.mod, as in a release, also when this machine has a newer one.
		cmd.Env = append(os.Environ(), "CGO_ENABLED=0", "GOOS="+goos, "GOARCH="+goarch, "GOTOOLCHAIN=go"+goLine[1])
		var stderr bytes.Buffer
		cmd.Stderr = &stderr
		out, err := cmd.Output()
		if err != nil {
			t.Fatalf("go %s: %v\n%s", strings.Join(args, " "), err, stderr.String())
		}
		return out
	}
	var pkgs []goPackage
	for _, p := range platforms {
		dec := json.NewDecoder(bytes.NewReader(goCommand(p[1], p[2], "list", "-deps",
			"-json=Dir,Standard,Module,GoFiles,HFiles,SFiles", ".")))
		for {
			var pkg goPackage
			if err := dec.Decode(&pkg); errors.Is(err, io.EOF) {
				break
			} else if err != nil {
				t.Fatal(err)
			}
			pkgs = append(pkgs, pkg)
			if pkg.Module != nil && pkg.Module.Main {
				// So that go test does not reuse an old result after a file for another system changed.
				if _, err := os.ReadDir(pkg.Dir); err != nil {
					t.Fatal(err)
				}
			}
		}
	}
	first := platforms[0]
	goRoot := strings.TrimSpace(string(goCommand(first[1], first[2], "env", "GOROOT")))
	want, err := thirdPartyNotices(pkgs, goRoot, goLine[1])
	if err != nil {
		t.Fatal(err)
	}
	if *updateNotices {
		if err := os.WriteFile(filepath.Join("..", "..", "THIRD-PARTY-NOTICES"), []byte(want), 0o644); err != nil {
			t.Fatal(err)
		}
	} else if got := kanished.ThirdPartyNotices; got != want {
		g, w := strings.Split(got, "\n"), strings.Split(want, "\n")
		i := 0
		for i < min(len(g), len(w))-1 && g[i] == w[i] {
			i++
		}
		t.Errorf("THIRD-PARTY-NOTICES is out of date, line %d:\n got %q\nwant %q\n"+
			"Write it with: go test ./cmd/kanished -run TestThirdPartyNotices -update", i+1, g[i], w[i])
	}

	// The file says that the web app has no third-party code. web/build.mjs also checks what goes into the bundle.
	var web struct{ Dependencies map[string]string }
	if err := json.Unmarshal([]byte(read("web/package.json")), &web); err != nil {
		t.Fatal(err)
	}
	if len(web.Dependencies) > 0 {
		t.Errorf("the web app has dependencies now, their licences are missing in THIRD-PARTY-NOTICES: %v", web.Dependencies)
	}
}

func TestNoticesText(t *testing.T) {
	root := t.TempDir()
	for name, text := range map[string]string{
		"go/LICENSE":                            "Go licence\n",
		"go/src/crypto/internal/boring/LICENSE": "only with boringcrypto\n",
		"go/src/crypto/internal/boring/a.go":    "// Copyright 2009,2010 The Go Authors. All rights reserved.\n// license that can be found in the LICENSE file.\npackage a\n",
		"go/src/vendor/x/LICENSE":               "Go licence\n",
		"go/src/math/a.go":                      "// Notes.\n// ====================\n// Copyright (C) 1993 by Sun.\n// Permission is granted.\n// ====================\n// More notes.\npackage a\n",
		"go/src/math/b.s":                       "/*\nCopyright (C) Others. May be used freely.\n*/\n",
		"go/src/math/c_test.go":                 "// Copyright Nobody. License: not compiled.\n",
		"one/LICENSE":                           "MIT\r\n",
		"one/LICENSE-3RD-PARTY.md":              "parts of one\nCopyright Else\nPermission is granted.\n",
		"one/licenses.go":                       "code\n",
		"one/copied.go":                         "// Copyright One. The license is in the LICENSE file.\n\n/*-\n * Copyright Someone\n * Permission is hereby granted.\n */\n\n// Copyright Else\n// Permission is granted.\nfunc f() {}\n",
		"one/header.go":                         "/*\nCopyright System\nPermission is hereby granted.\n*/\nconst c = 1\n",
		"one/used/deep/NOTICE":                  "notice of deep\n",
		"one/other/LICENSE":                     "not in the program\n",
		"two/COPYING":                           "MIT\n",
		"none/readme":                           "no licence here\n",
	} {
		path := filepath.Join(root, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	std := func(dir string, goFiles, sFiles []string) goPackage {
		return goPackage{Dir: filepath.Join(root, "go", "src", filepath.FromSlash(dir)), Standard: true, GoFiles: goFiles, SFiles: sFiles}
	}
	mod := func(name, dir string, goFiles ...string) goPackage {
		p := goPackage{Dir: filepath.Join(root, name, filepath.FromSlash(dir)), GoFiles: goFiles}
		raw := fmt.Sprintf(`{"Path":%q,"Version":"v1","Dir":%q}`, name, filepath.Join(root, name))
		if err := json.Unmarshal([]byte(raw), &p.Module); err != nil {
			t.Fatal(err)
		}
		return p
	}
	own := mod("none", "")
	own.Module.Main = true
	pkgs := []goPackage{
		own, mod("two", ""), mod("one", "used/deep"), mod("one", "", "copied.go", "header.go"), std("math", []string{"a.go"}, []string{"b.s"}),
		std("vendor/x", nil, nil), std("crypto/internal/boring", []string{"a.go"}, nil),
	}
	line := strings.Repeat("=", 100)
	goName := "Go (runtime and standard library) 1.2"
	want := noticesIntro + "- " + goName + "\n- one v1\n- two v1\n"
	for _, s := range [][2]string{
		{goName + ": LICENSE\n" + goName + ": src/vendor/x/LICENSE", "Go licence"},
		{goName + ": src/math/a.go", "Copyright (C) 1993 by Sun.\nPermission is granted."},
		{goName + ": src/math/b.s", "Copyright (C) Others. May be used freely."},
		{"one v1: LICENSE\ntwo v1: COPYING", "MIT"},
		{"one v1: LICENSE-3RD-PARTY.md", "parts of one\nCopyright Else\nPermission is granted."},
		{"one v1: copied.go", "Copyright Someone\nPermission is hereby granted."},
		{"one v1: used/deep/NOTICE", "notice of deep"},
	} {
		want += "\n" + line + "\n" + s[0] + "\n" + line + "\n\n" + s[1] + "\n"
	}
	for range 2 {
		got, err := thirdPartyNotices(pkgs, filepath.Join(root, "go"), "1.2")
		if err != nil {
			t.Fatal(err)
		}
		if got != want {
			t.Errorf("got:\n%s\nwant:\n%s", got, want)
		}
		slices.Reverse(pkgs) // the order does not count
	}

	if _, err := thirdPartyNotices(append(pkgs, mod("none", "")), filepath.Join(root, "go"), "1.2"); err == nil || err.Error() != "none v1 has no licence file" {
		t.Errorf("a module without a licence file: %v", err)
	}
	if _, err := thirdPartyNotices(pkgs, filepath.Join(root, "one"), "1.2"); err == nil {
		t.Error("a package outside its root: no error")
	}
}

func TestRunLicenses(t *testing.T) {
	var out, errOut bytes.Buffer
	if code := run([]string{"licenses"}, nil, &out, &errOut, noEnv); code != 0 || errOut.Len() > 0 {
		t.Fatalf("exit %d, stderr %q", code, errOut.String())
	}
	for _, text := range []string{"MIT License", noticesIntro, "\n- modernc.org/sqlite v", "Copyright © 2005-2020 Rich Felker, et al."} {
		if !strings.Contains(out.String(), text) {
			t.Errorf("%q is missing", text)
		}
	}
}
