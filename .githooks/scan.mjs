import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const version = '8.30.1';
const [, , hook, messageFile] = process.argv;

function stop(reason) {
  console.error(`${hook}: ${reason} See CONTRIBUTING.md before retrying.`);
  process.exit(1);
}

// Never forward scanner output, Git errors or input containing a possible secret.
function run(command, args, input) {
  const result = spawnSync(command, args, { input, maxBuffer: 32 * 1024 * 1024 });
  if (result.error || result.signal || result.status === null) {
    stop(`Cannot run ${command}. Required: Gitleaks ${version}.`);
  }
  return result;
}

function git(...args) {
  const result = run('git', args);
  if (result.status !== 0) stop('Cannot verify outgoing history. Check the refs and fetch missing commits.');
  return result.stdout;
}

function scan(args, label, input) {
  const result = run('gitleaks', [
    ...args, '--redact=100', '--no-banner', '--no-color', '--log-level=error',
    '--report-format=json', '--report-path=-', '--exit-code=23',
  ], input);
  if (![0, 23].includes(result.status) || result.stderr.length) stop(`Incomplete scan: ${label}.`);
  const findings = JSON.parse(result.stdout.toString());
  if (!Array.isArray(findings)) stop('Invalid scan report.');
  for (const { RuleID, File, StartLine, Commit } of findings) {
    console.error(`${RuleID}: ${JSON.stringify(File || label)}:${StartLine} ${Commit || ''}`);
  }
  if (findings.length || result.status !== 0) stop('Possible secret detected.');
}

function scanRef(local, remote) {
  const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
  if (!oid.test(local) || !oid.test(remote)) stop('Invalid push input.');
  if (/^0+$/.test(local)) return; // deletion
  if (git('rev-parse', '--is-shallow-repository').toString().trim() !== 'false') {
    stop('Full history required.');
  }

  // A tag may point to another tag. Scan each annotation before peeling it.
  while (git('cat-file', '-t', local).toString().trim() === 'tag') {
    const tag = git('cat-file', 'tag', local);
    scan(['stdin'], 'annotated tag', tag);
    const target = /^object ([0-9a-f]+)\n/.exec(tag.toString())?.[1];
    if (!oid.test(target)) stop('Invalid tag target.');
    local = target;
  }
  const tip = git('rev-parse', '--verify', `${local}^{commit}`).toString().trim();
  const range = /^0+$/.test(remote) ? tip : `${remote}..${tip}`;
  const messages = git('log', '--format=%B', range, '--');
  scan(['git', `--log-opts=--root --full-history -m --no-renames ${range}`], 'outgoing commits');
  if (messages.length) scan(['stdin'], 'outgoing commit messages', messages);
}

try {
  const installed = run('gitleaks', ['version']);
  if (installed.status !== 0 || installed.stdout.toString().trim() !== version) {
    stop(`Required: Gitleaks ${version}.`);
  }
  if (hook === 'pre-commit') {
    scan(['git', '--pre-commit', '--staged'], 'index');
  } else if (hook === 'commit-msg') {
    scan(['stdin'], 'commit message', readFileSync(messageFile));
  } else if (hook === 'pre-push') {
    for (const line of readFileSync(0, 'utf8').split('\n')) {
      if (!line) continue;
      const fields = line.split(' ');
      if (fields.length !== 4) stop('Invalid push input.');
      scanRef(fields[1], fields[3]);
    }
  } else stop('Unknown hook.');
} catch {
  stop('Could not complete secret checks.');
}
