import type { DocPage, Landing, Release, Section } from './content.ts';
import { ICONS } from './icons.ts';
import { escapeHtml, renderInline } from './markdown.ts';

export const REPO_URL = 'https://github.com/north-star-hq/agentlane';

type Current = { kind: 'landing' } | { kind: 'changelog' } | { kind: 'doc'; slug: string };

interface Shell {
  root: string;
  title: string;
  description: string;
  current: Current;
  sections: Section[];
  body: string;
  markdown: string;
}

const THEME_SCRIPT = `(function () {
  var key = 'agentlane-theme', root = document.documentElement, order = ['system', 'light', 'dark'];
  function stored() { try { return localStorage.getItem(key); } catch (e) { return null; } }
  function store(value) { try { if (value === 'system') localStorage.removeItem(key); else localStorage.setItem(key, value); } catch (e) {} }
  var saved = stored();
  if (saved === 'light' || saved === 'dark') root.setAttribute('data-theme', saved);
  document.addEventListener('DOMContentLoaded', function () {
    var button = document.querySelector('.theme-toggle');
    if (!button) return;
    function label() {
      var theme = root.getAttribute('data-theme') || 'system';
      button.querySelector('span').textContent = theme.charAt(0).toUpperCase() + theme.slice(1);
    }
    button.hidden = false;
    label();
    button.addEventListener('click', function () {
      var current = root.getAttribute('data-theme') || 'system';
      var next = order[(order.indexOf(current) + 1) % order.length];
      if (next === 'system') root.removeAttribute('data-theme'); else root.setAttribute('data-theme', next);
      store(next);
      label();
    });
  });
})();`;

const NAV_SCRIPT = `(function () {
  var entry = window.performance && performance.getEntriesByType ? performance.getEntriesByType('navigation')[0] : null;
  if (!location.hash && !(entry && entry.type === 'back_forward')) window.scrollTo(0, 0);
  var sidebar = document.querySelector('.sidebar');
  var here = sidebar && sidebar.querySelector('[aria-current="page"]');
  if (here && here.offsetTop + here.offsetHeight > sidebar.clientHeight) sidebar.scrollTop = here.offsetTop - sidebar.clientHeight / 3;
  var links = Array.prototype.slice.call(document.querySelectorAll('.toc a'));
  if (!links.length) return;
  var headings = links.map(function (a) { return document.getElementById(a.getAttribute('href').slice(1)); });
  function mark() {
    var line = document.querySelector('.topbar').offsetHeight + 48;
    var at = 0;
    headings.forEach(function (h, i) { if (h && h.getBoundingClientRect().top <= line) at = i; });
    if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4) at = headings.length - 1;
    links.forEach(function (a, i) { if (i === at) a.setAttribute('aria-current', 'location'); else a.removeAttribute('aria-current'); });
  }
  window.addEventListener('scroll', mark, { passive: true });
  mark();
})();`;

function attr(text: string): string {
  return escapeHtml(text);
}

function themed(root: string, name: string, alt: string, width: number, height: number, cls: string): string {
  return [
    `<img class="${cls} only-light" src="${root}assets/${name}-light.svg" alt="${attr(alt)}" width="${String(width)}" height="${String(height)}">`,
    `<img class="${cls} only-dark" src="${root}assets/${name}-dark.svg" alt="${attr(alt)}" width="${String(width)}" height="${String(height)}" loading="lazy">`,
  ].join('');
}

function hero(root: string, alt: string): string {
  return `<video controls muted loop playsinline preload="none" poster="${root}assets/marquee.jpg" aria-label="${attr(alt)}">
    <source media="(max-width: 600px)" src="${root}assets/marquee-mobile.mp4" type="video/mp4">
    <source src="${root}assets/marquee.mp4" type="video/mp4">
    <a href="${root}assets/marquee.mp4">Watch the demo</a>
  </video>
  <script>(function () {
    var video = document.querySelector('#film video');
    var phone = matchMedia('(max-width: 600px)');
    var motion = matchMedia('(prefers-reduced-motion: reduce)');
    function poster() {
      video.poster = phone.matches ? '${root}assets/marquee-mobile.jpg' : '${root}assets/marquee.jpg';
    }
    function play() {
      if (motion.matches) video.pause();
      else video.play().catch(function () {});
    }
    poster();
    play();
    motion.addEventListener('change', play);
    phone.addEventListener('change', function () {
      var time = video.currentTime, resume = !video.paused;
      poster();
      video.load();
      video.currentTime = time;
      if (resume) play();
    });
  })();</script>`;
}

function docHref(root: string, slug: string): string {
  return `${root}docs/${slug}.html`;
}

