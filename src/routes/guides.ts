import { Router, Request, Response, NextFunction } from 'express';
import DefaultGuideModel from '../models/Guide';
import { config } from '../config';
import type { IGuideModel, GuideFilters } from '../interfaces/IGuideModel';
import type { AnswerService } from '../services/AnswerService';
import type { RetrievalService } from '../services/RetrievalService';
import type { SessionContextService } from '../services/SessionContextService';
import { GameNotFoundError, type PassageSearchService } from '../services/PassageSearchService';
import { createSlidingWindowRateLimiter } from '../middleware/rateLimit';
import { createAdminAuth } from '../middleware/adminAuth';

export interface GuidesRouterDeps {
  guideModel: IGuideModel;
  // Optional: tests and the legacy default export can omit this. When omitted,
  // POST /answer responds with 503 ("answer service not configured").
  answerService?: AnswerService;
  sessionContextService?: SessionContextService;
  // Optional: enables POST /_debug_retrieve for diagnosing per-source
  // retrieval behavior. Route is gated behind ADMIN_TOKEN when set.
  retrievalService?: RetrievalService;
  // Optional: enables POST /passages and GET /:id/search (the retrieval
  // surface the MCP server proxies to). 503 when omitted.
  passageService?: PassageSearchService;
}

const PASSAGES_MAX_TOP_K = 20;
const PASSAGES_DEFAULT_TOP_K = 10;

/**
 * Sanitize a string for use in Content-Disposition filename to prevent
 * header injection (CRLF, quotes, backslash).
 */
