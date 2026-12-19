import { randomUUID } from 'node:crypto';
import { hostTools, serveStdio, clientSummary } from './protocol.mjs';
import { invoke } from './client.mjs';
import { createHostSession } from './host-session.mjs';
import { isKnownAgent } from './agents.mjs';

const agent = process.env.COACT_HOST_AGENT || 'codex';
if (!isKnownAgent(agent)) throw new Error('Unknown host agent');
const identity = { role: 'leader', agent, session: randomUUID() };

// host.mjs stays startup and wiring only: listening, reconnect, pending-action
// receipts, statistics and shutdown live in the host session.
const session = createHostSession({ identity, write: payload => server.notify(payload) });

const server = serveStdio({ tools: hostTools, call: async (name, args, options) => {
  session.beginTool(name, args);
  let result;
  if (name === 'coact_wait') result = await session.wait(args, options);
  else {
    result = await invoke(name.replace('coact_', ''), args, identity, undefined, options);
    // capabilities stays pull-only; the appended waiting block declares what
    // this host can honestly promise about modes, transport limits and Tasks,
    // and the client block reports the recorded handshake or explicit unknowns.
    if (name === 'coact_observe' && args?.capabilities === true)
      result = { ...result, waiting: session.waitingCapability(), client: clientSummary(server) };
  }
  session.recordResponse(name, args, result);
  return result;
}, onClose: () => session.close() });
session.start();
