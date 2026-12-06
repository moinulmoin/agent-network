export interface CodexMcpConfigOptions {
  serverName?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  bearerTokenEnvVar?: string;
}

export interface CodexMcpConfigResult {
  serverName: string;
  configPath: string;
  cliCommand: string;
  cliArgs: string[];
  tomlSnippet: string;
}

function shellQuote(arg: string): string {
  if (/^[a-zA-Z0-9_./:@=-]+$/.test(arg)) {
    return arg;
  }
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function formatTomlKey(key: string): string {
  if (/^[a-zA-Z0-9_-]+$/.test(key)) {
    return key;
  }
  return tomlString(key);
}

export function generateCodexMcpConfig(
  options: CodexMcpConfigOptions = {}
): CodexMcpConfigResult {
  const serverName = options.serverName ?? "agent_network";
  const envEntries = Object.entries(options.env ?? {}).sort(([a], [b]) =>
    a.localeCompare(b)
  );

  const cliArgs: string[] = ["mcp", "add", serverName];
  const tomlLines: string[] = [`[mcp_servers.${formatTomlKey(serverName)}]`];

  if (options.url) {
    cliArgs.push("--url", options.url);
    tomlLines.push(`url = ${tomlString(options.url)}`);

    if (options.bearerTokenEnvVar) {
      cliArgs.push("--bearer-token-env-var", options.bearerTokenEnvVar);
      tomlLines.push(
        `bearer_token_env_var = ${tomlString(options.bearerTokenEnvVar)}`
      );
    }
  } else {
    const command = options.command ?? "agent-network-mcp";
    const args = options.args ?? [];

    for (const [key, value] of envEntries) {
      cliArgs.push("--env", `${key}=${value}`);
    }
    cliArgs.push("--", command, ...args);

    tomlLines.push(`command = ${tomlString(command)}`);
    if (args.length > 0) {
      tomlLines.push(`args = [${args.map(tomlString).join(", ")}]`);
    }
    if (envEntries.length > 0) {
      tomlLines.push("");
      tomlLines.push(`[mcp_servers.${formatTomlKey(serverName)}.env]`);
      for (const [key, value] of envEntries) {
        tomlLines.push(`${formatTomlKey(key)} = ${tomlString(value)}`);
      }
    }
  }

  const cliCommand = ["codex", ...cliArgs].map(shellQuote).join(" ");

  return {
    serverName,
    configPath: "~/.codex/config.toml",
    cliCommand,
    cliArgs,
    tomlSnippet: `${tomlLines.join("\n")}\n`,
  };
}
