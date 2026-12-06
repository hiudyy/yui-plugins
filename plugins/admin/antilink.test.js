import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeJid } from './antilink/enforce.js';
import { createAntilinkFeature } from './antilink/index.js';
import { detectLink, hasAnyLink, isChannelLink, isGroupLink } from './antilink/links.js';
import { createAntilinkStore } from './antilink/store.js';

const GROUP = '120363000000000000@g.us';
const OTHER_GROUP = '120363000000000099@g.us';
const ADMIN = '5511888888888@s.whatsapp.net';
const MEMBER = '5511999999999@s.whatsapp.net';
const BOT = '5511777777777@s.whatsapp.net';
const OWNER = '5511666666666@s.whatsapp.net';

function createFakeDb() {
  const values = new Map();

  return {
    kv: {
      get: (key, fallback) => (values.has(key) ? values.get(key) : fallback),
      set: (key, value) => {
        values.set(key, value);
        return value;
      },
      delete: (key) => values.delete(key),
      list: () => [...values.entries()],
    },
    values,
  };
}

function createWhatsapp(overrides = {}) {
  const calls = {
    remove: [],
    revoke: [],
    sent: [],
    metadata: 0,
  };

  const whatsapp = {
    getSelfJid: () => BOT,
    getGroupMetadata: async () => {
      calls.metadata += 1;
      return {
        participants: [
          { jid: ADMIN, isAdmin: true },
          { jid: MEMBER },
        ],
      };
    },
    groups: {
      remove: async (group, list) => {
        calls.remove.push([group, list]);
        return [{ jid: list[0], status: 'ok', code: 200 }];
      },
    },
    revoke: async (group, target) => {
      calls.revoke.push([group, target]);
    },
    send: async (jid, content, options) => {
      calls.sent.push({ jid, content, options });
    },
  };

  const { groups: groupOverrides, ...rest } = overrides;

  return {
    whatsapp: {
      ...whatsapp,
      ...rest,
      groups: { ...whatsapp.groups, ...groupOverrides },
    },
    calls,
  };
}

function createPluginCtx({
  whatsapp,
  db = createFakeDb(),
  settings = { commandPrefix: '!', ownerJids: [OWNER] },
}) {
  const commands = [];
  const listeners = new Map();

  const ctx = {
    id: 'antilink',
    version: '1.0.0',
    dir: '',
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    config: { get: () => undefined },
    db,
    commands: { register: (definition) => commands.push(definition) },
    events: {
      on: (type, handler) => {
        listeners.set(type, handler);
        return () => {};
      },
      emit: async () => {},
    },
    whatsapp,
    scheduler: { after() {}, every() {}, cancel() {} },
    bot: { name: () => 'Yui', ownerName: () => null, settings: () => settings },
    ui: {},
    host: null,
    client: null,
  };

  return { ctx, commands, listeners, db };
}

async function setup(overrides = {}) {
  const { whatsapp, calls } = createWhatsapp(overrides.whatsapp);
  const db = overrides.db ?? createFakeDb();
  const { ctx, commands, listeners } = createPluginCtx({
    whatsapp,
    db,
    settings: overrides.settings,
  });

  createAntilinkFeature(ctx);

  return { whatsapp, calls, db, commands, listeners };
}

function eventData({
  text = '',
  sender = MEMBER,
  group = GROUP,
  isGroup = true,
  fromMe = false,
} = {}) {
  return {
    text,
    kind: 'text',
    chat: { jid: group, isGroup },
    sender: { jid: sender, phoneJid: normalizeJid(sender), displayName: 'X' },
    isGroup,
    fromMe,
    raw: {
      key: { id: 'm1', remoteJid: group, participant: sender, fromMe },
      message: { conversation: text },
      pushName: 'X',
    },
  };
}

async function runCommand(commands, name, { rawArgs = '', group = GROUP, sender = ADMIN } = {}) {
  const command = commands.find((entry) => entry.name === name);
  const replies = [];

  await command.run({
    chat: { jid: group, isGroup: true },
    sender: { jid: sender },
    rawArgs,
    reply: async (text) => {
      replies.push(text);
      return text;
    },
  });

  return replies;
}

test('registra os três comandos no menu adm com permissão de admin', async () => {
  const { commands } = await setup();

  assert.deepEqual(commands.map((entry) => entry.name), ['antilink', 'antilinkgp', 'antilinkch']);

  for (const command of commands) {
    assert.equal(command.scope, 'group');
    assert.equal(command.permission, 'group_admin');
    assert.equal(command.menu, 'adm');
    assert.equal(command.section, 'Ativações');
    assert.ok(command.description);
    assert.ok(command.tutorial);
  }

  assert.deepEqual(commands[0].aliases, ['antilinkall', 'antilinkgeral']);
});

