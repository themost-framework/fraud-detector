import type { NextFunction, Request, RequestHandler, Response } from 'express';
// declares req.context
import type {} from '@themost/express';
import { Args, HttpError } from '@themost/common';
import { ObservationStorage } from './ObservationStorage';
import { FraudDetectorService } from './FraudDetectorService';

export declare interface DetectorOptions {
    /**
     * Returns the subject of a request e.g. a user name. Requests without a subject are not validated.
     * Default: the remote address of the request (`req.ip`)
     */
    subject?: (req: Request) => string | undefined;
}

/**
 * Returns a request handler which rejects requests whose subject has an open incident for an event.
 * The response of a rejected request (`status`, `message`, and `ttl` as `Retry-After`) is taken from
 * the configured event of `FraudDetectorService`.
 *
 * The handler gets the services from the application of the request context (`req.context.application`),
 * so it must be used after the middleware of the data application e.g.
 * ```javascript
 * app.use(dataApp.middleware(app));
 * app.use(detector()); // all configured events
 * app.use(detector('not-found')); // or some events
 * ```
 * A rejected request is passed to the error handlers of the application as an `HttpError`.
 * @param events The name of an event, a list of names, or nothing for all configured events
 * @param options The options of the detector
 */
export function detector(events?: string | string[], options: DetectorOptions = {}): RequestHandler {
    const names = typeof events === 'string' ? [events] : events;
    const { subject = (req: Request) => req.ip } = options;
    return async (req: Request, res: Response, next: NextFunction) => {
        try {
            const application = req.context && req.context.application;
            Args.check(application != null, 'The request context is not available. Use the middleware of the data application before detectors.');
            const observationStore = application.getService(ObservationStorage);
            Args.check(observationStore != null, 'The observation storage is not available. Register a strategy for ObservationStorage.');
            const service = application.getService(FraudDetectorService);
            Args.check(service != null, 'The fraud detector service is not available. Register FraudDetectorService.');
            const value = subject(req);
            if (value == null || value.length === 0) {
                return next();
            }
            for (const name of names || service.events.keys()) {
                const event = service.events.get(name);
                if (event == null) {
                    return next(new Error(`The event "${name}" is not configured`));
                }
                if (await observationStore.incidents.exists(name, value)) {
                    res.set('Retry-After', String(Math.ceil(service.ttlOf(event))));
                    return next(new HttpError(event.status || 429, event.message || 'Too Many Requests'));
                }
            }
            return next();
        } catch (err) {
            return next(err);
        }
    };
}
