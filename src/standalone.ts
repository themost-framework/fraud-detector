import path from 'path';
import minimist from 'minimist';
import { ConfigurationBase } from '@themost/common';
import { DetectorStandaloneApplication } from './DetectorStandaloneApplication';

// usage: standalone [--port|-p <port>] [--host|-h <host>] [--config|-c <config directory>]
const argv = minimist(process.argv.slice(2), {
    string: ['host', 'port', 'config'],
    alias: {
        port: 'p',
        host: 'h',
        config: 'c'
    },
    default: {
        port: process.env.PORT || '3000',
        host: process.env.HOST || '0.0.0.0',
        config: process.env.CONFIG_PATH
    }
});

const port = parseInt(argv.port, 10);
if (Number.isNaN(port) || port < 0 || port > 65535) {
    console.error(`Invalid port: ${argv.port}`);
    process.exit(1);
}
const host: string = argv.host;
// the directory of app.json or app.<NODE_ENV>.json e.g. settings/fraudDetector/redis
const configPath: string | undefined = argv.config ? path.resolve(argv.config) : undefined;

// load the configuration, and apply environment variables e.g. REDIS_PASSWORD
// before the application connects to redis
const configuration = new ConfigurationBase(configPath);
if (process.env.REDIS_PASSWORD) {
    configuration.setSourceAt('settings/fraudDetector/redis/password', process.env.REDIS_PASSWORD);
}
const application = new DetectorStandaloneApplication(configuration.getSource());
const app = DetectorStandaloneApplication.newContainer(application);

app.listen(port, host, () => {
    console.log(`Fraud detector server listening on http://${host}:${port}`);
});
