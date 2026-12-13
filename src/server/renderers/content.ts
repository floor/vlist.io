// src/server/renderers/content.ts
// Server-side renderer for docs and tutorials pages.
// Unified server-side renderer for markdown content (docs + tutorials).
// Assembles shell template + sidebar + parsed markdown into full HTML pages.

import { readFileSync, existsSync } from "fs";
import { join, resolve } from "path";
import { Marked, Renderer, type Tokens } from "marked";
import {
  render as renderEta,
  loadNavigation as loadHeaderNavigation,
} from "../config/eta";
import { replaceSizePlaceholders } from "../size-data";
import { SITE, IS_PROD } from "./config";
import { stampAssets } from "../config/assets";
import {
  loadShell as loadShellBase,
  loadNavigation as loadNavigationBase,
  getValidSlugs as getValidSlugsBase,
  clearAllCaches,
  type BaseNavGroup,
} from "./base";
import { htmlHeaders } from "../cache";
import {
  buildVersionSwitcher,
  canonicalPath,
  versionFromPath,
  type DocSection,
  type SlugSets,
} from "../versions";

// =============================================================================
// Types
// =============================================================================

export interface NavItem {
  slug: string;
  name: string;
  desc: string;
  depth?: number;
}

export interface NavGroup {
  label: string;
  items: NavItem[];
}

export interface OverviewCard {
  slug: string;
  name: string;
  desc: string;
}

export interface OverviewSection {
  label: string;
  cards: OverviewCard[];
}

export interface ContentConfig {
  /** Content directory path (e.g., "./docs" or "./tutorials") */
  contentDir: string;
  /** URL prefix (e.g., "/docs" or "/tutorials") */
  urlPrefix: string;
  /** Section name shown in the header breadcrumb (e.g., "Docs" or "Tutorials") */
  sectionName: string;
  /** Title suffix for individual pages (e.g., "VList docs" or "VList Tutorials") */
  titleSuffix: string;
  /** Default page title (e.g., "VList — Docs" or "VList Tutorials") */
  defaultTitle: string;
  /** Default description for overview page */
  defaultDescription: string;
  /** Overview page title */
  overviewTitle: string;
  /** Overview page tagline */
  overviewTagline: string;
  /** Optional: Use separate overview sections (for curated grids) */
  overviewSectionsPath?: string;
}

interface TocItem {
  text: string;
  slug: string;
  depth: number;
}

// =============================================================================
// Frontmatter
// =============================================================================

interface Frontmatter {
  created?: string;
  updated?: string;
  status?: string;
  description?: string;
}

function parseFrontmatter(source: string): Frontmatter {
  const match = source.match(/^---\n([\s\S]*?)\n---\n/);
  if (!match) return {};
  const meta: Frontmatter = {};
  for (const line of match[1].split("\n")) {
    const [key, ...rest] = line.split(":");
    const value = rest.join(":").trim();
    if (key.trim() === "created") meta.created = value;
    if (key.trim() === "updated") meta.updated = value;
    if (key.trim() === "status") meta.status = value;
    if (key.trim() === "description") meta.description = value;
  }
  return meta;
}

/** Strip inline markdown to plain, attribute/JSON-safe text. */
function stripInlineMarkdown(s: string): string {
  return s
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "") // images
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1") // links → label
    .replace(/`([^`]+)`/g, "$1") // inline code
    .replace(/[*_~]+/g, "") // emphasis / strikethrough markers
    .replace(/["<>\\]/g, "") // chars that break HTML attrs / JSON-LD strings
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Derive a meta description from the first prose paragraph of a markdown body
 * (frontmatter already stripped). Skips headings, rules, lists, tables,
 * blockquotes, code fences, and leading bold "**Key:** value" metadata lines
 * (e.g. RFC header blocks). Truncates to ~160 chars on a word boundary.
 * Returns "" when no prose is found, so callers can fall back.
 */
function extractDescription(md: string): string {
  const paragraphs: string[] = [];
  let buf: string[] = [];
  let inFence = false;
  const flush = (): void => {
    if (buf.length) paragraphs.push(buf.join(" "));
    buf = [];
  };
  for (const raw of md.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("```")) {
      inFence = !inFence;
      flush();
      continue;
    }
    if (inFence) continue;
    if (line === "") {
      flush();
      continue;
    }
    // headings, horizontal rules, blockquotes, tables, list items
    if (/^(#{1,6}\s|[-*]{3,}$|>|\||[-*+]\s|\d+\.\s)/.test(line)) {
      flush();
      continue;
    }
    // skip a leading "**Status:** ..." style metadata line (RFC header block)
    if (buf.length === 0 && /^\*\*[^*]+:\*\*/.test(line)) continue;
    buf.push(line);
  }
  flush();

  const first =
    paragraphs.find((p) => stripInlineMarkdown(p).length >= 40) ??
    paragraphs[0] ??
    "";
  let text = stripInlineMarkdown(first);
  if (text.length > 160) {
    text = text.slice(0, 157).replace(/\s+\S*$/, "") + "…";
  }
  return text;
}

