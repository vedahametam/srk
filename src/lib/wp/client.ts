import "server-only";
import { LINK_ORIGINS, REVALIDATE_SECONDS, WORDPRESS_URL } from "../env";
import { mockAuthors, mockCategories, mockPages, mockPosts, mockTags } from "./mock";
import type { Paged, WPAuthor, WPComment, WPEntry, WPTerm } from "./types";

const WP_URL = WORDPRESS_URL;
const REVALIDATE = REVALIDATE_SECONDS;

/** True when running on built-in sample content instead of a live WordPress. */
export const isMockMode = !WP_URL;

export const wordpressOrigin = WP_URL;

/**
 * Sent when this app fetches WordPress-rendered pages (feeds, sitemaps, page
 * HTML). With WordPress's Site Address set to this site, WordPress would
 * otherwise redirect those requests back here; the companion plugin in
 * wordpress/mu-plugins/ turns that redirect off when it sees this header.
 */
export const HEADLESS_HEADERS = { "X-Headless-Frontend": "1" };

/** Absolute URL of a WordPress asset such as "/wp-content/uploads/…", for next/image. */
export function wpAsset(path: string): string {
  return `${WP_URL || "https://sriramakrishna.in"}${path}`;
}

type Query = Record<string, string | number | undefined>;

/** Shared hosting occasionally resets connections or answers 5xx/429 under load; retry briefly. */
async function fetchWithRetry(url: URL | string, init: RequestInit, attempts = 3): Promise<Response> {
  for (let i = 1; ; i++) {
    try {
      const res = await fetch(url, init);
      if ((res.status >= 500 || res.status === 429) && i < attempts) throw new Error(`HTTP ${res.status}`);
      return res;
    } catch (err) {
      if (i >= attempts) throw err;
      await new Promise((r) => setTimeout(r, 400 * 2 ** i));
    }
  }
}

async function wpFetch<T>(path: string, query: Query = {}, tags: string[] = []) {
  const url = new URL(`${WP_URL}/wp-json/wp/v2/${path}`);
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
  }
  const res = await fetchWithRetry(url, {
    headers: { Accept: "application/json" },
    next: { revalidate: REVALIDATE, tags: ["wordpress", ...tags] },
  });
  // WordPress answers 400 for a page number past the end.
  if (res.status === 400 && query.page) return { data: [] as T, total: 0, totalPages: 0 };
  if (!res.ok) throw new Error(`WordPress ${res.status} for ${url.pathname}${url.search}`);
  return {
    data: (await res.json()) as T,
    total: Number(res.headers.get("X-WP-Total") ?? 0),
    totalPages: Number(res.headers.get("X-WP-TotalPages") ?? 0),
  };
}

function paginate<T>(all: T[], page: number, perPage: number): Paged<T> {
  return {
    items: all.slice((page - 1) * perPage, page * perPage),
    total: all.length,
    totalPages: Math.ceil(all.length / perPage),
  };
}

export type PostQuery = {
  page?: number;
  perPage?: number;
  category?: number;
  tag?: number;
  author?: number;
  search?: string;
  /** ISO dates (inclusive/exclusive) for date archives. */
  after?: string;
  before?: string;
  order?: "asc" | "desc";
};

/** Listing requests leave out post bodies, which can be 100 kB each for book chapters. */
const LIST_FIELDS =
  "id,type,slug,link,date,modified,title,excerpt,featured_media,categories,tags,author,_links,_embedded";

export async function getPosts(q: PostQuery = {}): Promise<Paged<WPEntry>> {
  const page = q.page ?? 1;
  const perPage = q.perPage ?? 10; // WordPress default (Settings → Reading), so /page/N/ matches.

  if (isMockMode) {
    const s = q.search?.toLowerCase();
    const filtered = mockPosts.filter(
      (p) =>
        (!q.category || p.categories?.includes(q.category)) &&
        (!q.tag || p.tags?.includes(q.tag)) &&
        (!q.author || q.author === 1) &&
        (!s || `${p.title.rendered} ${p.content.rendered}`.toLowerCase().includes(s)) &&
        (!q.after || p.date >= q.after) &&
        (!q.before || p.date < q.before),
    );
    if (q.order === "asc") filtered.reverse();
    return paginate(filtered, page, perPage);
  }

  const { data, total, totalPages } = await wpFetch<WPEntry[]>(
    "posts",
    {
      _embed: "author,wp:featuredmedia,wp:term",
      page,
      per_page: perPage,
      // Include sub-categories, as WordPress category archives do.
      "categories[terms]": q.category,
      "categories[include_children]": q.category ? "true" : undefined,
      tags: q.tag,
      author: q.author,
      search: q.search,
      after: q.after,
      before: q.before,
      order: q.order,
      _fields: LIST_FIELDS,
    },
    ["posts"],
  );
  return { items: data, total, totalPages };
}

