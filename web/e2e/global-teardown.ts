// Global teardown (P1-13): stops the server, then scans every file in the data dir (including -wal
// and -shm) and the server log for the unique marker and for every recorded key/secret value. Fails
// the run (keeping the temp dir) when any plaintext is found; removes the temp dir otherwise.
import { kill } from "node:process";
import { execFile } from "node:child_process";
import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

// stopServer terminates the e2e server. On Windows a plain kill(pid) can leave the .exe locked for
// a short moment after the pid is gone, which made removing the temp dir fail with EPERM; the
// process tree is force-killed there and the caller retries the removal.
async function stopServer(pid: number): Promise<void> {
  try {
    if (process.platform === "win32") await execFileP("taskkill", ["/F", "/T", "/PID", String(pid)]);
    else kill(pid);
  } catch {
    // already gone
  }
  // Wait until the process exits (at most 5 s).
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      kill(pid, 0);
    } catch {
      break;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

export default async function globalTeardown(): Promise<void> {
  // The PID file holds the server running now: a spec may have restarted it (P2-20), and then
  // KANISHED_E2E_PID names a process that is already gone.
  let pid = Number(process.env.KANISHED_E2E_PID ?? 0);
  const pidFile = process.env.KANISHED_E2E_PIDFILE ?? "";
  if (pidFile !== "") {
    try {
      const fromFile = Number((await readFile(pidFile, "utf-8")).trim());
      if (Number.isInteger(fromFile) && fromFile > 0) pid = fromFile;
    } catch {
      // no PID file: the server never started or the folder is gone
    }
  }
  if (pid > 0) await stopServer(pid);

  const dataDir = process.env.KANISHED_E2E_DATA ?? "";
  const logPath = process.env.KANISHED_E2E_LOG ?? "";
  const mark = process.env.KANISHED_E2E_MARK ?? "";
  const secretsFile = process.env.KANISHED_E2E_SECRETS ?? "";

  const needles: string[] = [mark];
  if (secretsFile !== "") {
    const secrets = await readFile(secretsFile, "utf-8");
    for (const line of secrets.split("\n")) {
      if (line.trim() !== "") needles.push(line.trim());
    }
  }

  // Collect every file under the data dir, then the log.
  const files: string[] = [];
  if (dataDir !== "") {
    for (const entry of await readdir(dataDir, { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) files.push(join(entry.parentPath, entry.name));
    }
  }
  if (logPath !== "") files.push(logPath);

  const hits: string[] = [];
  for (const file of files) {
    const buf = await readFile(file);
    const text = buf.toString("utf-8");
    for (const needle of needles) {
      if (needle !== "" && text.includes(needle)) {
        hits.push(`${file} contains ${needle.startsWith("zq") ? "the marker" : "a key/secret value"}`);
      }
    }
  }
  if (hits.length > 0) {
    // Keep the temp dir and fail with a clear message.
    console.error(`PLAINTEXT LEAK in e2e run:\n  ${hits.join("\n  ")}\nTemp dir kept at: ${dataDir}`);
    throw new Error(`e2e teardown scan found plaintext on disk or in the log (${hits.length} hit(s))`);
  }

  // Remove the temp dir (data dir's parent). The .exe can stay locked briefly after the kill
  // (EPERM on Windows), so retry a few times before giving up.
  const tmp = dataDir !== "" ? join(dataDir, "..") : "";
  if (tmp !== "") {
    for (let attempt = 0; ; attempt++) {
      try {
        await rm(tmp, { recursive: true, force: true });
        break;
      } catch (err) {
        if (attempt >= 4 || (err as NodeJS.ErrnoException).code !== "EPERM") throw err;
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }
}
