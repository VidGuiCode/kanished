package store

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
)

// readmeBlock returns the first commands with the word in them that the README has after the line.
func readmeBlock(t *testing.T, after, word string) string {
	t.Helper()
	b, err := os.ReadFile("../../README.md")
	if err != nil {
		t.Fatal(err)
	}
	_, text, _ := strings.Cut(string(b), "\n"+after+"\n")
	for {
		_, rest, found := strings.Cut(text, "```bash\n")
		block, rest, closed := strings.Cut(rest, "```")
		if !found || !closed {
			t.Fatalf("README.md: no commands with %q after %q", word, after)
		}
		if strings.Contains(block, word) {
			return block
		}
		text = rest
	}
}

// readmeScript returns the commands that a block of the README runs in a container, for two folders of the test
// in place of /data and /backup.
func readmeScript(t *testing.T, after, dataDir, backupDir string) string {
	t.Helper()
	_, text, _ := strings.Cut(readmeBlock(t, after, " sh -ec '\n"), " sh -ec '\n")
	script, _, found := strings.Cut(text, "'")
	if !found {
		t.Fatalf("README.md: no end of sh -ec '...' after %q", after)
	}
	return strings.NewReplacer("/data", dataDir, "/backup", backupDir).Replace(script)
}

// atStep does something before command number $STOP that can take time or change a file: $SIGNAL ends the shell without
// a word, as a power loss does (KILL), or asks it to end. The commands that ran are in the output.
const atStep = `
n=0
step() { n=$((n+1)); if [ $n -eq "$STOP" ]; then echo "! $SIGNAL" >&2; kill -$SIGNAL $$; fi; echo "+ $*" >&2; }
mv() { step mv "$@"; command mv "$@"; }
rm() { step rm "$@"; command rm "$@"; }
mkdir() { step mkdir "$@"; command mkdir "$@"; }
rmdir() { step rmdir "$@"; command rmdir "$@"; }
sync() { step sync; }
tar() { step tar "$@"; command tar "$@"; }
`

// shells are those that are here: the one of the system, and the one of the README.
func shells() map[string][]string {
	found := map[string][]string{"sh": {"sh"}}
	if _, err := exec.LookPath("busybox"); err == nil {
		found["busybox"] = []string{"busybox", "sh"}
	}
	return found
}

func runScript(shell []string, script, file string) (string, error) {
	return runUntil(shell, script, file, "KILL", 0)
}

func runUntil(shell []string, script, file, signal string, stop int) (string, error) {
	args := append(append([]string{}, shell[1:]...), "-ec", script)
	cmd := exec.Command(shell[0], args...)
	cmd.Env = append(os.Environ(), "FILE="+file, "SIGNAL="+signal, fmt.Sprintf("STOP=%d", stop))
	out, err := cmd.CombinedOutput()
	return string(out), err
}

// copyData returns a copy of a data folder.
func copyData(t *testing.T, from string) string {
	t.Helper()
	dir := t.TempDir()
	if err := os.CopyFS(dir, os.DirFS(from)); err != nil {
		t.Fatal(err)
	}
	return dir
}

