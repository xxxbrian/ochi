# Design And Interaction

This document describes the maintained interface, not a history of UI reviews.
Detailed implementation constraints live in the client `AGENTS.md` files.

## Rust And NSH Clients

The repository's Vite Web and Expo clients define the migration reference.
NSH Web and the desktop application content follow the Web reference, including
its compact browser layout, Paper default and optional Flat canvas, centered
empty conversation, Settings dialog, and dedicated Administration sidebar.
NSH iOS, iPadOS, and Android follow the Expo reference for the same device,
including account placement, drawer geometry and gestures, keyboard behavior,
system dialogs, and nested navigation. The main assistant's Scheduled Tasks
and each Bot's Routines stay in their respective destinations.

Share domain contracts, run state, localization, and the source design tokens
across the NSH presentations. Derive native rendering and material choices from
the platform's actual reference. On iOS, use the system controls for the
reference's Liquid Glass, context menus, alerts, pickers, and share sheets, with
the reference's supported OS and accessibility fallbacks.

Session history and the chat header export saved conversations as named Markdown
files. Settings › Data & privacy exports the authenticated memory list as
`ochi-memories.json`. Web starts a browser download. iOS, iPadOS, Android, and
macOS hand a private staged file to the system share sheet. Windows and GTK
Linux use the system save dialog for transcripts, Memory exports, and the file
action in artifact and image previews. Native artifact exports are limited to
8 MiB. Dismissing the save dialog leaves the destination untouched.

On NSH Web and desktop, document previews open in an inset dialog with a file
tile, metadata, and a fullscreen toggle. At 720 px or less the dialog rests at
the bottom and the title bar hides metadata. The desktop PDF reader sets its
fit-width zoom from the first page and scrolls vertically through its pages.
Scrolling updates the page counter and the selected thumbnail. Choosing a
thumbnail scrolls to its page and respects reduced motion. Zoom, fit width, and
fullscreen preserve the reading position. Narrow Web viewports scroll through
the same pages with a centered zoom and page counter and a hidden thumbnail
rail. On iOS and Android the preview is full-screen, with page navigation and
the host's zoom controls.
Ochi fetches up to 24 MiB through its scoped media request and parses the PDF
once. Desktop rasterization and image caching are bounded to nearby pages and
rail thumbnails. On mobile only the selected page is rasterized. Closing or
changing the preview releases the document and its images. The toolbar offers
the platform's download, save, or share action.

Administration › Providers can refresh capability metadata independently of
remote model discovery. In the model editor, administrators can resolve a
remote ID or browse catalog providers and search their models. The editor
previews the chosen capabilities and applies them when the administrator saves.
The image model editor has an Images tab for size, quality, output format,
background, and reference editing. Testing generates one fixed sample and
shows the image below the model to the administrator who requested it.
Run records open in a 620 px right drawer, full width at 720 px or below.

Verify app-owned geometry with paired screenshots at identical viewport size,
pixel density, theme, locale, and data. For motion, align paired recordings on
the initiating gesture or action and include the in-flight and settled states.
Exercise keyboard, cancellation, back navigation, and accessibility on the
normal browser or installed app. Use the same reference revision throughout a
comparison, and record its build and device configuration with the evidence.

## Shared Language

- Neutral light/dark surfaces, restrained typography, compact information
  density and a clear distinction between canvas, sidebar and raised surfaces.
- Frequent controls stay directly accessible. User-message/history actions use
  context menus rather than permanent action rows or repeated overflow buttons.
- Use purposeful motion for state changes, honor reduced motion/transparency,
  and preserve touch targets even when visual controls are compact.
- Do not show technical explanatory copy or placeholder controls in product UI.

`web/src/design/tokens.json` is the shared token source. `pnpm --dir web tokens`
generates `web/src/design/tokens.css` (OKLCH/calc Design Lab variables for Web),
`shared/design/tokens.native.json` (sRGB/rgba resolved palettes, tool/file tile
colors, typography, radii, motion and spring configs for native) and
`shared/design/tokens.native.d.ts`; do not hand-edit any generated artefact.
Dead static hex theme tables have been removed from `tokens.json` so Web and
native always derive from the same OKLCH inputs.

