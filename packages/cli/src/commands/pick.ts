/**
 * pick command: choose which subscription should take the next coding job.
 * Shares implementation with GET /pick on the local server.
 */

import { Command } from "commander";
import {
  DEFAULT_PICK_PROVIDERS,
  ExitCode,
  isServiceName,
  type PickProviderInput,
  type PickResult,
  runPick,
  SERVICE_NAMES,
  type ServiceName,
  selectProvider,
} from "lazyusage-core";

function parseProviders(raw: string | undefined): ServiceName[] {
  if (!raw || raw.trim() === "" || raw.trim() === "all") {
    return [...DEFAULT_PICK_PROVIDERS];
  }

  const parts = raw
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    return [...DEFAULT_PICK_PROVIDERS];
  }

  const providers: ServiceName[] = [];
  for (const part of parts) {
    if (!isServiceName(part)) {
      console.error(
        `Error: Unknown provider '${part}'. Expected one of: ${SERVICE_NAMES.join(", ")} (comma-separated)`,
      );
      process.exit(ExitCode.FAILURE);
    }
    if (!providers.includes(part)) providers.push(part);
  }
  return providers;
}

export function formatPickJson(result: PickResult): string {
  return `${JSON.stringify(result, null, 2)}\n`;
}

export function formatPickText(result: PickResult): string {
  if (!result.ok || !result.provider) {
    return `none: ${result.reason}`;
  }
  return `${result.provider}: ${result.reason}`;
}

export async function executePick(opts: {
  providers?: string;
  refresh?: boolean;
  cachedOnly?: boolean;
  text?: boolean;
  json?: boolean;
  /** Test seam — when set, skips live/daemon/cache loading. */
  fixture?: PickProviderInput[];
}): Promise<{ result: PickResult; exitCode: number; output: string }> {
  const providers = parseProviders(opts.providers);
  const result = opts.fixture
    ? selectProvider(opts.fixture)
    : await runPick({
        providers,
        refresh: opts.refresh ?? false,
        cachedOnly: opts.cachedOnly ?? false,
      });

  const asText = opts.text && !opts.json;
  const output = asText ? formatPickText(result) : formatPickJson(result);
  const exitCode = result.ok ? ExitCode.SUCCESS : ExitCode.NO_CANDIDATE;
  return { result, exitCode, output };
}

export const pickCommand = new Command("pick")
  .description("Choose which subscription should take the next coding job (quota-aware, no launch)")
  .option("--providers <list>", `Comma-separated providers to consider (default: ${DEFAULT_PICK_PROVIDERS.join(",")})`)
  .option("--refresh", "Force a live usage fetch instead of daemon/cache data")
  .option("--cached-only", "Only use daemon or filesystem cache; never hit live APIs")
  .option("--json", "JSON output (default)")
  .option("--text", "One-line text output: '<provider>: <reason>'")
  .addHelpText(
    "after",
    `
Exit codes:
  0  a provider was chosen
  1  invalid arguments
  5  no eligible provider among the candidates

Examples:
  lazyusage pick --json
  lazyusage pick --providers claude,codex --text
  curl -s 'http://127.0.0.1:3000/pick?providers=claude,codex'
`,
  )
  .action(
    async (opts: { providers?: string; refresh?: boolean; cachedOnly?: boolean; text?: boolean; json?: boolean }) => {
      const { exitCode, output } = await executePick(opts);
      process.stdout.write(output.endsWith("\n") ? output : `${output}\n`);
      process.exit(exitCode);
    },
  );