function sanitizeContentDispositionFilename(filename: string): string {
  return filename
    .replace(/\\/g, '_')
    .replace(/"/g, "'")
    .replace(/\r/g, '')
    .replace(/\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim() || 'download';
}

interface ParsedQuestionBody {
  question: string;
  filters: { gameId?: string; platform?: string; genre?: string; tags?: string[]; tagMatch?: 'any' | 'all' };
  topK: number;
}

/**
 * Validate the question/filters/top_k portion of an /answer or /retrieve body.
 * Writes the 400 response and returns null on invalid input.
 */
function parseQuestionBody(req: Request, res: Response): ParsedQuestionBody | null {
  const { question, game_id, platform, genre, tags, tag_match, top_k } = req.body ?? {};

  if (typeof question !== 'string' || question.trim().length === 0) {
    res.status(400).json({ error: 'question is required' });
    return null;
  }
  if (question.length > 1000) {
    res.status(400).json({ error: 'question must be 1000 characters or fewer' });
    return null;
  }
  if (game_id !== undefined && typeof game_id !== 'string') {
    res.status(400).json({ error: 'game_id must be a string' });
    return null;
  }
  if (platform !== undefined && typeof platform !== 'string') {
    res.status(400).json({ error: 'platform must be a string' });
    return null;
  }
  if (genre !== undefined && typeof genre !== 'string') {
    res.status(400).json({ error: 'genre must be a string' });
    return null;
  }
  if (tags !== undefined && (!Array.isArray(tags) || !tags.every(t => typeof t === 'string'))) {
    res.status(400).json({ error: 'tags must be an array of strings' });
    return null;
  }
  if (tag_match !== undefined && tag_match !== 'any' && tag_match !== 'all') {
    res.status(400).json({ error: "tag_match must be 'any' or 'all'" });
    return null;
  }
  let topK = config.ragTopK;
  if (top_k !== undefined) {
    if (typeof top_k !== 'number' || !Number.isInteger(top_k) || top_k < 1 || top_k > 20) {
      res.status(400).json({ error: 'top_k must be an integer between 1 and 20' });
      return null;
    }
    topK = top_k;
  }
  return {
    question: question.trim(),
    filters: { gameId: game_id, platform, genre, tags, tagMatch: tag_match },
    topK,
  };
}

export function createGuidesRouter(deps: GuidesRouterDeps): Router {
  const router = Router();
  const { guideModel, answerService, retrievalService, sessionContextService, passageService } = deps;

  // Sliding-window rate limiter, scoped to /answer only (other guide endpoints
  // are unaffected). Per-router instance so each test app gets its own store.
  const answerRateLimiter = createSlidingWindowRateLimiter({
    windowMs: 60_000,
    max: config.answerRateLimitPerMin,
  });

  // POST /api/guides/answer — RAG question answering over the indexed guides.
  // Defined before /:id so Express doesn't route the literal "answer" through
  // the :id handler.
  router.post('/answer', answerRateLimiter, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = parseQuestionBody(req, res);
      if (!parsed) return;
      const { session_id, clear_context } = req.body ?? {};

      if (session_id !== undefined && typeof session_id !== 'string') {
        res.status(400).json({ error: 'session_id must be a string' });
        return;
      }
      if (clear_context !== undefined && typeof clear_context !== 'boolean') {
        res.status(400).json({ error: 'clear_context must be a boolean' });
        return;
      }

      if (!answerService) {
        res.status(503).json({ error: 'Answer service not configured' });
        return;
      }

      try {
        const sessionId = typeof session_id === 'string' && session_id.trim() ? session_id.trim() : undefined;
        if (clear_context && sessionId && sessionContextService) {
          sessionContextService.clear(sessionId);
        }
        const ctx = sessionId && sessionContextService ? sessionContextService.get(sessionId) : undefined;
        const result = await answerService.answer(
          parsed.question,
          parsed.filters,
          parsed.topK,
          { establishedGameId: ctx?.establishedGameId, recentTurns: ctx?.turns }
        );
        if (sessionId && sessionContextService) {
          sessionContextService.appendTurn(sessionId, { role: 'user', text: parsed.question });
          sessionContextService.appendTurn(sessionId, { role: 'assistant', text: result.answer });
          if (result.extraction.status === 'confident') {
            sessionContextService.setGame(sessionId, result.extraction.gameId);
          }
        }
        res.json(result);
      } catch (err: any) {
        // Distinguish embedding-host failures from synthesis-host failures so
        // operators can tell which Ollama is down.
        const message = err?.message ?? '';
        if (message.startsWith('Embedding API error') || message.includes('Embedding dim mismatch') || message === 'TIMEOUT') {
          console.error(`[${new Date().toISOString()}] [Answer] embedding error: ${message}`);
          res.status(503).json({ error: 'Embedding service unavailable' });
          return;
        }
        if (message.startsWith('Synthesis API error')) {
          console.error(`[${new Date().toISOString()}] [Answer] synthesis error: ${message}`);
          res.status(503).json({ error: 'Synthesis service unavailable' });
          return;
        }
        next(err);
      }
    } catch (error) {
      next(error);
    }
  });

  // POST /api/guides/retrieve — the answer pipeline WITHOUT synthesis:
  // extraction → game filter → hybrid retrieval → sibling rescue. Returns the
  // fused citations (excerpt only, no full chunk content) plus the extraction
  // outcome and any pre-synthesis refusal. This is what the retrieval
  // benchmark scores against: fast, deterministic, and unaffected by the
  // synthesis model. Admin-gated like _debug_retrieve (open when ADMIN_TOKEN
  // is unset). Body: same question/filter/top_k shape as /answer.
  router.post('/retrieve', createAdminAuth(), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = parseQuestionBody(req, res);
      if (!parsed) return;

      if (!answerService) {
        res.status(503).json({ error: 'Answer service not configured' });
        return;
      }

      try {
        const result = await answerService.retrieveForQuestion(parsed.question, parsed.filters, parsed.topK);
        res.json({
          citations: result.citations.map(c => ({
            guide_id: c.guide_id,
            guide_title: c.guide_title,
            game_id: c.game_id,
            game_title: c.game_title,
            chunk_id: c.chunk_id,
            chunk_index: c.chunk_index,
            excerpt: c.excerpt,
            score: c.score,
          })),
          extraction: result.extraction,
          refusal: result.refusal,
          game_id_used: result.game_id_used,
          timing_ms: { embed: Math.round(result.embedMs), retrieve: Math.round(result.retrieveMs) },
        });
      } catch (err: any) {
        const message = err?.message ?? '';
        if (message.startsWith('Embedding API error') || message.includes('Embedding dim mismatch') || message === 'TIMEOUT') {
          console.error(`[${new Date().toISOString()}] [Retrieve] embedding error: ${message}`);
          res.status(503).json({ error: 'Embedding service unavailable' });
          return;
        }
        next(err);
      }
    } catch (error) {
      next(error);
    }
  });

  // POST /api/guides/passages — ranked guide passages, returned in full, for
  // agent clients that do their own reasoning (the MCP server). No synthesis
  // and no refusal gate: `scope` reports which game(s) the search was limited
  // to, or that it ran across the whole archive.
  // Body: { query: string, game?: string (id or title), top_k?: 1..20 }
  const passagesRateLimiter = createSlidingWindowRateLimiter({
    windowMs: 60_000,
    max: config.passagesRateLimitPerMin,
  });
  router.post('/passages', passagesRateLimiter, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { query, game, top_k } = req.body ?? {};
      if (typeof query !== 'string' || query.trim().length === 0) {
        res.status(400).json({ error: 'query is required' });
        return;
      }
      if (query.length > 1000) {
        res.status(400).json({ error: 'query must be 1000 characters or fewer' });
        return;
      }
      if (game !== undefined && typeof game !== 'string') {
        res.status(400).json({ error: 'game must be a string (game id or title)' });
        return;
      }
      let topK = PASSAGES_DEFAULT_TOP_K;
      if (top_k !== undefined) {
        if (typeof top_k !== 'number' || !Number.isInteger(top_k) || top_k < 1 || top_k > PASSAGES_MAX_TOP_K) {
          res.status(400).json({ error: `top_k must be an integer between 1 and ${PASSAGES_MAX_TOP_K}` });
          return;
        }
        topK = top_k;
      }
      if (!passageService) {
        res.status(503).json({ error: 'Passage search not configured' });
        return;
      }
      try {
        res.json(await passageService.searchPassages({ query, game, topK }));
      } catch (err: any) {
        if (err instanceof GameNotFoundError) {
          res.status(404).json({
            error: err.message,
            code: err.code,
            suggestions: passageService.findGames(err.game.split(/\s+/)[0] ?? '', 5),
          });
          return;
        }
        const message = err?.message ?? '';
        if (message.startsWith('Embedding API error') || message.includes('Embedding dim mismatch') || message === 'TIMEOUT') {
          console.error(`[${new Date().toISOString()}] [Passages] embedding error: ${message}`);
          res.status(503).json({ error: 'Embedding service unavailable' });
          return;
        }
        next(err);
      }
    } catch (error) {
      next(error);
    }
  });

  // GET /api/guides/keyword-search?game=...&q=...&limit=8 — literal keyword
  // search across EVERY guide of a game (no embedding model involved).
  // Excerpts where all the words sit close together come first.
  router.get('/keyword-search', (req: Request, res: Response, next: NextFunction) => {
    try {
      const { game, q } = req.query;
      if (typeof q !== 'string' || q.trim().length === 0) {
        res.status(400).json({ error: 'Search query is required' });
        return;
      }
      if (typeof game !== 'string' || game.trim().length === 0) {
        res.status(400).json({ error: 'game is required (a title or game id)' });
        return;
      }
      if (!passageService) {
        res.status(503).json({ error: 'Passage search not configured' });
        return;
      }
      const limit = Math.min(20, Math.max(1, parseInt(req.query.limit as string) || 8));
      try {
        res.json(passageService.searchInGame(game, q, limit));
      } catch (err: any) {
        if (err instanceof GameNotFoundError) {
          res.status(404).json({
            error: err.message,
            code: err.code,
            suggestions: passageService.findGames(err.game.split(/\s+/)[0] ?? '', 5),
          });
          return;
        }
        next(err);
      }
    } catch (error) {
      next(error);
    }
  });

  // GET /api/guides/:id/search?q=...&limit=8 — find where a phrase or set of
  // terms occurs inside one guide. Returns excerpts with character offsets
  // usable as the start of a content read.
  router.get('/:id/search', (req: Request<{ id: string }>, res: Response, next: NextFunction) => {
    try {
      const q = req.query.q;
      if (typeof q !== 'string' || q.trim().length === 0) {
        res.status(400).json({ error: 'Search query is required' });
        return;
      }
      if (!passageService) {
        res.status(503).json({ error: 'Passage search not configured' });
        return;
      }
      const limit = Math.min(20, Math.max(1, parseInt(req.query.limit as string) || 8));
      const result = passageService.searchInGuide(req.params.id, q, limit);
      if (!result) {
        res.status(404).json({ error: 'Guide not found' });
        return;
      }
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  // Per-source retrieval inspection (no fusion, no synth) — diagnostic-only.
  // Gated behind ADMIN_TOKEN: with the env var set, callers must pass
  // `Authorization: Bearer <token>` or `?token=`. With the env var unset, the
  // route is open (matches the rest of the admin auth model). Body:
  // { question: string, k?: number }
  router.post('/_debug_retrieve', createAdminAuth(), async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!retrievalService) {
        res.status(503).json({ error: 'retrieval service not configured' });
        return;
      }
      const { question, k } = req.body ?? {};
      if (typeof question !== 'string' || !question.trim()) {
        res.status(400).json({ error: 'question is required' });
        return;
      }
      const out = await retrievalService.debugSources(question.trim(), typeof k === 'number' ? k : 20);
      res.json(out);
    } catch (err) {
      next(err);
    }
  });

  // GET /api/guides - List all guides (paginated, with optional filters)
  router.get('/', (req: Request, res: Response, next: NextFunction) => {
    try {
      const page = Math.max(1, parseInt(req.query.page as string) || 1);
      const limit = Math.min(
        config.maxPageSize,
        Math.max(1, parseInt(req.query.limit as string) || config.defaultPageSize)
      );
      const offset = (page - 1) * limit;

      // Parse filter parameters
      const platform = req.query.platform as string | undefined;
      const tagsParam = req.query.tags as string | undefined;
      const tagMatch = req.query.tagMatch === 'all' ? 'all' : 'any';
      const tags = tagsParam ? tagsParam.split(',').map(t => t.trim()).filter(Boolean) : undefined;

      const hasFilters = platform || (tags && tags.length > 0);
      const filters: GuideFilters = { platform, tags, tagMatch };

      // Use filtered or unfiltered query based on presence of filters
      const guides = hasFilters
        ? guideModel.findAllSummaryFiltered(filters, limit, offset)
        : guideModel.findAllSummary(limit, offset);
      const total = hasFilters
        ? guideModel.getFilteredCount(filters)
        : guideModel.getTotalCount();

      res.json({
        data: guides,
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit),
        },
        ...(hasFilters && { filters: { platform, tags, tagMatch } }),
      });
    } catch (error) {
      next(error);
    }
  });

  // GET /api/guides/filters - Get available filter options
  router.get('/filters', (req: Request, res: Response, next: NextFunction) => {
    try {
      const platforms = guideModel.getDistinctPlatforms();
      const tags = guideModel.getDistinctTags();

      res.json({
        platforms,
        tags,
      });
    } catch (error) {
      next(error);
    }
  });

  // GET /api/guides/search - Search guides
  // Returns results separated by match type: guides (title/tags) vs content
  router.get('/search', (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = req.query.q as string;

      if (!query || query.trim().length === 0) {
        res.status(400).json({ error: 'Search query is required' });
        return;
      }

      const limit = Math.min(
        config.maxPageSize,
        Math.max(1, parseInt(req.query.limit as string) || 50)
      );

      const results = guideModel.search(query.trim(), limit);

      // Strip content from results
      const stripContent = (guide: any) => ({
        id: guide.id,
        title: guide.title,
        format: guide.format,
        file_path: guide.file_path,
        game_id: guide.game_id,
        metadata: guide.metadata,
        created_at: guide.created_at,
        updated_at: guide.updated_at,
      });

      res.json({
        // Matches on title/tags
        guides: results.guides.map(stripContent),
        // Matches on content only (not already in guides)
        content: results.content.map(stripContent),
        query,
        total: results.guides.length + results.content.length,
      });
    } catch (error) {
      next(error);
    }
  });

  // GET /api/guides/:id - Get single guide by ID (with full content)
  router.get('/:id', (req: Request<{ id: string }>, res: Response, next: NextFunction) => {
    try {
      const guide = guideModel.findById(req.params.id);

      if (!guide) {
        res.status(404).json({ error: 'Guide not found' });
        return;
      }

      res.json({ data: guide });
    } catch (error) {
      next(error);
    }
  });

  // GET /api/guides/:id/read?offset=0&length=8000 - Read part of a guide.
  // Guides run to millions of characters, so agent clients read a window at
  // an offset (from /passages or /:id/search) instead of the whole document.
  // The window is extended to the end of its last line.
  router.get('/:id/read', (req: Request<{ id: string }>, res: Response, next: NextFunction) => {
    try {
      const offset = req.query.offset === undefined ? 0 : Number(req.query.offset);
      const length = req.query.length === undefined ? 8000 : Number(req.query.length);
      if (!Number.isInteger(offset) || offset < 0) {
        res.status(400).json({ error: 'offset must be a non-negative integer' });
        return;
      }
      if (!Number.isInteger(length) || length < 1 || length > 50000) {
        res.status(400).json({ error: 'length must be an integer between 1 and 50000' });
        return;
      }
      const guide = guideModel.findById(req.params.id);
      if (!guide) {
        res.status(404).json({ error: 'Guide not found' });
        return;
      }
      const total = guide.content.length;
      if (offset >= total && total > 0) {
        res.status(400).json({ error: `offset ${offset} is past the end of the guide (${total} characters)` });
        return;
      }
      let end = Math.min(offset + length, total);
      if (end < total) {
        const newline = guide.content.indexOf('\n', end);
        end = newline === -1 ? total : newline + 1;
      }
      res.json({
        guide_id: guide.id,
        title: guide.title,
        offset,
        end,
        total_length: total,
        next_offset: end < total ? end : null,
        content: guide.content.slice(offset, end),
      });
    } catch (error) {
      next(error);
    }
  });

  // GET /api/guides/:id/content - Get only guide content (for downloading)
  router.get('/:id/content', (req: Request<{ id: string }>, res: Response, next: NextFunction) => {
    try {
      const guide = guideModel.findById(req.params.id);

      if (!guide) {
        res.status(404).json({ error: 'Guide not found' });
        return;
      }

      // Set appropriate content type based on format
      const contentTypes: Record<string, string> = {
        txt: 'text/plain; charset=utf-8',
        html: 'text/html; charset=utf-8',
        md: 'text/markdown; charset=utf-8',
        pdf: 'application/pdf',
      };

      res.set('Content-Type', contentTypes[guide.format] || 'text/plain; charset=utf-8');
      // Sanitize filename to prevent header injection (strip ", \r, \n, \)
      const safeFilename = sanitizeContentDispositionFilename(`${guide.title}.${guide.format}`);
      res.set('Content-Disposition', `inline; filename="${safeFilename}"`);
      res.send(guide.content);
    } catch (error) {
      next(error);
    }
  });

  // GET /api/guides/:id/metadata - Get guide metadata
  router.get('/:id/metadata', (req: Request<{ id: string }>, res: Response, next: NextFunction) => {
    try {
      const guide = guideModel.findById(req.params.id);

      if (!guide) {
        res.status(404).json({ error: 'Guide not found' });
        return;
      }

      const metadata = guideModel.getMetadata(req.params.id);

      res.json({
        data: {
          id: guide.id,
          title: guide.title,
          format: guide.format,
          file_path: guide.file_path,
          game_id: guide.game_id,
          metadata,
          created_at: guide.created_at,
          updated_at: guide.updated_at,
        },
      });
    } catch (error) {
      next(error);
    }
  });

  // PUT /api/guides/:id/position - Update last read position
  router.put('/:id/position', (req: Request<{ id: string }>, res: Response, next: NextFunction) => {
    try {
      const { position } = req.body;

      if (typeof position !== 'number' || position < 0) {
        res.status(400).json({ error: 'Invalid position' });
        return;
      }

      const success = guideModel.updateLastReadPosition(req.params.id, position);

      if (!success) {
        res.status(404).json({ error: 'Guide not found' });
        return;
      }

      res.json({ success: true });
    } catch (error) {
      next(error);
    }
  });

  return router;
}

// Default router using singleton for backward compatibility
export default createGuidesRouter({ guideModel: DefaultGuideModel });
