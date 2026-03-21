import { start } from "./commands/start";
import { stop, stopAll } from "./commands/stop";
import { clear } from "./commands/clear";
import { status } from "./commands/status";
import { telegram } from "./commands/telegram";
import { discord } from "./commands/discord";
import { send } from "./commands/send";
import { runGateway } from "./commands/gateway";

const args = process.argv.slice(2);
const command = args[0];

// Parse --key=value and --key value flags into object
function parseFlags(args: string[]): Record<string, string> {
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq > 0) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else if (i + 1 < args.length && !args[i + 1].startsWith("--")) {
        flags[arg.slice(2)] = args[++i];
      }
    }
  }
  return flags;
}

if (command === "--stop-all") {
  stopAll();
} else if (command === "--stop") {
  stop();
} else if (command === "--clear") {
  clear();
} else if (command === "start") {
  start(args.slice(1));
} else if (command === "status") {
  status(args.slice(1));
} else if (command === "telegram") {
  telegram();
} else if (command === "discord") {
  discord();
} else if (command === "send") {
  send(args.slice(1));
} else if (command === "gateway") {
  const flags = parseFlags(args.slice(1));
  runGateway({
    port: flags.port,
    agents: flags.agents,
    claudeMemUrl: flags["claude-mem-url"],
    mcUrl: flags["mc-url"],
    mcApiKey: flags["mc-api-key"],
  });
} else {
  start();
}
