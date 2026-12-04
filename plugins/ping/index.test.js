import assert from 'node:assert/strict';
import { test } from 'node:test';
import plugin from './index.js';

function createCtx() {
  const registered = [];

  return {
    registered,
    commands: {
      register: (definition) => {
        registered.push(definition);
        return definition;
      },
    },
    config: { get: (key) => (key === 'cooldownMs' ? 0 : undefined) },
  };
}

test('ping responde cartão com uptime, memória e latência', async () => {
  const ctx = createCtx();
  await plugin.setup(ctx);

  assert.equal(ctx.registered.length, 1);
  assert.equal(ctx.registered[0].name, 'ping');

  const replies = [];
  const sentAt = Date.now() / 1000 - 0.102;

  await ctx.registered[0].run({
    message: { timestampSeconds: sentAt },
    reply: async (text) => { replies.push(text); },
  });

  assert.match(replies[0], /• \*Online há:\* \d+[dhms]/);
  assert.match(replies[0], /• \*Memória:\* \d+\.\d MB/);
  assert.match(replies[0], /• \*Tempo de resposta:\* 0\.1\d\ds/);
  assert.doesNotMatch(replies[0], /pong/i);
});

test('ping sem timestamp responde com latência zerada', async () => {
  const ctx = createCtx();
  await plugin.setup(ctx);

  const replies = [];

  await ctx.registered[0].run({
    message: {},
    reply: async (text) => { replies.push(text); },
  });

  assert.match(replies[0], /• \*Tempo de resposta:\* 0\.000s/);
});
