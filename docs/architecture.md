# Architecture

This is the current system map, not a dated implementation log. Module READMEs
describe local contracts; `docs/design.md` covers presentation.

## Ownership

The Rust and NSH implementation runs as one Axum API process backed by
PostgreSQL and private Docker workspaces. The Web package is embedded in the
release executable. All clients start from `app/App.tsx` and use
`ochi-client-nshm` for the Rust conversation state, secure storage and native
services. NSH supplies the views for Web, iOS, iPadOS, Android, macOS, Windows
and Linux. The Go, Vite and Expo sources below remain the migration reference.

| Rust module | Owns |
| --- | --- |
| `ochi-protocol` | Wire contracts, IDs, domain validation and public errors |
| `ochi-store` | PostgreSQL transactions, durable queues, conversations and ownership |
| `ochi-engine` | Run lifecycle, context assembly, tool dispatch and recovery |
| `ochi-runtime` | Sequenced run projections and live subscriptions |
| `ochi-llm` | Provider protocols, model options and streamed response decoding |
| `ochi-workspace` | Docker provisioning and private workspace transport |
| `ochi-server` | HTTP authentication and routes, chat SSE, VNC WebSocket and embedded Web |
| `ochi-client-core` | Client reduction, reconciliation and presentation models |
| `ochi-client-nshm`, `app/` | NSH bindings, platform services and shared client views |

### Go, Vite and Expo reference

| Module | Owns |
| --- | --- |
| `server/cmd/server` | Process startup and HTTP lifecycle |
| `server/internal/api` | Authenticated commands, subscriptions and resource admission |
| `server/internal/agent` | Agent loop, context, tools and provider behavior |
| `server/internal/storage` | PostgreSQL schema and persistence |
| `server/internal/runtime` | Run state, event publication and subscriptions |
| `server/internal/workspace` | Docker provisioning and private bridge access |
| `server/internal/webui` | Embedded production Web assets and SPA routing |
| `server/internal/i18n` | Public error identities, translations and HTTP language negotiation |
| `web/src` | Browser routing, state and rendering |
| `mobile/app`, `mobile/src` | Native routing, state and rendering |
| `shared/contracts.ts`, `shared/conversation` | Public run contracts, conversation commands, stream reduction and presentation projections |
| `shared/i18n` | Client locale resolution, interpolation and process messages |
| `workspace/` | Scoped Linux shell/files, browser, desktop and extensions |

The Go API and PostgreSQL are shared by all clients. No Redis, separate worker
or distributed queue is required. Docker Engine runs on Linux; macOS development
uses an engine-provided Linux VM.

The production Web build is embedded in the Go executable and served by the same
process as the API. Vite remains separate during source development. Linux
release installations can replace this executable through the administrator's
explicit update action, then restart the same container; no Dokploy API or
temporary updater service participates. GitHub publishes images and a rolling
update manifest but never triggers an installation update. PostgreSQL and
Computer images remain independently managed. See [Deployment](deployment.md)
for the writable-layer/recreation boundary and schema maintenance rules.

Account maintenance uses the same per-user admission owner as authenticated
requests, queued-run dispatch, schedules and auxiliary provider work. Permanent
account deletion refuses active requests, queued/running turns and live Computer
work instead of cancelling them. It removes the main and Bot desktop/compute data,
published files and owned database records; disabling an account is a separate
operation. Workspace deletion resets only desktop/compute data and preserves
the account, conversations and published files. Shared plugin control and assets
remain outside either operation.

Docker ownership and liveness are checked before cleanup, including retired
containers that still reference the same data volume. Database ownership records
remain until external cleanup succeeds, so a partial cleanup can be retried.
Unknown volume consumers or compute without a retained session mapping require
explicit maintenance rather than guessed deletion. Auxiliary memory claims
blocked by maintenance release their lease without consuming a failure attempt.

## Interface Languages

Web, native clients and public API errors support English (`en`), Simplified
Chinese (`zh-CN`) and Traditional Chinese (`zh-TW`). The account preference is
`system` or one of those explicit locales. Before login, each client restores
its local preference; after login, the account preference is authoritative.
`system` resolves the browser/device language list, including Hans/Hant and
regional aliases, with English as the unsupported-language fallback.

