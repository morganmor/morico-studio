import { Router, type Request, type Response } from 'express';

import { asyncRoute, HttpError } from '../http.js';
import { createGoal, deleteGoal, exportGoalsBundle, importGoals, listGoals, updateGoal } from './store.js';


export function goalsRouter(): Router {
  const router = Router();

  function requireSession(value: unknown): string {
    const session = typeof value === 'string' ? value.trim() : '';
    if (!session) throw new HttpError(400, 'A "session" (conversation id) is required.');
    return session;
  }

  router.get('/', (req: Request, res: Response) => {
    const session = requireSession(req.query.session);
    res.json({ goals: listGoals(session) });
  });

  router.get('/export', (req: Request, res: Response) => {
    const session = requireSession(req.query.session);
    res.json(exportGoalsBundle(session));
  });

  router.post(
    '/import',
    asyncRoute(async (req: Request, res: Response) => {
      const body = req.body as { session?: unknown; payload?: unknown; goals?: unknown; mode?: unknown };
      const session = requireSession(body?.session);
      const mode = body?.mode === 'merge' ? 'merge' : 'replace';
      const source = body?.payload !== undefined ? body.payload : body?.goals !== undefined ? body.goals : body;
      const goals = importGoals(session, source, mode);
      res.json({ ok: true, goals });
    }),
  );

  router.post(
    '/',
    asyncRoute(async (req: Request, res: Response) => {
      const body = req.body as { session?: unknown; title?: unknown; plan?: unknown; todos?: unknown };
      const session = requireSession(body?.session);
      try {
        res.status(201).json({ goal: createGoal(session, body) });
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : 'Could not create the goal.');
      }
    }),
  );

  router.patch(
    '/:goalId',
    asyncRoute(async (req: Request, res: Response) => {
      const body = req.body as Record<string, unknown>;
      const session = requireSession(body?.session);
      try {
        res.json({ goal: updateGoal(session, String(req.params.goalId ?? ''), body) });
      } catch (error) {
        throw new HttpError(404, error instanceof Error ? error.message : 'Unknown goal.');
      }
    }),
  );

  router.delete(
    '/:goalId',
    (req: Request, res: Response) => {
      const session = requireSession(req.query.session);
      if (!deleteGoal(session, String(req.params.goalId ?? ''))) {
        throw new HttpError(404, 'Unknown goal.');
      }
      res.status(204).end();
    },
  );

  return router;
}