// makeData fills a data folder with one room and one list in instance.db, both of which carry the name.
func makeData(t *testing.T, dir, name string) {
	t.Helper()
	st, err := Open(dir, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	createTestRoom(t, st, roomNamed(name))
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}
	in, err := OpenInstance(context.Background(), dir, 10, 1, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := in.db.Exec("CREATE TABLE test_" + name + " (x)"); err != nil {
		t.Fatal(err)
	}
	if err := in.Close(); err != nil {
		t.Fatal(err)
	}
}

func roomNamed(name string) string { return (name + strings.Repeat("A", 22))[:22] }

// dataNames says whose data a folder holds: "old", "new", or both when they are mixed.
func dataNames(t *testing.T, dir string) string {
	t.Helper()
	var names []string
	for _, name := range []string{"old", "new"} {
		_, err := os.Stat(filepath.Join(dir, "rooms", roomNamed(name)+".db"))
		b, _ := os.ReadFile(filepath.Join(dir, "instance.db"))
		room, instance := err == nil, strings.Contains(string(b), "test_"+name)
		switch {
		case room && instance:
			names = append(names, name)
		case room || instance:
			names = append(names, "half "+name)
		}
	}
	return strings.Join(names, "+")
}

// serverSees starts the store on the folder as the server does and says whose data it has.
func serverSees(t *testing.T, dir string) string {
	t.Helper()
	st, err := Open(dir, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if errors.Is(err, ErrUnfinishedRestore) {
		return "refused"
	}
	if err != nil {
		t.Fatal(err)
	}
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}
	return dataNames(t, dir)
}

// TestReadmeRestore runs the backup and the restore of the README on real data folders. Wherever the restore ends,
// the server has all of the old data, or all of the restored data, or does not start. Then the same commands bring it
// to an end, and with a damaged backup they put the old data back. The old data is kept in one piece.
func TestReadmeRestore(t *testing.T) {
	for name, shell := range shells() {
		t.Run(name, func(t *testing.T) {
			backups := t.TempDir()
			newData := t.TempDir()
			makeData(t, newData, "new")
			if err := os.MkdirAll(filepath.Join(newData, "restore/before-1/rooms"), 0o700); err != nil {
				t.Fatal(err)
			}
			out, err := runScript(shell, readmeScript(t, "## Backups", newData, backups), "good.tgz")
			if err != nil || !strings.Contains(out, "saved good.tgz") {
				t.Fatalf("backup: %v\n%s", err, out)
			}
			if list, err := exec.Command("tar", "tzf", filepath.Join(backups, "good.tgz")).Output(); err != nil || strings.Contains(string(list), "restore") {
				t.Errorf("the backup holds what a restore put aside: %v\n%s", err, list)
			}
			good, err := os.ReadFile(filepath.Join(backups, "good.tgz"))
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(backups, "damaged.tgz"), good[:len(good)/2], 0o600); err != nil {
				t.Fatal(err)
			}
			if out, err := exec.Command("tar", "czf", filepath.Join(backups, "other.tgz"), "-C", backups, "good.tgz").CombinedOutput(); err != nil {
				t.Fatalf("%v\n%s", err, out)
			}

			oldData := t.TempDir()
			makeData(t, oldData, "old")
			for _, file := range []string{"missing.tgz", "damaged.tgz", "other.tgz", ""} {
				dir := copyData(t, oldData)
				out, err := runScript(shell, readmeScript(t, "### Restore a backup", dir, backups), file)
				if err == nil || strings.Contains(out, "restored") {
					t.Errorf("restore of %q: no error\n%s", file, out)
				}
				if got := serverSees(t, dir); got != "old" {
					t.Errorf("restore of %q: the server has %q, want the old data", file, got)
				}
				if left, _ := os.ReadDir(filepath.Join(dir, "restore")); len(left) != 0 {
					t.Errorf("restore of %q leaves %v, which takes space", file, left)
				}
			}

			// Everything is on the disk before the old data is touched, and again before the restore counts as complete.
			order := regexp.MustCompile(`(?s)\+ tar xzf [^\n]*\n\+ sync\n\+ mkdir restore/unfinished\n(\+ mv [^\n]*\n)+\+ sync\n\+ mv restore/unfinished restore/before-`)
			seen := map[string]int{}
			for stop := 1; ; stop++ {
				dir := copyData(t, oldData)
				script := atStep + readmeScript(t, "### Restore a backup", dir, backups)
				out, err := runUntil(shell, script, "good.tgz", "KILL", stop)
				if err == nil && !order.MatchString(out) {
					t.Errorf("the commands and their order:\n%s\nwant %s", out, order)
				}
				state := serverSees(t, dir)
				seen[state]++
				if err == nil {
					if state != "new" || !strings.Contains(out, "restored.") {
						t.Errorf("a whole restore: the server has %q\n%s", state, out)
					}
				} else if state != "old" && state != "new" && state != "refused" {
					t.Errorf("killed before command %d: the server starts with %q", stop, state)
				}
				if state == "refused" {
					putBack(t, shell, dir, backups)
				}
				for _, signal := range []string{"HUP", "INT", "TERM"} {
					endGently(t, shell, copyData(t, oldData), backups, signal, stop)
				}
				if out, err := runScript(shell, script, "good.tgz"); err != nil {
					t.Errorf("killed before command %d, then once more: %v\n%s", stop, err, out)
				}
				if got := serverSees(t, dir); got != "new" {
					t.Errorf("killed before command %d, then once more: the server has %q", stop, got)
				}
				kept, _ := filepath.Glob(filepath.Join(dir, "restore", "before-*"))
				old := 0
				for _, k := range kept {
					switch dataNames(t, k) {
					case "old":
						old++
					case "new": // the restore was complete, and the second one put its result aside
					default:
						t.Errorf("killed before command %d: %s holds %q", stop, filepath.Base(k), dataNames(t, k))
					}
				}
				want := 1
				if state == "new" {
					want = 2
				}
				if old != 1 || len(kept) != want {
					t.Errorf("killed before command %d: the old data is kept %d times in %v, want once in %d", stop, old, kept, want)
				}
				if err == nil {
					break
				}
			}
			if seen["old"] < 3 || seen["refused"] < 5 || seen["new"] < 2 {
				t.Errorf("the kills met these states: %v", seen)
			}
		})
	}
}

