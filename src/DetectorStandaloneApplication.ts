import { ExpressDataApplication, finalizeContext, setContext } from '@themost/express';
import express, { NextFunction, Request, Response } from 'express';
import { HttpError } from '@themost/common';
import { DetectSample, DetectSamples, toDetectorOptions, toErrorObserverOptions } from './DetectorSamples';
import { detector } from './detector';
import { FraudDetectorService } from './FraudDetectorService';
import { ObservationStorage } from './ObservationStorage';
import { RedisObservationAdapter } from './RedisObservationAdapter';
import { errorObservers } from './errorObserver';

/**
 * A standalone application class for the fraud detector, extending the ExpressDataApplication.
 * This application might be used as a standalone server for handling fraud detection requests independently
 * running as an addon to web servers like nginx or Apache.
 */
class DetectorStandaloneApplication extends ExpressDataApplication {

    constructor(configPathOrSource?: string | unknown) {
        super(configPathOrSource);
        if (this.hasStrategy(ObservationStorage) === false) {
            this.useStrategy(ObservationStorage, RedisObservationAdapter);
        }
        if (this.hasService(FraudDetectorService) === false) {
            this.useService(FraudDetectorService);
        }
    }

    /**
     * Creates a new Express application container configured with the fraud detection and error observation endpoints:
     * - `/detect` responds with 204 No Content, or with the status of a sample (default: 429) when the client is blocked
     * - `/error/:status` records an error which was forwarded by the web server e.g. `/error/404`, and responds with
     * the same status, or with the status of a sample when the error opens an incident
     *
     * The client is the address that the web server sets in `X-Forwarded-For`.
     * @param source The configuration source or path, or an instance of the standalone application.
     * @param samples The sources of the events. Default: `DetectSamples`
     * @returns An Express application instance configured with the fraud detection and error observation endpoints.
     */
    public static newContainer(source?: string | unknown, samples: DetectSample[] = DetectSamples): express.Application {
        const app = express();
        // the web server e.g. nginx forwards the address of the client with X-Forwarded-For
        app.set('trust proxy', 'loopback, linklocal, uniquelocal');
        const application = source instanceof DetectorStandaloneApplication ? source : new DetectorStandaloneApplication(source);
        // configure the events of the samples, unless they are already configured
        const service = application.getService(FraudDetectorService);
        for (const sample of samples) {
            if (sample.expected != null && service.events.has(sample.event) === false) {
                service.events.set(sample.event, { name: sample.event, expected: sample.expected });
            }
        }
        // Set the context for the application in the Express app
        app.use(setContext(application));
        app.use(finalizeContext());
        // Define a simple version endpoint for the application
        app.get('/.well-known/version', (_req, res) => {
            res.json({ version: '26.12.1' });
        });
        // reject requests of blocked clients e.g. with the auth_request module of nginx
        const detectorRouter = express.Router();
        for (const sample of samples) {
            detectorRouter.use(detector(toDetectorOptions(sample)));
        }
        detectorRouter.use((_req: Request, res: Response) => {
            res.sendStatus(204);
        });
        app.use('/detect', detectorRouter);
        // record errors which are forwarded by the web server e.g. with error_page of nginx
        app.all('/error/:status', (req: Request<{ status: string }>, _res: Response, next: NextFunction) => {
            const status = Number(req.params.status);
            if (Number.isInteger(status) === false || status < 400 || status > 599) {
                return next(new HttpError(400, 'The status of a forwarded error must be an error status code'));
            }
            return next(new HttpError(status));
        }, errorObservers(samples.map(toErrorObserverOptions)));
        // send errors e.g. 404 Not Found or 429 Too Many Requests with Retry-After
        app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
            res.status(err.statusCode || err.status || 500).send(err.message);
        });
        return app;
    }
}

export {
    DetectorStandaloneApplication
}
