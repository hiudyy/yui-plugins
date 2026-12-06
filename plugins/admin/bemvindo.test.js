import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBemvindoFeature } from './bemvindo/index.js';
import { buildWelcomeValues, mentionJids, renderWelcome } from './bemvindo/welcome.js';

const GROUP = '120363000000000000@g.us';
const OTHER_GROUP = '120363000000000099@g.us';
const ADMIN = '5511888888888@s.whatsapp.net';
const MEMBER = '5511999999999@s.whatsapp.net';
const MEMBER_USER = '5511999999999';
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

function createMemoryMediaStore() {
  const entries = new Map();

  return {
    get: (group) => entries.get(group) ?? null,
    info: (group) => {
      const media = entries.get(group);

      return media
        ? { type: media.type, mimetype: media.mimetype, size: media.data.length, updatedAt: 0 }
        : null;
    },
    set: (group, media) => {
      entries.set(group, { ...media });
      return media;
    },
    remove: (group) => entries.delete(group),
    entries,
  };
}

function createWhatsapp(overrides = {}) {
  const calls = {
    send: [],
    sendImage: [],
    sendVideo: [],
    downloads: [],
    metadata: 0,
  };

  const base = {
    getSelfJid: () => BOT,
    getGroupMetadata: async () => {
      calls.metadata += 1;
      return {
        subject: 'Grupo Teste',
        desc: 'Regras',
        participants: [{ jid: MEMBER }, { jid: ADMIN }],
      };
    },
    downloadMedia: async (source, options) => {
      calls.downloads.push({ source, options });
      return new Uint8Array([1, 2, 3, 4]);
    },
    send: async (jid, content, options) => {
      calls.send.push({ jid, content, options });
    },
    sendImage: async (jid, data, options) => {
      calls.sendImage.push({ jid, data, options });
    },
    sendVideo: async (jid, data, options) => {
      calls.sendVideo.push({ jid, data, options });
    },
  };

  return { whatsapp: { ...base, ...overrides }, calls };
}

