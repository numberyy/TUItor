export {
  AGENT_BACKOFF,
  type AgentBackoff,
  type AgentHandle,
  type AgentSpawnConfig,
  spawnAgent,
} from "./agent-supervisor";

import {
  type ContainerLanguage,
  type ContainerSpawn,
  type ContainerSpawnAsync,
  extractSentinel,
  imageFor,
  isPodmanEnabled,
  type PodmanProbe,
  podmanArgs,
  probePodman,
  runContainer,
  runContainerAsync,
  runnableLanguagesFor,
  sentinelFor,
  testSourceFor,
} from "./container-runner";

export { archiveOldGeneration, OLD_GENERATION_FILE, openDb } from "./db";
export { type DigestSink, Dispatch, type DispatchOptions, type LiveSink } from "./dispatch";
export { schedule } from "./fsrs";
export { Journal, type JournalEntry } from "./journal";
export { type DaemonRunHandle, runDaemon, shutdownDaemon } from "./main";
export { type DaemonPaths, probeLive, readPid, resolvePaths } from "./paths";
export { type Clock, Registrar, type Result, type TrackCounts } from "./registrar";
export { type Divergence, type VerificationResult, verify } from "./replay";
export {
  type ContainerLanguage,
  type ContainerSpawn,
  type ContainerSpawnAsync,
  extractSentinel,
  imageFor,
  isPodmanEnabled,
  type PodmanProbe,
  podmanArgs,
  probePodman,
  runContainer,
  runContainerAsync,
  runnableLanguagesFor,
  sentinelFor,
  testSourceFor,
};