test('antilink sem argumento alterna o filtro geral', async () => {
  const { commands, db } = await setup();
  const store = createAntilinkStore({ db });

  const first = await runCommand(commands, 'antilink');

  assert.match(first[0], /Antilink ativado/);
  assert.deepEqual(store.read(GROUP), {
    all: true,
    group: false,
    channel: false,
    action: 'both',
  });

  const second = await runCommand(commands, 'antilink');

  assert.match(second[0], /Antilink desativado/);
  assert.deepEqual(store.read(GROUP), {
    all: false,
    group: false,
    channel: false,
    action: 'both',
  });
});

test('antilink com argumento define a ação por grupo', async () => {
  const { commands, db } = await setup();
  const store = createAntilinkStore({ db });

  const remove = await runCommand(commands, 'antilink', { rawArgs: 'remover' });

  assert.match(remove[0], /só remover/);
  assert.equal(store.read(GROUP).action, 'remove');

  const deleted = await runCommand(commands, 'antilink', { rawArgs: 'apagar' });

  assert.match(deleted[0], /só apagar/);
  assert.equal(store.read(GROUP).action, 'delete');

  const both = await runCommand(commands, 'antilink', { rawArgs: 'ambos' });

  assert.match(both[0], /remover e apagar/);
  assert.equal(store.read(GROUP).action, 'both');

  const status = await runCommand(commands, 'antilink', { rawArgs: 'status' });

  assert.match(status[0], /Filtros:/);
  assert.match(status[0], /Ação:/);
});

test('antilink com argumento inválido mostra o uso', async () => {
  const { commands } = await setup();

  const replies = await runCommand(commands, 'antilink', { rawArgs: 'xyz' });

  assert.match(replies[0], /Uso: !antilink/);
});

test('antilinkgp e antilinkch alternam filtros independentes', async () => {
  const { commands, db } = await setup();
  const store = createAntilinkStore({ db });

  await runCommand(commands, 'antilinkgp');
  await runCommand(commands, 'antilinkch');

  assert.deepEqual(store.read(GROUP), {
    all: false,
    group: true,
    channel: true,
    action: 'both',
  });

  const off = await runCommand(commands, 'antilinkgp');

  assert.match(off[0], /grupos desativado/);
  assert.equal(store.read(GROUP).group, false);
  assert.equal(store.read(GROUP).channel, true);
});

test('antilink desligado não reage a links', async () => {
  const { listeners, calls } = await setup();

  await listeners.get('message.received')(eventData({ text: 'olha https://example.com' }));

  assert.equal(calls.remove.length, 0);
  assert.equal(calls.revoke.length, 0);
});

test('antilink ligado remove e apaga a mensagem', async () => {
  const { commands, listeners, calls } = await setup();
  await runCommand(commands, 'antilink');

  await listeners.get('message.received')(eventData({ text: 'olha https://example.com' }));

  assert.deepEqual(calls.remove, [[GROUP, [MEMBER]]]);
  assert.equal(calls.revoke.length, 1);
  assert.equal(calls.revoke[0][0], GROUP);
  assert.equal(calls.revoke[0][1].key.id, 'm1');
  assert.equal(calls.sent.length, 1);
  assert.match(calls.sent[0].content, /^🚫 @5511999999999 foi removido por enviar link\.$/);
  assert.deepEqual(calls.sent[0].options.mentions, [MEMBER]);
});

test('ação remover só remove, sem apagar', async () => {
  const { commands, listeners, calls } = await setup();
  await runCommand(commands, 'antilink');
  await runCommand(commands, 'antilink', { rawArgs: 'remover' });

  await listeners.get('message.received')(eventData({ text: 'https://example.com' }));

  assert.deepEqual(calls.remove, [[GROUP, [MEMBER]]]);
  assert.equal(calls.revoke.length, 0);
  assert.match(calls.sent[0].content, /foi removido/);
});

test('ação apagar só apaga, sem remover', async () => {
  const { commands, listeners, calls } = await setup();
  await runCommand(commands, 'antilink');
  await runCommand(commands, 'antilink', { rawArgs: 'apagar' });

  await listeners.get('message.received')(eventData({ text: 'https://example.com' }));

  assert.equal(calls.remove.length, 0);
  assert.equal(calls.revoke.length, 1);
  assert.equal(calls.sent[0].content, '🔗 Link removido.');
});

