const {
  SlashCommandBuilder,
  PermissionFlagsBits,
  MessageFlags,
  escapeMarkdown,
} = require('discord.js');
const config = require('../config');
const kickAccountsRepository = require('../database/kickAccountsRepository');
const manualSubGrantsRepository = require('../database/manualSubGrantsRepository');
const subscriberEligibilityService = require('../services/subscriberEligibilityService');

const DISCORD_CONTENT_LIMIT = 2000;

function getSourceLabel(sources) {
  if (sources.kick.active && sources.manual.active) {
    return 'Kick + Manual';
  }
  if (sources.kick.active) {
    return 'Kick';
  }
  if (sources.manual.active) {
    return 'Manual';
  }

  throw new Error('Elegibilidade ativa retornada sem fonte ativa.');
}

function formatMemberLine(entry) {
  const rawName = entry.member.displayName || entry.member.user?.username || 'Usuário';
  const displayName = escapeMarkdown(rawName.replace(/[\r\n]+/g, ' ').trim());
  return `• ${displayName} — <@${entry.member.id}> — ${entry.source}`;
}

function formatPageContent(lines, page, pageCount, total, warnings) {
  const content = [
    `Membros com SUB ativa: ${total}`,
    `Página ${page} de ${pageCount}`,
    '',
    ...lines,
  ];

  if (warnings.notFound > 0) {
    content.push(
      '',
      `Não localizados no servidor: ${warnings.notFound} membro(s) elegível(is).`,
    );
  }
  if (warnings.fetchFailed > 0) {
    content.push(
      '',
      `Não foi possível carregar ${warnings.fetchFailed} membro(s); a listagem pode estar incompleta.`,
    );
  }

  content.push('', 'Para consultar outra página, use /subs-ativos pagina:<n>.');
  return content.join('\n');
}

function buildPages(entries, warnings) {
  const total = entries.length;
  const lines = entries.map(formatMemberLine);
  let pageCountEstimate = 1;

  while (true) {
    const pages = [];
    let currentLines = [];

    for (const line of lines) {
      const candidateLines = [...currentLines, line];
      const candidateContent = formatPageContent(
        candidateLines,
        pageCountEstimate,
        pageCountEstimate,
        total,
        warnings,
      );

      if (candidateContent.length <= DISCORD_CONTENT_LIMIT) {
        currentLines = candidateLines;
        continue;
      }

      if (currentLines.length === 0) {
        throw new Error('Um registro SUB excedeu o limite de conteúdo do Discord.');
      }

      pages.push(currentLines);
      currentLines = [line];
    }

    if (currentLines.length > 0) {
      pages.push(currentLines);
    }

    if (pages.length <= pageCountEstimate) {
      return pages.map((pageLines, index) =>
        formatPageContent(pageLines, index + 1, pages.length, total, warnings),
      );
    }

    pageCountEstimate = pages.length;
  }
}

function isUnknownMemberError(error) {
  return Number(error?.code) === 10007 || Number(error?.status) === 404;
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName('subs-ativos')
    .setDescription('Lista membros do servidor com elegibilidade SUB ativa.')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addIntegerOption((option) =>
      option
        .setName('pagina')
        .setDescription('Página da lista de membros SUB ativos.')
        .setMinValue(1)
        .setRequired(false),
    ),

  async execute(interaction) {
    if (!interaction.inGuild()) {
      await interaction.reply({
        content: 'Este comando só pode ser usado dentro de um servidor.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (config.guildId && interaction.guildId !== config.guildId) {
      await interaction.reply({
        content: 'Este comando só pode ser usado no servidor configurado para o bot.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
      await interaction.reply({
        content: 'Você precisa da permissão de Administrator para usar este comando.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const suppliedPage = interaction.options.getInteger('pagina');
    const requestedPage = suppliedPage ?? 1;
    if (!Number.isSafeInteger(requestedPage) || requestedPage < 1) {
      await interaction.reply({
        content: 'O número da página deve ser um inteiro maior ou igual a 1.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const nowMs = Date.now();
    const candidateIds = new Set([
      ...kickAccountsRepository.listDistinctDiscordIds(),
      ...manualSubGrantsRepository.listDistinctDiscordIds(),
    ]);
    const entries = [];
    const warnings = { notFound: 0, fetchFailed: 0 };

    for (const discordId of [...candidateIds].sort()) {
      const eligibility = subscriberEligibilityService.getEligibility(discordId, nowMs);
      if (!eligibility.eligible) {
        continue;
      }

      let member;
      try {
        member = await interaction.guild.members.fetch(discordId);
      } catch (error) {
        if (isUnknownMemberError(error)) {
          warnings.notFound += 1;
        } else {
          warnings.fetchFailed += 1;
        }
        continue;
      }

      entries.push({
        member,
        source: getSourceLabel(eligibility.sources),
      });
    }

    entries.sort((a, b) => a.member.displayName.localeCompare(b.member.displayName, 'pt-BR'));

    if (entries.length === 0) {
      const lines = ['Nenhum membro com elegibilidade SUB ativa foi localizado no servidor.'];
      if (warnings.notFound > 0) {
        lines.push(`Não localizados no servidor: ${warnings.notFound} membro(s) elegível(is).`);
      }
      if (warnings.fetchFailed > 0) {
        lines.push(
          `Não foi possível carregar ${warnings.fetchFailed} membro(s); a listagem pode estar incompleta.`,
        );
      }
      await interaction.editReply(lines.join('\n'));
      return;
    }

    const pages = buildPages(entries, warnings);
    if (requestedPage > pages.length) {
      await interaction.editReply(
        `Página ${requestedPage} indisponível. A lista contém ${entries.length} membro(s) em ${pages.length} página(s).`,
      );
      return;
    }

    const content = pages[requestedPage - 1];
    if (content.length > DISCORD_CONTENT_LIMIT) {
      throw new Error('A resposta paginada excedeu o limite de conteúdo do Discord.');
    }

    await interaction.editReply({
      content,
      allowedMentions: { parse: [] },
    });
  },
};