function navList(root: string, current: Current, sections: Section[]): string {
  const here = (match: boolean) => (match ? ' aria-current="page"' : '');
  const groups = sections
    .map(section => {
      const items = section.pages
        .map(
          page =>
            `<li><a href="${docHref(root, page.slug)}"${here(current.kind === 'doc' && current.slug === page.slug)}><span class="nav-num">${page.number}</span>${escapeHtml(page.label)}</a></li>`,
        )
        .join('');
      return `<li class="nav-section"><p class="nav-title"><span class="nav-num">${section.number}</span>${escapeHtml(section.title)}</p><ol>${items}</ol></li>`;
    })
    .join('');
  return [
    `<ul class="nav-top"><li><a href="${root}index.html"${here(current.kind === 'landing')}>Overview</a></li></ul>`,
    `<ol class="nav-path">${groups}</ol>`,
    `<ul class="nav-top"><li><a href="${root}changelog.html"${here(current.kind === 'changelog')}>Changelog</a></li></ul>`,
  ].join('');
}

export function shell(page: Shell): string {
  const { root, current, sections } = page;
  const nav = navList(root, current, sections);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(page.title)}</title>
<meta name="description" content="${attr(page.description)}">
<link rel="icon" href="${root}assets/mark.svg" type="image/svg+xml">
<link rel="stylesheet" href="${root}assets/tokens.css">
<link rel="stylesheet" href="${root}assets/site.css">
<link rel="alternate" type="text/markdown" href="${page.markdown}">
<script>${THEME_SCRIPT}</script>
</head>
<body class="kind-${current.kind}">
<a class="skip" href="#main">Skip to the content</a>
<header class="topbar">
  <a class="brand" href="${root}index.html">${themed(root, 'lockup', 'agentlane', 557, 150, 'lockup')}</a>
  <nav class="topnav" aria-label="Site">
    <a href="${docHref(root, 'getting-started')}">Docs</a>
    <a href="${root}changelog.html">Changelog</a>
    <a href="${REPO_URL}">GitHub</a>
  </nav>
  <button type="button" class="theme-toggle" hidden aria-label="Colour theme"><svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M8 1.75a6.25 6.25 0 0 1 0 12.5z" fill="currentColor"/></svg><span>System</span></button>
</header>
<details class="menu">
  <summary>Pages</summary>
  <nav aria-label="Docs">${nav}</nav>
</details>
<div class="frame">
  <aside class="sidebar"><nav aria-label="Docs">${nav}</nav></aside>
  <main id="main">
${page.body}
  </main>
</div>
<footer class="footer">
  <p>agentlane is MIT licensed. Made by North Star.</p>
  <p><a href="${REPO_URL}">Source on GitHub</a> <a href="${root}changelog.html">Changelog</a> <a href="${page.markdown}">This page in Markdown</a> <a href="${root}llms.txt">llms.txt</a></p>
</footer>
<script>${NAV_SCRIPT}</script>
</body>
</html>
`;
}

function headline({ marked }: Landing): string {
  return `${escapeHtml(marked.before)}<mark>${escapeHtml(marked.text)}</mark>${escapeHtml(marked.after)}`;
}

export function landingBody(root: string, landing: Landing, sections: Section[], releases: Release[]): string {
  const steps = landing.install
    .map((step, i) => {
      const what = step.command
        ? `<pre class="cmd" tabindex="0"><code>${escapeHtml(step.command)}</code></pre>`
        : `<p class="prompt">${escapeHtml(step.prompt ?? '')}</p>`;
      return `<li><p class="step-label"><span class="step-num">${String(i + 1)}</span>${escapeHtml(step.label)}</p>${what}</li>`;
    })
    .join('');
  const agents = landing.agents.map(a => `<li>${escapeHtml(a)}</li>`).join('');
  const buttons = landing.buttons
    .map(
      b =>
        `<a class="btn${b.primary ? ' btn-primary' : ''}" href="${attr(b.href)}">${b.icon ? (ICONS[b.icon] ?? '') : ''}${escapeHtml(b.label)}</a>`,
    )
    .join('');
  const cards = landing.cards
    .map(
      c =>
        `<li><a href="${attr(c.href)}"><span class="card-icon">${ICONS[c.icon] ?? ''}</span><span class="card-title">${escapeHtml(c.title)}</span><span class="card-text">${renderInline(c.text)}</span></a></li>`,
    )
    .join('');
  const about = landing.about.paragraphs.map(p => `<p>${renderInline(p)}</p>`).join('');
  const comparisons = landing.speed.map(s => `<span>${renderInline(s.comparison)}</span>`).join('');
  const stats = landing.speed.map(s => `<div><dt>${escapeHtml(s.value)}</dt><dd>${escapeHtml(s.label)}</dd></div>`).join('');
  const path = sections
    .map(section => {
      const pages = section.pages
        .map(
          page =>
            `<li><a href="${docHref(root, page.slug)}"><span class="path-page-num">${page.number}</span><span class="path-page-title">${escapeHtml(page.label)}</span><span class="path-page-short">${renderInline(page.short)}</span></a></li>`,
        )
        .join('');
      return `<li class="path-section"><h3><span class="path-num">${section.number}</span>${escapeHtml(section.title)}</h3><ol>${pages}</ol></li>`;
    })
    .join('');
  const recent = releases
    .filter(r => r.version !== 'Unreleased')
    .slice(0, 2)
    .map(
      r =>
        `<li><a href="${root}changelog.html#${r.id}"><span class="recent-version">${escapeHtml(r.version)}</span><span class="recent-lead">${escapeHtml(r.lead)}</span></a></li>`,
    )
    .join('');
  return `<div class="landing">