Translations use semantic keys and complete three-language catalogs. Client
formatting and subscriptions live in `shared/i18n`; each client owns storage
and React integration. Changing language updates mounted content without
recreating the composer, discarding drafts or restarting a run. Dates, numbers
and durations use the resolved interface locale. Native permission prompts use
the platform's app/system language and have resources for all three languages.
User text, model output, provider identifiers and technical tool/diagnostic
payloads are not translation keys. Interface language is not a model response
language instruction and is never inserted into the agent's prompt.

HTTP clients send the resolved locale in `Accept-Language`. The API negotiates
each request independently and returns `Content-Language` and
`Vary: Accept-Language`. Public failures have `{ error, code, params? }`, with
safe localized text and stable machine-readable identity. Internal causes
remain available for diagnosis, rather than becoming translated messages or
being returned indiscriminately to users.

Runs, completed messages, schedules and update state retain public error codes
separately from safe fallback text. Viewers translate those codes in their
current locale, including after reconnect or a language change. The clients
read the same JSON error catalog embedded by Go; there is no manually maintained
second copy. Browser EventSource retains its current transport and renders
locale-independent error/status identities. Empty new-conversation titles stay
empty in storage; clients supply the localized label until a real title exists.

The native Computer viewer receives its initial resolved locale through its
dedicated route and subsequent changes through a validated event. It does not
reload the desktop or write a separate browser/account language preference.

## Assistants And Bots

An account owns one implicit main assistant and any number of named Bots.
Ordinary Sessions are separate conversations with the main assistant. They
share its persistent Computer and eligible account memory. A Bot has a stable
identity, responsibilities, standing instructions, private memory, its own
Computer, and one direct chat. The assistant owns the Computer. A thread owns
committed conversation history. A Run records a particular execution and its
origin. These identities remain distinct even when a Bot has one direct chat.

An ordinary Session can suggest a Bot when the complete request fits its
responsibilities. The user can continue in the Session or open the Bot's chat
with an editable draft. Selected messages become bounded, attributed excerpts
on send. Selected files become attachments to that turn. The draft creates
neither a queued Bot run nor a permission to read the original conversation.
Imported excerpts remain task evidence.

Bot messages resolve a recipient within the account by stable Bot ID. One
transaction creates the delivery receipt, recipient run and selected file
grants. The recipient gets an independent queued turn. A correlated reply is
queued after the recipient reaches a terminal outcome. The same run and tool
occurrence reuse their delivery receipt across attempts. A persisted queue
scan can recover a missing in-process wakeup. Human turns have priority over
queued peer work. Peer chains carry a hop count and have a finite limit.

Bot groups route explicit mentions before addressed replies and pending
questions. An unaddressed message goes to the group. Replies appear in that
group, and a valid answer can resume the specific waiting Bot run. Group
executions take a bounded group transcript and keep their provider history
separate from the Bot's direct chat.

Administrators own the Bot model, its reasoning effort and whether clients
present Bot processing steps (`app_settings`). An empty Bot model follows the
published default chat model. A user's Session or preferred model never
applies. Bot chats, handoff sends, group members, peer requests, peer replies
and routines take the model when they are first admitted. The Run records that
choice. A started, parked or resumed Run keeps its recorded model and effort
after a later administrator change. An unavailable model fails the Run with an
explicit error instead of falling back. The server rejects client model or
effort choices for a Bot thread on Session PATCH, Run creation and queue edits.
Ordinary Sessions keep their own selection. `GET /api/bot-settings` gives
every signed-in client `process_visible`, which is off by default. When it is
off, Bot chats, group chats, history, live streams and routine results show
only answers, working, waiting and completed states, waiting and
approval cards, Computer takeover, peer receipts, routine results and errors.
They show no steps, tool calls or model reasoning. The switch controls
presentation only. Runs still record every step for replay, diagnostics and
administrator request inspection. Transcript exports already contain only
public message text.

