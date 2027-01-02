/**
 * The words of a Markdown text on one line, for previews: no emphasis, code,
 * link, heading, list or quote signs. Signs that mean nothing in Markdown stay
 * (`snake_case`, `2 * 3`, `#channel`).
 *
 * Senders cut long texts, also inside `**bold**` or `` `code` ``. An opening sign
 * without its closing one shows that: the half word at the end then goes too.
 */
export function plainText(markdown: string): string {
  // Code is set aside, so that the signs in it stay as they are.
  const code: string[] = [];
  const keep = (text: string) => `\u0000${code.push(text) - 1}\u0000`;
  let text = markdown
    .replaceAll('\u0000', '')
    .replace(/^ {0,3}(`{3,}|~{3,})[^\n`]*\n([\s\S]*?)(?:\n {0,3}\1[^\n]*$|(?![\s\S]))/gm, (_, _fence, body: string) => keep(body))
    .replace(/(`+)(?!`)([\s\S]*?[^`])\1(?!`)/g, (_, _ticks, body: string) => keep(body.trim()))
    .replace(/\\([!-/:-@[-`{-~])/g, (_, sign: string) => keep(sign))
    .replace(/^ {0,3}(?:(?:[-*_] *){3,}|[|: -]*-{3}[|: -]*)$/gm, '')
    .replace(/^(?:\s{0,3}>\s?)+/gm, '')
    .replace(/^\s*#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+(?:\[[ xX]\]\s+)?/gm, '')
    .replace(/!?\[([^\]\n]*)\]\([^()\n]*(?:\([^()\n]*\)[^()\n]*)*\)/g, '$1')
    .replace(/<((?:https?:\/\/|mailto:)[^\s<>]+)>/g, '$1');

  // Twice: for emphasis inside other emphasis.
  for (let pass = 0; pass < 2; pass++) {
    text = text
      .replace(/(\*{1,3})(?=[^\s*])([^*]*[^\s*])\1/g, '$2')
      .replace(/(?<![\p{L}\p{N}_])(_{1,3})(?=[^\s_])([^\n]*?[^\s_])\1(?![\p{L}\p{N}_])/gu, '$2')
      .replace(/~~(?=\S)([^~]*\S)~~/g, '$1');
  }

  const cut = /(^|[\s(])(?:\*\*|`)(?=[^\s*`])(?=[^*`]*$)/;
  if (cut.test(text)) {
    text = text.replace(cut, '$1').replace(/\s*(?:…|\.{3})\s*$/, '');
    // A finished sentence has no half word.
    if (!/[.!?]\s*$/.test(text)) text = `${text.replace(/\s*\S+\s*$/, '')}…`;
  }
  return text
    .replace(/\u0000(\d+)\u0000/g, (_, i: string) => code[Number(i)])
    .replace(/\s+/g, ' ')
    .trim();
}
