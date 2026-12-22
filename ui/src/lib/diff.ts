export type ChangedFile = {
  id: string;
  path: string;
  oldPath: string;
  newPath: string;
  lines: string[];
  lineClasses: DiffLineClass[];
  additions: number;
  deletions: number;
  binary: boolean;
  isNew: boolean;
  isCopy?: boolean;
  previewUnavailable?: boolean;
};

type DiffLineClass = 'file-header' | 'hunk' | 'add' | 'del' | '';
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { ignoreBOM: true });

/** Decode Git's quoted paths (including octal UTF-8 bytes) without evaluating strings. */
export function decodeGitPath(value: string): string {
  // Spaces are valid filename bytes, including at the beginning and end.
  // Callers remove the structural delimiters, never arbitrary whitespace.
  if (!value.startsWith('"') || !value.endsWith('"')) return value;
  const input = value.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < input.length; i++) {
    if (input[i] !== '\\') {
      const point = input.codePointAt(i)!;
      bytes.push(...encoder.encode(String.fromCodePoint(point)));
      if (point > 0xffff) i++;
      continue;
    }
    const octal = input.slice(i + 1).match(/^[0-7]{1,3}/)?.[0];
    if (octal) { bytes.push(parseInt(octal, 8)); i += octal.length; continue; }
    const next = input[++i] ?? '\\';
    const escape: Record<string, string> = { t: '\t', n: '\n', r: '\r', b: '\b', f: '\f', v: '\v', a: '\u0007' };
    bytes.push(...encoder.encode(escape[next] ?? next));
  }
  return decoder.decode(Uint8Array.from(bytes));
}

