const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const load = require('../../shared/conversation/test-loader.cjs').createLoader(require('typescript'), require);

const decisions = () => load(path.resolve(__dirname, '../src/bots/chat/decisions.ts'));
const source = (file) => fs.readFileSync(path.resolve(__dirname, '../src', file), 'utf8');

const approval = { id: 'c1', kind: 'approval', question: 'bot_manage_routine\n{"name":"Daily"}', options: ['approve', 'deny'] };

test('the server record comes first and a local answer shows only until the server reports its checkpoint', () => {
  const { recordAnswer, runDecisions } = decisions();
  assert.deepEqual(runDecisions('r1'), []);
  recordAnswer('r1', approval, 'approve');
  const local = runDecisions('r1');
  assert.equal(local.length, 1);
  assert.equal(local[0].outcome, 'approved');
  assert.equal(local[0].id, 'c1');
  const recorded = [{ ...approval, answer: 'approve', outcome: 'approved', at: '2026-12-06T08:00:00Z' }];
  assert.deepEqual(runDecisions('r1', recorded), recorded);
  // Another run is unaffected by this run's local answer.
  assert.deepEqual(runDecisions('r2', undefined), []);
});

test('a renewed approval yields two receipts in order and the most complete server source wins', () => {
  const { recordAnswer, runDecisions } = decisions();
  const first = { ...approval, answer: 'approve', outcome: 'approved', at: '2026-12-06T08:00:00Z' };
  const renewed = { ...approval, id: 'c2', renewed: true, answer: 'deny', outcome: 'denied', at: '2026-12-06T08:01:00Z' };
  // The message row lags the live snapshot; the longer append-only list is used, once.
  assert.deepEqual(runDecisions('r3', [first, renewed], [first]).map((item) => item.id), ['c1', 'c2']);
  recordAnswer('r3', { ...approval, id: 'c3', kind: 'uncertain', question: 'generate_image', options: ['verified', 'stop'] }, 'stop');
  const all = runDecisions('r3', [first, renewed]);
  assert.deepEqual(all.map((item) => item.outcome), ['approved', 'denied', 'stopped']);
});

test('settled receipts come from recorded decisions, never from run status or a reply', () => {
  const card = source('bots/chat/WaitingCard.tsx');
  const chat = source('components/ChatMessages.tsx');
  const runs = source('bots/chat/RunCards.tsx');
  for (const text of [card, chat, runs, source('bots/chat/decisions.ts')]) {
    assert.doesNotMatch(text, /observeWaiting|observedWaiting|settledWait|UNANSWERED_END/);
  }
  assert.match(card, /decisionReceipt\(decision, t, locale\)/);
  assert.match(card, /waitingAction\(waiting, t, locale\)/);
  assert.match(card, /bot\.uncertainActionTitle/);
  assert.doesNotMatch(card, /BOT_ACTIONS|actionPhrase|actionTitle/);
  assert.match(chat, /message\.decisions/);
  assert.match(runs, /decisions: snapshot\.decisions/);
  assert.match(source('screens/BotGroupScreen.tsx'), /decisions: item\.decisions/);
});

test('a background routine result is headed by its routine without the private prompt', () => {
  const origins = source('bots/chat/Origins.tsx');
  const chat = source('components/ChatMessages.tsx');
  assert.match(origins, /message\.role === "assistant" && message\.origin === "routine" && Boolean\(message\.background\)/);
  assert.match(origins, /onToggle=\{prompt \?/);
  assert.match(origins, /message\.run_created_at \?\? message\.created_at/);
  // The name comes from the run (recorded at creation), so a new, renamed or deleted routine needs no fetch.
  assert.match(origins, /const name = message\.origin_name;/);
  for (const file of [origins, source('screens/ChatScreen.tsx'), source('bots/chat/context.tsx')]) {
    assert.doesNotMatch(file, /routineNames|needsRoutineNames|botsApi\.routines\(/);
  }
  assert.match(chat, /isRoutineResult\(message\) \? <RoutineResultMeta message=\{message\} \/>/);
  assert.match(chat, /routine:\$\{row\.message\.id\}/);
});

test('an expired wait and a person\'s Stop end differently in the status line, process header and run labels', () => {
  const { describeWorkStatus, describeHeader } = load(path.resolve(__dirname, '../../shared/conversation/processHeader.ts'));
  const { runEnd } = load(path.resolve(__dirname, '../../shared/botDecisions.ts'));
  const { processMessages } = load(path.resolve(__dirname, '../../shared/i18n/process.ts'));
  const zh = (key, params = {}) => processMessages[key]['zh-CN'].replace(/\{(\w+)\}/g, (_, name) => params[name] ?? '');
  const decision = (outcome) => ({ kind: 'approval', question: 'bot_manage_routine\n{}', outcome, at: '2026-12-06T08:00:00Z' });
  const ends = [[[decision('expired')], '已失效'], [[decision('stopped')], '已停止'], [undefined, '已停止']];
  for (const [decisions, word] of ends) {
    const expired = runEnd('cancelled', decisions) === 'expired';
    // Process off: the status-only line under the bubble.
    assert.deepEqual(describeWorkStatus({ status: 'cancelled', expired }, zh), { state: 'stopped', label: word });
    // Process on: the block header.
    const header = describeHeader({ status: 'cancelled', active: false, entries: [], durationMs: null, expired }, zh);
    assert.equal(header.label, word);
    assert.equal(header.state, 'stopped');
  }

  const chat = source('components/ChatMessages.tsx');
  assert.match(chat, /recorded\.some\(\(list\) => runEndOf\(status, list\) === "expired"\)/);
  assert.match(chat, /describeWorkStatus\(\{ status, waitingKind: waitingNow\?\.kind, resource: current\?\.resource, expired \}\)/);
  assert.equal(chat.match(/<Activity snapshot=\{display\} expired=\{expired\}/g)?.length, 2, 'bubble and plain rows');
  assert.equal(chat.match(/t\(expired \? "status\.expired" : "status\.stopped"\)/g)?.length, 2, 'cold history labels');
  const activity = source('components/Activity.tsx');
  assert.match(activity, /describeHeader\(\{ status, active, entries: headerEntries \?\? entries, waitingKind, resource, durationMs, expired \}\)/);
  assert.match(activity, /runEnd\(snapshot\.status, snapshot\.decisions\) === "expired" \? "status\.expired" : "status\.stopped"/);
  assert.match(source('screens/ChatScreen.tsx'), /t\(runExpired \? "status\.expired" : "status\.stopped"\)/);
  assert.match(source('bots/chat/Origins.tsx'), /case "expired": return t\("status\.expired"\);/);
  assert.match(source('bots/settings/RoutineDetail.tsx'), /item\.expired \? t\("status\.expired"\)/);
});