Appearance has three independent axes: light/dark theme, a style (`looks` in
`tokens.json`: Quiet supplies base tokens, Mono overrides type, radius and neutrals) and a
Web-only canvas mode (paper sheet by default, flat optional). A style is data only,
emitted as `:root[data-look]` overrides on Web and pre-resolved palettes in
`shared/design/tokens.native.json` for native; components read tokens and never branch
on a look's name. Web defaults to Mono and restores a stored Quiet choice; native
defaults to Mono and resolves Quiet through the same generated palette table.
Native translates Mono on a "voice copied, material translated" basis: achromatic
neutrals, `accent = ink`, flat sidebar, untinted tool tiles, ink-filled user bubbles
with inverted text, and Geist Mono UI chrome (with Geist proportional prose) are preserved
verbatim, while iOS Liquid Glass and Android blur keep native capsule shapes and
non-glass native surfaces step the Mono corner radius scale up one notch
(`xs 2`, `sm 3`, `md 4`, `lg 6`, `xl 8`, `dialog 10`, `composer 8`, `pill 999`).
Looks reach every surface through tokens: the radius scale (`--radius-xs`..`xl`,
`pill`, `composer`), `--density`, motion durations/eases/springs, shadow roles (including
composer and composer focus), `--sunken`, the user-message set (`--user-pad-*`,
`--user-radius`, `--user-fill`, `--user-ring`, ...) and `--font-prose`, which keeps
reading text proportional when Mono sets a monospace `--font-ui`. Component styles
must not hardcode radii, hex colors, font stacks or transition timings.

The interface supports English, Simplified Chinese and Traditional Chinese.
Language selection belongs in settings and is independent of chat language.
Switching it updates existing labels, menus and process/error summaries without
remounting inputs or closing the keyboard. Layouts must accommodate English
labels and locale-formatted values; preserve the same compact hierarchy in all
three languages. Native system prompts use localized resources. User/model
content, custom titles and raw diagnostics retain their original language.
The thinking-level control displays its current value, including "Default" for
the default choice; the field name belongs in its accessible label and tooltip.

## Conversation

The composer owns draft/editing state independently from the growing transcript.
In an existing conversation, the message list fills the viewport behind the
floating composer. Its bottom inset follows the measured composer height so
the last message and jump-to-latest button clear the card as the draft, queued
turns, attachments, or keyboard change. Web fades the canvas around the card.
Mobile uses the live transcript behind iOS glass and supported Android blur.
When a tall mobile composer reaches the available height above the keyboard,
its contents scroll within the conversation body and the send controls stay reachable.
Stream updates are batched, settled history is memoized, and expensive raw tool
payloads are rendered only on expansion. Editing uses the existing composer and
restores the previous draft on cancel. Starting a new conversation clears that
view without stopping another run.

Reopening a project during its first send shows the pending draft and keeps it
editable. Send becomes available once the request settles. A confirmed send
clears the submitted draft and preserves newer edits. A rejected send leaves
the draft available for retry.

Each new ordinary Session starts with memory selected on. A compact composer menu
lets the user choose on or off before the first send; creation fixes that choice
for the entire conversation, and the same entry then shows its read-only state.
The choice does not become an account default or carry into another new
conversation. The account memory setting is an upper bound: an on conversation
shows "Off globally" while account memory is disabled, and the draft still lets
the user explicitly choose off. Off excludes personal memory, past-chat retrieval
and private learned Skills from both reads and writes, including later retrieval
of that conversation by other agents. Chats remain saved normally, and Computer
permission remains independent. The menu, language changes and streaming updates
preserve the draft, textarea identity, focus and selection.

