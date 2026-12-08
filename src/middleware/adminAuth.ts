import type { Request, Response, NextFunction } from 'express';
import { config } from '../config';

export interface AdminAuthOptions {
  /**
   * When set, unauthenticated GET requests to '/' or '/panel' receive this HTML
   * (200 OK) instead of a 401 JSON. Used by the admin panel router to surface a
   * login form. Generic admin-gated endpoints (e.g. retrieval debug) should omit
   * this so they always return 401.
   */
  panelLoginHtml?: string;
}

/**
 * Factory for the admin-auth middleware. When `ADMIN_TOKEN` is unset, the
 * middleware is a no-op (any caller passes). When set, the request must carry
 * the token via `Authorization: Bearer <token>` or `?token=` query param.
 */
export function createAdminAuth(opts: AdminAuthOptions = {}) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!config.adminToken) {
      next();
      return;
    }

    const token = req.headers.authorization?.replace('Bearer ', '') || (req.query.token as string);
    if (token === config.adminToken) {
      next();
      return;
    }

    if (opts.panelLoginHtml) {
      const isPanelRequest = req.method === 'GET' && (req.path === '/panel' || req.path === '/');
      const wantsHtml = req.accepts('html') || !req.accepts('json');
      if (isPanelRequest && wantsHtml) {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.status(200).send(opts.panelLoginHtml);
        return;
      }
    }

    res.status(401).json({ error: 'Unauthorized' });
  };
}