Routines belong to their Bot and use its instructions, authorized tools and
Computer. A routine may enter its chat queue or run alongside chat. Alongside
is the default. It takes bounded recent chat excerpts and previous results
from the same routine, then posts a result in the Bot chat. Each routine run
records the routine's name at creation (`runs.origin_name`), which messages,
snapshots and `bot_runs` heads carry as `origin_name`. A result keeps its
name after the routine is renamed or deleted, without a routine fetch.
Trigger advancement and run creation share a transaction, and overlapping
triggers for one routine reuse outstanding work. The scheduler and NSH preview
use the same `RoutineSchedule::next_run` calculation in `ochi-protocol`.
Intervals range from 1 to 525,600 minutes. Daily and weekly schedules follow
their IANA zone, choosing the earlier instant for a repeated local time and
shifting a missing local time forward by one hour.
Existing Scheduled Tasks remain available
with their original records. In Rust, a main-assistant task in independent
mode creates a fresh conversation for each execution. Its results remain
available in the task's run history. A task set to use a conversation keeps
its selected conversation across executions.

## Conversation And Run Lifetime

Creating a run returns its identity; the agent execution is independent of the
request and SSE subscription. Each subscription begins with a current snapshot
and then sequenced deltas. Reconnecting must not require replaying every token.

Pending inputs are durable PostgreSQL records. Ordinary Session turns run
sequentially and retain their slot while waiting for the user. Bot chat turns
also serialize their active execution. A Bot releases the chat slot when it
parks for a decision. Background executions use their own slots.
Stop and send first commits the new priority turn, then interrupts the run that
held the slot when admission began. Priority turns precede the regular queue.
Queue edits and removal take the same run lock as the dispatcher and update the
linked visible message in the same transaction. A claimed input yields a conflict
to the queue editor. Explicit reasoning budgets and toggles are checked against
the selected model, saved with the run, and applied to its provider requests.
Switching conversations leaves the previous run active. On restart, ordinary
started work is interrupted and unstarted inputs remain queued. Bot waits
remain answerable after restart. A running Bot resumes only when its checkpoint
matches the last staged record. The checkpoint retains the round number,
remaining model budget and pending tool group. Without a matching checkpoint,
recovery interrupts the run, archives the private segment and releases the slot.
Cancellation wins over recovery. Each claim advances an attempt counter,
which guards writes from an older execution.

A Bot run sees a fixed committed thread prefix and appends provider messages
to its own segment. On resume it completes the pending tool group against that
prefix. Each sequential result is recorded before the next call can park.
Parallel reads commit in request order. A successful foreground run publishes
its segment in the transaction that commits the terminal state and visible
reply. Background runs archive the private segment and publish only their
result. When a run ends mid-call, the terminal
projection distinguishes a recorded outcome, an action that was never
dispatched and an action whose outcome is uncertain.

Bot approvals bind a decision to a persisted call. Approval and unknown-outcome
cards localize the tool name and structured arguments after the server redacts
credentials and binary payloads. An unknown image charge shows only size and
quality. Only the original persisted call supplies execution arguments.
A changed Bot version or new conversation history requires fresh confirmation
before execution. A response must match the active wait kind and, when options
are offered, select one of them.
Validation, permission, routing and other pre-dispatch refusals give
the model a tool result it can act on. So do known failures such as a command's
nonzero exit status and a page's HTTP 404. Read-only tools and `web_fetch` into
an automatically generated download path bypass mutation tracking. Retry-safe
reads get at most one automatic retry for a transient transport error.

Non-replayable tools record dispatch at the mutation boundary. Recovery reuses
the persisted result or queries the Computer for the Job identified by the run
and tool occurrence. An acknowledged Job can be observed through `job` while it
is still running. When the outcome of a dispatched action remains unknown, the
Bot parks with a card naming the action and limited display details. Human
acknowledgement lets the run continue and keeps the effect unknown. Identical
requests in the same run stay blocked even under a new tool-call ID.

Durable parking releases leases and the thread slot. Workspace job cleanup
belongs to terminal completion, failure, Stop or expiry. Stopping or answering
a card applies only to the checkpoint named in the request. Each settled wait
appends the displayed request, answer and recorded outcome to `decisions`. Messages,
run snapshots, `bot_runs` heads and group entries project it, so receipts
survive reloads and other devices independently of process visibility.
An expired wait cancels its run. The lifecycle status stays `cancelled`, but
clients show the run's end, header and Routine › Runs entry as expired when
its last decision expired; a person's Stop still reads as stopped. A peer
result reports such a run as `expired`.

