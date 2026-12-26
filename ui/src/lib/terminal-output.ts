/** A run of terminal text that shares one look. `fg` is a palette class, `color` an exact colour. */
export type TerminalSegment = { text: string; className: string; color?: string };

type Style = { fg: string; color?: string; bold: boolean; dim: boolean; italic: boolean; underline: boolean };
const PLAIN: Style = { fg: '', bold: false, dim: false, italic: false, underline: false };

// Titles, hyperlinks and other string sequences, then any other escape that is not a colour.
const STRINGS = /\u001b[\]PX^_][\s\S]*?(?:\u0007|\u001b\\)/g;
const OTHER_ESCAPES = /\u001b(?:\[[0-?]*[ -/]*[@-ln-~]|[ -/]*[0-Z\\^-~])/g;
const CONTROLS = /[\u0000-\u0008\u000b\u000c\u000e-\u001a\u001c-\u001f\u007f]/g;
const COLOUR = /\u001b\[([\d;:]*)m/g;

/** What a carriage return leaves on screen: a progress bar shows only its last state. */
function settleLine(line: string) {
  if (!line.includes('\r')) return line;
  const states = line.split('\r').filter(state => state.replace(COLOUR, '').trim());
  return states.at(-1) ?? '';
}

function cleanTerminal(text: string) {
  return text
    .replace(/\r\n/g, '\n')
    .replace(STRINGS, '')
    .replace(OTHER_ESCAPES, '')
    .split('\n').map(settleLine).join('\n')
    .replace(CONTROLS, '');
}

/** The output without colours or control codes, for copying and counting. */
export function plainTerminal(text: string) {
  return cleanTerminal(text).replace(COLOUR, '').replaceAll('\u001b', '').replace(/\s+$/, '');
}

function extendedColour(codes: number[], index: number): { color?: string; fg?: string; used: number } {
  if (codes[index + 1] === 5) {
    const n = codes[index + 2];
    if (!(n >= 0 && n <= 255)) return { used: 2 };
    if (n < 16) return { fg: `c${n}`, used: 2 };
    if (n > 231) {
      const grey = 8 + (n - 232) * 10;
      return { color: `rgb(${grey} ${grey} ${grey})`, used: 2 };
    }
    const level = (value: number) => value && 55 + value * 40;
    const cube = n - 16;
    return { color: `rgb(${level(Math.floor(cube / 36))} ${level(Math.floor(cube / 6) % 6)} ${level(cube % 6)})`, used: 2 };
  }
  if (codes[index + 1] === 2) {
    const rgb = codes.slice(index + 2, index + 5);
    if (rgb.length === 3 && rgb.every(value => value >= 0 && value <= 255)) return { color: `rgb(${rgb.join(' ')})`, used: 4 };
    return { used: 4 };
  }
  return { used: 0 };
}

function restyle(style: Style, parameters: string): Style {
  const codes = parameters.split(/[;:]/).map(Number);
  let next = { ...style };
  for (let i = 0; i < codes.length; i++) {
    const code = codes[i];
    if (code === 0) next = { ...PLAIN };
    else if (code === 1) next.bold = true;
    else if (code === 2) next.dim = true;
    else if (code === 3) next.italic = true;
    else if (code === 4) next.underline = true;
    else if (code === 22) next.bold = next.dim = false;
    else if (code === 23) next.italic = false;
    else if (code === 24) next.underline = false;
    else if (code >= 30 && code <= 37) { next.fg = `c${code - 30}`; next.color = undefined; }
    else if (code >= 90 && code <= 97) { next.fg = `c${code - 82}`; next.color = undefined; }
    else if (code === 39) { next.fg = ''; next.color = undefined; }
    else if (code === 38) {
      const colour = extendedColour(codes, i);
      next.fg = colour.fg ?? '';
      next.color = colour.color;
      i += colour.used;
    } else if (code === 48) i += extendedColour(codes, i).used; // Backgrounds fight the theme, so they are left out.
  }
  return next;
}

function segment(text: string, style: Style): TerminalSegment {
  const names = [style.fg];
  if (style.bold) names.push('bold');
  if (style.dim) names.push('dim');
  if (style.italic) names.push('italic');
  if (style.underline) names.push('underline');
  const result: TerminalSegment = { text, className: names.filter(Boolean).join(' ') };
  if (style.color) result.color = style.color;
  return result;
}

/** Terminal output as styled runs of text. Uncoloured output is one run, however long it is. */
export function terminalSegments(text: string): TerminalSegment[] {
  const clean = cleanTerminal(text).replace(/\s+$/, '');
  const segments: TerminalSegment[] = [];
  let style = PLAIN;
  let from = 0;
  const push = (part: string) => {
    const run = part.replaceAll('\u001b', '');
    if (!run) return;
    const next = segment(run, style);
    const last = segments.at(-1);
    if (last && last.className === next.className && last.color === next.color) last.text += run;
    else segments.push(next);
  };
  for (const match of clean.matchAll(COLOUR)) {
    push(clean.slice(from, match.index));
    style = restyle(style, match[1]);
    from = match.index + match[0].length;
  }
  push(clean.slice(from));
  return segments;
}

/** The last `count` lines, and how many came before them. */
export function lastLines(text: string, count: number) {
  const lines = text.replace(/\s+$/, '').split('\n');
  const hidden = Math.max(0, lines.length - count);
  return { text: lines.slice(hidden).join('\n'), hidden, total: lines.length };
}
