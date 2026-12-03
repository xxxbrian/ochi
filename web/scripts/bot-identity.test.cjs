const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const load = require('../../shared/conversation/test-loader.cjs').createLoader(require('typescript'), require);

const {
  BOT_AVATAR_EYES, BOT_AVATAR_VIEWBOX, BOT_COLOR_KEYS, BOT_SHAPES,
  botAvatar, formatBotAvatar, groupAvatarLayout, parseBotAvatar,
} = load(path.join(__dirname, '../../shared/botIdentity.ts'));
const tokens = require('../src/design/tokens.json');

test('sixteen shapes fit the shared box and colour ids match the tokens in order', () => {
  const keys = BOT_SHAPES.map((shape) => shape.key);
  assert.equal(keys.length, 16);
  assert.equal(new Set(keys).size, 16);
  const [minX, minY, width, height] = BOT_AVATAR_VIEWBOX.split(' ').map(Number);
  for (const { key, path: d } of BOT_SHAPES) {
    assert.match(key, /^[a-z]+$/);
    assert.match(d, /^M[MCLQHVZ0-9 .\-]+Z$/, key);
    for (const n of d.match(/-?\d+(\.\d+)?/g).map(Number)) {
      // Curve control points may sit a little outside the box the drawn body stays within.
      assert.ok(n >= Math.min(minX, minY) - 10 && n <= Math.max(minX + width, minY + height) + 10, `${key} leaves the box: ${n}`);
    }
  }
  assert.ok(BOT_AVATAR_EYES.leftCx < BOT_AVATAR_EYES.rightCx);
  assert.equal(BOT_AVATAR_EYES.rx, BOT_AVATAR_EYES.width / 2);
  assert.deepEqual(BOT_COLOR_KEYS, Object.keys(tokens.bot.colors));
});

test('stored avatar values round trip', () => {
  for (const { key } of BOT_SHAPES) {
    for (const color of BOT_COLOR_KEYS) {
      const value = formatBotAvatar({ shape: key, color });
      assert.equal(value, `${key}:${color}`);
      assert.deepEqual(parseBotAvatar(value), { shape: key, color });
    }
  }
});

test('invalid avatar values are null', () => {
  for (const value of [undefined, null, '', 'hex', 'hex:', ':violet', 'hex:nope', 'nope:violet', 'violet:hex', 'hex:violet:x', ' hex:violet', '#ff781c']) {
    assert.equal(parseBotAvatar(value), null, String(value));
  }
});

test('an explicit avatar wins; otherwise the bot id picks the same look every time', () => {
  assert.deepEqual(botAvatar({ id: 'any', avatar: 'bell:yellow' }), { shape: 'bell', color: 'yellow' });
  const derived = botAvatar({ id: 'bot-1' });
  assert.deepEqual(botAvatar({ id: 'bot-1' }), derived);
  for (const avatar of [null, '', 'broken']) assert.deepEqual(botAvatar({ id: 'bot-1', avatar }), derived);
  assert.notEqual(parseBotAvatar(formatBotAvatar(derived)), null);
  const looks = Array.from({ length: 600 }, (_, i) => botAvatar({ id: `bot-${i}` }));
  assert.equal(new Set(looks.map((look) => look.shape)).size, BOT_SHAPES.length);
  assert.equal(new Set(looks.map((look) => look.color)).size, BOT_COLOR_KEYS.length);
});

test('group avatars follow the diagonal, triangle and overflow layouts', () => {
  const slots = (members) => {
    const layout = groupAvatarLayout(members);
    return [layout.scale, layout.shown.map(({ member, slot }) => `${member}@${slot.x}-${slot.y}`), layout.more];
  };
  assert.deepEqual(slots([]), [1, [], 0]);
  assert.deepEqual(slots(['a']), [1, ['a@start-start'], 0]);
  assert.deepEqual(slots(['a', 'b']), [0.65, ['a@start-start', 'b@end-end'], 0]);
  assert.deepEqual(slots(['a', 'b', 'c']), [0.54, ['a@center-start', 'b@start-end', 'c@end-end'], 0]);
  assert.deepEqual(slots(['a', 'b', 'c', 'd']), [0.54, ['a@center-start', 'b@start-end'], 2]);
  assert.deepEqual(slots(['a', 'b', 'c', 'd', 'e', 'f']), [0.54, ['a@center-start', 'b@start-end'], 4]);
});
