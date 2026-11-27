# Shared Client Contracts

`contracts.ts` defines the public API and run-item types for Web and native.
`design/` holds generated native design tokens (`tokens.native.json`).
Root utilities (`files.ts`, `sessionGroups.ts`, `highlight.ts`, `speech.ts`)
provide platform-independent file classification/parsing, calendar-day session
bucketing, source syntax tokenization and read-aloud text preparation.

`conversation/` owns platform-independent conversation behavior and presentation
logic:

- `controller.ts`: authenticated conversation ownership, commands, revisions
  and idle reconciliation through lightweight session heads.
- `events.ts`, `runStream.ts`: sequenced item reduction, batched streaming,
  snapshot recovery after gaps or reconnects, and `isStreamableStatus` vs.
  `isLiveRunStatus` status predicates.
- `projection.ts`, `transcriptPlan.ts`: ordered public text, reasoning, tool
  outcomes, transcript folding/stabilization (`planTranscript`,
  `stabiliseTranscript`) and message presentation.
- `tools.ts`, `processRows.ts`, `processHeader.ts`, `stepMotion.ts`,
  `searchSources.ts`: tool catalog metadata, family hues/motion, `countedSteps`,
  `toolSubject`, consecutive groupable tool-row grouping (`groupProcessEntries`),
  rolling process header state (`describeHeader`), and validated web search
  source parsing.
- `entryClock.ts`, `timing.ts`, `reasoningLabels.ts`: per-entry live timing,
  run elapsed helpers and reasoning effort labels.
- `instructions.ts`, `computerQueue.ts`, `permission.ts`: accepted follow-up
  input state, computer/workspace admission queue parsing and computer
  permission decision helpers.
- `preferences.ts`, `models.ts`, `scheduling.ts`: serialized optimistic
  account preferences owner, model preference/reordering helpers and timezone
  wall-clock schedule helpers.
- `runDetail.ts`: on-demand historical process detail and terminal handoff.

Each client supplies transport, platform lifecycle and React adapters, then
renders its own UI. Do not add another platform-specific event reducer,
conversation state owner or presentation copy.

## Language Runtime

`i18n/index.ts` is a small platform-independent runtime used by Web and native
clients. It owns the supported locales, BCP 47 system-language resolution,
message interpolation/plurals and locale-aware date/number formatting.
React subscriptions and local/account persistence stay in each client's
`src/lib/i18n.ts`; this module has no UI or storage dependencies.

Messages use semantic keys and provide `en`, `zh-CN` and `zh-TW` explicitly.
Named parameters use `{name}`. A locale value can be `{ one, other }` for
messages whose English grammar depends on the numeric `count` parameter.
Never use user content, model output or upstream diagnostics as translation
keys. UI language does not change the model's response language.

`i18n/process.ts` owns all shared process timeline, tool verb/label, reasoning
level, instruction and schedule validation copy in `en`, `zh-CN` and `zh-TW`.

`i18n/errors.ts` reads the same public error catalog embedded by the Go server
at `server/internal/i18n/messages.json`. There is no separately maintained
client copy. This also lets persisted run errors render in the viewer's current
language rather than the language of the request that started the run.
