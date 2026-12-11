import Express, { NextFunction, Request, RequestHandler, Response } from 'express';
import { Server } from 'http';
import request from 'superagent';
import { ExpressDataApplication } from '@themost/express';
import { DataCacheStrategy } from '@themost/data';
import { DetectEvent, detector, FraudDetectorService, MemoryObservationAdapter, ObservationStorage } from '@themost/fraud-detector';
import { useNoopDataAdapter } from './NoopDataAdapter';

declare interface DataCacheStrategyWithFinalize {
    finalize?: () => Promise<void>;
}

describe('detector', () => {

    let dataApp: ExpressDataApplication;
    let observationStore: ObservationStorage;
    let service: FraudDetectorService;
    let server: Server | undefined;

    /**
     * Starts an express application with the given handlers before an index page
     */
    function serve(...handlers: RequestHandler[]): Server {
        const app = Express();
        app.set('trust proxy', true);
        handlers.forEach((handler) => app.use(handler));
        app.get('/', (req, res) => {
            res.send('Hello');
        });
        // send the message of errors e.g. an HttpError of a detector
        app.use((err: any, req: Request, res: Response, next: NextFunction) => {
            res.status(err.statusCode || 500).send(err.message);
        });
        server = app.listen();
        return server;
    }

    function get(target: Server, client: string, user?: string) {
        const address = target.address();
        const port = address && typeof address === 'object' ? address.port : 0;
        const req = request.get(`http://127.0.0.1:${port}/`)
            .set('X-Forwarded-For', client)
            .ok(() => true);
        return user ? req.set('X-User', user) : req;
    }

    beforeAll(() => {
        dataApp = new ExpressDataApplication();
        useNoopDataAdapter(dataApp);
        dataApp.useStrategy(ObservationStorage, MemoryObservationAdapter);
        dataApp.useService(FraudDetectorService);
        observationStore = dataApp.getService(ObservationStorage);
        service = dataApp.getService(FraudDetectorService);
    });

    /**
     * Replaces the configured events
     */
    function configure(...events: DetectEvent[]) {
        service.events.clear();
        events.forEach((event) => service.events.set(event.name, event));
    }

    beforeEach(() => {
        configure(
            { name: 'not-found', expected: 3 },
            { name: 'failed-sign-in', expected: 1, status: 403, message: 'Forbidden', ttl: 30 }
        );
    });

    afterEach(async () => {
        if (server) {
            const closing = server;
            server = undefined;
            await new Promise<void>((resolve) => closing.close(() => resolve()));
        }
        for (const event of ['not-found', 'failed-sign-in']) {
            for (const subject of ['10.0.0.99', '10.0.1.1', 'alice']) {
                await observationStore.incidents.close(event, subject);
            }
        }
    });

    afterAll(async () => {
        const cache = dataApp.getConfiguration().getStrategy(DataCacheStrategy as any);
        if (cache) {
            await (cache as DataCacheStrategyWithFinalize).finalize?.();
        }
    });

    it('should pass requests without incidents', async () => {
        const target = serve(dataApp.middleware(), detector());
        const res = await get(target, '10.0.1.1');
        expect(res.status).toBe(200);
        expect(res.text).toBe('Hello');
    });

    it('should reject requests of subjects with open incidents', async () => {
        await observationStore.incidents.put('not-found', '10.0.0.99', 60000);
        const target = serve(dataApp.middleware(), detector('not-found'));
        const res = await get(target, '10.0.0.99');
        expect(res.status).toBe(429);
        expect(res.text).toBe('Too Many Requests');
        // the default ttl of an event is 60 seconds
        expect(res.headers['retry-after']).toBe('60');
        // other subjects are not rejected
        expect((await get(target, '10.0.1.1')).status).toBe(200);
    });

    it('should validate incidents of its events only', async () => {
        await observationStore.incidents.put('failed-sign-in', '10.0.0.99', 60000);
        const target = serve(dataApp.middleware(), detector(['not-found']));
        expect((await get(target, '10.0.0.99')).status).toBe(200);
    });

    it('should use the response of the configured event', async () => {
        await observationStore.incidents.put('failed-sign-in', '10.0.0.99', 60000);
        const target = serve(dataApp.middleware(), detector());
        const res = await get(target, '10.0.0.99');
        expect(res.status).toBe(403);
        expect(res.text).toBe('Forbidden');
        expect(res.headers['retry-after']).toBe('30');
    });

    it('should pass requests after an incident is closed', async () => {
        await observationStore.incidents.put('not-found', '10.0.0.99', 60000);
        const target = serve(dataApp.middleware(), detector('not-found'));
        expect((await get(target, '10.0.0.99')).status).toBe(429);
        await observationStore.incidents.close('not-found', '10.0.0.99');
        expect((await get(target, '10.0.0.99')).status).toBe(200);
    });

    it('should use subject of request', async () => {
        await observationStore.incidents.put('failed-sign-in', 'alice', 60000);
        const target = serve(dataApp.middleware(), detector('failed-sign-in', {
            subject: (req) => req.get('X-User')
        }));
        expect((await get(target, '10.0.1.1', 'alice')).status).toBe(403);
        expect((await get(target, '10.0.1.1', 'bob')).status).toBe(200);
        // requests without a subject are not validated
        expect((await get(target, '10.0.1.1')).status).toBe(200);
    });

    it('should throw error without request context', async () => {
        const target = serve(detector());
        const res = await get(target, '10.0.1.1');
        expect(res.status).toBe(500);
        expect(res.text).toMatch(/request context is not available/);
    });

    it('should throw error for an event which is not configured', async () => {
        const target = serve(dataApp.middleware(), detector('unknown'));
        const res = await get(target, '10.0.1.1');
        expect(res.status).toBe(500);
        expect(res.text).toBe('The event "unknown" is not configured');
    });

    it('should use ttl with a unit', async () => {
        configure({ name: 'not-found', expected: 3, ttl: '10m' });
        await observationStore.incidents.put('not-found', '10.0.0.99', 60000);
        const target = serve(dataApp.middleware(), detector());
        const res = await get(target, '10.0.0.99');
        expect(res.status).toBe(429);
        expect(res.headers['retry-after']).toBe('600');
    });
});
