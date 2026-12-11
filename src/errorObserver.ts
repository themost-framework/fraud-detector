import type { ErrorRequestHandler, NextFunction, Request, Response } from 'express';
// declares req.context
import type {} from '@themost/express';
import { Args, HttpError } from '@themost/common';
import { ObservationStorage } from './ObservationStorage';
import { DetectEvent, FraudDetectorService } from './FraudDetectorService';

export declare interface ErrorObserverOptions {
    /**
     * Returns the subject of a request e.g. a user name. Errors of requests without a subject are not observed.
     * Default: the remote address of the request (`req.ip`)
     */
    subject?: (req: Request) => string | undefined;
}

function getStatusCode(err: any): number | undefined {
    if (err == null) {
        return;
    }
    return err.statusCode || err.status;
}

/**
 * Returns true when an error is an occurrence of an event
 */
function matches(event: DetectEvent, err: any, req: Request): boolean {
    const { when } = event;
    if (typeof when === 'number') {
        return getStatusCode(err) === when;
    }
    if (Array.isArray(when)) {
        return when.indexOf(getStatusCode(err) as number) >= 0;
    }
    if (typeof when === 'function') {
        return when(err, req);
    }
    return false;
}

/**
 * Returns an error handler which observes errors e.g. 404 errors, detects spikes of the subject of the request
 * and opens an incident for the subject when there is a spike.
 * The errors of an event (`when`), its time window (`window`) and the response of the request which opens an incident
 * (`status`, `message`, and `ttl` as `Retry-After`) are taken from the configured event of `FraudDetectorService`.
 *
 * The handler gets the services from the application of the request context (`req.context.application`),
 * so it must be used after the middleware of the data application e.g.
 * ```javascript
 * app.use(dataApp.middleware(app));
 * app.use(detector());
 * // ... routes ...
 * app.use((req, res, next) => next(new HttpError(404)));
 * app.use(errorObserver()); // all configured events with `when`
 * ```
 * Every event, in the given or configured order, checks the original error, so an error may be recorded for more than one event.
 * The error of the first event which opens an incident is replaced by an `HttpError` (429 by default) with a `Retry-After` header.
 * Other errors are passed to the next error handler as they are.
 * @param events The name of an event, a list of names, or nothing for all configured events with `when`
 * @param options The options of the error observer
 */
export function errorObserver(events?: string | string[], options: ErrorObserverOptions = {}): ErrorRequestHandler {
    const names = typeof events === 'string' ? [events] : events;
    const { subject = (req: Request) => req.ip } = options;
    return async (err: any, req: Request, res: Response, next: NextFunction) => {
        try {
            const application = req.context && req.context.application;
            Args.check(application != null, 'The request context is not available. Use the middleware of the data application before error observers.');
            const observationStore = application.getService(ObservationStorage);
            Args.check(observationStore != null, 'The observation storage is not available. Register a strategy for ObservationStorage.');
            const service = application.getService(FraudDetectorService);
            Args.check(service != null, 'The fraud detector service is not available. Register FraudDetectorService.');
            const observed: DetectEvent[] = [];
            for (const name of names || service.events.keys()) {
                const event = service.events.get(name);
                if (event == null) {
                    return next(new Error(`The event "${name}" is not configured`));
                }
                if (event.when == null && names != null) {
                    return next(new Error(`The event "${name}" does not define the errors to observe (when)`));
                }
                if (matches(event, err, req)) {
                    observed.push(event);
                }
            }
            if (observed.length === 0) {
                return next(err);
            }
            const value = subject(req);
            if (value == null || value.length === 0) {
                return next(err);
            }
            let error = err;
            for (const event of observed) {
                await observationStore.add(event.name, value);
                // check only the subject of this request
                const observation = await observationStore.getObservation({
                    event: event.name,
                    subject: value,
                    since: new Date(Date.now() - service.windowOf(event) * 1000)
                });
                const spikes = service.detect([observation], event.name);
                if (spikes.length > 0) {
                    const ttl = service.ttlOf(event);
                    // open an incident, which is shared by every application of the same storage
                    await observationStore.incidents.put(event.name, value, ttl * 1000);
                    // keep the error of the first event which opens an incident
                    if (error === err) {
                        error = new HttpError(event.status || 429, event.message || 'Too Many Requests');
                        res.set('Retry-After', String(Math.ceil(ttl)));
                    }
                }
            }
            return next(error);
        } catch (error) {
            return next(error);
        }
    };
}