function formatDate(iso: string): string {
  const d = new Date(iso + "T00:00:00");
  return d.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

const statusConfig: Record<string, { label: string; className: string }> = {
  draft: { label: "Draft", className: "meta__badge--draft" },
  review: { label: "In Review", className: "meta__badge--review" },
  published: { label: "Published", className: "meta__badge--published" },
};

function buildFrontmatterHtml(fm: Frontmatter): string {
  if (!fm.created && !fm.updated && !fm.status) return "";
  const parts: string[] = [];
  if (fm.status) {
    const cfg = statusConfig[fm.status] || {
      label: fm.status,
      className: "meta__badge--draft",
    };
    parts.push(`<span class="meta__badge ${cfg.className}">${cfg.label}</span>`);
  }
  if (fm.updated) {
    parts.push(
      `<span class="meta__item">Updated ${formatDate(fm.updated)}</span>`
    );
  } else if (fm.created) {
    parts.push(
      `<span class="meta__item">Created ${formatDate(fm.created)}</span>`
    );
  }
  return `<div class="meta">${parts.join("")}</div>`;
}

// =============================================================================
// Content Renderer Factory
// =============================================================================

export function createContentRenderer(config: ContentConfig) {
  const {
    contentDir,
    urlPrefix,
    sectionName,
    titleSuffix,
    defaultTitle,
    defaultDescription,
    overviewTitle,
    overviewTagline,
    overviewSectionsPath,
  } = config;

  const CONTENT_DIR = resolve(contentDir);
  const SHELL_PATH = resolve("./src/server/shells/base.html");
  const NAV_PATH = join(CONTENT_DIR, "navigation.json");
  const SLUGS_PATH = join(CONTENT_DIR, "slugs.json");
  const OVERVIEW_PATH = overviewSectionsPath
    ? join(CONTENT_DIR, overviewSectionsPath)
    : null;

  // Cache
  let overviewCache: OverviewSection[] | null = null;
  const pageCache = new Map<string, string>();

  // ===========================================================================
  // Loaders
  // ===========================================================================

  function loadShell(): string {
    return loadShellBase(SHELL_PATH);
  }

  function loadNavigation(): NavGroup[] {
    return loadNavigationBase<NavGroup[]>(NAV_PATH);
  }

  function loadOverviewSections(): OverviewSection[] {
    if (!overviewCache) {
      if (OVERVIEW_PATH && existsSync(OVERVIEW_PATH)) {
        const raw = readFileSync(OVERVIEW_PATH, "utf-8");
        overviewCache = JSON.parse(raw) as OverviewSection[];
      } else {
        // Use navigation groups as overview sections
        overviewCache = loadNavigation()
          .filter((group) => group.label)
          .map((group) => ({
            label: group.label,
            cards: group.items.map((item) => ({
              slug: item.slug,
              name: item.name,
              desc: item.desc,
            })),
          }));
      }
    }
    return overviewCache;
  }

  function getValidSlugs(): Set<string> {
    const slugs = getValidSlugsBase(loadNavigation() as BaseNavGroup[]);
    if (existsSync(SLUGS_PATH)) {
      const extra = JSON.parse(readFileSync(SLUGS_PATH, "utf-8")) as string[];
      for (const s of extra) slugs.add(s);
    }
    return slugs;
  }

  function clearCache(): void {
    clearAllCaches();
    overviewCache = null;
    pageCache.clear();
  }

  // ===========================================================================
  // Table of Contents
  // ===========================================================================

  /**
   * Post-process parsed HTML to disambiguate duplicate H3 headings.
   * When multiple H3s share the same text (e.g. "Install" under React, Vue, Svelte),
   * append the parent H2 text to both the visible heading and the slug.
   */
  function disambiguateHeadings(html: string): string {
    // Collect all H2 and H3 headings in order
    const headingRegex =
      /<h([23])\s+id="([^"]+)">(.*?)\s*<a class="anchor" href="#[^"]*">#<\/a><\/h\1>\n?/g;

    interface HeadingInfo {
      fullMatch: string;
      depth: number;
      slug: string;
      text: string; // raw text (HTML tags stripped)
      richText: string; // original inline HTML
      parentH2Text: string | null;
    }

    const headings: HeadingInfo[] = [];
    let currentH2Text: string | null = null;
    let match: RegExpExecArray | null;

    while ((match = headingRegex.exec(html)) !== null) {
      const depth = Number(match[1]);
      const slug = match[2];
      const richText = match[3];
      const text = richText.replace(/<[^>]*>/g, "").trim();

      if (depth === 2) {
        currentH2Text = text;
        headings.push({
          fullMatch: match[0],
          depth,
          slug,
          text,
          richText,
          parentH2Text: null,
        });
      } else {
        headings.push({
          fullMatch: match[0],
          depth,
          slug,
          text,
          richText,
          parentH2Text: currentH2Text,
        });
      }
    }

    // Find H3 texts that appear more than once
    const h3Texts = headings.filter((h) => h.depth === 3);
    const textCounts = new Map<string, number>();
    for (const h of h3Texts) {
      textCounts.set(h.text, (textCounts.get(h.text) || 0) + 1);
    }

    // Replace duplicates: append parent H2 context
    let result = html;
    for (const h of headings) {
      if (h.depth !== 3 || !h.parentH2Text) continue;
      if ((textCounts.get(h.text) || 0) <= 1) continue;

      // Build new slug: "original-slug-parenttext"
      const parentSlug = h.parentH2Text
        .toLowerCase()
        .replace(/[^\w\s-]/g, "")
        .replace(/\s+/g, "-")
        .replace(/-+/g, "-")
        .trim();
      const newSlug = `${h.slug}-${parentSlug}`;
      const newText = `${h.richText} <span class="toc-context">${h.parentH2Text}</span>`;

      const newHeading = `<h3 id="${newSlug}">${newText} <a class="anchor" href="#${newSlug}">#</a></h3>\n`;
      result = result.replace(h.fullMatch, newHeading);
    }

    return result;
  }

  function extractToc(html: string): TocItem[] {
    const toc: TocItem[] = [];
    const headingRegex =
      /<h([23])[^>]*id="([^"]+)"[^>]*>(.*?)<a class="anchor"[^>]*>.*?<\/a><\/h\1>/g;

    let match;
    while ((match = headingRegex.exec(html)) !== null) {
      const depth = Number(match[1]) as 2 | 3;
      const slug = match[2];
      const htmlText = match[3];
      // Strip HTML tags but preserve toc-context spans for disambiguation styling
      const text = htmlText
        .replace(/<(?!span class="toc-context"|\/span)[^>]*>/g, "")
        .trim();
      toc.push({ text, slug, depth });
    }

    return toc;
  }

  function buildToc(tocItems: TocItem[], maxDepth: number = 1): string {
    if (tocItems.length === 0) return "";
    const items = maxDepth === 1 ? tocItems.filter((t) => t.depth === 2) : tocItems;

    const lines: string[] = [];
    lines.push(`<nav class="toc">`);
    lines.push(`  <div class="toc__title">On this page</div>`);
    lines.push(`  <ul class="toc__list">`);

    for (let i = 0; i < items.length; i++) {
      const item = items[i];

      if (item.depth === 3) {
        lines.push(`    <li class="toc__item toc__item--sub">`);
        lines.push(
          `      <a href="#${item.slug}" class="toc__link toc__link--sub">${item.text}</a>`,
        );
        lines.push(`    </li>`);
      } else {
        const hasChildren =
          i + 1 < items.length && items[i + 1].depth === 3;

        if (hasChildren) {
          lines.push(`    <li class="toc__item toc__item--parent">`);
          lines.push(
            `      <a href="#${item.slug}" class="toc__link">${item.text}</a>`,
          );
          lines.push(`      <ul class="toc__sublist">`);

          let j = i + 1;
          while (j < items.length && items[j].depth === 3) {
            const sub = items[j];
            lines.push(`        <li class="toc__item toc__item--sub">`);
            lines.push(
              `          <a href="#${sub.slug}" class="toc__link toc__link--sub">${sub.text}</a>`,
            );
            lines.push(`        </li>`);
            j++;
          }

          lines.push(`      </ul>`);
          lines.push(`    </li>`);

          i = j - 1;
        } else {
          lines.push(`    <li class="toc__item">`);
          lines.push(
            `      <a href="#${item.slug}" class="toc__link">${item.text}</a>`,
          );
          lines.push(`    </li>`);
        }
      }
    }

    lines.push(`  </ul>`);
    lines.push(`</nav>`);

    return lines.join("\n");
  }

  // ===========================================================================
  // Markdown Parser
  // ===========================================================================

  function createMarkedInstance(currentSlug: string | null) {
    const marked = new Marked({
      gfm: true,
      breaks: false,
    });

    // Get current document directory for relative link resolution
    const currentDir = currentSlug
      ? currentSlug.split("/").slice(0, -1).join("/")
      : "";

    let lastHeading = "";

    // Custom renderer — heading anchors + link rewriting + accessible table wrapper
    const renderer = {
      heading({ text, depth }: Tokens.Heading): string {
        // Extract raw text for slug (strip HTML tags from the rendered inline text)
        const raw = text.replace(/<[^>]*>/g, "");
        lastHeading = raw.trim();
        const slug = raw
          .toLowerCase()
          .replace(/[^\w\s-]/g, "")
          .replace(/\s+/g, "-")
          .replace(/-+/g, "-")
          .trim();
        return `<h${depth} id="${slug}">${text} <a class="anchor" href="#${slug}">#</a></h${depth}>\n`;
      },

      table(token: Tokens.Table): string {
        const tableHtml = Renderer.prototype.table.call(this, token);
        const name = (lastHeading || "Table").replace(/"/g, "&quot;");
        return `<div class="table-wrapper" tabindex="0" role="region" aria-label="${name}">\n${tableHtml}</div>\n`;
      },

      link({ href, title, text }: Tokens.Link): string {
        if (href) {
          // Handle relative links: ./file.md or ../dir/file.md
          const relativeMatch = href.match(/^(\.\.?\/)(.+?)\.md(#.*)?$/);
          if (relativeMatch) {
            const prefix = relativeMatch[1]; // "./" or "../"
            const path = relativeMatch[2]; // "file" or "dir/file"
            const hash = relativeMatch[3] || ""; // "#section" or ""

            let resolvedPath: string;
            if (prefix === "./") {
              // Same directory: ./file.md
              resolvedPath = currentDir ? `${currentDir}/${path}` : path;
            } else {
              // Parent directory: ../file.md
              const parts = currentDir.split("/").filter(Boolean);
              parts.pop(); // Remove last segment (go up one level)
              resolvedPath =
                parts.length > 0 ? `${parts.join("/")}/${path}` : path;
            }

            href = `${urlPrefix}/${resolvedPath}${hash}`;
          }
        }
        const titleAttr = title ? ` title="${title}"` : "";
        const external =
          href && href.startsWith("http")
            ? ' target="_blank" rel="noopener"'
            : "";
        return `<a href="${href}"${titleAttr}${external}>${text}</a>`;
      },
    };

    marked.use({ renderer });
    return marked;
  }

  // ===========================================================================
  // Navigation Helpers
  // ===========================================================================

  /** Display title for an RFC slug — its markdown H1, falling back to a slug-derived name. */
  function rfcTitle(slug: string): string {
    const mdPath = join(CONTENT_DIR, `${slug}.md`);
    if (existsSync(mdPath)) {
      const m = readFileSync(mdPath, "utf-8").match(/^#\s+(.+?)\s*$/m);
      if (m && m[1]) return m[1];
    }
    return slug
      .replace(/^rfcs\//, "")
      .replace(/^(RFC-\d+)-/, "$1: ")
      .replace(/-/g, " ");
  }

  /**
   * RFC detail pages are reachable (via slugs.json) but intentionally absent from
   * the sidebar navigation, so they have no prev/next there. Chain them in
   * slugs.json order, anchored by the RFCs overview page, so each RFC links to its
   * neighbours and the overview links forward into the list.
   */
  function loadRfcChain(): { slug: string; name: string }[] {
    const chain = [{ slug: "rfcs", name: "RFCs" }];
    if (existsSync(SLUGS_PATH)) {
      const extra = JSON.parse(readFileSync(SLUGS_PATH, "utf-8")) as string[];
      for (const s of extra) {
        if (s.startsWith("rfcs/RFC-")) chain.push({ slug: s, name: rfcTitle(s) });
      }
    }
    return chain;
  }

  function getPrevNext(currentSlug: string | null): {
    prev: { slug: string; name: string } | null;
    next: { slug: string; name: string } | null;
  } {
    if (!currentSlug) return { prev: null, next: null };

    // RFC detail pages: walk the RFC chain (overview → RFC-013 → RFC-012 → …).
    if (currentSlug.startsWith("rfcs/RFC-")) {
      const chain = loadRfcChain();
      const i = chain.findIndex((c) => c.slug === currentSlug);
      if (i === -1) return { prev: null, next: null };
      return {
        prev: i > 0 ? chain[i - 1]! : null,
        next: i < chain.length - 1 ? chain[i + 1]! : null,
      };
    }

    // Flatten all items
    const allItems: { slug: string; name: string }[] = [];
    for (const group of loadNavigation()) {
      for (const item of group.items) {
        allItems.push({ slug: item.slug, name: item.name });
      }
    }

    const currentIndex = allItems.findIndex(
      (item) => item.slug === currentSlug,
    );
    if (currentIndex === -1) return { prev: null, next: null };

    const prev = currentIndex > 0 ? allItems[currentIndex - 1]! : null;
    let next =
      currentIndex < allItems.length - 1 ? allItems[currentIndex + 1]! : null;

    // Connect the RFCs overview forward into the RFC chain (its sidebar position
    // makes it the last item, so it otherwise has no "next").
    if (currentSlug === "rfcs" && !next) {
      const chain = loadRfcChain();
      if (chain.length > 1) next = chain[1]!;
    }

    return { prev, next };
  }

  function buildPrevNext(currentSlug: string | null): string {
    const { prev, next } = getPrevNext(currentSlug);
    if (!prev && !next) return "";

    const lines: string[] = [];
    lines.push(`<nav class="doc-nav">`);

    if (prev) {
      lines.push(
        `  <a href="${urlPrefix}/${prev.slug}" class="ui-card ui-card--interactive doc-nav__link doc-nav__link--prev">`,
      );
      lines.push(`    <span class="doc-nav__label">← Previous</span>`);
      lines.push(`    <span class="doc-nav__title">${prev.name}</span>`);
      lines.push(`  </a>`);
    } else {
      lines.push(`  <div class="doc-nav__spacer"></div>`);
    }

    if (next) {
      lines.push(
        `  <a href="${urlPrefix}/${next.slug}" class="ui-card ui-card--interactive doc-nav__link doc-nav__link--next">`,
      );
      lines.push(`    <span class="doc-nav__label">Next →</span>`);
      lines.push(`    <span class="doc-nav__title">${next.name}</span>`);
      lines.push(`  </a>`);
    }

    lines.push(`</nav>`);
    return lines.join("\n");
  }

  // ===========================================================================
  // Sidebar Generation
  // ===========================================================================

  function buildSidebar(activeSlug: string | null): string {
    const lines: string[] = [];

    for (const group of loadNavigation()) {
      lines.push(`<div class="sidebar__group">`);
      if (group.label) {
        lines.push(`  <div class="sidebar__label">${group.label}</div>`);
      }
      for (const item of group.items) {
        const href =
          item.slug === "" ? `${urlPrefix}/` : `${urlPrefix}/${item.slug}`;
        const matchSlug = item.slug === "" ? null : item.slug;
        const active = activeSlug === matchSlug ? " sidebar__link--active" : "";
        lines.push(
          `  <a href="${href}" class="sidebar__link${active}">${item.name}</a>`,
        );
      }
      lines.push(`</div>`);
    }

    return lines.join("\n");
  }

  // ===========================================================================
  // Overview Content Generation
  // ===========================================================================

  function buildOverviewContent(): string {
    const lines: string[] = [];

    lines.push(`<div class="overview">`);
    lines.push(`  <h1 class="overview__title">${overviewTitle}</h1>`);
    lines.push(`  <p class="overview__tagline">${overviewTagline}</p>`);

    for (const section of loadOverviewSections()) {
      lines.push(`  <div class="overview__section">`);
      lines.push(
        `    <div class="overview__section-title">${section.label}</div>`,
      );
      lines.push(`    <div class="overview__grid">`);
      for (const card of section.cards) {
        lines.push(
          `      <a href="${urlPrefix}/${card.slug}" class="ui-card ui-card--interactive overview__card">`,
        );
        lines.push(
          `        <div class="overview__card-title">${card.name}</div>`,
        );
        lines.push(
          `        <div class="overview__card-desc">${card.desc}</div>`,
        );
        lines.push(`      </a>`);
      }
      lines.push(`    </div>`);
      lines.push(`  </div>`);
    }

    lines.push(`</div>`);
    return lines.join("\n");
  }

  // ===========================================================================
  // Title Extraction
  // ===========================================================================

  function extractTitle(html: string): string | null {
    const match = html.match(/<h1[^>]*>(.*?)<\/h1>/);
    if (!match) return null;
    // Strip HTML tags (anchor links, code, etc.) and the trailing #
    return match[1]
      .replace(/<[^>]*>/g, "")
      .replace(/#$/, "")
      .trim();
  }

  // ===========================================================================
  // Page Assembly
  // ===========================================================================

  function assemblePage(
    slug: string | null,
    content: string,
    title: string,
    description: string,
    toc: string = "",
  ): string {
    const shell = loadShell();
    const url = slug ? `${SITE}${urlPrefix}/${slug}` : `${SITE}${urlPrefix}/`;

    const section: DocSection | null = urlPrefix.startsWith("/docs")
      ? "/docs"
      : urlPrefix.startsWith("/tutorials")
        ? "/tutorials"
        : null;
    const version = versionFromPath(urlPrefix);
    const slugSets = section ? getDocSlugSets(section) : null;
    const versionSwitcher = section && slugSets
      ? buildVersionSwitcher(section, version, slug, slugSets)
      : "";
    const canonical = section && slugSets
      ? canonicalPath(section, version, slug, slugSets)
      : null;
    const canonicalUrl = canonical ? `${SITE}${canonical}` : null;

    return renderEta(shell, {
      // Page content
      TITLE: title,
      DESCRIPTION: description,
      URL: url,
      CANONICAL_URL: canonicalUrl,
      SECTION: sectionName,
      SECTION_LINK: `${urlPrefix}/`,
      SECTION_KEY: urlPrefix.startsWith("/docs")
          ? "docs"
          : urlPrefix.startsWith("/tutorials")
            ? "tutorials"
            : urlPrefix.slice(1).split("/")[0],
      SIDEBAR: buildSidebar(slug),
      CONTENT: versionSwitcher + content,

      // Styles & scripts
      EXTRA_STYLES: stampAssets('<link rel="stylesheet" href="/styles/content.css" />'),
      EXTRA_HEAD: "",
      EXTRA_BODY: "",
      MAIN_CLASS: "",

      // SEO metadata
      OG_TYPE: "article",
      OG_SITE_NAME: "vlist",
      TWITTER_CARD: "summary_large_image",
      SCHEMA_TYPE: "TechArticle",
      SCHEMA_COLLECTION: urlPrefix.startsWith("/docs")
        ? "vlist Documentation"
        : urlPrefix.startsWith("/tutorials")
          ? "vlist Tutorials"
          : urlPrefix.startsWith("/blog")
            ? "vlist Blog"
            : "vlist",

      // Feature flags
      SEO_ENHANCED: true,
      HAS_LIST: false,
      HAS_IMPORTMAP: false,
      HAS_TOC: !!toc,
      HAS_SYNTAX_HIGHLIGHTING: true,
      LAZY_SYNTAX_HIGHLIGHTING: true,
      HAS_ACTIVE_NAV: false,
      HAS_SOURCE_TABS: false,
      PAGE_ATTR: null,

      // TOC content
      TOC: toc,

      // Navigation
      NAV_ITEMS: loadHeaderNavigation(),
    });
  }

  // ===========================================================================
  // Public API
  // ===========================================================================

  function render(slug: string | null): Response | null {
    const cacheKey = slug ?? "__overview__";

    // Return cached page if available (production only — in dev, always re-render
    // so rebuilds are picked up without restarting the server)
    if (IS_PROD) {
      const cached = pageCache.get(cacheKey);
      if (cached !== undefined) {
        return new Response(cached, {
          headers: htmlHeaders(),
        });
      }
    }

    // Overview page
    if (slug === null) {
      const content = buildOverviewContent();
      const html = assemblePage(
        null,
        content,
        defaultTitle,
        defaultDescription,
      );
      pageCache.set(cacheKey, html);
      return new Response(html, {
        headers: htmlHeaders(),
      });
    }

    // Validate slug exists in our config
    if (!getValidSlugs().has(slug)) return null;

    // Resolve markdown file path
    const mdFile = slug === "" ? "README.md" : `${slug}.md`;
    const mdPath = join(CONTENT_DIR, mdFile);
    if (!existsSync(mdPath)) return null;

    // Read and parse markdown, extracting frontmatter
    let mdSource = readFileSync(mdPath, "utf-8");
    const frontmatter = parseFrontmatter(mdSource);
    mdSource = mdSource.replace(/^---\n[\s\S]*?\n---\n/, "");
    mdSource = replaceSizePlaceholders(mdSource);
    const marked = createMarkedInstance(slug);
    const rawHtml = marked.parse(mdSource) as string;
    const parsedHtml = disambiguateHeadings(rawHtml);

    // Find nav item for metadata (depth, description)
    const navItem = loadNavigation()
      .flatMap((g) => g.items)
      .find((i) => i.slug === slug);

    // Extract table of contents
    const tocItems = extractToc(parsedHtml);
    const tocHtml = buildToc(tocItems, navItem?.depth ?? 1);

    // Build prev/next navigation
    const prevNextHtml = buildPrevNext(slug);

    // Inject frontmatter metadata after the first h1
    const metaHtml = buildFrontmatterHtml(frontmatter);
    const htmlWithMeta = metaHtml
      ? parsedHtml.replace(/(<\/h1>)/, `$1\n${metaHtml}`)
      : parsedHtml;
    const content = `<div class="md">${htmlWithMeta}${prevNextHtml}</div>`;

    // Extract title from first h1
    const h1Title = extractTitle(parsedHtml);
    const title = h1Title ? `${h1Title} — ${titleSuffix}` : defaultTitle;
    // Per-page description for SEO/social. Priority: explicit frontmatter →
    // sidebar nav desc → first prose paragraph of the page → generic default.
    // RFC pages (absent from nav) previously all shared the generic default.
    const description =
      frontmatter.description ||
      navItem?.desc ||
      extractDescription(mdSource) ||
      defaultDescription;

    const html = assemblePage(slug, content, title, description, tocHtml);

    pageCache.set(cacheKey, html);
    return new Response(html, {
      headers: htmlHeaders(),
    });
  }

  return {
    render,
    clearCache,
    loadNavigation,
    getValidSlugs,
  };
}

// =============================================================================
// Pre-configured Renderers
// =============================================================================

export const docsRenderer = createContentRenderer({
  contentDir: "./docs",
  urlPrefix: "/docs",
  sectionName: "Docs",
  titleSuffix: "vlist docs",
  defaultTitle: "vlist — Docs",
  defaultDescription:
    "vlist documentation — API reference, configuration, events, methods, styling, and more.",
  overviewTitle: "Documentation",
  overviewTagline:
    'Reference documentation for the vlist virtual list library. For learning content, see <a href="/tutorials">Tutorials</a>.',
  overviewSectionsPath: "overview.json",
});

export const tutorialsRenderer = createContentRenderer({
  contentDir: "./tutorials",
  urlPrefix: "/tutorials",
  sectionName: "Tutorials",
  titleSuffix: "vlist Tutorials",
  defaultTitle: "Tutorials — vlist",
  defaultDescription: "Step-by-step tutorials to learn vlist",
  overviewTitle: "vlist Tutorials",
  overviewTagline:
    "Step-by-step guides to learn vlist from beginner to advanced.",
});

export const docsV1Renderer = createContentRenderer({
  contentDir: "./docs/v1",
  urlPrefix: "/docs/v1",
  sectionName: "Docs (v1)",
  titleSuffix: "vlist v1 docs",
  defaultTitle: "vlist v1 — Docs",
  defaultDescription:
    "vlist v1 documentation — API reference, configuration, events, methods, styling, and more.",
  overviewTitle: "Documentation (v1)",
  overviewTagline:
    'Reference documentation for vlist v1. For the latest version, see <a href="/docs">the current docs</a>.',
  overviewSectionsPath: "overview.json",
});

export const tutorialsV1Renderer = createContentRenderer({
  contentDir: "./tutorials/v1",
  urlPrefix: "/tutorials/v1",
  sectionName: "Tutorials (v1)",
  titleSuffix: "vlist v1 Tutorials",
  defaultTitle: "Tutorials (v1) — vlist",
  defaultDescription: "Step-by-step tutorials for vlist v1",
  overviewTitle: "vlist v1 Tutorials",
  overviewTagline:
    'Step-by-step guides for vlist v1. For the latest version, see <a href="/tutorials">the current tutorials</a>.',
});

export const docsV2Renderer = createContentRenderer({
  contentDir: "./docs/v2",
  urlPrefix: "/docs/v2",
  sectionName: "Docs (v2)",
  titleSuffix: "vlist v2 docs",
  defaultTitle: "vlist v2 — Docs",
  defaultDescription:
    "vlist 2.x documentation — API reference, plugins, scroll modes, and migration guides.",
  overviewTitle: "Documentation (v2)",
  overviewTagline:
    'Reference documentation for vlist 2.x. For the latest version, see <a href="/docs">the current docs</a>.',
});

export const tutorialsV2Renderer = createContentRenderer({
  contentDir: "./tutorials/v2",
  urlPrefix: "/tutorials/v2",
  sectionName: "Tutorials (v2)",
  titleSuffix: "vlist v2 Tutorials",
  defaultTitle: "Tutorials (v2) — vlist",
  defaultDescription: "Step-by-step tutorials for vlist 2.x",
  overviewTitle: "vlist v2 Tutorials",
  overviewTagline:
    'Step-by-step guides for vlist 2.x. For the latest version, see <a href="/tutorials">the current tutorials</a>.',
});

export const blogRenderer = createContentRenderer({
  contentDir: "./blog",
  urlPrefix: "/blog",
  sectionName: "Blog",
  titleSuffix: "vlist Blog",
  defaultTitle: "Blog — vlist",
  defaultDescription: "Articles, AI reviews, and discussions about vlist",
  overviewTitle: "vlist Blog",
  overviewTagline:
    "Articles, uncoached AI reviews, and in-depth discussions about vlist.",
});

// Convenience exports for backward compatibility
export const DOC_GROUPS = docsRenderer.loadNavigation();
export const TUTORIAL_GROUPS = tutorialsRenderer.loadNavigation();
export const DOC_V1_GROUPS = docsV1Renderer.loadNavigation();
export const TUTORIAL_V1_GROUPS = tutorialsV1Renderer.loadNavigation();
export const DOC_V2_GROUPS = docsV2Renderer.loadNavigation();
export const TUTORIAL_V2_GROUPS = tutorialsV2Renderer.loadNavigation();
export const BLOG_GROUPS = blogRenderer.loadNavigation();

export function renderDocsPage(slug: string | null): Response | null {
  return docsRenderer.render(slug);
}

export function renderTutorialPage(slug: string | null): Response {
  const response = tutorialsRenderer.render(slug);
  if (!response) {
    return new Response("Tutorial not found", { status: 404 });
  }
  return response;
}

export function clearDocsCache(): void {
  docsRenderer.clearCache();
}

export function clearTutorialsCache(): void {
  tutorialsRenderer.clearCache();
}

export function renderDocsV1Page(slug: string | null): Response {
  const response = docsV1Renderer.render(slug);
  if (!response) {
    return new Response("v1 doc not found", { status: 404 });
  }
  return response;
}

export function renderTutorialV1Page(slug: string | null): Response {
  const response = tutorialsV1Renderer.render(slug);
  if (!response) {
    return new Response("v1 tutorial not found", { status: 404 });
  }
  return response;
}

export function clearDocsV1Cache(): void {
  docsV1Renderer.clearCache();
}

export function clearTutorialsV1Cache(): void {
  tutorialsV1Renderer.clearCache();
}

export function renderDocsV2Page(slug: string | null): Response {
  const response = docsV2Renderer.render(slug);
  if (!response) {
    return new Response("v2 doc not found", { status: 404 });
  }
  return response;
}

export function renderTutorialV2Page(slug: string | null): Response {
  const response = tutorialsV2Renderer.render(slug);
  if (!response) {
    return new Response("v2 tutorial not found", { status: 404 });
  }
  return response;
}

export function clearDocsV2Cache(): void {
  docsV2Renderer.clearCache();
}

export function clearTutorialsV2Cache(): void {
  tutorialsV2Renderer.clearCache();
}

/**
 * Valid slugs of every docs version for one section: used by the version switcher,
 * canonical tags, archive redirects and the sitemap.
 */
export function getDocSlugSets(section: DocSection): SlugSets {
  return section === "/docs"
    ? {
        v1: docsV1Renderer.getValidSlugs(),
        v2: docsV2Renderer.getValidSlugs(),
        v3: docsRenderer.getValidSlugs(),
      }
    : {
        v1: tutorialsV1Renderer.getValidSlugs(),
        v2: tutorialsV2Renderer.getValidSlugs(),
        v3: tutorialsRenderer.getValidSlugs(),
      };
}

export function renderBlogPage(slug: string | null): Response {
  const response = blogRenderer.render(slug);
  if (!response) {
    return new Response("Blog post not found", { status: 404 });
  }
  return response;
}

export function clearBlogCache(): void {
  blogRenderer.clearCache();
}
