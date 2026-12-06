export interface CommandRunOptions {
  cwd?: string;
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
}

export interface CommandRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export type CommandRunner = (
  command: string,
  args: string[],
  options?: CommandRunOptions
) => Promise<CommandRunResult>;

export const defaultCommandRunner: CommandRunner = async (
  command,
  args,
  options = {}
): Promise<CommandRunResult> => {
  const timeoutMs = options.timeoutMs ?? 30_000;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    const proc = Bun.spawn([command, ...args], {
      cwd: options.cwd,
      env: options.env ? { ...process.env, ...options.env } : process.env,
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
    });

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          proc.kill("SIGTERM");
        } catch {
          // Process may have already exited
        }
      }, timeoutMs);
    }

    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    return {
      exitCode: timedOut ? 124 : exitCode,
      stdout,
      stderr: timedOut
        ? stderr || `Command timed out after ${timeoutMs}ms`
        : stderr,
      timedOut,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      exitCode: 127,
      stdout: "",
      stderr: message,
      timedOut: false,
    };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
};