export async function getPostBySlug(slug: string): Promise<WPEntry | null> {
  if (isMockMode) return mockPosts.find((p) => p.slug === slug) ?? null;
  const { data } = await wpFetch<WPEntry[]>(
    "posts",
    { slug, _embed: "author,wp:featuredmedia,wp:term" },
    ["posts", `post:${slug}`],
  );
  return data[0] ?? null;
}

/** Pages can share a slug under different parents, so all matches are returned. */
export async function getPagesBySlug(slug: string): Promise<WPEntry[]> {
  if (isMockMode) return mockPages.filter((p) => p.slug === slug);
  const { data } = await wpFetch<WPEntry[]>(
    "pages",
    { slug, _embed: "author,wp:featuredmedia" },
    ["pages", `page:${slug}`],
  );
  return data;
}

async function getTermBySlug(
  taxonomy: "categories" | "tags",
  slug: string,
): Promise<WPTerm | null> {
  if (isMockMode) {
    return (taxonomy === "categories" ? mockCategories : mockTags).find((t) => t.slug === slug) ?? null;
  }
  const { data } = await wpFetch<WPTerm[]>(taxonomy, { slug }, [taxonomy]);
  return data[0] ?? null;
}

export const getCategoryBySlug = (slug: string) => getTermBySlug("categories", slug);
export const getTagBySlug = (slug: string) => getTermBySlug("tags", slug);

export async function getAuthorBySlug(slug: string): Promise<WPAuthor | null> {
  if (isMockMode) return mockAuthors.find((a) => a.slug === slug) ?? null;
  const { data } = await wpFetch<WPAuthor[]>("users", { slug }, ["users"]);
  return data[0] ?? null;
}

export async function getCategories(): Promise<WPTerm[]> {
  if (isMockMode) return mockCategories;
  const { data } = await wpFetch<WPTerm[]>(
    "categories",
    { per_page: 100, orderby: "count", order: "desc" },
    ["categories"],
  );
  return data;
}

/** Approved comments on a post or page, oldest first. */
export async function getComments(entryId: number): Promise<WPComment[]> {
  if (isMockMode) return [];
  const out: WPComment[] = [];
  for (let page = 1; ; page++) {
    const { data, totalPages } = await wpFetch<WPComment[]>(
      "comments",
      {
        post: entryId,
        per_page: 100,
        page,
        order: "asc",
        _fields: "id,post,parent,author_name,author_url,date,content",
      },
      ["comments", `comments:${entryId}`],
    );
    out.push(...data);
    if (page >= totalPages) break;
  }
  return out;
}

/** The posts either side of `post` within a category, in the category's (newest-first) order. */
export async function getAdjacentPosts(post: WPEntry, categoryId: number) {
  const [newer, older] = await Promise.all([
    getPosts({ category: categoryId, after: post.date, order: "asc", perPage: 1 }),
    getPosts({ category: categoryId, before: post.date, order: "desc", perPage: 1 }),
  ]);
  return { previous: newer.items[0] ?? null, next: older.items[0] ?? null };
}

export type TocEntry = { id: number; link: string; title: { rendered: string }; date: string };

/** Every post in a category, titles only, newest first — used as a book's table of contents. */
export async function getCategoryToc(categoryId: number): Promise<TocEntry[]> {
  if (isMockMode) return mockPosts.filter((p) => p.categories?.includes(categoryId));
  const out: TocEntry[] = [];
  for (let page = 1; ; page++) {
    const { data, totalPages } = await wpFetch<TocEntry[]>(
      "posts",
      { categories: categoryId, per_page: 100, page, _fields: "id,link,title,date" },
      ["posts"],
    );
    out.push(...data);
    if (page >= totalPages) break;
  }
  return out;
}

/** Posts and pages for the sitemap, fetched in pages of 100. */
export async function getAllLinks(type: "posts" | "pages"): Promise<{ link: string; modified: string }[]> {
  if (isMockMode) return (type === "posts" ? mockPosts : mockPages).map(({ link, modified }) => ({ link, modified }));
  const out: { link: string; modified: string }[] = [];
  for (let page = 1; ; page++) {
    const { data, totalPages } = await wpFetch<{ link: string; modified: string }[]>(
      type,
      { per_page: 100, page, _fields: "link,modified" },
      [type],
    );
    out.push(...data);
    if (page >= totalPages) break;
  }
  return out;
}

/**
 * Asks WordPress where it would send a URL it no longer serves directly:
 * old slugs, shortened URLs, "?p=123" shortlinks and the like. Returns the
 * target path on this site, or null. Results are cached for a day.
 */
export async function askWordPressRedirect(pathAndQuery: string): Promise<string | null> {
  if (isMockMode) return null;
  try {
    const res = await fetch(`${WP_URL}${pathAndQuery}`, {
      redirect: "manual",
      next: { revalidate: 86400, tags: ["wordpress"] },
    });
    const location = res.headers.get("location");
    if (res.status < 300 || res.status >= 400 || !location) return null;
    return sitePath(location);
  } catch {
    return null;
  }
}