A deployment SIGTERM pauses queue claims and waits up to ten minutes for
current work before forced cancellation. New inputs stay durably queued.
Run ownership remains single-process.

Canonical model messages, completed tool calls and provider replay metadata are
stored separately from visible chat messages. Never reconstruct model context
from the final answer alone. Provider-specific reasoning replay is normalized
when switching models. Titles, memory extraction and context compaction use
separate auxiliary requests and do not masquerade as user conversation turns.

The runtime owns one ordered collection of public `items`: text, reasoning and
tool occurrences. Items have stable occurrence IDs and explicit model-round,
source, phase and lifecycle metadata. A provider may reuse an ID in another
round; that does not identify the same occurrence. `item_started` introduces an
empty text item, `item_delta` carries at most 4,096 UTF-8 bytes, and
`item_updated` carries metadata or a completed tool result. Neither token deltas
nor terminal status events resend accumulated prose. Subscribers recover a
sequence gap with a snapshot. There are no separately mutable public
output/reasoning/steps/timeline collections to reconcile.

Canonical provider history, these public items and durable checkpoints serve
different purposes. The provider transcript retains replay semantics; public
items retain what the user actually saw; checkpoints preserve current run
state. Successful completion projects final-phase text when present. An
interrupted run preserves its public text even if no final phase was reached.
Visible text that never committed to provider history is available to the next
turn as an explicitly incomplete observation. Private reasoning is not inserted
as that observation, and missing tool results remain unknown rather than being
invented or replayed.

The NSH clients use the conversation controller and stream reducer in
`ochi-client-core`. Transport and platform lifecycle are adapters. Ownership
includes backend origin, account and conversation or draft identity, so a change
invalidates stale requests. Within one owner, command revisions protect newer
state from older reads. New-chat creation adopts the persisted thread in the
same controller.

NSH sends commands over authenticated HTTP. For the open conversation,
`GET /api/v1/threads/{id}/events` subscribes to changes before reading the
initial head. The single service sends an in-process notification after a
Store commit. Notifications can coalesce because each read returns the current
head. An idle subscription sends keepalive comments without querying PostgreSQL.
Reconnecting obtains a new head even when no run is active.
The head carries thread metadata, the latest run identity, sequence and status,
and history and queue revisions. The clients read changed history, queue and
run snapshots as those revisions require. During writes the client keeps the
newest pending head. A failed read leaves the corresponding resource pending.
`GET /api/v1/runs/{id}/events` follows the active run. `after_seq` or
`Last-Event-ID` requests contiguous replay from the last applied event. A gap,
an expired replay window or a cursor ahead of the server requires a snapshot.
The stream ends after delivering the terminal event or terminal snapshot.
Switching conversations cancels both reads and leaves execution running.
VNC retains its bidirectional WebSocket. Settled messages carry a compact
process summary. Expanding it fetches the saved run detail on demand.

The Vite and Expo reference clients use `shared/conversation`, with SSE for run
events and `GET /api/sessions/{id}/head` for periodic reconciliation.

Ordinary chat and tool-loop requests omit output-token caps; the provider owns
the single-generation allowance. Model output metadata describes capability,
not an application quota, even when an administrator edits it. Input compaction
reserves context headroom independently (normally a quarter of the window,
adjusted for known output capability and selected thinking budgets), triggering
at 70% input use and targeting 55%, or earlier when the reservation requires it.
An unknown window uses a conservative 16,384-token estimate, not a generation
limit. Titles, memory extraction and summaries keep explicit task-sized output
budgets. Real upstream truncation retains visible partial output and usage,
never executes incomplete tools, and does not automatically replay the request.

Within a run, the last successful provider request's actual prompt usage
calibrates the unchanged input prefix. Only appended growth uses the heuristic,
with additional headroom. Hashes of model, protocol, tools, history prefix and
semantic dynamic context determine whether the measurement still applies.
Rewriting/compacting the prefix invalidates it; a changing clock alone does not.
The anchor holds hashes and counts, not another copy of the conversation.
Billable usage across retries remains separate from this individual-request
measurement. Diagnostics expose both heuristic and calibrated input estimates.

