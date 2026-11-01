// spec-M33 cli/commands — the command table of §CLI command surface.
import type { Command } from "../run.js";
import { catalogueCommands } from "./catalogue.js";
import { discoveryCommands } from "./discovery.js";
import { mcpCommands } from "./mcp.js";
import { pipelineCommands } from "./pipeline.js";
import { serverCommands } from "./server.js";
import { settingsCommands } from "./settings.js";
import { sourcesCommands } from "./sources.js";

export const COMMANDS: readonly Command[] = [
  ...settingsCommands,
  ...catalogueCommands,
  ...sourcesCommands,
  ...discoveryCommands,
  ...pipelineCommands,
  ...serverCommands,
  ...mcpCommands,
];