/** Path on this site for a link WordPress gave, or null if it points anywhere else. */
function sitePath(link: string): string | null {
  const target = new URL(link, WP_URL);
  const trusted = [WP_URL, ...LINK_ORIGINS].filter(Boolean);
  if (!trusted.includes(target.origin)) return null;
  // Never forward to the WordPress admin or login screens.
  if (/^\/wp-(admin|login)/.test(target.pathname)) return null;
  return `${target.pathname}${target.search}`;
}

/** The link of one REST API object, or null if it doesn't exist. */
async function linkOf(path: string, query: Query = {}): Promise<{ link: string; post?: number } | null> {
  try {
    const { data } = await wpFetch<{ link: string; post?: number } | { link: string }[]>(path, { ...query, _fields: "link,post" });
    const item = Array.isArray(data) ? data[0] : data;
    return item?.link ? item : null;
  } catch {
    return null;
  }
}

/**
 * Old query-string URLs ("/?p=1891", "/?page_id=8", "/?cat=10", "/?m=201802"
 * …), looked up through the REST API rather than relying on WordPress to
 * redirect them, which it doesn't do on a host other than its Site Address.
 * Returns the permalink path on this site, or null.
 */
export async function resolveLegacyQuery(params: URLSearchParams): Promise<string | null> {
  if (isMockMode) return null;
  const id = (key: string) => {
    const v = params.get(key);
    return v && /^\d+$/.test(v) ? v : null;
  };
  let found: { link: string; post?: number } | null = null;

  if (id("p")) {
    // ?p= works for any content type in WordPress.
    found = (await linkOf(`posts/${id("p")}`)) ?? (await linkOf(`pages/${id("p")}`));
  } else if (id("page_id")) {
    found = await linkOf(`pages/${id("page_id")}`);
  } else if (id("attachment_id")) {
    // Attachment pages redirect to the post they belong to.
    const media = await linkOf(`media/${id("attachment_id")}`);
    found = media?.post ? ((await linkOf(`posts/${media.post}`)) ?? (await linkOf(`pages/${media.post}`))) : null;
  } else if (id("cat")) {
    found = await linkOf(`categories/${id("cat")}`);
  } else if (params.get("tag")) {
    found = await linkOf("tags", { slug: params.get("tag")! });
  } else if (id("author")) {
    found = await linkOf(`users/${id("author")}`);
  } else if (params.get("m")) {
    const m = params.get("m")!.match(/^(\d{4})(\d{2})?(\d{2})?$/);
    if (m) return `/${m.slice(1).filter(Boolean).join("/")}/`;
  } else if (params.has("feed")) {
    return "/feed/";
  }

  const path = found ? sitePath(found.link) : null;
  // A feed of a single item, e.g. "/?p=12&feed=rss2", is that item's comment feed.
  return path && params.has("feed") ? `${path.replace(/\/?$/, "/")}feed/` : path;
}

/**
 * Stylesheets Elementor needs for a given entry. Elementor splits its CSS
 * across the plugin, the global kit and a per-post file, and the exact set
 * depends on the widgets used, so the reliable source is the page WordPress
 * itself renders. Only Elementor's own assets are kept, never the theme's.
 */
export async function getElementorStyles(entry: WPEntry): Promise<{ links: string[]; inline: string[] }> {
  if (isMockMode) return { links: [], inline: [] };
  try {
    // Ask WordPress itself, whatever domain its permalinks use.
    const res = await fetchWithRetry(`${WP_URL}${new URL(entry.link).pathname}`, {
      headers: HEADLESS_HEADERS,
      // Never follow a redirect: it could lead back to this site and loop.
      redirect: "manual",
      next: { revalidate: REVALIDATE, tags: ["wordpress", `html:${entry.id}`] },
    });
    if (!res.ok) throw new Error(String(res.status));
    const html = await res.text();
    const links: string[] = [];
    for (const m of html.matchAll(/<link\b[^>]*>/gi)) {
      const tag = m[0];
      if (!/rel=["']stylesheet["']/i.test(tag)) continue;
      const href = tag.match(/href=["']([^"']+)["']/i)?.[1];
      const id = tag.match(/id=["']([^"']+)["']/i)?.[1] ?? "";
      if (href && (/elementor/i.test(id) || /elementor/i.test(href))) links.push(href.replace(/&#038;/g, "&"));
    }
    const inline: string[] = [];
    for (const m of html.matchAll(/<style\b([^>]*)>([\s\S]*?)<\/style>/gi)) {
      if (/id=["'][^"']*elementor[^"']*["']/i.test(m[1])) inline.push(m[2]);
    }
    return { links, inline };
  } catch {
    // Fall back to the files Elementor always writes for a post.
    return {
      links: [
        `${WP_URL}/wp-content/plugins/elementor/assets/css/frontend.min.css`,
        `${WP_URL}/wp-content/uploads/elementor/css/post-${entry.id}.css`,
      ],
      inline: [],
    };
  }
}
