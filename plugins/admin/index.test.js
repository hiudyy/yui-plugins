import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAdminPlugin } from './index.js';
import { findParticipant, parseGroupState, resolveTarget } from './helpers.js';

const GROUP = '120363000000000000@g.us';
const ADMIN = '5511888888888@s.whatsapp.net';
const MEMBER = '5511999999999@s.whatsapp.net';
const BOT = '5511777777777@s.whatsapp.net';

function createWhatsapp(overrides = {}) {
  const calls = {
    remove: [],
    promote: [],
    demote: [],
    setSubject: [],
    setDescription: [],
    setSetting: [],
    sent: [],
    picture: null,
    downloaded: null,
  };

  const whatsapp = {
    getSelfJid: () => BOT,
    groups: {
      metadata: async () => ({
        subject: 'Grupo atual',
        desc: 'Descrição atual',
        announce: false,
        participants: [],
      }),
      remove: async (group, list) => {
        calls.remove.push([group, list]);
        return [{ jid: list[0], status: 'ok', code: 200 }];
      },
      promote: async (group, list) => {
        calls.promote.push([group, list]);
        return [{ jid: list[0], status: 'ok', code: 200 }];
      },
      demote: async (group, list) => {
        calls.demote.push([group, list]);
        return [{ jid: list[0], status: 'ok', code: 200 }];
      },
      inviteCode: async () => 'ABC123',
      setSubject: async (group, name) => {
        calls.setSubject.push([group, name]);
      },
      setDescription: async (group, desc) => {
        calls.setDescription.push([group, desc]);
      },
    },
    raw: {
      group: {
        setSetting: async (group, setting, value) => {
          calls.setSetting.push([group, setting, value]);
        },
      },
      profile: {
        setProfilePicture: async (bytes, jid) => {
          calls.picture = [bytes, jid];
          return 'picture-id';
        },
      },
    },
    send: async (jid, content, options) => {
      calls.sent.push({ jid, content, options });
    },
    downloadMedia: async (source) => {
      calls.downloaded = source;
      return Buffer.from('image-bytes');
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

function createPluginCtx({ whatsapp, db = createFakeDb(), settings = { commandPrefix: '!' } }) {
  const commands = [];
  const listeners = new Map();

  const ctx = {
    id: 'admin',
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

  return { ctx, commands, listeners };
}

function createCommandCtx({ whatsapp, rawArgs = '', message, replies, sender = ADMIN }) {
  return {
    message,
    args: {},
    rawArgs,
    sender: { jid: sender },
    chat: { jid: GROUP, isGroup: true },
    group: { jid: GROUP },
    reply: async (text) => replies.push(text),
    send: async () => {},
    db: {},
    config: {},
    logger: { warn() {}, error() {} },
    whatsapp,
    scheduler: {},
  };
}

function mentionMessage(jid) {
  return {
    key: { id: 'm1' },
    message: { extendedTextMessage: { text: '!cmd', contextInfo: { mentionedJid: [jid] } } },
  };
}

function quotedMessage(jid, quoted) {
  return {
    key: { id: 'm1' },
    message: {
      extendedTextMessage: { text: '!cmd', contextInfo: { participant: jid, quotedMessage: quoted } },
    },
  };
}

function plainMessage() {
  return { key: { id: 'm1' }, message: {} };
}

function findCommand(commands, name) {
  return commands.find((entry) => entry.name === name);
}

async function setup(overrides = {}) {
  const { whatsapp, calls } = createWhatsapp(overrides.whatsapp);
  const db = overrides.db ?? createFakeDb();
  const mediaStore = overrides.mediaStore ?? createMemoryMediaStore();
  const { ctx, commands, listeners } = createPluginCtx({
    whatsapp,
    db,
    settings: overrides.settings,
  });
  const normalized = [];
  const normalizePhoto =
    overrides.normalizePhoto ??
    (async (bytes) => {
      normalized.push(Buffer.from(bytes));

      return Buffer.from(`normalized:${bytes.length}`);
    });

  await createAdminPlugin({ normalizePhoto, mediaStore }).setup(ctx);

  return { whatsapp, calls, commands, listeners, normalized, db, mediaStore };
}

test('registra os quatorze comandos de administração', async () => {
  const { commands } = await setup();

  assert.deepEqual(
    commands.map((entry) => entry.name),
    [
      'ban',
      'promover',
      'rebaixar',
      'gp',
      'linkgp',
      'nomegp',
      'descgp',
      'fotogp',
      'antilink',
      'antilinkgp',
      'antilinkch',
      'bemvindo',
      'legendabv',
      'midiabv',
    ],
  );

  for (const command of commands) {
    assert.equal(command.scope, 'group');
    assert.equal(command.permission, 'group_admin');
    assert.ok(command.description);
    assert.ok(command.tutorial);
  }

  assert.deepEqual(findCommand(commands, 'ban').aliases, ['banir']);
  assert.equal(findCommand(commands, 'gp').menu, 'adm');
  assert.equal(findCommand(commands, 'ban').section, 'Membros');
  assert.equal(findCommand(commands, 'rebaixar').section, 'Membros');
  assert.equal(findCommand(commands, 'gp').section, 'Grupo');
  assert.equal(findCommand(commands, 'fotogp').section, 'Grupo');
  assert.equal(findCommand(commands, 'antilink').section, 'Ativações');
  assert.equal(findCommand(commands, 'bemvindo').section, 'Ativações');
  assert.deepEqual(findCommand(commands, 'bemvindo').aliases, ['bv']);
});

test('parseGroupState entende a/f e variações', () => {
  assert.equal(parseGroupState(''), null);
  assert.equal(parseGroupState('a'), 'open');
  assert.equal(parseGroupState('abrir'), 'open');
  assert.equal(parseGroupState('f'), 'closed');
  assert.equal(parseGroupState('fechado'), 'closed');
  assert.equal(parseGroupState('x'), 'invalid');
});

test('resolveTarget prioriza menção, depois citação e depois número', () => {
  assert.equal(resolveTarget({ message: mentionMessage(MEMBER).message, rawArgs: '' }), MEMBER);
  assert.equal(
    resolveTarget({
      message: quotedMessage(MEMBER, { conversation: 'oi' }).message,
      rawArgs: '',
    }),
    MEMBER,
  );
  assert.equal(
    resolveTarget({ message: plainMessage().message, rawArgs: '5511999999999' }),
    MEMBER,
  );
  assert.equal(resolveTarget({ message: plainMessage().message, rawArgs: '123' }), null);
});

test('findParticipant encontra por JID e por telefone', () => {
  const metadata = {
    participants: [
      { jid: '999@lid', phoneJid: MEMBER, isAdmin: false },
      { jid: ADMIN, isAdmin: true },
    ],
  };

  assert.equal(findParticipant(metadata, '999@lid')?.phoneJid, MEMBER);
  assert.equal(findParticipant(metadata, MEMBER)?.jid, '999@lid');
  assert.equal(findParticipant(metadata, '000@s.whatsapp.net'), null);
});

test('ban por menção remove o membro e envia a menção', async () => {
  const { whatsapp, commands, calls } = await setup();
  const replies = [];

  await findCommand(commands, 'ban').run(
    createCommandCtx({ whatsapp, message: mentionMessage(MEMBER), replies }),
  );

  assert.deepEqual(calls.remove, [[GROUP, [MEMBER]]]);
  assert.equal(replies.length, 0);
  assert.equal(calls.sent.length, 1);
  assert.equal(calls.sent[0].jid, GROUP);
  assert.match(calls.sent[0].content, /^🚫 @5511999999999 foi banido do grupo\.$/);
  assert.deepEqual(calls.sent[0].options.mentions, [MEMBER]);
});

test('ban usa o JID do grupo (LID) na menção', async () => {
  const { whatsapp, commands, calls } = await setup({
    whatsapp: {
      groups: {
        metadata: async () => ({
          participants: [{ jid: '999@lid', phoneJid: MEMBER }],
        }),
      },
    },
  });
  const replies = [];

  await findCommand(commands, 'ban').run(
    createCommandCtx({
      whatsapp,
      rawArgs: '5511999999999',
      message: plainMessage(),
      replies,
    }),
  );

  assert.equal(calls.sent.length, 1);
  assert.match(calls.sent[0].content, /@999 foi banido/);
  assert.deepEqual(calls.sent[0].options.mentions, ['999@lid']);
});

test('ban sem alvo mostra o uso', async () => {
  const { whatsapp, commands } = await setup();
  const replies = [];

  await findCommand(commands, 'ban').run(
    createCommandCtx({ whatsapp, message: plainMessage(), replies }),
  );

  assert.match(replies[0], /Use: !ban/);
});

test('ban não age em si mesmo nem no bot', async () => {
  const { whatsapp, commands } = await setup();

  const selfReplies = [];

  await findCommand(commands, 'ban').run(
    createCommandCtx({ whatsapp, message: mentionMessage(ADMIN), replies: selfReplies }),
  );

  assert.match(selfReplies[0], /em si mesmo/);

  const botReplies = [];

  await findCommand(commands, 'ban').run(
    createCommandCtx({ whatsapp, message: mentionMessage(BOT), replies: botReplies }),
  );

  assert.match(botReplies[0], /em mim mesma/);
});

test('ban por número monta o JID do telefone', async () => {
  const { whatsapp, commands, calls } = await setup();

  await findCommand(commands, 'ban').run(
    createCommandCtx({
      whatsapp,
      rawArgs: '5511999999999',
      message: plainMessage(),
      replies: [],
    }),
  );

  assert.deepEqual(calls.remove, [[GROUP, [MEMBER]]]);
});

test('promover chama promote e menciona o membro', async () => {
  const { whatsapp, commands, calls } = await setup();

  await findCommand(commands, 'promover').run(
    createCommandCtx({ whatsapp, message: mentionMessage(MEMBER), replies: [] }),
  );

  assert.deepEqual(calls.promote, [[GROUP, [MEMBER]]]);
  assert.equal(calls.sent.length, 1);
  assert.match(calls.sent[0].content, /@5511999999999 agora é admin/);
  assert.deepEqual(calls.sent[0].options.mentions, [MEMBER]);
});

test('rebaixar chama demote e menciona o membro', async () => {
  const { whatsapp, commands, calls } = await setup();

  await findCommand(commands, 'rebaixar').run(
    createCommandCtx({ whatsapp, message: mentionMessage(MEMBER), replies: [] }),
  );

  assert.deepEqual(calls.demote, [[GROUP, [MEMBER]]]);
  assert.equal(calls.sent.length, 1);
  assert.match(calls.sent[0].content, /@5511999999999 não é mais admin/);
  assert.deepEqual(calls.sent[0].options.mentions, [MEMBER]);
});

test('rebaixar recusa o criador do grupo', async () => {
  let demoteCalls = 0;

  const { whatsapp, commands } = await setup({
    whatsapp: {
      groups: {
        metadata: async () => ({
          subject: 'Grupo',
          participants: [{ jid: MEMBER, isSuperAdmin: true }],
        }),
        demote: async () => {
          demoteCalls += 1;
          return [];
        },
      },
    },
  });
  const replies = [];

  await findCommand(commands, 'rebaixar').run(
    createCommandCtx({ whatsapp, message: mentionMessage(MEMBER), replies }),
  );

  assert.match(replies[0], /criador do grupo/);
  assert.equal(demoteCalls, 0);
});

test('gp f fecha e gp a abre o grupo', async () => {
  const { whatsapp, commands, calls } = await setup();

  await findCommand(commands, 'gp').run(
    createCommandCtx({ whatsapp, rawArgs: 'f', replies: [] }),
  );
  await findCommand(commands, 'gp').run(
    createCommandCtx({ whatsapp, rawArgs: 'a', replies: [] }),
  );

  assert.deepEqual(calls.setSetting, [
    [GROUP, 'announcement', true],
    [GROUP, 'announcement', false],
  ]);
});

test('gp sem argumento mostra o estado atual', async () => {
  const { whatsapp, commands } = await setup();
  const replies = [];

  await findCommand(commands, 'gp').run(
    createCommandCtx({ whatsapp, rawArgs: '', replies }),
  );

  assert.match(replies[0], /aberto/);
});

test('gp inválido mostra o uso', async () => {
  const { whatsapp, commands } = await setup();
  const replies = [];

  await findCommand(commands, 'gp').run(
    createCommandCtx({ whatsapp, rawArgs: 'x', replies }),
  );

  assert.match(replies[0], /gp a\|f/);
});

test('linkgp envia o link do convite', async () => {
  const { whatsapp, commands } = await setup();
  const replies = [];

  await findCommand(commands, 'linkgp').run(createCommandCtx({ whatsapp, replies }));

  assert.match(replies[0], /https:\/\/chat\.whatsapp\.com\/ABC123/);
});

test('nomegp altera o nome e mostra o atual sem argumento', async () => {
  const { whatsapp, commands, calls } = await setup();
  const replies = [];

  await findCommand(commands, 'nomegp').run(
    createCommandCtx({ whatsapp, rawArgs: 'Novo nome', replies }),
  );

  assert.deepEqual(calls.setSubject, [[GROUP, 'Novo nome']]);

  const statusReplies = [];

  await findCommand(commands, 'nomegp').run(
    createCommandCtx({ whatsapp, rawArgs: '', replies: statusReplies }),
  );

  assert.match(statusReplies[0], /Nome atual: \*Grupo atual\*/);
});

test('nomegp recusa nome longo', async () => {
  const { whatsapp, commands, calls } = await setup();
  const replies = [];

  await findCommand(commands, 'nomegp').run(
    createCommandCtx({ whatsapp, rawArgs: 'x'.repeat(101), replies }),
  );

  assert.match(replies[0], /no máximo 100/);
  assert.equal(calls.setSubject.length, 0);
});

test('descgp altera a descrição e mostra a atual sem argumento', async () => {
  const { whatsapp, commands, calls } = await setup();
  const replies = [];

  await findCommand(commands, 'descgp').run(
    createCommandCtx({ whatsapp, rawArgs: 'Novas regras', replies }),
  );

  assert.deepEqual(calls.setDescription, [[GROUP, 'Novas regras']]);

  const statusReplies = [];

  await findCommand(commands, 'descgp').run(
    createCommandCtx({ whatsapp, rawArgs: '', replies: statusReplies }),
  );

  assert.match(statusReplies[0], /Descrição atual:\nDescrição atual/);
});

test('descgp recusa descrição longa', async () => {
  const { whatsapp, commands, calls } = await setup();
  const replies = [];

  await findCommand(commands, 'descgp').run(
    createCommandCtx({ whatsapp, rawArgs: 'x'.repeat(513), replies }),
  );

  assert.match(replies[0], /no máximo 512/);
  assert.equal(calls.setDescription.length, 0);
});

test('fotogp normaliza a imagem antes de enviar', async () => {
  const { whatsapp, commands, calls, normalized } = await setup();
  const replies = [];
  const image = { imageMessage: { url: 'https://example.test/a' } };

  await findCommand(commands, 'fotogp').run(
    createCommandCtx({ whatsapp, message: quotedMessage(MEMBER, image), replies }),
  );

  assert.ok(calls.downloaded);
  assert.equal(normalized.length, 1);
  assert.equal(normalized[0].toString(), 'image-bytes');
  assert.equal(calls.picture[1], GROUP);
  assert.equal(calls.picture[0].toString(), 'normalized:11');
  assert.match(replies[0], /Foto do grupo atualizada/);
});

test('fotogp sem imagem mostra o uso', async () => {
  const { whatsapp, commands } = await setup();
  const replies = [];

  await findCommand(commands, 'fotogp').run(
    createCommandCtx({ whatsapp, message: plainMessage(), replies }),
  );

  assert.match(replies[0], /responda a uma imagem/);
});

test('erro de permissão vira mensagem amigável', async () => {
  const { whatsapp, commands } = await setup({
    whatsapp: {
      groups: {
        metadata: async () => ({ participants: [] }),
        remove: async () => {
          throw new Error('not-authorized');
        },
      },
    },
  });
  const replies = [];

  await findCommand(commands, 'ban').run(
    createCommandCtx({ whatsapp, message: mentionMessage(MEMBER), replies }),
  );

  assert.match(replies[0], /preciso ser admin do grupo/);
});

test('consulta o resolvedor de binários para o ImageMagick', async () => {
  const { whatsapp } = createWhatsapp();
  const { ctx } = createPluginCtx({ whatsapp, db: createFakeDb() });
  const calls = [];

  ctx.binaries = {
    resolve: async (name, options) => {
      calls.push([name, options]);
      return '/tmp/magick';
    },
  };

  await createAdminPlugin({ mediaStore: createMemoryMediaStore() }).setup(ctx);

  assert.deepEqual(calls, [['magick', { configured: 'magick', download: true }]]);
});
