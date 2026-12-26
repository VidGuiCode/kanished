package config

import (
	"os"
	"reflect"
	"regexp"
	"strings"
	"testing"
)

// deployNetwork is the network of the examples in deploy/. Proxies in a container and on the host come from it.
const deployNetwork = "172.30.89.0/24"

var deployComposeFiles = []string{"deploy/docker-compose.yml", "deploy/caddy/docker-compose.yml",
	"deploy/traefik/docker-compose.yml", "deploy/nginx/docker-compose.yml"}

func readRepoFile(t *testing.T, name string) string {
	t.Helper()
	b, err := os.ReadFile("../../" + name)
	if err != nil {
		t.Fatal(err)
	}
	return strings.ReplaceAll(string(b), "\r\n", "\n")
}

// TestDeploymentFiles keeps the settings that a deployment needs in the files an operator follows:
// the step with the proxy in the README's deploy guide, and in the compose files the memory and log bounds and what
// the container must not be able to do. The image has nothing but the program, which runs without root, the
// certificate list, without which the bridge in the image cannot reach a server on https, and the licences.
func TestDeploymentFiles(t *testing.T) {
	_, guide, _ := strings.Cut(readRepoFile(t, "README.md"), "\n## Deploy on a VPS (about 10 minutes)\n")
	guide, _, _ = strings.Cut(guide, "\n## ")
	for _, want := range []string{"KANISHED_TRUSTED_PROXIES", "`" + deployNetwork + "`", `grep "X-Forwarded-For ignored"`} {
		if !strings.Contains(guide, want) {
			t.Errorf("README.md: the deploy guide does not name %s", want)
		}
	}
	for _, name := range append([]string{"docker-compose.yml"}, deployComposeFiles...) {
		testComposeFile(t, name)
	}
	dockerfile := readRepoFile(t, "Dockerfile")
	_, image, found := strings.Cut(dockerfile, "\nFROM scratch\n")
	if !found || strings.Contains(image, "\nFROM ") || strings.Count(image, "\nUSER ") != 1 || !strings.Contains(image, "\nUSER 65532:65532\n") {
		t.Error("Dockerfile: the last stage must be FROM scratch and run as 65532:65532")
	}
	if strings.Count(image, "\nCOPY ") != 4 || strings.Contains(image, "\nADD ") || !strings.Contains(image, "\nCOPY --from=build /out/kanished /kanished\n") ||
		!strings.Contains(image, "\nCOPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt\n") ||
		!strings.Contains(image, "\nCOPY LICENSE THIRD-PARTY-NOTICES /\n") {
		t.Error("Dockerfile: the last stage must hold only the program, the certificate list, the licences and the empty data folder")
	}
}

func testComposeFile(t *testing.T, name string) {
	t.Helper()
	compose := readRepoFile(t, name)
	for _, want := range []string{"KANISHED_TRUSTED_PROXIES", "KANISHED_PUBLIC_URL", "\n      GOMEMLIMIT: ", "\n          memory: ", "max-size: ", "max-file: ",
		"\n    read_only: true\n", "\n    cap_drop: [ALL]\n", "\n    security_opt: [\"no-new-privileges:true\"]\n"} {
		if !strings.Contains(compose, want) {
			t.Errorf("%s: %q is missing", name, strings.TrimSpace(want))
		}
	}
}

// TestServerStopsBeforeItsFiles: each command of the README that stops the server first works from any folder, and
// does not touch the files when the server did not stop.
func TestServerStopsBeforeItsFiles(t *testing.T) {
	readme := readRepoFile(t, "README.md")
	stops := strings.Count(readme, "docker compose stop ")
	safe := len(regexp.MustCompile(`\ncd ~/kanished\n(if )?docker compose stop kanished &&\ndocker run `).FindAllString(readme, -1))
	if stops < 3 || safe != stops {
		t.Errorf("README.md: %d of %d commands go to ~/kanished, stop the server and only then use its files; want all, at least 3", safe, stops)
	}
}

// TestReadmeCommands: no line in a bash block of the README has a comment. The shell of a Mac does not know comments
// in what people paste, and gives the # and the words behind it to the command.
func TestReadmeCommands(t *testing.T) {
	comment := regexp.MustCompile(`(?m)(?:^|\s)#.*$`)
	blocks := regexp.MustCompile("(?ms)^ *```bash\n(.*?)^ *```$").FindAllStringSubmatch(readRepoFile(t, "README.md"), -1)
	if len(blocks) < 15 {
		t.Fatalf("README.md: found only %d bash blocks", len(blocks))
	}
	for _, block := range blocks {
		for _, found := range comment.FindAllString(block[1], -1) {
			t.Errorf("README.md: a command has the comment %q; put it into the text", strings.TrimSpace(found))
		}
	}
}

// TestReleaseGuard: each job of the release workflow that publishes something asks right before it whether the tag
// still points to the commit that it checked out, and has the history for that. A job can be run again on its own.
func TestReleaseGuard(t *testing.T) {
	workflow := readRepoFile(t, ".github/workflows/release.yml")
	for job, publish := range map[string]string{"image": "          push: true\n", "release": "          gh release create "} {
		_, steps, _ := strings.Cut(workflow, "\n  "+job+":\n")
		steps, _, found := strings.Cut(steps, publish)
		if !found || strings.Contains(steps, "\n  latest:\n") {
			t.Fatalf("release.yml: the job %s has no %q", job, strings.TrimSpace(publish))
		}
		history := strings.Index(steps, "fetch-depth: 0")
		if guard := strings.LastIndex(steps, `bash scripts/release-guard.sh "$GITHUB_REF_NAME"`); history < 0 || guard < history {
			t.Errorf("release.yml: the job %s publishes without scripts/release-guard.sh and the whole history before it", job)
		}
	}
}

