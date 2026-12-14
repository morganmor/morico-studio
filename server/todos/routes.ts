import { Router, type Request, type Response } from 'express';

import { asyncRoute, HttpError } from '../http.js';
import { broadcastConversationEvent } from '../streamRegistry.js';
import { createTodo, deleteTodo, exportTodosBundle, importTodos, listTodos, sweepTodos, updateTodo } from './store.js';

function broadcastTodosState(sessionId: string): void {
  broadcastConversationEvent(sessionId, {
    type: 'todos_state',
    sessionId,
    todos: listTodos(sessionId),
  });
}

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
      try {
        const todos = importTodos(session, source, mode);
        broadcastTodosState(session);
        res.json({ ok: true, todos });
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : 'Could not import todos.');
      }
    }),
  );

  router.post(
    '/',
    asyncRoute(async (req: Request, res: Response) => {
      const body = (req.body ?? {}) as {
        session?: unknown;
        text?: unknown;
        priority?: unknown;
        notes?: unknown;
        activeForm?: unknown;
        contract?: unknown;
        contracts?: unknown;
        forceLock?: unknown;
      };
      const session = requireSession(body.session);
      try {
        const todo = createTodo(session, {
          text: body.text,
          priority: body.priority,
          notes: body.notes,
          activeForm: body.activeForm,
          contract: body.contract,
          contracts: body.contracts,
          forceLock: body.forceLock,
          createdBy: 'user',
        });
        broadcastTodosState(session);
        res.status(201).json({ todo });
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : 'Could not create the todo.');
      }
    }),
  );

  router.patch(
    '/:todoId',
    asyncRoute(async (req: Request, res: Response) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const session = requireSession(body.session);
      try {
        const todo = updateTodo(session, String(req.params.todoId ?? ''), {
          text: body.text,
          state: body.state,
          done: body.done,
          activeForm: body.activeForm,
          priority: body.priority,
          notes: body.notes,
          contract: body.contract,
          contracts: body.contracts,
          forceLock: body.forceLock,
          deliveredFiles: body.deliveredFiles,
        });
        broadcastTodosState(session);
        res.json({ todo });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Could not update the todo.';
        const status = message.startsWith('Unknown todo id:') ? 404 : 400;
        throw new HttpError(status, message);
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
      broadcastTodosState(session);
      res.status(204).end();
    },
  );

  router.post(
    '/sweep',
    (req: Request, res: Response) => {
      const session = requireSession(req.body?.session);
      const result = sweepTodos(session);
      broadcastTodosState(session);
      res.json(result);
    },
  );

  return router;
}
