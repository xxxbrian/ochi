/**
 * Pure, O(n) streaming-only incomplete-Markdown syntax balancer.
 *
 * `react-native-enriched-markdown@1.2.0` ships a C++ repair module that is not wired
 * into its parser pipeline. Calling `repairStreamingMarkdown` ONLY while `streaming === true`
 * closes dangling delimiters (`**`, `*`, `` ` ``, fences, `$$`, `$`, `\[`, `\(`, `[label](url`)
 * so active prose does not flicker with raw syntax tokens. Settled messages must never call this.
 */
export function repairStreamingMarkdown(input: string): string {
  if (!input) return input;
  let out = input;

  // 1. Unclosed LaTeX display/inline delimiters (\[ ... and \( ...)
  const openBracket = out.lastIndexOf('\\[');
  if (openBracket !== -1 && out.indexOf('\\]', openBracket + 2) === -1) {
    out = `${out.slice(0, openBracket)}\n\n$$\n${out.slice(openBracket + 2)}\n$$\n\n`;
  }
  const openParen = out.lastIndexOf('\\(');
  if (openParen !== -1 && out.indexOf('\\)', openParen + 2) === -1) {
    out = `${out.slice(0, openParen)}$${out.slice(openParen + 2)}$`;
  }

  // 2. Scan lines for an unclosed fenced code block (``` or ~~~)
  let fence: { char: '`' | '~'; len: number } | null = null;
  for (const line of out.split('\n')) {
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!fence) {
      if (match && (match[1]![0] !== '`' || !match[2]!.includes('`'))) {
        fence = { char: match[1]![0] as '`' | '~', len: match[1]!.length };
      }
    } else if (match && match[1]![0] === fence.char && match[1]!.length >= fence.len && match[2]!.trim() === '') {
      fence = null;
    }
  }
  if (fence) {
    return `${out}\n${fence.char.repeat(fence.len)}`;
  }

  // 3. Operate only on the trailing paragraph after the last blank line
  const splitIdx = Math.max(out.lastIndexOf('\n\n') + 2, 0);
  const head = out.slice(0, splitIdx);
  let tail = out.slice(splitIdx);

  // 4. Unclosed display math $$
  const ddMatches = tail.match(/(?<!\\)\$\$/g);
  if (ddMatches && ddMatches.length % 2 === 1) {
    return `${head}${tail}\n$$`;
  }

  // 5. Unclosed inline code backtick (outside escaped chars)
  let inCode = false;
  for (let i = 0; i < tail.length; i += 1) {
    if (tail[i] === '\\' && !inCode) {
      i += 1;
      continue;
    }
    if (tail[i] === '`') inCode = !inCode;
  }
  if (inCode) {
    return `${head}${tail}\``;
  }

  // 6. Unclosed inline link/image at end of tail: `[label](url` -> `label` (or drop image)
  tail = tail.replace(/(!?)\[([^\]\n]+)\]\([^)\n]*$/, (_, bang: string, label: string) => (bang ? '' : label));

  // 7. Unclosed inline math `$` (ignore escaped \$, currency like $100, and $$)
  let inMath = false;
  let inInlineCode = false;
  for (let i = 0; i < tail.length; i += 1) {
    const ch = tail[i];
    if (ch === '\\' && !inInlineCode) {
      i += 1;
      continue;
    }
    if (ch === '`') {
      inInlineCode = !inInlineCode;
      continue;
    }
    if (inInlineCode) continue;
    if (ch === '$' && tail[i + 1] === '$') {
      i += 1;
      continue;
    }
    if (ch === '$') {
      if (!inMath) {
        const next = tail[i + 1];
        if (next && !/\s|\d/.test(next)) inMath = true;
      } else {
        const prev = tail[i - 1];
        if (prev && !/\s/.test(prev)) inMath = false;
      }
    }
  }
  if (inMath) {
    tail += '$';
  }

  // 8. Unclosed ** (bold) and * (italic) outside inline code spans (supports CJK without spaces)
  const stripped = tail.replace(/`[^`]*`/g, '').replace(/\\./g, '');
  const boldCount = (stripped.match(/\*\*/g) ?? []).length;
  if (boldCount % 2 === 1) {
    // Avoid closing a bare trailing list marker "* " or "**"
    if (!/\*\*\s*$/.test(tail)) tail += '**';
  } else {
    const withoutBold = stripped.replace(/\*\*/g, '');
    // Ignore list bullets at start of lines (`* item`)
    const inlineStars = withoutBold.replace(/^ {0,3}\* +/gm, '');
    const starCount = (inlineStars.match(/\*/g) ?? []).length;
    if (starCount % 2 === 1 && !/\*\s*$/.test(tail)) {
      tail += '*';
    }
  }

  return `${head}${tail}`;
}