function withoutPrefix(path: string): string {
  return path === '/dev/null' ? '' : path.replace(/^[ab]\//, '');
}

// Git quotes controls and non-ASCII but not ordinary spaces in diff --git
// paths. Test all actual separators, favor equal paths for ordinary/mode-only
// changes, and use the structured inventory when it can disambiguate a side.
function headerPaths(line: string, inventory?: Set<string>): [string, string] {
  const body = line.slice('diff --git '.length);
  const quoted = /^"(?:\\.|[^"\\])*"$/;
  const options: [string, string][] = [];
  for (const match of body.matchAll(/ (?="b\/|b\/)/g)) {
    const left = body.slice(0, match.index);
    const right = body.slice(match.index + 1);
    if ((left.startsWith('"') && !quoted.test(left)) || (right.startsWith('"') && !quoted.test(right))) continue;
    const a = decodeGitPath(left), b = decodeGitPath(right);
    if (a.startsWith('a/') && b.startsWith('b/')) options.push([a.slice(2), b.slice(2)]);
  }
  const inInventory = options.filter(([, b]) => inventory?.has(b));
  return inInventory.find(([a, b]) => a === b) ?? options.find(([a, b]) => a === b) ??
    (inInventory.length === 1 ? inInventory[0] : options.at(-1)) ?? ['', ''];
}

export function splitChangedFiles(text: string, inventory?: { path: string; untracked: boolean }[]): ChangedFile[] {
  if (!text.trim() && !inventory?.length) return [];
  const inventoryPaths = inventory && new Set(inventory.map(entry => entry.path));
  const groups: string[][] = [];
  for (const line of text.split('\n')) {
    if (/^diff --(?:git|cc|combined) /.test(line) || !groups.length) groups.push([]);
    groups.at(-1)!.push(line);
  }
  const parsed = groups.filter((lines) => lines.some((line) => line.trim())).map((lines, index) => {
    const combinedPath = lines[0].match(/^diff --(?:cc|combined) (.+)$/)?.[1];
    let [oldPath, newPath] = lines[0].startsWith('diff --git ') ? headerPaths(lines[0], inventoryPaths) : combinedPath ? [decodeGitPath(combinedPath), decodeGitPath(combinedPath)] : ['', ''];
    let additions = 0, deletions = 0, inHunk = false, prefixColumns = 1, isCopy = false;
    const lineClasses: DiffLineClass[] = [];
    for (const line of lines) {
      const hunk = line.match(/^(@{2,}) /);
      if (hunk) {
        inHunk = true;
        prefixColumns = hunk[1].length - 1;
        lineClasses.push('hunk');
        continue;
      }
      if (inHunk) {
        const prefix = line.slice(0, prefixColumns);
        const validPrefix = prefix.length === prefixColumns && /^[ +\-]+$/.test(prefix);
        const add = validPrefix && prefix.includes('+');
        const del = validPrefix && prefix.includes('-');
        if (add) additions++;
        if (del) deletions++;
        lineClasses.push(add ? 'add' : del ? 'del' : '');
        continue;
      }
      const lineClass = diffLineClass(line);
      if (line.startsWith('--- ')) oldPath = withoutPrefix(decodeGitPath(line.slice(4).split('\t')[0]));
      else if (line.startsWith('+++ ')) newPath = withoutPrefix(decodeGitPath(line.slice(4).split('\t')[0]));
      else if (line.startsWith('rename from ')) oldPath = decodeGitPath(line.slice(12));
      else if (line.startsWith('rename to ')) newPath = decodeGitPath(line.slice(10));
      else if (line.startsWith('copy from ')) { isCopy = true; oldPath = decodeGitPath(line.slice(10)); }
      else if (line.startsWith('copy to ')) { isCopy = true; newPath = decodeGitPath(line.slice(8)); }
      else if (lineClass === 'add') additions++;
      else if (lineClass === 'del') deletions++;
      lineClasses.push(lineClass);
    }
    const path = newPath || oldPath || 'Changes';
    return { id: `${index}:${path}`, path, oldPath, newPath, lines, lineClasses, additions, deletions,
      binary: lines.some((line) => line.startsWith('Binary files ') || line === 'GIT binary patch'),
      isNew: lines.some(line => line.startsWith('new file mode ')), ...(isCopy ? { isCopy } : {}),
      previewUnavailable: lines.some(line => line.startsWith('Preview omitted')) };
  });
  const files: ChangedFile[] = inventoryPaths ? parsed.filter(file => inventoryPaths.has(file.path)) : parsed;
  const paths = new Set(files.map(file => file.path));
  for (const entry of inventory ?? []) {
    if (paths.has(entry.path)) continue;
    files.push({ id: `inventory:${entry.path}`, path: entry.path, oldPath: entry.untracked ? '' : entry.path,
      newPath: entry.path, lines: ['Preview unavailable for this file. It is still included in the changed-file list.'], lineClasses: [''],
      additions: 0, deletions: 0, binary: false, isNew: entry.untracked, previewUnavailable: true });
  }
  return files;
}

export type NumberedDiffLine = { text: string; oldLine: number | null; newLine: number | null; lineClass: DiffLineClass };

/** Assign old/new source line numbers to patch lines; metadata stays unnumbered. */
export function numberDiffLines(file: ChangedFile, limit = file.lines.length): NumberedDiffLine[] {
  let oldLine: number | null = null;
  let newLine: number | null = null;
  let lines = file.lines;
  if (limit < lines.length) lines = lines.slice(0, limit);
  return lines.map((text, index) => {
    const lineClass = file.lineClasses[index];
    if (lineClass === 'hunk') {
      // Combined hunks have multiple parents and cannot use a two-column gutter.
      const match = text.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      oldLine = null;
      newLine = null;
      if (match) {
        oldLine = Number(match[1]);
        newLine = Number(match[2]);
      }
      return { text, oldLine: null, newLine: null, lineClass };
    }
    const numbered: NumberedDiffLine = { text, oldLine: null, newLine: null, lineClass };
    if (oldLine === null || newLine === null || !/^[ +\-]/.test(text)) return numbered;
    if (lineClass !== 'add') {
      numbered.oldLine = oldLine;
      oldLine++;
    }
    if (lineClass !== 'del') {
      numbered.newLine = newLine;
      newLine++;
    }
    return numbered;
  });
}

export function diffLineClass(line: string): DiffLineClass {
  if (/^diff --(?:git|cc|combined) /.test(line)) return 'file-header';
  if (line.startsWith('@@')) return 'hunk';
  if (line.startsWith('+') && !line.startsWith('+++ ')) return 'add';
  if (line.startsWith('-') && !line.startsWith('--- ')) return 'del';
  return '';
}

function snippetLines(text: string | undefined): string[] {
  if (!text) return [];
  return text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
}

/** The chat records replacement text, not the original file or its line offsets. */
export function replacementDiff(before: string | undefined, after: string | undefined) {
  const oldLines = snippetLines(before);
  const newLines = snippetLines(after);
  let start = 0;
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) start++;
  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (oldEnd > start && newEnd > start && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  if (start === oldEnd && start === newEnd) {
    if ((before ?? '') !== (after ?? '')) return [{ kind: 'context', marker: ' ', text: 'Blank lines or line endings changed.' }];
    return [];
  }
  return [
    ...oldLines.slice(Math.max(0, start - 3), start).map(text => ({ kind: 'context', marker: ' ', text })),
    ...oldLines.slice(start, oldEnd).map(text => ({ kind: 'del', marker: '-', text })),
    ...newLines.slice(start, newEnd).map(text => ({ kind: 'add', marker: '+', text })),
    ...newLines.slice(newEnd, newEnd + 3).map(text => ({ kind: 'context', marker: ' ', text })),
  ];
}

export function filterChangedFiles<T extends ChangedFile>(files: T[], query: string): T[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return files;
  return files.filter(file => `${file.path}\n${file.oldPath}\n${file.newPath}`.toLowerCase().includes(needle));
}