test('antilinkgp só reage a link de grupo', async () => {
  const { commands, listeners, calls } = await setup();
  await runCommand(commands, 'antilinkgp');

  await listeners.get('message.received')(eventData({ text: 'veja https://example.com' }));
  assert.equal(calls.remove.length, 0);

  await listeners
    .get('message.received')
    .call(null, eventData({ text: 'entra https://chat.whatsapp.com/ABC123' }));

  assert.deepEqual(calls.remove, [[GROUP, [MEMBER]]]);
});

test('antilinkch só reage a link de canal', async () => {
  const { commands, listeners, calls } = await setup();
  await runCommand(commands, 'antilinkch');

  await listeners
    .get('message.received')
    .call(null, eventData({ text: 'veja https://chat.whatsapp.com/ABC123' }));
  assert.equal(calls.remove.length, 0);

  await listeners
    .get('message.received')
    .call(null, eventData({ text: 'canal https://whatsapp.com/channel/0029AbCd' }));

  assert.deepEqual(calls.remove, [[GROUP, [MEMBER]]]);
});

test('não age em admins, dono, bot, fromMe, comandos ou fora de grupo', async () => {
  const { commands, listeners, calls } = await setup();
  await runCommand(commands, 'antilink');

  const handler = listeners.get('message.received');

  await handler(eventData({ text: 'https://example.com', sender: ADMIN }));
  await handler(eventData({ text: 'https://example.com', sender: OWNER }));
  await handler(eventData({ text: 'https://example.com', sender: BOT }));
  await handler(eventData({ text: 'https://example.com', fromMe: true }));
  await handler(eventData({ text: '!foo https://example.com' }));
  await handler(eventData({ text: 'https://example.com', isGroup: false }));

  assert.equal(calls.remove.length, 0);
});

test('estado é por grupo', async () => {
  const { commands, listeners, calls } = await setup();
  await runCommand(commands, 'antilink', { group: GROUP });

  const handler = listeners.get('message.received');

  await handler(eventData({ text: 'https://example.com', group: OTHER_GROUP }));
  assert.equal(calls.remove.length, 0);

  await handler(eventData({ text: 'https://example.com', group: GROUP }));
  assert.equal(calls.remove.length, 1);
});

test('falha ao consultar admins não remove', async () => {
  const { commands, listeners, calls } = await setup({
    whatsapp: {
      getGroupMetadata: async () => {
        throw new Error('boom');
      },
    },
  });
  await runCommand(commands, 'antilink');

  await listeners.get('message.received')(eventData({ text: 'https://example.com' }));

  assert.equal(calls.remove.length, 0);
});

test('falha ao remover ainda apaga a mensagem e avisa', async () => {
  const { commands, listeners, calls } = await setup({
    whatsapp: {
      groups: {
        remove: async () => {
          throw new Error('sem permissão');
        },
      },
    },
  });
  await runCommand(commands, 'antilink');

  await listeners.get('message.received')(eventData({ text: 'https://example.com' }));

  assert.equal(calls.remove.length, 0);
  assert.equal(calls.revoke.length, 1);
  assert.equal(calls.sent[0].content, '🔗 Link removido.');
});

test('detectLink identifica os tipos e ignora falsos positivos', () => {
  assert.equal(detectLink('https://example.com', { all: true }), 'all');
  assert.equal(detectLink('chat.whatsapp.com/ABC123', { group: true }), 'group');
  assert.equal(detectLink('https://whatsapp.com/channel/0029AbC', { channel: true }), 'channel');
  assert.equal(detectLink('exemplo.com.br', { all: true }), 'all');
  assert.equal(detectLink('wa.me/5511999999999', { all: true }), 'all');
  assert.equal(detectLink('arquivo.jpg', { all: true }), null);
  assert.equal(detectLink('v1.1.0', { all: true }), null);
  assert.equal(detectLink('user@email.com', { all: true }), null);
  assert.equal(detectLink('meu.texto', { all: true }), null);
  assert.equal(detectLink('sem link', { all: true }), null);
  assert.equal(hasAnyLink('t.me/exemplo'), true);
  assert.equal(isGroupLink('https://chat.whatsapp.com/ABC'), true);
  assert.equal(isChannelLink('https://whatsapp.com/channel/0029'), true);
  assert.equal(isChannelLink('https://chat.whatsapp.com/ABC'), false);
});
