import { Router } from 'express';

import { asyncRoute, HttpError } from '../http.js';
import { activeWorkspaceRoot, listSkills, loadSkill, listSkillFiles } from './store.js';


export function skillsRouter(): Router {
  const router = Router();

  router.get('/', (req, res) => {
    const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId : undefined;
    const workspace = activeWorkspaceRoot(sessionId);
    res.json({ skills: listSkills(workspace) });
  });

  router.get(
    '/:name',
    asyncRoute(async (req, res) => {
      const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId : undefined;
      const skill = loadSkill(req.params.name, activeWorkspaceRoot(sessionId));
      if (!skill) throw new HttpError(404, `No skill named "${req.params.name}".`);
      res.json({ skill: { ...skill, files: listSkillFiles(skill.dir) } });
    }),
  );

  return router;
}