// TestDeployExamples keeps the examples in step: the same Kanished in each, the network that the setting names, and
// ports that show the proxy who a visitor is and leave no way around it.
func TestDeployExamples(t *testing.T) {
	extra := regexp.MustCompile(`(?m)^    (?:ports|labels):\n(?:      .*\n)+`)
	var first string
	for _, name := range deployComposeFiles {
		compose := readRepoFile(t, name)
		for _, want := range []string{"\n      KANISHED_TRUSTED_PROXIES: \"" + deployNetwork + "\"\n", "\n        - subnet: " + deployNetwork + "\n",
			"\n          gateway: 172.30.89.1\n", "\n    name: kanished\n", "\n    name: kanished-data\n", "\nname: kanished\n"} {
			if !strings.Contains(compose, want) {
				t.Errorf("%s: %q is missing", name, strings.TrimSpace(want))
			}
		}
		for _, port := range regexp.MustCompile(`(?m)^      - "([^"]*:[0-9]+(?:/udp)?)"$`).FindAllStringSubmatch(compose, -1) {
			if !strings.HasPrefix(port[1], "0.0.0.0:80:") && !strings.HasPrefix(port[1], "0.0.0.0:443:") && port[1] != "127.0.0.1:8080:8080" {
				t.Errorf("%s: port %q: Kanished only on 127.0.0.1, a proxy only on IPv4", name, port[1])
			}
		}
		for _, image := range regexp.MustCompile(`(?m)^    image: (.*)$`).FindAllStringSubmatch(compose, -1) {
			if !strings.HasPrefix(image[1], "${KANISHED_IMAGE:-") && !regexp.MustCompile(`:v?[0-9]+\.[0-9]+\.[0-9]+(-alpine)?$`).MatchString(image[1]) {
				t.Errorf("%s: image %q is not pinned to an exact version", name, image[1])
			}
		}
		_, service, _ := strings.Cut(compose, "\n  kanished:\n")
		service, _, _ = strings.Cut(service, "\n\n")
		service = extra.ReplaceAllString(service+"\n", "")
		if first == "" {
			first = service
		} else if service != first {
			t.Errorf("%s: the service kanished is not the one of %s", name, deployComposeFiles[0])
		}
	}
	if !strings.Contains(withoutHashes(readRepoFile(t, "deploy/nginx/docker-compose.yml")), "\n      - /etc/letsencrypt:/etc/letsencrypt:ro ") {
		t.Error("deploy/nginx/docker-compose.yml: the line for the certificate does not fit when its # is taken away")
	}
	docker, host := readRepoFile(t, "deploy/nginx/kanished.docker.conf"), readRepoFile(t, "deploy/nginx/kanished.conf")
	for _, line := range strings.Split(host, "\n") {
		if (strings.HasPrefix(line, "        ") || strings.Contains(line, " client_max_body_size ")) && !strings.Contains(line, " proxy_pass ") && !strings.Contains(docker, line+"\n") {
			t.Errorf("deploy/nginx/kanished.docker.conf: %q of kanished.conf is missing", strings.TrimSpace(line))
		}
	}
}

// withoutHashes does with each line what the README says about a setting: it takes away the # and nothing else.
func withoutHashes(compose string) string {
	return regexp.MustCompile(`(?m)^( *)#`).ReplaceAllString(compose, "$1")
}

// TestDocumentedSettings: the README and every compose file name each setting, with the default that the program has.
// In a compose file the setting is in line with the others when its # is taken away, or the file cannot be read.
func TestDocumentedSettings(t *testing.T) {
	settings := map[string]bool{}
	for _, m := range regexp.MustCompile(`get\("(KANISHED_[A-Z_]+)"\)`).FindAllStringSubmatch(readRepoFile(t, "internal/config/config.go"), -1) {
		settings[m[1]] = true
	}
	if len(settings) < 20 {
		t.Fatalf("found only %d settings in config.go", len(settings))
	}
	row := regexp.MustCompile("(?m)^\\| `(KANISHED_[A-Z_]+)` \\| (?:`([^`]*)`|empty)")
	line := regexp.MustCompile(`(?m)^      (KANISHED_[A-Z_]+): "?([^" \n]*)"?(?: .*)?$`)
	for name, pattern := range map[string]*regexp.Regexp{"README.md": row, "docker-compose.yml": line,
		deployComposeFiles[0]: line, deployComposeFiles[1]: line, deployComposeFiles[2]: line, deployComposeFiles[3]: line} {
		seen := map[string]int{}
		text := readRepoFile(t, name)
		if name != "README.md" {
			text = withoutHashes(text)
		}
		for _, m := range pattern.FindAllStringSubmatch(text, -1) {
			seen[m[1]]++
			if m[1] == "KANISHED_SITE" { // for the Caddyfile
				continue
			}
			if !settings[m[1]] {
				t.Errorf("%s: there is no setting %s", name, m[1])
			}
			switch m[1] {
			case "KANISHED_TRUSTED_PROXIES", "KANISHED_PUBLIC_URL", "KANISHED_METRICS_ADDR": // an example, not the default
				if name != "README.md" {
					continue
				}
			}
			cfg, err := Load(func(key string) string {
				if key == m[1] {
					return m[2]
				}
				return ""
			})
			if err != nil || !reflect.DeepEqual(cfg, Default()) {
				t.Errorf("%s: %q is not the default of %s (%v)", name, m[2], m[1], err)
			}
		}
		for setting := range settings {
			if seen[setting] != 1 {
				t.Errorf("%s: %s stands there %d times, want once", name, setting, seen[setting])
			}
		}
	}
}
