import { Router, type Request, type Response } from 'express';

import { asyncRoute, HttpError } from '../http.js';
import { createTodo, deleteTodo, exportTodosBundle, importTodos, listTodos, sweepTodos, updateTodo } from './store.js';


export function todosRouter(): Router {
  const router = Router();

  function requireSession(value: unknown): string {
    const session = typeof value === 'string' ? value.trim() : '';
    if (!session) throw new HttpError(400, 'A "session" (conversation id) is required.');
    return session;
  }

  router.get('/', (req: Request, res: Response) => {
    const session = requireSession(req.query.session);
    res.json({ todos: listTodos(session) });
  });

  router.get('/export', (req: Request, res: Response) => {
    const session = requireSession(req.query.session);
    res.json(exportTodosBundle(session));
  });

  router.post(
    '/import',
    asyncRoute(async (req: Request, res: Response) => {
      const body = req.body as { session?: unknown; payload?: unknown; todos?: unknown; mode?: unknown };
      const session = requireSession(body?.session);
      const mode = body?.mode === 'merge' ? 'merge' : 'replace';
      const source = body?.payload !== undefined ? body.payload : body?.todos !== undefined ? body.todos : body;
      const todos = importTodos(session, source, mode);
      res.json({ ok: true, todos });
    }),
  );

  router.post(
    '/',
    asyncRoute(async (req: Request, res: Response) => {
      const body = req.body as { session?: unknown; text?: unknown; priority?: unknown; notes?: unknown };
      const session = requireSession(body?.session);
      try {
        res.status(201).json({ todo: createTodo(session, body) });
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : 'Could not create the todo.');
      }
    }),
  );

  router.patch(
    '/:todoId',
    asyncRoute(async (req: Request, res: Response) => {
      const body = req.body as Record<string, unknown>;
      const session = requireSession(body?.session);
      try {
        res.json({ todo: updateTodo(session, String(req.params.todoId ?? ''), body) });
      } catch (error) {
        throw new HttpError(404, error instanceof Error ? error.message : 'Unknown todo.');
      }
    }),
  );

  router.delete(
    '/:todoId',
    (req: Request, res: Response) => {
      const session = requireSession(req.query.session);
      if (!deleteTodo(session, String(req.params.todoId ?? ''))) {
        throw new HttpError(404, 'Unknown todo.');
      }
      res.status(204).end();
    },
  );

  router.post(
    '/sweep',
    (req: Request, res: Response) => {
      const session = requireSession(req.body?.session);
      const result = sweepTodos(session);
      res.json(result);
    },
  );

  return router;
}
