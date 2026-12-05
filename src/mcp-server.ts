import { config } from './config';
import Database from './database/database';
import { GuideModel } from './models/Guide';
import { GameModel } from './models/Game';
import { EmbeddingService } from './services/EmbeddingService';
import { RetrievalService } from './services/RetrievalService';
import { GameExtractionService } from './services/GameExtractionService';
import {
  PassageSearchService,
  GameNotFoundError,
  type GameMatch,
  type GuideSearchResult,
  type PassageSearchResult,
} from './services/PassageSearchService';
import type { Guide, GuideMetadata, Game } from './types';
import type { GuideFilters } from './interfaces/IGuideModel';

const apiUrl = config.mcpApiUrl?.replace(/\/$/, '');
const useRemote = !!apiUrl;

// Local mode: open the SQLite DB. Remote mode: skip DB init entirely.
if (!useRemote) {
  Database.initialize(config.dbPath);
}

const guideModel = useRemote ? null : new GuideModel();
const gameModel = useRemote ? null : new GameModel();

// Passage retrieval stack — only constructed in local mode. In remote mode the
// REST server owns it and we proxy through HTTP. There is deliberately no
// synthesis model here: the calling model reads the passages itself.
const passageService = useRemote ? null : (() => {
  const embeddings = new EmbeddingService({
    host: config.embeddingHost,
    model: config.embeddingModel,
    dim: config.embeddingDim,
  });
  const retrieval = new RetrievalService({ db: Database, embeddingService: embeddings });
  const extractionService = new GameExtractionService(Database, retrieval);
  return new PassageSearchService({ db: Database, retrievalService: retrieval, extractionService });
})();

async function api<T>(path: string): Promise<T> {
  const res = await fetch(`${apiUrl}${path}`);
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    const err = new Error(`API ${res.status} ${path}: ${body.slice(0, 200)}`);
    (err as any).status = res.status;
    throw err;
  }
  return res.json() as Promise<T>;
}

async function apiPost<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${apiUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const err = new Error(`API ${res.status} ${path}: ${text.slice(0, 200)}`);
    (err as any).status = res.status;
    try { (err as any).body = JSON.parse(text); } catch {}
    throw err;
  }
  return res.json() as Promise<T>;
}

type GuideSummaryRow = Omit<Guide, 'content'> & { content_length: number };

// --- Data-source wrappers: identical return shapes whether reading local DB or remote API ---

async function dsGetGuide(id: string): Promise<Guide | null> {
  if (useRemote) {
    try {
      const r = await api<{ data: Guide }>(`/api/guides/${encodeURIComponent(id)}`);
      return r.data;
    } catch (err: any) {
      if (err.status === 404) return null;
      throw err;
    }
  }
  return guideModel!.findById(id);
}

async function dsGetGame(id: string): Promise<Game | null> {
  if (useRemote) {
    try {
      const r = await api<{ data: Game }>(`/api/games/${encodeURIComponent(id)}`);
      return r.data;
    } catch (err: any) {
      if (err.status === 404) return null;
      throw err;
    }
  }
  return gameModel!.findById(id);
}

async function dsGuidesByGame(gameId: string): Promise<Guide[]> {
  if (useRemote) {
    const r = await api<{ data: Guide[] }>(`/api/games/${encodeURIComponent(gameId)}/guides`);
    return r.data;
  }
  return guideModel!.findByGameId(gameId);
}

async function dsBrowseGuides(
  filters: GuideFilters,
  limit: number,
  offset: number
): Promise<{ guides: GuideSummaryRow[]; total: number }> {
  if (useRemote) {
    const params = new URLSearchParams();
    if (filters.platform) params.set('platform', filters.platform);
    if (filters.tags && filters.tags.length) {
      params.set('tags', filters.tags.join(','));
      params.set('tagMatch', filters.tagMatch ?? 'any');
    }
    const page = Math.floor(offset / limit) + 1;
    params.set('page', String(page));
    params.set('limit', String(limit));
    const r = await api<{ data: GuideSummaryRow[]; pagination: { total: number } }>(
      `/api/guides?${params.toString()}`
    );
    return { guides: r.data, total: r.pagination.total };
  }
  return {
    guides: guideModel!.findAllSummaryFiltered(filters, limit, offset),
    total: guideModel!.getFilteredCount(filters),
  };
}

class UnknownGameError extends Error {
  constructor(public readonly game: string, public readonly suggestions: GameMatch[]) {
    super(`No game matches "${game}"`);
  }
}

