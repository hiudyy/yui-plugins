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

function latencySeconds(message) {
  const sentAtMs = Number.isFinite(message?.timestampSeconds)
    ? message.timestampSeconds * 1000
    : Date.now();

  return Math.max(0, (Date.now() - sentAtMs) / 1000);
}

export default {
  async setup(ctx) {
    ctx.commands.register({
      name: 'ping',
      description: 'Mostra o tempo online, a memória e o tempo de resposta.',
      tutorial: 'Envie {prefix}ping e receba de volta o tempo online do bot, o uso de memória e quanto tempo a resposta demorou.',
      menu: 'utilidades',
      scope: 'both',
      cooldownMs: ctx.config.get('cooldownMs') ?? 0,
      async run({ message, reply }) {
        await reply(
          [
            `• *Online há:* ${formatUptime(process.uptime())}`,
            `• *Memória:* ${formatMemory()}`,
            `• *Tempo de resposta:* ${latencySeconds(message).toFixed(3)}s`,
          ].join('\n'),
        );
      },
    });
  },
};
