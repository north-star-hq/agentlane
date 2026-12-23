/** A command line as its steps' words and what joins them; null for shell syntax it doesn't read. */
export function shellSteps(command: string): { steps: string[][]; joins: string[] } | null {
  const steps: string[][] = [[]];
  const joins: string[] = [];
  let word: string | null = null;
  let quote: string | null = null;
  const endWord = () => {
    if (word !== null) steps.at(-1)?.push(word);
    word = null;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command.charAt(i);
    if (quote !== "'" && (c === '`' || (c === '$' && command[i + 1] === '('))) return null;
    if (quote !== null) {
      if (c === quote) quote = null;
      else if (c === '\\' && quote === '"') word = (word ?? '') + command.charAt(++i);
      else word = (word ?? '') + c;
    } else if (c === '"' || c === "'") {
      quote = c;
      word ??= '';
    } else if (c === '\\') word = (word ?? '') + command.charAt(++i);
    else if (/[()<>]/.test(c)) return null;
    else if (/[&|;\n]/.test(c)) {
      endWord();
      const doubled = command[i + 1] === c && c !== ';';
      joins.push(doubled ? c + c : c);
      if (doubled) i++;
      steps.push([]);
    } else if (/\s/.test(c)) endWord();
    else word = (word ?? '') + c;
  }
  if (quote !== null) return null;
  endWord();
  if (steps.at(-1)?.length === 0) steps.pop();
  return steps.some(step => step.length === 0) ? null : { steps, joins: joins.slice(0, steps.length) };
}

const HIDDEN = '…';
const WORD = String.raw`(?:\\"[\s\S]*?\\"|"(?:[^"\\]|\\.)*"|'[^']*'|\\.|[^\s"'\\])+`;
const ASSIGNED = new RegExp(String.raw`(?<![\w-])([A-Za-z_][\w.-]*)=(${WORD})`, 'g');
const FLAGGED = new RegExp(String.raw`(--?[A-Za-z][\w-]*)(=|\s+(?!-))(${WORD})`, 'g');
const SHORT_FLAGGED = new RegExp(String.raw`(?<=\s)(-[pauH])(\s*(?!-))(${WORD})`, 'g');
const CLIENT = /\b(?:mysql\w*|mariadb|psql|pg_\w+|mongo\w*|redis-cli|sqlcmd|curl|wget|https?|sshpass|ssh|docker|helm)\b/;
const HEADED = /((?:[A-Z][A-Z0-9_]{2,}:|[\w-]+:\s+))([^\s"'](?:[^"'&|;]*[^\s"'&|;])?)/g;
const TOKEN =
  /\b(?:[spr]k_(?:live|test)_\w+|sk-[\w-]{10,}|gh[pousr]_\w+|github_pat_\w+|glpat-[\w-]+|xox[a-z]-[\w-]+|AKIA\w+|eyJ[\w.-]{10,}|(?=[A-Za-z]*\d)(?=\d*[A-Za-z])[A-Za-z0-9]{20,})\b/g;
const CREDENTIAL = /pass|pwd|secret|token|key|auth|cred|user|login|dsn|conn|header|cookie|bearer|salt|signature|webhook/i;
const PLAIN =
  /^["']?(?:true|false|yes|no|on|off|none|\d{1,5}|dev(?:elopment)?|prod(?:uction)?|staging|test|local|localhost|0\.0\.0\.0|127\.0\.0\.1|\$\{?\w+\}?)["']?$/i;

/** A command as `up` may print it, and each part it leaves out because it may be a credential. */
export function withoutCredentials(command: string): { shown: string; hidden: string[] } {
  const hidden: string[] = [];
  const hide = (value: string): string => {
    const bare = value.replace(/^["'\\]+|["'\\]+$/g, '');
    hidden.push(bare);
    const password = /:\/\/[^\s"'@]*?:([^\s"']*)@/.exec(bare)?.[1];
    if (password !== undefined) hidden.push(password);
    return HIDDEN;
  };
  const shown = command
    .replace(ASSIGNED, (_whole, name: string, value: string) =>
      PLAIN.test(value) && !CREDENTIAL.test(name) ? `${name}=${value}` : `${name}=${hide(value)}`,
    )
    .replace(FLAGGED, (_whole, flag: string, sign: string, value: string) =>
      CREDENTIAL.test(flag) && value !== HIDDEN ? `${flag}${sign}${hide(value)}` : `${flag}${sign}${value}`,
    )
    .replace(SHORT_FLAGGED, (whole: string, flag: string, space: string, value: string) =>
      CLIENT.test(command) && !/^(?:\d{1,5}|…)$/.test(value) ? `${flag}${space}${hide(value)}` : whole,
    )
    .replace(HEADED, (_whole, name: string, value: string) => `${name}${value.startsWith(HIDDEN) ? value : hide(value)}`)
    .replace(/([a-z][\w+.-]*:\/\/)([^\s"']*)@/gi, (_whole, scheme: string, who: string) => {
      hide(`${scheme}${who}@`);
      return `${scheme}${HIDDEN}@`;
    })
    .replace(/([a-z][\w+.-]*:\/\/[^\s"'?]*)\?([^\s"']+)/gi, (_whole, url: string, query: string) => `${url}?${hide(query)}`)
    .replace(/[^\s"'/@:]+:([^\s"'/@]+)@/g, (_whole, password: string) => `${hide(password)}@`)
    .replace(TOKEN, token => hide(token));
  return { shown, hidden };
}

/** `text` with what `withoutCredentials` leaves out of these commands taken out of it too. */
export function scrubbed(text: string, commands: readonly string[]): string {
  const read = commands.map(command => ({ command, ...withoutCredentials(command) })).filter(c => c.shown !== c.command);
  const echoes = read.reduce((out, { command, shown }) => out.replaceAll(command, shown), text);
  const values = [...new Set(read.flatMap(c => c.hidden))].filter(v => v.length >= 6).sort((a, b) => b.length - a.length);
  return values.reduce((out, value) => out.replaceAll(value, HIDDEN), echoes);
}
