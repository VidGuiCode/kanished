//go:build !linux

package e2e

import "os/exec"

func start(cmd *exec.Cmd) error { return cmd.Start() }
