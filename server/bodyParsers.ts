
import express, { type NextFunction, type Request, type Response } from 'express';


export const RAW_BODY_PATHS = new Set<string>([
  '/api/attachments/upload',
  '/api/attachments/store',
  '/api/appearance/wallpaper',
]);

export const RAW_BODY_PATH_PREFIXES = [
  '/api/appearance/wallpaper/variant/',
] as const;


const JSON_BODY_LIMIT = '500mb';


export function guardedJsonParser() {
  const parser = express.json({ limit: JSON_BODY_LIMIT });
  return function jsonParserGuard(req: Request, res: Response, next: NextFunction): void {
    if (
      RAW_BODY_PATHS.has(req.path) ||
      RAW_BODY_PATH_PREFIXES.some((prefix) => req.path.startsWith(prefix))
    ) {
      next();
      return;
    }
    parser(req, res, next);
  };
}
