export { type Admission, admitComponent } from "./admission";
export { CardReview, type ReviewTally } from "./cardreview";
export { serializeCells } from "./cells";
export {
  type CallResult,
  callIdSource,
  type DispatchCall,
  type DispatchClient,
  type DispatchLike,
  LocalDispatchClient,
  rendererRequest,
} from "./client";
export {
  ConceptMapRenderable,
  runConceptMap,
} from "./conceptmap";
export {
  DashboardRenderable,
  type DashOverview,
  type DashTrack,
  runDashboard,
} from "./dashboard";
export { Lesson } from "./lesson";
export {
  type ActivitySource,
  type CanvasSource,
  type ComponentDeps,
  driveLive,
  LiveDriver,
  type LiveDriverHandle,
  type OnAppliedOp,
  type ReviewableComponent,
} from "./livedriver";
export {
  type Confirm,
  guardPaste,
  PASTE_HEURISTIC_CHARS,
  PASTE_PROMPT,
  PasteGuard,
} from "./pasteGuard";
export {
  drivePlayback,
  type PlaybackHandle,
  type PlaybackHandler,
  type PlaybackTimer,
} from "./playback";
export {
  COMPONENT_REPAIR_BUDGET,
  type ComponentCrash,
  type ComponentEvent,
  type ComponentFactory,
  type ComponentHost,
  floorCard,
  type GeneratedComponentModule,
  PluginHost,
  type PluginHostOptions,
} from "./plugin-host";
export { type PrefabDef, type PrefabMount, prefabManifest } from "./prefab";
export {
  type AnimationTransportProps,
  animationTransportPrefab,
  transportMarkdown,
} from "./prefabs/animation-transport";
export { type ComponentReviewProps, componentReviewPrefab } from "./prefabs/component-review";
export { type EditorProps, editorPrefab } from "./prefabs/editor";
export {
  type ExecutionStepperProps,
  executionStepperPrefab,
  stepperMarkdown,
} from "./prefabs/execution-stepper";
export { type ExitTicketProps, exitTicketPrefab } from "./prefabs/exitticket";
export { type ExplainBackProps, explainBackPrefab } from "./prefabs/explainback";
export { type FlashcardProps, flashcardPrefab } from "./prefabs/flashcard";
export { hintAffordance } from "./prefabs/hint";
export {
  foldBindings,
  type ManipulableParamProps,
  manipulableMarkdown,
  manipulableParamPrefab,
} from "./prefabs/manipulable-param";
export { type MarkdownProps, markdownPrefab } from "./prefabs/markdown";
export { type OutputProps, outputPrefab } from "./prefabs/output";
export { mapMarkdown, type OverviewMapProps, overviewMapPrefab } from "./prefabs/overview-map";
export { type QuizProps, quizPrefab } from "./prefabs/quiz";
export { type RatifyProps, ratifyPrefab } from "./prefabs/ratify";
export { type ScenePrefabProps, scenePrefab } from "./prefabs/scene-prefab";
export { type MasteryEntry, type StatusBarProps, statusBarPrefab } from "./prefabs/statusbar";
export {
  AsciicastWriter,
  type CastHeader,
  KEEP_RECORDINGS,
  type RecorderClock,
  recordingsDir,
  rotateRecordings,
  SessionRecorder,
  teeStream,
} from "./recording";
export { PREFAB_NAMES, type Resolved, resolveArtifact } from "./registry";
export {
  buildGateAffordance,
  codeSegments,
  type ExtensionRenderChunk,
  type ExtensionSceneNodeRenderer,
  extensionNodeOutline,
  mountScene,
  registerExtensionSceneNodes,
  type SceneGate,
  SceneRenderable,
  type StyledSegment,
  sceneFloor,
} from "./scene";
export { Shell, type ShellMode, type ShellOptions } from "./shell";
export { type ThemeRole, theme } from "./theme";