function createPluginCtx({ whatsapp, db, settings, configValues = {} }) {
  const commands = [];
  const listeners = new Map();

  const ctx = {
    id: 'bemvindo',
    version: '1.0.0',
    dir: '',
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    config: { get: (key) => configValues[key] },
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

  return { ctx, commands, listeners };
}

async function setup(overrides = {}) {
  const { whatsapp, calls } = createWhatsapp(overrides.whatsapp);
  const db = overrides.db ?? createFakeDb();
  const mediaStore = overrides.mediaStore ?? createMemoryMediaStore();
  const settings = overrides.settings ?? { commandPrefix: '!', ownerJids: [OWNER] };
  const { ctx, commands, listeners } = createPluginCtx({
    whatsapp,
    db,
    settings,
    configValues: overrides.configValues,
  });

  createBemvindoFeature(ctx, { mediaStore });

  return { whatsapp, calls, db, mediaStore, commands, listeners };
}

function commandMessage({ text = '', quoted = null } = {}) {
  if (quoted) {
    return {
      message: {
        extendedTextMessage: {
          text,
          contextInfo: { quotedMessage: quoted },
        },
      },
    };
  }

  return { message: { conversation: text } };
}

async function runCommand(commands, name, { rawArgs = '', message = commandMessage(), group = GROUP, whatsapp } = {}) {
  const command = commands.find((entry) => entry.name === name);
  const replies = [];

  await command.run({
    chat: { jid: group, isGroup: true },
    sender: { jid: ADMIN },
    rawArgs,
    message,
    whatsapp,
    reply: async (text) => {
      replies.push(text);
      return text;
    },
  });

  return replies;
}

function joinEvent(participants = [{ jid: MEMBER, phoneJid: MEMBER, displayName: 'Ana' }], group = GROUP) {
  return { groupJid: group, authorJid: ADMIN, action: 'add', participants, raw: {} };
}

test('registra os comandos na seção Ativações do menu adm', async () => {
  const { commands } = await setup();

  assert.deepEqual(
    commands.map((entry) => entry.name),
    ['bemvindo', 'legendabv', 'midiabv'],
  );

  for (const command of commands) {
    assert.equal(command.menu, 'adm');
    assert.equal(command.section, 'Ativações');
    assert.equal(command.scope, 'group');
    assert.equal(command.permission, 'group_admin');
    assert.ok(command.description);
    assert.ok(command.tutorial);
  }

  assert.deepEqual(commands[0].aliases, ['bv']);
});

test('bemvindo alterna o estado do grupo', async () => {
  const { commands, db, whatsapp } = await setup();
  const { createWelcomeStore } = await import('./bemvindo/state.js');
  const store = createWelcomeStore({ db });

  const on = await runCommand(commands, 'bemvindo', { whatsapp });

  assert.match(on[0], /Boas-vindas ativadas/);
  assert.equal(store.read(GROUP).enabled, true);

  const off = await runCommand(commands, 'bemvindo', { whatsapp });

  assert.match(off[0], /Boas-vindas desativadas/);
  assert.equal(store.read(GROUP).enabled, false);
});

test('legendabv sem argumento mostra placeholders e status', async () => {
  const { commands, whatsapp } = await setup();

  const replies = await runCommand(commands, 'legendabv', { whatsapp });

  assert.match(replies[0], /#mencao#/);
  assert.match(replies[0], /#membros#/);
  assert.match(replies[0], /#nomegp#/);
  assert.match(replies[0], /#desc#/);
  assert.match(replies[0], /Boas-vindas:\* desativadas/);
  assert.match(replies[0], /Texto atual/);
});

test('legendabv salva, mostra e reseta o texto', async () => {
  const { commands, db, whatsapp } = await setup();
  const { createWelcomeStore } = await import('./bemvindo/state.js');
  const store = createWelcomeStore({ db });

  const replies = await runCommand(commands, 'legendabv', {
    rawArgs: 'Oi #mencao#!',
    whatsapp,
  });

  assert.match(replies[0], /Texto de boas-vindas salvo/);
  assert.equal(store.read(GROUP).text, 'Oi #mencao#!');

  await runCommand(commands, 'legendabv', { rawArgs: 'reset', whatsapp });

  assert.equal(store.read(GROUP).text, null);
});

test('legendabv recusa texto acima do limite', async () => {
  const { commands, db, whatsapp } = await setup({ configValues: { maxTextLength: 10 } });
  const { createWelcomeStore } = await import('./bemvindo/state.js');
  const store = createWelcomeStore({ db });

  const replies = await runCommand(commands, 'legendabv', {
    rawArgs: 'a'.repeat(11),
    whatsapp,
  });

  assert.match(replies[0], /passou de 10 caracteres/);
  assert.equal(store.read(GROUP).text, null);
});

test('midiabv salva imagem citada', async () => {
  const { commands, mediaStore, whatsapp } = await setup();

  const replies = await runCommand(commands, 'midiabv', {
    whatsapp,
    message: commandMessage({
      quoted: { imageMessage: { mimetype: 'image/jpeg' } },
    }),
  });

  assert.match(replies[0], /imagem/);
  assert.equal(mediaStore.get(GROUP).type, 'image');
  assert.equal(mediaStore.get(GROUP).mimetype, 'image/jpeg');
});

test('midiabv salva vídeo enviado direto', async () => {
  const { commands, mediaStore, whatsapp } = await setup();

  const replies = await runCommand(commands, 'midiabv', {
    whatsapp,
    message: { message: { videoMessage: { mimetype: 'video/mp4' } } },
  });

  assert.match(replies[0], /vídeo/);
  assert.equal(mediaStore.get(GROUP).type, 'video');
});

test('midiabv off remove a mídia', async () => {
  const { commands, mediaStore, whatsapp } = await setup();

  mediaStore.set(GROUP, { type: 'image', mimetype: 'image/jpeg', data: new Uint8Array([1]) });

  const replies = await runCommand(commands, 'midiabv', { rawArgs: 'off', whatsapp });

  assert.match(replies[0], /removida/);
  assert.equal(mediaStore.get(GROUP), null);
});

test('midiabv sem mídia mostra a ajuda', async () => {
  const { commands, whatsapp } = await setup();

  const replies = await runCommand(commands, 'midiabv', { whatsapp });

  assert.match(replies[0], /Mídia das boas-vindas/);
  assert.match(replies[0], /responda a uma imagem\/vídeo/);
});

test('midiabv recusa mídia acima do limite', async () => {
  const { commands, mediaStore, whatsapp } = await setup({
    configValues: { maxMediaBytes: 2 },
  });

  const replies = await runCommand(commands, 'midiabv', {
    whatsapp,
    message: { message: { imageMessage: { mimetype: 'image/jpeg' } } },
  });

  assert.match(replies[0], /passou de/);
  assert.equal(mediaStore.get(GROUP), null);
});

test('boas-vindas desligadas não enviam nada', async () => {
  const { listeners, calls, whatsapp } = await setup();

  await listeners.get('group.participants.add')(joinEvent());

  assert.equal(calls.send.length, 0);
  assert.equal(calls.metadata, 0);
  assert.equal(whatsapp.getSelfJid(), BOT);
});

test('boas-vindas envia o texto padrão com menção e dados do grupo', async () => {
  const { commands, listeners, calls, whatsapp } = await setup();
  await runCommand(commands, 'bemvindo', { whatsapp });

  await listeners.get('group.participants.add')(joinEvent());

  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].jid, GROUP);
  assert.match(calls.send[0].content, /@5511999999999/);
  assert.match(calls.send[0].content, /Grupo Teste/);
  assert.match(calls.send[0].content, /Membros: \*2\*/);
  assert.match(calls.send[0].content, /Regras/);
  assert.deepEqual(calls.send[0].options.mentions, [MEMBER]);
});

test('texto personalizado resolve os placeholders', async () => {
  const { commands, listeners, calls, whatsapp } = await setup();
  await runCommand(commands, 'bemvindo', { whatsapp });
  await runCommand(commands, 'legendabv', {
    rawArgs: 'Oi #nome#! Você é o #membros#º no #nomegp# (#desc#). Bot: #bot#. #numerodele#',
    whatsapp,
  });

  await listeners.get('group.participants.add')(joinEvent());

  const text = calls.send[0].content;

  assert.match(text, /Oi Ana! Você é o 2º no Grupo Teste \(Regras\)\. Bot: Yui\. @5511999999999/);
});

test('mídia imagem vai como legenda com menção', async () => {
  const { commands, listeners, calls, mediaStore, whatsapp } = await setup();
  await runCommand(commands, 'bemvindo', { whatsapp });
  mediaStore.set(GROUP, { type: 'image', mimetype: 'image/jpeg', data: new Uint8Array([9, 9]) });

  await listeners.get('group.participants.add')(joinEvent());

  assert.equal(calls.sendImage.length, 1);
  assert.equal(calls.sendImage[0].jid, GROUP);
  assert.match(calls.sendImage[0].options.caption, /@5511999999999/);
  assert.deepEqual(calls.sendImage[0].options.mentions, [MEMBER]);
  assert.equal(calls.send.length, 0);
});

test('mídia vídeo vai como GIF', async () => {
  const { commands, listeners, calls, mediaStore, whatsapp } = await setup();
  await runCommand(commands, 'bemvindo', { whatsapp });
  mediaStore.set(GROUP, { type: 'video', mimetype: 'video/mp4', data: new Uint8Array([7]) });

  await listeners.get('group.participants.add')(joinEvent());

  assert.equal(calls.sendVideo.length, 1);
  assert.equal(calls.sendVideo[0].options.gifPlayback, true);
  assert.match(calls.sendVideo[0].options.caption, /@5511999999999/);
  assert.equal(calls.send.length, 0);
});

test('falha na mídia cai para o texto', async () => {
  const { commands, listeners, calls, mediaStore } = await setup({
    whatsapp: {
      sendImage: async () => {
        throw new Error('boom');
      },
    },
  });
  await runCommand(commands, 'bemvindo', { whatsapp: undefined });
  mediaStore.set(GROUP, { type: 'image', mimetype: 'image/jpeg', data: new Uint8Array([1]) });

  await listeners.get('group.participants.add')(joinEvent());

  assert.equal(calls.send.length, 1);
  assert.match(calls.send[0].content, /@5511999999999/);
});

test('texto longo com mídia manda mídia sem legenda e texto separado', async () => {
  const { commands, listeners, calls, mediaStore, whatsapp } = await setup();
  await runCommand(commands, 'bemvindo', { whatsapp });
  await runCommand(commands, 'legendabv', {
    rawArgs: `#mencao# ${'a'.repeat(1200)}`,
    whatsapp,
  });
  mediaStore.set(GROUP, { type: 'image', mimetype: 'image/jpeg', data: new Uint8Array([1]) });

  await listeners.get('group.participants.add')(joinEvent());

  assert.equal(calls.sendImage.length, 1);
  assert.equal(calls.sendImage[0].options.caption, undefined);
  assert.equal(calls.send.length, 1);
  assert.deepEqual(calls.send[0].options.mentions, [MEMBER]);
});

test('não dá boas-vindas para a própria Yui', async () => {
  const { commands, listeners, calls, whatsapp } = await setup();
  await runCommand(commands, 'bemvindo', { whatsapp });

  await listeners.get('group.participants.add')(
    joinEvent([{ jid: BOT, phoneJid: BOT, displayName: 'Yui' }]),
  );

  assert.equal(calls.send.length, 0);
});

test('estado é por grupo', async () => {
  const { commands, listeners, calls, whatsapp } = await setup();
  await runCommand(commands, 'bemvindo', { whatsapp, group: GROUP });

  await listeners.get('group.participants.add')(joinEvent(undefined, OTHER_GROUP));
  assert.equal(calls.send.length, 0);

  await listeners.get('group.participants.add')(joinEvent(undefined, GROUP));
  assert.equal(calls.send.length, 1);
});

test('renderWelcome aceita aliases e mantém placeholder desconhecido', () => {
  const values = buildWelcomeValues({
    participants: [{ jid: MEMBER, phoneJid: MEMBER, displayName: 'Ana' }],
    metadata: { subject: 'Grupo', desc: 'Regras', participants: [{ jid: MEMBER }] },
    botName: 'Yui',
    now: new Date(2026, 11, 5, 9, 7),
  });

  const text = renderWelcome(
    '#nomedogp#|#descricao#|#totalmembros#|#menção#|#data#|#hora#|#desconhecido#',
    values,
  );

  assert.equal(
    text,
    'Grupo|Regras|1|@5511999999999|05/12/2026|09:07|#desconhecido#',
  );
});

test('mentionJids deduplica e prefere o phoneJid', () => {
  assert.deepEqual(
    mentionJids([
      { jid: '111@lid', phoneJid: MEMBER },
      { jid: MEMBER, phoneJid: MEMBER },
      { jid: '222@lid' },
    ]),
    [MEMBER, '222@lid'],
  );
});
