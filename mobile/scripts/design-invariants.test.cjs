const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const ts = require('typescript');

const mobileRoot = path.resolve(__dirname, '..');

function collectTsFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectTsFiles(full, out);
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

const sourceFiles = [
  ...collectTsFiles(path.join(mobileRoot, 'src')),
  ...collectTsFiles(path.join(mobileRoot, 'app')),
];

const rel = (file) => path.relative(mobileRoot, file).replace(/\\/g, '/');

function stripCommentsAndStringsForPattern(source, file) {
  return ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
}

test('design invariant: no hardcoded hex color literals outside design tokens', () => {
  const violations = [];
  for (const file of sourceFiles) {
    const sf = stripCommentsAndStringsForPattern(fs.readFileSync(file, 'utf8'), file);
    function visit(node) {
      if (ts.isStringLiteralLike(node)) {
        const text = node.text.trim();
        if (/^#[0-9a-fA-F]{3,8}$/.test(text)) {
          const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          violations.push(`${rel(file)}:${line + 1} hex literal "${text}"`);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(sf);
  }
  assert.deepEqual(violations, []);
});

test('design invariant: no raw numeric borderRadius literals outside design tokens', () => {
  const radiusProps = new Set([
    'borderRadius',
    'borderTopLeftRadius',
    'borderTopRightRadius',
    'borderBottomLeftRadius',
    'borderBottomRightRadius',
  ]);
  const violations = [];
  for (const file of sourceFiles) {
    const sf = stripCommentsAndStringsForPattern(fs.readFileSync(file, 'utf8'), file);
    function visit(node) {
      if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && radiusProps.has(node.name.text)) {
        if (ts.isNumericLiteral(node.initializer) && Number(node.initializer.text) > 0) {
          const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          violations.push(`${rel(file)}:${line + 1} ${node.name.text}: ${node.initializer.text}`);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(sf);
  }
  assert.deepEqual(violations, []);
});

test('design invariant: no ActivityIndicator outside approved splash/system exceptions', () => {
  const allowed = new Set(['app/_layout.tsx']);
  const violations = [];
  for (const file of sourceFiles) {
    const r = rel(file);
    if (allowed.has(r)) continue;
    const text = fs.readFileSync(file, 'utf8');
    if (/<ActivityIndicator\b/.test(text)) violations.push(r);
  }
  assert.deepEqual(violations, []);
});

test('design invariant: no RN Animated, LayoutAnimation, PanResponder, or direct Reanimated useReducedMotion', () => {
  const violations = [];
  for (const file of sourceFiles) {
    const r = rel(file);
    const sf = stripCommentsAndStringsForPattern(fs.readFileSync(file, 'utf8'), file);
    for (const stmt of sf.statements) {
      if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
      const mod = stmt.moduleSpecifier.text;
      if (mod.includes('web/src')) violations.push(`${r} imports ${mod}`);
      const bindings = stmt.importClause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          const imported = el.propertyName?.text ?? el.name.text;
          if (mod === 'react-native' && (imported === 'Animated' || imported === 'LayoutAnimation' || imported === 'PanResponder')) {
            violations.push(`${r} imports ${imported} from react-native`);
          }
          if (mod === 'react-native-reanimated' && imported === 'useReducedMotion' && r !== 'src/lib/reducedMotion.ts') {
            violations.push(`${r} imports useReducedMotion directly from react-native-reanimated`);
          }
        }
      }
    }
  }
  assert.deepEqual(violations, []);
});

test('design invariant: OchiActivityMark is retired and no mobile file imports web/src', () => {
  assert.equal(fs.existsSync(path.join(mobileRoot, 'src/components/OchiActivityMark.tsx')), false);
  const violations = [];
  for (const file of sourceFiles) {
    const text = fs.readFileSync(file, 'utf8');
    if (/OchiActivityMark/.test(text)) violations.push(`${rel(file)} references OchiActivityMark`);
    if (/web\/src/.test(text)) violations.push(`${rel(file)} references web/src`);
  }
  assert.deepEqual(violations, []);
});
