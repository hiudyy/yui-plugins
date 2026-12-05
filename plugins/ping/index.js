import os from 'node:os';

function formatUptime(totalSeconds) {
  const total = Math.max(0, Math.floor(totalSeconds));
  const parts = [];
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;

  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (seconds > 0 || parts.length === 0) parts.push(`${seconds}s`);

  return parts.slice(0, 2).join(' ');
}

function formatMemory() {
  const mb = process.memoryUsage().rss / 1024 / 1024;
  return `${mb.toFixed(1)} MB`;
}

function plural(count, singular, pluralForm) {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

function formatLoad() {
  const [one, five, fifteen] = os.loadavg();
  const cores = os.cpus().length || 1;

  return `${one.toFixed(2)} / ${five.toFixed(2)} / ${fifteen.toFixed(2)} (${plural(cores, 'núcleo', 'núcleos')})`;
}

function formatPlugins(host) {
  const list = host?.list?.();

  if (!Array.isArray(list) || list.length === 0) return null;

  const active = list.filter(
    (plugin) => plugin.enabled !== false && (plugin.status === 'loaded' || plugin.status === 'started'),
  );
  const commands = active.reduce((total, plugin) => total + (Number(plugin.commandCount) || 0), 0);

  return `${plural(active.length, 'ativo', 'ativos')} • ${plural(commands, 'comando', 'comandos')}`;
}

function latencySeconds(message) {
  const sentAtMs = Number.isFinite(message?.timestampSeconds)
    ? message.timestampSeconds * 1000
    : Date.now();

  return Math.max(0, (Date.now() - sentAtMs) / 1000);
}

export default {
  async setup(ctx) {
    let received = 0;

    ctx.events?.on?.('message.received', () => {
      received += 1;
    });

    ctx.commands.register({
      name: 'ping',
      description: 'Mostra o tempo online, a memória, a carga, os plugins e o tempo de resposta.',
      tutorial:
        'Envie {prefix}ping e receba de volta o tempo online do bot, o uso de memória, a carga da CPU, os plugins ativos e quanto tempo a resposta demorou.',
      menu: 'utilidades',
      scope: 'both',
      cooldownMs: ctx.config.get('cooldownMs') ?? 0,
      async run({ message, reply }) {
        const plugins = formatPlugins(ctx.host);

        await reply(
          [
            `• *Online há:* ${formatUptime(process.uptime())}`,
            `• *Memória:* ${formatMemory()}`,
            `• *Carga:* ${formatLoad()}`,
            `• *Plugins:* ${plugins ?? 'indisponível'}`,
            `• *Mensagens:* ${received} nesta sessão`,
            `• *Tempo de resposta:* ${latencySeconds(message).toFixed(3)}s`,
          ].join('\n'),
        );
      },
    });
  },
};
