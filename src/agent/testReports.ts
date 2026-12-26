import * as fs from 'fs/promises';
import * as path from 'path';

/**
 * JUnit XML test reports (Gradle, Maven Surefire/Failsafe, Android instrumented tests, pytest --junitxml,
 * jest-junit, Playwright's junit reporter, ...). After a command that looks like a test run, the reports it
 * wrote are summarized for the model: which tests failed, with their messages and where. Gradle and Maven
 * print little more than "There were failing tests. See the report at ..." on their own.
 */

export interface TestCase {
  suite: string;
  classname?: string;
  name: string;
  status: 'passed' | 'failed' | 'error' | 'skipped';
  message?: string;
  details?: string;
}

export interface TestReport {
  file: string;
  cases: TestCase[];
}

/** Commands that may run tests, after which reports are looked for (only files written by the command count). */
export function looksLikeTestCommand(command: string): boolean {
  return (
    /\b(tests?|check|verify|connected\w*|androidTest|playwright|pytest|jest|vitest|mocha|karma|cypress|junit|surefire|failsafe|ctest|tox|nox|phpunit|rspec)\b/i.test(command) ||
    /\b(gradlew?|mvnw?)(\.bat|\.cmd)?\b/i.test(command)
  );
}

/** Folders never searched: dependencies, tool state, and the parts of build folders that hold no reports. */
const SKIP = new Set(['node_modules', '.git', '.hg', '.svn', '.gradle', '.idea', '.venv', 'venv', '__pycache__', '.next', '.nuxt', '.cache', '.vscode-test']);
const SKIP_IN_BUILD = new Set(['intermediates', 'generated', 'classes', 'tmp', 'kotlin', 'dependency-cache', 'libs', 'apk', 'bundle']);

/**
 * JUnit XML reports under `root` written at or after `since` (ms). The search stops after `maxEntries`
 * folder entries or `budgetMs`, whichever comes first.
 */
export async function findReports(root: string, since: number, opts: { maxEntries?: number; budgetMs?: number; maxFiles?: number } = {}): Promise<string[]> {
  const maxEntries = opts.maxEntries ?? 50_000;
  const deadline = Date.now() + (opts.budgetMs ?? 2_000);
  const maxFiles = opts.maxFiles ?? 300;
  const found: string[] = [];
  const queue: Array<{ dir: string; depth: number; inBuild: boolean }> = [{ dir: root, depth: 0, inBuild: false }];
  let entries = 0;
  while (queue.length && entries < maxEntries && Date.now() < deadline && found.length < maxFiles) {
    const { dir, depth, inBuild } = queue.shift()!;
    let list: import('fs').Dirent[];
    try {
      list = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of list) {
      entries++;
      const full = path.join(dir, d.name);
      if (d.isDirectory()) {
        if (SKIP.has(d.name) || depth >= 9 || (inBuild && SKIP_IN_BUILD.has(d.name))) continue;
        queue.push({ dir: full, depth: depth + 1, inBuild: inBuild || d.name === 'build' || d.name === 'target' || d.name === 'out' });
      } else if (d.isFile() && /\.xml$/i.test(d.name)) {
        // Reports live in folders or files named after tests, reports or results.
        if (!/test|report|junit|result|surefire|failsafe/i.test(path.relative(root, full))) continue;
        try {
          const st = await fs.stat(full);
          if (st.mtimeMs < since || st.size > 20 * 1024 * 1024) continue;
          const fh = await fs.open(full, 'r');
          const head = Buffer.alloc(4096);
          const { bytesRead } = await fh.read(head, 0, head.length, 0);
          await fh.close();
          if (/<testsuites?[\s>]/.test(head.toString('utf8', 0, bytesRead))) found.push(full);
        } catch {
          // Gone or unreadable.
        }
        if (found.length >= maxFiles) break;
      }
    }
  }
  return found.sort();
}

