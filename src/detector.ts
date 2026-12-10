import type { NextFunction, Request, RequestHandler, Response } from 'express';
// declares req.context
import type {} from '@themost/express';
import { HttpError } from '@themost/common';
import { ObservationStorage } from './ObservationStorage';
import { Duration, toSeconds } from './duration';

export declare interface DetectorOptions {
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
    /**
     * The time to send as `Retry-After` header of a rejected request: a number of seconds e.g. 600,
     * or a string with a unit e.g. "10m". Default: no header
     */
    retryAfter?: Duration;
}

/**
 * Returns a request handler which rejects requests whose subject has an open incident for an event.
 *
 * The handler gets `ObservationStorage` from the application of the request context (`req.context.application`),
 * so it must be used after the middleware of the data application e.g.
 * ```javascript
 * app.use(dataApp.middleware(app));
 * app.use(detector({ event: 'not-found', retryAfter: '10m' }));
 * ```
 * A rejected request is passed to the error handlers of the application as an `HttpError`.
 */
export function detector(options: DetectorOptions): RequestHandler {
    if (options == null || typeof options.event !== 'string' || options.event.length === 0) {
        throw new Error('The event of a detector must be a non-empty string');
    }
    const { event, subject = (req: Request) => req.ip, status = 429, message = 'Too Many Requests' } = options;
    const retryAfter = options.retryAfter == null ? undefined : Math.ceil(toSeconds(options.retryAfter, 'retryAfter of a detector'));
    return async (req: Request, res: Response, next: NextFunction) => {
        try {
            const application = req.context && req.context.application;
            if (application == null) {
                return next(new Error('The request context is not available. Use the middleware of the data application before detectors.'));
            }
            const value = subject(req);
            if (value == null || value.length === 0) {
                return next();
            }
            const observationStore = application.getService(ObservationStorage);
            if (observationStore == null) {
                return next(new Error('The observation storage is not available. Register a strategy for ObservationStorage.'));
            }
            if (await observationStore.incidents.exists(event, value)) {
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