// putBack runs the restore with a damaged backup on a folder in which a restore ended in the middle of the swap. It
// puts the old data back, also when it is itself killed or asked to end before any of its commands.
func putBack(t *testing.T, shell []string, half, backups string) {
	t.Helper()
	for _, signal := range []string{"KILL", "TERM"} {
		for stop, met := 1, true; met; stop++ {
			dir := copyData(t, half)
			script := atStep + readmeScript(t, "### Restore a backup", dir, backups)
			out, err := runUntil(shell, script, "damaged.tgz", signal, stop)
			if err == nil || strings.Contains(out, "restored.") {
				t.Errorf("a damaged backup after a crash: no error\n%s", out)
			}
			met = strings.Contains(out, "! "+signal)
			state := serverSees(t, dir)
			if state != "old" && (signal != "KILL" || state != "refused") {
				t.Errorf("%s before command %d of the second try: the server has %q\n%s", signal, stop, state, out)
			}
			if out, err := runScript(shell, script, "damaged.tgz"); err == nil {
				t.Errorf("a damaged backup: no error\n%s", out)
			}
			if got := serverSees(t, dir); got != "old" {
				t.Errorf("%s before command %d of the second try, then once more: the server has %q, want the old data", signal, stop, got)
			}
		}
	}
}

// endGently asks a restore to end before one of its commands, as Ctrl-C does. It ends with the old data and leaves
// nothing behind, or goes on when the swap has begun.
func endGently(t *testing.T, shell []string, dir, backups, signal string, stop int) {
	t.Helper()
	out, err := runUntil(shell, atStep+readmeScript(t, "### Restore a backup", dir, backups), "good.tgz", signal, stop)
	want := "old"
	if err == nil {
		want = "new"
	}
	if got := serverSees(t, dir); got != want {
		t.Errorf("%s before command %d: the server has %q, want %q\n%s", signal, stop, got, want, out)
	}
	// TERM only: a test that runs in the background can start with the two others ignored, and a shell keeps that.
	before, _, met := strings.Cut(out, "! TERM")
	if met && !strings.Contains(before, "+ sync") && err == nil {
		t.Errorf("TERM before command %d, while the old data is in place, does not end the restore\n%s", stop, out)
	}
	if left, _ := os.ReadDir(filepath.Join(dir, "restore")); err != nil && len(left) != 0 {
		t.Errorf("%s before command %d leaves %v, which takes space", signal, stop, left)
	}
}

// badTar writes a damaged backup without an error, as a broken disk can.
const badTar = `
tar() { case $1 in czf) echo damaged > "$2";; *) command tar "$@";; esac; }
`

