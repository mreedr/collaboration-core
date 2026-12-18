#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
// Start the room server:  collaboration-rooms [--port 4450] [--db FILE] [--secure] [--new-host-link] [--tailnet]
// With --secure, the host's sign-in key is kept beside the store (FILE.host, readable only by its owner),
// so a restart keeps the sign-in link; --new-host-link retires it and makes a new one.
// (or node app/start.mjs). The store defaults to var/rooms.db under the folder it is started from.
import { parseArgs } from 'node:util';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { startServer } from './server.mjs';

const { values } = parseArgs({ options: {
  port: { type: 'string', default: '4450' },
  db: { type: 'string', default: resolve('var/rooms.db') },
  secure: { type: 'boolean', default: false },
  'new-host-link': { type: 'boolean', default: false },
  tailnet: { type: 'boolean', default: false },
} });

let tailnet = null;
if (values.tailnet) {
  const ip = execFileSync('tailscale', ['ip', '-4'], { encoding: 'utf8' }).trim().split('\n')[0];
  const self = JSON.parse(execFileSync('tailscale', ['status', '--json'], { encoding: 'utf8' })).Self;
  tailnet = { ip, names: [self?.DNSName?.replace(/\.$/, ''), self?.HostName].filter(Boolean) };
}
if (values.db !== ':memory:') mkdirSync(dirname(values.db), { recursive: true });
const hostFile = values.db === ':memory:' ? null : `${values.db}.host`;
const server = await startServer({ db: values.db, port: Number(values.port), secure: values.secure, tailnet, log: console.error, hostFile, newHostLink: values['new-host-link'] });
console.log(`Rooms at ${server.url}  (store: ${values.db})`);
if (server.signIn) console.log(`Sign in as host, once per browser: ${server.signIn}`);
else console.log(tailnet ? 'Open mode on your tailnet: anyone on it can host. Use --secure to require sign-in.' : 'Open mode on loopback: anyone on this machine can host. Use --secure to require sign-in.');
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close().then(() => process.exit(0)));
