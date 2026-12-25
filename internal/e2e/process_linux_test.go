package e2e

import (
	"os/exec"
	"runtime"
	"sync"
	"syscall"
)

// start runs cmd so that the kernel ends it when this test process dies, also from a -timeout or a
// kill, when no cleanup runs. That signal comes when the thread that started the child ends, so all of
// them are started by one thread that stays.
func start(cmd *exec.Cmd) error {
	cmd.SysProcAttr = &syscall.SysProcAttr{Pdeathsig: syscall.SIGKILL}
	done := make(chan error)
	starter() <- func() { done <- cmd.Start() }
	return <-done
}

var starter = sync.OnceValue(func() chan<- func() {
	work := make(chan func())
	go func() {
		runtime.LockOSThread()
		for f := range work { // never closed
			f()
		}
	}()
	return work
})
