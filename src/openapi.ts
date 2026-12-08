/**
 * OpenAPI 3.0 spec for GameFAQs Server API.
 * Served at /api-docs for Swagger UI.
 */
export const openApiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'GameFAQs Server API',
    description:
      'REST API for the GameFAQs guide archive. Lists guides and games, full-text search, health checks, and admin status.\n\n' +
      'To answer a gameplay question, call `searchPassages` (POST /api/guides/passages): it returns ranked passages from inside the guides, in full. ' +
      'Use `findGames` to check a title, `searchInGuide` to locate a phrase in one guide, and `readGuide` to read on from an offset.',
    version: '1.1.0',
  },
  servers: [{ url: '/', description: 'Current host' }],
  tags: [
    { name: 'Health', description: 'Health and readiness checks' },
    { name: 'Retrieval', description: 'Passage search for answering gameplay questions (what the MCP server uses)' },
    { name: 'Guides', description: 'GameFAQs guides (list, search, content)' },
    { name: 'Bookmarks', description: 'Bookmarks for guides' },
    { name: 'Notes', description: 'Notes for guides' },
    { name: 'Games', description: 'Games and guides by game' },
    { name: 'Admin', description: 'Admin status (optional token)' },
  ],
  paths: {
    '/api/health': {
      get: {
        tags: ['Health'],
        summary: 'Health check',
        description: 'Returns server health and init stage.',
        responses: {
          '200': {
            description: 'OK',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    status: { type: 'string', example: 'healthy' },
                    initialized: { type: 'boolean' },
                    initStage: { type: 'string' },
                    uptime: { type: 'number' },
                    timestamp: { type: 'string', format: 'date-time' },
                  },
                },
              },
            },
          },
        },
      },
    },
    '/api/health/ready': {
      get: {
        tags: ['Health'],
        summary: 'Readiness',
        description: 'Kubernetes/Docker readiness. 503 until init complete.',
        responses: {
          '200': { description: 'Ready' },
          '503': { description: 'Not ready' },
        },
      },
    },
    '/api/health/live': {
      get: {
        tags: ['Health'],
        summary: 'Liveness',
        description: 'Kubernetes/Docker liveness. Always 200 if server is up.',
        responses: { '200': { description: 'Live' } },
      },
    },
    '/api/health/stats': {
      get: {
        tags: ['Health'],
        summary: 'Database stats',
        description: 'Guide/game counts and server info when initialized.',
        responses: { '200': { description: 'OK' } },
      },
    },
    '/api/guides': {
      get: {
        tags: ['Guides'],
        summary: 'List guides',
        description: 'Paginated list (summary, no full content).',
        parameters: [
          { name: 'page', in: 'query', schema: { type: 'integer', default: 1 } },
          { name: 'limit', in: 'query', schema: { type: 'integer', default: 20 } },
        ],
        responses: {
          '200': {
            description: 'OK',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    data: { type: 'array', items: { $ref: '#/components/schemas/GuideSummary' } },
                    pagination: { $ref: '#/components/schemas/Pagination' },
                  },
                },
              },
            },
          },
        },
      },
    },
    '/api/guides/passages': {
      post: {
        tags: ['Retrieval'],
        operationId: 'searchPassages',
        summary: 'Search guide passages',
        description:
          'The main retrieval endpoint. Returns the passages most relevant to a question, most relevant first; no answer is generated. ' +
          'Each passage has a ~700-character `excerpt` around the query\'s words (show this when space is short) and the full `content`. ' +
          'Pass `game` when the game is known — a title is enough, in any common form, and it is resolved across platforms and re-release editions. ' +
          'Without `game`, a game named in the query is recognised; failing that, every game is searched and `scope.kind` is `all_games`. ' +
          'When the query contains a word that is rare in the corpus (an item, place or character name), only passages containing it are returned, ' +
          'ordered by how many such words the excerpt holds and how close together they are. A rare word that no guide of the game contains is ' +
          'reported in `keywords.not_found` and `note` instead of returning unrelated passages; a misheard word is corrected when the guides ' +
          'contain a word that sounds the same (`keywords.corrected`). Repeats of the same passage (a guide filed under two platforms) are removed. ' +
          'If the embedding model is unreachable the search still runs on keywords for a single game (503 only when searching all games). ' +
          'Rate limited per IP (`PASSAGES_RATE_LIMIT`, default 120/min).',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/PassageSearchRequest' },
              examples: {
                withGame: { summary: 'Game given by title', value: { query: 'how do I open the secret cow level', game: 'Diablo 2', top_k: 8 } },
                queryOnly: { summary: 'Game recognised from the query', value: { query: 'How do I beat Psycho Mantis in Metal Gear Solid?' } },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Ranked passages',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/PassageSearchResult' } } },
          },
          '400': { description: 'Invalid body (missing query, bad top_k, non-string game)' },
          '404': {
            description: '`game` matched nothing. `suggestions` lists the closest titles.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    error: { type: 'string' },
                    code: { type: 'string', enum: ['GAME_NOT_FOUND'] },
                    suggestions: { type: 'array', items: { $ref: '#/components/schemas/GameMatch' } },
                  },
                },
              },
            },
          },
          '429': { description: 'Rate limit exceeded' },
          '503': { description: 'Embedding service unavailable, or passage search not configured' },
        },
      },
    },
    '/api/guides/keyword-search': {
      get: {
        tags: ['Retrieval'],
        operationId: 'searchInGame',
        summary: 'Find a word or words across every guide of a game',
        description:
          'Literal keyword search over all guides of one game in a single call (no embedding model involved). ' +
          'Excerpts where all the words occur close together come first; `match` says whether any place held them all, ' +
          'and `not_found` lists words no guide of the game contains. Duplicated passages are returned once.',
        parameters: [
          { name: 'game', in: 'query', required: true, schema: { type: 'string' }, description: 'Game title or id' },
          { name: 'q', in: 'query', required: true, schema: { type: 'string' }, description: 'Word or words, e.g. "skooma Balmora"' },
          { name: 'limit', in: 'query', schema: { type: 'integer', default: 8, minimum: 1, maximum: 20 } },
        ],
        responses: {
          '200': {
            description: 'Hits (`hits` is empty and `match` is `none` when no guide contains any of the words)',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/GameSearchResult' } } },
          },
          '400': { description: 'q and game are required' },
          '404': { description: '`game` matched nothing; `suggestions` lists the closest titles' },
          '503': { description: 'Passage search not configured' },
        },
      },
    },
    '/api/guides/{id}/search': {
      get: {
        tags: ['Retrieval'],
        operationId: 'searchInGuide',
        summary: 'Find a phrase inside one guide',
        description:
          'Literal text search within a single guide. Tries the exact phrase first, then all terms within a few lines, then any term; `match` says which applied. ' +
          'Returns excerpts with character offsets for `readGuide`. Use words the guide itself would use, not a question.',
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'Guide id' },
          { name: 'q', in: 'query', required: true, schema: { type: 'string' }, description: 'Phrase or terms, e.g. "Holy Glasses"' },
          { name: 'limit', in: 'query', schema: { type: 'integer', default: 8, minimum: 1, maximum: 20 }, description: 'Maximum excerpts' },
        ],
        responses: {
          '200': {
            description: 'Search result (`hits` is empty and `match` is `none` when nothing matched)',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/GuideSearchResult' } } },
          },
          '400': { description: 'Search query is required' },
          '404': { description: 'Guide not found' },
          '503': { description: 'Passage search not configured' },
        },
      },
    },
    '/api/guides/{id}/read': {
      get: {
        tags: ['Retrieval'],
        operationId: 'readGuide',
        summary: 'Read part of a guide',
        description:
          'Returns a window of the guide text starting at a character offset, extended to the end of its last line. ' +
          'Use an `offset` from `searchPassages` or `searchInGuide` to read on from a hit; follow `next_offset` to continue. ' +
          'Guides are long (tens of thousands of characters, occasionally millions), so prefer this to fetching the whole guide.',
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'Guide id' },
          { name: 'offset', in: 'query', schema: { type: 'integer', default: 0, minimum: 0 }, description: 'Character offset to start at' },
          { name: 'length', in: 'query', schema: { type: 'integer', default: 8000, minimum: 1, maximum: 50000 }, description: 'Characters to return' },
        ],
        responses: {
          '200': {
            description: 'Guide text window',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/GuideReadResult' } } },
          },
          '400': { description: 'Invalid offset or length, or offset past the end of the guide' },
          '404': { description: 'Guide not found' },
        },
      },
    },
    '/api/guides/search': {
      get: {
        tags: ['Guides'],
        summary: 'Search guides',
        description: 'Full-text search. Requires query `q`.',
        parameters: [
          { name: 'q', in: 'query', required: true, schema: { type: 'string' } },
          { name: 'limit', in: 'query', schema: { type: 'integer', default: 50 } },
        ],
        responses: {
          '200': { description: 'OK' },
          '400': { description: 'Search query is required' },
        },
      },
    },
    '/api/guides/{id}': {
      get: {
        tags: ['Guides'],
        summary: 'Get guide by ID',
        description: 'Full guide including content.',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': { description: 'OK' },
          '404': { description: 'Guide not found' },
        },
      },
    },
    '/api/guides/{id}/content': {
      get: {
        tags: ['Guides'],
        summary: 'Get guide content only',
        description: 'Raw content (text/html/md) for download.',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': { description: 'OK' },
          '404': { description: 'Guide not found' },
        },
      },
    },
    '/api/guides/{id}/metadata': {
      get: {
        tags: ['Guides'],
        summary: 'Get guide metadata',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': { description: 'OK' },
          '404': { description: 'Guide not found' },
        },
      },
    },
    '/api/guides/{id}/position': {
      put: {
        tags: ['Guides'],
        summary: 'Update last read position',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          content: {
            'application/json': {
              schema: { type: 'object', required: ['position'], properties: { position: { type: 'number', minimum: 0 } } },
            },
          },
        },
        responses: {
          '200': { description: 'OK' },
          '400': { description: 'Invalid position' },
          '404': { description: 'Guide not found' },
        },
      },
    },
    '/api/guides/{guideId}/bookmarks': {
      get: {
        tags: ['Bookmarks'],
        summary: 'List bookmarks for a guide',
        parameters: [{ name: 'guideId', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': {
            description: 'OK',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    data: { type: 'array', items: { $ref: '#/components/schemas/Bookmark' } },
                  },
                },
              },
            },
          },
          '404': { description: 'Guide not found' },
        },
      },
      post: {
        tags: ['Bookmarks'],
        summary: 'Create bookmark',
        parameters: [{ name: 'guideId', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['position'],
                properties: {
                  position: { type: 'number', minimum: 0 },
                  name: { type: 'string', nullable: true },
                  page_reference: { type: 'string', nullable: true },
                  is_last_read: { type: 'boolean', default: false },
                },
              },
            },
          },
        },
        responses: {
          '201': {
            description: 'Created',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    data: { $ref: '#/components/schemas/Bookmark' },
                  },
                },
              },
            },
          },
          '400': { description: 'Invalid position' },
          '404': { description: 'Guide not found' },
        },
      },
    },
    '/api/guides/{guideId}/bookmarks/{id}': {
      delete: {
        tags: ['Bookmarks'],
        summary: 'Delete bookmark',
        parameters: [
          { name: 'guideId', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
        ],
        responses: {
          '200': { description: 'OK' },
          '404': { description: 'Guide or bookmark not found' },
        },
      },
    },
    '/api/guides/{guideId}/notes': {
      get: {
        tags: ['Notes'],
        summary: 'List notes for a guide',
        parameters: [{ name: 'guideId', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': {
            description: 'OK',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    data: { type: 'array', items: { $ref: '#/components/schemas/Note' } },
                  },
                },
              },
            },
          },
          '404': { description: 'Guide not found' },
        },
      },
      post: {
        tags: ['Notes'],
        summary: 'Create note',
        parameters: [{ name: 'guideId', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['content'],
                properties: {
                  position: { type: 'number', minimum: 0, nullable: true },
                  content: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          '201': {
            description: 'Created',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    data: { $ref: '#/components/schemas/Note' },
                  },
                },
              },
            },
          },
          '400': { description: 'Invalid content or position' },
          '404': { description: 'Guide not found' },
        },
      },
    },
    '/api/guides/{guideId}/notes/{id}': {
      put: {
        tags: ['Notes'],
        summary: 'Update note',
        parameters: [
          { name: 'guideId', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
        ],
        requestBody: {
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  position: { type: 'number', minimum: 0, nullable: true },
                  content: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'OK',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    data: { $ref: '#/components/schemas/Note' },
                  },
                },
              },
            },
          },
          '400': { description: 'Invalid content or position' },
          '404': { description: 'Guide or note not found' },
        },
      },
      delete: {
        tags: ['Notes'],
        summary: 'Delete note',
        parameters: [
          { name: 'guideId', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
        ],
        responses: {
          '200': { description: 'OK' },
          '404': { description: 'Guide or note not found' },
        },
      },
    },
    '/api/games': {
      get: {
        tags: ['Games'],
        summary: 'List games',
        description: 'Paginated list.',
        parameters: [
          { name: 'page', in: 'query', schema: { type: 'integer', default: 1 } },
          { name: 'limit', in: 'query', schema: { type: 'integer', default: 20 } },
        ],
        responses: { '200': { description: 'OK' } },
      },
    },
    '/api/games/with-guides': {
      get: {
        tags: ['Games'],
        summary: 'List games with guide counts',
        responses: { '200': { description: 'OK' } },
      },
    },
    '/api/games/find': {
      get: {
        tags: ['Retrieval'],
        operationId: 'findGames',
        summary: 'Find games by title, abbreviation or numeral',
        description:
          'Alias-aware game lookup: understands partial titles, abbreviations and numerals ("ff7", "final fantasy 7", "chrono trig"). ' +
          'Returns each match with its platform and guide count, best match first. The same game is often listed once per platform. ' +
          'Prefer this to /api/games/search, which is a plain substring match.',
        parameters: [
          { name: 'q', in: 'query', required: true, schema: { type: 'string' }, description: 'Game title or part of one' },
          { name: 'limit', in: 'query', schema: { type: 'integer', default: 15, minimum: 1, maximum: 50 } },
        ],
        responses: {
          '200': {
            description: 'Matching games',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    data: { type: 'array', items: { $ref: '#/components/schemas/GameMatch' } },
                    query: { type: 'string' },
                    total: { type: 'integer' },
                  },
                },
              },
            },
          },
          '400': { description: 'Search query is required' },
          '503': { description: 'Game lookup not configured' },
        },
      },
    },
    '/api/games/search': {
      get: {
        tags: ['Games'],
        summary: 'Search games by title',
        parameters: [{ name: 'q', in: 'query', required: true, schema: { type: 'string' } }],
        responses: {
          '200': { description: 'OK' },
          '400': { description: 'Search query is required' },
        },
      },
    },
    '/api/games/{id}': {
      get: {
        tags: ['Games'],
        summary: 'Get game by ID',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': { description: 'OK' },
          '404': { description: 'Game not found' },
        },
      },
    },
    '/api/games/{id}/guides': {
      get: {
        tags: ['Games'],
        summary: 'Get guides for a game',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': { description: 'OK' },
          '404': { description: 'Game not found' },
        },
      },
    },
    '/api/games/{id}/status': {
      put: {
        tags: ['Games'],
        summary: 'Update game status',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['status'],
                properties: {
                  status: { type: 'string', enum: ['in_progress', 'completed', 'not_started'] },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'OK' },
          '400': { description: 'Invalid status' },
          '404': { description: 'Game not found' },
        },
      },
    },
    '/api/games/{id}/completion': {
      put: {
        tags: ['Games'],
        summary: 'Update completion percentage',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['percentage'],
                properties: { percentage: { type: 'number', minimum: 0, maximum: 100 } },
              },
            },
          },
        },
        responses: {
          '200': { description: 'OK' },
          '400': { description: 'Invalid percentage' },
          '404': { description: 'Game not found' },
        },
      },
    },
    '/api/admin/status': {
      get: {
        tags: ['Admin'],
        summary: 'Admin status',
        description: 'Detailed status. If ADMIN_TOKEN is set, use query param `?token=...` or Bearer header.',
        parameters: [{ name: 'token', in: 'query', schema: { type: 'string' }, description: 'Admin token (if required)' }],
        responses: {
          '200': { description: 'OK' },
          '401': { description: 'Unauthorized (token required)' },
        },
      },
    },
    '/api/admin/stats': {
      get: {
        tags: ['Admin'],
        summary: 'Admin stats',
        parameters: [{ name: 'token', in: 'query', schema: { type: 'string' } }],
        responses: {
          '200': { description: 'OK' },
          '401': { description: 'Unauthorized' },
        },
      },
    },
  },
  components: {
    schemas: {
      GameMatch: {
        type: 'object',
        required: ['id', 'title', 'platform', 'guide_count'],
        properties: {
          id: { type: 'string', description: 'Game id; accepted wherever a game is asked for' },
          title: { type: 'string' },
          platform: { type: 'string', nullable: true },
          guide_count: { type: 'integer', description: 'Number of guides the archive holds for this game entry' },
        },
      },
      PassageSearchRequest: {
        type: 'object',
        required: ['query'],
        properties: {
          query: { type: 'string', maxLength: 1000, description: 'What to look for, as a question or key terms. Name the specific boss, item, place or mechanic.' },
          game: { type: 'string', description: 'Game to search within: a title ("Super Metroid", "final fantasy 7") or a game id. Strongly recommended.' },
          top_k: { type: 'integer', minimum: 1, maximum: 20, default: 10, description: 'Number of passages (each roughly 400 tokens)' },
        },
      },
      Passage: {
        type: 'object',
        required: ['guide_id', 'guide_title', 'chunk_index', 'offset', 'content', 'score'],
        properties: {
          guide_id: { type: 'string' },
          guide_title: { type: 'string', description: 'Game title, with the guide author when known' },
          game_id: { type: 'string', nullable: true },
          game_title: { type: 'string', nullable: true },
          chunk_index: { type: 'integer', description: 'Position of the passage within its guide' },
          offset: { type: 'integer', nullable: true, description: 'Character offset of the passage in the guide, for readGuide. Null if it could not be located.' },
          content: { type: 'string', description: 'Full passage text (~1,800 characters). Begins with a "Game: <title>" line added at indexing time.' },
          excerpt: { type: 'string', description: 'The ~700 characters of the passage around the query\'s words' },
          excerpt_offset: { type: 'integer', nullable: true, description: 'Character offset of the excerpt in the guide, for readGuide' },
          matched_terms: { type: 'array', items: { type: 'string' }, description: 'Query words that occur in the excerpt' },
          score: { type: 'number', description: 'Fusion score; only meaningful for ordering within one response' },
        },
      },
      PassageSearchResult: {
        type: 'object',
        required: ['passages', 'scope', 'keywords', 'note', 'timing_ms'],
        properties: {
          passages: { type: 'array', items: { $ref: '#/components/schemas/Passage' } },
          note: { type: 'string', description: 'One line for a reader: which game was searched, and any word that was missing or corrected. Show it first.' },
          keywords: {
            type: 'object',
            description: 'How the query\'s rare words were handled',
            properties: {
              anchors: { type: 'array', items: { type: 'string' }, description: 'Rare words every returned passage was required to contain (at least one of)' },
              not_found: { type: 'array', items: { type: 'string' }, description: 'Rare words no guide in scope contains' },
              corrected: {
                type: 'array',
                items: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } } },
                description: 'Misheard words replaced by a word the guides contain',
              },
            },
          },
          scope: {
            type: 'object',
            description: 'What the search was limited to',
            required: ['kind'],
            properties: {
              kind: { type: 'string', enum: ['game', 'all_games'] },
              source: { type: 'string', enum: ['caller', 'query'], description: 'kind=game only: whether the game came from the `game` field or was recognised in the query' },
              games: { type: 'array', items: { $ref: '#/components/schemas/GameMatch' }, description: 'kind=game only' },
              reason: { type: 'string', description: 'kind=all_games only: why no game was recognised' },
            },
          },
          timing_ms: {
            type: 'object',
            properties: { embed: { type: 'integer' }, retrieve: { type: 'integer' }, total: { type: 'integer' } },
          },
        },
      },
      GameSearchResult: {
        type: 'object',
        required: ['games', 'match', 'not_found', 'total_hits', 'hits'],
        properties: {
          games: { type: 'array', items: { $ref: '#/components/schemas/GameMatch' }, description: 'Game entries that were searched' },
          match: { type: 'string', enum: ['all_terms', 'some_terms', 'none'] },
          not_found: { type: 'array', items: { type: 'string' }, description: 'Query words no guide of the game contains' },
          total_hits: { type: 'integer', description: 'Distinct places found (may exceed hits.length)' },
          hits: {
            type: 'array',
            items: {
              type: 'object',
              required: ['guide_id', 'guide_title', 'offset', 'excerpt', 'matched_terms'],
              properties: {
                guide_id: { type: 'string' },
                guide_title: { type: 'string' },
                offset: { type: 'integer', nullable: true, description: 'Character offset of the excerpt in the guide, for readGuide' },
                excerpt: { type: 'string' },
                matched_terms: { type: 'array', items: { type: 'string' } },
              },
            },
          },
        },
      },
      GuideSearchResult: {
        type: 'object',
        required: ['guide_id', 'guide_title', 'total_length', 'match', 'total_hits', 'hits'],
        properties: {
          guide_id: { type: 'string' },
          guide_title: { type: 'string' },
          total_length: { type: 'integer', description: 'Guide length in characters' },
          match: { type: 'string', enum: ['phrase', 'all_terms', 'any_term', 'none'], description: 'How the query matched' },
          total_hits: { type: 'integer', description: 'Distinct places matched (may exceed hits.length)' },
          hits: {
            type: 'array',
            items: {
              type: 'object',
              required: ['offset', 'line', 'excerpt'],
              properties: {
                offset: { type: 'integer', description: 'Character offset of the excerpt start, for readGuide' },
                line: { type: 'integer', description: '1-based line number of the match' },
                excerpt: { type: 'string' },
              },
            },
          },
        },
      },
      GuideReadResult: {
        type: 'object',
        required: ['guide_id', 'title', 'offset', 'end', 'total_length', 'next_offset', 'content'],
        properties: {
          guide_id: { type: 'string' },
          title: { type: 'string' },
          offset: { type: 'integer' },
          end: { type: 'integer', description: 'Offset just past the returned text' },
          total_length: { type: 'integer' },
          next_offset: { type: 'integer', nullable: true, description: 'Offset to continue from; null at the end of the guide' },
          content: { type: 'string' },
        },
      },
      GuideSummary: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          format: { type: 'string', enum: ['txt', 'html', 'md', 'pdf'] },
          file_path: { type: 'string' },
          game_id: { type: 'string', nullable: true },
          metadata: { type: 'string', nullable: true },
          created_at: { type: 'number' },
          updated_at: { type: 'number' },
          content_length: { type: 'number' },
        },
      },
      Pagination: {
        type: 'object',
        properties: {
          page: { type: 'integer' },
          limit: { type: 'integer' },
          total: { type: 'integer' },
          totalPages: { type: 'integer' },
        },
      },
      Bookmark: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          guide_id: { type: 'string' },
          position: { type: 'number' },
          name: { type: 'string', nullable: true },
          page_reference: { type: 'string', nullable: true },
          is_last_read: { type: 'boolean' },
          created_at: { type: 'number' },
        },
      },
      Note: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          guide_id: { type: 'string' },
          position: { type: 'number', nullable: true },
          content: { type: 'string' },
          created_at: { type: 'number' },
          updated_at: { type: 'number' },
        },
      },
    },
  },
} as const;
