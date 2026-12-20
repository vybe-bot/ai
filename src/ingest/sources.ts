import type { Duration, IngestEvent, IngestSource, IngestUpsert } from "./types.js";

export interface TicketTranscriptMessage {
  readonly author?: string;
  readonly authorId?: string;
  readonly isStaff?: boolean;
  readonly text: string;
  readonly timestamp?: number;
}

export interface TicketCloseInput {
  readonly ticketId: string;
  readonly guildId?: string;
  readonly title?: string;
  readonly transcript: string | readonly TicketTranscriptMessage[];
  readonly resolvedBy?: string;
  readonly url?: string;
  readonly timestamp?: number;
  readonly visibility?: string;
  readonly priority?: number;
  readonly metadata?: Record<string, unknown>;
}

export interface TicketsSourceOptions {
  readonly id?: string;
  readonly visibility?: string;
  readonly priority?: number;
}

export interface TicketsSource extends IngestSource {
  close(ticket: TicketCloseInput): Promise<void>;
  reopen(ticketId: string, opts?: { readonly guildId?: string }): Promise<void>;
}

function formatTranscript(
  transcript: string | readonly TicketTranscriptMessage[],
): string {
  if (typeof transcript === "string") {
    return transcript.trim();
  }
  return transcript
    .map((m) => {
      const role = m.isStaff ? " [staff]" : "";
      const author = m.author ? `${m.author}${role}: ` : "";
      return `${author}${m.text}`;
    })
    .join("\n")
    .trim();
}

export function tickets(options: TicketsSourceOptions = {}): TicketsSource {
  const id = options.id ?? "ticket";
  const defaultVisibility = options.visibility ?? "public";
  const defaultPriority = options.priority ?? 5;

  let emitFn:
    | ((event: IngestEvent, onCommit?: () => Promise<void> | void) => void)
    | null = null;
  const buffered: Array<{
    event: IngestEvent;
    resolve: () => void;
    reject: (err: unknown) => void;
  }> = [];

  function dispatchDurable(event: IngestEvent): Promise<void> {
    if (emitFn) {
      return new Promise<void>((resolve) => {
        emitFn!(event, () => resolve());
      });
    }
    return new Promise<void>((resolve, reject) => {
      buffered.push({ event, resolve, reject });
    });
  }

  function scopedTicketId(ticketId: string, guildId?: string): string {
    return guildId ? `${guildId}:${ticketId}` : ticketId;
  }

  return {
    id,
    watch(_ctx, emit) {
      emitFn = emit;
      while (buffered.length > 0) {
        const item = buffered.shift()!;
        emit(item.event, () => item.resolve());
      }
      return () => {
        if (emitFn === emit) {
          emitFn = null;
        }
      };
    },
    async close(ticket: TicketCloseInput): Promise<void> {
      const text = formatTranscript(ticket.transcript);
      if (!text) return;
      const upsert: IngestUpsert = {
        op: "upsert",
        id: scopedTicketId(ticket.ticketId, ticket.guildId),
        ...(ticket.title ? { title: ticket.title } : {}),
        text,
        metadata: {
          ...(ticket.metadata ?? {}),
          source: "ticket",
          ticketId: ticket.ticketId,
          visibility: ticket.visibility ?? defaultVisibility,
          priority: ticket.priority ?? defaultPriority,
          timestamp: ticket.timestamp ?? Date.now(),
          ...(ticket.guildId ? { guildId: ticket.guildId } : {}),
          ...(ticket.resolvedBy ? { resolvedBy: ticket.resolvedBy } : {}),
          ...(ticket.url ? { url: ticket.url } : {}),
        },
      };
      await dispatchDurable(upsert);
    },
    async reopen(ticketId: string, opts?: { readonly guildId?: string }): Promise<void> {
      await dispatchDurable({
        op: "delete",
        id: scopedTicketId(ticketId, opts?.guildId),
        metadata: {
          source: "ticket",
          visibility: defaultVisibility,
          ...(opts?.guildId ? { guildId: opts.guildId } : {}),
        },
      });
    },
  };
}

export interface WebPageSourceOptions {
  readonly id?: string;
  readonly every?: Duration;
  readonly visibility?: string;
  readonly priority?: number;
  readonly selector?: string;
  readonly guildId?: string;
  readonly headers?: Record<string, string>;
  readonly fetchFn?: typeof globalThis.fetch;
}

function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, n) =>
      String.fromCharCode(Number.parseInt(n, 16)),
    );
}

function stripTags(html: string): string {
  return decodeEntities(
    html
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|li|tr|h[1-6]|section|article|blockquote)>/gi, "\n")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

const VOID_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "param", "source", "track", "wbr",
]);

function matchesOpenTag(
  tagName: string,
  attrs: string,
  kind: "id" | "class" | "tag",
  target: string,
): boolean {
  if (kind === "tag") return tagName === target;
  if (kind === "id") {
    const m = /\bid\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(attrs);
    return (m?.[1] ?? m?.[2] ?? m?.[3]) === target;
  }
  const m = /\bclass\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(attrs);
  const val = m?.[1] ?? m?.[2] ?? m?.[3] ?? "";
  return val.split(/\s+/).includes(target);
}

