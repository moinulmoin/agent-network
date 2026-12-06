export interface ClaudeMcpConfigOptions {
  serverName?: string;
  transport?: "stdio" | "http" | "sse";
  scope?: "local" | "user" | "project";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

export interface ClaudeMcpServerEntry {
  type?: "stdio" | "http" | "sse";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

export interface ClaudeMcpJson {
  mcpServers: Record<string, ClaudeMcpServerEntry>;
}

export interface ClaudeMcpConfigResult {
  serverName: string;
  configPath: string;
  cliCommand: string;
  cliArgs: string[];
  mcpJson: ClaudeMcpJson;
  mcpJsonSnippet: string;
}

function shellQuote(arg: string): string {
  if (/^[a-zA-Z0-9_./:@=-]+$/.test(arg)) {
    return arg;
  }
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export function generateClaudeMcpConfig(
  options: ClaudeMcpConfigOptions = {}
): ClaudeMcpConfigResult {
  const serverName = options.serverName ?? "agent-network";
  const transport = options.transport ?? (options.url ? "http" : "stdio");
  const cliArgs: string[] = ["mcp", "add"];

  if (options.scope) {
    cliArgs.push("--scope", options.scope);
  }

  let entry: ClaudeMcpServerEntry;

  if (transport === "http" || transport === "sse") {
    const url = options.url ?? "http://localhost:8787/mcp";
    cliArgs.push("--transport", transport, serverName, url);

    const headerEntries = Object.entries(options.headers ?? {}).sort(([a], [b]) =>
      a.localeCompare(b)
    );
    for (const [key, value] of headerEntries) {
      cliArgs.push("--header", `${key}: ${value}`);
    }

    entry = {
      type: transport,
      url,
      ...(headerEntries.length > 0
        ? { headers: Object.fromEntries(headerEntries) }
        : {}),
    };
  } else {
    const command = options.command ?? "agent-network-mcp";
    const args = options.args ?? [];
    const envEntries = Object.entries(options.env ?? {}).sort(([a], [b]) =>
      a.localeCompare(b)
    );

    cliArgs.push(serverName);
    for (const [key, value] of envEntries) {
      cliArgs.push("-e", `${key}=${value}`);
    }
    cliArgs.push("--", command, ...args);

    entry = {
      type: "stdio",
      command,
      ...(args.length > 0 ? { args: [...args] } : {}),
      ...(envEntries.length > 0 ? { env: Object.fromEntries(envEntries) } : {}),
    };
  }

  const mcpJson: ClaudeMcpJson = {
    mcpServers: {
      [serverName]: entry,
    },
  };

  const cliCommand = ["claude", ...cliArgs].map(shellQuote).join(" ");

  return {
    serverName,
    configPath: ".mcp.json",
    cliCommand,
    cliArgs,
    mcpJson,
    mcpJsonSnippet: `${JSON.stringify(mcpJson, null, 2)}\n`,
  };
}