<section class="intro" aria-labelledby="headline">
  <div class="intro-text"><a class="pill" href="${attr(landing.badge.href)}"><span class="pill-dot"></span>${escapeHtml(landing.badge.text)}</a><h1 id="headline">${headline(landing)}</h1><p class="pitch">${renderInline(landing.sentence)}</p></div>
  <div class="figure-line"><a href="${docHref(root, 'speed')}#how-these-were-measured">${comparisons}</a></div>
  <figure class="hero" id="film">
    ${hero(root, landing.heroAlt)}
    <figcaption>The browser saves <em>Neon Vale</em>. Android opens the same film and still offers to add it. Each lane has its own database.<small>Three CLI sessions on one Mac. We shortened waits and added illustrative agent names.</small></figcaption>
  </figure>
  <div class="setup">
    <section class="install" aria-labelledby="install-title">
      <h2 id="install-title">Set up agentlane</h2>
      <ol class="steps">${steps}</ol>
      <p class="install-more"><a href="${docHref(root, 'install')}">Instructions for your agent</a></p>
    </section>
    <div class="ctas">${buttons}</div>
  </div>
  <div class="works-with"><p>Works with</p><ul>${agents}</ul></div>
</section>
<section class="cards" aria-label="What each agent gets"><ul class="card-grid">${cards}</ul></section><section class="about" aria-labelledby="about-title"><h2 id="about-title">${escapeHtml(landing.about.title)}</h2>${about}</section>
<section class="speed-strip" aria-labelledby="speed-title">
  <div class="path-head"><h2 id="speed-title">What we measured</h2><p><a href="${docHref(root, 'speed')}#how-these-were-measured">How we measured</a></p></div>
  <dl class="stats">${stats}</dl>
</section>
<section class="path" aria-labelledby="path-title">
  <div class="path-head"><h2 id="path-title">Explore the docs</h2></div>
  <ol class="path-sections">${path}</ol>
</section>
<section class="recent" aria-labelledby="recent-title">
  <div class="path-head"><h2 id="recent-title">Recent releases</h2><p><a href="${root}changelog.html">Every release</a></p></div>
  <ol class="recent-list">${recent}</ol>
</section>
</div>`;
}

function pager(root: string, previous: DocPage | undefined, next: DocPage | undefined): string {
  const card = (page: DocPage | undefined, label: string, cls: string) =>
    page
      ? `<a class="pager-${cls}" href="${docHref(root, page.slug)}"><span class="pager-label">${label}</span><span class="pager-title">${page.number} ${escapeHtml(page.label)}</span></a>`
      : '<span></span>';
  return `<nav class="pager" aria-label="Previous and next page">${card(previous, 'Previous', 'prev')}${card(next, 'Next', 'next')}</nav>`;
}

export function docBody(root: string, page: DocPage, previous: DocPage | undefined, next: DocPage | undefined): string {
  const toc = page.headings
    .filter(h => h.depth === 2)
    .map(h => `<li><a href="#${h.id}">${h.text.replace(/<[^>]*>/g, '')}</a></li>`)
    .join('');
  const note = page.outline
    ? '<p class="outline-note">This page is an outline. The headings are in place and the text is still to be written.</p>'
    : '';
  return `<article class="doc">
<header class="doc-head">
  <p class="doc-pos"><span class="doc-num">${page.number}</span>${escapeHtml(page.section)}<a class="doc-md" href="${page.slug}.md">Markdown</a></p>
  <h1>${escapeHtml(page.title)}</h1>
  <p class="lead">${renderInline(page.summary)}</p>
  ${note}
</header>
<div class="doc-grid">
  <div class="doc-main">
  <div class="prose">
${page.html}
  </div>
  ${pager(root, previous, next)}
  </div>
  <aside class="toc-col">${toc ? `<nav class="toc" aria-label="On this page"><p>On this page</p><ol>${toc}</ol></nav>` : ''}</aside>
</div>
</article>`;
}

export function changelogBody(releases: Release[]): string {
  const entries = releases
    .map(
      r => `<section class="release" aria-labelledby="${r.id}">
  <h2 class="release-version" id="${r.id}">${escapeHtml(r.version)}</h2>
  <div class="prose">
${r.html}
  </div>
</section>`,
    )
    .join('\n');
  return `<article class="changelog">
<header class="doc-head">
  <h1>Changelog</h1>
  <p class="lead">What changed in each release of agentlane, newest first.</p>
</header>
${entries}
</article>`;
}