The parent and its research calls share the tool-round budget. Only the parent
can use the reserved final round. On exhaustion or a detected tool loop, it
requests an answer without tools. Only an answer from a completed final round
can become the assistant reply or trigger memory extraction.

Process events preserve thinking, interim replies and tool calls in occurrence
order. The clients derive compact grouped views without reordering the canonical
events. Finished message DTOs expose `attachments`; live run snapshots expose
`artifacts`. These are different contracts, not alternate names for one field.

## Task Continuity And Memory

Context compaction summarizes historical evidence; it does not discover
permanent rules by matching words such as "must" or "only". Continuity quotes
retain at most four recent accepted user messages within a 1,200-token estimate.
Original resource paths/links have a separate bounded allowance. Older
summaries cannot repopulate this protected user-evidence set. The current user
request remains verbatim, tool-call groups stay complete, and canonical
provider records are not shortened.

The active TaskState owns a complex task's objective, constraints, remaining
work and acceptance checks. Each new or changed constraint cites an exact
accepted user excerpt and source run. Updates replace the current set, so
superseded constraints disappear. `new_task` starts a new scope instead of
carrying old constraints into a different objective; completed task records are
not injected into later turns. Editing a source turn invalidates derived task
state in the same transaction. Source attribution is deterministic, while
recognizing a task switch and interpreting its requirements remain model work.

Acceptance checks are text in the task state. The model evaluates them against
tool results and reports any checks that remain unverified.

Memory has two independent questions: whether a source is attributable to the
user, and whether its meaning should persist beyond the current task.
Automatic extraction and `memory_save` share a separate bounded semantic
assessment of the full accepted user statement. It distinguishes lasting
personal facts/standing preferences from task-local instructions, quoted text,
uncertain inference and sensitive content. Project-only applicability cannot
be broadened to account scope. A one-time "in English" instruction is not a
standing language preference. Failed or malformed assessment does not admit a
fact; this is a model judgment with explicit failure behavior, not a guarantee
of perfect classification.

Records carry `admission`. Explicit user writes default to `curated` and can
select a different tier with user provenance. Admitted automatic/agent facts
are `durable`, and generated summaries/methods are `episodic`.
Only admitted facts/preferences enter stable profiles and fact recall.
Unadmitted historical facts remain manageable by the user without influencing
profile, lexical or vector retrieval. Extraction retains the existing durable
job/lease mechanism and caches successful admission decisions for worker retry;
it does not introduce a second queue. Provenance, correction/supersession,
tombstones and revision guards remain authoritative. Recall is scoped and
bounded; ephemeral task directions stay in conversation/TaskState.

Each ordinary conversation stores a required `memory_enabled` choice. Creation accepts an
optional boolean that defaults to `true`; the choice is fixed after creation and
cannot be changed through a session patch or run options. Clients choose it
before the first message. The account memory preference remains an upper bound:
personal memory is available only when both the conversation and account allow
it. Account changes are checked again during turn boundaries and tool dispatch.

A conversation with memory off retains its ordinary saved messages, canonical
provider history, TaskState, compaction, files and Computer behavior. It receives
no personal profile or related recall, memory tools, cross-conversation history
tools, or private learned Skill metadata/instructions/promotion. Administrator
installed Skills and MCP continue to follow plugin policy and Computer
permission. Turning off effective memory clears private Skill metadata cached
for a running turn; isolated research children use the same conversation gates.
The account's explicit memory management APIs remain separate user actions.

Memory-off conversations are permanently ineligible sources for later history
search/read, automatic extraction, compaction preservation, saved memories and
private learned Skills. Storage transactions enforce those source restrictions
independently of tool discovery and dispatch. Accepted-source attribution used
by TaskState stays independent so current-conversation continuity still works.
Completion and compaction remain normal even when they do not create a memory
job; enabling account memory later cannot admit an excluded conversation.

Each Bot has a private memory collection. A lasting preference needs a source
excerpt from a direct human message in that Bot's chat. Peer messages, group
messages, routines, Project materials and handoff excerpts serve as evidence
for the task. Direct human turns can search eligible Bot chat excerpts
within the same account. Peer and routine turns may message another Bot.
Bot retrieval is independent of ordinary Sessions, their account profile, and
the main assistant's private learned Skills.

