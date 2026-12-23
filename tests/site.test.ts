import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import { buildSite, pageMarkdown } from '../site/build/build.ts';
import { checkSite } from '../site/build/check.ts';
import { loadLanding, loadSections, SITE, type Landing } from '../site/build/content.ts';
import { checkFacts, undocumentedVariables } from '../site/build/facts.ts';
import { expandGenerated, referenceGaps } from '../site/build/reference.ts';
import { MAESTRO_RELEASE } from '../src/driver/release.ts';

function source(name: string): string {
  return fs.readFileSync(path.join(SITE, 'docs', `${name}.md`), 'utf8');
}

describe('the docs site', () => {
  let out: string;
  let pages: string[];

  before(() => {
    out = fs.mkdtempSync(path.join(os.tmpdir(), 'agentlane-site-'));
    pages = buildSite(out);
  });

  after(() => {
    fs.rmSync(out, { recursive: true, force: true });
  });

  test('builds with every link, anchor and asset in place and a title on every page', () => {
    assert.deepEqual(checkSite(out), []);
  });

  test('writes the landing page, the changelog and a page for each entry in docs.yaml', () => {
    const docs = loadSections().flatMap(s => s.pages.map(p => `docs/${p.slug}.html`));
    assert.deepEqual(pages.sort(), ['changelog.html', 'index.html', ...docs].sort());
  });

  test('offers the desktop and phone films with a poster and no automatic playback for reduced motion', () => {
    const home = fs.readFileSync(path.join(out, 'index.html'), 'utf8');
    assert.match(home, /<video controls muted loop playsinline preload="none" poster="assets\/marquee\.jpg"/);
    assert.ok(home.includes('<source media="(max-width: 600px)" src="assets/marquee-mobile.mp4"'));
    assert.ok(home.includes('<source src="assets/marquee.mp4"'));
    assert.ok(home.includes('(prefers-reduced-motion: reduce)'));
    assert.doesNotMatch(home, /<video[^>]*\bautoplay\b/);
    for (const file of ['marquee-mobile.jpg', 'marquee.jpg', 'marquee-mobile.mp4', 'marquee.mp4']) {
      assert.ok(fs.statSync(path.join(out, 'assets', file)).size > 0, file);
    }
  });

  test('marks one word of the headline and titles the home with the problem it solves', () => {
    const home = fs.readFileSync(path.join(out, 'index.html'), 'utf8');
    const landing = loadLanding();
    const [before, after] = landing.headline.replace(/\.$/, '').split(landing.marked.text);
    assert.ok(home.includes(`<h1 id="headline">${before ?? ''}<mark>${landing.marked.text}</mark>${after ?? ''}</h1>`));
    assert.ok(home.includes(`<title>${landing.title}: ${landing.problem}</title>`));
  });

  test('titles each docs page with its own name, then the name of the site', () => {
    const landing = loadLanding();
    for (const page of loadSections().flatMap(s => s.pages)) {
      const html = fs.readFileSync(path.join(out, 'docs', `${page.slug}.html`), 'utf8');
      assert.ok(html.includes(`<title>${page.title} | ${landing.title}</title>`), page.slug);
    }
  });

  test('gives a heading with an apostrophe an id without one', () => {
    const lanes = fs.readFileSync(path.join(out, 'docs', 'lanes.html'), 'utf8');
    assert.ok(lanes.includes('id="whats-in-a-lane"'));
    for (const page of pages) assert.ok(!fs.readFileSync(path.join(out, page), 'utf8').includes('-39-'), page);
  });

  test('names a page by its label in the sidebar, the pager and the docs list, and by its title in its h1 and <title>', () => {
    const pages = loadSections().flatMap(s => s.pages);
    const at = pages.findIndex(p => p.slug === 'neighbours');
    const page = pages[at];
    const previous = pages[at - 1];
    assert.ok(page && previous);
    assert.equal(page.label, 'The tools you already use');
    const own = fs.readFileSync(path.join(out, 'docs', 'neighbours.html'), 'utf8');
    assert.ok(own.includes(`aria-current="page"><span class="nav-num">${page.number}</span>${page.label}</a>`));
    assert.ok(own.includes(`<h1>${page.title}</h1>`));
    assert.ok(own.includes(`<title>${page.title} | `));
    const other = fs.readFileSync(path.join(out, 'docs', `${previous.slug}.html`), 'utf8');
    assert.ok(other.includes(`href="../docs/neighbours.html"><span class="nav-num">${page.number}</span>${page.label}</a>`));
    assert.ok(other.includes(`<span class="pager-title">${page.number} ${page.label}</span>`));
    assert.ok(!other.includes(page.title));
    const home = fs.readFileSync(path.join(out, 'index.html'), 'utf8');
    assert.ok(home.includes(`<span class="path-page-title">${page.label}</span>`));
    assert.ok(!home.includes(page.title));
  });

  test("carries the home's headline, sentence and cards into its Markdown copy and llms.txt", () => {
    const landing = loadLanding();
    for (const file of ['index.md', 'llms.txt']) {
      const text = fs.readFileSync(path.join(out, file), 'utf8');
      for (const line of [
        landing.headline,
        landing.sentence,
        ...landing.cards.map(c => `${c.title}](${c.href.replace(/\.html(?=#|$)/, '.md')}).** ${c.text}`),
      ])
        assert.ok(text.includes(line), `${file} lacks ${line}`);
    }
  });

  test('has no page left as an outline', () => {
    assert.deepEqual(
      loadSections()
        .flatMap(s => s.pages)
        .filter(p => p.outline)
        .map(p => p.slug),
      [],
    );
  });

  test('writes llms.txt with the summary and every page, grouped as the sidebar groups them', () => {
    const index = fs.readFileSync(path.join(out, 'llms.txt'), 'utf8');
    const sections = loadSections();
    assert.match(index, /^# agentlane\n\n> \S/);
    const headings = [...index.matchAll(/^## (.+)$/gm)].map(m => m[1]);
    assert.deepEqual(headings, [...sections.map(s => s.title), 'Optional']);
    const links = [...index.matchAll(/^- \[[^\]]+\]\(([^)]+)\): \S/gm)].map(m => m[1]);
    assert.deepEqual(links, [...sections.flatMap(s => s.pages.map(p => `docs/${p.slug}.md`)), 'changelog.md']);
  });

  test('writes llms-full.txt with every page in path order', () => {
    const full = fs.readFileSync(path.join(out, 'llms-full.txt'), 'utf8');
    const pages = loadSections().flatMap(s => s.pages);
    let at = -1;
    for (const page of pages) {
      const next = full.indexOf(pageMarkdown(page));
      assert.ok(next > at, `${page.slug} is missing or out of order`);
      at = next;
    }
  });

  test('names only commands, flags and variables this branch has', () => {
    const pages = loadSections().flatMap(s => s.pages);
    assert.deepEqual(checkFacts(pages.map(p => ({ file: p.slug, markdown: pageMarkdown(p) }))), []);
  });

  test('leaves no command, flag, tool, config section or variable out of the reference', () => {
    for (const page of ['cli', 'mcp', 'config'] as const) assert.deepEqual(referenceGaps(page, source(page)), [], page);
    assert.deepEqual(undocumentedVariables(source('environment')), []);
  });

  test('names the pinned Maestro zip where it tells you to download it by hand', () => {
    assert.ok(source('troubleshooting').includes(`--from ~/Downloads/${MAESTRO_RELEASE.asset}`));
  });

  test('stays small enough to publish as a preview', () => {
    const files = fs.readdirSync(out, { recursive: true, withFileTypes: true }).filter(e => e.isFile());
    assert.ok(files.length <= 200, `${String(files.length)} files`);
  });

  describe('the check', () => {
    let copy: string;

    before(() => {
      copy = fs.mkdtempSync(path.join(os.tmpdir(), 'agentlane-site-check-'));
      fs.cpSync(out, copy, { recursive: true });
    });

    after(() => {
      fs.rmSync(copy, { recursive: true, force: true });
    });

    function plant(file: string, edit: (html: string) => string): string[] {
      const target = path.join(copy, file);
      const original = fs.readFileSync(target, 'utf8');
      const before = checkSite(copy);
      fs.writeFileSync(target, edit(original));
      try {
        return checkSite(copy).filter(problem => !before.includes(problem));
      } finally {
        fs.writeFileSync(target, original);
      }
    }

    test('finds a broken internal link', () => {
      const problems = plant('docs/getting-started.html', html => html.replace('href="lanes.html"', 'href="lane.html"'));
      assert.deepEqual(problems, ["docs/getting-started.html: lane.html points at a file the site doesn't have"]);
    });

    test('finds a link to an anchor the target page lacks', () => {
      const problems = plant('index.html', html => html.replace(/href="changelog\.html#[^"]+"/, 'href="changelog.html#9-9-9"'));
      assert.deepEqual(problems, ["index.html: changelog.html#9-9-9 points at an id changelog.html doesn't have"]);
    });

    test('finds a missing asset', () => {
      fs.renameSync(path.join(copy, 'assets/marquee.jpg'), path.join(copy, 'hero.moved'));
      try {
        assert.ok(checkSite(copy).includes("index.html: assets/marquee.jpg points at a file the site doesn't have"));
      } finally {
        fs.renameSync(path.join(copy, 'hero.moved'), path.join(copy, 'assets/marquee.jpg'));
      }
    });

    test('finds a page without a title', () => {
      const problems = plant('changelog.html', html => html.replace(/<title>[^<]*<\/title>/, '<title></title>'));
      assert.deepEqual(problems, ['changelog.html: no <title>']);
    });

    test('finds a page without its Markdown copy, or without a link to it', () => {
      fs.renameSync(path.join(copy, 'docs/lanes.md'), path.join(copy, 'lanes.moved'));
      try {
        assert.ok(checkSite(copy).includes('docs/lanes.html: no Markdown copy at docs/lanes.md'));
      } finally {
        fs.renameSync(path.join(copy, 'lanes.moved'), path.join(copy, 'docs/lanes.md'));
      }
      const problems = plant('docs/lanes.html', html => html.replaceAll(' href="lanes.md"', ' href="getting-started.md"'));
      assert.deepEqual(problems, ['docs/lanes.html: no link to its Markdown copy']);
    });

    test('finds a page llms.txt leaves out, and a link in it that goes nowhere', () => {
      const problems = plant('llms.txt', text =>
        text.replace(/^- \[[^\]]+\]\(docs\/lanes\.md\).*\n/m, '').replace('(docs/setup.md)', '(docs/set-up.md)'),
      );
      assert.deepEqual(problems, [
        "llms.txt: docs/set-up.md points at a file the site doesn't have",
        "llms.txt: doesn't list docs/lanes.md",
        "llms.txt: doesn't list docs/setup.md",
      ]);
    });

    test('finds a request to another origin and a link that is not relative', () => {
      const problems = plant('index.html', html =>
        html
          .replace('href="assets/site.css"', 'href="https://cdn.example.com/site.css"')
          .replace('href="changelog.html"', 'href="/changelog.html"'),
      );
      assert.deepEqual(problems, [
        'index.html: loads https://cdn.example.com/site.css from another origin',
        'index.html: /changelog.html is not relative',
      ]);
    });
  });

  describe("the home's front matter", () => {
    let dir: string;

    before(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentlane-home-'));
    });

    after(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });

    function load(edit: (text: string) => string): () => Landing {
      const file = path.join(dir, 'index.md');
      fs.writeFileSync(file, edit(fs.readFileSync(path.join(SITE, 'index.md'), 'utf8')));
      return () => loadLanding(file);
    }

    test('rejects a marked word the headline lacks', () => {
      assert.throws(
        load(t => t.replace('marked: fighting', 'marked: racing')),
        /marked is "racing", which the headline before its full stop doesn't contain/,
      );
    });

    test('marks a whole word of the headline', () => {
      const landing = load(t => t.replace('marked: fighting', 'marked: coding'))();
      assert.deepEqual(landing.marked, {
        before: 'Stop your ',
        text: 'coding',
        after: ' agents fighting over ports, simulators and databases',
      });
    });

    test('rejects a marked word that is only part of a word in the headline', () => {
      assert.throws(
        load(t => t.replace('marked: fighting', 'marked: fight')),
        /marked is "fight", which the headline before its full stop doesn't contain/,
      );
      assert.throws(
        load(t =>
          t.replace('headline: Stop your coding', 'headline: Stop your cafe\u0301').replace('marked: fighting', 'marked: cafe'),
        ),
        /marked is "cafe", which the headline before its full stop doesn't contain/,
      );
      assert.throws(
        load(t =>
          t.replace('headline: Stop your coding', 'headline: Stop your foo_bar').replace('marked: fighting', 'marked: foo'),
        ),
        /marked is "foo", which the headline before its full stop doesn't contain/,
      );
    });

    test('names the file when the front matter is not a set of fields', () => {
      assert.throws(
        load(t => t.replace(/^---\n[\s\S]*?\n---\n/, '---\nhello\n---\n')),
        /index\.md: front matter needs fields/,
      );
      assert.throws(
        load(t => t.replace(/^---\n[\s\S]*?\n---\n/, '---\n\n---\n')),
        /index\.md: front matter needs fields/,
      );
    });

    test('names a key the build does not read', () => {
      assert.throws(
        load(t => t.replace('    primary: true', '    primay: true')),
        /index\.md: front matter has buttons\[0\]\.primay, which the build doesn't read/,
      );
      assert.throws(
        load(t => t.replace('headline:', 'headlin:')),
        /index\.md: front matter has headlin, which the build doesn't read/,
      );
    });

    test('rejects an install step with both a command and a prompt', () => {
      assert.throws(
        load(t => t.replace('    command: npx agentlane init\n', '    command: npx agentlane init\n    prompt: Set it up.\n')),
        /index\.md: front matter needs install\[1\] to have a command or a prompt, not both/,
      );
    });

    test("rejects a marked word that takes in the headline's full stop", () => {
      assert.throws(
        load(t => t.replace('marked: fighting', 'marked: databases.')),
        /marked is "databases\.", which the headline before its full stop doesn't contain/,
      );
    });

    test('names a list that is missing', () => {
      assert.throws(
        load(t => t.replace(/^buttons:\n(?: {2}.*\n)+/m, '')),
        /index\.md: front matter needs buttons, a list/,
      );
    });

    test('names a field that has the wrong shape', () => {
      assert.throws(
        load(t => t.replace(/^badge:\n(?: {2}.*\n)+/m, 'badge: Free and open source\n')),
        /index\.md: front matter needs badge, with fields under it/,
      );
    });

    test('names the card that is missing a field', () => {
      assert.throws(
        load(t => t.replace('    href: docs/lanes.html\n', '')),
        /index\.md: front matter needs cards\[1\]\.href/,
      );
    });

    test('rejects an icon icons.ts has no drawing for', () => {
      assert.throws(
        load(t => t.replace('icon: plug', 'icon: plugs')),
        /no icon called plugs/,
      );
    });

    test('rejects a link inside a card, which is a link already', () => {
      assert.throws(
        load(t => t.replace(/(cards:\n[^]*?\n {4}text:) .+/, '$1 Open [the evidence folder](docs/evidence.html).')),
        /the card ".+" is a link already/,
      );
    });
  });

  describe("a docs page's front matter", () => {
    let dir: string;

    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentlane-docs-'));
      fs.cpSync(path.join(SITE, 'docs.yaml'), path.join(dir, 'docs.yaml'));
      fs.cpSync(path.join(SITE, 'docs'), path.join(dir, 'docs'), { recursive: true });
    });

    afterEach(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });

    test('names a key the build does not read', () => {
      const file = path.join(dir, 'docs', 'services.md');
      fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/^summary:/m, 'summray:'));
      assert.throws(() => loadSections(dir), /services\.md: front matter has summray, which the build doesn't read/);
    });

    test('ends at the first --- line, so the body can hold a rule', () => {
      fs.writeFileSync(
        path.join(dir, 'docs', 'faq.md'),
        '---\ntitle: "FAQ"\nshort: "Short."\nsummary: "Summary."\n---\n\nAbove the rule.\n\n---\n\ntitle: below the rule\n',
      );
      const page = loadSections(dir)
        .flatMap(section => section.pages)
        .find(p => p.slug === 'faq');
      assert.equal(page?.title, 'FAQ');
      assert.equal(page.short, 'Short.');
      assert.equal(page.summary, 'Summary.');
      assert.equal(page.markdown, 'Above the rule.\n\n---\n\ntitle: below the rule\n');
    });

    test('names the file when the front matter is empty', () => {
      const file = path.join(dir, 'docs', 'faq.md');
      fs.writeFileSync(file, '---\n---\n\nA body.\n');
      assert.throws(() => loadSections(dir), /faq\.md: front matter needs fields/);
      fs.writeFileSync(file, '---\n---\n\nNote: the lane keeps its ports.\n\n---\n\nMore.\n');
      assert.throws(() => loadSections(dir), /faq\.md: front matter needs fields/);
    });

    test('does not take fields from the body when the front matter is empty', () => {
      fs.writeFileSync(
        path.join(dir, 'docs', 'faq.md'),
        '---\n---\n\ntitle: "FAQ"\nshort: "S."\nsummary: "S."\n\n---\n\nMore.\n',
      );
      assert.throws(() => loadSections(dir), /faq\.md: front matter needs fields/);
    });

    test('allows trailing spaces and tabs on the --- lines', () => {
      fs.writeFileSync(
        path.join(dir, 'docs', 'faq.md'),
        '--- \t\ntitle: "FAQ"\nshort: "Short."\nsummary: "Summary."\n---\t \n\nAbove the rule.\n\n---\n\nMore.\n',
      );
      const page = loadSections(dir)
        .flatMap(section => section.pages)
        .find(p => p.slug === 'faq');
      assert.equal(page?.title, 'FAQ');
      assert.equal(page.markdown, 'Above the rule.\n\n---\n\nMore.\n');
    });
  });

  describe('the reference checks', () => {
    test('find a command, a flag and a variable the CLI and the source lack', () => {
      const problems = checkFacts([
        {
          file: 'planted',
          markdown:
            'Run `npx agentlane deploy`, then:\n\n```sh\nnode_modules/.bin/agentlane up --fast\n```\n\n`AGENTLANE_SPEED` is set.',
        },
      ]);
      assert.deepEqual(problems, [
        'planted: agentlane up has no --fast flag',
        'planted: agentlane deploy is not a command in agentlane --help',
        'planted: AGENTLANE_SPEED is not a variable the source sets or reads',
      ]);
    });

    test('find a CLI group, an MCP tool and a config table the pages leave out', () => {
      assert.deepEqual(referenceGaps('cli', source('cli').replace('<!-- generated: cli bench -->', '')), [
        'the CLI group bench',
        'the command bench',
      ]);
      assert.deepEqual(referenceGaps('mcp', source('mcp').replace('<!-- generated: mcp run -->', '')), ['the MCP tool run']);
      assert.deepEqual(
        referenceGaps(
          'config',
          source('config').replace('## hygiene', '## Hygiene').replace('<!-- generated: config driver -->', ''),
        ),
        ['the config section hygiene', 'the config table driver'],
      );
    });

    test('write each command example in the help text as one code span, and stop it where the command ends', () => {
      const cli = expandGenerated(source('cli'));
      for (const example of [
        '`agentlane keep --for 2h --reason "the user is reviewing the checkout screen"`.',
        "`run <flow.yaml>`, `run --yaml '<yaml>'`, or `run -` (stdin).",
        '`bench compare <a.json> <b.json>`: the two runs',
        'as `up --platform` builds it',
      ]) {
        assert.ok(cli.includes(example), example);
      }
    });

    test('find a variable the environment page leaves out', () => {
      assert.deepEqual(undocumentedVariables(source('environment').replaceAll('AGENTLANE_MAESTRO', 'MAESTRO')), [
        'AGENTLANE_MAESTRO',
      ]);
    });
  });
});