The Web composer accepts local file drops and pasted clipboard images through
the same attachment upload path as the file picker. A drag highlights only the
composer; text and link drags retain browser behavior. Repeated additions queue
in order, a failed upload does not discard later files, and changing conversations
cancels the old composer's uploads. Normal and mixed clipboard text retains its
native insertion and selection. Attachments never submit a message by themselves.
Folder drops are excluded; users select individual files.

File transfer and model previews have separate limits. A large attachment stays
a file rather than becoming an unbounded text or image prompt. Transfer errors
describe the server's configured limit instead of assuming a fixed client cap.

When an administrator enables dictation, the composer shows a microphone on
supported clients. Tap to record, then finish or discard. The timer shows elapsed
time and the recorder finishes at the limit. A failed transcription can retry
the same recording. The result is appended to the latest draft for that
conversation or edit, where it can be changed before sending. The composer
remains editable during transcription and keeps its input identity.

When read-aloud is enabled, a settled assistant reply has a read/stop action
beside its other message actions. Playback uses the visible reply prose, skipping
code blocks and tool details. Long replies play in order in bounded segments.
Starting another reply replaces playback. Changing conversations, replacing or
removing the reply, and starting a recording stop it. Scrolling the transcript
keeps playback going.

Thinking and tool calls follow a linear process timeline: a header (indicator
plus one rolling label for thinking, the running tool and its subject, waiting,
replying, or the settled summary) above a rail of rows. Interim replies are not
part of a rail while the run works: they render as ordinary assistant prose in
the transcript, and the next thinking or tool calls open a new progress block
below them. Earlier blocks settle into their own finished header. When a
completed turn delivers its final answer, every block and interim reply folds
into one progress block above the answer (the first block keeps its identity and
the rest collapse away); failed, stopped and interrupted turns keep their
public replies visible between their blocks and are never folded.

The process header's running indicator is the "bars" indicator: bars breathe in
place; it is the only place bars appear. Every other loading state has its own
treatment (see Loading states) and nothing rotates a tile, box or outline. Tool rows
carry a family-tinted icon tile whose tint strength is the `tile-tint` token, so a
look can mute it; a running tile keeps its family icon and gains that family's own
motion (`data-motion`, `shared/conversation/stepMotion.ts`), plus a light streak that travels around
its outline: only the gradient angle turns, so the tile never rotates and the
ring follows the tile's corner radius; static under reduced motion. A settled header reads "Processed · N tool calls", then a
flat strip of one chip per tool family (four, then "+N"; two, then "+N" at 480px
and narrower) and the duration at the far right. The tool-call count includes
executed tool steps regardless of status, excludes names beginning with
`request_` and the exact name `computer_queue`, and treats a step as unexecuted
only when its outcome is `not_executed` or when its outcome is empty and its
output contains the literal token `"executed"` and parses as a JSON object with
top-level boolean `executed: false`. Header and step titles use
`--ink-2`. The automatic running view keeps only the newest row visible.
Manually expanding the process keeps its earlier rows visible as new steps
arrive; manually expanding a tool group does the same within that group.
Individual rows and groups retain their own disclosure state. Reasoning
streams in a short box that follows new text unless the reader scrolls away,
then settles into a taller scrollable block. Consecutive groupable executed tool
calls regardless of tool family (excluding failures, permission/input prompts,
and queue/waiting steps) group into a single row with a bounded inner list. Details have bounded
scrollable height and expensive payloads render only while open. Status animation belongs on active
system state (indicator, active label), never on settled prose, and honors
reduced motion.

A Computer or project workspace wait has a card in the process timeline with
the current queue position and elapsed active wait. The Computer viewer shows
the manual takeover queue with Cancel waiting. That action removes the viewer's
pending takeover request and leaves the current desktop owner in control.

Failed, stopped and interrupted turns keep their already-public replies visible
alongside their terminal status/error. Only a completed turn with an actual
answer folds its earlier public updates. A turn with no final answer must not
collapse its prose into process details.

