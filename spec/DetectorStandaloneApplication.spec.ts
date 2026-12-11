import { Server } from 'http';
import request from 'superagent';
import { DataCacheStrategy } from '@themost/data';
import {
    DetectorStandaloneApplication,
    DetectSamples,
    FraudDetectorService,
    MemoryObservationAdapter,
    ObservationStorage,
    RedisObservationAdapter
} from '@themost/fraud-detector';
import { useNoopDataAdapter } from './NoopDataAdapter';

declare interface DataCacheStrategyWithFinalize {
    finalize?: () => Promise<void>;
}

describe('DetectorStandaloneApplication', () => {

    let application: DetectorStandaloneApplication;
    let observationStore: ObservationStorage;
    let server: Server;
    const subjects = ['10.0.1.1', '10.0.0.66'];

    function send(path: string, client: string) {
        const address = server.address();
        const port = address && typeof address === 'object' ? address.port : 0;
        return request.get(`http://127.0.0.1:${port}${path}`)
            .set('X-Forwarded-For', client)
            .ok(() => true);
    }

    beforeAll(async () => {
        application = new DetectorStandaloneApplication();
        // the default storage is redis: close its connection and use memory storage
        await (application.getService(ObservationStorage) as RedisObservationAdapter).finalize();
        useNoopDataAdapter(application);
        application.useStrategy(ObservationStorage, MemoryObservationAdapter);
        observationStore = application.getService(ObservationStorage);
        server = DetectorStandaloneApplication.newContainer(application).listen();
    });

    afterEach(async () => {
        await observationStore.prune(new Date(Date.now() + 60000));
        for (const event of DetectSamples) {
            for (const subject of subjects) {
                await observationStore.incidents.close(event.name, subject);
            }
        }
    });

    afterAll(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        const cache = application.getConfiguration().getStrategy(DataCacheStrategy as any);
        if (cache) {
            await (cache as DataCacheStrategyWithFinalize).finalize?.();
        }
    });

    it('should use the sample events when events are not configured', () => {
        const service = application.getService(FraudDetectorService);
        expect(Array.from(service.events.values())).toEqual(DetectSamples);
    });

    it('should pass clients which are not blocked', async () => {
        const res = await send('/detect', '10.0.1.1');
        expect(res.status).toBe(204);
    });

    it('should send back forwarded errors', async () => {
        expect((await send('/error/404', '10.0.1.1')).status).toBe(404);
        expect((await send('/error/500', '10.0.1.1')).status).toBe(500);
        expect((await send('/error/not-a-status', '10.0.1.1')).status).toBe(400);
        expect((await send('/error/200', '10.0.1.1')).status).toBe(400);
    });

    it('should block a client after a spike of forwarded errors', async () => {
        const statuses: number[] = [];
        for (let i = 0; i < 12; i++) {
            statuses.push((await send('/error/404', '10.0.0.66')).status);
        }
        // λ=3: the 12th not found error is a spike
        expect(statuses.slice(0, 11).every((status) => status === 404)).toBe(true);
        expect(statuses[11]).toBe(429);
        const blocked = await send('/detect', '10.0.0.66');
        expect(blocked.status).toBe(429);
        expect(blocked.headers['retry-after']).toBe('60');
        expect(blocked.text).toBe('Too many requests to missing resources');
        // other clients are not blocked
        expect((await send('/detect', '10.0.1.1')).status).toBe(204);
    });
});