## Storage And Permission

PostgreSQL with pgvector persists accounts/configuration, assistant identities,
conversations, projects, run inputs and checkpoints, peer deliveries, groups,
routines, legacy schedules, memory and immutable artifact metadata. Live
subscriptions remain process-local. Schema initialization creates the current
schema on a fresh database; it does not run a historical migration chain.

The administrator's global Debug mode is off by default and is checked at the
start of each provider HTTP attempt, including attempts in an already-running
turn. An in-flight capture finishes using the mode selected at its start.
Detailed records include redacted request/response headers and bodies, ordered
SSE lines, request IDs, timing, termination markers and underlying errors.
Ordinary error diagnostics and context inspections remain independent of this
switch. Provider captures never enter the chat event stream or ordinary logs.
Per-attempt captures are bounded to 1 MiB per body and 2,048 stream lines, with
explicit redaction/truncation flags; binary image and embedding payloads are
omitted. Only administrators can list, inspect or clear captured requests.
Summaries are read separately from large payloads. Records expire after seven
days, with startup/hourly cleanup, and are limited to 256 per run and 2,048
globally, evicting the oldest. Bounded asynchronous writes do not block token
delivery; saturation/storage failures are reported in server logs.

Computer ON authorizes an ordinary Session to access its main assistant's
persistent workspace, project
directories, browser/desktop and approved extensions. Ordinary commands, Jobs,
files and public HTTP still default to isolated per-session compute. Selecting
`environment: desktop` explicitly uses persistent files and GUI-capable commands
and requires Computer permission. Compute never mounts the persistent workspace
or exposes its Skills/MCP tools. Results identify their environment; subsequent
Job/file/publication calls must select the same one. The two filesystems remain
separate even at identically spelled paths. `files_copy` transfers one selected
file explicitly without publishing it or copying an entire workspace.

Each named Bot uses a separate Docker Computer and data volume for its
shell, files, browser and desktop (`environment=desktop`, with no separate
`compute` environment). That Computer is provisioned on demand. Its prompt and
tool schemas advertise only that persistent environment; explicit `compute`
requests are refused before dispatch. Main and
Bot Computer leases, bridge routing, browser state and cleanup use the
Computer identity. Two runs using one Computer still share resource admission.
The account retains ownership of authentication and immutable published
artifacts. A Bot needs an explicit assignment for an enabled plugin before
its Skills or MCP tools can be used. Dispatch rechecks the current account and
Bot grants.

Shared resource admission is atomic across a tool's complete resource set.
Ready requests with overlapping keys follow FIFO, including manual desktop
control. A continuous GUI segment retains its lease between observations and
actions. Expanding a resource set ends the previous segment and queues the whole
set; it never holds one resource while waiting to acquire another. Tools claiming
shared resources are dispatch barriers. Independent computation/research,
`computer_release` and user decisions release the run's Go leases. Actual live
desktop Jobs remain occupied until the process authority confirms they drained.

A resource wait is a foreground blocking tool call. Its reporting checkpoint
defaults to 2 minutes, then 4, 8 and at most 15 minutes on explicit continuations;
this is separate from command execution deadlines. At a checkpoint the call
returns one successful `executed: false` result, parks without a lease and retains
its original FIFO sequence. Parked requests have no decision expiry, never run
in the background and do not block ready requests. `computer_queue` either
cancels the request or starts a new blocking wait with the same priority. The
first grant consumes that priority. Desktop admission provides fresh state and
never replays the original action or later stale calls from the same model
response. Project-only admission does not inspect the desktop. Run termination
or permission revocation removes pending requests; client disconnects do not.

The live tool occurrence publishes the arbiter's queue position and accumulated
active time while the run waits. A manual takeover has its own foreground HTTP
request and arbiter ticket. Authenticated Computer state can sample that attempt,
and the cancel action removes its exact pending ticket. A disconnect from the
takeover request also ends that manual wait.

