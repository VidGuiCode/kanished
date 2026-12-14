// Global setup (P1-13): builds the real server, starts it on a free port with a temporary data dir,
// waits for /healthz and publishes everything through process.env for the specs and the teardown.
import { spawn, execFile } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileP = promisify(execFile);
const webDir = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
const repo = resolve(webDir, "..");

// freePort asks the OS for a free TCP port on 127.0.0.1.
function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", rej);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      srv.close(() => res(port));
    });
  });
}

async function waitHealthy(url: string, deadlineMs: number, logTail: () => string): Promise<void> {
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    try {
      const res = await fetch(`${url}/healthz`);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    if (Date.now() > deadline) {
      throw new Error(`server did not become healthy at ${url}/healthz within ${deadlineMs} ms.\nServer log tail:\n${logTail()}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

export default async function globalSetup(): Promise<void> {
  const tmp = await mkdtemp(join(tmpdir(), "kanished-e2e-"));
  try {
    await start(tmp);
  } catch (err) {
    // A setup that throws never reaches globalTeardown, so the temp dir (the built binary, the data
    // dir, the log) is removed here; a finally would remove it after a successful setup too. A
    // removal that keeps failing (the .exe can stay locked for a moment on Windows, so rm retries) is
    // reported, not thrown: the setup's own error is the one worth reading.
    try {
      await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
    } catch (rmErr) {
      console.error(`could not remove the e2e temp dir ${tmp}: ${String(rmErr)}`);
    }
    throw err;
  }
}

// start builds the server into tmp, starts it and publishes the run's values through process.env.
async function start(tmp: string): Promise<void> {
  const dataDir = join(tmp, "data");
  await mkdir(dataDir, { recursive: true });

  // Build the server (it embeds web/dist, which npm run build just produced).
  const bin = join(tmp, process.platform === "win32" ? "kanished.exe" : "kanished");
  try {
    await execFileP("go", ["build", "-o", bin, "./cmd/kanished"], { cwd: repo });
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string };
    throw new Error(`go build failed:\n${e.stdout ?? ""}${e.stderr ?? ""}`, { cause: err });
  }

  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const logPath = join(tmp, "server.log");
  const logFd = await open(logPath, "w");
  let child: ChildProcess;
  try {
    child = spawn(bin, ["serve"], {
      env: {
        ...process.env,
        KANISHED_ADDR: `127.0.0.1:${port}`,
        KANISHED_DATA_DIR: dataDir,
        KANISHED_LOG_LEVEL: "info",
        // The specs create many rooms from 127.0.0.1; limits have their own tests.
        KANISHED_ROOMS_PER_IP_PER_DAY: "100000",
        KANISHED_RATE_LIMIT_TOKEN: "100000/min",
        KANISHED_RATE_LIMIT_LINK: "100000/min",
        KANISHED_RATE_LIMIT_ADDRESS: "100000/min",
        KANISHED_RATE_LIMIT_PRESENCE: "100000/min",
        KANISHED_RATE_LIMIT: "100000/min",
      },
      stdio: ["ignore", logFd.fd, logFd.fd],
    });
  } finally {
    // The child holds its own copy of the handle; the parent's handle is closed here, before the
    // health wait. An open handle on server.log blocks removing the temp dir on Windows.
    await logFd.close();
  }
  if (child.pid === undefined) throw new Error("could not spawn kanished serve");

  const logTail = async () => {
    const { readFile } = await import("node:fs/promises");
    const buf = await readFile(logPath);
    return buf.toString("utf-8").slice(-4000);
  };
  try {
    await waitHealthy(url, 20_000, () => "");
  } catch (err) {
    child.kill();
    throw new Error(`${(err as Error).message}\nServer log tail:\n${await logTail()}`, { cause: err });
  }

  // Unique marker for this run: helpers.ts (mark) says which typed strings carry it, and the
  // teardown scan looks for it — and for every recorded key/secret value — in the data dir and the
  // server log.
  const mark = `zq${randomBytes(6).toString("hex")}`;
  const secretsFile = join(tmp, "secrets.txt");
  await writeFile(secretsFile, "");
  // The PID file lets a spec restart the server (P2-20): the test workers cannot reach the child
  // process object, so the current PID travels through the file and the teardown reads it too.
  const pidFile = join(tmp, "server.pid");
  await writeFile(pidFile, String(child.pid));

  process.env.KANISHED_E2E_URL = url;
  process.env.KANISHED_E2E_DATA = dataDir;
  process.env.KANISHED_E2E_LOG = logPath;
  process.env.KANISHED_E2E_MARK = mark;
  process.env.KANISHED_E2E_PID = String(child.pid);
  process.env.KANISHED_E2E_SECRETS = secretsFile;
  process.env.KANISHED_E2E_BIN = bin;
  process.env.KANISHED_E2E_ADDR = `127.0.0.1:${port}`;
  process.env.KANISHED_E2E_PIDFILE = pidFile;
}