/** The test cases of a JUnit XML report (lenient: a regular expression reading, not a full XML parser). */
export function parseJUnit(xml: string, file: string): TestReport {
  const text = xml.replace(/<!--[\s\S]*?-->/g, '');
  const suites: Array<{ at: number; name: string }> = [];
  for (const m of text.matchAll(/<testsuite\b([^>]*)>/g)) suites.push({ at: m.index ?? 0, name: attr(m[1], 'name') ?? '' });
  const cases: TestCase[] = [];
  for (const m of text.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const at = m.index ?? 0;
    const suite = [...suites].reverse().find((s) => s.at < at)?.name ?? '';
    const attrs = m[1];
    const body = m[2] ?? '';
    const problem = /<(failure|error)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/.exec(body);
    const c: TestCase = { suite, classname: attr(attrs, 'classname'), name: attr(attrs, 'name') ?? '(unnamed)', status: 'passed' };
    if (problem) {
      c.status = problem[1] === 'error' ? 'error' : 'failed';
      const type = attr(problem[2], 'type');
      c.message = attr(problem[2], 'message') ?? type;
      c.details = problem[3] ? decode(problem[3]).trim() : undefined;
    } else if (/<skipped\b/.test(body)) {
      c.status = 'skipped';
    }
    cases.push(c);
  }
  return { file, cases };
}

function attr(attrs: string, name: string): string | undefined {
  const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(attrs);
  return m ? decode(m[1] ?? m[2] ?? '') : undefined;
}

function decode(s: string): string {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-f]+);/gi, (_m, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_m, d: string) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** Stack frames of test frameworks and runtimes: left out, so the lines that point at the project's code remain. */
const FRAMEWORK_FRAME =
  /^\s*at\s+(?:org\.junit|junit\.|java\.|javax\.|jdk\.|sun\.|kotlin\.|kotlinx\.coroutines|org\.gradle|worker\.org\.gradle|androidx\.test\.(?:internal|runner)|android\.app\.Instrumentation|org\.opentest4j|org\.assertj|org\.hamcrest|com\.android\.internal|dalvik\.|org\.apache\.maven|org\.testng|.*node_modules|node:|internal\/|process\.processTicksAndRejections)/;

/** A short summary of the reports for the model, or '' when there are none. */
export function summarizeReports(reports: TestReport[], root: string, maxChars = 3000): string {
  const cases = reports.flatMap((r) => r.cases);
  if (!cases.length) return '';
  const failed = cases.filter((c) => c.status === 'failed' || c.status === 'error');
  const skipped = cases.filter((c) => c.status === 'skipped').length;
  const dirs = [...new Set(reports.map((r) => path.relative(root, path.dirname(r.file)).split(path.sep).join('/') || '.'))];
  const where = `${reports.length} file${reports.length === 1 ? '' : 's'} in ${dirs.slice(0, 3).join(', ')}${dirs.length > 3 ? ` and ${dirs.length - 3} more folders` : ''}`;
  const head = `Test reports written by this command (${where}): ${cases.length} test${cases.length === 1 ? '' : 's'}`;
  if (!failed.length) return `${head}, all passed${skipped ? ` (${skipped} skipped)` : ''}.`;
  const lines = [`${head}, ${failed.length} failed${skipped ? `, ${skipped} skipped` : ''}.`, 'Failed:'];
  let size = lines.join('\n').length;
  let shown = 0;
  for (const c of failed) {
    const who = `${(c.classname ?? c.suite).split('.').pop() || c.suite || 'test'} > ${c.name}`;
    const detailLines = (c.details ?? '').split(/\r?\n/);
    const message = (c.message ?? detailLines[0] ?? '').replace(/\s+/g, ' ').trim();
    const frames = detailLines.filter((l) => /^\s*at\s/.test(l) && !FRAMEWORK_FRAME.test(l)).slice(0, 3);
    const entry = [`- ${who}${c.status === 'error' ? ' (error)' : ''}: ${clip(message || 'no message', 300)}`, ...frames.map((f) => `    ${clip(f.trim(), 200)}`)].join('\n');
    if (size + entry.length + 1 > maxChars) break;
    lines.push(entry);
    size += entry.length + 1;
    shown++;
  }
  if (shown < failed.length) lines.push(`… and ${failed.length - shown} more failed test${failed.length - shown === 1 ? '' : 's'} (read the reports for all of them).`);
  return lines.join('\n');
}

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** The summary of the reports a command wrote (started at `since`), or '' when it wrote none. */
export async function testReportNote(root: string, since: number): Promise<string> {
  const files = await findReports(root, since);
  if (!files.length) return '';
  const reports: TestReport[] = [];
  for (const f of files) {
    try {
      reports.push(parseJUnit(await fs.readFile(f, 'utf8'), f));
    } catch {
      // Unreadable: left out.
    }
  }
  return summarizeReports(reports, root);
}
