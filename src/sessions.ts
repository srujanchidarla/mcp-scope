import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Hosts launch MCP servers in the background, so the user never sees the URL
 * we print to stderr. Each running mcp-scope leaves a small file here so that
 * `mcp-scope ls` can list them.
 */
const DIR = process.env.MCP_SCOPE_HOME ?? join(homedir(), ".mcp-scope", "sessions");

export interface SessionInfo {
  pid: number;
  name: string;
  command: string;
  url: string;
  startedAt: number;
}

export function registerSession(info: SessionInfo): () => void {
  const file = join(DIR, `${info.pid}.json`);
  try {
    mkdirSync(DIR, { recursive: true });
    writeFileSync(file, JSON.stringify(info, null, 2));
  } catch {
    // Discovery is a convenience; never fail the proxy over it.
  }
  return () => {
    try {
      rmSync(file, { force: true });
    } catch {}
  };
}

export function listSessions(): SessionInfo[] {
  let files: string[];
  try {
    files = readdirSync(DIR).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  const live: SessionInfo[] = [];
  for (const f of files) {
    const path = join(DIR, f);
    try {
      const info = JSON.parse(readFileSync(path, "utf8")) as SessionInfo;
      if (isAlive(info.pid)) live.push(info);
      else rmSync(path, { force: true }); // left behind by a killed process
    } catch {
      rmSync(path, { force: true });
    }
  }
  return live.sort((a, b) => a.startedAt - b.startedAt);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}