async function dsFindGames(query: string, limit: number): Promise<GameMatch[]> {
  if (useRemote) {
    const r = await api<{ data: GameMatch[] }>(`/api/games/find?q=${encodeURIComponent(query)}&limit=${limit}`);
    return r.data;
  }
  return passageService!.findGames(query, limit);
}

// Resolve an id-or-title reference to game rows. Throws UnknownGameError.
async function dsResolveGames(ref: string): Promise<GameMatch[]> {
  if (!useRemote) {
    try {
      return passageService!.resolveGame(ref);
    } catch (err) {
      if (err instanceof GameNotFoundError) {
        throw new UnknownGameError(ref, passageService!.findGames(ref.split(/\s+/)[0] ?? '', 5));
      }
      throw err;
    }
  }
  const byId = await dsGetGame(ref).catch(() => null);
  const candidates = await dsFindGames(byId ? byId.title : ref, 50);
  if (byId) {
    const row = candidates.find(g => g.id === byId.id);
    return [row ?? { id: byId.id, title: byId.title, platform: byId.platform ?? null, guide_count: 0 }];
  }
  if (candidates.length === 0) throw new UnknownGameError(ref, await dsFindGames(ref.split(/\s+/)[0] ?? '', 5));
  // /find ranks exact-title rows first; keep every row sharing the top title
  // (the same game is often catalogued once per platform).
  const top = candidates[0].title.toLowerCase();
  return candidates.filter(g => g.title.toLowerCase() === top);
}

async function dsSearchPassages(query: string, game: string | undefined, topK: number): Promise<PassageSearchResult> {
  if (useRemote) {
    try {
      return await apiPost<PassageSearchResult>('/api/guides/passages', { query, top_k: topK, ...(game ? { game } : {}) });
    } catch (err: any) {
      if (err.status === 404 && err.body?.code === 'GAME_NOT_FOUND') {
        throw new UnknownGameError(game ?? '', err.body.suggestions ?? []);
      }
      throw err;
    }
  }
  try {
    return await passageService!.searchPassages({ query, game, topK });
  } catch (err) {
    if (err instanceof GameNotFoundError) {
      throw new UnknownGameError(err.game, passageService!.findGames(err.game.split(/\s+/)[0] ?? '', 5));
    }
    throw err;
  }
}

async function dsSearchInGuide(guideId: string, query: string, limit: number): Promise<GuideSearchResult | null> {
  if (useRemote) {
    try {
      return await api<GuideSearchResult>(
        `/api/guides/${encodeURIComponent(guideId)}/search?q=${encodeURIComponent(query)}&limit=${limit}`
      );
    } catch (err: any) {
      if (err.status === 404) return null;
      throw err;
    }
  }
  return passageService!.searchInGuide(guideId, query, limit);
}

async function dsGetStats() {
  if (useRemote) {
    const [guidesPage, gamesPage, guideFilters, gameFilters] = await Promise.all([
      api<{ pagination: { total: number } }>(`/api/guides?limit=1`),
      api<{ pagination: { total: number } }>(`/api/games?limit=1`),
      api<{ platforms: string[]; tags: string[] }>(`/api/guides/filters`),
      api<{ platforms: string[] }>(`/api/games/filters`),
    ]);
    return {
      totalGuides: guidesPage.pagination.total,
      totalGames: gamesPage.pagination.total,
      guidePlatforms: guideFilters.platforms,
      guideTags: guideFilters.tags,
      gamePlatforms: gameFilters.platforms,
    };
  }
  return {
    totalGuides: guideModel!.getTotalCount(),
    totalGames: gameModel!.getTotalCount(),
    guidePlatforms: guideModel!.getDistinctPlatforms(),
    guideTags: guideModel!.getDistinctTags(),
    gamePlatforms: gameModel!.getDistinctPlatforms(),
  };
}

// --- Helpers ---

function parseMetadata(guide: Guide): GuideMetadata | null {
  if (!guide.metadata) return null;
  try {
    return JSON.parse(guide.metadata);
  } catch {
    return null;
  }
}

