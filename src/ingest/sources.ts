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

  let emitFn: ((event: IngestEvent) => void) | null = null;
  const buffered: IngestEvent[] = [];

  function dispatch(event: IngestEvent): void {
    if (emitFn) {
      emitFn(event);
    } else {
      buffered.push(event);
    }
  }

  return {
    id,
    watch(_ctx, emit) {
      emitFn = emit;
      while (buffered.length > 0) {
        emit(buffered.shift()!);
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
        id: ticket.ticketId,
        ...(ticket.title ? { title: ticket.title } : {}),
        text,
        metadata: {
          ...(ticket.metadata ?? {}),
          source: "ticket",
          visibility: ticket.visibility ?? defaultVisibility,
          priority: ticket.priority ?? defaultPriority,
          timestamp: ticket.timestamp ?? Date.now(),
          ...(ticket.guildId ? { guildId: ticket.guildId } : {}),
          ...(ticket.resolvedBy ? { resolvedBy: ticket.resolvedBy } : {}),
          ...(ticket.url ? { url: ticket.url } : {}),
        },
      };
      dispatch(upsert);
    },
    async reopen(ticketId: string, opts?: { readonly guildId?: string }): Promise<void> {
      dispatch({
        op: "delete",
        id: ticketId,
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

function extractSelectedHtml(html: string, selector?: string): string {
  let cleaned = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript|svg)[^>]*>[\s\S]*?<\/\1>/gi, "");

  if (!selector) {
    const bodyMatch = cleaned.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
    return bodyMatch ? bodyMatch[1] : cleaned;
  }

  const trimmed = selector.trim();
  if (trimmed.startsWith("#")) {
    const targetId = trimmed.slice(1).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(
      `<([a-z][a-z0-9]*)[^>]*\\bid=["']${targetId}["'][^>]*>([\\s\\S]*?)<\\/\\1>`,
      "i",
    );
    const match = cleaned.match(re);
    return match ? match[2] : cleaned;
  }
  if (trimmed.startsWith(".")) {
    const targetClass = trimmed.slice(1).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(
      `<([a-z][a-z0-9]*)[^>]*\\bclass=["'][^"']*\\b${targetClass}\\b[^"']*["'][^>]*>([\\s\\S]*?)<\\/\\1>`,
      "i",
    );
    const match = cleaned.match(re);
    return match ? match[2] : cleaned;
  }
  const tagName = trimmed.replace(/[^a-z0-9]/gi, "");
  if (tagName) {
    const re = new RegExp(`<${tagName}[^>]*>([\\s\\S]*?)<\\/${tagName}>`, "i");
    const match = cleaned.match(re);
    if (match) return match[1];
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
  const usedIds = new Map<string, number>();

  const uniqueId = (base: string): string => {
    const slug = slugify(base) || "section";
    const count = usedIds.get(slug) ?? 0;
    usedIds.set(slug, count + 1);
    return count === 0 ? slug : `${slug}-${count + 1}`;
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
        if (nextEtag) etag = nextEtag;
        const nextLastMod = res.headers.get("last-modified");
        if (nextLastMod) lastModified = nextLastMod;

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

        lastUpserts = upserts;
        return upserts;
      },
    },
  };
}