function extractElementInnerHtml(
  html: string,
  kind: "id" | "class" | "tag",
  target: string,
): string | null {
  const tagRe = /<\/?([a-z][a-z0-9-]*)\b((?:"[^"]*"|'[^']*'|[^'">])*?)(\/?)>/gi;
  let match: RegExpExecArray | null;
  let depth = 0;
  let activeTag: string | null = null;
  let innerStart = -1;

  while ((match = tagRe.exec(html)) !== null) {
    const raw = match[0];
    const isClose = raw.startsWith("</");
    const tagName = match[1].toLowerCase();
    const attrs = match[2] ?? "";
    const selfClosing = match[3] === "/" || VOID_TAGS.has(tagName);

    if (activeTag === null) {
      if (!isClose && matchesOpenTag(tagName, attrs, kind, target)) {
        if (selfClosing) return "";
        activeTag = tagName;
        depth = 1;
        innerStart = match.index + raw.length;
      }
      continue;
    }

    if (tagName === activeTag) {
      if (isClose) {
        depth--;
        if (depth === 0) {
          return html.slice(innerStart, match.index);
        }
      } else if (!selfClosing) {
        depth++;
      }
    }
  }
  return null;
}

function extractSelectedHtml(html: string, selector?: string): string {
  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript|svg)[^>]*>[\s\S]*?<\/\1>/gi, "");

  if (!selector) {
    return extractElementInnerHtml(cleaned, "tag", "body") ?? cleaned;
  }

  const trimmed = selector.trim();
  if (trimmed.startsWith("#")) {
    return extractElementInnerHtml(cleaned, "id", trimmed.slice(1)) ?? cleaned;
  }
  if (trimmed.startsWith(".")) {
    return extractElementInnerHtml(cleaned, "class", trimmed.slice(1)) ?? cleaned;
  }
  const tagName = trimmed.replace(/[^a-z0-9-]/gi, "").toLowerCase();
  if (tagName) {
    return extractElementInnerHtml(cleaned, "tag", tagName) ?? cleaned;
  }
  return cleaned;
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

function splitHtmlByHeadings(
  html: string,
  pageTitle?: string,
): Array<{ id: string; title: string; text: string }> {
  const headingRe = /<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi;
  const sections: Array<{ id: string; title: string; text: string }> = [];
  const usedIds = new Set<string>();

  const uniqueId = (base: string): string => {
    const slug = slugify(base) || "section";
    if (!usedIds.has(slug)) {
      usedIds.add(slug);
      return slug;
    }
    let suffix = 2;
    while (usedIds.has(`${slug}-${suffix}`)) {
      suffix++;
    }
    const candidate = `${slug}-${suffix}`;
    usedIds.add(candidate);
    return candidate;
  };

  let lastIndex = 0;
  let currentTitle = pageTitle ?? "Overview";
  let match: RegExpExecArray | null;

  while ((match = headingRe.exec(html)) !== null) {
    const bodyHtml = html.slice(lastIndex, match.index);
    const bodyText = stripTags(bodyHtml);
    if (bodyText) {
      sections.push({
        id: uniqueId(currentTitle),
        title: currentTitle,
        text: bodyText,
      });
    }
    currentTitle = stripTags(match[2]) || pageTitle || "Section";
    lastIndex = match.index + match[0].length;
  }

  const tailText = stripTags(html.slice(lastIndex));
  if (tailText) {
    sections.push({
      id: uniqueId(currentTitle),
      title: currentTitle,
      text: tailText,
    });
  }

  return sections;
}

export function webPage(
  url: string,
  options: WebPageSourceOptions = {},
): IngestSource {
  const sourceId = options.id ?? `web:${url}`;
  const every = options.every ?? "1d";
  const visibility = options.visibility ?? "public";
  const priority = options.priority;
  const fetchFn = options.fetchFn ?? globalThis.fetch;

  let etag: string | null = null;
  let lastModified: string | null = null;
  let lastUpserts: IngestUpsert[] = [];

  return {
    id: sourceId,
    poll: {
      every,
      async run(ctx): Promise<IngestUpsert[]> {
        const headers: Record<string, string> = { ...(options.headers ?? {}) };
        if (etag) headers["If-None-Match"] = etag;
        if (lastModified) headers["If-Modified-Since"] = lastModified;

        const res = await fetchFn(url, {
          method: "GET",
          headers,
          signal: ctx.signal,
        });

        if (res.status === 304) {
          return lastUpserts;
        }
        if (res.status === 429) {
          const retryAfter = Number.parseFloat(
            res.headers.get("retry-after") ?? "1",
          );
          await ctx.backoff(
            Number.isFinite(retryAfter) ? retryAfter * 1000 : 1000,
          );
          throw new Error(`Rate limited fetching ${url} (429)`);
        }
        if (!res.ok) {
          throw new Error(`Failed to fetch ${url} (${res.status} ${res.statusText})`);
        }

        const nextEtag = res.headers.get("etag");
        const nextLastMod = res.headers.get("last-modified");

        // Parse the body completely BEFORE updating validators and snapshot atomically.
        const html = await res.text();
        const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
        const pageTitle = titleMatch ? stripTags(titleMatch[1]) : undefined;
        const selected = extractSelectedHtml(html, options.selector);
        const sections = splitHtmlByHeadings(selected, pageTitle);
        const now = Date.now();

        const upserts: IngestUpsert[] = sections.map((section) => ({
          op: "upsert",
          id: section.id,
          title: section.title,
          text: section.text,
          metadata: {
            source: sourceId,
            visibility,
            timestamp: now,
            url,
            ...(priority !== undefined ? { priority } : {}),
            ...(options.guildId ? { guildId: options.guildId } : {}),
          },
        }));

        etag = nextEtag ?? null;
        lastModified = nextLastMod ?? null;
        lastUpserts = upserts;
        return upserts;
      },
    },
  };
}
