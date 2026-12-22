/**
 * Preview policy for Git review, matching the file bridge's lists in server/src/bridge.rs
 * (a test keeps them equal). Best effort: no list or pattern can find every secret.
 *
 * `blocked`: a credential location or key file; its content is never sent.
 * `confirm`: only a name or content heuristic matched; sent after the person asks for that file.
 */
export type Sensitivity = 'blocked' | 'confirm';

export const SENSITIVE_FOLDERS = ['.ssh', '.gnupg', '.aws', '.kube', '.azure', '.docker', '.git', '.terraform', '.gem', '.m2'];
export const SENSITIVE_FOLDER_PAIRS = [['.config', 'gcloud'], ['.config', 'gh'], ['.config', 'git'], ['.pi', 'agent']];
export const SENSITIVE_NAME_PREFIXES = [
  '.env', '.netrc', '.npmrc', '.pypirc', '.git-credentials', '.pgpass', '.my.cnf', '.boto', '.s3cfg', '.htpasswd',
  '.bash_history', '.zsh_history', '.python_history', 'id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa'
];
export const SENSITIVE_EXTENSIONS = ['.pem', '.key', '.p12', '.pfx', '.kdbx', '.keystore', '.jks', '.tfstate', '.tfvars'];
export const SENSITIVE_NAME_FRAGMENTS = ['secret', 'credential', 'password', 'passwd', 'apikey'];

const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{30,}\b/,
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /\beyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{10,}/,
  // A quoted literal only, so reading a password from a variable is not flagged.
  /(?:password|passwd|secret|api[_-]?key|access[_-]?token|client[_-]?secret)\w*["']?\s*[:=]\s*["'][^"'\s]{8,}["']/i
];

export function pathSensitivity(path: string): Sensitivity | undefined {
  const parts = path.toLowerCase().split(/[\\/]/).filter(Boolean);
  const name = parts.at(-1) ?? '';
  if (parts.some(part => SENSITIVE_FOLDERS.includes(part))) return 'blocked';
  if (SENSITIVE_FOLDER_PAIRS.some(([first, second]) => parts.some((part, index) => part === first && parts[index + 1] === second))) return 'blocked';
  if (SENSITIVE_NAME_PREFIXES.some(prefix => name.startsWith(prefix))) return 'blocked';
  if (SENSITIVE_EXTENSIONS.some(extension => name.endsWith(extension))) return 'blocked';
  if (SENSITIVE_NAME_FRAGMENTS.some(fragment => name.includes(fragment))) return 'confirm';
  return undefined;
}

export function looksLikeSecret(text: string) {
  return SECRET_PATTERNS.some(pattern => pattern.test(text));
}