NSH uses `TextView` for streaming Markdown, math, code highlighting and copy
actions. Code blocks scroll horizontally and can be copied while streaming.
The Vite reference uses Streamdown with CJK, math/KaTeX and lazy code highlighting.
The Expo reference uses Enriched Markdown/MD4C and RaTeX, with a streaming-only
delimiter/fence/math balancer (`markdownRepair`) to prevent partial-token flicker
while live prose streams. Isolated HTML artifacts and the authenticated computer
viewer can use WebViews; the chat itself does not.
The Web Computer dock embeds the authenticated same-origin viewer. Hosted HTML
previews run in a sandbox with an opaque origin.
Escape exits the full-screen Computer viewer even when the desktop has focus.
In manual mode the viewer forwards keyboard shortcuts to the remote desktop and
releases held keys when it loses focus.

## Bots

The sidebar separates Bots, Projects, and ordinary Sessions. Opening a Bot
goes to its main chat. Its settings provide responsibilities and instructions,
private memory, plugin assignments, Project file grants, and routines. Each Bot
opens its own Computer in the existing Web desktop or native Computer viewer.
Archived Bots are managed in the Bot directory. Existing Scheduled Tasks
remain in their current destination.

A Session only offers a Bot for a request that fits its responsibilities in
full. The user can stay in the Session, open a draft, or first choose which
recent excerpts and files to bring. The Bot composer keeps the text editable
and shows the selected excerpts and attachments. Send creates a Bot turn
with that context. The source conversation remains in ordinary history.

Bot chat marks peer requests, peer replies, and routine results with their
origin. Group replies credit the responding Bot and offer a direct reply
target. Routine settings offer manual execution, history, and a choice between
chat and background execution. Waiting cards apply to a specific run and
decision. A newer chat turn can proceed while a Bot waits. For uncertain
external outcomes the card offers verification or stop.

Project access lists the granted immutable versions and lets the user revoke
each grant. The settings explain that copies already read into the Bot's
Computer stay there.

### Bot presentation

Bot surfaces follow Rakazo's chat design (Apache-2.0 sources credited in
`THIRD_PARTY_NOTICES.md`). Quiet is the Rakazo look; Mono keeps the same
layout with Mono type, hairline rings instead of fills and small radii. Bot
body colours are identity, so both looks keep them.

- Identity: each Bot has a shape-and-colour avatar with bar eyes
  (`shared/botIdentity.ts`, `bot` palette tokens). Lists are static; the chat
  header and panel blink, glance while the Bot runs and show an attention dot
  while it waits. Groups use the stacked group avatar. Reduced motion stops
  the eyes.
- Lists: the sidebar Bots section and native drawer use two-line chat rows
  (avatar, name, time, last message or live state), Bots and groups ordered by
  activity, at most six with an "All bots" link to the directory.
- Chat: a centred header pill (avatar and name) toggles the Bot panel. Web
  pushes a 360px column from 1100px, overlays it with a scrim from 720px and
  pushes a full page below; native compact pushes a page and wide layouts use
  a side pane. The Computer and the panel share that slot (opening one closes
  the other). `/bots/:id/settings`
  opens the chat with the panel. The panel uses grouped inset cards:
  identity, Computer, routines, connections, memory, archive. Bots have no
  model or thinking control. The administrator sets both under System ›
  Bots, like Rakazo's input.
