package config

import (
	"os"
	"strings"
	"testing"
)

// TestDeploymentFiles keeps the settings that a deployment needs in the files an operator follows:
// the proxy step in the README's quickstart, and in the compose file the memory and log bounds and what the
// container must not be able to do. The image has nothing but the program, which runs without root.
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
	for _, want := range []string{"KANISHED_TRUSTED_PROXIES", "KANISHED_PUBLIC_URL", "\n      GOMEMLIMIT: ", "\n          memory: ", "max-size: ", "max-file: ",
		"\n    read_only: true\n", "\n    cap_drop: [ALL]\n", "\n    security_opt: [\"no-new-privileges:true\"]\n"} {
		if !strings.Contains(string(compose), want) {
			t.Errorf("docker-compose.yml: %q is missing", strings.TrimSpace(want))
		}
	}
	dockerfile, err := os.ReadFile("../../Dockerfile")
	if err != nil {
		t.Fatal(err)
	}
	_, image, found := strings.Cut(string(dockerfile), "\nFROM scratch\n")
	if !found || strings.Contains(image, "\nFROM ") || strings.Count(image, "\nUSER ") != 1 || !strings.Contains(image, "\nUSER 65532:65532\n") {
		t.Error("Dockerfile: the last stage must be FROM scratch and run as 65532:65532")
	}
	if strings.Count(image, "\nCOPY ") != 2 || strings.Contains(image, "\nADD ") || !strings.Contains(image, "\nCOPY --from=build /out/kanished /kanished\n") {
		t.Error("Dockerfile: the last stage must hold only the program and the empty data folder")
	}
}
