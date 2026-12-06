import Express from 'express';
import { Server } from 'http';
import request from 'superagent';

function getServerAddress(server: Server) {
    const address = server.address();
    if (typeof address === 'string') {
        return address;
    } else if (address && typeof address === 'object') {
        return `http://127.0.0.1:${address.port}`;
    }
    throw new Error('Server is not listening');
}

describe('Express Application', () => {

    let server: Server;
    beforeAll(() => {
        const app = Express();
        server = app.listen();
        app.get('/', (req, res) => {
            res.send('A sample application which demonstrates the use of Express with FraudDetectorService');
        });
        // handle 404 errors
        app.use((req, res, next) => {
            res.status(404).send('Not Found');
        });
    });

    afterAll(() => {
        // Close the server after all tests
        // Assuming the server instance is stored in a variable
        server.close();
    });

    it('should get index page', () => {
        return request.get(getServerAddress(server))
            .then(res => {
                expect(res.text).toBe('A sample application which demonstrates the use of Express with FraudDetectorService');
            });
    });
});