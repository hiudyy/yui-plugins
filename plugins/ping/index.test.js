import assert from 'node:assert/strict';
import { test } from 'node:test';
import plugin from './index.js';

function createCtx() {
  const registered = [];
  const listeners = new Map();
  const host = {
    list: () => [
      { id: 'ping', enabled: true, status: 'started', commandCount: 1 },
      { id: 'sticker', enabled: true, status: 'started', commandCount: 3 },
      { id: 'off', enabled: false, status: 'disabled', commandCount: 9 },
    ],
  };

  return {
    registered,
    listeners,
    host,
    commands: {
      register: (definition) => {
        registered.push(definition);
        return definition;
      },
    },
    events: {
      on: (type, handler) => {
        listeners.set(type, handler);
        return () => listeners.delete(type);
      },
    },
    config: { get: (key) => (key === 'cooldownMs' ? 0 : undefined) },
  };
}

test('ping responde cartão com uptime, memória, carga, plugins e latência', async () => {
  const ctx = createCtx();
  await plugin.setup(ctx);

  assert.equal(ctx.registered.length, 1);
  assert.equal(ctx.registered[0].name, 'ping');
  assert.equal(typeof ctx.listeners.get('message.received'), 'function');

  const countMessage = ctx.listeners.get('message.received');

  countMessage({});
  countMessage({});
  countMessage({});

  const replies = [];
  const sentAt = Date.now() / 1000 - 0.102;

  await ctx.registered[0].run({
    message: { timestampSeconds: sentAt },
    reply: async (text) => { replies.push(text); },
  });

  assert.match(replies[0], /• \*Online há:\* \d+[dhms]/);
  assert.match(replies[0], /• \*Memória:\* \d+\.\d MB/);
  assert.match(replies[0], /• \*Carga:\* \d+\.\d{2} \/ \d+\.\d{2} \/ \d+\.\d{2} \(\d+ núcleos?\)/);
  assert.match(replies[0], /• \*Plugins:\* 2 ativos • 4 comandos/);
  assert.match(replies[0], /• \*Mensagens:\* 3 nesta sessão/);
  assert.match(replies[0], /• \*Tempo de resposta:\* 0\.1\d\ds/);
  assert.doesNotMatch(replies[0], /pong/i);
});

test('ping sem timestamp responde com latência zerada e zero mensagens', async () => {
  const ctx = createCtx();
  await plugin.setup(ctx);

  const replies = [];

  await ctx.registered[0].run({
    message: {},
    reply: async (text) => { replies.push(text); },
  });

  assert.match(replies[0], /• \*Mensagens:\* 0 nesta sessão/);
  assert.match(replies[0], /• \*Tempo de resposta:\* 0\.000s/);
});

test('ping mostra indisponível quando o host não expõe plugins', async () => {
  const ctx = createCtx();
  ctx.host = null;
  await plugin.setup(ctx);

  const replies = [];

  await ctx.registered[0].run({
    message: {},
    reply: async (text) => { replies.push(text); },
  });

  assert.match(replies[0], /• \*Plugins:\* indisponível/);
});
