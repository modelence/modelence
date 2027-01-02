import { Request, Response, NextFunction } from 'express';
import { RouteAuthOptions, RouteHandler } from './types';
import { ModelenceError } from '../error';
import { authenticate } from '../auth';
import { getMongodbUri } from '../db/client';
import { isRequestFromAllowedOrigin } from '../app/requestGuards';
import type { Context } from '../methods/types';
import { logError, logDebug } from '../telemetry';

/**
 * Resolves the authentication token for a custom route.
 *
 * Precedence: The x-modelence-auth-token header is checked first, then the authToken cookie.
 *
 * The cookie is only consulted when the route opts in via `auth.cookie`; otherwise
 * only the header is used.
 *
 * For unsafe HTTP methods (anything other than GET, HEAD, and OPTIONS), cookie-based authentication
 * is only accepted when the request passes isRequestFromAllowedOrigin. Unlike framework routes,
 * which use requireJsonBody() as the main protection, custom routes intentionally rely on this
 * origin check as the main protection and skip requireJsonBody() so form posts, webhooks, and
 * raw bodies keep working; modern browsers send Sec-Fetch-Site/Origin on POST. If the origin
 * check fails, the cookie is ignored and null is returned (yielding an anonymous context rather
 * than rejecting the request outright), with a debug log so the rejection is not silent. The
 * header token does not require origin checks.
 */
function resolveRouteAuthToken(req: Request, allowCookieAuth: boolean): string | null {
  const headerToken = req.headers['x-modelence-auth-token'];
  if (typeof headerToken === 'string' && headerToken.length > 0) {
    return headerToken;
  }

  if (!allowCookieAuth) {
    return null;
  }

  const cookieToken = req.cookies?.authToken;
  if (typeof cookieToken === 'string' && cookieToken.length > 0) {
    if (!isRequestFromAllowedOrigin(req)) {
      logDebug('Ignoring authToken cookie on custom route from disallowed origin', {
        method: req.method,
        path: req.path,
        origin: req.headers.origin,
        secFetchSite: req.headers['sec-fetch-site'],
      });
      return null;
    }
    return cookieToken;
  }

  return null;
}

function errorText(error: unknown): string {
  try {
    return String(error);
  } catch {
    return 'Unknown error';
  }
}

export function createRouteHandler(
  method: string,
  path: string,
  handler: RouteHandler,
  auth?: RouteAuthOptions
) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const authToken = resolveRouteAuthToken(req, auth?.cookie === true);
    let context: Pick<Context, 'session' | 'user'> = { session: null, user: null };

    if (typeof authToken === 'string' && getMongodbUri()) {
      try {
        // Custom routes never return a session token, so do not save a new one.
        const { session, user } = await authenticate(authToken, { persistNewSession: false });
        context = { session, user };
      } catch {
        // If authentication fails, context remains null
      }
    }

    try {
      const response = await handler(
        {
          query: req.query as Record<string, string>,
          body: req.body,
          params: req.params as Record<string, string>,
          headers: req.headers as Record<string, string>,
          cookies: req.cookies,
          rawBody: Buffer.isBuffer(req.body) ? req.body : undefined,
          req,
          res,
          next,
        },
        context
      );

      // If the handler returns null, we expect it to handle the response itself
      if (response) {
        res.status(response.status || 200);

        // Apply response headers before sending the body/redirect, otherwise
        // res.redirect()/res.send() flush the response and the headers are lost.
        if (response.contentType) {
          res.setHeader('Content-Type', response.contentType);
        }

        // Custom headers are applied after contentType so callers can override
        // it with headers['Content-Type'] when needed.
        if (response.headers) {
          Object.entries(response.headers).forEach(([key, value]) => {
            res.setHeader(key, value);
          });
        }

        if (response.redirect) {
          // res.redirect(url) always sends 302 and overwrites the res.status() above,
          // so pass the code explicitly to keep 301/303/307/308.
          const redirectStatus =
            response.status && response.status >= 300 && response.status < 400
              ? response.status
              : 302;
          res.redirect(redirectStatus, response.redirect);
        } else if (typeof response.data === 'number') {
          // express 4 reads res.send(<number>) as a status code
          res.json(response.data);
        } else {
          res.send(response.data);
        }
      }
    } catch (error) {
      // Like method calls, a 4xx ModelenceError is the caller's mistake and isn't printed.
      const isClientError = error instanceof ModelenceError && error.status < 500;
      if (!isClientError) {
        logError('Error in route handler:', { error, path: req.path });
      }
      // Forwarding an error after end() can close the socket before buffered bytes flush.
      if (res.writableEnded) {
        return;
      }
      if (res.headersSent) {
        // Express owns a partially written response. A falsey value or the
        // strings 'route' and 'router' would signal normal middleware flow.
        next(error instanceof Error ? error : new Error(errorText(error)));
        return;
      }
      if (error instanceof ModelenceError) {
        res.status(error.status).send(error.message);
      } else {
        res.status(500).send(errorText(error));
      }
    }
  };
}