- Transcript: Bot and group chats use bubbles (raised neutral replies,
  Bot-coloured user bubbles in Quiet, ink in Mono). When the administrator
  shows processing steps, the process row sits above its bubble. That setting
  is off by default, which follows Rakazo's "Show tool activity". With it
  off, a reply shows only its bubble, typing dots or a status line (Working,
  Awaiting reply, Waiting for computer, Stopped), its files, cards and errors.
  It has no step header, disclosure or "Show process" action. The setting
  applies alike to direct chats, groups (where "Show process" is also a reply
  menu item) and routine results. Message actions do not reserve a line: fine
  pointers reveal a rail beside the bubble on hover. Narrow windows open it
  in flow under the hovered or focused reply, so it pushes later messages down
  instead of covering them. Touch shows them in flow and native uses
  long-press. Peer requests, peer replies, routine and group origins render as
  receipts or centred meta lines, never as the user's own bubble. A routine
  that ran alongside the chat heads its result with "Routine · name · time",
  using the name the run recorded when it was created.
  Waiting cards show humanised fields and the action in the interface
  language, keep the raw request behind a disclosure and settle to a one-line
  receipt from the server's recorded decision (approved, denied, allowed,
  checked and continued, stopped, answered, expired). Clients never infer it
  from run status. A run cancelled by an expired wait reads "Expired" in its
  end line, process header and chat header; a person's Stop reads "Stopped".
- Composer: one composer. Bot and group chats hide Computer, memory, model
  and thinking controls. Groups add the `@` member picker and reply chip.
  Ordinary Sessions keep their model and thinking controls. Selection
  controls use the designed check, never a native checkbox.

## Web Shell

- Opening `/` restores the last selected ordinary conversation for the current
  server and account after verifying access. New chat clears that selection.
  A first send or navigation during verification takes precedence over restore.
- The chat header stays at the top of the canvas independently of the empty
  conversation's centered content. Short viewports scroll that content without
  moving the navigation controls out of reach.
- The user's own message is a solid filled bubble in every look: the accent
  fill with light text in Quiet, the ink fill with inverted text in Mono.
  Copy/edit tools stay reachable while the pointer crosses from the bubble.
- The sidebar is resizable (drag the 6px edge, arrow keys step 16px, double
  click resets to the default; the width persists locally and the handle is
  hidden in the compact drawer layout). Collapsing never hides it: it ends in a
  narrow icon rail with tooltips. The inner content keeps its fixed width while
  only the outer width animates under clipping, so labels slide and fade out
  without reflow.
- The Computer dock sits beside the chat from 1200px. Between 720px and
  1199px it overlays the chat from the right as a raised sheet, so the
  transcript keeps its width; the compact layout shows it full screen.
- Switching destinations (New chat, Search, Projects, Computer, Scheduled)
  slides one active background between nav rows and fades the main area in with
  a slight rise (about 150ms). The search palette animates its scrim (fade) and
  panel (scale and rise) in and out. Reduced motion removes the movement.
- Loading states: there is no generic spinner. Each context shows what fits it.
  - Running tool tile: keeps its family icon plus a family motion (terminal caret
    blink, search sweep, fetch/browser ring, file lines drawing, image twinkle and
    sheen, computer pointer nudge, memory/schedule/MCP soft pulse, thinking bulb
    glow, group layers bob) and a shared accent wash that breathes.
  - Buttons: keep their icon, disable, switch to the progressive label
    ("Saving...") and show the shared `.btn-progress` line sliding along the bottom
    edge. Only refresh/sync/check icons turn themselves (`.ic-turn`, once a
    second). Send keeps its arrow, which lifts and fades while submitting.
  - Lists, pages, panels and first loads: `.skel` skeleton rows shaped like the
    content. "Load more/earlier" is a text label with three fading dots
    (`.loading-dots`).
  - Computer dock connecting: monitor icon with a scan line and "Connecting...".
  - Sidebar running session: three-dot wave, swapped out for the "..." button on
    hover.
  - Status pills: a pulsing accent dot, or the icon of the thing (download,
    restart) with `.ic-pulse`.
  - Reduced motion makes all of these static (progress line becomes a static bar).
  The AI-control glow around the computer viewport is a status frame, not a
  loading indicator.

## Client Downloads And Updates

Login and the account menu share a compact download dialog. Each platform shows
its filled brand silhouette rather than a generic device or fruit outline, with
theme-aware foreground color. The configured destination or an explicit
unpublished state stays visible. Administration's
System page owns APK upload, real byte progress, cancellation, publication
metadata, release notes and the independent iOS link.