`exec` starts an owned Job and returns its result or identity after a short
bounded wait. Tasks have finite deadlines and are cleaned up when their run
finishes; explicit services can survive successful completion for later turns
in the same conversation. Cancellation and failure clear the corresponding
work; revoking Computer clears desktop Jobs while independent compute continues.
Python owns the process groups, durable logs and state;
Go queries that authority instead of maintaining a second Job registry.
Tool metadata declares resource claims. Live Jobs keep those resources occupied
after a run releases its leases, including across a Go restart. Even the owning
conversation must drain a desktop Job before starting another GUI operation;
claim-free Job observation/cancellation remains available.

Provisioning and maintenance coordinate per container. A borrowed bridge
reference covers attachment through the complete request. Idle compute
containers stop only when neither requests nor Jobs remain, preserving their
named data volumes. See the [workspace contracts](../workspace/README.md) for
Job observation, cancellation and task/service limits.

Every tool receives explicit user/session/run/project/cwd scope. Browser and
desktop operations revalidate ownership, cancellation and permissions. Ordinary
browser sessions use the `main` login identity; projects use their project
identity. Session-owned tabs stay distinct. Human verification pauses automation
for manual intervention; it is not bypassed.

A Project grant authorizes reads of one attached or published file version by one Bot.
Project instructions and source files stay in the ordinary Project scope.
The server rechecks the grant on access. Reading creates a local copy in the
Bot's Computer. Revoking the grant prevents new reads from the stored
source. Previously delivered copies and chat excerpts stay with the recipient.
Account-owned downloads still use authenticated file routes.

## Files, Models And Extensions

Uploads and published outputs are immutable bytes. Only explicit publication
or successful image generation creates a downloadable artifact; research files,
source clones and intermediate scripts remain workspace files. Image input and
image generation are separate model capabilities. The image tool is available
when the configured model is published and supports image generation. With no
configured model, it uses the first eligible published model in display order.
Dispatch checks the live model and calls the provider Images API without
requiring Computer ON. Bot runs require approval and record the effect after
validation and immediately before the provider request. A confirmed result is
reused on resume. If the outcome is uncertain, the Bot pauses for human review.
Edits accept up to eight reference artifact IDs under the run's file access
policy, with limits of 32 MiB per image and 64 MiB per request. The model must
have editing enabled or unspecified.

Raw file transfers have a configurable single-file limit of 1 GiB by default.
Uploads, downloads, attachment staging and explicit environment copies stream
between network and disk; transfer size does not expand JSON or model budgets.
Text previews sample a bounded prefix and return at most 64,000 characters.
Automatic PDF/Office extraction accepts at most 32 MiB of source and runs in a
disposable parser process with time and memory bounds. Larger documents retain
their paths for targeted analysis. Image previews resize to at most 1280 pixels;
automatic chat image input remains limited to 8 MiB per image and 32 MiB per turn.
Chat sends supported images as inline data to vision-capable models. Oversized
or unsupported images remain file attachments.

The client distribution catalog is independent of ordinary application settings.
Administrators publish one Android APK and one HTTPS iOS link. APK upload streams
to private temporary storage, reads bounded compiled manifest metadata, requires
the Ochi package ID and a newer build when replacing a different package, and
publishes its size, SHA-256 and version only after validation. Immutable APK bytes
live in the shared artifacts volume outside user-owned directories. Catalog
reads and downloads are public; publication remains administrator-only. Replacing
or removing a package retires its old URL while already-open downloads finish.

Android compares the installed native versionCode against its selected backend,
throttles automatic checks, and downloads to private disk cache. Size, SHA-256,
package identity and version are checked before handing the file to the system
installer. The operating system owns source permission, signature acceptance and
final installation confirmation. Opening that installer is never an installation
receipt. iOS opens the configured HTTPS link on explicit request and does not
poll automatically.

Administrators publish providers/models and configure auxiliary models and
search services. The published model lists include the provider display name,
bundled brand assets when available, and the reasoning controls supported by
the configured transport. Chat lists expose configured token bounds and
defaults for budget-capable models. Provider credentials and reasoning request
encodings stay private. Search adapters are server-side; results are grouped in
the clients rather than one row for every fetched page.

The Rust Admin provider API returns the configured header names. Provider
updates merge nonblank header values and remove names listed in `clear_headers`.
Omitted and blank values preserve stored entries. The Rust Admin workspace list
includes the control workspace and each account's main workspace. Reset accepts
the main workspace key and removes the account's main, Bot and session compute
environments while retaining the account, conversation history and published files.

