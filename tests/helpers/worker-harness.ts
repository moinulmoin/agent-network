import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export interface RunningWorker {
  url: string;
  port: number;
  stop: () => Promise<void>;
}

async function getFreePort(): Promise<number> {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", rej);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => rej(new Error("Could not allocate ephemeral port")));
        return;
      }
      const { port } = addr;
      srv.close(() => res(port));
    });
  });
}

export async function startLocalWorker(): Promise<RunningWorker> {
  const port = await getFreePort();
  const persistDir = mkdtempSync(join(tmpdir(), "anet-wrangler-"));
  const workerDir = resolve(import.meta.dir, "../../apps/worker");
  const wranglerBin = resolve(
    import.meta.dir,
    "../../apps/worker/node_modules/.bin/wrangler"
  );

  const proc = Bun.spawn(
    [
      wranglerBin,
      "dev",
      "--local",
      "--ip",
      "127.0.0.1",
      "--port",
      String(port),
      "--persist-to",
      persistDir,
      "--show-interactive-dev-session=false",
    ],
    {
      cwd: workerDir,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        CI: "true",
        WRANGLER_SEND_METRICS: "false",
      },
    }
  );

  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 25_000;
  let ready = false;

  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/health`);
      if (res.ok) {
        ready = true;
        break;
      }
    } catch {
      // Still starting
    }
    await Bun.sleep(150);
  }

  if (!ready) {
    const stderr = await new Response(proc.stderr).text().catch(() => "");
    proc.kill();
    rmSync(persistDir, { recursive: true, force: true });
    throw new Error(`wrangler dev failed to start within 25s: ${stderr}`);
  }

  return {
    url,
    port,
    stop: async () => {
      proc.kill("SIGTERM");
      await Promise.race([proc.exited, Bun.sleep(3000)]);
      try {
        proc.kill("SIGKILL");
      } catch {
        // Already exited
      }
      rmSync(persistDir, { recursive: true, force: true });
    },
  };
}

export async function waitForCondition(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 8000,
  intervalMs = 50
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await Bun.sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}