Android shows a dismissible update notice and a nested settings page with manual
checks, download progress/cancellation and explicit install/retry actions.
Returning from source-permission settings refreshes permission without launching
installation automatically. Cancelling the system installer retains a verified
download for retry; a confirmed installed version clears it. A retired download
URL refreshes the catalog once and waits for another explicit download action.
iOS uses the same settings entry to open the administrator's link without an
automatic update notice or polling.

## Native Navigation And Input

iOS and Android share the same visual language; Android is not a separate
Material redesign. Native iOS materials/menus are used where supported; Android
uses React Native/Expo surfaces with accessible opaque fallbacks.

- Compact viewports (`< 720pt`) use an edge-gesture sliding drawer whose moving
  chat frame separates visually from the sidebar in both themes. Wide viewports
  (`>= 720pt`, iPad and tablets in portrait or landscape) use one persistent
  Chat tree with a collapsible `264pt` sidebar / `56pt` icon rail and an
  optional side-by-side Computer pane (50/50 split of remaining width, capped at
  `520pt`, auto-collapsing the sidebar to the rail when needed to keep at least
  `320pt` per pane). Account/header and bottom controls may stay fixed;
  navigation and history share one scrollable content area with server-side
  pinned sessions ahead of calendar-grouped history.
- First send expands the current conversation in place, not a second pushed
  screen. Sidebar destinations must not reveal an intermediate home frame.
- Settings uses normal nested pages (including Appearance with Light/Dark/System,
  Mono/Quiet look, text size 85–125%, density and reduced motion; Models; Data &
  privacy; Memory with kind/scope filters and 6-second undo delete; Plugins).
  Session search has an opaque full-screen background; keyboard avoidance moves
  its input/results, not that background.
- Model/reasoning menus preserve the active composer and keyboard. Their full
  dismissal animation completes before the menu unmounts. Queued turns sit in a
  vertical tray above the composer card, and per-attachment uploads show real
  progress, abort and retry.
- Message/history actions use long press and haptics, with native iOS context
  previews. Rename uses an iOS system prompt or a centered Android dialog.
  Settled assistant replies show quiet monospace `model · effort · duration`
  metadata alongside copy, share, read-aloud and retry actions.
- Images render in a 1–4 tile photo grid (with `+N` overflow) and open a dark
  full-screen gallery animated from the active thumbnail. Multi-image sets
  support UI-thread horizontal paging, a thumbnail strip, zoom indicator,
  auto-hiding chrome and clipboard/share actions. Downward dismissal applies at
  fit scale; zoomed dragging pans instead.
- Documents use a full-screen page, not a bottom drawer, with skeleton/progress
  loading rather than generic spinners and an `AnchoredMenu` version switcher
  when multiple versions share a filename. PDFs render locally with native
  scrolling/zoom and page counts on both platforms. Code files show line-number
  gutters, syntax colors and line-wrap toggles; CSV files render sortable
  tables; HTML/SVG offer a desktop-width toggle; unsupported formats keep
  download/share actions. Download private bytes before rendering, cancel and
  clear previews when closed or changed, and never pass bearer headers to a
  renderer or external artifact origin.
- Native loading and motion match Web's vocabulary: four breathing bars for live
  process headers, per-family tool tiles, skeleton rows, loading dots, hairline
  progress bars, three-bar session waves and a single root toast host. Generic
  `ActivityIndicator` is restricted to the pre-auth splash, pull-to-refresh,
  WebView loading and system installer flows.
- Landscape uses actual window size and safe areas, bounds overlays to the
  available height and accounts for keyboard, navigation and composer occlusion.

## Assets

Provider artwork remains distinct from the Ochi app icon. The current-model
indicator has no persistent selected background; selection belongs in its menu.
Theme-aware monochrome SVGs inherit the foreground, while explicit brand colors
and raster artwork are preserved.

The original app artwork and provenance are under `assets/branding/`. Background
and launch-logo changes remain deferred; do not substitute a traced/recreated
mark for the supplied image.
