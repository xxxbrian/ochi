const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const load = require('../../shared/conversation/test-loader.cjs').createLoader(require('typescript'), require);

const pane = () => load(path.resolve(__dirname, '../src/bots/settingsPane.ts'));

test('settings links resolve to their Bot ID; other links do not', () => {
  const { botSettingsTarget } = pane();
  assert.equal(botSettingsTarget('ochi://bots/abc-1/settings'), 'abc-1');
  assert.equal(botSettingsTarget('/bots/abc-1/settings?x=1'), 'abc-1');
  assert.equal(botSettingsTarget('bots/a%20b/settings/'), 'a b');
  assert.equal(botSettingsTarget('ochi://bots/abc-1'), null);
  assert.equal(botSettingsTarget('ochi://bots/abc-1/routines/r1'), null);
  assert.equal(botSettingsTarget('ochi://bots/groups/settings'), null);
  assert.equal(botSettingsTarget('exp+ochi://expo-development-client/?url=http%3A%2F%2Fbots%2Fx%2Fsettings'), null);
});

test('a wide window opens the chat and leaves one pane request for that Bot; compact keeps the page', () => {
  const { wideBotSettingsPath, takeBotSettingsPane, subscribeBotSettingsPane } = pane();
  assert.equal(wideBotSettingsPath('ochi://bots/abc/settings', 719), null);
  assert.equal(takeBotSettingsPane('abc'), false);
  let notified = 0;
  const stop = subscribeBotSettingsPane(() => { notified += 1; });
  assert.equal(wideBotSettingsPath('ochi://bots/abc/settings', 1366), '/bots/abc');
  stop();
  assert.equal(notified, 1);
  assert.equal(takeBotSettingsPane('other'), false);
  assert.equal(takeBotSettingsPane('abc'), true);
  assert.equal(takeBotSettingsPane('abc'), false);
});

test('a request nobody claimed expires', () => {
  const { requestBotSettingsPane, takeBotSettingsPane } = pane();
  const realNow = Date.now;
  try {
    Date.now = () => 1_000;
    requestBotSettingsPane('abc');
    Date.now = () => 1_000 + 10_001;
    assert.equal(takeBotSettingsPane('abc'), false);
  } finally {
    Date.now = realNow;
  }
});
