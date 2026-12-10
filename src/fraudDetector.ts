import type { NextFunction, Request, RequestHandler, Response } from 'express';
// declares req.context
import type {} from '@themost/express';
import { HttpError } from '@themost/common';
import { ObservationStorage } from './ObservationStorage';

export declare interface FraudDetectorOptions {
    /** The name of the event whose incidents are validated e.g. "not-found" */
    event: string;
    /**
     * Returns the subject of a request e.g. a user name. Requests without a subject are not validated.
     * Default: the remote address of the request (`req.ip`)
     */
    subject?: (req: Request) => string | undefined;
    /** The status code of a rejected request. Default: 429 (Too Many Requests) */
    status?: number;
    /** The message of a rejected request. Default: the title of the status code e.g. "Too Many Requests" */
    message?: string;
    /** The number of seconds to send as `Retry-After` header of a rejected request. Default: no header */
    retryAfter?: number;
}

/**
 * Returns a request handler which rejects requests whose subject has an open incident for an event.
 *
 * The handler gets `ObservationStorage` from the application of the request context (`req.context.application`),
 * so it must be used after the middleware of the data application e.g.
 * ```javascript
 * app.use(dataApp.middleware(app));
 * app.use(fraudDetector({ event: 'not-found', retryAfter: 600 }));
 * ```
 * A rejected request is passed to the error handlers of the application as an `HttpError`.
 */
export function fraudDetector(options: FraudDetectorOptions): RequestHandler {
    if (options == null || typeof options.event !== 'string' || options.event.length === 0) {
        throw new Error('The event of a fraud detector must be a non-empty string');
    }
    const { event, subject = (req: Request) => req.ip, status = 429, message = 'Too Many Requests', retryAfter } = options;
    return async (req: Request, res: Response, next: NextFunction) => {
        try {
            const application = req.context && req.context.application;
            if (application == null) {
                return next(new Error('The request context is not available. Use the middleware of the data application before fraud detectors.'));
            }
            const value = subject(req);
            if (value == null || value.length === 0) {
                return next();
            }
            const storage = application.getService(ObservationStorage);
            if (storage == null) {
                return next(new Error('The observation storage is not available. Register a strategy for ObservationStorage.'));
            }
            if (await storage.incidents.exists(event, value)) {
                if (retryAfter != null) {
                    res.set('Retry-After', String(retryAfter));
                }
                return next(new HttpError(status, message));
            }
            return next();
        } catch (err) {
            return next(err);
        }
    };
}