The Rust API caches the advisory models.dev capability catalog for authenticated
administrators. Catalog requests use a fixed endpoint with no provider keys or
headers. Matching prefers the configured provider and exact or canonical model
identifiers. Remote discovery can use catalog metadata when available. An
explicit capability refresh preserves the model's remote ID, publishing state,
chosen catalog identity and field-level administrator overrides. Only the
configured transport determines reasoning request fields. The Admin model
list and catalog resolve preview return the current reasoning parameter,
mapping, and budget configuration in `metadata`. Catalog records and overrides
stay in the Admin API.

Admin model records and catalog capability previews expose `image_config` with
size, quality, output format, background, and optional reference editing support.
Model updates merge the supplied image fields. An empty string or null clears a
generation default, and null restores inferred reference-edit support. Catalog
refresh and remote discovery preserve stored image settings. The Admin image
test sends one fixed sample using the model's defaults and saves the returned
image as a private artifact of the testing administrator. Other administrators
can see the latest test status. The sample's metadata and content are visible
to its owner.

Speech settings independently enable dictation and reply read-aloud. Each
selects an existing Provider connection and a manually entered upstream model
ID. Read-aloud also selects the voice, output format (MP3 or WAV), and maximum
characters per request. The connection supplies its base URL,
credential, headers and timeout. The OpenAI-compatible Audio API appends
`/audio/transcriptions` (multipart recording and model; JSON transcript) or
`/audio/speech` (text, model, voice and `response_format`; audio bytes) to the
versioned base URL. The server checks the returned audio matches the selected
format and serves it with that format's media type. When a streamed WAV leaves
both RIFF and data lengths unknown, the server fills them from the complete
response before delivering the file.
The Provider's chat protocol and discovered chat models do not determine
audio support. The administrator can test the selected format and limit before
saving.

The authenticated speech API provides enabled capabilities and limits. The
composer stops a recording at 90 seconds, the server accepts audio uploads up
to 10 MiB, and clients split long replies at the configured synthesis limit of
1 to 2,000 Unicode characters per request. The default is MP3 at 2,000 characters.
These are bounded HTTP requests that end on completion or cancellation.
Recordings and synthesized audio do not enter conversation history, model
context, the Computer, or persistent server storage.

Published chat models have one administrator-managed order across providers and
an independent initial default. An explicit user choice is stored with that
account's preferences and is reused for new conversations and after restart.
Opening history retains the conversation's model without changing this account
preference. An unpublished/removed preference falls back to the administrator
default, then the first published model; newly published models append after
the explicitly ordered list.

Plugins are administrator-managed bundles of Skills and MCP. Mandatory defaults
cannot be disabled by users; optional plugins have per-user switches. Discovery
and dispatch both enforce the current policy. There is no third-party catalog
or user plugin publication flow.

The control runtime owns private plugin configuration and injects scoped MCP
credentials at transport/process startup. Ordinary user exec receives only
public catalog and Skill assets, never the global configuration volume.
The complete Skill catalog supports search and pagination; selected MCP slots
are replaceable rather than a permanent discovery limit. The server validates
built-in and external MCP arguments with one offline JSON Schema validator,
separately from provider adaptation.
Skill readiness is keyed to the target user's runtime and content identity,
including the compiled resources actually executed there. Details belong to
the [workspace contracts](../workspace/README.md).

## Trust Boundaries

Web uses HttpOnly session cookies. Expo stores native bearer sessions in
SecureStore. NSH uses Apple's data protection keychain when available and stores
fallback credentials in the host's private app data directory, with owner-only
file permissions on Unix. Both stores key credentials by normalized server
origin. The stored native bearer authenticates same-origin HTTP requests,
including SSE. A late 401 from an earlier session cannot sign out a new one.
HTML previews run in an opaque origin, and external artifacts and images receive
no Ochi credentials. The API authenticates and proxies Computer access. Docker,
CDP, VNC and the workspace bridge stay private.

For configuration and backups, see [Deployment](deployment.md). For checks and
source organization, see [Development](development.md).
