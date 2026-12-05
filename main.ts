import { runBot } from './vendor/agentfun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

// The unmodified SDK owns NDJSON framing, state updates, and one reply per batch.
// Construct policy state once, after process startup, for this replay alone.
const policy = createStrategy(DEFAULT_PARAMS);
await runBot(policy);