function formatGuideSummary(guide: Guide | (Omit<Guide, 'content'> & { content_length?: number })) {
  const meta = 'metadata' in guide && guide.metadata ? (() => {
    try { return JSON.parse(guide.metadata as string); } catch { return null; }
  })() : null;

  return {
    id: guide.id,
    title: guide.title,
    format: guide.format,
    file_path: guide.file_path,
    game_id: guide.game_id ?? null,
    content_length: 'content_length' in guide
      ? (guide as any).content_length
      : 'content' in guide ? (guide as Guide).content.length : undefined,
    platform: meta?.platform ?? null,
    author: meta?.author ?? null,
    tags: meta?.tags ?? [],
    summary: meta?.summary ?? null,
    game_name: meta?.gameName ?? null,
  };
}

function snapToLineEnd(content: string, offset: number, length: number): { chunk: string; actualEnd: number } {
  const end = Math.min(offset + length, content.length);
  if (end >= content.length) {
    return { chunk: content.substring(offset), actualEnd: content.length };
  }
  // Find the nearest newline after the end position
  const nextNewline = content.indexOf('\n', end);
  const snapEnd = nextNewline === -1 ? end : nextNewline + 1;
  return { chunk: content.substring(offset, snapEnd), actualEnd: snapEnd };
}

const text = (t: string, isError = false) => ({
  content: [{ type: 'text' as const, text: t }],
  ...(isError && { isError: true }),
});

function gameLabel(g: { title: string; platform: string | null }): string {
  return g.platform ? `${g.title} (${g.platform})` : g.title;
}

function formatGameList(games: GameMatch[]): string {
  return games
    .map(g => `- ${gameLabel(g)} — ${g.guide_count} guide${g.guide_count === 1 ? '' : 's'} — game_id: ${g.id}`)
    .join('\n');
}

function unknownGameMessage(err: UnknownGameError): string {
  return err.suggestions.length > 0
    ? `No game matches "${err.game}". Closest titles in the archive:\n${formatGameList(err.suggestions)}\nRetry with one of these titles or ids, or call find_game with a different spelling.`
    : `No game matches "${err.game}". Call find_game with a shorter or differently spelled title to see what the archive has.`;
}

// --- MCP Server Setup (dynamic import for ESM SDK) ---

const READ_DEFAULT_LENGTH = 8000;