// TestReadmeBackupRefuses: a volume without data or with an unfinished restore, a backup that cannot be read again
// and one that is asked to end give an error and no file.
func TestReadmeBackupRefuses(t *testing.T) {
	for name, shell := range shells() {
		t.Run(name, func(t *testing.T) {
			empty, unfinished := t.TempDir(), t.TempDir()
			makeData(t, unfinished, "old")
			if err := os.MkdirAll(filepath.Join(unfinished, unfinishedRestore), 0o700); err != nil {
				t.Fatal(err)
			}
			whole, backups := t.TempDir(), t.TempDir()
			makeData(t, whole, "old")
			out, err := runScript(shell, badTar+readmeScript(t, "## Backups", whole, backups), "a.tgz")
			if left, _ := os.ReadDir(backups); err == nil || len(left) != 0 || strings.Contains(out, "saved") {
				t.Errorf("a damaged backup: %v, files %v\n%s", err, left, out)
			}
			for stop := 1; ; stop++ {
				backups := t.TempDir()
				out, err := runUntil(shell, atStep+readmeScript(t, "## Backups", whole, backups), "a.tgz", "TERM", stop)
				if strings.Contains(out, "saved a.tgz") {
					if stop < 4 {
						t.Errorf("TERM before command %d of a backup does not end it: %v\n%s", stop, err, out)
					}
					break
				}
				if left, _ := os.ReadDir(backups); err == nil || len(left) != 0 {
					t.Errorf("TERM before command %d of a backup: %v, files %v\n%s", stop, err, left, out)
				}
			}
			for _, dir := range []string{empty, unfinished} {
				backups := t.TempDir()
				out, err := runScript(shell, readmeScript(t, "## Backups", dir, backups), "a.tgz")
				if left, _ := os.ReadDir(backups); err == nil || len(left) != 0 || !strings.Contains(out, "no complete data") {
					t.Errorf("backup of %s: %v, files %v\n%s", dir, err, left, out)
				}
				out, err = runScript(shell, readmeScript(t, "### Restore a backup", empty, backups), "a.tgz")
				if left, _ := os.ReadDir(empty); err == nil || len(left) != 0 || !strings.Contains(out, "Start Kanished once") {
					t.Errorf("restore into an empty volume: %v, files %v\n%s", err, left, out)
				}
			}
		})
	}
}

// docker stands in for the program of that name: it writes down what it is asked, fails when a call starts with
// $FAIL, and runs the command of a container with the folder $DATA as the volume.
const docker = `#!/bin/sh
echo "$1 $2 $3" | head -n 1 >> "$CALLS"
case "$1 $2" in "$FAIL") echo "docker: no"; exit 1;; esac
[ "$1" = run ] || exit 0
while [ "$1" != busybox:1.38.0 ]; do
  case $1 in -e) export "$2";; esac
  shift
done
shift
for arg; do
  set -- "$@" "$(printf %s "$arg" | sed "s#/data#$DATA#g; s#/backup#$PWD#g")"
  shift
done
exec $BOX "$@"
`

// pasted runs a block of the README as a person does, with docker as above, and returns what it prints and the calls.
func pasted(t *testing.T, shell []string, block, home, data, fail string) (string, string) {
	t.Helper()
	bin := t.TempDir()
	if err := os.WriteFile(filepath.Join(bin, "docker"), []byte(docker), 0o700); err != nil {
		t.Fatal(err)
	}
	calls := filepath.Join(bin, "calls")
	cmd := exec.Command("bash", "-c", block)
	cmd.Env = append(os.Environ(), "HOME="+home, "PATH="+bin+":"+os.Getenv("PATH"), "CALLS="+calls, "DATA="+data,
		"FAIL="+fail, "BOX="+strings.Join(shell[:len(shell)-1], " "))
	out, _ := cmd.CombinedOutput()
	b, err := os.ReadFile(calls)
	if err != nil {
		t.Fatalf("no call of docker: %v\n%s", err, out)
	}
	return string(out), string(b)
}

