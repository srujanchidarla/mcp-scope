import { basename } from "node:path";

export const DEFAULT_PORT = 7337;

export const HELP = `mcp-scope: watch the traffic between an AI host and an MCP server, live.

Usage
  mcp-scope [options] -- <command> [args...]   wrap an MCP server
  mcp-scope ls                                 list running sessions and their URLs
  mcp-scope view [options] <file.jsonl>        open an export or --log file in the UI

Options
  -p, --port <n>     preferred UI port (default ${DEFAULT_PORT}; the next free one is used if taken)
  -n, --name <name>  label shown in the UI (default: guessed from the command)
  -l, --log <file>   also append every message to a JSONL file (open it later with \`view\`)
      --open         open the UI in your browser on start
  -q, --quiet        don't print the UI URL to stderr
  -h, --help         show this help
  -v, --version      show the version

Example
  Replace the server command in your host's MCP config:
    "command": "npx",
    "args": ["-y", "@srujanchidarla/mcp-scope", "--", "npx", "-y", "@modelcontextprotocol/server-everything"]
  then run \`npx @srujanchidarla/mcp-scope ls\` to find the UI.
`;

export interface Options {
  port: number;
  name?: string;
  log?: string;
  open: boolean;
  quiet: boolean;
  command: string;
  args: string[];
}

export interface ViewOptions {
  view: string;
  port: number;
  name?: string;
  open: boolean;
  quiet: boolean;
}

export function fail(msg: string): never {
  process.stderr.write(`mcp-scope: ${msg}\n\n${HELP}`);
  process.exit(2);
}

export function parseArgs(argv: string[]): Options | ViewOptions | "help" | "version" | "ls" {
  if (argv[0] === "ls") return "ls";
  const view = argv[0] === "view";
  const opts: Partial<Options> = { port: DEFAULT_PORT, open: false, quiet: false };
  let i = view ? 1 : 0;
  for (; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) fail(`${a} needs a value`);
      return v;
    };
    if (a === "--") { i++; break; }
    else if (a === "-h" || a === "--help") return "help";
    else if (a === "-v" || a === "--version") return "version";
    else if (a === "-p" || a === "--port") {
      const n = Number(value());
      if (!Number.isInteger(n) || n < 0 || n > 65535) fail(`invalid port`);
      opts.port = n;
    }
    else if (a === "-n" || a === "--name") opts.name = value();
    else if ((a === "-l" || a === "--log") && !view) opts.log = value();
    else if (a === "--open") opts.open = true;
    else if (a === "-q" || a === "--quiet") opts.quiet = true;
    else if (a.startsWith("-")) fail(`unknown option ${a}`);
    else break; // first non-option starts the command, "--" is optional
  }
  const rest = argv.slice(i);
  if (view) {
    if (rest.length !== 1) fail("view needs exactly one file");
    const { port, name, open, quiet } = opts as Options;
    return { view: rest[0], port, name, open, quiet };
  }
  if (!rest.length) return "help";
  return { ...(opts as Options), command: rest[0], args: rest.slice(1) };
}

const LAUNCHERS = new Set(["npx", "uvx", "bunx", "pnpx", "node", "python", "python3", "uv", "deno", "bun", "docker"]);

/** "npx -y @scope/server-github" → "server-github"; "./my-server" → "my-server". */
export function guessName(command: string, args: string[]): string {
  const cmd = basename(command).replace(/\.(cmd|exe)$/i, "");
  if (!LAUNCHERS.has(cmd)) return cmd;
  const skip = new Set(["run", "exec", "dlx", "--from", "-m"]);
  const target = args.find((a) => !a.startsWith("-") && !skip.has(a));
  if (!target) return cmd;
  return basename(target.replace(/@[^/@]*$/, "")).replace(/\.(m?js|ts|py)$/, "") || cmd;
}

export function quote(arg: string): string {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}