async function main() {
  const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
  const { z } = await import('zod');

  const server = new McpServer({
    name: 'gamefaqs-archive',
    version: '2.0.0',
  });

  // --- Tool: find_game ---
  server.tool(
    'find_game',
    'Look up games in the GameFAQs archive by title. Understands partial titles, abbreviations and numerals ("ff7", "final fantasy 7", "chrono trig"). Returns each matching game with its platform and how many guides it has, best match first. The same game is often listed once per platform. Use this to check that the archive covers a game, or to pick the exact title when a search_passages call reports an unknown game.',
    {
      query: z.string().min(1).describe('Game title or part of one, e.g. "ocarina of time", "mgs2", "diablo 2".'),
      limit: z.number().int().min(1).max(50).default(15).describe('Maximum number of games to return.'),
    },
    async ({ query, limit }) => {
      const games = await dsFindGames(query, limit);
      if (games.length === 0) {
        return text(`No games match "${query}". Try a shorter or differently spelled title.`);
      }
      return text(`${games.length} game${games.length === 1 ? '' : 's'} matching "${query}":\n${formatGameList(games)}`);
    }
  );

  // --- Tool: search_passages ---
  server.tool(
    'search_passages',
    'Primary tool for answering gameplay questions ("how do I beat X", "where is Y", "what does Z do"). Searches inside the guides and returns the most relevant passages in full, each with its guide title, guide_id and character offset. Read the passages and answer from them; they are raw excerpts from fan-written walkthroughs, so check that a passage really is about what was asked before relying on it. Pass `game` whenever you know which game the question is about: a title is enough ("Chrono Trigger"), and it makes results far more precise. Without `game` the tool tries to recognise a game named in the query and otherwise searches every game. Put the specific thing being asked about in the query (boss, item, place, mechanic names) rather than generic words. If the passages are close but cut off, continue reading with read_guide at the passage offset; if they miss, rephrase with different key terms or raise top_k.',
    {
      query: z.string().min(1).max(1000).describe('What to look for, as a question or key terms, e.g. "Psycho Mantis controller port" or "how to open the secret cow level".'),
      game: z.string().optional().describe('Game to search within: a title ("Super Metroid", "final fantasy 7") or a game_id from find_game. Strongly recommended.'),
      top_k: z.number().int().min(1).max(20).default(10).describe('Number of passages to return. Each is roughly 400 tokens.'),
    },
    async ({ query, game, top_k }) => {
      try {
        const result = await dsSearchPassages(query, game, top_k);
        const scopeLine = result.scope.kind === 'game'
          ? `Searched within: ${result.scope.games.map(gameLabel).join('; ')}` +
            (result.scope.source === 'query' ? ' (game recognised from the query — pass `game` to override)' : '')
          : 'Searched across ALL games (no game recognised in the query). Pass `game` for precise results.';

        if (result.passages.length === 0) {
          return text(
            `${scopeLine}\nNo passages found. Try different key terms` +
              (result.scope.kind === 'game' ? ', or list_guides for this game and use search_in_guide on a walkthrough.' : ', or name the game.')
          );
        }

        const blocks = result.passages.map((p, i) => {
          const where = p.offset !== null ? `offset: ${p.offset}` : `passage #${p.chunk_index} (offset unknown)`;
          const gameNote = result.scope.kind === 'game' && result.scope.games.length === 1
            ? ''
            : ` | game: ${p.game_title ?? 'unknown'}`;
          return `=== [${i + 1}] ${p.guide_title}${gameNote} | guide_id: ${p.guide_id} | ${where} ===\n${p.content.replace(/^Game: [^\n]*\n\n/, '').replace(/\r/g, '')}`;
        });
        return text(`${scopeLine}\n${result.passages.length} passages, most relevant first.\n\n${blocks.join('\n\n')}`);
      } catch (err: any) {
        if (err instanceof UnknownGameError) return text(unknownGameMessage(err), true);
        return text(
          `search_passages failed: ${err?.message ?? 'unknown error'}\n` +
            'The embedding service may be unavailable. list_guides, search_in_guide and read_guide do not depend on it and still work.',
          true
        );
      }
    }
  );

  // --- Tool: list_guides ---
  server.tool(
    'list_guides',
    'List the guides the archive holds for one game, with author, tags and length. Use it to pick a specific guide (a full walkthrough, a boss FAQ, an item list) to search with search_in_guide or read with read_guide.',
    {
      game: z.string().min(1).describe('Game title ("Chrono Trigger") or a game_id from find_game.'),
    },
    async ({ game }) => {
      try {
        const games = await dsResolveGames(game);
        const sections: string[] = [];
        for (const g of games) {
          const guides = (await dsGuidesByGame(g.id)).map(formatGuideSummary);
          guides.sort((a, b) => (b.content_length ?? 0) - (a.content_length ?? 0));
          const lines = guides.map(gd => {
            const tags = gd.tags.length ? ` | tags: ${gd.tags.join(', ')}` : '';
            return `- ${gd.title} | ${Math.round((gd.content_length ?? 0) / 1000)}k chars${tags} | guide_id: ${gd.id}`;
          });
          sections.push(`${gameLabel(g)} — ${guides.length} guide${guides.length === 1 ? '' : 's'}, longest first:\n${lines.join('\n')}`);
        }
        return text(sections.join('\n\n'));
      } catch (err: any) {
        if (err instanceof UnknownGameError) return text(unknownGameMessage(err), true);
        throw err;
      }
    }
  );

  // --- Tool: search_in_guide ---
  server.tool(
    'search_in_guide',
    'Find where a phrase or set of terms occurs inside one guide. Returns short excerpts, each with a character offset to pass to read_guide. Matching is literal text, tried as an exact phrase first, then as all terms close together, then as any term — so use the words the guide itself would use ("Buster Sword", "Chapter 5-3"), not a question.',
    {
      guide_id: z.string().describe('guide_id from search_passages or list_guides.'),
      query: z.string().min(1).max(200).describe('Phrase or terms to find, e.g. "Holy Glasses" or "krauser knife".'),
      limit: z.number().int().min(1).max(20).default(8).describe('Maximum number of excerpts.'),
    },
    async ({ guide_id, query, limit }) => {
      const result = await dsSearchInGuide(guide_id, query, limit);
      if (!result) {
        return text(`No guide has guide_id "${guide_id}". Take a guide_id from search_passages or list_guides.`, true);
      }
      if (result.hits.length === 0) {
        return text(`"${query}" does not occur in ${result.guide_title}. Try a shorter phrase or a single distinctive word.`);
      }
      const how = result.match === 'phrase'
        ? 'exact phrase'
        : result.match === 'all_terms'
          ? 'all terms within a few lines'
          : 'only some of the terms (no place has all of them)';
      const shown = result.hits.length < result.total_hits ? `, showing first ${result.hits.length}` : '';
      const blocks = result.hits.map(h => `=== offset: ${h.offset} (line ${h.line}) ===\n${h.excerpt}`);
      return text(
        `${result.guide_title} (${result.total_length} chars) — ${result.total_hits} place${result.total_hits === 1 ? '' : 's'} matching ${how}${shown}.\n\n${blocks.join('\n\n')}`
      );
    }
  );

  // --- Tool: read_guide ---
  server.tool(
    'read_guide',
    'Read a guide\'s text starting at a character offset. Use the offset from a search_passages or search_in_guide result to read on from that point (subtract a few hundred to see what came just before), or offset 0 to read from the top, where most guides keep a table of contents. Guides are long — tens of thousands of characters, occasionally millions — so find the right place with a search tool rather than paging through.',
    {
      guide_id: z.string().describe('guide_id from search_passages or list_guides.'),
      offset: z.number().int().min(0).default(0).describe('Character offset to start reading from.'),
      length: z.number().int().min(500).max(50000).default(READ_DEFAULT_LENGTH).describe('Number of characters to return.'),
    },
    async ({ guide_id, offset, length }) => {
      const guide = await dsGetGuide(guide_id);
      if (!guide) {
        return text(`No guide has guide_id "${guide_id}". Take a guide_id from search_passages or list_guides.`, true);
      }
      const totalLength = guide.content.length;
      if (offset >= totalLength) {
        return text(`Offset ${offset} is past the end of ${guide.title} (${totalLength} chars).`, true);
      }
      const { chunk, actualEnd } = snapToLineEnd(guide.content, offset, length);
      const more = actualEnd < totalLength
        ? `continues — next offset: ${actualEnd}`
        : 'end of guide';
      return text(
        `${guide.title} | chars ${offset}–${actualEnd} of ${totalLength} | ${more}\n\n${chunk.replace(/\r/g, '')}`
      );
    }
  );

  // --- Tool: browse_guides ---
  server.tool(
    'browse_guides',
    'Enumerate guides by platform or tag, paginated. Only for requests like "what walkthroughs exist for the Game Boy Advance"; for a question about a game use search_passages, and for one game\'s guides use list_guides.',
    {
      platform: z.string().optional().describe('Platform name exactly as listed by get_archive_stats (e.g. "PlayStation 2").'),
      tags: z.array(z.string()).optional().describe('Tags as listed by get_archive_stats (e.g. ["walkthrough"]).'),
      tag_match: z.enum(['any', 'all']).default('any').describe('Whether a guide needs any or all of the tags.'),
      page: z.number().int().min(1).default(1).describe('Page number.'),
      limit: z.number().int().min(1).max(50).default(20).describe('Guides per page.'),
    },
    async ({ platform, tags, tag_match, page, limit }) => {
      const { guides, total } = await dsBrowseGuides(
        { platform, tags, tagMatch: tag_match as 'any' | 'all' },
        limit,
        (page - 1) * limit
      );
      const totalPages = Math.max(1, Math.ceil(total / limit));
      const lines = guides.map(formatGuideSummary).map(gd => {
        const platformNote = gd.platform ? ` | ${gd.platform}` : '';
        return `- ${gd.title}${platformNote} | ${Math.round((gd.content_length ?? 0) / 1000)}k chars | guide_id: ${gd.id}`;
      });
      return text(`${total} guides, page ${page} of ${totalPages}:\n${lines.join('\n')}`);
    }
  );

  // --- Tool: get_archive_stats ---
  server.tool(
    'get_archive_stats',
    'Size of the archive (guide and game counts) and the platform and tag values that browse_guides accepts.',
    {},
    async () => {
      const stats = await dsGetStats();
      return text(
        JSON.stringify({
          total_guides: stats.totalGuides,
          total_games: stats.totalGames,
          guide_platforms: stats.guidePlatforms,
          game_platforms: stats.gamePlatforms,
          guide_tags: stats.guideTags,
        }, null, 2)
      );
    }
  );

  // Connect transport
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(
    `[MCP] GameFAQs archive server running on stdio (${useRemote ? `remote: ${apiUrl}` : 'local DB'})`
  );
}

main().catch((err) => {
  console.error('[MCP] Fatal error:', err);
  process.exit(1);
});

// Graceful shutdown
const shutdown = () => {
  if (!useRemote) Database.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
