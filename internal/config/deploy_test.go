package config

import (
	"os"
	"strings"
	"testing"
)

// TestDeploymentFiles keeps the settings that a deployment needs in the files an operator follows:
// the proxy step in the README's quickstart, and the memory and log bounds in the compose file.
func TestDeploymentFiles(t *testing.T) {
	readme, err := os.ReadFile("../../README.md")
	if err != nil {
		t.Fatal(err)
	}
	_, quickstart, _ := strings.Cut(string(readme), "\n## Quickstart\n")
	quickstart, _, _ = strings.Cut(quickstart, "\n## ")
	if !strings.Contains(quickstart, "KANISHED_TRUSTED_PROXIES") {
		t.Error("README.md: the quickstart does not name KANISHED_TRUSTED_PROXIES")
	}
	compose, err := os.ReadFile("../../docker-compose.yml")
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"KANISHED_TRUSTED_PROXIES", "KANISHED_PUBLIC_URL", "\n      GOMEMLIMIT: ", "\n          memory: ", "max-size: ", "max-file: "} {
		if !strings.Contains(string(compose), want) {
			t.Errorf("docker-compose.yml: %q is missing", strings.TrimSpace(want))
		}
	}
}