// TestReadmeBlocks pastes whole blocks of the README. Kanished is stopped before its files are read or changed, and
// starts again after a backup, and after a restore only when that is complete. What the restore says at its end is true.
func TestReadmeBlocks(t *testing.T) {
	const stop, run, start = "compose stop kanished\n", "run --rm -e\n", "compose start kanished\n"
	const restore, wait = "run --rm --name\n", "wait kanished-restore \n"
	for name, shell := range shells() {
		t.Run(name, func(t *testing.T) {
			home := t.TempDir()
			here := filepath.Join(home, "kanished")
			if err := os.Mkdir(here, 0o700); err != nil {
				t.Fatal(err)
			}
			newData, oldData := t.TempDir(), t.TempDir()
			makeData(t, newData, "new")
			makeData(t, oldData, "old")

			backup := readmeBlock(t, "## Backups", "tar czf")
			for _, c := range []struct{ data, fail, says, calls string }{
				{newData, "compose stop", "NOTHING was saved", stop + start},
				{t.TempDir(), "", "NOTHING was saved", stop + run + start},
				{newData, "", "saved kanished-", stop + run + start},
			} {
				out, calls := pasted(t, shell, backup, home, c.data, c.fail)
				files, _ := os.ReadDir(here)
				saved := strings.HasPrefix(c.says, "saved")
				if !strings.Contains(out, c.says) || calls != c.calls || saved != (len(files) == 1) || saved == strings.Contains(out, "NOTHING") {
					t.Errorf("backup, want %q and the calls\n%sgot files %v and\n%s%s", c.says, c.calls, files, calls, out)
				}
			}
			files, err := os.ReadDir(here)
			if err != nil || len(files) != 1 {
				t.Fatalf("no backup: %v, %v", files, err)
			}

			block := readmeBlock(t, "### Restore a backup", "tar xzf")
			const example = "FILE=kanished-2026-12-31-180000.tgz"
			if lines := strings.Split(block, "\n"); !strings.Contains(lines[2], example) {
				t.Fatalf("the name of the backup is not in the third line: %s", lines[2])
			}
			right := strings.Replace(block, example, "FILE="+files[0].Name(), 1)
			for _, c := range []struct{ block, fail, says, calls, data string }{
				{right, "compose stop", "NOT restored.", stop + wait, "old"},
				{block, "", "NOT restored.", stop + restore + wait, "old"},
				{right, "compose start", "restored. The data", stop + restore + start, "new"},
				{right, "", "restored. The data", stop + restore + start, "new"},
			} {
				dir := copyData(t, oldData)
				out, calls := pasted(t, shell, c.block, home, dir, c.fail)
				if !strings.Contains(out, c.says) || calls != c.calls || strings.Contains(out, "NOT") != (c.data == "old") {
					t.Errorf("restore, want %q and the calls\n%sgot\n%s%s", c.says, c.calls, calls, out)
				}
				if got := serverSees(t, dir); got != c.data {
					t.Errorf("restore: the server has %q, want %q\n%s", got, c.data, out)
				}
			}
		})
	}
}

// TestReadmeDeleteBefore: the command that frees the space takes only the data that complete restores put aside.
func TestReadmeDeleteBefore(t *testing.T) {
	dir := t.TempDir()
	for _, folder := range []string{"rooms", "restore/before-1/rooms", "restore/before-1-2", "restore/new", unfinishedRestore} {
		if err := os.MkdirAll(filepath.Join(dir, folder), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	for name, shell := range shells() {
		data := copyData(t, dir)
		out, _ := pasted(t, shell, readmeBlock(t, "### Restore a backup", "docker run --rm -v kanished-data:/data busybox"), t.TempDir(), data, "")
		left, err := filepath.Glob(filepath.Join(data, "restore", "*"))
		if want := []string{filepath.Join(data, "restore/new"), filepath.Join(data, unfinishedRestore)}; err != nil || !slices.Equal(left, want) {
			t.Errorf("%s: left are %v, want %v\n%s", name, left, want, out)
		}
	}
}
